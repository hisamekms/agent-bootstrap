import type { AuditInput } from "../audit.ts";
import { isSandboxCancellation } from "../sandbox-runtime.ts";
import type {
  ConciergeTerminalHub,
  SignalBlockReason,
} from "./concierge-terminal.ts";
import { newSignalId, type ConciergeEventChannel } from "./concierge-events.ts";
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
  | "workplace-drain-active"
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
            terminal.beginStartup();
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
                cancelTimer = schedule(
                  () => poll(deadline),
                  Math.max(0, open - now()),
                );
              },
              onEventChannel(next) {
                if (endedAt === undefined) channel = next;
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
              },
              onTerminalEnded() {
                abortPaste("session-ended");
                endedAt = now();
                channel = undefined;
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
            channel = undefined;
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
