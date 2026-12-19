import { lstatSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { userStateDirectory } from "../config/layers.ts";
import { escapeTerminalControls } from "../local-orchestrator/display-text.ts";
import {
  assertWorkplaceUpdate,
  candidateRelease,
  changedDatabaseOwners,
  workplaceUpdateCommand,
  verifyWorkplaceEntrypoints,
} from "../local-orchestrator/workplace-release.ts";
import { shellWord } from "../local-orchestrator/secret-test-record.ts";
import { resolveTarget } from "../local-orchestrator/target.ts";
import { tryIdleVmJobs, vmJobHeld } from "../local-orchestrator/vm-job.ts";
import { parseWorkplaceArgs } from "../local-orchestrator/workplace.ts";
import {
  workplaceLaunchEnvironment,
  type WorkplaceUpdateStatus,
} from "../local-orchestrator/workplace-update-control.ts";
import {
  backupWorkplaceDatabases,
  databaseColumns,
  newUpdate,
  processAlive,
  recordUpdate,
  sharedWorkplaceDatabases,
  sqliteVersion,
  updateRecorded,
  type UpdateOperation,
} from "../local-orchestrator/workplace-update-state.ts";
import type { BootstrapIo } from "./cli.ts";
import {
  checkoutDependenciesInstalled,
  systemHost,
  type Host,
} from "./prerequisites.ts";
import type * as CandidateModule from "./workplace-update-candidate.ts";

type UpdateOptions = { target: string; candidate: string; check: boolean };

export function parseWorkplaceUpdateArgs(
  args: readonly string[],
): UpdateOptions {
  const flags = new Map<string, string>();
  let check = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--check" && !check) {
      check = true;
      continue;
    }
    const value = args[++i];
    if (
      !["--candidate", "--target"].includes(flag) ||
      flags.has(flag) ||
      !value ||
      value.startsWith("--") ||
      value.includes("\0")
    )
      throw new Error("workplace-update-usage");
    flags.set(flag, value);
  }
  const target = flags.get("--target");
  const candidate = flags.get("--candidate");
  if (!target || !candidate) throw new Error("workplace-update-usage");
  return { target, candidate, check };
}

export async function workplaceUpdateFlow<
  Plan extends {
    required: readonly string[];
    migrations: readonly string[];
  },
>(
  options: Pick<UpdateOptions, "check">,
  port: {
    plan(): Promise<{ operation: UpdateOperation; inspect(): Promise<Plan> }>;
    describe(plan: Plan): void;
    confirm(
      kind: "migration" | "secrets",
      values: readonly string[],
    ): Promise<boolean>;
    audit(
      operation: UpdateOperation,
      state: "started" | "result",
      reason?: string,
    ): void;
    assertIdle(): Promise<void>;
    test(variable: string): Promise<void>;
    recheck(plan: Plan): Promise<void>;
    stop(operation: UpdateOperation): Promise<string | undefined>;
    waitForExit(): Promise<void>;
    cleanup(operation: UpdateOperation, plan: Plan): Promise<void>;
    launch(plan: Plan): Promise<{ exited: Promise<number> }>;
    report(
      code: string,
      state: "running" | "unknown" | "stopped" | "starting",
    ): void;
  },
) {
  let operation: UpdateOperation | undefined;
  let state: "running" | "unknown" | "stopped" | "starting" = "running";
  let started = false;
  try {
    const initial = await port.plan();
    operation = initial.operation;
    if (!options.check) {
      port.audit(operation, "started");
      started = true;
    }
    const plan = await initial.inspect();
    port.describe(plan);
    if (options.check) return 0;
    if (
      plan.migrations.length &&
      !(await port.confirm("migration", plan.migrations))
    )
      throw new Error("workplace-migration-not-confirmed");
    await port.assertIdle();
    if (plan.required.length && !(await port.confirm("secrets", plan.required)))
      throw new Error("workplace-secret-tests-not-confirmed");
    for (const variable of plan.required) await port.test(variable);
    await port.recheck(plan);

    state = "unknown";
    const rejected = await port.stop(operation);
    if (rejected) {
      state = "running";
      throw new Error(rejected);
    }
    await port.waitForExit();
    state = "stopped";
    await port.cleanup(operation, plan);

    state = "starting";
    const { exited } = await port.launch(plan);
    port.audit(operation, "result", "ready");
    return await exited;
  } catch (error) {
    const code =
      error instanceof Error &&
      /^(?:workplace-[a-z0-9-]+|stale-confirmation|write-failed|confirmation-mismatch)$/.test(
        error.message,
      )
        ? error.message
        : "workplace-update-failed";
    port.report(code, state);
    if (operation && started) {
      try {
        port.audit(operation, "result", code);
      } catch {
        port.report("workplace-result-audit-failed", state);
      }
    }
    return 1;
  }
}

function updateRequest<T>(
  directory: string,
  method: "workplace.updateStatus" | "workplace.updateStop",
  params: object = {},
): Promise<{ result: T } | { error: { code: string } }> {
  const path = join(directory, "operator", "api.sock");
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isSocket() || file.uid !== process.getuid?.() || file.mode & 0o077)
    return Promise.reject(new Error("workplace-running-launcher-unavailable"));
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let buffer = "";
    const fail = () => {
      reject(new Error("workplace-running-launcher-unavailable"));
      socket.destroy();
    };
    socket.setEncoding("utf8");
    socket.setTimeout(5000, fail);
    socket.once("error", fail);
    socket.once("close", fail);
    socket.once("connect", () =>
      socket.write(JSON.stringify({ id: 1, method, params }) + "\n"),
    );
    socket.on("data", (text: string) => {
      buffer += text;
      if (Buffer.byteLength(buffer) > 1024 * 1024) return fail();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const reply = JSON.parse(buffer.slice(0, end));
        if (
          reply.id !== 1 ||
          !("result" in reply || typeof reply.error?.code === "string")
        )
          return fail();
        resolve(reply);
        socket.destroy();
      } catch {
        fail();
      }
    });
  });
}

async function runningStatus(directory: string) {
  const reply = await updateRequest<WorkplaceUpdateStatus>(
    directory,
    "workplace.updateStatus",
  );
  if ("error" in reply)
    throw new Error("workplace-running-launcher-unsupported");
  return reply.result;
}

function workplaceMigrations(
  directory: string,
  user: string,
  home: string,
  versions: typeof CandidateModule.workplaceSchemaVersions,
  changedOwners: readonly string[],
) {
  const state = join(directory, "state.db");
  const audit = join(directory, "audit.sqlite");
  const migrations: string[] = [];
  for (const [file, name, expected] of [
    [state, "state.db", versions.state],
    [audit, "audit.sqlite", versions.audit],
  ] as const) {
    const version = sqliteVersion(file);
    if (version === undefined || version > expected)
      throw new Error("workplace-database-version-incompatible");
    if (version < expected) migrations.push(`${name} ${version} → ${expected}`);
  }
  const admission = join(user, "vm-job-admission.sqlite");
  const waiters = databaseColumns(admission, "exclusive_waiters");
  if (waiters?.length && !waiters.includes("last_poll_ms"))
    migrations.push("vm-job-admission.sqlite（exclusive_waiters の移行）");
  if (changedOwners.length)
    migrations.push(
      ...changedOwners.map((path) => `${path}（起動時の DB 互換性は不明）`),
    );
  return {
    migrations,
    files: [
      { file: state, name: "state.db" },
      { file: audit, name: "audit.sqlite" },
      ...sharedWorkplaceDatabases(user, home),
    ],
  };
}

export async function runWorkplaceUpdate(
  options: UpdateOptions,
  root: string,
  host: Host,
  io: BootstrapIo,
  launch: (
    root: string,
    args: string[],
    signal: AbortSignal,
  ) => { pid: number | undefined; exited: Promise<number> },
) {
  const emit = (value: string) =>
    io.stdout.write(
      value.split("\n").map(escapeTerminalControls).join("\n") + "\n",
    );
  const target = await resolveTarget(options.target, root, host.env, {
    readonly: true,
  }).catch(() => undefined);
  if (!target) {
    emit(
      "対象を確認できません。agent-bootstrap project list で登録を確認してください。",
    );
    return 1;
  }
  const { directory, repoRoot } = target;
  const user = userStateDirectory(host.env);
  const currentCommand = `agent-bootstrap doctor --target ${shellWord(repoRoot)}`;
  const retryCommand = workplaceUpdateCommand(repoRoot, options.candidate);
  let old: WorkplaceUpdateStatus;
  let pinned: Awaited<ReturnType<typeof candidateRelease>>;
  let candidate: typeof CandidateModule;
  let candidateHost: Host;
  let stopRevision: string;
  let rejectedBy: string[] = [];
  let backup: ReturnType<typeof workplaceMigrations>;
  let nextCommand = currentCommand;
  let startCommand: string | undefined;

  async function plan() {
    old = await runningStatus(directory);
    if (!old.ready || old.stopping || !old.commit)
      throw new Error("workplace-running-version-unknown");
    if (old.environment !== workplaceLaunchEnvironment(host.env))
      throw new Error("workplace-launch-environment-mismatch");
    const flags = parseWorkplaceArgs(old.args);
    if (flags.target !== repoRoot) throw new Error("workplace-target-mismatch");
    pinned = await candidateRelease(options.candidate, old.root);
    await assertWorkplaceUpdate(pinned.root, old.commit, pinned.commit);
    nextCommand = `bun --no-env-file --no-install ${shellWord(join(pinned.root, "bin/agent-bootstrap.ts"))} doctor --target ${shellWord(repoRoot)}${flags.claudeAuth ? ` --claude-auth ${flags.claudeAuth}` : ""}`;
    startCommand = `bun --no-env-file --no-install ${shellWord(join(pinned.root, "bin/agent-bootstrap.ts"))} workplace ${old.args.map(shellWord).join(" ")}`;
    const operation = newUpdate(old.commit, pinned.commit);
    return { operation, inspect: () => inspect(operation) };
  }

  async function inspect(operation: UpdateOperation) {
    await assertPinned();
    await verifyWorkplaceEntrypoints(pinned.root, pinned.commit);
    if (!(await checkoutDependenciesInstalled(pinned.root)))
      throw new Error("workplace-candidate-dependencies-missing");
    await assertPinned();
    candidate = (await import(
      pathToFileURL(
        join(pinned.root, "src/onboarding/workplace-update-candidate.ts"),
      ).href
    ).catch(() => {
      throw new Error("workplace-candidate-protocol-unavailable");
    })) as typeof CandidateModule;
    candidateHost = host === systemHost ? candidate.systemHost : host;
    const checked = await candidate.inspectWorkplaceCandidate(
      pinned.root,
      candidateHost,
      old.args,
      true,
    );
    if (checked.failure) {
      emit(`起動前の確認に失敗しました（${checked.failure}）。`);
      throw new Error("workplace-doctor-failed");
    }
    if (
      checked.project !== target!.project.id ||
      checked.directory !== directory
    )
      throw new Error("workplace-target-mismatch");
    const changed = await changedDatabaseOwners(
      pinned.root,
      operation.from,
      operation.to,
    );
    backup = workplaceMigrations(
      directory,
      user,
      checked.home,
      candidate.workplaceSchemaVersions,
      changed,
    );
    return { ...checked, migrations: backup.migrations, changed };
  }

  async function assertIdle() {
    const status = await runningStatus(directory);
    if (
      status.instance !== old.instance ||
      status.revision !== old.revision ||
      status.stopping
    )
      throw new Error("stale-confirmation");
    const held = vmJobHeld(host.env)
      .slots.filter(({ held }) => held)
      .map(({ slot }) => slot);
    rejectedBy = [
      ...status.blockers,
      ...(held.length ? [`使用中の VM 枠 ${held.join(", ")}`] : []),
    ];
    if (rejectedBy.length) throw new Error("workplace-busy");
    stopRevision = status.revision;
  }

  async function assertPinned() {
    const latest = await candidateRelease(options.candidate, old.root);
    if (latest.root !== pinned.root || latest.commit !== pinned.commit)
      throw new Error("workplace-candidate-changed");
  }

  return workplaceUpdateFlow<Awaited<ReturnType<typeof inspect>>>(options, {
    plan,
    describe(plan) {
      emit(`稼働版 ${old.commit}\n候補版 ${pinned.commit}`);
      emit(
        plan.required.length
          ? `secrets test が必要: ${plan.required.join(", ")}`
          : "必要な secrets test の合格が揃っています。",
      );
      if (plan.migrations.length)
        emit(
          `移行後は同じ DB を旧版で使えない場合があります。\n  ${plan.migrations.join("\n  ")}`,
        );
      if (old.blockers.length)
        emit(`待っている仕事: ${old.blockers.join("、")}`);
      if (options.check) {
        emit("入れ替えの実行時に VM 枠と公開処理も確認します。");
        emit(`入れ替えを始めるには ${retryCommand}`);
      }
    },
    async confirm(kind, values) {
      const phrase = kind === "migration" ? "DB移行" : "secrets test";
      const reason =
        kind === "migration"
          ? "停止後に DB のバックアップを取り、候補版で起動します。旧版を使うにはバックアップの復元が必要です。"
          : `実 secret を使って検査します（${values.join(", ")}）。`;
      return (
        (await io.prompt?.(
          `${reason} 続けるには「${phrase}」を入力してください: `,
        )) === phrase
      );
    },
    audit(operation, phase, outcome) {
      try {
        recordUpdate(directory, operation, phase, outcome);
        if (phase === "started") emit(`入れ替えの監査 ID ${operation.id}`);
      } catch {
        throw new Error("workplace-update-audit-failed");
      }
    },
    assertIdle,
    async test(variable) {
      await assertPinned();
      emit(`secrets test: ${variable}`);
      try {
        const report = await candidate.runSecretTest(
          pinned.root,
          candidateHost,
          variable,
          repoRoot,
        );
        if (report.pass) return;
      } catch (error) {
        if (error instanceof candidate.VmJobBusyError) {
          rejectedBy = [error.message];
          throw new Error("workplace-vm-jobs-busy");
        }
      }
      throw new Error("workplace-secret-test-failed");
    },
    async recheck(initial) {
      await assertPinned();
      const checked = await candidate.inspectWorkplaceCandidate(
        pinned.root,
        candidateHost,
        old.args,
        true,
      );
      if (checked.failure) throw new Error("workplace-doctor-failed");
      if (
        checked.configuration !== initial.configuration ||
        checked.home !== initial.home ||
        checked.project !== initial.project ||
        checked.directory !== initial.directory
      )
        throw new Error("workplace-config-changed");
      if (checked.required.length)
        throw new Error("workplace-secret-test-required");
      const latest = workplaceMigrations(
        directory,
        user,
        checked.home,
        candidate.workplaceSchemaVersions,
        initial.changed,
      );
      if (JSON.stringify(latest) !== JSON.stringify(backup))
        throw new Error("workplace-database-state-changed");
      await assertIdle();
      await assertPinned();
    },
    async stop(operation) {
      const reply = await updateRequest(directory, "workplace.updateStop", {
        confirm: "Workplace を終える",
        instance: old.instance,
        revision: stopRevision,
        operation,
      });
      if ("error" in reply) {
        if (reply.error.code === "workplace-stop-unconfirmed")
          throw new Error(reply.error.code);
        const message: Record<string, string> = {
          "workplace-publishing": "公開処理が終わるまで待ってください。",
          "workplace-vm-jobs-busy":
            "VM 枠を使用中の仕事が終わるまで待ってください。",
          "workplace-busy":
            "Workplace で動作中の仕事が終わるまで待ってください。",
          "stale-confirmation": "確認中に稼働状態が変わりました。",
        };
        const detail = message[reply.error.code];
        if (detail) emit(detail);
        return reply.error.code;
      }
    },
    async waitForExit() {
      const deadline = Date.now() + 8 * 60_000;
      while (processAlive(old.pid)) {
        if (Date.now() >= deadline)
          throw new Error("workplace-shutdown-timeout");
        await delay(500);
      }
    },
    async cleanup(operation, plan) {
      if (!updateRecorded(directory, operation, "stopped"))
        throw new Error("workplace-cleanup-unconfirmed");
      const unlock = tryIdleVmJobs(host.env);
      if (!unlock) throw new Error("workplace-vm-jobs-busy");
      try {
        await candidate.verifyStoppedWorkplace(
          candidateHost,
          plan.home,
          plan.volumes,
        );
        if (plan.migrations.length)
          emit(
            `切替前の DB バックアップ ${shellWord(backupWorkplaceDatabases(directory, operation, backup.files))}`,
          );
      } finally {
        unlock();
      }
    },
    async launch(initial) {
      await assertPinned();
      const checked = await candidate.inspectWorkplaceCandidate(
        pinned.root,
        candidateHost,
        old.args,
        false,
      );
      if (
        checked.failure ||
        checked.configuration !== initial.configuration ||
        checked.home !== initial.home ||
        checked.required.length
      )
        throw new Error("workplace-config-changed");
      await assertPinned();
      const start = new AbortController();
      const { pid, exited } = launch(pinned.root, old.args, start.signal);
      const deadline = Date.now() + 60_000;
      try {
        while (Date.now() < deadline) {
          if (
            await Promise.race([
              exited.then(() => true),
              delay(400).then(() => false),
            ])
          )
            throw new Error("workplace-candidate-exited");
          const running = await runningStatus(directory).catch(() => undefined);
          if (!running?.ready || running.stopping) continue;
          if (
            running.pid !== pid ||
            running.commit !== pinned.commit ||
            running.root !== pinned.root ||
            running.instance === old.instance
          )
            throw new Error("workplace-candidate-started-wrong-version");
          emit(`Workplace を起動しました（${pinned.commit}）。`);
          for (const ref of running.resume)
            emit(
              `再開できる Task ${ref}  agent-bootstrap --target ${shellWord(repoRoot)} task-resume ${shellWord(ref)}`,
            );
          return { exited };
        }
        throw new Error("workplace-candidate-startup-timeout");
      } catch (error) {
        start.abort();
        throw error;
      }
    },
    report(code, state) {
      const message =
        state === "running"
          ? "入れ替えによる停止は行っていません。"
          : state === "unknown"
            ? "旧 Workplace の停止と後始末を確認できません。候補版はまだ起動していません。"
            : state === "stopped"
              ? "旧 Workplace は停止しています。候補版はまだ起動していません。"
              : "旧 Workplace は停止しています。候補版の起動結果を確認してください。";
      emit(`${code}  ${message}`);
      if (rejectedBy.length) emit(rejectedBy.join("、"));
      if (state === "running") {
        if (code === "workplace-running-launcher-unsupported")
          emit(
            "稼働版は更新コマンドに対応していません。初回は既存の停止手順で切り替えてください。",
          );
        else if (code === "workplace-launch-environment-mismatch")
          emit(
            "起動元と同じ PATH・Microsandbox・Claude の起動環境から実行してください。",
          );
        else if (code === "workplace-candidate-dependencies-missing")
          emit(
            "候補 checkout に bun.lock の依存を用意してから、更新を確認してください。",
          );
        else
          emit(code === "workplace-doctor-failed" ? nextCommand : retryCommand);
      } else {
        emit(
          `${currentCommand}\nVM とリースの解放を確認してから、候補版を手動で起動してください。`,
        );
        if (startCommand) emit(startCommand);
      }
    },
  });
}
