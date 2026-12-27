import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  mutationTestTimeout,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";

const output = (stdout: string) =>
  ({ stdout, stderr: "" }) as SpawnSyncReturns<string>;

test("detects Bun's standard test timeout output", () => {
  assert.equal(
    mutationTestTimeout(
      output(
        "(fail) expires [50.01ms]\n      ^ this test timed out after 50ms.",
      ),
    ),
    "expires",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        "error: test timed out after 50ms\ncode: 'ERR_TEST_FAILURE'\n(fail) expires [50.01ms]",
      ),
    ),
    "expires",
  );
});

test(
  "detects node:test and bun:test timeouts through the harness Bun uses",
  { timeout: 45_000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "mutation-timeout-"));
    try {
      const runTimeout = async (name: string, source: string) => {
        const testFile = join(directory, `${name}.test.ts`);
        await writeFile(testFile, source);
        const result = spawnSync(process.execPath, ["test", testFile], {
          encoding: "utf8",
          timeout: 15_000,
        });
        assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
        assert.equal(
          mutationTestTimeout(result),
          "expires",
          `${result.stdout}\n${result.stderr}`,
        );
        assert.throws(() =>
          throwIfMutationTestTimedOut(result, `${name} experiment`),
        );
        const lines = `${result.stdout}\n${result.stderr}`
          .split("\n")
          .filter((line) =>
            /timed out after|ERR_TEST_FAILURE|^\(fail\)/.test(line),
          );
        console.log(`${name} timeout output:\n${lines.join("\n")}`);
      };
      await runTimeout(
        "node-test",
        'import { test } from "node:test"; test("expires", { timeout: 50 }, () => new Promise(() => {}));\n',
      );
      await runTimeout(
        "bun-test",
        'import { test } from "bun:test"; test("expires", () => new Promise(() => {}), 50);\n',
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test("does not mistake assertion text or test names for a timeout", () => {
  const ordinaryFailure = output(
    "(fail) timed out after is just a phrase\nAssertionError: source excerpt says timed out after 50ms\n  expected: 'timed out after'",
  );
  assert.equal(mutationTestTimeout(ordinaryFailure), undefined);
  assert.doesNotThrow(() =>
    throwIfMutationTestTimedOut(ordinaryFailure, "ordinary failure"),
  );
});
