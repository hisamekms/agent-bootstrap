import assert from "node:assert/strict";
import {
  lstat,
  mkdir,
  mkdtemp,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { restoreOutputRoots } from "../src/environments/provisioner-guest.ts";

const roots = [
  "node_modules",
  "packages/core/node_modules",
  "packages/team/node_modules",
];

function run(cwd: string) {
  return spawnSync("/bin/sh", ["-ec", restoreOutputRoots(roots)], { cwd })
    .status;
}

test("restoreOutputRoots recreates a root the package manager removed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "restore-roots-"));
  await mkdir(join(dir, "node_modules/domaintrail"), { recursive: true });
  await mkdir(join(dir, "packages/core"), { recursive: true });
  await mkdir(join(dir, "packages/team/node_modules"), { recursive: true });
  await writeFile(join(dir, "node_modules/domaintrail/index.js"), "x");
  assert.equal(run(dir), 0);
  for (const root of roots)
    assert.ok((await stat(join(dir, root))).isDirectory(), root);
  assert.ok(
    (await stat(join(dir, "node_modules/domaintrail/index.js"))).isFile(),
  );
  await rm(dir, { recursive: true, force: true });
});

test("restoreOutputRoots leaves a symlinked root for the archive check to reject", async () => {
  const dir = await mkdtemp(join(tmpdir(), "restore-roots-"));
  try {
    await mkdir(join(dir, "packages/core"), { recursive: true });
    await mkdir(join(dir, "packages/team/node_modules"), { recursive: true });
    await mkdir(join(dir, "node_modules"));
    await symlink("/tmp", join(dir, "packages/core/node_modules"));
    assert.equal(run(dir), 0);
    assert.ok(
      (await lstat(join(dir, "packages/core/node_modules"))).isSymbolicLink(),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
