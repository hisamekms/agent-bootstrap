import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  createCredentialScanner,
  CredentialScanIncomplete,
  maskCredentials,
} from "../src/local-orchestrator/credential-scan.ts";
import {
  evaluateLeakPatterns,
  leakPatternProcessesForTest,
} from "../src/local-orchestrator/leak-pattern-process.ts";
import { wrapLeakPattern } from "../src/local-orchestrator/leak-pattern.ts";
import { expireFirstScanTimer } from "./scan-timer.ts";

const pattern = "^demo$";
const wrapped = [wrapLeakPattern(pattern)!];

function evaluate(text: string) {
  return evaluateLeakPatterns([text], wrapped, false, 32);
}

function currentPid() {
  const pid = leakPatternProcessesForTest().at(-1);
  assert.ok(pid, "no evaluator process");
  return pid;
}

// A killed child can stay a zombie until Bun reaps it. A zombie uses no CPU,
// so it counts as stopped.
function stopped(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
    return true;
  }
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
    encoding: "utf8",
  }).stdout.trim();
  return state === "" || state.startsWith("Z");
}

async function assertGone(pid: number, withinMs = 200) {
  const deadline = performance.now() + withinMs;
  while (performance.now() < deadline) {
    if (stopped(pid)) return;
    await delay(5);
  }
  assert.ok(stopped(pid), `evaluator ${pid} is still running`);
}

async function scanner(t: TestContext, leakPattern = pattern) {
  const state = await mkdtemp(
    join(await realpath(tmpdir()), "leak-pattern-test-"),
  );
  t.after(() => rm(state, { recursive: true, force: true }));
  return createCredentialScanner(
    { leakPatterns: [leakPattern] },
    state,
    () => {},
  );
}

test("a timed-out scan kills and reaps its evaluator", async (t) => {
  const scan = await scanner(t, "(a+)+$");
  let pid: number | undefined;
  await expireFirstScanTimer(async () => {
    const result = assert.rejects(
      scan("a".repeat(120) + "!"),
      CredentialScanIncomplete,
    );
    await Promise.resolve();
    pid = currentPid();
    await result;
  });
  assert.ok(pid);
  assert.ok(!leakPatternProcessesForTest().includes(pid));
  await assertGone(pid);
});

test(
  "a real 400 ms timeout stops the regex that is still running",
  { timeout: 5000 },
  async (t) => {
    // JSC needs about 600 ms on a fast host to give up on this search, so the
    // evaluator is still burning CPU when the real 400 ms timer fires. A Worker
    // kept running after terminate(); the child process must be gone at once.
    const scan = await scanner(t, "(a+)+$");
    const started = performance.now();
    const result = assert.rejects(
      scan("a".repeat(120) + "!"),
      CredentialScanIncomplete,
    );
    await Promise.resolve();
    const pid = currentPid();
    await result;
    // A much faster host may let JSC give up before the timer; the sentinel
    // then reports incomplete and the timeout path is not reached.
    if (performance.now() - started < 400) {
      t.skip("the regex engine gave up before the timer on this host");
      return;
    }
    await assertGone(pid, 50);
  },
);

test("an externally killed evaluator leaves boolean and span scans incomplete", async (t) => {
  const scan = await scanner(t);
  const rejected = assert.rejects(scan("demo"), CredentialScanIncomplete);
  await Promise.resolve();
  const booleanPid = currentPid();
  process.kill(booleanPid, "SIGKILL");
  await rejected;
  await assertGone(booleanPid);

  const masked = maskCredentials("demo", [pattern]);
  const spanPid = currentPid();
  process.kill(spanPid, "SIGKILL");
  assert.equal(await masked, null);
  await assertGone(spanPid);
});

test("sequential scans reuse the resident evaluator and concurrent scans run independently", async () => {
  assert.equal(await evaluate("clean"), false);
  const resident = currentPid();
  assert.equal(await evaluate("Demo"), true);
  assert.deepEqual(leakPatternProcessesForTest(), [resident]);

  const expected = Array.from({ length: 8 }, (_, index) => index % 2 === 0);
  const results = expected.map((matches) =>
    evaluate(matches ? "Demo" : "clean"),
  );
  const pids = leakPatternProcessesForTest();
  assert.equal(pids.length, expected.length);
  assert.ok(pids.includes(resident));
  assert.deepEqual(await Promise.all(results), expected);
  const idle = currentPid();
  assert.deepEqual(leakPatternProcessesForTest(), [idle]);
  await Promise.all(pids.filter((pid) => pid !== idle).map(assertGone));
});

test("aborting a scan kills its evaluator and a pre-aborted scan takes no evaluator", async (t) => {
  const scan = await scanner(t);
  const controller = new AbortController();
  const rejected = assert.rejects(
    scan.withSignal!(controller.signal, "demo"),
    CredentialScanIncomplete,
  );
  await Promise.resolve();
  const pid = currentPid();
  controller.abort();
  await rejected;
  await assertGone(pid);
  assert.deepEqual(leakPatternProcessesForTest(), []);

  await assert.rejects(
    scan.withSignal!(controller.signal, "demo"),
    CredentialScanIncomplete,
  );
  assert.deepEqual(leakPatternProcessesForTest(), []);
});

test("a new evaluator serves requests with a parent-only environment variable set", async () => {
  const previous = process.env.LEAK_PATTERN_ENV_PROBE;
  process.env.LEAK_PATTERN_ENV_PROBE = "x";
  try {
    const prior = leakPatternProcessesForTest();
    // Overlap requests to force a spawn even if there is already an idle child.
    const results = [evaluate("demo"), evaluate("clean")];
    assert.ok(
      leakPatternProcessesForTest().some((pid) => !prior.includes(pid)),
    );
    // The child checks that its environment is empty before serving requests.
    assert.deepEqual(await Promise.all(results), [true, false]);
  } finally {
    if (previous === undefined) delete process.env.LEAK_PATTERN_ENV_PROBE;
    else process.env.LEAK_PATTERN_ENV_PROBE = previous;
  }
});

// 4 MiB spans many pipe buffers while staying well inside the real 400 ms
// timer on a loaded CI host.
test("the evaluator accepts a multi-MiB request and assembles multi-chunk span responses", async () => {
  const suffix = "\n😀 ok";
  const text = "x".repeat(4 * 1024 * 1024 - suffix.length) + suffix;
  assert.equal(
    await evaluateLeakPatterns([text], [wrapLeakPattern("😀 ok$")!], false, 32),
    true,
  );

  const texts = Array<string>(24_000).fill("demo");
  assert.deepEqual(
    await evaluateLeakPatterns(texts, wrapped, true, 32),
    texts.map(() => [[0, 4]]),
  );
});

test("an idle evaluator does not keep its parent alive", async () => {
  const moduleUrl = new URL(
    "../src/local-orchestrator/leak-pattern-process.ts",
    import.meta.url,
  );
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--no-env-file",
      "--no-install",
      "-e",
      `import { evaluateLeakPatterns } from ${JSON.stringify(moduleUrl.href)};
       console.log(await evaluateLeakPatterns(["demo"], ${JSON.stringify(wrapped)}, false, 32));`,
    ],
    { timeout: 2_000 },
  );
  assert.equal(stdout.trim(), "true");
});
