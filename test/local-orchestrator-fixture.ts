import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import type { ProfileName } from "../src/sandbox-profiles.ts";

export function openTestStore(
  filename: string,
  verificationProfile?: ProfileName,
) {
  const store = OrchestratorStore.open(filename, null, verificationProfile);
  return { store, [Symbol.dispose]: () => store.close() };
}

export function orchestratorFixture(
  prefix: string,
  parent = realpathSync(tmpdir()),
  verificationProfile?: ProfileName,
) {
  const temp = mkdtempDisposableSync(join(parent, prefix));
  const root = temp.path;
  const filename = join(root, "state.db");
  try {
    const database = openTestStore(filename, verificationProfile);
    return {
      root,
      filename,
      store: database.store,
      [Symbol.dispose]() {
        try {
          database[Symbol.dispose]();
        } finally {
          temp.remove();
        }
      },
    };
  } catch (error) {
    temp.remove();
    throw error;
  }
}
