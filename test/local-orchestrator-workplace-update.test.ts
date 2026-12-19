import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempDisposableSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { privatePath, userStateDirectory } from "../src/config/layers.ts";
import {
  candidateRelease,
  localWorkplaceUpdate,
  watchWorkplaceUpdate,
} from "../src/local-orchestrator/workplace-release.ts";
import { createWorkplaceUpdateControl } from "../src/local-orchestrator/workplace-update-control.ts";
import {
  backupWorkplaceDatabases,
  databaseColumns,
  newUpdate,
  recordUpdate,
  sqliteVersion,
  updateRecorded,
} from "../src/local-orchestrator/workplace-update-state.ts";
import {
  tryIdleVmJobs,
  tryStartVmJob,
} from "../src/local-orchestrator/vm-job.ts";
import {
  parseWorkplaceUpdateArgs,
  workplaceUpdateFlow,
} from "../src/onboarding/workplace-update.ts";
import { lockPublisher } from "../src/publish/lock.ts";
import { verifyStoppedWorkplace } from "../src/onboarding/workplace-update-candidate.ts";
import type { Host } from "../src/onboarding/prerequisites.ts";
import { configEnv, fixtureGit, initConfigRepo } from "./config-fixture.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (path: string) => {
    exec(sql: string): void;
    query(sql: string): { get(): unknown };
    close(): void;
  };
};

function updateFixture(failure?: string) {
  const events: string[] = [];
  const operation = newUpdate("1".repeat(40), "2".repeat(40));
  const plan = { required: ["FIXTURE_KEY"], migrations: ["state.db 28 → 29"] };
  const step = (name: string) => {
    events.push(name);
    if (name === failure) throw new Error("workplace-fixture-failed");
  };
  return {
    events,
    port: {
      async plan() {
        step("candidate");
        return {
          operation,
          async inspect() {
            step("doctor-and-passes");
            return plan;
          },
        };
      },
      describe() {
        step("describe");
      },
      async confirm(kind: "migration" | "secrets") {
        step(kind);
        return failure !== `decline-${kind}`;
      },
      audit(
        _operation: typeof operation,
        phase: "started" | "result",
        reason?: string,
      ) {
        step(reason ? `${phase}:${reason}` : phase);
      },
      async assertIdle() {
        step("jobs");
      },
      async test(variable: string) {
        step(`test:${variable}`);
      },
      async recheck() {
        step("recheck");
      },
      async stop() {
        step("stop");
        return failure === "stale" ? "stale-confirmation" : undefined;
      },
      async waitForExit() {
        step("exit");
      },
      async cleanup() {
        step("cleanup");
      },
      async launch() {
        step("launch");
        return { exited: Promise.resolve(0) };
      },
      report(code: string, state: string) {
        events.push(`error:${code}:${state}`);
      },
    },
  };
}

test("the operator update checks inputs and records the outcome in order", async () => {
  const { port, events } = updateFixture();
  assert.equal(await workplaceUpdateFlow({ check: false }, port), 0);
  assert.deepEqual(events, [
    "candidate",
    "started",
    "doctor-and-passes",
    "describe",
    "migration",
    "jobs",
    "secrets",
    "test:FIXTURE_KEY",
    "recheck",
    "stop",
    "exit",
    "cleanup",
    "launch",
    "result:ready",
  ]);
});

test("check-only does not audit, test, stop or start", async () => {
  const { port, events } = updateFixture();
  assert.equal(await workplaceUpdateFlow({ check: true }, port), 0);
  assert.deepEqual(events, ["candidate", "doctor-and-passes", "describe"]);
  assert.deepEqual(
    parseWorkplaceUpdateArgs([
      "--target",
      "/repo",
      "--candidate",
      "/candidate",
      "--check",
    ]),
    {
      target: "/repo",
      candidate: "/candidate",
      check: true,
    },
  );
  assert.throws(() =>
    parseWorkplaceUpdateArgs([
      "--target",
      "/repo",
      "--candidate",
      "/candidate",
      "--yes",
    ]),
  );
});

for (const failure of [
  "candidate",
  "started",
  "doctor-and-passes",
  "decline-migration",
  "jobs",
  "decline-secrets",
  "test:FIXTURE_KEY",
  "recheck",
  "stale",
]) {
  test(`update leaves the old launcher serving after ${failure}`, async () => {
    const { port, events } = updateFixture(failure);
    assert.equal(await workplaceUpdateFlow({ check: false }, port), 1);
    assert.equal(events.includes("stop"), failure === "stale");
    assert.ok(
      events.some(
        (event) => event.startsWith("error:") && event.endsWith(":running"),
      ),
    );
    assert.equal(events.includes("launch"), false);
    assert.equal(
      events.some((event) => event.startsWith("result:")),
      !["candidate", "started"].includes(failure),
    );
  });
}

for (const [failure, state] of [
  ["stop", "unknown"],
  ["exit", "unknown"],
  ["cleanup", "stopped"],
  ["launch", "starting"],
] as const) {
  test(`update reports ${state} after ${failure} fails and never rolls back`, async () => {
    const { port, events } = updateFixture(failure);
    assert.equal(await workplaceUpdateFlow({ check: false }, port), 1);
    assert.ok(events.includes(`error:workplace-fixture-failed:${state}`));
    assert.equal(
      events.filter((event) => event === "launch").length,
      failure === "launch" ? 1 : 0,
    );
    assert.ok(events.includes("result:workplace-fixture-failed"));
  });
}

test("the stop guard requires a durable start, checks stale state and refuses VM claims", async () => {
  using fixture = orchestratorFixture("workplace-update-");
  const env = configEnv(fixture.root);
  const user = userStateDirectory(env);
  privatePath(user, user, true);
  const operation = newUpdate("1".repeat(40), "2".repeat(40));
  const life = new AbortController();
  let busy = true;
  let cleanupVerified = false;
  const control = createWorkplaceUpdateControl({
    root: "/running",
    commit: operation.from,
    args: ["--target", "/repo"],
    env,
    store: fixture.store,
    directory: fixture.root,
    signal: life.signal,
    ready: () => true,
    busy: () => (busy ? ["Concierge"] : []),
    stop: () => life.abort(),
    async verifyCleanup() {
      if (!cleanupVerified) throw new Error("fixture VM remains");
    },
  });
  const { instance, revision } = control.status();
  assert.equal(control.stop(revision, instance, operation), "workplace-busy");
  busy = false;
  assert.equal(control.stop(revision, instance, operation), "write-failed");
  recordUpdate(fixture.root, operation, "started");
  assert.equal(
    control.stop(revision, "different launcher", operation),
    "stale-confirmation",
  );
  const active = tryStartVmJob(env)!;
  try {
    assert.equal(
      control.stop(revision, instance, operation),
      "workplace-vm-jobs-busy",
    );
    assert.equal(life.signal.aborted, false);
  } finally {
    active();
  }
  const publish = lockPublisher(fixture.root);
  try {
    assert.equal(
      control.stop(revision, instance, operation),
      "workplace-publishing",
    );
    assert.equal(life.signal.aborted, false);
  } finally {
    publish();
  }
  assert.equal(control.stop(revision, instance, operation), undefined);
  assert.equal(life.signal.aborted, true);
  await assert.rejects(control.cleanedUp(), /fixture VM remains/);
  assert.equal(updateRecorded(fixture.root, operation, "stopped"), false);
  cleanupVerified = true;
  await control.cleanedUp();
  assert.equal(updateRecorded(fixture.root, operation, "stopped"), true);
});

test("a failed journal authorization cannot stop the running launcher", () => {
  using fixture = orchestratorFixture("update-stop-audit-");
  const env = configEnv(fixture.root);
  const user = userStateDirectory(env);
  privatePath(user, user, true);
  const operation = newUpdate("1".repeat(40), "2".repeat(40));
  const life = new AbortController();
  const control = createWorkplaceUpdateControl({
    root: "/running",
    commit: operation.from,
    args: ["--target", "/repo"],
    env,
    store: fixture.store,
    directory: fixture.root,
    signal: life.signal,
    ready: () => true,
    busy: () => [],
    stop: () => life.abort(),
    async verifyCleanup() {
      assert.fail("unexpected cleanup");
    },
  });
  const db = new Database(fixture.filename);
  try {
    db.exec(`CREATE TRIGGER reject_stop BEFORE INSERT ON events
      WHEN NEW.kind = 'workplace.stop-authorized'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`);
    const { instance, revision } = control.status();
    recordUpdate(fixture.root, operation, "started");
    assert.throws(() => control.stop(revision, instance, operation));
    assert.equal(life.signal.aborted, false);
    assert.equal(updateRecorded(fixture.root, operation, "stopped"), false);
  } finally {
    db.close();
  }
});

test("idle admission exclusion avoids writing the VM admission schema", () => {
  using fixture = orchestratorFixture("update-idle-");
  const env = configEnv(fixture.root);
  const user = userStateDirectory(env);
  privatePath(user, user, true);
  const unlock = tryIdleVmJobs(env);
  assert.ok(unlock);
  try {
    assert.equal(tryIdleVmJobs(env), undefined);
  } finally {
    unlock();
  }
  assert.deepEqual(
    databaseColumns(join(user, "vm-job-admission.sqlite"), "exclusive_waiters"),
    [],
  );
});

test("the backup includes committed WAL frames and preserves the schema version", () => {
  using fixture = orchestratorFixture("update-backup-");
  const path = join(fixture.root, "audit.sqlite");
  const db = new Database(path);
  chmodSync(path, 0o600);
  try {
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=13; CREATE TABLE sample (n); INSERT INTO sample VALUES (7)",
    );
    assert.equal(existsSync(`${path}-wal`), true);
    assert.equal(sqliteVersion(path), 13);
    const directory = backupWorkplaceDatabases(
      fixture.root,
      newUpdate("1".repeat(40), "2".repeat(40)),
      [{ file: path, name: "audit.sqlite" }],
    );
    const backup = new Database(join(directory, "audit.sqlite"));
    try {
      assert.deepEqual(backup.query("SELECT n FROM sample").get(), { n: 7 });
      assert.deepEqual(backup.query("PRAGMA user_version").get(), {
        user_version: 13,
      });
      assert.deepEqual(backup.query("PRAGMA journal_mode").get(), {
        journal_mode: "wal",
      });
    } finally {
      backup.close();
    }
    assert.equal(sqliteVersion(path), 13);
  } finally {
    db.close();
  }
});

test("local main and a clean detached checkout provide the notice and command", async () => {
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "update-git-"),
  );
  const running = initConfigRepo(join(temp.path, "running"));
  const from = fixtureGit(running, "rev-parse", "HEAD");
  writeFileSync(join(running, "README.md"), "new docs\n");
  fixtureGit(running, "add", "README.md");
  fixtureGit(running, "commit", "-m", "docs");
  const to = fixtureGit(running, "rev-parse", "HEAD");
  const checkout = join(temp.path, "new release");
  fixtureGit(running, "worktree", "add", "--detach", checkout, to);
  assert.deepEqual(await localWorkplaceUpdate(running, from), {
    to,
    candidate: checkout,
  });
  assert.equal((await candidateRelease(checkout, running)).commit, to);
  const facts = [
    { variable: "FIXTURE_KEY", version: "fixture", passed: false },
  ];
  const watch = watchWorkplaceUpdate(running, from, "/my project", async () =>
    facts.some(({ passed }) => !passed) ? "test-required" : "ready",
  );
  async function afterProbe(now: number) {
    watch(now);
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const [notice] = watch(now);
      if (notice?.id.endsWith(facts[0]!.passed ? ":ready" : ":test-required"))
        return notice;
    }
    assert.fail("local update probe did not finish");
  }
  const needsTest = await afterProbe(0);
  assert.match(needsTest.next, /--target '\/my project' --candidate /);
  facts[0]!.passed = true;
  assert.equal((await afterProbe(30_001)).title, "Workplace を入れ替えられる");
  writeFileSync(join(checkout, "README.md"), "changed after check\n");
  await assert.rejects(candidateRelease(checkout, running), /candidate-dirty/);
});

test("cleanup refuses both unknown inventory and remaining VMs", async () => {
  let inventory = { code: 0, stdout: "[]" };
  const host: Host = {
    platform: "darwin",
    arch: "arm64",
    bun: "fixture",
    env: {},
    async command(_file, args) {
      assert.deepEqual(args.slice(-3), ["ls", "--format", "json"]);
      return inventory;
    },
    fetch() {
      return assert.fail("unexpected network");
    },
  };
  await verifyStoppedWorkplace(host, "/fixture", {});
  inventory = { code: 0, stdout: "[{}]" };
  await assert.rejects(
    verifyStoppedWorkplace(host, "/fixture", {}),
    /vms-remain/,
  );
  inventory = { code: 1, stdout: "" };
  await assert.rejects(
    verifyStoppedWorkplace(host, "/fixture", {}),
    /inventory-unavailable/,
  );
});
