import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CLAUDE_CODE_INSTRUCTION_ENV,
  claudeCodeCommand,
} from "../src/claude-code.ts";
import { ClaudeCodeCoordinator } from "../src/claude-coordinator.ts";
import {
  CODEX,
  codexCoordinatorCommand,
  codexRoleCommand,
  type CodexOptions,
} from "../src/codex-exec.ts";
import { CLAUDE_ACTORS } from "../src/local-orchestrator/claude-config.ts";
import {
  CLAUDE_MANAGED_INSTRUCTION_SETTINGS,
  managedClaudeSettings,
} from "../src/local-orchestrator/claude-policy.ts";
import { conciergeCommand } from "../src/local-orchestrator/concierge.ts";

const timeoutMs = 1000;
const prompt = "Fixture task";
const model = "fixture-model";
const claudeTask = { model, prompt, maxTurns: 1, timeoutMs };
const apiKey = { mode: "api-key", credential: "host-secret" } as const;
const external = { mode: "external" } as const;
const operator = {
  mode: "operator-credential",
  variable: "FIXTURE_KEY",
  header: "x-api-key",
} as const;
const secretFile = { mode: "secret-file", variable: "FIXTURE_KEY" } as const;

function assertClaudeIsolation(script: string) {
  const envLaunch = script
    .replaceAll("\\\n", "")
    .match(/env -i [^\n]*/)?.[0]
    ?.split("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=", 1)[0];
  assert.ok(envLaunch, "missing clean environment launch");
  for (const assignment of [
    "CLAUDE_CODE_DISABLE_CLAUDE_MDS=1",
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
  ] as const) {
    assert.ok(CLAUDE_CODE_INSTRUCTION_ENV.includes(assignment));
    assert.ok(envLaunch.includes(assignment), assignment);
  }
  assert.match(script, /--setting-sources ''/);
  assert.match(script, /--disable-slash-commands/);
}

test("Claude role commands disable instruction loading in every supported auth mode", () => {
  for (const role of ["Worker", "Planner", "Reviewer"] as const) {
    for (const auth of [apiKey, operator, external, secretFile]) {
      const script = claudeCodeCommand({ ...claudeTask, role }, auth).argv[2]!;
      assertClaudeIsolation(script);
      assert.equal(script.includes(" -p --bare "), auth === apiKey);
      if (auth === secretFile) {
        assert.ok(
          script.includes(
            `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1 ${CLAUDE_CODE_INSTRUCTION_ENV.join(" ")}`,
          ),
        );
      }
    }
  }
  assertClaudeIsolation(
    claudeCodeCommand(
      { ...claudeTask, role: "Worker", secretFileProbe: true },
      secretFile,
    ).argv[2]!,
  );
});

test("Claude Coordinator and Concierge disable instruction loading", async () => {
  for (const auth of [apiKey, operator, external]) {
    const coordinator = new ClaudeCodeCoordinator({
      async run(plan, id) {
        assertClaudeIsolation(plan.command.argv[2]!);
        return {
          id,
          outcome: "ok",
          response: Buffer.from(
            '{"result":"{\\"tool\\":\\"finish\\"}","is_error":false}',
          ),
        };
      },
      sandbox: { tools: [] },
      auth,
      model,
      timeoutMs,
    });
    assert.deepEqual(await coordinator.turn({ prompt, tools: [] }, "fixture"), {
      call: { name: "finish", arguments: {} },
    });
    const script = conciergeCommand({ model }, auth).argv[2]!;
    assertClaudeIsolation(script);
    assert.match(script, /HOME=\/state\/home/);
  }
  // Secret-file grants are available to delegated actors only.
  assert.throws(
    () => conciergeCommand({ model }, secretFile),
    /Secret-file mode/,
  );
});

test("Claude managed settings disable memory and restrict the AGENTS.md plugin", () => {
  assert.deepEqual(CLAUDE_MANAGED_INSTRUCTION_SETTINGS, {
    autoMemoryEnabled: false,
    pluginConfigs: {
      "cc-plugin-agents-md@builtin": {
        options: { instructionFiles: "managed-only" },
      },
    },
  });
  for (const actor of CLAUDE_ACTORS) {
    for (const shell of [false, true]) {
      for (const mounts of [[], ["/mnt/fixture"]]) {
        for (const auth of [undefined, "secret-file"] as const) {
          const settings = managedClaudeSettings(actor, shell, mounts, auth);
          assert.equal(settings.autoMemoryEnabled, false);
          assert.deepEqual(
            settings.pluginConfigs,
            CLAUDE_MANAGED_INSTRUCTION_SETTINGS.pluginConfigs,
          );
          assert.ok(!Object.hasOwn(settings, "claudeMd"));
        }
      }
    }
  }
});

const codexOptions: CodexOptions = {
  model,
  endpoint: { kind: "host-service", port: 18080 },
};
const codexRoles = [
  { role: "Worker" },
  { role: "Planner" },
  { role: "Reviewer" },
  { role: "Reviewer", mode: "approval" },
] as const;

function assertCodexIsolation(script: string) {
  for (const flag of [
    "project_doc_max_bytes=0",
    "skills.include_instructions=false",
    "skills.bundled.enabled=false",
    "features.hooks=false",
    "features.plugins=false",
    "features.memories=false",
  ]) {
    assert.ok(script.includes(`-c '${flag}'`), flag);
  }
}

test("Codex applies instruction restrictions to each exec role and app-server", () => {
  for (const role of codexRoles) {
    const script = codexRoleCommand(
      { ...role, prompt, timeoutMs },
      codexOptions,
    ).argv[2]!;
    assertCodexIsolation(script);
    assert.match(script, /exec --ignore-user-config --ignore-rules /);
    for (const file of ["config", "managed_config", "requirements"])
      assert.ok(script.includes(`test ! -e /etc/codex/${file}.toml`), file);
  }
  const script = codexCoordinatorCommand(codexOptions, timeoutMs).argv[2]!;
  assertCodexIsolation(script);
  assert.match(script, /app-server --listen stdio:\/\//);
  assert.doesNotMatch(script, /--ignore-(user-config|rules)/);
});

for (const role of [...codexRoles, { role: "Coordinator" }] as const) {
  test(`Codex ${role.role}${"mode" in role ? " approval" : ""} starts with isolated configuration`, () => {
    using directory = mkdtempDisposableSync(
      join(tmpdir(), "ab-codex-isolation-"),
    );
    const root = directory.path;
    const home = join(root, "inherited-home");
    const codexHome = join(root, "inherited-codex-home");
    const review = join(root, "review");
    const workspace = join(root, "workspace");
    const binary = join(root, "codex");
    const capture = join(root, "capture");
    for (const dir of [home, codexHome, review, workspace]) mkdirSync(dir);
    writeFileSync(join(home, "sentinel"), "inherited");
    writeFileSync(join(codexHome, "AGENTS.md"), "CANARY-INHERITED-CODEX-HOME");
    writeFileSync(join(review, "candidate.diff"), "fixture diff");
    writeFileSync(join(review, "proposal.json"), "{}");
    writeFileSync(
      binary,
      `#!/bin/sh -e
printf '%s\\n' "$CODEX_HOME" "$HOME" "$(ls -A "$CODEX_HOME")" "$(ls -A "$HOME")" "$@" > "$CAPTURE"
while [ "$#" -gt 0 ]; do
  if [ "$1" = -o ]; then
    printf fixture > "$2"
    break
  fi
  shift
done
`,
      { mode: 0o700 },
    );
    const command =
      role.role === "Coordinator"
        ? codexCoordinatorCommand(codexOptions, timeoutMs)
        : codexRoleCommand({ ...role, prompt, timeoutMs }, codexOptions);
    // Skip guest binary checks and route sandbox paths into the fixture.
    const script = command.argv[2]!.slice(
      command.argv[2]!.indexOf("codex_home=$(mktemp -d)"),
    )
      .replaceAll("$(mktemp -d)", '$(mktemp -d "$TMPDIR/codex.XXXXXX")')
      .replaceAll(CODEX.guestPath, '"$FIXTURE_ROOT/codex"')
      .replaceAll(CODEX.reviewSchemaPath, '"$FIXTURE_ROOT/schema.json"')
      .replaceAll(
        /\/tmp\/(plan\.txt|review\.json|approval\.json)/g,
        '"$FIXTURE_ROOT/$1"',
      )
      .replaceAll(
        /\/(review|workspace)(?!\.)(\/[a-z.-]+)?/g,
        '"$FIXTURE_ROOT/$1$2"',
      );
    const result = spawnSync(
      "/bin/sh",
      ["-ec", script, ...command.argv.slice(3)],
      {
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: "/usr/bin:/bin",
          HOME: home,
          CODEX_HOME: codexHome,
          TMPDIR: root,
          FIXTURE_ROOT: root,
          CAPTURE: capture,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr || String(result.error));
    const [seenCodexHome, seenHome, codexContents, homeContents, ...argv] =
      readFileSync(capture, "utf8").split("\n");
    assert.notEqual(seenCodexHome, codexHome);
    assert.ok(seenCodexHome?.startsWith(root + "/"));
    assert.equal(codexContents, "");
    if (role.role === "Worker") {
      assert.equal(seenHome, home);
      assert.equal(homeContents, "sentinel");
    } else {
      assert.notEqual(seenHome, home);
      assert.ok(seenHome?.startsWith(root + "/"));
      assert.equal(homeContents, "");
    }
    assert.equal(argv[0], role.role === "Coordinator" ? "app-server" : "exec");
  });
}
