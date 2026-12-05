import { randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isLifecycleSignalId } from "./memory.ts";
import type { OrchestratorStore } from "./store.ts";

export {
  CONCIERGE_EVENTS_GUEST,
  CONCIERGE_MONITOR_TIMEOUT_MS,
  CONCIERGE_WATCH_COMMAND,
  conciergeWatchInstall,
  conciergeWatchScript,
} from "../concierge-events-guest.ts";

export const CONCIERGE_MONITOR_ARMED_MS = 25 * 60_000;
export const CONCIERGE_MONITOR_MAX_UNDELIVERED = 3;
export const CONCIERGE_MONITOR_READY_PATTERN = "^[a-p]{32}-[0-9]{10}$";

export function newSignalId(): string {
  return Array.from(randomBytes(16), (byte) =>
    String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)),
  ).join("");
}

const taskRefPattern = /^G[0-9]{1,9}-[0-9]{1,9}$/;

export function isConciergeEventLine(line: string): boolean {
  if (Buffer.byteLength(line) > 200 || /[\r\n]/.test(line)) return false;
  const [kind, id, ...refs] = line.split(" ");
  return (
    kind === "task-failure" &&
    id !== undefined &&
    isLifecycleSignalId(id) &&
    refs.every((ref) => taskRefPattern.test(ref))
  );
}

export function conciergeEventLine(
  signalId: string,
  refs: readonly string[],
): string {
  if (refs.some((ref) => /[\r\n]/.test(ref) || !taskRefPattern.test(ref)))
    throw new Error("Invalid Concierge event");
  if (!isLifecycleSignalId(signalId))
    throw new Error("Invalid Concierge event");
  let line = `task-failure ${signalId}`;
  // Valid IDs and refs are ASCII, so their character and byte counts agree.
  for (const ref of refs) {
    if (line.length + 1 + ref.length > 200) break;
    line += ` ${ref}`;
  }
  return line;
}

export class ConciergeMonitorError extends Error {
  readonly code:
    | "monitor-token-mismatch"
    | "monitor-clock-skew"
    | "monitor-expired"
    | "monitor-disabled"
    | "audit-unavailable";

  constructor(code: ConciergeMonitorError["code"]) {
    super(code);
    this.code = code;
  }
}

type DisarmReason = "undelivered" | "write-failed";

export interface ConciergeEventChannel {
  readonly dir: string;
  armedUntil(): number | undefined;
  acknowledge(ready: string): { armedUntil: string };
  disarm(reason: DisarmReason): void;
  delivered(): void;
  publish(line: string): void;
  clear(): void;
}

export function createConciergeEventChannel({
  dir,
  sessionId,
  store,
  now = Date.now,
  token = newSignalId(),
}: {
  dir: string;
  sessionId: string;
  store: Pick<OrchestratorStore, "recordConciergeMonitor">;
  now?: () => number;
  token?: string;
}): ConciergeEventChannel {
  if (!isLifecycleSignalId(token)) throw new Error("Invalid Monitor token");
  mkdirSync(dir, { mode: 0o755 });
  chmodSync(dir, 0o755);

  function write(name: string, value: string) {
    const temp = join(dir, `.tmp-${newSignalId()}`);
    try {
      writeFileSync(temp, value, { mode: 0o644, flag: "wx" });
      chmodSync(temp, 0o644);
      renameSync(temp, join(dir, name));
    } finally {
      rmSync(temp, { force: true });
    }
  }

  write("token", token);
  let until: number | undefined;
  let undelivered = 0;
  let disabled = false;
  return {
    dir,
    armedUntil() {
      return until !== undefined && now() < until ? until : undefined;
    },
    acknowledge(ready) {
      if (disabled) throw new ConciergeMonitorError("monitor-disabled");
      if (
        ready.length !== 43 ||
        !new RegExp(CONCIERGE_MONITOR_READY_PATTERN).test(ready) ||
        ready.slice(0, 32) !== token
      )
        throw new ConciergeMonitorError("monitor-token-mismatch");
      const at = now();
      const start = Number(ready.slice(33)) * 1000;
      if (start > at + 60_000)
        throw new ConciergeMonitorError("monitor-clock-skew");
      const next = Math.min(start, at) + CONCIERGE_MONITOR_ARMED_MS;
      if (next <= at) throw new ConciergeMonitorError("monitor-expired");
      const armedUntil = new Date(next).toISOString();
      try {
        store.recordConciergeMonitor(sessionId, "armed", { armedUntil });
      } catch {
        until = undefined;
        throw new ConciergeMonitorError("audit-unavailable");
      }
      until = next;
      return { armedUntil };
    },
    disarm(reason) {
      until = undefined;
      try {
        store.recordConciergeMonitor(sessionId, "disarmed", { reason });
      } catch {}
      if (
        reason === "undelivered" &&
        !disabled &&
        ++undelivered >= CONCIERGE_MONITOR_MAX_UNDELIVERED
      ) {
        disabled = true;
        try {
          store.recordConciergeMonitor(sessionId, "disabled", {
            reason: "rearm-limit",
          });
        } catch {}
      }
    },
    delivered() {
      undelivered = 0;
    },
    publish(line) {
      if (!isConciergeEventLine(line))
        throw new Error("Invalid Concierge event");
      write("latest", `${line}\n`);
    },
    clear() {
      write("latest", "");
    },
  };
}
