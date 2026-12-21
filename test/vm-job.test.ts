import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempDisposableSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  configRoot,
  loadConfig,
  MAX_VM_JOB_SLOTS,
  parseConfig,
  userConfigPath,
  userStateDirectory,
  writePrivateConfig,
  type VmJobsConfig,
} from "../src/config/layers.ts";
import {
  createExclusiveVmJobWaiter,
  createVmJobWaiter,
  tryLockVmJob,
  tryStartVmJob,
  tryStartAdvisoryVmJob,
  vmJobHeld,
  withVmJob,
} from "../src/local-orchestrator/vm-job.ts";
import { ConfigError } from "../src/config/messages.ts";
import { configEnv } from "./config-fixture.ts";

declare const Bun: {
  spawn(
    argv: string[],
    options: { env: NodeJS.ProcessEnv; stdout: "pipe"; stderr: "inherit" },
  ): {
    stdout: ReadableStream<Uint8Array>;
    kill(signal: NodeJS.Signals): void;
    exited: Promise<number>;
  };
};

function fixture() {
  const root = mkdtempDisposableSync(join(realpathSync(tmpdir()), "vm-slots-"));
  const env = configEnv(root.path);
  return {
    env,
    state: userStateDirectory(env),
    configure(vmJobs: VmJobsConfig) {
      writePrivateConfig(userConfigPath(env), configRoot(env), {
        version: 1,
        vmJobs,
      });
    },
    [Symbol.dispose]: () => root.remove(),
  };
}

const held = (env: NodeJS.ProcessEnv) =>
  vmJobHeld(env)
    .slots.filter(({ retired }) => !retired)
    .map(({ held }) => held);
const shared = { exclusive: false } as const;

test("defaults to slot zero and status inspection leaves unused state absent", () => {
  using state = fixture();
  assert.deepEqual(vmJobHeld(state.env), {
    configuredSlots: 1,
    slots: Array.from({ length: 8 }, (_, slot) => ({
      slot,
      held: false,
      retired: slot > 0,
    })),
    legacyLauncher: false,
  });
  assert.equal(lstatSync(state.state, { throwIfNoEntry: false }), undefined);
  const release = tryStartVmJob(state.env);
  assert.ok(release);
  try {
    assert.deepEqual(held(state.env), [true]);
    assert.equal(
      lstatSync(join(state.state, "vm-job.sqlite")).mode & 0o777,
      0o600,
    );
    assert.equal(tryStartVmJob(state.env), undefined);
  } finally {
    release();
  }
  assert.deepEqual(held(state.env), [false]);
});

test("an idle advisory lease yields to shared foreground demand", async () => {
  using state = fixture();
  state.configure({ slots: 2 });
  const demand = Promise.withResolvers<void>();
  const release = tryStartAdvisoryVmJob(state.env, demand.resolve);
  assert.ok(release);
  try {
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    await demand.promise;
  } finally {
    release();
  }
  assert.equal(tryStartAdvisoryVmJob(state.env, demand.resolve), undefined);
  const foreground = tryStartVmJob(state.env, shared);
  assert.ok(foreground);
  foreground();
});

test("two slots admit two jobs and reuse the first free slot", () => {
  using state = fixture();
  state.configure({ slots: 2 });
  const first = tryStartVmJob(state.env, shared);
  assert.ok(first);
  try {
    const second = tryStartVmJob(state.env, shared);
    assert.ok(second);
    try {
      assert.deepEqual(held(state.env), [true, true]);
      assert.equal(tryStartVmJob(state.env, shared), undefined);
      first();
      assert.deepEqual(held(state.env), [false, true]);
      const next = tryStartVmJob(state.env, shared);
      assert.ok(next);
      next();
    } finally {
      second();
    }
  } finally {
    first();
  }
});

test("a full pool distinguishes shared jobs from one exclusive job", () => {
  using state = fixture();
  const slots = MAX_VM_JOB_SLOTS;
  const weight = { cpus: 1, memoryMiB: 512 };
  state.configure({ slots });
  const waiter = createVmJobWaiter<void>(state.env, () => ({ weight }));
  const jobs: (() => void)[] = [];
  try {
    for (let i = 0; i < slots; i++) {
      const release = waiter.tryStart();
      assert.ok(release);
      jobs.push(release);
    }
    assert.equal(waiter.tryStart(), undefined);
    assert.partialDeepStrictEqual(waiter.observation, {
      waitReason: "slot-limit",
      snapshot: {
        slotsUsed: slots,
        slotLimit: slots,
        cpus: { used: slots },
        memoryMiB: { used: slots * weight.memoryMiB },
      },
    });
  } finally {
    for (const release of jobs) release();
  }
  const exclusive = tryStartVmJob(state.env, { exclusive: true, weight });
  assert.ok(exclusive);
  try {
    assert.equal(waiter.tryStart(), undefined);
    assert.partialDeepStrictEqual(waiter.observation, {
      waitReason: "exclusive-running",
      snapshot: {
        slotsUsed: 1,
        slotLimit: slots,
        cpus: { used: weight.cpus },
        memoryMiB: { used: weight.memoryMiB },
      },
    });
  } finally {
    exclusive();
  }
});

test("changing from two to one slot and back preserves active shared jobs", () => {
  using state = fixture();
  state.configure({ slots: 2 });
  const first = tryStartVmJob(state.env, shared);
  assert.ok(first);
  const second = tryStartVmJob(state.env, shared);
  assert.ok(second);
  try {
    state.configure({ slots: 1 });
    assert.deepEqual(vmJobHeld(state.env).slots.slice(0, 2), [
      { slot: 0, held: true, retired: false },
      { slot: 1, held: true, retired: true },
    ]);
    first();
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    state.configure({ slots: 2 });
    assert.deepEqual(held(state.env), [false, true]);
    const next = tryStartVmJob(state.env, shared);
    assert.ok(next);
    next();
  } finally {
    first();
    second();
  }
});

test("both budget dimensions are enforced and released with the slot", () => {
  using state = fixture();
  state.configure({ slots: 2, memoryMiB: 2048, cpus: 3 });
  const first = tryStartVmJob(state.env, {
    exclusive: false,
    weight: { memoryMiB: 1024, cpus: 2 },
  });
  assert.ok(first);
  try {
    assert.equal(
      tryStartVmJob(state.env, {
        exclusive: false,
        weight: { memoryMiB: 1025, cpus: 1 },
      }),
      undefined,
    );
    assert.equal(
      tryStartVmJob(state.env, {
        exclusive: false,
        weight: { memoryMiB: 1024, cpus: 2 },
      }),
      undefined,
    );
    assert.throws(
      () =>
        tryStartVmJob(state.env, {
          exclusive: false,
          weight: { memoryMiB: 1024 },
        }),
      /vmJobs\.cpus.*must declare/,
    );
    const second = tryStartVmJob(state.env, {
      exclusive: false,
      weight: { memoryMiB: 1024, cpus: 1 },
    });
    assert.ok(second);
    second();
  } finally {
    first();
  }
  const whole = tryStartVmJob(state.env, {
    exclusive: false,
    weight: { memoryMiB: 2048, cpus: 3 },
  });
  assert.ok(whole);
  whole();
});

test("exclusive host checks and recovery wait for all slots and cover config increases", () => {
  using state = fixture();
  state.configure({ slots: 2 });
  const first = tryStartVmJob(state.env, shared);
  assert.ok(first);
  const second = tryStartVmJob(state.env, shared);
  first();
  assert.ok(second);
  try {
    assert.deepEqual(held(state.env), [false, true]);
    assert.equal(tryStartVmJob(state.env, { exclusive: true }), undefined);
    assert.equal(tryLockVmJob(state.env), undefined);
    state.configure({ slots: 1 });
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    state.configure({ slots: 2 });
  } finally {
    second();
  }
  const check = tryStartVmJob(state.env, { exclusive: true });
  assert.ok(check);
  try {
    assert.deepEqual(held(state.env), [true, true]);
    state.configure({ slots: 3 });
    assert.deepEqual(held(state.env), [true, true, true]);
    assert.equal(tryStartVmJob(state.env, shared), undefined);
  } finally {
    check();
  }
  const recovery = tryLockVmJob(state.env);
  assert.ok(recovery);
  recovery();
});

test("exclusive turns drain shared jobs and keep their order across polls", () => {
  using state = fixture();
  state.configure({ slots: 3 });
  const first = tryStartVmJob(state.env, shared);
  assert.ok(first);
  const waiter = createExclusiveVmJobWaiter(state.env);
  const later = createExclusiveVmJobWaiter(state.env);
  try {
    assert.equal(waiter.tryStart(), undefined);
    assert.equal(later.tryStart(), undefined);
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    first();
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    assert.equal(later.tryStart(), undefined);
    const exclusive = waiter.tryStart();
    assert.ok(exclusive);
    exclusive();
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    later.cancel();
    const next = tryStartVmJob(state.env, shared);
    assert.ok(next);
    next();
  } finally {
    first();
    waiter.cancel();
    later.cancel();
  }
});

test("scheduled shared polls report queue and budget waits and preserve the Check turn", async () => {
  using state = fixture();
  state.configure({ slots: 2, memoryMiB: 2048, cpus: 3 });
  const executor = createVmJobWaiter(state.env, () => ({
    weight: { memoryMiB: 1024, cpus: 2 },
  }));
  const scheduled = createVmJobWaiter(state.env, (memoryMiB?: number) =>
    memoryMiB === undefined
      ? { exclusive: true }
      : { weight: { memoryMiB, cpus: 2 } },
  );
  const release = executor.tryStart(undefined);
  assert.ok(release);
  try {
    assert.equal(scheduled.tryStart(1025), undefined);
    assert.match(scheduled.waitReason(), /vmJobs\.memoryMiB/);
    assert.equal(scheduled.tryStart(1024), undefined);
    assert.match(scheduled.waitReason(), /vmJobs\.cpus/);
    assert.equal(scheduled.pending, false);
    assert.equal(scheduled.waitingForSharedSlot, true);

    await scheduled.poll(async () => {
      assert.equal(scheduled.tryStart(undefined), undefined);
      assert.match(scheduled.waitReason(), /all VM jobs to finish/);
    });
    release();
    await scheduled.poll(async () => {
      assert.equal(scheduled.tryStart(1024), undefined);
      assert.match(scheduled.waitReason(), /queued exclusive VM job/);
      assert.equal(executor.tryStart(undefined), undefined);
      const check = scheduled.tryStart(undefined);
      assert.ok(check);
      try {
        assert.equal(executor.tryStart(undefined), undefined);
        assert.match(executor.waitReason(), /No shared VM job slot/);
      } finally {
        check();
      }
    });
    const next = executor.tryStart(undefined);
    assert.ok(next);
    next();
  } finally {
    release();
    scheduled.cancel();
    executor.cancel();
  }
});

test("scheduled profile weights are required within the shared budget and one slot stays exclusive", () => {
  using state = fixture();
  const waiter = createVmJobWaiter<void>(state.env, () => ({
    weight: { cpus: 2 },
  }));
  state.configure({ slots: 2, memoryMiB: 512, cpus: 1 });
  assert.throws(() => waiter.tryStart(), /vmJobs\.memoryMiB.*must declare/);
  state.configure({ slots: 2, cpus: 1 });
  assert.throws(
    () => waiter.tryStart(),
    /vmJobs\.cpus.*exceeding the shared budget/,
  );
  assert.equal(waiter.pending, false);

  state.configure({ slots: 1, memoryMiB: 512, cpus: 1 });
  const release = waiter.tryStart();
  assert.ok(release);
  try {
    assert.ok(vmJobHeld(state.env).slots.every(({ held }) => held));
    assert.deepEqual(waiter.observation, {
      waitReason: null,
      snapshot: {
        kind: "exclusive",
        slotsUsed: 0,
        slotLimit: 1,
        cpus: { budget: 1, used: 0, requested: 2 },
        memoryMiB: { budget: 512, used: 0, requested: null },
      },
    });
    assert.equal(waiter.tryStart(), undefined);
    assert.partialDeepStrictEqual(waiter.observation, {
      waitReason: "exclusive-running",
      snapshot: { slotsUsed: 1, cpus: { used: 2 }, memoryMiB: { used: null } },
    });
  } finally {
    release();
    waiter.cancel();
  }
});

test("an exclusive scheduling poll releases a queued turn when its work disappears", async () => {
  using state = fixture();
  state.configure({ slots: 2 });
  const first = tryStartVmJob(state.env, shared);
  const waiter = createExclusiveVmJobWaiter(state.env);
  assert.ok(first);
  try {
    await waiter.poll(async () => {
      assert.equal(waiter.tryStart(), undefined);
    });
    assert.equal(waiter.pending, true);
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    await waiter.poll(async () => {});
    assert.equal(waiter.pending, false);
    const second = tryStartVmJob(state.env, shared);
    assert.ok(second);
    second();
  } finally {
    waiter.cancel();
    first();
  }
});

test("a crashed exclusive waiter stops blocking the shared pool", async () => {
  using state = fixture();
  state.configure({ slots: 2 });
  const first = tryStartVmJob(state.env, shared);
  assert.ok(first);
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
      import { createExclusiveVmJobWaiter } from ${JSON.stringify(new URL("../src/local-orchestrator/vm-job.ts", import.meta.url).href)};
      const waiter = createExclusiveVmJobWaiter(process.env);
      if (waiter.tryStart()) process.exit(2);
      // bun:sqlite closes a collected connection, which frees the turn's OS
      // lock. Keep the waiter reachable and collect once before reporting so
      // a lost reference fails here instead of only under CI memory pressure.
      setInterval(() => waiter.pending, 1000);
      setTimeout(() => {
        Bun.gc(true);
        console.log("waiting");
      }, 0);
    `,
    ],
    { env: state.env, stdout: "pipe", stderr: "inherit" },
  );
  const stdout = child.stdout.getReader();
  try {
    const line = await stdout.read();
    assert.equal(new TextDecoder().decode(line.value).trim(), "waiting");
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    child.kill("SIGKILL");
    await child.exited;
    const second = tryStartVmJob(state.env, shared);
    assert.ok(second);
    second();
  } finally {
    child.kill("SIGKILL");
    stdout.releaseLock();
    await child.exited;
    first();
  }
});

test("a launcher crash frees the OS lock and its recorded resources", async () => {
  using state = fixture();
  state.configure({ slots: 2, cpus: 2 });
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
      import { tryStartVmJob } from ${JSON.stringify(new URL("../src/local-orchestrator/vm-job.ts", import.meta.url).href)};
      const release = tryStartVmJob(process.env, { exclusive: false, weight: { cpus: 2 } });
      if (!release) process.exit(2);
      process.once("SIGTERM", () => {
        release();
        process.exit(0);
      });
      setInterval(() => {}, 1000);
      console.log("locked");
    `,
    ],
    { env: state.env, stdout: "pipe", stderr: "inherit" },
  );
  const stdout = child.stdout.getReader();
  try {
    const line = await stdout.read();
    assert.equal(new TextDecoder().decode(line.value).trim(), "locked");
    assert.deepEqual(held(state.env), [true, false]);
    assert.equal(
      tryStartVmJob(state.env, { exclusive: false, weight: { cpus: 1 } }),
      undefined,
    );
    child.kill("SIGKILL");
    await child.exited;
    assert.deepEqual(held(state.env), [false, false]);
    const next = tryStartVmJob(state.env, {
      exclusive: false,
      weight: { cpus: 2 },
    });
    assert.ok(next);
    next();
  } finally {
    child.kill("SIGKILL");
    stdout.releaseLock();
    await child.exited;
  }
});

test("slot configuration is user-only and validates limits", () => {
  using state = fixture();
  state.configure({ slots: 8, memoryMiB: 4096, cpus: 4 });
  const layers = loadConfig(state.env);
  assert.deepEqual(layers.config.vmJobs, {
    slots: 8,
    memoryMiB: 4096,
    cpus: 4,
  });
  assert.equal(layers.sources.vmJobs, "user");
  assert.deepEqual(
    parseConfig({ version: 1, vmJobs: { cpus: 2 } }, "user").vmJobs,
    { slots: 1, cpus: 2 },
  );
  for (const layer of ["approved", "local"] as const)
    assert.throws(
      () => parseConfig({ version: 1, vmJobs: { slots: 2 } }, layer),
      /: vmJobs\. Allowed only in user configuration/,
    );
  for (const [vmJobs, key] of [
    [{ slots: 0 }, "vmJobs.slots"],
    [{ slots: 9 }, "vmJobs.slots"],
    [{ slots: 1.5 }, "vmJobs.slots"],
    [{ slots: null }, "vmJobs.slots"],
    [{ memoryMiB: 0 }, "vmJobs.memoryMiB"],
    [{ cpus: "2" }, "vmJobs.cpus"],
    [{ extra: true }, "vmJobs"],
  ] as const)
    assert.throws(() => parseConfig({ version: 1, vmJobs }, "user"), {
      message: new RegExp(`: ${key.replace(".", "\\.")}\\.`),
    });
});

test("unsafe lock files are refused even if the first slot is available", () => {
  using state = fixture();
  state.configure({ slots: 2 });
  mkdirSync(state.state, { recursive: true, mode: 0o700 });
  const slot = join(state.state, "vm-job-1.sqlite");
  writeFileSync(slot, "", { mode: 0o644 });
  assert.throws(() => tryStartVmJob(state.env, shared), /Unsafe VM job lock/);
  chmodSync(slot, 0o600);
  symlinkSync(slot, join(state.state, "vm-job-2.sqlite"));
  state.configure({ slots: 3 });
  assert.throws(() => tryStartVmJob(state.env, shared), /Unsafe VM job lock/);
});

for (const withdraw of [false, true]) {
  test(`a Worker drops its exclusive turn when ${withdraw ? "withdrawn at one slot" : "the pool returns to two slots"}`, () => {
    using state = fixture();
    state.configure({ slots: 2 });
    const waiter = createVmJobWaiter(state.env, () => shared);
    const worker = {};
    const blocker = tryStartVmJob(state.env);
    assert.ok(blocker);
    try {
      assert.equal(waiter.tryStart(undefined, worker), undefined);
      assert.equal(waiter.pending, false);
      state.configure({ slots: 1 });
      assert.equal(waiter.tryStart(undefined, worker), undefined);
      assert.equal(waiter.pending, true);
      if (withdraw) waiter.cancelRequest(worker);
      state.configure({ slots: 2 });
      if (!withdraw)
        assert.equal(waiter.tryStart(undefined, worker), undefined);
      assert.equal(waiter.pending, false);
      blocker();
      const next = waiter.tryStart(undefined, {});
      assert.ok(next);
      next();
    } finally {
      blocker();
      waiter.cancel();
    }
  });
}

test("another Executor cannot take or cancel a Provisioner's exclusive turn", () => {
  using state = fixture();
  state.configure({ slots: 2 });
  const waiter = createVmJobWaiter(state.env, (exclusive: boolean) => ({
    exclusive,
  }));
  const provisioner = {};
  const otherWorker = {};
  const blocker = tryStartVmJob(state.env, shared);
  assert.ok(blocker);
  try {
    assert.equal(waiter.tryStart(true, provisioner), undefined);
    assert.equal(waiter.pending, true);
    blocker();
    state.configure({ slots: 1 });
    assert.equal(waiter.tryStart(false, otherWorker), undefined);
    waiter.cancelRequest(otherWorker);
    state.configure({ slots: 2 });
    assert.equal(waiter.tryStart(false, otherWorker), undefined);
    assert.equal(waiter.pending, true);
    const release = waiter.tryStart(true, provisioner);
    assert.ok(release);
    release();
  } finally {
    blocker();
    waiter.cancel();
  }
});

test("exclusive jobs skip the budget and shared jobs without a weight are a configuration error", async () => {
  using state = fixture();
  state.configure({ slots: 2, memoryMiB: 512, cpus: 1 });
  // Legacy exclusive callers (sandbox shell, environment, secret test,
  // profile build) declare no weight and still run alone.
  assert.equal(await withVmJob(state.env, async () => "ran"), "ran");
  const alone = tryStartVmJob(state.env, {
    exclusive: true,
    weight: { memoryMiB: 4096, cpus: 8 },
  });
  assert.ok(alone);
  alone();
  await assert.rejects(
    withVmJob(state.env, async () => "never", shared),
    (error) =>
      error instanceof ConfigError && /vmJobs\.memoryMiB/.test(error.message),
  );
  const big = { exclusive: false, weight: { memoryMiB: 1024, cpus: 1 } };
  assert.throws(() => tryStartVmJob(state.env, big), ConfigError);
  await assert.rejects(
    withVmJob(state.env, async () => "never", big),
    /exceeding the shared budget/,
  );
});

test("the default start is exclusive and doctor inspection lists held retired slots", () => {
  using state = fixture();
  state.configure({ slots: 3 });
  const first = tryStartVmJob(state.env, shared);
  assert.ok(first);
  try {
    assert.equal(tryStartVmJob(state.env), undefined);
    state.configure({ slots: 1 });
    const second = tryStartVmJob(state.env);
    assert.equal(second, undefined);
  } finally {
    first();
  }
  state.configure({ slots: 3 });
  const a = tryStartVmJob(state.env, shared);
  const b = tryStartVmJob(state.env, shared);
  assert.ok(a && b);
  try {
    state.configure({ slots: 1 });
    assert.deepEqual(vmJobHeld(state.env), {
      configuredSlots: 1,
      slots: Array.from({ length: 8 }, (_, slot) => ({
        slot,
        held: slot < 2,
        retired: slot > 0,
      })),
      legacyLauncher: false,
    });
  } finally {
    a();
    b();
  }
});

test("the unsafe lock error names the file and the fix", () => {
  using state = fixture();
  mkdirSync(state.state, { recursive: true, mode: 0o700 });
  const slot = join(state.state, "vm-job.sqlite");
  writeFileSync(slot, "", { mode: 0o644 });
  assert.throws(
    () => tryStartVmJob(state.env),
    (error) =>
      error instanceof Error &&
      error.message.includes(JSON.stringify(slot)) &&
      /chmod 600/.test(error.message),
  );
});

const { Database: TestVmDatabase } = createRequire(import.meta.url)(
  "bun:sqlite",
) as {
  Database: new (path: string) => {
    exec(sql: string): void;
    query(sql: string): {
      run(...args: (string | number)[]): void;
      all(): unknown[];
    };
    close(): void;
  };
};

test("an exclusive turn expires for one-shot callers and polling refreshes it", async () => {
  using state = fixture();
  state.configure({ slots: 2 });
  const waiter = createExclusiveVmJobWaiter(state.env);
  const shared = tryStartVmJob(state.env, { exclusive: false });
  assert.ok(shared);
  try {
    assert.equal(waiter.tryStart(), undefined);
    await assert.rejects(
      withVmJob(state.env, async () => assert.fail("job ran"), {
        exclusive: false,
      }),
      /Waiting behind a queued exclusive VM job/,
    );
    const admission = new TestVmDatabase(
      join(state.state, "vm-job-admission.sqlite"),
    );
    try {
      admission
        .query("UPDATE exclusive_waiters SET last_poll_ms = ?")
        .run(Date.now() - 10_001);
    } finally {
      admission.close();
    }
    await withVmJob(state.env, async () => {}, { exclusive: false });
    assert.equal(waiter.tryStart(), undefined);
    await assert.rejects(
      withVmJob(state.env, async () => assert.fail("job ran"), {
        exclusive: false,
      }),
      /Waiting behind a queued exclusive VM job/,
    );
  } finally {
    shared();
    waiter.cancel();
  }
});

test("a busy waiter skips a locked heartbeat and keeps its turn across a long drain", async (t) => {
  using state = fixture();
  state.configure({ slots: 2 });
  const release = tryStartVmJob(state.env, shared);
  assert.ok(release);
  const waiter = createExclusiveVmJobWaiter(state.env);
  const later = createExclusiveVmJobWaiter(state.env);
  const drained = Promise.withResolvers<void>();
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const poll = waiter.poll(async () => {
    assert.equal(waiter.tryStart(), undefined);
    await drained.promise;
  });
  try {
    const admission = new TestVmDatabase(
      join(state.state, "vm-job-admission.sqlite"),
    );
    const timestamps = () =>
      admission.query("SELECT last_poll_ms FROM exclusive_waiters").all();
    try {
      admission.exec("BEGIN IMMEDIATE");
      t.mock.timers.tick(3_000);
      assert.deepEqual(timestamps(), [{ last_poll_ms: now }]);
      admission.exec("ROLLBACK");
      t.mock.timers.tick(9_000);
      assert.deepEqual(timestamps(), [{ last_poll_ms: now + 12_000 }]);
    } finally {
      admission.close();
    }
    drained.resolve();
    await poll;
    // Concierge holds the Conductor turn while draining other actors before
    // the Conductor has a chance to call tryStart again.
    await waiter.whileBusy(async () => {
      t.mock.timers.tick(12_000);
      assert.equal(later.tryStart(), undefined);
      release();
      assert.equal(later.tryStart(), undefined);
      assert.equal(tryStartVmJob(state.env, shared), undefined);
    });
    // A live but idle owner no longer refreshes its turn.
    t.mock.timers.tick(10_001);
    const next = tryStartVmJob(state.env, shared);
    assert.ok(next);
    next();
  } finally {
    drained.resolve();
    await poll.catch(() => {});
    release();
    later.cancel();
    waiter.cancel();
    t.mock.timers.reset();
  }
});

test("a drain past the heartbeat cap keeps waiting and refreshes its turn on the next poll", async (t) => {
  using state = fixture();
  state.configure({ slots: 2 });
  const release = tryStartVmJob(state.env, shared);
  assert.ok(release);
  const waiter = createExclusiveVmJobWaiter(state.env);
  const drained = Promise.withResolvers<void>();
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now });
  const poll = waiter.poll(async () => {
    assert.equal(waiter.tryStart(), undefined);
    await drained.promise;
  });
  try {
    // Within the bridge, the turn stays fresh and blocks shared starts.
    t.mock.timers.tick(30_000);
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    // After the cap the heartbeat stops, so the turn expires 10 s later
    // even though the drain is still running.
    t.mock.timers.tick(31_000);
    t.mock.timers.tick(10_001);
    const next = tryStartVmJob(state.env, shared);
    assert.ok(next);
    next();
    assert.equal(waiter.pending, true);

    drained.resolve();
    await poll;
    await waiter.poll(async () => {
      assert.equal(waiter.tryStart(), undefined);
    });
    assert.equal(tryStartVmJob(state.env, shared), undefined);
    release();
    const exclusive = waiter.tryStart();
    assert.ok(exclusive);
    exclusive();
    assert.equal(waiter.pending, false);
  } finally {
    drained.resolve();
    await poll.catch(() => {});
    release();
    waiter.cancel();
    t.mock.timers.reset();
  }
});

test("queue maintenance removes malformed rows and unlocked orphan leases", () => {
  using state = fixture();
  const initialize = tryLockVmJob(state.env);
  assert.ok(initialize);
  initialize();
  const admission = new TestVmDatabase(
    join(state.state, "vm-job-admission.sqlite"),
  );
  const stale = join(state.state, `vm-job-wait-${randomUUID()}.sqlite`);
  const held = join(state.state, `vm-job-wait-${randomUUID()}.sqlite`);
  writeFileSync(stale, "", { mode: 0o600 });
  writeFileSync(held, "", { mode: 0o600 });
  const lease = new TestVmDatabase(held);
  lease.exec("BEGIN IMMEDIATE");
  try {
    admission
      .query("INSERT INTO exclusive_waiters (token) VALUES (?)")
      .run("../malformed");
    const release = tryStartVmJob(state.env);
    assert.ok(release);
    release();
    assert.deepEqual(
      admission.query("SELECT * FROM exclusive_waiters").all(),
      [],
    );
    assert.equal(lstatSync(stale, { throwIfNoEntry: false }), undefined);
    assert.ok(lstatSync(held));
  } finally {
    lease.close();
    admission.close();
  }
  tryStartVmJob(state.env)?.();
  assert.equal(lstatSync(held, { throwIfNoEntry: false }), undefined);
});

test("doctor suppresses the legacy warning during slot-zero admission", () => {
  using state = fixture();
  const initialize = tryLockVmJob(state.env);
  assert.ok(initialize);
  initialize();
  const admission = new TestVmDatabase(
    join(state.state, "vm-job-admission.sqlite"),
  );
  const slot = new TestVmDatabase(join(state.state, "vm-job.sqlite"));
  try {
    admission.exec("BEGIN IMMEDIATE");
    slot.exec("BEGIN IMMEDIATE");
    const current = vmJobHeld(state.env);
    assert.equal(current.slots[0]?.held, true);
    assert.equal(current.legacyLauncher, false);
  } finally {
    admission.close();
    slot.close();
  }
});
