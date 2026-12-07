// Set MSB_HOME to a dedicated, canonical directory reserved for this check.
// With that directory selected, create the operator marker before running:
//   touch "${MSB_HOME:?}/.agent-bootstrap-label-check"
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { lstat, realpath, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { ALPINE_3_23 } from "../../src/image-recipes.ts";
import { withVmJob } from "../../src/local-orchestrator/vm-job.ts";
import { MicrosandboxRuntime } from "../../src/microsandbox.ts";
import { ProfileCatalog } from "../../src/sandbox-profiles.ts";

assert.equal(
  process.env.AGENT_BOOTSTRAP_LIVE_LABEL_CHECK,
  "1",
  "Set AGENT_BOOTSTRAP_LIVE_LABEL_CHECK=1 to start one VM",
);
const binary = process.argv[2];
const home = process.env.MSB_HOME;
assert.ok(
  binary && isAbsolute(binary),
  "Pass the absolute pinned Microsandbox 0.7.16 executable",
);
assert.ok(
  home &&
    isAbsolute(home) &&
    (await realpath(home)) === home &&
    Buffer.byteLength(home) <= 40,
  "Set a short, dedicated, canonical MSB_HOME with the pinned Alpine image already cached",
);

const marker = await lstat(join(home, ".agent-bootstrap-label-check")).catch(
  () => undefined,
);
assert.ok(
  marker?.isFile() && marker.uid === process.getuid?.(),
  'Create a user-owned regular marker with touch "${MSB_HOME:?}/.agent-bootstrap-label-check" in the dedicated home',
);

await withVmJob(process.env, async () => {
  const stagingRoot = await mkdtemp(
    join(await realpath(tmpdir()), "ab-label-"),
  );
  try {
    const runtime = new MicrosandboxRuntime({
      binary,
      home,
      stagingRoot,
      profiles: new ProfileCatalog({ base: { image: ALPINE_3_23.reference } }),
    });
    await runtime.checkLiveLabelInventory();
    const vm = await runtime.create({});
    try {
      const different = `agent-bootstrap-create=${randomUUID()}`;
      const noMatch = await runtime.removeByLabelForCheck(vm, different);
      console.log(
        JSON.stringify({ probe: "different label value", ...noMatch }),
      );
      assert.equal(noMatch.failure, undefined);
      await runtime.checkLiveLabelInventory(vm.id);

      // If the CLI rejects a key-only selector, its stderr and exit code
      // are evidence too. Any removal of the one VM fails the check.
      const keyOnly = await runtime.removeByLabelForCheck(
        vm,
        "agent-bootstrap-create",
      );
      console.log(JSON.stringify({ probe: "key-only label", ...keyOnly }));
      assert.equal(keyOnly.failure, undefined);
      await runtime.checkLiveLabelInventory(vm.id);
    } finally {
      await runtime.destroy(vm);
      await runtime.checkLiveLabelInventory();
      console.log("Fixture VM absent after normal destroy.");
    }
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
});
