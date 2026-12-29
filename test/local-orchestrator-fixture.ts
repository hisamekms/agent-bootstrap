import assert from "node:assert/strict";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import { Conductor } from "../src/local-orchestrator/conductor-runtime.ts";
import { createHash, randomUUID } from "node:crypto";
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

const testSchedulerHome = "a".repeat(64);

export function startTestScheduler(store: OrchestratorStore) {
  store.startSession("Concierge", randomUUID(), "scheduler", testSchedulerHome);
}

export async function reopenAfterSchedulerStop(
  fixture: Pick<ReturnType<typeof orchestratorFixture>, "filename" | "store">,
) {
  const sessions = fixture.store.reconciliationPreview().sessions;
  assert.equal(sessions.length, 1);
  fixture.store.close();
  const reopened = openTestStore(fixture.filename);
  const { store } = reopened;
  try {
    store.configureWorkflow("v2");
    store.configureNextTaskSource({ next: goalAcceptanceTask });
    const verifyOwner = (pid: number, digest?: string | null) => {
      // Both launchers live in this test process. The old Conductor has drained.
      assert.equal(pid, process.pid);
      assert.equal(digest, testSchedulerHome);
      return true;
    };
    await store.recoverConductorSessions(async (pid, _, digest) =>
      verifyOwner(pid, digest),
    );
    assert.deepEqual(store.reconciliationPreview().sessions, []);
    await store.recoverConductorExecutions(async (pid, stopped, digest) => {
      assert.equal(stopped, true);
      return verifyOwner(pid, digest);
    });
    store.recoverInterruptedV2Executions();
    return reopened;
  } catch (error) {
    reopened[Symbol.dispose]();
    throw error;
  }
}

export function orchestratorFixture(
  prefix: string,
  parent = realpathSync(tmpdir()),
  verificationProfile?: ProfileName,
  options?: Parameters<typeof OrchestratorStore.open>[3],
) {
  const temp = mkdtempDisposableSync(join(parent, prefix));
  const root = temp.path;
  const filename = join(root, "state.db");
  try {
    const database = openTestStore(filename, verificationProfile, options);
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

export function corruptGoalStatus(store: OrchestratorStore, goalId: string) {
  store.workflowWrite((db) => {
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      const { changes } = db
        .query("UPDATE goals SET status = 'paused' WHERE id = ?")
        .run(goalId);
      assert.equal(changes, 1);
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
}

export function savedTaskStage(store: OrchestratorStore, taskId: string) {
  return store.workflowRead((db) => {
    const row = db
      .query<Record<string, unknown>>(
        "SELECT * FROM task_stages WHERE task_id = ?",
      )
      .get(taskId);
    if (!row) return null;
    assert.equal(typeof row.revision, "number");
    return { ...row, stage: row.stage, revision: Number(row.revision) };
  });
}

// 保存済みの待ち・予約・承認との revision の照合は通る破損行を作る。
export function corruptStageCollisions(
  store: OrchestratorStore,
  taskId: string,
) {
  corruptStageField(store, taskId, "collisions", -1);
}

export function corruptTaskStageName(store: OrchestratorStore, taskId: string) {
  corruptStageField(store, taskId, "stage", "future-stage");
}

function corruptStageField(
  store: OrchestratorStore,
  taskId: string,
  field: "collisions" | "stage",
  value: number | string,
) {
  store.workflowWrite((db) => {
    const stageTriggers = db
      .query<{ sql: string }>(
        `SELECT sql FROM sqlite_schema WHERE name IN
         ('task_stages_revision_update', 'task_stages_no_terminal_update')`,
      )
      .all();
    db.exec("PRAGMA ignore_check_constraints = ON");
    try {
      db.exec(`DROP TRIGGER task_stages_revision_update;
        DROP TRIGGER task_stages_no_terminal_update`);
      db.query(`UPDATE task_stages SET ${field} = ? WHERE task_id = ?`).run(
        value,
        taskId,
      );
      for (const { sql } of stageTriggers) db.exec(sql);
    } finally {
      db.exec("PRAGMA ignore_check_constraints = OFF");
    }
  });
}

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

/** Insert a saved v1 journal row into the fixture database. */
export function appendLegacyFixtureEvent(
  db: Parameters<Parameters<OrchestratorStore["workflowWrite"]>[0]>[0],
  at: string,
  kind: string,
  subjectKind: string,
  subjectId: string,
  data: object,
) {
  db.query("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, NULL, ?)").run(
    randomUUID(),
    at,
    kind,
    subjectKind,
    subjectId,
    subjectKind === "session" ? subjectId : null,
    JSON.stringify(data),
  );
}

/** Seed a cancelled v1 Goal and the saved cancellations of its registered Tasks. */
export function seedLegacyGoalCancellation(
  store: OrchestratorStore,
  id: string,
) {
  store.workflowWrite((db, audit) => {
    db.query("UPDATE goals SET status = 'cancelled' WHERE id = ?").run(id);
    const tasks = db
      .query<{ id: string }>(
        "UPDATE tasks SET status = 'cancelled' WHERE goal_id = ? AND status = 'registered' RETURNING id",
      )
      .all(id);
    for (const task of tasks)
      appendLegacyFixtureEvent(db, audit.at, "task.status", "task", task.id, {
        status: "cancelled",
      });
    appendLegacyFixtureEvent(db, audit.at, "goal.status", "goal", id, {
      status: "cancelled",
      discardedHead: null,
      origin: { kind: "operator", channel: "cli" },
    });
  });
}

/** Seed stored v1 retry evidence for readers and consumers of old attempts. */
export function seedLegacyRetry(
  store: OrchestratorStore,
  taskId: string,
  previousRetries: number,
  source: "cli" | "operator-ui" | { sessionId: string; reason: string } = "cli",
  note?: string,
) {
  const task = store.getTask(taskId)!;
  const retries = previousRetries + 1;
  store.workflowWrite((db, audit) => {
    let origin: object = { kind: "operator", channel: source };
    if (typeof source === "object") {
      const authorization = randomUUID();
      origin = {
        kind: "actor",
        actor: "Concierge",
        sessionId: source.sessionId,
        authorization,
      };
      db.query("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, NULL, ?)").run(
        authorization,
        audit.at,
        "concierge.action-authorized",
        "actor",
        "Concierge",
        source.sessionId,
        JSON.stringify({
          action: "task.retry",
          taskId: task.id,
          goalId: task.goalId,
          reason: source.reason,
          basis: "own-judgement",
        }),
      );
    }
    db.query("UPDATE tasks SET status = 'registered' WHERE id = ?").run(
      task.id,
    );
    appendLegacyFixtureEvent(db, audit.at, "task.status", "task", task.id, {
      status: "registered",
      code: null,
    });
    if (note !== undefined)
      db.query("INSERT INTO task_retry_notes VALUES (?, ?, ?)").run(
        task.id,
        retries,
        note,
      );
    appendLegacyFixtureEvent(db, audit.at, "task.retried", "task", task.id, {
      retries,
      origin,
      budgetReset: true,
      ...(note !== undefined && {
        note: {
          sha256: createHash("sha256").update(note).digest("hex"),
          length: Array.from(note).length,
        },
      }),
    });
  });
}

/** Seed a persisted v1 retirement and, when present, its replacement link. */
export function seedLegacyRetirement(
  store: OrchestratorStore,
  taskId: string,
  replacementId?: string,
) {
  store.workflowWrite((db, audit) => {
    db.query("UPDATE tasks SET status = 'cancelled' WHERE id = ?").run(taskId);
    const code = replacementId ? "superseded" : "withdrawn";
    appendLegacyFixtureEvent(db, audit.at, "task.status", "task", taskId, {
      status: "cancelled",
      code,
    });
    if (replacementId) {
      const { content, proposalId } = store.getTask(replacementId)!;
      db.query("UPDATE tasks SET content_json = ? WHERE id = ?").run(
        JSON.stringify({ ...content, supersedes: taskId }),
        replacementId,
      );
      db.query("INSERT INTO task_supersessions VALUES (?, ?, ?, ?)").run(
        taskId,
        replacementId,
        proposalId,
        audit.at,
      );
      appendLegacyFixtureEvent(
        db,
        audit.at,
        "task.superseded",
        "task",
        taskId,
        {
          replacementTaskId: replacementId,
          proposalId,
        },
      );
    } else {
      db.query("INSERT INTO task_withdrawals VALUES (?, ?)").run(
        taskId,
        audit.at,
      );
      appendLegacyFixtureEvent(db, audit.at, "task.withdrawn", "task", taskId, {
        origin: { kind: "operator", channel: "operator-ui" },
      });
    }
  });
}

/** Seed a v1 policy override for a test of a historical policy consumer. */
export function seedLegacyTaskPolicy(
  store: OrchestratorStore,
  taskId: string,
  value: "rule" | "agent" | "human",
) {
  store.workflowWrite((db) => {
    db.query("INSERT OR REPLACE INTO task_policy VALUES (?, ?)").run(
      taskId,
      value,
    );
  });
}

export function seedLegacyConciergeGrant(store: OrchestratorStore) {
  store.workflowWrite((db, audit) => {
    appendLegacyFixtureEvent(
      db,
      audit.at,
      "concierge.actions-enabled",
      "project",
      "project",
      {
        groups: ["recovery"],
        source: "local",
      },
    );
  });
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

// Existing stage-by-stage tests use the same wait boundary as Workplace.
export class WaitingConductor extends Conductor {
  override tick() {
    return this.tickAndWait();
  }
}
