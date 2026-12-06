import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GIT_DIFF_PATHS_OMITTED,
  gitDiffCommand,
} from "../src/local-orchestrator/display-text.ts";

const base = "a".repeat(40);
const head = "b".repeat(40);

test("gitDiffCommand lists shell-safe paths unquoted", () => {
  assert.equal(
    gitDiffCommand(base, head, ["grading/launch.sh", "docs/a@b+c=d,e-f.md"]),
    `git diff ${base} ${head} -- grading/launch.sh docs/a@b+c=d,e-f.md`,
  );
  assert.equal(gitDiffCommand(base, head, []), `git diff ${base} ${head} --`);
  const sha256 = "c".repeat(64);
  assert.equal(
    gitDiffCommand(sha256, sha256, ["x"]),
    `git diff ${sha256} ${sha256} -- x`,
  );
});

test("gitDiffCommand drops every path when one would need quoting in any shell", () => {
  for (const unsafe of [
    "a\\';touch /tmp/pwned;#",
    "a\\b",
    "a'b",
    "a;b",
    "a b",
    "a$b",
    "a`b",
    "a(b",
    "a*b",
    "a\nb",
    ":(glob)a",
    "-p",
    "a‮b",
  ]) {
    assert.equal(
      gitDiffCommand(base, head, ["safe.ts", unsafe]),
      `${GIT_DIFF_PATHS_OMITTED}\ngit diff ${base} ${head} --`,
      unsafe,
    );
  }
});

test("gitDiffCommand refuses anything but full lowercase object IDs", () => {
  for (const [b, h] of [
    ["A".repeat(40), head],
    [base, "b".repeat(39)],
    ["HEAD", head],
    [base, `${"b".repeat(40)};id`],
    [`--output=/tmp/x`, head],
  ])
    assert.equal(gitDiffCommand(b!, h!, ["x"]), null);
});
