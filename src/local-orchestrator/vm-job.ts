import { closeSync, lstatSync, openSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  MAX_VM_JOB_SLOTS,
  missing,
  privatePath,
  readLayer,
  userStateDirectory,
  type VmJobsConfig,
} from "../config/layers.ts";
import { ConfigError } from "../config/messages.ts";
import type { ProfileResources } from "../sandbox-profiles.ts";
import { OrchestratorStore } from "./store.ts";

interface Connection {
  exec(sql: string): void;
  query<T>(sql: string): {
    get(slot: number): T | null;
    run(...values: (number | null)[]): void;
  };
  close(): void;
}

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => Connection;
};

type VmJobOptions = {
  readonly weight?: ProfileResources;
  readonly exclusive?: boolean;
};

function vmJobs(env: NodeJS.ProcessEnv): VmJobsConfig {
  return readLayer("user", undefined, env).vmJobs ?? { slots: 1 };
}

function slotPath(root: string, slot: number): string {
  return join(root, slot === 0 ? "vm-job.sqlite" : `vm-job-${slot}.sqlite`);
}

function lockedDatabase(
  path: string,
  create: boolean,
  busyTimeoutMs = 0,
): Connection | false | undefined {
  if (create) {
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info && !create) return false;
  if (
    !info?.isFile() ||
    info.nlink !== 1 ||
    (info.mode & 0o7777) !== 0o600 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error(
      `Unsafe VM job lock ${JSON.stringify(path)}. It must be a regular file owned by the current user with mode 0600 and one link. Stop running launchers, then run chmod 600 on it or remove the file (or the extra hard link).`,
    );
  const db = new Database(path);
  try {
    db.exec(`PRAGMA busy_timeout=${busyTimeoutMs}; BEGIN IMMEDIATE`);
    return db;
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
    return undefined;
  }
}

const resources = ["memoryMiB", "cpus"] as const;
const ADMISSION_WAIT_MS = 1500;
type WeightRow = Record<(typeof resources)[number], number | null>;

function reserveVmJob(
  env: NodeJS.ProcessEnv,
  config: VmJobsConfig,
  { weight, exclusive }: VmJobOptions,
  recovery = false,
): (() => void) | undefined {
  const root = userStateDirectory(env);
  privatePath(root, root, true);
  // Serialize the slot probes and the resource reservation across processes.
  // A short wait lets a shared start ride out another launcher's probe.
  const admission = lockedDatabase(
    join(root, "vm-job-admission.sqlite"),
    true,
    ADMISSION_WAIT_MS,
  );
  if (!admission) return;
  const leases = new Map<number, Connection>();
  let admitted = false;
  try {
    if (!recovery && blockingHostCheckTarget(env)) return;
    admission.exec(`
      CREATE TABLE IF NOT EXISTS weights (
        slot INTEGER PRIMARY KEY, memoryMiB INTEGER, cpus INTEGER
      )
    `);
    const held: number[] = [];
    for (let slot = 0; slot < MAX_VM_JOB_SLOTS; slot++) {
      // Check retired slots as well, in case the count dropped during a job.
      // Exclusive work holds even unconfigured slots across a count increase.
      const lock = lockedDatabase(
        slotPath(root, slot),
        !!exclusive || slot < config.slots,
      );
      if (lock === undefined) held.push(slot);
      else if (lock) leases.set(slot, lock);
    }

    if (exclusive ? held.length > 0 : held.length >= config.slots) return;
    const slot = [...leases.keys()].find((index) => index < config.slots);
    if (slot === undefined) return;
    const lookup = admission.query<WeightRow>(
      "SELECT memoryMiB, cpus FROM weights WHERE slot = ?",
    );
    const weights = held.map((index) => lookup.get(index));
    for (const resource of resources) {
      const limit = config[resource];
      const requested = weight?.[resource];
      if (
        requested !== undefined &&
        (!Number.isSafeInteger(requested) || requested < 1)
      )
        throw new Error(`Invalid VM job weight for ${resource}`);
      // Exclusive work runs alone, so the budget cannot be shared.
      if (exclusive || limit === undefined) continue;
      if (requested === undefined) return;
      let remaining = limit - requested;
      if (remaining < 0) return;
      for (const row of weights) {
        const used = row?.[resource];
        if (used == null || !Number.isSafeInteger(used) || used < 1) return;
        remaining -= used;
        if (remaining < 0) return;
      }
    }
    if (!exclusive) {
      for (const [index, lock] of leases) {
        if (index === slot) continue;
        lock.close();
        leases.delete(index);
      }
    }
    // Rows only count while the corresponding OS lock is held. A crash or
    // normal close frees the slot and its resources without a cleanup write.
    admission
      .query("INSERT OR REPLACE INTO weights VALUES (?, ?, ?)")
      .run(slot, weight?.memoryMiB ?? null, weight?.cpus ?? null);
    admission.exec("COMMIT");
    admitted = true;
    return () => {
      for (const lock of leases.values()) lock.close();
      leases.clear();
    };
  } finally {
    admission.close();
    if (!admitted) for (const lock of leases.values()) lock.close();
  }
}

/** Recovery must exclude all jobs, even when a durable host check is blocked. */
export function tryLockVmJob(env: NodeJS.ProcessEnv): (() => void) | undefined {
  return reserveVmJob(env, vmJobs(env), { exclusive: true }, true);
}

/**
 * Inspect leases without creating state for an unused target. Retired slots
 * above the configured count are listed only while a job still holds them.
 */
export function vmJobHeld(env: NodeJS.ProcessEnv) {
  const { slots: configuredSlots } = vmJobs(env);
  const root = userStateDirectory(env);
  if (lstatSync(root, { throwIfNoEntry: false })) privatePath(root, root);
  const slots: { slot: number; held: boolean; retired: boolean }[] = [];
  for (let slot = 0; slot < MAX_VM_JOB_SLOTS; slot++) {
    const lock = lockedDatabase(slotPath(root, slot), false);
    if (lock) lock.close();
    const retired = slot >= configuredSlots;
    if (!retired || lock === undefined)
      slots.push({ slot, held: lock === undefined, retired });
  }
  return { configuredSlots, slots };
}

function blockingHostCheckTarget(env: NodeJS.ProcessEnv) {
  const root = userStateDirectory(env);
  const projects = join(root, "projects");
  try {
    privatePath(projects, root);
    for (const entry of readdirSync(projects, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const job = OrchestratorStore.inspectHostCheckJob(
        join(projects, entry.name, "state.db"),
      );
      if (job) return { target: entry.name, status: job.status };
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function vmJobWait(env: NodeJS.ProcessEnv) {
  const block = blockingHostCheckTarget(env);
  if (!block) {
    const config = vmJobs(env);
    return {
      reason:
        config.memoryMiB !== undefined || config.cpus !== undefined
          ? "No VM job slot is available within the configured resource budget."
          : config.slots === 1
            ? "The shared VM job slot is busy."
            : "No shared VM job slot is available for this job.",
      clear: false,
    };
  }
  const target = JSON.stringify(block.target);
  return block.status === "running"
    ? {
        reason: `A host check is recorded as running for target ${target}.`,
        clear: false,
      }
    : {
        reason: `Target ${target} has ${block.status === "host-fault" ? "a host-check fault" : `a ${block.status} host check`}. Open that target in Workplace and clear the host check from Task detail.`,
        clear: true,
      };
}

export function vmJobWaitReason(env: NodeJS.ProcessEnv): string {
  return vmJobWait(env).reason;
}

/** Jobs run alone unless the caller explicitly asks for a shared slot. */
export function tryStartVmJob(
  env: NodeJS.ProcessEnv,
  options: VmJobOptions = { exclusive: true },
): (() => void) | undefined {
  return reserveVmJob(env, vmJobs(env), options);
}

export class VmJobBusyError extends Error {
  readonly code = "vm-job-busy";
  /** Waiting cannot help: the operator must clear a recorded host check. */
  readonly needsHostCheckClear: boolean;
  constructor(message: string, needsHostCheckClear: boolean) {
    super(message);
    this.needsHostCheckClear = needsHostCheckClear;
  }
}

export async function withVmJob<T>(
  env: NodeJS.ProcessEnv,
  run: () => Promise<T>,
  options: VmJobOptions = { exclusive: true },
): Promise<T> {
  const config = vmJobs(env);
  if (!options.exclusive)
    for (const resource of resources) {
      if (
        config[resource] !== undefined &&
        options.weight?.[resource] === undefined
      )
        throw new ConfigError(
          `vmJobs.${resource}`,
          "A shared VM job must declare every resource the user budget caps.",
          "Set the resource in the job's sandbox profile, or remove the cap from the user VM job settings.",
        );
    }
  const release = reserveVmJob(env, config, options);
  if (!release) {
    const { reason, clear } = vmJobWait(env);
    throw new VmJobBusyError(reason, clear);
  }
  try {
    return await run();
  } finally {
    release();
  }
}
