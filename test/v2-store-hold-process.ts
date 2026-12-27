import { spawnSync } from "node:child_process";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";

const v2StoreHoldTimeoutMs = mutationHarnessTimeoutMs;

declare const Bun: {
  plugin(options: {
    name: string;
    setup(build: {
      onLoad(
        options: { filter: RegExp },
        load: (args: { path: string }) => { contents: string; loader: "ts" },
      ): void;
    }): void;
  }): void;
};

export function preloadStoreHoldSource(
  name: string,
  filter: RegExp,
  read: (path: string) => string,
) {
  Bun.plugin({
    name,
    setup(build) {
      build.onLoad({ filter }, ({ path }) => ({
        contents: read(path),
        loader: "ts",
      }));
    },
  });
}

export const snapshotPrefix = "STORE_HOLD_SNAPSHOT ";

export function runStoreHoldTests(
  selection?: string,
  compare = false,
  label = selection === undefined
    ? "v2-store-hold baseline"
    : `v2-store-hold mutation ${selection}`,
) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(selection === undefined
        ? []
        : [
            "--preload",
            selection === "reference"
              ? "./test/v2-store-hold-reference.ts"
              : "./test/v2-store-hold-mutations.ts",
          ]),
      "test/local-orchestrator-v2-store-holds.test.ts",
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: {
        ...process.env,
        AB_STORE_HOLDS_PRELOAD: selection,
        AB_STORE_HOLDS_COMPARE: compare ? "1" : undefined,
      },
      encoding: "utf8",
      timeout: v2StoreHoldTimeoutMs,
      killSignal: "SIGKILL",
    },
  );
  throwIfMutationHarnessTimedOut(result, label, v2StoreHoldTimeoutMs);
  throwIfMutationTestTimedOut(result, label);
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout,
    output:
      result.stdout
        .split("\n")
        .filter((line) => !line.startsWith(snapshotPrefix))
        .join("\n") + result.stderr,
  };
}
