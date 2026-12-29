// Restore the functions copied from 3d5d8ca in memory. Keep the normal imports
// and the rest of each module so both runs use the same store and fixtures.
import { readFileSync } from "node:fs";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const methods = {
  "investigator-runtime": ["class InvestigatorHoldRejected", undefined],
  "executor-question": [
    "export function escalateQuestion(",
    "export function answerExecutorQuestion(",
  ],
  "v2-host-check-store": ["function hold(", undefined],
} as const;

preloadStoreHoldSource(
  "investigator-hold-reference",
  /\/local-orchestrator\/(investigator-runtime|executor-question|v2-host-check-store)\.ts$/,
  (path) => {
    const name = path.split("/").at(-1)!.slice(0, -3) as keyof typeof methods;
    const [start, end] = methods[name];
    const current = readFileSync(path, "utf8");
    const before = readFileSync(
      new URL(
        `./fixtures/investigator-holds-3d5d8ca/${name}.txt`,
        import.meta.url,
      ),
      "utf8",
    );
    const legacyPrelude =
      name === "investigator-runtime"
        ? 'import { EMPTY_RECOVERY_SNAPSHOT, sameRecoveryCause } from "./stop-reasons.ts";\n' +
          'import { v2Diagnosis } from "./investigator-store.ts";\n' +
          'import { v2RecoverySnapshot } from "./workflow-store.ts";\n' +
          'import { MAX_TASK_REPAIRS, repairActionLimits, repairableStages as retryableStages } from "../../test/fixtures/repair-limits-4ec3385e/repair-store.ts";\n' +
          'import { repairAttempts } from "./repair-store.ts";\n' +
          `const hostRetryReasons = new Set([
  "check-retry",
  "goal-note-scan-retry",
  "host-recovery-resumed",
  "recovery-resumed",
]);\n`
        : "";
    return (
      legacyPrelude +
      current.slice(0, current.indexOf(start)) +
      before +
      (end ? current.slice(current.indexOf(end)) : "")
    );
  },
);
