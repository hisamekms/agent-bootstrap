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

const excludedFailures = new Set<StageFailure["failureClass"]>([
  "auth",
  "usage-limit",
  "prompt-too-long",
  "max-turns",
  "credential-leak",
  "path-violation",
  "timeout",
]);
const tailWindowMs = 30_000;

export function classifyTransientFailure(
  failure: StageFailure,
  audit: NetworkAuditEvidence | undefined,
  endedAtMs: number,
): TransientFailure {
  if (
    failure.outcome !== "failed" ||
    failure.runCode != null ||
    failure.timedOut !== false ||
    excludedFailures.has(failure.failureClass)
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

  const providerFlows = new Map<string, number>();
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
    if (
      event.phase === "decided" &&
      event.decision === "allow" &&
      event.channel === "provider-egress"
    )
      providerFlows.set(flowKey(event), event.sequence);
  }

  const window = { fromMs: endedAtMs - tailWindowMs, toMs: endedAtMs };
  let servfail = 0;
  let connectFailed = 0;
  let idleTimeouts = 0;
  for (const event of audit.events) {
    const at = Date.parse(event.recordedAt);
    if (at < window.fromMs || at > window.toMs) continue;
    if (
      event.phase === "dns" &&
      event.decision === "allow" &&
      event.responseCode === "SERVFAIL"
    )
      servfail++;
    if (event.phase !== "finished") continue;
    const decision = providerFlows.get(flowKey(event));
    if (decision === undefined || decision >= event.sequence) continue;
    if (event.endReason === "idle-timeout") idleTimeouts++;
    else if (event.result === "connect-failed" || event.result === "timeout")
      connectFailed++;
  }

  return servfail || connectFailed || idleTimeouts
    ? {
        kind: "network-transient",
        evidence: { servfail, connectFailed, idleTimeouts, window },
      }
    : { kind: "not-transient", reason: "no-network-failure" };
}

/**
 * Query the host's open audit store without reopening or scanning the database.
 * An unreadable, invalid, or over-limit snapshot supplies no evidence.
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
      events: audit.readNetworkEvents(invocationId),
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

export function nextRetry(history: RetryHistory, now: number) {
  const waitMs = retryDelays[history.stageRetries];
  if (
    waitMs === undefined ||
    !Number.isFinite(now) ||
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

/** Keep one pause per host. Stage retry budgets are independent of this state. */
export function pauseForNetwork(
  now: number,
  previous?: NetworkPause,
): NetworkPause {
  const waitMs = previous ? Math.min(2 * previous.waitMs, waitCapMs) : 15_000;
  return { waitMs, probeAt: now + waitMs };
}

/** The caller supplies a host-side resolution probe for its provider name. */
export async function probeNetworkPause(
  pause: NetworkPause,
  now: number,
  probe: () => boolean | Promise<boolean>,
): Promise<NetworkPause | null> {
  if (now < pause.probeAt) return pause;
  try {
    if (await probe()) return null;
  } catch {
    // A failed probe keeps the host paused.
  }
  return pauseForNetwork(now, pause);
}
