import { randomUUID } from "node:crypto";
import {
  constants,
  fchmodSync,
  lstatSync,
  readdirSync,
  openSync,
  closeSync,
  fsyncSync,
} from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";

interface Database {
  query<T>(sql: string): {
    get(...values: string[]): T | null;
    all(...values: string[]): T[];
    run(...values: string[]): void;
  };
  exec(sql: string): void;
  close(): void;
}
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (path: string, options: { readonly: boolean }) => Database;
};
import {
  readPrivateConfig,
  syncDirectory,
  writePrivateConfig,
} from "../config/layers.ts";
import { releaseCommit } from "./workplace-release.ts";

export type UpdateOperation = { id: string; from: string; to: string };
export const updateId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const newUpdate = (from: string, to: string): UpdateOperation => ({
  id: randomUUID(),
  from,
  to,
});

export function parseUpdate(value: unknown): UpdateOperation {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 3 ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !updateId.test(value.id) ||
    !("from" in value) ||
    typeof value.from !== "string" ||
    !releaseCommit.test(value.from) ||
    !("to" in value) ||
    typeof value.to !== "string" ||
    !releaseCommit.test(value.to) ||
    value.from === value.to
  )
    throw new Error("invalid-workplace-update");
  return { id: value.id, from: value.from, to: value.to };
}

const phasePath = (state: string, operation: UpdateOperation, phase: string) =>
  join(state, "workplace-updates", `${operation.id}.${phase}.json`);

export function recordUpdate(
  state: string,
  operation: UpdateOperation,
  phase: "started" | "stopping" | "stopped" | "result",
  outcome?: string,
) {
  writePrivateConfig(
    phasePath(state, operation, phase),
    state,
    {
      ...operation,
      at: new Date().toISOString(),
      phase,
      ...(outcome && { outcome }),
    },
    true,
  );
}

export function updateRecorded(
  state: string,
  operation: UpdateOperation,
  phase: "started" | "stopped",
) {
  const record = readPrivateConfig(
    phasePath(state, operation, phase),
    state,
    "workplace-update",
    "Review the Workplace update audit.",
    4096,
    { cleanupTemporaryFiles: false },
  ) as (Partial<UpdateOperation> & { phase?: string }) | undefined;
  return (
    record?.id === operation.id &&
    record.from === operation.from &&
    record.to === operation.to &&
    record.phase === phase
  );
}

export function sqliteVersion(file: string) {
  return readDatabase(
    file,
    (db) =>
      db.query<{ user_version: number }>("PRAGMA user_version").get()!
        .user_version,
  );
}

function readDatabase<T>(file: string, read: (db: Database) => T) {
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o077
  )
    throw new Error("workplace-database-unsafe");
  const db = new Database(file, { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

export function backupWorkplaceDatabases(
  state: string,
  operation: UpdateOperation,
  databases: readonly { file: string; name: string }[],
) {
  const directory = join(state, "workplace-updates", `${operation.id}.backup`);
  writePrivateConfig(join(directory, "versions.json"), state, operation, true);
  for (const { file, name } of databases) {
    const output = join(directory, name);
    readDatabase(file, (db) => {
      // VACUUM INTO includes committed WAL data. SQLite creates the file
      // inside the private operation directory.
      if (lstatSync(output, { throwIfNoEntry: false }))
        throw new Error("workplace-backup-already-exists");
      db.query("VACUUM INTO ?").run(output);
      const fd = openSync(output, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        fchmodSync(fd, 0o600);
        if (
          name === "audit.sqlite" ||
          name === "state.db" ||
          db.query<{ journal_mode: string }>("PRAGMA journal_mode").get()
            ?.journal_mode === "wal"
        ) {
          const copy = new Database(output, { readonly: false });
          try {
            copy.exec("PRAGMA journal_mode=WAL");
          } finally {
            copy.close();
          }
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    });
  }
  syncDirectory(directory);
  return directory;
}

export function sharedWorkplaceDatabases(root: string, home: string) {
  const paths: { file: string; name: string }[] = [
    {
      file: join(root, "vm-job-admission.sqlite"),
      name: "vm-job-admission.sqlite",
    },
    {
      file: join(home, ".agent-bootstrap-recovery.sqlite"),
      name: "microsandbox-recovery.sqlite",
    },
  ];
  const volumes = join(root, "volumes");
  if (lstatSync(volumes, { throwIfNoEntry: false })?.isDirectory()) {
    for (const entry of readdirSync(volumes, { withFileTypes: true })) {
      if (entry.isDirectory() && /^[a-f0-9]{24}$/.test(entry.name))
        paths.push({
          file: join(volumes, entry.name, "lock.sqlite"),
          name: `volume-${entry.name}.sqlite`,
        });
    }
  }
  return paths;
}

export function databaseColumns(
  file: string,
  table: "exclusive_waiters" | "weights" | "lease" | "concierge_quarantine",
) {
  return readDatabase(file, (db) =>
    db
      .query<{ name: string }>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map(({ name }) => name),
  );
}

export function processAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
