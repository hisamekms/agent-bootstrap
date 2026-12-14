import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { claudeRoleHarness, codexRoleHarness } from "../src/actors.ts";
import { claudeCodeCommand } from "../src/claude-code.ts";
import { REVIEW_ANSWER_LIMIT_BYTES } from "../src/local-orchestrator/review-criteria.ts";
import { guestWorkSession } from "../src/work-session-guest.ts";
import {
  WORK_SESSION_MAX_BYTES,
  type ExecResult,
  type SandboxCommand,
  type SandboxSpec,
} from "../src/sandbox-runtime.ts";
import {
  WorkSessionStore,
  selectWorkSession,
  workSessionAdapter,
  workSessionResume,
  type WorkSessionHarness,
} from "../src/work-session.ts";

const sessionId = "b3b2bf0b-ba59-4b8c-bd18-25f5eb96b031";
const freshLaunch = { workSessionId: "work-A" };
const paths = {
  codex: `sessions/2026/12/06/rollout-2026-12-06T12-00-00-${sessionId}.jsonl`,
  claude: `projects/-workspace/${sessionId}.jsonl`,
};
const transcript = Buffer.from('{"type":"user","message":"Original task"}\n');

const task = {
  role: "Worker",
  prompt: "Fix the reported failures",
  timeoutMs: 1000,
} as const;

function result(path?: string, bytes: Uint8Array = transcript): ExecResult {
  return {
    status: "exited",
    exitCode: 0,
    stdout: Buffer.from('{"tool":"collect"}'),
    stderr: Buffer.alloc(0),
    ...(path !== undefined && {
      workSession: Buffer.concat([Buffer.from(path + "\n"), bytes]),
    }),
  };
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "work-session-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store: new WorkSessionStore(dir) };
}

for (const harness of ["claude", "codex"] as const) {
  test(`${harness} Worker starts fresh then resumes the captured session in a fresh command`, async (t) => {
    const { dir, store } = await fixture(t);
    const role =
      harness === "claude"
        ? claudeRoleHarness({
            auth: { mode: "api-key", credential: "host-secret" },
            model: "claude-sonnet",
            tools: [],
          })
        : codexRoleHarness(
            {
              endpoint: { kind: "host-port", port: 8080 },
              model: "gpt-6.2-sol",
              workSessionEnabled: true,
            },
            [],
          );
    const fresh = role.command({ ...task, workSession: freshLaunch });
    const plain = role.command(task);
    assert.equal(plain.workSession, undefined);
    assert.match(
      plain.argv[2]!,
      harness === "claude" ? /--no-session-persistence/ : /--ephemeral/,
    );
    assert.doesNotMatch(
      fresh.argv[2]!,
      /--no-session-persistence|--ephemeral|--resume|exec .* resume /,
    );
    assert.equal(fresh.workSession?.restore, undefined);
    let path = paths[harness];
    if (harness === "claude") {
      const id = fresh.argv[5];
      assert.ok(id);
      path = `projects/-workspace/${id}.jsonl`;
      assert.ok(fresh.workSession?.capture.includes(path));
      assert.equal(fresh.researchArgv?.[5], id);
    }
    assert.ok(
      "state" in (await store.capture("work-A", harness, result(path))),
    );
    const next = new WorkSessionStore(dir);
    const loaded = await next.load("work-A", harness);
    assert.ok("state" in loaded);
    const restored = workSessionAdapter(harness).restoreArgs("work-A", loaded);
    assert.ok("launch" in restored);
    const command = role.command({
      ...task,
      workSession: restored.launch,
    });
    assert.match(
      command.researchArgv![2]!,
      harness === "claude"
        ? /--resume "\$id"/
        : /exec --color never -C \/workspace resume .*--ignore-user-config/,
    );
    assert.ok(command.researchArgv!.some((arg) => arg.includes(path)));
    assert.deepEqual(Buffer.from(command.workSession!.restore!), transcript);
    assert.ok(command.argv.some((arg) => arg.includes(path)));
    assert.match(
      command.argv[2]!,
      harness === "claude"
        ? /--resume "\$id"/
        : /exec --color never -C \/workspace resume .*--ignore-user-config/,
    );
    assert.equal(
      spawnSync("/bin/sh", ["-n"], { input: command.argv[2] }).status,
      0,
    );
    assert.equal(
      spawnSync("/bin/sh", ["-n"], { input: command.workSession!.capture })
        .status,
      0,
    );
    assert.equal((await lstat(join(dir, "work-sessions"))).mode & 0o777, 0o700);
    assert.equal(
      (await lstat(join(dir, "work-sessions", "work-A"))).mode & 0o777,
      0o700,
    );
    assert.equal(
      (await lstat(join(dir, "work-sessions", "work-A", "snapshot"))).mode &
        0o777,
      0o600,
    );
    const other: WorkSessionHarness = harness === "claude" ? "codex" : "claude";
    assert.deepEqual(await next.load("work-A", other), {
      reason: "session-state-invalid",
    });
  });
}

test("Claude secret-file Workers use a volatile WorkSession and keep the probe fresh", async () => {
  const input = {
    ...task,
    model: "claude-sonnet",
    maxTurns: 50,
    environment: true,
    commitMessageRequired: true as const,
    scopeRequest: true as const,
    taskFields: true as const,
    workSession: freshLaunch,
  };
  const auth = { mode: "secret-file", variable: "FIXTURE_API_KEY" } as const;
  const command = claudeCodeCommand(input, auth);
  assert.match(command.workSession!.capture, /\/home\/agent\/run\/config/);
  const probe = claudeCodeCommand({ ...input, secretFileProbe: true }, auth);
  assert.ok(probe.workSession?.capture);
  assert.equal(probe.workSession.restore, undefined);
  assert.match(probe.argv[2]!, /--session-id "\$id"/);
  // The pinned CLI disables session persistence under this variable.
  const skip = /CLAUDE_CODE_SKIP_PROMPT_HISTORY/;
  const { workSession: _session, ...withoutSession } = input;
  const plain = claudeCodeCommand(withoutSession, auth);
  assert.match(plain.argv[2]!, skip);
  assert.match(plain.argv[2]!, /--no-session-persistence/);
  assert.doesNotMatch(probe.argv[2]!, skip);
  for (const argv of [command.argv, command.researchArgv!]) {
    assert.doesNotMatch(argv[2]!, skip);
    assert.match(argv[2]!, /--session-id/);
    assert.match(argv[6]!, /mount -t tmpfs.*size=256m.*claude_config/);
    assert.match(argv[2]!, /\/bin\/sh -ec "\$3"\n +umask 077/);
    assert.ok(
      argv.every((arg) => arg.length <= 8192),
      argv.map((arg) => arg.length).join(", "),
    );
    assert.equal(spawnSync("/bin/sh", ["-n"], { input: argv[2] }).status, 0);
  }
  const variable = "V".repeat(58) + "_TOKEN";
  const adapter = workSessionAdapter("claude", undefined, variable);
  const state = await adapter.captureSessionState(
    freshLaunch.workSessionId,
    result(paths.claude),
  );
  const restored = adapter.restoreArgs(freshLaunch.workSessionId, state);
  assert.ok("launch" in restored);
  const resumed = claudeCodeCommand(
    {
      ...input,
      baseUrl: "https://" + "a".repeat(253) + ":65535",
      model: "m".repeat(81),
      workSession: restored.launch,
    },
    { ...auth, variable },
  );
  assert.deepEqual(Buffer.from(resumed.workSession!.restore!), transcript);
  for (const argv of [resumed.argv, resumed.researchArgv!]) {
    assert.match(argv[2]!, /--resume "\$id"/);
    const script = argv[2]!;
    const bootstrap = script.indexOf('/bin/sh -ec "$4"');
    const umask = script.indexOf("umask 077", bootstrap);
    const restore = script.indexOf('/bin/sh -ec "$2"', umask);
    const chown = script.indexOf(
      'chown -hR agent:agent "$claude_config/projects"',
    );
    assert.ok(
      bootstrap >= 0 && bootstrap < umask && umask < restore && restore < chown,
    );
    assert.match(argv[7]!, /mount -t tmpfs.*size=256m.*claude_config/);
    assert.match(argv.at(-1)!, /cat > .*projects\/-workspace/);
    assert.ok(argv.every((arg) => arg.length <= 8192));
    assert.equal(spawnSync("/bin/sh", ["-n"], { input: argv[2] }).status, 0);
  }
  const rejected = claudeCodeCommand(
    { ...input, workSession: restored.launch },
    auth,
  );
  assert.equal(rejected.workSession, undefined);
  assert.equal(rejected.workSessionReason, "session-state-mode-mismatch");
});

test("guest staging writes only the selected file and capture rejects linked paths", async (t) => {
  const { dir } = await fixture(t);
  const root = join(await realpath(dir), "guest");
  const adapter = workSessionAdapter("claude");
  const restored = adapter.restoreArgs(
    "work-A",
    await adapter.captureSessionState("work-A", result(paths.claude)),
  );
  assert.ok("launch" in restored);
  const session = guestWorkSession("claude", restored.launch, root);
  assert.ok("transport" in session);
  const capture = () =>
    spawnSync("/bin/sh", ["-ec", session.transport.capture], {
      encoding: "utf8",
    });
  assert.equal(capture().stdout, "session-state-missing\n");
  const staged = spawnSync("/bin/sh", ["-ec", session.restore], {
    input: session.transport.restore,
  });
  assert.equal(staged.status, 0);
  const transcriptPath = join(root, paths.claude);
  assert.deepEqual(await readFile(transcriptPath), transcript);
  assert.equal((await lstat(transcriptPath)).mode & 0o777, 0o600);
  if (process.platform === "linux") {
    assert.equal(capture().stdout, paths.claude + "\n" + transcript.toString());
    const alias = join(root, "hardlink");
    await link(transcriptPath, alias);
    assert.equal(capture().stdout, "session-state-invalid\n");
    await rm(alias);
  }
  const other = join(dir, "other");
  await writeFile(other, transcript);
  await rm(transcriptPath);
  await symlink(other, transcriptPath);
  assert.equal(capture().stdout, "session-state-invalid\n");
  await rm(join(root, "projects"), { recursive: true });
  await symlink(dir, join(root, "projects"));
  assert.equal(capture().stdout, "session-state-invalid\n");
});

test("missing, oversize, unsafe and corrupt captures preserve good state", async (t) => {
  const { dir, store } = await fixture(t);
  const harness = "claude";
  assert.deepEqual(await store.load("missing", harness), {
    reason: "session-state-missing",
  });
  for (const [run, reason] of [
    [result("session-state-missing", Buffer.alloc(0)), "session-state-missing"],
    [result("session-state-invalid", Buffer.alloc(0)), "session-state-invalid"],
    [
      result("session-state-capture-timeout", Buffer.alloc(0)),
      "session-state-capture-timeout",
    ],
    [
      result(paths.claude, Buffer.alloc(WORK_SESSION_MAX_BYTES + 1)),
      "session-state-too-large",
    ],
    [result(`/${paths.claude}`), "session-state-invalid"],
    [
      result(`projects/../-workspace/${sessionId}.jsonl`),
      "session-state-invalid",
    ],
    [result(paths.claude, Buffer.from('{"broken":')), "session-state-invalid"],
    [result(paths.claude, Uint8Array.of(0xff, 0xfe)), "session-state-invalid"],
  ] as const) {
    assert.deepEqual(
      await store
        .capture("work-A", harness, result(paths.claude))
        .then((value) => "state" in value),
      true,
    );
    const invalidCapture = await store.capture("work-A", harness, run);
    assert.deepEqual(invalidCapture, { reason });
    const loaded = await new WorkSessionStore(dir).load("work-A", harness);
    assert.ok("state" in loaded);
    assert.deepEqual(
      workSessionAdapter(harness).restoreArgs("work-A", invalidCapture),
      { launch: freshLaunch, reason },
    );
  }
  assert.deepEqual(
    await store.capture("../escaped", harness, result(paths.claude)),
    { reason: "session-state-invalid" },
  );
  assert.deepEqual(await store.load("../escaped", harness), {
    reason: "session-state-invalid",
  });
});

test("the existing screen rejects credentials and a changed configured screen prevents restore", async (t) => {
  const { dir, store } = await fixture(t);
  const path = join(dir, "work-sessions", "work-A", "snapshot");
  const fakeKey = "sk-ant-" + "a".repeat(25);
  const blocked = {
    reason: "session-state-screen-blocked",
    detail: "credential-hit",
  };
  assert.deepEqual(
    await store.capture(
      "work-A",
      "claude",
      result(paths.claude, Buffer.from(JSON.stringify({ value: fakeKey }))),
    ),
    blocked,
  );
  assert.ok(!(await readFile(path, "utf8")).includes(fakeKey));
  assert.deepEqual(await store.load("work-A", "claude"), blocked);
  assert.deepEqual(
    workSessionAdapter("claude").restoreArgs(
      "work-A",
      await store.load("work-A", "claude"),
    ),
    blocked,
  );
  await store.capture("work-A", "claude", result(paths.claude));
  const configured = new WorkSessionStore(dir, async () => {
    throw new Error("scanner failed");
  });
  const scannerError = { ...blocked, detail: "scanner-error" };
  assert.deepEqual(await configured.load("work-A", "claude"), scannerError);
  assert.deepEqual(
    await configured.capture("work-A", "claude", result(paths.claude)),
    scannerError,
  );
  assert.ok(!(await readFile(path, "utf8")).includes("Original task"));
  assert.deepEqual(await store.load("work-A", "claude"), scannerError);
});

test("restore validates disk integrity, bounds, permissions and symlinks", async (t) => {
  const { dir, store } = await fixture(t);
  const root = join(dir, "work-sessions");
  const path = join(root, "work-A", "snapshot");
  const run = result(paths.claude);
  const invalid = { reason: "session-state-invalid" };
  await store.capture("work-A", "claude", run);
  await chmod(path, 0o644);
  assert.deepEqual(await store.load("work-A", "claude"), invalid);
  await store.capture("work-A", "claude", run);
  const tampered = await readFile(path);
  tampered[tampered.length - 1] = 32;
  await writeFile(path, tampered);
  assert.deepEqual(await store.load("work-A", "claude"), invalid);
  await truncate(path, WORK_SESSION_MAX_BYTES * 2);
  assert.deepEqual(await store.load("work-A", "claude"), {
    reason: "session-state-too-large",
  });

  const outside = join(dir, "other");
  await mkdir(outside, { mode: 0o700 });
  await writeFile(join(outside, "snapshot"), "unrelated");
  await rm(path);
  await symlink(join(outside, "snapshot"), path);
  await symlink(outside, join(root, "work-B"));
  for (const id of ["work-A", "work-B"]) {
    assert.deepEqual(await store.load(id, "claude"), invalid);
    assert.deepEqual(await store.capture(id, "claude", run), invalid);
  }
  assert.equal(await readFile(join(outside, "snapshot"), "utf8"), "unrelated");
});

test("failed runs and successful runs without a capture frame preserve the snapshot", async (t) => {
  const { store } = await fixture(t);
  const good = result(paths.claude);
  await store.capture("work-A", "claude", good);
  for (const run of [
    { ...good, exitCode: 1 },
    { ...good, status: "timed-out", exitCode: null },
    { ...good, status: "cancelled", exitCode: null },
    result(),
  ] as const) {
    assert.deepEqual(await store.capture("work-A", "claude", run), {
      reason: "session-state-missing",
    });
    assert.ok("state" in (await store.load("work-A", "claude")));
  }
});

test("a blocked capture removes a snapshot it cannot replace and fails closed if it cannot remove it", async (t) => {
  const { dir, store } = await fixture(t);
  const snapshot = join(dir, "work-sessions", "work-A", "snapshot");
  const blockedRun = result(
    paths.claude,
    Buffer.from(
      JSON.stringify({
        value: "sk-ant-" + "a".repeat(25),
      }),
    ),
  );
  const blocked = {
    reason: "session-state-screen-blocked",
    detail: "credential-hit",
  };
  await store.capture("work-A", "claude", result(paths.claude));
  await link(snapshot, join(dir, "extra-link"));
  assert.deepEqual(
    await store.capture("work-A", "claude", blockedRun),
    blocked,
  );
  assert.deepEqual(await store.load("work-A", "claude"), {
    reason: "session-state-missing",
  });

  await mkdir(snapshot);
  await assert.rejects(store.capture("work-A", "claude", blockedRun), {
    cause: blocked,
  });
});

test("disk snapshots and in-memory resumes are bound to the expected WorkSession id", async (t) => {
  const { dir, store } = await fixture(t);
  const run = result(paths.claude);
  const captured = await store.capture("work-A", "claude", run);
  await store.capture("work-B", "claude", run);
  const root = join(dir, "work-sessions");
  const copied = join(root, "work-B", "snapshot");
  await copyFile(join(root, "work-A", "snapshot"), copied);
  const invalid = { reason: "session-state-invalid" };
  assert.deepEqual(await store.load("work-B", "claude"), {
    reason: "session-state-owner-mismatch",
  });
  const relabelled = (await readFile(copied, "utf8")).replace(
    "work-A\n",
    "work-B\n",
  );
  await writeFile(copied, relabelled);
  assert.deepEqual(await store.load("work-B", "claude"), invalid);
  const adapter = workSessionAdapter("claude");
  const restored = adapter.restoreArgs("work-A", captured);
  assert.ok("launch" in restored && restored.launch.resume);
  assert.deepEqual(
    workSessionResume("claude", "work-B", restored.launch),
    invalid,
  );
  assert.deepEqual(
    workSessionResume("claude", "work-B", {
      ...restored.launch,
      workSessionId: "work-B",
    }),
    invalid,
  );
  assert.deepEqual(adapter.restoreArgs("work-B", captured), {
    launch: { workSessionId: "work-B" },
    reason: "session-state-owner-mismatch",
  });
});

test("host session selection refuses incompatible sandbox specs and commands", () => {
  const specs: SandboxSpec[] = [
    { interactive: { volumeShell: true } },
    { debugMounts: [] },
    { mounts: [{ hostPath: "/host", guestPath: "/mnt/data", readOnly: true }] },
    { claudeSecretSocket: "/private/credential.sock" },
    { researcher: true },
    { verification: true },
  ];
  const commands: Partial<SandboxCommand>[] = [
    { input: Buffer.alloc(0) },
    { secretFileProbe: true },
  ];
  const missing = { reason: "session-state-missing" };
  for (const spec of specs)
    assert.deepEqual(
      selectWorkSession(freshLaunch, spec, {}),
      missing,
      JSON.stringify(spec),
    );
  for (const command of commands)
    assert.deepEqual(
      selectWorkSession(freshLaunch, {}, command),
      missing,
      JSON.stringify(command),
    );
  const research: SandboxSpec = { researchMcpConfig: "/private/research.json" };
  const secret: Partial<SandboxCommand> = {
    claudeSecretVariable: "FIXTURE_API_KEY",
  };
  assert.deepEqual(selectWorkSession(freshLaunch, research, secret), {
    launch: freshLaunch,
  });
  assert.deepEqual(selectWorkSession(undefined, {}, {}), missing);
});

test("Codex WorkSession requires opt-in and refuses Worker sessions for a Reviewer", () => {
  const options = {
    endpoint: { kind: "host-port", port: 8080 },
    model: "gpt-6.2-sol",
  } as const;
  const disabled = codexRoleHarness(options, []).command({
    ...task,
    workSession: freshLaunch,
  });
  const reviewer = codexRoleHarness(
    { ...options, workSessionEnabled: true },
    [],
  ).command({
    ...task,
    role: "Reviewer",
    workSession: freshLaunch,
  });
  const reviewerDisabled = codexRoleHarness(options, []).command({
    ...task,
    role: "Reviewer",
    workSession: { workSessionId: "reviewer-fixture" },
  });
  for (const command of [disabled, reviewer, reviewerDisabled]) {
    assert.equal(command.workSession, undefined);
    assert.equal(command.workSessionReason, "session-state-missing");
    assert.match(command.argv[2]!, /--ephemeral/);
  }
});

test("a Codex correction restores the Reviewer's own session in read-only mode", async () => {
  const reviewer = codexRoleHarness(
    {
      endpoint: { kind: "host-port", port: 8080 },
      model: "gpt-6.2-sol",
      workSessionEnabled: true,
    },
    [],
  );
  const workSessionId = "reviewer-fixture";
  const input = { ...task, role: "Reviewer" as const };
  const first = reviewer.command({ ...input, workSession: { workSessionId } });
  assert.ok(first.workSession);
  assert.doesNotMatch(first.argv[2]!, /--ephemeral/);
  assert.doesNotMatch(first.argv[2]!, /-C \/review resume /);
  const adapter = workSessionAdapter("codex");
  const captured = await adapter.captureSessionState(
    workSessionId,
    result(paths.codex),
  );
  assert.ok("state" in captured);
  const retry = reviewer.command({
    ...input,
    prompt: "Correct the review answer.",
    workSession: { workSessionId, resume: captured.state },
  });
  assert.deepEqual(retry.workSession?.restore, new Uint8Array(transcript));
  const script = retry.argv[2]!;
  const launch = script.split("\n").find((line) => line.includes(" exec "));
  assert.ok(launch);
  assert.match(
    launch,
    /\/tmp\/codex exec --color never -C \/review resume --ignore-user-config --ignore-rules --skip-git-repo-check /,
  );
  assert.ok(
    launch.includes(
      `-c 'sandbox_mode="read-only"' -o /tmp/review.json -- '${sessionId}' "$prompt"`,
    ),
  );
  assert.ok(
    script.includes(
      `head -c ${REVIEW_ANSWER_LIMIT_BYTES + 1} /tmp/review.json`,
    ),
  );
  assert.doesNotMatch(
    retry.argv[2]!,
    /--ephemeral|--last|--dangerously-bypass-approvals-and-sandbox/,
  );
  assert.equal(retry.argv[4], "Correct the review answer.");
});

test("Codex resumed capture accepts a single changed rollout path and refuses ambiguous matches", async (t) => {
  const { dir } = await fixture(t);
  const root = await realpath(dir);
  const adapter = workSessionAdapter("codex");
  const restored = adapter.restoreArgs(
    "work-A",
    await adapter.captureSessionState("work-A", result(paths.codex)),
  );
  assert.ok("launch" in restored);
  const guest = guestWorkSession("codex", restored.launch, root);
  assert.ok("transport" in guest);
  const capture = () =>
    spawnSync("/bin/sh", ["-ec", guest.transport.capture], {
      encoding: "utf8",
    });
  const date = "sessions/2026/12/07";
  await mkdir(join(root, date), { recursive: true });
  await writeFile(
    join(root, date, "rollout-2026-12-07T12-00-00-deadbeef.jsonl"),
    transcript,
  );
  assert.equal(capture().stdout, "session-state-missing\n");
  const replacement = `${date}/rollout-2026-12-07T12-00-00-${sessionId}.jsonl`;
  await writeFile(join(root, replacement), transcript);
  if (process.platform === "linux")
    assert.equal(capture().stdout, replacement + "\n" + transcript.toString());
  await mkdir(join(root, "sessions/2026/12/06"), { recursive: true });
  await writeFile(join(root, paths.codex), transcript);
  assert.equal(capture().stdout, "session-state-invalid\n");
});

test("a forged screen-blocked reason preserves the last good snapshot", async (t) => {
  const { dir, store } = await fixture(t);
  const forged = {
    reason: "session-state-invalid",
    detail: "forged-reason",
  } as const;
  assert.ok(
    "state" in (await store.capture("work-A", "claude", result(paths.claude))),
  );
  const run: ExecResult = {
    ...result(),
    workSession: Buffer.from("session-state-screen-blocked\n"),
  };
  assert.deepEqual(
    await workSessionAdapter("claude").captureSessionState("work-A", run),
    forged,
  );
  assert.deepEqual(await store.capture("work-A", "claude", run), forged);
  const snapshot = await readFile(
    join(dir, "work-sessions", "work-A", "snapshot"),
    "utf8",
  );
  assert.ok(!snapshot.includes("screen-blocked"));
  assert.ok(snapshot.includes("Original task"));
  assert.ok("state" in (await store.load("work-A", "claude")));
});

test("snapshots require matching delivery mode and variable on restore", async (t) => {
  const { dir, store } = await fixture(t);
  const id = "work-A";
  const good = result(paths.claude);
  const mismatch = { reason: "session-state-mode-mismatch" };
  await store.capture(id, "claude", good);
  assert.deepEqual(await store.load(id, "claude", "FIXTURE_TOKEN"), mismatch);
  const path = join(dir, "work-sessions", id, "snapshot");
  const old = (await readFile(path))
    .subarray(65)
    .toString()
    .replace("plain\n", "");
  await writeFile(
    path,
    createHash("sha256").update(old).digest("hex") + "\n" + old,
  );
  assert.deepEqual(await store.load(id, "claude"), mismatch);
  assert.deepEqual(await store.load(id, "claude", "FIXTURE_TOKEN"), mismatch);
  await store.capture(
    id,
    "claude",
    good,
    undefined,
    undefined,
    "FIXTURE_TOKEN",
  );
  assert.ok("state" in (await store.load(id, "claude", "FIXTURE_TOKEN")));
  assert.deepEqual(await store.load(id, "claude"), mismatch);
  assert.deepEqual(await store.load(id, "claude", "OTHER_TOKEN"), mismatch);
});

test("host screening blocks survive changes to the snapshot delivery mode", async (t) => {
  const { dir, store } = await fixture(t);
  const blocked = {
    reason: "session-state-screen-blocked",
    detail: "credential-hit",
  };
  const id = "work-A";
  const path = join(dir, "work-sessions", id, "snapshot");
  const credentialLike = ["sk", "ant", "a".repeat(32)].join("-");
  assert.deepEqual(
    await store.capture(
      id,
      "claude",
      result(
        paths.claude,
        Buffer.from(JSON.stringify({ text: credentialLike })),
      ),
    ),
    blocked,
  );
  assert.deepEqual(await store.load(id, "claude", "FIXTURE_TOKEN"), blocked);
  const old = (await readFile(path))
    .subarray(65)
    .toString()
    .replace("plain\n", "");
  await writeFile(
    path,
    createHash("sha256").update(old).digest("hex") + "\n" + old,
  );
  assert.deepEqual(await store.load(id, "claude", "FIXTURE_TOKEN"), blocked);
});
