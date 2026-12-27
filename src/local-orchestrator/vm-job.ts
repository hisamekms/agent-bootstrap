import { randomUUID } from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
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
import type { executorPromptChanged } from "./conductor.ts";
import { OrchestratorStore } from "./store.ts";

interface Connection {
  exec(sql: string): void;
  query<T>(sql: string): {
    get(...values: (number | string)[]): T | null;
    all(): T[];
    run(...values: (number | string | null)[]): void;
  };
  close(): void;
}

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => Connection;
};

type VmJobOptions = {
  readonly weight?: ProfileResources;
  readonly exclusive?: boolean;
  readonly advisoryToken?: string;
};

type VmJobWait = { reason: string; clear: boolean };
export type VmJobWaitReason =
  | "admission-busy"
  | "host-check"
  | "exclusive-queue"
  | "exclusive-drain"
  | "exclusive-running"
  | "slot-limit"
  | "legacy-launcher"
  | "cpu-budget"
  | "memory-budget";

type VmJobResourceUsage = {
  budget: number | null;
  used: number | null;
  requested: number | null;
};

export type VmJobSnapshot = {
  kind: "shared" | "exclusive";
  slotsUsed: number | null;
  slotLimit: number;
  cpus: VmJobResourceUsage;
  memoryMiB: VmJobResourceUsage;
};

export type VmJobObservation = {
  snapshot: VmJobSnapshot;
  waitReason: VmJobWaitReason | null;
};

type VmJobAdmission = (
  { release: () => void; wait?: never } | { release?: never; wait: VmJobWait }
) &
  VmJobObservation;

function vmJobs(env: NodeJS.ProcessEnv): VmJobsConfig {
  return readLayer("user", undefined, env).vmJobs ?? { slots: 1 };
}

export function vmJobSlots(env: NodeJS.ProcessEnv): number {
  return vmJobs(env).slots;
}

export function hasSharedVmJobs(env: NodeJS.ProcessEnv): boolean {
  return vmJobSlots(env) > 1;
}

export class ExecutorVmStartCancelled extends Error {
  readonly code:
    "interrupted" | typeof executorPromptChanged | "workplace-drain-active";

  constructor(code: ExecutorVmStartCancelled["code"] = "interrupted") {
    super(code);
    this.code = code;
  }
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
const DOCTOR_ADMISSION_WAIT_MS = 100;
const TURN_POLL_MAX_AGE_MS = 10_000;
const TURN_HEARTBEAT_MS = 3_000;
// Heartbeats stop 60 s after the last admission attempt. The turn stops
// blocking other jobs within about 70 s, even if the same process is still
// waiting. Its next admission poll makes the turn current again.
const TURN_HEARTBEAT_CAP_MS = 60_000;
const WAITER_TOKEN = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
type WeightRow = Record<(typeof resources)[number], number | null>;

function vmJobSnapshot(
  config: VmJobsConfig,
  { weight, exclusive }: VmJobOptions,
  slotsUsed: number | null = null,
  weights?: (WeightRow | null)[],
): VmJobSnapshot {
  const usedWeight = (resource: (typeof resources)[number]) => {
    if (!weights) return null;
    let used = 0;
    for (const row of weights) {
      const amount = row?.[resource];
      if (amount == null || !Number.isSafeInteger(amount) || amount < 1)
        return null;
      used += amount;
    }
    return used;
  };
  const usage = (resource: (typeof resources)[number]): VmJobResourceUsage => ({
    budget: config[resource] ?? null,
    used: usedWeight(resource),
    requested: weight?.[resource] ?? null,
  });
  return {
    kind: exclusive ? "exclusive" : "shared",
    slotsUsed,
    slotLimit: config.slots,
    cpus: usage("cpus"),
    memoryMiB: usage("memoryMiB"),
  };
}

function admissionPath(root: string) {
  return join(root, "vm-job-admission.sqlite");
}

function slotZeroOwnerPath(root: string) {
  return join(root, "vm-job-slot-zero-owner.sqlite");
}

function waiterPath(root: string, token: string) {
  return join(root, `vm-job-wait-${token}.sqlite`);
}

type ExclusiveTurn = { token: string; lease?: Connection };

// Waiters hold OS locks separate from the admission transaction so a crash
// frees the turn. Rows preserve arrival order across polling launchers.
function firstExclusiveTurn(
  root: string,
  admission: Connection,
  turn?: ExclusiveTurn,
): string | undefined {
  admission.exec(`
    CREATE TABLE IF NOT EXISTS exclusive_waiters (
      position INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE,
      last_poll_ms INTEGER NOT NULL DEFAULT 0
    )
  `);
  if (
    !admission
      .query<{ name: string }>("PRAGMA table_info(exclusive_waiters)")
      .all()
      .some(({ name }) => name === "last_poll_ms")
  )
    admission.exec(
      "ALTER TABLE exclusive_waiters ADD COLUMN last_poll_ms INTEGER NOT NULL DEFAULT 0",
    );
  // SQLite rows are shared by launchers, so expiry uses wall time. Skipping
  // future timestamps keeps a clock rollback from blocking other jobs.
  const now = Date.now();
  if (turn) {
    if (!turn.lease) {
      const lease = lockedDatabase(waiterPath(root, turn.token), true);
      if (!lease) throw new Error("Cannot reserve exclusive VM job turn");
      turn.lease = lease;
    }
    admission
      .query(
        `
      INSERT INTO exclusive_waiters (token, last_poll_ms) VALUES (?, ?)
      ON CONFLICT(token) DO UPDATE SET last_poll_ms = excluded.last_poll_ms
    `,
      )
      .run(turn.token, now);
  }
  const discard = admission.query(
    "DELETE FROM exclusive_waiters WHERE token = ?",
  );
  const referenced = new Set<string>();
  let first: string | undefined;
  for (const { token, last_poll_ms } of admission
    .query<{ token: string; last_poll_ms: number }>(
      "SELECT token, last_poll_ms FROM exclusive_waiters ORDER BY position",
    )
    .all()) {
    if (!WAITER_TOKEN.test(token)) {
      discard.run(token);
      continue;
    }
    const path = waiterPath(root, token);
    const lock = lockedDatabase(path, false);
    if (lock === undefined) {
      referenced.add(token);
      if (now - last_poll_ms < TURN_POLL_MAX_AGE_MS && last_poll_ms <= now)
        first ??= token;
      continue;
    }
    discard.run(token);
    if (lock) {
      lock.close();
      unlinkSync(path);
    }
  }
  for (const filename of readdirSync(root)) {
    if (!filename.startsWith("vm-job-wait-") || !filename.endsWith(".sqlite"))
      continue;
    const token = filename.slice("vm-job-wait-".length, -".sqlite".length);
    if (!WAITER_TOKEN.test(token) || referenced.has(token)) continue;
    const path = waiterPath(root, token);
    const lock = lockedDatabase(path, false);
    if (lock) {
      lock.close();
      unlinkSync(path);
    }
  }
  return first;
}

function refreshExclusiveTurn(root: string, token: string): void {
  // Use a zero busy timeout so a heartbeat never waits on admission.
  let admission: ReturnType<typeof lockedDatabase>;
  try {
    admission = lockedDatabase(admissionPath(root), false);
    if (!admission) return;
    // Use the same wall clock as the cross-process expiry check.
    admission
      .query("UPDATE exclusive_waiters SET last_poll_ms = ? WHERE token = ?")
      .run(Date.now(), token);
    admission.exec("COMMIT");
  } catch (error) {
    if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
  } finally {
    if (admission) admission.close();
  }
}

function validateWeight(
  config: VmJobsConfig,
  { weight, exclusive }: VmJobOptions,
) {
  for (const resource of resources) {
    const requested = weight?.[resource];
    if (
      requested !== undefined &&
      (!Number.isSafeInteger(requested) || requested < 1)
    )
      throw new Error(`Invalid VM job weight for ${resource}`);
    const limit = config[resource];
    if (exclusive || limit === undefined) continue;
    if (requested !== undefined && requested > limit)
      throw new ConfigError(
        `vmJobs.${resource}`,
        `The selected profile requests ${requested}, exceeding the shared budget of ${limit}.`,
        "Choose a lighter sandbox profile or increase the user VM job budget.",
      );
    if (requested === undefined)
      throw new ConfigError(
        `vmJobs.${resource}`,
        "A shared VM job must declare every resource the user budget caps.",
        "Set the resource in the job's sandbox profile, or remove the cap from the user VM job settings.",
      );
  }
}

function reserveVmJob(
  env: NodeJS.ProcessEnv,
  config: VmJobsConfig,
  options: VmJobOptions,
  recovery = false,
  turn?: ExclusiveTurn,
): VmJobAdmission {
  validateWeight(config, options);
  const { weight, exclusive, advisoryToken } = options;
  let snapshot = vmJobSnapshot(config, options);
  const waiting = (
    waitReason: VmJobWaitReason,
    reason: string,
  ): VmJobAdmission => ({
    wait: { reason, clear: false },
    waitReason,
    snapshot,
  });
  const root = userStateDirectory(env);
  privatePath(root, root, true);
  // Serialize the slot probes and the resource reservation across processes.
  // A short wait lets a shared start ride out another launcher's probe.
  const admission = lockedDatabase(
    admissionPath(root),
    true,
    ADMISSION_WAIT_MS,
  );
  if (!admission)
    return waiting(
      "admission-busy",
      "The VM job pool is checking another request.",
    );
  const leases = new Map<number, Connection>();
  let admitted = false;
  let failed = false;
  let slotZeroOwner: Connection | undefined;
  try {
    const advisoryTable = admission
      .query("SELECT 1 FROM sqlite_schema WHERE name = 'advisory_vm_job'")
      .get();
    if (advisoryTable && !advisoryToken && !recovery)
      admission
        .query("UPDATE advisory_vm_job SET demand_at = ?")
        .run(Date.now());
    if (
      advisoryTable &&
      advisoryToken &&
      admission
        .query("SELECT 1 FROM advisory_vm_job WHERE demand_at > ?")
        .get(Date.now() - advisoryQuietMs)
    )
      return waiting(
        "exclusive-queue",
        "Foreground work recently requested a VM slot.",
      );
    const hostCheck = !recovery && blockingHostCheckTarget(env);
    if (hostCheck)
      return {
        wait: hostCheckWait(hostCheck),
        waitReason: "host-check",
        snapshot,
      };
    const first = firstExclusiveTurn(root, admission, turn);
    // Commit queue maintenance even if there is no available slot.
    // The finally block handles that case while the admission lock is held.
    if (!recovery && first && first !== turn?.token)
      return waiting(
        "exclusive-queue",
        "Waiting behind a queued exclusive VM job.",
      );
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

    const lookup = admission.query<WeightRow>(
      "SELECT memoryMiB, cpus FROM weights WHERE slot = ?",
    );
    const weights = held.map((index) => lookup.get(index));
    // A shared job records a weight row even when neither resource is known.
    // Only an exclusive job can hold the full range with just a slot-zero row.
    const exclusiveRunning =
      held.length === MAX_VM_JOB_SLOTS &&
      weights[0] != null &&
      weights.slice(1).every((row) => row === null);
    snapshot = exclusiveRunning
      ? vmJobSnapshot(config, options, 1, weights.slice(0, 1))
      : vmJobSnapshot(config, options, held.length, weights);
    if (exclusive && held.length > 0 && config.slots > 1)
      return waiting(
        exclusiveRunning ? "exclusive-running" : "exclusive-drain",
        "Waiting for all VM jobs to finish before starting an exclusive job.",
      );
    if (held.length >= config.slots)
      return waiting(
        exclusiveRunning ? "exclusive-running" : "slot-limit",
        noSlotReason(config),
      );
    if (held.includes(0)) {
      const owner = lockedDatabase(slotZeroOwnerPath(root), false);
      // Older launchers hold slot zero without the companion lease.
      if (owner !== undefined) {
        if (owner) owner.close();
        snapshot = vmJobSnapshot(config, options, held.length);
        return waiting(
          "legacy-launcher",
          "An older launcher is holding the VM job slot.",
        );
      }
    }
    const slot = [...leases.keys()].find((index) => index < config.slots);
    if (slot === undefined) return waiting("slot-limit", noSlotReason(config));
    for (const resource of resources) {
      const limit = config[resource];
      const requested = weight?.[resource];
      // Exclusive work runs alone, so the budget cannot be shared.
      if (exclusive || limit === undefined || requested === undefined) continue;
      let remaining = limit - requested;
      const reason = resource === "cpus" ? "cpu-budget" : "memory-budget";
      for (const row of weights) {
        const used = row?.[resource];
        if (used == null || !Number.isSafeInteger(used) || used < 1)
          return waiting(
            reason,
            `A running VM job has no recorded weight for vmJobs.${resource}.`,
          );
        remaining -= used;
        if (remaining < 0)
          return waiting(
            reason,
            `Waiting for capacity within vmJobs.${resource}.`,
          );
      }
    }
    if (!exclusive) {
      for (const [index, lock] of leases) {
        if (index === slot) continue;
        lock.close();
        leases.delete(index);
      }
    }
    if (leases.has(0)) {
      slotZeroOwner =
        lockedDatabase(slotZeroOwnerPath(root), true) || undefined;
      if (!slotZeroOwner) return waiting("slot-limit", noSlotReason(config));
    }
    // Rows only count while the corresponding OS lock is held. An exclusive
    // job holds all the locks, so clear any weights left by earlier jobs.
    if (exclusive) admission.exec("DELETE FROM weights");
    admission
      .query("INSERT OR REPLACE INTO weights VALUES (?, ?, ?)")
      .run(slot, weight?.memoryMiB ?? null, weight?.cpus ?? null);
    if (advisoryTable && !advisoryToken)
      admission.exec("DELETE FROM advisory_vm_job");
    if (advisoryToken) {
      admission.exec(`CREATE TABLE IF NOT EXISTS advisory_vm_job (
        token TEXT NOT NULL, demand_at INTEGER
      );
      DELETE FROM advisory_vm_job;`);
      admission
        .query("INSERT INTO advisory_vm_job VALUES (?, NULL)")
        .run(advisoryToken);
    }
    admission.exec("COMMIT");
    admitted = true;
    // The leases are bun:sqlite connections, and bun:sqlite closes a
    // connection once it is garbage collected. Callers must keep this release
    // function reachable for the whole job: dropping it frees the slot's OS
    // lock as if the job had crashed.
    return {
      snapshot,
      waitReason: null,
      release() {
        for (const lock of leases.values()) lock.close();
        leases.clear();
        slotZeroOwner?.close();
        slotZeroOwner = undefined;
      },
    };
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      if (!admitted) {
        for (const lock of leases.values()) lock.close();
        slotZeroOwner?.close();
        if (!failed) admission.exec("COMMIT");
      }
    } finally {
      admission.close();
    }
  }
}

/** Lock admission while checking or acting on a moment with no VM jobs.
 * This does not reserve a turn or initialize or migrate the admission tables.
 */
export function tryIdleVmJobs(env: NodeJS.ProcessEnv) {
  const root = userStateDirectory(env);
  privatePath(root, root);
  const admission = lockedDatabase(admissionPath(root), true);
  if (!admission) return;
  const slots: Connection[] = [];
  const release = () => {
    try {
      for (const slot of slots) slot.close();
    } finally {
      admission.close();
    }
  };
  let idle = false;
  try {
    for (let slot = 0; slot < MAX_VM_JOB_SLOTS; slot++) {
      // Keep slot zero locked for older launchers which bypass admission.
      const lock = lockedDatabase(slotPath(root, slot), slot === 0);
      if (lock === undefined) return;
      if (lock) slots.push(lock);
    }
    idle = true;
    return release;
  } finally {
    if (!idle) release();
  }
}

/** Recovery must exclude all jobs, even when a durable host check is blocked. */
export function tryLockVmJob(env: NodeJS.ProcessEnv): (() => void) | undefined {
  return reserveVmJob(env, vmJobs(env), { exclusive: true }, true).release;
}

/**
 * Poll admission with the effective weight of the selected job. Keep the
 * existing exclusive behavior at one slot. Only exclusive requests queue a
 * turn, which polling callers cancel as soon as the request goes away.
 *
 * The turn is held by a bun:sqlite connection, and bun:sqlite closes a
 * connection once it is garbage collected. Callers must keep the waiter (and
 * any release it returns) reachable while they still want the turn;
 * an unreachable waiter gives up its turn as if its process had crashed.
 */
export function createVmJobWaiter<Request>(
  env: NodeJS.ProcessEnv,
  optionsFor: (request: Request) => VmJobOptions,
  canStart?: () => boolean,
) {
  let turn: ExclusiveTurn = { token: randomUUID() };
  let exclusiveOwner: object | undefined;
  let attempts = 0;
  let exclusiveAttempts = 0;
  let lastWait: VmJobWait | undefined;
  let lastObservation: VmJobObservation | undefined;
  let waitingForSharedSlot = false;
  let busy = 0;
  // Wall time of the last real admission attempt. A backward clock jump
  // counts as expired, so a clock change can only shorten the bridge.
  let lastAttempt = -Infinity;
  const bridgeExpired = () => {
    const age = Date.now() - lastAttempt;
    return !(age >= 0 && age < TURN_HEARTBEAT_CAP_MS);
  };
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  const stopHeartbeat = () => {
    clearInterval(heartbeat);
    heartbeat = undefined;
  };
  const startHeartbeat = () => {
    if (!busy || !turn.lease || heartbeat || bridgeExpired()) return;
    const root = userStateDirectory(env);
    heartbeat = setInterval(() => {
      if (bridgeExpired()) {
        // Let the turn expire unless the owner attempts admission again.
        stopHeartbeat();
        return;
      }
      try {
        refreshExclusiveTurn(root, turn.token);
      } catch {
        console.error("exclusive-vm-job-heartbeat-failed");
        stopHeartbeat();
      }
    }, TURN_HEARTBEAT_MS);
    heartbeat.unref();
  };
  const cancelTurn = () => {
    stopHeartbeat();
    if (!turn.lease) return;
    turn.lease.close();
    turn = { token: randomUUID() };
    exclusiveOwner = undefined;
  };
  const cancel = () => {
    cancelTurn();
    lastWait = undefined;
    lastObservation = undefined;
    waitingForSharedSlot = false;
  };
  const whileBusy = async <T>(run: () => Promise<T>): Promise<T> => {
    busy++;
    try {
      startHeartbeat();
      return await run();
    } finally {
      if (--busy === 0) stopHeartbeat();
    }
  };
  return {
    cancel,
    refresh() {
      if (turn.lease) refreshExclusiveTurn(userStateDirectory(env), turn.token);
    },
    cancelRequest(owner: object) {
      if (owner === exclusiveOwner) cancel();
    },
    // Cover busy work outside the admission poll without treating it as
    // a poll that discovered the turn was unused.
    whileBusy,
    get pending() {
      return turn.lease !== undefined;
    },
    get waitingForSharedSlot() {
      return waitingForSharedSlot;
    },
    get observation() {
      return lastObservation;
    },
    // Scheduled polls can discover that their previous work no longer
    // needs a VM. Release an unused turn without waiting for session exit.
    async poll<T>(run: () => Promise<T>): Promise<T> {
      const before = attempts;
      const beforeExclusive = exclusiveAttempts;
      try {
        return await whileBusy(run);
      } catch (error) {
        cancel();
        throw error;
      } finally {
        if (exclusiveAttempts === beforeExclusive) cancelTurn();
        if (attempts === before) {
          lastWait = undefined;
          lastObservation = undefined;
          waitingForSharedSlot = false;
        }
      }
    },
    waitReason() {
      return lastWait?.reason ?? vmJobWaitReason(env);
    },
    tryStart(request: Request, owner?: object) {
      if (canStart?.() === false) {
        cancel();
        return;
      }
      attempts++;
      lastWait = undefined;
      lastObservation = undefined;
      waitingForSharedSlot = false;
      const config = vmJobs(env);
      const requested = optionsFor(request);
      const exclusive = config.slots === 1 || requested.exclusive === true;
      const options = { ...requested, exclusive };
      // A scheduler can poll several Executor phases with this waiter.
      // Only the phase that queued this turn may use it or switch to shared.
      if (exclusiveOwner !== undefined) {
        if (exclusiveOwner !== owner) {
          lastWait = {
            reason: "Waiting behind a queued exclusive VM job.",
            clear: false,
          };
          lastObservation = {
            snapshot: vmJobSnapshot(config, options),
            waitReason: "exclusive-queue",
          };
          waitingForSharedSlot = !exclusive;
          return;
        }
        if (!exclusive) cancelTurn();
      }
      if (exclusive) {
        exclusiveAttempts++;
        lastAttempt = Date.now();
      }
      try {
        const { release, wait, snapshot, waitReason } = reserveVmJob(
          env,
          config,
          options,
          false,
          exclusive ? turn : undefined,
        );
        lastWait = wait;
        lastObservation = { snapshot, waitReason };
        waitingForSharedSlot = !exclusive && wait !== undefined;
        if (exclusive) {
          if (release) cancelTurn();
          else {
            if (turn.lease) exclusiveOwner = owner;
            startHeartbeat();
          }
        }
        return release;
      } catch (error) {
        if (exclusive) cancelTurn();
        throw error;
      }
    },
  };
}

export function createExclusiveVmJobWaiter(
  env: NodeJS.ProcessEnv,
  weight?: ProfileResources,
  canStart?: () => boolean,
) {
  return createVmJobWaiter<void>(
    env,
    () => ({
      exclusive: true,
      ...(weight && { weight }),
    }),
    canStart,
  );
}

/** Inspect the entire slot range without creating state for an unused target. */
export function vmJobHeld(env: NodeJS.ProcessEnv) {
  const { slots: configuredSlots } = vmJobs(env);
  const root = userStateDirectory(env);
  if (lstatSync(root, { throwIfNoEntry: false })) privatePath(root, root);
  const admission = lockedDatabase(
    admissionPath(root),
    false,
    DOCTOR_ADMISSION_WAIT_MS,
  );
  try {
    const slots: { slot: number; held: boolean; retired: boolean }[] = [];
    for (let slot = 0; slot < MAX_VM_JOB_SLOTS; slot++) {
      const lock = lockedDatabase(slotPath(root, slot), false);
      if (lock) lock.close();
      slots.push({
        slot,
        held: lock === undefined,
        retired: slot >= configuredSlots,
      });
    }
    // A busy admission transaction may still be installing the owner lease.
    const owner =
      admission !== undefined &&
      slots[0]?.held &&
      lockedDatabase(slotZeroOwnerPath(root), false);
    if (owner) owner.close();
    // Slot zero can be released without admission. Verify it is still held
    // after observing a free owner lease before reporting an older launcher.
    const slotZero =
      slots[0]?.held &&
      owner !== undefined &&
      admission !== undefined &&
      lockedDatabase(slotPath(root, 0), false);
    if (slotZero) slotZero.close();
    return {
      configuredSlots,
      slots,
      legacyLauncher:
        slotZero === undefined &&
        (admission !== false ||
          !lstatSync(admissionPath(root), { throwIfNoEntry: false })),
    };
  } finally {
    if (admission) admission.close();
  }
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

function noSlotReason(config: VmJobsConfig): string {
  return config.slots === 1
    ? "The shared VM job slot is busy."
    : "No shared VM job slot is available for this job.";
}

function hostCheckWait(
  block: NonNullable<ReturnType<typeof blockingHostCheckTarget>>,
): VmJobWait {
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
  const block = blockingHostCheckTarget(env);
  return block ? hostCheckWait(block).reason : noSlotReason(vmJobs(env));
}

/** Jobs run alone unless the caller explicitly asks for a shared slot. */
export function tryStartVmJob(
  env: NodeJS.ProcessEnv,
  options: VmJobOptions = { exclusive: true },
): (() => void) | undefined {
  return reserveVmJob(env, vmJobs(env), options).release;
}

const advisoryPollMs = 250;
// Give a shared requester time to poll again after the advisory job releases.
const advisoryQuietMs = 2_000;

/** Background work never queues and yields to requests from other launchers. */
export function tryStartAdvisoryVmJob(
  env: NodeJS.ProcessEnv,
  onDemand: () => void,
): (() => void) | undefined {
  const token = randomUUID();
  const { release } = reserveVmJob(env, vmJobs(env), {
    exclusive: true,
    advisoryToken: token,
  });
  if (!release) return;
  const timer = setInterval(() => {
    const db = lockedDatabase(admissionPath(userStateDirectory(env)), false);
    if (!db) return;
    let contended: boolean;
    try {
      contended = !!db
        .query(
          "SELECT 1 FROM advisory_vm_job WHERE token = ? AND demand_at IS NOT NULL",
        )
        .get(token);
    } finally {
      db.close();
    }
    if (contended) {
      clearInterval(timer);
      onDemand();
    }
  }, advisoryPollMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    release();
  };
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
  const { release, wait } = reserveVmJob(env, config, options);
  if (wait) throw new VmJobBusyError(wait.reason, wait.clear);
  try {
    return await run();
  } finally {
    release();
  }
}
