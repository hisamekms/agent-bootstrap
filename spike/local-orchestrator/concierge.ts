import { legacyHumanWaitReminderStages } from "../../src/local-orchestrator/human-wait-reminder.ts";
import { refreshV2HostCheckRequest } from "../../src/local-orchestrator/v2-host-checks.ts";
import type { TaskEnvironmentOptions } from "../../src/local-orchestrator/task-environment.ts";
import { DEFAULT_TASK_RECOVERY_BUDGET } from "../../src/local-orchestrator/stop-reasons.ts";
import { readInvocationTrace } from "../../src/task-trace.ts";
import { contentDigest } from "../../src/local-orchestrator/model.ts";
import { DEFAULT_CONCIERGE_IDLE_MINUTES } from "../../src/local-orchestrator/concierge-on-demand.ts";
import {
  InvalidReviewTierReasons,
  requireV2Publish,
  TaskPublisher,
  taskPublishGit,
} from "../../src/publish/tasks.ts";
import {
  DEFAULT_GUEST_OUTPUT_MODE,
  pruneGuestOutput,
} from "../../src/guest-output.ts";
import { projectEnvironmentProfile } from "../../src/onboarding/environment.ts";
import { goalHumanReviewReader } from "../../src/local-orchestrator/human-review-paths.ts";
import {
  createExclusiveVmJobWaiter,
  tryLockVmJob,
  tryStartVmJob,
  tryStartAdvisoryVmJob,
  withVmJob,
} from "../../src/local-orchestrator/vm-job.ts";
import { requireWorkflowV2 } from "../../src/local-orchestrator/workflow-runtime.ts";
import { githubGh } from "../../src/publish/github-gh.ts";
import { EnvironmentStore } from "../../src/environments/store.ts";
import { systemHost } from "../../src/onboarding/prerequisites.ts";
import { codexProvider, siwcCodexEndpoint } from "../../src/codex-exec.ts";
import { siwcProvider, siwcSandboxCredential } from "../../src/siwc.ts";
import { listenOperatorApi } from "../../src/local-orchestrator/operator-api.ts";
import { watchAuthRenewalNotices } from "../../src/local-orchestrator/auth-notices.ts";
import { DevBridgePortInUseError } from "../../src/local-orchestrator/dev-bridge.ts";
import { secretTestFacts } from "../../src/local-orchestrator/secret-test-record.ts";
import {
  DEFAULT_CONCIERGE_LIFETIME_MINUTES,
  loadConfig,
  targetVerificationProfile,
  readLayer,
  resolvedChecks,
} from "../../src/config/layers.ts";
import { ActorConfigError, ConfigError } from "../../src/config/messages.ts";
import { MsbHomeError, requireMsbHome } from "../../src/config/msb-home.ts";
import { driftWarning } from "../../src/config/projects.ts";
import {
  GitIntegrationError,
  unsafeSnapshotGitEntryNext,
} from "../../src/git-integration.ts";
import { InstructionLayerError } from "../../src/instruction-layers.ts";
import { execFile } from "node:child_process";
import { access, readFile, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { exportAudit, exportAuditChecked } from "../../src/audit-export.ts";
import { AuditStoreError } from "../../src/audit.ts";
import {
  CLAUDE_CODE,
  SECRET_FILE_PACKAGES,
  claudeCodeProvider,
  claudeCodeTools,
  type ClaudeCodeAuth,
} from "../../src/claude-code.ts";
import { ALPINE_3_23 } from "../../src/image-recipes.ts";
import { escapeTerminalControls } from "../../src/local-orchestrator/analysis.ts";
import {
  conciergeCommand,
  parseConciergeArgs,
  snapshotConciergeRepo,
  startConcierge,
  type ConciergeOptions,
} from "../../src/local-orchestrator/concierge.ts";
import type { RecycleReason } from "../../src/local-orchestrator/concierge-recycle.ts";
import {
  openWorkplaceLifeline,
  parseWorkplaceArgs,
  runRecyclingWorkplace,
  workplaceStop,
} from "../../src/local-orchestrator/workplace.ts";
import { createWorkplaceEnvironment } from "../../src/local-orchestrator/workplace-environment.ts";
import {
  runningRelease,
  watchWorkplaceUpdate,
} from "../../src/local-orchestrator/workplace-release.ts";
import {
  conductorMsbHomeDigest,
  conductorOwnerVerifier,
  createWorkplaceUpdateControl,
  workplaceAdmissionNotices,
  workplaceOwnershipProbe,
} from "../../src/local-orchestrator/workplace-update-control.ts";
import { ConductorRecoveryError } from "../../src/local-orchestrator/conductor-execution.ts";
import {
  readWorkplacePreflight,
  workplacePreflightBinding,
} from "../../src/local-orchestrator/workplace-update-evidence.ts";
import { loadWorkplaceAssets } from "../../src/operator-ui/assets.ts";
import {
  loadClaudeConfig,
  resolveClaudeModel,
  userStateDirectory,
} from "../../src/local-orchestrator/claude-config.ts";
import {
  createCredentialScanner,
  matchesResearchCredential,
} from "../../src/local-orchestrator/credential-scan.ts";
import { ResearchService } from "../../src/local-orchestrator/research.ts";
import { readKeychainSecretWithoutPrompt } from "../../src/secret-file.ts";
import { createClaudePolicy } from "../../src/local-orchestrator/claude-policy.ts";
import { selectsCodex } from "../../src/local-orchestrator/codex-executor.ts";
import {
  OrchestratorStore,
  OrchestratorStoreError,
  storeOptionsFromConfig,
} from "../../src/local-orchestrator/store.ts";
import {
  createV2HostCheckInputs,
  localGit,
  localMainCommit,
  v2VerificationDigest,
  type TaskHostCheckInputOptions,
} from "../../src/local-orchestrator/tasks.ts";
import {
  bootstrapCheckout,
  prepareTargetDirectory,
  resolveTarget,
} from "../../src/local-orchestrator/target.ts";
import { configuredVerification } from "../../src/local-orchestrator/verification.ts";
import {
  MISE_FLAGS,
  MISE_MSB,
  MSB_TOOL,
  offlineMiseEnv,
} from "../../src/mise-tools.ts";
import { parseObservabilityConfig } from "../../src/observability-config.ts";
import {
  createObservedHost,
  ObservedHostStartupError,
} from "../../src/observed-host.ts";
import {
  parseProfileLock,
  profileCatalog,
  PROFILE_LOCK_PATH,
} from "../../src/profile-lock.ts";
import { createTelemetry } from "../../src/telemetry.ts";
import { Volume, VolumeError } from "../../src/volumes/volume.ts";
import { unsafeInputSymlinkNext } from "../../src/workspace-tree.ts";
import {
  ConciergeSecretTestUnavailable,
  requireActorSecretTest,
  requireConciergeSecretLaunch,
  secretTestWarnings,
  secretVariable,
  withActorSecret,
} from "../../src/local-orchestrator/secret-launch.ts";

const usage =
  "Usage: bun run spike/local-orchestrator/concierge.ts --run [--continue] [--mode <m>] [--target <path>] [--claude-auth <mode>]";
const operatorCli = "bun run src/local-orchestrator/cli.ts status";
const runFile = promisify(execFile);

async function fromKeychain(service: string | undefined): Promise<string> {
  const account = userInfo().username;
  if (
    !account ||
    !/^[A-Za-z0-9._-]+$/.test(account) ||
    !service ||
    !/^[A-Za-z0-9._-]+$/.test(service)
  )
    throw new ConfigError(
      "credential source",
      "The configured credential source is unavailable.",
      "Configure the credential source for the current user, then retry.",
    );
  try {
    const { stdout } = await runFile(
      "/usr/bin/security",
      ["find-generic-password", "-a", account, "-s", service, "-w"],
      { env: { PATH: "/usr/bin:/bin" }, timeout: 30_000, maxBuffer: 16_384 },
    );
    const value = stdout.trim();
    if (value.length < 20 || /\s/.test(value)) throw new Error();
    return value;
  } catch {
    throw new ConfigError(
      "credential source",
      "The configured credential could not be read.",
      "Check the configured credential source for your account, then retry.",
    );
  }
}

async function microsandboxBinary() {
  try {
    const { stdout } = await runFile(
      "mise",
      [...MISE_FLAGS, "where", MSB_TOOL],
      {
        env: offlineMiseEnv(process.env),
        timeout: 15_000,
        maxBuffer: 4096,
      },
    );
    const dir = stdout.trim();
    if (!isAbsolute(dir)) throw new Error();
    return await realpath(join(dir, "msb"));
  } catch {
    throw new ObservedHostStartupError("microsandbox-version-check-failed");
  }
}

export function conciergeFailure(stage: string, error: unknown): string {
  const message = `Concierge failed to ${stage}`;
  const withCause = (code: string, next: string) =>
    `${message} (${code})\nnext: ${escapeTerminalControls(next)}`;
  if (error instanceof ConciergeSecretTestUnavailable)
    return `${message} (secret-test-required)\n${escapeTerminalControls(error.message)}\nnext: ${escapeTerminalControls(error.next)}`;
  if (
    error instanceof ConfigError &&
    error.message.includes("workflow-v1-removed")
  )
    return `${message}. ${escapeTerminalControls(error.message)}\nnext: ${escapeTerminalControls(error.next)}`;
  if (
    error instanceof Error &&
    /^workflow-v1-(cutover-blocked|read-failed)[ .(]/.test(error.message)
  )
    return `${message}. ${escapeTerminalControls(error.message)}`;
  if (error instanceof ConfigError)
    return withCause(
      error instanceof ActorConfigError
        ? `${error.code}/${error.key}`
        : "config-invalid",
      error.next,
    );
  if (error instanceof InstructionLayerError)
    return withCause(error.code, error.next);
  if (error instanceof VolumeError)
    return withCause(`volume/${error.code}`, error.next);
  if (error instanceof MsbHomeError)
    return withCause("runtime-home-invalid", error.next);
  if (error instanceof ConductorRecoveryError) {
    const { pid, resources, ownershipProblem } = error;
    if (
      ownershipProblem === "missing-home" ||
      ownershipProblem === "missing-pid"
    ) {
      const missing =
        ownershipProblem === "missing-home"
          ? "MSB_HOME digest"
          : "launcher PID";
      return [
        `${message} (${error.code}, missing ${missing})`,
        "next: Confirm the old launcher and its VMs have stopped. Use a previous compatible release (#334 / 3c09c65 or later, before #341 / 76370c7) with the original MSB_HOME and the same target and database. If the session is still active, run that release's agent-bootstrap --target <path> reconcile and confirm the displayed count. Then start its Workplace to recover unfinished Conductor work. Stop it normally before starting the updated Workplace. Follow Recover after a crash in docs/local-orchestrator/running.md.",
      ].join("\n");
    }
    if (ownershipProblem === "different-home")
      return `${message} (${error.code}, PID ${pid})\nnext: Start Workplace with the original MSB_HOME recorded by the old launcher.`;
    const blockers = resources
      ? [
          ...resources.reservations.map(
            ({ vm, path }) =>
              `VM ${JSON.stringify(vm)}, reservation ${JSON.stringify(path)}`,
          ),
          ...resources.volumes.map(
            (name) => `Volume lease ${JSON.stringify(name)}`,
          ),
        ]
      : ["The old launcher or its resource ownership could not be ruled out."];
    return [
      `${message} (${error.code}, PID ${pid})`,
      ...blockers.map(escapeTerminalControls),
      "next: Confirm the old launcher and any listed VMs have stopped. Follow Recover after a crash in docs/local-orchestrator/running.md to clear stale reservations and volume leases, then run agent-bootstrap reconcile with the same target if a session remains and retry Workplace.",
    ].join("\n");
  }
  if (error instanceof AuditStoreError)
    return withCause(
      `audit-store/${error.code}`,
      "Keep the audit database and run agent-bootstrap help troubleshoot.",
    );
  if (error instanceof GitIntegrationError)
    return withCause(
      `git-integration/${error.code}`,
      error.code === "unsafe-input-symlink"
        ? unsafeInputSymlinkNext
        : error.code === "unsafe-snapshot-git-entry"
          ? unsafeSnapshotGitEntryNext
          : "Check the target checkout and local main, then run agent-bootstrap help troubleshoot.",
    );
  if (error instanceof OrchestratorStoreError)
    return withCause(
      `orchestrator-store/${error.code}`,
      error.code === "session-busy"
        ? "Wait for the active launcher, or run agent-bootstrap reconcile with the same target if it stopped."
        : "Check the target state directory and run agent-bootstrap help troubleshoot.",
    );
  if (error instanceof DevBridgePortInUseError)
    return withCause(
      error.code,
      "Choose another --dev-bridge-port or stop the process using it, then point tailscale serve at the same port.",
    );
  if (error instanceof ObservedHostStartupError)
    return withCause(
      error.code,
      error.code === "gateway-startup-failed"
        ? "Check local socket permissions and run agent-bootstrap help troubleshoot."
        : "Check the pinned runtime with agent-bootstrap doctor.",
    );
  return message;
}

export function reportTaskPublisherError(
  error: unknown,
  log: (message: string) => void = console.error,
) {
  log(
    error instanceof InvalidReviewTierReasons
      ? error.message
      : "task-publisher-cycle-failed",
  );
}

export function recordWorkplaceCheckConfiguration(
  store: Pick<OrchestratorStore, "recordCheckConfiguration">,
  layers: Pick<ReturnType<typeof loadConfig>, "config" | "approved">,
  log: (message: string) => void = console.error,
): void {
  const checks = resolvedChecks(layers);
  if (!checks) return;
  try {
    store.recordCheckConfiguration(checks, layers.approved?.commit);
  } catch {
    log("checks-configuration-record-failed");
  }
}

async function main(args: readonly string[]) {
  if (args[0] === "workplace") {
    let flags: ReturnType<typeof parseWorkplaceArgs>;
    try {
      flags = parseWorkplaceArgs(args.slice(1));
    } catch {
      throw new Error("Run agent-bootstrap help workplace for usage.");
    }
    const parentLifeline = process.env.AGENT_BOOTSTRAP_WORKPLACE_LIFELINE;
    delete process.env.AGENT_BOOTSTRAP_WORKPLACE_LIFELINE;
    const lifeline =
      parentLifeline === "1" ? openWorkplaceLifeline() : undefined;
    const stopControl = workplaceStop(
      process,
      (code) => {
        // console.error survives a closed terminal after SIGHUP.
        console.error(
          "Workplace shutdown timed out. Run agent-bootstrap doctor before the next launch.",
        );
        process.exit(code);
      },
      lifeline,
    );
    let stage = "resolve target";
    let update: ReturnType<typeof createWorkplaceUpdateControl> | undefined;
    try {
      await launchConcierge(
        flags,
        (next) => {
          stage = next;
        },
        {
          signal: stopControl.signal,
          stop: stopControl.stop,
          registerUpdate(control) {
            update = control;
          },
          devBridge: flags.devBridge,
          devBridgeHostChecks: flags.devBridgeHostChecks,
          ...(flags.devBridgePort === undefined
            ? {}
            : { devBridgePort: flags.devBridgePort }),
          ...(flags.devBridgeAllowOrigin === undefined
            ? {}
            : { devBridgeAllowOrigin: flags.devBridgeAllowOrigin }),
        },
      );
      if (!process.exitCode) await update?.cleanedUp();
    } catch (error) {
      if (!stopControl.signal.aborted || error !== stopControl.signal.reason)
        throw new Error(conciergeFailure(stage, error));
    } finally {
      stopControl.dispose();
      // A cleanup failure (exit 1) must not be hidden by a UI stop (0).
      if (stopControl.exitCode !== undefined)
        process.exitCode =
          stopControl.exitCode === 0
            ? process.exitCode || 0
            : stopControl.exitCode;
    }
    return;
  }

  let flags: ReturnType<typeof parseConciergeArgs>;
  try {
    flags = parseConciergeArgs(args);
  } catch {
    throw new Error(usage);
  }
  if (!flags.run) {
    console.log(
      `Dry run. The launcher would open the audited Concierge VM${flags.mode ? ` in ${flags.mode} mode` : ""}${flags.continue ? " and resume the last conversation" : ""}, expose the Host API over vsock, and queue Planner runs.`,
    );
    if (flags.target !== undefined) {
      const target = await resolveTarget(flags.target).catch(
        (error: unknown) => {
          throw new Error(conciergeFailure("resolve target", error));
        },
      );
      console.log(
        JSON.stringify({ target: target.repoRoot, state: target.directory }),
      );
    }
    console.log(usage);
    return;
  }
  if (!(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY))
    throw new Error("Concierge --run requires an operator TTY");

  let stage = "resolve target";
  try {
    await launchConcierge(flags, (next) => {
      stage = next;
    });
  } catch (error) {
    throw new Error(conciergeFailure(stage, error));
  }
}

export function prepareConciergeState(
  store: OrchestratorStore,
  publish: Parameters<OrchestratorStore["configureGoalPublishing"]>[0],
) {
  store.enableV2Runtime();
  store.configureGoalPublishing(publish);
  store.assertWorkflowV2Startup();
}

async function launchConcierge(
  flags: ReturnType<typeof parseConciergeArgs>,
  setStage: (stage: string) => void,
  workplace?: {
    signal: AbortSignal;
    stop(): void;
    registerUpdate(
      control: ReturnType<typeof createWorkplaceUpdateControl>,
    ): void;
    devBridge: boolean;
    devBridgeHostChecks: boolean;
    devBridgePort?: number;
    devBridgeAllowOrigin?: string;
  },
) {
  const { LO_CLAUDE_BINARY } = process.env;
  const target = await resolveTarget(flags.target ?? bootstrapCheckout);
  const { bootstrapRoot, directory, repoRoot, configDirectory } = target;
  const commit = workplace ? await runningRelease(bootstrapRoot) : undefined;
  setStage("load configuration");
  const layers = loadConfig(process.env, configDirectory);
  const effective = loadClaudeConfig(
    process.env,
    configDirectory,
    flags.claudeAuth,
    layers,
  );
  const volumeShell = flags.volumeShell;
  if (!volumeShell)
    requireWorkflowV2(layers.config.workflow, target.project.name);
  if (!volumeShell)
    requireV2Publish(
      true,
      layers.config.verification,
      effective.config.publish,
      layers.approved?.config.checks,
      layers.local.checks,
    );
  const auth: ClaudeCodeAuth =
    effective.auth === "external"
      ? { mode: "external" }
      : { mode: "api-key", credential: "host-secret" };
  setStage("load runtime profiles");
  const profileLock = parseProfileLock(
    await readFile(join(bootstrapRoot, PROFILE_LOCK_PATH), "utf8"),
  );
  const profiles = profileCatalog(
    ALPINE_3_23.reference,
    profileLock,
    layers.config.profileResources,
  );
  const conciergeProfile = profiles.has("concierge")
    ? profiles.get("concierge")
    : undefined;
  const conciergeVariable = volumeShell
    ? undefined
    : requireConciergeSecretLaunch(
        effective.config,
        auth.mode,
        userStateDirectory(target.env),
        conciergeProfile,
      );
  if (!conciergeProfile)
    throw new Error("The profile lock must include the Concierge image");
  setStage("configure Concierge");
  const model = resolveClaudeModel(effective);
  const mode = flags.mode ?? (conciergeVariable ? "default" : "auto");
  const options = { model, mode, continue: flags.continue } as const;
  for (const warning of effective.warnings) console.error(warning);
  if (!volumeShell)
    conciergeCommand(
      options,
      conciergeVariable
        ? { mode: "secret-file", variable: conciergeVariable }
        : auth,
      undefined,
      undefined,
      conciergeVariable
        ? Object.values(effective.config.mounts ?? {})[0]?.path
        : undefined,
    );
  setStage("resolve runtime home");
  const home = await requireMsbHome(process.env, layers.user);
  workplace?.signal.throwIfAborted();
  const warning = driftWarning(target.project, layers.approved);
  if (warning) console.error(warning);
  setStage("prepare target state");
  await prepareTargetDirectory(bootstrapRoot, directory);
  const local = join(bootstrapRoot, ".local");
  const install = {
    binary:
      LO_CLAUDE_BINARY ??
      join(
        local,
        "claude-code",
        CLAUDE_CODE.version,
        CLAUDE_CODE.platform,
        "claude",
      ),
    packageDir: join(local, "alpine/v3.23/main/aarch64"),
  };
  if (!volumeShell && !isAbsolute(install.binary))
    throw new ConfigError(
      "CLI path",
      "The path must be absolute.",
      "Configure an absolute path to the pinned CLI.",
    );
  if (!volumeShell)
    await Promise.all(
      [
        ...claudeCodeTools(install, "alpine").map(({ hostPath }) => hostPath),
        ...(Object.keys(effective.config.secretEnv ?? {}).length
          ? SECRET_FILE_PACKAGES.map(({ name }) =>
              join(install.packageDir, name),
            )
          : []),
      ].map((path) => access(path)),
    ).catch(() => {
      throw new ConfigError(
        "CLI installation",
        "The pinned CLI or required guest packages are missing.",
        "Run agent-bootstrap help setup.",
      );
    });
  setStage("locate runtime");
  const binary = await microsandboxBinary();
  workplace?.signal.throwIfAborted();
  const verificationConfig = volumeShell
    ? undefined
    : layers.config.verification;
  const toolchainProfile = targetVerificationProfile(layers.config);
  if (verificationConfig && !profiles.has(verificationConfig.profile))
    throw new Error(
      "The profile lock must include the configured Verification profile",
    );
  const baseImage = profiles.get("base").image;
  if (!volumeShell)
    for (const warning of secretTestWarnings(
      effective.config,
      userStateDirectory(process.env),
      baseImage,
      repoRoot,
    ))
      console.error(warning);
  const auditPath = join(directory, "audit.sqlite");
  const displayedAuditPath = escapeTerminalControls(JSON.stringify(auditPath));
  const msb = { binary, home, stagingRoot: join(directory, "sandboxes") };
  const config = parseObservabilityConfig(
    {
      directory: join(directory, "observability"),
      audit: { mode: "required" },
      telemetry: { enabled: true, resourceSamplingIntervalMs: 1000 },
    },
    { msbHome: home, stagingRoot: msb.stagingRoot },
  );
  const provider =
    volumeShell || auth.mode === "external"
      ? undefined
      : claudeCodeProvider(auth);
  const codex =
    !volumeShell && selectsCodex(effective.config)
      ? codexProvider(siwcCodexEndpoint)
      : undefined;
  const claudeCredential = {
    async withAccessToken<T>(consume: (token: string) => Promise<T>) {
      if (!credential) throw new Error("Credential unavailable");
      return consume(credential);
    },
  };
  setStage("read Concierge credential");
  workplace?.signal.throwIfAborted();
  let credential = provider
    ? await fromKeychain(effective.keychainService)
    : "";
  const activeSecrets = new Map<Buffer, string | undefined>();
  const retainSecret = (service: string | undefined, value: Uint8Array) => {
    const copy = Buffer.from(value);
    activeSecrets.set(copy, service);
    return () => {
      activeSecrets.delete(copy);
      copy.fill(0);
    };
  };
  setStage("configure audited host");
  const claude = createClaudePolicy(
    volumeShell
      ? {
          ...effective,
          config: {
            ...effective.config,
            egress: {
              shell: [
                ...new Set([
                  ...(layers.user.egress?.shell ?? []),
                  ...(layers.local.egress?.shell ?? []),
                ]),
              ],
            },
          },
        }
      : effective,
    userStateDirectory(process.env),
    (note) => console.error(note),
    target.project,
  );
  const scan = volumeShell ? undefined : claude.scan;
  const telemetry = createTelemetry(config.telemetry, config.directory);
  let store: OrchestratorStore | undefined;
  let research: ResearchService | undefined;
  let readLiveBase: (() => Promise<string>) | undefined;
  let taskPublisher: TaskPublisher | undefined;
  let wakeConductor: ((admissionOpen?: boolean) => void) | undefined;
  let observed: Awaited<ReturnType<typeof createObservedHost>> | undefined;
  const sessionIds: string[] = [];
  let schedulerSessionId: string | undefined;
  async function exportSessionAudit(ids: readonly string[]) {
    if (!sessionIds.length || !observed || !store) return;
    let exported = false;
    try {
      if (scan) await exportAuditChecked(auditPath, config.directory, scan);
      else exportAudit(auditPath, config.directory);
      exported = true;
    } catch {
      console.error("concierge-audit-export-failed");
    }
    for (const id of ids) {
      try {
        store.recordSessionAuditExport(id, exported);
      } catch {
        console.error("concierge-audit-export-evidence-failed");
      }
    }
  }
  let operator: Awaited<ReturnType<typeof listenOperatorApi>> | undefined;
  const directStop =
    !workplace && conciergeVariable ? new AbortController() : undefined;
  let interrupted = false;
  const stopOperator = async (signal: NodeJS.Signals) => {
    if (interrupted) return;
    interrupted = true;
    if (directStop) {
      process.exitCode =
        signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143;
      directStop.abort();
      return;
    }
    await operator?.close().catch(() => {
      console.error("operator-api-close-failed");
    });
    await research?.shutdown().catch(() => {
      console.error("research-standby-cleanup-failed");
    });
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.kill(process.pid, signal);
  };
  const interrupt = () => void stopOperator("SIGINT");
  const terminate = () => void stopOperator("SIGTERM");
  const hangup = () => void stopOperator("SIGHUP");
  setStage("open state");
  try {
    workplace?.signal.throwIfAborted();
    if (!volumeShell)
      store = OrchestratorStore.open(
        join(directory, "state.db"),
        () => readLiveBase?.() ?? localMainCommit(repoRoot, true),
        toolchainProfile,
        storeOptionsFromConfig(layers.config),
      );
    if (store) prepareConciergeState(store, effective.config.publish);
    if (workplace && store) recordWorkplaceCheckConfiguration(store, layers);
    console.log(`Audit database ${displayedAuditPath}`);
    if (!volumeShell && !workplace)
      console.log(
        target.isDefault
          ? `Inspect proposals and approvals from another host terminal with ${operatorCli}`
          : "Inspect proposals and approvals with the operator CLI and the same --target argument.",
      );
    const researcherVariable = secretVariable(effective.config, "Researcher");
    const researcherAuth =
      auth.mode === "external" && researcherVariable
        ? ({ mode: "secret-file", variable: researcherVariable } as const)
        : auth;
    setStage("open audited host");
    observed = await createObservedHost({
      config,
      auditPath,
      msb,
      profiles,
      claude: volumeShell
        ? claude
        : {
            ...claude,
            researcher: {
              model,
              tools: claudeCodeTools(install, "alpine", researcherAuth),
              ...(researcherAuth.mode === "secret-file" && {
                secret: {
                  variable: researcherAuth.variable,
                  check: () =>
                    requireActorSecretTest(
                      effective.config,
                      userStateDirectory(target.env),
                      researcherAuth.variable,
                      baseImage,
                      repoRoot,
                    ),
                  run: (consume) =>
                    withActorSecret(
                      effective.config,
                      userStateDirectory(target.env),
                      researcherAuth.variable,
                      baseImage,
                      repoRoot,
                      consume,
                      undefined,
                      retainSecret,
                    ),
                },
              }),
              matchesCredential: (text) =>
                matchesResearchCredential(text, credential),
            },
          },
      ...(codex
        ? {
            gatewayHosts: [
              ...new Set([...(effective.gatewayHosts ?? []), codex.host]),
            ],
          }
        : effective.gatewayHosts
          ? { gatewayHosts: effective.gatewayHosts }
          : {}),
      ...(codex
        ? {
            providerBindings: [
              ...(provider
                ? [{ provider, credentials: claudeCredential }]
                : []),
              {
                provider: codex,
                credentials: {
                  withAccessToken(consume, invocationId) {
                    if (!observed) throw new Error("Audited host unavailable");
                    return siwcSandboxCredential(observed.audit, (hooks) =>
                      siwcProvider({ checkout: bootstrapRoot, ...hooks }),
                    ).withAccessToken(async (value) => {
                      const bytes = Buffer.from(value);
                      const release = retainSecret(undefined, bytes);
                      bytes.fill(0);
                      try {
                        return await consume(value);
                      } finally {
                        release();
                      }
                    }, invocationId);
                  },
                },
              },
            ],
          }
        : provider
          ? { providers: [provider], credentials: claudeCredential }
          : {}),
      observers: [telemetry],
    });
    setStage("launch or clean up session");
    if (volumeShell) {
      const { host } = observed;
      // The audited volume shell carries no provider credentials and can
      // share the pool with other volume shells.
      const result = await withVmJob(
        target.env,
        () => host.runVolumeShell(volumeShell),
        { exclusive: false, weight: conciergeProfile },
      );
      if (result.code) console.error(result.code);
      if (result.outcome !== "ok" || result.terminal?.exitCode !== 0)
        process.exitCode = 1;
      return;
    }
    if (!store) throw new Error("Concierge state unavailable");
    const language = layers.config.language?.output;
    const source = layers.sources["language.output"];
    store.configureOutputLanguage(
      language && typeof source === "string" ? { language, source } : undefined,
    );
    const { host, audit } = observed;
    const grantServices = new Set(
      Object.values(effective.config.secretEnv ?? {}).flatMap(({ secret }) => {
        const definition = effective.config.secrets?.[secret];
        return definition ? [definition.keychainService] : [];
      }),
    );
    let update: ReturnType<typeof createWorkplaceUpdateControl> | undefined;
    const canStartWork = () => update?.canStart() ?? true;
    let scheduledWork = false;
    let liveBaseRefreshes = 0;
    const goalExecutionPending =
      store.hasQueuedOrRunningGoalExecution.bind(store);
    let standbyReady = false;
    const researchForSession = new ResearchService({
      store,
      host,
      pool: layers.config.research,
      canStart: canStartWork,
      standbyWanted: () =>
        standbyReady &&
        canStartWork() &&
        workplace?.signal.aborted !== true &&
        goalExecutionPending(),
      ...(scan && { scan }),
      knownSecrets() {
        const values: Buffer[] = [...activeSecrets.keys()].map((value) =>
          Buffer.from(value),
        );
        const heldServices = new Set(activeSecrets.values());
        if (credential) {
          values.push(Buffer.from(credential));
          heldServices.add(effective.keychainService);
        }
        // The Codex provider only loads its credential during an authorized run.
        let unavailable = codex && !heldServices.has(undefined) ? 1 : 0;
        for (const service of grantServices) {
          if (heldServices.has(service)) continue;
          const value = readKeychainSecretWithoutPrompt(service);
          if (value) values.push(value);
          else unavailable++;
        }
        return { values, unavailable };
      },
    });
    research = researchForSession;
    setStage("open operator API");
    store.configureHumanReview(
      goalHumanReviewReader(
        directory,
        () =>
          readLayer("local", configDirectory, {
            ...process.env,
            MSB_HOME: home,
          }).review?.humanPaths ?? [],
      ),
    );
    function readVerification() {
      const verification = loadConfig(
        { ...process.env, MSB_HOME: home },
        configDirectory,
      ).config.verification;
      if (!verification) return;
      if (!profiles.has(verification.profile))
        throw new Error(
          "The profile lock must include the configured Verification profile",
        );
      return configuredVerification(verification);
    }
    const checkConfiguration = {
      gitDir: join(directory, "repository.git"),
      readLocal() {
        const current = loadConfig(
          { ...process.env, MSB_HOME: home },
          configDirectory,
        );
        return {
          checks: current.local.checks,
          hostChecks: current.config.hostChecks,
          profile: targetVerificationProfile(current.config),
        };
      },
    };
    store.configureV2Checks(checkConfiguration);
    store.configureV2MergeVersions(
      () => {
        const current = loadConfig(
          { ...process.env, MSB_HOME: home },
          configDirectory,
        );
        const verification = current.config.verification;
        if (!verification) return { checkVersion: null };
        const verificationVersion = v2VerificationDigest(
          configuredVerification(verification),
        );
        return {
          checkVersion: verificationVersion,
          verificationVersion,
        };
      },
      () =>
        loadConfig({ ...process.env, MSB_HOME: home }, configDirectory).config
          .review?.autoMerge,
    );
    const publishProvider = githubGh(repoRoot, target.env, undefined, scan);
    taskPublisher = new TaskPublisher({
      store,
      directory,
      provider: publishProvider,
      git: taskPublishGit(directory, repoRoot),
      ...(effective.config.publish && { config: effective.config.publish }),
      ...(effective.config.commits && { commits: effective.config.commits }),
      recoveryBudget: {
        maxAttempts:
          effective.config.recovery?.maxAttempts ??
          DEFAULT_TASK_RECOVERY_BUDGET.maxAttempts,
        maxElapsedMs:
          effective.config.recovery?.maxElapsedMs ??
          DEFAULT_TASK_RECOVERY_BUDGET.maxElapsedMs,
      },
      ...(effective.config.recovery?.deadlineMs !== undefined && {
        recoveryDeadlineMs: effective.config.recovery.deadlineMs,
      }),
      ...(scan && { scan }),
      wakeConductor: () => wakeConductor?.(),
      canStart: canStartWork,
      updateAuditFailed: () => update?.fail(),
      onError: (error) => reportTaskPublisherError(error),
    });
    const environmentStore = new EnvironmentStore(
      target.project.id,
      target.env,
    );
    const taskEnvironment: TaskEnvironmentOptions | undefined = effective.config
      .environment?.enabled
      ? {
          profiles: profileLock.profiles,
          allow: effective.config.environment.allow ?? [],
          requireAudit: host.requireTaskEnvironmentAudit.bind(host),
          host: {
            env: target.env,
            msbHome: home,
            profileResources: effective.config.profileResources,
            bootstrapRoot,
            store: environmentStore,
            guestOutput: {
              stateDirectory: directory,
              mode:
                effective.config.diagnostics?.guestOutput ??
                DEFAULT_GUEST_OUTPUT_MODE,
              // The configured scanner with private leak patterns,
              // also in volume-shell mode.
              scan: claude.scan,
            },
            run(args, timeout, extra, signal) {
              return systemHost.command(
                "mise",
                [...MISE_MSB, ...args],
                {
                  ...offlineMiseEnv(target.env),
                  MSB_HOME: home,
                  ...extra,
                },
                timeout,
                signal,
              );
            },
          },
          layers: effective.config.environment,
        }
      : undefined;
    const readHostChecks = () =>
      loadConfig({ ...process.env, MSB_HOME: home }, configDirectory).config
        .hostChecks ?? [];
    const hostCheckOptions: TaskHostCheckInputOptions = taskEnvironment
      ? { environment: taskEnvironment }
      : {};
    const apiOptions = {
      store,
      taskPublisher,
      stateDirectory: directory,
      localConfigFile: join(configDirectory, "local.json"),
      target: repoRoot,
      tryHostCheckRecoverySlot: () => tryLockVmJob(target.env),
      refreshV2HostCheckRequest: async (taskId: string) => {
        const branch = store?.v2Task(taskId)?.branch;
        if (!store || !branch) return;
        return refreshV2HostCheckRequest(
          store,
          taskId,
          checkConfiguration,
          createV2HostCheckInputs(
            localGit(directory, branch),
            checkConfiguration.gitDir,
            readHostChecks,
            hostCheckOptions,
          ),
        );
      },
      wakeV2HostCheck: () => wakeConductor?.(),
      wakeDecisionAskBack: () => wakeConductor?.(),
      repository: {
        project: target.project.name,
        repositoryPath: target.repositoryPath,
      },
      secretTests: () =>
        secretTestFacts(
          effective.config,
          userStateDirectory(target.env),
          baseImage,
          conciergeProfile,
        ),
      ...(scan ? { scan } : {}),
    };
    // Retention: remove guest output logs older than 30 days at startup.
    await pruneGuestOutput(directory).catch(() => 0);
    const launchSession = (
      sessionOptions: Pick<
        ConciergeOptions,
        | "schedulerOnly"
        | "onSchedulerReady"
        | "workplaceRepair"
        | "terminal"
        | "signal"
        | "workplaceSignal"
        | "onSession"
        | "continue"
        | "onTerminalReady"
        | "onTerminalEnded"
        | "onRunnerDrain"
        | "recycleHandoffDue"
        | "stopOperatorWrites"
        | "workplaceHandoffDue"
        | "onSandboxStarted"
      > & { recycleReason?: RecycleReason } = {},
    ) => {
      setStage("launch or clean up session");
      sessionOptions.signal?.throwIfAborted();
      const localConcierge = readLayer("local", configDirectory, {
        ...process.env,
        MSB_HOME: home,
      }).concierge;
      const lifetime =
        localConcierge?.lifetimeMinutes ?? DEFAULT_CONCIERGE_LIFETIME_MINUTES;
      return startConcierge(
        {
          host,
          store: apiOptions.store,
          readInvestigatorHostTrace: (executionId) =>
            readInvocationTrace(audit, executionId),
          research: researchForSession,
          async onSessionStarted() {
            if (standbyReady) return;
            try {
              await host.reapResearchStandbys(audit.researchStandbyOrphans());
            } catch {
              console.error("research-standby-recovery-failed");
            }
            standbyReady = true;
            void researchForSession.refreshStandby();
          },
          retainSecret,
          recordSecretRefusal(invocationId, detail) {
            return audit.append({
              invocationId,
              kind: "operation.requested",
              operation: "sandbox.exec",
              role: "Concierge",
              detail,
            });
          },
          snapshot: snapshotConciergeRepo,
          liveBaseProvider: publishProvider,
          ...(scan ? { scan } : {}),
          install,
          auth,
          config: effective.config,
          hostCheckPaths: {
            agentHome: home,
            auditRoot: config.directory,
            exclusiveWaiter: () =>
              createExclusiveVmJobWaiter(target.env, undefined, canStartWork),
            tryJobSlot: () =>
              canStartWork()
                ? tryStartVmJob(target.env, { exclusive: true })
                : undefined,
            tryAdvisoryJobSlot: (onDemand) =>
              canStartWork()
                ? tryStartAdvisoryVmJob(target.env, onDemand)
                : undefined,
            tryRecoverySlot: () => tryLockVmJob(target.env),
          },
          checkConfiguration,
          readHostChecks,
          ...(hostCheckOptions.protectedPaths && {
            protectedPaths: hostCheckOptions.protectedPaths,
          }),
          ...(!volumeShell && {
            readVerification,
            readToolchainProfile: () =>
              targetVerificationProfile(
                loadConfig({ ...process.env, MSB_HOME: home }, configDirectory)
                  .config,
              ),
          }),
          baseImage,
          profiles,
          executorVmConfiguration: (profile) => {
            const { config } = loadConfig(
              { ...process.env, MSB_HOME: home },
              configDirectory,
            );
            const verificationProfile = targetVerificationProfile(config);
            return {
              // Provisioner egress is configured by environment.allow.
              provisioner: contentDigest([
                config.environment ?? null,
                config.microsandbox ?? null,
                config.profileResources?.[profile] ?? null,
                verificationProfile
                  ? (config.profileResources?.[verificationProfile] ?? null)
                  : null,
                config.diagnostics?.guestOutput ?? null,
              ]),
              worker: contentDigest([
                config.actors ?? null,
                config.claude ?? null,
                config.codex ?? null,
                config.commits ?? null,
                config.egress?.Executor ?? null,
                config.egress?.Researcher ?? null,
                config.research ?? null,
                config.mounts ?? null,
                config.volumes ?? null,
                config.secrets ?? null,
                config.secretEnv ?? null,
              ]),
            };
          },
          conciergeProfile,
          ...(hostCheckOptions.environment && {
            taskEnvironment: hostCheckOptions.environment,
          }),
          note: (message) => console.error(message),
          ...(verificationConfig
            ? { verification: configuredVerification(verificationConfig) }
            : {}),
        },
        {
          ...options,
          ...sessionOptions,
          lifetimeMs: lifetime * 60_000,
          repoRoot,
          target,
          ...(workplace && {
            canStartWork,
            onScheduledWork: (busy: boolean) => {
              scheduledWork = busy;
            },
            onBaseRefresh: (busy: boolean) => {
              liveBaseRefreshes += busy ? 1 : -1;
            },
          }),
          registerConductorWake(wake) {
            wakeConductor = wake;
          },
          conductorMsbHomeDigest: conductorMsbHomeDigest(home),
          verifyConductorOwner: conductorOwnerVerifier(
            home,
            Object.fromEntries(
              Object.entries(effective.config.volumes ?? {}).map(
                ([name, definition]) => [
                  name,
                  new Volume(definition, userStateDirectory(target.env)),
                ],
              ),
            ),
          ),
          wakeTaskPublisher: () => taskPublisher?.wake(),
          onConductorReady: () => {
            if (!workplace) taskPublisher?.start();
          },
          onLiveBase(current) {
            readLiveBase = current;
          },
          onSession: (id) => {
            sessionIds.push(id);
            sessionOptions.onSession?.(id);
            if (sessionOptions.schedulerOnly) schedulerSessionId = id;
            else console.log(`Concierge session ${id}`);
          },
        },
      );
    };
    let result: Awaited<ReturnType<typeof runRecyclingWorkplace>>;
    if (workplace) {
      workplace.signal.throwIfAborted();
      const environment = createWorkplaceEnvironment({
        target,
        profile: projectEnvironmentProfile(profileLock, toolchainProfile),
        host: systemHost,
        signal: workplace.signal,
        journal: store,
        canStart: canStartWork,
      });
      let schedulerReady = false;
      let interactiveBusy = false;
      const launchArgs = [
        "--target",
        repoRoot,
        ...(flags.continue ? ["--continue"] : []),
        ...(flags.mode ? ["--mode", flags.mode] : []),
        ...(flags.claudeAuth ? ["--claude-auth", flags.claudeAuth] : []),
        ...(workplace.devBridge ? ["--dev-bridge"] : []),
        ...(workplace.devBridgeHostChecks ? ["--dev-bridge-host-checks"] : []),
        ...(workplace.devBridgePort === undefined
          ? []
          : ["--dev-bridge-port", String(workplace.devBridgePort)]),
        ...(workplace.devBridgeAllowOrigin === undefined
          ? []
          : ["--dev-bridge-allow-origin", workplace.devBridgeAllowOrigin]),
      ];
      const control = createWorkplaceUpdateControl({
        root: bootstrapRoot,
        commit,
        args: launchArgs,
        env: target.env,
        store,
        scan: createCredentialScanner(effective, undefined, () => {}),
        directory,
        signal: workplace.signal,
        ready: () => schedulerReady,
        busy: () => [
          ...(interactiveBusy ? ["Concierge が動作中"] : []),
          ...(environment.busy() ? ["環境の構築中"] : []),
          ...(taskPublisher?.busy() ? ["公開処理中"] : []),
          ...(scheduledWork ? ["スケジューラで実行中の仕事"] : []),
          ...(liveBaseRefreshes ? ["基点の更新中"] : []),
          ...(researchForSession.busy()
            ? ["調査または調査 VM の後始末中"]
            : []),
          ...(!canStartWork()
            ? (taskPublisher?.unresolvedForUpdate() ?? [])
            : []),
        ],
        stop: workplace.stop,
        changed(open) {
          researchForSession.admissionChanged();
          taskPublisher?.wake();
          wakeConductor?.(open);
        },
        ownership: workplaceOwnershipProbe(
          home,
          Object.values(effective.config.volumes ?? {}).map(
            (definition) =>
              new Volume(definition, userStateDirectory(target.env)),
          ),
          process.pid,
        ),
      });
      update = control;
      workplace.registerUpdate(control);
      result = await runRecyclingWorkplace(
        {
          ...apiOptions,
          workplaceUpdate: control,
          workplaceAdmission: () =>
            workplaceAdmissionNotices(
              repoRoot,
              control.admission(),
              control.warning(),
            ),
          workplaceUpdates: watchWorkplaceUpdate(
            bootstrapRoot,
            commit,
            repoRoot,
            (release) => {
              try {
                return readWorkplacePreflight(
                  directory,
                  release,
                  workplacePreflightBinding(
                    target.env,
                    configDirectory,
                    launchArgs,
                  ),
                  target.env,
                );
              } catch {
                // The next operator preflight can replace unavailable evidence.
              }
            },
          ),
          authNotices: watchAuthRenewalNotices(
            target.project.name,
            configDirectory,
            target.env,
          ),
          humanWaitReminderStages: () => {
            const local = readLayer("local", configDirectory, target.env);
            return (
              local.humanWaitReminderStagesMs ??
              legacyHumanWaitReminderStages(local.humanWaitReminderMs)
            );
          },
          humanWaitDigestTimes: () =>
            readLayer("local", configDirectory, target.env)
              .humanWaitDigestTimes,
          bootstrapRoot,
          mode,
          initialResume: flags.continue,
          onDemand: {
            idleMs:
              (effective.config.concierge?.idleMinutes ??
                DEFAULT_CONCIERGE_IDLE_MINUTES) * 60_000,
            async runScheduler(signal, workplaceRepair) {
              let runnerDrain: Promise<void> | undefined;
              try {
                return await launchSession({
                  signal,
                  workplaceSignal: signal,
                  schedulerOnly: true,
                  workplaceRepair,
                  onSchedulerReady: () => {
                    control.recover();
                    schedulerReady = true;
                    taskPublisher?.start(signal);
                  },
                  onRunnerDrain: (drain) => {
                    runnerDrain = drain;
                  },
                });
              } finally {
                await runnerDrain;
              }
            },
          },
          workplace,
          environment,
        },
        async ({ resume, onSession, ...session }) => {
          interactiveBusy = true;
          let id: string | undefined;
          try {
            return await launchSession({
              ...session,
              onSession(sessionId) {
                id = sessionId;
                onSession(sessionId);
              },
              continue: resume,
              workplaceSignal: workplace.signal,
            });
          } finally {
            try {
              if (id) await exportSessionAudit([id]);
            } finally {
              interactiveBusy = false;
            }
          }
        },
        workplace.devBridge
          ? {
              allowHostChecks: workplace.devBridgeHostChecks,
              ...(workplace.devBridgePort === undefined
                ? {}
                : { port: workplace.devBridgePort }),
              ...(workplace.devBridgeAllowOrigin === undefined
                ? {}
                : { allowOrigin: workplace.devBridgeAllowOrigin }),
              loadAssets: loadWorkplaceAssets,
              printUrl: (url) => console.log(url),
            }
          : undefined,
      );
    } else {
      operator = await listenOperatorApi(apiOptions);
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
      if (directStop) process.on("SIGHUP", hangup);
      result = await launchSession(
        directStop ? { signal: directStop.signal } : undefined,
      );
    }
    console.log(
      `Concierge outcome ${result.outcome}, exit code ${result.exitCode ?? "unavailable"}`,
    );
    if (workplace)
      process.exitCode =
        result.outcome === "cancelled" && workplace.signal.aborted
          ? 0
          : result.outcome === "ok"
            ? (result.exitCode ?? 1)
            : 1;
    else if (
      !directStop?.signal.aborted &&
      (result.outcome !== "ok" || result.exitCode !== 0)
    )
      process.exitCode = 1;
  } finally {
    credential = "";
    const researchClosed = research?.shutdown() ?? Promise.resolve();
    const continueClosing = researchClosed.catch(() => {});
    const closed = await Promise.allSettled([
      Promise.resolve().then(() => operator?.close()),
      Promise.resolve().then(() => taskPublisher?.stop()),
      researchClosed,
      continueClosing.then(() => observed?.close()),
      continueClosing.then(() => telemetry.shutdown()),
    ]);
    try {
      // The final flush can include additional host shutdown evidence.
      await exportSessionAudit(
        schedulerSessionId ? [schedulerSessionId] : workplace ? [] : sessionIds,
      );
    } finally {
      try {
        store?.close();
      } catch {
        closed.push({ status: "rejected", reason: "store-close-failed" });
      }
    }
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
    if (closed.some(({ status }) => status === "rejected")) {
      console.error("concierge-shutdown-failed");
      process.exitCode ||= 1;
    }
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    // main exposes fixed diagnostics and known recovery actions.
    console.error(
      error instanceof Error ? error.message : "Concierge launcher failed",
    );
    process.exitCode ||= 1;
  }
}
