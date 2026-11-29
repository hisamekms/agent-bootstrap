import { parseConciergeArgs } from "./concierge.ts";
import {
  createConciergeTerminalHub,
  type ConciergeTerminalHub,
} from "./concierge-terminal.ts";
import { startDevBridge } from "./dev-bridge.ts";
import { listenOperatorApi } from "./operator-api.ts";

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

export async function runWorkplace<T>(
  options: Omit<Parameters<typeof listenOperatorApi>[0], "terminal">,
  run: (
    terminal: ConciergeTerminalHub,
    stopOperatorWrites: () => Promise<void>,
  ) => Promise<T>,
  dev?: Pick<
    Parameters<typeof startDevBridge>[0],
    "allowHostChecks" | "port" | "allowOrigin"
  > & {
    loadAssets(): Promise<Parameters<typeof startDevBridge>[0]["assets"]>;
    printUrl(url: string): void;
  },
) {
  const terminal = createConciergeTerminalHub();
  const api = await listenOperatorApi({ ...options, terminal });
  let bridge: ReturnType<typeof startDevBridge> | undefined;
  try {
    if (dev) {
      bridge = startDevBridge({
        api: api.path,
        assets: await dev.loadAssets(),
        allowHostChecks: dev.allowHostChecks === true,
        ...(dev.port === undefined ? {} : { port: dev.port }),
        ...(dev.allowOrigin === undefined
          ? {}
          : { allowOrigin: dev.allowOrigin }),
      });
      dev.printUrl(bridge.url);
      if (bridge.remoteUrl) dev.printUrl(bridge.remoteUrl);
    }
    return await run(terminal, api.stopWrites);
  } finally {
    try {
      await api.stopWrites();
      await options.environment?.close();
    } finally {
      try {
        await bridge?.close(true);
      } finally {
        await api.close();
      }
    }
  }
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
