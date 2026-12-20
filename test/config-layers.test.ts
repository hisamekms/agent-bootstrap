import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os, { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import {
  configRoot,
  layerFix,
  loadConfig,
  mergeConfig,
  parseConfig,
  projectConfigDirectory,
  projectStateDirectory,
  readProjectRecoverySettings,
  privatePath,
  resolvedChecks,
  targetVerificationProfile,
  userConfigPath,
  userStateDirectory,
  writePrivateConfig,
} from "../src/config/layers.ts";
import { loadClaudeConfig } from "../src/local-orchestrator/claude-config.ts";
import { codexExecutorOptions } from "../src/local-orchestrator/codex-executor.ts";
import { ActorConfigError, ConfigError } from "../src/config/messages.ts";
import { migrate } from "../src/config/migrate.ts";
import {
  addProject,
  approveProject,
  driftWarning,
  listProjects,
  moveProject,
  projectMissing,
  readDeclaration,
  removeProject,
} from "../src/config/projects.ts";
import {
  PinnedMicrosandboxUnavailableError,
  runSecretTest,
} from "../src/local-orchestrator/secret-test.ts";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import { resolveTarget } from "../src/local-orchestrator/target.ts";
import { runBootstrap, type BootstrapIo } from "../src/onboarding/cli.ts";
import { systemHost } from "../src/onboarding/prerequisites.ts";
import { isConciergeVolumeName } from "../src/sandbox-runtime.ts";
import { localActorHarnesses } from "../src/actors.ts";
import { configEnv, fixtureGit, initConfigRepo } from "./config-fixture.ts";

function fixture(t: { after(cleanup: () => void): void }) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "config-layers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = initConfigRepo(join(root, "sample"));
  return { root, repo, env: configEnv(root) };
}

function commitDeclaration(repo: string, contents?: string, mode = 0o644) {
  const directory = join(repo, ".agent-bootstrap");
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "project.json");
  if (contents === undefined) {
    rmSync(path, { force: true });
    symlinkSync("elsewhere", path);
  } else {
    rmSync(path, { force: true });
    writeFileSync(path, contents, { mode });
  }
  fixtureGit(repo, "add", ".agent-bootstrap");
  fixtureGit(repo, "commit", "--allow-empty", "-m", "declare");
}

test("local Verification accepts the Debian Bun profile", () => {
  const verification = { profile: "bun-glibc", argv: ["bun", "verify"] };
  assert.deepEqual(
    parseConfig({ version: 1, verification }, "local").verification,
    verification,
  );
});

test("Claude leak patterns reject decimal escapes without a matching group", () => {
  for (const layer of ["user", "local"] as const) {
    for (const pattern of [String.raw`\1x`, "["]) {
      assert.throws(
        () =>
          parseConfig(
            { version: 1, claude: { leakPatterns: [pattern] } },
            layer,
          ),
        /claude\.leakPatterns/,
      );
    }
    const claude = {
      leakPatterns: [String.raw`\x01x`, String.raw`(a)\1`, String.raw`[\1]`],
    };
    assert.deepEqual(parseConfig({ version: 1, claude }, layer).claude, claude);
  }
});

test("research settings merge private layers and resolve defaults from effective concurrency", () => {
  const empty = { version: 1 } as const;
  assert.deepEqual(mergeConfig(empty, undefined, empty).config.research, {
    concurrency: 1,
    standby: 1,
    queue: 4,
  });
  const user = parseConfig(
    { version: 1, research: { concurrency: 1000, standby: 2 } },
    "user",
  );
  const local = parseConfig(
    { version: 1, research: { concurrency: 3 } },
    "local",
  );
  const { config, sources } = mergeConfig(user, undefined, local);
  assert.deepEqual(config.research, { concurrency: 3, standby: 2, queue: 12 });
  assert.equal(sources["research.concurrency"], "local");
  assert.equal(sources["research.standby"], "user");
  assert.deepEqual(
    mergeConfig(user, undefined, {
      ...local,
      research: { standby: 0, queue: 0 },
    }).config.research,
    { concurrency: 1000, standby: 0, queue: 0 },
  );
  assert.throws(
    () =>
      mergeConfig(user, undefined, { ...local, research: { concurrency: 1 } }),
    /research.standby.*research.concurrency/,
  );
});

test("research settings reject invalid bounds and project declarations", (t) => {
  for (const [research, pattern] of [
    [{ concurrency: 0 }, /research.concurrency/],
    [{ concurrency: 1.5 }, /research.concurrency/],
    [{ concurrency: Infinity }, /research.concurrency/],
    [{ standby: -1 }, /research.standby/],
    [{ standby: 0.5 }, /research.standby/],
    [{ concurrency: 1, standby: 2 }, /research.standby/],
    [{ queue: -1 }, /research.queue/],
    [{ queue: "2" }, /research.queue/],
    [{ unknown: 1 }, /research.*unknown/],
  ] as const) {
    assert.throws(() => parseConfig({ version: 1, research }, "user"), pattern);
  }
  const { repo, env } = fixture(t);
  const declared = { version: 1, research: { concurrency: 3 } } as const;
  commitDeclaration(repo, JSON.stringify(declared));
  const project = addProject(repo, undefined, env);
  const privateOnly = (error: unknown) =>
    error instanceof ConfigError &&
    /research.*Allowed only in user configuration or private local.json/.test(
      error.message,
    ) &&
    error.next.includes("agent-bootstrap config edit");
  assert.throws(() => readDeclaration(project), privateOnly);
  assert.throws(() => parseConfig(declared, "approved"), privateOnly);
  const empty = { version: 1 } as const;
  assert.throws(() => mergeConfig(empty, declared, empty), privateOnly);
});

test("the Concierge tree cap is a private setting and the target can override it with zero", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const user = parseConfig(
    { version: 1, concierge: { baseTreesMaxBytes: 1024 ** 4 } },
    "user",
  );
  const local = parseConfig(
    { version: 1, concierge: { baseTreesMaxBytes: 0 } },
    "local",
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), user);
  writePrivateConfig(join(directory, "local.json"), configRoot(env), local);
  assert.deepEqual(loadConfig(env).config.concierge, user.concierge);
  const { config, sources } = loadConfig(env, directory);
  assert.deepEqual(config.concierge, local.concierge);
  assert.equal(sources["concierge.baseTreesMaxBytes"], "local");

  const privateOnly =
    /concierge.*Allowed only in user configuration or private local.json/;
  commitDeclaration(repo, JSON.stringify(user));
  assert.throws(() => readDeclaration(project), privateOnly);
  assert.throws(() => parseConfig(user, "approved"), privateOnly);
  assert.throws(
    () => mergeConfig(user, user, local, env, directory),
    privateOnly,
  );

  for (const layer of ["user", "local"] as const)
    for (const baseTreesMaxBytes of [
      -1,
      0.5,
      "5",
      null,
      undefined,
      NaN,
      Infinity,
      1024 ** 4 + 1,
    ])
      assert.throws(
        () =>
          parseConfig({ version: 1, concierge: { baseTreesMaxBytes } }, layer),
        /concierge.baseTreesMaxBytes.*Expected an integer/,
      );
});

test("private profile limits layer by profile and field", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const user = parseConfig(
    {
      version: 1,
      profileResources: {
        base: { memoryMiB: 512 },
        "bun-glibc": { memoryMiB: 1024, cpus: 1 },
      },
    },
    "user",
  );
  const local = parseConfig(
    { version: 1, profileResources: { "bun-glibc": { memoryMiB: 768 } } },
    "local",
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), user);
  writePrivateConfig(join(directory, "local.json"), configRoot(env), local);
  assert.deepEqual(
    loadConfig(env).config.profileResources,
    user.profileResources,
  );
  const { config, sources } = loadConfig(env, directory);
  assert.deepEqual(config.profileResources, {
    base: { memoryMiB: 512 },
    "bun-glibc": { memoryMiB: 768, cpus: 1 },
  });
  assert.equal(sources["profileResources.base.memoryMiB"], "user");
  assert.equal(sources["profileResources.bun-glibc.memoryMiB"], "local");
  assert.equal(sources["profileResources.bun-glibc.cpus"], "user");
  const privateOnly =
    /profileResources.*Allowed only in user configuration or private local.json/;
  commitDeclaration(repo, JSON.stringify(user));
  assert.throws(() => readDeclaration(project), privateOnly);
  assert.throws(() => parseConfig(user, "approved"), privateOnly);
  assert.throws(
    () => mergeConfig(user, user, local, env, directory),
    privateOnly,
  );
});

test("profile limits validate resource fields, catalog bounds and host caps", (t) => {
  const memory = t.mock.method(os, "totalmem", () => 16 * 1024 ** 3);
  const cpus = t.mock.method(os, "availableParallelism", () => 8);
  for (const profileResources of [
    { browser: { memoryMiB: 8192, cpus: 8 } },
    { base: { memoryMiB: 256, cpus: 1 } },
  ])
    assert.deepEqual(
      parseConfig({ version: 1, profileResources }, "user").profileResources,
      profileResources,
    );
  for (const [profileResources, message] of [
    [{ gpu: { cpus: 1 } }, /profileResources.gpu.*known sandbox profile/],
    [{ base: { image: "replacement" } }, /profileResources.base.*unknown/],
    [{ base: [] }, /profileResources.base.*Expected an object/],
    ...[255, 8193, 256.5, "256", null].map(
      (memoryMiB) =>
        [
          { base: { memoryMiB } },
          /profileResources.base.memoryMiB.*256 to 8192/,
        ] as const,
    ),
    ...[0, 9, 1.5, "2", null].map(
      (cpus) =>
        [{ base: { cpus } }, /profileResources.base.cpus.*1 to 8/] as const,
    ),
  ] as const)
    assert.throws(
      () => parseConfig({ version: 1, profileResources }, "local"),
      message,
    );

  memory.mock.mockImplementation(() => 5 * 1024 ** 2 + 4 * 1024 ** 3);
  cpus.mock.mockImplementation(() => 3);
  assert.throws(
    () =>
      parseConfig(
        { version: 1, profileResources: { bun: { memoryMiB: 2051 } } },
        "user",
      ),
    /profileResources.bun.memoryMiB.*physical memory is 2050 MiB/,
  );
  assert.throws(
    () =>
      parseConfig(
        { version: 1, profileResources: { bun: { cpus: 4 } } },
        "local",
      ),
    /profileResources.bun.cpus.*3 available CPUs/,
  );
});

const verification = (arg: string) => ({ profile: "bun", argv: ["bun", arg] });

test("output language is optional and validates the same values in every layer", () => {
  for (const layer of ["user", "approved", "local"] as const) {
    for (const output of ["ja", "en"])
      assert.deepEqual(
        parseConfig({ version: 1, language: { output } }, layer).language,
        { output },
      );
    assert.deepEqual(
      parseConfig({ version: 1, language: {} }, layer).language,
      {},
    );
    for (const output of ["fr", "", 1, "JA", null])
      assert.throws(
        () => parseConfig({ version: 1, language: { output } }, layer),
        /language.output.*Expected "ja" or "en"/,
      );
    assert.throws(
      () => parseConfig({ version: 1, language: { input: "ja" } }, layer),
      /language.*unknown or disallowed key/,
    );
  }
});

test("output language follows user, approved declaration, and local precedence", async (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const check = (output: string | undefined, source: string | undefined) => {
    const { config, sources } = loadConfig(env, directory);
    assert.equal(config.language?.output, output);
    assert.equal(sources["language.output"], source);
  };
  check(undefined, undefined);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    language: { output: "ja" },
  });
  commitDeclaration(
    repo,
    JSON.stringify({ version: 1, language: { output: "en" } }),
  );
  check("ja", "user");
  const approvalOutput: string[] = [];
  await approveProject(project.name, env, {
    isTTY: true,
    write: (line) => approvalOutput.push(line),
    confirm: async () => project.name,
  });
  assert.ok(
    approvalOutput.includes(
      `language: ${JSON.stringify({ output: "en" }, null, 2)}\n`,
    ),
  );
  check("en", "approved");
  const local = join(directory, "local.json");
  writePrivateConfig(local, configRoot(env), { version: 1, language: {} });
  check("en", "approved");
  writePrivateConfig(local, configRoot(env), {
    version: 1,
    language: { output: "ja" },
  });
  check("ja", "local");
});

test("commit conventions come from the approved declaration or a whole local override", async (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const commits = {
    convention: "conventional",
    types: ["feat", "fix", "docs"],
    scopes: ["ui", "api/v2"],
    subjectLanguage: "日本語",
    maxSubjectLength: 72,
  };
  commitDeclaration(repo, JSON.stringify({ version: 1, commits }));
  assert.equal(loadConfig(env, directory).config.commits, undefined);
  const approvalOutput: string[] = [];
  const io = {
    isTTY: true,
    write: (line: string) => approvalOutput.push(line),
    confirm: async () => project.name,
  };
  await approveProject(project.name, env, io);
  assert.ok(
    approvalOutput.includes(`commits: ${JSON.stringify(commits, null, 2)}\n`),
  );
  let effective = loadConfig(env, directory);
  assert.deepEqual(effective.config.commits, commits);
  assert.equal(effective.sources.commits, "approved");
  const changed = { ...commits, maxSubjectLength: 60 };
  commitDeclaration(repo, JSON.stringify({ version: 1, commits: changed }));
  approvalOutput.length = 0;
  await approveProject(project.name, env, io);
  assert.ok(
    approvalOutput.includes(`commits: ${JSON.stringify(changed, null, 2)}\n`),
  );
  assert.ok(
    !approvalOutput.includes(`commits: ${JSON.stringify(commits, null, 2)}\n`),
  );
  const local = {
    convention: "conventional",
    types: ["chore"],
    maxSubjectLength: 40,
  };
  writePrivateConfig(join(directory, "local.json"), configRoot(env), {
    version: 1,
    commits: local,
  });
  effective = loadConfig(env, directory);
  assert.deepEqual(effective.config.commits, local);
  assert.equal(effective.sources.commits, "local");
  assert.throws(
    () => parseConfig({ version: 1, commits }, "user"),
    /commits.*disallowed/,
  );

  for (const [field, invalid] of [
    ["convention", "other"],
    ["types", []],
    ["types", ["feat", "feat"]],
    ["types", ["FEAT"]],
    ["types", ["a".repeat(33)]],
    ["scopes", ["a)"]],
    ["scopes", ["api//v2"]],
    ["scopes", ["api-"]],
    ["scopes", ["a".repeat(33)]],
    ["scopes", Array.from({ length: 33 }, (_, i) => `scope-${i}`)],
    ["subjectLanguage", "ja\nEnglish"],
    ["subjectLanguage", "字".repeat(65)],
    ["maxSubjectLength", 0],
    ["maxSubjectLength", 73],
    ["maxSubjectLength", "72"],
    ["maxSubjectLength", 3.5],
  ] as const)
    assert.throws(
      () =>
        parseConfig(
          { version: 1, commits: { ...commits, [field]: invalid } },
          "approved",
        ),
      (error: unknown) =>
        error instanceof ConfigError &&
        error.message.includes(`: commits.${field}. `),
    );
  assert.throws(
    () =>
      parseConfig(
        { version: 1, commits: { ...commits, extra: true } },
        "local",
      ),
    /unknown or disallowed/,
  );
});

test("Verification root is available only in private local.json", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const config = {
    version: 1,
    verification: { ...verification("test"), user: "root" },
  };
  for (const layer of ["user", "approved"] as const) {
    assert.throws(
      () => parseConfig(config, layer),
      /verification\.user.*private local\.json/,
    );
  }
  assert.throws(
    () =>
      parseConfig(
        {
          ...config,
          verification: { ...config.verification, user: "verify" },
        },
        "local",
      ),
    /verification\.user.*Expected "root"/,
  );
  writePrivateConfig(join(directory, "local.json"), configRoot(env), config);
  assert.deepEqual(
    loadConfig(env, directory).config.verification,
    config.verification,
  );
});

test("actor harness and Codex settings come from private configuration", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const codex = { model: "fixture-model", auth: "siwc" };
  const user = { version: 1, actors: { Executor: "codex" }, codex };
  writePrivateConfig(userConfigPath(env), configRoot(env), user);
  assert.equal(loadConfig(env, directory).actorHarnesses.Executor, "codex");
  writePrivateConfig(join(directory, "local.json"), configRoot(env), {
    version: 1,
    actors: { Executor: "claude" },
    codex: { ...codex, model: "fixture-override" },
  });
  const { config, actorHarnesses, sources } = loadConfig(env, directory);
  assert.deepEqual(actorHarnesses, localActorHarnesses);
  assert.equal(config.codex?.model, "fixture-override");
  assert.equal(sources["actors.Executor"], "local");
  assert.equal(sources["codex.auth"], "local");

  for (const [layer, contents, key] of [
    ["approved", { actors: user.actors }, "actors"],
    ["approved", { codex: { workSession: true } }, "codex"],
    ["user", { actors: { Planner: "codex" } }, "actors"],
    ["local", { actors: { Executor: "PRIVATE VALUE" } }, "actors.Executor"],
    ["user", { codex: { ...codex, model: "PRIVATE VALUE" } }, "codex.model"],
    ["local", { codex: { ...codex, auth: "PRIVATE VALUE" } }, "codex.auth"],
    ["local", { codex: { workSession: "PRIVATE VALUE" } }, "codex.workSession"],
  ] as const) {
    assert.throws(
      () => parseConfig({ version: 1, ...contents }, layer),
      (error) =>
        error instanceof ActorConfigError &&
        error.code === "config-invalid" &&
        error.key === key &&
        !!error.next &&
        !error.message.includes("PRIVATE VALUE"),
    );
  }
  const file = join(directory, "local.json");
  writePrivateConfig(file, configRoot(env), { version: 1 });
  assert.equal(
    codexExecutorOptions(loadConfig(env, directory).config)?.workSessionEnabled,
    false,
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    ...user,
    codex: { ...codex, workSession: true },
  });
  assert.equal(
    codexExecutorOptions(loadConfig(env, directory).config)?.workSessionEnabled,
    true,
  );
  writePrivateConfig(file, configRoot(env), {
    version: 1,
    codex: { workSession: false },
  });
  const overridden = loadConfig(env, directory);
  assert.equal(
    codexExecutorOptions(overridden.config)?.workSessionEnabled,
    false,
  );
  assert.equal(overridden.sources["codex.model"], "user");
  assert.equal(overridden.sources["codex.workSession"], "local");
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    ...user,
    codex: { workSession: true, model: codex.model },
  });
  assert.throws(
    () => codexExecutorOptions(loadConfig(env, directory).config),
    (error) => error instanceof ActorConfigError && error.key === "codex.auth",
  );
  writePrivateConfig(file, configRoot(env), {
    version: 1,
    codex: { auth: "siwc" },
  });
  const split = loadConfig(env, directory);
  assert.equal(codexExecutorOptions(split.config)?.workSessionEnabled, true);
  assert.equal(split.sources["codex.auth"], "local");
  commitDeclaration(
    repo,
    JSON.stringify({ version: 1, codex: { workSession: true } }),
  );
  assert.throws(() => readDeclaration(project), ActorConfigError);
});

test("Microsandbox home is an absolute path in user configuration only", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const config = { version: 1, microsandbox: { home: "/private/msb" } };
  writePrivateConfig(userConfigPath(env), configRoot(env), config);
  assert.deepEqual(
    loadConfig(env, directory).config.microsandbox,
    config.microsandbox,
  );
  assert.equal(loadConfig(env, directory).sources["microsandbox.home"], "user");

  for (const home of [42, "", "~/.msb", "relative"])
    assert.throws(
      () => parseConfig({ version: 1, microsandbox: { home } }, "user"),
      /microsandbox\.home.*absolute path string/,
    );
  assert.throws(
    () =>
      parseConfig(
        { version: 1, microsandbox: { ...config.microsandbox, extra: true } },
        "user",
      ),
    /microsandbox.*unknown or disallowed key/,
  );

  commitDeclaration(repo, JSON.stringify(config));
  assert.throws(() => readDeclaration(project), {
    message:
      /Invalid project declaration .*microsandbox.*images, volumes and VM state.*trusted input/,
    next: /Review \.agent-bootstrap\/project\.json on main/,
  });
  writePrivateConfig(join(directory, "local.json"), configRoot(env), config);
  assert.throws(() => loadConfig(env, directory), {
    message:
      /Invalid local configuration .*microsandbox.*images, volumes and VM state.*trusted input/,
    next: /agent-bootstrap config edit --project sample/,
  });
});

test("C1/C3/C4: only pinned approval grants a declaration; values stay out of its preview", async (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const hostile = "run\u202e\u009b\u001b[2J\u2028";
  commitDeclaration(
    repo,
    JSON.stringify({
      version: 1,
      verification: verification(hostile),
      egress: { Reviewer: ["first.example:443"] },
    }),
  );
  const declaration = readDeclaration(project);
  writeFileSync(join(repo, ".agent-bootstrap/project.json"), "uncommitted");
  assert.equal(loadConfig(env, directory).config.verification, undefined);
  assert.match(
    driftWarning(project)!,
    /Added requests: egress.Reviewer \(1 destination\), verification/,
  );
  let preview = "";
  const mount = {
    volume: "m",
    dir: "tool",
    actors: ["Reviewer"],
    path: "/mnt/tool",
  };
  writePrivateConfig(join(directory, "local.json"), configRoot(env), {
    version: 1,
    mounts: { tool: mount },
  });
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    volumes: {
      m: {
        image: "/volume.sparseimage",
        keychainService: "volume-service",
        attach: "while-running",
      },
    },
  });
  const local = readFileSync(join(directory, "local.json"));
  const io = {
    isTTY: true,
    write: (chunk: string) => {
      preview += chunk;
    },
    async confirm() {
      assert.match(preview, /\+ verification/);
      assert.ok(!preview.includes("first.example"));
      assert.match(
        preview,
        /egress.Reviewer adds destinations for an actor with a mount/,
      );
      for (const control of ["\u202e", "\u009b", "\u001b", "\u2028"])
        assert.equal(preview.includes(control), false);
      commitDeclaration(
        repo,
        JSON.stringify({
          version: 1,
          egress: { Executor: ["second.example:443"] },
        }),
      );
      return project.name;
    },
  };
  await assert.rejects(
    approveProject(project.name, env, { ...io, isTTY: false }),
    /requires a terminal/,
  );
  await assert.rejects(
    approveProject(project.name, env, { ...io, confirm: async () => "yes" }),
    /did not match/,
  );
  assert.equal(loadConfig(env, directory).approved, undefined);
  await approveProject(project.name, env, io);
  const { config, approved, sources } = loadConfig(env, directory);
  assert.equal(approved?.commit, declaration.commit);
  assert.equal(approved?.blob, declaration.blob);
  assert.deepEqual(config.verification, verification(hostile));
  assert.equal(sources.verification, "approved");
  assert.deepEqual(config.egress, { Reviewer: ["first.example:443"] });
  const warning = driftWarning(project, approved)!;
  assert.match(
    warning,
    /Added requests: egress.Executor \(1 destination\). Not granted until approved/,
  );
  assert.match(
    warning,
    /Removed requests: egress.Reviewer \(1 destination\), verification. Still granted until approved/,
  );
  assert.doesNotMatch(warning, /first\.example|second\.example/);
  assert.deepEqual(readFileSync(join(directory, "local.json")), local);
  await approveProject(project.name, env, {
    ...io,
    confirm: async () => project.name,
  });
  assert.equal(
    driftWarning(project, loadConfig(env, directory).approved),
    undefined,
  );
  fixtureGit(repo, "rm", ".agent-bootstrap/project.json");
  fixtureGit(repo, "commit", "-m", "remove declaration");
  assert.match(
    driftWarning(project, loadConfig(env, directory).approved)!,
    /Removed requests: egress.Executor/,
  );
  await approveProject(project.name, env, {
    ...io,
    confirm: async () => project.name,
  });
  assert.equal(loadConfig(env, directory).config.egress, undefined);
});

test("C2: worktrees share identity and moving preserves the state, name and volume", async (t) => {
  const { root, repo, env } = fixture(t);
  const work = join(root, "linked");
  fixtureGit(repo, "worktree", "add", "-b", "work", work);
  const project = addProject(work, undefined, env);
  assert.equal(project.name, "sample");
  assert.match(project.id, /^[a-f0-9]{12}$/);
  assert.deepEqual(
    JSON.parse(
      readFileSync(
        join(projectConfigDirectory(project.name, env), "project.json"),
        "utf8",
      ),
    ),
    project,
  );
  assert.throws(() => addProject(repo, "duplicate", env), /already registered/);
  const first = await resolveTarget(work, repo, env);
  assert.equal(
    (await resolveTarget(repo, repo, env)).directory,
    first.directory,
  );
  const moved = join(root, "moved");
  renameSync(repo, moved);
  assert.equal(projectMissing(project), true);
  await assert.rejects(
    resolveTarget(moved, moved, env),
    (error: ConfigError) => error.next === "agent-bootstrap project add <path>",
  );
  const state = projectStateDirectory("sample", env);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const updated = moveProject(project.name, moved, env);
  assert.equal(projectMissing(updated), false);
  assert.equal(updated.id, project.id);
  const movedTarget = await resolveTarget(moved, moved, env);
  assert.equal(movedTarget.volume, `lo-concierge-sample-${project.id}`);
  assert.equal(movedTarget.volume, first.volume);
  removeProject("sample", env);
  assert.deepEqual(listProjects(env), []);
  assert.equal(existsSync(state), true);
});

test("re-registering the same identity allocates a new volume for a maximum-length project name", async (t) => {
  const { repo, env } = fixture(t);
  const name = "a".repeat(48);
  addProject(repo, name, env);
  const first = await resolveTarget(repo, repo, env);
  assert.equal(isConciergeVolumeName(first.volume), true);
  removeProject(name, env);
  addProject(repo, name, env);
  const second = await resolveTarget(repo, repo, env);
  assert.notEqual(second.volume, first.volume);
});

test("C3: a symbolic main cannot supply the declaration", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  fixtureGit(repo, "switch", "-c", "work");
  fixtureGit(repo, "symbolic-ref", "refs/heads/main", "refs/heads/work");
  assert.throws(
    () => readDeclaration(project),
    (error: ConfigError) => {
      assert.match(
        error.message,
        /Invalid project declaration.*\.agent-bootstrap\/project\.json/,
      );
      assert.match(error.message, /refs\/heads\/main.*direct commit reference/);
      assert.match(error.next, /project approve sample/);
      return true;
    },
  );
});

test("C3: missing main cannot resolve through a decoy ref", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  fixtureGit(repo, "switch", "-c", "work");
  fixtureGit(repo, "branch", "-D", "main");
  fixtureGit(repo, "branch", "main/decoy");
  fixtureGit(repo, "tag", "refs/heads/main");
  assert.throws(() => readDeclaration(project), /direct commit reference/);
});

test("C3: declaration validation rejects executable and symlink blobs, oversized, deep, long-list and invalid JSON", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  for (const [raw, mode, expected] of [
    ['{"version":1}', 0o755, /mode 100644/],
    [undefined, 0o644, /mode 100644/],
    [" ".repeat(64 * 1024 + 1), 0o644, /64 KiB/],
    [
      '{"x":' + "[".repeat(8) + "1" + "]".repeat(8) + "}",
      0o644,
      /eight levels/,
    ],
    [
      JSON.stringify({
        version: 1,
        egress: { Planner: Array(65).fill("one.example:443") },
      }),
      0o644,
      /64 entries/,
    ],
    ['{"version":}', 0o644, /UTF-8 JSON/],
  ] as const) {
    commitDeclaration(repo, raw, mode);
    assert.throws(() => readDeclaration(project), expected);
  }
  fixtureGit(repo, "rm", "-r", ".agent-bootstrap");
  rmSync(join(repo, ".agent-bootstrap"), { recursive: true, force: true });
  symlinkSync("external", join(repo, ".agent-bootstrap"));
  fixtureGit(repo, "add", ".agent-bootstrap");
  fixtureGit(repo, "commit", "-m", "replace directory");
  assert.throws(() => readDeclaration(project), /must be a Git tree/);
  fixtureGit(repo, "rm", ".agent-bootstrap");
  mkdirSync(join(repo, ".agent-bootstrap"));
  const head = fixtureGit(repo, "rev-parse", "HEAD");
  fixtureGit(
    repo,
    "update-index",
    "--add",
    "--cacheinfo",
    `160000,${head},.agent-bootstrap/project.json`,
  );
  fixtureGit(repo, "commit", "-m", "declare a gitlink");
  assert.throws(() => readDeclaration(project), /mode 100644/);
});

test("C5/C6/C8: merge sources, union grants and enforce actor and layer constraints", async (t) => {
  const { repo, env } = fixture(t);
  const { name } = addProject(repo, undefined, env);
  const dir = projectConfigDirectory(name, env);
  const mount = {
    volume: "private",
    dir: "tool",
    actors: ["Executor"],
    path: "/mnt/tool",
  };
  const user = {
    version: 1,
    verification: verification("user"),
    egress: { Executor: ["first.example:443"] },
    mounts: { tool: mount },
    volumes: {
      private: {
        image: "/volume.sparseimage",
        keychainService: "keychain",
        attach: "while-running",
      },
    },
  };
  const local = {
    version: 1,
    verification: verification("local"),
    egress: { Executor: ["first.example:443", "third.example:443"] },
  };
  writePrivateConfig(userConfigPath(env), configRoot(env), user);
  writePrivateConfig(join(dir, "local.json"), configRoot(env), local);
  commitDeclaration(
    repo,
    JSON.stringify({
      version: 1,
      verification: verification("approved"),
      profiles: { Worker: "bun" },
      egress: { Executor: ["second.example:443"] },
    }),
  );
  await approveProject(name, env, {
    isTTY: true,
    write() {},
    confirm: async () => name,
  });
  const { config, sources } = loadConfig(env, dir);
  assert.deepEqual(config.verification, verification("local"));
  assert.deepEqual(config.egress?.Executor, [
    "first.example:443",
    "second.example:443",
    "third.example:443",
  ]);
  assert.deepEqual(sources["egress.Executor"], ["user", "approved", "local"]);
  assert.equal(sources["profiles.Worker"], "approved");
  assert.equal(sources["mounts.tool"], "user");
  writePrivateConfig(join(dir, "local.json"), configRoot(env), { version: 1 });
  assert.deepEqual(
    loadConfig(env, dir).config.verification,
    verification("approved"),
  );
  writePrivateConfig(join(dir, "local.json"), configRoot(env), {
    version: 1,
    mounts: { tool: mount },
  });
  assert.throws(() => loadConfig(env, dir), /A named entry appears/);
  for (const key of ["claude", "volumes", "mounts"])
    assert.throws(
      () => parseConfig({ version: 1, [key]: {} }, "approved"),
      new RegExp(key),
    );
  assert.throws(
    () => parseConfig({ version: 1, volumes: {} }, "local"),
    /volumes/,
  );
  for (const actor of ["Coordinator", "Verification", "shell"])
    assert.throws(
      () => parseConfig({ version: 1, egress: { [actor]: [] } }, "approved"),
      new RegExp(actor),
    );
  for (const layer of ["user", "local"] as const)
    assert.throws(
      () => parseConfig({ version: 1, egress: { Verification: [] } }, layer),
      /stays offline/,
    );
  assert.throws(
    () =>
      parseConfig({ version: 1, profiles: { Reviewer: "bun" } }, "approved"),
    /profiles.Reviewer/,
  );
});

const secretEnv = { TOOL_TOKEN: { secret: "tool", actors: ["Executor"] } };
const secrets = { tool: { keychainService: "agent-bootstrap.tool" } };

test("secret research opt-in is a boolean available only in operator layers", () => {
  const config = (research: unknown) => ({
    version: 1,
    secretEnv: { TOOL_TOKEN: { ...secretEnv.TOOL_TOKEN, research } },
  });
  for (const layer of ["user", "local"] as const) {
    for (const value of [true, false])
      assert.equal(
        parseConfig(config(value), layer).secretEnv?.TOOL_TOKEN?.research,
        value,
      );
    for (const value of ["true", 1, null, undefined])
      assert.throws(
        () => parseConfig(config(value), layer),
        /secretEnv\.TOOL_TOKEN\.research.*boolean/,
      );
  }
  assert.throws(
    () => parseConfig(config(true), "approved"),
    /secretEnv.*disallowed/,
  );
});

test("the secret self-test accepts a research-enabled grant before VM setup", async (t) => {
  const { repo, env } = fixture(t);
  const msbHome = realpathSync(mkdtempSync("/tmp/ab-msb-"));
  t.after(() => rmSync(msbHome, { recursive: true, force: true }));
  addProject(repo, undefined, env);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    claude: { auth: "external" },
    secrets,
    secretEnv: { TOOL_TOKEN: { ...secretEnv.TOOL_TOKEN, research: true } },
  });
  await assert.rejects(
    runSecretTest(
      repo,
      {
        ...systemHost,
        env: { ...env, MSB_HOME: msbHome },
        async command(bin, args) {
          assert.equal(bin, "mise");
          assert.ok(args.includes("where"));
          return { code: 1, stdout: "", stderr: "" };
        },
      },
      "TOOL_TOKEN",
      repo,
    ),
    PinnedMicrosandboxUnavailableError,
  );
});

test("secret sources and grants accept only operator layers, safe names and supported actors", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  for (const [key, value] of Object.entries({ secrets, secretEnv })) {
    commitDeclaration(repo, JSON.stringify({ version: 1, [key]: value }));
    assert.throws(() => readDeclaration(project), new RegExp(key));
  }
  assert.throws(
    () => parseConfig({ version: 1, secrets }, "local"),
    /secrets.*disallowed/,
  );
  assert.throws(
    () =>
      parseConfig(
        { version: 1, secrets: { tool: { keychainService: "private value" } } },
        "user",
      ),
    (error: ConfigError) => {
      assert.match(error.message, /secrets\.tool\.keychainService/);
      assert.doesNotMatch(error.message, /private value/);
      return true;
    },
  );
  for (const [variable, reason] of [
    ["PATH", /safe credential variable/],
    ["GIT_CONFIG_KEY", /safe credential variable/],
    ["ANTHROPIC_API_KEY", /header substitution/],
  ] as const)
    assert.throws(
      () =>
        parseConfig(
          { version: 1, secretEnv: { [variable]: secretEnv.TOOL_TOKEN } },
          "user",
        ),
      reason,
    );
  for (const actors of [
    [],
    ["Planner", "Planner"],
    ["Verification"],
    ["Coordinator"],
    ["Worker"],
  ])
    assert.throws(
      () =>
        parseConfig(
          { version: 1, secretEnv: { TOOL_TOKEN: { secret: "tool", actors } } },
          "user",
        ),
      /secretEnv\.TOOL_TOKEN\.actors.*distinct/,
    );
});

test("effective secret grants check names, sources, adapter, profile, auth, mounts and egress", (t) => {
  const { repo, env } = fixture(t);
  const { name } = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(name, env);
  const user = {
    version: 1,
    secrets,
    claude: { auth: "external" },
    volumes: {
      tools: {
        image: "/volume.sparseimage",
        keychainService: "volume-service",
        attach: "while-running",
      },
    },
    secretEnv: { PLAN_TOKEN: { secret: "tool", actors: ["Planner"] } },
  };
  writePrivateConfig(userConfigPath(env), configRoot(env), user);
  const localPath = join(directory, "local.json");
  const local = (settings: object) =>
    writePrivateConfig(localPath, configRoot(env), { version: 1, ...settings });
  local({
    secretEnv,
    mounts: {
      tools: {
        volume: "tools",
        dir: "tool",
        path: "/mnt/tool",
        actors: ["Reviewer"],
      },
    },
    egress: { Reviewer: ["fixture.example:443"], Executor: [] },
  });
  const merged = loadConfig(env, directory);
  assert.deepEqual(merged.config.secrets, secrets);
  assert.deepEqual(merged.config.secretEnv, {
    ...user.secretEnv,
    ...secretEnv,
  });
  assert.equal(merged.sources["secrets.tool"], "user");
  assert.equal(merged.sources["secretEnv.PLAN_TOKEN"], "user");
  assert.equal(merged.sources["secretEnv.TOOL_TOKEN"], "local");
  assert.throws(
    () =>
      loadConfig(env, directory, { ...localActorHarnesses, Executor: "codex" }),
    /secretEnv\.TOOL_TOKEN\.actors.*Claude adapter/,
  );
  for (const [settings, expected] of [
    [{ claude: { auth: "api-key" } }, /require claude.auth set to external/],
    [{ profiles: { Worker: "browser" } }, /profiles\.Worker.*base Alpine/],
    [{ profiles: { Worker: "db" } }, /profiles\.Worker.*base Alpine/],
    [
      {
        mounts: {
          tools: {
            volume: "tools",
            dir: "tool",
            path: "/mnt/tool",
            actors: ["Executor"],
          },
        },
      },
      /Executor has a mount/,
    ],
    [
      { egress: { Executor: ["fixture.example:443"] } },
      /egress\.Executor.*added egress/,
    ],
    [
      {
        secretEnv: { TOOL_TOKEN: { secret: "missing", actors: ["Executor"] } },
      },
      /secretEnv\.TOOL_TOKEN\.secret.*undefined/,
    ],
    [
      { secretEnv: { PLAN_TOKEN: secretEnv.TOOL_TOKEN } },
      /secretEnv\.PLAN_TOKEN.*more than one layer/,
    ],
    [
      { secretEnv: { TOOL_TOKEN: { secret: "tool", actors: ["Planner"] } } },
      /Planner can receive one secret variable/,
    ],
  ] as const) {
    local({ secretEnv, ...settings });
    assert.throws(() => loadConfig(env, directory), expected);
  }
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    secrets,
  });
  local({ secretEnv });
  assert.throws(
    () => loadConfig(env, directory),
    /require claude.auth set to external/,
  );
  local({ secretEnv, claude: { auth: "external" } });
  assert.deepEqual(loadConfig(env, directory).config.secretEnv, secretEnv);
});

test("Investigator can receive an external secret grant or independent added egress", (t) => {
  const { repo, env } = fixture(t);
  const { name } = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(name, env);
  const grant = { secret: "tool", actors: ["Investigator"] };
  const privateConfig = (settings: object) =>
    writePrivateConfig(join(directory, "local.json"), configRoot(env), {
      version: 1,
      ...settings,
    });
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    secrets,
  });
  const base = {
    claude: { auth: "external" },
    secretEnv: { FIXTURE_TOKEN: grant },
  };
  const egress = {
    Planner: ["planner.example:443"],
    Investigator: ["investigator.example:443"],
  };
  privateConfig({ claude: base.claude, egress });
  assert.deepEqual(loadConfig(env, directory).config.egress, egress);
  privateConfig({ ...base, egress: { Planner: egress.Planner } });
  assert.deepEqual(loadConfig(env, directory).config.secretEnv, base.secretEnv);
  assert.throws(
    () =>
      loadConfig(env, directory, {
        ...localActorHarnesses,
        Investigator: "codex",
      }),
    /Investigator must use the Claude adapter/,
  );
  for (const [settings, error] of [
    [{ ...base, egress }, /egress\.Investigator.*added egress/],
    [{ secretEnv: base.secretEnv }, /require claude.auth set to external/],
    [
      { ...base, secretEnv: { ...base.secretEnv, SECOND_TOKEN: grant } },
      /Investigator can receive one secret variable/,
    ],
    [{ ...base, profiles: { Investigator: "db" } }, /profiles\.Investigator/],
    [
      {
        ...base,
        mounts: {
          tools: {
            volume: "tools",
            dir: "tool",
            path: "/mnt/tool",
            actors: ["Investigator"],
          },
        },
      },
      /mounts\.tools\.actors/,
    ],
  ] as const) {
    privateConfig(settings);
    assert.throws(() => loadConfig(env, directory), error);
  }
});

test("Researcher can receive an explicit secret grant with external auth and provider-only config egress", (t) => {
  const { repo, env } = fixture(t);
  const { name } = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(name, env);
  const grant = {
    FIXTURE_TOKEN: {
      secret: "tool",
      actors: ["Planner", "Researcher"],
    },
  };
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    secrets,
    claude: { auth: "external" },
    secretEnv: grant,
  });
  assert.deepEqual(loadConfig(env, directory).config.secretEnv, grant);
  writePrivateConfig(join(directory, "local.json"), configRoot(env), {
    version: 1,
    egress: { Researcher: ["fixture.example:443"] },
  });
  assert.throws(
    () => loadConfig(env, directory),
    /egress\.Researcher.*added egress/,
  );
});

test("approval rejects conflicting egress before saving and can remove an existing conflict", async (t) => {
  const { repo, env } = fixture(t);
  const { name } = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(name, env);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    secrets,
  });
  const addGrant = () =>
    writePrivateConfig(join(directory, "local.json"), configRoot(env), {
      version: 1,
      claude: { auth: "external" },
      secretEnv,
    });
  commitDeclaration(
    repo,
    JSON.stringify({
      version: 1,
      egress: { Executor: ["fixture.example:443"] },
    }),
  );
  await assert.rejects(
    approveProject(name, env, {
      isTTY: true,
      write() {},
      async confirm() {
        addGrant();
        return name;
      },
    }),
    /egress\.Executor.*added egress/,
  );
  assert.equal(loadConfig(env, directory).approved, undefined);
  await assert.rejects(
    approveProject(name, env, {
      isTTY: true,
      write() {
        assert.fail("incompatible approval should fail before preview");
      },
      async confirm() {
        return name;
      },
    }),
    /egress\.Executor.*added egress/,
  );
  assert.equal(loadConfig(env, directory).approved, undefined);

  rmSync(join(directory, "local.json"));
  const approval = {
    isTTY: true,
    write() {},
    confirm: async () => name,
  };
  await approveProject(name, env, approval);
  addGrant();
  assert.throws(
    () => loadConfig(env, directory),
    /egress\.Executor.*added egress/,
  );
  commitDeclaration(repo, JSON.stringify({ version: 1 }));
  await approveProject(name, env, approval);
  assert.deepEqual(loadConfig(env, directory).config.secretEnv, secretEnv);
});

test("exclusive config creation publishes a private file with one link and preserves it on EEXIST", (t) => {
  const { env } = fixture(t);
  const directory = configRoot(env);
  const file = userConfigPath(env);
  writePrivateConfig(file, directory, { version: 1 }, true);
  assert.equal(statSync(file).nlink, 1);
  assert.equal(statSync(file).mode & 0o7777, 0o600);
  assert.throws(
    () => writePrivateConfig(file, directory, { version: 2 }, true),
    { code: "EEXIST" },
  );
  assert.equal(loadConfig(env).user.version, 1);
  assert.equal(statSync(file).nlink, 1);
  assert.deepEqual(readdirSync(directory), ["config.json"]);
});

test("exclusive config recovers from crashes at each write and publication step", (t) => {
  const { root } = fixture(t);
  const module = new URL("../src/config/layers.ts", import.meta.url).href;
  const child = `
    import { mock } from "bun:test";
    import * as fs from "node:fs";
    const [module, path, directory, point] = process.argv.slice(1);
    const { openSync, closeSync, fstatSync, fsyncSync, linkSync, unlinkSync, writeFileSync } = fs;
    const crash = (step) => {
      if (point === step) process.kill(process.pid, "SIGKILL");
    };
    mock.module("node:fs", () => ({
      ...fs,
      openSync(path, flags, mode) {
        const fd = openSync(path, flags, mode);
        if (flags === "wx") crash("open");
        return fd;
      },
      writeFileSync(fd, bytes) {
        if (point === "partial-write") {
          writeFileSync(fd, bytes.slice(0, 4));
          crash("partial-write");
        }
        writeFileSync(fd, bytes);
        crash("write");
      },
      fsyncSync(fd) {
        fsyncSync(fd);
        crash(fstatSync(fd).isDirectory() ? "directory-sync" : "file-sync");
      },
      closeSync(fd) {
        const file = fstatSync(fd).isFile();
        closeSync(fd);
        if (file) crash("close");
      },
      linkSync(source, destination) {
        linkSync(source, destination);
        if (destination === path) crash("link");
      },
      unlinkSync(path) {
        unlinkSync(path);
        crash("unlink");
      },
    }));
    const { writePrivateConfig } = await import(module);
    writePrivateConfig(path, directory, { version: 1, egress: { Reviewer: ["fixture.example:443"] } }, true);
  `;
  const unpublished = ["open", "partial-write", "write", "file-sync", "close"];
  for (const point of [...unpublished, "link", "unlink", "directory-sync"]) {
    const env = configEnv(join(root, point));
    const directory = configRoot(env);
    const file = userConfigPath(env);
    const result = spawnSync(process.execPath, [
      "-e",
      child,
      "--",
      module,
      file,
      directory,
      point,
    ]);
    assert.ifError(result.error);
    assert.equal(result.signal, "SIGKILL", `${point}: ${result.stderr}`);
    const published = !unpublished.includes(point);
    assert.equal(existsSync(file), published, point);
    if (point === "link") assert.equal(statSync(file).nlink, 2);
    assert.deepEqual(
      loadConfig(env).user,
      published
        ? { version: 1, egress: { Reviewer: ["fixture.example:443"] } }
        : { version: 1 },
      point,
    );
    assert.deepEqual(
      readdirSync(directory),
      published ? ["config.json"] : [],
      point,
    );
    if (published) assert.equal(statSync(file).nlink, 1, point);
  }
});

test("config cleanup only removes regular temp files in checked directories", (t) => {
  const { root, env } = fixture(t);
  const dir = configRoot(env);
  const file = userConfigPath(env);
  const outside = join(root, "outside");
  mkdirSync(outside, { mode: 0o700 });
  const outsideTemp = join(outside, ".config-outside");
  writeFileSync(outsideTemp, "keep");
  privatePath(dir, dir, true);
  const stale = join(dir, ".config-stale");
  writeFileSync(stale, "partial");
  symlinkSync(outsideTemp, join(dir, ".config-link"));
  mkdirSync(join(dir, ".config-directory"));
  chmodSync(dir, 0o755);
  assert.throws(() => loadConfig(env), ConfigError);
  assert.throws(
    () => writePrivateConfig(file, dir, { version: 1 }, true),
    ConfigError,
  );
  assert.equal(existsSync(stale), true);
  chmodSync(dir, 0o700);
  writePrivateConfig(file, dir, { version: 1 }, true);
  assert.deepEqual(readdirSync(dir).sort(), [
    ".config-directory",
    ".config-link",
    "config.json",
  ]);
  assert.equal(readFileSync(outsideTemp, "utf8"), "keep");
  rmSync(dir, { recursive: true });
  symlinkSync(outside, dir);
  assert.throws(() => loadConfig(env), ConfigError);
  assert.equal(existsSync(outsideTemp), true);
});

test("C7: XDG defaults, exact file permissions, links and redacted doctor checks", (t) => {
  const { root, env } = fixture(t);
  const relative = {
    HOME: root,
    XDG_CONFIG_HOME: "config",
    XDG_STATE_HOME: "state",
  };
  assert.equal(
    userConfigPath(relative),
    join(root, ".config/agent-bootstrap/config.json"),
  );
  assert.equal(
    layerFix("user", { env: relative }).path,
    userConfigPath(relative),
  );
  assert.equal(layerFix("user").path, "config.json");
  assert.equal(
    userStateDirectory(relative),
    join(root, ".local/state/agent-bootstrap"),
  );
  const file = userConfigPath(env);
  writePrivateConfig(file, configRoot(env), { version: 1 });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(configRoot(env)).mode & 0o777, 0o700);
  chmodSync(file, 0o400);
  assert.throws(() => loadConfig(env), /mode 0600/);
  chmodSync(file, 0o600);
  const link = join(root, "link");
  linkSync(file, link);
  assert.throws(() => loadConfig(env), /no links/);
  rmSync(link);
  const other = join(root, "other");
  renameSync(configRoot(env), other);
  symlinkSync(other, configRoot(env));
  assert.throws(
    () => loadConfig(env),
    (error: ConfigError) => {
      assert.ok(
        error.message.includes(
          `Invalid user configuration (${file}): ${configRoot(env)}`,
        ),
      );
      assert.match(error.message, /without links/);
      return true;
    },
  );
  for (const value of [
    { version: 9 },
    { version: 1, privateValue: "secret" },
    { version: 1, verification: verification(999 as unknown as string) },
  ]) {
    assert.throws(
      () => parseConfig(value, "user"),
      (error: ConfigError) => {
        const check = error.doctorCheck();
        assert.equal(check.status, "wrong");
        assert.equal(check.needsHuman, true);
        assert.doesNotMatch(check.detail, /privateValue|secret|999/);
        assert.match(check.fix[0]!, /config edit/);
        return true;
      },
    );
  }
});

test("C5/C7: the CLI creates local settings privately and rejects project approval flags", async (t) => {
  const { repo, env } = fixture(t);
  let output = "";
  const io: BootstrapIo = {
    stdin: process.stdin,
    isTTY: false,
    conciergeTTY: false,
    stdout: {
      write: (text) => {
        output += text;
      },
    },
    stderr: {
      write: (text) => {
        output += text;
      },
    },
    prompt: () => {
      throw new Error("Unexpected prompt");
    },
  };
  const host = { ...systemHost, env: { ...env, EDITOR: "/usr/bin/true" } };
  assert.equal(await runBootstrap(["project", "add", repo], repo, io, host), 0);
  assert.equal(
    await runBootstrap(
      ["config", "edit", "--project", "sample"],
      repo,
      io,
      host,
    ),
    0,
  );
  const local = join(projectConfigDirectory("sample", env), "local.json");
  assert.equal(statSync(local).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(local, "utf8")), { version: 1 });
  const edit = (editor: string) =>
    runBootstrap(["config", "edit", "--project", "sample"], repo, io, {
      ...host,
      env: { ...host.env, EDITOR: editor },
    });
  output = "";
  assert.equal(await edit("chmod 644"), 1);
  assert.ok(output.includes(`Invalid local configuration (${local})`));
  assert.ok(output.includes(`chmod 600 ${local}`));
  assert.match(output, /config edit --project sample/);
  chmodSync(local, 0o600);
  output = "";
  assert.equal(
    await edit(`/bin/sh -c 'mv "$1" "$1.bak" && ln -s "$1.bak" "$1"' editor`),
    1,
  );
  assert.match(output, /without links/);
  assert.match(output, /config edit --project sample/);
  rmSync(local);
  renameSync(local + ".bak", local);
  output = "";
  assert.equal(await edit("rm"), 1);
  assert.match(output, /must leave a configuration file/);
  assert.equal(await edit("/usr/bin/true"), 0);
  assert.equal(
    await runBootstrap(
      ["project", "approve", "sample", "--yes"],
      repo,
      io,
      host,
    ),
    2,
  );
  assert.equal(
    await runBootstrap(["project", "approve", "sample"], repo, io, host),
    1,
  );
  assert.match(output, /requires a terminal/);
  commitDeclaration(
    repo,
    JSON.stringify({ version: 1, verification: verification("approved") }),
  );
  assert.equal(
    await runBootstrap(
      ["project", "approve", "sample"],
      repo,
      {
        ...io,
        approvalTTY: true,
        confirmProject: async () => "sample",
      },
      host,
    ),
    0,
  );
  let doctorOutput = "";
  const doctorIo = {
    ...io,
    stdout: {
      write: (text: string) => {
        doctorOutput += text;
      },
    },
  };
  const offline = {
    ...host,
    platform: "linux" as const,
    async command() {
      return { code: 1, stdout: "" };
    },
  };
  writeFileSync(join(repo, "package.json"), "{}");
  const args = ["doctor", "--target", repo, "--json"];
  assert.equal(await runBootstrap(args, repo, doctorIo, offline), 3);
  const checks = JSON.parse(doctorOutput);
  const effective = checks.find(
    ({ id }: { id: string }) => id === "effective-configuration",
  ).effective;
  assert.equal(effective.config, undefined);
  assert.equal(effective.sources.verification, "approved");
  writeFileSync(
    local,
    JSON.stringify({
      version: 1,
      egress: { Verification: ["redacted-value:443"] },
    }),
  );
  doctorOutput = "";
  assert.equal(await runBootstrap(args, repo, doctorIo, offline), 3);
  const check = JSON.parse(doctorOutput).find(
    ({ id }: { id: string }) => id === "configuration",
  );
  assert.equal(check.status, "wrong");
  assert.equal(check.needsHuman, true);
  assert.ok(check.detail.includes(`Invalid local configuration (${local})`));
  assert.match(check.detail, /egress.Verification/);
  assert.match(check.fix[0], /config edit --project sample/);
  rmSync(local);
  const approved = join(projectConfigDirectory("sample", env), "approved.json");
  writeFileSync(approved, "{}");
  assert.throws(
    () => loadConfig(env, projectConfigDirectory("sample", env)),
    (error: ConfigError) => {
      assert.ok(
        error.message.includes(`Invalid approved configuration (${approved})`),
      );
      assert.match(error.next, /project approve sample/);
      return true;
    },
  );
  assert.doesNotMatch(doctorOutput, /redacted-value/);
});

test("C9: migrates default and external state, refuses active sessions, and permits reruns", async (t) => {
  const { root, repo, env } = fixture(t);
  const other = initConfigRepo(join(root, "other"));
  const legacy = join(repo, ".local/local-orchestrator");
  const slug =
    basename(other) +
    "-" +
    createHash("sha256").update(other).digest("hex").slice(0, 12);
  const oldTarget = join(legacy, "targets", slug);
  mkdirSync(oldTarget, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(oldTarget, "config.json"),
    JSON.stringify(verification("legacy")),
    { mode: 0o600 },
  );
  const db = OrchestratorStore.open(join(legacy, "state.db"), null);
  const { id } = db.startSession("Concierge", "migration-test");
  assert.throws(() => migrate(repo, [other], env), /A lease or run is active/);
  assert.deepEqual(listProjects(env), []);
  db.endSession(id);
  db.close();
  const state = userStateDirectory(env);
  const leaseDirectory = join(state, "credentials", "fixture");
  privatePath(leaseDirectory, state, true);
  const lease = join(leaseDirectory, "lock.sqlite");
  writeFileSync(lease, "", { mode: 0o600 });
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
    Database: new (path: string) => { exec(sql: string): void; close(): void };
  };
  const leaseDb = new Database(lease);
  leaseDb.exec(
    "CREATE TABLE lease (id TEXT, pid INTEGER); INSERT INTO lease VALUES ('orphan-fixture', 0)",
  );
  assert.throws(
    () => migrate(repo, [other], env),
    (error: ConfigError) => {
      assert.match(error.message, /A lease or run is active/);
      assert.match(error.next, /volume recovery command/);
      return true;
    },
  );
  assert.deepEqual(listProjects(env), []);
  leaseDb.exec("DELETE FROM lease");
  leaseDb.close();
  await assert.rejects(
    resolveTarget(repo, repo, env),
    (error: ConfigError) => error.next === "agent-bootstrap migrate",
  );
  assert.throws(() => migrate(repo, [], env), /cannot be identified/);
  addProject(other, undefined, env);
  const otherConfig = projectConfigDirectory("other", env);
  writePrivateConfig(join(otherConfig, "local.json"), configRoot(env), {
    version: 1,
    verification: verification("conflict"),
  });
  assert.throws(
    () => migrate(repo, [other], env),
    /different local configuration/,
  );
  assert.equal(existsSync(legacy), true);
  assert.equal(
    existsSync(join(projectStateDirectory("sample", env), "state.db")),
    true,
  );
  const migrated = listProjects(env).find(({ name }) => name === "sample")!;
  assert.match(migrated.id, /^[a-f0-9]{12}$/);
  rmSync(join(otherConfig, "local.json"));
  assert.deepEqual(migrate(repo, [other], env), {
    projects: ["sample", "other"],
    orphanedVolumes: [
      `lo-concierge-${createHash("sha256").update(repo).digest("hex").slice(0, 16)}`,
      `lo-concierge-${slug}`,
    ],
  });
  assert.equal(existsSync(legacy), false);
  assert.equal(
    (await resolveTarget(repo, repo, env)).volume,
    `lo-concierge-sample-${migrated.id}`,
  );
  assert.equal(
    existsSync(join(projectStateDirectory("sample", env), "state.db")),
    true,
  );
  assert.deepEqual(
    loadConfig(env, projectConfigDirectory("other", env)).config.verification,
    verification("legacy"),
  );
  assert.deepEqual(migrate(repo, [], env), {
    projects: [],
    orphanedVolumes: [],
  });
  assert.equal(listProjects(env).length, 2);
});

test("human review paths are bounded and allowed only in private local.json", (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const input = {
    version: 1,
    review: { humanPaths: [".GitHub/**", "package.json", "Cafe\u0301/"] },
  };
  commitDeclaration(repo, JSON.stringify(input));
  assert.throws(
    () => readDeclaration(project),
    /Allowed only in private local\.json\./,
  );
  assert.throws(
    () => parseConfig(input, "user"),
    /Allowed only in private local\.json\./,
  );
  writePrivateConfig(join(directory, "local.json"), configRoot(env), input);
  const { config, sources } = loadConfig(env, directory);
  assert.deepEqual(config.review?.humanPaths, [
    ".github/**",
    "package.json",
    "café/",
  ]);
  assert.equal(sources["review.humanPaths"], "local");
  for (const humanPaths of [
    ["/absolute"],
    ["a//b"],
    ["../a"],
    ["a\\b"],
    ["foo**"],
    ["***"],
    ["a".repeat(161)],
    ["café", "Cafe\u0301"],
    Array.from({ length: 65 }, (_, i) => `file-${i}`),
  ])
    assert.throws(
      () => parseConfig({ version: 1, review: { humanPaths } }, "local"),
      ConfigError,
    );
});

test("review auto-merge is private, defaults to human-only with no sampling, and validates bounds", () => {
  const base = { version: 1 } as const;
  const rule = {
    mode: "ai-tier",
    maxChangedFiles: 1000,
    maxChangedLines: 100000,
    sampleRate: 0.25,
  };
  const input = { ...base, review: { autoMerge: rule } };
  const local = parseConfig(input, "local");
  const { config, sources } = mergeConfig(base, undefined, local);
  assert.deepEqual(config.review?.autoMerge, rule);
  assert.equal(sources["review.autoMerge"], "local");
  assert.deepEqual(
    parseConfig({ ...base, review: { autoMerge: {} } }, "local").review
      ?.autoMerge,
    { mode: "human-only", sampleRate: 0 },
  );
  assert.deepEqual(
    parseConfig(
      { ...base, review: { autoMerge: { mode: "ai-tier" } } },
      "local",
    ).review?.autoMerge,
    { mode: "ai-tier", sampleRate: 0 },
  );
  for (const layer of ["user", "approved"] as const)
    assert.throws(
      () => parseConfig(input, layer),
      /review\.autoMerge.*private local\.json/,
    );
  assert.throws(
    () => mergeConfig(local, undefined, base),
    /review\.autoMerge.*private local\.json/,
  );
  assert.throws(
    () => mergeConfig(base, local, base),
    /review\.autoMerge.*private local\.json/,
  );
  for (const autoMerge of [
    null,
    { mode: "off" },
    { maxChangedFiles: 0 },
    { maxChangedFiles: 1001 },
    { maxChangedFiles: 1.5 },
    { maxChangedLines: 0 },
    { maxChangedLines: 100001 },
    { maxChangedLines: "2" },
    { sampleRate: -0.1 },
    { sampleRate: 1.1 },
    { sampleRate: Number.NaN },
    { sampleRate: "0" },
    { limit: 1 },
  ])
    assert.throws(
      () => parseConfig({ ...base, review: { autoMerge } }, "local"),
      ConfigError,
    );
});

test("Concierge lifetime is an integer from 60 to 720 in the private layer", () => {
  const base = { version: 1 } as const;
  for (const lifetimeMinutes of [60, 480, 720]) {
    const value = { ...base, concierge: { lifetimeMinutes } };
    const local = parseConfig(value, "local");
    const { config, sources } = mergeConfig(base, undefined, local);
    assert.deepEqual(config.concierge, { lifetimeMinutes });
    assert.equal(sources["concierge.lifetimeMinutes"], "local");
    for (const layer of ["user", "approved"] as const)
      assert.throws(() => parseConfig(value, layer), /private local.json/);
  }
  for (const lifetimeMinutes of [undefined, null, 59, 721, 60.5, "480"])
    assert.throws(
      () => parseConfig({ ...base, concierge: { lifetimeMinutes } }, "local"),
      /integer from 60 to 720/,
    );
  assert.equal(mergeConfig(base, undefined, base).config.concierge, undefined);
});

test("Concierge lifetime and tree cap layer independently", () => {
  const user = parseConfig(
    { version: 1, concierge: { baseTreesMaxBytes: 64 } },
    "user",
  );
  const local = parseConfig(
    { version: 1, concierge: { lifetimeMinutes: 60 } },
    "local",
  );
  const { config, sources } = mergeConfig(user, undefined, local);
  assert.deepEqual(config.concierge, {
    baseTreesMaxBytes: 64,
    lifetimeMinutes: 60,
  });
  assert.equal(sources["concierge.baseTreesMaxBytes"], "user");
  assert.equal(sources["concierge.lifetimeMinutes"], "local");
  assert.deepEqual(
    mergeConfig(user, undefined, {
      version: 1,
      concierge: { lifetimeMinutes: 60, baseTreesMaxBytes: 0 },
    }).config.concierge,
    { baseTreesMaxBytes: 0, lifetimeMinutes: 60 },
  );
});

test("Concierge actions are a private local.json grant only", () => {
  const base = { version: 1 } as const;
  const value = {
    ...base,
    concierge: { actions: ["answers", "recovery"] },
  };
  const local = parseConfig(value, "local");
  // The merged groups use a fixed order so equal settings compare equal.
  const { config, sources } = mergeConfig(base, undefined, local);
  assert.deepEqual(config.concierge?.actions, ["recovery", "answers"]);
  assert.equal(sources["concierge.actions"], "local");
  assert.deepEqual(
    mergeConfig(
      base,
      undefined,
      parseConfig({ ...base, concierge: { actions: [] } }, "local"),
    ).config.concierge,
    { actions: [] },
  );
  // The user layer applies to every project and the approved layer comes
  // from the repository, which an agent can write.
  for (const layer of ["user", "approved"] as const)
    assert.throws(() => parseConfig(value, layer), /private local.json/);
  assert.throws(
    () =>
      mergeConfig(
        { version: 1, concierge: { actions: ["recovery"] } },
        undefined,
        base,
      ),
    /private local.json/,
  );
  for (const actions of [
    "recovery",
    ["recovery", "recovery"],
    ["merge"],
    [1],
    ["recovery", "planning", "answers", "recovery"],
    null,
  ])
    assert.throws(
      () => parseConfig({ ...base, concierge: { actions } }, "local"),
      /distinct groups/,
    );
  assert.equal(mergeConfig(base, undefined, base).config.concierge, undefined);
});

test("workflow is private and supports v1 and v2", () => {
  const config = { version: 1, workflow: "v1" };
  assert.equal(parseConfig(config, "local").workflow, "v1");
  for (const layer of ["user", "approved"] as const)
    assert.throws(
      () => parseConfig(config, layer),
      /workflow.*Allowed only in private local\.json/,
    );
  assert.equal(
    parseConfig({ ...config, workflow: "v2" }, "local").workflow,
    "v2",
  );
  assert.throws(
    () => parseConfig({ ...config, workflow: "v3" }, "local"),
    /Expected "v1" or "v2"/,
  );
  assert.equal(
    mergeConfig({ version: 1 }, undefined, parseConfig(config, "local")).sources
      .workflow,
    "local",
  );
});

test("Checks supply the target profile when Verification is absent", () => {
  const base = { version: 1 } as const;
  const checks = parseConfig(
    {
      ...base,
      workflow: "v2",
      checks: {
        profile: "bun-glibc",
        definitions: [
          {
            name: "unit",
            argv: ["bun", "test"],
            when: ["before-pr"],
            where: "verification-vm",
            mode: "gate",
            inputs: ["package.json"],
          },
        ],
      },
    },
    "local",
  );
  const localOnly = mergeConfig(base, undefined, checks);
  assert.equal(localOnly.config.verification, undefined);
  assert.equal(targetVerificationProfile(localOnly.config), "bun-glibc");

  const approvedChecks = parseConfig(
    {
      ...base,
      checks: { ...checks.checks, profile: "bun" },
    },
    "approved",
  );
  assert.equal(
    targetVerificationProfile(mergeConfig(base, approvedChecks, base).config),
    "bun",
  );
  assert.equal(
    targetVerificationProfile(mergeConfig(base, approvedChecks, checks).config),
    "bun-glibc",
  );
  const verification = { profile: "bun", argv: ["bun", "verify"] } as const;
  for (const [local, profile, checksFile, repairKey] of [
    [checks, "bun", "local.json", "checks.profile"],
    [base, "bun-glibc", "approved.json", "verification.profile"],
  ] as const) {
    assert.throws(
      () =>
        mergeConfig(
          base,
          approvedChecks,
          parseConfig(
            { ...local, verification: { ...verification, profile } },
            "local",
          ),
          undefined,
          "/fixture/project",
        ),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.equal(
          error.message,
          `Invalid local configuration (/fixture/project/local.json): ${repairKey}. verification.profile (in /fixture/project/local.json) and checks.profile (in /fixture/project/${checksFile}) name different profiles. Use one profile for both, or remove one of them.`,
        );
        return true;
      },
    );
  }
  const equal = parseConfig(
    { ...checks, verification: { ...verification, profile: "bun-glibc" } },
    "local",
  );
  const both = mergeConfig(base, approvedChecks, equal);
  assert.equal(targetVerificationProfile(both.config), "bun-glibc");
  assert.equal(resolvedChecks(both)?.profile, "bun-glibc");
  assert.throws(
    () =>
      mergeConfig(base, approvedChecks, {
        ...checks,
        checks: parseConfig(
          {
            ...checks,
            checks: {
              ...checks.checks,
              definitions: [
                { ...checks.checks!.definitions[0], triggers: ["src/"] },
              ],
            },
          },
          "local",
        ).checks!,
      }),
    /local configuration .*checks\.definitions\. At least one verification VM gate at each point must omit triggers/,
  );
});

test("loaded Checks come from approved main and local settings, with their sources", async (t) => {
  const { repo, env } = fixture(t);
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const approvedCheck = {
    name: "unit",
    argv: ["bun", "test"],
    when: ["before-pr"],
    where: "verification-vm",
    mode: "gate",
  };
  const projectConfig = {
    version: 1,
    verification: { profile: "bun-glibc", argv: ["bun", "verify"] },
    checks: { definitions: [approvedCheck] },
  };
  assert.throws(
    () => parseConfig(projectConfig, "user"),
    /checks.*Allowed only in approved project/,
  );
  commitDeclaration(repo, JSON.stringify(projectConfig));
  await approveProject(project.name, env, {
    isTTY: true,
    write() {},
    confirm: async () => project.name,
  });
  const approved = loadConfig(env, directory);
  assert.equal(approved.sources.checks, "approved");
  assert.equal(resolvedChecks(approved)?.profile, "bun-glibc");
  assert.equal(resolvedChecks(approved)?.definitions[0]?.inputs, undefined);

  const localConfig = {
    version: 1,
    workflow: "v1",
    checks: {
      definitions: [
        {
          name: "e2e",
          where: "host",
          when: ["before-pr"],
          mode: "gate",
          hostCheck: "e2e",
        },
      ],
    },
  };
  const save = (data: object) =>
    writePrivateConfig(join(directory, "local.json"), configRoot(env), data);
  save(localConfig);
  assert.throws(
    () => loadConfig(env, directory),
    /checks\.definitions\[0\]\.hostCheck/,
  );
  save({
    ...localConfig,
    hostChecks: [
      { name: "e2e", argv: ["/bin/echo", "test"], timeoutMs: 1000, vmCount: 0 },
    ],
  });

  // Main's next declaration is ignored until the operator approves it.
  commitDeclaration(
    repo,
    JSON.stringify({
      ...projectConfig,
      checks: { definitions: [{ ...approvedCheck, name: "next" }] },
    }),
  );
  assert.match(
    driftWarning(project, approved.approved)!,
    /Added requests: checks/,
  );
  const loaded = loadConfig(env, directory);
  assert.equal(loaded.config.workflow, "v1");
  assert.equal(loaded.sources.workflow, "local");
  assert.deepEqual(loaded.sources.checks, ["approved", "local"]);
  assert.deepEqual(
    resolvedChecks(loaded)?.definitions.map(({ name, source }) => [
      name,
      source,
    ]),
    [
      ["e2e", "local"],
      ["unit", "approved"],
    ],
  );
  const approvalOutput: string[] = [];
  await approveProject(project.name, env, {
    isTTY: true,
    write: (text) => approvalOutput.push(text),
    confirm: async () => project.name,
  });
  assert.match(approvalOutput.join(""), /\+ checks/);
  assert.doesNotMatch(approvalOutput.join(""), /No changes/);
  assert.equal(resolvedChecks(loadConfig(env)), null);
});

test("v1 config layers parse Verification VM gates without grading inputs", () => {
  const gate = {
    name: "unit",
    argv: ["bun", "test"],
    when: ["before-ai-review"],
    where: "verification-vm",
    mode: "gate",
  };
  for (const layer of ["approved", "local"] as const)
    for (const definition of [gate, { ...gate, inputs: [] }])
      assert.equal(
        parseConfig(
          { version: 1, checks: { definitions: [definition] } },
          layer,
        ).checks?.definitions[0]?.name,
        gate.name,
      );
});

test("stall thresholds are positive millisecond overrides in private project settings", () => {
  const stall = { implement: 60_000, "merge-queue": 120_000 };
  const settings = { version: 1, stall };
  const local = parseConfig(settings, "local");
  const merged = mergeConfig({ version: 1 }, undefined, local);
  assert.deepEqual(merged.config.stall, stall);
  assert.equal(merged.sources.stall, "local");
  for (const layer of ["user", "approved"] as const)
    assert.throws(
      () => parseConfig(settings, layer),
      /stall.*private local.json/,
    );
  for (const value of [0, -1, 0.5, "100", Number.MAX_SAFE_INTEGER + 1])
    assert.throws(
      () => parseConfig({ version: 1, stall: { implement: value } }, "local"),
      /stall.implement/,
    );
  assert.throws(
    () => parseConfig({ version: 1, stall: { done: 1 } }, "local"),
    /stall.*unknown/,
  );
});

test("v2 recovery settings are validated and available only in private local configuration", () => {
  const recovery = {
    maxAttempts: 10,
    maxElapsedMs: 60_000,
    deadlineMs: 30_000,
  };
  const config = { version: 1, recovery };
  const local = parseConfig(config, "local");
  assert.deepEqual(local.recovery, recovery);
  const merged = mergeConfig({ version: 1 }, undefined, local);
  assert.deepEqual(merged.config.recovery, recovery);
  assert.equal(merged.sources.recovery, "local");
  for (const layer of ["user", "approved"] as const)
    assert.throws(() => parseConfig(config, layer), /recovery/);
  for (const value of [-1, 0.5, "100", Number.MAX_SAFE_INTEGER + 1])
    assert.throws(
      () =>
        parseConfig(
          {
            version: 1,
            recovery: { maxAttempts: value },
          },
          "local",
        ),
      /recovery.maxAttempts/,
    );
});

test("recovery deadline validation accepts 24 hours and rejects larger settings", () => {
  const hours24 = 24 * 60 * 60 * 1000;
  assert.equal(
    parseConfig({ version: 1, recovery: { deadlineMs: hours24 } }, "local")
      .recovery?.deadlineMs,
    hours24,
  );
  assert.throws(
    () =>
      parseConfig(
        { version: 1, recovery: { deadlineMs: hours24 + 1 } },
        "local",
      ),
    (error) =>
      error instanceof ConfigError &&
      /recovery.deadlineMs.*24 hours/.test(error.message),
  );
});

test("project recovery reads the private configuration through canonical state paths", (t) => {
  const { root, env } = fixture(t);
  const state = projectStateDirectory("sample", env);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const alias = join(root, "state-alias");
  symlinkSync(userStateDirectory(env), alias);
  const alternateState = join(alias, "projects", "sample");
  const otherState = join(root, "unrelated", "sample");
  mkdirSync(otherState, { recursive: true, mode: 0o700 });
  const file = join(projectConfigDirectory("sample", env), "local.json");
  const recovery = { maxAttempts: 2, deadlineMs: 45_000 };
  writePrivateConfig(file, configRoot(env), { version: 1, recovery });
  assert.deepEqual(readProjectRecoverySettings(alternateState, env), recovery);
  assert.equal(readProjectRecoverySettings(otherState, env), undefined);
  writeFileSync(file, "{");
  assert.throws(
    () => readProjectRecoverySettings(alternateState, env),
    (error) =>
      error instanceof ConfigError &&
      error.message.includes(file) &&
      /valid UTF-8 JSON/.test(error.message),
  );
});

test("v2 pacing settings belong to private local.json and enforce their bounds", () => {
  const pacing = {
    goalConcurrency: 8,
    projectConcurrency: 4,
    maxWaitMs: 86_400_000,
  };
  const settings = { version: 1, pacing };
  const local = parseConfig(settings, "local");
  const merged = mergeConfig({ version: 1 }, undefined, local);
  assert.deepEqual(merged.config.pacing, pacing);
  assert.equal(merged.sources.pacing, "local");
  assert.equal(parseConfig({ version: 1 }, "local").pacing, undefined);
  assert.deepEqual(parseConfig({ version: 1, pacing: {} }, "local").pacing, {});
  assert.equal(
    parseConfig({ version: 1, pacing: { maxWaitMs: 0 } }, "local").pacing
      ?.maxWaitMs,
    0,
  );
  for (const layer of ["user", "approved"] as const)
    assert.throws(
      () => parseConfig(settings, layer),
      /pacing.*private local.json/,
    );
  for (const [field, values] of [
    ["goalConcurrency", [0, 9, 1.5, -1]],
    ["projectConcurrency", [0, 9, 1.5, -1]],
    ["maxWaitMs", [-1, 0.5, 86_400_001]],
  ] as const) {
    for (const value of values)
      assert.throws(
        () => parseConfig({ version: 1, pacing: { [field]: value } }, "local"),
        new RegExp(`pacing\\.${field}`),
      );
  }
});

test("LO_CLAUDE_MODEL is validated like claude.model", () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "ab-model-env-"));
  try {
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_STATE_HOME: join(home, ".state"),
    };
    assert.equal(
      loadClaudeConfig({ ...env, LO_CLAUDE_MODEL: "claude-model.1" }).model,
      "claude-model.1",
    );
    for (const value of ["", "bad model", "Claude-Model", "<synthetic>"])
      assert.throws(
        () => loadClaudeConfig({ ...env, LO_CLAUDE_MODEL: value }),
        (error: unknown) =>
          error instanceof ConfigError &&
          error.message.includes("LO_CLAUDE_MODEL"),
      );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
