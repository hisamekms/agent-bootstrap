import assert from "node:assert/strict";
import { test } from "node:test";
import { repairClasses } from "../src/local-orchestrator/investigator.ts";
import {
  hostRepairCause,
  humanRepairPrerequisite,
} from "../src/local-orchestrator/repair-store.ts";

test("repair causes and prerequisites match declared mappings", () => {
  const rows: readonly [string, string | undefined][] = [
    ["stalled", "stalled"],
    ["environment", "environment"],
    ["check-command-not-found", "environment"],
    ["env-build-failed", "environment"],
    ["env-fetch-failed", "environment"],
    ["env-missing", "environment"],
    ["flaky", "flaky"],
    ["infrastructure", "infrastructure"],
    ["actor-unavailable", "infrastructure"],
    ["attempt-open-failed", "infrastructure"],
    ["base-import-failed", "infrastructure"],
    ["host-error", "infrastructure"],
    ["mount-busy", "infrastructure"],
    ["timed-out", "infrastructure"],
    ["verification-infrastructure", "infrastructure"],
  ];
  for (const [input, expected] of rows)
    assert.equal(hostRepairCause(input), expected, input);
  for (const cause of repairClasses)
    assert.equal(hostRepairCause(cause), cause, cause);
  for (const input of [
    "unknown",
    "",
    null,
    undefined,
    "STALLED",
    " stalled",
    "stalled ",
    "stalled\n",
    "Stalled",
    "None",
    "AuthRequired",
    "ab-code",
  ] as const) {
    assert.equal(
      hostRepairCause(input as string | null),
      undefined,
      String(input),
    );
  }
  const prerequisiteRows: readonly [string, string | undefined][] = [
    ["auth-required", "auth-required"],
    ["authentication-failed", "auth-required"],
    ["codex-auth", "auth-required"],
    ["siwc-missing", "auth-required"],
    ["siwc-rejected", "auth-required"],
    ["usage-limit", "usage-limit"],
    ["rate-limited", "usage-limit"],
  ];
  for (const [input, expected] of prerequisiteRows)
    assert.equal(humanRepairPrerequisite(input), expected, input);
  for (const input of [
    "unknown",
    "",
    null,
    undefined,
    "AUTH-REQUIRED",
    " auth-required",
    "auth-required ",
    "auth-required\n",
    "Stalled",
    "None",
    "AuthRequired",
  ] as const) {
    assert.equal(
      humanRepairPrerequisite(input as string),
      undefined,
      String(input),
    );
  }
});
