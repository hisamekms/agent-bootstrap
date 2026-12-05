import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  CONCIERGE_MONITOR_ARMED_MS,
  conciergeEventLine,
  conciergeWatchScript,
  createConciergeEventChannel,
  isConciergeEventLine,
} from "../src/local-orchestrator/concierge-events.ts";

const token = "a".repeat(32);
const id = "b".repeat(32);

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "lo-events-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the Concierge channel atomically replaces latest with validated host events", (t) => {
  const dir = join(directory(t), "events");
  const channel = createConciergeEventChannel({
    dir,
    sessionId: "session",
    store: { recordConciergeMonitor() {} },
    token,
  });
  assert.equal(channel.dir, dir);
  assert.equal(statSync(dir).mode & 0o777, 0o755);
  assert.equal(statSync(join(dir, "token")).mode & 0o777, 0o644);
  assert.equal(readFileSync(join(dir, "token"), "utf8"), token);
  const refs = Array.from({ length: 35 }, (_, i) => `G1-${i + 1}`);
  const line = conciergeEventLine(id, refs);
  const included = line.split(" ").slice(2);
  assert.ok(included.length > 8);
  assert.deepEqual(included, refs.slice(0, included.length));
  assert.ok(Buffer.byteLength(line) <= 200);
  assert.ok(Buffer.byteLength(`${line} ${refs[included.length]}`) > 200);
  assert.equal(isConciergeEventLine(line), true);
  channel.publish(line);
  const latest = join(dir, "latest");
  const first = statSync(latest);
  assert.equal(first.mode & 0o777, 0o644);
  assert.equal(readFileSync(latest, "utf8"), line + "\n");
  const second = conciergeEventLine(token, []);
  channel.publish(second);
  assert.notEqual(statSync(latest).ino, first.ino);
  assert.equal(readFileSync(latest, "utf8"), second + "\n");
  for (const bad of [
    "lo-watch ready " + token,
    `task-failure ${id} G1-1\n`,
    `task-failure ${id} ${refs.join(" ")}`,
    `task-failure ${id}` + " G123456789-123456789".repeat(8),
  ]) {
    assert.equal(isConciergeEventLine(bad), false);
    assert.throws(() => channel.publish(bad), /Invalid Concierge event/);
  }
  for (const bad of ["bad", "G1-1\n", "G1-1 G1-2"])
    assert.throws(
      () => conciergeEventLine(id, [bad]),
      /Invalid Concierge event/,
    );
  assert.throws(
    () => conciergeEventLine("invalid", []),
    /Invalid Concierge event/,
  );
  channel.clear();
  assert.equal(readFileSync(latest, "utf8"), "");
  assert.deepEqual(readdirSync(dir).sort(), ["latest", "token"]);
});

test("arming is audited and bounded by the watcher start and host clock", (t) => {
  let now = 1_700_000_000_000;
  let failAudit = true;
  const journal: object[] = [];
  const channel = createConciergeEventChannel({
    dir: join(directory(t), "events"),
    sessionId: "session",
    store: {
      recordConciergeMonitor(session, outcome, detail) {
        if (failAudit) throw new Error("audit write failed");
        journal.push({ session, outcome, ...detail });
      },
    },
    now: () => now,
    token,
  });
  const ready = (at: number, value = token) =>
    `${value}-${Math.floor(at / 1000)}`;
  const start = now;
  assert.throws(() => channel.acknowledge(ready(start, id)), {
    code: "monitor-token-mismatch",
  });
  assert.throws(() => channel.acknowledge(ready(start + 61_000)), {
    code: "monitor-clock-skew",
  });
  assert.throws(() => channel.acknowledge(ready(start)), {
    code: "audit-unavailable",
  });
  assert.equal(channel.armedUntil(), undefined);
  assert.deepEqual(journal, []);
  failAudit = false;

  const until = start + CONCIERGE_MONITOR_ARMED_MS;
  const armedUntil = new Date(until).toISOString();
  assert.deepEqual(channel.acknowledge(ready(start)), { armedUntil });
  now += 120_000;
  assert.deepEqual(channel.acknowledge(ready(start)), { armedUntil });
  assert.equal(channel.armedUntil(), until);
  now = until;
  assert.equal(channel.armedUntil(), undefined);
  assert.throws(() => channel.acknowledge(ready(start)), {
    code: "monitor-expired",
  });
  assert.deepEqual(journal, [
    { session: "session", outcome: "armed", armedUntil },
    { session: "session", outcome: "armed", armedUntil },
  ]);

  channel.acknowledge(ready(now + 60_000));
  assert.equal(channel.armedUntil(), now + CONCIERGE_MONITOR_ARMED_MS);
  failAudit = true;
  channel.disarm("write-failed");
  assert.equal(channel.armedUntil(), undefined);
});

test("lo-watch emits readiness, the seeded event and each changed valid line", async (t) => {
  const dir = directory(t);
  assert.ok(!conciergeWatchScript.includes("'"));
  execFileSync("/bin/sh", ["-n"], { input: conciergeWatchScript });
  const script = join(dir, "watch");
  writeFileSync(
    script,
    conciergeWatchScript
      .replaceAll("/lo-events", dir)
      .replace("sleep 2", "echo polled; sleep 0.1"),
  );
  assert.throws(() => execFileSync("/bin/sh", [script]), {
    status: 1,
    stdout: Buffer.from("lo-watch unavailable\n"),
  });
  writeFileSync(join(dir, "token"), token);
  const publish = (line: string) => {
    writeFileSync(join(dir, "temp"), line + "\n");
    renameSync(join(dir, "temp"), join(dir, "latest"));
  };
  const seeded = conciergeEventLine("c".repeat(32), []);
  publish(seeded);
  const start = Math.floor(Date.now() / 1000);
  const child = spawn("/bin/sh", [script], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  );
  t.after(async () => {
    child.kill();
    await exited;
  });
  const seen: string[] = [];
  let polls = 0;
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line === "polled") polls++;
    else seen.push(line);
  });
  async function waitForPolls(count: number) {
    for (let i = 0; polls < count && i < 100; i++) await delay(20);
    assert.ok(polls >= count);
  }
  await waitForPolls(2);
  const ready = seen[0]!;
  assert.match(ready, new RegExp(`^lo-watch ready ${token}-[0-9]{10}$`));
  const epoch = Number(ready.slice(-10));
  assert.ok(epoch >= start && epoch <= Math.floor(Date.now() / 1000));
  assert.deepEqual(seen, [ready, seeded]);
  const newLine = conciergeEventLine(
    id,
    Array.from({ length: 20 }, (_, i) => `G1-${i + 1}`),
  );
  publish(newLine);
  await waitForPolls(polls + 2);
  assert.deepEqual(seen, [ready, seeded, newLine]);

  for (const bad of [
    `invalid\n${newLine}`,
    `task-failure ${id}` + " G123456789-123456789".repeat(10),
    "",
  ]) {
    publish(bad);
    await waitForPolls(polls + 2);
    assert.deepEqual(seen, [ready, seeded, newLine]);
  }
});
