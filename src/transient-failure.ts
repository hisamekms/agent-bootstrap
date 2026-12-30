import type { ActorFailure } from "./actor-failure.ts";
import type { NetworkEvent, SqliteAudit } from "./audit.ts";

export interface StageFailure {
  readonly outcome: string;
  readonly runCode?: string | number | null | undefined;
  readonly timedOut: boolean;
  readonly failureClass?:
    ActorFailure["class"] | "credential-leak" | "path-violation" | undefined;
}

interface NetworkAuditEvidence {
  readonly invocationId: string;
  /** Trusted gateway state for the invocation, including audit health. */
  readonly gatewayQuarantined: boolean | undefined;
  readonly events: readonly NetworkEvent[];
  /** A truncated tail covers windows starting strictly after this time. */
  readonly coveredAfterMs?: number;
}

export type TransientFailure =
  | {
      readonly kind: "network-transient";
      readonly evidence: {
        readonly servfail: number;
        readonly connectFailed: number;
        readonly idleTimeouts: number;
        readonly window: { readonly fromMs: number; readonly toMs: number };
      };
    }
  | {
      readonly kind: "not-transient";
      readonly reason:
        | "ineligible-failure"
        | "audit-unreadable"
        | "gateway-quarantined"
        | "no-network-failure";
    };

// Actor diagnostics can classify overloaded and rate-limited from agent output.
// Leave those classes outside the host network-evidence retry policy.
const eligibleFailures = new Set<StageFailure["failureClass"]>([
  undefined,
  "unknown",
  "exit-nonzero",
]);
const tailWindowMs = 30_000;

export function classifyTransientFailure(
  failure: StageFailure,
  audit: NetworkAuditEvidence | undefined,
  endedAtMs: number,
  channel: "provider-egress" | "egress" = "provider-egress",
): TransientFailure {
  if (
    failure.outcome !== "failed" ||
    failure.runCode != null ||
    failure.timedOut !== false ||
    !eligibleFailures.has(failure.failureClass)
  )
    return { kind: "not-transient", reason: "ineligible-failure" };

  if (
    !audit ||
    typeof audit.gatewayQuarantined !== "boolean" ||
    !Number.isFinite(endedAtMs)
  )
    return { kind: "not-transient", reason: "audit-unreadable" };
  if (audit.gatewayQuarantined)
    return { kind: "not-transient", reason: "gateway-quarantined" };

  const decisions = new Map<
    string,
    Extract<NetworkEvent, { phase: "decided" }>
  >();
  const flowKey = (
    event: Extract<NetworkEvent, { phase: "decided" | "finished" }>,
  ) => `${event.sandboxId}/${event.connectionId}`;
  for (const event of audit.events) {
    if (
      event.invocationId !== audit.invocationId ||
      !Number.isFinite(Date.parse(event.recordedAt))
    )
      return { kind: "not-transient", reason: "audit-unreadable" };
    if (event.phase === "finished" && event.endReason === "audit-failure")
      return { kind: "not-transient", reason: "gateway-quarantined" };
    if (event.phase === "decided") decisions.set(flowKey(event), event);
  }

  const window = { fromMs: endedAtMs - tailWindowMs, toMs: endedAtMs };
  if (
    audit.coveredAfterMs !== undefined &&
    !(audit.coveredAfterMs < window.fromMs)
  )
    return { kind: "not-transient", reason: "audit-unreadable" };
  let servfail = 0;
  let connectFailed = 0;
  let idleTimeouts = 0;
  for (const event of audit.events) {
    const at = Date.parse(event.recordedAt);
    if (at < window.fromMs || at > window.toMs) continue;
    if (
      event.phase === "dns" &&
      event.decision === "allow" &&
      (event.reasonCode === "allowlisted-host" ||
        event.reasonCode === "host-service") &&
      event.responseCode === "SERVFAIL"
    )
      servfail++;
    if (event.phase !== "finished") continue;
    const decision = decisions.get(flowKey(event));
    if (!decision || decision.sequence >= event.sequence)
      return { kind: "not-transient", reason: "audit-unreadable" };
    if (decision.decision !== "allow" || decision.channel !== channel) continue;
    if (event.endReason === "idle-timeout") idleTimeouts++;
    else if (event.result === "connect-failed" || event.result === "timeout")
      connectFailed++;
  }

  // A guest can leave a connection idle. Record idle timeouts only as context
  // for independently observed DNS or connection failures.
  return servfail || connectFailed
    ? {
        kind: "network-transient",
        evidence: { servfail, connectFailed, idleTimeouts, window },
      }
    : { kind: "not-transient", reason: "no-network-failure" };
}

/**
 * Query one invocation in the open audit store. The query may scan matching
 * rows, but only loads a bounded tail and its matching connection decisions.
 */
export function readTransientNetworkEvidence(
  audit: Pick<SqliteAudit, "readNetworkEvents"> | undefined,
  invocationId: string,
  gatewayQuarantined: boolean | undefined,
): NetworkAuditEvidence | undefined {
  if (!audit) return undefined;
  try {
    return {
      invocationId,
      gatewayQuarantined,
      ...audit.readNetworkEvents(invocationId),
    };
  } catch {
    return undefined;
  }
}

export interface RetryHistory {
  readonly stageRetries: number;
  /** Cumulative stage retry waits across the task, excluding runs and host pauses. */
  readonly totalWaitMs: number;
}

const retryDelays = [30_000, 120_000] as const;
const waitCapMs = 600_000;

export function nextRetry(
  history: Omit<RetryHistory, "totalWaitMs"> & { totalWaitMs: unknown },
  now: number,
) {
  const waitMs = retryDelays[history.stageRetries];
  if (
    waitMs === undefined ||
    !Number.isFinite(now) ||
    typeof history.totalWaitMs !== "number" ||
    !Number.isFinite(history.totalWaitMs) ||
    history.totalWaitMs < 0 ||
    history.totalWaitMs + waitMs > waitCapMs
  )
    return null;
  return { waitMs, retryAt: now + waitMs };
}

export interface NetworkPause {
  readonly waitMs: number;
  readonly probeAt: number;
}

/** Keep one pause per host, independent of stage retry budgets. Throws for non-finite now. */
export function pauseForNetwork(
  now: number,
  previous?: NetworkPause,
): NetworkPause {
  if (!Number.isFinite(now))
    throw new RangeError("Network pause time must be finite");
  const waitMs = previous ? Math.min(2 * previous.waitMs, waitCapMs) : 15_000;
  return { waitMs, probeAt: now + waitMs };
}

/** Probe the provider from the host. Rejects non-finite now before probing. */
export async function probeNetworkPause(
  pause: NetworkPause,
  now: number,
  probe: () => boolean | Promise<boolean>,
): Promise<NetworkPause | null> {
  if (!Number.isFinite(now))
    throw new RangeError("Network pause time must be finite");
  if (now < pause.probeAt) return pause;
  try {
    if (await probe()) return null;
  } catch {
    // A failed probe keeps the host paused.
  }
  return pauseForNetwork(now, pause);
}
