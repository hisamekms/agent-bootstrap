import { EnvironmentError } from "../environments/adapter.ts";
import {
  EnvironmentBuildBusyError,
  parseEnvironmentArgs,
  runEnvironmentCommand,
} from "./environment.ts";
import {
  configRoot,
  projectConfigDirectory,
  projectStateDirectory,
  privatePath,
  missing,
  loadConfig,
  projectName,
  hasEditableConfig,
  readLayer,
  userConfigPath,
  validateLocalHostChecks,
  writePrivateConfig,
} from "../config/layers.ts";
import { ActorConfigError, ConfigError, invalid } from "../config/messages.ts";
import { MsbHomeError, requireMsbHome } from "../config/msb-home.ts";
import { migrate } from "../config/migrate.ts";
import {
  addProject,
  approveProject,
  escapedJson,
  listProjects,
  moveProject,
  projectMissing,
  removeProject,
  requireProject,
} from "../config/projects.ts";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, readSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isRetiredWorkflowCommand,
  workflowV1Removed,
  workflowV1RemovedNext,
} from "../local-orchestrator/workflow-runtime.ts";
import { runCli, type CliIo } from "../local-orchestrator/cli.ts";
import { checkWorkplaceText } from "../local-orchestrator/credential-scan.ts";
import { OrchestratorStore } from "../local-orchestrator/store.ts";
import { runSecretTest } from "../local-orchestrator/secret-test.ts";
import {
  secretTestFailure,
  secretTestOutput,
} from "./secret-test-diagnostics.ts";
import { isSafeCredentialVariable } from "../sandbox-runtime.ts";
import { SiwcError, siwcProvider } from "../siwc.ts";
import {
  ClaudeConfigError,
  parseClaudeAuthMode,
  userStateDirectory,
  type ClaudeAuthMode,
} from "../local-orchestrator/claude-config.ts";
import {
  ClaudeRunError,
  claudeNext,
} from "../local-orchestrator/claude-errors.ts";
import {
  conciergeQuarantineNext,
  VolumeError,
  Volume,
} from "../volumes/volume.ts";
import { resolveTarget } from "../local-orchestrator/target.ts";
import { shellWord } from "../local-orchestrator/secret-test-record.ts";
import { applyConciergeVolume, hasVolumeChanges } from "./concierge-volume.ts";
import { parseConciergeArgs } from "../local-orchestrator/concierge.ts";
import {
  parseWorkplaceArgs,
  workplaceSignalExitCodes,
  workplaceSignals,
} from "../local-orchestrator/workplace.ts";
import {
  exitCodes,
  helpTopics,
  onboardingOutputs,
  operatorOutputs,
  renderAgentGuide,
  renderHelpTopic,
  workplaceUpdateHelp,
  type HelpTopic,
} from "./help.ts";
import { doctor, systemHost, type Host } from "./prerequisites.ts";
import {
  parseSandboxShell,
  runSandboxShell,
  sandboxShellPlan,
} from "./sandbox-shell.ts";
import {
  cancelWorkplaceUpdate,
  parseWorkplaceUpdateArgs,
  runWorkplaceUpdate,
} from "./workplace-update.ts";
import { applySetup, SetupError, setupPlan } from "./setup.ts";

type Exit = keyof typeof exitCodes;

export interface BootstrapIo extends CliIo {
  conciergeTTY: boolean;
  approvalTTY?: boolean;
  confirmProject?(question: string): Promise<string | undefined>;
  launch?(root: string, args: string[], json: boolean): Promise<boolean>;
  launchWorkplace?(root: string, args: string[]): Promise<number>;
}

async function diagnoseWorkflowV1(
  env: NodeJS.ProcessEnv,
  io: BootstrapIo,
  json: boolean,
) {
  const projects = [];
  for (const { name } of listProjects(env)) {
    let project: string | null = null;
    try {
      await checkWorkplaceText(undefined, name);
      project = name;
      const directory = projectStateDirectory(name, env);
      privatePath(directory, userStateDirectory(env));
      const report = OrchestratorStore.inspectWorkflowV1(
        join(directory, "state.db"),
      );
      if (report) {
        const entry = { project, status: "read" as const, ...report };
        await checkWorkplaceText(undefined, escapedJson(entry));
        projects.push(entry);
      } else projects.push({ project, status: "no-database" as const });
    } catch (error) {
      projects.push({
        project,
        status: missing(error)
          ? ("no-database" as const)
          : ("read-failed" as const),
      });
    }
  }
  if (json) io.stdout.write(`${escapedJson(projects)}\n`);
  else {
    if (!projects.length)
      io.stdout.write("登録済みのプロジェクトがありません。\n");
    for (const entry of projects) {
      if (entry.status !== "read") {
        io.stdout.write(`${entry.project ?? "［伏せ字］"}  ${entry.status}\n`);
        continue;
      }
      const { counts, legacyRecordsOnV2, issues, sideEffects } = entry;
      io.stdout.write(
        `${entry.project}  v1 Goal ${counts.goals} / Task ${counts.tasks}（未完了 ${counts.unfinishedTasks}） / 提案 ${counts.proposals}（未決 ${counts.pendingProposals}） / Goal PR ${counts.goalPullRequests} / 要照合 ${counts.sideEffects}\n`,
      );
      if (legacyRecordsOnV2.goals)
        io.stdout.write(
          `  v2 Goal の旧記録  統合提案 ${legacyRecordsOnV2.integrationProposals} / Goal 公開記録 ${legacyRecordsOnV2.goalPublishRecords} / Goal PR ${legacyRecordsOnV2.goalPullRequests} / Goal 自動マージ設定 ${legacyRecordsOnV2.goalAutoMergeSettings}\n`,
        );
      for (const issue of [...issues, ...sideEffects]) {
        const pr =
          issue.prNumber === undefined
            ? undefined
            : `PR ${issue.repository ?? ""}#${issue.prNumber}`;
        const refs = [
          issue.goal,
          issue.task,
          issue.dependency,
          pr,
          issue.proposalId,
        ].filter(Boolean);
        io.stdout.write(
          `  ${refs.join(" ")}  ${issue.message ?? issue.code}\n`,
        );
      }
    }
  }
  return projects.some(({ status }) => status === "read-failed") ? 1 : 0;
}

function launchSession(
  root: string,
  args: string[],
  json: boolean,
  forwardSignals = false,
  update?: { signal: AbortSignal; onSpawn(pid: number | undefined): void },
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        "--no-env-file",
        ...(update ? ["--no-install"] : []),
        join(root, "spike/local-orchestrator/concierge.ts"),
        ...args,
      ],
      {
        stdio: forwardSignals
          ? ["inherit", "inherit", "inherit", "ipc"]
          : json
            ? [0, 2, 2]
            : "inherit",
        // The launcher stops when this lifeline closes, so it cannot outlive
        // this CLI even after SIGKILL.
        ...(forwardSignals && {
          env: { ...process.env, AGENT_BOOTSTRAP_WORKPLACE_LIFELINE: "1" },
        }),
        // Route terminal signals through this CLI without interrupting the
        // launcher's backend cleanup subprocesses in the same process group.
        ...(forwardSignals ? { detached: true } : {}),
      },
    );
    const listeners = workplaceSignals.map((signal) => ({
      signal,
      forward: () => child.kill(signal),
    }));
    if (forwardSignals) {
      for (const { signal, forward } of listeners) process.on(signal, forward);
    }
    const stop = () => child.kill("SIGTERM");
    update?.onSpawn(child.pid);
    update?.signal.addEventListener("abort", stop, { once: true });
    if (update?.signal.aborted) stop();
    const finish = (code: number) => {
      update?.signal.removeEventListener("abort", stop);
      for (const { signal, forward } of listeners) process.off(signal, forward);
      resolve(code);
    };
    child.once("error", () => finish(1));
    child.once("close", (code, signal) => {
      finish(
        code ??
          (signal === "SIGHUP" || signal === "SIGTERM" || signal === "SIGINT"
            ? workplaceSignalExitCodes[signal]
            : 1),
      );
    });
  });
}

async function launch(root: string, args: string[], json: boolean) {
  return (await launchSession(root, ["--run", ...args], json)) === 0;
}

export function launchWorkplace(root: string, args: string[]) {
  return launchSession(root, ["workplace", ...args], false, true);
}

function includeJson(argv: readonly string[]) {
  const delimiter = argv.indexOf("--");
  const options = delimiter === -1 ? argv : argv.slice(0, delimiter);
  const json = options.includes("--json");
  return {
    json,
    args: [
      ...options.filter((arg) => arg !== "--json"),
      ...(delimiter === -1 ? [] : argv.slice(delimiter)),
    ],
  };
}

function claudeOptions(args: readonly string[]) {
  let target: string | undefined;
  let override: ClaudeAuthMode | undefined;
  const remaining: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--target") {
      const path = args[++index];
      if (
        target !== undefined ||
        !path ||
        path.startsWith("--") ||
        path.includes("\0")
      )
        throw new Error("usage");
      target = path;
    } else if (arg === "--claude-auth") {
      if (override !== undefined) throw new Error("usage");
      override = parseClaudeAuthMode(args[++index]);
    } else remaining.push(arg);
  }
  return { target, override, remaining };
}

export async function runBootstrap(
  argv: readonly string[],
  root: string,
  io: BootstrapIo,
  host: Host = systemHost,
): Promise<number> {
  const { args, json } = includeJson(argv);
  const print = (value: unknown) => io.stdout.write(`${escapedJson(value)}\n`);
  const hint = (next: string) => io.stderr.write(`next: ${next}\n`);
  const fail = (
    code: Exclude<Exit, 0>,
    error: string,
    next: string,
    details?: { code: string; key?: string },
  ) => {
    if (json) print({ error, next, ...details });
    else {
      io.stderr.write(
        `${details && details.code !== error ? `${details.code} ` : ""}${error}\n`,
      );
      hint(next);
    }
    return code;
  };
  const usage = () =>
    fail(
      2,
      "Invalid agent-bootstrap command or arguments.",
      "Run agent-bootstrap help --json for allowed commands and flags.",
    );

  const globalAuth = args[0] === "--claude-auth" ? args.splice(0, 2) : [];
  const leadingWorkplaceTarget =
    args[0] === "--target" && args[2] === "workplace" ? args.splice(0, 2) : [];
  const [command = "help", ...commandArgs] = args;
  const rest = [...commandArgs, ...globalAuth, ...leadingWorkplaceTarget];
  if (
    globalAuth.length &&
    !["doctor", "concierge", "workplace"].includes(command)
  )
    return usage();
  try {
    if (command === "help" || command === "--help" || command === "-h") {
      const [topic, ...extra] = rest;
      if (
        extra.length ||
        (topic && topic !== "--agent" && !Object.hasOwn(helpTopics, topic)) ||
        (topic === "--agent" && json)
      )
        return usage();
      if (json)
        print({
          topics: topic
            ? { [topic]: helpTopics[topic as HelpTopic] }
            : helpTopics,
          commands: {
            ...onboardingOutputs,
            ...operatorOutputs,
            workplace: {
              usage: `${onboardingOutputs.workplace.usage} | ${workplaceUpdateHelp.usage}`,
              json: `${onboardingOutputs.workplace.json} ${workplaceUpdateHelp.json}`,
            },
          },
          exitCodes,
        });
      else if (topic === "--agent") io.stdout.write(renderAgentGuide());
      else if (topic) {
        io.stdout.write(renderHelpTopic(topic as HelpTopic));
        if (topic === "workplace")
          io.stdout.write(`
agent-bootstrap ${workplaceUpdateHelp.usage}
${workplaceUpdateHelp.json}
`);
      } else
        io.stdout.write(
          `agent-bootstrap — Audited, sandboxed coding agents\n\nagent-bootstrap help <topic>\nTopics: ${Object.keys(helpTopics).join(", ")}\n\nRun agent-bootstrap help --agent for the full manual or agent-bootstrap help --json for the command schema.\nnext: agent-bootstrap help start\n`,
        );
      return 0;
    }

    if (command === "codex") {
      const [action, ...extra] = rest;
      if (extra.length || (action !== "authorize" && action !== "forget"))
        return usage();
      if (action === "authorize" && !(io.approvalTTY ?? io.isTTY))
        return fail(
          2,
          "Sign in with ChatGPT requires an operator terminal.",
          "Run agent-bootstrap codex authorize from a TTY.",
        );
      if (host.platform !== "darwin")
        throw new SiwcError(
          "siwc-unavailable",
          "Run this command on a macOS host with Keychain.",
        );

      const provider = siwcProvider({
        checkout: root,
        env: host.env,
        report: (message) =>
          (json ? io.stderr : io.stdout).write(`${message}\n`),
        warn: (message) => io.stderr.write(`${message}\n`),
      });
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.on("SIGINT", cancel);
      process.on("SIGTERM", cancel);
      try {
        if (action === "authorize") await provider.authorize(controller.signal);
        else if (await provider.forget())
          throw new SiwcError(
            "siwc-unavailable",
            "Disconnect Agent Bootstrap in ChatGPT settings.",
          );
      } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
      }
      if (json) print({ status: "ok" });
      return 0;
    }

    if (command === "secrets") {
      let options: ReturnType<typeof claudeOptions>;
      try {
        options = claudeOptions(rest);
      } catch {
        return usage();
      }
      const { target, override, remaining } = options;
      const [action, variable, ...extra] = remaining;
      if (
        action !== "test" ||
        !isSafeCredentialVariable(variable) ||
        override !== undefined ||
        extra.length
      )
        return usage();
      try {
        const report = await runSecretTest(root, host, variable, target);
        const output = secretTestOutput(report);
        io.stdout.write(`${output.report}\n`);
        for (const line of output.notes) io.stderr.write(`${line}\n`);
        if (!report.pass)
          hint(
            "Review the failed checks and run agent-bootstrap help secrets.",
          );
        return report.pass ? 0 : 1;
      } catch (error) {
        if (
          error instanceof ConfigError ||
          error instanceof ClaudeConfigError ||
          error instanceof MsbHomeError
        )
          throw error;
        const { message, next } = secretTestFailure(error, {
          showWaitReason: true,
        });
        return fail(1, message, next);
      }
    }

    if (command === "project") {
      const [action, name, option, value, ...extra] = rest;
      const arg = (value: string | undefined): value is string =>
        !!value && !value.startsWith("-") && !value.includes("\0");
      if (
        action === "add" &&
        arg(name) &&
        !extra.length &&
        (option === undefined || (option === "--name" && arg(value)))
      ) {
        print(addProject(name, value, host.env));
      } else if (action === "list" && rest.length === 1) {
        print(
          listProjects(host.env).map((project) => ({
            ...project,
            missing: projectMissing(project),
          })),
        );
      } else if (action === "show" && arg(name) && rest.length === 2) {
        const project = requireProject(name, host.env);
        print({ ...project, missing: projectMissing(project) });
      } else if (
        action === "move" &&
        arg(name) &&
        arg(option) &&
        rest.length === 3
      ) {
        print(moveProject(name, option, host.env));
      } else if (action === "remove" && arg(name) && rest.length === 2) {
        removeProject(name, host.env);
        print({ removed: true });
      } else if (action === "approve" && arg(name) && rest.length === 2) {
        await approveProject(name, host.env, {
          isTTY: io.approvalTTY ?? io.isTTY,
          write: (text) => (json ? io.stderr : io.stdout).write(text),
          confirm: async (question) =>
            io.confirmProject?.(question) ?? io.prompt(question),
        });
        print({ approved: true });
      } else return usage();
      return 0;
    }

    if (command === "config") {
      if (
        rest[0] !== "edit" ||
        (rest.length !== 1 &&
          (rest.length !== 3 || rest[1] !== "--project" || !rest[2]))
      )
        return usage();
      const editor = host.env.EDITOR;
      if (!editor)
        invalid(
          "editor",
          "Set EDITOR to choose a configuration editor.",
          "Set EDITOR and run agent-bootstrap config edit.",
        );
      const name = rest[2];
      if (name) requireProject(name, host.env);
      const directory = name
        ? projectConfigDirectory(name, host.env)
        : undefined;
      const path = directory
        ? join(directory, "local.json")
        : userConfigPath(host.env);
      const layer = directory ? "local" : "user";
      // Permit editing invalid JSON while preserving the file safety checks.
      if (!hasEditableConfig(path, configRoot(host.env), layer))
        writePrivateConfig(path, configRoot(host.env), { version: 1 }, true);
      const result = spawnSync(
        "/bin/sh",
        ["-c", editor + ' "$1"', "editor", path],
        { stdio: "inherit", env: host.env },
      );
      if (result.status !== 0)
        invalid(
          "editor",
          "The editor did not complete successfully.",
          "Check EDITOR and retry.",
        );
      const edited = readLayer(layer, directory, host.env, true);
      if (edited.hostChecks?.some(({ vmCount }) => vmCount > 0))
        validateLocalHostChecks(
          edited.hostChecks,
          readLayer("user", undefined, host.env),
          host.env,
          directory,
        );
      if (json) print({ edited: true });
      return 0;
    }

    if (command === "migrate") {
      if (
        rest.some(
          (path) => !path || path.startsWith("-") || path.includes("\0"),
        )
      )
        return usage();
      print(migrate(root, rest, host.env));
      return 0;
    }

    if (command === "environment") {
      let options: ReturnType<typeof parseEnvironmentArgs>;
      try {
        options = parseEnvironmentArgs(rest);
      } catch {
        return usage();
      }
      if (options.command === "build" && !options.allowNetwork)
        return fail(
          2,
          "Environment builds require --allow-network.",
          "Run agent-bootstrap help environment.",
        );
      await runEnvironmentCommand(options, root, host, io, print, json);
      return 0;
    }

    if (command === "doctor") {
      if (rest.includes("--workflow-v1")) {
        if (rest.length !== 1) return usage();
        return await diagnoseWorkflowV1(host.env, io, json);
      }
      let path: string | undefined;
      let override: ClaudeAuthMode | undefined;
      try {
        const options = claudeOptions(rest);
        if (options.remaining.length) return usage();
        ({ target: path, override } = options);
      } catch {
        return usage();
      }
      const { checks, first } = await doctor(root, host, path, false, override);
      const next = first
        ? first.fix.join(" && ") || first.detail
        : path === undefined
          ? "Run agent-bootstrap doctor --target <path> or agent-bootstrap concierge."
          : "Run agent-bootstrap concierge --target <path> with the same target.";
      if (json) print(checks);
      else {
        const width = Math.max(...checks.map(({ id }) => id.length));
        io.stdout.write(`${"CHECK".padEnd(width)}  STATUS   DETAIL\n`);
        for (const { id, status, detail, fix, effective, code } of checks) {
          io.stdout.write(
            `${id.padEnd(width)}  ${status.padEnd(7)}  ${code ? `${code} ` : ""}${detail}${fix.length ? ` next: ${fix.join(" && ")}` : ""}\n`,
          );
          if (effective) io.stdout.write(escapedJson(effective) + "\n");
        }
      }
      hint(next);
      return first ? 3 : 0;
    }

    if (command === "sandbox") {
      let options: ReturnType<typeof parseSandboxShell>;
      try {
        options = parseSandboxShell(rest);
        if (json && options.run) return usage();
      } catch {
        return usage();
      }
      if (options.run && !io.conciergeTTY)
        return fail(
          1,
          "Sandbox shell requires an operator terminal.",
          "Run agent-bootstrap sandbox shell --run from a TTY.",
        );
      try {
        const prepared = await sandboxShellPlan(root, host.env, options);
        print(prepared.plan);
        if (options.run) {
          const { id, outcome } = await runSandboxShell(host, prepared);
          print({ id, outcome });
          if (outcome !== "ok")
            return fail(
              1,
              "Sandbox shell did not complete successfully.",
              "Check the invocation in the audit database shown above.",
            );
        }
        return 0;
      } catch (error) {
        if (error instanceof ConfigError || error instanceof MsbHomeError)
          throw error;
        return fail(
          1,
          "Sandbox shell could not be prepared or run.",
          "Check the profile, Microsandbox home, mount directories and audit path. See agent-bootstrap help troubleshoot.",
        );
      }
    }

    if (command === "setup") {
      const options = (() => {
        try {
          return claudeOptions(rest);
        } catch {
          return undefined;
        }
      })();
      if (
        !options ||
        options.override !== undefined ||
        options.remaining.length !== new Set(options.remaining).size ||
        options.remaining.some(
          (arg) => !["--allow-network", "--yes", "--profiles"].includes(arg),
        )
      )
        return usage();
      const allowNetwork = rest.includes("--allow-network");
      const yes = rest.includes("--yes");
      const plan = await setupPlan(
        root,
        rest.includes("--profiles"),
        host.env,
        options.target,
        host.actorHarnesses,
      ).catch((error: unknown) => {
        if (error instanceof ConfigError || error instanceof SetupError)
          throw error;
        throw new SetupError(
          "The setup plan could not load the required profile lock.",
          "Restore the checked-in lock and matching recipes.",
          3,
        );
      });
      const volume = plan.conciergeVolume;
      const prepareVolume = hasVolumeChanges(volume);
      const setupCommand = `agent-bootstrap setup${options.target ? ` --target ${shellWord(options.target)}` : ""}`;
      const networkFlag = ` --allow-network${rest.includes("--profiles") ? " --profiles" : ""}`;
      if (prepareVolume && host.platform !== "darwin")
        return fail(
          1,
          "Preparing an encrypted Concierge volume requires macOS and Keychain.",
          `Run ${setupCommand}${allowNetwork ? networkFlag : ""} on the macOS host.`,
        );
      const actions = [
        ...(volume?.writeDefinition
          ? ["add the Concierge volume definition to the user config"]
          : []),
        ...(volume?.writeMount
          ? ["add a Concierge rw mount to local.json"]
          : []),
        ...(volume?.createImage
          ? ["create an encrypted disk image and a Keychain item"]
          : []),
        ...(allowNetwork
          ? ["authorize network access and build VM images"]
          : []),
      ].join(", ");
      if (yes && actions)
        io.stderr.write(
          `Warning: use --yes only with explicit operator authorization to ${actions}.\n`,
        );
      if (prepareVolume && !yes && !io.isTTY) {
        const next = `Review the plan, then run ${setupCommand}${allowNetwork ? networkFlag : ""} from an operator terminal or pass --yes with operator authorization.`;
        print({ mode: "plan", ...plan, next });
        if (!json) hint(next);
        return allowNetwork ? 1 : 0;
      }
      if ((allowNetwork || prepareVolume) && !yes) {
        if (!io.isTTY)
          return fail(
            1,
            "Setup requires a terminal confirmation or explicit --yes.",
            "Review agent-bootstrap setup --json and obtain operator authorization.",
          );
        io.stderr.write(`${JSON.stringify(plan, null, 2)}\n`);
        if ((await io.prompt(`Type "setup" to ${actions}: `)) !== "setup")
          return fail(
            1,
            "Setup confirmation did not match.",
            `Review the plan and rerun ${setupCommand}${allowNetwork ? networkFlag : ""} when ready.`,
          );
      }
      const conciergeVolume =
        volume && options.target && (prepareVolume || yes || io.isTTY)
          ? await applyConciergeVolume(
              await resolveTarget(options.target, root, host.env, {
                readonly: true,
              }),
              host,
              volume,
            )
          : undefined;
      if (!allowNetwork && !conciergeVolume) {
        const next = `Review the plan, then run ${setupCommand}${networkFlag} when authorized.`;
        print({ mode: "plan", ...plan, next });
        if (!json) hint(next);
        return 0;
      }
      const result = allowNetwork
        ? await applySetup(root, host, plan, allowNetwork)
        : {};
      const doctor = `agent-bootstrap doctor${options.target ? ` --target ${shellWord(options.target)}` : ""}`;
      const next = allowNetwork
        ? `Provision the Claude API Keychain item from an operator terminal if needed, then run ${doctor}.`
        : `Run ${doctor}. To prepare missing guest artifacts and images, review ${setupCommand}${networkFlag}.`;
      print({
        mode: "applied",
        ...plan,
        result: { ...result, ...(conciergeVolume && { conciergeVolume }) },
        next,
      });
      if (!json) hint(next);
      return 0;
    }

    if (command === "volume") {
      let options: ReturnType<typeof claudeOptions>;
      try {
        options = claudeOptions(rest);
      } catch {
        return usage();
      }
      const { target: path, override, remaining } = options;
      const [action, name, ...extra] = remaining;
      if (
        override ||
        !name ||
        !projectName.test(name) ||
        !["status", "attach", "detach", "init", "shell"].includes(
          action ?? "",
        ) ||
        (action !== "shell" && path !== undefined) ||
        (extra.length &&
          !(
            action === "detach" &&
            extra.length === 1 &&
            extra[0] === "--force"
          ))
      )
        return usage();
      if (action === "shell") {
        if (json) return usage();
        if (!io.conciergeTTY)
          return fail(
            1,
            "An operator terminal is required.",
            "Run agent-bootstrap volume shell from a TTY.",
          );
        const target = await resolveTarget(path, root, host.env);
        const { config, user } = loadConfig(host.env, target.configDirectory);
        if (!Object.hasOwn(config.mounts ?? {}, name))
          invalid(
            "mounts",
            "The selected mount is undefined.",
            "Select a mount from the effective configuration.",
          );
        await requireMsbHome(host.env, user);
        const launchArgs = ["--volume-shell", name];
        if (path) launchArgs.push("--target", path);
        if (!(await (io.launch ?? launch)(root, launchArgs, false)))
          return fail(
            1,
            "Volume shell failed.",
            "Review the terminal output and run agent-bootstrap doctor.",
          );
        print({ status: "ok" });
        return 0;
      }
      const { config } = loadConfig(host.env);
      const definition = config.volumes?.[name];
      if (!definition)
        invalid(
          "volumes",
          "The selected volume is undefined.",
          "Define the volume in the user config.",
        );
      const volume = new Volume(
        definition,
        userStateDirectory(host.env),
        undefined,
        { volume: name },
      );
      if (action === "status") {
        const status = volume.status();
        print(status);
        if (status.quarantine) hint(conciergeQuarantineNext);
        if (status.stale)
          hint(
            `Run agent-bootstrap doctor and confirm no VM is running before using agent-bootstrap volume detach ${name} --force.`,
          );
        return 0;
      }
      if (action === "init") volume.init();
      if (action === "attach") volume.attach();
      if (action === "detach") volume.detach(extra[0] === "--force");
      print({ status: "ok" });
      return 0;
    }

    if (command === "concierge") {
      let path: string | undefined;
      let override: ClaudeAuthMode | undefined;
      try {
        if (rest.includes("--run") || rest.includes("--volume-shell"))
          return usage();
        ({ target: path, claudeAuth: override } = parseConciergeArgs(rest));
      } catch {
        return usage();
      }
      if (!io.conciergeTTY)
        return fail(
          1,
          "Concierge requires an operator terminal.",
          "Run agent-bootstrap concierge from a TTY with OSC 52 clipboard access disabled.",
        );
      const { first } = await doctor(root, host, path, true, override);
      if (first)
        return fail(
          3,
          "Concierge prerequisites are missing.",
          first.fix.join(" && ") ||
            "Run agent-bootstrap doctor with the same target.",
          first.code
            ? { code: first.code, ...(first.key ? { key: first.key } : {}) }
            : undefined,
        );
      if (!(await (io.launch ?? launch)(root, rest, json)))
        return fail(
          1,
          "Concierge launcher failed.",
          "Review the terminal transcript and run agent-bootstrap help troubleshoot.",
        );
      const next =
        "Run agent-bootstrap status using the same target or restart Concierge with --continue.";
      if (json) print({ status: "ok", next });
      else hint(next);
      return 0;
    }

    if (command === "workplace") {
      if (json) return usage();
      if (rest[0] === "update") {
        let update: ReturnType<typeof parseWorkplaceUpdateArgs>;
        try {
          update = parseWorkplaceUpdateArgs(rest.slice(1));
        } catch {
          return usage();
        }
        if (!io.conciergeTTY)
          return fail(
            1,
            "Workplace update requires an operator terminal.",
            "Run agent-bootstrap help workplace for usage.",
          );
        if ("cancel" in update)
          return cancelWorkplaceUpdate(update.target, root, host, io);
        return runWorkplaceUpdate(
          update,
          root,
          host,
          io,
          (checkout, flags, signal) => {
            let pid: number | undefined;
            const exited = launchSession(
              checkout,
              ["workplace", ...flags],
              false,
              true,
              {
                signal,
                onSpawn: (child) => {
                  pid = child;
                },
              },
            );
            return { pid, exited };
          },
        );
      }
      let flags: ReturnType<typeof parseWorkplaceArgs>;
      try {
        flags = parseWorkplaceArgs(rest);
      } catch (error) {
        // Show the specific reason for a malformed dev-bridge option value.
        if (error instanceof Error && error.message.startsWith("--dev-bridge-"))
          return fail(
            2,
            error.message,
            "Run agent-bootstrap help workplace for usage.",
          );
        return usage();
      }
      const { first } = await doctor(
        root,
        host,
        flags.target,
        true,
        flags.claudeAuth,
      );
      if (first)
        return fail(
          3,
          "Workplace prerequisites are missing.",
          first.fix.join(" && ") ||
            "Run agent-bootstrap doctor with the same target.",
          first.code
            ? { code: first.code, ...(first.key ? { key: first.key } : {}) }
            : undefined,
        );
      return await (io.launchWorkplace ?? launchWorkplace)(root, rest);
    }

    let index = 0;
    while (
      ["--db", "--target", "--repo", "--all-targets"].includes(
        args[index] ?? "",
      )
    )
      index += args[index] === "--all-targets" ? 1 : 2;
    if (isRetiredWorkflowCommand(args[index], args[index + 1]))
      return fail(1, workflowV1Removed, workflowV1RemovedNext, {
        code: workflowV1Removed,
      });
    const operator = args[index] as keyof typeof operatorOutputs;
    if (
      !Object.hasOwn(operatorOutputs, operator) ||
      (operator === "watch" && json)
    )
      return usage();

    const output = operatorOutputs[operator];
    let error = "";
    let report = "";
    const records: unknown[] = [];
    const isReport = operator === "analyze" || operator === "denials";
    const code = await runCli(
      args,
      {
        ...io,
        stderr: {
          write(message) {
            error ||= message.trim();
            if (isReport) io.stderr.write(message);
          },
        },
        ...(json && {
          json(serialized: string) {
            records.push(JSON.parse(serialized));
            if (io.isTTY) io.stderr.write(`${serialized}\n`);
          },
          stdout: {
            write(message: string) {
              if (isReport) report += message;
              else io.stderr.write(message);
            },
          },
        }),
      },
      root,
      host.env,
    );
    if (code === 2) return usage();
    if (code === 1) {
      if (json && report) io.stderr.write(report);
      const [detail, action] = error.split("\nnext: ");
      if (action)
        return fail(
          1,
          detail!,
          action,
          detail === workflowV1Removed
            ? { code: workflowV1Removed }
            : undefined,
        );
      return fail(
        1,
        !isReport && error ? error : "Local orchestrator command failed.",
        isReport
          ? "Check the target and DuckDB prerequisites with agent-bootstrap help performance."
          : `Check agent-bootstrap help --json for ${operator}.`,
      );
    }
    if (json)
      print(
        isReport
          ? { report }
          : operator === "reconcile"
            ? records.at(-1)
            : records.length === 2
              ? { preview: records[0], result: records[1] }
              : records.length === 1
                ? records[0]
                : { updated: true },
      );
    if (operator !== "watch") hint(output.next);
    return 0;
  } catch (error) {
    if (error instanceof EnvironmentBuildBusyError)
      return fail(1, error.message, "Retry after the build finishes.", {
        code: error.code,
      });
    if (error instanceof EnvironmentError)
      return fail(
        1,
        error.gatewayStopped
          ? `${error.code} (egress gateway stopped: ${error.gatewayStopped})`
          : error.code,
        "Run agent-bootstrap help environment.",
        {
          code: error.code,
          ...(error.gatewayStopped && { gatewayStopped: error.gatewayStopped }),
        },
      );
    if (error instanceof ActorConfigError)
      return fail(1, error.message, error.next, {
        code: error.code,
        key: error.key,
      });
    if (error instanceof SiwcError)
      return fail(1, error.code, error.next, { code: error.code });
    if (error instanceof ConfigError || error instanceof MsbHomeError)
      return fail(1, error.message, error.next);
    if (error instanceof ClaudeConfigError)
      return fail(
        1,
        error.message,
        "Review the private Claude config.json and run agent-bootstrap doctor.",
      );
    if (error instanceof VolumeError) return fail(1, error.message, error.next);
    if (error instanceof ClaudeRunError)
      return fail(1, error.code, claudeNext(error.code));
    if (error instanceof SetupError)
      return fail(error.code, error.message, error.next);
    return fail(
      1,
      "Agent-bootstrap command failed.",
      `Run agent-bootstrap help ${command === "setup" ? "setup" : "troubleshoot"}.`,
    );
  }
}

export function terminalIo(json: boolean): BootstrapIo {
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    isTTY:
      process.stdin.isTTY === true &&
      (json ? process.stderr : process.stdout).isTTY === true,
    approvalTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
    async confirmProject(question) {
      let fd: number | undefined;
      try {
        fd = openSync("/dev/tty", "r+");
        writeFileSync(fd, question);
        const byte = Buffer.alloc(1);
        let answer = "";
        for (;;) {
          if (readSync(fd, byte) !== 1) return undefined;
          if (byte[0] === 10) return answer;
          if (answer.length > 48) return undefined;
          answer += byte.toString("latin1");
        }
      } catch {
        return undefined;
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
    conciergeTTY:
      process.stdin.isTTY === true &&
      process.stderr.isTTY === true &&
      (json || process.stdout.isTTY === true),
    async prompt(question, signal) {
      if (signal?.aborted) return undefined;
      const { createInterface } = await import("node:readline");
      const rl = createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      const close = () => rl.close();
      signal?.addEventListener("abort", close, { once: true });
      if (signal) rl.once("SIGINT", () => process.emit("SIGINT"));
      try {
        return await new Promise((resolve) => {
          rl.once("close", () => resolve(undefined));
          rl.question(question, resolve);
        });
      } finally {
        signal?.removeEventListener("abort", close);
        rl.close();
      }
    },
  };
}

export function bootstrapMain(argv: string[], root: string) {
  return runBootstrap(argv, root, terminalIo(includeJson(argv).json));
}
