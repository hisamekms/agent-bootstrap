import assert from "node:assert/strict";
import test from "node:test";
import { validateScopeRequest } from "../src/local-orchestrator/scope-request.ts";

const outcome = "needs-scope";
const token = "sk-ant-" + "a".repeat(40);
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const check = (paths: unknown, reason = "Need this file", extra = {}) =>
  validateScopeRequest(
    encode({ outcome, paths, reason, ...extra }),
    ["src/"],
    ["directory/file.ts"],
  );

test("accepts one to eight exact files, dropping entries already in scope", async () => {
  assert.deepEqual(await check(["outside.ts", "src/in.ts"]), {
    status: "valid",
    paths: ["outside.ts"],
    reason: "Need this file",
  });
  const paths = Array.from({ length: 8 }, (_, index) => `dir/${index}.ts`);
  assert.deepEqual(await check(paths), {
    status: "valid",
    paths,
    reason: "Need this file",
  });
  assert.deepEqual(await check(["outside.ts"], "😀".repeat(500)), {
    status: "valid",
    paths: ["outside.ts"],
    reason: "😀".repeat(500),
  });
});

test("rejects too many or invalid paths, directories, and requests already in scope", async () => {
  for (const paths of [
    [],
    Array.from({ length: 9 }, (_, index) => `${index}.ts`),
    [".git/config"],
    ["a/.GIT/x"],
    ["a:b"],
    ["dir/"],
    [" outside.ts"],
    ["a\u202eb.ts"],
    ["a\u2028b.ts"],
    ["x/../outside.ts"],
    ["a.ts", "A.ts"],
    ["é.ts", "e\u0301.ts"],
    [true],
  ]) {
    assert.deepEqual(await check(paths), {
      status: "invalid",
      cause: "invalid-paths",
    });
  }
  assert.deepEqual(await check(["directory"]), {
    status: "invalid",
    cause: "directory-path",
  });
  assert.deepEqual(await check(["src/in.ts"]), {
    status: "invalid",
    cause: "all-in-scope",
  });
});

test("rejects malformed JSON, UTF-8, envelopes, and reasons", async () => {
  for (const bytes of [Buffer.from("{"), Buffer.from([0xff])]) {
    assert.deepEqual(await validateScopeRequest(bytes, [], []), {
      status: "invalid",
      cause: "invalid-json",
    });
  }
  for (const extra of [{ outcome: "wrong" }, { extra: "value" }]) {
    assert.deepEqual(await check(["outside.ts"], "reason", extra), {
      status: "invalid",
      cause: "invalid-shape",
    });
  }
  for (const reason of ["😀".repeat(501), "bad\0reason"]) {
    assert.deepEqual(await check(["outside.ts"], reason), {
      status: "invalid",
      cause: "invalid-reason",
    });
  }
});

test("rejects credentials in paths and masks credentials in normalized reasons", async () => {
  for (const path of [`outside/${token}`, `src/${token}`]) {
    assert.deepEqual(await check(["outside.ts", path]), {
      status: "invalid",
      cause: "credential",
    });
  }
  assert.deepEqual(await check(["outside.ts"], `Reason\r\n${token} \ud800`), {
    status: "valid",
    paths: ["outside.ts"],
    reason: "Reason\n［伏せ字］ �",
  });
});
