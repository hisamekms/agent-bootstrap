import { conductorReserved } from "./conductor-execution.ts";
import { v2GoalDiscardAuthorized } from "./goal-discard-store.ts";
import type { Connection } from "./store.ts";
import type { WorkflowAudit } from "./workflow-store.ts";
import { createHash } from "node:crypto";
import { canonicalJson, type GoalContent } from "./model.ts";
import {
  createGoalNote,
  GOAL_NOTE_LIMITS,
  type GoalNote,
  type GoalNoteProvenance,
  type GoalNoteSections,
} from "./goal-note.ts";
import { decisionTokens, type PlannerAnswer } from "./planner-answer.ts";
import {
  builtInCredentialMatch,
  builtInCredentialScanner,
  type CredentialScanner,
} from "./credential-scan.ts";
import { strictSources } from "./proposal-screening.ts";
import { terminalStageList } from "./terminal-stages.ts";
import {
  goalBoundaryHoldReasons,
  goalNoteScanLimit,
  planningAdmission,
} from "../generated/domain/Workflow.ts";

function immutableRows(table: string, binding: string) {
  return `
    CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT, 'append-only'); END;
    CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT, 'append-only'); END;
    CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
      WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${binding} OR rowid = NEW.rowid)
      BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  `;
}

export const goalPlanningSchema = `
  CREATE TABLE IF NOT EXISTS goal_note_versions (
    goal_id TEXT NOT NULL REFERENCES goals(id),
    version INTEGER NOT NULL CHECK (version > 0),
    digest TEXT NOT NULL CHECK (length(digest) = 64),
    sections_json TEXT NOT NULL CHECK (json_valid(sections_json) AND
      length(CAST(sections_json AS BLOB)) <= 1048576),
    author_json TEXT NOT NULL CHECK (json_valid(author_json)),
    PRIMARY KEY (goal_id, version)
  ) STRICT;
  ${immutableRows("goal_note_versions", "goal_id = NEW.goal_id AND version = NEW.version")}
  CREATE TABLE IF NOT EXISTS goal_task_handoffs (
    proposal_id TEXT PRIMARY KEY REFERENCES proposals(id),
    source_ids_json TEXT NOT NULL CHECK (json_valid(source_ids_json))
  ) STRICT;
  ${immutableRows("goal_task_handoffs", "proposal_id = NEW.proposal_id")}
  CREATE TABLE IF NOT EXISTS goal_completion_evidence (
    goal_id TEXT PRIMARY KEY REFERENCES goals(id),
    evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND
      length(CAST(evidence_json AS BLOB)) <= 1048576)
  ) STRICT;
  ${immutableRows("goal_completion_evidence", "goal_id = NEW.goal_id")}
`;

export const goalCompletionHistorySchema = `
  CREATE TABLE IF NOT EXISTS goal_completion_history (
    goal_id TEXT NOT NULL REFERENCES goals(id),
    note_version INTEGER NOT NULL,
    evidence_json TEXT NOT NULL CHECK (json_valid(evidence_json) AND
      length(CAST(evidence_json AS BLOB)) <= 1048576),
    PRIMARY KEY (goal_id, note_version)
  ) STRICT;
  ${immutableRows("goal_completion_history", "goal_id = NEW.goal_id AND note_version = NEW.note_version")}
`;

export const goalNoteArchiveSchema = `
  CREATE TABLE IF NOT EXISTS goal_note_archives (
    goal_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    count INTEGER NOT NULL CHECK (count > 0),
    digest TEXT NOT NULL CHECK (length(digest) = 64),
    entries_json TEXT NOT NULL CHECK (json_valid(entries_json)),
    PRIMARY KEY (goal_id, version),
    FOREIGN KEY (goal_id, version) REFERENCES goal_note_versions(goal_id, version)
  ) STRICT;
  ${immutableRows("goal_note_archives", "goal_id = NEW.goal_id AND version = NEW.version")}
`;

export const goalPlannerAskSchema = `
  CREATE TABLE IF NOT EXISTS goal_planner_asks (
    invocation_id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL REFERENCES goals(id),
    note_version INTEGER NOT NULL CHECK (note_version > 0),
    ask_json TEXT NOT NULL CHECK (json_valid(ask_json) AND
      length(CAST(ask_json AS BLOB)) <= 65536)
  ) STRICT;
  ${immutableRows("goal_planner_asks", "invocation_id = NEW.invocation_id")}
`;

const rotatingSections = [
  "plan-rationale",
  "findings-handoff",
  "settled-review-findings",
  "host-records",
] as const;

function rotateGoalNote(sections: GoalNoteSections) {
  const live = { ...sections };
  const archived = rotatingSections.flatMap((section) => {
    const existing = sections[section];
    if (!existing) return [];
    const entries = [...existing];
    const limits = GOAL_NOTE_LIMITS[section];
    const removed = [];
    while (
      entries.length > limits.entries ||
      Buffer.byteLength(canonicalJson(entries)) > limits.bytes
    ) {
      const index = entries.findIndex(
        ({ provenance }) => provenance.writer !== "human",
      );
      if (index < 0) break;
      removed.push({ section, entry: entries.splice(index, 1)[0]! });
    }
    // The entries came from this same section.
    Object.assign(live, { [section]: entries });
    return removed;
  });
  return { live, archived };
}

function canonicalPurpose(
  provenance: GoalNoteProvenance,
  content: GoalContent,
) {
  return {
    provenance,
    purpose: goalSeedText(content).purpose,
    acceptance: content.acceptance.map((text, index) => ({
      id: `criterion-${index + 1}`,
      text,
    })),
  };
}

export async function screenGoalNoteWrite(
  scan: CredentialScanner | undefined,
  value: unknown,
) {
  const sources = [JSON.stringify(value), ...strictSources(value)];
  await builtInCredentialScanner(...sources);
  await scan?.(...sources);
}

export function goalSeedText(content: GoalContent) {
  return {
    purpose: [content.title, content.description].filter(Boolean).join("\n\n"),
    acceptance: content.acceptance,
  };
}

export function plannerRationaleBlocks(
  answer: Extract<PlannerAnswer, { kind: "next" }>,
) {
  return answer.tasks.map((proposed, index) =>
    [
      ...(answer.tasks.length > 1
        ? [`Task ${index + 1}: ${proposed.title}`]
        : []),
      proposed.rationale,
      "Pacing: " + JSON.stringify(proposed.pacing),
    ].join("\n"),
  );
}

export function plannerRemaining(
  answer: Extract<PlannerAnswer, { kind: "next" }>,
) {
  return answer.remaining.length
    ? "Remaining: " + JSON.stringify(answer.remaining)
    : "";
}

export function plannerRationale(
  answer: Extract<PlannerAnswer, { kind: "next" }>,
) {
  return [...plannerRationaleBlocks(answer), plannerRemaining(answer)]
    .filter(Boolean)
    .join("\n");
}

export type GoalCompletionEvidence = {
  main: string;
  noteVersion: number;
  triggerEventId: string;
  executionId: string;
  invocationId: string;
  evidence: Extract<PlannerAnswer, { kind: "complete" }>["evidence"];
};

export function readGoalNote(
  db: Connection,
  goalId: string,
  version?: number,
): GoalNote | null {
  const row = db
    .query<{ version: number; digest: string; sections: string }>(
      `SELECT version, digest, sections_json AS sections FROM goal_note_versions
     WHERE goal_id = ? ${version === undefined ? "ORDER BY version DESC LIMIT 1" : "AND version = ?"}`,
    )
    .get(goalId, ...(version === undefined ? [] : [version]));
  if (!row) return null;
  const sections = JSON.parse(row.sections);
  if (sections.canonicalPurpose) {
    const goal = db
      .query<{ content: string }>(
        "SELECT content_json AS content FROM goals WHERE id = ?",
      )
      .get(goalId)!;
    sections["purpose-acceptance"] = [
      canonicalPurpose(sections.canonicalPurpose, JSON.parse(goal.content)),
    ];
    delete sections.canonicalPurpose;
  }
  const archive = db
    .query<{ count: number; digest: string }>(
      "SELECT count, digest FROM goal_note_archives WHERE goal_id = ? ORDER BY version DESC LIMIT 1",
    )
    .get(goalId);
  return {
    goalId,
    version: row.version,
    digest: row.digest,
    sections,
    ...(archive && { archive }),
  };
}

export function writeGoalNote(
  db: Connection,
  audit: WorkflowAudit,
  goalId: string,
  sections: GoalNoteSections,
  author: GoalNoteProvenance,
) {
  const previous = readGoalNote(db, goalId);
  const { live, archived } = rotateGoalNote(sections);
  const archiveHit =
    archived.length > 0 && builtInCredentialMatch(JSON.stringify(archived));
  const result = createGoalNote(
    goalId,
    live,
    author,
    (text) => archiveHit || builtInCredentialMatch(text),
    previous ?? undefined,
  );
  if (!result.ok) {
    audit.append("goal.note-withheld", "goal", goalId, {
      reason: result.error,
      ...("section" in result && { section: result.section }),
    });
    if (result.error === "credential-leak" && author.writer !== "human")
      audit.append("goal.v2-held", "goal", goalId, { reason: result.error });
    return result;
  }
  const { note } = result;
  const purpose = note.sections["purpose-acceptance"][0]!;
  const goal = db
    .query<{ proposalId: string }>(
      "SELECT proposal_id AS proposalId FROM goals WHERE id = ?",
    )
    .get(goalId)!;
  // The approved Goal already owns its canonical text. Historical versions
  // reproduce it from that record until a human supplies a new purpose.
  const stored = JSON.stringify(
    purpose.provenance.sourceRecordId === goal.proposalId
      ? {
          ...note.sections,
          "purpose-acceptance": [],
          canonicalPurpose: purpose.provenance,
        }
      : note.sections,
  );
  if (Buffer.byteLength(stored) > 1024 * 1024) {
    audit.append("goal.note-withheld", "goal", goalId, {
      reason: "section-limit",
      section: "purpose-acceptance",
    });
    return {
      ok: false,
      error: "section-limit",
      section: "purpose-acceptance",
    } as const;
  }
  audit.append("goal.note-written", "goal", goalId, {
    version: note.version,
    digest: note.digest,
    author,
  });
  db.query("INSERT INTO goal_note_versions VALUES (?, ?, ?, ?, ?)").run(
    goalId,
    note.version,
    note.digest,
    stored,
    JSON.stringify(author),
  );
  if (archived.length) {
    const entries = canonicalJson(archived);
    const digest = createHash("sha256")
      .update(previous?.archive?.digest ?? "")
      .update(entries)
      .digest("hex");
    const count = (previous?.archive?.count ?? 0) + archived.length;
    audit.append("goal.note-archived", "goal", goalId, {
      version: note.version,
      count,
      rotated: archived.length,
      digest,
    });
    db.query("INSERT INTO goal_note_archives VALUES (?, ?, ?, ?, ?)").run(
      goalId,
      note.version,
      count,
      digest,
      entries,
    );
  }
  return result;
}

export function seedGoalNote(
  db: Connection,
  audit: WorkflowAudit,
  goal: {
    id: string;
    content: GoalContent;
    proposalId: string;
    createdAt: string;
  },
) {
  const existing = readGoalNote(db, goal.id);
  if (existing) return existing;
  const provenance: GoalNoteProvenance = {
    writer: "human",
    trust: "canonical",
    sourceRecordId: goal.proposalId,
    taskId: null,
    executionId: null,
    timestampMs: Date.parse(goal.createdAt),
  };
  const result = writeGoalNote(
    db,
    audit,
    goal.id,
    {
      "purpose-acceptance": [canonicalPurpose(provenance, goal.content)],
      decisions: [],
      qa: [],
      "plan-rationale": [],
      "findings-handoff": [],
      "settled-review-findings": [],
    },
    provenance,
  );
  if (result.ok) return result.note;
  audit.append("goal.v2-held", "goal", goal.id, { reason: result.error });
  return null;
}

export function readCompletionEvidence(
  db: Connection,
  goalId: string,
): GoalCompletionEvidence | null {
  const row = db
    .query<{ evidence: string }>(
      `SELECT coalesce(
        (SELECT evidence_json FROM goal_completion_history WHERE goal_id = ?1 ORDER BY note_version DESC LIMIT 1),
        (SELECT evidence_json FROM goal_completion_evidence WHERE goal_id = ?1)
      ) AS evidence WHERE (SELECT status FROM goals WHERE id = ?1) = 'done'`,
    )
    .get(goalId);
  return row?.evidence ? JSON.parse(row.evidence) : null;
}

const idleGoal = `
  g.status = 'active' AND NOT ${v2GoalDiscardAuthorized("g.id")}
  AND NOT EXISTS (SELECT 1 FROM tasks t LEFT JOIN task_stages s ON s.task_id = t.id
    WHERE t.goal_id = g.id AND (s.stage NOT IN (${terminalStageList})
      OR (s.stage IS NULL AND t.status NOT IN ('succeeded', 'cancelled'))))
  AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.kind = 'task' AND p.status = 'pending'
    AND json_extract(p.content_json, '$.goalId') = g.id)`;

export function plannerGoalTasks(db: Connection, goalId: string) {
  return db
    .query<{
      id: string;
      title: string;
      status: string;
      withdrawalReason: string | null;
    }>(
      `
    SELECT t.id, json_extract(t.content_json, '$.title') AS title, t.status,
      CASE WHEN s.stage = 'withdrawn' THEN (
        SELECT json_extract(e.data, '$.reason') FROM events e
        WHERE e.subject_kind = 'task' AND e.subject_id = t.id AND e.kind = 'task.stage-changed'
          AND json_extract(e.data, '$.to') = 'withdrawn'
        ORDER BY e.rowid DESC LIMIT 1
      ) END AS withdrawalReason
    FROM tasks t LEFT JOIN task_stages s ON s.task_id = t.id
    WHERE t.goal_id = ? ORDER BY t.rowid
  `,
    )
    .all(goalId)
    .map(({ withdrawalReason, ...task }) => ({
      ...task,
      ...(withdrawalReason && { withdrawalReason }),
    }));
}

export function idlePlanningGoals(db: Connection) {
  return db
    .query<{ id: string }>(
      `
    SELECT g.id FROM goals g JOIN goal_workflows w ON w.goal_id = g.id AND w.workflow = 'v2'
    WHERE ${idleGoal} ORDER BY g.rowid
  `,
    )
    .all();
}

export function pendingPlannerAnswerCorrections(
  db: Connection,
  goalId: string,
) {
  return db
    .query<{
      id: string;
      taskId: string;
      questionId: string;
      sourceRecordId: string;
    }>(
      `SELECT o.id, o.subject_id AS taskId,
            json_extract(o.data, '$.questionId') AS questionId,
            json_extract(o.data, '$.sourceRecordId') AS sourceRecordId
       FROM events o JOIN tasks t ON t.id = o.subject_id
       WHERE t.goal_id = ?1 AND o.subject_kind = 'task' AND o.kind = 'decision.planner-overturned'
         AND (json_extract(o.data, '$.afterMerge') = 1 OR EXISTS (
           SELECT 1 FROM events m WHERE m.subject_kind = 'task' AND m.subject_id = o.subject_id
             AND m.kind = 'task.planner-correction-after-merge'
             AND json_extract(m.data, '$.correctionId') = o.id
         ))
         AND NOT EXISTS (
           SELECT 1 FROM events p, json_each(p.data, '$.correctionIds') c
           JOIN tasks fix ON fix.proposal_id IN (SELECT value FROM json_each(p.data, '$.proposalIds'))
           WHERE p.subject_kind = 'goal' AND p.subject_id = ?1 AND p.kind = 'goal.planner-settled'
             AND c.value = o.id AND fix.status <> 'cancelled'
         )
       ORDER BY o.rowid`,
    )
    .all(goalId);
}

export function planningTrigger(db: Connection, goalId: string) {
  return db
    .query<{ id: string }>(
      `
    SELECT e.id FROM events e JOIN goals g ON g.id = ?1
    WHERE ${idleGoal} AND (
      (e.subject_kind = 'goal' AND e.subject_id = g.id AND e.kind IN ('goal.registered', 'goal.note-human-edited', 'goal.boundary-hold-cleared'))
      OR (e.subject_kind = 'task'
        AND e.subject_id IN (SELECT id FROM tasks WHERE goal_id = g.id)
        AND ((e.kind = 'task.stage-changed' AND json_extract(e.data, '$.to') IN (${terminalStageList}))
          OR (e.kind = 'decision.planner-overturned' AND json_extract(e.data, '$.afterMerge') = 1)))
      OR (e.subject_kind = 'proposal' AND e.kind = 'proposal.decided'
        AND e.subject_id IN (SELECT id FROM proposals WHERE kind = 'task'
          AND json_extract(content_json, '$.goalId') = g.id))
    ) ORDER BY e.rowid DESC LIMIT 1
  `,
    )
    .get(goalId)?.id;
}

export function goalNoteBoundaryHold(db: Connection, goalId: string) {
  return goalBoundaryHoldRecord(db, goalId)?.reason;
}

const boundaryHoldReasonList = goalBoundaryHoldReasons()
  .map((reason) => `'${reason}'`)
  .join(", ");

function latestGoalBoundaryRecord(alias: string, goalId: string) {
  return `
    FROM events ${alias}
    WHERE ${alias}.subject_kind = 'goal' AND ${alias}.subject_id = ${goalId}
      AND (${alias}.kind = 'goal.boundary-hold-cleared' OR
        (${alias}.kind = 'goal.v2-held' AND json_extract(${alias}.data, '$.reason') IN (${boundaryHoldReasonList})))
    ORDER BY ${alias}.rowid DESC LIMIT 1`;
}

export function goalBoundaryHoldRecord(db: Connection, goalId: string) {
  return db
    .query<{
      id: string;
      reason: "credential-leak" | "scan-incomplete" | null;
    }>(
      `
    SELECT b.id, CASE WHEN b.kind = 'goal.v2-held' THEN json_extract(b.data, '$.reason') END AS reason
    ${latestGoalBoundaryRecord("b", "?")}
  `,
    )
    .get(goalId);
}

export function latestPlannerInvocation(
  db: Connection,
  goalId: string,
  triggerEventId: string,
) {
  return db
    .query<{ id: string }>(
      `
    SELECT json_extract(data, '$.executionId') AS id FROM events
    WHERE subject_kind = 'goal' AND subject_id = ? AND kind = 'goal.planner-authorized'
      AND json_extract(data, '$.triggerEventId') = ?
    ORDER BY rowid DESC LIMIT 1
  `,
    )
    .get(goalId, triggerEventId)?.id;
}

export function plannerScanFailures(db: Connection, goalId: string) {
  return db
    .query<{ at: string; incomplete: number }>(
      `WITH recent AS (
        SELECT rowid AS position, at, kind = 'goal.planner-rejected'
            AND json_extract(data, '$.reason') = 'scan-incomplete' AS incomplete
          FROM events WHERE subject_kind = 'goal' AND subject_id = ?
            AND kind IN ('goal.planner-rejected', 'goal.planner-settled', 'goal.boundary-hold-cleared')
          ORDER BY rowid DESC LIMIT ?
      )
      SELECT at, incomplete FROM recent
      WHERE NOT EXISTS (
        SELECT 1 FROM recent reset
        WHERE reset.position >= recent.position AND reset.incomplete IS NOT 1
      )
      ORDER BY position DESC`,
    )
    .all(goalId, goalNoteScanLimit());
}

export function holdForIncompletePlannerScan(
  db: Connection,
  audit: WorkflowAudit,
  goalId: string,
  triggerEventId: string,
) {
  if (goalNoteBoundaryHold(db, goalId)) return false;
  const scan = plannerScanFailures(db, goalId);
  const invalidScanTime =
    scan[0] !== undefined && Number.isNaN(Date.parse(scan[0].at));
  if (
    planningAdmission(false, false, 0, scan.length, invalidScanTime) !==
    "ScanHold"
  )
    return false;
  audit.append("goal.v2-held", "goal", goalId, {
    triggerEventId,
    reason: "scan-incomplete",
  });
  return true;
}

export function planningState(
  db: Connection,
  goalId: string,
  triggerEventId: string,
) {
  return db
    .query<{
      attempts: number;
      settled: number;
      blocked: number;
      reason: string | null;
      rejectionEvent: string | null;
    }>(
      `
    SELECT count(*) FILTER (WHERE kind = 'goal.planner-authorized' AND NOT EXISTS (
        SELECT 1 FROM events r WHERE r.subject_id = ?1 AND r.subject_kind = 'goal'
          AND r.kind = 'goal.planner-rejected'
          AND json_extract(r.data, '$.reason') = 'scan-incomplete'
          AND json_extract(r.data, '$.executionId') = json_extract(events.data, '$.executionId')
      )) AS attempts,
      count(*) FILTER (WHERE kind = 'goal.planner-settled') AS settled,
      coalesce((SELECT b.kind = 'goal.v2-held'
        ${latestGoalBoundaryRecord("b", "?1")}), 0) AS blocked,
      (SELECT json_extract(last.data, '$.reason') FROM events last
       WHERE last.subject_kind = 'goal' AND last.subject_id = ?1
         AND last.kind = 'goal.planner-rejected' AND json_extract(last.data, '$.triggerEventId') = ?2
       ORDER BY last.rowid DESC LIMIT 1) AS reason,
      (SELECT last.id FROM events last
       WHERE last.subject_kind = 'goal' AND last.subject_id = ?1
         AND last.kind = 'goal.planner-rejected' AND json_extract(last.data, '$.triggerEventId') = ?2
       ORDER BY last.rowid DESC LIMIT 1) AS rejectionEvent
    FROM events WHERE subject_kind = 'goal' AND subject_id = ?1
      AND (kind = 'goal.v2-held' OR json_extract(data, '$.triggerEventId') = ?2)
  `,
    )
    .get(goalId, triggerEventId)!;
}

export function plannerRejectionForTrigger(
  db: Connection,
  goalId: string,
  triggerEventId: string,
) {
  const rejection = db
    .query<{ field: string | null; rule: string | null }>(
      `SELECT json_extract(data, '$.field') AS field, json_extract(data, '$.rule') AS rule
       FROM events WHERE subject_kind = 'goal' AND subject_id = ?
         AND kind = 'goal.planner-rejected' AND json_extract(data, '$.triggerEventId') = ?
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(goalId, triggerEventId);
  if (rejection?.field && rejection.rule)
    return { field: rejection.field, rule: rejection.rule };
}

export function namedDecisionCriteria(note: GoalNote, text: string) {
  const tokens = decisionTokens(text);
  return note.sections["purpose-acceptance"]
    [0]!.acceptance.filter(({ id }) => tokens.has(id))
    .map(({ id }) => id);
}

export function goalEvidenceCandidates(db: Connection, note: GoalNote) {
  const merged = db
    .query<{
      id: string;
      commit: string;
      taskId: string;
      prNumber: number;
      head: string;
    }>(
      `
    SELECT e.id, json_extract(e.data, '$.mergeCommit') AS "commit", s.task_id AS taskId,
      s.pr_number AS prNumber, s.candidate_commit AS head
    FROM task_stages s JOIN events e ON e.subject_id = s.task_id AND e.subject_kind = 'task'
    JOIN goal_workflows w ON w.goal_id = s.goal_id AND w.workflow = 'v2'
    WHERE s.goal_id = ? AND s.stage = 'done' AND e.kind = 'task.publish-result'
      AND json_extract(e.data, '$.step') = 'observe-merge'
      AND json_extract(e.data, '$.state') = 'merged'
      AND json_extract(e.data, '$.number') = s.pr_number
      AND json_extract(e.data, '$.head') = s.candidate_commit
      AND json_type(e.data, '$.mergeCommit') = 'text'
      AND (
        (json_type(e.data, '$.detail') = 'null' AND EXISTS (
          SELECT 1 FROM events a WHERE a.subject_kind = 'task' AND a.subject_id = s.task_id
            AND a.kind = 'task.publish-authorized' AND json_extract(a.data, '$.step') = 'observe-merge'
            AND json_extract(a.data, '$.operationId') = json_extract(e.data, '$.operationId')
            AND json_extract(a.data, '$.revision') = s.revision - 1
        ))
        OR (json_extract(e.data, '$.heldRevision') = s.revision - 1 AND EXISTS (
          SELECT 1 FROM events a WHERE a.subject_kind = 'task' AND a.subject_id = s.task_id
            AND a.kind = 'task.operator-action' AND json_extract(a.data, '$.action') = 'accept-merged'
            AND json_extract(a.data, '$.revision') = s.revision - 1
            AND json_extract(a.data, '$.number') = s.pr_number
            AND json_extract(a.data, '$.head') = s.candidate_commit
            AND json_extract(a.data, '$.mergeCommit') = json_extract(e.data, '$.mergeCommit')
        ))
      )
    ORDER BY e.rowid DESC
  `,
    )
    .all(note.goalId);
  const checks = db
    .query<{ id: string; commit: string; taskId: string; name: string }>(
      `
    SELECT c.id, c.commit_oid AS "commit", c.task_id AS taskId, c.check_name AS name
    FROM check_runs c JOIN task_stages s ON s.task_id = c.task_id
    WHERE s.goal_id = ? AND s.stage = 'done' AND c.status = 'passed' ORDER BY c.rowid DESC
  `,
    )
    .all(note.goalId);
  const mergeByTask = new Map<string, (typeof merged)[number]>();
  for (const merge of merged)
    if (!mergeByTask.has(merge.taskId)) mergeByTask.set(merge.taskId, merge);
  const criteria = note.sections["purpose-acceptance"][0]!.acceptance;
  const decisionEvidence = db.query<{
    criterionIds: string;
    criterionSource: "text" | "ask" | "none";
  }>(
    `SELECT json_extract(data, '$.criterionIds') AS criterionIds,
            json_extract(data, '$.criterionSource') AS criterionSource
     FROM events
     WHERE subject_kind = 'goal' AND subject_id = ? AND kind = 'goal.note-human-edited'
       AND json_extract(data, '$.sourceRecordId') = ?
       AND json_extract(data, '$.criterionSource') IN ('text', 'ask', 'none')
       AND json_type(data, '$.criterionIds') = 'array'`,
  );
  return [
    ...merged.map((ref) => ({ kind: "merged-pr" as const, ...ref })),
    ...checks.flatMap((ref) => {
      const merge = mergeByTask.get(ref.taskId);
      return merge?.head === ref.commit
        ? [{ kind: "check-run" as const, ...ref, mergeCommit: merge.commit }]
        : [];
    }),
    ...note.sections.decisions
      .filter(({ provenance }) => provenance.writer === "human")
      .map(({ provenance, text }) => {
        const id = provenance.sourceRecordId;
        const candidate = { kind: "human-decision" as const, id, commit: null };
        const event = decisionEvidence.get(note.goalId, id);
        if (!event) {
          const criterionIds = namedDecisionCriteria(note, text);
          return {
            ...candidate,
            criterionIds,
            criterionSource: criterionIds.length
              ? ("text" as const)
              : ("none" as const),
          };
        }
        let recorded: unknown[] = [];
        try {
          recorded = JSON.parse(event.criterionIds) as unknown[];
        } catch {
          // A malformed record links no criterion.
        }
        const criterionIds = criteria
          .filter(({ id }) => recorded.includes(id))
          .map(({ id }) => id);
        return {
          ...candidate,
          criterionIds,
          // Criteria removed since the decision leave no link.
          criterionSource: criterionIds.length
            ? event.criterionSource
            : ("none" as const),
        };
      }),
  ];
}

export async function verifyGoalCompletion(
  answer: Extract<PlannerAnswer, { kind: "complete" }>,
  candidates: ReturnType<typeof goalEvidenceCandidates>,
  main: string,
  contains: (commit: string, main: string) => Promise<boolean>,
) {
  const byId = new Map(candidates.map((ref) => [`${ref.kind}:${ref.id}`, ref]));
  const commits = new Set<string>();
  for (const criterion of answer.evidence) {
    for (const { kind, id } of criterion.refs) {
      const ref = byId.get(`${kind}:${id}`);
      if (!ref) return false;
      if (ref.kind === "human-decision") {
        if (!ref.criterionIds.includes(criterion.criterionId)) return false;
      } else {
        const commit = ref.kind === "check-run" ? ref.mergeCommit : ref.commit;
        if (commit !== main) commits.add(commit);
      }
    }
  }
  for (const commit of commits)
    if (!(await contains(commit, main))) return false;
  return true;
}

export function appendTerminalTaskNotes(
  db: Connection,
  audit: WorkflowAudit,
  goalId: string,
  taskId: string,
  reservedBy?: string,
) {
  if (conductorReserved(db, { goalId }, reservedBy)) return true;
  const note = readGoalNote(db, goalId);
  if (!note) return true;
  const archived = new Set(
    db
      .query<{ section: string }>(
        `
    SELECT DISTINCT json_extract(entry.value, '$.section') AS section
    FROM goal_note_archives a, json_each(a.entries_json) entry
    WHERE a.goal_id = ? AND json_extract(entry.value, '$.entry.provenance.taskId') = ?
  `,
      )
      .all(goalId, taskId)
      .map(({ section }) => section),
  );
  const hasHandoff =
    archived.has("findings-handoff") ||
    note.sections["findings-handoff"].some(
      ({ provenance }) => provenance.taskId === taskId,
    );
  const hasReview =
    archived.has("settled-review-findings") ||
    note.sections["settled-review-findings"].some(
      ({ provenance }) => provenance.taskId === taskId,
    );
  const hasHostRecord =
    archived.has("host-records") ||
    note.sections["host-records"]?.some(
      ({ provenance }) => provenance.taskId === taskId,
    );
  const terminal = hasHostRecord
    ? null
    : db
        .query<{ id: string; at: string; stage: "done" | "withdrawn" }>(
          `SELECT e.id, e.at, s.stage FROM events e JOIN task_stages s
             ON s.task_id = e.subject_id
           WHERE s.task_id = ? AND s.goal_id = ? AND s.stage IN (${terminalStageList})
             AND e.subject_kind = 'task' AND e.kind = 'task.stage-changed'
             AND json_extract(e.data, '$.to') = s.stage
             AND json_extract(e.data, '$.from') IS NOT s.stage
           ORDER BY e.rowid DESC LIMIT 1`,
        )
        .get(taskId, goalId);
  const progress = hasHandoff
    ? null
    : db
        .query<{
          id: string;
          executionId: string | null;
          at: string;
          text: string;
        }>(
          `
    SELECT e.id, coalesce(json_extract(e.data, '$.executionId'), (
      SELECT x.id FROM executions x WHERE x.task_id = c.task_id AND x.actor = 'Executor'
       AND x.started_at <= e.at ORDER BY x.rowid DESC LIMIT 1
    )) AS executionId, e.at, c.note AS text
    FROM v2_executor_checkpoints c JOIN events e ON e.subject_id = c.task_id
      AND e.subject_kind = 'task' AND e.kind = 'task.checkpoint-saved'
      AND json_extract(e.data, '$.attempt') = c.attempt
    WHERE c.task_id = ? AND c.note IS NOT NULL
    ORDER BY c.attempt DESC LIMIT 1
  `,
        )
        .get(taskId);
  const review = hasReview
    ? null
    : db
        .query<{
          id: string;
          executionId: string;
          at: string;
          feedback: string;
          stage: string;
        }>(
          `
    SELECT e.id, x.id AS executionId, e.at, json_extract(f.data, '$.notes') AS feedback, s.stage
    FROM events e JOIN task_stages s ON s.task_id = e.subject_id
    JOIN v2_check_evidence f ON f.task_id = s.task_id AND f.kind = 'feedback'
      AND f.revision = json_extract(e.data, '$.revision')
    JOIN executions x ON x.id = json_extract(e.data, '$.executionId')
      AND x.task_id = s.task_id AND x.actor = 'Reviewer'
    WHERE e.subject_kind = 'task' AND e.kind = 'task.review-feedback' AND s.task_id = ?
    ORDER BY e.rowid DESC LIMIT 1
  `,
        )
        .get(taskId);
  const executor: GoalNoteProvenance | undefined = progress?.executionId
    ? {
        writer: "executor",
        trust: "untrusted-data",
        sourceRecordId: progress.id,
        taskId,
        executionId: progress.executionId,
        timestampMs: Date.parse(progress.at),
      }
    : undefined;
  const finding = review?.feedback
    ?.split("\n")
    .flatMap((line) => {
      if (!line.startsWith("{")) return [];
      try {
        const record = JSON.parse(line);
        return record?.type === "ai-review" && typeof record.text === "string"
          ? [record.text]
          : [];
      } catch {
        return [];
      }
    })
    .join("\n");
  const conductor: GoalNoteProvenance | undefined =
    review && finding
      ? {
          writer: "conductor",
          trust: "ai-judgment",
          sourceRecordId: review.id,
          taskId,
          executionId: review.executionId,
          timestampMs: Date.parse(audit.at),
        }
      : undefined;
  const host: GoalNoteProvenance | undefined = terminal
    ? {
        writer: "conductor",
        trust: "host-record",
        sourceRecordId: terminal.id,
        taskId,
        executionId: null,
        timestampMs: Date.parse(terminal.at),
      }
    : undefined;
  const author = host ?? conductor ?? executor;
  if (!author) return true;
  const result = writeGoalNote(
    db,
    audit,
    goalId,
    {
      ...note.sections,
      ...(host &&
        terminal && {
          "host-records": [
            ...(note.sections["host-records"] ?? []),
            { provenance: host, stage: terminal.stage },
          ],
        }),
      "findings-handoff": executor
        ? [
            ...note.sections["findings-handoff"],
            {
              provenance: executor,
              text: progress!.text,
              adoption: null,
            },
          ]
        : note.sections["findings-handoff"],
      "settled-review-findings":
        conductor && review
          ? [
              ...note.sections["settled-review-findings"],
              {
                provenance: conductor,
                text: `Task ${review.stage === "done" ? "merged" : "withdrawn"}. Reviewer finding: ${finding}`,
                sources: [
                  {
                    provenance: {
                      writer: "reviewer",
                      trust: "ai-judgment",
                      sourceRecordId: review.id,
                      taskId,
                      executionId: review.executionId,
                      timestampMs: Date.parse(review.at),
                    },
                    adoption: null,
                  },
                ],
              },
            ]
          : note.sections["settled-review-findings"],
    },
    author,
  );
  return result.ok;
}
