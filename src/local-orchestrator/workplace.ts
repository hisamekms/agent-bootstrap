import { createOnDemandConcierge } from "./concierge-on-demand.ts";
import { lifetimeHandoffDue, type HandoffDue } from "./memory.ts";
import { createDeviceRegistry } from "../operator-ui/push/devices.ts";
import { createPushNotifier } from "../operator-ui/push/notifier.ts";
import type { PushFetch } from "../operator-ui/push/send.ts";
import { loadOrCreateVapidKeys } from "../operator-ui/push/vapid.ts";
import {
  parseConciergeArgs,
  parseConciergeMode,
  workplaceCodeRevision,
} from "./concierge.ts";
import {
  createConciergeRecycleController,
  type ConciergeSessionOptions,
  type ConciergeSessionResult,
} from "./concierge-recycle.ts";
import {
  createConciergeTerminalHub,
  type ConciergeTerminalHub,
} from "./concierge-terminal.ts";
import { parseAllowedOrigin, startDevBridge } from "./dev-bridge.ts";
import {
  countHumanWaits,
  createHumanWaitDigestPoll,
  readHumanWaitSummary,
} from "./inbox.ts";
import { listenOperatorApi } from "./operator-api.ts";
import type { InvestigatorOptions } from "./investigator-runtime.ts";

export function parseWorkplaceArgs(args: readonly string[]) {
  const flags = parseConciergeArgs(args, true);
  if (
    !flags.target ||
    flags.run ||
    "volumeShell" in flags ||
    (!flags.devBridge &&
      (flags.devBridgeHostChecks ||
        flags.devBridgePort !== undefined ||
        flags.devBridgeAllowOrigin !== undefined))
  )
    throw new Error("Invalid workplace arguments");
  return {
    ...flags,
    target: flags.target,
    devBridge: flags.devBridge === true,
    devBridgeHostChecks: flags.devBridgeHostChecks === true,
  };
}

type WorkplaceOptions = Parameters<typeof listenOperatorApi>[0] & {
  humanWaitDigestTimes?: () => readonly string[] | undefined;
};
type WorkplaceBridge = Pick<
  Parameters<typeof startDevBridge>[0],
  "allowHostChecks" | "port" | "allowOrigin"
> & {
  loadAssets(): Promise<Parameters<typeof startDevBridge>[0]["assets"]>;
  printUrl(url: string): void;
  pushFetch?: PushFetch;
};

export async function runWorkplace<T>(
  options: WorkplaceOptions,
  run: (
    terminal: ConciergeTerminalHub,
    stopOperatorWrites: () => Promise<void>,
    workplaceHandoffDue: () => HandoffDue | undefined,
    onSandboxStarted: (startedAt: number, lifetimeMs: number) => void,
    canSignal: () => boolean,
  ) => Promise<T>,
  dev?: WorkplaceBridge,
) {
  const terminal = options.terminal ?? createConciergeTerminalHub();
  let writesStopped = false;
  let handoffDeadline = 0;
  let conciergeLifetime: { startedAt: number; lifetimeMs: number } | undefined;
  const workplace = options.workplace;
  const workplaceHandoffDue = (): HandoffDue | undefined =>
    Date.now() < handoffDeadline
      ? {
          reason: "workplace-stop",
          deadline: new Date(handoffDeadline).toISOString(),
        }
      : undefined;
  const devices =
    dev?.allowOrigin === undefined
      ? undefined
      : (() => {
          const { origin } = parseAllowedOrigin(dev.allowOrigin);
          const keys = loadOrCreateVapidKeys(options.stateDirectory);
          const stopping = () =>
            writesStopped || options.workplace?.signal.aborted === true;
          const registry = createDeviceRegistry({
            store: options.store,
            stopping,
          });
          const notifier = createPushNotifier({
            registry,
            keys,
            subject: origin,
            fetch: dev.pushFetch ?? globalThis.fetch,
            stopping,
            readBadgeCount: () => countHumanWaits(options),
            readDigestSummary: (now) => readHumanWaitSummary(options, now),
          });
          return {
            registry,
            notifier,
            vapidPublicKey: keys.publicKey,
            stopping,
          };
        })();
  const pollDigest = createHumanWaitDigestPoll(
    options,
    options.humanWaitDigestTimes,
  );
  let api: Awaited<ReturnType<typeof listenOperatorApi>> | undefined;
  let bridge: ReturnType<typeof startDevBridge> | undefined;
  try {
    api = await listenOperatorApi({
      ...options,
      humanWaitReminderStages:
        options.humanWaitReminderStages ?? (() => undefined),
      ...(workplace && {
        workplace: {
          ...workplace,
          requestHandoff() {
            handoffDeadline = Date.now() + 5 * 60_000;
          },
        },
      }),
      terminal,
      memoryLifetimeHandoffDue: () => {
        if (
          conciergeLifetime &&
          !writesStopped &&
          !workplace?.signal.aborted &&
          (!options.conciergeLifecycle ||
            options.conciergeLifecycle()?.state === "running")
        )
          return lifetimeHandoffDue(
            conciergeLifetime.startedAt,
            conciergeLifetime.lifetimeMs,
            Date.now(),
          );
      },
      ...(devices
        ? {
            observeInbox(items, reminders) {
              devices.notifier.observe(items, reminders);
              devices.notifier.observeAuthNotices(
                options.authNotices?.(Date.now()) ?? [],
              );
              if (!writesStopped && !workplace?.signal.aborted) {
                const digest = pollDigest();
                if (digest) devices.notifier.sendDigest(digest);
              }
            },
            observeInboxActive: devices.notifier.active,
          }
        : {}),
    });
    if (dev) {
      bridge = startDevBridge({
        api: api.path,
        assets: await dev.loadAssets(),
        allowHostChecks: dev.allowHostChecks === true,
        ...(devices ? { devices } : {}),
        ...(dev.port === undefined ? {} : { port: dev.port }),
        ...(dev.allowOrigin === undefined
          ? {}
          : { allowOrigin: dev.allowOrigin }),
      });
      dev.printUrl(bridge.url);
      if (bridge.remoteUrl) dev.printUrl(bridge.remoteUrl);
    }
    const stopWrites = api.stopWrites;
    return await run(
      terminal,
      () => {
        writesStopped = true;
        devices?.notifier.close();
        return stopWrites();
      },
      workplaceHandoffDue,
      (startedAt, lifetimeMs) => {
        conciergeLifetime = { startedAt, lifetimeMs };
      },
      () =>
        !writesStopped && !workplace?.signal.aborted && !workplaceHandoffDue(),
    );
  } finally {
    writesStopped = true;
    devices?.notifier.close();
    try {
      await api?.stopWrites();
      await options.environment?.close();
    } finally {
      try {
        await bridge?.close(true);
      } finally {
        await api?.close();
      }
    }
  }
}

export function runRecyclingWorkplace(
  options: WorkplaceOptions & {
    workplace: NonNullable<WorkplaceOptions["workplace"]>;
    bootstrapRoot: string;
    mode?: ReturnType<typeof parseConciergeMode>;
    initialResume?: boolean;
    onDemand?: {
      idleMs: number;
      runScheduler: (
        signal: AbortSignal,
        repair: NonNullable<InvestigatorOptions["workplaceRepair"]>,
      ) => Promise<ConciergeSessionResult>;
    };
  },
  launch: (
    session: ConciergeSessionOptions & {
      terminal: ConciergeTerminalHub;
      stopOperatorWrites: () => Promise<void>;
      workplaceHandoffDue: () => HandoffDue | undefined;
    },
  ) => Promise<ConciergeSessionResult>,
  dev?: WorkplaceBridge,
) {
  const {
    bootstrapRoot,
    mode = "auto",
    initialResume,
    onDemand,
    ...api
  } = options;
  let interactive: ReturnType<typeof createOnDemandConcierge> | undefined;
  const terminal = createConciergeTerminalHub({
    managed: true,
    ...(onDemand && {
      onDemand: () => {
        const result = interactive?.start();
        if (
          !interactive ||
          (result &&
            result !== "concierge-not-stopped" &&
            result !== "workplace-drain-active")
        )
          throw new Error(result ?? "terminal-unavailable");
      },
    }),
  });
  const staleCode = workplaceCodeRevision(bootstrapRoot);
  let controller:
    ReturnType<typeof createConciergeRecycleController> | undefined;
  return runWorkplace(
    {
      ...api,
      terminal,
      conciergeLifecycle: () => interactive?.status() ?? controller?.status(),
      restartConcierge: () =>
        interactive
          ? interactive.start()
          : controller
            ? controller.restart()
            : "concierge-not-stopped",
      ...(onDemand && {
        newConciergeSession: () =>
          interactive ? interactive.newSession() : "concierge-not-stopped",
      }),
    },
    async (
      _terminal,
      stopOperatorWrites,
      workplaceHandoffDue,
      onSandboxStarted,
      canSignal,
    ) => {
      if (onDemand) {
        const shutdown = new AbortController();
        const signal = AbortSignal.any([api.workplace.signal, shutdown.signal]);
        interactive = createOnDemandConcierge({
          terminal,
          store: api.store,
          signal,
          idleMs: onDemand.idleMs,
          ...(api.workplaceUpdate && {
            canStart: api.workplaceUpdate.canStart,
          }),
          ...(initialResume !== undefined && { initialResume }),
          launch: (session) =>
            launch({
              ...session,
              terminal,
              stopOperatorWrites,
              workplaceHandoffDue: () => undefined,
            }),
        });
        try {
          return await onDemand.runScheduler(signal, interactive.repair);
        } finally {
          shutdown.abort();
          await interactive.close();
          await stopOperatorWrites();
        }
      }
      controller = createConciergeRecycleController({
        terminal,
        store: api.store,
        signal: api.workplace.signal,
        staleCode,
        mode,
        ...(initialResume !== undefined && { initialResume }),
        canSignal,
        launch: (session) =>
          launch({
            ...session,
            terminal,
            stopOperatorWrites,
            workplaceHandoffDue,
            onSandboxStarted(startedAt, lifetimeMs) {
              onSandboxStarted(startedAt, lifetimeMs);
              session.onSandboxStarted(startedAt, lifetimeMs);
            },
          }),
      });
      try {
        const result = await controller.run();
        terminal.exit({ exitCode: result.exitCode });
        return result;
      } finally {
        await stopOperatorWrites();
      }
    },
    dev,
  );
}

type Listener = () => void;

export const workplaceSignalExitCodes = {
  SIGINT: 130,
  SIGTERM: 143,
  SIGHUP: 129,
} as const;
export const workplaceSignals = Object.keys(workplaceSignalExitCodes) as Array<
  keyof typeof workplaceSignalExitCodes
>;

// Allow the Concierge runner's six-minute drain plus VM removal and audit flush.
const workplaceShutdownMs = 8 * 60_000;

export function openWorkplaceLifeline() {
  // IPC can be disconnected by either side. A pending filesystem read on
  // a separate inherited descriptor can hold the launcher open until EOF.
  return {
    onClose(listener: Listener) {
      if (process.connected) process.once("disconnect", listener);
      else queueMicrotask(listener);
    },
    close() {
      if (process.connected) process.disconnect();
    },
  };
}

/** Keep the first stop request and allow the normal shutdown to finish. */
export function workplaceStop(
  signals: {
    on(event: NodeJS.Signals, listener: Listener): unknown;
    off(event: NodeJS.Signals, listener: Listener): unknown;
  },
  onShutdownTimeout: (code: number) => void,
  lifeline?: {
    onClose(listener: Listener): void;
    close(): void;
  },
  shutdownMs = workplaceShutdownMs,
) {
  const controller = new AbortController();
  let exitCode: number | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  const stop = (code: number) => {
    if (disposed || exitCode !== undefined) return;
    exitCode = code;
    deadline = setTimeout(() => onShutdownTimeout(code || 1), shutdownMs);
    controller.abort();
  };
  const listeners = workplaceSignals.map((signal) => {
    const listener = () => stop(workplaceSignalExitCodes[signal]);
    signals.on(signal, listener);
    return { signal, listener };
  });
  // A closed parent lifeline requests shutdown even if the CLI was killed.
  lifeline?.onClose(() => stop(workplaceSignalExitCodes.SIGTERM));
  return {
    signal: controller.signal,
    stop() {
      stop(0);
    },
    get exitCode() {
      return exitCode;
    },
    dispose() {
      disposed = true;
      clearTimeout(deadline);
      for (const { signal, listener } of listeners)
        signals.off(signal, listener);
      lifeline?.close();
    },
  };
}
