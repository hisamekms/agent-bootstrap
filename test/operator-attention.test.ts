import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { codexFailureActions } from "../src/codex-exec.ts";
import { INSTRUCTION_LAYER_CODES } from "../src/instruction-layers.ts";
import {
  CLAUDE_FAILURE_CODES,
  RETIRED_CLAUDE_FAILURE_CODES,
} from "../src/local-orchestrator/claude-config.ts";
import {
  failureGuide,
  failureGuides,
  holdReason,
} from "../src/local-orchestrator/operator-attention.ts";
import { classifyStop } from "../src/local-orchestrator/stop-reasons.ts";

test("D19 maps every guided failure and explicit workflow hold", () => {
  const codes = new Set(failureGuides.keys());
  for (const name of [
    "conductor-runtime",
    "conductor",
    "store",
    "workflow-store",
  ]) {
    const source = readFileSync(
      new URL(`../src/local-orchestrator/${name}.ts`, import.meta.url),
      "utf8",
    );
    // Include literal arms of conditional hold expressions.
    for (const [, expression = ""] of source.matchAll(
      /(?:\bhold(?:Reason)?:|\bactorFailed\()\s*([^,\n)]+)/g,
    )) {
      for (const [, code] of expression.matchAll(
        /(?:^|[?:]\s*)["']([a-z0-9-]+)["'](?=\s*(?:$|[}:]))/g,
      )) {
        if (code) codes.add(code);
      }
    }
  }
  assert.deepEqual(
    [...codes].filter(
      (code) => classifyStop({ code }, 100).code === "unknown-stop",
    ),
    [],
  );
});

test("Workplace distinguishes a recovery deadline from the original hold", () => {
  const expired = failureGuide("recovery-deadline-passed");
  assert.equal(expired.fix, "investigate");
  assert.match(expired.summary, /期限を過ぎた/);
  assert.equal(failureGuide("rate-limit"), failureGuide("rate-limited"));
});

test("every known Task failure has a guide", () => {
  const tasks = readFileSync(
    new URL("../src/local-orchestrator/tasks.ts", import.meta.url),
    "utf8",
  );
  const exportSource = readFileSync(
    new URL("../src/local-orchestrator/export.ts", import.meta.url),
    "utf8",
  );
  const exportedCodes = exportSource.match(
    /const failureCodes = \[([\s\S]+?)\];/,
  );
  assert.ok(exportedCodes);
  // Export also records retirements, lookup and validation errors, and gate outcomes.
  // These entries do not describe actionable Task failures.
  const nonFailures = new Set([
    "withdrawn",
    "superseded",
    "closed",
    "not-found",
    "invalid-object",
    "unsafe-repository",
    "evidence",
    "verification",
    "candidate-failed",
    "goal-inactive",
    "integration-in-progress",
    "invalid-context-path",
    "no-approval",
    "policy-loosening",
    "stale-digest",
    "approval-forbidden",
  ]);
  const known = new Set([
    ...CLAUDE_FAILURE_CODES,
    ...RETIRED_CLAUDE_FAILURE_CODES,
    ...INSTRUCTION_LAYER_CODES,
    ...Object.keys(codexFailureActions),
    ...Array.from(
      exportedCodes[1]!.matchAll(/"([\w-]+)"/g),
      (match) => match[1]!,
    ).filter((code) => !nonFailures.has(code)),
    ...Array.from(
      tasks.matchAll(/new TaskError\(\s*["']([\w-]+)["']/g),
      (match) => match[1]!,
    ),
    "env-update-disabled",
    "env-update-out-of-scope",
    "env-missing",
    "env-fetch-failed",
    "env-lock-mismatch",
    "env-build-failed",
    "env-output-collision",
    "prompt-too-large",
    "needs-scope",
    "no-changes",
    "directory-path",
    "actor-unavailable",
    "review-concern",
    "revision-limit",
    "verification-failed",
    "invalid-commit-subject",
    "integration-rejected",
    "path-violation",
    "actor-failed",
    "host-error",
    "session-ended",
    "session-state-invalid",
    "session-state-too-large",
    "interrupted",
    "verification-infrastructure",
    "candidate-mismatch",
    "verification-selection-changed",
    "contract-violation",
    "timed-out",
    "budget-exceeded",
    "base-unavailable",
    "goal-waiting",
    "toolchain-profile",
    "worker-path-rules-too-large",
    "secret-test-required",
    "goal-base-mismatch",
    "human-review-required",
    "human-review-diff-unavailable",
    "goal-dependency-invalid",
    "task-constraints",
  ]);
  assert.deepEqual(
    [...known].filter((code) => !failureGuides.has(code)),
    [],
  );
});

test("failure guides provide actionable Workplace labels and instructions", () => {
  assert.equal(
    failureGuide("repeated-scope-request").summary,
    "同じ範囲の依頼が続いたので止めました",
  );
  for (const [code, guide] of failureGuides) {
    for (const field of ["label", "summary", "why", "outcome"] as const)
      assert.ok(guide[field].trim(), `${code}: ${field}`);
    assert.ok(Array.from(guide.action).length <= 7, code);
    if (guide.fix === "host-setup") assert.ok(guide.steps?.trim(), code);
    if (guide.fix === "change-task" || guide.fix === "host-setup")
      assert.notEqual(guide.action, "やり直す", code);
  }
  for (const code of ["rate-limited", "base-unavailable"])
    assert.ok((failureGuide(code).waitMinutes ?? 0) > 0, code);
});

test("unknown failures direct the operator to Task details", () => {
  assert.equal(failureGuide("unknown-fixture-code").fix, "investigate");
  assert.equal(failureGuide("env-update-out-of-scope").fix, "change-task");
});

test("Executor session failures use their guides for the hold label", () => {
  for (const [code, cause] of [
    ["session-state-invalid", /無効/],
    ["session-state-too-large", /サイズの上限/],
  ] as const) {
    const guide = failureGuide(code);
    assert.equal(guide.fix, "investigate");
    assert.match(guide.why, cause);
    assert.equal(holdReason(code, "理由不明"), guide.summary);
  }
});
