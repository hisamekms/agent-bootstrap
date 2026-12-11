import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempDisposableSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  goalHumanReviewReader,
  humanReviewMatcher,
} from "../src/local-orchestrator/human-review-paths.ts";
import { fixtureGit, fixtureGitWithInput } from "./config-fixture.ts";

test("human review path patterns use scope folding and bounded glob semantics", () => {
  const matches = humanReviewMatcher([
    ".github",
    "CAFÉ/",
    "commitlint.config.*",
    "scripts/*/verify",
    "**/checks.*",
    "plugins/*/hooks/",
    "exact name",
    "literal[abc]",
  ]);
  const included = [
    ".GITHUB/workflows/test.yml",
    "Cafe\u0301/subdir/test",
    "CommitLint.Config.JS",
    "scripts/build/verify",
    "checks.json",
    "nested/a/CHECKS.yml",
    "plugins/formatter/hooks/pre-commit",
    "plugins/formatter/hooks/nested/script",
    "EXACT NAME",
    "literal[abc]",
  ];
  assert.deepEqual(
    matches([
      ...included,
      ".github-backup/a",
      "CAFÉ",
      "x/commitlint.config.js",
      "scripts/verify",
      "scripts/build/local/verify",
      "plugins/formatter/hooks",
      "plugins/formatter/hooks-backup/script",
      "literalb",
      "exact name extra",
    ]),
    included,
  );
});

test("Goal tree diff reports both ends of renames, mode changes, symlinks and reverts", () => {
  using fixture = mkdtempDisposableSync(join(tmpdir(), "lo-review-diff-"));
  const { path } = fixture;
  const bare = join(path, "repository.git");
  fixtureGit(path, "init", "--bare", "--template=", bare);
  const git = (...args: string[]) =>
    fixtureGit(path, `--git-dir=${bare}`, `--work-tree=${path}`, ...args);
  mkdirSync(join(path, "guarded"));
  const from = join(path, "guarded", "old");
  const mode = join(path, "guarded", "mode");
  const added = join(path, "guarded", "new");
  writeFileSync(from, "rename-me");
  writeFileSync(mode, "chmod-me", { mode: 0o644 });
  writeFileSync(join(path, "original"), "move-in");
  git("add", "guarded", "original");
  git("commit", "-m", "base fixture");
  const base = git("rev-parse", "HEAD");

  const outside = join(path, "outside");
  renameSync(from, outside);
  renameSync(join(path, "original"), added);
  chmodSync(mode, 0o755);
  git("add", "-A", "--", "guarded", "original", "outside");
  git("commit", "-m", "rename and chmod fixture");
  const middle = git("rev-parse", "HEAD");

  const link = join(path, "guarded", "link");
  symlinkSync("mode", link);
  git("add", "guarded/link");
  git("commit", "-m", "symlink fixture");
  const head = git("rev-parse", "HEAD");
  let patterns = ["guarded/**"];
  const reader = goalHumanReviewReader(path, () => patterns);
  const fullDiff = reader(base, head);
  assert.deepEqual(fullDiff, [
    "guarded/link",
    "guarded/mode",
    "guarded/new",
    "guarded/old",
  ]);
  assert.deepEqual(reader(middle, head), ["guarded/link"]);
  assert.strictEqual(reader(base, head), fullDiff);
  assert.deepEqual(reader(base, head, middle), ["guarded/link"]);
  assert.throws(() => reader(middle, head, base));
  assert.throws(() => reader(base, head, null));
  patterns = ["guarded/mode"];
  assert.deepEqual(reader(base, head), ["guarded/mode"]);
  patterns = ["guarded/**"];
  assert.strictEqual(reader(base, head), fullDiff);
  for (let index = 0; index < 32; index++) {
    patterns = [`fixture-${index}`];
    assert.deepEqual(reader(base, head), []);
  }
  patterns = ["guarded/**"];
  assert.notStrictEqual(reader(base, head), fullDiff);

  const contents = readFileSync(outside);
  writeFileSync(from, contents);
  git("add", "guarded/old");
  git("commit", "-m", "restore fixture");
  assert.deepEqual(reader(base, git("rev-parse", "HEAD")), [
    "guarded/link",
    "guarded/mode",
    "guarded/new",
  ]);
});

test("the cumulative Goal diff fails closed above the path limit", () => {
  using fixture = mkdtempDisposableSync(
    join(tmpdir(), "lo-review-diff-limit-"),
  );
  const { path } = fixture;
  const bare = join(path, "repository.git");
  fixtureGit(path, "init", "--bare", "--template=", bare);
  const tree = (entries: string) =>
    fixtureGitWithInput(bare, entries, "mktree");
  const base = fixtureGit(bare, "commit-tree", tree(""), "-m", "base fixture");
  // The reader compares trees. Reuse one blob without materializing 10,001 files.
  const blob = fixtureGitWithInput(bare, "", "hash-object", "-w", "--stdin");
  const changes = tree(
    Array.from(
      { length: 10_001 },
      (_, index) => `100644 blob ${blob}\tfile-${index}\n`,
    ).join(""),
  );
  const head = fixtureGit(
    bare,
    "commit-tree",
    tree(`040000 tree ${changes}\tchanges\n`),
    "-p",
    base,
    "-m",
    "many changes",
  );
  const reader = goalHumanReviewReader(path, () => ["unrelated"]);
  assert.throws(() => reader(base, head), {
    code: "invalid-candidate",
  });
});
