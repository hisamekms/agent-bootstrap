import { randomUUID } from "node:crypto";
import {
  constants,
  linkSync,
  renameSync,
  unlinkSync,
  type Stats,
} from "node:fs";
import { lstat, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { SandboxRuntimeError } from "./sandbox-runtime.ts";

const STAGING_MAX_AGE_MS = 5 * 60_000;
export const MICROSANDBOX_CREATE_LABEL =
  /^agent-bootstrap-create=[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

export async function checkMicrosandboxHome(home: string): Promise<void> {
  const info = await lstat(home).catch(() => undefined);
  if (!info?.isDirectory())
    throw new SandboxRuntimeError(
      "unsafe-msb-home (MSB_HOME must be a directory)",
    );
  if (info.uid !== process.getuid?.())
    throw new SandboxRuntimeError(
      "unsafe-msb-home (MSB_HOME must be owned by the current user, use chown)",
    );
  if ((info.mode & 0o022) !== 0)
    throw new SandboxRuntimeError(
      "unsafe-msb-home (MSB_HOME must not be writable by group or others, use chmod go-w on MSB_HOME)",
    );
}

export function microsandboxNameReservation(home: string, id: string): string {
  return join(home, `.agent-bootstrap-create-${id}`);
}

export function microsandboxOwnerAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
    throw error;
  }
}

function validPid(pid: unknown): pid is number {
  return (
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    pid <= 0x7fffffff
  );
}

type Owner = {
  kind: "sandbox" | "researcher" | "recovery";
  pid: number;
  label: string;
  created: boolean;
  recordedAt?: number;
};

function privateFile(info: Stats) {
  return (
    info.isFile() &&
    info.uid === process.getuid?.() &&
    (info.mode & 0o7777) === 0o600 &&
    info.nlink === 1
  );
}

export async function readMicrosandboxOwner(
  path: string,
): Promise<Owner | undefined> {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return;
  if (info.isDirectory())
    throw new SandboxRuntimeError("researcher-legacy-reservation");
  const unsafe = () =>
    new SandboxRuntimeError("unsafe-microsandbox-owner-record");
  if (!privateFile(info)) throw unsafe();
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await file.stat();
    if (
      !privateFile(opened) ||
      opened.ino !== info.ino ||
      opened.dev !== info.dev ||
      opened.size > 1024
    )
      throw unsafe();
    let owner: Owner;
    try {
      owner = JSON.parse(await file.readFile("utf8"));
    } catch {
      throw unsafe();
    }
    if (
      !owner ||
      !["sandbox", "researcher", "recovery"].includes(owner.kind) ||
      !validPid(owner.pid) ||
      typeof owner.label !== "string" ||
      !MICROSANDBOX_CREATE_LABEL.test(owner.label) ||
      typeof owner.created !== "boolean" ||
      (owner.recordedAt !== undefined &&
        (!Number.isSafeInteger(owner.recordedAt) || owner.recordedAt <= 0))
    )
      throw unsafe();
    return owner;
  } finally {
    await file.close();
  }
}

export async function removeStaleStaging(home: string) {
  // Directory mtimes are wall-clock timestamps that survive launcher exits.
  const cutoff = Date.now() - STAGING_MAX_AGE_MS;
  for (const entry of await readdir(home, { withFileTypes: true })) {
    if (
      !entry.isDirectory() ||
      !entry.name.startsWith(".agent-bootstrap-reserve-")
    )
      continue;
    const path = join(home, entry.name);
    const info = await lstat(path).catch(() => undefined);
    if (
      !info?.isDirectory() ||
      info.uid !== process.getuid?.() ||
      (info.mode & 0o7777) !== 0o700 ||
      info.mtimeMs >= cutoff
    )
      continue;
    // Current writers include the PID in the directory name. Older writers
    // may have left a staging directory without this information.
    const match = /^\.agent-bootstrap-reserve-(\d+)-[a-zA-Z0-9]{6}$/.exec(
      entry.name,
    );
    const pid = match ? Number(match[1]) : undefined;
    if (validPid(pid) && microsandboxOwnerAlive(pid)) continue;
    // A legacy stage may contain the only evidence that its writer is live.
    if (!match) {
      const owner = await readMicrosandboxOwner(join(path, "owner")).catch(
        () => null,
      );
      if (owner === null || (owner && microsandboxOwnerAlive(owner.pid)))
        continue;
    }
    await rm(path, { recursive: true, force: true });
  }
}

export function microsandboxListHas(
  stdout: string,
  id: string,
  runningOnly = false,
): boolean {
  let rows: unknown;
  try {
    rows = JSON.parse(stdout);
  } catch {
    throw new SandboxRuntimeError("backend-failure");
  }
  if (
    !Array.isArray(rows) ||
    rows.some((row) => !row || typeof row.name !== "string")
  )
    throw new SandboxRuntimeError("backend-failure");
  return rows.some(
    (row) =>
      row.name === id &&
      (!runningOnly ||
        (typeof row.status === "string" &&
          row.status.toLowerCase() === "running")),
  );
}

/** Reservation removal follows confirmed backend removal, including failed
 * creates. Keep a remaining reservation as evidence of unconfirmed cleanup.
 */
export async function ownedMicrosandboxReservations(home: string, pid: number) {
  const entries = await readdir(home);
  const owned: string[] = [];
  for (const entry of entries) {
    if (!entry.startsWith(".agent-bootstrap-create-")) continue;
    const path = join(home, entry);
    const owner = await readMicrosandboxOwner(path)
      .catch((error) => {
        // Another launcher may atomically replace its reservation between
        // lstat and open. Read the new record before treating it as unsafe.
        if (
          error instanceof SandboxRuntimeError &&
          error.code === "unsafe-microsandbox-owner-record"
        )
          return readMicrosandboxOwner(path);
        throw error;
      })
      .catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      });
    if (owner?.pid === pid)
      owned.push(entry.slice(".agent-bootstrap-create-".length));
  }
  return owned;
}

/** Publish the owner and label atomically. An existing claim or crash record
 * makes the name unavailable even before the backend can list the VM. */
export async function reserveMicrosandboxName(
  home: string,
  id: string,
  kind: Owner["kind"] = "sandbox",
  onPublished?: (label: string) => void,
) {
  await checkMicrosandboxHome(home);
  await removeStaleStaging(home);
  const path = microsandboxNameReservation(home, id);
  const label = `agent-bootstrap-create=${randomUUID()}`;
  // Store wall time so a later launcher can compare it after a restart.
  let recordedAt = Date.now();
  const publish = async (replace: boolean, created: boolean) => {
    const staging = await mkdtemp(
      join(home, `.agent-bootstrap-reserve-${process.pid}-`),
    );
    try {
      const owner = join(staging, "owner");
      await writeFile(
        owner,
        JSON.stringify({ kind, pid: process.pid, label, created, recordedAt }),
        {
          mode: 0o600,
          flag: "wx",
        },
      );
      if (replace) renameSync(owner, path);
      else {
        try {
          linkSync(owner, path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            throw new SandboxRuntimeError("name-collision");
          throw error;
        }
        unlinkSync(owner);
        onPublished?.(label);
      }
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  };
  await publish(false, false);
  return {
    path,
    kind,
    label,
    markCreating: () => {
      // Refresh the persisted wall-clock timestamp when the backend create starts.
      recordedAt = Date.now();
      return publish(true, false);
    },
    markCreated: () => publish(true, true),
  };
}

/** Serialize reapers so an older read cannot unlink a newer create's claim. */
export async function lockMicrosandboxRecovery(
  home: string,
): Promise<() => void> {
  const path = join(home, ".agent-bootstrap-recovery.sqlite");
  try {
    await writeFile(path, "", { mode: 0o600, flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!privateFile(await lstat(path)))
    throw new SandboxRuntimeError("unsafe-microsandbox-recovery-lock");
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
    Database: new (path: string) => { exec(sql: string): void; close(): void };
  };
  const db = new Database(path);
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY")
      throw new SandboxRuntimeError("researcher-recovery-busy");
    throw error;
  }
  return () => db.close();
}
