import {
  workflowConfigurationError,
  workflowV1Removed,
} from "../local-orchestrator/workflow-runtime.ts";
import { requireV2Publish } from "../publish/tasks.ts";
import { vmJobHeld } from "../local-orchestrator/vm-job.ts";
import { OrchestratorStore } from "../local-orchestrator/store.ts";
import { environmentDoctor, type EnvironmentStatus } from "./environment.ts";
import {
  codexExecutorOptions,
  readCodexExecutor,
  selectsCodex,
} from "../local-orchestrator/codex-executor.ts";
import type { LocalActorHarnesses } from "../actors.ts";
import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { userInfo } from "node:os";
import {
  ClaudeConfigError,
  loadClaudeConfig,
  userStateDirectory,
  validService,
  type ClaudeAuthMode,
} from "../local-orchestrator/claude-config.ts";
import {
  conciergeQuarantineNext,
  Volume,
  VolumeError,
} from "../volumes/volume.ts";
import {
  loadConfig,
  hasConciergeSecret,
  targetVerificationProfile,
  missing,
  privatePath,
  readLayer,
  type Layer,
  type VolumeDefinition,
} from "../config/layers.ts";
import { ConfigError } from "../config/messages.ts";
import type { HostCheckDeclaration } from "../local-orchestrator/host-checks.ts";
import { resolveMsbHome, type MsbHomeResolution } from "../config/msb-home.ts";
import {
  conciergeSecretTestMissing,
  conciergeSecretTestNext,
  hasConciergeSecretTestPass,
  hasSecretTestPass,
  secretCommitMessageRequired,
  secretTestCommand,
  shellWord,
} from "../local-orchestrator/secret-test-record.ts";
import { CLAUDE_CODE } from "../claude-code.ts";
import {
  driftWarning,
  escapedJson,
  listProjects,
  projectMissing,
} from "../config/projects.ts";
import { ALPINE_3_23, BUN_VERSION } from "../image-recipes.ts";
import {
  hasLegacyState,
  rejectLegacyState,
  resolveConfigTarget,
  resolveTarget,
} from "../local-orchestrator/target.ts";
import {
  MISE_DUCKDB,
  MISE_FLAGS,
  MISE_MSB,
  MSB_TOOL,
  offlineMiseEnv,
} from "../mise-tools.ts";
import {
  lockedBaseImage,
  parseProfileLock,
  profileCatalog,
  PROFILE_LOCK_PATH,
  type ProfileLock,
} from "../profile-lock.ts";
import {
  allProfiles,
  artifactStatus,
  artifacts,
  defaultProfiles,
} from "./artifacts.ts";
import { siwcGrantPresence, siwcGrantSavedAt } from "../siwc.ts";
import {
  authExpiryStage,
  authExpiryTiming,
  authNoticeStatus,
} from "../local-orchestrator/auth-notices.ts";

export type Status = "ok" | "missing" | "wrong" | "skipped";

export interface Check {
  environment?: EnvironmentStatus;
  effective?: { sources: Record<string, Layer | Layer[] | "env" | "default"> };
  actorHarnesses?: LocalActorHarnesses;
  code?: string;
  key?: string;
  id: string;
  status: Status;
  detail: string;
  fix: string[];
  needsNetwork: boolean;
  needsHuman: boolean;
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr?: string;
}

export interface Host {
  platform: string;
  arch: string;
  bun: string;
  env: NodeJS.ProcessEnv;
  actorHarnesses?: LocalActorHarnesses;
  openVolume?(
    definition: VolumeDefinition,
    state: string,
    name: string,
  ): Volume;
  command(
    file: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<CommandResult>;
  fetch: typeof fetch;
}

export const systemHost: Host = {
  platform: process.platform,
  arch: process.arch,
  bun: process.versions.bun ?? "",
  env: process.env,
  openVolume: (definition, state, name) =>
    new Volume(definition, state, undefined, { volume: name }),
  command(file, args, env, timeout = 15_000, signal) {
    // Always discard Keychain metadata too. Never request the password.
    if (file === "/usr/bin/security") {
      return new Promise((resolve) => {
        const probe = spawn(file, args, {
          env,
          stdio: "ignore",
          timeout,
          killSignal: "SIGKILL",
        });
        probe.once("error", () => resolve({ code: null, stdout: "" }));
        probe.once("close", (code) => resolve({ code, stdout: "" }));
      });
    }
    return new Promise((resolve) => {
      execFile(
        file,
        args,
        { env, timeout, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, signal },
        (error, stdout, stderr) =>
          resolve({
            code: error
              ? typeof error.code === "number"
                ? error.code
                : null
              : 0,
            stdout,
            stderr,
          }),
      );
    });
  },
  fetch: globalThis.fetch,
};

export const install = "bun install --frozen-lockfile --ignore-scripts";
export const provisionKeychain =
  'security add-generic-password -s agent-bootstrap-claude -a "$(id -un)" -w';
export const configureClaude = ["agent-bootstrap config edit"];
const setup = "agent-bootstrap setup --allow-network";

export function check(
  id: string,
  status: Status,
  detail: string,
  fix: string[] = [],
  needsNetwork = false,
  needsHuman = false,
): Check {
  return {
    id,
    status,
    detail,
    fix: status === "ok" ? [] : fix,
    needsNetwork: status !== "ok" && needsNetwork,
    needsHuman: status !== "ok" && needsHuman,
  };
}

async function declaredHostCheck(
  declaration: HostCheckDeclaration,
): Promise<Check> {
  const {
    name,
    argv: [command],
    triggers,
    vmCount,
    env,
    keychain,
  } = declaration;
  const commandInfo = await stat(command).catch(() => undefined);
  const executable =
    commandInfo?.isFile() &&
    (await access(command, constants.X_OK).then(
      () => true,
      () => false,
    ));
  const home = env?.MSB_HOME;
  const homeInfo = home ? await stat(home).catch(() => undefined) : undefined;
  const status =
    !commandInfo || (home && !homeInfo)
      ? "missing"
      : !executable || (homeInfo && !homeInfo.isDirectory())
        ? "wrong"
        : "ok";
  const commandStatus = !commandInfo
    ? "missing or inaccessible"
    : executable
      ? "exists and is executable"
      : "exists and is not executable";
  const homeStatus = homeInfo?.isDirectory()
    ? "exists"
    : homeInfo
      ? "exists and is not a directory"
      : home === undefined
        ? "undeclared"
        : "missing or inaccessible";
  const items = keychain?.length
    ? ` Keychain items ${keychain.map(({ service }) => escapedJson(service)).join(", ")}.`
    : "";
  return check(
    `host-check-${name}`,
    status,
    `${escapedJson(command)} ${commandStatus}. Triggers ${triggers?.length ?? 0}. vmCount ${vmCount}. MSB_HOME ${homeStatus}.${items}`,
  );
}

export function msbHomeCheck(home: MsbHomeResolution): Check {
  const source = `(source: ${home.source})`;
  return "path" in home
    ? check(
        "msb-home",
        "ok",
        `The Microsandbox home is an accessible directory ${source}.`,
      )
    : check(
        "msb-home",
        home.status,
        `${home.detail} ${source}`,
        home.fix,
        false,
        true,
      );
}

export function readLock(root: string): Promise<ProfileLock> {
  return readFile(join(root, PROFILE_LOCK_PATH), "utf8").then(parseProfileLock);
}

export async function imageStatus(
  host: Host,
  home: string,
  reference: string,
): Promise<Status> {
  const result = await msb(host, home, [
    "image",
    "inspect",
    "--format",
    "json",
    reference,
  ]);
  if (result.code === null) return "skipped";
  if (result.code !== 0)
    return result.stderr?.includes(`error: image not found: ${reference}`)
      ? "missing"
      : "skipped";
  try {
    return JSON.parse(result.stdout)?.digest ===
      reference.slice(reference.lastIndexOf("@") + 1)
      ? "ok"
      : "wrong";
  } catch {
    return "wrong";
  }
}

export function msb(
  host: Host,
  home: string,
  args: string[],
  timeout?: number,
) {
  return host.command(
    "mise",
    [...MISE_MSB, ...args],
    { ...offlineMiseEnv(host.env), MSB_HOME: home },
    timeout,
  );
}

export async function checkoutDependenciesInstalled(root: string) {
  const manifest = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  const dependencyStatuses = await Promise.all(
    Object.keys({ ...manifest.dependencies, ...manifest.devDependencies }).map(
      async (name) =>
        (
          await stat(join(root, "node_modules", name, "package.json")).catch(
            () => undefined,
          )
        )?.isFile(),
    ),
  );
  return dependencyStatuses.every(Boolean);
}

export async function hostChecks(root: string, host: Host) {
  const { env } = host;
  const checks: Check[] = [];
  checks.push(
    host.platform === "darwin" && host.arch === "arm64"
      ? check("platform", "ok", "macOS arm64")
      : check(
          "platform",
          "wrong",
          "Run the local orchestrator on an Apple silicon Mac.",
          [],
          false,
          true,
        ),
  );
  checks.push(
    check(
      "bun",
      host.bun === BUN_VERSION ? "ok" : "wrong",
      `Required Bun ${BUN_VERSION}.`,
      [`mise install bun@${BUN_VERSION}`],
      true,
      true,
    ),
  );

  const miseEnv = offlineMiseEnv(env);
  const mise = await host.command("mise", ["--version"], miseEnv);
  checks.push(
    check(
      "mise",
      mise.code === 0 ? "ok" : "missing",
      mise.code === 0
        ? "mise is available."
        : "mise is required to run the pinned Microsandbox.",
      ["brew install mise"],
      true,
      true,
    ),
  );

  const installPath =
    mise.code === 0
      ? await host.command("mise", [...MISE_FLAGS, "where", MSB_TOOL], miseEnv)
      : undefined;
  const expectedVersion = MSB_TOOL.split("@")[1];
  const version =
    installPath?.code === 0 && isAbsolute(installPath.stdout.trim())
      ? await host.command("mise", [...MISE_MSB, "--version"], miseEnv)
      : undefined;
  checks.push(
    check(
      "microsandbox",
      !installPath
        ? "skipped"
        : !version
          ? "missing"
          : version.code === 0 &&
              version.stdout.trim() === `msb ${expectedVersion}`
            ? "ok"
            : "wrong",
      !installPath
        ? "Install mise before checking Microsandbox."
        : `Required local Microsandbox ${expectedVersion}.`,
      [`mise --no-config --no-env --no-hooks install ${MSB_TOOL}`],
      true,
      true,
    ),
  );

  const installed = await checkoutDependenciesInstalled(root);
  checks.push(
    check(
      "dependencies",
      installed ? "ok" : "missing",
      installed
        ? "Checkout dependencies are installed."
        : "Install the checkout dependencies from bun.lock.",
      [install],
      true,
      true,
    ),
  );
  return checks;
}

export async function doctor(
  root: string,
  host: Host,
  path?: string,
  concierge = false,
  override?: ClaudeAuthMode,
  options?: { workplaceUpdate?: boolean },
) {
  const configRead = { readonly: options?.workplaceUpdate === true };
  const checks = await hostChecks(root, host);
  const required = new Set(checks.map(({ id }) => id));
  function add(item: Check, isRequired = true) {
    checks.push(item);
    if (isRequired) required.add(item.id);
  }

  const profiles = concierge ? ["concierge"] : allProfiles;
  const lock = await readLock(root).catch(() => undefined);
  const hasProfiles =
    !!lock &&
    defaultProfiles.every((name) => lock.profiles[name] !== undefined);
  add(
    check(
      "profile-lock",
      hasProfiles ? "ok" : "wrong",
      hasProfiles
        ? "The checked-in lock validates against the pinned recipes."
        : "Restore the checked-in profile lock and matching recipes.",
      [],
      false,
      true,
    ),
  );

  const baseImage = lockedBaseImage(ALPINE_3_23.reference, lock);
  let verifyProfile: string | undefined;
  let layers: ReturnType<typeof loadConfig> | undefined;
  let configurationError = false;
  let secretTestTarget = path ?? root;
  try {
    const legacyRecovery =
      !concierge && path === undefined && (await hasLegacyState(root));
    // Report pending migration while inspecting the user-owned volume.
    if (legacyRecovery) {
      add(
        check(
          "migration",
          "wrong",
          "Legacy local orchestrator state requires migration.",
          ["agent-bootstrap migrate"],
        ),
      );
    } else await rejectLegacyState(root);
    const state = userStateDirectory(host.env);
    try {
      privatePath(state, state);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    const projects = legacyRecovery ? [] : listProjects(host.env, configRead);
    for (const project of projects) {
      if (projectMissing(project))
        add(
          check(
            `project-${project.name}`,
            "wrong",
            "The registered Git directory is missing.",
            [`agent-bootstrap project move ${project.name} <path>`],
            false,
            true,
          ),
          !concierge,
        );
    }
    const target = concierge
      ? await resolveTarget(path, root, host.env, configRead)
      : legacyRecovery
        ? undefined
        : await resolveConfigTarget(path, root, host.env, configRead);
    const job = target
      ? OrchestratorStore.inspectHostCheckJob(
          join(target.directory, "state.db"),
          { readonlySnapshot: options?.workplaceUpdate === true },
        )
      : null;
    if (job?.status === "tampered") {
      add(
        check(
          "host-check-tampered",
          "wrong",
          `Tampering detected after host check ${escapedJson(job.name)} (approval ${job.proposalId}). The target is blocked.`,
          [
            "Inspect the target configuration and approval state, then open Workplace and clear the tampered host check from Task detail.",
          ],
          false,
          true,
        ),
        false,
      );
    }
    if (job?.status === "host-fault") {
      add(
        check(
          "host-check-fault",
          "wrong",
          `Host check ${escapedJson(job.name)} failed with ${escapedJson(job.fault ?? "unknown")}${job.signal ? `, signal ${escapedJson(job.signal)}` : ""} (approval ${job.proposalId}). The target is blocked.`,
          [
            "Resolve the fault, then open Workplace and clear the host check from Task detail.",
          ],
          false,
          true,
        ),
        false,
      );
    }
    layers = loadConfig(
      host.env,
      target?.configDirectory,
      host.actorHarnesses,
      configRead,
    );
    if (target) {
      const { config, local, approved } = layers;
      const retired = workflowConfigurationError(
        config.workflow,
        target.project.name,
      );
      if (retired) {
        add({
          ...check(
            "workflow",
            "wrong",
            retired.message,
            [retired.next],
            false,
            true,
          ),
          code: workflowV1Removed,
          key: "workflow",
        });
      } else {
        add(
          check(
            "workflow",
            "ok",
            config.workflow === "v2"
              ? "Workflow v2 (compatibility input in private local.json; the workflow key can be omitted)."
              : "Workflow v2 (default).",
          ),
          false,
        );
        try {
          requireV2Publish(
            true,
            config.verification,
            config.publish,
            approved?.config.checks,
            local.checks,
          );
        } catch (error) {
          if (!(error instanceof ConfigError)) throw error;
          add(
            check(
              "workflow-v2-prerequisites",
              "wrong",
              error.message,
              [error.next],
              false,
              true,
            ),
            concierge,
          );
        }
      }
      const ignored = [
        ...(local.concierge && Object.hasOwn(local.concierge, "actions")
          ? ["concierge.actions"]
          : []),
        ...(local.publish && Object.hasOwn(local.publish, "autoMerge")
          ? ["publish.autoMerge"]
          : []),
      ];
      if (ignored.length)
        add(
          check(
            "workflow-compatibility",
            "skipped",
            `Workflow v2 ignores ${ignored.join(", ")} in private local.json.`,
            [
              `Remove the unused keys with agent-bootstrap config edit --project ${target.project.name}.`,
            ],
          ),
          false,
        );
      try {
        const report = OrchestratorStore.inspectWorkflowV1(
          join(target.directory, "state.db"),
        );
        if (report?.sideEffects.length)
          add(
            check(
              "workflow-v1-cutover-blocked",
              "wrong",
              `Unresolved Workflow v1 operations (${report.sideEffects.length}): ${report.sideEffects
                .slice(0, 20)
                .map(({ code, goal, task, prNumber, proposalId }) =>
                  [
                    code,
                    goal,
                    task,
                    prNumber === undefined ? undefined : `PR #${prNumber}`,
                    proposalId,
                  ]
                    .filter(Boolean)
                    .join(" "),
                )
                .join(", ")}.`,
              ["Run agent-bootstrap doctor --workflow-v1 for the full list."],
              false,
              true,
            ),
          );
      } catch {
        add(
          check(
            "workflow-v1-read-failed",
            "wrong",
            "Workflow v1 evidence could not be read.",
            [
              "Close the database writer and run agent-bootstrap doctor --workflow-v1.",
            ],
            false,
            true,
          ),
        );
      }
    }

    let vmJobs: ReturnType<typeof vmJobHeld> | undefined;
    if (!options?.workplaceUpdate)
      try {
        vmJobs = vmJobHeld(host.env);
        const visible = vmJobs.slots
          .filter(({ held, retired }) => held || !retired)
          .map(
            ({ slot, held, retired }) =>
              `Slot ${slot} ${held ? "held" : "free"}${retired ? " (retired)" : ""}`,
          );
        const unconfigured = vmJobs.slots.filter(
          ({ held, retired }) => retired && !held,
        );
        const ranges: { start: number; end: number }[] = [];
        for (const { slot } of unconfigured) {
          const previous = ranges.at(-1);
          if (previous?.end === slot - 1) previous.end = slot;
          else ranges.push({ start: slot, end: slot });
        }
        const summaries = ranges.map(({ start, end }) =>
          start === end ? String(start) : `${start}–${end}`,
        );
        const unconfiguredSummary = summaries.length
          ? ` ${unconfigured.length === 1 ? "Slot" : "Slots"} ${summaries.join(", ")} not configured.`
          : "";
        add(
          check(
            "vm-job-slots",
            "ok",
            `${vmJobs.configuredSlots} configured. ${visible.join(", ")}.${unconfiguredSummary}`,
          ),
          false,
        );
        if (vmJobs.legacyLauncher)
          add(
            check(
              "vm-job-legacy-launcher",
              "wrong",
              "Slot 0 is held without a current launcher lease. A slot-0-only or older launcher may be running.",
              ["Stop older launchers before using multiple VM job slots."],
              false,
              true,
            ),
            false,
          );
      } catch (error) {
        add(
          check(
            "vm-job-slots",
            "wrong",
            `VM job slots cannot be inspected: ${error instanceof Error ? error.message : String(error)}`,
            [
              "Fix the VM job lock files in the user state directory, then rerun agent-bootstrap doctor.",
            ],
            false,
            true,
          ),
          false,
        );
      }
    if (!concierge && lock) {
      if (target) add(await environmentDoctor(target, lock), false);
      if (path === undefined) {
        for (const project of projects) {
          if (project.id === target?.project.id || projectMissing(project))
            continue;
          add(
            await environmentDoctor(
              { project, env: host.env },
              lock,
              `environment-${project.name}`,
            ),
            false,
          );
        }
      }
    }
    if (target) {
      secretTestTarget = target.repoRoot;
      add(
        check(
          "target",
          "ok",
          "Registered Git worktree root has a local SHA-1 main commit.",
        ),
      );
      const drift = driftWarning(target.project, layers.approved);
      if (drift) add(check("configuration-drift", "skipped", drift), false);
      verifyProfile = targetVerificationProfile(layers.config);
      const valid =
        !verifyProfile ||
        verifyProfile === "base" ||
        !!lock?.profiles[verifyProfile];
      add(
        check(
          "verification",
          !valid ? "wrong" : verifyProfile ? "ok" : "skipped",
          !valid
            ? "The target toolchain profile is not locked."
            : verifyProfile
              ? "The target toolchain profile is valid."
              : "The target uses the default Bun toolchain.",
          ["agent-bootstrap help targets"],
          false,
          true,
        ),
        !valid,
      );
      if (job?.status === "running" || job?.status === "interrupted") {
        // Host checks hold every configured slot, so a partial hold is not
        // the running check. target.env is host.env for doctor.
        const live =
          job.status === "running" &&
          !!vmJobs &&
          vmJobs.slots
            .filter(({ retired }) => !retired)
            .every(({ held }) => held);
        if (!live) {
          const listing =
            job.msbHome && isAbsolute(job.msbHome)
              ? await msb(host, job.msbHome, ["ls", "--format", "json"], 5000)
                  .then((result) => {
                    if (result.code !== 0) return null;
                    const rows: unknown = JSON.parse(result.stdout);
                    return Array.isArray(rows) ? rows.length : null;
                  })
                  .catch(() => null)
              : null;
          const vms = listing === null ? "unavailable" : `${listing} listed`;
          add(
            check(
              "host-check-interrupted",
              "wrong",
              `Interrupted host check ${escapedJson(job.name)} (approval ${job.proposalId}). MSB_HOME ${job.msbHome ? escapedJson(job.msbHome) : "undeclared"}. Microsandbox inventory ${vms}.`,
              [
                "Inspect the Microsandbox home, clean up any leftover VMs, and clear the interrupted host check from Task detail in Workplace.",
              ],
              false,
              true,
            ),
            false,
          );
        }
      }
      const declarations = layers.config.hostChecks ?? [];
      if (declarations.length === 0)
        add(
          check("host-checks", "skipped", "Target has no host checks."),
          false,
        );
      else
        add(
          check(
            "host-checks-warning",
            "skipped",
            "Matching Tasks run host checks after approval. Open the proposal detail to review the pin and approve.",
          ),
          false,
        );
      for (const declaration of declarations)
        add(await declaredHostCheck(declaration), false);
    }
  } catch (error) {
    configurationError = true;
    add(
      error instanceof ConfigError
        ? error.doctorCheck()
        : check(
            "configuration",
            "wrong",
            "Configuration could not be inspected.",
            ["agent-bootstrap help targets"],
            false,
            true,
          ),
    );
  }
  if (layers) {
    const actorHarnesses = layers.actorHarnesses;
    const presence =
      host.platform === "darwin"
        ? await siwcGrantPresence(
            root,
            host.env,
            host === systemHost ? userInfo().username : host.env.USER,
            async (service, account) => {
              const { code } = await host.command(
                "/usr/bin/security",
                ["find-generic-password", "-s", service, "-a", account],
                { PATH: "/usr/bin:/bin" },
              );
              return code === 0
                ? "present"
                : code === 44
                  ? "missing"
                  : "unavailable";
            },
          )
        : "unavailable";
    const { elapsedDays, expiries, ungrantedVariables } = authNoticeStatus(
      layers.config,
      presence === "missing" ? undefined : siwcGrantSavedAt(host.env),
    );
    const threshold = layers.config.authNotices?.codexAfterDays;
    const renewalDue =
      elapsedDays !== undefined &&
      threshold !== undefined &&
      elapsedDays >= threshold;
    add(
      check(
        "codex-grant-age",
        elapsedDays === undefined ? "skipped" : renewalDue ? "wrong" : "ok",
        elapsedDays === undefined
          ? "Codex の認可からの経過日数は不明です。正確な期限は分かりません。"
          : `Codex の認可から ${elapsedDays} 日経過しました。${
              renewalDue
                ? `更新時期の目安である ${threshold} 日以上が経過しています。`
                : "更新時期の目安です。"
            }正確な期限は分かりません。`,
      ),
      false,
    );
    for (const { variable, date, daysLeft } of expiries)
      add(
        check(
          `auth-expiry-${variable}`,
          authExpiryStage(daysLeft) === undefined ? "ok" : "wrong",
          `${variable} の有効期限は ${date} です（${authExpiryTiming(daysLeft)}）。`,
        ),
        false,
      );
    for (const variable of ungrantedVariables)
      add(
        check(
          `auth-expiry-${variable}`,
          "skipped",
          `${variable} は secretEnv に設定されていないため、期限を知らせません。`,
        ),
        false,
      );
    add(
      {
        ...check(
          "actor-harnesses",
          "ok",
          Object.entries(actorHarnesses)
            .map(([actor, harness]) => `${actor}=${harness}`)
            .join(", "),
        ),
        actorHarnesses,
      },
      false,
    );
    add(
      check(
        "siwc-grant",
        presence === "present"
          ? "ok"
          : presence === "missing"
            ? "missing"
            : presence === "pending"
              ? "wrong"
              : "skipped",
        presence === "present"
          ? "A Sign in with ChatGPT grant is present."
          : presence === "missing"
            ? "No Sign in with ChatGPT grant is present."
            : presence === "pending"
              ? "The Sign in with ChatGPT grant awaits identity verification and cannot issue tokens until a refresh verifies it."
              : "Sign in with ChatGPT grant presence could not be checked.",
        (presence === "missing" || presence === "pending") &&
          actorHarnesses.Executor === "codex"
          ? ["agent-bootstrap codex authorize"]
          : [],
        false,
        (presence === "missing" || presence === "pending") &&
          actorHarnesses.Executor === "codex",
      ),
      false,
    );
  }

  let resolvedHome: MsbHomeResolution | undefined;
  try {
    const user =
      layers?.user ?? readLayer("user", undefined, host.env, false, configRead);
    resolvedHome = await resolveMsbHome(host.env, user);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
  }
  const home =
    resolvedHome && "path" in resolvedHome ? resolvedHome.path : undefined;
  if (resolvedHome) {
    add(msbHomeCheck(resolvedHome));
    // Gray zone: other users can read Microsandbox state. Allow and report.
    const mode = home
      ? (await stat(home).catch(() => undefined))?.mode
      : undefined;
    if (home && mode !== undefined && (mode & 0o077) !== 0)
      add(
        check(
          "msb-home-privacy",
          "wrong",
          "Other users can read or list the Microsandbox home. VM jobs still run; agent-bootstrap does not verify the permissions Microsandbox sets on files inside it.",
          [
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(home)
              ? "Run chmod 700 on the Microsandbox home."
              : /^[\w./-]+$/.test(home)
                ? `chmod 700 ${home}`
                : `chmod 700 '${home.replaceAll("'", "'\"'\"'")}'`,
          ],
          false,
          true,
        ),
        false,
      );
  } else
    add(
      check(
        "msb-home",
        "skipped",
        "Correct the user configuration to check the Microsandbox home.",
      ),
      false,
    );
  if (!concierge && layers && resolvedHome) {
    add(
      {
        ...check(
          "effective-configuration",
          "ok",
          "Effective configuration with its sources.",
        ),
        effective: {
          sources: {
            ...layers.sources,
            "microsandbox.home": resolvedHome.source,
          },
        },
      },
      false,
    );
  }

  const alternate = host.env.LO_CLAUDE_BINARY;
  const requiredProfiles = new Set<string>(
    concierge ? ["concierge"] : defaultProfiles,
  );
  if (verifyProfile && verifyProfile !== "base")
    requiredProfiles.add(verifyProfile);
  const includeSecrets = Object.keys(layers?.config.secretEnv ?? {}).length > 0;
  const includeCodex = selectsCodex(layers?.config);
  const inputs = artifacts(profiles, alternate, includeSecrets, includeCodex);
  const mainInputs = new Set(
    artifacts(
      concierge ? ["concierge"] : defaultProfiles,
      alternate,
      includeSecrets,
      includeCodex,
    ).map(({ path }) => path),
  );
  let codexBinaryReady = false;
  for (const item of inputs) {
    const custom = alternate !== undefined && item.path === alternate;
    const status =
      custom && !isAbsolute(item.path)
        ? "wrong"
        : await artifactStatus(
            isAbsolute(item.path) ? item.path : join(root, item.path),
            item.sha256,
            item.archive ? 0o700 : undefined,
          );
    const fix = custom
      ? ["unset LO_CLAUDE_BINARY"]
      : item.archive && path !== undefined
        ? [
            status === "wrong"
              ? "Review agent-bootstrap setup --json with the same --target"
              : "Run agent-bootstrap setup --allow-network with the same --target",
          ]
        : [
            status === "wrong"
              ? "agent-bootstrap setup --json"
              : mainInputs.has(item.path)
                ? setup
                : `${setup} --profiles`,
          ];
    if (item.archive) codexBinaryReady = status === "ok";
    add(
      {
        ...check(
          `artifact:${custom ? "LO_CLAUDE_BINARY" : item.path}`,
          status,
          status === "ok"
            ? "SHA-256 matches."
            : status === "missing"
              ? "Pinned file is missing."
              : "Pinned file is unsafe, unreadable, or has the wrong SHA-256. Inspect it against the setup plan before replacing it.",
          fix,
          status === "missing" && !custom,
          custom || status === "wrong",
        ),
        ...(item.archive && status !== "ok"
          ? { code: "config-invalid", key: "codex.binary" }
          : {}),
      },
      mainInputs.has(item.path),
    );
  }

  if (layers && codexBinaryReady) {
    try {
      const options = codexExecutorOptions(layers.config);
      if (options) await readCodexExecutor(root, options);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      add({ ...error.doctorCheck(), id: "codex-executor" });
    }
  }

  const images = {
    base: baseImage,
    ...Object.fromEntries(
      Object.entries(lock?.profiles ?? {}).map(([name, profile]) => [
        name,
        profile.image,
      ]),
    ),
  };
  const canInspect =
    !!home &&
    checks.some(({ id, status }) => id === "microsandbox" && status === "ok");
  for (const [name, reference] of Object.entries(images)) {
    const isRequired = name === "base" || requiredProfiles.has(name);
    if (concierge && !isRequired) continue;
    const status = canInspect
      ? await imageStatus(host, home, reference)
      : "skipped";
    add(
      check(
        `image:${name}`,
        status,
        status === "ok"
          ? "Local image digest matches."
          : status === "skipped"
            ? "Local image inspection requires pinned Microsandbox and a valid home directory."
            : status === "missing"
              ? "Pinned reference could not be inspected in the Microsandbox home."
              : "Local image did not report the locked digest.",
        [
          name === "base" || defaultProfiles.some((profile) => profile === name)
            ? setup
            : `${setup} --profiles`,
        ],
        status === "missing",
        status === "wrong",
      ),
      isRequired,
    );
  }

  try {
    if (configurationError) throw new Error("configuration");
    const effective = loadClaudeConfig(host.env, undefined, override, layers);
    add(
      check(
        "claude-auth",
        "ok",
        `Claude authentication configuration is valid (source: ${effective.source}).`,
      ),
    );
    for (const [index, warning] of effective.warnings.entries())
      add(
        check(`claude-config-warning-${index + 1}`, "skipped", warning),
        false,
      );
    if (
      effective.auth === "external" &&
      effective.config.workflow !== "v1" &&
      !Object.values(effective.config.secretEnv ?? {}).some(({ actors }) =>
        actors.includes("Investigator"),
      )
    )
      add(
        check(
          "investigator-auth",
          "skipped",
          "Investigator is disabled. Add Investigator to the actors of an appropriate secretEnv grant to enable diagnosis.",
        ),
        false,
      );
    for (const [variable, { actors, research }] of Object.entries(
      effective.config.secretEnv ?? {},
    )) {
      const otherActors = actors.filter((actor) => actor !== "Concierge");
      if (actors.includes("Concierge")) {
        const profiles = profileCatalog(
          ALPINE_3_23.reference,
          lock,
          effective.config.profileResources,
        );
        const passed = hasConciergeSecretTestPass(
          effective.config,
          userStateDirectory(host.env),
          variable,
          profiles.has("concierge") ? profiles.get("concierge") : undefined,
        );
        add(
          check(
            `secretEnv.${variable}${otherActors.length ? ".Concierge" : ""}`,
            passed ? "ok" : "missing",
            passed
              ? `Concierge self-test for CLI ${CLAUDE_CODE.version} and current containment passed.`
              : conciergeSecretTestMissing,
            passed ? [] : [conciergeSecretTestNext],
            false,
            !passed,
          ),
        );
      }
      if (!otherActors.length) continue;
      const passed = hasSecretTestPass(
        userStateDirectory(host.env),
        variable,
        undefined,
        baseImage,
        secretCommitMessageRequired(effective.config, variable),
        research === true,
      );
      add(
        check(
          `secretEnv.${variable}`,
          passed ? "ok" : "missing",
          `${otherActors.join(", ")}. Self-test for CLI ${CLAUDE_CODE.version} and current containment ${passed ? "passed" : "required"}.`,
          passed ? [] : [secretTestCommand(variable, secretTestTarget)],
          false,
          !passed,
        ),
      );
    }

    const service = effective.keychainService;
    const account = host === systemHost ? userInfo().username : host.env.USER;
    const configured = validService(account) && validService(service);
    const keychain =
      configured && host.platform === "darwin"
        ? await host.command(
            "/usr/bin/security",
            ["find-generic-password", "-s", service, "-a", account],
            { PATH: "/usr/bin:/bin" },
          )
        : undefined;
    const status = !configured
      ? "missing"
      : !keychain || keychain.code === null
        ? "skipped"
        : keychain.code === 0
          ? "ok"
          : keychain.code === 44
            ? "missing"
            : "wrong";
    if (effective.auth === "api-key")
      add(
        check(
          "keychain",
          status,
          status === "ok"
            ? "The configured Keychain item exists."
            : status === "skipped"
              ? "Keychain presence could not be checked on this host."
              : "Keychain did not confirm the configured service and account.",
          service
            ? ["Provision the configured API key service in Keychain."]
            : [...configureClaude, provisionKeychain],
          false,
          true,
        ),
      );

    const mountedActors = new Set(
      Object.values(effective.config.mounts ?? {}).flatMap(
        ({ actors }) => actors,
      ),
    );
    for (const actor of mountedActors) {
      add(
        check(
          `mount-tools-${actor}`,
          "skipped",
          `${actor} loses shell tools when a mount is present.`,
        ),
        false,
      );
      if (
        effective.config.egress?.[
          actor as keyof NonNullable<typeof effective.config.egress>
        ]?.length
      )
        add(
          check(
            `mount-egress-${actor}`,
            "skipped",
            `Warning: ${actor} has a mount and added egress.`,
          ),
          false,
        );
    }
    if (host.openVolume && host.platform === "darwin") {
      const targetMounts = Object.values(effective.config.mounts ?? {});
      const conciergeSecret = hasConciergeSecret(effective.config);
      for (const [name, definition] of Object.entries(
        effective.config.volumes ?? {},
      )) {
        const volumeMounts = targetMounts.filter(
          (mount) => mount.volume === name,
        );
        if (concierge && !volumeMounts.length) continue;
        const usedByConcierge = volumeMounts.some((mount) =>
          mount.actors.includes("Concierge"),
        );
        const setupNext =
          layers?.directory && usedByConcierge && conciergeSecret
            ? `Run agent-bootstrap setup --target ${shellWord(secretTestTarget)}.`
            : undefined;
        try {
          const image = await stat(definition.image).catch(() => undefined);
          const volume = host.openVolume(
            definition,
            userStateDirectory(host.env),
            name,
          );
          const status = volume.status({
            readonly: options?.workplaceUpdate === true,
          });
          add(
            check(
              `volumes.${name}`,
              status.quarantine || status.stale
                ? "wrong"
                : image?.isFile()
                  ? "ok"
                  : "missing",
              status.quarantine
                ? `The Concierge volume is quarantined (${status.quarantine}).`
                : status.stale
                  ? "The volume has a stale attachment or lease."
                  : status.mounted
                    ? "The volume is attached."
                    : image?.isFile()
                      ? "The volume attaches while a lease exists."
                      : "The image is missing.",
              status.quarantine
                ? [conciergeQuarantineNext]
                : status.stale
                  ? [
                      `Confirm no VM is running, then use agent-bootstrap volume detach ${name} --force.`,
                    ]
                  : image?.isFile()
                    ? []
                    : [setupNext ?? `Run agent-bootstrap volume init ${name}.`],
            ),
          );
        } catch (error) {
          add(
            check(
              `volumes.${name}`,
              "wrong",
              error instanceof VolumeError
                ? error.message
                : "Volume status could not be checked.",
              [
                error instanceof VolumeError
                  ? error.next
                  : `Run agent-bootstrap volume status ${name}.`,
              ],
            ),
          );
        }
      }
    }
  } catch (error) {
    if (!configurationError)
      add(
        error instanceof ConfigError
          ? error.doctorCheck()
          : check(
              "claude-auth",
              "wrong",
              error instanceof ClaudeConfigError
                ? error.message
                : "Invalid configuration: claude.",
              configureClaude,
              false,
              true,
            ),
      );
  }
  if (!concierge) {
    const duck = miseAvailable(checks)
      ? await host.command(
          "mise",
          [...MISE_DUCKDB, "-version"],
          offlineMiseEnv(host.env),
        )
      : undefined;
    add(
      check(
        "duckdb",
        !duck
          ? "skipped"
          : duck.code !== 0
            ? "missing"
            : /\bv?1\.5\.6\b/.test(duck.stdout)
              ? "ok"
              : "wrong",
        "DuckDB 1.5.6 is optional for live analysis queries.",
        ["mise --no-config --no-env --no-hooks install duckdb@1.5.6"],
        true,
        true,
      ),
      false,
    );
  }
  const first = checks.find(
    ({ id, status }) =>
      status !== "ok" &&
      required.has(id) &&
      !(options?.workplaceUpdate && id.startsWith("secretEnv.")),
  );
  return { checks, first };
}

function miseAvailable(checks: Check[]): boolean {
  return checks.some(({ id, status }) => id === "mise" && status === "ok");
}
