import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import {
  mutationTestTimeout,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";

const output = (stdout: string) =>
  ({ stdout, stderr: "" }) as SpawnSyncReturns<string>;
const bunTest = (
  createRequire(import.meta.url)("bun:test") as {
    test: (name: string, fn: () => Promise<void>, timeout: number) => void;
  }
).test;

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
      output("(fail)  [50.01ms]\n      ^ this test timed out after 50ms."),
    ),
    "(unnamed)",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        "(fail) expires [5000.01ms]\n     ^ this test timed out after 5000ms, before its done callback was called. If a done callback was not intended, remove the last parameter from the test callback function",
      ),
    ),
    "expires",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        "(fail) expires [50.01ms]\n  ^ a beforeEach/afterEach hook timed out for this test.",
      ),
    ),
    "expires",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        "(fail) expires [5000.01ms]\n  ^ a beforeEach/afterEach hook timed out before its done callback was called. If a done callback was not intended, remove the last parameter from the hook callback function",
      ),
    ),
    "expires",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        '(fail) expires [5000.01ms]\nerror: test timed out after 5000ms\n code: "ERR_TEST_FAILURE"\n\n(fail) expires [5000.01ms]',
      ),
    ),
    "expires",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        'error: test timed out after 5000ms\n code: "ERR_TEST_FAILURE"\n\n(fail) expires [5000.01ms]',
      ),
    ),
    "expires",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        'error: test timed out after 50ms\n code: "ERR_TEST_FAILURE"\n\n(fail)  [50.01ms]',
      ),
    ),
    "(unnamed)",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        'error: test timed out after 5000ms\n code: "ERR_TEST_FAILURE"\n\n(fail) <unknown> [5000.01ms]',
      ),
    ),
    "node:test timeout",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        '##[group]node-test-timeout.test.ts:\nerror: test timed out after 50ms\n code: "ERR_TEST_FAILURE"\n\n      at makeTestFailure (node:test:895:20)\n      at <anonymous> (node:test:1360:56)\n\n##[error]\nFailure (node:test:895:20)\nus> (node:test:1360:56)\n(fail) expires [51.22ms]\n\n##[endgroup]',
      ),
    ),
    "expires",
  );
  assert.equal(
    mutationTestTimeout(
      output(
        '::group::node-test-timeout.test.ts:\nerror: test timed out after 50ms\n code: "ERR_TEST_FAILURE"\n\n::error file=node%3Atest,line=895,col=20,title=error%3A%20test%20timed%20out::%0A      at makeTestFailure (node:test:895:20)%0A      at <anonymous> (node:test:1360:56)\n(fail) expires [51.22ms]\n::endgroup::',
      ),
    ),
    "expires",
  );
  for (const boundary of [
    "(pass) another [1ms]",
    "error: another failure",
    "----------",
    "# Unhandled error between tests",
    "AssertionError: ordinary assertion failure",
  ]) {
    assert.equal(
      mutationTestTimeout(
        output(
          `error: test timed out after 50ms\n code: "ERR_TEST_FAILURE"\n${boundary}\n(fail) another [1ms]`,
        ),
      ),
      "node:test timeout",
    );
  }
  assert.equal(
    mutationTestTimeout(
      output(
        'error: test timed out after 5000ms\nstack detail\n  code: "ERR_TEST_FAILURE"',
      ),
    ),
    undefined,
  );
});

bunTest(
  "detects node:test and bun:test timeouts through the harness Bun uses",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "mutation-timeout-"));
    try {
      const runTimeout = async (
        name: string,
        source: string,
        expectedName: string,
        bunOutput: boolean,
      ) => {
        const testFile = join(directory, `${name}.test.ts`);
        await writeFile(testFile, source);
        for (const githubActions of [false, true]) {
          const env = { ...process.env };
          delete env.CLAUDECODE;
          delete env.AI_AGENT;
          if (githubActions) env.GITHUB_ACTIONS = "true";
          else delete env.GITHUB_ACTIONS;
          const result = spawnSync(process.execPath, ["test", testFile], {
            encoding: "utf8",
            timeout: 15_000,
            env,
          });
          assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
          const testName = mutationTestTimeout(result);
          assert.equal(
            testName,
            expectedName,
            `${result.stdout}\n${result.stderr}`,
          );
          if (bunOutput) {
            assert.match(
              `${result.stdout}\n${result.stderr}`,
              /^\(fail\) [^\n]+\n\s+\^ (?:this test timed out|a beforeEach\/afterEach hook timed out)/m,
            );
          }
          for (const label of ["baseline", "mutation"]) {
            assert.throws(
              () => throwIfMutationTestTimedOut(result, `${name} ${label}`),
              `${name} ${label} harness must fail`,
            );
          }
          const lines = `${result.stdout}\n${result.stderr}`
            .split("\n")
            .filter((line) =>
              /timed out|ERR_TEST_FAILURE|^\(fail\)/.test(line),
            );
          console.log(
            `${name} (GITHUB_ACTIONS=${githubActions}) timeout output:\n${lines.join("\n")}`,
          );
        }
      };
      await runTimeout(
        "node-default",
        'import { test } from "node:test"; test("expires", () => new Promise(() => {}));\n',
        "expires",
        true,
      );
      await runTimeout(
        "node-test-timeout",
        'import { test } from "node:test"; test("expires", { timeout: 50 }, () => new Promise(() => {}));\n',
        "expires",
        false,
      );
      await runTimeout(
        "node-hook-then-assertion",
        'import assert from "node:assert/strict"; import { before, test } from "node:test"; before(() => new Promise(() => {}), { timeout: 50 }); test("innocent real failure", () => { assert.equal(1, 2); });\n',
        "node:test timeout",
        false,
      );
      await runTimeout(
        "bun-test-timeout",
        'import { test } from "bun:test"; test("expires", () => new Promise(() => {}), 50);\n',
        "expires",
        true,
      );
      await runTimeout(
        "bun-empty-name-timeout",
        'import { test } from "bun:test"; test("", () => new Promise(() => {}), 50);\n',
        "(unnamed)",
        true,
      );
      await runTimeout(
        "node-test-before",
        'import { before, test } from "node:test"; before(() => new Promise(() => {})); test("expires", () => {});\n',
        "(unnamed)",
        true,
      );
      await runTimeout(
        "bun-test-beforeEach",
        'import { beforeEach, test } from "bun:test"; beforeEach(() => new Promise(() => {}), 50); test("expires", () => {});\n',
        "expires",
        true,
      );
      await runTimeout(
        "bun-test-afterEach",
        'import { afterEach, test } from "bun:test"; afterEach(() => new Promise(() => {}), 50); test("expires", () => {});\n',
        "expires",
        true,
      );
      await runTimeout(
        "bun-test-beforeAll",
        'import { beforeAll, test } from "bun:test"; beforeAll(() => new Promise(() => {}), 50); test("expires", () => {});\n',
        "(unnamed)",
        true,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
  45_000,
);

test("does not mistake assertion text or test names for a timeout", () => {
  const ordinaryFailure = output(
    "(fail) timed out after is just a phrase\nAssertionError: source excerpt says timed out after 50ms\n  expected: 'timed out after'",
  );
  assert.equal(mutationTestTimeout(ordinaryFailure), undefined);
  assert.doesNotThrow(() =>
    throwIfMutationTestTimedOut(ordinaryFailure, "ordinary failure"),
  );
  const assertionPair = output(
    `sample.test.ts:
1 | import assert from "node:assert/strict";
2 | import { test } from "node:test";
3 | test("first assertion", () => { assert.equal("ordinary value", "timed out after 5000ms"); });
                                           ^
AssertionError: Expected values to be strictly equal:
+ actual - expected

+ 'ordinary value'
-- 'timed out after 5000ms'

 generatedMessage: true,
     actual: "ordinary value",
   expected: "timed out after 5000ms",
   operator: "strictEqual",
       diff: "simple",
       code: "ERR_ASSERTION"

      at sample.test.ts:3:40
(fail) first assertion [5.18ms]
1 | import assert from "node:assert/strict";
2 | import { test } from "node:test";
3 | test("first assertion", () => { assert.equal("ordinary value", "timed out after 5000ms"); });
4 | test("second assertion", () => { assert.equal(1, 2); });
                                            ^
AssertionError: Expected values to be strictly equal:

1 !== 2

 generatedMessage: true,
     actual: 1,
   expected: 2,
   operator: "strictEqual",
       diff: "simple",
       code: "ERR_ASSERTION"

      at sample.test.ts:4:41
(fail) second assertion [0.26ms]`,
  );
  assert.equal(mutationTestTimeout(assertionPair), undefined);
});
