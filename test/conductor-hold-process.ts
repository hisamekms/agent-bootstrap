import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

export const snapshotPrefix = "CONDUCTOR_HOLD ";
export const recoveryHoldCases = "./test/conductor-hold-rejection-cases.ts";

// The scheduler filters these snapshots out. Expose just the two operations
// in the child process to exercise their own transactions with saved holds.
export function exposeRecoveryHoldMethods(source: string) {
  const declaration = "export class Conductor {";
  assert.ok(source.includes(declaration));
  return source.replace(
    declaration,
    `${declaration}
    get recoveryHoldTestMethods() {
      return {
        holdExpiredRecovery: this.#holdExpiredRecovery.bind(this),
        scheduleRecovery: this.#scheduleRecovery.bind(this),
        stopRejectedTask: this.#stopRejectedTask.bind(this),
      };
    }
  `,
  );
}

export function runConductorHoldTests({
  file = "test/conductor-runtime.test.ts",
  pattern = "conductor hold parity",
  preload,
  snapshots = false,
  mutation,
}: {
  file?: string | undefined;
  pattern?: string;
  preload?: string;
  snapshots?: boolean;
  mutation?: number;
} = {}) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(preload ? ["--preload", preload] : []),
      "--test-name-pattern",
      pattern,
      file,
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: {
        ...process.env,
        AB_CONDUCTOR_HOLD_SNAPSHOTS: snapshots ? "1" : undefined,
        AB_CONDUCTOR_HOLD_MUTATION: mutation?.toString(),
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  if (result.error) throw result.error;
  const lines = result.stdout.split("\n");
  return {
    status: result.status,
    snapshots: lines.filter((line) => line.startsWith(snapshotPrefix)),
    output:
      lines.filter((line) => !line.startsWith(snapshotPrefix)).join("\n") +
      result.stderr,
  };
}
