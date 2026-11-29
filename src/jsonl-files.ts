import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as asyncFs from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;
const FILE_NAME = /^(\d{4}-\d{2}-\d{2})-(\d{4})\.jsonl(\.partial)?$/u;
// Skip escaped backslashes and reject line breaks even inside JSON strings.
const NEWLINE = /[\r\n]|(?:^|[^\\])(?:\\\\)*\\(?:[nr]|u000[ad])/iu;
const CREATE =
  fs.constants.O_WRONLY |
  fs.constants.O_CREAT |
  fs.constants.O_EXCL |
  fs.constants.O_NOFOLLOW;
const READ =
  fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

type JsonlFs = Pick<
  typeof fs,
  | "closeSync"
  | "fstatSync"
  | "fsyncSync"
  | "lstatSync"
  | "mkdirSync"
  | "openSync"
  | "readSync"
  | "readdirSync"
  | "renameSync"
  | "unlinkSync"
> & {
  writeSync(fd: number, data: Buffer): number;
};

type LockProbe = {
  readonly hostname: () => string;
  readonly pidNamespace: () => string | undefined;
  readonly processStart: (pid: number) => string | undefined;
  readonly pidAlive: (pid: number) => boolean | undefined;
};

type LockReclaimed = {
  readonly lockPath: string;
  readonly pid: number;
  readonly reason: "pid-exited" | "pid-reused";
};

type LockOptions = {
  readonly lockProbe?: Partial<LockProbe>;
  readonly onLockReclaimed?: (info: LockReclaimed) => void;
};

export type JsonlWriterOptions = LockOptions & {
  readonly maxBytes?: number;
  readonly now?: () => Date;
  readonly fs?: JsonlFs;
};

type JsonlErrorCode =
  | "closed"
  | "disk-full"
  | "directory-budget"
  | "invalid-record"
  | "record-too-large"
  | "unsafe-directory"
  | "writer-locked"
  | "stale-lock"
  | "invalid-lock"
  | "write-failed";

type LockReason =
  | "legacy-format"
  | "other-host"
  | "owner-running"
  | "start-unknown"
  | "pid-unknown"
  | "malformed"
  | "incomplete"
  | "lock-changed"
  | "reclaim-in-progress";

type LockDetails = {
  readonly lockPath: string;
  readonly reason: LockReason;
  readonly pid?: number;
  readonly guardPath?: string;
};

export class JsonlFileError extends Error {
  readonly code: JsonlErrorCode;
  readonly lockPath: string | undefined;
  readonly pid: number | undefined;
  readonly reason: LockReason | undefined;
  guardPath: string | undefined;

  constructor(code: JsonlErrorCode, lock?: LockDetails) {
    const location = lock?.guardPath ?? lock?.lockPath;
    const owner = lock?.pid === undefined ? "" : ` (PID ${lock.pid})`;
    super(
      lock
        ? `JSONL: ${code} (${lock.reason}) at ${location}${owner}`
        : `JSONL: ${code}`,
    );
    this.name = "JsonlFileError";
    this.code = code;
    this.lockPath = lock?.lockPath;
    this.pid = lock?.pid;
    this.reason = lock?.reason;
    this.guardPath = lock?.guardPath;
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function writeError(error: unknown): JsonlFileError {
  if (error instanceof JsonlFileError) return error;
  return new JsonlFileError(
    hasCode(error, "ENOSPC") ? "disk-full" : "write-failed",
  );
}

function directoryChain(dir: string): string[] {
  const path: string[] = [];
  for (let entry = dir; ; entry = dirname(entry)) {
    path.push(entry);
    if (dirname(entry) === entry) return path.reverse();
  }
}

function checkDirectory(stat: fs.Stats | undefined, stickyAllowed: boolean) {
  // Under a trusted sticky ancestor such as /tmp, other users cannot
  // replace entries owned by a trusted user. Check every child in turn.
  if (
    !stat?.isDirectory() ||
    (stat.uid !== 0 && stat.uid !== process.geteuid?.()) ||
    ((stat.mode & 0o022) !== 0 &&
      !(stickyAllowed && (stat.mode & 0o1000) !== 0))
  ) {
    throw new JsonlFileError("unsafe-directory");
  }
}

function checkDirectories(io: JsonlFs, dir: string, create: boolean): void {
  for (const entry of directoryChain(dir)) {
    let stat = io.lstatSync(entry, { throwIfNoEntry: false });
    if (!stat && create) {
      try {
        io.mkdirSync(entry, { mode: 0o700 });
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      stat = io.lstatSync(entry);
    }
    checkDirectory(stat, entry !== dir);
  }
}

const LOCK_FORMAT = "agent-bootstrap.jsonl-writer-lock";
const LOCK_BYTES = 1024;

let ownStart:
  { readonly pid: number; readonly start: string | undefined } | undefined;

function processStart(pid: number): string | undefined {
  // A process start time never changes, so probe this process once.
  if (pid === process.pid) {
    if (ownStart?.pid !== pid) ownStart = { pid, start: probeStart(pid) };
    return ownStart.start;
  }
  return probeStart(pid);
}

function probeStart(pid: number): string | undefined {
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      // The process name may contain spaces and closing parentheses.
      const end = stat.lastIndexOf(")");
      if (end < 0) return undefined;
      const ticks = stat
        .slice(end + 1)
        .trim()
        .split(/\s+/u)[19];
      return ticks && /^\d+$/u.test(ticks) ? `linux:${ticks}` : undefined;
    } catch {
      return undefined;
    }
  }
  const result = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    env: { LC_ALL: "C", TZ: "UTC0", PATH: "/bin:/usr/bin" },
    encoding: "utf8",
    timeout: 2000,
  });
  const start = result.stdout?.trim();
  return result.status === 0 && !result.error && start
    ? `ps:${start}`
    : undefined;
}

function pidAlive(pid: number): boolean | undefined {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasCode(error, "ESRCH")) return false;
    if (hasCode(error, "EPERM")) return true;
    return undefined;
  }
}

function probePidNamespace(): string | undefined {
  if (process.platform !== "linux") return undefined;
  try {
    return fs.readlinkSync("/proc/self/ns/pid") || undefined;
  } catch {
    return undefined;
  }
}

let systemPidNamespace: { value: string | undefined } | undefined;
const defaultProbe: LockProbe = {
  hostname,
  processStart,
  pidAlive,
  pidNamespace: () =>
    (systemPidNamespace ??= { value: probePidNamespace() }).value,
};

type Owner = {
  pid: number;
  host: string;
  start?: string;
  pidns?: string;
};

function validPid(pid: unknown): pid is number {
  return (
    typeof pid === "number" &&
    Number.isInteger(pid) &&
    pid > 0 &&
    pid <= 0x7fff_ffff
  );
}

function parseLock(data: Buffer): Owner | number | undefined {
  let value: string;
  try {
    value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      data,
    );
  } catch {
    return undefined;
  }
  if (/[\r\n]/u.test(value.slice(0, -1))) return undefined;
  if (/^[1-9]\d{0,9}\n$/u.test(value)) {
    const pid = Number(value);
    return validPid(pid) ? pid : undefined;
  }
  try {
    const lock = JSON.parse(value);
    if (
      lock?.format === LOCK_FORMAT &&
      lock.version === 1 &&
      validPid(lock.pid) &&
      typeof lock.host === "string" &&
      lock.host.length > 0 &&
      [lock.start, lock.pidns].every(
        (token) =>
          token === undefined ||
          (typeof token === "string" && token.length > 0),
      )
    )
      return lock;
  } catch {
    // Unrecognized lock records fail closed.
  }
  return undefined;
}

function invalidLock(lockPath: string): JsonlFileError {
  return new JsonlFileError("invalid-lock", { lockPath, reason: "malformed" });
}

function classifyLock(
  lockPath: string,
  data: Buffer,
  host: string,
  probe: LockProbe,
): LockReclaimed {
  if (data.at(-1) !== 0x0a)
    throw new JsonlFileError("writer-locked", {
      lockPath,
      reason: "incomplete",
    });
  const owner = parseLock(data);
  if (owner === undefined) throw invalidLock(lockPath);
  if (typeof owner !== "number") {
    if (owner.host !== host || owner.pidns !== probe.pidNamespace())
      throw new JsonlFileError("stale-lock", {
        lockPath,
        pid: owner.pid,
        reason: "other-host",
      });
  }

  const pid = typeof owner === "number" ? owner : owner.pid;
  const alive = probe.pidAlive(pid);
  if (typeof owner === "number") {
    if (alive === true)
      throw new JsonlFileError("writer-locked", {
        lockPath,
        pid,
        reason: "owner-running",
      });
    throw new JsonlFileError("stale-lock", {
      lockPath,
      pid,
      reason: "legacy-format",
    });
  }
  if (alive === false) return { lockPath, pid, reason: "pid-exited" };
  const start = owner.start === undefined ? undefined : probe.processStart(pid);
  if (start !== undefined && start !== owner.start)
    return { lockPath, pid, reason: "pid-reused" };
  if (alive === undefined)
    throw new JsonlFileError("stale-lock", {
      lockPath,
      pid,
      reason: "pid-unknown",
    });
  throw new JsonlFileError("writer-locked", {
    lockPath,
    pid,
    reason: start === undefined ? "start-unknown" : "owner-running",
  });
}

function lockRecord(host: string, probe: LockProbe): Buffer {
  const json = JSON.stringify({
    format: LOCK_FORMAT,
    version: 1,
    pid: process.pid,
    host,
    start: probe.processStart(process.pid),
    pidns: probe.pidNamespace(),
  });
  return Buffer.from(`${json}\n`);
}

function reclaimInProgress(
  lockPath: string,
  guardPath: string,
): JsonlFileError {
  return new JsonlFileError("writer-locked", {
    lockPath,
    guardPath,
    reason: "reclaim-in-progress",
  });
}

type LockIdentity = Pick<fs.BigIntStats, "dev" | "ino">;
type LockSnapshot = { stat: fs.BigIntStats; data: Buffer };

function sameInode(expected: LockIdentity, current: LockIdentity): boolean {
  return expected.dev === current.dev && expected.ino === current.ino;
}

function sameLockVersion(before: fs.BigIntStats, after: fs.BigIntStats) {
  return (
    sameInode(before, after) &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.mtimeNs === after.mtimeNs
  );
}

function lockChanged(lockPath: string): JsonlFileError {
  return new JsonlFileError("writer-locked", {
    lockPath,
    reason: "lock-changed",
  });
}

function lockSnapshot(
  path: string,
  stat: fs.BigIntStats,
  data: Buffer,
): LockSnapshot {
  if (data.length > LOCK_BYTES) throw invalidLock(path);
  if (data.at(-1) === 0x0a && BigInt(data.length) !== stat.size)
    throw lockChanged(path);
  return { stat, data };
}

function checkSnapshot(
  path: string,
  before: LockSnapshot,
  after: LockSnapshot,
) {
  if (!sameInode(before.stat, after.stat) || !before.data.equals(after.data))
    throw lockChanged(path);
}

function unlinkOwnLock(
  io: JsonlFs,
  path: string,
  identity: LockIdentity,
): void {
  const current = io.lstatSync(path, { bigint: true, throwIfNoEntry: false });
  // A replacement belongs to someone else. Leave it in place.
  if (!current || !sameInode(identity, current)) return;
  try {
    io.unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

function guardCleanupFailure(
  error: unknown,
  guard: string,
  failure?: JsonlFileError,
) {
  const result = failure ?? writeError(error);
  result.guardPath = guard;
  return result;
}

function reportReclaim(options: LockOptions, info: LockReclaimed): void {
  try {
    options.onLockReclaimed?.(info);
  } catch {
    // A diagnostic callback must not interrupt lock acquisition.
  }
}

function inspectLock<T>(
  io: JsonlFs,
  path: string,
  inspect: (snapshot: LockSnapshot) => T,
): T | undefined {
  let fd: number;
  try {
    fd = io.openSync(path, READ);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw invalidLock(path);
  }
  try {
    const buffer = Buffer.alloc(LOCK_BYTES + 1);
    let stat: fs.BigIntStats;
    let length: number;
    try {
      stat = io.fstatSync(fd, { bigint: true });
      if (!stat.isFile() || stat.size > LOCK_BYTES) throw invalidLock(path);
      length = io.readSync(fd, buffer, 0, buffer.length, 0);
    } catch {
      throw invalidLock(path);
    }
    return inspect(lockSnapshot(path, stat, buffer.subarray(0, length)));
  } finally {
    io.closeSync(fd);
  }
}

function writeLine(io: JsonlFs, fd: number, line: Buffer): void {
  if (io.writeSync(fd, line) !== line.length)
    throw new JsonlFileError("write-failed");
}

function tryCreateLock(
  io: JsonlFs,
  path: string,
  record: () => Buffer,
  isGuard = false,
): LockIdentity | undefined {
  let fd: number;
  try {
    fd = io.openSync(path, CREATE, 0o600);
  } catch (error) {
    if (hasCode(error, "EEXIST")) return undefined;
    throw error;
  }
  let identity: LockIdentity | undefined;
  try {
    try {
      identity = io.fstatSync(fd, { bigint: true });
      writeLine(io, fd, record());
    } finally {
      io.closeSync(fd);
    }
  } catch (error) {
    try {
      if (identity) unlinkOwnLock(io, path, identity);
    } catch (cleanupError) {
      if (isGuard)
        throw guardCleanupFailure(cleanupError, path, writeError(error));
    }
    throw error;
  }
  return identity;
}

function acquireLock(
  io: JsonlFs,
  path: string,
  options: LockOptions,
): LockIdentity {
  const probe = { ...defaultProbe, ...options.lockProbe };
  const host = probe.hostname();
  let owner: Buffer | undefined;
  const record = () => (owner ??= lockRecord(host, probe));
  let identity = tryCreateLock(io, path, record);
  if (identity) return identity;

  const before = inspectLock(io, path, (snapshot) => {
    classifyLock(path, snapshot.data, host, probe);
    return snapshot;
  });
  if (!before) {
    identity = tryCreateLock(io, path, record);
    if (!identity) {
      inspectLock(io, path, ({ data }) =>
        classifyLock(path, data, host, probe),
      );
      throw lockChanged(path);
    }
    return identity;
  }

  const guard = `${path}.reclaim`;
  const guardIdentity = tryCreateLock(io, guard, record, true);
  if (!guardIdentity) throw reclaimInProgress(path, guard);
  let reclaimed: LockReclaimed | undefined;
  let failure: JsonlFileError | undefined;
  try {
    reclaimed = inspectLock(io, path, (snapshot) => {
      checkSnapshot(path, before, snapshot);
      const info = classifyLock(path, snapshot.data, host, probe);
      const current = io.lstatSync(path, {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (!current) return undefined;
      if (!sameLockVersion(snapshot.stat, current)) throw lockChanged(path);
      io.unlinkSync(path);
      return info;
    });
    identity = tryCreateLock(io, path, record);
    if (!identity) {
      inspectLock(io, path, ({ data }) =>
        classifyLock(path, data, host, probe),
      );
      throw lockChanged(path);
    }
  } catch (error) {
    failure = writeError(error);
  } finally {
    try {
      unlinkOwnLock(io, guard, guardIdentity);
    } catch (error) {
      failure = guardCleanupFailure(error, guard, failure);
    }
  }
  if (failure) {
    if (identity) {
      try {
        unlinkOwnLock(io, path, identity);
      } catch {
        // Preserve the acquisition failure.
      }
    }
    throw failure;
  }
  if (!identity) throw lockChanged(path);
  if (reclaimed) reportReclaim(options, reclaimed);
  return identity;
}

function encodeRecord(record: object): Buffer {
  let json: string | undefined;
  try {
    json = JSON.stringify(record);
  } catch {
    throw new JsonlFileError("invalid-record");
  }
  if (!json?.startsWith("{") || NEWLINE.test(json)) {
    throw new JsonlFileError("invalid-record");
  }
  return Buffer.from(`${json}\n`, "utf8");
}

function nextFile(names: string[], dir: string, date: string): string {
  let last = 0;
  for (const name of names) {
    const match = FILE_NAME.exec(name);
    if (match?.[1] === date) last = Math.max(last, Number(match[2]));
  }
  if (last >= 9999) throw new JsonlFileError("write-failed");
  return join(
    dir,
    `${date}-${String(last + 1).padStart(4, "0")}.jsonl.partial`,
  );
}

type ActiveFile = {
  readonly fd: number;
  readonly date: string;
  readonly path: string;
  bytes: number;
};

/**
 * Use a canonical output path. Close the writer to release its lock.
 * Audit export uses this uncapped writer and can share a volume with telemetry.
 */
export class JsonlWriter {
  readonly #io: JsonlFs;
  readonly #dir: string;
  readonly #lockPath: string;
  #lockIdentity: LockIdentity | undefined;
  readonly #maxBytes: number;
  readonly #now: () => Date;
  #active: ActiveFile | undefined;
  #closed = false;

  constructor(dir: string, options: JsonlWriterOptions = {}) {
    this.#io = options.fs ?? fs;
    this.#dir = resolve(dir);
    this.#lockPath = join(this.#dir, "writer.lock");
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#now = options.now ?? (() => new Date());
    if (!Number.isSafeInteger(this.#maxBytes) || this.#maxBytes <= 0) {
      throw new RangeError("maxBytes must be a positive safe integer");
    }
    try {
      checkDirectories(this.#io, this.#dir, true);
      this.#lockIdentity = acquireLock(this.#io, this.#lockPath, options);
    } catch (error) {
      throw writeError(error);
    }
  }

  write(record: object): void {
    if (this.#closed) throw new JsonlFileError("closed");
    const line = encodeRecord(record);
    if (line.length > this.#maxBytes)
      throw new JsonlFileError("record-too-large");

    try {
      // Serialization and the injected clock may call user code.
      const date = this.#now().toISOString().split("T")[0];
      if (!date || !/^\d{4}-\d{2}-\d{2}$/u.test(date))
        throw new JsonlFileError("write-failed");
      if (this.#closed) throw new JsonlFileError("closed");
      if (
        this.#active &&
        (this.#active.date !== date ||
          this.#active.bytes + line.length > this.#maxBytes)
      ) {
        this.#finishActive();
      }
      const active = (this.#active ??= this.#openActive(date));
      try {
        writeLine(this.#io, active.fd, line);
      } catch (error) {
        // Keep this file for inspection and start a fresh one on the next write.
        this.#active = undefined;
        try {
          this.#io.closeSync(active.fd);
        } catch {
          // Preserve the original write failure.
        }
        throw error;
      }
      active.bytes += line.length;
    } catch (error) {
      throw writeError(error);
    }
  }

  close({ deferLockRelease = false } = {}): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      try {
        this.#finishActive();
      } finally {
        if (!deferLockRelease) this.releaseLock();
      }
    } catch (error) {
      throw writeError(error);
    }
  }

  /** Release a closed writer's lock after its caller commits a checkpoint. */
  releaseLock(): void {
    if (!this.#closed) throw new JsonlFileError("write-failed");
    if (!this.#lockIdentity) return;
    unlinkOwnLock(this.#io, this.#lockPath, this.#lockIdentity);
    this.#lockIdentity = undefined;
  }

  #openActive(date: string): ActiveFile {
    const path = nextFile(this.#io.readdirSync(this.#dir), this.#dir, date);
    const fd = this.#io.openSync(path, CREATE, 0o600);
    return { fd, date, path, bytes: 0 };
  }

  #finishActive(): void {
    const active = this.#active;
    if (!active) return;
    this.#active = undefined;
    try {
      this.#io.fsyncSync(active.fd);
    } finally {
      this.#io.closeSync(active.fd);
    }
    const finalPath = active.path.slice(0, -".partial".length);
    // Check while holding writer.lock, since rename can replace a destination.
    if (this.#io.lstatSync(finalPath, { throwIfNoEntry: false })) {
      throw new JsonlFileError("write-failed");
    }
    this.#io.renameSync(active.path, finalPath);
  }
}

type AsyncJsonlFs = Pick<
  typeof asyncFs,
  "lstat" | "mkdir" | "open" | "readdir" | "rename" | "unlink"
>;

export type TelemetryJsonlOptions = LockOptions & {
  readonly lockRetryMs?: number;
  readonly monotonicNow?: () => number;
  readonly maxBytes?: number;
  readonly now?: () => Date;
  readonly fs?: AsyncJsonlFs;
};

const telemetrySignals = ["traces", "metrics", "logs"] as const;
export type TelemetrySignal = (typeof telemetrySignals)[number];

type AsyncActiveFile = Omit<ActiveFile, "fd"> & {
  readonly handle: asyncFs.FileHandle;
};

async function lstatIfPresent(io: AsyncJsonlFs, path: string) {
  try {
    return await io.lstat(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

async function makeSafeDirectory(io: AsyncJsonlFs, dir: string) {
  for (const entry of directoryChain(dir)) {
    let stat = await lstatIfPresent(io, entry);
    if (!stat) {
      try {
        await io.mkdir(entry, { mode: 0o700 });
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      stat = await io.lstat(entry);
    }
    checkDirectory(stat, entry !== dir);
  }
}

async function lockStat(io: AsyncJsonlFs, path: string) {
  try {
    return await io.lstat(path, { bigint: true });
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

async function unlinkOwnAsyncLock(
  io: AsyncJsonlFs,
  path: string,
  identity: LockIdentity,
) {
  const current = await lockStat(io, path);
  // A replacement belongs to someone else. Leave it in place.
  if (!current || !sameInode(identity, current)) return;
  try {
    await io.unlink(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

async function inspectAsyncLock<T>(
  io: AsyncJsonlFs,
  path: string,
  inspect: (snapshot: LockSnapshot) => T | Promise<T>,
): Promise<T | undefined> {
  let handle: asyncFs.FileHandle;
  try {
    handle = await io.open(path, READ);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw invalidLock(path);
  }
  try {
    const buffer = Buffer.alloc(LOCK_BYTES + 1);
    let stat: fs.BigIntStats;
    let length: number;
    try {
      stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.size > LOCK_BYTES) throw invalidLock(path);
      ({ bytesRead: length } = await handle.read(buffer, 0, buffer.length, 0));
    } catch {
      throw invalidLock(path);
    }
    return await inspect(lockSnapshot(path, stat, buffer.subarray(0, length)));
  } finally {
    await handle.close();
  }
}

async function tryCreateAsyncLock(
  io: AsyncJsonlFs,
  path: string,
  record: () => Buffer,
  isGuard = false,
): Promise<LockIdentity | undefined> {
  let handle: asyncFs.FileHandle;
  try {
    handle = await io.open(path, CREATE, 0o600);
  } catch (error) {
    if (hasCode(error, "EEXIST")) return undefined;
    throw error;
  }
  let identity: LockIdentity | undefined;
  try {
    try {
      identity = await handle.stat({ bigint: true });
      await handle.writeFile(record());
    } finally {
      await handle.close();
    }
  } catch (error) {
    try {
      if (identity) await unlinkOwnAsyncLock(io, path, identity);
    } catch (cleanupError) {
      if (isGuard)
        throw guardCleanupFailure(cleanupError, path, writeError(error));
    }
    throw error;
  }
  return identity;
}

async function acquireAsyncLock(
  io: AsyncJsonlFs,
  path: string,
  options: LockOptions,
  onLiveLock: (error: JsonlFileError, stat: fs.BigIntStats) => Promise<void>,
): Promise<LockIdentity> {
  const probe = { ...defaultProbe, ...options.lockProbe };
  const host = probe.hostname();
  let owner: Buffer | undefined;
  const record = () => (owner ??= lockRecord(host, probe));
  let identity = await tryCreateAsyncLock(io, path, record);
  if (identity) return identity;

  async function classify(snapshot: LockSnapshot) {
    try {
      return classifyLock(path, snapshot.data, host, probe);
    } catch (error) {
      if (
        error instanceof JsonlFileError &&
        error.code === "writer-locked" &&
        (error.reason === "owner-running" || error.reason === "start-unknown")
      ) {
        await onLiveLock(error, snapshot.stat);
      }
      throw error;
    }
  }

  const before = await inspectAsyncLock(io, path, async (snapshot) => {
    await classify(snapshot);
    return snapshot;
  });
  if (!before) {
    identity = await tryCreateAsyncLock(io, path, record);
    if (!identity) {
      await inspectAsyncLock(io, path, classify);
      throw lockChanged(path);
    }
    return identity;
  }

  const guard = `${path}.reclaim`;
  const guardIdentity = await tryCreateAsyncLock(io, guard, record, true);
  if (!guardIdentity) throw reclaimInProgress(path, guard);
  let reclaimed: LockReclaimed | undefined;
  let failure: JsonlFileError | undefined;
  try {
    reclaimed = await inspectAsyncLock(io, path, async (snapshot) => {
      checkSnapshot(path, before, snapshot);
      const info = await classify(snapshot);
      const current = await lockStat(io, path);
      if (!current) return undefined;
      if (!sameLockVersion(snapshot.stat, current)) throw lockChanged(path);
      await io.unlink(path);
      return info;
    });
    identity = await tryCreateAsyncLock(io, path, record);
    if (!identity) {
      await inspectAsyncLock(io, path, classify);
      throw lockChanged(path);
    }
  } catch (error) {
    failure = writeError(error);
  } finally {
    try {
      await unlinkOwnAsyncLock(io, guard, guardIdentity);
    } catch (error) {
      failure = guardCleanupFailure(error, guard, failure);
    }
  }
  if (failure) {
    if (identity) {
      try {
        await unlinkOwnAsyncLock(io, path, identity);
      } catch {
        // Preserve the acquisition failure.
      }
    }
    throw failure;
  }
  if (!identity) throw lockChanged(path);
  if (reclaimed) reportReclaim(options, reclaimed);
  return identity;
}

/** Calls must be serialized. The root lock covers the shared signal budget. */
export class TelemetryJsonlDirectory {
  readonly #io: AsyncJsonlFs;
  readonly #dir: string;
  readonly #lock: string;
  readonly #maxTotalBytes: number;
  readonly #maxBytes: number;
  readonly #now: () => Date;
  readonly #lockOptions: LockOptions;
  readonly #lockRetryMs: number;
  readonly #monotonicNow: () => number;
  #lockIdentity: LockIdentity | undefined;
  #liveLock:
    { error: JsonlFileError; stat: fs.BigIntStats; at: number } | undefined;
  readonly #openSignals = new Set<TelemetrySignal>();
  readonly #active = new Map<TelemetrySignal, AsyncActiveFile>();
  #totalBytes = 0;

  constructor(
    dir: string,
    maxTotalBytes: number,
    options: TelemetryJsonlOptions = {},
  ) {
    this.#io = options.fs ?? asyncFs;
    this.#lockOptions = options;
    this.#lockRetryMs = options.lockRetryMs ?? 5000;
    this.#monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.#dir = resolve(dir);
    this.#lock = join(this.#dir, "writer.lock");
    this.#maxTotalBytes = maxTotalBytes;
    this.#maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.#now = options.now ?? (() => new Date());
    for (const limit of [this.#maxTotalBytes, this.#maxBytes]) {
      if (!Number.isSafeInteger(limit) || limit <= 0)
        throw new RangeError(
          "JSONL byte limits must be positive safe integers",
        );
    }
  }

  async #acquireBudget() {
    const io = this.#io;
    await makeSafeDirectory(io, this.#dir);
    await this.#releaseLock();
    const cached = this.#liveLock;
    if (cached && this.#monotonicNow() - cached.at < this.#lockRetryMs) {
      const stat = await lockStat(io, this.#lock);
      if (stat && sameLockVersion(cached.stat, stat)) throw cached.error;
    }
    this.#liveLock = undefined;
    this.#lockIdentity = await acquireAsyncLock(
      io,
      this.#lock,
      this.#lockOptions,
      async (error, read) => {
        // Associate this error only with the version that was actually probed.
        const stat = await lockStat(io, this.#lock).catch(() => undefined);
        if (stat && sameLockVersion(stat, read))
          this.#liveLock = { error, stat, at: this.#monotonicNow() };
      },
    );
    try {
      this.#totalBytes = 0;
      for (const signal of telemetrySignals) {
        const dir = join(this.#dir, signal);
        const stat = await lstatIfPresent(io, dir);
        if (!stat?.isDirectory()) continue;
        for (const name of await io.readdir(dir)) {
          if (!FILE_NAME.test(name)) continue;
          const file = await lstatIfPresent(io, join(dir, name));
          if (file?.isFile()) this.#totalBytes += file.size;
        }
      }
    } catch (error) {
      await this.#releaseLock().catch(() => {});
      throw error;
    }
  }

  async #releaseLock(): Promise<void> {
    if (!this.#lockIdentity) return;
    await unlinkOwnAsyncLock(this.#io, this.#lock, this.#lockIdentity);
    this.#lockIdentity = undefined;
  }

  async write(signal: TelemetrySignal, record: object): Promise<void> {
    const line = encodeRecord(record);
    if (line.length > this.#maxBytes)
      throw new JsonlFileError("record-too-large");
    try {
      const dir = join(this.#dir, signal);
      if (!this.#openSignals.has(signal)) {
        await makeSafeDirectory(this.#io, dir);
        if (!this.#openSignals.size) await this.#acquireBudget();
        this.#openSignals.add(signal);
      }
      if (line.length > this.#maxTotalBytes - this.#totalBytes)
        throw new JsonlFileError("directory-budget");
      const date = this.#now().toISOString().split("T")[0];
      if (!date || !/^\d{4}-\d{2}-\d{2}$/u.test(date))
        throw new JsonlFileError("write-failed");
      let active = this.#active.get(signal);
      if (
        active &&
        (active.date !== date || active.bytes + line.length > this.#maxBytes)
      ) {
        await this.#finish(signal);
        active = undefined;
      }
      if (!active) {
        const path = nextFile(await this.#io.readdir(dir), dir, date);
        const handle = await this.#io.open(path, CREATE, 0o600);
        active = { path, date, handle, bytes: 0 };
        this.#active.set(signal, active);
      }
      // Reserve the whole line until the write or a post-failure stat tells us
      // how much space was consumed.
      this.#totalBytes += line.length;
      try {
        const { bytesWritten } = await active.handle.write(line);
        if (bytesWritten !== line.length)
          throw new JsonlFileError("write-failed");
      } catch (error) {
        this.#active.delete(signal);
        const stat = await active.handle.stat().catch(() => undefined);
        if (stat) this.#totalBytes += stat.size - active.bytes - line.length;
        await active.handle.close().catch(() => {});
        throw error;
      }
      active.bytes += line.length;
    } catch (error) {
      throw writeError(error);
    }
  }

  async close(signal: TelemetrySignal): Promise<void> {
    const wasOpen = this.#openSignals.delete(signal);
    try {
      try {
        if (wasOpen) await this.#finish(signal);
      } finally {
        if (!this.#openSignals.size) await this.#releaseLock();
      }
    } catch (error) {
      throw writeError(error);
    }
  }

  async #finish(signal: TelemetrySignal): Promise<void> {
    const active = this.#active.get(signal);
    if (!active) return;
    this.#active.delete(signal);
    try {
      await active.handle.sync();
    } finally {
      await active.handle.close();
    }
    const finalPath = active.path.slice(0, -".partial".length);
    if (await lstatIfPresent(this.#io, finalPath))
      throw new JsonlFileError("write-failed");
    await this.#io.rename(active.path, finalPath);
  }
}

export type JsonlScan = {
  readonly partialFiles: readonly string[];
  readonly truncatedFiles: readonly string[];
};

/** Scan a canonical output path and report matching basenames in filename order. */
export function scan(dir: string): JsonlScan {
  const directory = resolve(dir);
  checkDirectories(fs, directory, false);
  const partialFiles: string[] = [];
  const truncatedFiles: string[] = [];
  for (const name of fs.readdirSync(directory).sort()) {
    const match = FILE_NAME.exec(name);
    if (!match) continue;
    let fd: number;
    try {
      fd = fs.openSync(join(directory, name), READ);
    } catch (error) {
      // Rotation can rename an entry between readdir and open.
      if (hasCode(error, "ENOENT")) continue;
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new Error("JSONL: expected a regular file");
      if (match[3]) partialFiles.push(name);
      if (stat.size === 0) continue;
      // The writer emits LF only as the final byte of a complete record.
      const last = Buffer.alloc(1);
      if (
        fs.readSync(fd, last, 0, 1, stat.size - 1) !== 1 ||
        last[0] !== 0x0a
      ) {
        truncatedFiles.push(name);
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return { partialFiles, truncatedFiles };
}
