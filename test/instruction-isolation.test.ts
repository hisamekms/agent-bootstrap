import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  CLAUDE_CODE,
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
import {
  CODEX_INSTRUCTION_LAYERS_FILE,
  CODEX_INSTRUCTION_LITERAL_MAX_BYTES,
  CODEX_INSTRUCTION_PREFIX,
  INSTRUCTION_LAYERS_FILE,
  codexInstructionLiteral,
  INSTRUCTION_LAYERS_MAX_BYTES,
} from "../src/instruction-layers.ts";
import { CLAUDE_ACTORS } from "../src/local-orchestrator/claude-config.ts";
import {
  CLAUDE_MANAGED_INSTRUCTION_SETTINGS,
  managedClaudeSettings,
} from "../src/local-orchestrator/claude-policy.ts";
import { conciergeCommand } from "../src/local-orchestrator/concierge.ts";

declare const Bun: { TOML: { parse(value: string): unknown } };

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
const layers = "Host layer fixture: $(exit 8) `exit 9` $1\nEnd layer\n";
const codexLayers =
  layers + '"\\\r\t\x7f\x03本文\n<<<agent-bootstrap layer 3 end lookalike>>>';
const note = "Review note fixture";
const operatorNote = "Operator note fixture";

function assertInvalidLayers(
  layersPath: string,
  capture: string,
  run: () => ReturnType<typeof spawnSync>,
  maxBytes = INSTRUCTION_LAYERS_MAX_BYTES,
) {
  rmSync(layersPath);
  rmSync(capture);
  for (const invalid of [
    () => symlinkSync(join(dirname(layersPath), "missing"), layersPath),
    () => symlinkSync(join(dirname(layersPath), "candidate.diff"), layersPath),
    () => mkdirSync(layersPath),
    () => writeFileSync(layersPath, '"' + "x".repeat(maxBytes - 1) + '"'),
  ]) {
    invalid();
    const result = run();
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, String(result.stderr));
    assert.throws(() => readFileSync(capture), { code: "ENOENT" });
    rmSync(layersPath, { recursive: true });
  }
}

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
      assert.doesNotMatch(
        script,
        /memory_search|memory_get|memory_put|memory_delete|memory DATA|state\.db|lo-mcp\.json/,
      );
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
  // The secret-file Concierge needs its dedicated configuration mount.
  assert.throws(
    () => conciergeCommand({ model }, secretFile),
    /dedicated configuration mount/,
  );
  const secretScript = conciergeCommand(
    { model },
    secretFile,
    undefined,
    undefined,
    "/mnt/concierge",
  ).argv[2]!;
  assertClaudeIsolation(secretScript);
  assert.doesNotMatch(secretScript, /\/state/);
  assert.match(secretScript, /--tools Bash,Read,Grep,Glob/);
  assert.match(secretScript, /--permission-mode default/);
});

test("Claude sends layers in the system prompt and points Workers to revision notes", () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "ab-claude-layers-"));
  const root = directory.path;
  const review = join(root, "review");
  const reviewNotes = join(root, "review-notes");
  const workspace = join(root, "workspace");
  const capture = join(root, "capture");
  const layersPath = join(review, INSTRUCTION_LAYERS_FILE);
  mkdirSync(review);
  mkdirSync(workspace);
  writeFileSync(join(review, "candidate.diff"), "fixture diff");
  writeFileSync(join(review, "control.json"), "fixture control");
  writeFileSync(join(review, "review-notes.txt"), note, { mode: 0o600 });
  writeFileSync(join(review, "operator-instruction.txt"), operatorNote);
  writeFileSync(layersPath, layers);
  writeFileSync(
    join(root, "claude"),
    `#!/bin/sh -e
system_prompt=
additional_directory=
for arg do
  if [ "${"$"}{last:-}" = --append-system-prompt ]; then system_prompt=$arg; fi
  if [ "${"$"}{last:-}" = --add-dir ]; then additional_directory=$arg; fi
  last=$arg
done
printf '%s' "$system_prompt" > "${capture}.system"
printf '%s' "$additional_directory" > "${capture}.directory"
printf '%s' "$last" > "${capture}"
printf '%s' '{"result":"fixture","is_error":false}'
`,
    { mode: 0o700 },
  );
  const runClaude = (
    command: ReturnType<typeof claudeCodeCommand>,
    restricted = false,
  ) => {
    const script = command.argv[2]!;
    // Keep the prompt and CLI invocation, substituting guest setup and
    // credential delivery so the harness can run without the VM or secrets.
    let body = script.slice(script.indexOf("    cd /"));
    const launcherIndex = body.indexOf("CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1");
    if (launcherIndex >= 0)
      body =
        body.slice(0, launcherIndex) +
        body.slice(body.indexOf(`${CLAUDE_CODE.guestPath} -p`));
    body = body
      .replaceAll(/\/tmp\/(claude(?:-out\.json|-err)?)/g, '"$FIXTURE_ROOT/$1"')
      .replaceAll(
        /\/(review-notes|review|workspace)(?!\.)(\/[a-z.-]+)?/g,
        '"$FIXTURE_ROOT/$1$2"',
      );
    return spawnSync(
      "/bin/sh",
      [
        "-ec",
        `claude_home="$FIXTURE_ROOT"
claude_config="$FIXTURE_ROOT"
claude_tmp="$FIXTURE_ROOT"
${body}`,
        ...command.argv.slice(3),
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: "/usr/bin:/bin",
          FIXTURE_ROOT: root,
          ...(restricted && { LO_MOUNT_RESTRICTED: "1" }),
        },
      },
    );
  };
  for (const role of ["Worker", "Planner", "Reviewer"] as const) {
    for (const auth of [apiKey, operator, external, secretFile]) {
      const result = runClaude(
        claudeCodeCommand({ ...claudeTask, role }, auth),
        auth === secretFile || auth === external,
      );
      assert.equal(result.status, 0, result.stderr || String(result.error));
      const seen = readFileSync(capture, "utf8");
      assert.ok(seen.startsWith(prompt), `${role} ${auth.mode}`);
      assert.ok(!seen.includes(layers));
      assert.equal(readFileSync(capture + ".system", "utf8"), layers);
      assert.ok(!seen.includes(note));
      if (role === "Worker") {
        assert.ok(seen.indexOf(operatorNote) > seen.indexOf(prompt));
        assert.ok(seen.includes("Revision feedback for this attempt is in "));
        assert.equal(readFileSync(capture + ".directory", "utf8"), reviewNotes);
        const copy = join(reviewNotes, "review-notes.txt");
        assert.equal(readFileSync(copy, "utf8"), note);
        assert.equal(statSync(reviewNotes).mode & 0o777, 0o755);
        assert.equal(statSync(copy).mode & 0o777, 0o444);
        assert.equal(
          statSync(join(review, "review-notes.txt")).mode & 0o777,
          0o600,
        );
        rmSync(reviewNotes, { recursive: true });
      }
    }
  }
  const coordinator = claudeCodeCommand(
    { ...claudeTask, role: "Coordinator" },
    external,
  );
  assert.equal(runClaude(coordinator).status, 0);
  assert.equal(readFileSync(capture, "utf8"), "fixture control");
  assert.equal(readFileSync(capture + ".system", "utf8"), "");
  const probe = claudeCodeCommand(
    { ...claudeTask, role: "Worker", secretFileProbe: true },
    secretFile,
  );
  assert.doesNotMatch(probe.argv[2]!, /instruction-layers\.txt/);
  const worker = claudeCodeCommand({ ...claudeTask, role: "Worker" }, external);
  assertInvalidLayers(layersPath, capture, () => runClaude(worker));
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
          assert.equal(
            settings.permissions.allow.includes(
              "Read(//review-notes/review-notes.txt)",
            ),
            actor === "Executor",
          );
          assert.equal(settings.autoMemoryEnabled, false);
          assert.deepEqual(
            settings.pluginConfigs,
            CLAUDE_MANAGED_INSTRUCTION_SETTINGS.pluginConfigs,
          );
          assert.ok(!Object.hasOwn(settings, "claudeMd"));
          if (actor !== "Concierge")
            assert.deepEqual(settings.allowedMcpServers, []);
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
    assert.doesNotMatch(
      script,
      /memory_search|memory_get|memory_put|memory_delete|memory DATA|state\.db|lo-mcp\.json/,
    );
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
    const layersPath = join(review, CODEX_INSTRUCTION_LAYERS_FILE);
    for (const dir of [home, codexHome, review, workspace]) mkdirSync(dir);
    writeFileSync(join(home, "sentinel"), "inherited");
    writeFileSync(join(codexHome, "AGENTS.md"), "CANARY-INHERITED-CODEX-HOME");
    writeFileSync(join(review, "candidate.diff"), "fixture diff");
    writeFileSync(join(review, "proposal.json"), "{}");
    writeFileSync(join(review, "operator-instruction.txt"), operatorNote);
    writeFileSync(join(review, INSTRUCTION_LAYERS_FILE), codexLayers);
    writeFileSync(layersPath, codexInstructionLiteral(codexLayers));
    writeFileSync(
      binary,
      `#!/bin/sh -e
printf '%s\\000' "$CODEX_HOME" "$HOME" "$(ls -A "$CODEX_HOME")" "$(ls -A "$HOME")" "$@" > "$CAPTURE"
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
    const run = () =>
      spawnSync("/bin/sh", ["-ec", script, ...command.argv.slice(3)], {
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
      });
    const result = run();
    assert.equal(result.status, 0, result.stderr || String(result.error));
    const [seenCodexHome, seenHome, codexContents, homeContents, ...argv] =
      readFileSync(capture, "utf8").split("\0");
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
    const seen = argv.join("\n");
    if (role.role === "Coordinator") {
      assert.doesNotMatch(seen, /Host layer fixture/);
      return;
    }
    const override = argv.find((arg) =>
      arg.startsWith(CODEX_INSTRUCTION_PREFIX),
    );
    assert.ok(override);
    assert.equal(argv[argv.indexOf(override) - 1], "-c");
    assert.deepEqual(Bun.TOML.parse(override), {
      developer_instructions: codexLayers,
    });
    assert.ok(argv.at(-2)?.includes(prompt));
    assert.ok(!argv.at(-2)?.includes(layers));
    if (role.role === "Reviewer") {
      const nonce =
        /--- BEGIN candidate\.diff ([0-9a-f]{24}) ---\nfixture diff/.exec(
          seen,
        )?.[1];
      assert.ok(nonce);
      assert.ok(seen.includes(`--- END candidate.diff ${nonce} ---`));
      assert.ok(
        seen.includes(
          `--- BEGIN operator-instruction.txt ${nonce} ---\n${operatorNote}\n--- END operator-instruction.txt ${nonce} ---`,
        ),
      );
      assert.ok(seen.indexOf(prompt) < seen.indexOf(nonce));
    }
    if ("mode" in role) {
      writeFileSync(
        layersPath,
        codexInstructionLiteral("L".repeat(INSTRUCTION_LAYERS_MAX_BYTES)),
      );
      const diffPath = join(review, "candidate.diff");
      const evidenceBytes = 65536 - Buffer.byteLength(operatorNote) - 2;
      const evidence =
        "界".repeat(Math.floor(evidenceBytes / 3)) +
        "d".repeat(evidenceBytes % 3);
      writeFileSync(diffPath, evidence);
      const max = run();
      assert.equal(max.status, 0, max.stderr || String(max.error));
      assert.equal(max.stdout, "fixture");
      writeFileSync(diffPath, evidence + "d");
      const oversized = run();
      assert.equal(oversized.status, 0, oversized.stderr);
      assert.equal(oversized.stdout, "oversized");
    }
    assertInvalidLayers(
      layersPath,
      capture,
      run,
      CODEX_INSTRUCTION_LITERAL_MAX_BYTES,
    );
    assert.equal(run().status, 1, "raw layers require the Codex literal");
    writeFileSync(layersPath, "'not a TOML basic string'");
    assert.equal(run().status, 1);
  });
}
