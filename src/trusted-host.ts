import {
  RESEARCH_REPORT_MAX_BYTES,
  RESEARCH_REPORT_MAX_SOURCES,
} from "./research-tool.ts";
import { captureActorFailure, type ActorFailure } from "./actor-failure.ts";
import { EnvironmentError } from "./environments/adapter.ts";
import {
  codexAuthExitCode,
  codexWorkerStderr,
  codexFailureActions,
  codexProvider,
  matchesCodexInvestigatorCommand,
  isCodexFailureCode,
  siwcCodexEndpoint,
  type CodexFailureCode,
} from "./codex-exec.ts";
import {
  claudeCodeCommand,
  claudeCodeProvider,
  matchesClaudeInvestigatorCommand,
  claudeResearcherPrepareCommand,
  claudeMountArgv,
  CLAUDE_MANAGED_PATH,
  claudeWorkerMessage,
  claudeStructuredOutputExhausted,
  parseClaudeCodeResult,
  type ClaudeActorMetrics,
  parseClaudeWorkerResult,
  RESEARCH_QUESTION_MAX_BYTES,
  splitClaudeFailureStderr,
  splitClaudeWorkerStderr,
} from "./claude-code.ts";
import {
  type ClaudeActor,
  type ClaudeErrorPattern,
  type ClaudeFailureCode,
} from "./local-orchestrator/claude-config.ts";
import {
  ClaudeRunError,
  classifyClaudeFailure,
  claudeNext,
} from "./local-orchestrator/claude-errors.ts";
import {
  mountPath,
  type Config,
  type EgressActor,
  type MountDeclaration,
} from "./config/layers.ts";
import { ConfigError } from "./config/messages.ts";
import {
  isThrowawayConciergeLease,
  isThrowawayConciergeMount,
} from "./volumes/concierge.ts";
import { VolumeError } from "./volumes/volume.ts";
import { readFileSync } from "node:fs";
import {
  builtInCredentialScanner,
  matchesResearchCredential,
  screenResearchText,
  type CredentialScanner,
} from "./local-orchestrator/credential-scan.ts";
import { feedbackDataStrings } from "./local-orchestrator/feedback-bundle.ts";
import { openResearchEndpoint } from "./local-orchestrator/research-http.ts";
import type { ResearchService } from "./local-orchestrator/research.ts";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { types } from "node:util";
import type {
  AuditInput,
  AuditSink,
  DnsQueryInput,
  NetworkFinishedInput,
  NetworkInput,
  ProcessResultInput,
  ResourceEventInput,
  ResearchStandbyDiscardReason,
  SandboxBindingInput,
  SecretLeakSink,
  SqliteAudit,
} from "./audit.ts";
import type { EgressGatewayOptions } from "./egress-gateway.ts";
import {
  classifyTransientFailure,
  readTransientNetworkEvidence,
  type TransientFailure,
} from "./transient-failure.ts";
import {
  SECRET_FILE_DEADLINE_MS,
  CONCIERGE_SECRET_DEADLINE_MS,
  type SecretFileDelivery,
} from "./secret-file.ts";
import {
  createKnownSecretScreen,
  outboundScreenOverlap,
  OUTBOUND_SCREEN_MAX_INPUT_BYTES,
} from "./outbound-screen.ts";
import {
  checkSecretWorkspaceArchive,
  workspaceFiles,
} from "./workspace-tree.ts";
import {
  DEBUG_SHELL_LIFETIME_MS,
  DEFAULT_SANDBOX_LIFETIME_MS,
  isDebugMount,
  INTERACTIVE_MAX_LIFETIME_MS,
  isConciergeVolumeName,
  isSandboxCancellation,
  isTerminalSize,
  MODEL_COMMAND_TIMEOUT_MS,
  MODEL_LIFETIME_MS,
  RESEARCH_STANDBY_LIFETIME_MS,
  permitsProviderHeader,
  SANDBOX_COMMAND_INPUT_LIMIT,
  sameProvider,
  SandboxRuntimeError,
  terminalEnvEntries,
  VERIFICATION_FAILURE_VERDICT,
  VERIFICATION_TAIL_LIMIT,
  VERIFICATION_TAIL_PATH,
  WORK_SESSION_HEADER_BYTES,
  WORK_SESSION_MAX_BYTES,
  WORKER_MESSAGE_LIMIT,
  WORKER_SCOPE_REQUEST_LIMIT,
} from "./sandbox-runtime.ts";
import { workSessionReasons } from "./work-session-state.ts";
import {
  EgressPolicy,
  gatewayPolicyDigest,
  SECRET_FILE_PLAIN_EGRESS,
  type HostPort,
  type HostService,
} from "./egress-policy.ts";
import {
  parseExecutionContext,
  type ExecutionContext,
} from "./execution-context.ts";
import {
  requireAudited,
  type ObservabilityConfig,
} from "./observability-config.ts";
import {
  SequenceSource,
  type ExecutionOutcome,
  type RuntimeEvent,
  type RuntimeEventPayloads,
  type RuntimeEventType,
  type RuntimeObserver,
} from "./runtime-events.ts";
import type {
  CollectedArtifacts,
  DebugMount,
  ConciergeVolumeBackend,
  ExecResult,
  ResourceSample,
  SandboxCommand,
  SandboxEgressGateway,
  SandboxHandle,
  SandboxRuntime,
  SandboxSession,
  SandboxSpec,
  SandboxTool,
  AttachedTerminal,
  TerminalAttachment,
  TerminalCommand,
  TerminalExit,
  TerminalSink,
} from "./sandbox-runtime.ts";
import {
  ProfileCatalog,
  ROLE_PROFILES,
  type ProfileName,
} from "./sandbox-profiles.ts";
import {
  parseVerificationStepVerdict,
  verificationStepCount,
} from "./verification-output.ts";

type Operation = NonNullable<AuditInput["operation"]>;
type InteractiveFailure =
  | "lifetime-expired"
  | "cleanup-failed"
  | "concierge-cleanup-required"
  | "concierge-session-failed";

type ConciergeCleanup = {
  invocationId: string;
  handle: SandboxHandle;
  leases: MountLease[];
  recovery?: Promise<boolean>;
};

type NetworkTransient = Extract<
  TransientFailure,
  { kind: "network-transient" }
>;

type WorkSessionDiscard = "research-route-token" | "research-argv-incompatible";

type RunFailureCode = ClaudeFailureCode | CodexFailureCode;

type Outcome = NonNullable<AuditInput["outcome"]>;
type AuditedProfile = NonNullable<AuditInput["profile"]>;

const AUDIT_HEALTH_POLL_MS = 25;
const TERMINAL_HOLD_FLUSH_MS = 25;
const DEFAULT_CONCIERGE_LIFETIME_MS = 120_000;
const verificationFailureVerdict = Buffer.from(VERIFICATION_FAILURE_VERDICT);
const CONCIERGE_EXTRA_EGRESS = [
  { hostname: "platform.claude.com", port: 443 },
] as const;

export interface WorkerPlan {
  readonly sandbox: SandboxSpec;
  readonly command: SandboxCommand;
  readonly collectPaths: readonly string[];
  /** Collect the whole workspace (without `.git`) as one tar instead of
   * named paths. Exclusive with a non-empty `collectPaths`. */
  readonly collectTree?: true;
  /** Use only the collected message file, including for Claude Workers. */
  readonly commitMessageFileOnly?: true;
}

export interface WorkerRun {
  /** Untrusted guest transcript frame, available to the owning actor caller. */
  readonly workSession?: Uint8Array;
  readonly workSessionBlocked?: true;
  readonly workSessionDiscard?: WorkSessionDiscard;
  readonly id: string;
  readonly outcome: Outcome;
  readonly networkTransient?: NetworkTransient;
  readonly artifacts?: CollectedArtifacts;
  readonly code?: RunFailureCode;
  readonly failure?: ActorFailure;
  readonly claudeMetrics?: ClaudeActorMetrics;
  readonly collectionFailed?: true;
}

export interface ReviewerPlan {
  readonly sandbox: Pick<
    SandboxSpec,
    | "readOnlyFiles"
    | "maxLifetimeMs"
    | "tools"
    | "provider"
    | "hostTcpPort"
    | "profile"
    | "claude"
    | "repository"
  >;
  readonly command: SandboxCommand;
}

export interface ReviewerRun {
  readonly workSession?: Uint8Array;
  readonly id: string;
  readonly outcome: Outcome;
  readonly networkTransient?: NetworkTransient;
  readonly response?: Uint8Array;
  readonly code?: RunFailureCode;
  readonly failure?: ActorFailure;
  readonly claudeMetrics?: ClaudeActorMetrics;
}

export { RESEARCH_STANDBY_IDLE_MS } from "./sandbox-runtime.ts";

export interface PreparedResearcher {
  readonly sandboxId: string;
  /** Actual VM lifetime deadline on the host's monotonic clock. */
  readonly vmDeadline: number;
  destroy(
    reason?: Extract<
      ResearchStandbyDiscardReason,
      "idle" | "expired" | "shutdown" | "invalid-request"
    >,
  ): Promise<void>;
}

export interface ResearcherInput {
  readonly researchCallId?: string;
  /** Additional credential values resolved by the trusted caller for screening only. */
  readonly screenSecrets?: readonly Uint8Array[];
  /** Notify the trusted caller before cleanup or audit can fail. */
  readonly onQuestionRefused?: () => void;
  readonly question: string;
  readonly callerExecutionId: string;
  readonly timeoutMs: number;
  readonly maxLifetimeMs: number;
  readonly deadline?: number;
  readonly signal?: AbortSignal;
}

type ResearchDispatch = ResearcherInput & {
  readonly researchCallId: string;
  readonly researcherExecutionId: string;
  readonly input: Uint8Array;
};

type ResearchPreparation = {
  readonly command: SandboxCommand;
  readonly signal?: AbortSignal | undefined;
  readonly checkSecretTest?: () => void;
  readonly onPrepared?: (() => void) | undefined;
  readonly ready?: (
    id: string,
    vmDeadline: number,
  ) => Promise<ResearchDispatch | ResearchStandbyDiscardReason>;
};

class ResearchStandbyUnavailableError extends Error {}

export interface CoordinatorSessionPlan {
  readonly sandbox: Pick<
    SandboxSpec,
    "tools" | "hostTcpPort" | "provider" | "maxLifetimeMs" | "profile"
  >;
  readonly command: SandboxCommand;
}

export interface ConciergePlan {
  readonly sandbox: Pick<
    SandboxSpec,
    | "tools"
    | "provider"
    | "profile"
    | "maxLifetimeMs"
    | "interactive"
    | "claude"
  >;
}

type ConciergeTerminal = {
  attach(command: TerminalCommand): Promise<TerminalExit>;
  attach(
    command: TerminalCommand,
    sink: TerminalSink,
  ): Promise<TerminalAttachment>;
};

export interface VerificationPlan {
  readonly sandbox: Pick<
    SandboxSpec,
    "readOnlyFiles" | "maxLifetimeMs" | "profile" | "repository" | "environment"
  >;
  readonly command: SandboxCommand;
  /** Opt in to the configured command wrapper's fixed failure diagnostic. */
  readonly captureFailureTail?: true;
  /** Return the command result to the trusted Check Runner for screening. */
  readonly captureCheckResult?: true;
}

export interface VerificationRun extends ReviewerRun {
  readonly checkResult?: ExecResult;
  readonly runtimeCode?: string;
  readonly infrastructureFailure?: {
    readonly code?: (typeof verificationRuntimeCodes)[number];
  };
  readonly failureTail?: Uint8Array;
  readonly cleanupFailedSandboxId?: string;
}

function sandboxRuntimeCode(error: unknown): string | undefined {
  return error instanceof SandboxRuntimeError &&
    /^[a-z][a-z0-9-]{0,47}$/.test(error.code)
    ? error.code
    : undefined;
}

// Only known infrastructure codes may be included in a Verification journal note.
const verificationRuntimeCodes = [
  "backend-failure",
  "busy",
  "cancelled",
  "cleanup-failed",
  "env-fetch-failed",
  "env-lock-mismatch",
  "env-missing",
  "env-update-disabled",
  "invalid-input",
  "lifetime-expired",
  "name-collision",
  "timed-out",
  "tool-digest",
  "unknown-handle",
  "unsupported",
  "unsupported-version",
] as const;

type InvocationCollection = Pick<
  WorkerPlan,
  "collectPaths" | "collectTree" | "commitMessageFileOnly"
> &
  Pick<VerificationPlan, "captureFailureTail" | "captureCheckResult">;

export interface HostObservabilityAudit extends AuditSink {
  readNetworkEvents?: SqliteAudit["readNetworkEvents"];
  readonly isV5Writable: boolean;
  onV5Unwritable?(listener: () => void): () => void;
  appendExecutionContext(context: ExecutionContext): void | Promise<void>;
  appendSandboxBinding(binding: SandboxBindingInput): void | Promise<void>;
  appendProcessResult(result: ProcessResultInput): void | Promise<void>;
  appendResourceEvent(event: ResourceEventInput): void | Promise<void>;
  appendNetwork(input: NetworkInput): void | Promise<void>;
  appendNetworkFinished(input: NetworkFinishedInput): void | Promise<void>;
  appendDnsQuery(input: DnsQueryInput): void | Promise<void>;
}

/** The adapter must use this ID for the actual backend sandbox and enforce
 * spec.expectedNetRuleDigest before creating it. */
export interface BoundSandboxRuntime
  extends SandboxRuntime, Partial<ConciergeVolumeBackend> {
  createBound(spec: SandboxSpec, sandboxId: string): Promise<SandboxHandle>;
  netRuleDigest(spec: SandboxSpec): string;
}

export interface HostGateway {
  readonly socksPort: number;
  readonly dnsPort: number;
  readonly username: string;
  readonly password: string;
  readonly quarantined: boolean;
  readonly quarantineReason?: string | undefined;
  close(): Promise<void>;
}

export interface HostObserver extends RuntimeObserver {
  /** Terminal sample captured by the runtime before removal. */
  observeFinalResourceSample?(
    executionId: string,
    sandboxId: string,
    sample: ResourceSample,
  ): void;
}

export interface MountLease {
  directory(): string;
  finish(): void;
  prepare(): void;
  ready(): void;
  quarantine(): void;
}

export interface ConciergeMountLease {
  directory(): string;
  finish(delivered: readonly Uint8Array[] | "unarmed"): Promise<void>;
  abandon(): void;
}

export interface ClaudeHostPolicy {
  readonly auth?: "api-key" | "external" | "secret-file" | undefined;
  readonly mounts?: Config["mounts"];
  readonly secretEnv?: Config["secretEnv"];
  readonly egress?: Config["egress"];
  readonly scan?: CredentialScanner | undefined;
  /** Trusted installation for the disposable Researcher VM. */
  readonly researcher?:
    | {
        readonly model: string;
        readonly tools: readonly SandboxTool[];
        /** Matches credentials already held by the launcher without disclosing them. */
        readonly matchesCredential?: (text: string) => boolean;
        /** Installed by the launcher only for an explicit Researcher secretEnv grant. */
        readonly secret?: {
          readonly variable: string;
          check(): void;
          run(
            consume: (
              options: Required<Pick<TrustedHostRunOptions, "secretFile">> & {
                readonly secretTest: "passed";
              },
            ) => Promise<ReviewerRun>,
          ): Promise<ReviewerRun>;
        };
      }
    | undefined;
  readonly errors?: readonly ClaudeErrorPattern[] | undefined;
  managedSettings(
    actor: ClaudeActor,
    shell?: boolean,
    mountPaths?: readonly string[],
    auth?: "secret-file",
    commitMessageFileOnly?: true,
    collectTree?: true,
    researchUrl?: string,
  ): string | { readonly path: string; close(): void };
  beginMount?:
    | ((
        mount: MountDeclaration & { name: string },
        holder: Exclude<ClaudeActor, "Researcher"> | "operator shell",
        ensureAudit: () => void,
        deadline: number,
      ) => Promise<MountLease>)
    | undefined;
  beginConciergeMount?:
    | ((
        mount: MountDeclaration & { name: string },
        variable: string,
        ensureAudit: () => void,
        deadline: number,
      ) => Promise<ConciergeMountLease>)
    | undefined;
  note(message: string, volumeError?: VolumeError): void;
}

export interface TrustedHostOptions {
  readonly config: Pick<ObservabilityConfig, "audit" | "telemetry">;
  readonly researchEndpointFactory?: typeof openResearchEndpoint;
  readonly gatewayFactory?: (
    options: EgressGatewayOptions,
  ) => Promise<HostGateway>;
  readonly observers?: readonly HostObserver[];
  readonly claude?: ClaudeHostPolicy;
  readonly gatewayHosts?: readonly string[];
}

export interface TrustedHostRunOptions {
  readonly hostServices?: readonly HostService[];
  /** Executor questions may use only the Planner's read-only grants. */
  readonly plannerQuestion?: true;
  /** An operator-requested explanation uses role credentials without Research. */
  readonly decisionClarification?: true;
  /** Host-owned research capability for scheduled Planner, Worker and Reviewer runs. */
  readonly research?: Pick<ResearchService, "research"> & {
    /** Screens probe HTTP request data. Undefined indicates an incomplete body. */
    readonly screenProbeRequest?: (
      data: Uint8Array | undefined,
    ) => Promise<boolean>;
  };
  readonly secretFile?: SecretFileDelivery;
  /** Operator opt-in from the grant that authorized this delivery. */
  readonly secretResearch?: true;
  /** Host authorization for delivery based on the self-test record or probe. */
  readonly secretTest?: "passed" | "running";
  /** Host-owned inspection of the changed files in a collected tree. */
  readonly inspectWorkerTree?: (
    tree: Uint8Array,
    screenSecret?: (...data: (string | Uint8Array)[]) => Promise<void>,
  ) => Promise<void>;
  /** Best-effort host callback for the last 66 KiB of Worker stderr. */
  readonly onWorkerStderr?: (bytes: Uint8Array, invocationId: string) => void;
  /** Host-owned marker for a Task Worker or Task Reviewer command, which the
   * Task flow bounds by the approved Task budget. Other roles and runs keep
   * the adapter's model-role ceilings. */
  readonly taskExecution?: true;
  /** A Task Reviewer may restore its own screened transcript for one answer correction. */
  readonly reviewerAnswerSession?: true;
}

type Role = NonNullable<AuditInput["role"]>;
type Invoke = {
  readonly id: string;
  readonly role: Role;
  readonly sandbox: SandboxSpec;
  readonly context: ExecutionContext | undefined;
  readonly options: TrustedHostRunOptions | undefined;
  readonly researchEndpoint?: Awaited<ReturnType<typeof openResearchEndpoint>>;
  readonly researchDeadline?: number | undefined;
  readonly interactiveSignal?: AbortSignal;
  readonly shellMount?: string;
  readonly debugEgress?: readonly HostPort[];
  readonly research?: ResearchDispatch;
  readonly researchPreparation?: ResearchPreparation;
} & (
  | {
      readonly command: SandboxCommand;
      readonly plan: InvocationCollection;
    }
  | {
      readonly command: SandboxCommand;
      readonly open: NonNullable<SandboxRuntime["openSession"]>;
      readonly use: (session: SandboxSession) => Promise<unknown>;
    }
  | {
      readonly attach: NonNullable<SandboxRuntime["attachTerminal"]>;
      readonly use: (terminal: ConciergeTerminal) => Promise<unknown>;
    }
);

function writableAudit(audit: AuditSink): audit is HostObservabilityAudit {
  const candidate = audit as Partial<HostObservabilityAudit>;
  return (
    candidate.isV5Writable === true &&
    typeof candidate.appendExecutionContext === "function" &&
    typeof candidate.appendSandboxBinding === "function" &&
    typeof candidate.appendProcessResult === "function" &&
    typeof candidate.appendResourceEvent === "function" &&
    typeof candidate.appendNetwork === "function" &&
    typeof candidate.appendNetworkFinished === "function" &&
    typeof candidate.appendDnsQuery === "function"
  );
}

function executionOutcome(outcome: Outcome): ExecutionOutcome {
  switch (outcome) {
    case "ok":
      return "succeeded";
    case "timed-out":
      return "timed_out";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "unknown";
    default:
      return "failed";
  }
}

function resourceKind(
  outcome: Outcome,
  code: unknown,
): ResourceEventInput["kind"] | undefined {
  if (code === "lifetime-expired") return "lifetime-expired";
  if (outcome === "timed-out") return "timed-out";
  if (outcome === "cancelled") return "forced-termination";
}

export class ResearcherCallerTimeError extends Error {
  readonly code = "research-caller-time";

  constructor() {
    super("The calling invocation has too little time remaining for research.");
  }
}

export class ResearcherAuthUnavailableError extends ConfigError {
  readonly code = "researcher-auth-unavailable";

  constructor() {
    super(
      "secretEnv",
      "Researcher has no Claude credential in external mode.",
      "Grant a Claude credential variable to Researcher via secretEnv, or use a provider API key.",
    );
  }
}

export class HostAuditError extends Error {
  readonly invocationId: string;

  constructor(invocationId: string) {
    super("Host audit unavailable");
    this.name = "HostAuditError";
    this.invocationId = invocationId;
  }
}

export async function auditConciergeVolume<
  T extends { reused: boolean } | void,
>(
  audit: Pick<HostObservabilityAudit, "append" | "isV5Writable">,
  volume: { volumeName: string; backend?: "encrypted-image" },
  operation: "volume.create" | "volume.remove",
  effect: () => T | Promise<T>,
): Promise<T> {
  const invocationId = randomUUID();
  const ensureAudit = () => {
    if (!audit.isV5Writable) throw new HostAuditError(invocationId);
  };
  const append = async (
    event: Pick<AuditInput, "kind" | "outcome" | "detail">,
  ) => {
    ensureAudit();
    try {
      await audit.append({
        ...event,
        invocationId,
        role: "Concierge",
        operation,
      });
    } catch {
      throw new HostAuditError(invocationId);
    }
    ensureAudit();
  };
  await append({ kind: "operation.requested", detail: volume });
  await append({ kind: "operation.allowed", detail: volume });
  ensureAudit();
  let result: T;
  try {
    result = await effect();
  } catch (error) {
    await append({
      kind: "operation.finished",
      outcome: "failed",
      detail: volume,
    });
    throw error;
  }
  await append({
    kind: "operation.finished",
    outcome: "ok",
    detail: { ...volume, ...(result ? { reused: result.reused } : {}) },
  });
  return result;
}

function scopeRequestText(bytes: Uint8Array): string[] {
  try {
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ) as { paths?: unknown; reason?: unknown } | null;
    const reason = value?.reason;
    const paths: unknown[] = Array.isArray(value?.paths) ? value.paths : [];
    return [
      ...paths.filter((path): path is string => typeof path === "string"),
      ...(typeof reason === "string"
        ? [reason, reason.replaceAll("\r\n", "\n").toWellFormed()]
        : []),
    ];
  } catch {
    // The integration validator will reject malformed evidence.
    return [];
  }
}

function parseResearchReport(text: string) {
  const invalid = () => new Error("Invalid Researcher report");
  const answer = JSON.parse(text) as {
    report?: unknown;
    sources?: unknown;
  } | null;
  if (
    !answer ||
    typeof answer !== "object" ||
    Object.keys(answer).length !== 2 ||
    typeof answer.report !== "string" ||
    Buffer.byteLength(answer.report) > RESEARCH_REPORT_MAX_BYTES ||
    !Array.isArray(answer.sources) ||
    answer.sources.length > RESEARCH_REPORT_MAX_SOURCES
  )
    throw invalid();
  const sources = answer.sources.map((source: unknown) => {
    if (
      !source ||
      typeof source !== "object" ||
      Object.keys(source).length !== 2 ||
      !("url" in source) ||
      typeof source.url !== "string" ||
      !source.url.startsWith("https://") ||
      !URL.canParse(source.url) ||
      !("title" in source) ||
      typeof source.title !== "string"
    )
      throw invalid();
    return { url: source.url, title: source.title };
  });
  return { report: answer.report, sources };
}

/** Executes isolated roles. Only Worker may request bounded collection. */
export class TrustedHost {
  readonly #audit: AuditSink;
  readonly #sandbox: SandboxRuntime & Partial<ConciergeVolumeBackend>;
  readonly #profiles: ProfileCatalog;
  readonly #claude: ClaudeHostPolicy | undefined;
  /** Whether the policy's Concierge mount is the self-test's throwaway one. */
  readonly #throwawayConciergeMount: boolean;

  readonly #required:
    | {
        readonly audit: HostObservabilityAudit;
        readonly runtime: BoundSandboxRuntime;
        readonly openGateway: NonNullable<TrustedHostOptions["gatewayFactory"]>;
      }
    | undefined;
  readonly #observers: readonly HostObserver[];
  readonly #disabled: boolean;
  readonly #source = new SequenceSource("trusted-host");
  readonly #gatewayHosts: readonly string[];
  readonly #openResearchEndpoint: typeof openResearchEndpoint;
  readonly #gatewayCredentials = new Map<
    string,
    {
      readonly binding: SandboxEgressGateway;
      readonly gateway: HostGateway;
    }
  >();
  // A failed create can leave a sandbox without returning a usable handle.
  readonly #conciergeCleanup = new Map<string, ConciergeCleanup | null>();
  #observerFailures = 0;

  /** Omitting options retains the existing mandatory audit for offline callers. */
  constructor(
    audit: AuditSink,
    sandbox: SandboxRuntime & Partial<ConciergeVolumeBackend>,
    profiles: ProfileCatalog,
    options?: TrustedHostOptions,
  ) {
    if (!(profiles instanceof ProfileCatalog))
      throw new Error("Profile catalog required");
    if (options) {
      const mode = options.config.audit.mode;
      if (mode === "required") {
        if (!writableAudit(audit))
          throw new Error("Writable v7 audit required");
        const runtime = sandbox as Partial<BoundSandboxRuntime>;
        if (
          typeof runtime.createBound !== "function" ||
          typeof runtime.netRuleDigest !== "function"
        )
          throw new Error("Runtime with audited gateway support required");
        if (typeof options.gatewayFactory !== "function")
          throw new Error("Egress gateway factory required");
        this.#required = {
          audit,
          runtime: runtime as BoundSandboxRuntime,
          openGateway: options.gatewayFactory,
        };
      } else if (mode !== "disabled") {
        throw new Error("Invalid audit mode");
      }
    }
    this.#gatewayHosts = [...(options?.gatewayHosts ?? [])];
    this.#openResearchEndpoint =
      options?.researchEndpointFactory ?? openResearchEndpoint;
    const claude = options?.claude;
    if (claude && !this.#required)
      throw new Error("Invalid audited Claude policy");
    this.#claude = claude && {
      ...structuredClone({
        auth: claude.auth,
        mounts: claude.mounts,
        secretEnv: claude.secretEnv,
        egress: claude.egress,
        errors: claude.errors,
      }),
      researcher: claude.researcher && {
        model: claude.researcher.model,
        tools: structuredClone(claude.researcher.tools),
        ...(claude.researcher.secret && {
          secret: {
            variable: claude.researcher.secret.variable,
            check: claude.researcher.secret.check.bind(
              claude.researcher.secret,
            ),
            run: claude.researcher.secret.run.bind(claude.researcher.secret),
          },
        }),
        ...(claude.researcher.matchesCredential && {
          matchesCredential: claude.researcher.matchesCredential.bind(
            claude.researcher,
          ),
        }),
      },
      managedSettings: claude.managedSettings.bind(claude),
      note: claude.note.bind(claude),
      scan: claude.scan?.bind(claude),
      beginMount: claude.beginMount?.bind(claude),
      beginConciergeMount: claude.beginConciergeMount?.bind(claude),
    };
    this.#throwawayConciergeMount = isThrowawayConciergeMount(
      claude?.beginConciergeMount,
    );
    this.#disabled = options?.config.audit.mode === "disabled";
    this.#observers = options?.config.telemetry.enabled
      ? [...(options.observers ?? [])]
      : [];
    this.#audit = audit;
    this.#sandbox = sandbox;
    this.#profiles = profiles;
  }

  get observerFailures(): number {
    return this.#observerFailures;
  }

  /** Host-only adapter callback. The password is available during create. */
  gatewayPassword(binding: SandboxEgressGateway): string {
    const credential = this.#gatewayCredentials.get(binding.username);
    if (
      !credential ||
      credential.binding.socksPort !== binding.socksPort ||
      credential.binding.dnsPort !== binding.dnsPort ||
      credential.binding.passwordEnv !== binding.passwordEnv ||
      credential.gateway.quarantined ||
      !this.#required?.audit.isV5Writable
    )
      throw new Error("Gateway credential unavailable");
    return credential.gateway.password;
  }

  #notify(use: (observer: HostObserver) => void): void {
    for (const observer of this.#observers) {
      try {
        const delivery: unknown = use(observer);
        if (delivery !== undefined)
          void Promise.resolve(delivery).catch(() => {
            this.#observerFailures++;
          });
      } catch {
        this.#observerFailures++;
      }
    }
  }

  /** Resolves the requested profile before any audit write. */
  #profileFor(role: Role, requested: unknown): AuditedProfile {
    const profile = requested ?? "base";
    if (!this.#profiles.has(profile) || !ROLE_PROFILES[role].includes(profile))
      throw new Error("Sandbox profile not allowed");
    return profile;
  }

  requireTaskEnvironmentAudit(id: string): void {
    if (this.#disabled || this.#required?.audit.isV5Writable !== true)
      throw new HostAuditError(id);
  }

  async runWorker(
    plan: WorkerPlan,
    id?: string,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions,
  ): Promise<WorkerRun> {
    return this.#run("Worker", plan, id, context, options);
  }

  /** Offline verification under its own role, with opt-in diagnostics. */
  async runVerification(
    plan: VerificationPlan,
    id?: string,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions,
  ): Promise<VerificationRun> {
    if (
      Object.keys(plan.sandbox).some(
        (key) =>
          key !== "readOnlyFiles" &&
          key !== "maxLifetimeMs" &&
          key !== "profile" &&
          key !== "repository" &&
          key !== "environment",
      )
    )
      throw new Error(
        "Verification accepts only files, lifetime, profile, repository and environment",
      );
    if (plan.captureCheckResult) {
      id ??= randomUUID();
      this.requireTaskEnvironmentAudit(id);
    }
    return this.#readOnly("Verification", plan, id, context, options);
  }

  async runReviewer(
    plan: ReviewerPlan,
    id?: string,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions,
  ): Promise<ReviewerRun> {
    return this.#readOnly("Reviewer", plan, id, context, options);
  }

  async runPlanner(
    plan: ReviewerPlan,
    id?: string,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions,
  ): Promise<ReviewerRun> {
    return this.#readOnly("Planner", plan, id, context, options);
  }

  async runInvestigator(
    plan: ReviewerPlan,
    id?: string,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions,
  ): Promise<ReviewerRun> {
    id ??= context?.executionId ?? randomUUID();
    this.requireTaskEnvironmentAudit(id);
    const { command, sandbox } = plan;
    const matches = sandbox.claude
      ? matchesClaudeInvestigatorCommand(
          command,
          sandbox.provider,
          sandbox.tools,
        )
      : matchesCodexInvestigatorCommand(command, sandbox.provider);
    if (
      !matches ||
      "repository" in sandbox ||
      "interactive" in sandbox ||
      command.workSession !== undefined ||
      command.workSessionReason !== undefined ||
      command.researchArgv !== undefined ||
      command.researchWorkSession !== undefined ||
      command.claudeShell !== undefined ||
      command.input !== undefined ||
      "mounts" in sandbox ||
      "debugMounts" in sandbox ||
      options?.hostServices?.length
    )
      throw new Error("Investigator requires a read-only one-shot command");
    return this.#readOnly(
      "Investigator",
      { command, sandbox },
      id,
      context,
      options,
    );
  }

  readonly #standbys = new WeakMap<
    PreparedResearcher,
    {
      readonly assign: (dispatch: ResearchDispatch) => void;
      readonly finished: Promise<ReviewerRun>;
    }
  >();

  async reapResearchStandbys(
    orphans: readonly { invocationId: string; sandboxId: string }[],
  ): Promise<void> {
    if (!orphans.length) return;
    if (!this.#required || !this.#sandbox.reapResearcher)
      throw new Error("Researcher sandbox recovery is unavailable");
    let removalFailed = false;
    for (const { invocationId, sandboxId } of orphans) {
      const append = async (
        event: Omit<AuditInput, "invocationId" | "role">,
      ) => {
        try {
          if (!this.#required?.audit.isV5Writable) throw new Error();
          await this.#audit.append({
            ...event,
            invocationId,
            role: "Researcher",
          });
          if (!this.#required.audit.isV5Writable) throw new Error();
        } catch {
          throw new HostAuditError(invocationId);
        }
      };
      await append({
        kind: "operation.requested",
        operation: "sandbox.destroy",
        detail: {
          event: "research.standby.discarded",
          sandboxId,
          reason: "unavailable",
        },
      });
      await append({
        kind: "operation.requested",
        operation: "sandbox.destroy",
      });
      await append({ kind: "operation.allowed", operation: "sandbox.destroy" });
      try {
        await this.#sandbox.reapResearcher(sandboxId);
      } catch {
        removalFailed = true;
        await append({
          kind: "operation.finished",
          operation: "sandbox.destroy",
          outcome: "failed",
        });
        continue;
      }
      await append({
        kind: "operation.finished",
        operation: "sandbox.destroy",
        outcome: "ok",
      });
    }
    if (removalFailed) throw new Error("Researcher orphan cleanup failed");
  }

  async prepareResearcher(signal?: AbortSignal): Promise<PreparedResearcher> {
    const ready =
      Promise.withResolvers<
        Pick<PreparedResearcher, "sandboxId" | "vmDeadline">
      >();
    const assignment = Promise.withResolvers<
      ResearchDispatch | ResearchStandbyDiscardReason
    >();
    const finished = this.#launchResearcher(
      randomUUID(),
      undefined,
      signal,
      (sandboxId, vmDeadline) => {
        ready.resolve({ sandboxId, vmDeadline });
        return assignment.promise;
      },
    );
    void finished.then(
      () =>
        ready.reject(
          new ResearchStandbyUnavailableError("Researcher preparation failed"),
        ),
      ready.reject,
    );
    const prepared = await ready.promise;
    const standby = Object.freeze<PreparedResearcher>({
      ...prepared,
      destroy: async (reason = "shutdown") => {
        assignment.resolve(reason);
        this.#standbys.delete(standby);
        await finished;
      },
    });
    this.#standbys.set(standby, { assign: assignment.resolve, finished });
    return standby;
  }

  async runResearcher(
    input: ResearcherInput,
    id: string = randomUUID(),
    standby?: PreparedResearcher,
    onColdPrepared?: () => void,
  ): Promise<ReviewerRun> {
    const reservation = standby && this.#standbys.get(standby);
    let screeningValues: Buffer[] | undefined;
    try {
      if (
        Reflect.ownKeys(input).some(
          (key) =>
            key !== "question" &&
            key !== "researchCallId" &&
            key !== "callerExecutionId" &&
            key !== "timeoutMs" &&
            key !== "maxLifetimeMs" &&
            key !== "deadline" &&
            key !== "screenSecrets" &&
            key !== "onQuestionRefused" &&
            key !== "signal",
        )
      )
        throw new Error(
          "Researcher accepts only a question, research call ID, caller execution ID, timeouts, a signal and host screening options",
        );
      const {
        question,
        callerExecutionId,
        timeoutMs,
        maxLifetimeMs,
        deadline,
        signal,
      } = input;
      if (
        typeof question !== "string" ||
        !question.isWellFormed() ||
        !question.trim()
      )
        throw new Error("Researcher question must be 1 to 8192 UTF-8 bytes");
      const bytes = Buffer.from(JSON.stringify({ question }));
      if (
        Buffer.byteLength(question) > RESEARCH_QUESTION_MAX_BYTES ||
        bytes.length > SANDBOX_COMMAND_INPUT_LIMIT
      )
        throw new Error("Researcher question must be 1 to 8192 UTF-8 bytes");
      parseExecutionContext({ executionId: callerExecutionId });
      parseExecutionContext({ executionId: id });
      const researchCallId = input.researchCallId ?? id;
      parseExecutionContext({ executionId: researchCallId });
      signal?.throwIfAborted();
      if (
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > MODEL_COMMAND_TIMEOUT_MS ||
        !Number.isSafeInteger(maxLifetimeMs) ||
        maxLifetimeMs < timeoutMs ||
        maxLifetimeMs > MODEL_LIFETIME_MS ||
        (deadline !== undefined && !Number.isFinite(deadline))
      )
        throw new Error("Invalid Researcher timeouts");
      screeningValues = input.screenSecrets?.map((value) => Buffer.from(value));
      const dispatch: ResearchDispatch = {
        ...input,
        researchCallId,
        researcherExecutionId: id,
        input: bytes,
        ...(screeningValues && { screenSecrets: screeningValues }),
      };
      if (standby && reservation && this.#standbys.delete(standby)) {
        reservation.assign(dispatch);
        try {
          return { ...(await reservation.finished), id };
        } catch (error) {
          if (!(error instanceof ResearchStandbyUnavailableError)) throw error;
        }
      }
      return await this.#launchResearcher(
        id,
        dispatch,
        signal,
        undefined,
        onColdPrepared,
      );
    } finally {
      try {
        if (standby && this.#standbys.has(standby))
          await standby.destroy("invalid-request");
      } finally {
        for (const value of screeningValues ?? []) value.fill(0);
      }
    }
  }

  async #launchResearcher(
    id: string,
    dispatch?: ResearchDispatch,
    signal?: AbortSignal,
    ready?: ResearchPreparation["ready"],
    onPrepared?: () => void,
  ): Promise<ReviewerRun> {
    signal?.throwIfAborted();
    if (!this.#required) throw new Error("Researcher requires durable audit");
    if (
      Object.values(this.#claude?.mounts ?? {}).some((mount) =>
        mount.actors.includes("Researcher"),
      )
    )
      throw new Error("Researcher cannot use mounts");
    const harness = this.#claude?.researcher;
    if (!harness)
      throw new Error("Researcher requires a configured Claude harness");
    const external =
      this.#claude?.auth === "external" || this.#claude?.auth === "secret-file";
    const secret = external ? harness.secret : undefined;
    if (external && !secret) throw new ResearcherAuthUnavailableError();
    const auth = secret
      ? ({ mode: "secret-file", variable: secret.variable } as const)
      : ({ mode: "api-key", credential: "host-secret" } as const);
    const provider =
      auth.mode === "api-key" ? claudeCodeProvider(auth) : undefined;
    const run = async (
      options?: TrustedHostRunOptions,
    ): Promise<ReviewerRun> => {
      const maxLifetimeMs = Math.min(
        dispatch?.maxLifetimeMs ?? RESEARCH_STANDBY_LIFETIME_MS,
        dispatch?.deadline === undefined
          ? Infinity
          : Math.floor(dispatch.deadline - performance.now()),
      );
      if (dispatch?.deadline !== undefined && maxLifetimeMs < 1_000)
        throw new ResearcherCallerTimeError();
      const { outcome, response, code, actorFailure, claudeMetrics } =
        await this.#invoke({
          id,
          role: "Researcher",
          sandbox: {
            claude: true,
            tools: harness.tools,
            ...(provider ? { provider } : {}),
            maxLifetimeMs,
          },
          command: claudeCodeCommand(
            {
              role: "Researcher",
              model: harness.model,
              timeoutMs: MODEL_COMMAND_TIMEOUT_MS,
            },
            auth,
          ),
          researchDeadline: dispatch?.deadline,
          ...(dispatch && { research: dispatch }),
          researchPreparation: {
            command: claudeResearcherPrepareCommand(auth),
            signal,
            onPrepared,
            ...(secret && { checkSecretTest: secret.check }),
            ...(ready && { ready }),
          },
          context: undefined,
          options,
          plan: { collectPaths: [] },
        });
      return {
        id,
        outcome,
        ...(outcome === "ok" && response ? { response } : {}),
        ...(code ? { code } : {}),
        ...(actorFailure ? { failure: { class: actorFailure.class } } : {}),
        ...(claudeMetrics ? { claudeMetrics } : {}),
      };
    };
    return await (secret ? secret.run(run) : run());
  }

  /** Only the trusted host supplies control files; no repository or workspace
   * is copied implicitly. Coordinator output is data for host routing. */
  async runCoordinator(
    plan: ReviewerPlan,
    id?: string,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions,
  ): Promise<ReviewerRun> {
    if (
      Object.keys(plan.sandbox).some(
        (key) =>
          key !== "readOnlyFiles" &&
          key !== "maxLifetimeMs" &&
          key !== "tools" &&
          key !== "provider" &&
          key !== "hostTcpPort" &&
          key !== "profile",
      ) ||
      plan.sandbox.readOnlyFiles?.length !== 1 ||
      plan.sandbox.readOnlyFiles[0]?.path !== "control.json"
    )
      throw new Error(
        "Coordinator requires one host-prepared control.json file",
      );
    return this.#readOnly("Coordinator", plan, id, context, options);
  }

  /** A streamed Coordinator turn. The sandbox receives no files; the host
   * passes the prompt over the session and treats all output as data. The
   * create, exec and destroy operations are audited like any invocation.
   * If a mandatory audit write fails after create, the host stops without
   * further effects, including destroy; the backend lifetime then applies. */
  async runCoordinatorSession<T>(
    plan: CoordinatorSessionPlan,
    id: string,
    use: (session: SandboxSession) => Promise<T>,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions,
  ): Promise<{ id: string; outcome: Outcome; value?: T }> {
    const open = this.#sandbox.openSession?.bind(this.#sandbox);
    if (
      !open ||
      "repository" in plan.sandbox ||
      Object.keys(plan.sandbox).some(
        (key) =>
          key !== "tools" &&
          key !== "hostTcpPort" &&
          key !== "provider" &&
          key !== "maxLifetimeMs" &&
          key !== "profile",
      )
    )
      throw new Error("Coordinator session requires a streaming sandbox");
    const sandbox: SandboxSpec = {
      ...(plan.sandbox.tools
        ? { tools: plan.sandbox.tools.map((tool) => ({ ...tool })) }
        : {}),
      ...(plan.sandbox.hostTcpPort !== undefined
        ? { hostTcpPort: plan.sandbox.hostTcpPort }
        : {}),
      ...(plan.sandbox.provider
        ? { provider: { ...plan.sandbox.provider } }
        : {}),
      ...(plan.sandbox.maxLifetimeMs !== undefined
        ? { maxLifetimeMs: plan.sandbox.maxLifetimeMs }
        : {}),
      ...(plan.sandbox.profile !== undefined
        ? { profile: plan.sandbox.profile }
        : {}),
    };
    const { outcome, value } = await this.#invoke({
      id,
      role: "Coordinator",
      sandbox,
      command: plan.command,
      open,
      use,
      context:
        context === undefined ? undefined : parseExecutionContext(context),
      options,
    });
    return outcome === "ok"
      ? { id, outcome, value: value as T }
      : { id, outcome };
  }

  async runSandboxShell(
    profile: ProfileName,
    allow: readonly HostPort[],
    mounts: readonly DebugMount[],
    id: string = randomUUID(),
    command: TerminalCommand = { argv: ["/bin/sh"], workdir: "/" },
  ): Promise<{ id: string; outcome: Outcome }> {
    const attach = this.#sandbox.attachTerminal?.bind(this.#sandbox);
    if (
      !this.#required ||
      !attach ||
      !this.#profiles.has(profile) ||
      allow.length > 64 ||
      allow.some(({ port }) => port !== 80 && port !== 443) ||
      mounts.length > 16 ||
      mounts.some((mount) => !isDebugMount(mount))
    )
      throw new Error("Invalid audited sandbox shell plan");
    const { outcome } = await this.#invoke({
      id,
      role: "Verification",
      sandbox: {
        profile,
        debugMounts: mounts.map((mount) => ({ ...mount })),
        maxLifetimeMs: DEBUG_SHELL_LIFETIME_MS,
      },
      context: parseExecutionContext({
        executionId: id,
        attributes: { purpose: "sandbox-shell" },
      }),
      options: undefined,
      debugEgress: allow,
      attach,
      use: (terminal: ConciergeTerminal) => terminal.attach(command),
    });
    return { id, outcome };
  }

  async runConcierge<T>(
    plan: ConciergePlan,
    id: string,
    use: (terminal: ConciergeTerminal) => Promise<T>,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions & { signal?: AbortSignal },
  ): Promise<{
    id: string;
    outcome: Outcome;
    value?: T;
    code?: RunFailureCode | InteractiveFailure;
  }> {
    const attach = this.#sandbox.attachTerminal?.bind(this.#sandbox);
    const {
      profile,
      interactive,
      tools,
      maxLifetimeMs,
      provider: requestedProvider,
    } = plan.sandbox;
    const provider = requestedProvider && { ...requestedProvider };
    if (
      interactive &&
      "secretFile" in interactive &&
      (interactive.secretFile !== true ||
        "stateVolume" in interactive ||
        ("eventsDir" in interactive &&
          typeof interactive.eventsDir !== "string") ||
        interactive.vsock?.port !== 5000 ||
        plan.sandbox.claude !== true ||
        this.#claude?.auth !== "external" ||
        provider !== undefined)
    )
      throw new Error(
        "Secret-file Concierge requires external Claude auth and its dedicated interactive sandbox",
      );
    if (
      !this.#required ||
      !attach ||
      profile !== "concierge" ||
      !interactive ||
      !("vsock" in interactive) ||
      !interactive.vsock ||
      ("eventsDir" in interactive && interactive.secretFile !== true) ||
      (maxLifetimeMs !== undefined &&
        (!Number.isSafeInteger(maxLifetimeMs) ||
          maxLifetimeMs < 1 ||
          maxLifetimeMs > INTERACTIVE_MAX_LIFETIME_MS)) ||
      (this.#claude?.auth === "external" && plan.sandbox.claude
        ? provider !== undefined
        : provider?.host !== "api.anthropic.com" ||
          (provider.port ?? 443) !== 443) ||
      options?.hostServices?.length ||
      Object.keys(plan.sandbox).some(
        (key) =>
          ![
            "tools",
            "provider",
            "profile",
            "maxLifetimeMs",
            "interactive",
            "claude",
          ].includes(key),
      )
    )
      throw new Error(
        "Concierge requires an audited interactive sandbox with the Anthropic API provider",
      );
    options?.signal?.throwIfAborted();
    const volume =
      "stateVolume" in interactive ? interactive.stateVolume : undefined;
    const pendingCleanup = volume && this.#conciergeCleanup.get(volume);
    if (
      volume !== undefined &&
      ((pendingCleanup &&
        !(await (pendingCleanup.recovery ??= this.#recoverConciergeCleanup(
          volume,
          pendingCleanup,
        ).finally(() => {
          delete pendingCleanup.recovery;
        })))) ||
        pendingCleanup === null)
    ) {
      const audit = this.#required.audit;
      const code =
        this.#conciergeCleanup.get(volume) === null
          ? "concierge-cleanup-required"
          : "cleanup-failed";
      try {
        for (const event of [
          { kind: "invocation.started" },
          { kind: "operation.requested", operation: "sandbox.create" },
          {
            kind: "operation.denied",
            operation: "sandbox.create",
            outcome: "denied",
          },
          { kind: "invocation.finished", outcome: "denied" },
        ] as const) {
          if (!audit.isV5Writable) throw new HostAuditError(id);
          await audit.append({ ...event, invocationId: id, role: "Concierge" });
        }
        if (!audit.isV5Writable) throw new HostAuditError(id);
      } catch {
        throw new HostAuditError(id);
      }
      return { id, outcome: "failed", code };
    }
    options?.signal?.throwIfAborted();
    const sandbox: SandboxSpec = {
      profile,
      ...(provider ? { provider } : {}),
      ...(plan.sandbox.claude ? { claude: true } : {}),
      interactive: Object.freeze({
        vsock: Object.freeze({ ...interactive.vsock }),
        snapshotDir: interactive.snapshotDir,
        ...(interactive.secretFile === true
          ? {
              secretFile: true as const,
              ...("eventsDir" in interactive && {
                eventsDir: interactive.eventsDir,
              }),
            }
          : { stateVolume: interactive.stateVolume }),
      }),
      ...(tools ? { tools: tools.map((tool) => ({ ...tool })) } : {}),
      maxLifetimeMs: maxLifetimeMs ?? DEFAULT_CONCIERGE_LIFETIME_MS,
    };
    const { outcome, value, code, interactiveFailure } = await this.#invoke({
      id,
      role: "Concierge",
      sandbox,
      attach,
      use,
      context:
        context === undefined ? undefined : parseExecutionContext(context),
      options,
      ...(options?.signal && { interactiveSignal: options.signal }),
    });
    const failure = interactiveFailure ?? code;
    return outcome === "ok"
      ? { id, outcome, value: value as T }
      : { id, outcome, ...(failure ? { code: failure } : {}) };
  }

  async #recoverConciergeCleanup(volume: string, pending: ConciergeCleanup) {
    const { invocationId, handle } = pending;
    const audit = this.#required!.audit;
    const ensureAudit = () => {
      if (!audit.isV5Writable) throw new HostAuditError(invocationId);
    };
    const append = async (event: Pick<AuditInput, "kind" | "outcome">) => {
      ensureAudit();
      try {
        await audit.append({
          ...event,
          invocationId,
          role: "Concierge",
          operation: "sandbox.destroy",
        });
      } catch {
        throw new HostAuditError(invocationId);
      }
      ensureAudit();
    };
    await append({ kind: "operation.requested" });
    await append({ kind: "operation.allowed" });
    let removed = false;
    try {
      await this.#sandbox.destroy(handle);
      removed = true;
    } catch {
      // The fixed cleanup status leaves the original handle available for another retry.
    }
    await append({
      kind: "operation.finished",
      outcome: removed ? "ok" : "failed",
    });
    if (!removed) return false;
    let released = true;
    for (const lease of pending.leases) {
      try {
        lease.finish();
      } catch {
        released = false;
      }
    }
    if (released) this.#conciergeCleanup.delete(volume);
    else this.#conciergeCleanup.set(volume, null);
    return released;
  }

  async runVolumeShell(name: string) {
    const attach = this.#sandbox.attachTerminal?.bind(this.#sandbox);
    const mounts = this.#claude?.mounts;
    if (!this.#required || !attach || !mounts || !Object.hasOwn(mounts, name))
      throw new ConfigError(
        "mounts",
        "The selected mount is unavailable.",
        "Select a declared mount and retry from an operator terminal.",
      );
    const mount = mounts[name]!;
    const id = randomUUID();
    const { outcome, code, value } = await this.#invoke({
      id,
      role: "Concierge",
      sandbox: {
        profile: "concierge",
        interactive: { volumeShell: true },
        maxLifetimeMs: 30 * 60 * 1000,
      },
      attach,
      use: (terminal: ConciergeTerminal) =>
        terminal.attach({
          argv: [
            "/bin/sh",
            "-ec",
            'umask 077; home=$(mktemp -d); cd "$1"; shift; exec env -i PATH=/usr/bin:/bin HOME="$home" TERM=xterm-256color "$@" /bin/sh -i',
            "volume-shell",
            mount.path,
            ...(mount.env ? [`${mount.env}=${mount.path}`] : []),
          ],
          workdir: "/",
        }),
      context: undefined,
      options: undefined,
      shellMount: name,
    });
    return {
      id,
      outcome,
      ...(code ? { code } : {}),
      ...(value ? { terminal: value as { exitCode: number | null } } : {}),
    };
  }

  async prepareConciergeVolume(name: string): Promise<{ reused: boolean }> {
    return this.#conciergeVolume(name, "volume.create", async () => {
      const reused = (await this.#sandbox.createVolume!(name))?.reused;
      if (typeof reused !== "boolean")
        throw new SandboxRuntimeError("backend-failure");
      return { reused };
    });
  }

  async removeConciergeVolume(name: string): Promise<void> {
    await this.#conciergeVolume(name, "volume.remove", () =>
      this.#sandbox.removeVolume!(name),
    );
  }

  async #conciergeVolume<T extends { reused: boolean } | void>(
    volumeName: string,
    operation: "volume.create" | "volume.remove",
    effect: () => Promise<T>,
  ): Promise<T> {
    if (!isConciergeVolumeName(volumeName))
      throw new SandboxRuntimeError("invalid-input");
    const audit = this.#required?.audit;
    if (
      !audit ||
      (operation === "volume.create"
        ? !this.#sandbox.createVolume
        : !this.#sandbox.removeVolume)
    )
      throw new SandboxRuntimeError("unsupported");
    return auditConciergeVolume(audit, { volumeName }, operation, effect);
  }

  #readOnly(
    role:
      "Reviewer" | "Planner" | "Investigator" | "Coordinator" | "Verification",
    plan: ReviewerPlan | VerificationPlan,
    id?: string,
    context?: ExecutionContext,
    options?: TrustedHostRunOptions,
  ): Promise<VerificationRun> {
    // Verification never copies egress or tools, even from a non-enumerable
    // property that the key check in runVerification cannot see.
    if (
      "repository" in plan.sandbox &&
      role !== "Verification" &&
      role !== "Reviewer" &&
      role !== "Planner"
    )
      throw new Error(
        "Only Worker, Reviewer, Planner or Verification may use a repository",
      );
    if ("environment" in plan.sandbox && role !== "Verification")
      throw new Error("Only Worker or Verification may use an environment");
    const wide: ReviewerPlan["sandbox"] =
      role === "Verification" ? {} : (plan.sandbox as ReviewerPlan["sandbox"]);
    const repository = plan.sandbox.repository;
    const environment =
      role === "Verification"
        ? (plan.sandbox as VerificationPlan["sandbox"]).environment
        : undefined;
    const sandbox: ReviewerPlan["sandbox"] &
      Pick<SandboxSpec, "repository" | "environment"> = {
      ...(environment ? { environment } : {}),
      ...(plan.sandbox.readOnlyFiles
        ? {
            readOnlyFiles: plan.sandbox.readOnlyFiles.map((file) => ({
              path: file.path,
              bytes: Buffer.isBuffer(file.bytes)
                ? Buffer.from(file.bytes)
                : new Uint8Array(file.bytes),
            })),
          }
        : {}),
      ...(plan.sandbox.maxLifetimeMs !== undefined
        ? { maxLifetimeMs: plan.sandbox.maxLifetimeMs }
        : {}),
      ...(wide.tools ? { tools: wide.tools.map((tool) => ({ ...tool })) } : {}),
      ...(wide.provider ? { provider: { ...wide.provider } } : {}),
      ...(wide.claude && role !== "Coordinator" ? { claude: true } : {}),
      ...(wide.hostTcpPort !== undefined
        ? { hostTcpPort: wide.hostTcpPort }
        : {}),
      ...(plan.sandbox.profile !== undefined
        ? { profile: plan.sandbox.profile }
        : {}),
      ...(repository !== undefined
        ? {
            repository: {
              gitDir: repository.gitDir,
              tree: repository.tree,
              ...(repository.baseTree !== undefined && {
                baseTree: repository.baseTree,
              }),
            },
          }
        : {}),
    };
    return this.#run(
      role,
      {
        sandbox,
        command: { ...plan.command, argv: [...plan.command.argv] },
        collectPaths: [],
        ...(role === "Verification" &&
        (plan as VerificationPlan).captureFailureTail === true
          ? { captureFailureTail: true }
          : {}),
        ...(role === "Verification" &&
        (plan as VerificationPlan).captureCheckResult
          ? { captureCheckResult: true }
          : {}),
      },
      id,
      context,
      options,
    );
  }

  async #run(
    role:
      | "Worker"
      | "Reviewer"
      | "Planner"
      | "Investigator"
      | "Coordinator"
      | "Verification",
    plan: WorkerPlan &
      Pick<VerificationPlan, "captureFailureTail" | "captureCheckResult">,
    id: string | undefined,
    context: ExecutionContext | undefined,
    options: TrustedHostRunOptions | undefined,
  ): Promise<WorkerRun & VerificationRun> {
    if (
      plan.sandbox.repository !== undefined &&
      role !== "Worker" &&
      role !== "Verification" &&
      role !== "Reviewer" &&
      role !== "Planner"
    )
      throw new Error(
        "Only Worker, Reviewer, Planner or Verification may use a repository",
      );
    const baseTree = plan.sandbox.repository?.baseTree;
    if (
      baseTree !== undefined &&
      (role !== "Reviewer" ||
        typeof baseTree !== "string" ||
        !isAbsolute(baseTree))
    )
      throw new Error(
        "A base tree requires a Reviewer repository and an absolute path",
      );
    if (
      role !== "Worker" &&
      (plan.collectTree !== undefined || plan.collectPaths.length > 0)
    )
      throw new Error("Only Worker may collect workspace changes");
    if (
      plan.collectTree !== undefined &&
      (plan.collectTree !== true || plan.collectPaths.length > 0)
    )
      throw new Error("collectTree excludes collectPaths");
    if (
      plan.commitMessageFileOnly !== undefined &&
      (plan.commitMessageFileOnly !== true || !plan.collectTree)
    )
      throw new Error("A commit message file requires tree collection");
    if (plan.sandbox.environment !== undefined) {
      if (
        !plan.sandbox.repository ||
        (role !== "Worker" && role !== "Verification")
      )
        throw new Error("Environment requires a task repository");
      this.requireTaskEnvironmentAudit(
        id ?? context?.executionId ?? randomUUID(),
      );
    }
    const validated =
      context === undefined ? undefined : parseExecutionContext(context);
    const invocationId = id ?? validated?.executionId ?? randomUUID();
    if (options?.decisionClarification)
      this.requireTaskEnvironmentAudit(invocationId);
    const secretRun =
      options?.secretFile || plan.command.claudeSecretVariable !== undefined;
    const research =
      role === "Investigator" ||
      options?.plannerQuestion ||
      options?.decisionClarification ||
      (secretRun && options?.secretResearch !== true)
        ? undefined
        : options?.research;
    const researchActor = role === "Worker" ? "Executor" : role;
    let researchEndpoint: Invoke["researchEndpoint"];
    let command = plan.command;
    let incompatibleResearchSession = false;
    let run;
    try {
      if (research) {
        const researchArgv = command.researchArgv;
        if (
          (researchActor !== "Planner" &&
            researchActor !== "Executor" &&
            researchActor !== "Reviewer") ||
          !researchArgv ||
          Boolean(command.secretFileProbe) !==
            Boolean(research.screenProbeRequest) ||
          (command.secretFileProbe &&
            (!options?.secretFile || options.secretTest !== "running")) ||
          (plan.sandbox.claude && !this.#claude)
        )
          throw new Error("Research is unavailable for this invocation");
        this.requireTaskEnvironmentAudit(invocationId);
        const caller = {
          executionId:
            ((role === "Planner" ||
              (role === "Reviewer" && options?.reviewerAnswerSession)) &&
              validated?.retryOfExecutionId) ||
            invocationId,
          actor: researchActor,
        } as const;
        researchEndpoint = await this.#openResearchEndpoint(
          (question, signal, callerDeadline) =>
            research.research(
              {
                caller,
                question,
                ...(callerDeadline !== undefined && { callerDeadline }),
              },
              signal,
              options?.secretFile?.snapshotForResearch,
            ),
          research.screenProbeRequest,
        );
        const { workSession, ...researchCommand } = command;
        incompatibleResearchSession =
          workSession !== undefined && command.researchWorkSession !== true;
        command = {
          ...researchCommand,
          argv: researchArgv,
          ...(!incompatibleResearchSession && workSession && { workSession }),
        };
      }
      run = await this.#invoke({
        id: invocationId,
        role,
        sandbox: plan.sandbox,
        command,
        plan: {
          collectPaths: [...plan.collectPaths],
          ...(plan.collectTree ? { collectTree: plan.collectTree } : {}),
          ...(plan.commitMessageFileOnly
            ? { commitMessageFileOnly: true }
            : {}),
          ...(role === "Verification" && plan.captureFailureTail
            ? { captureFailureTail: true }
            : {}),
          ...(role === "Verification" && plan.captureCheckResult
            ? { captureCheckResult: true }
            : {}),
        },
        context: validated,
        options,
        ...(researchEndpoint && { researchEndpoint }),
      });
    } finally {
      try {
        await researchEndpoint?.close();
      } finally {
        if (options?.secretFile) {
          options.secretFile.clearScreen();
          await options.secretFile.close();
        }
      }
    }
    const {
      outcome,
      artifacts,
      response,
      code,
      collectionFailed,
      actorFailure,
      networkTransient,
      claudeMetrics,
      infrastructureFailure,
      runtimeCode,
      failureTail,
      cleanupFailedSandboxId,
      checkResult,
      workSession,
      workSessionBlocked,
      workSessionDiscard,
    } = run;
    return {
      id: invocationId,
      outcome,
      ...(code ? { code } : {}),
      ...(collectionFailed ? { collectionFailed } : {}),
      ...(actorFailure ? { failure: actorFailure } : {}),
      ...(networkTransient && { networkTransient }),
      ...(claudeMetrics ? { claudeMetrics } : {}),
      ...(outcome === "ok" && artifacts ? { artifacts } : {}),
      ...(response &&
      (outcome === "ok" ||
        (outcome === "timed-out" &&
          role === "Verification" &&
          verificationStepCount(plan.command.argv) > 0))
        ? { response }
        : {}),
      ...(infrastructureFailure ? { infrastructureFailure } : {}),
      ...(runtimeCode ? { runtimeCode } : {}),
      ...(failureTail &&
      (outcome === "ok" || outcome === "timed-out" || infrastructureFailure)
        ? { failureTail }
        : {}),
      ...(cleanupFailedSandboxId ? { cleanupFailedSandboxId } : {}),
      ...(checkResult && { checkResult }),
      ...(workSession && { workSession }),
      ...(workSessionBlocked && { workSessionBlocked }),
      ...(incompatibleResearchSession
        ? { workSessionDiscard: "research-argv-incompatible" }
        : workSessionDiscard && { workSessionDiscard }),
    };
  }

  async #invoke(input: Invoke): Promise<{
    outcome: Outcome;
    workSession?: Uint8Array;
    workSessionBlocked?: true;
    workSessionDiscard?: WorkSessionDiscard;
    code?: RunFailureCode;
    interactiveFailure?: InteractiveFailure;
    artifacts?: CollectedArtifacts;
    collectionFailed?: true;
    actorFailure?: ActorFailure;
    networkTransient?: NetworkTransient;
    claudeMetrics?: ClaudeActorMetrics;
    response?: Uint8Array;
    infrastructureFailure?: VerificationRun["infrastructureFailure"];
    runtimeCode?: string;
    failureTail?: Uint8Array;
    cleanupFailedSandboxId?: string;
    value?: unknown;
    checkResult?: ExecResult;
  }> {
    const { id, role, options } = input;
    if ("command" in input && input.command.workSession) {
      if (
        role !== "Worker" &&
        role !== "Planner" &&
        !(
          role === "Reviewer" &&
          options?.taskExecution &&
          options.reviewerAnswerSession
        )
      )
        throw new Error("WorkSession is unavailable for this role");
      this.requireTaskEnvironmentAudit(id);
    }
    const preparation = input.researchPreparation;
    let research = input.research;
    let discardResearcher: ResearchStandbyDiscardReason | undefined;
    let researchDispatchError: { error: unknown } | undefined;
    const required = this.#required;
    const audit = required?.audit;
    if (this.#disabled)
      requireAudited(input.sandbox, { audit: { mode: "disabled" } });
    const sandbox = { ...input.sandbox } as {
      -readonly [K in keyof SandboxSpec]: SandboxSpec[K];
    };
    if ("debugMounts" in sandbox && input.debugEgress === undefined)
      throw new Error("Debug mounts require the operator sandbox shell");
    if ("verification" in sandbox)
      throw new Error(
        "Verification sandboxes are assigned by the trusted host",
      );
    if ("reviewerRepository" in sandbox)
      throw new Error("Reviewer repositories are assigned by the trusted host");
    if ("taskExecution" in sandbox)
      throw new Error(
        "Task execution sandboxes are assigned by the trusted host",
      );
    if ("researcher" in sandbox || "researcherDeadline" in sandbox)
      throw new Error("Researcher sandboxes are assigned by the trusted host");
    if ("researchMcpConfig" in sandbox)
      throw new Error(
        "Research MCP configuration is assigned by the trusted host",
      );
    if (input.researchEndpoint) {
      const url = input.researchEndpoint.url;
      sandbox.researchMcpConfig = sandbox.claude
        ? JSON.stringify({ mcpServers: { research: { type: "http", url } } })
        : url;
    }
    if (role === "Verification" && "plan" in input) sandbox.verification = true;
    if ((role === "Reviewer" || role === "Planner") && sandbox.repository)
      sandbox.reviewerRepository = true;
    if (role === "Researcher") {
      sandbox.researcher = true;
      if (input.researchDeadline !== undefined)
        sandbox.researcherDeadline = input.researchDeadline;
    }
    // The Task flow bounds its Worker and Reviewer commands by the approved
    // Task budget; other roles and runs keep the adapter's model-role ceilings.
    if (
      options?.taskExecution === true &&
      (role === "Worker" || role === "Reviewer") &&
      "plan" in input
    )
      sandbox.taskExecution = true;
    if (
      "mounts" in sandbox ||
      "claudeManagedSettings" in sandbox ||
      "claudeManagedSettingsDigest" in sandbox ||
      "claudeSecretSocket" in sandbox ||
      "secretFileWorkSession" in sandbox
    )
      throw new Error("Mounts are assigned by the trusted host");

    const conciergeVolume =
      role === "Concierge" &&
      sandbox.interactive &&
      "stateVolume" in sandbox.interactive
        ? sandbox.interactive.stateVolume
        : undefined;
    const claude =
      sandbox.claude && role !== "Verification" && role !== "Coordinator"
        ? this.#claude
        : undefined;
    const siwcWorker =
      role === "Worker" &&
      !sandbox.claude &&
      sameProvider(sandbox.provider, codexProvider(siwcCodexEndpoint));
    const egressActor = role === "Worker" ? "Executor" : role;
    // The Investigator shares the Planner's read-only Claude tool policy.
    const actor =
      role === "Investigator" ? "Planner" : (egressActor as ClaudeActor);
    const shellMount = input.shellMount;
    const mounted = Object.entries(this.#claude?.mounts ?? {})
      .filter(([name, mount]) =>
        shellMount
          ? name === shellMount
          : role !== "Verification" &&
            role !== "Investigator" &&
            mount.actors.includes(actor),
      )
      .map(([name, mount]) => ({
        name,
        ...mount,
        mode: shellMount ? ("rw" as const) : (mount.mode ?? "ro"),
      }));
    if (
      role === "Planner" &&
      options?.plannerQuestion &&
      mounted.some(({ mode }) => mode === "rw")
    )
      throw new ConfigError(
        "mounts",
        "An Executor question requires a read-only Planner.",
        "Use the Operator question hand-off or configure the Planner mount as read-only.",
      );
    if (mounted.length && !shellMount && !claude)
      throw new ConfigError(
        `mounts.${mounted[0]!.name}.actors`,
        "The actor's adapter cannot enforce mount restrictions.",
        "Remove the actor from the mount or select the Claude adapter, then retry.",
      );
    const configuredAuth = claude?.auth ?? "api-key";
    const secretFile = options?.secretFile;
    const conciergeSecret =
      role === "Concierge" &&
      sandbox.interactive !== undefined &&
      "secretFile" in sandbox.interactive &&
      sandbox.interactive.secretFile === true;
    const secretVariable = conciergeSecret
      ? secretFile?.variable
      : "command" in input
        ? input.command.claudeSecretVariable
        : undefined;
    const secretProbe = "command" in input && input.command.secretFileProbe;
    if (role === "Investigator") {
      const grants = Object.entries(this.#claude?.secretEnv ?? {}).filter(
        ([, grant]) => grant.actors.includes("Investigator"),
      );
      if (
        (grants.length || secretFile || secretVariable !== undefined) &&
        (configuredAuth !== "external" ||
          grants.length !== 1 ||
          !secretFile ||
          grants[0]?.[0] !== secretVariable ||
          secretFile.variable !== secretVariable)
      )
        throw new Error("Invalid audited secret-file Investigator run");
    }
    if (role === "Concierge") {
      const grants = Object.entries(claude?.secretEnv ?? {}).filter(
        ([, grant]) => grant.actors.includes("Concierge"),
      );
      if (
        (conciergeSecret ||
          grants.length > 0 ||
          secretFile ||
          options?.secretTest) &&
        (!conciergeSecret ||
          configuredAuth !== "external" ||
          !secretFile ||
          grants.length !== 1 ||
          grants[0]?.[0] !== secretFile.variable ||
          Object.keys(claude?.mounts ?? {}).length !== 1 ||
          mounted.length !== 1 ||
          mounted[0]?.mode !== "rw" ||
          mounted[0].actors.length !== 1 ||
          mounted[0].env !== undefined ||
          !mountPath.test(mounted[0].path) ||
          !claude?.beginConciergeMount ||
          sandbox.provider !== undefined ||
          (options?.secretResearch === true && grants[0][1].research !== true))
      )
        throw new Error("Invalid audited secret-file Concierge run");
    }
    if (
      (secretFile ||
        secretVariable !== undefined ||
        secretProbe ||
        options?.secretTest) &&
      (secretProbe
        ? options?.secretTest !== "running" || role !== "Worker" || !secretFile
        : conciergeSecret && options?.secretTest === "running"
          ? // The Concierge self-test runs on a throwaway volume to create the pass.
            !secretFile
          : options?.secretTest !== "passed")
    )
      throw new ConfigError(
        "secretEnv",
        "A current secret self-test pass is required for delivery.",
        "Run agent-bootstrap secrets test for the granted variable with the same target.",
      );
    const auth =
      configuredAuth === "external" && secretFile && secretVariable
        ? "secret-file"
        : configuredAuth;
    if (
      (auth === "secret-file" || secretFile || secretVariable !== undefined) &&
      (auth !== "secret-file" ||
        !secretFile ||
        secretFile.variable !== secretVariable ||
        !audit ||
        sandbox.provider ||
        (conciergeSecret
          ? !("attach" in input) || sandbox.profile !== "concierge"
          : (role !== "Worker" &&
              role !== "Reviewer" &&
              role !== "Planner" &&
              role !== "Investigator" &&
              role !== "Researcher") ||
            !("plan" in input) ||
            (sandbox.profile !== undefined && sandbox.profile !== "base") ||
            mounted.length > 0) ||
        options?.hostServices?.length ||
        input.debugEgress)
    )
      throw new Error("Invalid audited secret-file run");
    const requestedCommand = "command" in input ? input.command : undefined;
    const session = requestedCommand?.workSession;
    if (
      session &&
      (sandbox.interactive ||
        sandbox.debugMounts ||
        mounted.length ||
        requestedCommand?.input !== undefined ||
        (secretProbe && session.restore !== undefined))
    )
      throw new Error("WorkSession is unavailable for this invocation");
    if (claude && auth === "external" && sandbox.provider)
      throw new Error("External mode requires plain audited egress");
    const configuredEgress =
      role === "Verification"
        ? []
        : (this.#claude?.egress?.[
            shellMount ? "shell" : (egressActor as EgressActor)
          ] ?? []);
    if (
      auth === "secret-file" &&
      !SECRET_FILE_PLAIN_EGRESS.allowAdditional &&
      configuredEgress.length
    )
      throw new Error("Secret-file runs cannot use added egress");
    const addedHosts =
      role === "Researcher"
        ? []
        : configuredEgress.map((endpoint) => endpoint.slice(0, -4));
    const plainHosts = [
      ...new Set([
        ...(claude && auth === "secret-file"
          ? SECRET_FILE_PLAIN_EGRESS.hosts
          : claude && auth === "external"
            ? ["api.anthropic.com"]
            : []),
        ...addedHosts,
      ]),
    ];
    const mountAudit = mounted.map(({ name, mode, path }) => ({
      name,
      mode,
      path,
    }));
    const mountConfigDir = mounted.find(
      ({ env }) => env === "CLAUDE_CONFIG_DIR",
    )?.path;
    if (this.#disabled)
      requireAudited(sandbox, { audit: { mode: "disabled" } });
    if (role !== "Concierge" && sandbox.interactive !== undefined)
      throw new Error("Only Concierge may use an interactive sandbox");
    if ("egressGateway" in sandbox || "expectedNetRuleDigest" in sandbox)
      throw new Error("Gateway bindings are assigned by the trusted host");
    if ("hostTcpPort" in sandbox)
      throw new Error("Direct hostTcpPort is unsupported");
    if (!required && !this.#disabled && sandbox.provider !== undefined)
      throw new Error("Provider egress requires a configured audit mode");

    if (
      sandbox.provider &&
      !permitsProviderHeader(sandbox.provider, this.#gatewayHosts)
    )
      throw new Error(
        "Authorization substitution requires an operator gateway host",
      );

    const context =
      input.context === undefined
        ? audit || this.#observers.length
          ? parseExecutionContext({ executionId: id })
          : undefined
        : input.context;
    if (context && context.executionId !== id)
      throw new Error("Execution context ID must match invocation ID");

    if (sandbox.provider)
      sandbox.provider = Object.freeze({ ...sandbox.provider });
    let command =
      "command" in input
        ? {
            ...input.command,
            ...(secretFile &&
              session?.restore && {
                workSession: {
                  ...session,
                  restore: new Uint8Array(session.restore),
                },
              }),
            argv: [
              ...claudeMountArgv(
                input.command.argv,
                mountConfigDir,
                mounted.length > 0,
              ),
            ],
          }
        : undefined;
    const profile =
      input.debugEgress !== undefined
        ? sandbox.profile!
        : this.#profileFor(role, sandbox.profile);
    const image = this.#profiles.imageDigest(profile);
    const provider = sandbox.provider;
    const hostServices = input.researchEndpoint
      ? [...(options?.hostServices ?? []), input.researchEndpoint.service]
      : role === "Concierge"
        ? undefined
        : options?.hostServices;
    if (hostServices?.length && (!audit || role === "Verification"))
      throw new Error(
        "Host services require an audited gateway and an egress-capable role",
      );
    const providerBinding = provider
      ? { hostname: provider.host, port: provider.port ?? 443 }
      : undefined;
    const policy =
      role === "Researcher"
        ? new EgressPolicy({
            publicHttps: true,
            allow: providerBinding
              ? [providerBinding]
              : [{ hostname: "api.anthropic.com", port: 443 }],
            ...(providerBinding ? { providerBinding } : {}),
          })
        : audit &&
            (input.debugEgress ||
              providerBinding ||
              hostServices?.length ||
              plainHosts.length)
          ? new EgressPolicy({
              allow: [
                ...(input.debugEgress ?? []),
                ...(providerBinding ? [providerBinding] : []),
                ...(role === "Concierge" && !shellMount && auth === "api-key"
                  ? CONCIERGE_EXTRA_EGRESS
                  : []),
                ...plainHosts.map((hostname) => ({
                  hostname,
                  port:
                    auth === "secret-file"
                      ? SECRET_FILE_PLAIN_EGRESS.port
                      : 443,
                })),
              ],
              ...(providerBinding ? { providerBinding } : {}),
              ...(hostServices ? { hostServices } : {}),
            })
          : undefined;
    const policyDigest = policy && gatewayPolicyDigest(policy);
    const sandboxId = audit ? `bootstrap-${randomUUID()}` : undefined;

    let handle: SandboxHandle | undefined;
    let sandboxDestroyed = false;
    let gateway: HostGateway | undefined;
    let gatewayClosed = false;
    let executionStarted = false;
    let executionFinished = false;
    let auditFailed = false;
    let secretLeak: SecretLeakSink | undefined;
    let workSessionBlocked: true | undefined;
    let secretLeakAudit: Promise<void> | undefined;
    let conciergeSecretBytes: Buffer | undefined;
    let matchesConciergeSecret:
      ReturnType<typeof createKnownSecretScreen> | undefined;
    let conciergeLease: ConciergeMountLease | undefined;
    let deliveryArmed = false;
    let deliveryDeadline: ReturnType<typeof setTimeout> | undefined;
    const startedAt = performance.now();
    const traceparent = context?.traceContext?.traceparent.split("-");
    const traceFields = {
      ...(context?.correlationId
        ? { correlationId: context.correlationId }
        : {}),
      ...(traceparent?.[1] ? { traceId: traceparent[1] } : {}),
    };
    const emit = <K extends RuntimeEventType>(
      eventType: K,
      payload: RuntimeEventPayloads[K],
      operationId?: string,
      occurredAt?: string,
    ) => {
      if (!this.#observers.length) return;
      const timestamp = new Date().toISOString();
      const attributedId =
        handle?.id ?? (eventType === "sandbox.created" ? sandboxId : undefined);
      const event = {
        eventId: randomUUID(),
        eventType,
        schemaVersion: 1,
        occurredAt: occurredAt ?? timestamp,
        recordedAt: timestamp,
        source: this.#source.next(),
        executionId: id,
        ...(attributedId ? { sandboxId: attributedId } : {}),
        ...(operationId ? { operationId } : {}),
        ...traceFields,
        payload,
      } as RuntimeEvent;
      this.#notify((observer) => observer.observe(structuredClone(event)));
    };

    const auditUnavailable = () =>
      auditFailed ||
      (gateway !== undefined && gateway.quarantined !== false && !secretLeak) ||
      (audit !== undefined && audit.isV5Writable !== true);
    const ensureAudit = () => {
      if (auditUnavailable()) throw new HostAuditError(id);
    };
    const write = async (action: () => void | Promise<void>) => {
      ensureAudit();
      try {
        await action();
      } catch {
        auditFailed = true;
        throw new HostAuditError(id);
      }
      ensureAudit();
    };
    const append = (event: Omit<AuditInput, "invocationId" | "role">) =>
      this.#disabled
        ? Promise.resolve()
        : write(() => this.#audit.append({ ...event, invocationId: id, role }));
    const matchesSecret = (data: string | Uint8Array) =>
      matchesConciergeSecret?.(data) ?? secretFile?.matches(data) ?? false;
    const refuseSecret = async (sink: SecretLeakSink) => {
      if (secretFile && !secretLeakAudit) {
        secretLeak = sink;
        secretLeakAudit = append({
          kind: "operation.requested",
          operation: "sandbox.exec",
          detail: {
            event: "secret-leak-suspected",
            variable: secretFile.variable,
            sink,
          },
        });
      }
      await secretLeakAudit;
      throw new ClaudeRunError("credential-leak");
    };
    const screen = async (
      sink: SecretLeakSink,
      ...data: (string | Uint8Array)[]
    ) => {
      if (data.some(matchesSecret)) await refuseSecret(sink);
    };
    const screenSecretSession = async (bytes: Uint8Array) => {
      if (!secretFile) return;
      try {
        if (secretFile.matchesExact(bytes) || secretFile.matches(bytes))
          throw new ClaudeRunError("credential-leak");
        await builtInCredentialScanner(bytes);
        if (claude?.scan && claude.scan !== builtInCredentialScanner)
          await claude.scan(new Uint8Array(bytes));
      } catch {
        workSessionBlocked = true;
        bytes.fill(0);
        await refuseSecret("work-session");
      }
    };
    const screenResearch = (...sources: readonly string[]) =>
      screenResearchText(
        claude?.scan ?? builtInCredentialScanner,
        (text) =>
          (typeof text === "string" &&
            claude?.researcher?.matchesCredential?.(text) === true) ||
          secretFile?.matches(text) === true ||
          research?.screenSecrets?.some((secret) =>
            matchesResearchCredential(text, secret),
          ) === true,
        ...sources,
      );
    const screenError = (error: unknown) =>
      screen(
        "journal-error",
        error instanceof Error
          ? error.message
          : typeof error === "string"
            ? error
            : "",
      );
    let deliveryClosing: Promise<void> | undefined;
    const closeDelivery = () =>
      (deliveryClosing ??= (async () => {
        clearTimeout(deliveryDeadline);
        if (!secretFile) return;
        try {
          await secretFile.close();
        } catch {
          throw new HostAuditError(id);
        }
        if (secretFile.auditFailed) throw new HostAuditError(id);
      })());
    const armDelivery = (onDeadline?: (error?: unknown) => void) => {
      if (!secretFile) return;
      secretFile.authorize({
        beforeSend: () =>
          append({
            kind: "operation.requested",
            operation: "sandbox.exec",
            detail: { event: "secret.served", variable: secretFile.variable },
          }),
        afterSend: (delivery) =>
          append({
            kind: "operation.requested",
            operation: "sandbox.exec",
            detail: {
              event: "secret.delivery",
              variable: secretFile.variable,
              delivery,
            },
          }),
      });
      deliveryArmed = true;
      deliveryDeadline = setTimeout(
        () => {
          void closeDelivery().then(
            () => onDeadline?.(),
            (error: unknown) => onDeadline?.(error),
          );
        },
        conciergeSecret
          ? CONCIERGE_SECRET_DEADLINE_MS
          : SECRET_FILE_DEADLINE_MS,
      );
    };
    const finishConciergeLease = async (unconfirmed: boolean) => {
      const lease = conciergeLease;
      conciergeLease = undefined;
      if (!lease) return;
      try {
        if (unconfirmed) {
          lease.abandon();
          interactiveFailure = "concierge-cleanup-required";
          outcome = "failed";
        } else {
          await lease.finish(
            deliveryArmed
              ? conciergeSecretBytes
                ? [conciergeSecretBytes]
                : []
              : "unarmed",
          );
        }
      } catch (error) {
        report(error);
      }
    };
    const authorize = async (operation: Operation, allowed = true) => {
      const interactive = sandbox.interactive;
      await append({
        kind: "operation.requested",
        operation,
        ...(operation === "sandbox.create"
          ? {
              profile,
              image,
              ...(interactive && "vsock" in interactive
                ? {
                    detail: {
                      socketPath: interactive.vsock.hostPath,
                      vsockPort: interactive.vsock.port,
                      snapshotDir: interactive.snapshotDir,
                      ...("stateVolume" in interactive
                        ? { volumeName: interactive.stateVolume }
                        : {}),
                      ...(mountAudit.length ? { mounts: mountAudit } : {}),
                    },
                  }
                : mountAudit.length
                  ? { detail: { mounts: mountAudit } }
                  : {}),
            }
          : operation === "provider.egress" && plainHosts.length
            ? { detail: { plainHosts } }
            : {}),
      });
      await append(
        allowed
          ? { kind: "operation.allowed", operation }
          : { kind: "operation.denied", operation, outcome: "denied" },
      );
    };
    const finish = (
      operation: Operation,
      outcome: Outcome,
      runtimeCode?: string,
    ) =>
      append({
        kind: "operation.finished",
        operation,
        outcome,
        ...(runtimeCode ? { detail: { code: runtimeCode } } : {}),
      });
    const closeGateway = async () => {
      if (!gateway || gatewayClosed) return;
      gatewayClosed = true;
      try {
        await gateway.close();
      } catch {
        throw new HostAuditError(id);
      }
      ensureAudit();
    };

    let outcome: Outcome = "failed";
    let artifacts: CollectedArtifacts | undefined;
    let collectionFailed: true | undefined;
    let response: Uint8Array | undefined;
    let checkResult: ExecResult | undefined;
    let workSession: Uint8Array | undefined;
    let workSessionDiscard: WorkSessionDiscard | undefined;
    let failureTail: Uint8Array | undefined;
    let actorFailure: ActorFailure | undefined;
    let networkTransient: NetworkTransient | undefined;
    let processEndedAtMs: number | undefined;
    let claudeMetrics: ClaudeActorMetrics | undefined;
    let cleanupFailedSandboxId: string | undefined;
    let value: unknown;
    let failure: { error: unknown } | undefined;
    let createFailed = false;
    let guestReportedNonzeroExit = false;
    let verificationCleanupError: unknown;
    let providerGranted = false;
    let createAuthorized = false;
    let orphanedSandbox = false;
    let code: RunFailureCode | undefined;
    let interactiveFailure: InteractiveFailure | undefined;
    const recordConciergeError = (error: unknown) => {
      if (
        role === "Concierge" &&
        !secretLeak &&
        input.interactiveSignal &&
        !isSandboxCancellation(error, input.interactiveSignal)
      )
        interactiveFailure ??= "concierge-session-failed";
    };
    let leaseNext: string | undefined;
    let reportedVolumeCode: ClaudeFailureCode | undefined;
    const leases: MountLease[] = [];
    const finishLeases = (quarantine: boolean) => {
      const recovery =
        conciergeVolume && this.#conciergeCleanup.get(conciergeVolume);
      for (const lease of leases.splice(0).reverse()) {
        try {
          if (quarantine) {
            if (recovery) recovery.leases.push(lease);
            lease.quarantine();
          } else lease.finish();
        } catch (error) {
          report(error);
        }
      }
    };
    const report = (error: unknown) => {
      reportedVolumeCode = undefined;
      if (error instanceof VolumeError) {
        note(`${error.message}\nnext: ${error.next}`, error);
        reportedVolumeCode = error.code;
      }
      if (error instanceof ConfigError) {
        leaseNext = error.next;
        note(error.message);
      }
      if (code !== "credential-leak")
        code =
          error instanceof ClaudeRunError || error instanceof VolumeError
            ? error.code
            : "config-invalid";
      outcome = "failed";
    };
    const note = (message: string, volumeError?: VolumeError) => {
      try {
        this.#claude?.note(message, volumeError);
      } catch {}
    };
    const screenQuestion = async (dispatch: ResearchDispatch) => {
      const { question, callerExecutionId } = dispatch;
      try {
        await screenResearch(question);
      } catch (error) {
        if (error instanceof ClaudeRunError && error.code === "credential-leak")
          dispatch.onQuestionRefused?.();
        report(error);
        return { error };
      }
      await append({
        kind: "policy.gray-allowed",
        detail: {
          category: "research-disclosure",
          questionDigest: createHash("sha256").update(question).digest("hex"),
          questionBytes: Buffer.byteLength(question),
          callerExecutionId,
        },
      });
    };
    const managedSettings = () => {
      if (!claude) throw new Error("Missing Claude settings");
      const shell =
        mounted.length === 0 &&
        "command" in input &&
        input.command.claudeShell === true;
      return claude.managedSettings(
        actor,
        shell,
        mounted.map(({ path }) => path),
        auth === "secret-file" ? auth : undefined,
        "plan" in input ? input.plan.commitMessageFileOnly : undefined,
        role === "Worker" && "plan" in input && input.plan.collectTree
          ? true
          : undefined,
        input.researchEndpoint?.url,
      );
    };
    let closeManagedSettings: (() => void) | undefined;
    let lifetimeDeadline = Infinity;
    try {
      let managed: string | undefined;
      let settingsDigest: string | undefined;
      if (claude) {
        try {
          const settings = managedSettings();
          managed = typeof settings === "string" ? settings : settings.path;
          if (typeof settings !== "string")
            closeManagedSettings = () => settings.close();
          settingsDigest = createHash("sha256")
            .update(readFileSync(managed))
            .digest("hex");
        } catch (error) {
          report(error);
          failure = { error };
        }
      }
      await append({
        kind: "invocation.started",
        ...(settingsDigest
          ? {
              detail: {
                authMode: auth,
                settingsDigest,
                managedPath: CLAUDE_MANAGED_PATH,
                ...(secretFile &&
                  input.researchEndpoint && { secretResearch: true }),
                ...(mountAudit.length ? { mounts: mountAudit } : {}),
              },
            }
          : {}),
      });
      if (audit && context)
        await write(() => audit.appendExecutionContext(context));
      executionStarted = true;
      if (context)
        emit("execution.started", {
          role,
          profile,
          runtimeKind: "microsandbox",
          context,
        });

      if (secretFile && command?.workSession?.restore) {
        try {
          if (command.workSession.restore.byteLength > WORK_SESSION_MAX_BYTES)
            throw new Error("WorkSession restore exceeds its byte limit");
          await screenSecretSession(command.workSession.restore);
        } catch (error) {
          if (error instanceof HostAuditError) throw error;
          report(error);
          failure = { error };
        }
      }
      if (!failure && research) failure = await screenQuestion(research);

      if (!failure && role === "Investigator") {
        try {
          const files = sandbox.readOnlyFiles ?? [];
          const evidence = files.flatMap(({ path, bytes }) => [path, bytes]);
          if (secretFile && evidence.some(matchesSecret))
            throw new ClaudeRunError("credential-leak");
          const scan = claude?.scan ?? builtInCredentialScanner;
          await scan(...evidence);
        } catch (error) {
          if (error instanceof HostAuditError) throw error;
          report(error);
          failure = { error };
        }
      }

      if (!failure && secretFile && sandbox.repository) {
        try {
          await checkSecretWorkspaceArchive(sandbox.repository.tree);
          if (sandbox.repository.baseTree !== undefined)
            await checkSecretWorkspaceArchive(sandbox.repository.baseTree);
        } catch {
          const error = new ConfigError(
            "secretEnv",
            "The workspace archive is unsafe for a secret grant.",
            "Remove absolute or escaping symlinks from the repository and retry.",
          );
          report(error);
          failure = { error };
        }
      }

      if (!failure && (managed || mounted.length)) {
        if (mounted.length) {
          await authorize("sandbox.create");
          createAuthorized = true;
        }
        try {
          if (managed) sandbox.claudeManagedSettings = managed;
          if (secretFile && settingsDigest) {
            sandbox.claudeSecretSocket = secretFile.hostPath;
            if (session) sandbox.secretFileWorkSession = true;
            sandbox.claudeManagedSettingsDigest = settingsDigest;
          }
          if (conciergeSecret && secretFile) {
            conciergeSecretBytes = secretFile.snapshotForResearch();
            matchesConciergeSecret = createKnownSecretScreen(
              conciergeSecretBytes,
              secretFile.matches,
            );
          }
          if (role === "Researcher" && settingsDigest)
            sandbox.claudeManagedSettingsDigest = settingsDigest;
          const files = sandbox.readOnlyFiles ?? [];
          if (files.length && role !== "Researcher" && role !== "Investigator")
            await claude?.scan?.(
              ...files.flatMap(({ path, bytes }) => [path, bytes]),
            );
          if (conciergeSecret && secretFile) {
            // Refuse before touching any dedicated volume.
            if (
              options?.secretTest === "running" &&
              !this.#throwawayConciergeMount
            )
              throw new ConfigError(
                "secretEnv",
                "A Concierge self-test runs only on its throwaway configuration directory.",
                "Run agent-bootstrap secrets test for the granted variable with the same target.",
              );
            conciergeLease = await claude!.beginConciergeMount!(
              mounted[0]!,
              secretFile.variable,
              ensureAudit,
              performance.now() + 30_000,
            );
            // Without a pass, deliver only into the self-test's throwaway
            // configuration directory, never into a dedicated volume.
            if (
              options?.secretTest === "running" &&
              !isThrowawayConciergeLease(conciergeLease)
            )
              throw new ConfigError(
                "secretEnv",
                "A Concierge self-test runs only on its throwaway configuration directory.",
                "Run agent-bootstrap secrets test for the granted variable with the same target.",
              );
            sandbox.mounts = [
              {
                hostPath: conciergeLease.directory(),
                guestPath: mounted[0]!.path,
                readOnly: false,
              },
            ];
          } else if (mounted.length && actor !== "Researcher") {
            const deadline = performance.now() + 30_000;
            for (const mount of mounted.sort(
              (a, b) =>
                a.volume.localeCompare(b.volume) || a.dir.localeCompare(b.dir),
            )) {
              const lease = await this.#claude?.beginMount?.(
                mount,
                shellMount ? "operator shell" : actor,
                ensureAudit,
                deadline,
              );
              if (!lease) throw new ClaudeRunError("config-invalid");
              leases.push(lease);
            }
          }
        } catch (error) {
          if (error instanceof HostAuditError) throw error;
          report(error);
          failure = { error };
        }
      }

      if (!failure && leases.length) {
        try {
          sandbox.mounts = leases.map((lease, index) => ({
            hostPath: (() => {
              try {
                return lease.directory();
              } catch (error) {
                if (
                  error instanceof HostAuditError ||
                  error instanceof ConfigError ||
                  error instanceof VolumeError
                )
                  throw error;
                throw new ConfigError(
                  `mounts.${mounted[index]!.name}.dir`,
                  "The volume root and mount directory must be user-owned directories with mode 0700.",
                  "Check the attached volume root and directory permissions on the host, then retry.",
                );
              }
            })(),
            guestPath: mounted[index]!.path,
            readOnly: mounted[index]!.mode === "ro",
          }));
        } catch (error) {
          if (error instanceof HostAuditError) throw error;
          report(error);
          failure = { error };
        }
      }

      let binding: SandboxEgressGateway | undefined;
      if (!failure && required && policy && sandboxId) {
        ensureAudit();
        try {
          gateway = await required.openGateway({
            executionId: id,
            sandboxLabel: sandboxId,
            policy,
            audit: secretFile
              ? {
                  get isV5Writable() {
                    return required.audit.isV5Writable;
                  },
                  ...(required.audit.onV5Unwritable
                    ? {
                        onV5Unwritable: required.audit.onV5Unwritable.bind(
                          required.audit,
                        ),
                      }
                    : {}),
                  appendNetwork: async (event) => {
                    await screen(
                      "network-audit",
                      event.hostname ?? "",
                      event.destinationIp ?? "",
                    );
                    await required.audit.appendNetwork(event);
                  },
                  appendDnsQuery: async (event) => {
                    await screen(
                      "network-audit",
                      event.qname,
                      ...event.answerIps,
                    );
                    await required.audit.appendDnsQuery(event);
                  },
                  appendNetworkFinished: (event) =>
                    required.audit.appendNetworkFinished(event),
                  appendResourceEvent: (event) =>
                    required.audit.appendResourceEvent(event),
                }
              : required.audit,
            ...(this.#observers.length
              ? {
                  observer: {
                    observe: (event: RuntimeEvent) => {
                      const deliver = () =>
                        this.#notify((observer) =>
                          observer.observe(
                            structuredClone({ ...event, ...traceFields }),
                          ),
                        );
                      // These are the guest-derived strings in gateway events.
                      const payload = event.payload;
                      const data = [
                        "hostname",
                        "destinationIp",
                        "qname",
                        "answerIps",
                      ].flatMap((key) => {
                        const field = (payload as Record<string, unknown>)[key];
                        return typeof field === "string"
                          ? [field]
                          : Array.isArray(field)
                            ? field.filter(
                                (item): item is string =>
                                  typeof item === "string",
                              )
                            : [];
                      });
                      if (data.some(matchesSecret)) {
                        void refuseSecret("runtime-event").catch(() => {});
                        return;
                      }
                      deliver();
                    },
                  },
                }
              : {}),
          });
          if (!gateway || gateway.quarantined !== false)
            throw new HostAuditError(id);
        } catch (error) {
          if (error instanceof HostAuditError) throw error;
          failure = { error: new Error("Egress gateway unavailable") };
        }
        if (gateway) {
          ensureAudit();
          const suffix = sandboxId
            .slice("bootstrap-".length)
            .replaceAll("-", "")
            .toUpperCase();
          const primaryEnv = `AGENT_GATEWAY_${suffix}_SECRET`;
          const passwordEnv =
            provider?.secretEnv === primaryEnv
              ? `AGENT_SOCKS_${suffix}_SECRET`
              : primaryEnv;
          binding = Object.freeze({
            socksPort: gateway.socksPort,
            dnsPort: gateway.dnsPort,
            username: gateway.username,
            passwordEnv,
          });
        }
      }

      let researchSpecDigest: string | undefined;
      let expectedResearchSpec: (() => string) | undefined;
      if (!failure) {
        if (policy && (provider || plainHosts.length)) {
          await authorize("provider.egress");
          providerGranted = true;
        }
        if (!createAuthorized) await authorize("sandbox.create");
        const operationId = randomUUID();
        const createStarted = performance.now();
        lifetimeDeadline =
          createStarted +
          (sandbox.maxLifetimeMs ?? DEFAULT_SANDBOX_LIFETIME_MS);
        const spec = Object.freeze({
          ...sandbox,
          profile,
          imageDigest: image,
          invocationId: id,
          ...(binding ? { egressGateway: binding } : {}),
        });
        try {
          ensureAudit();
          if (required) {
            if (!sandboxId) throw new HostAuditError(id);
            const digest = required.runtime.netRuleDigest(spec);
            if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
              throw new Error("Invalid sandbox network rule digest");
            if (preparation) {
              const fingerprint = (
                netRuleDigest: string,
                imageDigest: string,
                managedDigest: string,
              ) =>
                createHash("sha256")
                  .update(
                    JSON.stringify({
                      netRuleDigest,
                      imageDigest,
                      managedDigest,
                      profile,
                      policyDigest,
                      auth,
                      provider,
                      tools: sandbox.tools,
                      maxLifetimeMs: sandbox.maxLifetimeMs,
                      prepare: preparation.command,
                      run: command?.argv,
                      secretVariable,
                    }),
                  )
                  .digest("hex");
              if (!settingsDigest)
                throw new Error("Missing Researcher settings digest");
              researchSpecDigest = fingerprint(digest, image, settingsDigest);
              expectedResearchSpec = () => {
                const settings = managedSettings();
                try {
                  return fingerprint(
                    required.runtime.netRuleDigest(spec),
                    this.#profiles.imageDigest(profile),
                    createHash("sha256")
                      .update(
                        readFileSync(
                          typeof settings === "string"
                            ? settings
                            : settings.path,
                        ),
                      )
                      .digest("hex"),
                  );
                } finally {
                  if (typeof settings !== "string") settings.close();
                }
              };
            }
            await write(() =>
              required.audit.appendSandboxBinding({
                invocationId: id,
                sandboxId,
                runtimeKind: "microsandbox",
                netRuleDigest: digest,
                ...(policy && policyDigest
                  ? {
                      egressMode: "gateway",
                      gatewayPolicyId: policy.policyId,
                      gatewayPolicyDigest: policyDigest,
                    }
                  : { egressMode: "none" }),
              }),
            );
            ensureAudit();
            if (binding && gateway) {
              if (this.#gatewayCredentials.has(binding.username))
                throw new Error("Duplicate gateway username");
              this.#gatewayCredentials.set(binding.username, {
                binding,
                gateway,
              });
            }
            try {
              // Mark leases that may outlive an incomplete backend create.
              for (const lease of leases) lease.prepare();
              ensureAudit();
              input.interactiveSignal?.throwIfAborted();
              if (
                input.researchDeadline !== undefined &&
                input.researchDeadline - performance.now() < 1_000
              )
                throw new ResearcherCallerTimeError();
              preparation?.signal?.throwIfAborted();
              if (researchSpecDigest)
                await append({
                  kind: "operation.requested",
                  operation: "sandbox.create",
                  detail: {
                    event: "research.standby.created",
                    sandboxId,
                    specDigest: researchSpecDigest,
                  },
                });
              preparation?.signal?.throwIfAborted();
              handle = await required.runtime.createBound(
                Object.freeze({ ...spec, expectedNetRuleDigest: digest }),
                sandboxId,
              );
            } finally {
              if (binding) this.#gatewayCredentials.delete(binding.username);
            }
            if (handle.id !== sandboxId || handle.netRuleDigest !== digest)
              throw new HostAuditError(id);
            for (const lease of leases) lease.ready();
          } else {
            handle = await this.#sandbox.create(spec);
          }
        } catch (error) {
          if (error instanceof HostAuditError) throw error;
          orphanedSandbox =
            error instanceof SandboxRuntimeError && error.cleanupFailed;
          if (orphanedSandbox && conciergeVolume) {
            this.#conciergeCleanup.set(conciergeVolume, null);
            interactiveFailure = "concierge-cleanup-required";
          } else recordConciergeError(error);
          failure = { error };
          createFailed = true;
          if (
            siwcWorker &&
            error instanceof SandboxRuntimeError &&
            isCodexFailureCode(error.code) &&
            error.code !== "codex-auth"
          )
            code = error.code;
        }
        const createCode = handle
          ? undefined
          : sandboxRuntimeCode(failure?.error);
        await finish("sandbox.create", handle ? "ok" : "failed", createCode);
        emit(
          "sandbox.created",
          {
            outcome: handle ? "succeeded" : "failed",
            durationMs: performance.now() - createStarted,
            profile,
            runtimeKind: "microsandbox",
            ...(createCode ? { code: createCode } : {}),
          },
          operationId,
        );
      } else if (createAuthorized) await finish("sandbox.create", "failed");
      if (researchSpecDigest && sandboxId && !handle) {
        const createError = failure?.error;
        const vmMayRemain =
          createError instanceof SandboxRuntimeError &&
          createError.cleanupFailed &&
          createError.sandboxId === sandboxId;
        await append({
          kind: "operation.requested",
          operation: "sandbox.destroy",
          detail: {
            event: "research.standby.discarded",
            sandboxId,
            reason: vmMayRemain ? "prepare-failed" : "create-failed",
          },
        });
      }

      if (!failure && preparation && handle && command) {
        let standbyExecAuthorized = false;
        try {
          const prepareTimeout =
            research?.deadline === undefined
              ? preparation.command.timeoutMs
              : Math.min(
                  preparation.command.timeoutMs,
                  Math.floor(research.deadline - performance.now()),
                );
          if (prepareTimeout < 1_000) throw new ResearcherCallerTimeError();
          const timer = AbortSignal.timeout(prepareTimeout);
          const auditAbort = new AbortController();
          const signals = [
            timer,
            auditAbort.signal,
            ...(preparation.signal ? [preparation.signal] : []),
          ];
          // Bootstrap is audited separately. Its output is never a report or an audit payload.
          await authorize("sandbox.exec");
          ensureAudit();
          const monitor = setInterval(() => {
            if (auditUnavailable() || secretLeak) auditAbort.abort();
          }, AUDIT_HEALTH_POLL_MS);
          const prepared = await this.#sandbox
            .exec(handle, {
              ...preparation.command,
              timeoutMs: prepareTimeout,
              signal: AbortSignal.any(signals),
            })
            .catch((error: unknown) => {
              if (error instanceof HostAuditError) throw error;
              return undefined;
            })
            .finally(() => clearInterval(monitor));
          ensureAudit();
          const preparedOk =
            prepared?.status === "exited" && prepared.exitCode === 0;
          await finish("sandbox.exec", preparedOk ? "ok" : "failed");
          if (!preparedOk) {
            discardResearcher = "prepare-failed";
            if (
              research?.deadline !== undefined &&
              performance.now() >= research.deadline
            )
              throw new ResearcherCallerTimeError();
          } else {
            preparation.onPrepared?.();
            if (preparation.ready) {
              const vmDeadline =
                this.#sandbox.lifetimeDeadline?.(handle) ?? lifetimeDeadline;
              const assigned = await preparation.ready(handle.id, vmDeadline);
              if (typeof assigned === "string") discardResearcher = assigned;
              else research = assigned;
            }
          }
          if (!failure && !discardResearcher && research) {
            research.signal?.throwIfAborted();
            const remaining =
              research.deadline === undefined
                ? research.maxLifetimeMs
                : Math.min(
                    research.maxLifetimeMs,
                    Math.floor(research.deadline - performance.now()),
                  );
            if (research.deadline !== undefined && remaining < 30_000)
              throw new ResearcherCallerTimeError();
            let matchingSpec = false;
            try {
              matchingSpec = expectedResearchSpec?.() === researchSpecDigest;
            } catch {
              // Treat unreadable or invalid configuration as a changed spec.
            }
            const expires =
              this.#sandbox.lifetimeDeadline?.(handle) ?? lifetimeDeadline;
            if (!matchingSpec) discardResearcher = "spec-mismatch";
            else if (
              expires - performance.now() <
              (preparation.ready ? MODEL_LIFETIME_MS : 1)
            )
              discardResearcher = "expired";
            else if (preparation.ready && this.#sandbox.researcherAvailable) {
              const available = await this.#sandbox
                .researcherAvailable(handle)
                .catch(() => false);
              if (!available) discardResearcher = "unavailable";
            }
            ensureAudit();
            if (discardResearcher)
              throw new ResearchStandbyUnavailableError(
                "Prepared Researcher is unavailable",
              );
            if (preparation.ready) failure = await screenQuestion(research);
          }
          if (!failure && !discardResearcher && research) {
            preparation.checkSecretTest?.();
            const expires =
              this.#sandbox.lifetimeDeadline?.(handle) ?? lifetimeDeadline;
            const checkStandbyLifetime = () => {
              if (
                preparation.ready &&
                expires - performance.now() <= MODEL_LIFETIME_MS
              ) {
                discardResearcher = "expired";
                throw new ResearchStandbyUnavailableError(
                  "Prepared Researcher is unavailable",
                );
              }
            };
            checkStandbyLifetime();
            const remaining =
              research.deadline === undefined
                ? research.maxLifetimeMs
                : Math.min(
                    research.maxLifetimeMs,
                    Math.floor(research.deadline - performance.now()),
                  );
            if (research.deadline !== undefined && remaining < 30_000)
              throw new ResearcherCallerTimeError();
            research.signal?.throwIfAborted();
            const timeoutMs = Math.min(
              command.timeoutMs,
              research.timeoutMs,
              remaining,
            );
            const budget = AbortSignal.timeout(remaining);
            command = {
              ...command,
              input: research.input,
              timeoutMs,
              signal: research.signal
                ? AbortSignal.any([research.signal, budget])
                : budget,
            };
            await append({
              kind: "operation.requested",
              operation: "sandbox.exec",
              detail: {
                event: "research.dispatched",
                sandboxId: handle.id,
                researchCallId: research.researchCallId,
                researcherExecutionId: research.researcherExecutionId,
                callerExecutionId: research.callerExecutionId,
              },
            });
            if (preparation.ready) {
              await authorize("sandbox.exec");
              standbyExecAuthorized = true;
            }
            checkStandbyLifetime();
            command.signal?.throwIfAborted();
          }
        } catch (error) {
          if (error instanceof HostAuditError) throw error;
          if (standbyExecAuthorized) await finish("sandbox.exec", "failed");
          if (!failure) {
            researchDispatchError = { error };
            failure = researchDispatchError;
          }
        }
        if (discardResearcher && !failure) failure = { error: undefined };
      }

      if (!failure && handle && "attach" in input) {
        const current = handle;
        const terminalAudit = audit!; // Terminal entry points require an audited host.
        let accepting = true;
        let pending: Promise<TerminalExit> | undefined;
        const terminalAbort = conciergeSecret
          ? new AbortController()
          : undefined;
        const terminalFailure = Promise.withResolvers<never>();
        const stopForSecret = (sink: SecretLeakSink) => {
          const refusal = refuseSecret(sink);
          terminalAbort?.abort();
          void refusal.catch(terminalFailure.reject);
        };
        let tail = Buffer.alloc(0);
        let heldBytes = 0;
        let flushTimer: ReturnType<typeof setTimeout> | undefined;
        const discardTerminalOutput = () => {
          clearTimeout(flushTimer);
          tail.fill(0);
          tail = Buffer.alloc(0);
          heldBytes = 0;
        };
        const overlap = conciergeSecretBytes
          ? outboundScreenOverlap([conciergeSecretBytes])
          : 0;
        const checkedTerminalOutput = (chunk: Uint8Array) => {
          const previousTail = tail;
          const step = OUTBOUND_SCREEN_MAX_INPUT_BYTES - overlap;
          for (let offset = 0; offset < chunk.byteLength; offset += step) {
            const block = Buffer.concat([
              tail,
              chunk.subarray(offset, offset + step),
            ]);
            try {
              if (matchesSecret(block)) return false;
              if (tail !== previousTail) tail.fill(0);
              tail = Buffer.from(
                block.subarray(Math.max(0, block.length - overlap)),
              );
            } finally {
              block.fill(0);
            }
          }
          return true;
        };
        const checkedTerminalError = async (error: unknown) => {
          if (!conciergeSecret || error instanceof HostAuditError) return error;
          try {
            await screenError(error);
            return error;
          } catch (screened) {
            return screened;
          }
        };
        outcome = "ok";
        let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;
        const lifetime = sandbox.maxLifetimeMs!;
        const deadline = performance.now() + lifetime;
        const expired = Symbol("interactive lifetime expired");
        const expiry = new Promise<typeof expired>((resolve) => {
          lifetimeTimer = setTimeout(() => resolve(expired), lifetime);
        });
        const execute = async (
          command: TerminalCommand,
          pty?: {
            sink: TerminalSink;
            ready(terminal: AttachedTerminal): void;
            finishOutput: ((flush: boolean) => void) | undefined;
          },
        ) => {
          await authorize("sandbox.exec");
          ensureAudit();
          const operationId = randomUUID();
          const started = performance.now();
          emit("process.started", { outcome: "started" }, operationId);
          let exitCode: number | null = null;
          let attachFailure: { error: unknown } | undefined;
          let attachOutcome: "ok" | "failed" | "timed-out";
          try {
            // Observers run synchronously and may have changed audit health.
            ensureAudit();
            if (performance.now() >= deadline)
              throw new SandboxRuntimeError("lifetime-expired");
            if (terminalAbort) {
              command.signal?.throwIfAborted();
              // The clean pre-scan leaves a durable pending quarantine and
              // the lease rechecks ownership immediately before arming.
              conciergeLease!.directory();
              ensureAudit();
              armDelivery((error) => {
                if (error) terminalFailure.reject(error);
                else if (!secretFile!.acknowledged) {
                  interactiveFailure = "concierge-session-failed";
                  terminalFailure.reject(
                    new Error("Concierge secret delivery failed"),
                  );
                } else return;
                terminalAbort.abort();
              });
            }
            const attachment = await Promise.race([
              pty
                ? input.attach(current, command, pty.sink)
                : input.attach(current, command),
              expiry,
              terminalFailure.promise,
            ]);
            if (attachment === expired)
              throw new SandboxRuntimeError("lifetime-expired");
            if (pty && "terminal" in attachment) {
              let active = true;
              const check = () => {
                ensureAudit();
                if (!accepting || !active || command.signal?.aborted)
                  throw new SandboxRuntimeError("unknown-handle");
                if (performance.now() >= deadline)
                  throw new SandboxRuntimeError("lifetime-expired");
              };
              const finished = attachment.finished.finally(() => {
                active = false;
              });
              pty.ready({
                write(data) {
                  check();
                  attachment.terminal.write(data);
                },
                resize(cols, rows) {
                  check();
                  if (!isTerminalSize(cols, rows))
                    throw new SandboxRuntimeError("invalid-input");
                  attachment.terminal.resize(cols, rows);
                },
              });
              const result = await Promise.race([
                finished,
                expiry,
                terminalFailure.promise,
              ]);
              if (result === expired)
                throw new SandboxRuntimeError("lifetime-expired");
              pty.finishOutput?.(true);
              ({ exitCode } = result);
            } else {
              if (pty || "terminal" in attachment)
                throw new SandboxRuntimeError("unsupported");
              ({ exitCode } = attachment);
            }
            attachOutcome = exitCode === 0 ? "ok" : "failed";
          } catch (error) {
            pty?.finishOutput?.(false);
            const safeError = await checkedTerminalError(error);
            if (safeError instanceof HostAuditError) throw safeError;
            attachFailure = { error: safeError };
            if (
              role === "Concierge" &&
              error instanceof SandboxRuntimeError &&
              error.code === "lifetime-expired"
            )
              interactiveFailure = "lifetime-expired";
            else recordConciergeError(safeError);
            attachOutcome =
              error instanceof SandboxRuntimeError &&
              (error.code === "lifetime-expired" || error.code === "timed-out")
                ? "timed-out"
                : "failed";
          }
          // Invocation severity is timed-out > failed > ok.
          if (attachOutcome === "timed-out" || outcome === "ok")
            outcome = attachOutcome;
          const exit =
            exitCode === null
              ? { exitCode, signal: null, guestReported: false as const }
              : { exitCode, signal: null, guestReported: true as const };
          await write(() =>
            terminalAudit.appendProcessResult({
              invocationId: id,
              operation: "sandbox.exec",
              ...exit,
            }),
          );
          await finish("sandbox.exec", attachOutcome);
          emit(
            "process.exited",
            {
              ...exit,
              outcome: executionOutcome(attachOutcome),
              durationMs: performance.now() - started,
            },
            operationId,
          );
          if (attachFailure) throw attachFailure.error;
          return { exitCode };
        };
        let monitor: ReturnType<typeof setInterval> | undefined;
        const unavailable = new Promise<never>((_, reject) => {
          monitor = setInterval(() => {
            if (auditUnavailable()) {
              auditFailed = true;
              reject(new HostAuditError(id));
            } else if (
              secretLeak &&
              terminalAbort &&
              !terminalAbort.signal.aborted
            )
              stopForSecret(secretLeak);
          }, AUDIT_HEALTH_POLL_MS);
        });
        function attach(command: TerminalCommand): Promise<TerminalExit>;
        function attach(
          command: TerminalCommand,
          sink: TerminalSink,
        ): Promise<TerminalAttachment>;
        function attach(
          command: TerminalCommand,
          sink?: TerminalSink,
        ): Promise<TerminalExit | TerminalAttachment> {
          if (!accepting || pending || (conciergeSecret && deliveryArmed))
            return Promise.reject(
              new SandboxRuntimeError(accepting ? "busy" : "unknown-handle"),
            );
          ensureAudit();
          let request: TerminalCommand;
          let terminalSink: TerminalSink | undefined;
          let finishOutput: ((flush: boolean) => void) | undefined;
          try {
            if (conciergeSecret && !sink)
              throw new SandboxRuntimeError("unsupported");
            const { argv, env, workdir, signal } = command;
            const attachSignal = terminalAbort
              ? signal
                ? AbortSignal.any([signal, terminalAbort.signal])
                : terminalAbort.signal
              : signal;
            if (sink !== undefined) {
              const { cols, rows } = sink;
              if (!isTerminalSize(cols, rows))
                throw new SandboxRuntimeError("invalid-input");
              terminalSink = { cols, rows, data: sink.data.bind(sink) };
              if (conciergeSecret) {
                let outputOpen = true;
                const canForward = () =>
                  outputOpen &&
                  accepting &&
                  !secretLeak &&
                  !attachSignal?.aborted;
                const flushHeld = () => {
                  if (!canForward() || heldBytes === 0) return;
                  // Retain the screening overlap even after an idle flush.
                  const output = Buffer.from(
                    tail.subarray(tail.length - heldBytes),
                  );
                  heldBytes = 0;
                  sink.data(output);
                };
                finishOutput = (flush) => {
                  try {
                    if (flush) flushHeld();
                  } finally {
                    outputOpen = false;
                    if (overlap > 0) discardTerminalOutput();
                  }
                };
                terminalSink.data = (chunk) => {
                  if (!canForward()) return;
                  if (overlap === 0) {
                    sink.data(chunk);
                    return;
                  }
                  clearTimeout(flushTimer);
                  const previousTail = tail;
                  try {
                    if (!checkedTerminalOutput(chunk)) {
                      stopForSecret("terminal");
                      return;
                    }
                    const readyBytes = Math.max(
                      0,
                      heldBytes + chunk.byteLength - overlap,
                    );
                    const readyFromTail = Math.min(readyBytes, heldBytes);
                    const heldStart = previousTail.length - heldBytes;
                    heldBytes += chunk.byteLength - readyBytes;
                    if (heldBytes > 0) {
                      flushTimer = setTimeout(() => {
                        try {
                          flushHeld();
                        } catch (error) {
                          terminalFailure.reject(error);
                          terminalAbort?.abort();
                        }
                      }, TERMINAL_HOLD_FLUSH_MS);
                    }
                    if (readyBytes > 0) {
                      sink.data(
                        readyFromTail === 0
                          ? chunk.subarray(0, readyBytes)
                          : Buffer.concat([
                              previousTail.subarray(
                                heldStart,
                                heldStart + readyFromTail,
                              ),
                              chunk.subarray(0, readyBytes - readyFromTail),
                            ]),
                      );
                    }
                  } finally {
                    if (previousTail !== tail) previousTail.fill(0);
                  }
                };
              }
            }
            request = {
              argv:
                Array.isArray(argv) && !shellMount && !conciergeSecret
                  ? claudeMountArgv(argv, mountConfigDir, mounted.length > 0)
                  : argv,
              ...(workdir === undefined ? {} : { workdir }),
              ...(attachSignal === undefined ? {} : { signal: attachSignal }),
              ...(env === undefined
                ? {}
                : { env: Object.fromEntries(terminalEnvEntries(env)) }),
            };
          } catch (error) {
            return Promise.reject(error);
          }
          const started = terminalSink
            ? Promise.withResolvers<AttachedTerminal>()
            : undefined;
          const pty =
            terminalSink && started
              ? { sink: terminalSink, ready: started.resolve, finishOutput }
              : undefined;
          const outputSignal =
            finishOutput && overlap > 0 ? request.signal : undefined;
          outputSignal?.addEventListener("abort", discardTerminalOutput, {
            once: true,
          });
          const finished = execute(request, pty).finally(() => {
            outputSignal?.removeEventListener("abort", discardTerminalOutput);
            pending = undefined;
          });
          pending = finished;
          // The callback can start an attach and return without awaiting it.
          void finished.catch((error) => started?.reject(error));
          if (!started) return finished;
          const attached = started.promise.then((terminal) => ({
            terminal,
            finished,
          }));
          void attached.catch(() => {});
          return attached;
        }
        const callback = async () => {
          try {
            ensureAudit();
            return await input.use({ attach });
          } finally {
            accepting = false;
            if (overlap > 0) discardTerminalOutput();
            await pending;
          }
        };
        try {
          const result = await Promise.race([
            callback().then((result) => ({ result })),
            unavailable,
            expiry,
            terminalFailure.promise,
          ]);
          if (result === expired) {
            accepting = false;
            if (role === "Concierge") interactiveFailure = "lifetime-expired";
            // The attach races the same deadline and can finish auditing even
            // if the adapter has yet to stop its terminal client.
            await Promise.race([
              pending?.catch((error: unknown) => {
                if (error instanceof HostAuditError) throw error;
              }),
              unavailable,
            ]);
            outcome = "timed-out";
          } else {
            value = result.result;
          }
        } catch (error) {
          const safeError = await checkedTerminalError(error);
          if (safeError instanceof HostAuditError) throw safeError;
          recordConciergeError(safeError);
          if (outcome === "ok") outcome = "failed";
        } finally {
          accepting = false;
          if (overlap > 0) discardTerminalOutput();
          try {
            if (terminalAbort) {
              terminalAbort.abort();
              // Finish recording the stopped exec before cleanup advances.
              await Promise.race([
                pending?.catch((error: unknown) => {
                  if (error instanceof HostAuditError) throw error;
                }),
                unavailable,
              ]);
            }
          } finally {
            clearInterval(monitor);
            clearTimeout(lifetimeTimer);
          }
        }
        if (conciergeSecret) {
          await closeDelivery();
          await secretLeakAudit;
          if (secretLeak) report(new ClaudeRunError("credential-leak"));
          else if (outcome === "ok" && !secretFile?.acknowledged) {
            interactiveFailure = "concierge-session-failed";
            outcome = "failed";
          }
        }
        ensureAudit();
      } else if (!failure && handle && command && !("attach" in input)) {
        const current = handle;
        if (!preparation?.ready) await authorize("sandbox.exec");
        const operationId = randomUUID();
        const processStarted = performance.now();
        const dispatchedAt = new Date().toISOString();
        ensureAudit();
        armDelivery();
        // The gateway and shared audit expose health through getters.
        const auditAbort =
          audit && !("open" in input) ? new AbortController() : undefined;
        if (auditAbort) {
          command.signal = command.signal
            ? AbortSignal.any([command.signal, auditAbort.signal])
            : auditAbort.signal;
        }
        const monitor =
          auditAbort &&
          setInterval(() => {
            if (auditUnavailable() || secretLeak) auditAbort.abort();
          }, AUDIT_HEALTH_POLL_MS);
        input.researchEndpoint?.activate(
          ensureAudit,
          command.signal,
          Math.min(
            this.#sandbox.lifetimeDeadline?.(current) ?? lifetimeDeadline,
            processStarted + command.timeoutMs,
          ),
        );
        const process = await this.#runProcess(
          input,
          current,
          command,
          ensureAudit,
          () => emit("process.started", { outcome: "started" }, operationId),
        ).finally(async () => {
          processEndedAtMs = Date.now();
          clearInterval(monitor);
          try {
            if (input.researchEndpoint) {
              input.researchEndpoint.deactivate();
              // Revoke the relay before releasing its destination port.
              try {
                await closeGateway();
              } finally {
                await input.researchEndpoint.close();
              }
            }
          } finally {
            await closeDelivery();
          }
        });
        // Drain network observations before releasing any guest output.
        if (
          secretFile ||
          (role === "Verification" && process.outcome === "timed-out")
        )
          await closeGateway();
        ensureAudit();
        const durationMs = performance.now() - processStarted;
        const parseResult = (stdout: Uint8Array, allowErrorEnvelope = false) =>
          parseClaudeCodeResult(
            stdout,
            allowErrorEnvelope,
            role === "Researcher",
          );
        const { exit, kind } = process;
        guestReportedNonzeroExit =
          role === "Verification" &&
          exit.guestReported &&
          exit.exitCode !== null &&
          exit.exitCode !== 0;
        let { result } = process;
        const reviewerAnswerExhausted =
          role === "Reviewer" &&
          options?.taskExecution &&
          !context?.retryOfExecutionId &&
          sandbox.claude &&
          result?.status === "exited" &&
          claudeStructuredOutputExhausted(parseResult(result.stdout, true));
        if (
          role === "Verification" &&
          "plan" in input &&
          input.plan.captureCheckResult
        )
          checkResult = result;
        let diagnosticStderr: Uint8Array | undefined;
        let diagnosticWithheld = false;
        if (
          !secretFile &&
          role !== "Coordinator" &&
          "plan" in input &&
          input.command.argv[3] === "claude-code" &&
          process.outcome !== "ok" &&
          result
        ) {
          const { stderr, diagnostic, withheld } = splitClaudeFailureStderr(
            result.stderr,
          );
          diagnosticStderr = diagnostic;
          diagnosticWithheld = withheld === true;
          result = { ...result, stderr };
        }
        if (
          preparation?.ready &&
          process.failure?.error instanceof SandboxRuntimeError &&
          (process.failure.error.code === "unknown-handle" ||
            process.failure.error.code === "lifetime-expired")
        ) {
          discardResearcher = "unavailable";
          researchDispatchError = {
            error: new ResearchStandbyUnavailableError(
              "Prepared Researcher disappeared",
            ),
          };
        }
        outcome = process.outcome;
        failure = process.failure;
        value = process.value;
        if (!process.sessionOpened)
          emit(
            "process.started",
            { outcome: result ? "started" : "failed" },
            operationId,
            dispatchedAt,
          );
        if (audit)
          await write(() =>
            audit.appendProcessResult({
              invocationId: id,
              operation: "sandbox.exec",
              signal: null,
              ...exit,
            }),
          );
        if (kind && audit)
          await write(() =>
            audit.appendResourceEvent({
              invocationId: id,
              sandboxId: current.id,
              kind,
            }),
          );
        if (
          role === "Reviewer" &&
          "command" in input &&
          result?.workSession &&
          (result.status === "exited" && result.exitCode !== 0
            ? !reviewerAnswerExhausted ||
              input.command.workSession?.captureOnNonzeroExit?.(
                result.stdout,
              ) !== true
            : input.command.workSession?.captureWhen?.(result.stdout) === false)
        ) {
          result.workSession.fill(0);
          const { workSession: _, ...withoutSession } = result;
          result = withoutSession;
        }
        if (
          (role === "Worker" || role === "Planner" || role === "Reviewer") &&
          "command" in input &&
          input.command.workSession &&
          result?.status === "exited" &&
          (result.exitCode === 0 || reviewerAnswerExhausted)
        )
          try {
            const frame = result.workSession;
            if (frame) {
              const header = frame
                .subarray(0, WORK_SESSION_HEADER_BYTES)
                .indexOf(10);
              if (
                frame.byteLength >
                  WORK_SESSION_MAX_BYTES + WORK_SESSION_HEADER_BYTES ||
                (header >= 0 &&
                  frame.byteLength - header - 1 > WORK_SESSION_MAX_BYTES)
              ) {
                frame.fill(0);
                workSession = Buffer.from("session-state-too-large\n");
              } else if (header < 0) {
                frame.fill(0);
                workSession = Buffer.from("session-state-invalid\n");
              } else {
                // Only recognized status frames can cross without body screening.
                if (header + 1 === frame.byteLength) {
                  const status = Buffer.from(
                    frame.subarray(0, header),
                  ).toString("latin1");
                  if (!workSessionReasons.some((reason) => reason === status)) {
                    frame.fill(0);
                    workSession = Buffer.from("session-state-invalid\n");
                  } else {
                    workSession = frame;
                  }
                } else {
                  await screenSecretSession(frame);
                  const researchNonce = input.researchEndpoint?.url
                    .split("/")
                    .at(-1);
                  if (
                    researchNonce &&
                    Buffer.from(
                      frame.buffer,
                      frame.byteOffset,
                      frame.byteLength,
                    ).includes(researchNonce)
                  ) {
                    frame.fill(0);
                    workSessionDiscard = "research-route-token";
                  } else {
                    workSession = frame;
                  }
                }
              }
            }
          } catch (error) {
            if (error instanceof HostAuditError) throw error;
            report(error);
          }
        let reportBlocked: "config-invalid" | "credential-leak" | undefined;
        if (secretFile) {
          try {
            if (secretLeak) throw new ClaudeRunError("credential-leak");
            if (failure) await screenError(failure.error);
            if (result) {
              await screen("guest-output", result.stdout, result.stderr);
              const answer = parseResult(result.stdout, true);
              const structured = answer?.structuredOutput;
              const notes =
                structured &&
                typeof structured === "object" &&
                "notes" in structured
                  ? structured.notes
                  : undefined;
              const questionAnswer =
                role === "Planner" &&
                options?.plannerQuestion &&
                structured &&
                typeof structured === "object" &&
                "kind" in structured &&
                (structured.kind === "answer" ||
                  structured.kind === "escalate") &&
                "text" in structured &&
                typeof structured.text === "string"
                  ? structured.text
                  : "";
              await screen(
                "result-envelope",
                questionAnswer,
                answer?.text ?? "",
                parseClaudeWorkerResult(result.stderr, true)?.text ?? "",
                claudeWorkerMessage(result.stderr) ?? "",
                ...(role === "Reviewer"
                  ? [
                      ...(typeof notes === "string" ? [notes] : []),
                      ...feedbackDataStrings(answer?.text ?? ""),
                    ]
                  : []),
              );
            }
            if (outcome === "ok" && !secretFile.acknowledged)
              outcome = "failed";
          } catch (error) {
            if (error instanceof HostAuditError) throw error;
            if (
              research &&
              outcome === "ok" &&
              (secretLeak === "guest-output" ||
                secretLeak === "result-envelope")
            )
              reportBlocked = "credential-leak";
            report(error);
            result = undefined;
          }
        }
        const finishExec = async () => {
          if (reportBlocked)
            await append({
              kind: "operation.denied",
              operation: "sandbox.exec",
              outcome: "denied",
              detail: {
                category: "research-report-blocked",
                code: reportBlocked,
              },
            });
          else await finish("sandbox.exec", outcome);
          emit(
            "process.exited",
            {
              outcome: executionOutcome(outcome),
              signal: null,
              ...exit,
              durationMs,
            },
            operationId,
          );
          if (kind) emit("resource.limit_exceeded", { kind }, operationId);
        };
        if (!research) await finishExec();

        const publishWorkerStderr = (result: ExecResult) => {
          if (role !== "Worker" || !input.options?.onWorkerStderr) return;
          try {
            const delivery = input.options.onWorkerStderr(
              new Uint8Array(result.stderr.subarray(-66 * 1024)),
              id,
            );
            void Promise.resolve(delivery).catch(() => {});
          } catch {
            // Worker diagnostics are best effort.
          }
        };

        // A research run defers its exec record until the report is checked;
        // write it even if an unexpected error escapes that span.
        try {
          const scanOutput =
            claude?.scan ??
            (role === "Researcher" || role === "Investigator"
              ? builtInCredentialScanner
              : undefined);
          if (scanOutput && result) {
            try {
              const answer = parseResult(result.stdout, true)?.text;
              const workerAnswer =
                role === "Worker"
                  ? parseClaudeWorkerResult(result.stderr, true)?.text
                  : undefined;
              await scanOutput(
                result.stdout,
                diagnosticWithheld
                  ? (process.result?.stderr ?? result.stderr)
                  : result.stderr,
                answer ?? "",
                workerAnswer ?? "",
              );
            } catch (error) {
              if (research && outcome === "ok") {
                reportBlocked =
                  error instanceof ClaudeRunError &&
                  error.code === "credential-leak"
                    ? "credential-leak"
                    : "config-invalid";
              }
              report(error);
              result = undefined;
            }
          }

          if (command.claudeMaxTurns !== undefined) {
            const parsed =
              result && (!secretFile || secretFile.acknowledged)
                ? ((role === "Worker"
                    ? parseClaudeWorkerResult(result.stderr, true)
                    : null) ?? parseResult(result.stdout, true))
                : null;
            claudeMetrics = {
              maxTurns: command.claudeMaxTurns,
              numTurns: parsed?.numTurns ?? null,
              durationMs: parsed?.durationMs ?? Math.round(durationMs),
            };
          }

          if (!secretFile && result) publishWorkerStderr(result);

          // The guest controls this exit status. The egress audit observes TCP
          // connections and cannot corroborate an HTTP credential rejection.
          if (
            siwcWorker &&
            result?.status === "exited" &&
            result.exitCode === codexAuthExitCode
          )
            code = "codex-auth";

          if (sandbox.claude && result && result.status === "exited") {
            const parsed =
              role === "Worker"
                ? (parseClaudeWorkerResult(result.stderr) ??
                  parseResult(result.stdout, true))
                : parseResult(result.stdout, true);
            if (reviewerAnswerExhausted) {
              // Keep the actual process exit in the audit. After screening,
              // deliver this envelope through the invalid-answer path.
              if (!code && (!secretFile || secretFile.acknowledged))
                outcome = "ok";
            } else if (outcome === "failed" || parsed?.isError) {
              code = await classifyClaudeFailure(
                result.stdout,
                claude?.errors ?? [],
              );
              if (!code && parsed?.isError)
                code = await classifyClaudeFailure(
                  Buffer.from(parsed.text),
                  claude?.errors ?? [],
                );
              if (parsed?.isError) outcome = "failed";
            }
          }

          if (research) {
            if (outcome === "ok" && result) {
              try {
                const answer = parseResult(result.stdout);
                if (!answer) throw new Error("Invalid Researcher result");
                const answerReport = parseResearchReport(answer.text);
                await screenResearch(
                  answerReport.report,
                  ...answerReport.sources.flatMap(({ url, title }) => [
                    url,
                    title,
                  ]),
                );
                response = Buffer.from(JSON.stringify(answerReport));
              } catch (error) {
                if (error instanceof HostAuditError) throw error;
                reportBlocked =
                  error instanceof ClaudeRunError &&
                  error.code === "credential-leak"
                    ? "credential-leak"
                    : "config-invalid";
                report(error);
                result = undefined;
              }
            }
          }
        } finally {
          if (research) await finishExec();
        }

        const selectedStepCount =
          role === "Verification" && "command" in input
            ? verificationStepCount(input.command.argv)
            : 0;
        const stepVerdict =
          selectedStepCount && outcome === "ok" && result
            ? parseVerificationStepVerdict(result.stdout, selectedStepCount)
            : undefined;
        const lastStep = stepVerdict?.at(-1);
        const codexActor = "plan" in input && input.command.argv[3] === "codex";
        if (
          role !== "Coordinator" &&
          "plan" in input &&
          (sandbox.claude || role === "Verification" || codexActor) &&
          (outcome === "failed" ||
            outcome === "timed-out" ||
            (outcome === "ok" &&
              result &&
              ((role === "Worker" &&
                guestRequest(result.stdout) === "unknown") ||
                (selectedStepCount && !stepVerdict) ||
                (sandbox.claude &&
                  !reviewerAnswerExhausted &&
                  (role === "Reviewer" ||
                    role === "Planner" ||
                    role === "Investigator") &&
                  !parseClaudeCodeResult(result.stdout)))))
        ) {
          // A prior safety check can withhold the output. The private bytes
          // still inform the fixed classification, never the disclosed text.
          const diagnosticResult = result ?? process.result;
          const parsed =
            diagnosticResult && sandbox.claude
              ? (parseResult(diagnosticResult.stdout, true) ??
                (role === "Worker"
                  ? parseClaudeWorkerResult(diagnosticResult.stderr)
                  : undefined))
              : undefined;
          const codexFailureOutput =
            codexActor && outcome === "failed"
              ? diagnosticResult?.stdout
              : undefined;
          let stderr = diagnosticStderr;
          if (
            !stderr?.length &&
            !codexFailureOutput?.length &&
            diagnosticResult
          ) {
            stderr = diagnosticResult.stderr;
            if (role === "Worker")
              stderr = sandbox.claude
                ? splitClaudeWorkerStderr(stderr)
                : codexWorkerStderr(stderr);
          }
          actorFailure = await captureActorFailure({
            timedOut: outcome === "timed-out",
            exitCode: exit.exitCode,
            claude: parsed,
            stderr,
            fallback:
              !parsed && sandbox.claude
                ? diagnosticResult?.stdout
                : codexFailureOutput,
            authFailure: code === "codex-auth",
            withheld: diagnosticWithheld || Boolean(process.result && !result),
            matchesSecret: secretFile?.matches,
            scan: this.#claude?.scan,
          });
        }
        if (
          role === "Verification" &&
          "plan" in input &&
          input.plan.captureFailureTail &&
          (outcome === "timed-out" ||
            (outcome === "ok" &&
              result &&
              (selectedStepCount
                ? lastStep && lastStep.exitCode !== 0
                : verificationFailureVerdict.equals(result.stdout))))
        ) {
          await authorize("sandbox.collect");
          ensureAudit();
          try {
            const { files } = await this.#sandbox.collect(current, {
              verificationTail: true,
            });
            const file = files.length === 1 ? files[0] : undefined;
            if (
              file?.path === VERIFICATION_TAIL_PATH &&
              file.bytes.byteLength <= VERIFICATION_TAIL_LIMIT
            )
              failureTail = new Uint8Array(file.bytes);
          } catch (error) {
            if (error instanceof HostAuditError) throw error;
            // Missing diagnostics do not change the verdict.
          }
          await finish("sandbox.collect", failureTail ? "ok" : "failed");
        }

        if (
          selectedStepCount &&
          outcome === "timed-out" &&
          result?.stdout.length
        )
          response = result.stdout;
        if (outcome === "ok" && result && "plan" in input) {
          const request =
            role === "Worker" ? guestRequest(result.stdout) : "none";
          if (role !== "Worker" && !research) response = result.stdout;
          if (
            request === "collect" &&
            (input.plan.collectPaths.length > 0 || input.plan.collectTree)
          ) {
            const spec = input.plan.collectTree
              ? { tree: true as const }
              : { paths: input.plan.collectPaths };
            await authorize("sandbox.collect");
            ensureAudit();
            try {
              const collected = await this.#sandbox.collect(current, spec);
              const { files, tree, scopeRequest, scopeRequestUnavailable } =
                collected;
              const message =
                claude && role === "Worker" && !input.plan.commitMessageFileOnly
                  ? (claudeWorkerMessage(result.stderr) ?? collected.message)
                  : collected.message;
              if (secretFile) {
                await screen(
                  "collection",
                  message ?? "",
                  collected.message ?? "",
                  ...files.flatMap(({ path, bytes }) => [path, bytes]),
                );
                // Screen a delivered request even when the Worker also made
                // changes and the host will ignore it: a leak fails closed.
                if (
                  role === "Worker" &&
                  input.plan.collectTree &&
                  scopeRequest &&
                  scopeRequest.byteLength <= WORKER_SCOPE_REQUEST_LIMIT
                ) {
                  await screen("collection", scopeRequest);
                  // JSON escapes can conceal a delivered credential from the byte scan.
                  await screen("collection", ...scopeRequestText(scopeRequest));
                }
                if (tree) {
                  await screen("collection", tree);
                  for (const [path, file] of workspaceFiles(
                    tree,
                    sandbox.environment?.outputs,
                  ))
                    await screen("collection", path, file.bytes);
                }
              }
              if (claude?.scan)
                await claude.scan(
                  message ?? "",
                  ...files.flatMap(({ path, bytes }) => [path, bytes]),
                );
              if (
                tree &&
                input.options?.inspectWorkerTree &&
                (secretFile || claude?.scan)
              )
                await input.options.inspectWorkerTree(
                  tree,
                  secretFile
                    ? (...data) => screen("collection", ...data)
                    : undefined,
                );
              else if (tree && claude?.scan) await claude.scan(tree);
              artifacts = {
                files,
                ...(tree ? { tree } : {}),
                // Only a Worker tree collect may carry a proposed message.
                ...(role === "Worker" &&
                input.plan.collectTree &&
                message &&
                message.byteLength <= WORKER_MESSAGE_LIMIT
                  ? { message }
                  : {}),
                ...(role === "Worker" && input.plan.collectTree
                  ? scopeRequestUnavailable ||
                    (scopeRequest &&
                      scopeRequest.byteLength > WORKER_SCOPE_REQUEST_LIMIT)
                    ? { scopeRequestUnavailable: true }
                    : scopeRequest
                      ? { scopeRequest }
                      : {}
                  : {}),
              };
            } catch (error) {
              if (error instanceof HostAuditError) throw error;
              let failure = error;
              if (secretFile && !(error instanceof ClaudeRunError)) {
                try {
                  await screenError(error);
                } catch (screeningError) {
                  if (screeningError instanceof HostAuditError)
                    throw screeningError;
                  failure = screeningError;
                }
              }
              if (failure instanceof ClaudeRunError) report(failure);
              else {
                outcome = "failed";
                if (role === "Worker") collectionFailed = true;
              }
            }
            await finish("sandbox.collect", outcome);
          } else if (request !== "none") {
            await authorize(
              request === "collect" ? "sandbox.collect" : "unknown",
              false,
            );
            outcome = "denied";
          }
        }
        if (secretFile?.acknowledged && !secretLeak && result)
          publishWorkerStderr(result);
      }

      if (conciergeSecret) await closeDelivery();
      const gatewayQuarantined = gateway?.quarantined;
      // Stop egress and drain its audit writes before authorizing VM removal.
      await closeGateway();
      if (
        options?.taskExecution &&
        outcome === "failed" &&
        processEndedAtMs !== undefined &&
        gatewayQuarantined === false &&
        audit?.readNetworkEvents
      ) {
        const transient = classifyTransientFailure(
          {
            outcome,
            runCode: code,
            timedOut: false,
            failureClass: actorFailure?.class,
          },
          readTransientNetworkEvidence(
            { readNetworkEvents: audit.readNetworkEvents.bind(audit) },
            id,
            gatewayQuarantined,
          ),
          processEndedAtMs,
        );
        if (transient.kind === "network-transient")
          networkTransient = transient;
      }
      if (conciergeSecret && secretLeak) {
        await secretLeakAudit;
        report(new ClaudeRunError("credential-leak"));
      }
      let destroyed: Outcome = "ok";
      if (handle) {
        if (discardResearcher)
          await append({
            kind: "operation.requested",
            operation: "sandbox.destroy",
            detail: {
              event: "research.standby.discarded",
              sandboxId: handle.id,
              reason: discardResearcher,
            },
          });
        await authorize("sandbox.destroy");
        const operationId = randomUUID();
        const destroyStarted = performance.now();
        ensureAudit();
        try {
          try {
            for (const lease of leases) lease.prepare();
          } catch {}
          // The runtime captures its terminal sample before backend removal.
          await this.#sandbox.destroy(handle);
          sandboxDestroyed = true;
        } catch (error) {
          if (error instanceof HostAuditError) throw error;
          destroyed = "failed";
          if (conciergeVolume) {
            this.#conciergeCleanup.set(conciergeVolume, {
              invocationId: id,
              handle,
              leases: [],
            });
            finishLeases(true);
            interactiveFailure = "cleanup-failed";
            outcome = "failed";
          } else if (role === "Verification" && outcome === "timed-out") {
            cleanupFailedSandboxId = handle.id;
            verificationCleanupError = error;
          } else if ("plan" in input || outcome === "ok") {
            outcome = "failed";
            if (role === "Verification") verificationCleanupError = error;
          }
        }
        await finish("sandbox.destroy", destroyed);
        if (this.#observers.length) {
          const current = handle;
          let sample: ResourceSample | null | undefined;
          try {
            const final = this.#sandbox.finalResourceSample?.(current);
            if (final) sample = Object.freeze({ ...final });
          } catch {
            // A sampling failure never changes the invocation outcome.
          }
          if (sample) {
            const finalSample = sample;
            this.#notify((observer) =>
              observer.observeFinalResourceSample?.(
                id,
                current.id,
                finalSample,
              ),
            );
          }
        }
        emit(
          "sandbox.destroyed",
          {
            outcome: destroyed === "ok" ? "succeeded" : "failed",
            durationMs: performance.now() - destroyStarted,
          },
          operationId,
        );
      }
      if (providerGranted)
        await finish("provider.egress", gateway ? destroyed : "failed");
      const quarantine =
        leases.length > 0 &&
        (orphanedSandbox || (!!handle && !sandboxDestroyed));
      finishLeases(quarantine);
      await finishConciergeLease(
        orphanedSandbox || (!!handle && !sandboxDestroyed),
      );
      if (quarantine) report(new ClaudeRunError("volume-detached"));
      if (code && code !== reportedVolumeCode)
        note(
          `next: ${leaseNext ?? (isCodexFailureCode(code) ? codexFailureActions[code] : claudeNext(code))}`,
        );
      await append({
        kind: "invocation.finished",
        outcome,
        ...(claudeMetrics
          ? { detail: { ...claudeMetrics, ...(code ? { code } : {}) } }
          : code
            ? { detail: { code } }
            : {}),
      });
      executionFinished = true;
      emit("execution.finished", {
        outcome: executionOutcome(outcome),
        ...(code ? { code } : {}),
        durationMs: performance.now() - startedAt,
      });
      if (
        preparation?.ready &&
        (discardResearcher || researchDispatchError) &&
        destroyed !== "ok"
      )
        throw new Error("Prepared Researcher cleanup failed");
      if (researchDispatchError) throw researchDispatchError.error;
      if ("open" in input && failure) throw failure.error;
      if (
        input.researchDeadline !== undefined &&
        !handle &&
        (failure?.error instanceof ResearcherCallerTimeError ||
          (failure?.error instanceof SandboxRuntimeError &&
            failure.error.code === "lifetime-expired" &&
            !failure.error.cleanupFailed))
      )
        throw new ResearcherCallerTimeError();
      if (
        sandbox.environment &&
        failure?.error instanceof SandboxRuntimeError &&
        (failure.error.code === "env-output-collision" ||
          failure.error.code === "env-build-failed")
      )
        throw new EnvironmentError(failure.error.code);
      let infrastructureFailure: VerificationRun["infrastructureFailure"];
      const cleanupCode = sandboxRuntimeCode(verificationCleanupError);
      const runtimeCode =
        role === "Verification" && outcome !== "ok"
          ? (sandboxRuntimeCode(failure?.error) ?? cleanupCode)
          : undefined;
      if (
        role === "Verification" &&
        (outcome === "failed" || outcome === "cancelled") &&
        !guestReportedNonzeroExit &&
        runtimeCode !== "output-limit" &&
        runtimeCode !== "collection-limit" &&
        // A tree-mode create rejection concerns the host-assembled checkout.
        (runtimeCode !== "invalid-input" ||
          (createFailed && sandbox.repository))
      ) {
        const knownCode =
          verificationRuntimeCodes.find((code) => code === runtimeCode) ??
          verificationRuntimeCodes.find(
            (code) => code !== "invalid-input" && code === cleanupCode,
          );
        infrastructureFailure = knownCode ? { code: knownCode } : {};
      }
      if (!actorFailure && role === "Verification" && infrastructureFailure)
        actorFailure = { class: "unknown" };
      return {
        outcome,
        ...(code ? { code } : {}),
        ...(interactiveFailure ? { interactiveFailure } : {}),
        ...(artifacts ? { artifacts } : {}),
        ...(collectionFailed ? { collectionFailed } : {}),
        ...(response ? { response } : {}),
        ...(actorFailure ? { actorFailure } : {}),
        ...(networkTransient && destroyed === "ok" && { networkTransient }),
        ...(claudeMetrics ? { claudeMetrics } : {}),
        ...(infrastructureFailure ? { infrastructureFailure } : {}),
        ...(runtimeCode ? { runtimeCode } : {}),
        ...(failureTail ? { failureTail } : {}),
        ...(cleanupFailedSandboxId ? { cleanupFailedSandboxId } : {}),
        ...(value !== undefined ? { value } : {}),
        ...(checkResult && { checkResult }),
        ...(workSessionBlocked && { workSessionBlocked }),
        ...(workSessionDiscard && { workSessionDiscard }),
        ...(workSession &&
          (!secretFile || (outcome === "ok" && secretFile.acknowledged)) && {
            workSession,
          }),
      };
    } catch (error) {
      if (error instanceof HostAuditError) {
        auditFailed = true;
        const closing = closeGateway().catch(() => {});
        if (conciergeSecret) await closeDelivery().catch(() => {});
        if (handle && !sandboxDestroyed) {
          try {
            try {
              for (const lease of leases) lease.prepare();
            } catch {}
            await this.#sandbox.destroy(handle);
            sandboxDestroyed = true;
          } catch {
            // The adapter's sandbox lifetime bounds failed emergency cleanup.
            if (conciergeVolume) {
              this.#conciergeCleanup.set(conciergeVolume, {
                invocationId: id,
                handle,
                leases: [],
              });
              finishLeases(true);
            }
          }
        }
        await closing;
      }
      throw error;
    } finally {
      if ((executionStarted || auditFailed) && !executionFinished)
        emit("execution.finished", {
          outcome: "unknown",
          durationMs: performance.now() - startedAt,
        });
      try {
        await closeGateway();
      } finally {
        try {
          finishLeases(orphanedSandbox || (!!handle && !sandboxDestroyed));
          if (conciergeSecret) {
            try {
              await closeDelivery();
            } finally {
              await finishConciergeLease(
                orphanedSandbox || (!!handle && !sandboxDestroyed),
              );
            }
          }
        } finally {
          conciergeSecretBytes?.fill(0);
          closeManagedSettings?.();
        }
      }
    }
  }
  async #runProcess(
    input: Exclude<Invoke, { readonly attach: unknown }>,
    handle: SandboxHandle,
    command: SandboxCommand,
    ensureAudit: () => void,
    sessionStarted: () => void,
  ) {
    let result: ExecResult | undefined;
    let value: unknown;
    let failure: { error: unknown } | undefined;
    let sessionOpened = false;
    let outcome: Outcome = "failed";
    let code: unknown;
    try {
      if ("open" in input) {
        const session = await input.open(handle, command);
        sessionOpened = true;
        try {
          sessionStarted();
          ensureAudit();
          value = await input.use({
            send(line) {
              ensureAudit();
              session.send(line);
            },
            lines: session.lines,
            close: () => session.close(),
            finished: session.finished,
          });
          outcome = "ok";
        } catch (error) {
          failure = { error };
        } finally {
          session.close();
        }
        const stopped = await session.finished;
        if (stopped === "timed-out") outcome = "timed-out";
        // A successful callback normally closes its own session.
        if (stopped === "cancelled" && command.signal?.aborted)
          outcome = "cancelled";
        if (failure) throw failure.error;
      } else {
        result = await this.#sandbox.exec(handle, command);
        outcome =
          result.status === "exited"
            ? result.exitCode === 0
              ? "ok"
              : "failed"
            : result.status;
      }
    } catch (error) {
      if (error instanceof HostAuditError) throw error;
      failure ??= { error };
      if (typeof error === "object" && error !== null && !types.isProxy(error))
        code = Object.getOwnPropertyDescriptor(error, "code")?.value;
      if (code === "timed-out" || code === "lifetime-expired")
        outcome = "timed-out";
      else if (code === "cancelled") outcome = "cancelled";
      else if (outcome === "ok") outcome = "failed";
    }
    const exit =
      result?.status === "exited"
        ? { exitCode: result.exitCode, guestReported: true as const }
        : { exitCode: null, guestReported: false as const };
    return {
      result,
      value,
      outcome,
      failure,
      sessionOpened,
      exit,
      kind: resourceKind(outcome, code),
    };
  }
}

function guestRequest(bytes: Uint8Array): "none" | "collect" | "unknown" {
  if (bytes.length === 0) return "none";
  if (bytes.length > 128) return "unknown";
  try {
    const request = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (
      request &&
      !Array.isArray(request) &&
      Object.keys(request).length === 1 &&
      request.tool === "collect"
    ) {
      return "collect";
    }
  } catch {
    return "unknown";
  }
  return "unknown";
}
