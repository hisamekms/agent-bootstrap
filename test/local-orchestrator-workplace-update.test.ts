import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempDisposableSync,
  mkdirSync,
  readFileSync,
  rmSync,
  readdirSync,
  statSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  configRoot,
  projectConfigDirectory,
  projectStateDirectory,
  privatePath,
  userStateDirectory,
  userConfigPath,
  writePrivateConfig,
} from "../src/config/layers.ts";
import { SqliteAudit } from "../src/audit.ts";
import { addProject } from "../src/config/projects.ts";
import {
  listenOperatorApi,
  workplaceUpdateAction,
} from "../src/local-orchestrator/operator-api.ts";
import { escapeTerminalControls } from "../src/local-orchestrator/display-text.ts";
import { runCli } from "../src/local-orchestrator/cli.ts";
import {
  createCredentialScanner,
  type CredentialScanner,
} from "../src/local-orchestrator/credential-scan.ts";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import { microsandboxNameReservation } from "../src/microsandbox-name.ts";
import { Volume } from "../src/volumes/volume.ts";
import {
  secretTestFacts,
  recordSecretTestPass,
} from "../src/local-orchestrator/secret-test-record.ts";
import { KeychainReadError } from "../src/secret-file.ts";
import { ALPINE_3_23 } from "../src/image-recipes.ts";
import {
  readWorkplacePreflight,
  saveWorkplacePreflight,
  workplacePreflightBinding,
} from "../src/local-orchestrator/workplace-update-evidence.ts";
import type { BootstrapIo } from "../src/onboarding/cli.ts";
import {
  candidateRelease,
  localWorkplaceUpdate,
  watchWorkplaceUpdate,
} from "../src/local-orchestrator/workplace-release.ts";
import {
  createWorkplaceUpdateControl,
  workplaceAdmissionNotices,
  workplaceDrainMs,
  workplaceOwnershipProbe,
  type WorkplaceUpdateStatus,
} from "../src/local-orchestrator/workplace-update-control.ts";
import {
  backupWorkplaceDatabases,
  databaseColumns,
  newUpdate,
  recordUpdate,
  sqliteVersion,
  updateRecorded,
} from "../src/local-orchestrator/workplace-update-state.ts";
import {
  createExclusiveVmJobWaiter,
  tryIdleVmJobs,
  tryStartVmJob,
} from "../src/local-orchestrator/vm-job.ts";
import {
  parseWorkplaceUpdateArgs,
  runWorkplaceUpdate,
  workplaceUpdateFlow,
} from "../src/onboarding/workplace-update.ts";
import { lockPublisher } from "../src/publish/lock.ts";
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

function updateFixture(failure?: string, exited = Promise.resolve(0)) {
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
        return { exited };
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

for (const { reportFails, exitCode, expected } of [
  { reportFails: false, exitCode: 0, expected: 1 },
  { reportFails: true, exitCode: 0, expected: 1 },
  { reportFails: true, exitCode: 7, expected: 7 },
]) {
  test(`a failed ready audit waits for exit ${exitCode} (report fails: ${reportFails})`, async () => {
    const exited = Promise.withResolvers<number>();
    const reported = Promise.withResolvers<void>();
    const { port, events } = updateFixture("result:ready", exited.promise);
    const report = port.report;
    port.report = (code, state, output?: "stderr") => {
      report(code, state);
      if (output === "stderr") {
        events.push("stderr");
        return;
      }
      reported.resolve();
      if (reportFails && code === "workplace-result-audit-failed")
        throw new Error("fixture stdout failure");
    };
    let completed = false;
    const result = workplaceUpdateFlow({ check: false }, port).then((code) => {
      completed = true;
      return code;
    });
    await reported.promise;
    await Promise.resolve();
    assert.equal(completed, false);
    assert.deepEqual(events.slice(reportFails ? -5 : -3), [
      "launch",
      "result:ready",
      "error:workplace-result-audit-failed:ready",
      ...(reportFails
        ? ["error:workplace-result-audit-failed:ready", "stderr"]
        : []),
    ]);
    exited.resolve(exitCode);
    assert.equal(await result, expected);
  });
}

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
  let leased = true;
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
    async ownership() {
      return {
        sandboxes: cleanupVerified ? [] : ["fixture-vm"],
        leases: leased,
      };
    },
  });
  const { instance, revision } = await control.status();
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
  await assert.rejects(control.cleanedUp(), /workplace-vms-remain/);
  assert.equal(updateRecorded(fixture.root, operation, "stopped"), false);
  cleanupVerified = true;
  await assert.rejects(control.cleanedUp(), /workplace-volume-leases-remain/);
  assert.equal(updateRecorded(fixture.root, operation, "stopped"), false);
  leased = false;
  await control.cleanedUp();
  assert.equal(updateRecorded(fixture.root, operation, "stopped"), true);
});

test("a failed journal authorization cannot stop the running launcher", async () => {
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
    async ownership() {
      return { sandboxes: [], leases: false };
    },
  });
  const db = new Database(fixture.filename);
  try {
    db.exec(`CREATE TRIGGER reject_stop BEFORE INSERT ON events
      WHEN NEW.kind = 'workplace.stop-authorized'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`);
    const { instance, revision } = await control.status();
    recordUpdate(fixture.root, operation, "started");
    assert.throws(() => control.stop(revision, instance, operation));
    assert.equal(life.signal.aborted, false);
    assert.equal(updateRecorded(fixture.root, operation, "stopped"), false);
  } finally {
    db.close();
  }
});

test("drain fences a reserved VM turn, preserves queued work and audits expiry", async () => {
  using fixture = orchestratorFixture("update-admission-");
  const env = configEnv(fixture.root);
  const operation = newUpdate("1".repeat(40), "2".repeat(40));
  const life = new AbortController();
  let now = Date.now();
  const control = createWorkplaceUpdateControl({
    root: "/running",
    commit: operation.from,
    args: [],
    env,
    store: fixture.store,
    directory: fixture.root,
    signal: life.signal,
    ready: () => true,
    busy: () => [],
    stop: () => life.abort(),
    async ownership() {
      return { sandboxes: [], leases: false };
    },
    clock: () => now,
  });
  const { id } = fixture.store.createExecution({
    actor: "Planner",
    mode: "initial-plan",
    requestedBy: { kind: "host" },
  });
  const waiter = createExclusiveVmJobWaiter(env, undefined, control.canStart);
  let release = tryStartVmJob(env);
  try {
    assert.ok(release);
    assert.equal(waiter.tryStart(), undefined);
    assert.equal(waiter.pending, true);
    const { instance, revision } = await control.status();
    assert.equal(
      control.begin(instance, operation, process.pid),
      "write-failed",
    );
    assert.equal(control.canStart(), true);
    recordUpdate(fixture.root, operation, "started");
    assert.equal(control.begin(instance, operation, process.pid), undefined);
    assert.equal(control.canStart(), false);
    const status = (await control.status()).admission!;
    const [notice] = workplaceAdmissionNotices("/fixture", status, undefined);
    assert.match(notice!.workplaceNext!, /VM 枠.*期限.*取り消す/);
    assert.match(notice!.next, /--cancel$/);
    assert.equal(
      control.stop(revision, instance, operation, true),
      "workplace-vm-jobs-busy",
    );
    release();
    release = undefined;
    assert.equal(waiter.tryStart(), undefined);
    assert.equal(waiter.pending, false);
    assert.equal(fixture.store.getExecution(id)?.status, "queued");
    now += workplaceDrainMs;
    assert.equal((await control.status()).admissionEnd?.reason, "expired");
    assert.equal(control.canStart(), true);
    assert.equal(
      control.stop(revision, instance, operation, true),
      "workplace-drain-ended",
    );
    const resumed = waiter.tryStart();
    assert.ok(resumed);
    resumed();
    assert.equal(fixture.store.getExecution(id)?.status, "queued");
  } finally {
    release?.();
    waiter.cancel();
    life.abort();
  }
});

test("admission close is fail-closed and a failed reopen audit leaves admission open", async () => {
  using fixture = orchestratorFixture("update-admission-audit-");
  const env = configEnv(fixture.root);
  const operation = newUpdate("1".repeat(40), "2".repeat(40));
  const life = new AbortController();
  const makeControl = () =>
    createWorkplaceUpdateControl({
      root: "/running",
      commit: operation.from,
      args: [],
      env,
      store: fixture.store,
      directory: fixture.root,
      signal: life.signal,
      ready: () => true,
      busy: () => [],
      stop: () => life.abort(),
      async ownership() {
        return { sandboxes: [], leases: false };
      },
    });
  const control = makeControl();
  const file = (phase: string) =>
    join(
      fixture.root,
      "workplace-updates",
      `${operation.id}.admission-${phase}.json`,
    );
  try {
    recordUpdate(fixture.root, operation, "started");
    const { instance } = await control.status();
    writeFileSync(file("closed"), "fixture occupied", { mode: 0o600 });
    await assert.rejects(
      workplaceUpdateAction(
        control,
        "workplace.updateBegin",
        {
          instance,
          operation,
          owner: process.pid,
        },
        false,
      ),
    );
    assert.equal(control.canStart(), true);
    rmSync(file("closed"));
    assert.equal(control.begin(instance, operation, process.pid), undefined);
    writeFileSync(file("opened"), "fixture occupied", { mode: 0o600 });
    assert.equal(
      control.cancel(instance, operation.id, "cancelled"),
      undefined,
    );
    assert.equal(control.canStart(), true);
    assert.match(control.warning()!, /監査/);

    rmSync(file("opened"));
    const replacement = makeControl();
    replacement.recover();
    assert.equal(replacement.canStart(), true);
    assert.equal(
      (await replacement.status()).admissionEnd?.reason,
      "restarted",
    );
    assert.equal(
      JSON.parse(readFileSync(file("opened"), "utf8")).outcome,
      "restarted",
    );
  } finally {
    life.abort();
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

test("a missing project DB cannot produce a successful backup", () => {
  using fixture = orchestratorFixture("update-missing-db-");
  const operation = newUpdate("1".repeat(40), "2".repeat(40));
  assert.throws(
    () =>
      backupWorkplaceDatabases(fixture.root, operation, [
        { file: join(fixture.root, "audit.sqlite"), name: "audit.sqlite" },
      ]),
    /workplace-backup-source-missing/,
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

test("local main notices never choose a checkout, even when one matches", async () => {
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "update-git-"),
  );
  const running = initConfigRepo(join(temp.path, "running"));
  const from = fixtureGit(running, "rev-parse", "HEAD");
  writeFileSync(join(running, "README.md"), "new docs\n");
  fixtureGit(running, "add", "README.md");
  fixtureGit(running, "commit", "-m", "docs");
  const to = fixtureGit(running, "rev-parse", "HEAD");
  const checkout = join(temp.path, ".local/worktrees/new release");
  fixtureGit(running, "worktree", "add", "--detach", checkout, to);
  assert.deepEqual(await localWorkplaceUpdate(running, from), { to });
  let passed = false;
  const watch = watchWorkplaceUpdate(running, from, "/my project", () =>
    passed ? "ready" : "test-required",
  );
  async function afterProbe(now: number) {
    watch(now);
    for (let attempt = 0; attempt < 100; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const [notice] = watch(now);
      if (notice?.id.endsWith(passed ? ":ready" : ":test-required"))
        return notice;
    }
    assert.fail("local update probe did not finish");
  }
  const needsTest = await afterProbe(0);
  assert.equal(
    needsTest.next,
    "agent-bootstrap workplace update --target '/my project' --candidate CHECKOUT --check",
  );
  assert.match(needsTest.workplaceNext!, /origin\/main/);
  fixtureGit(running, "update-ref", "refs/remotes/origin/main", to);
  passed = true;
  const ready = await afterProbe(30_001);
  assert.equal(ready.title, "Workplace を入れ替えられる");
  assert.doesNotMatch(ready.workplaceNext!, /origin\/main/);
  writeFileSync(join(checkout, "README.md"), "changed after check\n");
  await assert.rejects(candidateRelease(checkout, running), /candidate-dirty/);
});

function vmOwner(home: string, name: string, pid: number) {
  const file = microsandboxNameReservation(home, name);
  writeFileSync(
    file,
    JSON.stringify({
      kind: "sandbox",
      pid,
      created: true,
      label: "agent-bootstrap-create=11111111-1111-1111-1111-111111111111",
    }),
    { mode: 0o600 },
  );
  return file;
}

function sharedVolume(state: string) {
  const volume = new Volume(
    {
      image: "/fixture/shared.sparseimage",
      keychainService: "test-volume",
      attach: "while-running",
    },
    state,
  );
  const root = dirname(volume.mount);
  privatePath(root, state, true);
  const lock = join(root, "lock.sqlite");
  const db = new Database(lock);
  chmodSync(lock, 0o600);
  db.exec(
    "CREATE TABLE lease (pid INTEGER); INSERT INTO lease VALUES (0), (99999)",
  );
  return { volume, db };
}

test("the owned resource probe ignores another launcher and the manual lease", async () => {
  using fixture = orchestratorFixture("update-owned-");
  vmOwner(fixture.root, "other", 99999);
  const ours = vmOwner(fixture.root, "ours", 12345);
  const { volume, db } = sharedVolume(fixture.root);
  const check = workplaceOwnershipProbe(fixture.root, [volume], 12345);
  try {
    db.exec("INSERT INTO lease VALUES (12345)");
    assert.deepEqual(await check(), { sandboxes: ["ours"], leases: true });
    rmSync(ours);
    db.exec("DELETE FROM lease WHERE pid=12345");
    assert.deepEqual(await check(), { sandboxes: [], leases: false });
    writeFileSync(
      microsandboxNameReservation(fixture.root, "unknown"),
      "incomplete",
      { mode: 0o600 },
    );
    await assert.rejects(check, /unsafe-microsandbox-owner-record/);
  } finally {
    db.close();
  }
});

type Scenario =
  | "check"
  | "success"
  | "candidate changed"
  | "exited"
  | "wrong version"
  | "no receipt"
  | "environment changed"
  | "migration"
  | "migration declined"
  | "database newer"
  | "backup failed"
  | "shared backup"
  | "shared backup busy"
  | "ready audit failed"
  | "ready audit and report failed"
  | "ready report failed"
  | "resume controls"
  | "legacy status"
  | "secret test refused"
  | "secret test keychain"
  | "secret test unknown"
  | "secret test declined"
  | "drain running"
  | "drain cancelled"
  | "drain expired";

async function commandFixture(scenario: Scenario, wire: boolean) {
  using temp = mkdtempDisposableSync(join(realpathSync("/tmp"), "wsup-"));
  const env = {
    ...configEnv(temp.path),
    MSB_HOME: join(temp.path, "msb"),
    GH_CONFIG_DIR: "/fixture/original-gh",
  };
  mkdirSync(env.MSB_HOME, { mode: 0o700 });
  const running = initConfigRepo(join(temp.path, "running"));
  const target = initConfigRepo(join(temp.path, "target"));
  addProject(target, "target", env);
  const needsSecretTest = scenario.startsWith("secret test ");
  if (needsSecretTest)
    writePrivateConfig(userConfigPath(env), configRoot(env), {
      version: 1,
      claude: { auth: "external" },
      secrets: { fixture: { keychainService: "fixture-private-service" } },
      secretEnv: { FIXTURE_KEY: { secret: "fixture", actors: ["Executor"] } },
    });
  const directory = projectStateDirectory("target", env);
  privatePath(directory, userStateDirectory(env), true);
  const from = fixtureGit(running, "rev-parse", "HEAD");
  mkdirSync(join(running, "src/onboarding"), { recursive: true });
  mkdirSync(join(running, "spike/local-orchestrator"), { recursive: true });
  mkdirSync(join(running, "images"));
  writeFileSync(
    join(running, "images/profiles.lock.json"),
    readFileSync(new URL("../images/profiles.lock.json", import.meta.url)),
  );
  writeFileSync(join(running, "package.json"), '{"type":"module"}');
  writeFileSync(join(running, "bun.lock"), "{}");
  writeFileSync(
    join(running, "spike/local-orchestrator/concierge.ts"),
    "export {};\n",
  );
  const migrateProject = [
    "migration",
    "migration declined",
    "backup failed",
  ].includes(scenario);
  const migrateShared = ["shared backup", "shared backup busy"].includes(
    scenario,
  );
  const candidateStateDelta = migrateProject
    ? 1
    : scenario === "database newer"
      ? -1
      : 0;
  const module = new URL(
    "../src/onboarding/workplace-update-candidate.ts",
    import.meta.url,
  ).href;
  writeFileSync(
    join(running, "src/onboarding/workplace-update-candidate.ts"),
    `
    import * as real from ${JSON.stringify(module)};
    export * from ${JSON.stringify(module)};
    export const workplaceSchemaVersions = {
      state: real.workplaceSchemaVersions.state + ${candidateStateDelta},
      audit: real.workplaceSchemaVersions.audit + ${Number(migrateProject)},
    };
    export async function runSecretTest(root, host, variable, target) {
      await host.command("fixture-secret-test", [root, variable, target]);
      return {
        pass: false,
        reason: "probe-refused",
        message: "The fixture declined the probe " + String.fromCodePoint(27, 10, 8238),
        checks: { fileTools: false },
      };
    }
    export function inspectWorkplaceCandidate(root, host, args, artifacts) {
      return real.inspectWorkplaceCandidate(root, host, args, artifacts, {
        doctor: () => host.command("fixture-startup", args).then(() => ({ first: undefined })),
        loadWorkplaceAssets: async () => new Map(),
      });
    }
  `,
  );
  fixtureGit(running, "add", ".");
  fixtureGit(running, "commit", "-m", "candidate");
  const to = fixtureGit(running, "rev-parse", "HEAD");
  const checkout = join(temp.path, "candidate");
  fixtureGit(running, "worktree", "add", "--detach", checkout, to);

  const args = [
    "--target",
    target,
    "--continue",
    "--claude-auth",
    "external",
    "--mode",
    "default",
    "--dev-bridge",
    "--dev-bridge-host-checks",
    "--dev-bridge-port",
    "8877",
    "--dev-bridge-allow-origin",
    "https://fixture.example.ts.net",
  ];
  const calls: string[][] = [];
  const secretTestCalls: string[][] = [];
  const host: Host = {
    platform: "darwin",
    arch: "arm64",
    bun: "fixture",
    env:
      scenario === "environment changed"
        ? { ...env, GH_CONFIG_DIR: "/fixture/other-gh" }
        : env,
    async command(file, argv) {
      if (file === "fixture-secret-test") {
        assert.ok(needsSecretTest, "unexpected secret test");
        secretTestCalls.push([...argv]);
        if (scenario === "secret test keychain") {
          const error = new KeychainReadError();
          error.message = "fixture-private-keychain-failure";
          throw error;
        }
        if (scenario === "secret test unknown")
          throw new Error("fixture-private-unexpected-failure");
        return { code: 0, stdout: "" };
      }
      assert.equal(file, "fixture-startup");
      calls.push([...argv]);
      return { code: 0, stdout: "" };
    },
    fetch() {
      return assert.fail("unexpected network");
    },
  };
  const oldChild = wire
    ? spawn(
        process.execPath,
        ["--no-env-file", "-e", "setInterval(() => {}, 1000)"],
        { stdio: "ignore" },
      )
    : undefined;
  const oldPid = oldChild?.pid ?? 0x7ffffffe;
  vmOwner(env.MSB_HOME, "other", 99999);
  const { volume, db } = sharedVolume(userStateDirectory(env));
  const stateFile = join(directory, "state.db");
  const auditFile = join(directory, "audit.sqlite");
  const store = OrchestratorStore.open(stateFile, null);
  const audit = new SqliteAudit(auditFile);
  const admissionFile = join(
    userStateDirectory(env),
    "vm-job-admission.sqlite",
  );
  if (migrateShared) {
    const admission = new Database(admissionFile);
    try {
      chmodSync(admissionFile, 0o600);
      admission.exec(
        "CREATE TABLE exclusive_waiters (position INTEGER PRIMARY KEY, token TEXT UNIQUE)",
      );
    } finally {
      admission.close();
    }
  }
  const stopped = new AbortController();
  const exited = Promise.withResolvers<number>();
  let clock = Date.now();
  let runningJob = scenario.startsWith("drain ");
  const control = createWorkplaceUpdateControl({
    root: running,
    commit: from,
    args,
    env,
    store,
    directory,
    signal: stopped.signal,
    ready: () => true,
    busy: () => (runningJob ? ["fixture job"] : []),
    stop: () => stopped.abort(),
    ownership: workplaceOwnershipProbe(env.MSB_HOME, [volume], oldPid),
    clock: () => clock,
  });
  let launchArgs: string[] | undefined;
  let launchSignal: AbortSignal | undefined;
  let heldAfterStop: (() => void) | undefined;
  let releaseTimer: ReturnType<typeof setTimeout> | undefined;
  let statusReads = 0;
  let stopCalls = 0;
  let output = "";
  let warnings = "";
  let candidateExited = false;
  let checkpointAtStop = false;
  const prompts: string[] = [];
  let oldStatus: Awaited<ReturnType<typeof control.status>> | undefined;
  const versions = {
    state: sqliteVersion(stateFile),
    audit: sqliteVersion(auditFile),
  };
  const pid = 54321;
  const updates = join(directory, "workplace-updates");
  function operationFile(phase: string) {
    const started = readdirSync(updates).find((entry) =>
      entry.endsWith(".started.json"),
    );
    assert.ok(started);
    return join(updates, started.replace(/started\.json$/, phase));
  }
  const operator = {
    ...control,
    async status() {
      if (launchArgs) {
        if (
          scenario === "ready audit failed" ||
          scenario === "ready audit and report failed"
        )
          writeFileSync(
            operationFile("result.json"),
            "fixture already occupied",
          );
        if (scenario !== "ready report failed") exited.resolve(0);
        const firstRef =
          scenario === "resume controls" ? "G1-1\nfixture" : "G1-1";
        const status: WorkplaceUpdateStatus = {
          ...oldStatus!,
          root: checkout,
          commit: scenario === "wrong version" ? from : to,
          instance: "new-instance",
          pid,
          stopping: false,
          resume: [firstRef, "G1-2", "G1-3"],
          resumeDetails: [
            {
              ref: firstRef,
              holdCode: "repair-failed",
              heldAt:
                scenario === "resume controls"
                  ? "2026-12-20T01:00:00.000Z\nfixture"
                  : "2026-12-20T01:00:00.000Z",
              originalHold: {
                code: "actor-failed",
                at:
                  scenario === "resume controls"
                    ? "2026-12-20T00:30:00.000Z\nfixture"
                    : "2026-12-20T00:30:00.000Z",
              },
              repairDraft: {
                id: "00000000-0000-4000-8000-000000000001",
                title: "復旧処理を修正する\n」repair-drafts ID 偽の ID",
              },
            },
            {
              ref: "G1-2",
              holdCode: "secret-test-required",
              heldAt: "2026-12-20T02:00:00.000Z",
            },
            {
              ref: "G1-3",
              holdCode: "repair-failed",
              heldAt: "2026-12-20T03:00:00.000Z",
              repairDraft: {
                withheld: true,
              },
            },
          ],
        };
        if (scenario === "legacy status") delete status.resumeDetails;
        return status;
      }
      oldStatus = await control.status();
      statusReads++;
      if (scenario === "drain running" && statusReads === 3) runningJob = false;
      if (oldStatus.admission && statusReads === 3) {
        if (scenario === "drain cancelled")
          control.cancel(
            oldStatus.instance,
            oldStatus.admission.id,
            "cancelled",
          );
        if (scenario === "drain expired") clock += workplaceDrainMs;
      }
      if (statusReads === 2 && scenario === "candidate changed")
        writeFileSync(
          join(checkout, "bun.lock"),
          "changed during confirmation",
        );
      return { ...oldStatus, pid: oldPid };
    },
    stop(...params: Parameters<typeof control.stop>) {
      stopCalls++;
      return control.stop(...params);
    },
  };
  const io: BootstrapIo = {
    stdin: process.stdin,
    isTTY: true,
    conciergeTTY: true,
    stdout: {
      write(chunk) {
        if (
          scenario === "ready audit and report failed" &&
          chunk.startsWith("workplace-result-audit-failed")
        )
          throw new Error("fixture stdout failure");
        if (
          scenario === "ready report failed" &&
          chunk.includes("再開できる Task")
        ) {
          setImmediate(() => {
            candidateExited = true;
            exited.resolve(0);
          });
          throw new Error("fixture stdout failure");
        }
        if (scenario === "migration" && chunk.includes("再開できる Task"))
          assert.equal(
            JSON.parse(readFileSync(operationFile("result.json"), "utf8"))
              .outcome,
            "ready",
          );
        output += chunk;
      },
    },
    stderr: {
      write(chunk) {
        warnings += chunk;
      },
    },
    prompt(question) {
      assert.ok(
        migrateProject || migrateShared || needsSecretTest,
        "unexpected prompt",
      );
      prompts.push(question);
      if (needsSecretTest)
        return scenario === "secret test declined" ? undefined : "secrets test";
      return scenario === "migration declined" ? "" : "DB移行";
    },
  };
  const closeFixture = () => {
    store.close();
    audit.close();
    db.close();
  };
  let cleanup: Promise<void> | undefined;
  stopped.signal.addEventListener("abort", () => {
    if (scenario === "no receipt") return;
    cleanup = control.cleanedUp().then(() => {
      if (migrateProject || migrateShared) {
        store.close();
        audit.close();
        checkpointAtStop = [stateFile, auditFile].every(
          (file) =>
            (statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) ===
            0,
        );
      }
      if (scenario === "backup failed")
        writeFileSync(operationFile("backup"), "fixture backup path is a file");
      // A separate job can take a slot after the old launcher has stopped.
      // In the shared-backup fixture, hold the locks without migrating admission.
      heldAfterStop = migrateShared ? tryIdleVmJobs(env) : tryStartVmJob(env);
      assert.ok(heldAfterStop);
      if (scenario === "shared backup") {
        releaseTimer = setTimeout(() => {
          heldAfterStop?.();
          heldAfterStop = undefined;
        }, 250);
      }
      oldChild?.kill();
    });
  });
  const before = [
    readFileSync(stateFile),
    readFileSync(auditFile),
    sqliteVersion(stateFile),
    sqliteVersion(auditFile),
  ];
  let server: Awaited<ReturnType<typeof listenOperatorApi>> | undefined;
  try {
    if (wire)
      server = await listenOperatorApi({
        stateDirectory: directory,
        store,
        target,
        workplaceUpdate: operator,
      });
    function launch(root: string, inherited: string[], signal: AbortSignal) {
      assert.equal(root, checkout);
      assert.equal(stopped.signal.aborted, true);
      launchArgs = inherited;
      launchSignal = signal;
      if (scenario === "exited") exited.resolve(1);
      if (scenario === "migration") {
        for (const [file, previous] of [
          [stateFile, versions.state],
          [auditFile, versions.audit],
        ] as const) {
          const db = new Database(file);
          try {
            db.exec(`PRAGMA user_version=${previous! + 1}`);
          } finally {
            db.close();
          }
        }
      }
      return { pid, exited: exited.promise };
    }
    const result = await runWorkplaceUpdate(
      { check: scenario === "check", target, candidate: checkout },
      running,
      host,
      io,
      launch,
      wire
        ? undefined
        : async (_directory, method, params = {}) => {
            const reply = await workplaceUpdateAction(
              operator,
              method,
              params,
              false,
            );
            if (method === "workplace.updateStop") await cleanup;
            return reply;
          },
    );
    await cleanup;
    const backupPath =
      stopCalls && (migrateProject || migrateShared)
        ? operationFile("backup")
        : undefined;
    const backup =
      backupPath &&
      statSync(backupPath, { throwIfNoEntry: false })?.isDirectory()
        ? backupPath
        : undefined;
    const backedUp = (name: string) =>
      backup && sqliteVersion(join(backup, name));
    return {
      result,
      checkout,
      target,
      prompts,
      versions,
      checkpointAtStop,
      backedUp: {
        state: backedUp("state.db"),
        audit: backedUp("audit.sqlite"),
        admission: backedUp("vm-job-admission.sqlite"),
      },
      admissionColumns:
        backup && existsSync(join(backup, "vm-job-admission.sqlite"))
          ? databaseColumns(
              join(backup, "vm-job-admission.sqlite"),
              "exclusive_waiters",
            )
          : undefined,
      output,
      warnings,
      candidateExited,
      outcome:
        scenario === "ready report failed"
          ? JSON.parse(readFileSync(operationFile("result.json"), "utf8"))
              .outcome
          : undefined,
      args,
      launchArgs,
      launchAborted: launchSignal?.aborted,
      stopCalls,
      admissionOpen: control.canStart(),
      admissionEnd: (await control.status().catch(() => undefined))
        ?.admissionEnd,
      calls,
      secretTestCalls,
      after: [
        readFileSync(stateFile),
        readFileSync(auditFile),
        sqliteVersion(stateFile),
        sqliteVersion(auditFile),
      ],
      before,
      evidence: existsSync(join(directory, "workplace-updates"))
        ? readdirSync(join(directory, "workplace-updates"))
        : [],
    };
  } finally {
    clearTimeout(releaseTimer);
    heldAfterStop?.();
    oldChild?.kill();
    await server?.close();
    closeFixture();
  }
}

test("read-only preflight preserves both DBs and writes only its notice evidence", async () => {
  const result = await commandFixture("check", false);
  assert.equal(result.result, 0, result.output);
  assert.match(result.output, /origin\/main/);
  assert.deepEqual(result.calls, [result.args]);
  assert.deepEqual(result.before, result.after);
  assert.equal(result.stopCalls, 0);
  assert.equal(result.launchArgs, undefined);
  assert.match(result.evidence.join(" "), /^preflight-[a-f0-9]{40}.json$/);
});

for (const [scenario, code] of [
  ["success", undefined],
  ["candidate changed", "workplace-candidate-dirty"],
  ["no receipt", "workplace-cleanup-unconfirmed"],
  ["exited", "workplace-candidate-exited"],
  ["wrong version", "workplace-candidate-started-wrong-version"],
] as const) {
  test(`the actual update command handles ${scenario}`, async () => {
    const result = await commandFixture(scenario, false);
    assert.equal(result.result, code ? 1 : 0, result.output);
    if (code) assert.match(result.output, new RegExp(code));
    if (scenario === "candidate changed") assert.equal(result.stopCalls, 0);
    if (
      scenario === "success" ||
      scenario === "exited" ||
      scenario === "wrong version"
    ) {
      assert.deepEqual(result.launchArgs, result.args);
      assert.equal(result.launchAborted, scenario !== "success");
    } else {
      assert.equal(result.launchArgs, undefined);
    }
    if (scenario === "success")
      assert.match(result.output, /Workplace を起動しました/);
    if (scenario === "exited" || scenario === "wrong version") {
      assert.ok(
        result.output.includes(
          `bun --no-env-file --no-install ${result.checkout}/bin/agent-bootstrap.ts doctor --target ${result.target} --claude-auth external`,
        ),
      );
      assert.doesNotMatch(result.output, /^agent-bootstrap doctor /m);
    }
  });
}

test("the actual update reports only the names of mismatched launch variables", async () => {
  const result = await commandFixture("environment changed", false);
  assert.equal(result.result, 1, result.output);
  assert.match(result.output, /起動元と異なる環境変数 GH_CONFIG_DIR/);
  assert.doesNotMatch(result.output, /original-gh|other-gh/);
  assert.equal(result.stopCalls, 0);
});

test("the command waits for running work and proceeds through the guarded stop", async () => {
  const result = await commandFixture("drain running", false);
  assert.equal(result.result, 0, result.output);
  assert.match(result.output, /待っている仕事: fixture job/);
  assert.match(result.output, /期限 .*取り消し/s);
  assert.equal(result.stopCalls, 1);
  assert.equal(result.admissionEnd?.reason, "stopped");
});

for (const [scenario, reason] of [
  ["drain cancelled", "cancelled"],
  ["drain expired", "expired"],
  ["secret test declined", "failed"],
  ["candidate changed", "failed"],
] as const) {
  test(`the command reopens admission before stopping after ${scenario}`, async () => {
    const result = await commandFixture(scenario, false);
    assert.equal(result.result, 1, result.output);
    assert.equal(result.admissionOpen, true);
    assert.equal(result.admissionEnd?.reason, reason);
    assert.equal(result.stopCalls, 0);
    assert.equal(result.secretTestCalls.length, 0);
  });
}

test("the operator update runs over the local Unix socket", async (t) => {
  try {
    const result = await commandFixture("success", true);
    assert.equal(result.result, 0, result.output);
    assert.deepEqual(result.launchArgs, result.args);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EPERM" ||
      (error as NodeJS.ErrnoException).syscall !== "listen"
    )
      throw error;
    t.skip("Unix socket listen is restricted in this sandbox");
  }
});

test("a source change uses matching operator evidence and current pass records in the notice", async () => {
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "update-evidence-"),
  );
  const env = configEnv(temp.path);
  const state = userStateDirectory(env);
  privatePath(state, state, true);
  const config = projectConfigDirectory("fixture", env);
  const running = initConfigRepo(join(temp.path, "running"));
  const from = fixtureGit(running, "rev-parse", "HEAD");
  mkdirSync(join(running, "src"));
  writeFileSync(
    join(running, "src/update.ts"),
    "export const changed = true;\n",
  );
  fixtureGit(running, "add", ".");
  fixtureGit(running, "commit", "-m", "source update");
  const to = fixtureGit(running, "rev-parse", "HEAD");
  const checkout = join(temp.path, "candidate");
  fixtureGit(running, "worktree", "add", "--detach", checkout, to);
  const args = ["--target", "/fixture"];
  const binding = () => workplacePreflightBinding(env, config, args);
  const facts = secretTestFacts(
    {
      secretEnv: {
        FIXTURE_KEY: { actors: ["Executor"], secret: "fixture" },
      },
    },
    state,
    ALPINE_3_23.reference,
  );
  const watch = watchWorkplaceUpdate(running, from, "/fixture", (commit) =>
    readWorkplacePreflight(state, commit, binding(), env),
  );
  async function noticeAt(now: number, state: string) {
    watch(now);
    for (let attempt = 0; attempt < 150; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const [notice] = watch(now);
      if (notice?.id.endsWith(`:${state}`)) return notice;
    }
    assert.fail(`expected ${state}`);
  }
  assert.match((await noticeAt(0, "available")).next, /CHECKOUT --check$/);
  saveWorkplacePreflight(state, to, binding(), facts);
  assert.equal(
    (await noticeAt(30_001, "test-required")).title,
    "Workplace の更新には検査が必要",
  );
  recordSecretTestPass(state, "FIXTURE_KEY");
  assert.equal(
    (await noticeAt(60_002, "ready")).title,
    "Workplace を入れ替えられる",
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    outputLanguage: "ja",
  });
  assert.match((await noticeAt(90_003, "available")).next, /--check$/);
});

test("update blockers show each journal source and resume only eligible v2 holds", async (t) => {
  using fixture = orchestratorFixture("update-blockers-");
  const { store } = fixture;
  store.enableV2Runtime();
  const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
  const origin = { kind: "operator" } as const;
  const goalProposal = store.proposeGoal(
    {
      title: "Goal",
      description: "",
      acceptance: ["Pass"],
      scope: {
        paths: ["src/"],
        profiles: ["base"],
        actors: ["Executor"],
        maxTasks: 3,
        budgets,
      },
    },
    origin,
  );
  const goalId = store.decide(goalProposal.id, {
    digest: goalProposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  }).goalId!;
  const proposed = store.proposeTask(
    {
      goalId,
      title: "Task",
      description: "",
      acceptance: ["Pass"],
      actor: "Executor",
      profile: "base",
      paths: ["src/a.ts"],
      dependsOn: [],
      budgets,
    },
    { kind: "host" },
  );
  const id =
    proposed.status === "registered"
      ? proposed.taskId
      : store.decide(proposed.id, {
          digest: proposed.digest,
          decision: "approve",
          answerer: { kind: "human" },
        }).taskId!;
  const task = store.knownV2Task(id)!;
  const heldAt = Date.parse("2026-12-20T00:30:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now: heldAt });
  t.after(() => t.mock.timers.reset());
  const firstHold = store.transitionV2Task(id, task.revision, {
    stage: task.stage,
    holdReason: "secret-test-required",
    reason: "fixture",
  })!;
  assert.deepEqual(store.workplaceUpdateResumable(), [
    {
      ref: "G1-1",
      holdCode: "secret-test-required",
      heldAt: firstHold.updatedAt,
    },
  ]);
  t.mock.timers.setTime(heldAt + 30 * 60_000);
  const failedHold = store.transitionV2Task(id, firstHold.revision, {
    stage: task.stage,
    holdReason: "repair-failed",
    reason: "fixture",
    investigatorOriginalHold: firstHold.holdReason!,
  })!;
  const draft = {
    title: "復旧処理を修正する",
    objective: "再開できるようにする",
    acceptance: ["停止の原因を取り除く"],
    trustBoundary: "clear",
    suggestedIntegration: "auto-merge",
  };
  function recordDraft(value: unknown) {
    return store.workflowWrite((_db, audit) => ({
      id: audit.append("task.repair-state", "task", id, {
        revision: failedHold.revision,
        status: "failed",
        reason: "fixture",
        draft: value,
      }),
      at: audit.at,
      goalId,
      taskId: id,
      draft: value,
      reason: "fixture",
    }));
  }
  const row = recordDraft(draft);
  const draftId = row.id;
  assert.deepEqual(store.workplaceUpdateResumable(), [
    {
      ref: "G1-1",
      holdCode: "repair-failed",
      heldAt: failedHold.updatedAt,
      originalHold: { code: "secret-test-required", at: firstHold.updatedAt },
      repairDraft: row,
    },
  ]);
  const env = configEnv(fixture.root);
  const createControl = (scan?: CredentialScanner) =>
    createWorkplaceUpdateControl({
      root: "/running",
      commit: "1".repeat(40),
      args: [],
      env,
      store,
      directory: fixture.root,
      signal: new AbortController().signal,
      ready: () => true,
      busy: () => [],
      stop() {},
      async ownership() {
        return { sandboxes: [], leases: false };
      },
      ...(scan && { scan }),
    });
  const firstScan = Promise.withResolvers<void>();
  let scanCalls = 0;
  const control = createControl(async () => {
    if (++scanCalls === 1) await firstScan.promise;
  });
  const pending = Promise.all([control.status(), control.status()]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  firstScan.reject(new Error("fixture temporary scan failure"));
  const [status, overlappingStatus] = await pending;
  assert.equal(scanCalls, 1);
  assert.deepEqual(overlappingStatus.resumeDetails, status.resumeDetails);
  assert.deepEqual(status.resume, ["G1-1"]);
  assert.deepEqual(status.resumeDetails, [
    {
      ref: "G1-1",
      holdCode: "repair-failed",
      heldAt: failedHold.updatedAt,
      originalHold: { code: "secret-test-required", at: firstHold.updatedAt },
      repairDraft: { withheld: true },
    },
  ]);
  const clean = await control.status();
  assert.deepEqual(clean.resumeDetails, [
    {
      ...status.resumeDetails![0],
      repairDraft: { id: draftId, title: draft.title },
    },
  ]);
  assert.deepEqual((await control.status()).resumeDetails, clean.resumeDetails);
  assert.equal(scanCalls, 3);

  async function listDrafts(since?: string) {
    let stdout = "";
    let stderr = "";
    const code = await runCli(
      [
        "--db",
        fixture.filename,
        "repair-drafts",
        ...(since ? ["--since", since] : []),
      ],
      {
        stdin: process.stdin,
        stdout: { write: (chunk) => (stdout += chunk) },
        stderr: { write: (chunk) => (stderr += chunk) },
        isTTY: false,
        prompt: () => assert.fail("repair-drafts should never prompt"),
      },
      fixture.root,
      env,
    );
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout);
  }

  assert.deepEqual(await listDrafts(), [row]);
  for (const pattern of [
    ...[
      row.id,
      row.at,
      row.goalId,
      row.taskId,
      draft.title,
      draft.objective,
      ...draft.acceptance,
      draft.trustBoundary,
      draft.suggestedIntegration,
      row.reason,
    ].map((field) => `^${field}$`),
    String.raw`^\{"draft":`,
  ]) {
    const config = { leakPatterns: [pattern] };
    writePrivateConfig(userConfigPath(env), configRoot(env), {
      version: 1,
      claude: config,
    });
    const scan = createCredentialScanner(config, undefined, () => {});
    assert.equal((await listDrafts())[0].withheld, "credential-leak", pattern);
    assert.deepEqual(
      (await createControl(scan).status()).resumeDetails,
      status.resumeDetails,
      pattern,
    );
  }

  writePrivateConfig(userConfigPath(env), configRoot(env), { version: 1 });
  const secret = recordDraft({
    ...draft,
    title: "Bearer fixture_private_repair_title",
  });
  assert.equal((await listDrafts(draftId))[0].withheld, "credential-leak");
  assert.deepEqual(
    (await createControl().status()).resumeDetails,
    status.resumeDetails,
  );

  recordDraft(null);
  assert.equal((await listDrafts(secret.id))[0].withheld, "invalid-draft");
  assert.deepEqual(
    (await control.status()).resumeDetails,
    status.resumeDetails,
  );
  const nextHold = store.transitionV2Task(id, failedHold.revision, {
    stage: task.stage,
    holdReason: "secret-test-required",
    reason: "fixture",
  })!;
  assert.deepEqual(store.workplaceUpdateResumable(), [
    {
      ref: "G1-1",
      holdCode: "secret-test-required",
      heldAt: nextHold.updatedAt,
    },
  ]);
  store.transitionV2Task(id, nextHold.revision, {
    stage: task.stage,
    holdReason: "executor-question",
    reason: "fixture",
  });
  assert.deepEqual(store.workplaceUpdateResumable(), []);

  const execution = store.createExecution({
    actor: "Planner",
    mode: "goal-design",
    goalId,
    requestedBy: { kind: "host" },
  });
  store.startExecution(execution.id);
  store.workflowWrite((db) => {
    db.query("UPDATE tasks SET status = 'running' WHERE id = ?").run(id);
    db.query(
      `INSERT INTO check_runs (id, task_id, check_name, location, mode, point, commit_oid, status, started_at)
      VALUES ('check', ?, 'fixture', 'host', 'gate', 'before-pr', ?, 'running', ?)`,
    ).run(id, "1".repeat(40), new Date().toISOString());
    db.query(
      `INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
      VALUES (?, ?, 'host-check.v2-started', 'task', ?, ?)`,
    ).run(
      randomUUID(),
      new Date().toISOString(),
      id,
      JSON.stringify({ runId: "check", proposalId: randomUUID() }),
    );
  });
  assert.deepEqual(store.workplaceUpdateBlockers(), [
    "実行中の Task 1 件",
    "実行中のエージェントの仕事 1 件",
    "実行中の Check 1 件",
    "ホスト検査の状態 running",
  ]);
});

test("update confirms and backs up the stopped DBs before launching a schema upgrade", async () => {
  const result = await commandFixture("migration", false);
  assert.equal(result.result, 0, result.output);
  assert.equal(result.prompts.length, 1);
  assert.match(result.prompts[0]!, /停止後に DB のバックアップ.*「DB移行」/);
  assert.match(
    result.output,
    new RegExp(
      `state\\.db ${result.versions.state} → ${result.versions.state! + 1}`,
    ),
  );
  assert.match(
    result.output,
    new RegExp(
      `audit\\.sqlite ${result.versions.audit} → ${result.versions.audit! + 1}`,
    ),
  );
  assert.equal(result.checkpointAtStop, true);
  assert.deepEqual(result.backedUp, {
    ...result.versions,
    admission: undefined,
  });
  assert.deepEqual(result.after.slice(2), [
    result.versions.state! + 1,
    result.versions.audit! + 1,
  ]);
  assert.ok(
    result.output.indexOf("切替前の DB バックアップ") <
      result.output.indexOf("Workplace を起動しました"),
  );
  assert.ok(
    result.output.includes(
      `bun --no-env-file --no-install ${result.checkout}/bin/agent-bootstrap.ts --target ${result.target} task-resume G1-1`,
    ),
  );
  const withDraft = result.output.slice(
    result.output.indexOf("再開できる Task G1-1"),
    result.output.indexOf("再開できる Task G1-2"),
  );
  assert.match(
    withDraft,
    /停止理由 修理を諦めた  停止時刻 2026-12-20T01:00:00\.000Z/,
  );
  assert.match(
    withDraft,
    /元の停止理由 エージェントの実行エラー  元の停止時刻 2026-12-20T00:30:00\.000Z/,
  );
  assert.ok(
    withDraft.includes(
      "修理案 repair-drafts ID 00000000-0000-4000-8000-000000000001 「復旧処理を修正する\\u000a\\u300drepair-drafts ID 偽の ID」",
    ),
  );
  const withoutDraft = result.output.slice(
    result.output.indexOf("再開できる Task G1-2"),
    result.output.indexOf("再開できる Task G1-3"),
  );
  assert.match(
    withoutDraft,
    /停止理由 シークレットの動作確認が必要  停止時刻 2026-12-20T02:00:00\.000Z/,
  );
  assert.doesNotMatch(withoutDraft, /修理案|元の停止/);
  const withheldDraft = result.output.slice(
    result.output.indexOf("再開できる Task G1-3"),
  );
  assert.deepEqual(withheldDraft.trimEnd().split("\n").slice(2), [
    "  修理案あり（伏せた）",
  ]);
  assert.match(
    result.output,
    /「再開可能」は再開操作を受け付けるという意味で、停止原因が解消したことは保証しません。/,
  );
});

test("update leaves the old launcher serving if the operator declines migration", async () => {
  const result = await commandFixture("migration declined", false);
  assert.equal(result.result, 1, result.output);
  assert.match(result.output, /workplace-migration-not-confirmed/);
  assert.equal(result.prompts.length, 1);
  assert.equal(result.stopCalls, 0);
  assert.equal(result.launchArgs, undefined);
  assert.deepEqual(result.after, result.before);
});

test("update rejects a DB newer than the candidate before requesting a stop", async () => {
  const result = await commandFixture("database newer", false);
  assert.equal(result.result, 1, result.output);
  assert.match(result.output, /workplace-database-version-incompatible/);
  assert.deepEqual(result.prompts, []);
  assert.equal(result.stopCalls, 0);
  assert.equal(result.launchArgs, undefined);
  assert.deepEqual(result.after, result.before);
});

test("update waits for a shared slot and saves admission before its migration", async () => {
  const result = await commandFixture("shared backup", false);
  assert.equal(result.result, 0, result.output);
  assert.match(
    result.output,
    /vm-job-admission\.sqlite（exclusive_waiters の移行）/,
  );
  assert.equal(result.prompts.length, 1);
  assert.deepEqual(result.backedUp, { ...result.versions, admission: 0 });
  assert.deepEqual(result.admissionColumns, ["position", "token"]);
});

for (const [scenario, code] of [
  ["backup failed", "workplace-backup-failed"],
  ["shared backup busy", "workplace-shared-backup-vm-jobs-busy"],
] as const) {
  test(
    `update leaves the candidate stopped after ${scenario}`,
    { timeout: 15_000 },
    async () => {
      const result = await commandFixture(scenario, false);
      assert.equal(result.result, 1, result.output);
      assert.equal(result.stopCalls, 1);
      assert.equal(result.launchArgs, undefined);
      assert.match(result.output, new RegExp(code));
      assert.match(result.output, /保存が済むまで候補版を起動しないでください/);
      assert.match(result.output, /sqlite3 -readonly .*\.backup/);
      assert.match(result.output, /\/target\/state\.db/);
      assert.match(result.output, /\/target\/audit\.sqlite/);
      if (scenario === "shared backup busy")
        assert.match(
          result.output,
          /agent-bootstrap\/vm-job-admission\.sqlite/,
        );
      assert.doesNotMatch(result.output, /bin\/agent-bootstrap\.ts workplace /);
    },
  );
}

test("update reports the ready launcher when only the result audit fails", async () => {
  const result = await commandFixture("ready audit failed", false);
  assert.equal(result.result, 1, result.output);
  assert.match(
    result.output,
    /Workplace は稼働中です。入れ替え結果の監査を書き込めませんでした/,
  );
  assert.doesNotMatch(
    result.output,
    /起動結果を確認してください|bin\/agent-bootstrap\.ts workplace /,
  );
  assert.equal(result.launchAborted, false);
});

test("update reports the ready audit failure once on stderr when stdout fails", async () => {
  const result = await commandFixture("ready audit and report failed", false);
  assert.equal(result.result, 1, result.output);
  assert.equal(result.launchAborted, false);
  assert.doesNotMatch(result.output, /workplace-result-audit-failed/);
  assert.equal(
    result.warnings,
    "workplace-result-audit-failed  候補版の Workplace は稼働中です。入れ替え結果の監査を書き込めませんでした。\n",
  );
});

test("update warns once when ready output fails and preserves the ready outcome", async () => {
  const result = await commandFixture("ready report failed", false);
  assert.equal(result.result, 0, result.output);
  assert.equal(result.outcome, "ready");
  assert.equal(result.launchAborted, false);
  assert.equal(result.candidateExited, true);
  assert.equal(
    result.warnings,
    "警告: Workplace の起動後の案内を表示できませんでした。\n",
  );
  assert.doesNotMatch(
    result.output,
    /監査を書き込めませんでした|workplace-update-failed/,
  );
});

test("update keeps control characters in resume fields on one line", async () => {
  const result = await commandFixture("resume controls", false);
  assert.equal(result.result, 0, result.output);
  assert.ok(result.output.includes("再開できる Task G1-1\\u000afixture  bun "));
  assert.ok(result.output.includes("task-resume $'G1-1\\U0000000afixture'\n"));
  assert.ok(
    result.output.includes("停止時刻 2026-12-20T01:00:00.000Z\\u000afixture\n"),
  );
  assert.ok(
    result.output.includes(
      "元の停止時刻 2026-12-20T00:30:00.000Z\\u000afixture\n",
    ),
  );
});

test("update prints resume commands from legacy status without resume details", async () => {
  const result = await commandFixture("legacy status", false);
  assert.equal(result.result, 0, result.output);
  for (const ref of ["G1-1", "G1-2", "G1-3"])
    assert.ok(result.output.includes(`task-resume ${ref}`));
  assert.doesNotMatch(result.output, /停止理由|修理案/);
  assert.equal(result.warnings, "");
});

for (const scenario of [
  "secret test refused",
  "secret test keychain",
  "secret test unknown",
] as const) {
  test(`update explains ${scenario} and keeps the old launcher serving`, async () => {
    const result = await commandFixture(scenario, false);
    assert.equal(result.result, 1, result.output);
    assert.match(
      result.output,
      /workplace-secret-test-failed.*入れ替えによる停止は行っていません/,
    );
    assert.deepEqual(result.secretTestCalls, [
      [result.checkout, "FIXTURE_KEY", result.target],
    ]);
    assert.equal(result.prompts.length, 1);
    assert.match(result.prompts[0]!, /実 secret を使って検査/);
    assert.ok(
      result.output.includes(
        `bun --no-env-file --no-install ${result.checkout}/bin/agent-bootstrap.ts secrets test FIXTURE_KEY --target ${result.target}`,
      ),
    );
    assert.equal(result.stopCalls, 0);
    assert.equal(result.launchArgs, undefined);
    assert.deepEqual(result.after, result.before);
    if (scenario === "secret test refused") {
      assert.match(result.output, /"pass": false/);
      assert.match(result.output, /"fileTools": false/);
      assert.match(
        result.output,
        /probe-refused The fixture declined the probe \\u001b\\u000a\\u202e/,
      );
      const displayed = result.output.replaceAll("\n", "");
      assert.equal(escapeTerminalControls(displayed), displayed);
    } else {
      assert.doesNotMatch(result.output, /fixture-private/);
      if (scenario === "secret test keychain")
        assert.match(
          result.output,
          /The secret could not be read from Keychain.\nCheck the configured Keychain item/,
        );
      else
        assert.match(
          result.output,
          /The secret self-test stopped before a complete report was available/,
        );
    }
  });
}
