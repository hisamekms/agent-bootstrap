import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";

const root = resolve(import.meta.dirname, "..");

function projectFixture(t: TestContext, declarations: string) {
  const project = mkdtempSync(join(tmpdir(), "ab-domaintrail-test-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, "scripts"));
  mkdirSync(join(project, "model/workflow"), { recursive: true });
  for (const file of ["domaintrail.jsonc", "scripts/domaintrail.ts"])
    cpSync(join(root, file), join(project, file));
  symlinkSync(join(root, "node_modules"), join(project, "node_modules"), "dir");
  const model = join(project, "model/workflow/stop-reasons.dt");
  writeFileSync(
    model,
    `context Workflow {
    enum StopKind { BoundaryViolation }
    ${declarations}
    function defaultStopKind(): StopKind { StopKind.BoundaryViolation }
  }\n`,
  );
  return { project, model };
}

function runGenerator(
  project: string,
  command: "generate" | "check-generated",
) {
  const result = spawnSync("node", ["scripts/domaintrail.ts", command], {
    cwd: project,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  return result;
}

const boundaryEnum = "enum BoundaryViolationStopCode { AuditWriteFailed }";

test("check-generated reports drift after a stop code changes", (t) => {
  const { project, model } = projectFixture(t, boundaryEnum);
  const generated = runGenerator(project, "generate");
  assert.equal(generated.status, 0, generated.stderr);
  const output = join(project, "src/generated/domain/stop-codes.ts");
  const original = readFileSync(output, "utf8");
  const source = readFileSync(model, "utf8");
  writeFileSync(model, source.replace("AuditWriteFailed", "AuditMissing"));

  const checked = runGenerator(project, "check-generated");
  assert.equal(checked.status, 1, checked.stderr);
  assert.match(
    checked.stderr,
    /GENERATED_DRIFT src\/generated\/domain\/stop-codes\.ts/,
  );
  assert.equal(readFileSync(output, "utf8"), original);
});

for (const [declarations, mismatch] of [
  [
    `${boundaryEnum}\nenum UnclassifiedStopCode { UnclassifiedFailure }`,
    "missing: none; extra: UnclassifiedStopCode",
  ],
  ["", "missing: BoundaryViolationStopCode; extra: none"],
  [
    "enum UnclassifiedStopCode { UnclassifiedFailure }",
    "missing: BoundaryViolationStopCode; extra: UnclassifiedStopCode",
  ],
] as const) {
  test(`generation rejects stop code enum mismatch (${mismatch})`, (t) => {
    const { project } = projectFixture(t, declarations);
    const result = runGenerator(project, "generate");
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.stderr.includes(`StopKind (${mismatch})`), result.stderr);
    assert.equal(existsSync(join(project, "src/generated/domain")), false);
  });
}
