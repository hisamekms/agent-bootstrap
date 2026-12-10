import type { AuditInput } from "../audit.ts";
import { isSandboxCancellation } from "../sandbox-runtime.ts";
import type {
  ConciergeTerminalHub,
  SignalBlockReason,
} from "./concierge-terminal.ts";
import {
  conciergeEventLine,
  newSignalId,
  type ConciergeEventChannel,
} from "./concierge-events.ts";
import type { ScreenUntrustedReason } from "./terminal-screen.ts";
import { lifetimeHandoffWindow, type HandoffDue } from "./memory.ts";
import type { OrchestratorStore } from "./store.ts";

const minute = 60_000;
const earlyStopMs = 10 * minute;
const retryMinMs = 30_000;
const retryMaxMs = 15 * minute;
const echoWaitMs = 5000;
const echoSettleMs = 500;
const quietMs = 30_000;
const failurePollMs = 15_000;
const monitorDeliveryMs = 3 * minute;
const monitorPollMs = 5_000;
const failureVerifyPollMs = 250;
const failureRetryMs = 5 * minute;
// Leave the Concierge a quiet period after one wake-up before the next.
const failureSpacingMs = 2 * minute;
// Tell the operator when a due task-failure signal stays blocked this long.
const failureStuckMs = 5 * minute;

export const CONCIERGE_RECYCLE_ABORT = Symbol("Concierge recycle");

export type RecycleReason = "lifetime" | "backend-expired" | "manual-retry";

export const SIGNAL_ABORT_REASONS = [
  "operator-input",
  "dialog-marker",
  "echo-unverified",
  "terminal-unavailable",
  "handoff-unavailable",
  "cutoff",
  "paste-failed",
  "submit-failed",
  "session-ended",
  "screen-untrusted",
  "monitor-undelivered",
  "monitor-write-failed",
  "signal-covered",
] as const;

export type SignalAbortReason = (typeof SIGNAL_ABORT_REASONS)[number];

/** Why a due task-failure signal waits, besides the terminal's own blocks. */
export const TASK_FAILURE_WAIT_REASONS = [
  "operator-active",
  "output-active",
  "concierge-executing",
  "signal-failed",
] as const;

export type TaskFailureSignalBlockReason =
  SignalBlockReason | (typeof TASK_FAILURE_WAIT_REASONS)[number];

export interface ConciergeLifecycleStatus {
  state: "running" | "recycling" | "stopped";
  automaticSignalEnabled: boolean;
  monitor?: {
    armed: boolean;
    armedUntil?: string;
    lastDelivery?: "monitor" | "paste";
  };
  lastSignalOutcome?: "submitted" | `aborted:${SignalAbortReason}`;
  signalAbortCounts?: Partial<Record<SignalAbortReason, number>>;
  signalBlockReasons?: SignalBlockReason[];
  screenUntrustedReason?: ScreenUntrustedReason;
  /** Why a due task-failure signal has not reached the Concierge yet. */
  taskFailureSignalBlockReasons?: (
    TaskFailureSignalBlockReason | SignalAbortReason
  )[];
  /** Set once a due task-failure signal has waited five minutes undelivered. */
  taskFailureSignalStuckSince?: string;
  lastRecycle?: { at: string; result: "succeeded" | "failed" };
  errorCode?: string;
  nextRetryAt?: string;
  staleCode?: boolean;
  waitingFor?: "tasks";
  freshConversation?: boolean;
  retryFresh?: boolean;
  nextStart?: "resume" | "fresh";
}

export type RestartError =
  | "concierge-not-stopped"
  | "concierge-new-session-unsupported"
  | "concierge-retry-later"
  | "concierge-cleanup-required"
  | "concierge-drain-pending"
  | "workplace-stopping"
  | "write-failed";

export interface ConciergeSessionOptions {
  signal: AbortSignal;
  resume: boolean;
  /** The recycle that started this session; absent for the first launch. */
  recycleReason?: RecycleReason;
  recycleHandoffDue(): HandoffDue | undefined;
  onSession(id: string): void;
  onSandboxStarted(startedAt: number, lifetimeMs: number): void;
  onEventChannel(
    channel: ConciergeEventChannel | undefined,
    setupFailed?: boolean,
  ): void;
  onTerminalReady(): void;
  onTerminalEnded(): void;
  onRunnerDrain(drain: Promise<void>, lifetimeExpired: boolean): void;
}

export interface ConciergeSessionResult {
  outcome: NonNullable<AuditInput["outcome"]>;
  exitCode: number | null;
  code?: string;
}

type Journal = Pick<
  OrchestratorStore,
  | "recordConciergeLifecycle"
  | "recordConciergeSignal"
  | "recordConciergeSignalBlocked"
  | "hasRunningConciergeExecution"
  | "hasRunningExecution"
  | "conciergeHandoffVersion"
> &
  // Task-failure wake-ups (ADR 0004). Absent in journals without them.
  Partial<
    Pick<
      OrchestratorStore,
      | "conciergeTaskFailureSignalDue"
      | "recordConciergeTaskFailureSignal"
      | "conciergeTaskFailureSignalDelivered"
      | "conciergeTaskFailureSignalCovered"
    >
  >;

type Attempt = { reason: RecycleReason; previous?: string };

interface ControllerOptions {
  signal: AbortSignal;
  terminal: ConciergeTerminalHub;
  store: Journal;
  launch(options: ConciergeSessionOptions): Promise<ConciergeSessionResult>;
  staleCode?(): Promise<boolean | undefined>;
  mode: string;
  initialResume?: boolean;
  canSignal?(): boolean;
  clock?: {
    now(): number;
    schedule(callback: () => void, ms: number): () => void;
  };
}

const systemClock = {
  now: Date.now,
  schedule(callback: () => void, ms: number) {
    const timer = setTimeout(callback, ms);
    return () => clearTimeout(timer);
  },
};

export function createConciergeRecycleController({
  signal,
  terminal,
  store,
  launch,
  staleCode,
  mode,
  initialResume = false,
  canSignal = () => true,
  clock = systemClock,
}: ControllerOptions) {
  const { now, schedule } = clock;
  const iso = (at: number) => new Date(at).toISOString();
  const automaticSignalEnabled = mode === "auto";
  let channel: ConciergeEventChannel | undefined;
  let lastFailureDelivery: "monitor" | "paste" | undefined;
  let status: ConciergeLifecycleStatus = {
    state: "recycling",
    automaticSignalEnabled,
  };
  let previousSessionId: string | undefined;
  let hasAttached = false;
  let retryFresh = false;
  let drainPending = false;
  let cancelCodeCheck: (() => void) | undefined;
  let retryAt = 0;
  let retryDelay = retryMinMs;
  let retry: ((attempt: Attempt) => void) | undefined;
  const stopped = Promise.withResolvers<void>();
  const onStop = () => stopped.resolve();
  function refreshCode() {
    if (!staleCode || signal.aborted) return;
    cancelCodeCheck = schedule(refreshCode, 10 * minute);
    void Promise.resolve()
      .then(staleCode)
      .then(
        (stale) => {
          if (stale !== undefined) status = { ...status, staleCode: stale };
        },
        () => {},
      );
  }

  function begin(reason: RecycleReason, previous?: string): Attempt {
    store.recordConciergeLifecycle("begin", reason, previous);
    status = { ...status, state: "recycling" };
    terminal.beginRecycle();
    return { reason, ...(previous && { previous }) };
  }

  function endFailure(attempt: Attempt, errorCode: string): string {
    try {
      store.recordConciergeLifecycle("end", attempt.reason, attempt.previous, {
        errorCode,
      });
      return errorCode;
    } catch {
      return "concierge-recycle-audit-failed";
    }
  }

  function failed(code: string, recycle: boolean) {
    const at = now();
    retryAt = at + retryDelay;
    retryDelay = Math.min(retryMaxMs, retryDelay * 2);
    status = {
      ...status,
      state: "stopped",
      errorCode: code,
      retryFresh,
      nextRetryAt: iso(retryAt),
      ...(recycle && { lastRecycle: { at: iso(at), result: "failed" } }),
    };
    terminal.stopSession();
  }

  return {
    status(): ConciergeLifecycleStatus {
      if (!channel) return status;
      const until = channel.armedUntil();
      return {
        ...status,
        monitor: {
          armed: until !== undefined,
          ...(until !== undefined && { armedUntil: iso(until) }),
          ...(lastFailureDelivery && { lastDelivery: lastFailureDelivery }),
        },
      };
    },
    restart(): RestartError | undefined {
      if (signal.aborted) return "workplace-stopping";
      if (drainPending) return "concierge-drain-pending";
      if (status.errorCode === "concierge-cleanup-required")
        return status.errorCode;
      if (!retry || status.state !== "stopped") return "concierge-not-stopped";
      if (now() < retryAt) return "concierge-retry-later";
      try {
        retry(begin("manual-retry", previousSessionId));
      } catch {
        failed("concierge-recycle-audit-failed", true);
        return "write-failed";
      }
    },
    async run(): Promise<ConciergeSessionResult> {
      let attempt: Attempt | undefined;
      signal.addEventListener("abort", onStop, { once: true });
      refreshCode();
      try {
        while (!signal.aborted) {
          const sessionAbort = new AbortController();
          const sessionSignal = AbortSignal.any([signal, sessionAbort.signal]);
          const currentAttempt = attempt;
          attempt = undefined;
          let readyAt: number | undefined;
          let endedAt: number | undefined;
          let sessionId: string | undefined;
          const blockReasons = new Set<SignalBlockReason>();
          let due: HandoffDue | undefined;
          let cancelTimer: (() => void) | undefined;
          let verifying:
            { id: string; until: number; baseline: number } | undefined;
          let signalWait:
            { until: number; baseline: number; handoffAt?: number } | undefined;
          let failureVerifying: { id: string; until: number } | undefined;
          let monitorWaiting: { id: string; until: number } | undefined;
          let monitorSetupFailed = false;
          let failureRetryAt = 0;
          // One due episode: from a due signal until it is submitted or no
          // longer due.
          const failureBlockReasons = new Set<
            TaskFailureSignalBlockReason | SignalAbortReason
          >();
          let failureBlockedSince: number | undefined;
          let failureStuckNotified = false;
          let handoffOpenAt = Infinity;
          let cancelFailureTimer: (() => void) | undefined;
          const freshRetry =
            currentAttempt?.reason === "manual-retry" && retryFresh;
          const resume = currentAttempt
            ? !freshRetry &&
              (currentAttempt.reason !== "manual-retry" || hasAttached)
            : initialResume;
          const planned: { attempt?: Attempt; errorCode?: string } = {};
          let errorCode: string | undefined;
          let attemptFinished = false;
          let result: ConciergeSessionResult | undefined;

          function stopSession(recycle: boolean) {
            if (recycle) {
              try {
                planned.attempt = begin("lifetime", sessionId);
              } catch {
                planned.errorCode = "concierge-recycle-audit-failed";
              }
            }
            if (!planned.attempt) terminal.stopSession();
            due = undefined;
            sessionAbort.abort(
              planned.attempt ? CONCIERGE_RECYCLE_ABORT : undefined,
            );
          }

          function recordAbort(reason: SignalAbortReason): boolean {
            if (!verifying || !sessionId) return false;
            const { id } = verifying;
            verifying = undefined;
            due = undefined;
            const screenReason =
              reason === "screen-untrusted"
                ? terminal.screenUntrustedReason
                : undefined;
            status = {
              ...status,
              ...(screenReason && { screenUntrustedReason: screenReason }),
              lastSignalOutcome: `aborted:${reason}`,
              signalAbortCounts: {
                ...status.signalAbortCounts,
                [reason]: (status.signalAbortCounts?.[reason] ?? 0) + 1,
              },
            };
            try {
              store.recordConciergeSignal(
                sessionId,
                id,
                "aborted",
                reason,
                screenReason,
              );
              return true;
            } catch {
              return false;
            }
          }

          function abortPaste(reason: SignalAbortReason) {
            terminal.abortLifecycleSignal(recordAbort(reason));
          }

          function recordFailureAbort(reason: SignalAbortReason): boolean {
            if (!failureVerifying || !sessionId) return false;
            const { id } = failureVerifying;
            failureVerifying = undefined;
            failureRetryAt = now() + failureRetryMs;
            showFailureWait(reason);
            try {
              store.recordConciergeTaskFailureSignal?.(
                sessionId,
                id,
                "aborted",
                reason,
                "paste",
              );
              return true;
            } catch {
              return false;
            }
          }

          function abortFailurePaste(reason: SignalAbortReason) {
            terminal.abortLifecycleSignal(recordFailureAbort(reason));
          }

          function clearFailureWait() {
            failureBlockReasons.clear();
            failureBlockedSince = undefined;
            failureStuckNotified = false;
            const {
              taskFailureSignalBlockReasons: _reasons,
              taskFailureSignalStuckSince: _stuck,
              ...prior
            } = status;
            status = prior;
          }

          function showFailureWait(
            reason: TaskFailureSignalBlockReason | SignalAbortReason,
          ): boolean {
            if (failureBlockReasons.has(reason)) return false;
            failureBlockReasons.add(reason);
            status = {
              ...status,
              taskFailureSignalBlockReasons: [...failureBlockReasons],
            };
            return true;
          }

          // Record each reason once per due episode, even if the write fails.
          function noteFailureWait(reason: TaskFailureSignalBlockReason) {
            if (!showFailureWait(reason)) return;
            try {
              const screenReason =
                reason === "screen-untrusted"
                  ? terminal.screenUntrustedReason
                  : undefined;
              store.recordConciergeSignalBlocked(
                sessionId!,
                reason,
                screenReason,
                "task-failure",
              );
            } catch {}
          }

          /** Why a due signal waits now, or false when it can be pasted. */
          function failureWaitReason(
            at: number,
          ): TaskFailureSignalBlockReason | false {
            const { lastInputAt, lastOutputAt } = terminal.activity;
            if (at - lastInputAt < 2 * minute) return "operator-active";
            if (at - lastOutputAt < quietMs) return "output-active";
            if (store.hasRunningConciergeExecution(sessionId!))
              return "concierge-executing";
            return terminal.lifecycleSignalBlock ?? false;
          }

          function checkFailureStuck(at: number) {
            if (
              failureStuckNotified ||
              failureBlockedSince === undefined ||
              at - failureBlockedSince < failureStuckMs
            )
              return;
            failureStuckNotified = true;
            status = {
              ...status,
              taskFailureSignalStuckSince: iso(failureBlockedSince),
            };
            try {
              terminal.notice("task-failure-signal-stuck");
            } catch {}
          }

          function abortMonitor(
            id: string,
            reason: "undelivered" | "write-failed",
          ) {
            monitorWaiting = undefined;
            const code = `monitor-${reason}` as const;
            try {
              store.recordConciergeTaskFailureSignal!(
                sessionId!,
                id,
                "aborted",
                code,
                "monitor",
              );
            } catch {}
            channel?.disarm(reason);
            clearMonitor();
            failureBlockedSince ??= now();
            showFailureWait(code);
          }

          function clearMonitor() {
            try {
              channel?.clear();
            } catch {}
          }

          function publishMonitor(
            at: number,
            activeChannel: ConciergeEventChannel,
          ) {
            const id = newSignalId();
            const refs =
              store.recordConciergeTaskFailureSignal!(
                sessionId!,
                id,
                "pending",
                undefined,
                "monitor",
              ) ?? [];
            try {
              activeChannel.publish(conciergeEventLine(id, refs));
              store.recordConciergeTaskFailureSignal!(
                sessionId!,
                id,
                "submitted",
                undefined,
                "monitor",
              );
            } catch {
              abortMonitor(id, "write-failed");
              return;
            }
            monitorWaiting = { id, until: at + monitorDeliveryMs };
          }

          function startFailurePolling() {
            if (
              !cancelFailureTimer &&
              readyAt !== undefined &&
              endedAt === undefined &&
              (automaticSignalEnabled || channel || monitorSetupFailed) &&
              store.conciergeTaskFailureSignalDue
            )
              cancelFailureTimer = schedule(failurePoll, failurePollMs);
          }

          // Wake the Concierge after new Task failures while recovery actions
          // are on, outside the handoff window.
          function failurePoll() {
            if (sessionSignal.aborted || !sessionId || endedAt !== undefined)
              return;
            const at = now();
            let next = at + failurePollMs;
            try {
              if (failureVerifying) {
                next = at + failureVerifyPollMs;
                let verification: ReturnType<
                  ConciergeTerminalHub["lifecycleSignalVerification"]
                > = "waiting";
                let settledAt = Infinity;
                try {
                  settledAt = terminal.activity.lastOutputAt + echoSettleMs;
                  verification = terminal.lifecycleSignalVerification();
                } catch {
                  // Keep polling until the PTY display is known.
                }
                const settledEcho =
                  verification === "echoed" && at >= settledAt;
                if (!canSignal()) abortFailurePaste("handoff-unavailable");
                else if (
                  verification !== "waiting" &&
                  verification !== "echoed"
                )
                  abortFailurePaste(verification);
                else if (
                  at > failureVerifying.until ||
                  (!settledEcho && at >= failureVerifying.until)
                )
                  abortFailurePaste("echo-unverified");
                else if (settledEcho) {
                  const { id } = failureVerifying;
                  try {
                    if (
                      store.conciergeTaskFailureSignalCovered?.(sessionId, id)
                    ) {
                      abortFailurePaste("signal-covered");
                    } else if (
                      now() - terminal.activity.lastOutputAt <
                      echoSettleMs
                    ) {
                      if (now() >= failureVerifying.until)
                        abortFailurePaste("echo-unverified");
                    } else {
                      next = at + failurePollMs;
                      store.recordConciergeTaskFailureSignal?.(
                        sessionId,
                        id,
                        "submitted",
                        undefined,
                        "paste",
                      );
                      terminal.submitLifecycleSignal();
                      failureVerifying = undefined;
                      failureRetryAt = at + failureSpacingMs;
                      lastFailureDelivery = "paste";
                      clearFailureWait();
                    }
                  } catch {
                    abortFailurePaste("submit-failed");
                  }
                }
              } else if (monitorWaiting) {
                const { id, until } = monitorWaiting;
                if (
                  store.conciergeTaskFailureSignalDelivered?.(sessionId, id)
                ) {
                  monitorWaiting = undefined;
                  clearMonitor();
                  failureRetryAt = at + failureSpacingMs;
                  lastFailureDelivery = "monitor";
                  clearFailureWait();
                } else if (at >= until) {
                  abortMonitor(id, "undelivered");
                } else {
                  next = at + monitorPollMs;
                }
              } else if (
                (automaticSignalEnabled || channel || monitorSetupFailed) &&
                at < handoffOpenAt &&
                at >= failureRetryAt &&
                canSignal()
              ) {
                if (!store.conciergeTaskFailureSignalDue?.()) {
                  if (
                    failureBlockReasons.size ||
                    failureBlockedSince !== undefined
                  )
                    clearFailureWait();
                } else if (channel && channel.armedUntil() !== undefined) {
                  publishMonitor(at, channel);
                  if (monitorWaiting) next = at + monitorPollMs;
                } else if (
                  !verifying &&
                  !signalWait &&
                  !terminal.signalPending
                ) {
                  const wait = failureWaitReason(at);
                  failureBlockedSince ??= at;
                  if (wait) {
                    noteFailureWait(wait);
                  } else {
                    const id = newSignalId();
                    store.recordConciergeTaskFailureSignal!(
                      sessionId,
                      id,
                      "pending",
                      undefined,
                      "paste",
                    );
                    failureVerifying = { id, until: at + echoWaitMs };
                    terminal.pasteLifecycleSignal(
                      id,
                      recordFailureAbort,
                      "task-failure",
                    );
                    next = at + failureVerifyPollMs;
                  }
                }
              }
            } catch {
              failureBlockedSince ??= at;
              if (failureVerifying) abortFailurePaste("paste-failed");
              else noteFailureWait("signal-failed");
              failureRetryAt = at + failureRetryMs;
            }
            if (!failureVerifying) checkFailureStuck(at);
            cancelFailureTimer = schedule(
              failurePoll,
              Math.max(0, next - now()),
            );
          }

          function poll(deadline: number) {
            if (sessionSignal.aborted || !sessionId) return;
            const at = now();
            const cutoff = deadline - 3 * minute;
            if (at >= cutoff) {
              abortPaste("cutoff");
              stopSession(true);
              return;
            }

            const signalAllowed = canSignal();
            if (!automaticSignalEnabled)
              due = signalAllowed
                ? { reason: "recycle", deadline: iso(deadline) }
                : undefined;
            let nextPollAt = at + 1000;
            if (verifying) {
              let verification: ReturnType<
                ConciergeTerminalHub["lifecycleSignalVerification"]
              > = "waiting";
              let settledAt = Infinity;
              try {
                settledAt = terminal.activity.lastOutputAt + echoSettleMs;
                verification = terminal.lifecycleSignalVerification();
              } catch {
                // Continue polling until we can establish what the PTY displayed.
              }
              const settledEcho = verification === "echoed" && at >= settledAt;
              if (!signalAllowed) {
                abortPaste("handoff-unavailable");
              } else if (
                verification !== "waiting" &&
                verification !== "echoed"
              ) {
                abortPaste(verification);
              } else if (
                at > verifying.until ||
                (!settledEcho && at >= verifying.until)
              ) {
                abortPaste("echo-unverified");
              } else if (settledEcho) {
                const { id, baseline } = verifying;
                try {
                  store.recordConciergeSignal(sessionId, id, "submitted");
                  terminal.submitLifecycleSignal();
                } catch {
                  abortPaste("submit-failed");
                  stopSession(true);
                  return;
                }
                verifying = undefined;
                const {
                  signalBlockReasons: _blocks,
                  screenUntrustedReason: _screen,
                  ...prior
                } = status;
                status = { ...prior, lastSignalOutcome: "submitted" };
                signalWait = { until: at + 3 * minute, baseline };
              } else if (verification === "echoed") {
                nextPollAt = settledAt;
              }
            } else {
              let baseline: number | undefined;
              // Read failures mean we cannot establish idleness on this poll.
              try {
                const { lastInputAt, lastOutputAt } = terminal.activity;
                if (signalWait) {
                  if (
                    at < signalWait.until &&
                    signalWait.handoffAt === undefined &&
                    store.conciergeHandoffVersion(sessionId) >
                      signalWait.baseline
                  )
                    signalWait.handoffAt = at;
                  if (
                    (at >= signalWait.until ||
                      (signalWait.handoffAt !== undefined &&
                        at - Math.max(lastOutputAt, signalWait.handoffAt) >=
                          quietMs)) &&
                    !store.hasRunningExecution()
                  ) {
                    stopSession(true);
                    return;
                  }
                } else if (
                  automaticSignalEnabled &&
                  !failureVerifying &&
                  !status.signalAbortCounts &&
                  signalAllowed &&
                  at - lastInputAt >= 2 * minute &&
                  at - lastOutputAt >= quietMs &&
                  !store.hasRunningConciergeExecution(sessionId)
                ) {
                  const block = terminal.lifecycleSignalBlock;
                  if (!block) {
                    baseline = store.conciergeHandoffVersion(sessionId);
                  } else if (!blockReasons.has(block)) {
                    const screenReason =
                      block === "screen-untrusted"
                        ? terminal.screenUntrustedReason
                        : undefined;
                    // Report each reason once, even if the audit write fails.
                    blockReasons.add(block);
                    status = {
                      ...status,
                      signalBlockReasons: [...blockReasons],
                      ...(screenReason && {
                        screenUntrustedReason: screenReason,
                      }),
                    };
                    store.recordConciergeSignalBlocked(
                      sessionId,
                      block,
                      screenReason,
                    );
                  }
                }
              } catch {}
              if (baseline !== undefined) {
                const id = newSignalId();
                try {
                  // Commit both authorization records before writing their PTY input.
                  store.recordConciergeSignal(sessionId, id);
                  verifying = { id, until: at + echoWaitMs, baseline };
                  due = {
                    reason: "recycle",
                    deadline: iso(deadline),
                    signalId: id,
                  };
                  terminal.pasteLifecycleSignal(id, recordAbort);
                } catch {
                  abortPaste("paste-failed");
                  stopSession(true);
                  return;
                }
              }
            }
            const next = Math.min(
              nextPollAt,
              cutoff,
              verifying?.until ?? Infinity,
            );
            cancelTimer = schedule(
              () => poll(deadline),
              Math.max(0, next - now()),
            );
          }

          try {
            if (currentAttempt) {
              try {
                store.recordConciergeLifecycle(
                  "start",
                  currentAttempt.reason,
                  currentAttempt.previous,
                );
              } catch {
                errorCode = "concierge-recycle-audit-failed";
                throw new Error(errorCode);
              }
            }
            sessionSignal.throwIfAborted();
            result = await launch({
              signal: sessionSignal,
              resume,
              ...(currentAttempt && { recycleReason: currentAttempt.reason }),
              onRunnerDrain(drain, lifetimeExpired) {
                drainPending = true;
                if (
                  !signal.aborted &&
                  (status.state === "recycling" ||
                    (lifetimeExpired &&
                      readyAt !== undefined &&
                      (endedAt ?? now()) - readyAt >= earlyStopMs))
                )
                  status = {
                    ...status,
                    state: "recycling",
                    waitingFor: "tasks",
                  };
                const settled = () => {
                  drainPending = false;
                  const { waitingFor: _waiting, ...rest } = status;
                  status = rest;
                };
                void drain.then(settled, settled);
              },
              recycleHandoffDue: () => due,
              onSession(id) {
                previousSessionId = sessionId = id;
                blockReasons.clear();
                const {
                  signalAbortCounts: _aborts,
                  signalBlockReasons: _blocks,
                  taskFailureSignalBlockReasons: _failureBlocks,
                  taskFailureSignalStuckSince: _failureStuck,
                  screenUntrustedReason,
                  ...prior
                } = status;
                status = {
                  ...prior,
                  ...(prior.lastSignalOutcome === "aborted:screen-untrusted" &&
                    screenUntrustedReason && { screenUntrustedReason }),
                };
              },
              onSandboxStarted(at, lifetime) {
                const deadline = at + lifetime;
                // Include the time spent attaching the PTY.
                const open = deadline - lifetimeHandoffWindow(lifetime);
                handoffOpenAt = open;
                cancelTimer = schedule(
                  () => poll(deadline),
                  Math.max(0, open - now()),
                );
              },
              onEventChannel(next, setupFailed = false) {
                if (endedAt !== undefined) return;
                channel = next;
                monitorSetupFailed = setupFailed;
                startFailurePolling();
              },
              onTerminalReady() {
                sessionSignal.throwIfAborted();
                hasAttached = true;
                readyAt = now();
                if (currentAttempt) {
                  try {
                    store.recordConciergeLifecycle(
                      "end",
                      currentAttempt.reason,
                      currentAttempt.previous,
                      { sessionId: sessionId! },
                    );
                    attemptFinished = true;
                  } catch {
                    planned.errorCode = "concierge-recycle-audit-failed";
                    stopSession(false);
                    return;
                  }
                }
                const {
                  errorCode: _error,
                  nextRetryAt: _retry,
                  retryFresh: _retryFresh,
                  freshConversation: _fresh,
                  ...prior
                } = status;
                status = {
                  ...prior,
                  state: "running",
                  ...(freshRetry && { freshConversation: true }),
                  ...(currentAttempt && {
                    lastRecycle: { at: iso(now()), result: "succeeded" },
                  }),
                };
                if (freshRetry) retryFresh = false;
                if (currentAttempt) terminal.finishRecycle();
                else terminal.notice("terminal-ready");
                startFailurePolling();
              },
              onTerminalEnded() {
                abortPaste("session-ended");
                abortFailurePaste("session-ended");
                cancelFailureTimer?.();
                endedAt = now();
                monitorWaiting = undefined;
                channel = undefined;
                lastFailureDelivery = undefined;
                cancelTimer?.();
                due = undefined;
              },
            });
          } catch (error) {
            if (!isSandboxCancellation(error, sessionSignal))
              errorCode ??=
                readyAt === undefined
                  ? "concierge-start-failed"
                  : "concierge-session-failed";
          } finally {
            cancelTimer?.();
            cancelFailureTimer?.();
            monitorWaiting = undefined;
            channel = undefined;
            lastFailureDelivery = undefined;
            due = undefined;
          }

          const ranLongEnough =
            readyAt !== undefined &&
            (endedAt ?? now()) - readyAt >= earlyStopMs;
          attempt = planned.attempt;
          errorCode = planned.errorCode ?? errorCode;
          if (
            result?.code === "cleanup-failed" ||
            result?.code === "concierge-cleanup-required" ||
            result?.code === "concierge-session-failed" ||
            result?.code === "concierge-drain-failed" ||
            result?.code === "concierge-drain-pending"
          )
            errorCode = result.code;
          const nonzeroExit = result?.exitCode != null && result.exitCode !== 0;
          if (
            !sessionSignal.aborted &&
            resume &&
            readyAt !== undefined &&
            !ranLongEnough &&
            nonzeroExit
          ) {
            retryFresh = true;
            errorCode ??= "concierge-resume-failed";
          }
          if (currentAttempt && !attemptFinished) {
            const endError = endFailure(
              currentAttempt,
              errorCode ??
                (signal.aborted
                  ? "workplace-stopping"
                  : attempt
                    ? "concierge-replaced-before-ready"
                    : (result?.code ?? "concierge-start-failed")),
            );
            if (
              endError !== "workplace-stopping" &&
              endError !== "concierge-replaced-before-ready"
            )
              errorCode = endError;
          }
          if (attempt && (signal.aborted || errorCode)) {
            const endError = endFailure(
              attempt,
              errorCode ?? "workplace-stopping",
            );
            if (endError !== "workplace-stopping") errorCode = endError;
            attempt = undefined;
          }
          if (signal.aborted)
            return errorCode
              ? { outcome: "failed", exitCode: null, code: errorCode }
              : { outcome: "cancelled", exitCode: null };
          const cleanExit =
            !errorCode &&
            result?.code === undefined &&
            result?.outcome === "ok" &&
            result.exitCode === 0 &&
            !sessionSignal.aborted;
          if (ranLongEnough) retryDelay = retryMinMs;
          if (attempt) continue;
          if (
            !errorCode &&
            result?.code === "lifetime-expired" &&
            ranLongEnough
          ) {
            try {
              attempt = begin("backend-expired", sessionId);
              continue;
            } catch {
              errorCode = "concierge-recycle-audit-failed";
            }
          }

          const restart = Promise.withResolvers<void>();
          const requested: { attempt?: Attempt } = {};
          retry = (next) => {
            requested.attempt = next;
            restart.resolve();
          };
          if (cleanExit) {
            retryAt = 0;
            const { nextRetryAt: _retry, ...prior } = status;
            status = {
              ...prior,
              state: "stopped",
              errorCode: "concierge-exited",
            };
            terminal.stopSession();
          } else {
            failed(
              errorCode ??
                result?.code ??
                (readyAt === undefined
                  ? "concierge-start-failed"
                  : "concierge-session-failed"),
              !!(currentAttempt && !attemptFinished) ||
                sessionSignal.aborted ||
                planned.attempt !== undefined ||
                (errorCode !== undefined &&
                  result?.code === "lifetime-expired"),
            );
          }
          await Promise.race([stopped.promise, restart.promise]);
          retry = undefined;
          attempt = requested.attempt;
          if (signal.aborted && attempt) {
            const error = endFailure(attempt, "workplace-stopping");
            if (error !== "workplace-stopping")
              return { outcome: "failed", exitCode: null, code: error };
          }
        }
        return { outcome: "cancelled", exitCode: null };
      } finally {
        cancelCodeCheck?.();
        signal.removeEventListener("abort", onStop);
      }
    },
  };
}
