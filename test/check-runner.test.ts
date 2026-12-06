import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  detectCheckApproval,
  matchesCheckApprovalBinding,
} from "../src/local-orchestrator/check-approval.ts";
import {
  GRADING_INPUT_PATH_LIMIT,
  gradingInputChanges,
  gradingInputDigest,
} from "../src/local-orchestrator/check-inputs.ts";
import {
  CheckRunner,
  CheckSlots,
  planChecks,
  VerificationCheckError,
  type VerificationCheckRequest,
} from "../src/local-orchestrator/check-runner.ts";
import {
  parseChecksConfig,
  resolveChecks,
} from "../src/local-orchestrator/checks.ts";
import type { ExecResult } from "../src/sandbox-runtime.ts";

function repository(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "check-runner-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("/usr/bin/git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_ALLOW_PROTOCOL: "",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      },
    }).trim();
  git("init", "-q", "-b", "main", "--template=");
  function write(path: string, text: string) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  function commit() {
    git("add", "-A");
    git("commit", "-qm", "fixture", "--allow-empty");
    return git("rev-parse", "HEAD");
  }
  return { root, git, gitDir: join(root, ".git"), write, commit };
}

const check = {
  name: "unit",
  argv: ["bun", "run", "verify"],
  where: "verification-vm",
  when: ["before-ai-review"],
  mode: "gate",
  inputs: ["package.json"],
};

function localChecks(...definitions: unknown[]) {
  return resolveChecks(
    undefined,
    parseChecksConfig({ profile: "bun", definitions }, "local"),
    [{ name: "native" }],
  )!;
}

test("grading inputs are pinned to blobs and use deterministic pattern and path order", async (t) => {
  const repo = repository(t);
  repo.write("package.json", "{}");
  repo.write("Scripts/one.test.ts", "test");
  repo.write("Scripts/nested/two.test.ts", "test");
  const base = repo.commit();
  const inputs = ["scripts/**/*.test.ts", "package.json", "scripts/"];
  const before = await gradingInputDigest(
    repo.gitDir,
    base,
    inputs,
    "definition",
  );
  assert.match(before, /^[a-f0-9]{64}$/);
  assert.equal(
    await gradingInputDigest(
      repo.gitDir,
      base,
      [...inputs].reverse(),
      "definition",
    ),
    before,
  );
  assert.notEqual(
    await gradingInputDigest(repo.gitDir, base, inputs, "other-definition"),
    before,
  );
  repo.write("unrelated", "only this file changes");
  const unrelated = repo.commit();
  repo.write("package.json", '{"ignored":"dirty checkout"}');
  assert.equal(
    await gradingInputDigest(repo.gitDir, unrelated, inputs, "definition"),
    before,
  );
  assert.deepEqual(
    await gradingInputChanges(repo.gitDir, base, unrelated, inputs),
    [],
  );

  repo.write("package.json", "{}");
  renameSync(
    join(repo.root, "Scripts/one.test.ts"),
    join(repo.root, "Scripts/moved.test.ts"),
  );
  repo.git("add", "-A");
  repo.git("update-index", "--chmod=+x", "package.json");
  repo.git("commit", "-qm", "rename and mode");
  const head = repo.git("rev-parse", "HEAD");
  assert.deepEqual(await gradingInputChanges(repo.gitDir, base, head, inputs), [
    "Scripts/moved.test.ts",
    "Scripts/one.test.ts",
    "package.json",
  ]);
  assert.notEqual(
    await gradingInputDigest(repo.gitDir, head, inputs, "definition"),
    before,
  );

  await assert.rejects(
    gradingInputDigest(repo.gitDir, "HEAD", inputs, "definition"),
  );
  await assert.rejects(
    gradingInputChanges(repo.gitDir, base, "f".repeat(40), []),
  );
  const tree = repo.git("rev-parse", "HEAD^{tree}");
  await assert.rejects(
    gradingInputDigest(repo.gitDir, tree, [], "definition"),
    /pinned Git commit/,
  );
});

test("grading input listing and diff fail closed above the path limit", async (t) => {
  const repo = repository(t);
  const base = repo.commit();
  for (let index = 0; index < GRADING_INPUT_PATH_LIMIT; index++)
    repo.write(`grading/${index}.txt`, "fixture");
  const atLimit = repo.commit();
  assert.equal(
    (await gradingInputChanges(repo.gitDir, base, atLimit, ["grading/"]))
      .length,
    1024,
  );
  await gradingInputDigest(
    repo.gitDir,
    atLimit,
    ["grading/", "grading/**"],
    "definition",
  );
  repo.write("grading/overflow.txt", "one more");
  const overflow = repo.commit();
  await assert.rejects(
    gradingInputDigest(repo.gitDir, overflow, ["grading/"], "definition"),
    /1024-path/,
  );
  await assert.rejects(
    gradingInputChanges(repo.gitDir, base, overflow, ["grading/"]),
    /1024-path/,
  );
});

test("CheckApproval compares parsed declarations and catches a changed callee with the same definition", async (t) => {
  const repo = repository(t);
  const declarationPath = ".agent-bootstrap/project.json";
  const declaration = { version: 1, checks: { definitions: [check] } };
  repo.write(declarationPath, JSON.stringify(declaration));
  repo.write(
    "package.json",
    JSON.stringify({ scripts: { verify: "bun test" } }),
  );
  const base = repo.commit();
  const unchanged = await detectCheckApproval(repo.gitDir, base, base);
  assert.equal(unchanged.required, false);

  repo.write(declarationPath, JSON.stringify(declaration, null, 2));
  const formatted = repo.commit();
  assert.deepEqual(
    await detectCheckApproval(repo.gitDir, base, formatted),
    unchanged,
  );

  repo.write(
    "package.json",
    JSON.stringify({ scripts: { verify: "bun test test/unit" } }),
  );
  const callee = repo.commit();
  const changed = await detectCheckApproval(repo.gitDir, base, callee);
  assert.deepEqual(changed, {
    required: true,
    definitionChanged: false,
    inputsChanged: ["package.json"],
    approvalDigest: changed.approvalDigest,
  });
  assert.notEqual(changed.approvalDigest, unchanged.approvalDigest);

  // The same repository pin yields the same approval with private overrides
  // and default profiles in play, including a local override of the same name.
  const approved = parseChecksConfig(declaration.checks, "approved");
  const local = parseChecksConfig(
    {
      profile: "db",
      definitions: [{ ...check, argv: ["private"], inputs: ["local-only"] }],
    },
    "local",
  );
  assert.notEqual(
    resolveChecks(approved, local)!.digest,
    resolveChecks(approved, undefined, undefined, "browser")!.digest,
  );
  repo.write("local-only", "private override input");
  const localChange = repo.commit();
  assert.deepEqual(
    await detectCheckApproval(repo.gitDir, base, localChange),
    changed,
  );

  repo.write(
    declarationPath,
    JSON.stringify({
      version: 1,
      checks: {
        definitions: [{ ...check, argv: ["bun", "run", "other"], inputs: [] }],
      },
    }),
  );
  const edit = repo.commit();
  const definition = await detectCheckApproval(repo.gitDir, callee, edit);
  assert.equal(definition.required, true);
  assert.equal(definition.definitionChanged, true);
  assert.deepEqual(definition.inputsChanged, []);
  assert.notEqual(definition.approvalDigest, changed.approvalDigest);
  assert.deepEqual(
    (await detectCheckApproval(repo.gitDir, base, edit)).inputsChanged,
    ["package.json"],
  );

  repo.write(declarationPath, "{");
  await assert.rejects(detectCheckApproval(repo.gitDir, base, repo.commit()));
});

test("CheckApproval binding requires each of the four values to match", () => {
  const binding = {
    base: "a".repeat(40),
    head: "b".repeat(40),
    checkDefinitionVersion: "c".repeat(64),
    reviewRuleVersion: "d".repeat(64),
  };
  assert.equal(matchesCheckApprovalBinding(binding, { ...binding }), true);
  for (const key of Object.keys(binding) as (keyof typeof binding)[])
    assert.equal(
      matchesCheckApprovalBinding(binding, {
        ...binding,
        [key]: "e".repeat(binding[key].length),
      }),
      false,
    );
});

const exits = (exitCode = 0, stdout = "", stderr = ""): ExecResult => ({
  status: "exited",
  exitCode,
  stdout: Buffer.from(stdout),
  stderr: Buffer.from(stderr),
});

const host = {
  name: "native",
  hostCheck: "native",
  where: "host",
  when: ["before-pr"],
  mode: "gate",
};
const outsideSession = [
  "before-ai-review",
  "before-pr",
  "merge-queue",
  "after-merge",
  "nightly",
] as const;

test("plans the configured point, keeps session Checks out, and defers host gates", async (t) => {
  const repo = repository(t);
  const checks = localChecks(
    { ...check, when: [...outsideSession] },
    {
      ...check,
      name: "session",
      where: "session-vm",
      when: ["implement", "before-pr"],
      mode: "advisory",
    },
    host,
  );
  const commit = repo.commit();
  assert.deepEqual(planChecks(checks, "implement", commit), {
    verification: [],
    hostRequests: [],
  });
  for (const point of outsideSession) {
    const plan = planChecks(checks, point, commit);
    assert.deepEqual(
      plan.verification.map(({ pin }) => pin.name),
      ["unit"],
    );
    assert.deepEqual(
      plan.hostRequests.map(({ hostCheck }) => hostCheck),
      point === "before-pr" ? ["native"] : [],
    );
  }
  const runner = new CheckRunner(
    {
      async run() {
        assert.fail("host check executed");
      },
    },
    new CheckSlots(1),
  );
  const batch = await runner.run({
    taskId: "task",
    gitDir: repo.gitDir,
    checks: localChecks(host),
    commit,
    point: "before-pr",
  });
  assert.equal(batch.status, "pending-host");
  assert.equal(batch.hostRequests[0]?.commit, commit);
  assert.equal(batch.hostRequests[0]?.location, "host");
  assert.deepEqual(batch.gateRuns, []);
});

test("VM runner receives the pin, offline profile, argv and per-Check timeout; only flaky Check failures rerun", async (t) => {
  const repo = repository(t);
  repo.write("package.json", "{}");
  const commit = repo.commit();
  const charges = new Map<string, number>();
  const requests: VerificationCheckRequest[] = [];
  const checks = localChecks(
    {
      ...check,
      argv: ["flaky", "argument with spaces"],
      timeoutMs: 1500,
      flaky: "retry-once",
    },
    { ...check, name: "advice", argv: ["advice"], mode: "advisory" },
  );
  const runner = new CheckRunner(
    {
      async run(request) {
        requests.push(request);
        const name = request.command.argv[0]!;
        const count = (charges.get(name) ?? 0) + 1;
        charges.set(name, count);
        return exits(
          name === "flaky" && count === 2 ? 0 : 1,
          "detail\n",
          "diagnostic\n",
        );
      },
    },
    new CheckSlots(1),
  );
  const { gateRuns, advisoryRuns, status } = await runner.run({
    taskId: "task",
    gitDir: repo.gitDir,
    checks,
    commit,
    point: "before-ai-review",
  });
  assert.equal(status, "pass");
  assert.deepEqual(
    gateRuns.map(({ status, rerun }) => [status, rerun]),
    [
      ["failed", false],
      ["passed", true],
    ],
  );
  assert.equal(advisoryRuns.length, 1);
  assert.equal(advisoryRuns[0]?.status, "failed");
  for (const run of gateRuns) {
    assert.equal(run.commit, commit);
    assert.equal(run.point, "before-ai-review");
    assert.equal(run.taskId, "task");
    assert.equal(run.location, "verification-vm");
    assert.deepEqual(run.result.lastLines, ["detail", "diagnostic"]);
    assert.equal(
      run.result.gradingInputDigest,
      await gradingInputDigest(repo.gitDir, commit, check.inputs, run.digest),
    );
  }
  for (const { command, sandbox, commit: pinned } of requests) {
    assert.equal(pinned, commit);
    assert.deepEqual(Object.keys(sandbox).sort(), [
      "maxLifetimeMs",
      "profile",
      "verification",
    ]);
    assert.equal(sandbox.profile, "bun");
    assert.equal(sandbox.verification, true);
    if (command.argv[0] === "flaky") {
      assert.deepEqual(command.argv, ["flaky", "argument with spaces"]);
      assert.equal(command.timeoutMs, 1500);
    }
  }
});

test("records distinct infrastructure and Check failure codes with bounded JSON evidence", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  const cases = ["broken", "missing", "startup", "timeout"] as const;
  const checks = localChecks(
    ...cases.map((name) => ({
      ...check,
      name,
      argv: [name],
      flaky: name === "broken" ? "none" : "retry-once",
    })),
  );
  const runner = new CheckRunner(
    {
      async run({ command }) {
        switch (command.argv[0]) {
          case "startup":
            throw new VerificationCheckError("vm-start-failed");
          case "missing":
            return exits(127);
          case "timeout":
            return { ...exits(), status: "timed-out", exitCode: null };
          default:
            return exits(
              1,
              "earlier\n",
              "\u0000".repeat(10_000) + "雪fixture\n",
            );
        }
      },
    },
    new CheckSlots(2),
  );
  const batch = await runner.run({
    taskId: "task",
    gitDir: repo.gitDir,
    checks,
    commit,
    point: "before-ai-review",
  });
  assert.equal(batch.status, "fail");
  assert.deepEqual(
    batch.gateRuns.map(({ status, rerun, result }) => [
      status,
      rerun,
      result.code,
    ]),
    [
      ["failed", false, "check-failed"],
      ["error", false, "command-not-found"],
      ["error", false, "vm-start-failed"],
      ["timed-out", false, "runner-timeout"],
    ],
  );
  const evidence = batch.gateRuns[0]!.result;
  assert.equal(evidence.exitCode, 1);
  assert.ok(evidence.durationMs >= 0);
  assert.ok(evidence.lastLines.at(-1)?.endsWith("雪fixture"));
  assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= 4096);
});

test(
  "shares weighted capacity across batches and rejects oversized demands before starting",
  { timeout: 5000 },
  async (t) => {
    const repo = repository(t);
    const commit = repo.commit();
    const slots = new CheckSlots(3);
    const pair = Promise.withResolvers<void>();
    const heavyStarted = Promise.withResolvers<void>();
    let active = 0;
    let started = 0;
    let peak = 0;
    const runner = new CheckRunner(
      {
        async run({ command }) {
          const demand = Number(command.argv[0]);
          if (demand === 2) heavyStarted.resolve();
          active += demand;
          peak = Math.max(peak, active);
          if (++started === 2) pair.resolve();
          await pair.promise;
          active -= demand;
          return exits();
        },
      },
      slots,
    );
    const run = (slots: number) =>
      runner.run({
        taskId: "task",
        gitDir: repo.gitDir,
        commit,
        point: "before-ai-review",
        checks: localChecks({ ...check, slots, argv: [String(slots)] }),
      });
    await assert.rejects(run(4), /host slot capacity/);
    assert.equal(started, 0);
    const heavy = run(2);
    await heavyStarted.promise;
    const results = await Promise.all([heavy, run(1), run(1)]);
    assert.deepEqual(
      results.map(({ status }) => status),
      ["pass", "pass", "pass"],
    );
    assert.equal(peak, 3);
    assert.equal(active, 0);
    assert.equal(started, 3);
  },
);
