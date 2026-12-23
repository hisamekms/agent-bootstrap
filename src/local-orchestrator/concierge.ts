import { WorkplaceAdmissionClosed } from "./workplace-update-control.ts";
import { requireWorkflowV2 } from "./workflow-runtime.ts";
import type { CheckConfiguration } from "./check-approval.ts";
import { stallPollMs } from "./stall-detection.ts";
import { observeHostRecovery } from "./host-recovery.ts";
import type { InvestigatorInput } from "./investigator.ts";
import type { InvestigatorOptions } from "./investigator-runtime.ts";
import { readGuestOutputTail } from "../guest-output.ts";
import { requireV2Publish } from "../publish/tasks.ts";
import {
  Conductor,
  conductorErrorCode,
  type ReadExecutorVmConfiguration,
} from "./conductor-runtime.ts";
import {
  validateConductorMsbHomeDigest,
  type VerifyConductorOwner,
} from "./conductor-execution.ts";
import type { ResolvedChecks } from "./checks.ts";
import {
  createConciergeEventChannel,
  type ConciergeEventChannel,
} from "./concierge-events.ts";
import { lifetimeHandoffDue, type HandoffDue } from "./memory.ts";
import { CONCIERGE_RECYCLE_ABORT } from "./concierge-recycle.ts";
import { setTimeout as delay } from "node:timers/promises";
import {
  configRoot,
  DEFAULT_CONCIERGE_LIFETIME_MINUTES,
  readLayer,
  userConfigPath,
} from "../config/layers.ts";
import { LocalHostCheckRunner } from "./host-check-run.ts";
import {
  createVmJobWaiter,
  vmJobSlots,
  vmJobWaitReason,
  type createExclusiveVmJobWaiter,
} from "./vm-job.ts";
import type { TaskEnvironmentOptions } from "./task-environment.ts";
import { createHash } from "node:crypto";
import { codexExecutorOptions, readCodexExecutor } from "./codex-executor.ts";
import { codexTools } from "../codex-exec.ts";
import { secretTestFacts } from "./secret-test-record.ts";
import {
  builtInCredentialScanner,
  requireCredentialScan,
  type CredentialScanner,
} from "./credential-scan.ts";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { claudeRoleHarness, codexRoleHarness, guestOf } from "../actors.ts";
import {
  CLAUDE_CODE,
  CLAUDE_CODE_BUILDS,
  claudeCodeProvider,
  claudeCodeTools,
  type ClaudeCodeAuth,
  type ClaudeCodeInstall,
} from "../claude-code.ts";
import {
  GitIntegrationError,
  gitInstructionCommitExists,
  readGitInstructionFile,
} from "../git-integration.ts";
import {
  AGENTS_INSTRUCTION_PATH,
  CODEX_INSTRUCTION_LITERAL_MAX_BYTES,
  InstructionLayerError,
  INSTRUCTION_LAYERS_MAX_BYTES,
  readInstructionLayers,
  type InstructionLayerRole,
} from "../instruction-layers.ts";
import { isSafeSymlinkTarget } from "../workspace-tree.ts";
import type { HostApiSecretRefusal } from "../audit.ts";
import type {
  ProfileCatalog,
  ProfileName,
  ProfileResources,
  SandboxProfile,
} from "../sandbox-profiles.ts";
import { CONCIERGE_MCP_PORT, MICROSANDBOX_LIMITS } from "../microsandbox.ts";
import {
  INTERACTIVE_MAX_LIFETIME_MS,
  isSandboxCancellation,
  SandboxRuntimeError,
  type SandboxFile,
  type TerminalAttachment,
  type TerminalCommand,
  type TerminalExit,
  type TerminalSink,
} from "../sandbox-runtime.ts";
import type {
  ReviewerPlan,
  ConciergePlan,
  TrustedHost,
  TrustedHostRunOptions,
  VerificationPlan,
  WorkerPlan,
} from "../trusted-host.ts";
import type { ExecutionContext } from "../execution-context.ts";
import type { Config, SecretActor } from "../config/layers.ts";
import { ConfigError } from "../config/messages.ts";
import {
  parseClaudeAuthMode,
  userStateDirectory,
  type ClaudeAuthMode,
} from "./claude-config.ts";
import { SECRET_EXECUTOR_SHELL } from "./claude-policy.ts";
import { HostApiServer, type HostApiOptions } from "./host-api.ts";
import {
  attachConciergeConsole,
  type ConciergeTerminalHub,
} from "./concierge-terminal.ts";
import { gitCommit } from "./model.ts";
import { parseAllowedOrigin } from "./dev-bridge.ts";
import { ActorRunner } from "./runner.ts";
import {
  gitScopeTreeReader,
  type ScopeTreeReader,
} from "./scope-directories.ts";
import {
  requireConciergeSecretLaunch,
  secretVariable,
  withActorSecret,
} from "./secret-launch.ts";
import type { ResearchService } from "./research.ts";
import type {
  openSecretFileDelivery,
  SecretFileDelivery,
} from "../secret-file.ts";
import { OrchestratorStoreError, type OrchestratorStore } from "./store.ts";
import {
  LiveBase,
  type LiveBaseOptions,
  type ReadCurrentMain,
} from "./live-base.ts";
import {
  createTaskExecutor,
  goalMainContains,
  localGit,
  localMainCommit,
  readGoalBranchHead,
} from "./tasks.ts";
import type { Verification } from "../reviewed-integration.ts";
import {
  checkDirectory,
  prepareTargetDirectory,
  resolveTarget,
} from "./target.ts";

import {
  conciergeCommand,
  parseConciergeMode,
  type PermissionMode,
} from "./concierge-command.ts";
export { conciergeCommand, parseConciergeMode } from "./concierge-command.ts";

/** macOS limits Unix socket paths to 104 bytes; /private/tmp keeps the Host API
 * socket short there. Other hosts use the OS temporary directory. */
function socketRoot(): string {
  return existsSync("/private/tmp") ? "/private/tmp" : tmpdir();
}

const runFile = promisify(execFile);
const gitEnv = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_OPTIONAL_LOCKS: "0",
};

export function workplaceCodeRevision(root: string) {
  const git = async (...args: string[]) => {
    const { stdout } = await runFile(
      "git",
      ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
      {
        cwd: root,
        env: gitEnv,
        timeout: 3000,
        maxBuffer: 4096,
      },
    );
    return stdout.trim();
  };
  const startup = (async () => {
    if ((await git("rev-parse", "--show-toplevel")) !== (await realpath(root)))
      return;
    return git("rev-parse", "--verify", "HEAD");
  })().catch(() => undefined);
  return async () => {
    try {
      const head = await startup;
      if (!head) return;
      const main = await git("rev-parse", "--verify", "refs/heads/main");
      if (main === head) return false;
      try {
        await git("merge-base", "--is-ancestor", main, head);
        return false;
      } catch (error) {
        if ((error as { code?: unknown }).code === 1) return true;
      }
    } catch {
      // Git metadata is optional for the Workplace.
    }
  };
}

export interface ConciergeSnapshot {
  readonly dir: string;
  readonly commit: string;
  readonly files: readonly string[];
}

export const CONCIERGE_TREE_MAX_BYTES = 1024 ** 3;
export const CONCIERGE_TREE_MAX_FILES = 200_000;

type ConciergeHost = Pick<
  TrustedHost,
  "runPlanner" | "runReviewer" | "prepareConciergeVolume"
> &
  Partial<
    Pick<TrustedHost, "runWorker" | "runVerification" | "runInvestigator">
  > & {
    runConcierge(
      plan: ConciergePlan,
      id: string,
      use: (terminal: {
        attach(
          command: TerminalCommand,
          sink?: TerminalSink,
        ): Promise<TerminalExit | TerminalAttachment>;
      }) => Promise<void>,
      context?: undefined,
      options?: Pick<TrustedHostRunOptions, "secretFile" | "secretTest"> & {
        signal?: AbortSignal;
      },
    ): ReturnType<TrustedHost["runConcierge"]>;
  };

export interface ConciergeDeps {
  readonly scan?: CredentialScanner;
  readonly host: ConciergeHost;
  readonly store: OrchestratorStore;
  readonly readInvestigatorHostTrace?: (executionId: string) => unknown;
  readonly research?: Pick<ResearchService, "research">;
  readonly onSessionStarted?: () => Promise<void>;
  readonly retainSecret?: Parameters<typeof withActorSecret>[7];
  readonly readSecret?: Parameters<typeof withActorSecret>[6];
  readonly openSecretDelivery?: typeof openSecretFileDelivery;
  readonly createEventChannel?: typeof createConciergeEventChannel;
  readonly attachConsole?: typeof attachConciergeConsole;
  readonly recordSecretRefusal?: (
    invocationId: string,
    detail: HostApiSecretRefusal,
  ) => void | Promise<void>;
  readonly liveBaseProvider?: LiveBaseOptions["provider"];
  readonly readCodexExecutor?: typeof readCodexExecutor;
  readonly createLiveBase?: (options: LiveBaseOptions) => LiveBase;
  readonly snapshot: (
    repoRoot: string,
    sessionId: string,
    commit?: string,
    goalRepository?: boolean,
    target?: ConciergeOptions["target"],
  ) => Promise<ConciergeSnapshot>;
  readonly install: ClaudeCodeInstall;
  readonly auth: ClaudeCodeAuth;
  readonly config: Config;
  readonly readHostChecks?: () => NonNullable<Config["hostChecks"]>;
  readonly protectedPaths?: () => readonly string[];
  readonly hostCheckPaths?: {
    agentHome: string;
    auditRoot: string;
    tryJobSlot: () => (() => void) | undefined;
    tryAdvisoryJobSlot?: (onDemand: () => void) => (() => void) | undefined;
    tryRecoverySlot: () => (() => void) | undefined;
    exclusiveWaiter?: (
      weight?: ProfileResources,
    ) => ReturnType<typeof createExclusiveVmJobWaiter>;
  };
  readonly baseImage: string;
  readonly profiles?: ProfileCatalog;
  readonly executorVmConfiguration?: ReadExecutorVmConfiguration;
  readonly conciergeProfile?: SandboxProfile;
  readonly note?: (message: string) => void;
  readonly verification?: Verification;
  readonly readVerification?: () => Verification | undefined;
  readonly readToolchainProfile?: () => ProfileName | undefined;
  readonly readChecks?: () => Pick<
    ResolvedChecks,
    "digest" | "protectedPaths"
  > | null;
  readonly checkConfiguration?: CheckConfiguration;
  readonly taskEnvironment?: Omit<TaskEnvironmentOptions, "autoBuild">;
  readonly listen?: (
    ...args: Parameters<typeof HostApiServer.listen>
  ) => Promise<Pick<HostApiServer, "close">>;
}

interface ConciergeLaunchOptions {
  readonly repoRoot: string;
  readonly target?: Awaited<ReturnType<typeof resolveTarget>>;
  readonly model: string;
  readonly mode?: PermissionMode;
  readonly continue?: boolean;
  readonly onSchedulerReady?: () => void;
  readonly onConductorReady?: () => void;
  readonly canStartWork?: () => boolean;
  readonly onScheduledWork?: (busy: boolean) => void;
  readonly onBaseRefresh?: (busy: boolean) => void;
  readonly workplaceRepair?: InvestigatorOptions["workplaceRepair"];
  readonly lifetimeMs?: number;
  readonly onSession?: (sessionId: string) => void;
  readonly onLiveBase?: (current: (() => Promise<string>) | undefined) => void;
  readonly workplaceSignal?: AbortSignal;
  readonly stopOperatorWrites?: () => Promise<void>;
  readonly recycleHandoffDue?: () => HandoffDue | undefined;
  readonly workplaceHandoffDue?: () => HandoffDue | undefined;
  readonly onSandboxStarted?: (startedAt: number, lifetimeMs: number) => void;
  readonly terminal?: ConciergeTerminalHub;
  readonly onEventChannel?: (
    channel: ConciergeEventChannel | undefined,
    setupFailed?: boolean,
  ) => void;
  readonly onTerminalReady?: () => void;
  readonly onTerminalEnded?: () => void;
  readonly registerConductorWake?: (
    wake: ((admissionOpen?: boolean) => void) | undefined,
  ) => void;
  readonly verifyConductorOwner?: VerifyConductorOwner;
  readonly wakeTaskPublisher?: () => void;
  readonly onRunnerDrain?: (
    drain: Promise<void>,
    lifetimeExpired: boolean,
  ) => void;
  readonly signal?: AbortSignal;
}

export type ConciergeOptions = ConciergeLaunchOptions &
  (
    | {
        readonly schedulerOnly?: true | undefined;
        readonly conductorMsbHomeDigest: string;
      }
    | {
        readonly schedulerOnly?: undefined;
        readonly workplaceSignal: AbortSignal;
        readonly conductorMsbHomeDigest?: string;
      }
  );

function exited(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) =>
      code === 0 ? resolve() : reject(new Error("Concierge archive failed")),
    );
  });
}

async function snapshotSubdirectories(
  dir: string,
  secretFile: boolean,
): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await chmod(path, secretFile ? 0o755 : 0o700);
      await snapshotSubdirectories(path, secretFile);
    } else if (secretFile && entry.isFile()) {
      const { mode } = await lstat(path);
      await chmod(path, mode & 0o100 ? 0o755 : 0o644);
    }
  }
}

interface GitObjectStoreOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  maxBuffer: number;
}

async function withGitObjectStore<T>(
  repoRoot: string,
  parent: string,
  base: string,
  objectDirectory: string | undefined,
  alternate: string,
  use: (options: GitObjectStoreOptions) => Promise<T>,
): Promise<T> {
  const git = "/usr/bin/git";
  const objects =
    objectDirectory ??
    (
      await runFile(
        git,
        ["rev-parse", "--path-format=absolute", "--git-path", "objects"],
        {
          cwd: resolve(repoRoot),
          env: gitEnv,
          timeout: 15_000,
          maxBuffer: 8192,
        },
      )
    ).stdout.replace(/\n$/, "");
  if (!isAbsolute(objects) || /[\0\r\n]/.test(objects))
    throw new Error("Invalid Git object directory");
  const useAlternate =
    objectDirectory === undefined &&
    (await lstat(alternate).catch(missing))?.isDirectory();

  // Expose only objects to Git commands that read the tree.
  const metadata = await mkdtemp(join(parent, ".git-"));
  try {
    await runFile(
      git,
      [
        "init",
        "--bare",
        "--template=",
        base.length === 64 ? "--object-format=sha256" : "--object-format=sha1",
      ],
      { cwd: metadata, env: gitEnv, timeout: 15_000, maxBuffer: 4096 },
    );
    const info = join(metadata, "info");
    await mkdir(info, { recursive: true, mode: 0o700 });
    await writeFile(
      join(info, "attributes"),
      "* -export-subst -export-ignore\n",
      {
        mode: 0o600,
      },
    );
    return await use({
      cwd: metadata,
      env: {
        ...gitEnv,
        GIT_OBJECT_DIRECTORY: objects,
        ...(useAlternate && {
          GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(alternate),
        }),
      },
      timeout: 15_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } finally {
    await rm(metadata, { recursive: true, force: true });
  }
}

/** Read from the private Goal Git repository or directly from the target's objects. */
export async function readTargetInstructionLayers(
  directory: string,
  repoRoot: string,
  base: string,
  role: InstructionLayerRole,
  source: "goal-base" | "planning" | "target",
) {
  const errorSource =
    source === "target" || (source === "planning" && role === "Concierge")
      ? "target"
      : "goal-base";
  try {
    gitCommit(base);
    const privateGit = localGit(directory, "main");
    const privateCommit = async () =>
      base.length === 40 &&
      Boolean(await lstat(join(directory, "repository.git")).catch(missing)) &&
      (await privateGit.hasInstructionCommit(base));
    if (
      source === "goal-base" ||
      (source === "planning" && (await privateCommit()))
    ) {
      if (source === "goal-base" && !(await privateCommit()))
        throw new InstructionLayerError(
          "instruction-layer-unreadable",
          null,
          "goal-base",
        );
      return {
        ...(await readInstructionLayers(privateGit, base, role, errorSource)),
        goalRepository: true,
      };
    }

    return await withGitObjectStore(
      repoRoot,
      directory,
      base,
      undefined,
      join(directory, "repository.git", "objects"),
      async (options) => {
        const git = async (args: string[]) =>
          (
            await runFile("/usr/bin/git", args, {
              ...options,
              encoding: "buffer",
              maxBuffer: 64 * 1024,
            })
          ).stdout;
        if (!(await gitInstructionCommitExists(git, base)))
          throw new InstructionLayerError(
            "instruction-layer-unreadable",
            errorSource === "goal-base" ? null : AGENTS_INSTRUCTION_PATH,
            errorSource,
          );
        const layers = await readInstructionLayers(
          {
            instructionFile: (commit, path, limit) =>
              readGitInstructionFile(git, commit, path, limit).catch(
                (error: unknown) => {
                  if (error instanceof InstructionLayerError) throw error;
                  throw new InstructionLayerError(
                    "instruction-layer-unreadable",
                    path,
                  );
                },
              ),
          },
          base,
          role,
          errorSource,
        );
        return { ...layers, goalRepository: false };
      },
    );
  } catch (error) {
    if (error instanceof InstructionLayerError) throw error;
    throw new InstructionLayerError(
      "instruction-layer-unreadable",
      AGENTS_INSTRUCTION_PATH,
      errorSource,
    );
  }
}

async function createSnapshotDirectory(
  sessionId: string,
  target: NonNullable<ConciergeOptions["target"]>,
  schedulerOnly = false,
) {
  if (!/^[a-f0-9-]{36}$/.test(sessionId)) throw new Error("Invalid session ID");
  const root = await prepareTargetDirectory(
    target.bootstrapRoot,
    target.directory,
    target.env,
  );
  const parent = join(
    root,
    schedulerOnly ? "conductor-snapshots" : "snapshots",
  );
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await checkDirectory(parent);
  const dir = join(parent, sessionId);
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

/** Export a pinned tree without reading worktree files or downloading objects. */
export async function snapshotConciergeRepo(
  repoRoot: string,
  sessionId: string,
  commit?: string,
  goalRepository = false,
  target?: ConciergeOptions["target"],
): Promise<ConciergeSnapshot> {
  target ??= await resolveTarget(repoRoot, repoRoot);
  const dir = await createSnapshotDirectory(sessionId, target);
  try {
    const base =
      commit === undefined
        ? await localMainCommit(resolve(repoRoot))
        : gitCommit(commit);
    return await extractConciergeTree(
      repoRoot,
      target.directory,
      dir,
      base,
      goalRepository,
    );
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export interface ConciergeTreeLimits {
  readonly bytes: number;
  readonly files: number;
}

const conciergeTreeLimits: ConciergeTreeLimits = {
  bytes: CONCIERGE_TREE_MAX_BYTES,
  files: CONCIERGE_TREE_MAX_FILES,
};

async function listConciergeTree(
  base: string,
  options: GitObjectStoreOptions,
  limits: ConciergeTreeLimits,
) {
  const listing = spawn("/usr/bin/git", ["ls-tree", "-r", "-l", "-z", base], {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const completed = exited(listing).then(
    () => true,
    () => false,
  );
  const files: string[] = [];
  const symlinks: { path: string; oid: string; size: number }[] = [];
  const regularFiles = new Map<string, { oid: string; size: number }>();
  let count = 0;
  let totalBytes = 0;
  let pending = "";
  try {
    for await (const chunk of listing.stdout.setEncoding("utf8")) {
      pending += chunk;
      let start = 0;
      for (
        let end = pending.indexOf("\0");
        end !== -1;
        end = pending.indexOf("\0", start)
      ) {
        const entry = pending.slice(start, end);
        start = end + 1;
        const tab = entry.indexOf("\t");
        const header = /^(\d+) (blob|commit) ([a-f0-9]+) +(\d+|-)$/u.exec(
          entry.slice(0, tab),
        );
        if (tab < 0 || !header)
          throw new Error("Concierge tree listing failed");
        const [, mode, type, oid, bytes] = header;
        const size = type === "blob" ? Number(bytes) : 0;
        if (!Number.isFinite(size))
          throw new Error("Concierge tree listing failed");
        totalBytes += size;
        if (++count > limits.files || totalBytes > limits.bytes)
          throw new GitIntegrationError("snapshot-too-large");
        const path = entry.slice(tab + 1);
        if (/^\.local(?:\/|$)/i.test(path)) continue;
        files.push(path);
        if (mode === "120000") symlinks.push({ path, oid: oid!, size });
        if (mode === "100644" || mode === "100755")
          regularFiles.set(path, { oid: oid!, size });
      }
      pending = pending.slice(start);
    }
    if (!(await completed) || pending)
      throw new Error("Concierge tree listing failed");
  } finally {
    listing.kill("SIGKILL");
    await completed;
  }
  return { files, symlinks, regularFiles };
}

/** Materialize a commit into an empty directory owned by the caller. */
export async function extractConciergeTree(
  repoRoot: string,
  targetDir: string,
  dir: string,
  base: string,
  goalRepository: boolean,
  limits: ConciergeTreeLimits = conciergeTreeLimits,
  secretFile = false,
): Promise<ConciergeSnapshot> {
  gitCommit(base);
  await chmod(dir, 0o700);
  const objects = join(targetDir, "repository.git", "objects");
  return withGitObjectStore(
    repoRoot,
    targetDir,
    base,
    goalRepository ? objects : undefined,
    objects,
    async (gitOptions) => {
      const { files, symlinks } = await listConciergeTree(
        base,
        gitOptions,
        limits,
      );
      if (files.length === 0) {
        if (secretFile) await chmod(dir, 0o755);
        return { dir, commit: base, files };
      }
      if (
        secretFile &&
        files.some((path) =>
          path.split("/").some((entry) => /^\.git$/i.test(entry)),
        )
      )
        throw new GitIntegrationError("unsafe-snapshot-git-entry");
      for (const { path, oid, size } of symlinks) {
        if (size > 4096) throw new GitIntegrationError("unsafe-input-symlink");
        const { stdout: bytes } = await runFile(
          "/usr/bin/git",
          ["cat-file", "blob", oid],
          { ...gitOptions, encoding: "buffer", maxBuffer: 4096 },
        );
        if (!isSafeSymlinkTarget(path, bytes))
          throw new GitIntegrationError("unsafe-input-symlink");
      }
      const archive = spawn(
        "/usr/bin/git",
        [
          "archive",
          "--format=tar",
          base,
          "--",
          ".",
          ":(exclude,icase,top).local",
        ],
        {
          cwd: gitOptions.cwd,
          env: gitOptions.env,
          timeout: 120_000,
          killSignal: "SIGKILL",
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      const extract = spawn(
        "/usr/bin/tar",
        // Read through Git's end-of-archive padding to EOF. Otherwise tar can
        // close stdin while the pipeline is still finishing the write.
        [
          "-xf",
          "-",
          "--ignore-zeros",
          "--no-same-owner",
          "--no-same-permissions",
        ],
        {
          cwd: dir,
          env: { PATH: "/usr/bin:/bin" },
          timeout: 120_000,
          killSignal: "SIGKILL",
          stdio: ["pipe", "ignore", "ignore"],
        },
      );
      const results = await Promise.allSettled([
        exited(archive),
        exited(extract),
        pipeline(archive.stdout, extract.stdin),
      ]);
      if (results.some(({ status }) => status === "rejected"))
        throw new Error("Concierge archive failed");
      await snapshotSubdirectories(dir, secretFile);
      if (secretFile) await chmod(dir, 0o755);
      return { dir, commit: base, files };
    },
  );
}

async function readContextFile(
  dir: string,
  path: string,
  remainingBytes: number | undefined,
) {
  // Git can track symlinks. Inspect each parent and open only a regular file.
  const parts = path.split("/");
  for (const part of parts.slice(0, -1)) {
    dir = join(dir, part);
    if (!(await lstat(dir).catch(missing))?.isDirectory())
      return { reason: "not-regular-file" } as const;
  }
  const filePath = join(dir, parts.at(-1)!);
  const info = await lstat(filePath).catch(missing);
  if (!info?.isFile()) return { reason: "not-regular-file" } as const;
  if (info.size > MICROSANDBOX_LIMITS.fileBytes)
    return { reason: "too-large" } as const;
  if (remainingBytes === undefined || info.size > remainingBytes)
    return { reason: "budget" } as const;
  const file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) throw new Error("Concierge snapshot changed");
    return { bytes: bytes.subarray(0, bytesRead) };
  } finally {
    await file.close();
  }
}

function missing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
  return undefined;
}

// Allow up to two files' worth of index bytes, leaving room for README and docs.
const contextIndexMaxBytes = 2 * MICROSANDBOX_LIMITS.fileBytes;
export const contextManifestMaxBytes = 32 * 1024;
// The rest of the manifest covers the index and at most 60 included paths.
const contextOmittedMaxBytes = 16 * 1024;
// Reserve request.json, two instruction files, and the context manifest.
const contextPayloadMaxFiles = MICROSANDBOX_LIMITS.files - 3 - 1;

function trackedPathIndex(tracked: ReadonlySet<string>, allowance: number) {
  const { fileBytes } = MICROSANDBOX_LIMITS;
  const chunks: { lines: string[]; bytes: number }[] = [];
  let chunk = { lines: [] as string[], bytes: 0 };
  chunks.push(chunk);
  let listingBytes = 0;
  let indexedPaths = 0;
  for (const path of tracked) {
    const quoted = JSON.stringify(path);
    const line = (quoted.slice(1, -1) === path ? path : quoted) + "\n";
    const bytes = Buffer.byteLength(line);
    if (bytes > fileBytes || listingBytes + bytes > allowance) break;
    if (chunk.bytes + bytes > fileBytes) {
      if (chunks.length >= contextPayloadMaxFiles) break;
      chunk = { lines: [], bytes: 0 };
      chunks.push(chunk);
    }
    chunk.lines.push(line);
    chunk.bytes += bytes;
    listingBytes += bytes;
    indexedPaths++;
  }
  const marker = () =>
    `... truncated: ${tracked.size - indexedPaths} more paths\n`;
  if (indexedPaths < tracked.size) {
    const markerBytes = Buffer.byteLength(marker());
    if (
      chunk.bytes + markerBytes > fileBytes &&
      listingBytes + markerBytes <= allowance &&
      chunks.length < contextPayloadMaxFiles
    ) {
      chunk = { lines: [], bytes: 0 };
      chunks.push(chunk);
    }
    while (
      chunk.bytes + Buffer.byteLength(marker()) > fileBytes ||
      listingBytes + Buffer.byteLength(marker()) > allowance
    ) {
      const line = chunk.lines.pop();
      if (line === undefined) {
        chunks.pop();
        chunk = chunks.at(-1)!;
        continue;
      }
      const bytes = Buffer.byteLength(line);
      chunk.bytes -= bytes;
      listingBytes -= bytes;
      indexedPaths--;
    }
  }
  const omittedPaths = tracked.size - indexedPaths;
  return {
    omittedPaths,
    indexedPaths,
    chunks: chunks.map(({ lines }, index) => ({
      path: index === 0 ? "files.txt" : `files-${index + 1}.txt`,
      pathCount: lines.length,
      bytes: Buffer.from(
        lines.join("") +
          (omittedPaths && index === chunks.length - 1 ? marker() : ""),
      ),
    })),
  };
}

/** Provisional Planner context, leaving room for the request and both instruction files. */
export async function conciergeContext(
  snapshot: Pick<ConciergeSnapshot, "dir" | "files">,
  includeOrchestratorDocs = true,
): Promise<SandboxFile[]> {
  return renderConciergeContext(
    snapshot.files,
    includeOrchestratorDocs,
    (path, remainingBytes) =>
      readContextFile(snapshot.dir, path, remainingBytes),
  );
}

/** Build Planner context directly from Git when the tree cannot be extracted. */
export function conciergeContextFromCommit(
  repoRoot: string,
  targetDirectory: string,
  commit: string,
  goalRepository: boolean,
  includeOrchestratorDocs: boolean,
): Promise<SandboxFile[]> {
  gitCommit(commit);
  const objects = join(targetDirectory, "repository.git", "objects");
  return withGitObjectStore(
    repoRoot,
    targetDirectory,
    commit,
    goalRepository ? objects : undefined,
    objects,
    async (options) => {
      const { files, regularFiles } = await listConciergeTree(
        commit,
        options,
        conciergeTreeLimits,
      );
      return renderConciergeContext(
        files,
        includeOrchestratorDocs,
        async (path, remainingBytes) => {
          const entry = regularFiles.get(path);
          if (!entry) return { reason: "not-regular-file" };
          if (entry.size > MICROSANDBOX_LIMITS.fileBytes)
            return { reason: "too-large" };
          if (remainingBytes === undefined || entry.size > remainingBytes)
            return { reason: "budget" };
          const { stdout: bytes } = await runFile(
            "/usr/bin/git",
            ["cat-file", "blob", entry.oid],
            {
              ...options,
              encoding: "buffer",
              maxBuffer: MICROSANDBOX_LIMITS.fileBytes,
            },
          );
          return { bytes };
        },
      );
    },
  );
}

async function renderConciergeContext(
  trackedFiles: readonly string[],
  includeOrchestratorDocs: boolean,
  read: (
    path: string,
    remainingBytes?: number,
  ) => ReturnType<typeof readContextFile>,
): Promise<SandboxFile[]> {
  const { fileBytes, files, workspaceBytes } = MICROSANDBOX_LIMITS;
  let remaining =
    workspaceBytes -
    fileBytes -
    INSTRUCTION_LAYERS_MAX_BYTES -
    CODEX_INSTRUCTION_LITERAL_MAX_BYTES -
    contextManifestMaxBytes;
  const tracked = new Set(
    trackedFiles.filter((path) => !/^\.local(?:\/|$)/i.test(path)),
  );
  const { chunks, indexedPaths, omittedPaths } = trackedPathIndex(
    tracked,
    Math.min(contextIndexMaxBytes, remaining),
  );
  const context = chunks.map(({ path, bytes }) => ({ path, bytes }));
  remaining -= context.reduce((size, { bytes }) => size + bytes.byteLength, 0);
  const included: string[] = [];
  const omitted: { path: string; reason: string }[] = [];
  let omittedCount = 0;
  let omittedBytes = 0;
  const docs = (includeOrchestratorDocs ? [...tracked] : [])
    .filter((path) =>
      /^docs\/local-orchestrator\/[a-zA-Z0-9._-]+\.md$/.test(path),
    )
    .sort();
  for (const path of ["README.md", ...docs]) {
    if (!tracked.has(path)) continue;
    const result =
      path.length > 236
        ? { reason: "path-too-long" }
        : await read(
            path,
            context.length < contextPayloadMaxFiles ? remaining : undefined,
          );
    if (result.reason === undefined) {
      context.push({ path, bytes: result.bytes });
      included.push(path);
      remaining -= result.bytes.byteLength;
    } else {
      omittedCount++;
      const entry = { path, reason: result.reason };
      const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (
        omitted.length < files &&
        omittedBytes + size <= contextOmittedMaxBytes
      ) {
        omitted.push(entry);
        omittedBytes += size;
      }
    }
  }
  const manifest = {
    indexFiles: chunks.map(({ path, pathCount }) => ({ path, pathCount })),
    totalPaths: tracked.size,
    indexedPaths,
    truncated: omittedPaths > 0,
    omittedPaths,
    included,
    omitted,
    ...(omittedCount > omitted.length ? { omittedCount } : {}),
  };
  return [
    {
      path: "context-manifest.json",
      bytes: Buffer.from(JSON.stringify(manifest)),
    },
    ...context,
  ];
}

async function waitForDrain(drain: Promise<void>, workplace?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const timeout = Promise.withResolvers<void>();
  const onStop = () => {
    // Allow one full model VM lifetime and a minute for cleanup after a real stop.
    timer = setTimeout(() => {
      timedOut = true;
      timeout.resolve();
    }, MICROSANDBOX_LIMITS.maxLifetimeMs + 60_000);
  };
  if (!workplace || workplace.aborted) onStop();
  else workplace.addEventListener("abort", onStop, { once: true });
  try {
    await Promise.race([drain, timeout.promise]);
    return timedOut ? "concierge-drain-pending" : undefined;
  } catch {
    return "concierge-drain-failed";
  } finally {
    clearTimeout(timer);
    workplace?.removeEventListener("abort", onStop);
  }
}

export const conciergeActionsIgnoredInV2 =
  "concierge.actions is ignored in Workflow v2. The v2 Concierge only talks with the operator and takes no Task actions.";

export async function startConcierge(
  deps: ConciergeDeps,
  options: ConciergeOptions,
) {
  const { host, store, auth, install } = deps;
  const { config, baseImage, profiles, conciergeProfile } = deps;
  requireWorkflowV2(config.workflow, options.target?.project.name);
  const schedulerOnly = options.schedulerOnly === true;
  const interactiveOnly = !schedulerOnly && !!options.workplaceSignal;
  validateConductorMsbHomeDigest(
    options.conductorMsbHomeDigest,
    !interactiveOnly,
  );
  store.enableV2Runtime();
  if (!interactiveOnly) store.assertWorkflowV2Startup();
  const tryVmJobSlot = deps.hostCheckPaths?.tryJobSlot;
  if (!tryVmJobSlot)
    throw new ConfigError(
      "workflow",
      "Workflow v2 requires a VM job slot provider.",
      "Start Concierge with a host that supplies a VM job slot.",
    );
  const verification = deps.readVerification
    ? deps.readVerification()
    : deps.verification;
  requireV2Publish(
    true,
    verification,
    config.publish,
    config.checks,
    deps.checkConfiguration?.readLocal().checks,
  );
  const state = userStateDirectory(options.target?.env ?? process.env);
  const conciergeVariable = schedulerOnly
    ? undefined
    : requireConciergeSecretLaunch(config, auth.mode, state, conciergeProfile);
  const conciergeAuth = conciergeVariable
    ? { mode: "secret-file" as const, variable: conciergeVariable }
    : auth;
  const configPath = conciergeVariable
    ? Object.values(config.mounts ?? {})[0]?.path
    : undefined;
  const mode = parseConciergeMode(
    options.mode === undefined
      ? conciergeVariable
        ? "default"
        : "auto"
      : options.mode,
  );
  if (conciergeVariable) {
    conciergeCommand(
      { ...options, mode },
      conciergeAuth,
      undefined,
      undefined,
      configPath,
    );
    if (!deps.recordSecretRefusal)
      throw new Error("Concierge secret screening audit is required");
  }
  const lifetime =
    options.lifetimeMs === undefined
      ? DEFAULT_CONCIERGE_LIFETIME_MINUTES * 60_000
      : options.lifetimeMs;
  if (
    !Number.isSafeInteger(lifetime) ||
    lifetime < 1 ||
    lifetime > INTERACTIVE_MAX_LIFETIME_MS
  )
    throw new Error("Invalid Concierge lifetime");
  const provider =
    auth.mode === "external" ? undefined : claudeCodeProvider(auth);
  const tools = claudeCodeTools(install, "alpine");
  const harness = claudeRoleHarness({
    auth,
    model: options.model,
    tools,
    profile: "base",
  });
  const { repoRoot } = options;
  const target = options.target ?? (await resolveTarget(repoRoot, repoRoot));
  const { bootstrapRoot, volume: stateVolume, env } = target;
  const environment =
    config.environment?.enabled && deps.taskEnvironment
      ? {
          ...deps.taskEnvironment,
          autoBuild: config.environment.autoBuild === true,
          layers: config.environment,
          host: {
            ...deps.taskEnvironment.host,
            ...(options.signal && {
              signal: deps.taskEnvironment.host.signal
                ? AbortSignal.any([
                    options.signal,
                    deps.taskEnvironment.host.signal,
                  ])
                : options.signal,
            }),
          },
        }
      : undefined;
  if (config.environment?.enabled && !environment)
    throw new Error("Task environment support unavailable");
  const codexOptions = codexExecutorOptions(config);
  const codexInstall = codexOptions
    ? await (deps.readCodexExecutor ?? readCodexExecutor)(
        bootstrapRoot,
        codexOptions,
      )
    : undefined;
  const secretHarness = (actor: SecretActor) => {
    const variable = secretVariable(config, actor);
    if (!variable) return;
    if (auth.mode !== "external")
      throw new ConfigError(
        `secretEnv.${variable}`,
        "Secret grants require claude.auth to be external.",
        "Select external mode or remove the grant and retry.",
      );
    const secretAuth = { mode: "secret-file", variable } as const;
    return claudeRoleHarness({
      auth: secretAuth,
      model: options.model,
      profile: "base",
      shell: actor === "Executor" && SECRET_EXECUTOR_SHELL,
      reportWorkerUsage: actor === "Executor",
      tools: claudeCodeTools(install, "alpine", secretAuth),
    });
  };
  const planner = secretHarness("Planner");
  const reviewer = secretHarness("Reviewer") ?? harness;
  const investigator =
    secretHarness("Investigator") ??
    (auth.mode === "external" ? undefined : harness);
  const executor = codexOptions ? undefined : secretHarness("Executor");
  function runActor<P extends WorkerPlan | ReviewerPlan | VerificationPlan, T>(
    run: (
      plan: P,
      id?: string,
      context?: ExecutionContext,
      options?: TrustedHostRunOptions,
    ) => Promise<T>,
  ) {
    return async (
      plan: P,
      id?: string,
      context?: ExecutionContext,
      runOptions?: TrustedHostRunOptions,
    ): Promise<T> => {
      const execution = store.currentConductorExecution;
      if (execution) {
        const signal = plan.command.signal;
        plan = {
          ...plan,
          command: {
            ...plan.command,
            signal: signal
              ? AbortSignal.any([signal, execution.abort.signal])
              : execution.abort.signal,
          },
        };
      }
      const researchOptions =
        deps.research && plan.command.researchArgv
          ? { ...runOptions, research: deps.research }
          : runOptions;
      const variable = plan.command.claudeSecretVariable;
      if (!variable) return run(plan, id, context, researchOptions);
      try {
        return await withActorSecret(
          config,
          userStateDirectory(env),
          variable,
          baseImage,
          target.repoRoot,
          (secret) => {
            if (execution) store.assertConductorExecutionCurrent(execution);
            return run(plan, id, context, { ...researchOptions, ...secret });
          },
          deps.readSecret,
          deps.retainSecret,
          deps.openSecretDelivery && { openDelivery: deps.openSecretDelivery },
        );
      } catch (error) {
        if (error instanceof ConfigError)
          deps.note?.(`${error.message}\nnext: ${error.next}`);
        throw error;
      }
    };
  }
  const runPlanner = runActor(host.runPlanner.bind(host));
  const runReviewer = runActor(host.runReviewer.bind(host));
  const runInvestigator =
    investigator && host.runInvestigator
      ? runActor(host.runInvestigator.bind(host))
      : undefined;
  if (auth.mode === "external" && !deps.scan)
    throw new Error("Credential screening is required");
  if (deps.scan) {
    requireCredentialScan(
      await prepareTargetDirectory(bootstrapRoot, target.directory, env),
    );
  }

  const reportTaskError = (taskId: string, code: string) =>
    console.error("concierge-conductor-task-failed", taskId, code);
  if (!interactiveOnly) {
    store.setTaskHoldRejectionReporter(reportTaskError);
    store.recoverHostCheck(deps.hostCheckPaths?.tryRecoverySlot);
  }
  const hostCheckJob = store.hostCheckJob();
  if (hostCheckJob?.status === "running")
    throw new Error("Host check job is active");
  if (hostCheckJob) {
    deps.note?.(
      hostCheckJob.status === "tampered"
        ? "Host check tampering detected. Inspect the target state, then open Workplace and clear the tampered host check from the warning banner in Task detail."
        : hostCheckJob.status === "host-fault"
          ? `Host check fault (${[hostCheckJob.fault, hostCheckJob.signal].filter(Boolean).join(", ")}). Resolve it, then open Workplace and clear the host check from the warning banner in Task detail.`
          : "Host check interrupted. Inspect the recorded MSB_HOME, then open Workplace and clear the interrupted host check from the warning banner in Task detail.",
    );
    while (store.hostCheckJob())
      await delay(250, undefined, { signal: options.signal });
  }
  if (!interactiveOnly) {
    const verifyOwner = options.verifyConductorOwner;
    if (verifyOwner)
      await store.recoverConductorSessions(
        async (pid, stopped, digest) =>
          pid !== process.pid && verifyOwner(pid, stopped, digest),
      );
    await store.recoverConductorExecutions(verifyOwner ?? (async () => false));
    store.recoverInterruptedV2Executions();
  }
  options.signal?.throwIfAborted();
  const invocationId = randomUUID();
  const sessionId = (
    schedulerOnly
      ? store.startSession(
          "Concierge",
          invocationId,
          "scheduler",
          options.conductorMsbHomeDigest,
        )
      : store.startSession(
          "Concierge",
          invocationId,
          interactiveOnly ? "interactive" : true,
          options.conductorMsbHomeDigest,
        )
  ).id;
  let snapshotDir: string | undefined;
  let secretDelivery: SecretFileDelivery | undefined;
  let liveBase: LiveBase | undefined;
  let socketDir: string | undefined;
  let server: Pick<HostApiServer, "close"> | undefined;
  let drain: Promise<void> | undefined;
  let drainFailed = false;
  let scheduler: ReturnType<typeof setInterval> | undefined;
  let stallMonitor: ReturnType<typeof setInterval> | undefined;
  let releaseConciergeBoot: (() => void) | undefined;
  const canStartWork = () =>
    options.canStartWork?.() !== false && !options.signal?.aborted;
  const hostCheckWaiter = interactiveOnly
    ? undefined
    : deps.hostCheckPaths?.exclusiveWaiter?.();
  const bootWaiter = schedulerOnly
    ? undefined
    : profiles
      ? createVmJobWaiter<void>(
          env,
          () => ({
            weight: profiles.get("concierge"),
          }),
          canStartWork,
        )
      : deps.hostCheckPaths?.exclusiveWaiter?.(conciergeProfile);
  const actorWaiter = interactiveOnly
    ? undefined
    : deps.hostCheckPaths?.exclusiveWaiter?.();
  const makeConductorWaiter = () => {
    const owner = {};
    const weighted =
      profiles &&
      createVmJobWaiter(
        env,
        (profile?: ProfileName) =>
          profiles.has(profile)
            ? { weight: profiles.get(profile) }
            : { exclusive: true },
        canStartWork,
      );
    const fallback = !weighted && deps.hostCheckPaths?.exclusiveWaiter?.();
    const waiter = weighted || fallback;
    if (!waiter) return;
    return {
      waiter,
      tryStart: (profile?: ProfileName) =>
        weighted
          ? weighted.tryStart(profile, owner)
          : fallback
            ? fallback.tryStart(undefined, owner)
            : undefined,
    };
  };
  const conductorWaiters = new Map<
    string,
    NonNullable<ReturnType<typeof makeConductorWaiter>>
  >();
  const keepConductorTurnDuringDrain = (
    waiter: NonNullable<ReturnType<typeof makeConductorWaiter>>["waiter"],
  ) => {
    // Detached work can queue its first turn while the actor drain is in flight.
    const activeDrain = drain;
    if (activeDrain) void waiter.whileBusy(() => activeDrain).catch(() => {});
  };
  const cancelConductorWait = (executionId: string) => {
    try {
      conductorWaiters.get(executionId)?.waiter.cancel();
    } finally {
      conductorWaiters.delete(executionId);
    }
  };
  const cancelConductorWaits = () => {
    for (const id of conductorWaiters.keys()) cancelConductorWait(id);
  };
  let conductor: Conductor | undefined;
  const stopConductor = () => {
    void conductor?.stop().catch(() => {});
  };
  let stopping = false;
  const isStopping = () => stopping || options.signal?.aborted === true;
  let failure: { error: unknown } | undefined;
  let outcome: Awaited<ReturnType<ConciergeHost["runConcierge"]>>["outcome"] =
    "failed";
  let exitCode: number | null = null;
  let code: Awaited<ReturnType<ConciergeHost["runConcierge"]>>["code"];
  const cleanupErrors: string[] = [];
  let drainError: Awaited<ReturnType<typeof waitForDrain>>;
  const queued = new Set<string>();
  const cancelQueued = (id: string) => {
    const execution = store.getExecution(id);
    if (
      execution?.status === "queued" &&
      execution.requestedBy.kind === "actor" &&
      execution.requestedBy.sessionId === sessionId
    )
      store.finishExecution(id, "cancelled", { code: "session-ended" });
  };

  try {
    options.onSession?.(sessionId);
    if (!interactiveOnly) await deps.onSessionStarted?.();
    options.signal?.throwIfAborted();
    snapshotDir = await createSnapshotDirectory(
      sessionId,
      target,
      schedulerOnly,
    );
    await chmod(snapshotDir, 0o700);
    const mountDir = conciergeVariable
      ? join(snapshotDir, "export")
      : snapshotDir;
    if (conciergeVariable) {
      await mkdir(mountDir);
      await chmod(mountDir, 0o755);
    }
    const liveOptions: LiveBaseOptions = {
      sessionId,
      canRefresh: canStartWork,
      ...(options.onBaseRefresh && { onRefresh: options.onBaseRefresh }),
      targetDir: target.directory,
      mountDir,
      ...(conciergeVariable && { guestReadable: true }),
      ...(schedulerOnly && {
        recordHostBase: (
          event: Parameters<NonNullable<LiveBaseOptions["recordHostBase"]>>[0],
        ) =>
          store.workflowWrite((_db, audit) => {
            if (event.kind === "base-authorized" && store.hostCheckJob())
              throw new OrchestratorStoreError("host-check-blocked");
            audit.append("conductor.base", "project", "project", {
              ...event,
              invocationId,
            });
          }),
      }),
      store,
      ...(config.publish && { publish: config.publish }),
      ...(config.concierge?.baseTreesMaxBytes !== undefined && {
        maxTreeBytes: config.concierge.baseTreesMaxBytes,
      }),
      ...(deps.liveBaseProvider && { provider: deps.liveBaseProvider }),
      readLocal: () => localMainCommit(repoRoot),
      extract: (dir, commit, goalRepository) =>
        extractConciergeTree(
          repoRoot,
          target.directory,
          dir,
          commit,
          goalRepository,
          undefined,
          conciergeVariable !== undefined,
        ),
      async readLayers(commit) {
        const layers = await readTargetInstructionLayers(
          target.directory,
          repoRoot,
          commit,
          "Concierge",
          "planning",
        );
        await (deps.scan ?? builtInCredentialScanner)(layers.bytes);
        return layers;
      },
      context: (snapshot) => conciergeContext(snapshot, target.isDefault),
    };
    const base = (liveBase =
      deps.createLiveBase?.(liveOptions) ?? new LiveBase(liveOptions));
    try {
      await base.start();
    } catch (error) {
      if (!schedulerOnly && !canStartWork() && !options.signal?.aborted)
        throw new WorkplaceAdmissionClosed();
      throw error;
    }
    options.signal?.throwIfAborted();
    const currentMain: ReadCurrentMain = (options) => base.current(options);
    if (!interactiveOnly) options.onLiveBase?.(currentMain);
    socketDir = await mkdtemp(join(socketRoot(), "lo-"));
    const socket = join(socketDir, "h.sock");
    const scan = deps.scan;
    let executorTools: ReturnType<typeof codexTools> | undefined;
    if (codexInstall) {
      const path = join(socketDir, "models.json");
      await writeFile(path, codexInstall.catalog, { flag: "wx", mode: 0o600 });
      executorTools = codexTools({
        binary: codexInstall.binary,
        catalog: {
          path,
          sha256: createHash("sha256")
            .update(codexInstall.catalog)
            .digest("hex"),
        },
      });
    }
    const tasks =
      host.runWorker && host.runVerification
        ? createTaskExecutor({
            directory: await prepareTargetDirectory(
              bootstrapRoot,
              target.directory,
              env,
            ),
            repoRoot,
            ...(scan ? { scan } : {}),
            store,
            currentMain,
            host: {
              runWorker: runActor(host.runWorker.bind(host)),
              runReviewer,
              runVerification: runActor(host.runVerification.bind(host)),
            },
            ...(config.mounts && { reviewerMounts: config.mounts }),
            allowsWorkSession: () =>
              !Object.values(config.mounts ?? {}).some(({ actors }) =>
                actors.includes("Executor"),
              ),
            worker(profile) {
              if (codexOptions && executorTools)
                return codexRoleHarness(
                  codexOptions,
                  executorTools,
                  undefined,
                  profile,
                );
              if (executor) {
                if (profile !== "base") {
                  const error = new ConfigError(
                    "secretEnv",
                    "The Executor's secret grant requires the base profile.",
                    "Choose the base profile for this task or remove the grant.",
                  );
                  deps.note?.(`${error.message}\nnext: ${error.next}`);
                  throw error;
                }
                return executor;
              }
              const guest = guestOf(profile);
              const workerInstall =
                guest === "alpine"
                  ? install
                  : {
                      ...install,
                      binary: join(
                        bootstrapRoot,
                        ".local",
                        "claude-code",
                        CLAUDE_CODE.version,
                        CLAUDE_CODE_BUILDS.debian.platform,
                        "claude",
                      ),
                    };
              return claudeRoleHarness({
                auth,
                model: options.model,
                profile,
                reportWorkerUsage: true,
                tools: claudeCodeTools(workerInstall, guest),
              });
            },
            reviewer,
            ...(config.commits ? { commits: config.commits } : {}),
            hostChecks: deps.readHostChecks ?? config.hostChecks ?? [],
            ...(deps.protectedPaths && { protectedPaths: deps.protectedPaths }),
            ...(deps.hostCheckPaths && {
              hostCheckRun: {
                agentHome: deps.hostCheckPaths.agentHome,
                tryJobSlot: () => {
                  if (isStopping()) return;
                  const release = hostCheckWaiter
                    ? hostCheckWaiter.tryStart()
                    : deps.hostCheckPaths?.tryJobSlot();
                  if (!release) conductor?.yieldAdvisorySlot();
                  return release;
                },
                configFiles: [
                  join(target.configDirectory, "local.json"),
                  userConfigPath(env),
                ],
                runner: new LocalHostCheckRunner({
                  agentHome: deps.hostCheckPaths.agentHome,
                  excludedRoots: [
                    repoRoot,
                    bootstrapRoot,
                    target.directory,
                    userStateDirectory(env),
                    configRoot(env),
                    deps.hostCheckPaths.auditRoot,
                  ],
                  ...(scan && { scan }),
                }),
              },
            }),
            ...(deps.verification ? { verification: deps.verification } : {}),
            ...(deps.readVerification && {
              readVerification: deps.readVerification,
            }),
            ...(deps.readToolchainProfile && {
              readToolchainProfile: deps.readToolchainProfile,
            }),
            ...(environment ? { environment } : {}),
          })
        : undefined;

    const projectTree = gitScopeTreeReader(target.project.identity);
    const privateTree = gitScopeTreeReader(
      join(target.directory, "repository.git"),
    );
    const scopeTree: ScopeTreeReader = async (commit) =>
      (await projectTree(commit)) ?? (await privateTree(commit));
    const runner = new ActorRunner({
      ...(scan ? { scan } : {}),
      store,
      ...(tasks ? { tasks } : {}),
      autoApproveRegistrations: true,
      canScheduleTasks: () => !isStopping() && canStartWork(),
      tryVmJobSlot: () => {
        if (isStopping() || !canStartWork()) return;
        try {
          const release = actorWaiter ? actorWaiter.tryStart() : tryVmJobSlot();
          if (!release) conductor?.yieldAdvisorySlot();
          return release;
        } catch (error) {
          if (error instanceof ConfigError)
            deps.note?.(`${error.message}\nnext: ${error.next}`);
          throw error;
        }
      },
      runPlanner: (...args) => {
        if (isStopping()) throw new Error("Concierge session ended");
        return runPlanner(...args);
      },
      ...(runInvestigator &&
        investigator && {
          investigatorHarness: investigator,
          runInvestigator: (...args) => {
            if (isStopping()) throw new Error("Concierge session ended");
            return runInvestigator(...args);
          },
        }),
      runReviewer,
      harness: reviewer,
      ...(planner ? { plannerHarness: planner } : {}),
      ...(executor ? { executorRequiresBase: true } : {}),
      model: options.model,
      currentMain,
      goalBranchHead: (goalId) => readGoalBranchHead(target.directory, goalId),
      scopeTree,
      instructionLayers: (commit, role, source) =>
        readTargetInstructionLayers(
          target.directory,
          repoRoot,
          commit,
          role,
          source,
        ),
      context: async (commit, goalRepository, options) => {
        const context = base.context(commit);
        if (context !== undefined) return context;
        if (commit === null) throw new Error("Concierge base unavailable");
        const pinned = await deps
          .snapshot(repoRoot, randomUUID(), commit, goalRepository, target)
          .catch((error: unknown) => {
            if (
              options?.screenedFallback &&
              error instanceof GitIntegrationError &&
              error.code === "unsafe-input-symlink"
            )
              return undefined;
            throw error;
          });
        if (!pinned)
          return conciergeContextFromCommit(
            repoRoot,
            target.directory,
            commit,
            goalRepository,
            target.isDefault,
          );
        try {
          if (pinned.commit !== commit)
            throw new Error("Planner snapshot mismatch");
          return await conciergeContext(pinned, target?.isDefault);
        } finally {
          await rm(pinned.dir, { recursive: true, force: true });
        }
      },
    });
    if (!tasks)
      throw new ConfigError(
        "workflow",
        "Workflow v2 requires Executor and verification support.",
        "Start Concierge with a host that supports both.",
      );
    const conductorWaitReasons = new Map<ProfileName | undefined, string>();
    const noteConductorWait = (
      profile: ProfileName | undefined,
      reason?: string,
    ) => {
      if (!reason) {
        conductorWaitReasons.delete(profile);
        return;
      }
      if (conductorWaitReasons.get(profile) !== reason)
        deps.note?.(`Waiting to start a Conductor VM job. ${reason}`);
      conductorWaitReasons.set(profile, reason);
    };
    let nextConductorTick = 0;
    const idleConductorPollMs = 15_000;
    const conductorPollDelay = () =>
      conductor?.hasWaitingVm ? 1_000 : idleConductorPollMs;
    let wakeRevision = 0;
    let drainRequested = false;
    let conciergeStarted = false;
    const schedulerFailed = Promise.withResolvers<void>();
    let scheduledVmSlots = 1;
    let projectConcurrency = config.pacing?.projectConcurrency;
    let schedulingConfigProblem: string | undefined;
    const wake = (admissionOpen?: boolean) =>
      store.withoutConductorExecution(() => {
        if (admissionOpen !== undefined)
          conductor?.admissionChanged(admissionOpen);
        wakeRevision++;
        nextConductorTick = 0;
        scheduleDrain();
      });
    const wakeOnRelease = (release: (() => void) | undefined) =>
      release &&
      (() => {
        store.withoutConductorExecution(() => {
          release();
          wake();
        });
      });
    const failScheduler = () => {
      if (drainFailed) return;
      drainFailed = true;
      hostCheckWaiter?.cancel();
      actorWaiter?.cancel();
      cancelConductorWaits();
      console.error("concierge-runner-failed");
      schedulerFailed.resolve();
      stopConductor();
    };
    conductor =
      !interactiveOnly && tasks && tryVmJobSlot
        ? new Conductor({
            sessionId,
            pacingMaxWaitMs: config.pacing?.maxWaitMs,
            projectConcurrency: () => projectConcurrency,
            vmSlots: () => scheduledVmSlots,
            store,
            tasks,
            currentMain,
            observeHostRecovery: () => observeHostRecovery(store),
            askPlanner: (input) => runner.answerExecutorQuestion(input),
            askDecisionAuthor: (input) =>
              input.kind === "goal"
                ? runner.explainPlannerDecision(
                    input,
                    target.directory,
                    !Object.values(config.mounts ?? {}).some(({ actors }) =>
                      actors.includes("Planner"),
                    ),
                  )
                : tasks.explainExecutorDecision(input),
            ...(runInvestigator && {
              investigate: (input: InvestigatorInput) =>
                runner.investigate(input),
              ...(options.workplaceRepair && {
                workplaceRepair: options.workplaceRepair,
              }),
              async readInvestigatorGuestOutput(taskId: string) {
                const output = store.v2TaskGuestOutput(taskId);
                if (!output) return null;
                const result = await readGuestOutputTail(
                  target.directory,
                  output.id,
                  {
                    lines: 160,
                    bytes: 32 * 1024,
                  },
                );
                return result?.tail ?? null;
              },
              ...(deps.readInvestigatorHostTrace && {
                readInvestigatorHostTrace: deps.readInvestigatorHostTrace,
              }),
            }),
            goalPlanner: {
              run: (input) =>
                runner.runGoalPlanner(
                  input,
                  target.directory,
                  () =>
                    !Object.values(config.mounts ?? {}).some(({ actors }) =>
                      actors.includes("Planner"),
                    ),
                ),
              validateTask: (task, main) =>
                runner.validateGoalPlannerTask(task, main),
              contains: (commit, main) =>
                goalMainContains(target.directory, repoRoot, commit, main),
            },
            scan,
            splitExecutorVmJobs: () => scheduledVmSlots > 1,
            deferExecutorVmForExclusiveTurn: () =>
              hostCheckWaiter?.pending === true ||
              actorWaiter?.pending === true ||
              [...conductorWaiters.values()].some(
                ({ waiter }) => waiter.pending,
              ),
            ...(deps.executorVmConfiguration && {
              executorVmConfiguration: deps.executorVmConfiguration,
            }),
            cancelVmWait: cancelConductorWait,
            hasExclusiveVmWait: (id) =>
              conductorWaiters.get(id)?.waiter.pending === true,
            tryAdvisoryVmSlot: () => {
              if (!canStartWork() || isStopping()) return;
              const probe = deps.hostCheckPaths?.tryAdvisoryJobSlot;
              return wakeOnRelease(
                probe
                  ? probe(() => conductor?.yieldAdvisorySlot())
                  : tryVmJobSlot(),
              );
            },
            tryVmJobSlot(profile, failOnConfigError) {
              if (isStopping() || !canStartWork()) return;
              const execution = store.requireConductorExecution();
              const { id } = execution;
              try {
                let request = conductorWaiters.get(id);
                if (!request) {
                  request = makeConductorWaiter();
                  if (!request) return wakeOnRelease(tryVmJobSlot());
                  conductorWaiters.set(id, request);
                  keepConductorTurnDuringDrain(request.waiter);
                }
                const release = request.tryStart(profile);
                execution.vmJobObservation = request.waiter.observation;
                noteConductorWait(
                  profile,
                  release ? undefined : request.waiter.waitReason(),
                );
                if (release) cancelConductorWait(id);
                return wakeOnRelease(release);
              } catch (error) {
                if (!(error instanceof ConfigError)) throw error;
                deps.note?.(`${error.message}\nnext: ${error.next}`);
                if (failOnConfigError) throw error;
              }
            },
            canContinue: () => !isStopping(),
            canStartWork,
            readChecks: deps.readChecks,
            ...(deps.checkConfiguration && {
              checkConfiguration: deps.checkConfiguration,
            }),
            onTaskError: reportTaskError,
            onWake: wake,
            onCompletion(completion, changed) {
              options.wakeTaskPublisher?.();
              if (
                changed ||
                completion.outcome === "discarded" ||
                completion.reason === "workplace-drain-active"
              )
                wake();
              else {
                // A turn that left its candidate runnable can have the same
                // prerequisite missing on every poll, for example fresh main.
                wakeRevision++;
                nextConductorTick = performance.now() + conductorPollDelay();
                scheduleDrain();
              }
            },
            onExecutionError(error) {
              console.error(
                "concierge-conductor-execution-failed",
                conductorErrorCode(error),
              );
              failScheduler();
            },
          })
        : undefined;
    const runScheduledWork = async () => {
      if (canStartWork()) {
        try {
          const slots = vmJobSlots(env);
          const limit = readLayer("local", target.configDirectory, env).pacing
            ?.projectConcurrency;
          scheduledVmSlots = slots;
          projectConcurrency = limit;
          if (schedulingConfigProblem) nextConductorTick = 0;
          schedulingConfigProblem = undefined;
        } catch (error) {
          if (!(error instanceof ConfigError)) throw error;
          const problem = `${error.message}\nnext: ${error.next}`;
          if (problem !== schedulingConfigProblem) deps.note?.(problem);
          schedulingConfigProblem = problem;
          return;
        }
      }
      const pollActors = () =>
        actorWaiter ? actorWaiter.poll(() => runner.drain()) : runner.drain();
      if (
        canStartWork() &&
        (scheduledVmSlots > 1 ||
          !conductor?.executions.some(
            ({ status, work }) =>
              work !== "advisory-check" && status !== "waiting-for-slot",
          ))
      )
        await (hostCheckWaiter
          ? hostCheckWaiter.poll(pollActors)
          : pollActors());
      if (
        !conductor ||
        isStopping() ||
        (canStartWork()
          ? performance.now() < nextConductorTick
          : !conductor.hasWaitingVm)
      )
        return;
      try {
        const current = conductor;
        const hasWork =
          current.hasWaitingVm ||
          store.hasV2Work() ||
          current.hasPendingAdvisoryChecks;
        for (const { waiter } of conductorWaiters.values()) waiter.refresh();
        const beforeTick = wakeRevision;
        const transitioned = hasWork && (await current.tick());
        if (wakeRevision === beforeTick)
          nextConductorTick = transitioned
            ? 0
            : performance.now() + conductorPollDelay();
        drainRequested ||= transitioned;
        if (transitioned) options.wakeTaskPublisher?.();
      } catch (error) {
        console.error(
          "concierge-conductor-tick-failed",
          conductorErrorCode(error),
        );
        throw error;
      }
    };
    // One scheduler stage can delay polling the others for a full turn.
    const drainWithTurns = [hostCheckWaiter, actorWaiter].reduceRight(
      (run, waiter) => (waiter ? () => waiter.whileBusy(run) : run),
      runScheduledWork,
    );
    const scheduleDrain = () => {
      if (isStopping() || drainFailed || !conciergeStarted) return;
      if (!canStartWork()) {
        hostCheckWaiter?.cancel();
        actorWaiter?.cancel();
        cancelConductorWaits();
        if (!conductor?.hasWaitingVm) {
          if (!drain)
            options.onScheduledWork?.(Boolean(conductor?.executions.length));
          return;
        }
      }
      drainRequested = true;
      if (drain) return;
      drainRequested = false;
      options.onScheduledWork?.(true);
      drain = Promise.resolve()
        .then(() => {
          if (!canStartWork() && !conductor?.hasWaitingVm) return;
          for (const { waiter } of conductorWaiters.values())
            keepConductorTurnDuringDrain(waiter);
          return drainWithTurns();
        })
        .finally(() =>
          options.onScheduledWork?.(Boolean(conductor?.executions.length)),
        );
      void drain.then(() => {
        drain = undefined;
        if (drainRequested && !isStopping()) scheduleDrain();
      }, failScheduler);
    };
    if (conductor) {
      options.signal?.addEventListener("abort", stopConductor, { once: true });
      store.setConductorWake(wake);
      options.registerConductorWake?.(wake);
      options.onConductorReady?.();
    }
    // A pending stage can hold the scheduler's drain open past its threshold.
    if (!interactiveOnly) {
      const observe = () => {
        if (isStopping() || (!canStartWork() && !drain)) return;
        try {
          if (store.observeTaskStalls(config.stall)) wake();
        } catch {
          console.error("task-stall-observation-failed");
        }
      };
      stallMonitor = setInterval(observe, stallPollMs).unref();
      observe();
    }

    if (schedulerOnly) {
      conciergeStarted = true;
      scheduleDrain();
      scheduler = setInterval(scheduleDrain, 1000);
      scheduler.unref();
      options.onSchedulerReady?.();
      const stopped = Promise.withResolvers<void>();
      const onAbort = () => stopped.resolve();
      options.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (!options.signal?.aborted)
          await Promise.race([stopped.promise, schedulerFailed.promise]);
      } finally {
        options.signal?.removeEventListener("abort", onAbort);
      }
      outcome = drainFailed ? "failed" : "ok";
      if (drainFailed) code = "concierge-session-failed";
      exitCode = drainFailed ? null : 0;
    } else {
      const inboxLayers: NonNullable<HostApiOptions["inboxLayers"]> = {
        current: (options) => base.resolvedLayers(options),
      };
      let sandboxStartedAt: number | undefined;
      let researchCallerDeadline: number | undefined;
      if ((config.concierge?.actions ?? []).length)
        deps.note?.(conciergeActionsIgnoredInV2);
      const secretResearch =
        conciergeVariable !== undefined &&
        config.secretEnv?.[conciergeVariable]?.research === true;
      server = await (deps.listen ?? HostApiServer.listen)({
        ...(scan ? { scan } : {}),
        ...(conciergeVariable && {
          secretFile: {
            delivery: () => secretDelivery,
            research: secretResearch,
            recordRefusal: (detail) =>
              deps.recordSecretRefusal!(invocationId, detail),
          },
        }),
        ...(deps.research && {
          research: deps.research,
          researchCallerDeadline: () => researchCallerDeadline,
        }),
        store,
        currentMain,
        scopeTree,
        stateDirectory: target.directory,
        socketPath: socket,
        sessionId,
        inboxLayers,
        memoryHandoffDue: () =>
          options.workplaceHandoffDue?.() ??
          options.recycleHandoffDue?.() ??
          (sandboxStartedAt === undefined
            ? undefined
            : lifetimeHandoffDue(sandboxStartedAt, lifetime, Date.now())),
        inbox: {
          target: target.repoRoot,
          secretTests: () =>
            secretTestFacts(
              config,
              userStateDirectory(env),
              baseImage,
              conciergeProfile,
            ),
        },
        ...(!interactiveOnly && {
          requester: {
            async requestPlanner(input) {
              if (isStopping()) throw new Error("Concierge session ended");
              if (drainFailed) throw new Error("concierge-runner-failed");
              for (const id of queued)
                if (store.getExecution(id)?.status !== "queued")
                  queued.delete(id);
              const id = await runner.requestPlanner(input);
              queued.add(id);
              if (isStopping() || drainFailed) cancelQueued(id);
              else scheduleDrain();
              return id;
            },
          } satisfies HostApiOptions["requester"],
        }),
      });
      options.signal?.throwIfAborted();
      if (deps.hostCheckPaths) {
        const tryBootSlot =
          bootWaiter?.tryStart ?? deps.hostCheckPaths.tryJobSlot;
        let lastReason: string | undefined;
        let nextActivityCheck = 0;
        try {
          for (;;) {
            if (!canStartWork()) throw new WorkplaceAdmissionClosed();
            releaseConciergeBoot = tryBootSlot();
            if (releaseConciergeBoot) break;
            const reason = bootWaiter?.waitReason() ?? vmJobWaitReason(env);
            if (reason !== lastReason)
              deps.note?.(`Waiting to start Concierge. ${reason}`);
            if (
              options.terminal &&
              (reason !== lastReason || Date.now() >= nextActivityCheck)
            ) {
              options.terminal.setVmWait({
                detail: reason,
                runningActors: [
                  ...new Set(
                    store.runningExecutionRows().map(({ actor }) => actor),
                  ),
                ],
              });
              nextActivityCheck = Date.now() + 1000;
            }
            lastReason = reason;
            await delay(250, undefined, { signal: options.signal });
          }
        } catch (error) {
          if (error instanceof ConfigError)
            deps.note?.(`${error.message}\nnext: ${error.next}`);
          throw error;
        } finally {
          options.terminal?.setVmWait();
        }
      }
      if (!conciergeVariable) await host.prepareConciergeVolume(stateVolume);
      options.signal?.throwIfAborted();
      const layers = await base.currentLayers();
      options.signal?.throwIfAborted();
      await (scan ?? builtInCredentialScanner)(layers.text);
      // Read once so the startup prompt and its audit record agree.
      const outputLanguage = store.outputLanguageChoice();
      store.recordSessionInstructionLayers(sessionId, layers, outputLanguage);
      const startupMemory = await store.conciergeMemoryStartup(sessionId, scan);
      options.signal?.throwIfAborted();
      const command = conciergeCommand(
        {
          ...options,
          mode,
          outputLanguage: outputLanguage?.language,
          secretResearch,
        },
        conciergeAuth,
        layers,
        startupMemory,
        configPath,
      );
      const useTerminal: Parameters<ConciergeHost["runConcierge"]>[2] = async (
        terminal,
      ) => {
        releaseConciergeBoot?.();
        releaseConciergeBoot = undefined;
        options.signal?.throwIfAborted();
        if (!interactiveOnly) {
          conciergeStarted = true;
          scheduleDrain();
          // Operator decisions and policy changes can arrive through state.db.
          scheduler = setInterval(scheduleDrain, 1000);
          scheduler.unref();
        }
        const attach = async (sink: TerminalSink) => {
          const attachment = await terminal.attach(
            {
              ...command,
              ...(options.signal && { signal: options.signal }),
            },
            sink,
          );
          if (!("terminal" in attachment))
            throw new Error("Concierge PTY attachment unavailable");
          options.signal?.throwIfAborted();
          return attachment;
        };
        if (options.terminal) {
          try {
            const attachedSize = options.terminal.terminalSize;
            const attachment = await attach({
              ...attachedSize,
              data(chunk) {
                if (!options.signal?.aborted) options.terminal?.data(chunk);
              },
            });
            options.terminal.start(
              attachment,
              () => options.onTerminalReady?.(),
              attachedSize,
            );
            ({ exitCode } = await attachment.finished);
          } finally {
            options.onTerminalEnded?.();
          }
          return;
        }
        if (conciergeVariable) {
          const attachConsole = deps.attachConsole ?? attachConciergeConsole;
          ({ exitCode } = await attachConsole(attach, options.signal));
          return;
        }
        console.error(
          "Guest output reaches this terminal. Disable OSC 52 clipboard access before use.",
        );
        const exit = await terminal.attach(command);
        if (!("exitCode" in exit))
          throw new Error("Concierge TTY exit unavailable");
        ({ exitCode } = exit);
      };
      const runConcierge = (
        secret?: Pick<TrustedHostRunOptions, "secretFile" | "secretTest">,
      ) => {
        if (!canStartWork()) throw new WorkplaceAdmissionClosed();
        sandboxStartedAt = Date.now();
        researchCallerDeadline = performance.now() + lifetime;
        options.onSandboxStarted?.(sandboxStartedAt, lifetime);
        options.signal?.throwIfAborted();
        return host.runConcierge(
          {
            sandbox: {
              profile: "concierge",
              tools: conciergeVariable
                ? claudeCodeTools(install, "alpine", conciergeAuth)
                : tools,
              claude: true,
              ...(provider ? { provider } : {}),
              maxLifetimeMs: lifetime,
              interactive: {
                vsock: { hostPath: socket, port: CONCIERGE_MCP_PORT },
                snapshotDir: mountDir,
                ...(conciergeVariable
                  ? {
                      secretFile: true,
                    }
                  : { stateVolume }),
              },
            },
          },
          invocationId,
          useTerminal,
          undefined,
          secret || options.signal
            ? { ...secret, ...(options.signal && { signal: options.signal }) }
            : undefined,
        );
      };
      ({ outcome, code } = conciergeVariable
        ? await withActorSecret(
            config,
            userStateDirectory(env),
            conciergeVariable,
            baseImage,
            target.repoRoot,
            async ({ secretFile, secretTest }) => {
              secretDelivery = secretFile;
              try {
                return await runConcierge({ secretFile, secretTest });
              } finally {
                secretDelivery = undefined;
              }
            },
            deps.readSecret,
            deps.retainSecret,
            {
              conciergeProfile: conciergeProfile!,
              ...(deps.openSecretDelivery && {
                openDelivery: deps.openSecretDelivery,
              }),
            },
          )
        : await runConcierge());
      if (
        !options.terminal &&
        mode === "auto" &&
        exitCode !== null &&
        exitCode !== 0
      )
        console.error(
          "Concierge exited in auto mode. Check the CLI message above for an auto-mode rejection, then retry with --mode default if needed.",
        );
    }
  } catch (error) {
    failure = { error };
  } finally {
    stopping = true;
    options.signal?.removeEventListener("abort", stopConductor);
    const activeDrain = drain;
    if (conductor) {
      const stopped = conductor.stop();
      if (activeDrain || conductor.executions.length || drainFailed)
        drain = Promise.allSettled([activeDrain, stopped]).then((results) => {
          const errors = results.flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (errors.length) throw new AggregateError(errors);
        });
      else drain = stopped;
      // Cleanup may await another service before it reaches this drain.
      void drain.catch(() => {});
    }
    hostCheckWaiter?.cancel();
    bootWaiter?.cancel();
    actorWaiter?.cancel();
    cancelConductorWaits();
    const stoppedBase = liveBase?.stop();
    releaseConciergeBoot?.();
    clearInterval(scheduler);
    clearInterval(stallMonitor);
    const cleanup = async (code: string, effect: () => unknown) => {
      try {
        await effect();
      } catch {
        cleanupErrors.push(code);
      }
    };
    if (conciergeVariable)
      await cleanup("concierge-event-channel-end-failed", () =>
        options.onEventChannel?.(undefined),
      );
    if (!options.workplaceSignal || options.workplaceSignal.aborted)
      await cleanup("concierge-operator-drain-failed", () =>
        options.stopOperatorWrites?.(),
      );
    await cleanup("concierge-stop-live-base-failed", async () => {
      await stoppedBase;
      if (liveBase && !interactiveOnly) options.onLiveBase?.(undefined);
    });
    // A planned host recycle is not a session failure. Cleanup failures after
    // this point still fail the recycle in the lifecycle audit.
    const recycled =
      options.signal?.reason === CONCIERGE_RECYCLE_ABORT &&
      code === undefined &&
      (exitCode === null || exitCode === 0) &&
      (!failure ||
        (isSandboxCancellation(failure.error, options.signal) &&
          !(
            failure.error instanceof SandboxRuntimeError &&
            failure.error.cleanupFailed
          )));
    if (conductor) {
      store.setConductorWake(undefined);
      options.registerConductorWake?.(undefined);
    }
    const endSession = (drainFailed = false) =>
      store.endSession(sessionId, {
        mode,
        status: drainFailed
          ? "failed"
          : recycled
            ? "cancelled"
            : !failure && outcome === "ok" && exitCode === 0
              ? "succeeded"
              : "failed",
        exitCode,
        ...(drainFailed
          ? { code: "concierge-drain-failed" }
          : recycled
            ? { code: "recycled" }
            : code
              ? { code }
              : {}),
      });
    const v2DrainCleanup = drain ? Promise.withResolvers<void>() : undefined;
    if (v2DrainCleanup && drain) {
      // The active session owns the execution until the drain and its closing audit settle.
      options.onRunnerDrain?.(
        v2DrainCleanup.promise,
        code === "lifetime-expired",
      );
      drainError = await waitForDrain(drain);
      if (drainError && !options.workplaceSignal)
        cleanupErrors.push(drainError);
    }
    if (drain && drainError === "concierge-drain-pending") {
      await cleanup("concierge-record-drain-pending-failed", () =>
        store.recordConciergeDrainPending(sessionId),
      );
      void drain
        .then(
          () => endSession(),
          () => endSession(true),
        )
        .catch(() => console.error("concierge-end-session-failed"))
        .finally(() => v2DrainCleanup?.resolve());
    } else {
      await cleanup("concierge-end-session-failed", () =>
        endSession(drainError === "concierge-drain-failed"),
      );
      v2DrainCleanup?.resolve();
    }
    const closing = cleanup("concierge-close-api-failed", () =>
      server?.close(),
    );
    await cleanup("concierge-cancel-queued-failed", () => {
      for (const id of queued) cancelQueued(id);
    });
    await closing;
    await cleanup(
      "concierge-remove-snapshot-failed",
      () => snapshotDir && rm(snapshotDir, { recursive: true, force: true }),
    );
    await cleanup(
      "concierge-remove-socket-dir-failed",
      () => socketDir && rm(socketDir, { recursive: true, force: true }),
    );
  }
  if (cleanupErrors.length) {
    const message = cleanupErrors.join(", ");
    if (failure && !options.workplaceSignal) console.error(message);
    else throw new Error(message);
  }
  if (
    drainError &&
    options.workplaceSignal &&
    (drainError === "concierge-drain-pending" ||
      (code !== "cleanup-failed" && code !== "concierge-cleanup-required"))
  )
    return {
      sessionId,
      outcome: "failed" as const,
      exitCode,
      code: drainError,
    };
  if (failure) throw failure.error;
  return { sessionId, outcome, exitCode, ...(code ? { code } : {}) };
}

export function parseConciergeArgs(
  args: readonly string[],
  allowDevBridge = false,
) {
  let run = false;
  let resume = false;
  let devBridge = false;
  let devBridgeHostChecks = false;
  let devBridgePort: number | undefined;
  let devBridgeAllowOrigin: string | undefined;
  let target: string | undefined;
  let claudeAuth: ClaudeAuthMode | undefined;
  let volumeShell: string | undefined;
  let mode: ReturnType<typeof parseConciergeMode> | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--run" && !run) run = true;
    else if (args[i] === "--continue" && !resume) resume = true;
    else if (args[i] === "--dev-bridge" && allowDevBridge && !devBridge)
      devBridge = true;
    else if (
      args[i] === "--dev-bridge-host-checks" &&
      allowDevBridge &&
      !devBridgeHostChecks
    )
      devBridgeHostChecks = true;
    else if (
      args[i] === "--dev-bridge-port" &&
      allowDevBridge &&
      devBridgePort === undefined
    ) {
      const value = args[++i];
      if (
        !value ||
        !/^[1-9][0-9]{3,4}$/.test(value) ||
        Number(value) < 1024 ||
        Number(value) > 65535
      )
        throw new Error(
          "--dev-bridge-port must be a decimal integer from 1024 to 65535",
        );
      devBridgePort = Number(value);
    } else if (
      args[i] === "--dev-bridge-allow-origin" &&
      allowDevBridge &&
      devBridgeAllowOrigin === undefined
    ) {
      devBridgeAllowOrigin = parseAllowedOrigin(args[++i] ?? "").origin;
    } else if (args[i] === "--claude-auth" && claudeAuth === undefined)
      claudeAuth = parseClaudeAuthMode(args[++i]);
    else if (args[i] === "--volume-shell" && volumeShell === undefined) {
      volumeShell = args[++i];
      if (!volumeShell || !/^[a-z][a-z0-9-]{0,47}$/.test(volumeShell))
        throw new Error("Invalid mount name");
    } else if (args[i] === "--mode" && mode === undefined)
      mode = parseConciergeMode(args[++i]);
    else if (args[i] === "--target" && target === undefined) {
      target = args[++i];
      if (!target || target.startsWith("--") || target.includes("\0"))
        throw new Error("Invalid Concierge arguments");
    } else throw new Error("Invalid Concierge arguments");
  }
  return {
    run,
    ...(mode === undefined ? {} : { mode }),
    continue: resume,
    target,
    ...(devBridge ? { devBridge } : {}),
    ...(devBridgeHostChecks ? { devBridgeHostChecks } : {}),
    ...(devBridgePort === undefined ? {} : { devBridgePort }),
    ...(devBridgeAllowOrigin === undefined ? {} : { devBridgeAllowOrigin }),
    ...(claudeAuth ? { claudeAuth } : {}),
    ...(volumeShell ? { volumeShell } : {}),
  };
}
