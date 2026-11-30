import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertNoSlashlessDirectories,
  gitScopeTreeReader,
  ScopePathError,
  slashlessDirectories,
} from "../src/local-orchestrator/scope-directories.ts";
import { fixtureGit, initConfigRepo } from "./config-fixture.ts";

const commit = "a".repeat(40);

test("identifies slashless directories in input order without duplicates", () => {
  assert.deepEqual(
    slashlessDirectories(
      ["a/b", "src", "a/b", "src/", "src/main.ts", "missing.ts", "x/b"],
      new Set(["src/main.ts", "a/b/c.ts", "x/bc.ts"]),
    ),
    ["a/b", "src"],
  );
});

test("reports slashless directories and accepts directory grants and exact paths", async () => {
  const read = async () => ["a/b/c.ts", "src/main.ts"];
  await assert.rejects(
    assertNoSlashlessDirectories(["a/b", "src"], commit, read),
    (error) => {
      assert.ok(error instanceof ScopePathError);
      assert.equal(error.code, "directory-path");
      assert.deepEqual(error.paths, ["a/b", "src"]);
      assert.match(
        error.message,
        /Paths "a\/b", "src" are directories in commit a{12}/,
      );
      assert.match(error.message, /Add a trailing "\/" \("a\/b\/", "src\/"\)/);
      return true;
    },
  );
  await assertNoSlashlessDirectories(
    ["a/b/", "src/main.ts", "new.ts"],
    commit,
    read,
  );
});

test("skips the directory check when the commit or tree is unavailable", async () => {
  await assertNoSlashlessDirectories(["src"], null, async () => [
    "src/main.ts",
  ]);
  await assertNoSlashlessDirectories(["src"], commit, undefined);
  await assertNoSlashlessDirectories(["src"], commit, async () => null);
  await assertNoSlashlessDirectories(["src"], commit, async () => {
    throw new Error("Cannot read tree");
  });
});

test("reads file paths from a pinned local Git tree", async () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "scope-tree-"));
  const repo = initConfigRepo(temp.path);
  mkdirSync(join(repo, "a", "b"), { recursive: true });
  writeFileSync(join(repo, "a", "b", "file.ts"), "export {};\n");
  fixtureGit(repo, "add", "a/b/file.ts");
  fixtureGit(repo, "commit", "-m", "add nested file");
  const pinned = fixtureGit(repo, "rev-parse", "HEAD");
  fixtureGit(repo, "rm", "a/b/file.ts");
  fixtureGit(repo, "commit", "-m", "remove nested file");

  const read = gitScopeTreeReader(join(repo, ".git"));
  assert.deepEqual(await read(pinned), ["a/b/file.ts"]);
  assert.deepEqual(await read(fixtureGit(repo, "rev-parse", "HEAD")), []);
  assert.equal(await read(commit), null);
});
