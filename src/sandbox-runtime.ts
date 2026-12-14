/** Provider-neutral, host-owned sandbox lifecycle. No credential or integration API. */
import type { ProfileName } from "./sandbox-profiles.ts";

export interface SandboxFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** A host executable copied into the guest. The adapter verifies the digest
 * on the host before copying; the guest command should verify it again. */
export interface SandboxTool {
  readonly hostPath: string;
  /** Absolute guest path directly under /tmp. */
  readonly guestPath: string;
  readonly sha256: string;
}

/** A guest variable name that may carry a credential placeholder. The host
 * passes the real value to the backend under the same name, and the guest
 * sees the placeholder under it, so the name must be credential-shaped
 * (`*_TOKEN`, `*_KEY` or `*_SECRET`) and must not be read as configuration by
 * the backend, the loader, the TLS stack, proxies, the runtime or the CLI. */
export function isSafeCredentialVariable(name: unknown): name is string {
  if (typeof name !== "string" || !/^[A-Z][A-Z0-9_]{0,63}$/.test(name))
    return false;
  if (!/_(TOKEN|KEY|SECRET)$/.test(name)) return false;
  if (
    /^(MSB_|LD_|DYLD_|SSL_|NODE_|GIT_|BASH_|RUST_|CARGO_|XDG_|LC_|BUN_|OTEL_|MCP_|ENABLE_|DISABLE_|DOCKER_|AWS_|GOOGLE_|AZURE_|CLAUDE_CODE_CLIENT_)/.test(
      name,
    )
  )
    return false;
  return !name.endsWith("_PROXY");
}

export interface SandboxProvider {
  readonly host: string;
  readonly secretEnv: string;
  /** Request header that receives the credential. Default: `authorization`. */
  readonly header?: "authorization" | "x-api-key";
  /** HTTPS port. Default: 443. */
  readonly port?: number;
  /** Extra upstream CA for this host, as an absolute host path. Intended for
   * local verification fixtures that stand in for the provider. */
  readonly upstreamCaCertPath?: string;
}

/** Whether two provider bindings are the same once defaults are filled in. */
export function sameProvider(
  a: SandboxProvider | undefined,
  b: SandboxProvider | undefined,
): boolean {
  if (!a || !b) return a === b;
  const key = (provider: SandboxProvider) =>
    JSON.stringify([
      provider.host,
      provider.secretEnv,
      provider.header ?? "authorization",
      provider.port ?? 443,
      provider.upstreamCaCertPath ?? null,
    ]);
  return key(a) === key(b);
}

/** Host-owned binding to per-sandbox loopback listeners. */
export interface SandboxEgressGateway {
  readonly socksPort: number;
  readonly dnsPort: number;
  readonly username: string;
  readonly passwordEnv: string;
}

interface InteractiveChannels {
  readonly vsock: { readonly hostPath: string; readonly port: number };
  readonly snapshotDir: string;
}

export type InteractiveSpec = InteractiveChannels &
  (
    | {
        readonly stateVolume: string;
        readonly secretFile?: never;
        readonly eventsDir?: never;
      }
    | {
        readonly secretFile: true;
        readonly eventsDir?: string;
        readonly stateVolume?: never;
      }
  );

export type InteractiveSandbox =
  InteractiveSpec | { readonly volumeShell: true };

export function permitsProviderHeader(
  provider: SandboxProvider,
  gatewayHosts: readonly string[] = [],
): boolean {
  if (provider.header === "x-api-key") return true;
  return (
    (provider.header === undefined || provider.header === "authorization") &&
    typeof provider.host === "string" &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
      provider.host,
    ) &&
    !/(?:^|\.)(?:anthropic\.com|claude\.(?:ai|com))$/.test(provider.host) &&
    gatewayHosts.includes(provider.host)
  );
}

export interface TerminalCommand {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly workdir?: "/repo" | "/state" | "/";
  /** Host cancellation for an attached terminal. */
  readonly signal?: AbortSignal;
}

export interface TerminalSink {
  readonly cols: number;
  readonly rows: number;
  data(chunk: Uint8Array): void;
}

export interface AttachedTerminal {
  write(input: Uint8Array): void;
  resize(cols: number, rows: number): void;
}

export interface TerminalExit {
  readonly exitCode: number | null;
}

export interface TerminalAttachment {
  readonly terminal: AttachedTerminal;
  readonly finished: Promise<TerminalExit>;
}

export function isTerminalSize(cols: unknown, rows: unknown): boolean {
  return (
    typeof cols === "number" &&
    Number.isInteger(cols) &&
    cols >= 20 &&
    cols <= 500 &&
    typeof rows === "number" &&
    Number.isInteger(rows) &&
    rows >= 5 &&
    rows <= 200
  );
}

export const INTERACTIVE_MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;

export function isConciergeVolumeName(name: unknown): name is string {
  return typeof name === "string" && /^lo-[a-z0-9][a-z0-9-]{0,62}$/.test(name);
}

export function terminalEnvEntries(
  env: TerminalCommand["env"],
): [string, string][] {
  if (env === undefined) return [];
  if (!env || typeof env !== "object" || Array.isArray(env))
    throw new SandboxRuntimeError("invalid-input");
  const entries = Object.entries(env);
  for (const [name, value] of entries) {
    if (
      (!["TERM", "COLORTERM", "LANG", "LC_ALL", "COLUMNS", "LINES"].includes(
        name,
      ) &&
        !/^LO_[A-Z0-9_]{1,40}$/.test(name)) ||
      typeof value !== "string" ||
      /[\0\r\n]/.test(value) ||
      Buffer.byteLength(value) > 1024
    )
      throw new SandboxRuntimeError("invalid-input");
  }
  return entries;
}

export const DEBUG_SHELL_LIFETIME_MS = 300_000;

export interface DebugMount {
  readonly host: string;
  readonly guest: string;
  readonly readOnly: boolean;
}

export function isDebugMount(mount: DebugMount): boolean {
  return (
    /^\/[^:\0\r\n]+$/.test(mount.host) &&
    !/[\0\r\n]/.test(mount.guest) &&
    /^\/(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(
      mount.guest,
    ) &&
    !/^\/(?:dev|proc|sys|run|workspace)(?:\/|$)/.test(mount.guest) &&
    typeof mount.readOnly === "boolean"
  );
}

export interface SandboxMount {
  readonly hostPath: string;
  readonly guestPath: string;
  readonly readOnly: boolean;
}

export type SandboxEnvironmentLayer =
  | {
      readonly kind: "mise";
      readonly archive: Uint8Array;
      readonly javaVersion: string;
    }
  | {
      readonly kind: "artifact";
      readonly archive: Uint8Array;
      readonly dest: string;
    };

/** Host-validated packages and supplemental layers for a repository workspace. */
export interface SandboxEnvironment {
  readonly archive: Uint8Array;
  readonly outputs: readonly string[];
  readonly linkTargets: readonly string[];
  readonly pathEntries: readonly string[];
  readonly layers?: readonly SandboxEnvironmentLayer[];
  readonly artifactHome?: "root";
}

export interface SandboxSpec {
  /** Named VM environment. Default: `base`. */
  readonly profile?: ProfileName;
  /** The 64-hex image digest the trusted host recorded for `profile`. The
   * adapter refuses the spec if its own catalog resolves a different image,
   * so the audit cannot name one image while another boots. */
  readonly imageDigest?: string;
  readonly files?: readonly SandboxFile[];
  /** Host-prepared repository: a git directory (full history)
   * and the HEAD tree as a tar. The VM gets `/workspace` = the extracted tree
   * plus `/workspace/.git` = a copy of the git directory. Absolute host
   * paths. Mutually exclusive with `files`. */
  readonly repository?: {
    readonly gitDir: string;
    readonly tree: string;
    /** Reviewer-only base tree tar, extracted at /workspace-base. */
    readonly baseTree?: string;
  };
  readonly environment?: SandboxEnvironment;
  readonly tools?: readonly SandboxTool[];
  /** Legacy fixture field. Real runtimes reject direct host egress. */
  readonly hostTcpPort?: number;
  readonly egressGateway?: SandboxEgressGateway;
  /** Network and interactive host-channel argv digest recorded before create. */
  readonly expectedNetRuleDigest?: string;
  /** HTTPS egress to one model provider host, with the trusted host's
   * credential substituted for a guest placeholder in the Authorization
   * header. The guest sees only `$<secretEnv>`, set to a placeholder. */
  readonly provider?: SandboxProvider;
  /** Host-provided snapshot placed under /review. */
  readonly readOnlyFiles?: readonly SandboxFile[];
  readonly interactive?: InteractiveSandbox;
  /** Operator-only terminal mounts, including an empty list for a bare shell. */
  readonly debugMounts?: readonly DebugMount[];
  /** The host assigns and validates paths for Claude runs. */
  readonly claude?: true;
  readonly claudeManagedSettings?: string;
  /** Expected digest of the staged managed policy for a secret run. */
  readonly claudeManagedSettingsDigest?: string;
  /** Private host-generated MCP configuration staged with the read-only inputs. */
  readonly researchMcpConfig?: string;
  /** Trusted host's one-shot Unix socket, exposed to this guest via vsock. */
  readonly claudeSecretSocket?: string;
  /** The trusted host screens this Worker’s one-shot secret-file WorkSession. */
  readonly secretFileWorkSession?: true;
  readonly mounts?: readonly SandboxMount[];
  readonly maxLifetimeMs?: number;
  /** Assigned by the trusted host for an offline Verification command. */
  readonly verification?: true;
  /** Assigned by the trusted host for a read-only actor checkout
   * (Reviewer candidate or Planner main). */
  readonly reviewerRepository?: true;
  /** Assigned by the trusted host for a mount-free Researcher VM. */
  readonly researcher?: true;
  /** Monotonic host deadline for a Researcher launched by another invocation. */
  readonly researcherDeadline?: number;
  /** Assigned by the trusted host for a Task Worker or Task Reviewer
   * command, which the Task flow bounds by the approved Task budget. It raises the
   * adapter's command and lifetime ceilings to the Task execution limit. */
  readonly taskExecution?: true;
  /** Optional trusted host trace ID for locating a sandbox after restart. */
  readonly invocationId?: string;
}

export interface SandboxHandle {
  readonly id: string;
  readonly netRuleDigest?: string;
}

/** VM-wide point sample. Missing counters are unavailable. */
export interface ResourceSample {
  readonly cpuPercent?: number;
  readonly cpus?: number;
  readonly vcpuTimeNs?: number;
  readonly memoryBytes?: number;
  readonly memoryAvailableBytes?: number;
  readonly memoryLimitBytes?: number;
  readonly memoryHostResidentBytes?: number;
  readonly diskReadBytes?: number;
  readonly diskWriteBytes?: number;
  readonly netRxBytes?: number;
  readonly netTxBytes?: number;
  readonly upperUsedBytes?: number;
  readonly upperFreeBytes?: number;
  readonly upperHostAllocatedBytes?: number;
  readonly uptimeSecs?: number;
}

export interface SandboxCommand {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  /** Bounded, host-supplied bytes written once to exec stdin before EOF. */
  readonly input?: Uint8Array;
  readonly signal?: AbortSignal;
  readonly claudeShell?: true;
  /** Turn limit set by the host when constructing a Claude command. */
  readonly claudeMaxTurns?: number;
  readonly claudeSecretVariable?: string;
  readonly secretFileProbe?: true;
  /** Alternate argv that reads the host-staged research configuration. */
  readonly researchArgv?: readonly string[];
  /** The alternate argv accepts the same WorkSession transport. */
  readonly researchWorkSession?: true;
  /** Host-side status to audit when a requested session was not attached. */
  readonly workSessionReason?:
    | "session-state-missing"
    | "session-state-invalid"
    | "session-state-mode-mismatch";
  /** Host-built command with private stdin and a post-run capture. */
  readonly workSession?: {
    readonly restore?: Uint8Array;
    readonly capture: string;
    /** Optional host decision based on the successful command's stdout. */
    readonly captureWhen?: (stdout: Uint8Array) => boolean;
    /** Optional host opt-in for a recognized nonzero exit. */
    readonly captureOnNonzeroExit?: (stdout: Uint8Array) => boolean;
  };
}

/** Host-supplied exec input. Holds a JSON-wrapped 8 KiB research question
 * even when every character needs a two-byte JSON escape. */
export const SANDBOX_COMMAND_INPUT_LIMIT = 32 * 1024;
export const RESEARCH_QUESTION_MAX_BYTES = 8 * 1024;
// Keep a whole transcript within the existing credential scanner's budget.
export const WORK_SESSION_MAX_BYTES = 8 * 1024 * 1024;
export const WORK_SESSION_HEADER_BYTES = 256;

export interface ExecResult {
  readonly status: "exited" | "timed-out" | "cancelled";
  readonly exitCode: number | null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  /** Untrusted, bounded guest data. Never use as a response or diagnostic. */
  readonly workSession?: Uint8Array;
}

/** Named bounded files, a workspace tar, or the fixed Verification diagnostic.
 * A timed-out Verification handle may remain available for its diagnostic
 * until the host destroys it. */
export type CollectSpec =
  | { readonly paths: readonly string[] }
  | { readonly tree: true }
  | { readonly verificationTail: true };

export const CLAUDE_ENVIRONMENT_SETUP =
  "/tmp/agent-bootstrap-claude-environment.sh";
export const WORKER_MESSAGE_PATH = "/tmp/agent-bootstrap/commit-message";
export const WORKER_MESSAGE_LIMIT = 4096;
export const WORKER_SCOPE_REQUEST_PATH =
  "/tmp/agent-bootstrap/needs-scope.json";
export const WORKER_SCOPE_REQUEST_LIMIT = 4096;
export const WORKER_HUMAN_PATH_RULES_LIMIT = 64 * 1024;
/** Host-framed Task fields for a Task's Worker and Reviewer runs, delivered
 * read-only in /review so Task text never travels in a host argument. */
export const TASK_FIELDS_FILE = "task-fields.txt";
/**
 * Linux bounds one exec argument at 128 KiB, including the trailing NUL.
 * The guest joins this file with the host prompt (8192 characters, the
 * Microsandbox argument bound), the operator
 * instruction (12 KiB) and, by role, human path rules or review inputs
 * into the one prompt argument of the harness CLI. 96 KiB leaves room for
 * typical inputs. A larger sum fails closed in the guest (E2BIG).
 */
export const TASK_FIELDS_LIMIT = 96 * 1024;
/** Prepends the framed Task fields to the prompt. Under `sh -e` the
 * assignment fails closed when the file is missing. The fields stay in the
 * user message (layer 5), as before. */
export const taskFieldsPrompt = `$(cat /review/${TASK_FIELDS_FILE})
`;
export const workerHumanPathRulesPrompt = `if test -f /review/human-path-rules.json; then
      test "$(wc -c < /review/human-path-rules.json)" -le ${WORKER_HUMAN_PATH_RULES_LIMIT}
      prompt="$prompt
Human path rules from the host (human-path-rules.json, JSON data):
$(cat /review/human-path-rules.json)"
    fi`;
/** Legacy Worker instruction for harness commands with scopeRequest enabled. */
export const workerScopeRequestInstruction = `Use /review/human-path-rules.json to decide when an edit outside the planned Task paths requires needs-scope. If scopeGrowthOff or taskRegistrationHuman is true, request scope for any file outside Task paths instead of editing it. Also request scope for human-review and protected paths. For each delegation gate, apply the Task override first, then the Goal override, then the first matching rule in order, then the fallback. Match rule conditions against the individual path, Task category and token budget. A human decision requires a request if it comes from the Task override, a rule with path conditions, or a rule, Goal override or fallback marked as binding scope growth. Write a UTF-8 JSON request to ${WORKER_SCOPE_REQUEST_PATH} (at most ${WORKER_SCOPE_REQUEST_LIMIT} bytes). Use {"outcome":"needs-scope","paths":["exact/file"],"reason":"..."} with 1 to 8 exact repository-relative file paths and a reason of at most 500 characters. Make no other changes and stop. The host validates the request against its rules. Leave the request absent for other changes.`;
// Whole Worker message budget in UTF-8 bytes. Leave room for the host marker
// and run trailer within Git integration's 4096-byte candidate limit.
export const WORKER_COMMIT_MESSAGE_BYTES = 3584;
export const workerCommitMessageBudget = `the whole message to at most ${WORKER_COMMIT_MESSAGE_BYTES} UTF-8 bytes (a Japanese character counts as about 3 bytes)`;
export const VERIFICATION_TIMEOUT_LIMIT_MS = 3_600_000;
/** Ceiling for a Task's `maxExecutionMs` and for one Executor or Task
 * Reviewer command, matching Verification. */
export const TASK_EXECUTION_LIMIT_MS = VERIFICATION_TIMEOUT_LIMIT_MS;
/** Default command limit and VM lifetime for model-driven roles. */
export const MODEL_COMMAND_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_SANDBOX_LIFETIME_MS = 120_000;
export const MODEL_LIFETIME_MS = 20 * 60_000;
export const RESEARCH_STANDBY_IDLE_MS = 15 * 60_000;
export const RESEARCH_STANDBY_LIFETIME_MS =
  MODEL_LIFETIME_MS + RESEARCH_STANDBY_IDLE_MS;
// Allow for backend setup and cleanup around a Task review command.
export const TASK_LIFETIME_GRACE_MS =
  MODEL_LIFETIME_MS - MODEL_COMMAND_TIMEOUT_MS;

/** VM lifetime for a Task command limited to `timeoutMs`. */
export function taskLifetimeMs(
  timeoutMs: number,
  role: "Worker" | "Reviewer" = "Reviewer",
): number {
  const graceMs = role === "Worker" ? 60_000 : TASK_LIFETIME_GRACE_MS;
  return Math.max(MODEL_LIFETIME_MS, timeoutMs + graceMs);
}
// Allow for backend create, repository extraction and diagnostic collection.
export const VERIFICATION_LIFETIME_GRACE_MS = 150_000;
export const VERIFICATION_TAIL_PATH = "/tmp/agent-bootstrap-verification/tail";
export const VERIFICATION_TAIL_LIMIT = 16 * 1024;
export const REVIEW_NOTES_PATH = "/review/review-notes.txt";
export const REVIEW_NOTES_GUEST_DIR = "/review-notes";
export const REVIEW_NOTES_GUEST_PATH = `${REVIEW_NOTES_GUEST_DIR}/review-notes.txt`;
/** Review notes are untrusted text; only their digest enters the journal. */
export const NOTE_LIMIT_BYTES = 2048;
export const VERIFICATION_NOTE_LIMIT_BYTES = VERIFICATION_TAIL_LIMIT + 128;
// Twenty escaped paths may exceed the journal's per-event limit.
export const EXECUTOR_PATHS_NOTE_LIMIT_BYTES = 32 * 1024;
export const REVIEW_NOTES_MAX_BYTES = Math.max(
  NOTE_LIMIT_BYTES,
  VERIFICATION_NOTE_LIMIT_BYTES,
  EXECUTOR_PATHS_NOTE_LIMIT_BYTES,
);
export const VERIFICATION_FAILURE_VERDICT =
  '{"review":"revise","tests":{"passed":0,"failed":1,"failures":["Verification command exited unsuccessfully"]}}\n';

export interface CollectedArtifacts {
  readonly files: readonly SandboxFile[];
  /** Tar of the workspace without `.git`, for `{ tree: true }`. */
  readonly tree?: Uint8Array;
  /** Untrusted Worker commit message proposal, for `{ tree: true }` only. */
  readonly message?: Uint8Array;
  /** Untrusted Worker scope request, for `{ tree: true }` only. */
  readonly scopeRequest?: Uint8Array;
  /** The scope request could not be checked or collected safely within bounds. */
  readonly scopeRequestUnavailable?: true;
}

/** A long-running guest command with line-delimited stdin and stdout. */
export interface SandboxSession {
  send(line: string): void;
  /** Bounded stdout lines. Ends when the command ends or the session closes. */
  readonly lines: AsyncIterable<string>;
  /** Stop the command. Idempotent. */
  close(): void;
  /** Settles once the command has stopped and the handle can be destroyed. */
  readonly finished: Promise<ExecResult["status"]>;
}

/** Host adapter capability. Callers authorize volume operations through TrustedHost. */
export interface ConciergeVolumeBackend {
  createVolume(name: string): Promise<{ reused: boolean }>;
  removeVolume(name: string): Promise<void>;
}

export interface SandboxRuntime {
  /** Computes the network and interactive host-channel argv digest before the host authorizes create. */
  netRuleDigest?(spec: SandboxSpec): string;
  create(spec: SandboxSpec): Promise<SandboxHandle>;
  /** Creates under the host's audited ID and enforces expectedNetRuleDigest. */
  createBound?(spec: SandboxSpec, sandboxId: string): Promise<SandboxHandle>;
  exec(handle: SandboxHandle, command: SandboxCommand): Promise<ExecResult>;
  /** Optional: adapters without streaming do not support sessions. */
  openSession?(
    handle: SandboxHandle,
    command: SandboxCommand,
  ): Promise<SandboxSession>;
  attachTerminal?(
    handle: SandboxHandle,
    command: TerminalCommand,
    sink?: TerminalSink,
  ): Promise<TerminalExit | TerminalAttachment>;
  collect(
    handle: SandboxHandle,
    spec: CollectSpec,
  ): Promise<CollectedArtifacts>;
  sampleResources?(handle: SandboxHandle): Promise<ResourceSample | null>;
  /** Consumes the sample captured before successful backend removal. */
  finalResourceSample?(handle: SandboxHandle): ResourceSample | null;
  /** Monotonic deadline of an active handle, including time already spent in guest setup. */
  lifetimeDeadline?(handle: SandboxHandle): number | undefined;
  /** Checks whether the backend still knows this prepared Researcher. */
  researcherAvailable?(handle: SandboxHandle): Promise<boolean>;
  destroy(handle: SandboxHandle): Promise<void>;
  /** Removes a previously audited Researcher VM by its exact creation ID. */
  reapResearcher?(sandboxId: string): Promise<void>;
}

/** Fixed diagnostics contain no backend output, guest arguments or host paths. */
export class SandboxRuntimeError extends Error {
  readonly code: string;
  readonly cleanupFailed: boolean;
  readonly sandboxId: string | undefined;

  constructor(code: string, cleanupFailed = false, sandboxId?: string) {
    super(
      `Sandbox operation failed: ${code}${cleanupFailed ? "; cleanup failed" : ""}`,
    );
    this.name = "SandboxRuntimeError";
    this.code = code;
    this.cleanupFailed = cleanupFailed;
    this.sandboxId = sandboxId;
  }
}

export function isSandboxCancellation(
  error: unknown,
  signal: AbortSignal,
): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (error instanceof SandboxRuntimeError && error.code === "cancelled") ||
    (signal.aborted && error === signal.reason)
  );
}
