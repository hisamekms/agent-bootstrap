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
  const refs = Array.from({ length: 9 }, (_, i) => `G1-${i + 1}`);
  const line = conciergeEventLine(id, refs);
  assert.equal(line, `task-failure ${id} ${refs.slice(0, 8).join(" ")}`);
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
  assert.deepEqual(readdirSync(dir).sort(), ["latest", "token"]);
});

test("arming is audited before it takes effect and expires after 28 minutes", (t) => {
  let now = 1_000;
  let failAudit = true;
  const journal: object[] = [];
  const channel = createConciergeEventChannel({
    dir: join(directory(t), "events"),
    sessionId: "session",
    store: {
      recordConciergeMonitor(session, outcome, detail) {
        assert.equal(channel.armedUntil(), undefined);
        if (failAudit) throw new Error("audit write failed");
        journal.push({ session, outcome, ...detail });
      },
    },
    now: () => now,
    token,
  });
  assert.throws(() => channel.acknowledge(id), {
    code: "monitor-token-mismatch",
  });
  assert.throws(() => channel.acknowledge(token), {
    code: "audit-unavailable",
  });
  assert.equal(channel.armedUntil(), undefined);
  failAudit = false;
  const until = now + CONCIERGE_MONITOR_ARMED_MS;
  const armedUntil = new Date(until).toISOString();
  assert.deepEqual(channel.acknowledge(token), { armedUntil });
  assert.equal(channel.armedUntil(), until);
  now = until;
  assert.equal(channel.armedUntil(), undefined);
  channel.acknowledge(token);
  channel.disarm("undelivered");
  assert.equal(channel.armedUntil(), undefined);
  assert.deepEqual(journal, [
    { session: "session", outcome: "armed", armedUntil },
    {
      session: "session",
      outcome: "armed",
      armedUntil: new Date(until + CONCIERGE_MONITOR_ARMED_MS).toISOString(),
    },
    { session: "session", outcome: "disarmed", reason: "undelivered" },
  ]);
  channel.acknowledge(token);
  failAudit = true;
  channel.disarm("write-failed");
  assert.equal(channel.armedUntil(), undefined);
});

test("lo-watch emits readiness and each new valid line, without replay", async (t) => {
  const dir = directory(t);
  assert.ok(!conciergeWatchScript.includes("'"));
  execFileSync("/bin/sh", ["-n"], { input: conciergeWatchScript });
  const script = join(dir, "watch");
  writeFileSync(
    script,
    conciergeWatchScript
      .replaceAll("/lo-events", dir)
      .replace("sleep 2", "sleep 0.1"),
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
  publish(conciergeEventLine("c".repeat(32), []));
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
  createInterface({ input: child.stdout }).on("line", (line) =>
    seen.push(line),
  );
  async function waitFor(count: number) {
    for (let i = 0; seen.length < count && i < 100; i++) await delay(20);
    assert.equal(seen.length, count);
  }
  await waitFor(1);
  await delay(250);
  assert.deepEqual(seen, [`lo-watch ready ${token}`]);
  const newLine = conciergeEventLine(id, ["G1-2"]);
  publish(newLine);
  await waitFor(2);
  await delay(250);
  publish(`invalid\n${newLine}`);
  await delay(250);
  assert.deepEqual(seen, [`lo-watch ready ${token}`, newLine]);
});
