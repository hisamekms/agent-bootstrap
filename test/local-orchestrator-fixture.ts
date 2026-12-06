import { mkdtempDisposableSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import type { ProfileName } from "../src/sandbox-profiles.ts";

export function openTestStore(
  filename: string,
  verificationProfile?: ProfileName,
  options?: Parameters<typeof OrchestratorStore.open>[3],
) {
  const store = OrchestratorStore.open(
    filename,
    null,
    verificationProfile,
    options,
  );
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

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    query(sql: string): { run(...params: string[]): unknown };
    close(): void;
  };
};

/**
 * Registration refuses credential-like Task text, so a test of the read-side
 * screens writes it into stored Task and proposal content, as rows from
 * before that check would hold it. Digests stay as registered.
 */
export function seedLegacyTaskText(
  filename: string,
  placeholder: string,
  text: string,
) {
  const db = new Database(filename);
  try {
    const value = JSON.stringify(text).slice(1, -1);
    for (const table of ["tasks", "proposals"])
      db.query(
        `UPDATE ${table} SET content_json = replace(content_json, ?, ?)`,
      ).run(placeholder, value);
  } finally {
    db.close();
  }
}

/** A Claude Code `--output-format json` result. Like the CLI run with
 * `--json-schema`, a result text that is one JSON object also arrives as
 * `structured_output`; prose does not. */
export function claudeResult(fields: {
  readonly result: string;
  readonly [key: string]: unknown;
}): string {
  let structured: unknown;
  try {
    structured = JSON.parse(fields.result);
  } catch {}
  return JSON.stringify({
    ...(structured !== null &&
      typeof structured === "object" &&
      !Array.isArray(structured) && { structured_output: structured }),
    ...fields,
  });
}
