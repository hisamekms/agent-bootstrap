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

export const CONCIERGE_MONITOR_ARMED_MS = 28 * 60_000;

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
    refs.length <= 8 &&
    refs.every((ref) => taskRefPattern.test(ref))
  );
}

export function conciergeEventLine(
  signalId: string,
  refs: readonly string[],
): string {
  if (refs.some((ref) => /[\r\n]/.test(ref) || !taskRefPattern.test(ref)))
    throw new Error("Invalid Concierge event");
  const line = ["task-failure", signalId, ...refs.slice(0, 8)].join(" ");
  if (!isLifecycleSignalId(signalId) || !isConciergeEventLine(line))
    throw new Error("Invalid Concierge event");
  return line;
}

export class ConciergeMonitorError extends Error {
  readonly code: "monitor-token-mismatch" | "audit-unavailable";

  constructor(code: ConciergeMonitorError["code"]) {
    super(code);
    this.code = code;
  }
}

type DisarmReason = "undelivered" | "write-failed";

export interface ConciergeEventChannel {
  readonly dir: string;
  armedUntil(): number | undefined;
  acknowledge(token: string): { armedUntil: string };
  disarm(reason: DisarmReason): void;
  publish(line: string): void;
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
  return {
    dir,
    armedUntil() {
      return until !== undefined && now() < until ? until : undefined;
    },
    acknowledge(received) {
      if (received !== token)
        throw new ConciergeMonitorError("monitor-token-mismatch");
      const next = now() + CONCIERGE_MONITOR_ARMED_MS;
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
    },
    publish(line) {
      if (!isConciergeEventLine(line))
        throw new Error("Invalid Concierge event");
      write("latest", `${line}\n`);
    },
  };
}
