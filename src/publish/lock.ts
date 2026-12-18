import { createRequire } from "node:module";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { PublishError } from "./port.ts";

interface LockDatabase {
  exec(sql: string): void;
  close(): void;
}
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (path: string, options: { create: false }) => LockDatabase;
};
const heldLocks = new Set<string>();

export function lockPublisher(
  directory: string,
  beforeDatabaseOpen?: () => void,
) {
  // This lock database has its own writer slot. It does not hold the Goal
  // journal's writer across subprocesses, and SQLite releases it on exit.
  let path: string;
  try {
    path = join(realpathSync(directory), "publish.lock.db");
  } catch {
    throw new PublishError("publish-audit-failed");
  }
  // Closing any fd for this file can drop this process's POSIX locks.
  // Reject reentry before opening even the fd used for validation.
  if (heldLocks.has(path)) throw new PublishError("publish-busy");
  heldLocks.add(path);

  let lock: LockDatabase | undefined;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    try {
      lock?.close();
    } catch {
      throw new PublishError("publish-audit-failed");
    } finally {
      heldLocks.delete(path);
    }
  };
  try {
    const fd = openSync(
      path,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
    let fdOpen = true;
    try {
      const file = fstatSync(fd, { bigint: true });
      if (!file.isFile() || (file.mode & 0o077n) !== 0n) throw new Error();
      beforeDatabaseOpen?.();
      lock = new Database(path, { create: false });
      // This detects a replacement still at the path when checked. bun:sqlite
      // does not expose SQLite's fd, so a swap restored after open can pass.
      const current = lstatSync(path, { bigint: true });
      if (
        !current.isFile() ||
        current.dev !== file.dev ||
        current.ino !== file.ino
      ) {
        throw new Error();
      }
      fdOpen = false;
      closeSync(fd);
      lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      return release;
    } finally {
      if (fdOpen) closeSync(fd);
    }
  } catch (error) {
    release();
    throw new PublishError(
      (error as { code?: string } | null | undefined)?.code === "SQLITE_BUSY"
        ? "publish-busy"
        : "publish-audit-failed",
    );
  }
}
