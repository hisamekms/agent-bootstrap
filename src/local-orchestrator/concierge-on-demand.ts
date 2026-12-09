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
  let resume =
    options.initialResume === true || store.hasOnDemandConciergeHistory();
  let status: ConciergeLifecycleStatus = {
    state: "stopped",
    automaticSignalEnabled: false,
    errorCode: "concierge-idle",
  };
  let active: Promise<ConciergeSessionResult> | undefined;

  function start(): RestartError | undefined {
    if (signal.aborted) return "workplace-stopping";
    if (active) return "concierge-not-stopped";
    if (status.errorCode === "concierge-cleanup-required")
      return "concierge-cleanup-required";
    try {
      store.workflowWrite((_db, audit) =>
        audit.append("concierge.on-demand-start", "project", "project", {
          resume,
        }),
      );
    } catch {
      return "write-failed";
    }

    status = { state: "recycling", automaticSignalEnabled: false };
    terminal.prepareOnDemand();
    const idleStop = new AbortController();
    const sessionSignal = AbortSignal.any([signal, idleStop.signal]);
    let cancelIdle: (() => void) | undefined;
    let sessionId: string | undefined;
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
            sessionId: sessionId ?? null,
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
      idleStop.abort(CONCIERGE_RECYCLE_ABORT);
    }

    active = Promise.resolve()
      .then(() =>
        launch({
          signal: sessionSignal,
          resume: requestedResume,
          recycleHandoffDue: () => undefined,
          onSession(id) {
            sessionId = id;
          },
          onSandboxStarted() {},
          onEventChannel() {},
          onRunnerDrain() {},
          onTerminalReady() {
            sessionSignal.throwIfAborted();
            store.workflowWrite((_db, audit) =>
              audit.append("concierge.on-demand-ready", "project", "project", {
                sessionId: sessionId ?? null,
              }),
            );
            resume = true;
            readyAt = now();
            status = { state: "running", automaticSignalEnabled: false };
            terminal.notice("terminal-ready");
            cancelIdle = schedule(checkIdle, idleMs);
          },
          onTerminalEnded() {
            cancelIdle?.();
          },
        }),
      )
      .catch((error: unknown): ConciergeSessionResult => ({
        outcome: "failed",
        exitCode: null,
        code:
          error instanceof SandboxRuntimeError && error.cleanupFailed
            ? "concierge-cleanup-required"
            : readyAt !== undefined
              ? "concierge-session-failed"
              : "concierge-start-failed",
      }))
      .then((result) => {
        active = undefined;
        cancelIdle?.();
        const cleanupFailed =
          result.code === "cleanup-failed" ||
          result.code === "concierge-cleanup-required";
        if (cleanupFailed) terminal.disableOnDemand();
        const retryFresh =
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
            : idled
              ? "concierge-idle"
              : retryFresh
                ? "concierge-resume-failed"
                : (result.code ?? "concierge-idle"),
          ...(retryFresh && { retryFresh: true }),
        };
        const restart = idled && !cleanupFailed && !signal.aborted;
        terminal.stopSession(restart);
        if (restart && terminal.hasOnDemandInput) start();
        return result;
      });
    return undefined;
  }

  return {
    status: () => status,
    start,
    async close() {
      return await active;
    },
  };
}
