import { createRequire } from "node:module";
import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs";
import { join } from "node:path";
import { PublishError } from "./port.ts";

interface LockDatabase {
  exec(sql: string): void;
  close(): void;
}
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (path: string, options: { create: false }) => LockDatabase;
};

export function lockPublisher(
  directory: string,
  beforeDatabaseOpen?: () => void,
) {
  // This lock database has its own writer slot. It does not hold the Goal
  // journal's writer across subprocesses, and SQLite releases it on exit.
  const path = join(directory, "publish.lock.db");
  let lock: LockDatabase | undefined;
  let fdOpen = false;
  try {
    const fd = openSync(
      path,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
    fdOpen = true;
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || (file.mode & 0o077) !== 0) throw new Error();
      beforeDatabaseOpen?.();
      lock = new Database(path, { create: false });
      const current = lstatSync(path);
      const openedFile = fstatSync(fd);
      if (
        !current.isFile() ||
        !openedFile.isFile() ||
        current.dev !== openedFile.dev ||
        current.ino !== openedFile.ino
      ) {
        throw new Error();
      }
      closeSync(fd);
      fdOpen = false;
      lock.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
      return () => lock!.close();
    } finally {
      if (fdOpen) closeSync(fd);
    }
  } catch (error) {
    lock?.close();
    throw new PublishError(
      (error as { code?: string }).code === "SQLITE_BUSY"
        ? "publish-busy"
        : "publish-audit-failed",
    );
  }
}
