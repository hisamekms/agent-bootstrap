import {
  checkMicrosandboxHome,
  lockMicrosandboxRecovery,
  MICROSANDBOX_CREATE_LABEL,
  microsandboxListHas,
  microsandboxNameReservation,
  microsandboxOwnerAlive,
  readMicrosandboxOwner,
  removeStaleStaging,
  reserveMicrosandboxName,
} from "./microsandbox-name.ts";
import { CONCIERGE_EVENTS_GUEST } from "./concierge-events-guest.ts";
import { EnvironmentError } from "./environments/adapter.ts";
import {
  checkEnvironmentTree,
  validateEnvironmentArchive,
} from "./environments/archive.ts";
import { environmentPath } from "./environments/bun.ts";
import { prepareSandboxLayers } from "./environments/delivery.ts";
import { readTar } from "./oci-image.ts";
import {
  CLAUDE_MANAGED_PATH,
  CLAUDE_MANAGED_STAGING,
  SECRET_FILE_TOOL_COUNT,
} from "./claude-code.ts";
import { SECRET_FILE_PORT } from "./secret-file.ts";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, lstatSync, realpathSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CredentialProvider } from "./credentials.ts";
import { RESEARCH_MCP_CONFIG_FILE } from "./research-tool.ts";
import { workerGitConfig } from "./git-integration.ts";
import {
  checkSecretWorkspaceArchive,
  SECRET_WORKSPACE_MAX_BYTES,
} from "./workspace-tree.ts";
import { boundedLines } from "./lines.ts";
import {
  METRICS_OUTPUT_BYTES,
  parseMicrosandboxMetrics,
} from "./microsandbox-metrics.ts";
import {
  isBunProfile,
  PROFILE_NAMES,
  ProfileCatalog,
} from "./sandbox-profiles.ts";
import {
  DEBUG_SHELL_LIFETIME_MS,
  DEFAULT_SANDBOX_LIFETIME_MS,
  isDebugMount,
  INTERACTIVE_MAX_LIFETIME_MS,
  isConciergeVolumeName,
  isSafeCredentialVariable,
  isTerminalSize,
  permitsProviderHeader,
  RESEARCH_STANDBY_LIFETIME_MS,
  sameProvider,
  SANDBOX_COMMAND_INPUT_LIMIT,
  WORK_SESSION_HEADER_BYTES,
  WORK_SESSION_MAX_BYTES,
  SandboxRuntimeError,
  VERIFICATION_LIFETIME_GRACE_MS,
  VERIFICATION_TAIL_LIMIT,
  VERIFICATION_TAIL_PATH,
  VERIFICATION_TIMEOUT_LIMIT_MS,
  MODEL_COMMAND_TIMEOUT_MS,
  MODEL_LIFETIME_MS,
  TASK_EXECUTION_LIMIT_MS,
  TASK_LIFETIME_GRACE_MS,
  CLAUDE_ENVIRONMENT_SETUP,
  WORKER_MESSAGE_LIMIT,
  WORKER_MESSAGE_PATH,
  WORKER_SCOPE_REQUEST_LIMIT,
  WORKER_SCOPE_REQUEST_PATH,
  terminalEnvEntries,
  type AttachedTerminal,
  type CollectedArtifacts,
  type CollectSpec,
  type ExecResult,
  type InteractiveSpec,
  type ResourceSample,
  type SandboxCommand,
  type SandboxEgressGateway,
  type SandboxHandle,
  type SandboxProvider,
  type SandboxRuntime,
  type SandboxSession,
  type SandboxSpec,
  type SandboxTool,
  type TerminalAttachment,
  type TerminalCommand,
  type TerminalExit,
  type TerminalSink,
} from "./sandbox-runtime.ts";
import {
  verificationCommandScript,
  verificationDirectScript,
  verificationOutputScript,
  verificationRootCommandScript,
  verificationStepCount,
  verificationSetupScript,
  verificationShellScript,
} from "./verification-output.ts";

interface BunTerminal extends AttachedTerminal {
  close(): void;
}

const PTY_DRAIN_MS = 50;

declare const Bun: {
  spawn(
    argv: string[],
    options: {
      cwd: string;
      env: Record<string, string>;
      terminal: {
        cols: number;
        rows: number;
        data(terminal: BunTerminal, chunk: Uint8Array): void;
      };
    },
  ): {
    terminal: BunTerminal;
    exited: Promise<number>;
    signalCode: string | null;
    kill(signal: NodeJS.Signals): void;
  };
};

export function spawnAttachedTerminal(
  argv: string[],
  options: { cwd: string; env: Record<string, string> },
  sink: TerminalSink,
): TerminalAttachment & { exited: Promise<TerminalExit>; stop(): void } {
  const { cols, rows } = sink;
  if (!isTerminalSize(cols, rows))
    throw new SandboxRuntimeError("invalid-input");
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn(argv, {
      ...options,
      terminal: { cols, rows, data: (_, chunk) => sink.data(chunk) },
    });
  } catch {
    throw new SandboxRuntimeError("backend-failure");
  }
  const pty = child.terminal;
  const exited = child.exited.then(
    (code) => ({ exitCode: child.signalCode === null ? code : null }),
    () => {
      throw new SandboxRuntimeError("backend-failure");
    },
  );
  const finished = exited.finally(async () => {
    // PTY reads may still be queued when the child exits.
    await delay(PTY_DRAIN_MS);
    pty.close();
  });
  return {
    terminal: {
      write: (input) => {
        pty.write(input);
      },
      resize: (cols, rows) => {
        if (!isTerminalSize(cols, rows))
          throw new SandboxRuntimeError("invalid-input");
        pty.resize(cols, rows);
      },
    },
    stop: () => child.kill("SIGKILL"),
    exited,
    finished,
  };
}

export interface MicrosandboxConfig {
  readonly binary: string;
  readonly home: string;
  readonly stagingRoot: string;
  readonly profiles: ProfileCatalog;
  /** Required only for specs with `provider`. Used on the host to pass the
   * credential to the backend's TLS substitution at create time. */
  readonly credentials?: CredentialProvider;
  /** The provider egress binding that specs may request: the credential's
   * host, header, variable, port and upstream CA. A spec's `provider` must
   * equal it exactly. At most one entry, because `credentials` is a single
   * credential. Default: none. */
  readonly providers?: readonly SandboxProvider[];
  readonly gatewayHosts?: readonly string[];
  /** Resolve the password for this binding on the host at create time. */
  readonly gatewayPassword?: (
    gateway: SandboxEgressGateway,
  ) => string | Promise<string>;
}

export const GATEWAY_NET_RULES =
  "allow@dns,deny@host,deny@0.0.0.0/0:tcp:53,deny@[::/0]:tcp:53,deny@0.0.0.0/0:tcp:853,deny@[::/0]:tcp:853,allow@0.0.0.0/0:tcp,allow@[::/0]:tcp";

const METRICS_TIMEOUT_MS = 1000;
const VERIFICATION_TIMEOUT_REMOVAL_MS = 3000;
const TIMEOUT_TAIL_MS = 3000;
const SANDBOX_NAME =
  /^bootstrap-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
/** Applied by launchers before per-create owner records; recovery only. */
const LEGACY_RESEARCHER_LABEL = "agent-bootstrap-researcher";
const RESEARCHER_AVAILABILITY_TIMEOUT_MS = 3000;

/** Conservative fixed bounds for this initial offline adapter. */
export const MICROSANDBOX_LIMITS = {
  files: 64,
  fileBytes: 256 * 1024,
  workspaceBytes: 1024 * 1024,
  outputBytes: 1024 * 1024,
  commandTimeoutMs: MODEL_COMMAND_TIMEOUT_MS,
  defaultLifetimeMs: DEFAULT_SANDBOX_LIFETIME_MS,
  maxLifetimeMs: MODEL_LIFETIME_MS,
  /** Ceilings for a host-assigned Task Worker or Reviewer sandbox. */
  taskCommandTimeoutMs: TASK_EXECUTION_LIMIT_MS,
  taskMaxLifetimeMs: TASK_EXECUTION_LIMIT_MS + TASK_LIFETIME_GRACE_MS,
  interactiveMaxLifetimeMs: INTERACTIVE_MAX_LIFETIME_MS,
  backendTimeoutMs: 15_000,
  tools: 8,
  toolBytes: 512 * 1024 * 1024,
  sessionLineBytes: 1024 * 1024,
  sessionBytes: 16 * 1024 * 1024,
  sessionStopMs: 5000,
  gitDirBytes: 2 * 1024 * 1024 * 1024,
  gitDirEntries: 200_000,
  treeBytes: SECRET_WORKSPACE_MAX_BYTES,
  collectedTreeBytes: 512 * 1024 * 1024,
  treeStepTimeoutMs: 120_000,
} as const;

const COLLECT_GUEST = "/tmp/agent-bootstrap-collect.tar";
const TREE_GUEST = "/tmp/agent-bootstrap-tree.tar";
const BASE_TREE_GUEST = "/tmp/agent-bootstrap-base-tree.tar";
const ENVIRONMENT_GUEST = "/tmp/agent-bootstrap-environment.tar";
const ENVIRONMENT_SETUP_GUEST = "/tmp/agent-bootstrap-environment.sh";

// Pass literal operands to BusyBox tar. Use bounded batches so a wide
// checkout cannot exceed the Linux argv limit.
const collectWithEnvironment = `
  const { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require("node:fs");
  const roots = new Set(process.argv.slice(2));
  const ancestors = new Set();
  for (const root of roots) {
    for (let i = root.lastIndexOf("/"); i > 0; i = root.lastIndexOf("/", i - 1))
      ancestors.add(root.slice(0, i));
  }
  process.chdir("/workspace");
  const temporary = mkdtempSync("/tmp/agent-bootstrap-pack-");
  const batchTar = temporary + "/batch.tar";
  const directories = temporary + "/directories";
  const output = openSync("${COLLECT_GUEST}", "w", 0o600);
  const limit = ${MICROSANDBOX_LIMITS.collectedTreeBytes};
  let written = 0;
  let members = [];
  let argumentBytes = 0;
  function append(operands) {
    const result = Bun.spawnSync(["/bin/tar", "-cf", batchTar, ...operands],
      { stdout: "ignore", stderr: "ignore" });
    if (result.exitCode !== 0 || statSync(batchTar).size > limit) throw new Error();
    const bytes = readFileSync(batchTar);
    // Keep whole tar records and drop only the end marker and its padding.
    // Within the collection size limit, tar entry sizes fit the octal field.
    let offset = 0;
    for (;;) {
      const block = bytes.subarray(offset, offset + 512);
      if (block.length !== 512) throw new Error();
      if (block.every((byte) => byte === 0)) break;
      const size = block.toString("ascii", 124, 136).replace(/\\0.*$/, "").trim();
      if (!/^[0-7]+$/.test(size)) throw new Error();
      offset += 512 + Math.ceil(Number.parseInt(size, 8) / 512) * 512;
    }
    written += offset;
    if (written + 1024 > limit) throw new Error();
    writeFileSync(output, bytes.subarray(0, offset));
  }
  function flush() {
    if (!members.length) return;
    append(["--exclude", "./.git", "--exclude", ".git", ...members]);
    members = [];
    argumentBytes = 0;
  }
  function visit(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = path + "/" + entry.name;
      if (entry.name === ".git" || roots.has(child)) continue;
      if (ancestors.has(child) && entry.isDirectory()) {
        // Archive the directory headers from empty stubs to avoid recursing
        // into the delivered outputs with BusyBox tar.
        mkdirSync(directories + "/" + child);
        visit(child);
        continue;
      }
      const argumentSize = Buffer.byteLength(child) + 16;
      if (argumentBytes + argumentSize > 128 * 1024) flush();
      members.push(child);
      argumentBytes += argumentSize;
    }
  }
  try {
    mkdirSync(directories);
    visit(".");
    flush();
    append(["-C", directories, "."]);
    writeFileSync(output, Buffer.alloc(1024));
  } finally {
    closeSync(output);
    rmSync(temporary, { recursive: true, force: true });
  }
`;

/** Total bytes of a directory of plain files and directories. Any symlink or
 * special file, or exceeding a bound, is invalid input. */
async function plainTreeBytes(root: string): Promise<number> {
  let total = 0;
  let entries = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const name of await readdir(dir)) {
      if (++entries > MICROSANDBOX_LIMITS.gitDirEntries) invalid();
      const path = join(dir, name);
      const info = await lstat(path);
      if (info.isDirectory()) await walk(path);
      else if (info.isFile()) {
        total += info.size;
        if (total > MICROSANDBOX_LIMITS.gitDirBytes) invalid();
      } else invalid();
    }
  };
  await walk(root);
  return total;
}

async function checkRepository(
  repository: NonNullable<SandboxSpec["repository"]>,
): Promise<void> {
  const { gitDir, tree, baseTree } = repository;
  const archives = baseTree === undefined ? [tree] : [tree, baseTree];
  for (const path of [gitDir, ...archives]) {
    if (typeof path !== "string" || !isAbsolute(path) || /[\0:\r\n]/.test(path))
      invalid();
  }
  const git = await lstat(gitDir).catch(() => null);
  if (!git?.isDirectory()) invalid();
  for (const path of archives) {
    const archive = await lstat(path).catch(() => null);
    if (!archive?.isFile() || archive.size > MICROSANDBOX_LIMITS.treeBytes)
      invalid();
  }
  await plainTreeBytes(gitDir);
}

type ProcessResult = {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  failure?: "timed-out" | "cancelled" | "output-limit" | "backend-failure";
};

type State = {
  id: string;
  reservation: Awaited<ReturnType<typeof reserveMicrosandboxName>>;
  directory: string;
  deadline: number;
  interactive: boolean;
  verification: boolean;
  taskExecution: boolean;
  workSessionAllowed: boolean;
  timedOut?: true;
  environment?: { outputs: readonly string[]; toolsPath: string; path: string };
  terminal?: { stop(): void; finished: Promise<{ exitCode: number | null }> };
  busy: boolean;
  closed: boolean;
  removed: boolean;
  createUncertain?: true;
  destruction?: Promise<void>;
  sampling?: {
    controller: AbortController;
    result: Promise<ResourceSample | null>;
  };
  finalSample?: ResourceSample;
};

type NetworkConfig = {
  args: string[];
  gateway: SandboxEgressGateway | undefined;
  provider: SandboxProvider | undefined;
};

function invalid(): never {
  throw new SandboxRuntimeError("invalid-input");
}

function boundedInteger(value: number, maximum: number): void {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) invalid();
}

function relativePath(path: string): void {
  if (
    typeof path !== "string" ||
    path.length > 240 ||
    !/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*$/.test(path)
  )
    invalid();
  if (path.split("/").some((part) => part === "." || part === "..")) invalid();
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    size += (chunk as Buffer).length;
    if (size > MICROSANDBOX_LIMITS.toolBytes) invalid();
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function checkTools(
  tools: readonly SandboxTool[],
  secretFile = false,
): SandboxTool[] {
  if (
    tools.length >
    (secretFile ? SECRET_FILE_TOOL_COUNT : MICROSANDBOX_LIMITS.tools)
  )
    invalid();
  const guests = new Set<string>();
  return tools.map((tool) => {
    if (
      typeof tool.hostPath !== "string" ||
      !isAbsolute(tool.hostPath) ||
      /[\0:\r\n]/.test(tool.hostPath) ||
      typeof tool.guestPath !== "string" ||
      !/^\/tmp\/[a-zA-Z0-9._-]{1,64}$/.test(tool.guestPath) ||
      (secretFile && tool.guestPath === CLAUDE_MANAGED_STAGING) ||
      tool.guestPath.split("/").some((part) => part === "." || part === "..") ||
      guests.has(tool.guestPath) ||
      typeof tool.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(tool.sha256)
    )
      invalid();
    guests.add(tool.guestPath);
    return { ...tool };
  });
}

/** Backend arguments for provider substitution over the gateway. */
function providerArgs(provider: SandboxProvider): string[] {
  const port = provider.port ?? 443;
  return [
    "--tls-intercept",
    ...(port !== 443 ? ["--tls-intercept-port", String(port)] : []),
    ...(provider.upstreamCaCertPath
      ? [
          "--tls-upstream-ca-cert-for",
          `${provider.host}=${provider.upstreamCaCertPath}`,
        ]
      : []),
    "--secret",
    `${provider.secretEnv}:headers=${provider.header ?? "authorization"}@${provider.host}`,
    "--secret-violation-action",
    "block",
  ];
}

function checkVolumeName(name: string): void {
  if (!isConciergeVolumeName(name)) invalid();
}

function debugArgs(spec: SandboxSpec): string[] {
  if (spec.debugMounts === undefined) return [];
  if (
    !spec.egressGateway ||
    spec.provider ||
    spec.claude ||
    spec.claudeManagedSettings ||
    spec.mounts ||
    spec.interactive ||
    spec.tools ||
    spec.repository ||
    spec.files ||
    spec.readOnlyFiles ||
    spec.maxLifetimeMs !== DEBUG_SHELL_LIFETIME_MS ||
    spec.debugMounts.length > 16 ||
    spec.debugMounts.some((mount) => !isDebugMount(mount))
  )
    invalid();
  return spec.debugMounts.flatMap(({ host, guest, readOnly }) => [
    "--mount-dir",
    `${host}:${guest}${readOnly ? ":ro" : ""}`,
  ]);
}

export const CONCIERGE_MCP_PORT = 5000;

function conciergeInteractiveArgs(
  hostPath: string,
  port: number,
  snapshotDir: string,
) {
  return [
    "--vsock",
    `${hostPath}:${port}`,
    "--mount-dir",
    `${snapshotDir}:/repo:ro`,
  ];
}

function secretSocketArgs(path: string) {
  return ["--vsock", `${path}:${SECRET_FILE_PORT}`];
}

export function conciergeSecretChannelArgs(paths: {
  readonly hostPath: string;
  readonly snapshotDir: string;
  readonly secretSocket: string;
  readonly eventsDir: string;
}) {
  return [
    ...conciergeInteractiveArgs(
      paths.hostPath,
      CONCIERGE_MCP_PORT,
      paths.snapshotDir,
    ),
    ...conciergeEventsArgs(paths.eventsDir),
    ...secretSocketArgs(paths.secretSocket),
  ];
}

function conciergeEventsArgs(eventsDir: string) {
  return ["--mount-dir", `${eventsDir}:${CONCIERGE_EVENTS_GUEST}:ro`];
}

function interactiveArgs(spec: SandboxSpec): string[] {
  const { interactive } = spec;
  if (interactive === undefined) {
    if (spec.profile === "concierge" && spec.debugMounts === undefined)
      invalid();
    return [];
  }
  if (
    !interactive ||
    spec.profile !== "concierge" ||
    (!spec.egressGateway && !("volumeShell" in interactive)) ||
    spec.repository !== undefined ||
    spec.readOnlyFiles !== undefined ||
    spec.files !== undefined ||
    spec.hostTcpPort !== undefined
  )
    invalid();
  if ("volumeShell" in interactive) {
    if (
      interactive.volumeShell !== true ||
      "secretFile" in interactive ||
      "eventsDir" in interactive ||
      spec.provider ||
      spec.mounts?.length !== 1 ||
      spec.mounts[0]?.readOnly !== false ||
      spec.claude
    )
      invalid();
    return [];
  }
  if (!interactive.vsock) invalid();
  const {
    vsock: { hostPath, port },
    snapshotDir,
  } = interactive;
  for (const path of [
    hostPath,
    snapshotDir,
    ...("eventsDir" in interactive ? [interactive.eventsDir] : []),
  ])
    if (
      typeof path !== "string" ||
      !isAbsolute(path) ||
      resolve(path) !== path ||
      /[\0:=,\r\n]/.test(path)
    )
      invalid();
  if (Buffer.byteLength(hostPath) >= 100 || port < 1024) invalid();
  boundedInteger(port, 65_535);
  if ("secretFile" in interactive) {
    const { eventsDir } = interactive;
    if (
      interactive.secretFile !== true ||
      "stateVolume" in interactive ||
      (eventsDir !== undefined &&
        (dirname(eventsDir) !== dirname(snapshotDir) ||
          eventsDir === snapshotDir)) ||
      spec.claude !== true ||
      spec.provider !== undefined ||
      spec.debugMounts !== undefined ||
      spec.mounts?.length !== 1 ||
      spec.mounts[0]?.readOnly !== false ||
      spec.claudeSecretSocket === undefined ||
      spec.claudeSecretSocket === hostPath ||
      port !== CONCIERGE_MCP_PORT
    )
      invalid();
    return [
      ...conciergeInteractiveArgs(hostPath, port, snapshotDir),
      ...(eventsDir === undefined ? [] : conciergeEventsArgs(eventsDir)),
    ];
  }
  if ("eventsDir" in interactive) invalid();
  checkVolumeName(interactive.stateVolume);
  return [
    "--vsock",
    `${hostPath}:${port}`,
    "--mount-named",
    `${interactive.stateVolume}:/state`,
    "--mount-dir",
    `${snapshotDir}:/repo:ro`,
  ];
}

function mountArgs(spec: SandboxSpec): string[] {
  const args: string[] = [];
  if (spec.claudeManagedSettings !== undefined) {
    if (spec.claude !== true || !isMountHostPath(spec.claudeManagedSettings))
      invalid();
    if (!spec.claudeSecretSocket && spec.researcher !== true)
      args.push(
        "--mount-file",
        `${spec.claudeManagedSettings}:${CLAUDE_MANAGED_PATH}:ro`,
      );
  }
  const paths = new Set<string>();
  for (const mount of spec.mounts ?? []) {
    if (
      (!spec.claudeManagedSettings &&
        !(spec.interactive && "volumeShell" in spec.interactive)) ||
      !isMountHostPath(mount.hostPath) ||
      !/^\/mnt\/[a-z0-9][a-z0-9._-]{0,63}$/.test(mount.guestPath) ||
      typeof mount.readOnly !== "boolean" ||
      paths.has(mount.guestPath)
    )
      invalid();
    paths.add(mount.guestPath);
    args.push(
      "--mount-dir",
      `${mount.hostPath}:${mount.guestPath}${mount.readOnly ? ":ro" : ""}`,
    );
  }
  return args;
}

function secretFileArgs(spec: SandboxSpec): string[] {
  const path = spec.claudeSecretSocket;
  if (path === undefined) return [];
  const interactive = spec.interactive;
  const concierge =
    interactive &&
    "secretFile" in interactive &&
    interactive.secretFile === true;
  if (
    !isMountHostPath(path) ||
    Buffer.byteLength(path) >= 100 ||
    !spec.claudeManagedSettings ||
    !/^[a-f0-9]{64}$/.test(spec.claudeManagedSettingsDigest ?? "") ||
    (spec.profile ?? "base") !== (concierge ? "concierge" : "base") ||
    !spec.egressGateway ||
    spec.provider ||
    spec.debugMounts ||
    (!concierge && (spec.interactive || spec.mounts?.length))
  )
    invalid();
  return secretSocketArgs(path);
}

function checkSecretSocket(path: string) {
  const parent = dirname(path);
  const directory = lstatSync(parent, { throwIfNoEntry: false });
  const socket = lstatSync(path, { throwIfNoEntry: false });
  const uid = process.getuid?.();
  if (
    !directory?.isDirectory() ||
    directory.uid !== uid ||
    (directory.mode & 0o7777) !== 0o700 ||
    realpathSync(parent) !== parent ||
    !socket?.isSocket() ||
    socket.uid !== uid ||
    (socket.mode & 0o7777) !== 0o600
  )
    invalid();
}

function isMountHostPath(path: string) {
  return (
    typeof path === "string" &&
    isAbsolute(path) &&
    resolve(path) === path &&
    !/[\0:=,\r\n]/.test(path)
  );
}

function checkClaudeManagedSettings(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (
    !info?.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o7777) !== 0o600 ||
    realpathSync(path) !== path
  )
    invalid();
}

function checkInteractivePaths(spec: InteractiveSpec): void {
  const {
    vsock: { hostPath },
    snapshotDir,
  } = spec;
  const uid = process.getuid?.();
  if (uid === undefined) invalid();
  // Check from the root down so lstat never traverses an unchecked parent.
  const checkDir = (path: string, privateMode?: number): void => {
    const parent = dirname(path);
    if (parent !== path) checkDir(parent);
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info?.isDirectory()) invalid();
    const mode = info.mode & 0o7777;
    if (
      privateMode !== undefined
        ? info.uid !== uid || mode !== privateMode
        : (info.uid !== uid && info.uid !== 0) ||
          ((mode & 0o022) !== 0 && !(info.uid === 0 && mode === 0o1777))
    )
      invalid();
  };
  if (spec.secretFile === true) {
    checkDir(dirname(snapshotDir), 0o700);
    checkDir(snapshotDir, 0o755);
    if (spec.eventsDir !== undefined) checkDir(spec.eventsDir, 0o755);
  } else {
    checkDir(snapshotDir, 0o700);
  }
  checkDir(dirname(hostPath));
  const socket = lstatSync(hostPath, { throwIfNoEntry: false });
  if (
    !socket?.isSocket() ||
    socket.uid !== uid ||
    (socket.mode & 0o7777) !== 0o600
  )
    invalid();
}

function terminalArgs(command: TerminalCommand): string[] {
  if (
    !Array.isArray(command.argv) ||
    command.argv.length < 1 ||
    command.argv.length > 64 ||
    [...command.argv].some(
      (arg) => typeof arg !== "string" || arg.includes("\0"),
    ) ||
    (command.workdir !== undefined &&
      command.workdir !== "/repo" &&
      command.workdir !== "/state" &&
      command.workdir !== "/")
  )
    invalid();
  const assignments = terminalEnvEntries(command.env).map(
    ([name, value]) => `${name}=${value}`,
  );
  if (!assignments.length) return [...command.argv];
  // env interprets leading NAME=value arguments as assignments, even after --.
  if (!command.argv[0] || command.argv[0].includes("=")) invalid();
  return ["/usr/bin/env", "--", ...assignments, ...command.argv];
}

export function networkArgs(gateway?: SandboxEgressGateway): string[] {
  return gateway
    ? [
        "--no-net",
        "--net-rule",
        GATEWAY_NET_RULES,
        "--dns-nameserver",
        `127.0.0.1:${gateway.dnsPort}`,
        "--proxy",
        `socks5://127.0.0.1:${gateway.socksPort}`,
        "--socks5-username",
        gateway.username,
        "--socks5-password-env",
        gateway.passwordEnv,
      ]
    : ["--no-net"];
}

export function digestNetworkArgs(args: readonly string[]): string {
  // JSON preserves the exact argument boundaries and order.
  return createHash("sha256").update(JSON.stringify(args)).digest("hex");
}

// All adapter instances in this launcher can encounter the same owner record.
const activeMicrosandboxCreates = new Set<string>();

/** Host-only adapter. Callers must supply dedicated trusted host directories and
 * a cached digest-pinned image containing /bin/sh, base64, wc and test. */
// This wrapper is executed as root inside the disposable guest only.
export const workSessionCaptureWrapper = `
    # End leftover agent processes before checking and opening the transcript.
    # Repeat to catch children that were forked during the first sweep.
    test -r /proc/$$/status
    while :; do
      live=0
      for proc in /proc/[0-9]*; do
        if awk '/^State:/ { dead = ($2 == "Z" || $2 == "X") }
          /^Uid:/ { agent = ($2 == 1000 || $3 == 1000 || $4 == 1000 || $5 == 1000) }
          END { exit !(agent && !dead) }' "$proc/status" 2>/dev/null; then
          live=1
          kill -KILL "\${proc##*/}" 2>/dev/null || :
        fi
      done
      test "$live" -ne 0 || break
    done
    exec /bin/sh -ec "$1"
`;

export class MicrosandboxRuntime implements SandboxRuntime {
  readonly #config: MicrosandboxConfig;
  readonly #states = new WeakMap<SandboxHandle, State>();

  constructor(config: MicrosandboxConfig) {
    for (const path of [config.binary, config.home, config.stagingRoot]) {
      if (
        typeof path !== "string" ||
        !isAbsolute(path) ||
        /[\0:\r\n]/.test(path)
      )
        invalid();
    }
    if (!(config.profiles instanceof ProfileCatalog)) invalid();
    if (config.providers && config.providers.length > 1) invalid();
    this.#config = {
      ...config,
      ...(config.gatewayHosts
        ? { gatewayHosts: Object.freeze([...config.gatewayHosts]) }
        : {}),
      ...(config.providers
        ? {
            providers: Object.freeze(
              config.providers.map((provider) =>
                Object.freeze({ ...provider }),
              ),
            ),
          }
        : {}),
    };
  }

  #env(extra: Record<string, string> = {}) {
    return {
      ...extra,
      PATH: "/usr/bin:/bin",
      MSB_HOME: this.#config.home,
      MSB_BACKEND: "local",
    };
  }

  #run(
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
    extraEnv?: Record<string, string>,
    maxBuffer: number = MICROSANDBOX_LIMITS.outputBytes,
    input?: Uint8Array,
  ): Promise<ProcessResult> {
    if (signal?.aborted)
      return Promise.resolve({
        code: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        failure: "cancelled",
      });
    return new Promise((resolve) => {
      const child = spawn(this.#config.binary, [...args], {
        env: this.#env(extraEnv),
        cwd: this.#config.home,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      const output = child.stdout!;
      const errors = child.stderr!;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let settled = false;
      const finish = (
        code: number | null,
        failure?: ProcessResult["failure"],
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        resolve({
          code,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
          ...(failure ? { failure } : {}),
        });
      };
      const interrupt = (reason: NonNullable<ProcessResult["failure"]>) => {
        if (settled) return;
        finish(null, reason);
        try {
          child.kill("SIGKILL");
        } catch {
          // The backend removal still has to run if signalling the CLI fails.
        }
        // A backend descendant can hold the pipes after the CLI has gone.
        // Do not wait for either the process or stdio close to settle.
        child.stdin?.destroy();
        output.destroy();
        errors.destroy();
        child.unref();
      };
      const capture = (pipe: typeof output, chunks: Buffer[]) => {
        let size = 0;
        pipe.on("data", (chunk: Buffer) => {
          if (settled) return;
          if (size + chunk.length > maxBuffer) {
            interrupt("output-limit");
            return;
          }
          chunks.push(chunk);
          size += chunk.length;
        });
      };
      const cancel = () => interrupt("cancelled");
      const timer = setTimeout(() => interrupt("timed-out"), timeoutMs);
      child.on("error", () => interrupt("backend-failure"));
      child.once("close", (code) =>
        finish(code, code === null ? "backend-failure" : undefined),
      );
      capture(output, stdout);
      capture(errors, stderr);
      child.stdin?.on("error", () => interrupt("backend-failure"));
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      if (!settled && input !== undefined) child.stdin!.end(input);
    });
  }

  async #checked(
    args: readonly string[],
    extraEnv?: Record<string, string>,
    timeoutMs: number = MICROSANDBOX_LIMITS.backendTimeoutMs,
  ): Promise<ProcessResult> {
    const result = await this.#run(args, timeoutMs, undefined, extraEnv);
    if (result.failure || result.code !== 0)
      throw new SandboxRuntimeError(result.failure ?? "backend-failure");
    return result;
  }

  #state(handle: SandboxHandle, allowTimeoutTail = false): State {
    const state = this.#states.get(handle);
    if (!state || state.closed || (state.timedOut && !allowTimeoutTail))
      throw new SandboxRuntimeError("unknown-handle");
    if (state.busy || state.destruction) throw new SandboxRuntimeError("busy");
    return state;
  }

  async #withCleanup(state: State, failure: unknown): Promise<never> {
    let cleanupFailed = false;
    try {
      await this.#destroy(state);
    } catch {
      cleanupFailed = true;
    }
    throw new SandboxRuntimeError(
      failure instanceof SandboxRuntimeError ? failure.code : "backend-failure",
      cleanupFailed,
      cleanupFailed && !state.removed ? state.id : undefined,
    );
  }

  /** The backend does not verify digest-form local tags, so before every
   * create the reported image digest must equal the one in the reference.
   * Run failures keep the backend codes; a wrong answer is invalid-input.
   * Backend output never reaches the error. */
  async #verifyImage(image: string): Promise<void> {
    const result = await this.#checked([
      "image",
      "inspect",
      "--format",
      "json",
      image,
    ]);
    let reported: unknown;
    try {
      const parsed: unknown = JSON.parse(result.stdout.toString("utf8"));
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      )
        reported = (parsed as { digest?: unknown }).digest;
    } catch {
      invalid();
    }
    if (reported !== `sha256:${image.slice(-64)}`) invalid();
  }

  #network(spec: SandboxSpec): NetworkConfig {
    if ("hostTcpPort" in spec) invalid();
    const requestedProvider = spec.provider;
    if (
      requestedProvider !== undefined &&
      (!requestedProvider || typeof requestedProvider !== "object")
    )
      invalid();
    const provider = requestedProvider ? { ...requestedProvider } : undefined;
    if (
      provider &&
      (!this.#config.credentials ||
        !permitsProviderHeader(provider, this.#config.gatewayHosts) ||
        typeof provider.host !== "string" ||
        !this.#config.providers?.some((allowed) =>
          sameProvider(allowed, provider),
        ) ||
        !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
          provider.host,
        ) ||
        typeof provider.secretEnv !== "string" ||
        !isSafeCredentialVariable(provider.secretEnv) ||
        (provider.header !== undefined &&
          provider.header !== "authorization" &&
          provider.header !== "x-api-key") ||
        (provider.port !== undefined &&
          (!Number.isSafeInteger(provider.port) ||
            provider.port < 1 ||
            provider.port > 65_535)) ||
        (provider.upstreamCaCertPath !== undefined &&
          (typeof provider.upstreamCaCertPath !== "string" ||
            !isAbsolute(provider.upstreamCaCertPath) ||
            /[\0:=,\r\n]/.test(provider.upstreamCaCertPath))))
    )
      invalid();
    const binding = spec.egressGateway;
    let gateway: SandboxEgressGateway | undefined;
    if (binding !== undefined) {
      if (
        !this.#config.gatewayPassword ||
        binding === null ||
        typeof binding !== "object"
      )
        invalid();
      const { socksPort, dnsPort, username, passwordEnv } = binding;
      boundedInteger(socksPort, 65_535);
      boundedInteger(dnsPort, 65_535);
      if (
        socksPort === dnsPort ||
        typeof username !== "string" ||
        username.length < 1 ||
        username.length > 255 ||
        /[^a-zA-Z0-9._-]/.test(username) ||
        username.startsWith("-") ||
        !isSafeCredentialVariable(passwordEnv) ||
        this.#config.providers?.some(
          (allowed) => allowed.secretEnv === passwordEnv,
        )
      )
        invalid();
      gateway = Object.freeze({ socksPort, dnsPort, username, passwordEnv });
    }
    if (provider && !gateway) invalid();
    const args = networkArgs(gateway);
    if (provider) args.push(...providerArgs(provider));
    return { args, gateway, provider };
  }

  netRuleDigest(spec: SandboxSpec): string {
    // Preserve the exact digest input for non-interactive sandboxes.
    return digestNetworkArgs([
      ...this.#network(spec).args,
      ...interactiveArgs(spec),
      ...mountArgs(spec),
      ...secretFileArgs(spec),
      ...debugArgs(spec),
    ]);
  }

  async #createBackend(
    state: State,
    buildArgs: () => readonly string[],
    gateway?: SandboxEgressGateway,
    provider?: SandboxProvider,
    interactive?: InteractiveSpec,
    managed?: string,
    mounts?: SandboxSpec["mounts"],
    secretSocket?: string,
    invocationId?: string,
    researcherDeadline?: number,
  ): Promise<void> {
    const create = async (env: Record<string, string>) => {
      if (gateway) {
        let password: string | undefined;
        try {
          // Resolve the provider token before the final gateway health check.
          const resolved = this.#config.gatewayPassword?.(gateway);
          password = typeof resolved === "string" ? resolved : await resolved;
        } catch {
          throw new SandboxRuntimeError("backend-failure");
        }
        if (
          typeof password !== "string" ||
          password.length < 1 ||
          password.length > 255 ||
          /[^\x21-\x7e]/.test(password)
        )
          invalid();
        env[gateway.passwordEnv] = password;
      }
      const args = buildArgs();
      if (interactive) checkInteractivePaths(interactive);
      if (managed) checkClaudeManagedSettings(managed);
      if (secretSocket) checkSecretSocket(secretSocket);
      for (const { hostPath } of mounts ?? []) {
        for (const path of [dirname(hostPath), hostPath]) {
          const info = lstatSync(path, { throwIfNoEntry: false });
          if (
            !info?.isDirectory() ||
            info.uid !== process.getuid?.() ||
            (info.mode & 0o7777) !== 0o700 ||
            realpathSync(path) !== path
          )
            invalid();
        }
      }
      const remaining =
        researcherDeadline === undefined
          ? MICROSANDBOX_LIMITS.backendTimeoutMs
          : Math.floor(state.deadline - performance.now());
      if (remaining < 1) throw new SandboxRuntimeError("lifetime-expired");
      // A failed CLI create can leave a partially created sandbox.
      if (state.reservation.kind === "researcher")
        await state.reservation.markCreating();
      state.removed = false;
      const result = await this.#run(
        args,
        Math.min(remaining, MICROSANDBOX_LIMITS.backendTimeoutMs),
        undefined,
        env,
      );
      if (result.failure) {
        state.createUncertain = true;
        throw new SandboxRuntimeError(result.failure);
      }
      if (result.code !== 0) throw new SandboxRuntimeError("backend-failure");
    };
    const credentials = this.#config.credentials;
    if (provider && credentials)
      await credentials.withAccessToken(
        (token) => create({ [provider.secretEnv]: token }),
        invocationId,
      );
    else await create({});
  }

  async create(
    spec: SandboxSpec,
  ): Promise<SandboxHandle & { readonly netRuleDigest: string }> {
    if (spec.egressGateway !== undefined || spec.debugMounts !== undefined)
      invalid();
    return this.#create(spec, `bootstrap-${randomUUID()}`, false);
  }

  async createBound(
    spec: SandboxSpec,
    sandboxId: string,
  ): Promise<SandboxHandle & { readonly netRuleDigest: string }> {
    if (
      typeof sandboxId !== "string" ||
      sandboxId.length !== 46 ||
      !SANDBOX_NAME.test(sandboxId)
    )
      invalid();
    return this.#create(spec, sandboxId, true);
  }

  async #hasSandbox(
    sandboxId: string,
    timeoutMs?: number,
    runningOnly = false,
  ): Promise<boolean> {
    const result = await this.#checked(
      ["list", "--format", "json"],
      undefined,
      timeoutMs,
    );
    return microsandboxListHas(
      result.stdout.toString("utf8"),
      sandboxId,
      runningOnly,
    );
  }

  async #create(
    spec: SandboxSpec,
    sandboxId: string,
    bound: boolean,
  ): Promise<SandboxHandle & { readonly netRuleDigest: string }> {
    const invocationId = spec.invocationId;
    if (
      invocationId !== undefined &&
      (typeof invocationId !== "string" ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
          invocationId,
        ))
    )
      invalid();
    const profileName: unknown =
      spec.profile === undefined ? "base" : spec.profile;
    if (
      typeof profileName !== "string" ||
      !(PROFILE_NAMES as readonly string[]).includes(profileName) ||
      !this.#config.profiles.has(profileName)
    )
      invalid();
    const profile = this.#config.profiles.get(profileName);
    if (
      spec.imageDigest !== undefined &&
      spec.imageDigest !== this.#config.profiles.imageDigest(profileName)
    )
      invalid();
    const lifetime =
      spec.maxLifetimeMs ?? MICROSANDBOX_LIMITS.defaultLifetimeMs;
    const requestedInteractive = spec.interactive;
    const verification = spec.verification === true;
    const reviewerRepository = spec.reviewerRepository === true;
    if (
      spec.reviewerRepository !== undefined &&
      (!reviewerRepository ||
        profileName !== "base" ||
        !spec.repository ||
        spec.environment !== undefined ||
        spec.files !== undefined ||
        spec.debugMounts !== undefined ||
        requestedInteractive !== undefined ||
        verification)
    )
      invalid();
    const taskExecution = spec.taskExecution === true;
    const researcher = spec.researcher === true;
    const researcherDeadline = spec.researcherDeadline;
    if (
      researcherDeadline !== undefined &&
      (!researcher || !Number.isFinite(researcherDeadline))
    )
      invalid();
    if (
      researcher &&
      (profileName !== "base" ||
        spec.claude !== true ||
        spec.readOnlyFiles !== undefined ||
        spec.repository !== undefined ||
        spec.files !== undefined ||
        spec.environment !== undefined ||
        spec.mounts !== undefined ||
        spec.debugMounts !== undefined ||
        requestedInteractive !== undefined ||
        verification ||
        taskExecution)
    )
      invalid();
    if (
      (spec.verification !== undefined && !verification) ||
      (spec.researcher !== undefined && !researcher) ||
      (spec.taskExecution !== undefined && !taskExecution) ||
      (taskExecution &&
        (verification ||
          requestedInteractive !== undefined ||
          spec.debugMounts !== undefined))
    )
      invalid();
    if (
      verification &&
      (requestedInteractive ||
        spec.debugMounts ||
        spec.provider ||
        spec.egressGateway ||
        spec.tools !== undefined ||
        spec.claude !== undefined ||
        spec.claudeSecretSocket !== undefined ||
        spec.claudeManagedSettings !== undefined ||
        spec.mounts !== undefined ||
        spec.hostTcpPort !== undefined)
    )
      invalid();
    const interactive =
      requestedInteractive && "vsock" in requestedInteractive
        ? { ...requestedInteractive, vsock: { ...requestedInteractive.vsock } }
        : undefined;
    const managed = spec.claudeManagedSettings;
    const managedDigest = spec.claudeManagedSettingsDigest;
    const secretSocket = spec.claudeSecretSocket;
    const mounts = spec.mounts?.map((mount) => ({ ...mount }));
    const channels = [
      ...interactiveArgs(interactive ? { ...spec, interactive } : spec),
      ...mountArgs({
        ...spec,
        ...(mounts ? { mounts } : {}),
        ...(managed ? { claudeManagedSettings: managed } : {}),
      }),
      ...secretFileArgs(spec),
      ...debugArgs(spec),
    ];
    boundedInteger(
      lifetime,
      requestedInteractive
        ? MICROSANDBOX_LIMITS.interactiveMaxLifetimeMs
        : verification
          ? VERIFICATION_TIMEOUT_LIMIT_MS + VERIFICATION_LIFETIME_GRACE_MS
          : taskExecution
            ? MICROSANDBOX_LIMITS.taskMaxLifetimeMs
            : researcher
              ? RESEARCH_STANDBY_LIFETIME_MS
              : MICROSANDBOX_LIMITS.maxLifetimeMs,
    );
    const tools = checkTools(spec.tools ?? [], secretSocket !== undefined);
    if (
      researcher &&
      tools.some((tool) => tool.guestPath === CLAUDE_MANAGED_STAGING)
    )
      invalid();
    const { args: networkArgs, gateway, provider } = this.#network(spec);
    const netRuleDigest = digestNetworkArgs([...networkArgs, ...channels]);
    if (
      (bound || spec.expectedNetRuleDigest !== undefined) &&
      spec.expectedNetRuleDigest !== netRuleDigest
    )
      invalid();
    const baseTree = spec.repository?.baseTree;
    const repository = spec.repository
      ? {
          gitDir: spec.repository.gitDir,
          tree: spec.repository.tree,
          ...(baseTree !== undefined && { baseTree }),
        }
      : undefined;
    if (
      spec.repository !== undefined &&
      (!repository ||
        spec.files?.length ||
        (repository.baseTree !== undefined && !reviewerRepository))
    )
      invalid();
    const environment = spec.environment && {
      ...spec.environment,
      outputs: [...spec.environment.outputs],
      linkTargets: [...spec.environment.linkTargets],
      pathEntries: [...spec.environment.pathEntries],
    };
    if (
      environment &&
      (!repository ||
        !isBunProfile(spec.profile) ||
        interactive ||
        !environment.pathEntries.every(
          (path) =>
            environmentPath(path) &&
            environment.outputs.some((root) => path.startsWith(root + "/")),
        ))
    )
      invalid();
    let archive: Uint8Array | undefined;
    let layers: ReturnType<typeof prepareSandboxLayers> | undefined;
    if (environment) {
      try {
        layers = prepareSandboxLayers(
          environment,
          verification,
          secretSocket
            ? "claude-secret"
            : spec.claude === true
              ? "claude"
              : "root",
        );
        if (environment.outputs.length || !layers.staged.length)
          archive = validateEnvironmentArchive(
            environment.archive,
            environment.outputs,
            undefined,
            environment.linkTargets,
          );
        else if (
          environment.archive.byteLength ||
          environment.linkTargets.length
        )
          invalid();
      } catch {
        throw new SandboxRuntimeError("env-build-failed");
      }
    }
    const fileGroups = [spec.files ?? [], spec.readOnlyFiles ?? []];
    if (fileGroups.flat().length > MICROSANDBOX_LIMITS.files) invalid();
    let total = 0;
    // Copy input bytes before the first await so callers cannot mutate staged input.
    const snapshots = fileGroups.map((files) => {
      const paths = new Set<string>();
      return files.map(({ path, bytes }) => {
        relativePath(path);
        if (
          (secretSocket &&
            path.split("/").some((part) => part.toLowerCase() === ".git")) ||
          !(bytes instanceof Uint8Array) ||
          bytes.byteLength > MICROSANDBOX_LIMITS.fileBytes ||
          paths.has(path)
        )
          invalid();
        paths.add(path);
        total += bytes.byteLength;
        if (total > MICROSANDBOX_LIMITS.workspaceBytes) invalid();
        return { path, bytes: new Uint8Array(bytes) };
      });
    });
    const researchMcpConfig = spec.researchMcpConfig;
    if (researchMcpConfig !== undefined) {
      const review = snapshots[1]!;
      if (
        !bound ||
        !gateway ||
        verification ||
        researcher ||
        requestedInteractive ||
        typeof researchMcpConfig !== "string" ||
        Buffer.byteLength(researchMcpConfig) > 1024 ||
        review.some(({ path }) => path === RESEARCH_MCP_CONFIG_FILE)
      )
        invalid();
      // The host owns this fixed input, independently of the task file budget.
      review.push({
        path: RESEARCH_MCP_CONFIG_FILE,
        bytes: Buffer.from(researchMcpConfig),
      });
    }
    if (repository) await checkRepository(repository);
    let state: State | undefined;
    let directory: string | undefined;
    let reservation: State["reservation"] | undefined;
    try {
      if (interactive) checkInteractivePaths(interactive);
      reservation = await reserveMicrosandboxName(
        this.#config.home,
        sandboxId,
        researcher ? "researcher" : "sandbox",
        researcher
          ? (label) => activeMicrosandboxCreates.add(label)
          : undefined,
      );
      const version = await this.#checked(["--version"]);
      if (version.stdout.toString("utf8").trim() !== "msb 0.7.16")
        throw new SandboxRuntimeError("unsupported-version");
      await this.#verifyImage(profile.image);
      if (bound && (await this.#hasSandbox(sandboxId)))
        throw new SandboxRuntimeError("name-collision");
      await mkdir(this.#config.stagingRoot, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(join(this.#config.stagingRoot, "msb-"));
      // Copy each tool into private staging and verify the copy, so the
      // bytes handed to the backend are the bytes that were checked.
      const staged: string[] = [];
      if (tools.length) await mkdir(join(directory, "tools"), { mode: 0o700 });
      for (const [index, tool] of tools.entries()) {
        const info = await lstat(tool.hostPath).catch(() => null);
        if (!info?.isFile()) throw new SandboxRuntimeError("tool-digest");
        if (info.size > MICROSANDBOX_LIMITS.toolBytes) invalid();
        const copy = join(directory, "tools", String(index));
        await copyFile(tool.hostPath, copy);
        if ((await sha256File(copy)) !== tool.sha256)
          throw new SandboxRuntimeError("tool-digest");
        staged.push(copy);
      }
      const workspace = join(directory, "workspace");
      const review = join(directory, "review");
      const [writable = [], readOnly = []] = snapshots;
      for (const [root, files] of [
        [workspace, writable],
        [review, readOnly],
      ] as const) {
        await mkdir(root, { mode: 0o700 });
        const verificationReview = verification && root === review;
        const reviewDirs = new Set([root]);
        for (const file of files) {
          const destination = join(root, file.path);
          const parent = destination.slice(0, destination.lastIndexOf("/"));
          await mkdir(parent, { recursive: true, mode: 0o700 });
          await writeFile(destination, file.bytes, { flag: "wx", mode: 0o600 });
          if (verificationReview) {
            await chmod(destination, 0o644);
            for (let dir = parent; !reviewDirs.has(dir); dir = dirname(dir))
              reviewDirs.add(dir);
          }
        }
        // The enclosing host staging directory remains private. The guest
        // sees the review subtree through the existing read-only mount.
        if (verificationReview)
          for (const dir of reviewDirs) await chmod(dir, 0o755);
      }
      let stagedTree: string | undefined;
      let stagedBaseTree: string | undefined;
      let stagedManaged: string | undefined;
      if ((secretSocket || researcher) && managed) {
        checkClaudeManagedSettings(managed);
        stagedManaged = join(directory, "claude-managed-settings.json");
        await copyFile(managed, stagedManaged);
        if ((await sha256File(stagedManaged)) !== managedDigest) invalid();
      }
      if (repository) {
        // Copy, then re-check the copy, so the bytes handed to the backend
        // are the bytes that were checked.
        const gitDir = join(workspace, ".git");
        await cp(repository.gitDir, gitDir, {
          recursive: true,
          verbatimSymlinks: true,
          errorOnExist: true,
          force: false,
        });
        await plainTreeBytes(gitDir);
        if (secretSocket) {
          const path = join(gitDir, "config");
          const info = await lstat(path);
          if (!info.isFile() || info.size > 4096) invalid();
          const candidates = [
            workerGitConfig("cone"),
            workerGitConfig("patterns"),
          ];
          const original = await readFile(path);
          const trusted = candidates.find((candidate) =>
            original.equals(Buffer.from(candidate)),
          );
          await writeFile(path, trusted ?? workerGitConfig());
        }
        stagedTree = join(directory, "tree.tar");
        const trees = [[repository.tree, stagedTree] as const];
        if (repository.baseTree !== undefined) {
          stagedBaseTree = join(directory, "base-tree.tar");
          trees.push([repository.baseTree, stagedBaseTree]);
        }
        for (const [source, staged] of trees) {
          await copyFile(source, staged);
          const info = await lstat(staged);
          if (!info.isFile() || info.size > MICROSANDBOX_LIMITS.treeBytes)
            invalid();
          if (secretSocket || verification || reviewerRepository) {
            // Refuse unsafe archive entries before root extracts the tree.
            try {
              await checkSecretWorkspaceArchive(staged);
            } catch {
              invalid();
            }
          }
        }
      }
      let stagedEnvironment: string | undefined;
      if (archive && environment && stagedTree) {
        try {
          const entries = readTar(
            await readFile(stagedTree),
            MICROSANDBOX_LIMITS.treeBytes,
            true,
          );
          checkEnvironmentTree(
            environment.outputs,
            entries.map(({ path, type }) => ({
              path,
              directory: type === "directory",
            })),
          );
          stagedEnvironment = join(directory, "environment.tar");
          await writeFile(stagedEnvironment, archive, {
            mode: 0o600,
            flag: "wx",
          });
        } catch (error) {
          throw new SandboxRuntimeError(
            error instanceof EnvironmentError ? error.code : "env-build-failed",
          );
        }
      }
      const layerFiles: string[] = [];
      const layerDirectory = directory;
      const stageLayerFile = async (
        name: string,
        content: string | Uint8Array,
        guest: string,
      ) => {
        const path = join(layerDirectory, name);
        await writeFile(path, content, { mode: 0o600, flag: "wx" });
        layerFiles.push("--copy-file", `${path}:${guest}`);
      };
      if (layers?.staged.length) {
        for (const [index, layer] of layers.staged.entries())
          await stageLayerFile(`layer-${index}.tar`, layer.bytes, layer.guest);
        const setup = layers.staged
          .map(({ install }) => `{ ${install}; }`)
          .join(" &&\n");
        await stageLayerFile("layer-setup.sh", setup, ENVIRONMENT_SETUP_GUEST);
        if (layers.claudeSetup)
          await stageLayerFile(
            "claude-layer-setup.sh",
            layers.claudeSetup,
            CLAUDE_ENVIRONMENT_SETUP,
          );
      }
      const current: State = {
        id: sandboxId,
        reservation,
        directory,
        deadline: Math.min(
          performance.now() + lifetime,
          researcherDeadline ?? Infinity,
        ),
        interactive:
          requestedInteractive !== undefined || spec.debugMounts !== undefined,
        verification,
        taskExecution,
        workSessionAllowed: !(
          requestedInteractive ||
          spec.debugMounts ||
          mounts?.length ||
          (secretSocket && spec.secretFileWorkSession !== true) ||
          researcher ||
          verification
        ),
        ...(environment
          ? {
              environment: {
                outputs: [...environment.outputs],
                toolsPath: layers?.pathEntries.join(":") ?? "",
                path: environment.pathEntries
                  .map((path) => "/workspace/" + path)
                  .join(":"),
              },
            }
          : {}),
        busy: false,
        closed: false,
        removed: true,
      };
      state = current;
      const durationArg = () => {
        const seconds =
          researcherDeadline === undefined
            ? Math.ceil(lifetime / 1000)
            : Math.floor((current.deadline - performance.now()) / 1000);
        if (seconds < 1) throw new SandboxRuntimeError("lifetime-expired");
        return `${seconds}s`;
      };
      const createArgs = () => [
        "create",
        "--name",
        current.id,
        ...(invocationId
          ? ["--label", `agent-bootstrap-invocation=${invocationId}`]
          : []),
        "--label",
        current.reservation.label,
        "--pull",
        "never",
        ...networkArgs,
        ...channels,
        "--max-duration",
        durationArg(),
        ...(profile.memoryMiB !== undefined
          ? ["--memory", `${profile.memoryMiB}M`]
          : []),
        ...(profile.cpus !== undefined ? ["--cpus", String(profile.cpus)] : []),
        "--copy-dir",
        `${workspace}:/workspace`,
        ...(readOnly.length || researcher
          ? secretSocket || researcher
            ? ["--copy-dir", `${review}:/review`]
            : ["--mount-dir", `${review}:/review:ro`]
          : []),
        ...(stagedManaged
          ? ["--copy-file", `${stagedManaged}:${CLAUDE_MANAGED_STAGING}`]
          : []),
        ...tools.flatMap((tool, index) => [
          "--copy-file",
          `${staged[index]}:${tool.guestPath}`,
        ]),
        ...(stagedTree ? ["--copy-file", `${stagedTree}:${TREE_GUEST}`] : []),
        ...(stagedBaseTree
          ? ["--copy-file", `${stagedBaseTree}:${BASE_TREE_GUEST}`]
          : []),
        ...(stagedEnvironment
          ? ["--copy-file", `${stagedEnvironment}:${ENVIRONMENT_GUEST}`]
          : []),
        ...layerFiles,
        profile.image,
      ];
      await this.#createBackend(
        state,
        createArgs,
        gateway,
        provider,
        interactive,
        managed,
        mounts,
        secretSocket,
        invocationId,
        researcherDeadline,
      );
      if (researcher) await current.reservation.markCreated();
      if (stagedTree) {
        const extracted = await this.#execute(
          state,
          [
            "/bin/sh",
            "-ec",
            `tar -xf ${TREE_GUEST} -C /workspace && rm -f ${TREE_GUEST} && test -d /workspace/.git` +
              (stagedBaseTree
                ? ` && mkdir /workspace-base && tar -xf ${BASE_TREE_GUEST} -C /workspace-base && rm -f ${BASE_TREE_GUEST}`
                : "") +
              (stagedEnvironment
                ? ` && tar -xf ${ENVIRONMENT_GUEST} -C /workspace && rm -f ${ENVIRONMENT_GUEST}`
                : "") +
              (layers?.staged.length
                ? ` && /bin/sh -e ${ENVIRONMENT_SETUP_GUEST} && rm -f ${ENVIRONMENT_SETUP_GUEST}`
                : ""),
          ],
          MICROSANDBOX_LIMITS.treeStepTimeoutMs,
        );
        if (extracted.status !== "exited" || extracted.exitCode !== 0)
          throw new SandboxRuntimeError("backend-failure");
      }
      if (verification) {
        const prepared = await this.#execute(
          state,
          ["/bin/sh", "-ec", verificationSetupScript],
          MICROSANDBOX_LIMITS.treeStepTimeoutMs,
        );
        if (prepared.status !== "exited" || prepared.exitCode !== 0)
          throw new SandboxRuntimeError("backend-failure");
      }
      const handle = Object.freeze({
        id: state.id,
        netRuleDigest,
      });
      this.#states.set(handle, state);
      return handle;
    } catch (error) {
      if (state) {
        try {
          return await this.#withCleanup(state, error);
        } finally {
          activeMicrosandboxCreates.delete(state.reservation.label);
        }
      }
      if (reservation) activeMicrosandboxCreates.delete(reservation.label);
      let cleanupFailed = false;
      for (const path of [directory, reservation?.path]) {
        if (!path) continue;
        try {
          await rm(path, { recursive: true, force: true });
        } catch {
          cleanupFailed = true;
        }
      }
      throw new SandboxRuntimeError(
        error instanceof SandboxRuntimeError ? error.code : "backend-failure",
        cleanupFailed,
      );
    }
  }

  async #execute(
    state: State,
    argv: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
    maxBuffer?: number,
    asVerifier = false,
    input?: Uint8Array,
  ): Promise<ExecResult> {
    const remaining = state.deadline - performance.now();
    if (remaining <= 0) throw new SandboxRuntimeError("lifetime-expired");
    const duration = Math.min(timeoutMs, remaining);
    const result = await this.#run(
      [
        "exec",
        ...(input === undefined ? ["--no-stdin"] : []),
        "--no-tty",
        "--workdir",
        "/workspace",
        ...(asVerifier
          ? ["--user", "verify", "--env", "HOME=/home/verify"]
          : []),
        "--timeout",
        `${Math.ceil(duration / 1000) + 2}s`,
        state.id,
        "--",
        ...argv,
      ],
      duration,
      signal,
      undefined,
      maxBuffer,
      input,
    );
    if (
      result.failure === "backend-failure" ||
      result.failure === "output-limit"
    )
      throw new SandboxRuntimeError(result.failure);
    return {
      status: result.failure ?? "exited",
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  async exec(
    handle: SandboxHandle,
    command: SandboxCommand,
  ): Promise<ExecResult> {
    const state = this.#state(handle);
    const workSession = command.workSession;
    const input = workSession?.restore ?? command.input;
    if (
      workSession &&
      (!state.workSessionAllowed ||
        (command.secretFileProbe && workSession.restore !== undefined) ||
        command.input !== undefined ||
        typeof workSession.capture !== "string" ||
        !workSession.capture ||
        workSession.capture.length > 8192 ||
        workSession.capture.includes("\0"))
    )
      invalid();
    if (
      input !== undefined &&
      (!(input instanceof Uint8Array) ||
        input.byteLength >
          (workSession ? WORK_SESSION_MAX_BYTES : SANDBOX_COMMAND_INPUT_LIMIT))
    )
      invalid();
    boundedInteger(
      command.timeoutMs,
      state.verification
        ? VERIFICATION_TIMEOUT_LIMIT_MS
        : state.taskExecution
          ? MICROSANDBOX_LIMITS.taskCommandTimeoutMs
          : MICROSANDBOX_LIMITS.commandTimeoutMs,
    );
    const requested = command.argv;
    const count = requested.length;
    boundedInteger(count, 128);
    const args = Array.from({ length: count }, (_, index) => requested[index]!);
    const stepsWrapper = state.verification && verificationStepCount(args) > 0;
    if (
      args.some(
        (arg, index) =>
          typeof arg !== "string" ||
          (arg.length > 8192 && !(stepsWrapper && index === 2)) ||
          arg.includes("\0"),
      )
    )
      invalid();
    // Only the fixed capture wrappers run as root. The default wrapper
    // drops privileges before running the suite.
    const captureVerification =
      state.verification &&
      (stepsWrapper ||
        (args[0] === "/bin/sh" &&
          args[1] === "-c" &&
          args.length > 4 &&
          ((args[2] === verificationCommandScript && args[3] === "verify") ||
            (args[2] === verificationRootCommandScript &&
              args[3] === "verify-root"))));
    const suite = state.verification
      ? [
          "/bin/sh",
          "-c",
          verificationShellScript,
          "verification-shell",
          ...(captureVerification
            ? args.slice(2)
            : [verificationDirectScript, "verification-direct", ...args]),
        ]
      : args;
    const environment = state.environment;
    const argv =
      environment && (environment.path || environment.toolsPath)
        ? [
            "/bin/sh",
            "-ec",
            captureVerification
              ? 'export AGENT_BOOTSTRAP_TOOL_PATH="$1" AGENT_BOOTSTRAP_ENV_PATH="$2"; shift 2; exec "$@"'
              : 'export AGENT_BOOTSTRAP_TOOL_PATH="$1" AGENT_BOOTSTRAP_ENV_PATH="$2"; shift 2; export PATH="/usr/local/bin:${AGENT_BOOTSTRAP_TOOL_PATH:+$AGENT_BOOTSTRAP_TOOL_PATH:}/usr/bin:/bin:/usr/sbin:/sbin${AGENT_BOOTSTRAP_ENV_PATH:+:$AGENT_BOOTSTRAP_ENV_PATH}"; exec "$@"',
            "environment",
            environment.toolsPath,
            environment.path,
            ...suite,
          ]
        : suite;
    state.busy = true;
    try {
      const result = await this.#execute(
        state,
        argv,
        command.timeoutMs,
        command.signal,
        undefined,
        state.verification && !captureVerification,
        input,
      );
      if (result.status === "timed-out") {
        state.timedOut = true;
        // The host may still authorize the fixed diagnostic collection.
        if (!state.verification) await this.#destroy(state);
      } else if (
        result.status !== "exited" ||
        (result.exitCode !== 0 &&
          workSession?.captureOnNonzeroExit?.(result.stdout) !== true)
      ) {
        await this.#destroy(state);
      } else if (
        workSession &&
        (result.exitCode !== 0 ||
          workSession.captureWhen?.(result.stdout) !== false)
      ) {
        // Collection failure must not change a finished command's result.
        try {
          const captured = await this.#execute(
            state,
            [
              "/bin/sh",
              "-ec",
              workSessionCaptureWrapper,
              "work-session-capture",
              workSession.capture,
            ],
            10_000,
            command.signal,
            WORK_SESSION_MAX_BYTES + WORK_SESSION_HEADER_BYTES,
          );
          if (captured.status === "timed-out")
            return {
              ...result,
              workSession: Buffer.from("session-state-capture-timeout\n"),
            };
          if (
            captured.status === "exited" &&
            captured.exitCode === 0 &&
            captured.stderr.byteLength === 0 &&
            captured.stdout.byteLength > 0
          )
            return { ...result, workSession: captured.stdout };
        } catch (error) {
          if (
            error instanceof SandboxRuntimeError &&
            error.code === "output-limit"
          )
            return {
              ...result,
              workSession: Buffer.from("session-state-too-large\n"),
            };
        }
      }
      return result;
    } catch (error) {
      if (state.timedOut)
        throw new SandboxRuntimeError("timed-out", true, state.id);
      if (
        error instanceof SandboxRuntimeError &&
        error.code === "lifetime-expired"
      )
        state.timedOut = true;
      return this.#withCleanup(state, error);
    } finally {
      state.busy = false;
    }
  }

  attachTerminal(
    handle: SandboxHandle,
    command: TerminalCommand,
  ): Promise<TerminalExit>;
  attachTerminal(
    handle: SandboxHandle,
    command: TerminalCommand,
    sink: TerminalSink,
  ): Promise<TerminalAttachment>;
  async attachTerminal(
    handle: SandboxHandle,
    command: TerminalCommand,
    sink?: TerminalSink,
  ): Promise<TerminalExit | TerminalAttachment> {
    const state = this.#state(handle);
    if (!state.interactive) throw new SandboxRuntimeError("unsupported");
    const { signal } = command;
    if (signal?.aborted) throw new SandboxRuntimeError("cancelled");
    const argv = terminalArgs(command);
    const remaining = state.deadline - performance.now();
    if (remaining <= 0) throw new SandboxRuntimeError("lifetime-expired");
    const args = [
      "exec",
      "-t",
      "--workdir",
      command.workdir ?? "/repo",
      state.id,
      "--",
      ...argv,
    ];
    const options = { cwd: this.#config.home, env: this.#env() };
    const attached = sink
      ? spawnAttachedTerminal([this.#config.binary, ...args], options, sink)
      : undefined;
    const child = attached
      ? undefined
      : spawn(this.#config.binary, args, { ...options, stdio: "inherit" });
    const stop = attached?.stop ?? (() => child!.kill("SIGKILL"));
    signal?.addEventListener("abort", stop, { once: true });
    let expired = false;
    const timer = setTimeout(() => {
      expired = true;
      stop();
    }, Math.ceil(remaining));
    const clearDeadline = () => clearTimeout(timer);
    void attached?.exited.then(clearDeadline, clearDeadline);
    const exited =
      attached?.finished ??
      new Promise<TerminalExit>((resolve, reject) => {
        child!.once("error", () =>
          reject(new SandboxRuntimeError("backend-failure")),
        );
        child!.once("close", (exitCode) => {
          resolve({ exitCode });
        });
      });
    const finished = exited
      .then((result) => {
        if (expired) throw new SandboxRuntimeError("lifetime-expired");
        return result;
      })
      .finally(() => {
        clearDeadline();
        signal?.removeEventListener("abort", stop);
        delete state.terminal;
        state.busy = false;
      });
    state.busy = true;
    state.terminal = { stop, finished };
    if (!attached) return finished;
    void finished.catch(() => {});
    return { terminal: attached.terminal, finished };
  }

  async createVolume(name: string): Promise<{ reused: boolean }> {
    checkVolumeName(name);
    const result = await this.#run(
      ["volume", "create", name],
      MICROSANDBOX_LIMITS.backendTimeoutMs,
    );
    if (
      result.failure ||
      (result.code !== 0 &&
        !/already exists/i.test(result.stderr.toString("utf8")))
    )
      throw new SandboxRuntimeError(result.failure ?? "backend-failure");
    return { reused: result.code !== 0 };
  }

  async removeVolume(name: string): Promise<void> {
    checkVolumeName(name);
    await this.#checked(["volume", "remove", name]);
  }

  /** One streamed guest command. The handle stays busy until it stops; then
   * the caller destroys it. */
  async openSession(
    handle: SandboxHandle,
    command: SandboxCommand,
  ): Promise<SandboxSession> {
    const state = this.#state(handle);
    if (state.verification) throw new SandboxRuntimeError("unsupported");
    boundedInteger(command.timeoutMs, MICROSANDBOX_LIMITS.commandTimeoutMs);
    if (
      command.input !== undefined ||
      !command.argv.length ||
      command.argv.length > 128 ||
      command.argv.some(
        (arg) =>
          typeof arg !== "string" || arg.length > 8192 || arg.includes("\0"),
      )
    )
      invalid();
    if (command.signal?.aborted) throw new SandboxRuntimeError("cancelled");
    const remaining = state.deadline - performance.now();
    if (remaining <= 0) throw new SandboxRuntimeError("lifetime-expired");
    const duration = Math.min(command.timeoutMs, remaining);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        this.#config.binary,
        [
          "exec",
          "--stream",
          "--timeout",
          `${Math.ceil(duration / 1000) + 2}s`,
          state.id,
          "--",
          ...command.argv,
        ],
        {
          env: this.#env(),
          cwd: this.#config.home,
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
    } catch {
      throw new SandboxRuntimeError("backend-failure");
    }
    const stdin = child.stdin!;
    const stdout = child.stdout!;
    state.busy = true;
    let stop: ExecResult["status"] | undefined;
    const kill = (reason: ExecResult["status"]) => {
      stop ??= reason;
      stdin.end();
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      // A descendant holding stdout can delay "close" indefinitely.
      if (settledFlag) return;
      forced ??= setTimeout(() => {
        stdout.destroy();
        settle();
      }, MICROSANDBOX_LIMITS.sessionStopMs);
    };
    let forced: ReturnType<typeof setTimeout> | undefined;
    let settledFlag = false;
    let settle: () => void = () => {};
    const cancel = () => kill("cancelled");
    const timer = setTimeout(() => kill("timed-out"), duration);
    command.signal?.addEventListener("abort", cancel, { once: true });
    stdin.on("error", () => {});
    child.stderr?.resume();
    const finished = new Promise<ExecResult["status"]>((resolve) => {
      settle = () => {
        if (settledFlag) return;
        settledFlag = true;
        clearTimeout(timer);
        clearTimeout(forced);
        command.signal?.removeEventListener("abort", cancel);
        state.busy = false;
        resolve(stop ?? "exited");
      };
      child.once("close", settle);
      child.once("error", () => {
        stop ??= "cancelled";
        stdout.destroy();
        settle();
      });
    });
    async function* capped(): AsyncGenerator<Buffer> {
      let total = 0;
      try {
        for await (const chunk of stdout) {
          total += (chunk as Buffer).length;
          if (total > MICROSANDBOX_LIMITS.sessionBytes) {
            kill("cancelled");
            throw new SandboxRuntimeError("output-limit");
          }
          yield chunk as Buffer;
        }
      } catch (error) {
        if (error instanceof SandboxRuntimeError) throw error;
        // A destroyed stream after close or spawn failure simply ends.
      }
    }
    return {
      send(line) {
        if (stop === undefined && stdin.writable) stdin.write(`${line}\n`);
      },
      lines: boundedLines(capped(), MICROSANDBOX_LIMITS.sessionLineBytes),
      close: () => kill("cancelled"),
      finished,
    };
  }

  async collect(
    handle: SandboxHandle,
    spec: CollectSpec,
  ): Promise<CollectedArtifacts> {
    const tailOnly =
      !("tree" in spec) &&
      Object.keys(spec).length === 1 &&
      Object.hasOwn(spec, "verificationTail");
    const state = this.#state(handle, tailOnly);
    if (state.verification) {
      if (!("verificationTail" in spec))
        throw new SandboxRuntimeError("unsupported");
      if (!tailOnly || spec.verificationTail !== true) invalid();
      state.busy = true;
      try {
        const bytes = state.timedOut
          ? await this.#collectTimedOutVerification(state)
          : await this.#collectDiagnostic(
              VERIFICATION_TAIL_PATH,
              VERIFICATION_TAIL_LIMIT,
              state,
            );
        return {
          files: bytes ? [{ path: VERIFICATION_TAIL_PATH, bytes }] : [],
        };
      } finally {
        state.busy = false;
      }
    }
    if ("tree" in spec) {
      if (spec.tree !== true || Object.keys(spec).length !== 1) invalid();
      return this.#collectTree(state);
    }
    if ("verificationTail" in spec) invalid();
    if (
      !Array.isArray(spec.paths) ||
      spec.paths.length > MICROSANDBOX_LIMITS.files ||
      new Set(spec.paths).size !== spec.paths.length
    )
      invalid();
    for (const path of spec.paths) relativePath(path);
    const paths = [...spec.paths];
    state.busy = true;
    try {
      const files = [];
      let total = 0;
      for (const path of paths) {
        // No host extraction. Check every guest path component for links, then
        // stream only an exact bounded regular file as base64 over captured stdout.
        const script =
          'p=/workspace; test ! -L "$p"; rest=$1; while :; do part=${rest%%/*}; p=$p/$part; test ! -L "$p"; case "$rest" in */*) rest=${rest#*/};; *) break;; esac; done; test -f "$p"; n=$(wc -c < "$p"); test "$n" -le "$2"; printf "%s\\n" "$n"; base64 < "$p"';
        const result = await this.#execute(
          state,
          [
            "/bin/sh",
            "-ec",
            script,
            "collect",
            path,
            String(MICROSANDBOX_LIMITS.fileBytes),
          ],
          10_000,
        );
        if (result.status !== "exited" || result.exitCode !== 0)
          throw new SandboxRuntimeError("collection-failed");
        const text = Buffer.from(result.stdout).toString("ascii");
        const newline = text.indexOf("\n");
        const size = Number(text.slice(0, newline).trim());
        const encoded = text.slice(newline + 1).replace(/\s/g, "");
        if (
          newline < 1 ||
          !Number.isSafeInteger(size) ||
          size < 0 ||
          size > MICROSANDBOX_LIMITS.fileBytes ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
            encoded,
          )
        )
          throw new SandboxRuntimeError("collection-failed");
        const bytes = Buffer.from(encoded, "base64");
        total += bytes.byteLength;
        if (
          bytes.byteLength !== size ||
          total > MICROSANDBOX_LIMITS.workspaceBytes
        )
          throw new SandboxRuntimeError("collection-limit");
        files.push({ path, bytes });
      }
      return { files };
    } catch (error) {
      return this.#withCleanup(state, error);
    } finally {
      state.busy = false;
    }
  }

  async #collectTree(state: State): Promise<CollectedArtifacts> {
    state.busy = true;
    const staging = join(state.directory, "collect.tar");
    try {
      const packed = await this.#execute(
        state,
        state.environment
          ? [
              "/usr/local/bin/bun",
              "--cwd",
              "/",
              "-e",
              collectWithEnvironment,
              "--",
              "collect",
              ...state.environment.outputs.map((path) => "./" + path),
            ]
          : [
              "/bin/sh",
              "-ec",
              `cd /workspace && tar -cf ${COLLECT_GUEST} --exclude ./.git --exclude .git .`,
            ],
        MICROSANDBOX_LIMITS.treeStepTimeoutMs,
      );
      if (packed.status !== "exited" || packed.exitCode !== 0)
        throw new SandboxRuntimeError("collection-failed");
      const copied = await this.#run(
        ["copy", `${state.id}:${COLLECT_GUEST}`, staging],
        Math.min(
          MICROSANDBOX_LIMITS.treeStepTimeoutMs,
          Math.max(1, state.deadline - performance.now()),
        ),
      );
      if (copied.failure || copied.code !== 0)
        throw new SandboxRuntimeError(copied.failure ?? "collection-failed");
      // msb copy writes the guest-controlled tar before this size check.
      // Streaming the tar into the parser is future work.
      const info = await lstat(staging).catch(() => null);
      if (!info?.isFile()) throw new SandboxRuntimeError("collection-failed");
      if (info.size > MICROSANDBOX_LIMITS.collectedTreeBytes)
        throw new SandboxRuntimeError("output-limit");
      const tree = new Uint8Array(await readFile(staging));
      await rm(staging, { force: true });
      const message = await this.#collectDiagnostic(
        WORKER_MESSAGE_PATH,
        WORKER_MESSAGE_LIMIT,
        state,
      );
      // The request is used only after a zero-change run, so a read failure
      // marks it unavailable instead of failing a Worker's collected changes.
      const scopeRequest = await this.#collectDiagnostic(
        WORKER_SCOPE_REQUEST_PATH,
        WORKER_SCOPE_REQUEST_LIMIT,
        state,
      ).catch(() => null);
      return {
        files: [],
        tree,
        ...(message ? { message } : {}),
        ...(scopeRequest ? { scopeRequest } : {}),
        ...(scopeRequest === null ? { scopeRequestUnavailable: true } : {}),
      };
    } catch (error) {
      return this.#withCleanup(state, error);
    } finally {
      state.busy = false;
    }
  }

  async #sample(
    id: string,
    signal?: AbortSignal,
  ): Promise<ResourceSample | null> {
    try {
      const result = await this.#run(
        ["metrics", id, "--format", "json"],
        METRICS_TIMEOUT_MS,
        signal,
        undefined,
        METRICS_OUTPUT_BYTES,
      );
      if (result.failure || result.code !== 0) return null;
      return parseMicrosandboxMetrics(result.stdout);
    } catch {
      return null;
    }
  }

  async sampleResources(handle: SandboxHandle): Promise<ResourceSample | null> {
    const state = this.#states.get(handle);
    if (!state || state.closed) return null;
    if (state.sampling) return state.sampling.result;
    const controller = new AbortController();
    const result = this.#sample(state.id, controller.signal);
    state.sampling = { controller, result };
    try {
      return await result;
    } finally {
      delete state.sampling;
    }
  }

  lifetimeDeadline(handle: SandboxHandle): number | undefined {
    return this.#states.get(handle)?.deadline;
  }

  async researcherAvailable(handle: SandboxHandle): Promise<boolean> {
    const state = this.#states.get(handle);
    return Boolean(
      state &&
      !state.closed &&
      !state.removed &&
      performance.now() < state.deadline &&
      (await this.#hasSandbox(
        state.id,
        RESEARCHER_AVAILABILITY_TIMEOUT_MS,
        true,
      )),
    );
  }

  finalResourceSample(handle: SandboxHandle): ResourceSample | null {
    const state = this.#states.get(handle);
    const sample = state?.finalSample;
    if (state) delete state.finalSample;
    return sample ?? null;
  }

  async #collectDiagnostic(
    path: string,
    limit: number,
    state: State,
  ): Promise<Uint8Array | null | undefined> {
    const scopeRequest = path === WORKER_SCOPE_REQUEST_PATH;
    // Bound the read itself, even if the guest replaces the checked file.
    const result = await this.#execute(
      state,
      [
        "/bin/sh",
        "-ec",
        scopeRequest
          ? `p=${path};
          [ ! -L "\${p%/*}" ] || exit 4;
          [ ! -L "$p" ] || exit 4;
          [ -e "$p" ] || exit 3;
          [ -f "$p" ] && [ -r "$p" ] || exit 4;
          exec 3<"$p";
          [ -f /proc/$$/fd/3 ] || exit 4;
          [ "$(readlink /proc/$$/fd/3)" = "$p" ] || exit 4;
          head -c ${limit + 1} <&3 | base64`
          : `p=${path};
          [ ! -L "\${p%/*}" ] && [ ! -L "$p" ] && [ -f "$p" ] || exit 3;
          head -c ${limit + 1} -- "$p" | base64`,
      ],
      10_000,
      undefined,
      scopeRequest ? 8192 : undefined,
    );
    if (result.status === "exited" && result.exitCode === 3) return;
    if (
      scopeRequest &&
      (result.status !== "exited" ||
        result.exitCode !== 0 ||
        result.stderr.byteLength > 0)
    )
      return null;
    if (result.status !== "exited" || result.exitCode !== 0)
      throw new SandboxRuntimeError("collection-failed");
    const encoded = Buffer.from(result.stdout)
      .toString("latin1")
      .replace(/[\r\n]/g, "");
    if (
      encoded.length > 4 * Math.ceil(limit / 3) ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        encoded,
      )
    )
      return null;
    const bytes = Buffer.from(encoded, "base64");
    return bytes.byteLength <= limit ? bytes : null;
  }

  async #collectTimedOutVerification(
    state: State,
  ): Promise<Uint8Array | undefined> {
    const collect = (plain: boolean) =>
      this.#execute(
        state,
        [
          "/bin/sh",
          "-ec",
          `${verificationOutputScript}
          p=${VERIFICATION_TAIL_PATH};
          mode=${plain ? "plain" : "excerpt"};
          [ ! -L "\${p%/*}" ] || exit 3;
          for file in "$p.full" "$p"; do
            [ ! -L "$file" ] && [ -f "$file" ] || continue;
            if [ "$mode" = excerpt ] && [ "$file" = "$p.full" ]; then
              verification_output "$file" && exit 0
            elif [ "$file" = "$p" ]; then
              verification_output "$file" saved && exit 0
            else
              verification_output "$file" plain && exit 0
            fi
            exit 3
          done
          exit 3`,
        ],
        TIMEOUT_TAIL_MS,
        undefined,
        VERIFICATION_TAIL_LIMIT,
      );
    let result = await collect(false);
    // A large or still-growing file may outlast the excerpt collection budget.
    if (result.status === "timed-out") result = await collect(true);
    if (result.status === "exited" && result.exitCode === 3) return;
    if (result.status !== "exited" || result.exitCode !== 0)
      throw new SandboxRuntimeError("collection-failed");
    return result.stdout;
  }

  #destroy(state: State): Promise<void> {
    if (state.destruction) return state.destruction;
    state.closed = true;
    state.destruction = (async () => {
      let failed = false;
      const terminal = state.terminal;
      if (terminal) {
        terminal.stop();
        await terminal.finished.catch(() => {});
      }
      if (!state.removed) {
        const sampling = state.sampling;
        if (sampling) {
          sampling.controller.abort();
          await sampling.result;
        }
        const sample = await this.#sample(state.id);
        try {
          const args = ["rm", "--force", "--label", state.reservation.label];
          try {
            await this.#checked(
              args,
              undefined,
              state.timedOut && state.verification
                ? VERIFICATION_TIMEOUT_REMOVAL_MS
                : undefined,
            );
          } catch {
            if (state.timedOut) await this.#checked(args).catch(() => {});
            // An exact label can already be absent. Inventory decides below.
          }
          // A terminated CLI can leave a backend child in flight.
          if (state.createUncertain || (await this.#hasSandbox(state.id))) {
            failed = true;
          } else {
            state.removed = true;
            if (sample) state.finalSample = sample;
          }
        } catch {
          failed = true;
        }
      }
      try {
        await rm(state.directory, { recursive: true, force: true });
        if (state.removed) {
          await rm(state.reservation.path, { force: true });
          activeMicrosandboxCreates.delete(state.reservation.label);
        }
      } catch {
        failed = true;
      }
      if (failed)
        throw new SandboxRuntimeError("cleanup-failed", true, state.id);
    })().catch((error: unknown) => {
      delete state.destruction;
      throw error;
    });
    return state.destruction;
  }

  destroy(handle: SandboxHandle): Promise<void> {
    const state = this.#states.get(handle);
    if (!state)
      return Promise.reject(new SandboxRuntimeError("unknown-handle"));
    if (state.destruction) return state.destruction;
    if (state.busy && !state.terminal)
      return Promise.reject(new SandboxRuntimeError("busy"));
    return this.#destroy(state);
  }

  async reapResearcher(sandboxId: string): Promise<void> {
    if (
      typeof sandboxId !== "string" ||
      sandboxId.length !== 46 ||
      !SANDBOX_NAME.test(sandboxId)
    )
      invalid();
    const home = this.#config.home;
    await checkMicrosandboxHome(home);
    const unlock = await lockMicrosandboxRecovery(home);
    try {
      // A crashed publisher can still have a hard link in its staging directory.
      await removeStaleStaging(home);
      const ownerPath = microsandboxNameReservation(home, sandboxId);
      let owner = await readMicrosandboxOwner(ownerPath);
      if (owner === undefined) {
        // Fence a delayed create before reconciling an absent VM.
        try {
          await reserveMicrosandboxName(home, sandboxId, "recovery");
        } catch (error) {
          if (
            !(error instanceof SandboxRuntimeError) ||
            error.code !== "name-collision"
          )
            throw error;
        }
        owner = await readMicrosandboxOwner(ownerPath);
      }
      if (owner === undefined)
        throw new SandboxRuntimeError("researcher-owner-unknown");
      const { pid, label, kind, created, recordedAt } = owner;
      if (kind === "recovery") {
        if (!(await this.#hasSandbox(sandboxId))) return;
        try {
          await this.#checked([
            "rm",
            "--force",
            "--label",
            `${LEGACY_RESEARCHER_LABEL}=${sandboxId}`,
          ]);
        } catch {
          // Report the remaining VM below.
        }
        if (await this.#hasSandbox(sandboxId))
          throw new SandboxRuntimeError("researcher-owner-unknown");
        return;
      }
      if (kind !== "researcher")
        throw new SandboxRuntimeError("researcher-owner-unknown");
      if (
        pid === process.pid
          ? activeMicrosandboxCreates.has(label)
          : microsandboxOwnerAlive(pid)
      )
        throw new SandboxRuntimeError("researcher-owner-live");
      try {
        await this.#checked(["rm", "--force", "--label", label]);
      } catch {
        // Confirm absence even if the CLI reports that the label matched nothing.
      }
      if (await this.#hasSandbox(sandboxId))
        throw new SandboxRuntimeError("researcher-owner-unknown");
      // A crashed create can remain in flight up to the backend VM lifetime.
      // Persisted wall time supports comparisons across launches. Missing or
      // future timestamps do not establish that the lifetime elapsed.
      if (
        !created &&
        (recordedAt === undefined ||
          Date.now() - recordedAt < RESEARCH_STANDBY_LIFETIME_MS)
      )
        throw new SandboxRuntimeError("researcher-create-uncertain");
      await rm(ownerPath);
    } finally {
      unlock();
    }
  }

  // Test-only compatibility hook. Never call from production paths. Bun
  // auto-loads .env files, so the env gate alone is not a security boundary.
  async removeByLabelForCheck(handle: SandboxHandle, selector: string) {
    const state = this.#states.get(handle);
    if (
      process.env.AGENT_BOOTSTRAP_LIVE_LABEL_CHECK !== "1" ||
      !state ||
      state.closed ||
      selector === state.reservation.label ||
      (selector !== "agent-bootstrap-create" &&
        !MICROSANDBOX_CREATE_LABEL.test(selector))
    )
      invalid();
    await this.checkLiveLabelInventory(state.id);
    const { code, stderr, failure } = await this.#run(
      ["rm", "--force", "--label", selector],
      MICROSANDBOX_LIMITS.backendTimeoutMs,
    );
    return { code, stderr: stderr.toString("utf8"), failure };
  }

  // Test-only inventory hook. Never call from production paths. Bun
  // auto-loads .env files, so the env gate alone is not a security boundary.
  async checkLiveLabelInventory(expectedId?: string) {
    if (process.env.AGENT_BOOTSTRAP_LIVE_LABEL_CHECK !== "1") invalid();
    await checkMicrosandboxHome(this.#config.home);
    const { stdout } = await this.#checked(["list", "--format", "json"]);
    const inventory: unknown = JSON.parse(stdout.toString("utf8"));
    if (
      !Array.isArray(inventory) ||
      inventory.length !== (expectedId === undefined ? 0 : 1) ||
      (expectedId !== undefined && inventory[0]?.name !== expectedId)
    )
      throw new SandboxRuntimeError("unexpected-live-label-check-inventory");
  }
}
