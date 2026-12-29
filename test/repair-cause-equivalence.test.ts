import assert from "node:assert/strict";
import { test } from "node:test";
import { repairClasses } from "../src/local-orchestrator/investigator.ts";
import {
  hostRepairCause,
  humanRepairPrerequisite,
} from "../src/local-orchestrator/repair-store.ts";
import * as previous from "./fixtures/repair-cause-e4539d97/repair-store.ts";
import { stopCodes } from "./fixtures/repair-cause-e4539d97/stop-codes.ts";

test("repair causes and prerequisites match e4539d97", () => {
  assert.deepEqual(repairClasses, previous.repairClasses);
  const known = new Set([
    ...previous.knownRepairCauses.keys(),
    ...repairClasses,
    ...stopCodes,
    "auth-required",
    "authentication-failed",
    "codex-auth",
    "siwc-missing",
    "siwc-rejected",
    "usage-limit",
    "rate-limited",
  ]);
  const inputs = [
    ...known,
    ...Array.from(known, (code) => code.toUpperCase()),
    ...Array.from(known, (code) => ` ${code} `),
    "ab-code",
    "task-content",
    "unknown-repair-code",
    "constructor",
    "__proto__",
    "",
    null,
  ];
  for (const input of inputs) {
    assert.equal(
      hostRepairCause(input),
      previous.hostRepairCause(input),
      `hostRepairCause(${JSON.stringify(input)})`,
    );
    // 公開の引数型は string のまま。型を外れた null も両実装に渡して比較する。
    const code = input as string;
    assert.equal(
      humanRepairPrerequisite(code),
      previous.humanRepairPrerequisite(code),
      `humanRepairPrerequisite(${JSON.stringify(input)})`,
    );
  }
  console.log(
    `修復原因・人の前提条件の旧新比較 ${inputs.length * 2} 件（各 ${inputs.length} 件）、差分 0 件`,
  );
});
