import { workflowV1RemovedNext } from "../src/local-orchestrator/workflow-runtime.ts";
import { EnvironmentStore } from "../src/environments/store.ts";
import { CODEX, codexBinaryPath } from "../src/codex-exec.ts";
import {
  fstatSync,
  mkdtempDisposableSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { addProject } from "../src/config/projects.ts";
import { migrate } from "../src/config/migrate.ts";
import { configEnv, fixtureGit, initConfigRepo } from "./config-fixture.ts";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  artifactStatus,
  artifacts,
  defaultProfiles,
  fetchArtifact,
} from "../src/onboarding/artifacts.ts";
import { runBootstrap, type BootstrapIo } from "../src/onboarding/cli.ts";
import {
  doctor,
  type Check,
  type Host,
} from "../src/onboarding/prerequisites.ts";
import { applySetup, setupPlan } from "../src/onboarding/setup.ts";
import { SqliteAudit } from "../src/audit.ts";
import { Volume } from "../src/volumes/volume.ts";
import {
  ALPINE_3_23,
  DEBIAN_TRIXIE,
  profileFiles,
} from "../src/image-recipes.ts";
import { lockEntry } from "../src/profile-lock.ts";
import { MISE_MSB } from "../src/mise-tools.ts";
import {
  userStateDirectory,
  writePrivateConfig,
  configRoot,
  projectConfigDirectory,
  projectStateDirectory,
  privatePath,
  userConfigPath,
  loadConfig,
} from "../src/config/layers.ts";
import { recordSecretTestPass } from "../src/local-orchestrator/secret-test-record.ts";
import {
  tryLockVmJob,
  tryStartVmJob,
} from "../src/local-orchestrator/vm-job.ts";
import { secretSocketRoot } from "../src/secret-file.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const checkout = fileURLToPath(new URL("..", import.meta.url));
const lockFile = "images/profiles.lock.json";
const fixtureProfiles = Object.fromEntries(
  ["base", "bun", "db", "browser", "concierge", "bun-glibc"].map((name) => [
    name,
    lockEntry(name, createHash("sha256").update(name).digest("hex")),
  ]),
);
async function prepareFixture(temp: string) {
  await mkdir(join(temp, "images"));
  await writeFile(
    join(temp, lockFile),
    JSON.stringify({
      version: 1,
      base: ALPINE_3_23.reference,
      profiles: fixtureProfiles,
    }),
  );
  await writeFile(join(temp, "package.json"), "{}");
  return temp;
}

function fakeHost(root: string, settingsRoot = root) {
  const calls: Array<{
    file: string;
    args: readonly string[];
    env: NodeJS.ProcessEnv | undefined;
  }> = [];
  const images = new Map<string, string>([
    [ALPINE_3_23.reference, ALPINE_3_23.reference.split("@")[1]!],
    [fixtureProfiles.base!.image, fixtureProfiles.base!.image.split("@")[1]!],
  ]);
  const host: Host = {
    platform: "darwin",
    arch: "arm64",
    bun: "1.4.5",
    env: {
      ...configEnv(settingsRoot),
      MSB_HOME: root,
      USER: "operator",
      LO_CLAUDE_KEYCHAIN: "claude-test",
      LO_CLAUDE_AUTH: "operator:ANTHROPIC_API_KEY:x-api-key",
    },
    command(file, args, env) {
      calls.push({ file, args, env });
      if (file === "/usr/bin/security")
        return Promise.resolve({ code: 0, stdout: "never display this" });
      if (file !== "mise") return Promise.resolve({ code: 0, stdout: "" });
      if (args.includes("where"))
        return Promise.resolve({ code: 0, stdout: "/fixture/msb-install\n" });
      if (args.includes("inspect")) {
        const digest = images.get(args.at(-1)!);
        return Promise.resolve({
          code: digest ? 0 : 1,
          stdout: digest ? JSON.stringify({ digest }) : "",
          stderr: digest ? "" : `error: image not found: ${args.at(-1)}\n`,
        });
      }
      return Promise.resolve({
        code: 0,
        stdout: args.includes("msb") ? "msb 0.7.16\n" : "v1.5.6\n",
      });
    },
    fetch: (() => {
      throw new Error("Unexpected fetch");
    }) as typeof fetch,
  };
  return { host, calls, images };
}

function cliIo(overrides: Partial<BootstrapIo> = {}) {
  let stdout = "";
  let stderr = "";
  const io: BootstrapIo = {
    stdin: process.stdin,
    stdout: {
      write: (chunk) => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk) => {
        stderr += chunk;
      },
    },
    isTTY: false,
    conciergeTTY: false,
    prompt: () => {
      throw new Error("Unexpected prompt");
    },
    ...overrides,
  };
  return { io, stdout: () => stdout, stderr: () => stderr };
}

async function invoke(
  args: string[],
  root: string,
  host: Host,
  overrides?: Partial<BootstrapIo>,
) {
  const result = cliIo(overrides);
  const code = await runBootstrap(args, root, result.io, host);
  return { code, stdout: result.stdout(), stderr: result.stderr() };
}

test("retired Workflow v1 CLI commands report a stable refusal before target setup", async () => {
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "retired-workflow-command-"),
  );
  const { host, calls } = fakeHost(temp.path);
  for (const args of [
    ["update-goal-base", "G1"],
    ["export-goal-branch", "G1", "--target", "/fixture/checkout"],
    ["publish-goal", "G1"],
    ["merge-goal", "G1", "--method", "squash"],
    ["close-goal-pr", "G1"],
    ["complete-goal", "G1"],
    ["retry-task", "G1-1"],
    ["--db", join(temp.path, "untouched.db"), "retry-task"],
    ["policy", "task", "G1-1", "agent"],
  ]) {
    const result = await invoke([...args, "--json"], temp.path, host);
    assert.equal(result.code, 1);
    assert.partialDeepStrictEqual(JSON.parse(result.stdout), {
      code: "workflow-v1-removed",
      next: workflowV1RemovedNext,
    });
  }
  assert.deepEqual(calls, []);
});

test("doctor --workflow-v1 lists all projects without opening a writable store or checking host prerequisites", async () => {
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "doctor-workflow-v1-"),
  );
  const root = temp.path;
  const { host, calls } = fakeHost(root);
  for (const name of ["ready", "absent", "unreadable"])
    addProject(initConfigRepo(join(root, name)), name, host.env);
  const stateDir = (name: string) => projectStateDirectory(name, host.env);
  for (const name of ["ready", "unreadable"])
    privatePath(stateDir(name), userStateDirectory(host.env), true);
  const db = join(stateDir("ready"), "state.db");
  using fixture = orchestratorFixture("doctor-workflow-checkpoint-", root);
  fixture.store.close();
  const before = await readFile(fixture.filename);
  await writeFile(db, before, { mode: 0o600 });
  const unreadable = join(stateDir("unreadable"), "state.db");
  await writeFile(unreadable, "invalid fixture", { mode: 0o600 });
  const result = await invoke(
    ["doctor", "--workflow-v1", "--json"],
    root,
    host,
  );
  assert.equal(result.code, 1);
  assert.partialDeepStrictEqual(JSON.parse(result.stdout), [
    { project: "absent", status: "no-database" },
    {
      project: "ready",
      status: "read",
      counts: { goals: 0, tasks: 0, sideEffects: 0 },
    },
    { project: "unreadable", status: "read-failed" },
  ]);
  assert.doesNotMatch(result.stdout, /invalid fixture|state\.db/);
  assert.deepEqual(await readdir(stateDir("ready")), ["state.db"]);
  await assert.rejects(stat(stateDir("absent")), { code: "ENOENT" });
  assert.deepEqual(await readFile(db), before);
  assert.deepEqual(calls, []);
  assert.equal(
    (await invoke(["doctor", "--workflow-v1", "--target", root], root, host))
      .code,
    2,
  );
});

test("doctor reports v1 compatibility errors and still returns target diagnostics", async () => {
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "doctor-v1-config-"),
  );
  const root = await prepareFixture(temp.path);
  const { host } = fakeHost(root);
  const repo = initConfigRepo(join(root, "fixture"));
  addProject(repo, "fixture", host.env);
  const local = join(projectConfigDirectory("fixture", host.env), "local.json");
  writePrivateConfig(local, configRoot(host.env), {
    version: 1,
    workflow: "v1",
    concierge: { actions: ["recovery"] },
    publish: { autoMerge: "squash" },
  });
  const before = await readFile(local);
  const result = await invoke(
    ["doctor", "--target", repo, "--json"],
    root,
    host,
  );
  const checks = JSON.parse(result.stdout) as Check[];
  const workflow = checks.find(({ id }) => id === "workflow");
  assert.partialDeepStrictEqual(workflow, {
    code: "workflow-v1-removed",
    key: "workflow",
    status: "wrong",
  });
  assert.match(workflow!.fix.join(" "), /config edit --project fixture/);
  assert.match(
    checks.find(({ id }) => id === "workflow-compatibility")!.detail,
    /concierge.actions, publish.autoMerge/,
  );
  assert.deepEqual(await readFile(local), before);
});

test("doctor warns about a slot-zero-only launcher and summarizes unconfigured slots", async () => {
  using temp = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "doctor-vm-slots-"),
  );
  const root = await prepareFixture(temp.path);
  const { host } = fakeHost(root);
  writePrivateConfig(userConfigPath(host.env), configRoot(host.env), {
    version: 1,
    vmJobs: { slots: 2 },
  });
  const state = userStateDirectory(host.env);
  // Create the slot files with the current launcher, then emulate a launcher
  // which acquires only the historical lock.
  const initialize = tryLockVmJob(host.env);
  assert.ok(initialize);
  initialize();
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
    Database: new (path: string) => { exec(sql: string): void; close(): void };
  };
  const db = new Database(join(state, "vm-job.sqlite"));
  db.exec("BEGIN IMMEDIATE");
  try {
    assert.equal(tryStartVmJob(host.env, { exclusive: false }), undefined);
    const result = await invoke(["doctor", "--json"], root, host);
    const checks = JSON.parse(result.stdout) as Check[];
    const warning = checks.find(({ id }) => id === "vm-job-legacy-launcher");
    assert.equal(warning?.status, "wrong");
    assert.match(warning.detail, /slot-0-only/);
    const slots = checks.find(({ id }) => id === "vm-job-slots");
    assert.match(
      slots!.detail,
      /2 configured\. Slot 0 held, Slot 1 free\. Slots 2–7 not configured\./,
    );
  } finally {
    db.close();
  }
  const retired = new Database(join(state, "vm-job-2.sqlite"));
  retired.exec("BEGIN IMMEDIATE");
  try {
    const result = await invoke(["doctor", "--json"], root, host);
    const checks = JSON.parse(result.stdout) as Check[];
    assert.match(
      checks.find(({ id }) => id === "vm-job-slots")!.detail,
      /Slot 2 held \(retired\)\. Slots 3–7 not configured\./,
    );
  } finally {
    retired.close();
  }
  const current = tryStartVmJob(host.env, { exclusive: false });
  assert.ok(current);
  try {
    const result = await invoke(["doctor", "--json"], root, host);
    const checks = JSON.parse(result.stdout) as Check[];
    assert.ok(!checks.some(({ id }) => id === "vm-job-legacy-launcher"));
  } finally {
    current();
  }
});

const topics = [
  "start",
  "setup",
  "environment",
  "concierge",
  "workplace",
  "goals",
  "inbox",
  "watch",
  "approve",
  "audit",
  "performance",
  "targets",
  "configuration",
  "troubleshoot",
  "safety",
  "volume",
  "secrets",
];

describe("agent-bootstrap", () => {
  const environmentCliTest =
    "environment CLI handles arguments and doctor follows the committed key";
  test(environmentCliTest, { timeout: 30_000 }, async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-env-"));
    const root = await prepareFixture(temp.path);
    const { host, calls, images } = fakeHost(root);
    const target = initConfigRepo(join(root, "target"));
    const project = addProject(target, undefined, host.env);
    using msbHome = mkdtempDisposableSync("/tmp/ab-msb-");
    host.env.MSB_HOME = msbHome.path;
    for (const invalid of [
      ["build", "--target", target],
      ["build", "--target", target, "--allow-network", "--allow-network"],
      ["status", "--target", target, "--allow-network"],
      ["status"],
      ["prune", "--target", target, "--keep", "-1"],
      ["prune", "--target", target, "--max-age-days", "9999999999"],
      ["outdated", "--target", target],
    ])
      assert.equal(
        (await invoke(["environment", ...invalid, "--json"], root, host)).code,
        2,
      );
    assert.equal(calls.length, 0);

    const check = async (checkId = "environment") => {
      const result = await invoke(
        ["doctor", "--target", target, "--json"],
        root,
        host,
      );
      return (JSON.parse(result.stdout) as Check[]).find(
        ({ id }) => id === checkId,
      )!;
    };
    const manifestPath = join(target, "package.json");
    await writeFile(manifestPath, "{}");
    const skipped = await check();
    assert.equal(skipped.status, "skipped");
    assert.equal(skipped.environment, undefined);
    await writeFile(
      join(target, "bun.lock"),
      '{"lockfileVersion":1,"packages":{}}',
    );
    fixtureGit(target, "add", ".");
    fixtureGit(target, "commit", "-m", "Declare Bun inputs");
    const status = async () => {
      const result = await invoke(
        ["environment", "status", "--target", target, "--json"],
        root,
        host,
      );
      assert.equal(result.code, 0, result.stderr + result.stdout);
      return JSON.parse(result.stdout) as {
        key: string;
        hasLock: boolean;
        state: string;
        size: number;
      };
    };
    const initial = await status();
    assert.equal(initial.state, "missing");
    assert.equal(initial.hasLock, true);
    assert.equal(initial.size, 0);
    assert.equal((await check()).status, "missing");
    assert.deepEqual((await check()).environment, initial);

    const store = new EnvironmentStore(project.id, host.env);
    const lock = JSON.parse(await readFile(join(root, lockFile), "utf8"));
    const archive = Buffer.from("fixture");
    await store.publish(
      {
        key: initial.key,
        adapter: "bun",
        profileDigest: lock.profiles.bun.image.slice(-64),
        createdAt: new Date().toISOString(),
        size: archive.length,
        hasLock: true,
        packages: [],
      },
      archive,
    );
    assert.equal((await status()).state, "current");
    assert.equal((await check()).status, "ok");
    const build = [
      "environment",
      "build",
      "--target",
      target,
      "--allow-network",
      "--json",
    ];
    const unlock = store.tryLockBuild();
    assert.ok(unlock);
    try {
      const busy = await invoke(build.slice(0, -1), root, host);
      assert.equal(busy.code, 1);
      assert.match(busy.stderr, /Another environment build is running/);
    } finally {
      unlock();
    }
    const one = await invoke(build, root, host);
    assert.equal(one.code, 0);
    assert.equal(JSON.parse(one.stdout).cacheHit, true);
    assert.match(one.stderr, /You are responsible/);
    const two = await invoke(build, root, host);
    assert.equal(two.code, 0);
    assert.equal(two.stderr, "");
    await writeFile(manifestPath, '{"name":"changed"}');
    assert.equal((await status()).state, "current");
    fixtureGit(target, "add", ".");
    fixtureGit(target, "commit", "-m", "Change Bun inputs");
    const next = await status();
    assert.equal(next.state, "stale");
    assert.equal(next.size, archive.length);
    assert.notEqual(next.key, initial.key);
    assert.deepEqual((await check()).environment, next);
    assert.equal(
      (
        await invoke(
          ["environment", "prune", "--target", target, "--keep", "0"],
          root,
          host,
        )
      ).code,
      0,
    );
    assert.equal((await status()).state, "missing");

    const glibc = fixtureProfiles["bun-glibc"]!;
    writePrivateConfig(
      join(projectConfigDirectory(project.name, host.env), "local.json"),
      configRoot(host.env),
      {
        version: 1,
        verification: { profile: "bun-glibc", argv: ["bun", "test"] },
      },
    );
    const selected = await status();
    assert.equal(selected.state, "missing");
    assert.notEqual(selected.key, next.key);
    assert.deepEqual((await check()).environment, selected);
    assert.partialDeepStrictEqual(await check("image:bun-glibc"), {
      status: "missing",
      fix: ["agent-bootstrap setup --allow-network --profiles"],
      needsNetwork: true,
    });
    images.set(glibc.image, glibc.image.split("@")[1]!);
    assert.equal((await check("image:bun-glibc")).status, "ok");
    await store.publish(
      {
        key: selected.key,
        adapter: "bun",
        profile: "bun-glibc",
        profileDigest: glibc.image.slice(-64),
        createdAt: new Date().toISOString(),
        size: archive.length,
        hasLock: true,
        packages: [],
      },
      archive,
    );
    const glibcBuild = await invoke(build, root, host);
    assert.equal(glibcBuild.code, 0, glibcBuild.stderr);
    assert.partialDeepStrictEqual(JSON.parse(glibcBuild.stdout), {
      key: selected.key,
      cacheHit: true,
    });
    assert.ok(!calls.some(({ args }) => args.includes("create")));
  });

  test("codex authorize refuses a non-TTY before host operations", async () => {
    const { host, calls } = fakeHost(checkout, "/nonexistent");
    const result = await invoke(
      ["codex", "authorize", "--json"],
      checkout,
      host,
    );
    assert.equal(result.code, 2);
    assert.match(JSON.parse(result.stdout).next, /codex authorize.*TTY/);
    assert.deepEqual(calls, []);
  });

  test("doctor reports selected harnesses and probes SIWC presence without a password", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, calls } = fakeHost(root);
    const state = userStateDirectory(host.env);
    const fakeHostId = "urn:uuid:10000000-0000-4000-a000-000000000000";
    const fakeClientId = "fixture_cli_registration";
    const fakeSubject = "fixture_cli_subject";
    const fakeModel = "fixture-cli-model";
    const user = userConfigPath(host.env);
    writePrivateConfig(user, configRoot(host.env), {
      version: 1,
      actors: { Executor: "codex" },
      codex: { model: fakeModel, auth: "siwc" },
    });
    const stateFile = join(state, "siwc", "registration.json");
    writePrivateConfig(stateFile, state, {
      hostId: fakeHostId,
      clientId: fakeClientId,
      subjectHash: fakeSubject,
    });
    const temporary = join(state, "siwc", ".config-fixture");
    await writeFile(temporary, "", { mode: 0o600 });
    const result = await invoke(["doctor", "--json"], root, host);
    const checks = JSON.parse(result.stdout) as Check[];
    assert.match(
      checks.find(({ id }) => id === "codex-grant-age")?.detail ?? "",
      /経過日数は不明/,
    );
    assert.deepEqual(
      checks.find(({ id }) => id === "actor-harnesses")?.actorHarnesses,
      {
        Concierge: "claude",
        Planner: "claude",
        Investigator: "claude",
        Executor: "codex",
        Reviewer: "claude",
      },
    );
    assert.deepEqual(
      checks.find(({ id }) => id === "siwc-grant"),
      {
        id: "siwc-grant",
        status: "ok",
        detail: "A Sign in with ChatGPT grant is present.",
        fix: [],
        needsNetwork: false,
        needsHuman: false,
      },
    );
    const prefix = "agent-bootstrap.siwc.refresh.";
    const suffix = createHash("sha256")
      .update(fakeHostId)
      .digest("hex")
      .slice(0, 16);
    assert.deepEqual(
      calls.find(({ args }) => args.some((arg) => arg.startsWith(prefix)))
        ?.args,
      ["find-generic-password", "-s", prefix + suffix, "-a", "operator"],
    );
    for (const privateValue of [
      fakeHostId,
      fakeClientId,
      fakeSubject,
      fakeModel,
      prefix + suffix,
      "never display this",
    ])
      assert.ok(!(result.stdout + result.stderr).includes(privateValue));
    assert.ok((await stat(temporary)).isFile());

    writePrivateConfig(stateFile, state, {
      hostId: fakeHostId,
      clientId: fakeClientId,
      subjectHash: fakeSubject,
      grantSavedAt: Date.now() - 2.5 * 86_400_000,
    });
    const recorded = await invoke(["doctor", "--json"], root, host);
    assert.match(
      (JSON.parse(recorded.stdout) as Check[]).find(
        ({ id }) => id === "codex-grant-age",
      )?.detail ?? "",
      /2 日経過.*正確な期限は分かりません/,
    );

    const missingGrant = await invoke(["doctor", "--json"], root, {
      ...host,
      command(file, args, env, timeout, signal) {
        if (file === "/usr/bin/security" && args.includes(prefix + suffix))
          return Promise.resolve({ code: 44, stdout: "" });
        return host.command(file, args, env, timeout, signal);
      },
    });
    const missingAge = (JSON.parse(missingGrant.stdout) as Check[]).find(
      ({ id }) => id === "codex-grant-age",
    );
    assert.equal(missingAge?.status, "skipped");
    assert.match(missingAge.detail, /経過日数は不明/);

    writePrivateConfig(user, configRoot(host.env), {
      version: 1,
      actors: { Executor: "invalid" },
    });
    const invalid = await invoke(["doctor", "--json"], root, host);
    const error = (JSON.parse(invalid.stdout) as Check[]).find(
      ({ id }) => id === "configuration",
    );
    assert.ok(error);
    assert.equal(error.code, "config-invalid");
    assert.equal(error.key, "actors.Executor");
    assert.match(error.fix[0] ?? "", /config edit/);
  });

  test("help has stable topics, commands and exit codes", async () => {
    const { host, calls } = fakeHost(checkout, "/nonexistent");
    const result = await invoke(["help", "--json"], checkout, host);
    assert.equal(result.code, 0);
    const schema = JSON.parse(result.stdout);
    assert.deepEqual(Object.keys(schema), ["topics", "commands", "exitCodes"]);
    assert.deepEqual(Object.keys(schema.topics), topics);
    assert.deepEqual(Object.keys(schema.exitCodes), ["0", "1", "2", "3"]);
    assert.deepEqual(Object.keys(schema.commands), [
      "help",
      "doctor",
      "codex",
      "setup",
      "environment",
      "concierge",
      "workplace",
      "sandbox",
      "project",
      "config",
      "migrate",
      "volume",
      "secrets",
      "status",
      "inbox",
      "watch",
      "proposals",
      "show",
      "approve",
      "reject",
      "policy",
      "events",
      "show-execution",
      "task-review",
      "task-merge",
      "task-resume",
      "reconcile",
      "discard-goal",
      "verification",
      "set-auto-merge",
      "analyze",
      "denials",
    ]);
    for (const topic of topics) {
      assert.deepEqual(Object.keys(schema.topics[topic]), [
        "purpose",
        "prerequisites",
        "commands",
        "output",
        "next",
        "human",
      ]);
      const selected = await invoke(["help", topic, "--json"], checkout, host);
      assert.deepEqual(JSON.parse(selected.stdout).topics, {
        [topic]: schema.topics[topic],
      });
    }
    assert.deepEqual(calls, []);
  });

  test("the launcher routes Check review and resume to the operator CLI", async () => {
    const { host, calls } = fakeHost(checkout, "/nonexistent");
    for (const args of [
      ["task-review", "task-1", "approve-checks"],
      ["task-review", "task-1", "reject-checks"],
      ["task-resume", "task-1"],
    ]) {
      const result = await invoke(args, checkout, host);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /requires a terminal on stdin and stdout/);
    }
    assert.deepEqual(calls, []);
  });

  test("linked entry finds its checkout and the full help matches the checked-in guide", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const entry = join(root, "agent-bootstrap");
    await symlink(join(checkout, "bin/agent-bootstrap.ts"), entry);
    const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` };
    const run = spawnSync(entry, ["help", "--agent"], { cwd: root, env });
    assert.equal(run.status, 0);
    assert.equal(
      run.stdout.toString(),
      await readFile(join(checkout, "docs/agent-guide.md"), "utf8"),
    );
  });

  test("secrets test rejects invalid arguments and absent grants before host commands", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, calls } = fakeHost(root);
    for (const args of [
      ["secrets"],
      ["secrets", "test", "../TOOL_TOKEN"],
      ["secrets", "test", "TOOL_TOKEN", "--claude-auth", "external"],
      ["secrets", "test", "TOOL_TOKEN", "unexpected"],
    ]) {
      assert.equal((await invoke(args, root, host)).code, 2);
    }
    const result = await invoke(
      ["secrets", "test", "TOOL_TOKEN", "--json"],
      root,
      host,
    );
    assert.equal(result.code, 1);
    assert.match(
      JSON.parse(result.stdout).error,
      /requires an effective secret grant/,
    );
    assert.deepEqual(calls, []);
  });

  test("secrets test reports VM and Keychain blockers and keeps unknown errors generic", async () => {
    using temp = mkdtempDisposableSync(join(await secretSocketRoot(), "ab-"));
    const root = await prepareFixture(temp.path);
    const { host } = fakeHost(root);
    writePrivateConfig(userConfigPath(host.env), configRoot(host.env), {
      version: 1,
      claude: { auth: "external" },
      secrets: { tool: { keychainService: "fixture-private-service" } },
      secretEnv: { TOOL_TOKEN: { secret: "tool", actors: ["Executor"] } },
    });
    const args = ["secrets", "test", "TOOL_TOKEN", "--json"];
    const probe = async () => {
      const result = await invoke(args, root, host);
      assert.equal(result.code, 1, result.stderr);
      assert.equal(result.stderr, "");
      return JSON.parse(result.stdout);
    };
    host.command = async () => ({
      code: 1,
      stdout: "private subprocess output",
      stderr: "private subprocess error",
    });
    assert.deepEqual(await probe(), {
      error: "Pinned Microsandbox is unavailable.",
      next: "Run agent-bootstrap doctor to check the pinned VM prerequisites.",
    });

    host.command = async () => {
      throw new Error("private internal detail");
    };
    assert.deepEqual(await probe(), {
      error:
        "The secret self-test stopped before a complete report was available.",
      next: "Check the pinned VM prerequisites and the configured Keychain item, then retry.",
    });

    // The lock and Keychain checks only need a path that realpath can resolve.
    await writeFile(join(root, "msb"), "");
    host.command = async () => ({ code: 0, stdout: root });
    const release = tryLockVmJob(host.env);
    assert.ok(release);
    try {
      assert.deepEqual(await probe(), {
        error: "The shared VM job slot is busy.",
        next: "Wait for the other VM job to finish, then retry.",
      });
    } finally {
      release();
    }

    // Isolate the builtin mock so the real Keychain command is never called.
    const script = `
      import assert from "node:assert/strict";
      import { mock } from "bun:test";
      import * as childProcess from "node:child_process";
      const [root, env, ...args] = process.argv.slice(1);
      mock.module("node:child_process", () => ({
        ...childProcess,
        execFile(file, args, options, callback) {
          assert.equal(file, "/usr/bin/security");
          callback(new Error("private failure"), Buffer.from("private stdout"), Buffer.from("private stderr"));
        },
      }));
      const { runBootstrap } = await import("./src/onboarding/cli.ts");
      process.exitCode = await runBootstrap(args, root, {
        stdin: process.stdin, stdout: process.stdout, stderr: process.stderr,
        isTTY: false, conciergeTTY: false,
      }, { env: JSON.parse(env), command: async () => ({ code: 0, stdout: root }) });
    `;
    const keychain = spawnSync(
      process.execPath,
      ["-e", script, root, JSON.stringify(host.env), ...args],
      { cwd: checkout, encoding: "utf8" },
    );
    assert.equal(keychain.status, 1, keychain.stderr);
    assert.equal(keychain.stderr, "");
    assert.deepEqual(JSON.parse(keychain.stdout), {
      error: "The secret could not be read from Keychain.",
      next: "Check the configured Keychain item, then retry.",
    });
  });

  test("the linked command ignores settings from the target working directory's .env", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const entry = join(root, "agent-bootstrap");
    await symlink(join(checkout, "bin/agent-bootstrap.ts"), entry);
    await writeFile(
      join(root, ".env"),
      "MSB_HOME=/tmp\nLO_CLAUDE_AUTH=operator:ANTHROPIC_API_KEY:x-api-key\n",
    );
    const run = spawnSync(entry, ["doctor", "--json"], {
      cwd: root,
      env: {
        PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
        ...configEnv(root),
        LO_CLAUDE_BINARY: join(root, "absent-claude"),
      },
    });
    assert.equal(run.status, 3);
    const checks = JSON.parse(run.stdout.toString()) as Array<{
      id: string;
      status: string;
    }>;
    assert.equal(checks.find(({ id }) => id === "msb-home")?.status, "missing");
    assert.equal(checks.find(({ id }) => id === "keychain")?.status, "missing");
  });

  test("invalid commands and refused commands use distinct exits and one JSON object", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host } = fakeHost(root, "/nonexistent");
    for (const [args, exit] of [
      [["nonesuch"], 2],
      [["help", "nonesuch"], 2],
      [["doctor", "--target"], 2],
      [["concierge", "--mode", "nonesuch"], 2],
      [["concierge", "--run"], 2],
      [["--all-targets", "status"], 2],
      [["concierge"], 1],
      [["approve", "bad-id"], 1],
      [["setup", "--allow-network"], 1],
    ] as const) {
      const result = await invoke([...args, "--json"], root, host);
      assert.equal(result.code, exit);
      assert.deepEqual(Object.keys(JSON.parse(result.stdout)), [
        "error",
        "next",
      ]);
    }
  });

  test("operator dispatch preserves existing JSON and gives a next hint", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host } = fakeHost(root);
    const args = ["--db", join(root, "state.db"), "status"];
    const result = await invoke([...args, "--json"], root, host);
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      counts: { goals: 0, tasks: 0, proposals: 0, pending: 0 },
      pending: [],
      publish: {
        enabled: false,
        remote: "origin",
        base: "main",
        autoMerge: "off",
        mergeMethod: "squash",
      },
      recentExecutions: [],
      recentTasks: [],
    });
    assert.equal((await invoke(args, root, host)).stdout, result.stdout);
    assert.ok(result.stderr.startsWith("next:"));
  });

  test(
    "doctor exposes every check status and probes Keychain metadata only",
    { timeout: 30_000 },
    async () => {
      using temp = mkdtempDisposableSync(
        join(realpathSync(tmpdir()), "ab-cli-"),
      );
      const root = await prepareFixture(temp.path);
      const { host, calls, images } = fakeHost(root);
      const target = initConfigRepo(join(root, "target"));
      addProject(target, undefined, host.env);
      host.bun = "1.2.0";
      using msbHome = mkdtempDisposableSync("/tmp/ab-msb-");
      host.env.MSB_HOME = msbHome.path;
      // /tmp resolves within the limit on macOS and Linux, unlike mkdtemp under macOS TMPDIR.
      const lock = JSON.parse(await readFile(join(root, lockFile), "utf8"));
      images.set(lock.profiles.bun.image, "sha256:" + "f".repeat(64));
      const result = await invoke(
        ["doctor", "--target", target, "--json"],
        root,
        host,
      );
      assert.equal(result.code, 3);
      const checks = JSON.parse(result.stdout) as Array<{
        id: string;
        status: string;
      }>;
      const byId = Object.fromEntries(
        checks.map(({ id, status }) => [id, status]),
      );
      assert.partialDeepStrictEqual(byId, {
        platform: "ok",
        bun: "wrong",
        mise: "ok",
        microsandbox: "ok",
        "msb-home": "ok",
        dependencies: "ok",
        target: "ok",
        "effective-configuration": "ok",
        verification: "skipped",
        "artifact:.local/claude-code/2.1.332/linux-arm64-musl/claude":
          "missing",
        "image:base": "ok",
        "image:bun": "wrong",
        "image:concierge": "missing",
        "image:db": "missing",
        "image:browser": "missing",
        "image:bun-glibc": "missing",
        keychain: "ok",
        "claude-auth": "ok",
        "claude-config-warning-1": "skipped",
        duckdb: "ok",
      });
      for (const check of checks)
        assert.deepEqual(
          Object.keys(check).filter(
            (key) =>
              key !== "effective" &&
              key !== "actorHarnesses" &&
              key !== "environment",
          ),
          ["id", "status", "detail", "fix", "needsNetwork", "needsHuman"],
        );
      assert.equal(result.stderr, "next: mise install bun@1.4.5\n");
      const security = calls.filter(({ file }) => file === "/usr/bin/security");
      assert.deepEqual(
        security.map(({ args }) => args),
        [["find-generic-password", "-s", "claude-test", "-a", "operator"]],
      );
      assert.ok(
        !(result.stdout + result.stderr).includes("never display this"),
      );
      const inspected = calls.filter(({ args }) => args.includes("inspect"));
      assert.equal(inspected.length, 6);
      for (const { args, env } of inspected) {
        assert.deepEqual(args.slice(0, MISE_MSB.length), MISE_MSB);
        assert.equal(env?.MISE_OFFLINE, "1");
        assert.equal(env?.MISE_NOT_FOUND_AUTO_INSTALL, "false");
        assert.equal(env?.MISE_EXEC_AUTO_INSTALL, "false");
      }
    },
  );

  test("doctor reports the selected Microsandbox home source and fixes", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, calls } = fakeHost(root);
    using homeDirectory = mkdtempDisposableSync("/tmp/ab-home-");
    const homeRoot = realpathSync(homeDirectory.path);
    const destination = join(homeRoot, "user");
    const fallback = join(homeRoot, ".msb");
    await mkdir(destination, { mode: 0o700 });
    delete host.env.MSB_HOME;
    host.env.HOME = homeRoot;

    async function inspect(source: string, status: string) {
      calls.length = 0;
      const result = await invoke(["doctor", "--json"], root, host);
      const checks = JSON.parse(result.stdout) as Array<{
        id: string;
        status: string;
        detail: string;
        fix: string[];
        effective?: { sources: Record<string, string> };
      }>;
      const home = checks.find(({ id }) => id === "msb-home");
      assert.ok(home);
      assert.equal(home.status, status);
      assert.ok(home.detail.includes(`source: ${source}`));
      assert.equal(
        checks.find(({ id }) => id === "effective-configuration")?.effective
          ?.sources["microsandbox.home"],
        source,
      );
      return { ...home, stderr: result.stderr };
    }

    const missing = await inspect("default", "missing");
    assert.deepEqual(missing.fix, [`mkdir -m 700 -p ${fallback}`]);
    assert.equal(missing.stderr, `next: mkdir -m 700 -p ${fallback}\n`);
    await assert.rejects(stat(fallback), { code: "ENOENT" });
    const longPath = join(homeRoot, "x".repeat(40));
    await mkdir(longPath);
    await symlink(longPath, fallback);
    const wrong = await inspect("default", "wrong");
    assert.match(wrong.detail, /40 bytes after realpath/);
    assert.match(wrong.stderr, /next: .*config edit.*microsandbox\.home/);

    writePrivateConfig(userConfigPath(host.env), configRoot(host.env), {
      version: 1,
      microsandbox: { home: destination },
    });
    assert.deepEqual((await inspect("user", "ok")).fix, []);
    const image = calls.find(({ args }) => args.includes("inspect"));
    assert.equal(image?.env?.MSB_HOME, destination);
    const privacy = async () =>
      (
        JSON.parse(
          (await invoke(["doctor", "--json"], root, host)).stdout,
        ) as Array<{ id: string; status: string; fix: string[] }>
      ).find(({ id }) => id === "msb-home-privacy");
    assert.equal(await privacy(), undefined);
    // A readable home is allowed and reported, not refused.
    await chmod(destination, 0o755);
    assert.equal((await inspect("user", "ok")).status, "ok");
    const warning = await privacy();
    assert.equal(warning?.status, "wrong");
    assert.deepEqual(warning?.fix, [`chmod 700 ${destination}`]);
    await chmod(destination, 0o700);
    host.env.MSB_HOME = "relative";
    const env = await inspect("env", "wrong");
    assert.ok(env.fix.includes('export MSB_HOME="$HOME/.msb"'));
  });

  test("doctor warns when external auth leaves v2 Investigator disabled", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host } = fakeHost(root);
    const target = initConfigRepo(join(root, "target"));
    const project = addProject(target, undefined, host.env);
    const path = join(
      projectConfigDirectory(project.name, host.env),
      "local.json",
    );
    const config = {
      version: 1,
      workflow: "v2",
      claude: { auth: "external" },
      publish: { enabled: true },
    };
    const check = async (settings: object) => {
      writePrivateConfig(path, configRoot(host.env), settings);
      const result = await invoke(
        ["doctor", "--target", target, "--json"],
        root,
        host,
      );
      return (JSON.parse(result.stdout) as Check[]).find(
        ({ id }) => id === "investigator-auth",
      );
    };
    const warning = await check(config);
    assert.equal(warning?.status, "skipped");
    assert.match(warning.detail, /Investigator is disabled.*secretEnv/);
    assert.equal(
      await check({
        ...config,
        secrets: { fixture: { keychainService: "fixture" } },
        secretEnv: {
          FIXTURE_TOKEN: { secret: "fixture", actors: ["Investigator"] },
        },
      }),
      undefined,
    );
  });

  test(
    "doctor reports secret grants and pinned passes without showing the source",
    { timeout: 30_000 },
    async (t) => {
      const today = new Date(2027, 11, 1, 12).getTime();
      t.mock.timers.enable({ apis: ["Date"], now: today });
      using temp = mkdtempDisposableSync(
        join(realpathSync(tmpdir()), "ab-cli-"),
      );
      const root = await prepareFixture(temp.path);
      const { host, calls } = fakeHost(root);
      const target = initConfigRepo(join(root, "target"));
      const project = addProject(target, undefined, host.env);
      const config = {
        version: 1,
        claude: { auth: "external" },
        secrets: { tool: { keychainService: "fixture-private-service" } },
        secretEnv: {
          TOOL_TOKEN: { secret: "tool", actors: ["Planner", "Reviewer"] },
        },
      };
      const path = userConfigPath(host.env);
      const configDir = configRoot(host.env);
      writePrivateConfig(path, configDir, config);
      const local = join(
        projectConfigDirectory(project.name, host.env),
        "local.json",
      );
      const configureExpiry = (expiry: string, codexAfterDays: number) =>
        writePrivateConfig(local, configDir, {
          version: 1,
          authNotices: {
            codexAfterDays,
            secretEnv: {
              TOOL_TOKEN: expiry,
              UNGRANTED_API_KEY: "2027-12-19",
            },
          },
        });
      configureExpiry("2027-12-19", 10);
      const state = userStateDirectory(host.env);
      writePrivateConfig(join(state, "siwc", "registration.json"), state, {
        hostId: "urn:uuid:10000000-0000-4000-a000-000000000000",
        clientId: "fixture_cli_registration",
        subjectHash: "fixture_cli_subject",
        grantSavedAt: today - 5 * 86_400_000,
      });
      const run = () =>
        invoke(["doctor", "--target", target, "--json"], root, host);
      const grant = (out: string) =>
        JSON.parse(out).find(
          ({ id }: { id: string }) => id === "secretEnv.TOOL_TOKEN",
        );
      const before = await run();
      const expiryCheck = (out: string) =>
        (JSON.parse(out) as Check[]).find(
          ({ id }) => id === "auth-expiry-TOOL_TOKEN",
        );
      const expiry = expiryCheck(before.stdout);
      assert.equal(expiry?.status, "ok");
      assert.match(expiry.detail, /TOOL_TOKEN.*2027-12-19.*あと 18 日/);
      const ungranted = (JSON.parse(before.stdout) as Check[]).find(
        ({ id }) => id === "auth-expiry-UNGRANTED_API_KEY",
      );
      assert.equal(ungranted?.status, "skipped");
      assert.match(
        ungranted.detail,
        /UNGRANTED_API_KEY.*secretEnv.*期限を知らせません/,
      );
      const missing = grant(before.stdout);
      assert.equal(missing.status, "missing");
      assert.match(missing.detail, /Planner, Reviewer.*Self-test/);
      assert.match(missing.fix[0], /secrets test TOOL_TOKEN/);
      recordSecretTestPass(
        userStateDirectory(host.env),
        "TOOL_TOKEN",
        undefined,
        fixtureProfiles.base!.image,
      );
      const after = await run();
      assert.equal(grant(after.stdout).status, "ok");
      for (const [date, detail] of [
        ["2027-12-15", /あと 14 日/],
        ["2027-12-01", /期限当日/],
        ["2027-11-30", /期限切れ/],
      ] as const) {
        configureExpiry(date, 4);
        const result = await run();
        const warning = expiryCheck(result.stdout);
        assert.equal(result.code, after.code);
        assert.equal(result.stderr, after.stderr);
        assert.equal(warning?.status, "wrong");
        assert.match(warning.detail, detail);
        const age = (JSON.parse(result.stdout) as Check[]).find(
          ({ id }) => id === "codex-grant-age",
        );
        assert.equal(age?.status, "wrong");
        assert.match(
          age.detail,
          /5 日経過.*目安.*4 日以上.*正確な期限は分かりません/,
        );
      }
      assert.doesNotMatch(
        before.stdout + after.stdout,
        /fixture-private-service/,
      );
      assert.ok(
        calls
          .filter(({ file }) => file === "/usr/bin/security")
          .every(
            ({ args }) =>
              args[0] === "find-generic-password" &&
              args.includes("-s") &&
              args.some((arg) =>
                arg.startsWith("agent-bootstrap.siwc.refresh."),
              ) &&
              !args.includes("-w"),
          ),
      );

      writePrivateConfig(path, configDir, {
        ...config,
        egress: { Planner: ["extra.example:443"] },
      });
      const rejected = await run();
      assert.match(rejected.stdout, /cannot receive added egress/);
      assert.doesNotMatch(
        rejected.stdout,
        /extra\.example|fixture-private-service/,
      );
    },
  );

  test("concierge returns prerequisite exit and does not launch", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host } = fakeHost(root);
    const result = await invoke(["concierge", "--json"], root, host, {
      conciergeTTY: true,
      launch: () => {
        throw new Error("Unexpected launch");
      },
    });
    assert.equal(result.code, 3);
    assert.equal(
      JSON.parse(result.stdout).error,
      "Concierge prerequisites are missing.",
    );
  });

  test("startup doctor checks Planner volumes and skips volumes used only by other targets", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host } = fakeHost(root);
    const target = initConfigRepo(join(root, "target"));
    const other = initConfigRepo(join(root, "other"));
    const volumes = {
      other: {
        image: join(root, "other.sparseimage"),
        keychainService: "other-volume",
        attach: "while-running",
      },
      planner: {
        image: join(root, "planner.sparseimage"),
        keychainService: "planner-volume",
        attach: "while-running",
      },
    };
    writePrivateConfig(userConfigPath(host.env), configRoot(host.env), {
      version: 1,
      volumes,
    });
    for (const [repo, volume] of [
      [target, "planner"],
      [other, "other"],
    ] as const) {
      const project = addProject(repo, undefined, host.env);
      writePrivateConfig(
        join(projectConfigDirectory(project.name, host.env), "local.json"),
        configRoot(host.env),
        {
          version: 1,
          mounts: {
            inputs: {
              volume,
              dir: "inputs",
              path: "/mnt/inputs",
              actors: ["Planner"],
              mode: "ro",
            },
          },
        },
      );
    }
    const opened: string[] = [];
    host.openVolume = (definition, state, name) => {
      opened.push(name);
      return new Volume(
        definition,
        state,
        () => ({ status: 0, stdout: Buffer.from('{"images":[]}') }),
        { volume: name },
      );
    };

    const { checks } = await doctor(root, host, target, true);
    const planner = checks.find(({ id }) => id === "volumes.planner");
    assert.equal(planner?.status, "missing");
    assert.deepEqual(planner.fix, ["Run agent-bootstrap volume init planner."]);
    assert.equal(
      checks.some(({ id }) => id === "volumes.other"),
      false,
    );
    assert.deepEqual(opened, ["planner"]);

    await writeFile(volumes.planner.image, "planner image fixture", {
      mode: 0o600,
    });
    opened.length = 0;
    const candidate = await doctor(root, host, target, true, undefined, {
      workplaceUpdate: true,
    });
    const volumeChecks = candidate.checks.filter(({ id }) =>
      id.startsWith("volumes."),
    );
    assert.deepEqual(
      volumeChecks.map(({ id, status }) => [id, status]),
      [["volumes.planner", "ok"]],
    );
    assert.deepEqual(opened, ["planner"]);
  });

  test("workplace accepts the target in both positions without a TTY", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host } = fakeHost(root);
    for (const args of [
      ["workplace", "--target", root, "--dev-bridge", "--mode", "plan"],
      [
        "workplace",
        "--target",
        root,
        "--dev-bridge",
        "--dev-bridge-host-checks",
      ],
      ["--target", root, "workplace", "--dev-bridge", "--mode", "plan"],
      [
        "workplace",
        "--target",
        root,
        "--dev-bridge",
        "--dev-bridge-port",
        "8443",
        "--dev-bridge-allow-origin",
        "https://workplace.example.ts.net",
      ],
    ]) {
      const result = await invoke(args, root, host, {
        launchWorkplace: () => {
          throw new Error("Unexpected launch");
        },
      });
      assert.equal(result.code, 3);
      assert.match(result.stderr, /Workplace prerequisites are missing/);
    }
    for (const args of [
      ["workplace"],
      ["workplace", "--target", "--dev-bridge", root],
      ["workplace", "--target", root, "--dev-bridge", "--dev-bridge"],
      ["workplace", "--target", root, "--dev-bridge-host-checks"],
      ["workplace", "--target", root, "--dev-bridge-port", "8443"],
      [
        "workplace",
        "--target",
        root,
        "--dev-bridge",
        "--dev-bridge-allow-origin",
        "http://workplace.example.ts.net",
      ],
      ["workplace", "--target", root, "--volume-shell", "state"],
      ["workplace", "--target", root, "--run"],
      ["workplace", "--target", root, "--json"],
    ])
      assert.equal((await invoke(args, root, host)).code, 2);
    for (const [args, reason] of [
      [
        ["--dev-bridge-allow-origin", "https://WORKPLACE.example.ts.net"],
        /--dev-bridge-allow-origin must be a lowercase https origin/,
      ],
      [["--dev-bridge-port", "80"], /--dev-bridge-port must be a decimal/],
    ] as const) {
      const result = await invoke(
        ["workplace", "--target", root, "--dev-bridge", ...args],
        root,
        host,
      );
      assert.equal(result.code, 2);
      assert.match(result.stderr, reason);
    }
  });

  test("setup plan stays offline and apply itself refuses without authorization", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, calls } = fakeHost(root);
    const result = await invoke(["setup", "--json"], root, host);
    assert.equal(result.code, 0);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.mode, "plan");
    assert.equal(plan.artifacts.length, artifacts(defaultProfiles).length);
    assert.ok(
      plan.artifacts[0].url.endsWith("/2.1.332/linux-arm64-musl/claude"),
    );
    assert.equal(
      plan.artifacts.every(
        ({ sha256, url }: { sha256: string; url: string }) =>
          /^[a-f0-9]{64}$/.test(sha256) && url.startsWith("https:"),
      ),
      true,
    );
    writePrivateConfig(userConfigPath(host.env), configRoot(host.env), {
      version: 1,
      claude: { auth: "external" },
      secrets: { fixture: { keychainService: "fixture-private-service" } },
      secretEnv: { TOOL_TOKEN: { secret: "fixture", actors: ["Executor"] } },
    });
    const withGrant = await invoke(["setup", "--json"], root, host);
    assert.equal(withGrant.code, 0);
    assert.deepEqual(
      JSON.parse(withGrant.stdout).artifacts.map(
        ({ path }: { path: string }) => path,
      ),
      artifacts(defaultProfiles, undefined, true).map(({ path }) => path),
    );
    assert.deepEqual(
      plan.images.profiles.map(({ name }: { name: string }) => name),
      ["base", "concierge", "bun"],
    );
    const extended = await invoke(
      ["setup", "--profiles", "--json"],
      root,
      host,
    );
    assert.equal(extended.code, 0);
    const extendedPlan = JSON.parse(extended.stdout) as Awaited<
      ReturnType<typeof setupPlan>
    >;
    assert.deepEqual(
      extendedPlan.images.profiles.map(({ name }) => name),
      ["base", "concierge", "bun", "db", "browser", "bun-glibc"],
    );
    const [archive] = profileFiles("bun-glibc");
    assert.ok(archive);
    assert.equal(
      plan.artifacts.some(
        ({ path }: { path: string }) => path === archive.source,
      ),
      false,
    );
    assert.partialDeepStrictEqual(
      extendedPlan.artifacts.find(({ path }) => path === archive.source),
      { sha256: archive.sha256, status: "missing" },
    );
    const refused = await invoke(
      ["setup", "--allow-network", "--json"],
      root,
      host,
      { isTTY: true, prompt: () => "no" },
    );
    assert.equal(refused.code, 1);
    assert.deepEqual(Object.keys(JSON.parse(refused.stdout)), [
      "error",
      "next",
    ]);
    await assert.rejects(
      applySetup(root, host, await setupPlan(root, false, host.env), false),
      new RegExp("require --allow-network"),
    );
    assert.deepEqual(calls, []);
  });

  test("target setup previews and provisions separate audited Concierge volumes with fake macOS tools", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, calls } = fakeHost(root);
    const targets = ["first project", "second project"].map((entry, index) => {
      const repo = initConfigRepo(join(root, entry));
      const project = addProject(
        repo,
        index === 0 ? "first" : "second",
        host.env,
      );
      const local = join(
        projectConfigDirectory(project.name, host.env),
        "local.json",
      );
      const audit = join(
        projectStateDirectory(project.name, host.env),
        "audit.sqlite",
      );
      return { project, repo, local, audit };
    });
    const user = userConfigPath(host.env);
    const manualName = "named-history";
    writePrivateConfig(user, configRoot(host.env), {
      version: 1,
      language: { output: "ja" },
      claude: { auth: "external" },
      secrets: { fixture: { keychainService: "fixture-tool" } },
      volumes: {
        [manualName]: {
          image: join(root, "named-history.sparseimage"),
          keychainService: "fixture-manual-history",
          attach: "while-running",
        },
      },
    });
    for (const [index, { local }] of targets.entries())
      writePrivateConfig(local, configRoot(host.env), {
        version: 1,
        secretEnv: { TOOL_TOKEN: { secret: "fixture", actors: ["Concierge"] } },
        ...(index === 1 && {
          mounts: {
            history: {
              volume: manualName,
              dir: "history",
              path: "/mnt/concierge-history",
              actors: ["Concierge"],
              mode: "rw",
            },
          },
        }),
      });
    const diskCalls: string[] = [];
    const keys = new Map<string, string>();
    const mounts = new Map<string, string>();
    const mountDirectories = new Map<string, string>();
    let failCreate: "missing" | "incomplete" | undefined;
    let incompleteImage: string | undefined;
    host.openVolume = (definition, state, name) => {
      const { image, keychainService } = definition;
      const volume = new Volume(
        definition,
        state,
        (file, args, input) => {
          const [action] = args;
          diskCalls.push(action!);
          const result = (status = 0, value = "") => ({
            status,
            stdout: Buffer.from(value),
          });
          if (file.endsWith("/plutil"))
            return result(
              0,
              JSON.stringify({
                images: Array.from(mounts, ([image, mount]) => ({
                  "image-path": image,
                  "system-entities": [
                    { "mount-point": mount, "dev-entry": "/dev/disk99s1" },
                  ],
                })),
              }),
            );
          if (action === "find-generic-password") {
            const key = keys.get(keychainService);
            return key
              ? result(0, args.includes("-w") ? key + "\n" : "")
              : result(44);
          }
          if (action === "-i") {
            const target = name === manualName ? targets[1]! : targets[0]!;
            const audit = new SqliteAudit(target.audit, { readonly: true });
            try {
              const last = audit.readSince({}).at(-1);
              assert.ok(last?.table === "audit_events");
              assert.equal(last.kind, "operation.allowed");
              assert.deepEqual(last.detail, {
                volumeName: name,
                backend: "encrypted-image",
              });
            } finally {
              audit.close();
            }
            const key = input?.toString().match(/-w ([0-9a-f]{64})\n$/)?.[1];
            assert.ok(key);
            keys.set(keychainService, key);
          }
          if (action === "create") {
            assert.ok(args.includes("APFS") && args.includes("AES-256"));
            assert.equal(input?.toString(), keys.get(keychainService) + "\0");
            assert.ok(
              args.every((arg) => !arg.includes(keys.get(keychainService)!)),
            );
            if (failCreate === "missing") return result(1);
            writeFileSync(image, failCreate ? "incomplete fixture" : "", {
              flag: "wx",
              mode: 0o600,
            });
            if (failCreate === "incomplete") {
              incompleteImage = image;
              return result(1);
            }
          }
          if (action === "delete-generic-password")
            assert.fail("setup must preserve the Keychain item");
          if (action === "isencrypted")
            return image === incompleteImage
              ? result(1)
              : result(0, "encrypted: YES\n");
          if (action === "attach") {
            const mount = args[args.indexOf("-mountpoint") + 1]!;
            mounts.set(image, mount);
            mountDirectories.set(name, mount);
          }
          if (action === "detach") mounts.delete(image);
          return result();
        },
        {
          volume: name,
          mountIo: { rootStat: fstatSync, deviceNumber: () => statSyncDevice },
        },
      );
      const statSyncDevice = statSync(root).dev;
      return volume;
    };

    for (const [index, target] of targets.entries()) {
      const args = ["setup", "--target", target.repo, "--json"];
      const before = await readFile(user, "utf8");
      const preview = await invoke(args, root, host);
      assert.equal(preview.code, 0, preview.stdout);
      const plan = JSON.parse(preview.stdout);
      assert.equal(plan.mode, "plan");
      assert.equal(plan.conciergeVolume.createImage, true);
      assert.match(plan.next, /--yes/);
      assert.equal(await readFile(user, "utf8"), before);
      assert.equal(keys.size, index);
      if (index === 0) {
        const unsupported = await invoke(
          [...args, "--allow-network"],
          root,
          { ...host, platform: "linux" },
          {
            isTTY: true,
            prompt: () => assert.fail("unexpected setup confirmation"),
          },
        );
        assert.equal(unsupported.code, 1, unsupported.stdout);
        assert.match(JSON.parse(unsupported.stdout).next, /on the macOS host/);
        assert.equal(unsupported.stderr, "");
        assert.deepEqual(diskCalls, []);
        assert.deepEqual(calls, []);
        await assert.rejects(stat(target.audit), { code: "ENOENT" });
        assert.equal(await readFile(user, "utf8"), before);

        const declined = await invoke(args, root, host, {
          isTTY: true,
          prompt: (question) => {
            assert.match(question, /add a Concierge rw mount to local\.json/);
            assert.match(
              question,
              /create an encrypted disk image and a Keychain item/,
            );
            return "no";
          },
        });
        assert.equal(
          JSON.parse(declined.stdout).error,
          "Setup confirmation did not match.",
        );

        const { image, keychainService } = plan.conciergeVolume;
        for (const failure of ["missing", "incomplete"] as const) {
          failCreate = failure;
          const stopped = await invoke(
            [...args, "--yes", "--allow-network"],
            root,
            host,
          );
          assert.equal(stopped.code, 1, stopped.stdout);
          assert.match(
            JSON.parse(stopped.stdout).error,
            /could not create the encrypted APFS image/,
          );
          assert.match(stopped.stderr, /Warning: use --yes/);
          assert.match(
            stopped.stderr,
            /add a Concierge rw mount to local\.json/,
          );
          assert.match(
            stopped.stderr,
            /create an encrypted disk image and a Keychain item/,
          );
          assert.match(
            stopped.stderr,
            /authorize network access and build VM images/,
          );

          failCreate = undefined;
          const key = keys.get(keychainService);
          assert.ok(key);
          const localBefore = await readFile(target.local, "utf8");
          const userBefore = await readFile(user, "utf8");
          const start = diskCalls.length;
          const retry = await invoke([...args, "--yes"], root, host);
          assert.equal(retry.code, 1, retry.stdout);
          const { error, next } = JSON.parse(retry.stdout);
          assert.match(
            error,
            failure === "missing"
              ? /item exists but the image is missing/
              : /could not be verified as encrypted/,
          );
          assert.ok(next.includes(image));
          assert.ok(next.includes(keychainService));
          assert.match(next, /move it aside/);
          assert.match(next, /remove the Keychain item only if/);
          assert.match(next, /rerun the original command/);
          assert.equal(next.includes(key), false);
          assert.equal(await readFile(target.local, "utf8"), localBefore);
          assert.equal(await readFile(user, "utf8"), userBefore);
          assert.equal(keys.get(keychainService), key);
          assert.ok(
            !diskCalls
              .slice(start)
              .some(
                (action) =>
                  action === "-i" || action === "create" || action === "attach",
              ),
          );
          if (failure === "incomplete") {
            assert.equal(await readFile(image, "utf8"), "incomplete fixture");
            await rename(image, `${image}.incomplete`);
            incompleteImage = undefined;
          } else await assert.rejects(stat(image), { code: "ENOENT" });
          assert.ok(keys.delete(keychainService));
        }
      }
      const output =
        index === 0
          ? await invoke([...args, "--yes"], root, host)
          : await invoke(args, root, host, {
              isTTY: true,
              prompt: (question) => {
                assert.match(
                  question,
                  /create an encrypted disk image and a Keychain item/,
                );
                return "setup";
              },
            });
      assert.equal(output.code, 0, output.stdout + output.stderr);
      assert.equal(JSON.parse(output.stdout).mode, "applied");
      const { name, directory } = plan.conciergeVolume;
      if (index === 0) {
        assert.match(output.stderr, /Warning: use --yes/);
        assert.match(output.stderr, /add a Concierge rw mount to local\.json/);
        assert.match(
          output.stderr,
          /create an encrypted disk image and a Keychain item/,
        );
      } else assert.equal(name, manualName);
      const config = loadConfig(host.env, dirname(target.local)).config;
      const [mount] = Object.values(config.mounts ?? {});
      assert.deepEqual(mount, {
        actors: ["Concierge"],
        mode: "rw",
        path: "/mnt/concierge-history",
        dir: directory,
        volume: name,
      });
      assert.deepEqual(config.language, { output: "ja" });
      assert.equal((await stat(user)).mode & 0o777, 0o600);
      assert.equal((await stat(target.local)).mode & 0o777, 0o600);
      const mountRoot = mountDirectories.get(name)!;
      for (const path of [mountRoot, join(mountRoot, directory)]) {
        const info = await stat(path);
        assert.ok(info.isDirectory());
        assert.equal(info.uid, process.getuid?.());
        assert.equal(info.mode & 0o777, 0o700);
      }
      const audit = new SqliteAudit(target.audit, { readonly: true });
      try {
        const rows = audit
          .readSince({})
          .filter((entry) => entry.table === "audit_events");
        assert.deepEqual(
          rows
            .slice(-3)
            .map(({ kind, operation, detail }) => [kind, operation, detail]),
          [
            [
              "operation.requested",
              "volume.create",
              { volumeName: name, backend: "encrypted-image" },
            ],
            [
              "operation.allowed",
              "volume.create",
              { volumeName: name, backend: "encrypted-image" },
            ],
            [
              "operation.finished",
              "volume.create",
              { volumeName: name, backend: "encrypted-image", reused: false },
            ],
          ],
        );
        for (const key of keys.values())
          assert.equal(
            (output.stdout + output.stderr + JSON.stringify(rows)).includes(
              key,
            ),
            false,
          );
      } finally {
        audit.close();
      }
      const inodes = await Promise.all(
        [user, target.local, config.volumes![name]!.image].map((file) =>
          stat(file),
        ),
      );
      const previousCalls = diskCalls.length;
      const again = await invoke([...args, "--yes"], root, host);
      assert.equal(again.code, 0, again.stdout);
      assert.deepEqual(diskCalls.slice(previousCalls), [
        "isencrypted",
        "find-generic-password",
      ]);
      assert.deepEqual(
        (
          await Promise.all(
            [user, target.local, config.volumes![name]!.image].map((file) =>
              stat(file),
            ),
          )
        ).map(({ ino }) => ino),
        inodes.map(({ ino }) => ino),
      );
    }
    assert.equal(keys.size, 2);
    assert.equal(mountDirectories.size, 2);
    assert.equal(diskCalls.filter((action) => action === "create").length, 4);
    const first = targets[0]!;
    const args = ["setup", "--target", first.repo, "--yes", "--json"];
    const local = JSON.parse(await readFile(first.local, "utf8"));
    delete local.mounts;
    writePrivateConfig(first.local, configRoot(host.env), local);
    const resumed = await invoke(args, root, host);
    assert.equal(resumed.code, 0, resumed.stdout);
    const repair = JSON.parse(resumed.stdout).result.conciergeVolume;
    assert.equal(repair.writeMount, true);
    assert.equal(repair.writeDefinition, false);
    assert.equal(repair.createImage, false);
    assert.equal(diskCalls.filter((action) => action === "create").length, 4);

    const definitions = loadConfig(host.env).config.volumes!;
    const runMigration = () =>
      migrate(root, [], host.env, (images) => {
        assert.deepEqual(
          [...images].sort(),
          Object.values(definitions)
            .map(({ image }) => image)
            .sort(),
        );
        assert.equal(mounts.size, 0);
      });
    const beforeMigration = await stat(repair.image);
    assert.deepEqual(runMigration(), { projects: [], orphanedVolumes: [] });
    assert.equal((await stat(repair.image)).ino, beforeMigration.ino);

    const volume = host.openVolume(
      definitions[repair.name]!,
      userStateDirectory(host.env),
      repair.name,
    );
    volume.attach();
    try {
      assert.throws(runMigration, /A lease or run is active/);
    } finally {
      volume.detach();
    }
    assert.deepEqual(runMigration(), { projects: [], orphanedVolumes: [] });

    // A remaining image with a missing Keychain item needs operator recovery.
    keys.delete(repair.keychainService);
    const bytes = await readFile(first.local);
    const missingKey = await invoke(args, root, host);
    assert.equal(missingKey.code, 1);
    assert.match(
      JSON.parse(missingKey.stdout).next,
      /existing volume's Keychain item/,
    );
    assert.deepEqual(await readFile(first.local), bytes);
    assert.deepEqual(calls, []);
  });

  test("target setup without a Concierge grant leaves volumes and legacy mounts alone", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, calls } = fakeHost(root);
    using msbHome = mkdtempDisposableSync("/tmp/ab-msb-");
    host.env.MSB_HOME = msbHome.path;
    host.openVolume = () => assert.fail("unexpected volume inspection");
    const fetches: string[] = [];
    host.fetch = (async (url: URL) => {
      fetches.push(url.href);
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const repo = initConfigRepo(join(root, "target"));
    const project = addProject(repo, undefined, host.env);
    const local = join(
      projectConfigDirectory(project.name, host.env),
      "local.json",
    );
    const user = userConfigPath(host.env);
    const image = join(root, "legacy.sparseimage");
    await writeFile(image, "existing image fixture", { mode: 0o600 });
    const userSettings = {
      version: 1,
      claude: { auth: "external" },
      secrets: { fixture: { keychainService: "fixture-tool" } },
      secretEnv: { TOOL_TOKEN: { secret: "fixture", actors: ["Executor"] } },
    };
    const volumes = {
      legacy: {
        image,
        keychainService: "legacy-volume",
        attach: "while-running",
      },
    };

    const args = ["setup", "--target", repo, "--json", "--yes"];
    for (const mounts of [
      undefined,
      {
        history: {
          volume: "legacy",
          dir: "history",
          path: "/mnt/history",
          actors: ["Concierge"],
          mode: "rw",
          env: "CLAUDE_CONFIG_DIR",
        },
      },
    ]) {
      writePrivateConfig(user, configRoot(host.env), {
        ...userSettings,
        ...(mounts && { volumes }),
      });
      writePrivateConfig(local, configRoot(host.env), { version: 1, mounts });
      const files = [user, local, image];
      const snapshot = () =>
        Promise.all(
          files.map(async (path) => ({
            bytes: await readFile(path),
            inode: (await stat(path)).ino,
          })),
        );
      const before = await snapshot();
      const preview = await invoke(args, root, host);
      assert.equal(preview.code, 0, preview.stdout);
      const plan = JSON.parse(preview.stdout);
      assert.equal(plan.mode, "plan");
      assert.equal(plan.conciergeVolume, undefined);
      assert.equal(
        plan.artifacts.length,
        artifacts(defaultProfiles, undefined, true).length,
      );

      const network = await invoke([...args, "--allow-network"], root, host);
      assert.equal(network.code, 1, network.stdout);
      assert.match(JSON.parse(network.stdout).error, /pinned download failed/);
      assert.equal(fetches.pop(), plan.artifacts[0].url);
      assert.deepEqual(await snapshot(), before);
      await assert.rejects(
        stat(join(configRoot(host.env), "setup-volume.sqlite")),
        { code: "ENOENT" },
      );
      await assert.rejects(stat(userStateDirectory(host.env)), {
        code: "ENOENT",
      });
    }
    assert.ok(calls.every(({ file }) => file === "mise"));
    assert.deepEqual(fetches, []);
  });

  test("target setup preserves partial and conflicting volume configuration", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host } = fakeHost(root);
    const repo = initConfigRepo(join(root, "target"));
    const project = addProject(repo, undefined, host.env);
    const local = join(
      projectConfigDirectory(project.name, host.env),
      "local.json",
    );
    const user = userConfigPath(host.env);
    const granted = {
      version: 1,
      claude: { auth: "external" },
      secrets: { fixture: { keychainService: "fixture-tool" } },
      secretEnv: { TOOL_TOKEN: { secret: "fixture", actors: ["Concierge"] } },
    };
    writePrivateConfig(user, configRoot(host.env), granted);
    const args = ["setup", "--target", repo, "--json"];
    const { conciergeVolume } = JSON.parse(
      (await invoke(args, root, host)).stdout,
    );
    const { name, image } = conciergeVolume;
    const definition = {
      image,
      keychainService: `agent-bootstrap.${name}`,
      attach: "while-running",
    };
    const config = { ...granted, volumes: { [name]: definition } };
    writePrivateConfig(user, configRoot(host.env), config);
    const audit = join(
      projectStateDirectory(project.name, host.env),
      "audit.sqlite",
    );
    await mkdir(dirname(audit), { recursive: true, mode: 0o700 });
    await writeFile(audit, "invalid audit", { mode: 0o600 });
    host.openVolume = (definition, state) =>
      new Volume(definition, state, () =>
        assert.fail("unexpected disk or Keychain command"),
      );
    const failed = await invoke([...args, "--yes"], root, host);
    assert.equal(failed.code, 1);
    assert.match(failed.stdout, /could not record the volume operation/);
    await assert.rejects(stat(local), { code: "ENOENT" });

    const other = addProject(
      initConfigRepo(join(root, "other")),
      undefined,
      host.env,
    );
    const otherLocal = join(
      projectConfigDirectory(other.name, host.env),
      "local.json",
    );
    writePrivateConfig(otherLocal, configRoot(host.env), {
      version: 1,
      mounts: {
        existing: {
          volume: name,
          dir: "different",
          path: "/mnt/different",
          actors: ["Planner"],
          mode: "ro",
        },
      },
    });
    const conflict = await invoke([...args, "--yes"], root, host);
    assert.equal(conflict.code, 1);
    assert.match(JSON.parse(conflict.stdout).next, /project other/);
    await assert.rejects(stat(local), { code: "ENOENT" });
    assert.deepEqual(JSON.parse(await readFile(user, "utf8")), config);

    writePrivateConfig(otherLocal, configRoot(host.env), { version: 1 });
    writePrivateConfig(local, configRoot(host.env), {
      version: 1,
      mounts: {
        history: {
          volume: name,
          dir: "history",
          path: "/mnt/history",
          actors: ["Concierge"],
          mode: "rw",
        },
      },
    });
    host.openVolume = (definition, state, name) =>
      new Volume(
        definition,
        state,
        () => ({ status: 0, stdout: Buffer.from('{"images":[]}') }),
        { volume: name },
      );
    const doctor = await invoke(
      ["doctor", "--target", repo, "--json"],
      root,
      host,
    );
    const missingImage = (JSON.parse(doctor.stdout) as Check[]).find(
      ({ id }: Check) => id === `volumes.${name}`,
    );
    assert.equal(missingImage?.detail, "The image is missing.");
    assert.match(missingImage.fix[0] ?? "", /setup --target /);
    const repair = JSON.parse(
      (await invoke(args, root, host)).stdout,
    ).conciergeVolume;
    assert.equal(repair.createImage, true);
    assert.equal(repair.writeDefinition, false);
    assert.equal(repair.writeMount, false);
  });

  test("setup refuses a mismatching build and preserves the lock", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, calls, images } = fakeHost(root);
    using msbHome = mkdtempDisposableSync("/tmp/ab-msb-");
    host.env.MSB_HOME = msbHome.path;
    const plan = await setupPlan(root, false, host.env);
    const original = await readFile(join(root, lockFile), "utf8");
    const command = host.command;
    host.command = async (file, args, env, timeout) => {
      if (!args.includes("--locked")) return command(file, args, env, timeout);
      images.set(plan.images.profiles[0]!.image, "sha256:" + "f".repeat(64));
      await command(file, args, env, timeout);
      return {
        code: 1,
        stdout: "",
        stderr: `${"noise\n".repeat(30)}Image build stopped at profile lock.\nBuild differs \u001b]52;c;aGk=\u0007from the lock\n`,
      };
    };
    await assert.rejects(
      applySetup(root, host, { ...plan, artifacts: [] }, true),
      (error: Error) => {
        assert.match(error.message, /differs from the checked-in digest/);
        assert.match(error.message, /Image build stopped at profile lock\./);
        assert.match(error.message, /\\u001b\]52/);
        assert.doesNotMatch(error.message, /\u001b/);
        assert.equal(error.message.match(/noise/g)?.length, 18);
        return true;
      },
    );
    assert.deepEqual(
      calls
        .filter(({ args }) => args.includes("--locked"))
        .map(({ args }) => args.at(-1)),
      ["concierge"],
    );
    assert.equal(await readFile(join(root, lockFile), "utf8"), original);
  });

  test("setup pulls the pinned base, builds profiles in order, and skips completed work", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, images, calls } = fakeHost(root);
    delete host.env.MSB_HOME;
    using homeDirectory = mkdtempDisposableSync("/tmp/ab-home-");
    const home = realpathSync(homeDirectory.path);
    writePrivateConfig(userConfigPath(host.env), configRoot(host.env), {
      version: 1,
      microsandbox: { home },
    });
    images.clear();
    const plan = {
      ...(await setupPlan(root, true, host.env)),
      artifacts: [],
    };
    const command = host.command;
    host.command = (file, args, env, timeout) => {
      if (
        args.includes("inspect") ||
        args.includes("pull") ||
        args.includes("--locked")
      )
        assert.equal(env?.MSB_HOME, home);
      if (args.includes("pull")) {
        const reference = args.at(-1)!;
        images.set(reference, reference.split("@")[1]!);
      }
      if (args.includes("--locked")) {
        const profile = plan.images.profiles.find(
          ({ name }) => name === args.at(-1),
        )!;
        assert.ok(images.has(profile.base));
        images.set(profile.image, profile.image.split("@")[1]!);
      }
      return command(file, args, env, timeout);
    };

    assert.deepEqual(await applySetup(root, host, plan, true), {
      downloaded: [],
      pulled: [plan.images.base, DEBIAN_TRIXIE.reference],
      built: ["base", "concierge", "bun", "db", "browser", "bun-glibc"],
    });
    calls.length = 0;
    assert.deepEqual(await applySetup(root, host, plan, true), {
      downloaded: [],
      pulled: [],
      built: [],
    });
    assert.ok(
      calls.every(
        ({ args }) => !args.includes("pull") && !args.includes("--locked"),
      ),
    );
  });

  test("setup includes the pinned Codex release only when the effective harness selects it", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const { host, calls } = fakeHost(root);
    const userFile = userConfigPath(host.env);
    const codex = { auth: "siwc", model: "fixture-model" };
    const plan = () => setupPlan(root, false, host.env);
    writePrivateConfig(userFile, configRoot(host.env), { version: 1, codex });
    assert.ok(
      !(await plan()).artifacts.some(({ path }) => path === codexBinaryPath),
    );
    writePrivateConfig(userFile, configRoot(host.env), {
      version: 1,
      codex,
      actors: { Executor: "codex" },
    });
    const item = (await plan()).artifacts.find(
      ({ path }) => path === codexBinaryPath,
    );
    assert.equal(item?.sha256, CODEX.sha256);
    assert.equal(item?.archive?.sha256, CODEX.archive.sha256);
    assert.equal(
      item?.url,
      `https://github.com/openai/codex/releases/download/rust-v${CODEX.version}/${CODEX.archive.name}`,
    );
    assert.deepEqual(calls, []);
  });

  test("verified Codex archives stage only the pinned executable with private execute mode", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const member = CODEX.archive.member;
    const fixture = "fixture binary";
    await writeFile(join(root, member), fixture);
    const archive = join(root, "fixture.tar.gz");
    assert.equal(
      spawnSync("/usr/bin/tar", ["-czf", archive, "-C", root, member]).status,
      0,
    );
    const bytes = await readFile(archive);
    const hash = (bytes: string | Buffer) =>
      createHash("sha256").update(bytes).digest("hex");
    const item = {
      ...artifacts(defaultProfiles, undefined, false, true).find(
        ({ path }) => path === codexBinaryPath,
      )!,
      sha256: hash(fixture),
      archive: { member, sha256: hash(bytes) },
    };
    const fetchFixture = ((url: URL) =>
      url.hostname === "github.com"
        ? Promise.resolve(
            new Response(null, {
              status: 302,
              headers: {
                location:
                  "https://release-assets.githubusercontent.com/fixture",
              },
            }),
          )
        : Promise.resolve(new Response(bytes))) as typeof fetch;
    await assert.rejects(
      fetchArtifact(
        root,
        { ...item, archive: { ...item.archive, sha256: "0".repeat(64) } },
        fetchFixture,
      ),
      /Download checksum/,
    );
    await assert.rejects(
      fetchArtifact(root, { ...item, sha256: "0".repeat(64) }, fetchFixture),
      /binary checksum/,
    );
    assert.equal(
      await artifactStatus(join(root, item.path), item.sha256),
      "missing",
    );
    await fetchArtifact(root, item, fetchFixture);
    assert.equal(
      await artifactStatus(join(root, item.path), item.sha256, 0o700),
      "ok",
    );
  });

  test("a file arriving during download is preserved if it differs from the pin", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const item = {
      path: ".local/claude",
      url: "https://downloads.claude.ai/claude-code-releases/test/claude",
      sha256: createHash("sha256").update("verified").digest("hex"),
    };
    const response = (async () => {
      await writeFile(join(root, item.path), "operator file");
      return new Response("verified");
    }) as typeof fetch;
    await assert.rejects(
      fetchArtifact(root, item, response),
      /destination changed/,
    );
    assert.equal(
      await readFile(join(root, item.path), "utf8"),
      "operator file",
    );
    assert.deepEqual(await readdir(join(root, ".local")), ["claude"]);
  });

  test("downloads verify the exact bytes before rename and do not grant execute permission", async () => {
    using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
    const root = await prepareFixture(temp.path);
    const script = `#!/bin/sh\ntouch "${join(root, "executed")}"\n`;
    const item = {
      path: ".local/claude",
      url: "https://downloads.claude.ai/claude-code-releases/test/claude",
      sha256: createHash("sha256").update(script).digest("hex"),
    };
    const response = ((input: URL) => {
      assert.equal(input.href, item.url);
      return Promise.resolve(new Response(script));
    }) as typeof fetch;
    await assert.rejects(
      fetchArtifact(root, { ...item, sha256: "0".repeat(64) }, response),
      new RegExp("checksum"),
    );
    assert.deepEqual(await readdir(join(root, ".local")), []);
    assert.equal(
      await artifactStatus(join(root, item.path), item.sha256),
      "missing",
    );
    await fetchArtifact(root, item, response);
    assert.equal(
      await artifactStatus(join(root, item.path), item.sha256),
      "ok",
    );
    assert.equal(
      await artifactStatus(join(root, item.path), "0".repeat(64)),
      "wrong",
    );
    assert.equal((await stat(join(root, item.path))).mode & 0o777, 0o600);
    assert.ok(!(await readdir(root)).includes("executed"));
  });
});

test("sandbox shell resolves the user home before checking protected mounts", async () => {
  using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
  const root = await prepareFixture(temp.path);
  const { host, calls } = fakeHost(root);
  using homeDirectory = mkdtempDisposableSync("/tmp/ab-home-");
  const home = realpathSync(homeDirectory.path);
  const missingHome = join(home, "missing");
  const tool = join(root, "tool");
  await mkdir(tool);
  await writeFile(join(tool, "msb"), "");
  delete host.env.MSB_HOME;
  const command = host.command;
  host.command = async (file, args, env) => {
    await command(file, args, env);
    assert.ok(args.includes("where"));
    return { code: 0, stdout: tool };
  };
  const args = [
    "sandbox",
    "shell",
    "--run",
    "--mount-dir",
    `${home}:/external`,
  ];
  function configure(path: string) {
    writePrivateConfig(userConfigPath(host.env), configRoot(host.env), {
      version: 1,
      microsandbox: { home: path },
    });
  }
  configure(missingHome);
  const missing = await invoke(args, root, host, { conciergeTTY: true });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /source: user/);
  assert.ok(missing.stderr.includes(`next: mkdir -m 700 -p ${missingHome}\n`));
  assert.deepEqual(calls, []);

  configure(home);
  const protectedMount = await invoke(args, root, host, { conciergeTTY: true });
  assert.equal(protectedMount.code, 1);
  assert.match(
    protectedMount.stderr,
    /Check the profile, Microsandbox home, mount directories/,
  );
  assert.equal(calls.length, 1);
});

test("sandbox shell renders a credential-free gateway plan and validates options without host commands", async () => {
  using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
  const root = await prepareFixture(temp.path);
  const { host, calls } = fakeHost(root);
  host.env.XDG_STATE_HOME = root;
  const { code, stdout } = await invoke(
    [
      "sandbox",
      "shell",
      "--json",
      "--profile",
      "bun",
      "--allow",
      "Example.NET:443",
      "--mount-dir",
      "/test:/inspect:ro",
    ],
    root,
    host,
  );
  assert.equal(code, 0);
  const plan = JSON.parse(stdout);
  assert.equal(plan.profile, "bun");
  assert.equal(plan.egress, "gateway");
  assert.equal(plan.maxLifetimeMs, 300_000);
  assert.deepEqual(plan.allow, [{ hostname: "example.net", port: 443 }]);
  assert.deepEqual(plan.mounts, [
    { host: "/test", guest: "/inspect", readOnly: true },
  ]);
  assert.equal(
    plan.auditPath,
    join(root, "agent-bootstrap", "sandbox-shell", "audit.sqlite"),
  );
  for (const flags of [
    ["--allow", "1.2.3.4:443"],
    ["--allow", "bad-.net:443"],
    ["--allow", "example.net:22"],
    ["--allow", "example.net:443\n"],
    ["--allow", "*.example.net:443"],
    ["--profile", "unknown"],
    ["--mount-dir", "relative:/inspect"],
    ["--mount-dir", "/test:/proc"],
    ["--mount-dir", "/test:/x/../y"],
    ["--mount-dir", "/test:/x:rw"],
    ["--mount-dir", "/one:/x", "--mount-dir", "/two:/x/y"],
    ["--run"],
  ]) {
    const result = await invoke(
      ["sandbox", "shell", "--json", ...flags],
      root,
      host,
    );
    assert.equal(result.code, 2, flags.join(" "));
  }
  assert.equal(
    (await invoke(["sandbox", "shell", "--run"], root, host)).code,
    1,
  );
  assert.deepEqual(calls, []);
});

test("sandbox shell plans use private user and target resource settings", async () => {
  using temp = mkdtempDisposableSync(join(realpathSync(tmpdir()), "ab-cli-"));
  const root = await prepareFixture(temp.path);
  const { host, calls } = fakeHost(root);
  const target = initConfigRepo(join(root, "target"));
  const project = addProject(target, undefined, host.env);
  writePrivateConfig(userConfigPath(host.env), configRoot(host.env), {
    version: 1,
    profileResources: { bun: { cpus: 1 } },
  });
  writePrivateConfig(
    join(projectConfigDirectory(project.name, host.env), "local.json"),
    configRoot(host.env),
    { version: 1, profileResources: { bun: { memoryMiB: 768 } } },
  );
  const args = ["sandbox", "shell", "--json", "--profile", "bun"];
  const user = await invoke(args, root, host);
  assert.equal(user.code, 0, user.stderr);
  assert.equal(JSON.parse(user.stdout).cpus, 1);
  assert.equal(
    JSON.parse(user.stdout).memoryMiB,
    fixtureProfiles.bun!.memoryMiB,
  );
  const local = await invoke([...args, "--target", target], root, host);
  assert.equal(local.code, 0, local.stderr);
  const plan = JSON.parse(local.stdout);
  assert.equal(plan.cpus, 1);
  assert.equal(plan.memoryMiB, 768);
  assert.equal(plan.image, fixtureProfiles.bun!.image);
  assert.deepEqual(calls, []);
});
