import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmod,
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
import { guestWorkSession } from "../src/work-session-guest.ts";
import {
  WORK_SESSION_MAX_BYTES,
  type ExecResult,
} from "../src/sandbox-runtime.ts";
import {
  WorkSessionStore,
  workSessionAdapter,
  type WorkSessionHarness,
} from "../src/work-session.ts";

const sessionId = "b3b2bf0b-ba59-4b8c-bd18-25f5eb96b031";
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
            },
            [],
          );
    const fresh = role.command({ ...task, workSession: {} });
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
    const command = role.command({
      ...task,
      workSession: workSessionAdapter(harness).restoreArgs(loaded),
    });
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

test("Claude secret-file command keeps session persistence disabled", async () => {
  const adapter = workSessionAdapter("claude");
  const captured = await adapter.captureSessionState(result(paths.claude));
  const command = claudeCodeCommand(
    {
      ...task,
      model: "claude-sonnet",
      maxTurns: 50,
      environment: true,
      commitMessageRequired: true,
      scopeRequest: true,
      taskFields: true,
      workSession: adapter.restoreArgs(captured),
    },
    { mode: "secret-file", variable: "FIXTURE_API_KEY" },
  );
  assert.equal(command.workSession, undefined);
  for (const argv of [command.argv, command.researchArgv!]) {
    assert.match(argv[2]!, /--no-session-persistence/);
    assert.ok(
      argv.every((arg) => arg.length <= 8192),
      argv.map((arg) => arg.length).join(", "),
    );
    assert.equal(spawnSync("/bin/sh", ["-n"], { input: argv[2] }).status, 0);
  }
});

test("guest staging writes only the selected file and capture rejects linked paths", async (t) => {
  const { dir } = await fixture(t);
  const root = join(await realpath(dir), "guest");
  const adapter = workSessionAdapter("claude");
  const launch = adapter.restoreArgs(
    await adapter.captureSessionState(result(paths.claude)),
  );
  const session = guestWorkSession("claude", launch, root);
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

test("missing, oversize, unsafe and corrupt capture produce fresh-session reasons", async (t) => {
  const { dir, store } = await fixture(t);
  const harness = "claude";
  assert.deepEqual(await store.load("missing", harness), {
    reason: "session-state-missing",
  });
  for (const [run, reason] of [
    [result(), "session-state-missing"],
    [result("session-state-invalid", Buffer.alloc(0)), "session-state-invalid"],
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
    assert.deepEqual(await store.capture("work-A", harness, run), { reason });
    const loaded = await new WorkSessionStore(dir).load("work-A", harness);
    assert.deepEqual(loaded, { reason });
    assert.deepEqual(workSessionAdapter(harness).restoreArgs(loaded), {});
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
  const blocked = { reason: "session-state-screen-blocked" };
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
  await store.capture("work-A", "claude", result(paths.claude));
  const configured = new WorkSessionStore(dir, async () => {
    throw new Error("screen hit");
  });
  assert.deepEqual(await configured.load("work-A", "claude"), blocked);
  assert.deepEqual(
    await configured.capture("work-A", "claude", result(paths.claude)),
    blocked,
  );
  assert.ok(!(await readFile(path, "utf8")).includes("Original task"));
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
