import { WorkplaceAdmissionClosed } from "./workplace-update-control.ts";
import { SandboxRuntimeError } from "../sandbox-runtime.ts";
import {
  CONCIERGE_RECYCLE_ABORT,
  type ConciergeLifecycleStatus,
  type ConciergeSessionOptions,
  type ConciergeSessionResult,
  type RestartError,
} from "./concierge-recycle.ts";
import type { ConciergeTerminalHub } from "./concierge-terminal.ts";
import type { OrchestratorStore } from "./store.ts";

export const DEFAULT_CONCIERGE_IDLE_MINUTES = 10;

export function createOnDemandConcierge(options: {
  terminal: ConciergeTerminalHub;
  store: Pick<
    OrchestratorStore,
    "workflowWrite" | "hasOnDemandConciergeHistory"
  >;
  signal: AbortSignal;
  launch: (session: ConciergeSessionOptions) => Promise<ConciergeSessionResult>;
  idleMs: number;
  initialResume?: boolean;
  now?: () => number;
  canStart?: () => boolean;
  schedule?: (poll: () => void, ms: number) => () => void;
}) {
  const { terminal, store, signal, launch, idleMs, now = Date.now } = options;
  const schedule =
    options.schedule ??
    ((poll, ms) => {
      const timer = setTimeout(poll, ms);
      timer.unref();
      return () => clearTimeout(timer);
    });
  let cancelRetry: (() => void) | undefined;
  function retryQueuedStart() {
    if (cancelRetry || signal.aborted) return;
    cancelRetry = schedule(() => {
      cancelRetry = undefined;
      if (terminal.hasOnDemandInput && options.canStart?.() === false)
        retryQueuedStart();
      else if (terminal.hasOnDemandInput) start();
    }, 250);
  }
  signal.addEventListener("abort", () => cancelRetry?.(), { once: true });
  let resume =
    options.initialResume === true || store.hasOnDemandConciergeHistory();
  let status: ConciergeLifecycleStatus = {
    state: "stopped",
    automaticSignalEnabled: false,
    errorCode: "concierge-idle",
  };
  let active:
    | {
        stop: AbortController;
        sessionId?: string;
        newSession: boolean;
        finished: Promise<ConciergeSessionResult>;
      }
    | undefined;

  function startFresh() {
    const error = start();
    if (error) {
      status = { ...status, errorCode: error };
      return false;
    }
    terminal.announceNewSession();
    return true;
  }

  function newSession(): RestartError | undefined {
    if (signal.aborted) return "workplace-stopping";
    if (options.canStart?.() === false) return "workplace-drain-active";
    if (status.errorCode === "concierge-cleanup-required")
      return "concierge-cleanup-required";
    if (active?.newSession) return "concierge-not-stopped";
    try {
      store.workflowWrite((_db, audit) =>
        audit.append("concierge.new-session", "project", "project", {
          origin: { kind: "operator", channel: "operator-ui" },
          previousSessionId: active?.sessionId ?? null,
          wasRunning: status.state === "running",
          discardedDrafts: terminal.queuedDraftCount,
        }),
      );
    } catch {
      return "write-failed";
    }

    resume = false;
    terminal.discardQueuedInput("new-session");
    if (!active) {
      startFresh();
      return undefined;
    }
    active.newSession = true;
    status = { state: "recycling", automaticSignalEnabled: false };
    terminal.beginIdleShutdown();
    if (!active.stop.signal.aborted) active.stop.abort(CONCIERGE_RECYCLE_ABORT);
    return undefined;
  }

  function start(repair?: {
    executionId: string;
    ready(ready: boolean): void;
  }): RestartError | undefined {
    if (signal.aborted) return "workplace-stopping";
    if (active) return "concierge-not-stopped";
    if (options.canStart?.() === false) {
      if (!repair) retryQueuedStart();
      return "workplace-drain-active";
    }
    if (status.errorCode === "concierge-cleanup-required")
      return "concierge-cleanup-required";
    try {
      store.workflowWrite((_db, audit) =>
        audit.append("concierge.on-demand-start", "project", "project", {
          resume,
          ...(repair && {
            origin: "repair",
            repairExecutionId: repair.executionId,
          }),
        }),
      );
    } catch {
      terminal.discardQueuedInput("terminal-stopped");
      return "write-failed";
    }

    status = { state: "recycling", automaticSignalEnabled: false };
    terminal.prepareOnDemand();
    const stop = new AbortController();
    const sessionSignal = AbortSignal.any([signal, stop.signal]);
    let cancelIdle: (() => void) | undefined;
    let repairTimedOut = false;
    const cancelRepairDeadline =
      repair &&
      schedule(() => {
        if (sessionSignal.aborted) return;
        repairTimedOut = true;
        stop.abort(CONCIERGE_RECYCLE_ABORT);
      }, 2 * 60_000);
    let idled = false;
    let readyAt: number | undefined;
    const requestedResume = resume;
    function checkIdle() {
      if (sessionSignal.aborted) return;
      const { lastInputAt, lastOutputAt } = terminal.activity;
      const untilIdle = idleMs - (now() - Math.max(lastInputAt, lastOutputAt));
      if (untilIdle > 0 || terminal.hasOnDemandInput) {
        cancelIdle = schedule(checkIdle, untilIdle > 0 ? untilIdle : idleMs);
        return;
      }
      try {
        store.workflowWrite((_db, audit) =>
          audit.append("concierge.on-demand-idle", "project", "project", {
            sessionId: active?.sessionId ?? null,
            idleMs,
          }),
        );
      } catch {
        cancelIdle = schedule(checkIdle, idleMs);
        return;
      }
      idled = true;
      status = { state: "recycling", automaticSignalEnabled: false };
      terminal.beginIdleShutdown();
      stop.abort(CONCIERGE_RECYCLE_ABORT);
    }

    const finished = Promise.resolve()
      .then(() => {
        sessionSignal.throwIfAborted();
        return launch({
          signal: sessionSignal,
          resume: requestedResume,
          recycleHandoffDue: () => undefined,
          onSession(id) {
            if (active?.stop === stop) active.sessionId = id;
          },
          onSandboxStarted() {},
          onEventChannel() {},
          onRunnerDrain() {},
          onTerminalReady() {
            sessionSignal.throwIfAborted();
            store.workflowWrite((_db, audit) =>
              audit.append("concierge.on-demand-ready", "project", "project", {
                sessionId: active?.sessionId ?? null,
                ...(repair && { repairExecutionId: repair.executionId }),
              }),
            );
            resume = true;
            readyAt = now();
            status = { state: "running", automaticSignalEnabled: false };
            terminal.notice("terminal-ready");
            cancelRepairDeadline?.();
            repair?.ready(true);
            cancelIdle = schedule(checkIdle, idleMs);
          },
          onTerminalEnded() {
            cancelIdle?.();
            if (readyAt !== undefined) terminal.beginIdleShutdown();
          },
        });
      })
      .catch((error: unknown): ConciergeSessionResult => ({
        outcome: "failed",
        exitCode: null,
        code:
          error instanceof WorkplaceAdmissionClosed
            ? error.code
            : error instanceof SandboxRuntimeError && error.cleanupFailed
              ? "concierge-cleanup-required"
              : readyAt !== undefined
                ? "concierge-session-failed"
                : "concierge-start-failed",
      }))
      .then((result) => {
        const newSession = active?.newSession === true;
        active = undefined;
        cancelRepairDeadline?.();
        cancelIdle?.();
        const paused = result.code === "workplace-drain-active";
        const replaceExpired =
          result.code === "lifetime-expired" &&
          readyAt !== undefined &&
          terminal.hasOnDemandInput;
        // The repair deadline bounds the repair attempt. Queued operator input
        // keeps its own deadline and can wake an ordinary session after cleanup.
        const retryAfterRepair =
          repairTimedOut && readyAt === undefined && terminal.hasOnDemandInput;
        const restartForInput = idled || replaceExpired || retryAfterRepair;
        const cleanupFailed =
          result.code === "cleanup-failed" ||
          result.code === "concierge-cleanup-required";
        if (cleanupFailed) terminal.disableOnDemand();
        const retryFresh =
          !repair &&
          !newSession &&
          requestedResume &&
          !sessionSignal.aborted &&
          result.exitCode !== null &&
          result.exitCode !== 0 &&
          (readyAt === undefined || now() - readyAt < 15_000);
        if (retryFresh) resume = false;
        status = {
          state: "stopped",
          automaticSignalEnabled: false,
          errorCode: cleanupFailed
            ? "concierge-cleanup-required"
            : restartForInput || newSession || paused
              ? "concierge-idle"
              : retryFresh
                ? "concierge-resume-failed"
                : (result.code ??
                  (result.outcome === "failed" ||
                  (repair && readyAt === undefined)
                    ? readyAt === undefined
                      ? "concierge-start-failed"
                      : "concierge-session-failed"
                    : "concierge-idle")),
          ...(retryFresh && { retryFresh: true }),
        };
        const canRestart = !cleanupFailed && !signal.aborted;
        const restartFresh = newSession && canRestart;
        // The reset already discarded the old queue. Keep any input sent since.
        terminal.stopSession(
          canRestart && (restartForInput || newSession || paused),
          !restartFresh,
        );
        if (restartFresh) {
          if (!startFresh()) terminal.notice("concierge-idle");
        } else if (paused && canRestart) retryQueuedStart();
        else if (restartForInput && canRestart && terminal.hasOnDemandInput)
          start();
        repair?.ready(false);
        return result;
      });
    active = { stop, finished, newSession: false };
    return undefined;
  }

  const canRepair = () =>
    !signal.aborted &&
    !active &&
    resume &&
    status.state === "stopped" &&
    status.errorCode !== undefined &&
    !["concierge-idle", "concierge-cleanup-required"].includes(
      status.errorCode,
    );

  return {
    status: (): ConciergeLifecycleStatus => ({
      ...status,
      nextStart: resume ? "resume" : "fresh",
    }),
    start: () => start(),
    repair: {
      available: canRepair,
      async restart(executionId: string) {
        if (!canRepair()) return false;
        const ready = Promise.withResolvers<boolean>();
        if (start({ executionId, ready: ready.resolve })) return false;
        return ready.promise;
      },
    },
    newSession,
    async close() {
      return await active?.finished;
    },
  };
}
