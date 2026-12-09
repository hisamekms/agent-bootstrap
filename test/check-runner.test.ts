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
  CheckSkipEvidenceError,
  CheckSlots,
  CheckStartCancelled,
  planChecks,
  VerificationCheckError,
  type CheckRunStart,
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
  const gitWithInput = (input: string | undefined, ...args: string[]) =>
    execFileSync("/usr/bin/git", args, {
      cwd: root,
      encoding: "utf8",
      input,
      stdio: ["pipe", "pipe", "pipe"],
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
  const git = (...args: string[]) => gitWithInput(undefined, ...args);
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
  return { root, git, gitWithInput, gitDir: join(root, ".git"), write, commit };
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

test("grading input digest streams tree listings above 8 MiB", async (t) => {
  const repo = repository(t);
  repo.write("package.json", "{}");
  const base = repo.commit();
  const blob = repo.git("rev-parse", "HEAD:package.json");
  // Reuse a subtree to create 44,800 long paths without writing checkout files.
  const subtree = repo.gitWithInput(
    Array.from(
      { length: 224 },
      (_, index) => `100644 blob ${blob}\t${"x".repeat(200)}-${index}\n`,
    ).join(""),
    "mktree",
  );
  const tree = repo.gitWithInput(
    `100644 blob ${blob}\tpackage.json\n` +
      Array.from(
        { length: 200 },
        (_, index) => `040000 tree ${subtree}\tunrelated-${index}\n`,
      ).join(""),
    "mktree",
  );
  const large = repo.git("commit-tree", tree, "-p", base, "-m", "large tree");
  const digest = (commit: string) =>
    gradingInputDigest(repo.gitDir, commit, ["package.json"], "definition");
  assert.equal(await digest(large), await digest(base));
});

test("grading input digest rejects an oversized individual tree record", async (t) => {
  const repo = repository(t);
  repo.write("package.json", "{}");
  const base = repo.commit();
  const blob = repo.git("rev-parse", "HEAD:package.json");
  const tree = repo.gitWithInput(
    `100644 blob ${blob}\t${"é".repeat(4 * 1024 * 1024)}\n`,
    "mktree",
  );
  const commit = repo.git("commit-tree", tree, "-p", base, "-m", "long path");
  await assert.rejects(
    gradingInputDigest(repo.gitDir, commit, ["package.json"], "definition"),
    { code: "output-limit" },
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
        definitions: [
          {
            ...check,
            argv: ["bun", "run", "other"],
            inputs: ["scripts/other.sh"],
          },
        ],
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
  for (const key of ["base", "head"] as const) {
    for (const value of ["", "abcd", "g".repeat(40), "a".repeat(41)]) {
      const invalid = { ...binding, [key]: value };
      assert.equal(matchesCheckApprovalBinding(invalid, invalid), false);
    }
  }
  for (const key of ["checkDefinitionVersion", "reviewRuleVersion"] as const) {
    for (const value of ["", " "]) {
      const invalid = { ...binding, [key]: value };
      assert.equal(matchesCheckApprovalBinding(invalid, invalid), false);
    }
  }
  const sha256 = { ...binding, base: "a".repeat(64), head: "b".repeat(64) };
  assert.equal(matchesCheckApprovalBinding(sha256, sha256), true);
  const uppercase = { ...sha256, head: "B".repeat(64) };
  assert.equal(matchesCheckApprovalBinding(uppercase, uppercase), false);
});

test("CheckApproval covers profile and protected paths and detects declaration removal", async (t) => {
  const repo = repository(t);
  const path = ".agent-bootstrap/project.json";
  const checks = { definitions: [check] };
  function declare(checks?: object) {
    repo.write(path, JSON.stringify({ version: 1, checks }));
    return repo.commit();
  }
  const base = declare(checks);
  const before = await detectCheckApproval(repo.gitDir, base, base);
  const profile = declare({ ...checks, profile: "bun" });
  const paths = declare({ ...checks, protectedPaths: ["test/**"] });
  const withoutChecks = declare();
  rmSync(join(repo.root, path));
  const withoutFile = repo.commit();
  for (const candidate of [profile, paths, withoutChecks, withoutFile]) {
    const approval = await detectCheckApproval(repo.gitDir, base, candidate);
    assert.equal(approval.required, true);
    assert.equal(approval.definitionChanged, true);
    assert.deepEqual(approval.inputsChanged, []);
    assert.notEqual(approval.approvalDigest, before.approvalDigest);
  }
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

test("v2 Check planning refuses an input-less Verification VM gate", () => {
  const { inputs: _inputs, ...withoutInputs } = check;
  assert.throws(
    () =>
      planChecks(
        localChecks(withoutInputs),
        "before-ai-review",
        "a".repeat(40),
      ),
    { key: "checks.definitions[0].inputs" },
  );
});

test("advisory-only and empty Check batches report no gates", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  const runner = new CheckRunner(
    {
      async run() {
        return exits(1);
      },
    },
    new CheckSlots(1),
  );
  const checks = localChecks({ ...check, mode: "advisory" });
  const input = { taskId: "task", gitDir: repo.gitDir, checks, commit };
  const advisory = await runner.run({ ...input, point: "before-ai-review" });
  assert.equal(advisory.status, "no-gates");
  assert.equal(advisory.hardStop, false);
  assert.deepEqual(advisory.gateRuns, []);
  assert.equal(advisory.advisoryRuns[0]?.result.code, "check-failed");
  assert.deepEqual(await runner.run({ ...input, point: "before-pr" }), {
    status: "no-gates",
    hardStop: false,
    gateRuns: [],
    advisoryRuns: [],
    hostRequests: [],
    skippedRuns: [],
  });
});

test("Verification VM triggers use changed paths and run when the diff is unavailable", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  const outsideTriggers = [{ path: "docs/example.md", newMode: "100644" }];
  for (const [triggers, changes, expected] of [
    [["src/"], outsideTriggers, "skipped"],
    [["src/"], [{ path: "src/main.ts", newMode: "100644" }], "passed"],
    [
      ["src/"],
      [{ path: "GRADING/nested/Run-ci.sh", newMode: "100644" }],
      "passed",
    ],
    [undefined, outsideTriggers, "passed"],
    [["src/"], undefined, "passed"],
  ] as const) {
    let runs = 0;
    const starts: CheckRunStart[] = [];
    const finishes: unknown[] = [];
    const result = await new CheckRunner(
      {
        async run() {
          runs++;
          return exits();
        },
      },
      new CheckSlots(1),
    ).run({
      taskId: "task",
      gitDir: repo.gitDir,
      checks: localChecks(
        { ...check, name: "baseline" },
        {
          ...check,
          inputs: ["grading/**/run-*.sh"],
          ...(triggers && { triggers }),
        },
      ),
      commit,
      point: "before-ai-review",
      changes,
      bindingDigest: "a".repeat(64),
      serial: true,
      recorder: {
        start(run) {
          starts.push(run);
          return run.name;
        },
        finish(id, status, result) {
          finishes.push({ id, status, result });
        },
      },
    });
    assert.equal(result.status, "pass");
    assert.equal(runs, expected === "passed" ? 2 : 1);
    if (expected === "skipped") {
      assert.deepEqual(
        result.gateRuns.map(({ name }) => name),
        ["baseline"],
      );
      assert.deepEqual(result.skippedRuns, [
        { name: "unit", mode: "gate", code: "no-trigger" },
      ]);
      assert.partialDeepStrictEqual(starts.at(-1), {
        name: "unit",
        mode: "gate",
        location: "verification-vm",
        skipped: true,
        rerun: false,
      });
      const { digest } = starts.at(-1)!;
      assert.deepEqual(finishes.slice(1), [
        {
          id: "unit",
          status: "skipped",
          result: {
            code: "no-trigger",
            changedPaths: ["docs/example.md"],
            bindingDigest: "a".repeat(64),
            gradingInputDigest: digest,
          },
        },
      ]);
    } else {
      assert.equal(
        result.gateRuns.find(({ name }) => name === "unit")?.status,
        "passed",
      );
      assert.deepEqual(result.skippedRuns, []);
    }
  }
});

test("VM skip evidence is screened once before execution and requires a durable finish", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  const conditional = { ...check, mode: "advisory", triggers: ["src/"] };
  for (const scenario of [
    "success",
    "scan-refused",
    "finish-refused",
  ] as const) {
    const events: string[] = [];
    const runner = new CheckRunner(
      {
        async run() {
          events.push("run");
          return exits();
        },
      },
      new CheckSlots(1),
    );
    const result = runner.run({
      taskId: "task",
      gitDir: repo.gitDir,
      checks: localChecks(
        check,
        { ...conditional, name: "first" },
        { ...conditional, name: "second" },
      ),
      commit,
      point: "before-ai-review",
      serial: true,
      changes: [{ path: "docs/example.md", newMode: "100644" }],
      async scan(...sources) {
        if (
          sources.some((source) => String(source).includes("docs/example.md"))
        ) {
          events.push("scan");
          if (scenario === "scan-refused") throw new Error("scan refused");
        }
      },
      recorder: {
        start(run) {
          return run.name;
        },
        finish(id, status) {
          if (status !== "skipped") return;
          events.push(id);
          return scenario !== "finish-refused";
        },
      },
    });
    if (scenario === "scan-refused") {
      await assert.rejects(result, CheckSkipEvidenceError);
      assert.deepEqual(events, ["scan"]);
    } else if (scenario === "finish-refused") {
      await assert.rejects(result, CheckStartCancelled);
      assert.deepEqual(events, ["scan", "run", "first"]);
    } else {
      assert.equal((await result).skippedRuns.length, 2);
      assert.deepEqual(events, ["scan", "run", "first", "second"]);
    }
  }
});

test("gates start first, and serial advisories wait for the final gate outcome", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  for (const [serial, retryExit] of [
    [true, 0],
    [true, 1],
    [false, 1],
  ] as const) {
    const started: string[] = [];
    const skipped: unknown[] = [];
    let gateRuns = 0;
    const result = await new CheckRunner(
      {
        async run({
          command: {
            argv: [name],
          },
        }) {
          started.push(name!);
          return exits(
            name === "gate" ? (++gateRuns === 1 ? 1 : retryExit) : 0,
          );
        },
      },
      new CheckSlots(1),
    ).run({
      taskId: "task",
      gitDir: repo.gitDir,
      checks: localChecks(
        { ...check, name: "a-advice", mode: "advisory", argv: ["advice"] },
        { ...check, name: "z-gate", flaky: "retry-once", argv: ["gate"] },
      ),
      commit,
      point: "before-ai-review",
      serial,
      recorder: {
        start(run) {
          if (run.skipped) skipped.push({ name: run.name, rerun: run.rerun });
          return run.name;
        },
        finish(_id, status, result) {
          if (status === "skipped") skipped.push(result);
        },
      },
    });
    const blocked = serial && retryExit === 1;
    assert.deepEqual(
      started,
      blocked
        ? ["gate", "gate"]
        : serial
          ? ["gate", "gate", "advice"]
          : ["gate", "advice", "gate"],
    );
    assert.equal(result.status, retryExit === 0 ? "pass" : "fail");
    assert.deepEqual(
      result.skippedRuns,
      blocked
        ? [{ name: "a-advice", mode: "advisory", code: "gate-not-passed" }]
        : [],
    );
    assert.partialDeepStrictEqual(
      skipped,
      blocked
        ? [{ name: "a-advice", rerun: false }, { code: "gate-not-passed" }]
        : [],
    );
  }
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
  const cases = [
    "broken",
    "command-not-found",
    "env-unavailable",
    "exit-127",
    "flaky-timeout",
    "runner-timeout",
    "startup",
    "timeout",
  ] as const;
  const checks = localChecks(
    ...cases.map((name) => ({
      ...check,
      name,
      argv: [name],
      flaky: name === "broken" || name === "timeout" ? "none" : "retry-once",
    })),
  );
  const runner = new CheckRunner(
    {
      async run({ command }) {
        switch (command.argv[0]) {
          case "startup":
            throw new VerificationCheckError("vm-start-failed");
          case "command-not-found":
            throw new VerificationCheckError("command-not-found", {
              output: exits(127, "", "sh: oxlint: command not found\n"),
            });
          case "env-unavailable":
            throw new VerificationCheckError("env-unavailable", {
              environmentFailure: "env-missing",
            });
          case "runner-timeout":
            throw new VerificationCheckError("runner-timeout");
          case "exit-127":
            return exits(127);
          case "flaky-timeout":
          case "timeout":
            return { ...exits(), status: "timed-out", exitCode: null };
          default:
            return exits(
              1,
              "earlier\n",
              "\u0000".repeat(10_000) + "\u001b[31m\r\u009b\u202e雪fixture\n",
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
  assert.equal(batch.hardStop, false);
  assert.deepEqual(
    batch.gateRuns.map(({ classification, status, rerun, result }) => [
      classification,
      status,
      rerun,
      result.code,
    ]),
    [
      ["check", "failed", false, "check-failed"],
      ["infrastructure", "error", false, "command-not-found"],
      ["infrastructure", "error", false, "env-unavailable"],
      ["check", "failed", false, "check-failed"],
      ["check", "failed", true, "check-failed"],
      ["check", "timed-out", false, "check-timeout"],
      ["check", "timed-out", true, "check-timeout"],
      ["infrastructure", "timed-out", false, "runner-timeout"],
      ["infrastructure", "error", false, "vm-start-failed"],
      ["check", "timed-out", false, "check-timeout"],
    ],
  );
  assert.deepEqual(batch.gateRuns[1]?.result.lastLines, [
    "sh: oxlint: command not found",
  ]);
  assert.equal(batch.gateRuns[2]?.result.environmentFailure, "env-missing");
  const evidence = batch.gateRuns[0]!.result;
  assert.equal(evidence.exitCode, 1);
  assert.ok(evidence.durationMs >= 0);
  assert.ok(
    evidence.lastLines
      .at(-1)
      ?.endsWith("\\u001b[31m\\u000d\\u009b\\u202e雪fixture"),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(evidence)) <= 4096);
});

test("Check error output is withheld if either screen fails", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  for (const builtInHit of [true, false]) {
    const batch = await new CheckRunner(
      {
        async run() {
          throw new VerificationCheckError("command-not-found", {
            output: exits(
              127,
              "",
              builtInHit ? `Bearer ${"x".repeat(24)}` : "unavailable",
            ),
          });
        },
      },
      new CheckSlots(1),
    ).run({
      taskId: "task",
      gitDir: repo.gitDir,
      checks: localChecks(check),
      commit,
      point: "before-ai-review",
      scan() {
        assert.ok(!builtInHit);
        throw new Error("scanner unavailable");
      },
    });
    assert.equal(batch.hardStop, true);
    assert.partialDeepStrictEqual(batch.gateRuns[0], {
      classification: "boundary-violation",
      result: {
        code: builtInHit ? "credential-leak" : "scan-incomplete",
        lastLines: [],
      },
    });
  }
});

test("outer timeout applies only before the runner result is received", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  const controller = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const input = {
    taskId: "task",
    gitDir: repo.gitDir,
    checks: localChecks({ ...check, flaky: "retry-once" }),
    commit,
    point: "before-ai-review" as const,
  };
  const lateAbort = new CheckRunner(
    {
      async run() {
        return {
          ...exits(),
          get stdout() {
            controller.abort();
            return Buffer.from("finished");
          },
        };
      },
    },
    new CheckSlots(1),
  );
  const passed = await lateAbort.run(input);
  assert.equal(passed.status, "pass");
  assert.equal(passed.gateRuns[0]?.result.code, "passed");

  // The signal is already aborted when these results arrive or reject.
  for (const reject of [false, true]) {
    const earlyAbort = new CheckRunner(
      {
        async run() {
          if (reject) throw controller.signal.reason;
          return { ...exits(), status: "timed-out", exitCode: null };
        },
      },
      new CheckSlots(1),
    );
    const timedOut = await earlyAbort.run(input);
    assert.equal(timedOut.status, "fail");
    assert.deepEqual(
      timedOut.gateRuns.map(({ classification, rerun, result }) => [
        classification,
        rerun,
        result.code,
      ]),
      [["infrastructure", false, "runner-timeout"]],
    );
  }
});

test("environment preparation runs outside the Check timeout, which restarts in full", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  const clocks: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", () => {
    const clock = new AbortController();
    clocks.push(clock);
    return clock.signal;
  });
  const runner = new CheckRunner(
    {
      async run({ command, outsideTimeout }) {
        assert.ok(outsideTimeout);
        await outsideTimeout(async () => {
          // The first clock expires while the environment is prepared.
          clocks[0]!.abort();
        });
        assert.equal(command.signal.aborted, false);
        assert.equal(clocks.length, 2);
        return exits();
      },
    },
    new CheckSlots(1),
  );
  const passed = await runner.run({
    taskId: "task",
    gitDir: repo.gitDir,
    checks: localChecks(check),
    commit,
    point: "before-ai-review",
  });
  assert.equal(passed.status, "pass");
  assert.equal(passed.gateRuns[0]?.result.code, "passed");

  // The restarted clock still bounds the VM run.
  clocks.length = 0;
  const slow = new CheckRunner(
    {
      async run({ outsideTimeout }) {
        await outsideTimeout!(async () => {});
        clocks[1]!.abort();
        return exits();
      },
    },
    new CheckSlots(1),
  );
  const timedOut = await slow.run({
    taskId: "task",
    gitDir: repo.gitDir,
    checks: localChecks(check),
    commit,
    point: "before-ai-review",
  });
  assert.equal(timedOut.gateRuns[0]?.result.code, "runner-timeout");
});

test("a credential match or incomplete scan hard-stops even an advisory Check", async (t) => {
  const repo = repository(t);
  const commit = repo.commit();
  const cases = [
    ["credential-leak", exits(0, "details", `Bearer ${"x".repeat(24)}`)],
    [
      "scan-incomplete",
      { ...exits(0, "details"), stderr: Buffer.alloc(16 * 1024 * 1024) },
    ],
  ] as const;
  for (const [code, result] of cases) {
    const started: string[] = [];
    const skipped: unknown[] = [];
    const serial = code === "credential-leak";
    const runner = new CheckRunner(
      {
        async run({ command }) {
          started.push(command.argv[0]!);
          return command.argv[0] === "gate" ? exits() : result;
        },
      },
      new CheckSlots(1),
    );
    const batch = await runner.run({
      taskId: "task",
      gitDir: repo.gitDir,
      checks: localChecks(
        { ...check, argv: ["leak"], mode: "advisory", flaky: "retry-once" },
        { ...check, name: "gate", argv: ["gate"] },
        {
          ...check,
          name: "z-queued",
          argv: ["queued"],
          mode: "advisory",
          ...(serial && { triggers: ["src/"] }),
        },
      ),
      commit,
      point: "before-ai-review",
      changes: [{ path: "docs/example.md", newMode: "100644" }],
      serial,
      recorder: {
        start: (run) => run.name,
        finish(id, status, result) {
          if (status === "skipped") skipped.push({ id, result });
        },
      },
    });
    assert.equal(batch.status, "fail");
    assert.equal(batch.hardStop, true);
    assert.deepEqual(started, ["gate", "leak"]);
    assert.deepEqual(batch.skippedRuns, []);
    assert.deepEqual(skipped, [
      { id: "z-queued", result: { code: "hard-stop" } },
    ]);
    assert.equal(batch.gateRuns[0]?.status, "passed");
    assert.deepEqual(
      batch.advisoryRuns.map(({ classification, status, rerun, result }) => [
        classification,
        status,
        rerun,
        result.code,
        result.lastLines,
      ]),
      [["boundary-violation", "error", false, code, []]],
    );
  }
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
