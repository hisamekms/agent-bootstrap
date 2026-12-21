import { lstatSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { userStateDirectory } from "../config/layers.ts";
import { escapeTerminalControls } from "../local-orchestrator/display-text.ts";
import {
  failureLabel,
  holdReason,
} from "../local-orchestrator/operator-attention.ts";
import {
  assertWorkplaceUpdate,
  candidateRelease,
  changedDatabaseOwners,
  originMainWarning,
  workplaceOnOriginMain,
  workplaceUpdateCommand,
  verifyWorkplaceEntrypoints,
} from "../local-orchestrator/workplace-release.ts";
import { shellWord } from "../local-orchestrator/secret-test-record.ts";
import { resolveTarget } from "../local-orchestrator/target.ts";
import { tryIdleVmJobs, vmJobHeld } from "../local-orchestrator/vm-job.ts";
import { parseWorkplaceArgs } from "../local-orchestrator/workplace.ts";
import {
  workplaceEnvironmentDifferences,
  type WorkplaceUpdateStatus,
} from "../local-orchestrator/workplace-update-control.ts";
import {
  saveWorkplacePreflight,
  workplacePreflightBinding,
} from "../local-orchestrator/workplace-update-evidence.ts";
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
): UpdateOptions | { target: string; cancel: true } {
  const flags = new Map<string, string>();
  let check = false;
  let cancel = false;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === "--check" && !check) {
      check = true;
      continue;
    }
    if (flag === "--cancel" && !cancel) {
      cancel = true;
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
  if (cancel && !check && target && !candidate) return { target, cancel };
  if (cancel || !target || !candidate)
    throw new Error("workplace-update-usage");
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
    beginDrain?(operation: UpdateOperation): Promise<void>;
    releaseDrain?(operation: UpdateOperation): Promise<void>;
    assertIdle(): Promise<void>;
    test(variable: string): Promise<void>;
    recheck(plan: Plan): Promise<void>;
    stop(operation: UpdateOperation): Promise<string | undefined>;
    retryStop?(reason: string): Promise<boolean>;
    waitForExit(): Promise<void>;
    cleanup(operation: UpdateOperation, plan: Plan): Promise<void>;
    launch(plan: Plan): Promise<{
      exited: Promise<number>;
      reportReady?(): void;
    }>;
    report(
      code: string,
      state: "running" | "unknown" | "stopped" | "starting" | "ready",
      output?: "stderr",
    ): void;
  },
) {
  let operation: UpdateOperation | undefined;
  let state: "running" | "unknown" | "stopped" | "starting" | "ready" =
    "running";
  let started = false;
  let stopped = false;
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
    await port.beginDrain?.(operation);
    await port.assertIdle();
    if (plan.required.length && !(await port.confirm("secrets", plan.required)))
      throw new Error("workplace-secret-tests-not-confirmed");
    for (const variable of plan.required) await port.test(variable);
    for (;;) {
      await port.recheck(plan);
      state = "unknown";
      const rejected = await port.stop(operation);
      if (!rejected) break;
      state = "running";
      if (!(await port.retryStop?.(rejected))) throw new Error(rejected);
    }
    stopped = true;
    await port.waitForExit();
    state = "stopped";
    await port.cleanup(operation, plan);

    state = "starting";
    const { exited, reportReady } = await port.launch(plan);
    state = "ready";
    let auditFailed = false;
    try {
      port.audit(operation, "result", "ready");
    } catch {
      auditFailed = true;
      try {
        port.report("workplace-result-audit-failed", state);
      } catch {
        try {
          port.report("workplace-result-audit-failed", state, "stderr");
        } catch {
          // Keep the verified launcher alive if both output streams fail.
        }
      }
    }
    try {
      reportReady?.();
    } catch {
      try {
        port.report("workplace-ready-report-failed", state);
      } catch {
        // A warning can also fail if the output stream is unavailable.
      }
    }
    // This command still owns the verified launcher's lifeline.
    return (await exited) || Number(auditFailed);
  } catch (error) {
    const code =
      error instanceof Error &&
      /^(?:workplace-[a-z0-9-]+|stale-confirmation|write-failed|confirmation-mismatch)$/.test(
        error.message,
      )
        ? error.message
        : "workplace-update-failed";
    if (operation && !stopped) {
      try {
        await port.releaseDrain?.(operation);
      } catch {
        port.report("workplace-drain-reopen-unconfirmed", state);
      }
    }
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

function updateRequest(
  directory: string,
  method:
    | "workplace.updateStatus"
    | "workplace.updateStop"
    | "workplace.updateBegin"
    | "workplace.updateCancel",
  params: object = {},
): Promise<{ result: unknown } | { error: { code: string } }> {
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

async function runningStatus(directory: string, request: typeof updateRequest) {
  const reply = await request(directory, "workplace.updateStatus");
  if ("error" in reply)
    throw new Error("workplace-running-launcher-unsupported");
  return reply.result as WorkplaceUpdateStatus;
}

export async function cancelWorkplaceUpdate(
  targetPath: string,
  root: string,
  host: Host,
  io: BootstrapIo,
) {
  try {
    const target = await resolveTarget(targetPath, root, host.env, {
      readonly: true,
    });
    const status = await runningStatus(target.directory, updateRequest);
    if (!status.admission) {
      io.stdout.write("受付停止中の入れ替え待ちはありません。\n");
      if (status.admissionWarning)
        io.stderr.write(status.admissionWarning + "\n");
      return 0;
    }
    const reply = await updateRequest(
      target.directory,
      "workplace.updateCancel",
      {
        instance: status.instance,
        id: status.admission.id,
        reason: "cancelled",
      },
    );
    if ("error" in reply) throw new Error(reply.error.code);
    const { admission, warning } = reply.result as Pick<
      WorkplaceUpdateStatus,
      "admission"
    > & { warning?: string };
    if (admission?.id === status.admission.id)
      throw new Error("workplace-drain-reopen-unconfirmed");
    if (warning) io.stderr.write(warning + "\n");
    io.stdout.write("入れ替え待ちを取り消しました。\n");
    return 0;
  } catch {
    io.stderr.write(
      "入れ替え待ちの取り消しを確認できません。Workplace のホームで「あなたの判断」にある「Workplace の更新」を探し、受付停止の期限を確認してください。\n",
    );
    return 1;
  }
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
  const admissionMigration =
    !!waiters?.length && !waiters.includes("last_poll_ms");
  if (admissionMigration)
    migrations.push("vm-job-admission.sqlite（exclusive_waiters の移行）");
  if (changedOwners.length)
    migrations.push(
      ...changedOwners.map((path) => `${path}（起動時の DB 互換性は不明）`),
    );
  const shared = admissionMigration || changedOwners.length > 0;
  return {
    migrations,
    shared,
    files: [
      { file: state, name: "state.db" },
      { file: audit, name: "audit.sqlite" },
      ...(shared ? sharedWorkplaceDatabases(user, home) : []),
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
  request = updateRequest,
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
      "対象を確認できません。起動元と同じ XDG_CONFIG_HOME・XDG_STATE_HOME で、agent-bootstrap project list を確認してください。",
    );
    return 1;
  }
  const { directory, repoRoot, configDirectory } = target;
  const user = userStateDirectory(host.env);
  const currentCommand = `agent-bootstrap doctor --target ${shellWord(repoRoot)}`;
  const retryCommand = workplaceUpdateCommand(repoRoot, options.candidate);
  let old: WorkplaceUpdateStatus;
  let pinned: Awaited<ReturnType<typeof candidateRelease>>;
  let candidate: typeof CandidateModule;
  let candidateHost: Host;
  let stopRevision: string;
  let drainRequested = false;
  let drainId: string | undefined;
  let deadline: number | undefined;
  let waiting = "";
  let cancellation: Promise<void> | undefined;
  let removeInterrupt = () => {};
  const interrupted = new AbortController();
  const cancelCommand = `agent-bootstrap workplace update --target ${shellWord(repoRoot)} --cancel`;
  let rejectedBy: string[] = [];
  let backup: ReturnType<typeof workplaceMigrations>;
  let backupComplete = false;
  let candidateCommand: string;
  let nextCommand = currentCommand;
  let startCommand: string | undefined;

  async function plan() {
    old = await runningStatus(directory, request);
    if (!old.ready || old.stopping || !old.commit)
      throw new Error("workplace-running-version-unknown");
    const environmentDiff = workplaceEnvironmentDifferences(
      old.environment,
      host.env,
    );
    if (environmentDiff.length) {
      emit(`起動元と異なる環境変数 ${environmentDiff.join(", ")}`);
      throw new Error("workplace-launch-environment-mismatch");
    }
    const flags = parseWorkplaceArgs(old.args);
    if (flags.target !== repoRoot) throw new Error("workplace-target-mismatch");
    pinned = await candidateRelease(options.candidate, old.root);
    await assertWorkplaceUpdate(pinned.root, old.commit, pinned.commit);
    if (!(await workplaceOnOriginMain(pinned.root, pinned.commit)))
      emit(originMainWarning);
    candidateCommand = `bun --no-env-file --no-install ${shellWord(join(pinned.root, "bin/agent-bootstrap.ts"))}`;
    nextCommand = `${candidateCommand} doctor --target ${shellWord(repoRoot)}${flags.claudeAuth ? ` --claude-auth ${flags.claudeAuth}` : ""}`;
    startCommand = `${candidateCommand} workplace ${old.args.map(shellWord).join(" ")}`;
    const operation = newUpdate(old.commit, pinned.commit);
    return { operation, inspect: () => inspect(operation) };
  }

  function savePreflight(
    binding: string,
    facts: Awaited<ReturnType<typeof inspect>>["facts"],
  ) {
    try {
      saveWorkplacePreflight(directory, pinned.commit, binding, facts);
    } catch {
      emit("通知用の事前確認結果を保存できませんでした。");
    }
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
    const binding = workplacePreflightBinding(
      host.env,
      configDirectory,
      old.args,
    );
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
    if (
      binding !== workplacePreflightBinding(host.env, configDirectory, old.args)
    )
      throw new Error("workplace-config-changed");
    await assertPinned();
    savePreflight(binding, checked.facts);
    return { ...checked, migrations: backup.migrations, changed };
  }

  async function releaseAdmission(
    operation: UpdateOperation,
    reason: "cancelled" | "failed",
  ) {
    if (!drainRequested) return;
    const reply = await request(directory, "workplace.updateCancel", {
      instance: old.instance,
      id: operation.id,
      reason,
    });
    if ("error" in reply) {
      if (reply.error.code === "stale-confirmation") return;
      throw new Error(reply.error.code);
    }
    const { admission, warning } = reply.result as {
      admission?: WorkplaceUpdateStatus["admission"];
      warning?: string;
    };
    if (admission?.id === operation.id)
      throw new Error("workplace-drain-reopen-unconfirmed");
    if (warning) emit(warning);
  }

  async function assertIdle() {
    for (;;) {
      if (interrupted.signal.aborted)
        throw new Error("workplace-drain-cancelled");
      const status = await runningStatus(directory, request);
      if (status.instance !== old.instance || status.stopping)
        throw new Error("stale-confirmation");
      if (drainId) {
        const admission = status.admission;
        if (admission?.id !== drainId) {
          if (status.admissionWarning) emit(status.admissionWarning);
          const ended = status.admissionEnd;
          throw new Error(
            ended?.id === drainId && ended.reason === "expired"
              ? "workplace-drain-expired"
              : "workplace-drain-ended",
          );
        }
        rejectedBy = [...new Set([...status.blockers, ...admission.blockers])];
        const display = rejectedBy.join("、") || "実行中の仕事は終了しました";
        if (display !== waiting) {
          waiting = display;
          emit(`待っている仕事: ${display}`);
        }
      } else {
        if (status.revision !== old.revision)
          throw new Error("stale-confirmation");
        const held = vmJobHeld(host.env)
          .slots.filter(({ held }) => held)
          .map(({ slot }) => slot);
        rejectedBy = [
          ...status.blockers,
          ...(held.length ? [`使用中の VM 枠 ${held.join(", ")}`] : []),
        ];
        if (rejectedBy.length) throw new Error("workplace-busy");
      }
      if (!rejectedBy.length) {
        stopRevision = status.revision;
        return;
      }
      await delay(500);
    }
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
      if (old.admission) {
        emit(
          `入れ替えのために新しい仕事を止めています。期限 ${old.admission.deadline}\n取り消し ${cancelCommand}`,
        );
        if (old.admission.blockers.length)
          emit(`待っている仕事: ${old.admission.blockers.join("、")}`);
      }
      if (old.admissionWarning) emit(old.admissionWarning);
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
          deadline === undefined
            ? undefined
            : AbortSignal.any([
                interrupted.signal,
                AbortSignal.timeout(Math.max(1, deadline - Date.now())),
              ]),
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
    async beginDrain(operation) {
      if (!old.drainSupported) return;
      drainRequested = true;
      const reply = await request(directory, "workplace.updateBegin", {
        instance: old.instance,
        operation,
        owner: process.pid,
      });
      if ("error" in reply) throw new Error(reply.error.code);
      drainId = operation.id;
      const onInterrupt = () => {
        if (cancellation) return;
        interrupted.abort();
        cancellation = releaseAdmission(operation, "cancelled");
        void cancellation.catch(() => {});
      };
      process.on("SIGINT", onInterrupt);
      removeInterrupt = () => process.removeListener("SIGINT", onInterrupt);
      const status = await runningStatus(directory, request);
      if (status.admission?.id !== drainId)
        throw new Error("workplace-drain-ended");
      deadline = Date.parse(status.admission.deadline);
      emit(
        `入れ替えのために新しい仕事を止めています。期限 ${status.admission.deadline}\n取り消し Ctrl+C または別の端末から ${cancelCommand}`,
      );
    },
    async releaseDrain(operation) {
      removeInterrupt();
      if (cancellation) {
        try {
          await cancellation;
          return;
        } catch {
          return releaseAdmission(operation, "cancelled");
        }
      }
      await releaseAdmission(operation, "failed");
    },
    assertIdle,
    async test(variable) {
      await assertIdle();
      await assertPinned();
      if (drainId) await assertIdle();
      emit(`secrets test: ${variable}`);
      const retryTest = () =>
        emit(
          `原因を解消した後、候補版で検査を個別に実行できます。\n${candidateCommand} secrets test ${shellWord(variable)} --target ${shellWord(repoRoot)}`,
        );
      const result = await candidate
        .runSecretTest(pinned.root, candidateHost, variable, repoRoot)
        .catch((error: unknown) => {
          const failure = candidate.secretTestFailure(error, {
            doctorCommand: nextCommand,
          });
          emit(failure.message);
          emit(failure.next);
          retryTest();
          throw new Error(
            failure.vmBusy
              ? "workplace-vm-jobs-busy"
              : "workplace-secret-test-failed",
          );
        });
      if (result.pass) return;
      const { report, notes } = candidate.secretTestOutput(result);
      emit(report);
      for (const line of notes) emit(line);
      retryTest();
      throw new Error("workplace-secret-test-failed");
    },
    async recheck(initial) {
      if (drainId) await assertIdle();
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
      if (interrupted.signal.aborted) return "workplace-drain-cancelled";
      const reply = await request(directory, "workplace.updateStop", {
        confirm: "Workplace を終える",
        instance: old.instance,
        revision: stopRevision,
        operation,
        ...(drainId && { drain: true }),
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
      removeInterrupt();
    },
    async retryStop(reason) {
      if (
        !drainId ||
        ![
          "workplace-busy",
          "workplace-vm-jobs-busy",
          "workplace-publishing",
          "stale-confirmation",
        ].includes(reason)
      )
        return false;
      await delay(500);
      return true;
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
      if (!plan.migrations.length) return;

      // Only a migration of shared stores needs to exclude other VM jobs
      // while taking the backup. Another target may have started meanwhile.
      let unlock: (() => void) | undefined;
      if (backup.shared) {
        const deadline = Date.now() + 5000;
        unlock = tryIdleVmJobs(host.env);
        while (!unlock && Date.now() < deadline) {
          await delay(100);
          unlock = tryIdleVmJobs(host.env);
        }
        if (!unlock) {
          emit(
            "共有 DB を保存するには、VM 枠を使用中の仕事が終わる必要があります。",
          );
          throw new Error("workplace-shared-backup-vm-jobs-busy");
        }
      }
      let saved: string;
      try {
        saved = backupWorkplaceDatabases(directory, operation, backup.files);
      } catch {
        throw new Error("workplace-backup-failed");
      } finally {
        unlock?.();
      }
      backupComplete = true;
      emit(`切替前の DB バックアップ ${shellWord(saved)}`);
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
          const running = await runningStatus(directory, request).catch(
            () => undefined,
          );
          if (!running?.ready || running.stopping) continue;
          if (
            running.pid !== pid ||
            running.commit !== pinned.commit ||
            running.root !== pinned.root ||
            running.instance === old.instance
          )
            throw new Error("workplace-candidate-started-wrong-version");
          return {
            exited,
            reportReady() {
              emit(`Workplace を起動しました（${pinned.commit}）。`);
              if (running.resume.length)
                emit(
                  "「再開可能」は再開操作を受け付けるという意味で、停止原因が解消したことは保証しません。",
                );
              const details = new Map(
                running.resumeDetails?.map((detail) => [detail.ref, detail]),
              );
              for (const ref of running.resume) {
                emit(
                  `再開できる Task ${escapeTerminalControls(ref)}  ${candidateCommand} --target ${shellWord(repoRoot)} task-resume ${shellWord(ref)}`,
                );
                const detail = details.get(ref);
                if (!detail) continue;
                const { holdCode, heldAt, originalHold, repairDraft } = detail;
                emit(
                  `  停止理由 ${failureLabel(holdCode) ?? holdReason(holdCode)}  停止時刻 ${escapeTerminalControls(heldAt)}`,
                );
                if (originalHold) {
                  const { code, at } = originalHold;
                  const time = at
                    ? `  元の停止時刻 ${escapeTerminalControls(at)}`
                    : "";
                  emit(
                    `  元の停止理由 ${failureLabel(code) ?? holdReason(code)}${time}`,
                  );
                }
                if (repairDraft) {
                  if ("withheld" in repairDraft) {
                    emit("  修理案あり（伏せた）");
                  } else {
                    const title = escapeTerminalControls(repairDraft.title)
                      .replaceAll("「", "\\u300c")
                      .replaceAll("」", "\\u300d");
                    emit(
                      `  修理案 repair-drafts ID ${escapeTerminalControls(repairDraft.id)} 「${title}」`,
                    );
                  }
                }
              }
            },
          };
        }
        throw new Error("workplace-candidate-startup-timeout");
      } catch (error) {
        start.abort();
        throw error;
      }
    },
    report(code, state, output) {
      if (code === "workplace-drain-reopen-unconfirmed") {
        emit(
          `${code}  受付の再開を確認できません。Workplace のホームで「あなたの判断」にある「Workplace の更新」を探し、受付停止の期限を確認してください。必要なら ${cancelCommand} を実行してください。`,
        );
        return;
      }
      if (code === "workplace-ready-report-failed") {
        io.stderr.write(
          "警告: Workplace の起動後の案内を表示できませんでした。\n",
        );
        return;
      }
      if (code === "workplace-result-audit-failed" && state === "ready") {
        const message = `${code}  候補版の Workplace は稼働中です。入れ替え結果の監査を書き込めませんでした。`;
        if (output === "stderr") io.stderr.write(message + "\n");
        else emit(message);
        return;
      }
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
        if (backup?.migrations.length && !backupComplete) {
          emit(
            "切替前の DB バックアップは完了していません。保存が済むまで候補版を起動しないでください。",
          );
          emit(
            "旧ランチャーの停止、VM とリースの解放、ほかの DB 書き込み元の終了を確認してください。",
          );
          emit(
            "以下の既存 DB を、新しい非公開ディレクトリに SQLite の .backup で個別に保存すると、WAL の確定済み変更も含まれます。",
          );
          for (const { file } of backup.files) emit(`  ${shellWord(file)}`);
          emit(
            "例  sqlite3 -readonly /path/to/state.db \".backup '/path/to/private-backup/state.db'\"",
          );
          emit(
            "state.db と audit.sqlite の保存先は PRAGMA journal_mode=WAL で WAL モードにしてください。",
          );
          return;
        }
        emit(state === "starting" ? nextCommand : currentCommand);
        emit(
          "VM とリースの解放を確認してから、候補版を手動で起動してください。",
        );
        if (startCommand) emit(startCommand);
      }
    },
  });
}
