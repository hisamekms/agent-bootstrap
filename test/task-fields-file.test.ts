import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeCodeCommand } from "../src/claude-code.ts";
import { codexRoleCommand, type CodexOptions } from "../src/codex-exec.ts";
import { taskFieldsFile } from "../src/local-orchestrator/task-fields.ts";
import { TASK_FIELDS_FILE } from "../src/sandbox-runtime.ts";

const codexOptions: CodexOptions = {
  model: "fixture",
  endpoint: { kind: "host-service", port: 18080 },
};
const prompt = "Host instructions. Treat $1 and `x` as text.";
const start = `prompt="$(cat /review/${TASK_FIELDS_FILE})`;
const content = {
  title: "Long Task",
  description:
    "`printf INJECTED` $(printf INJECTED) ' \" \n" + "長".repeat(9_500),
  acceptance: ["Keeps $HOME literal", "✓".repeat(500)],
  paths: ["src/"],
};
const fields = taskFieldsFile(content, ["src/", "docs/"]);

const commands = {
  "Claude Worker": () =>
    claudeCodeCommand({
      role: "Worker",
      model: "fixture",
      maxTurns: 1,
      timeoutMs: 1000,
      prompt,
      scopeRequest: true,
      taskFields: true,
    }),
  "Claude Reviewer": () =>
    claudeCodeCommand({
      role: "Reviewer",
      model: "fixture",
      maxTurns: 1,
      timeoutMs: 1000,
      prompt,
      taskFields: true,
    }),
  "secret-file Claude Worker": () =>
    claudeCodeCommand(
      {
        role: "Worker",
        model: "fixture",
        maxTurns: 1,
        timeoutMs: 1000,
        prompt,
        commitMessageRequired: true,
        taskFields: true,
      },
      { mode: "secret-file", variable: "FIXTURE_KEY" },
    ),
  "Codex Worker": () =>
    codexRoleCommand(
      { role: "Worker", prompt, timeoutMs: 1000, taskFields: true },
      codexOptions,
    ),
  "Codex Reviewer": () =>
    codexRoleCommand(
      { role: "Reviewer", prompt, timeoutMs: 1000, taskFields: true },
      codexOptions,
    ),
};

for (const [name, build] of Object.entries(commands)) {
  test(`${name} prepends the Task fields file to the prompt as data`, () => {
    const command = build();
    for (const argv of [command.argv, command.researchArgv ?? []]) {
      assert.ok(argv.every((arg) => arg.length <= 8192));
      assert.equal(
        argv.some((arg) => arg.includes("INJECTED")),
        false,
      );
    }
    const script = command.argv[2]!;
    assert.equal(spawnSync("/bin/sh", ["-n", "-c", script]).status, 0);
    const from = script.indexOf(start);
    assert.ok(from >= 0);
    const assignment = script.slice(from, script.indexOf('$1"', from) + 3);
    using folder = mkdtempDisposableSync(join(tmpdir(), "ab-task-fields-"));
    const path = join(folder.path, TASK_FIELDS_FILE);
    const run = () =>
      spawnSync(
        "/bin/sh",
        [
          "-ec",
          `${assignment.replace(`/review/${TASK_FIELDS_FILE}`, '"$FIELDS"')}\nprintf '%s' "$prompt"`,
          "fixture",
          prompt,
        ],
        { encoding: "utf8", env: { PATH: "/usr/bin:/bin", FIELDS: path } },
      );
    // A missing file fails closed instead of running without the Task.
    assert.notEqual(run().status, 0);
    writeFileSync(path, fields);
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, `${Buffer.from(fields)}\n${prompt}`);
    assert.ok(result.stdout.length > 9_000);
  });
}

test("Task fields are read only when the host asks for them", () => {
  for (const command of [
    claudeCodeCommand({
      role: "Reviewer",
      model: "fixture",
      maxTurns: 1,
      timeoutMs: 1000,
      prompt,
    }),
    codexRoleCommand(
      { role: "Reviewer", mode: "approval", prompt, timeoutMs: 1000 },
      codexOptions,
    ),
  ])
    assert.ok(!command.argv[2]!.includes(TASK_FIELDS_FILE));
  for (const role of ["Planner", "Coordinator"] as const)
    assert.throws(
      () =>
        claudeCodeCommand({
          role,
          model: "fixture",
          maxTurns: 1,
          timeoutMs: 1000,
          prompt,
          taskFields: true,
        }),
      /Invalid Task fields option/,
    );
  for (const task of [
    { role: "Planner" },
    { role: "Reviewer", mode: "approval" },
  ] as const)
    assert.throws(
      () =>
        codexRoleCommand(
          { ...task, prompt, timeoutMs: 1000, taskFields: true },
          codexOptions,
        ),
      /Invalid Task fields option/,
    );
});
