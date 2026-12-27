import { acceptedUnknownVerdictRefLimit } from "./review-criteria.ts";
import { terminalStageList } from "./terminal-stages.ts";
import { contentDigest } from "./model.ts";
import { plannerQuestionCandidateCategory } from "./executor-question.ts";
import type { PlannerQuestionGrounding } from "./question-schema.ts";
import type { Connection, PlannerAskReference } from "./store.ts";
import type { WorkflowAudit } from "./workflow-store.ts";
import {
  decisionAskCardSchema,
  type DecisionAskCard,
} from "./decision-ask-card.ts";

export const decisionTypes = decisionAskCardSchema.properties.type.enum;
export type DecisionType = DecisionAskCard["type"];
export type HumanDecision =
  | { kind: "Y" }
  | { kind: "N"; destination: string }
  | { kind: "choice"; label: string }
  | { kind: "other" };
export type DecisionStreak = {
  type: DecisionType;
  answer: HumanDecision;
  count: number;
};
export type DecisionCandidate = DecisionStreak & { id: string };
export type AdoptedDecisionRule = DecisionCandidate & { adoptedAt: string };
type PlannerQuestionCandidate = {
  id: string;
  taskId: string;
  taskRef: string;
  basis: PlannerQuestionGrounding["basis"];
  digest: string;
  questionText: string;
  text: string;
};
export type DecisionSnapshot = {
  previous: DecisionStreak[];
  candidates: DecisionCandidate[];
  plannerQuestionCandidates?: PlannerQuestionCandidate[];
  acceptedUnknownVerdictCount?: number;
  acceptedUnknownVerdictTaskCount?: number;
  acceptedUnknownVerdictUnlinkedEventCount?: number;
  acceptedUnknownVerdictTaskRefs?: string[];
  acceptedUnknownVerdictThrough?: string;
};
export type ScopeDecisionTarget =
  | ({ kind: "goal"; id: string } & PlannerAskReference)
  | { kind: "task"; id: string; questionId: string; revision: number };

export function validDecisionDestination(value: unknown): value is string {
  // Leave room for the question reference and metadata in the journal event.
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) &&
    Buffer.byteLength(JSON.stringify(value)) <= 3000
  );
}

const candidateCategory = "human-decision-repeat";

export const decisionHistoryIndex = `
  CREATE INDEX IF NOT EXISTS events_human_decision_type
    ON events(json_extract(data, '$.type')) WHERE kind = 'decision.human-answered';
  CREATE INDEX IF NOT EXISTS events_human_decision_candidate
    ON events(json_extract(data, '$.category')) WHERE kind = 'policy.gray-allowed';
  CREATE INDEX IF NOT EXISTS events_review_answer_result
    ON events(json_extract(data, '$.result')) WHERE kind = 'task.review-answer';
`;

function latestDecision(db: Connection, type: DecisionType) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE kind = 'decision.human-answered'
       AND json_extract(data, '$.type') = ? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(type);
  return row ? (JSON.parse(row.data) as DecisionStreak) : null;
}

export function classifyDecision(
  card: DecisionAskCard,
  text: string,
  plannerOptions?: readonly { label: string; text: string }[],
  selectedLabel?: string | null,
): HumanDecision {
  if (card.type === "scope-add") {
    const [heading, ...paths] = text.split("\n");
    if (
      heading === "追加するパス" &&
      paths.length > 0 &&
      paths.every((path) => card.paths?.includes(path))
    )
      return { kind: "Y" };
  } else if (selectedLabel !== null) {
    const options = card.options.filter(
      ({ label, outcome }) =>
        (selectedLabel === undefined || selectedLabel === label) &&
        (plannerOptions
          ? plannerOptions.some(
              (option) =>
                option.label === label && text === `${label}: ${option.text}`,
            )
          : text === label || text === `${label}: ${outcome}`),
    );
    if (options.length === 1)
      return { kind: "choice", label: options[0]!.label };
  }
  return { kind: "other" };
}

type DecisionSource = {
  kind: "goal" | "task";
  id: string;
  questionId: string;
  origin: "cli" | "operator-ui";
};

export function recordHumanDecision(
  db: Connection,
  audit: WorkflowAudit,
  source: DecisionSource,
  type: DecisionType,
  answer: HumanDecision,
) {
  // A scope refusal leaves the question open. Repeated submissions of that
  // question must not create evidence of several independent decisions.
  if (answer.kind === "N") {
    const prior = db
      .query<{ destination: string }>(
        `SELECT json_extract(data, '$.answer.destination') AS destination
       FROM events WHERE subject_id = ? AND kind = 'decision.human-answered'
         AND json_extract(data, '$.questionId') = ?
         AND json_extract(data, '$.answer.kind') = 'N'
       ORDER BY rowid DESC LIMIT 1`,
      )
      .get(source.id, source.questionId);
    if (prior?.destination === answer.destination) return;
  }
  const previous = latestDecision(db, type);
  const count =
    answer.kind !== "other" &&
    previous &&
    contentDigest(previous.answer) === contentDigest(answer)
      ? previous.count + 1
      : 1;
  const streak = { type, answer, count };
  const eventId = audit.append(
    "decision.human-answered",
    source.kind,
    source.id,
    {
      ...streak,
      questionId: source.questionId,
      origin: source.origin,
    },
  );
  if (count !== 3) return;
  const id = contentDigest({ type, answer });
  if (
    db
      .query(
        `SELECT 1 FROM events WHERE subject_id = ? AND kind = 'policy.gray-allowed'
         AND json_extract(data, '$.category') = ?`,
      )
      .get(id, candidateCategory)
  )
    return;
  audit.append("policy.gray-allowed", "project", id, {
    ...streak,
    category: candidateCategory,
    reason:
      "The same answer was recorded three times in a row for this question type.",
    subject: { kind: source.kind, id: source.id },
    answerEventId: eventId,
  });
}

const acceptedUnknownVerdict = `
  e.kind = 'task.review-answer' AND e.subject_kind = 'task'
  AND json_extract(e.data, '$.attempt') = 2
  AND json_extract(e.data, '$.result') = 'accepted-unknown-verdict'
`;
const reviewCorrectionsSubject = "review-corrections";

function lastSeenCorrection(db: Connection): number {
  // Persist an event ID rather than a SQLite rowid, which is local to the DB.
  return (
    db
      .query<{ position: number }>(
        `SELECT e.rowid AS position FROM events e WHERE e.id = (
           SELECT json_extract(data, '$.throughEventId') FROM events
           WHERE subject_id = ? AND subject_kind = 'project'
             AND kind = 'decision.review-corrections-seen'
           ORDER BY rowid DESC LIMIT 1
         )`,
      )
      .get(reviewCorrectionsSubject)?.position ?? 0
  );
}

export function markReviewCorrectionsSeen(
  db: Connection,
  audit: WorkflowAudit,
  through: string,
): boolean {
  const entry = db
    .query<{ position: number; at: string }>(
      `SELECT e.rowid AS position, at FROM events e WHERE e.id = ? AND ${acceptedUnknownVerdict}`,
    )
    .get(through);
  if (!entry) return false;
  if (entry.position > lastSeenCorrection(db))
    audit.append(
      "decision.review-corrections-seen",
      "project",
      reviewCorrectionsSubject,
      { throughEventId: through, throughAt: entry.at, origin: "operator-ui" },
    );
  return true;
}

function unseenReviewCorrections(db: Connection) {
  const after = lastSeenCorrection(db);
  const { count, through } = db
    .query<{ count: number; through: string | null }>(
      `WITH unseen AS (
       SELECT count(*) AS count, max(e.rowid) AS last FROM events e
       WHERE ${acceptedUnknownVerdict} AND e.rowid > ?
     )
     SELECT unseen.count, e.id AS through FROM unseen
     LEFT JOIN events e ON e.rowid = unseen.last`,
    )
    .get(after)!;
  if (through === null) return {};
  const refs = db
    .query<{ ref: string | null; eventCount: number }>(
      `SELECT t.ref, count(*) AS eventCount FROM events e
     LEFT JOIN tasks t ON t.id = e.subject_id
     WHERE ${acceptedUnknownVerdict} AND e.rowid > ?
     GROUP BY t.ref ORDER BY max(e.rowid) DESC`,
    )
    .iterate(after);
  const taskRefs: string[] = [];
  let taskCount = 0;
  let unlinkedEventCount = 0;
  for (const { ref, eventCount } of refs) {
    if (
      typeof ref === "string" &&
      ref.length <= 200 &&
      /^G[1-9][0-9]*-[1-9][0-9]*$/u.test(ref)
    ) {
      taskCount++;
      if (taskRefs.length < acceptedUnknownVerdictRefLimit) taskRefs.push(ref);
    } else {
      unlinkedEventCount += eventCount;
    }
  }
  return {
    acceptedUnknownVerdictCount: count,
    acceptedUnknownVerdictTaskCount: taskCount,
    acceptedUnknownVerdictUnlinkedEventCount: unlinkedEventCount,
    acceptedUnknownVerdictTaskRefs: taskRefs,
    acceptedUnknownVerdictThrough: through,
  };
}

export function decisionSnapshot(db: Connection): DecisionSnapshot {
  return db
    .transaction(() => {
      const plannerQuestionCandidates = db
        .query<PlannerQuestionCandidate>(
          `SELECT c.id, t.id AS taskId, t.ref AS taskRef,
                json_extract(c.data, '$.basis') AS basis,
                json_extract(c.data, '$.digest') AS digest,
                json_extract(c.data, '$.questionText') AS questionText,
                json_extract(a.data, '$.text') AS text
         FROM events c JOIN tasks t ON c.subject_kind = 'task' AND t.id = c.subject_id
         JOIN task_stages s ON s.task_id = t.id
         JOIN events a ON a.subject_kind = 'task' AND a.subject_id = t.id
           AND a.kind = 'task.question-answered' AND json_extract(a.data, '$.writer') = 'planner'
           AND json_extract(a.data, '$.grayId') = c.id
         WHERE c.kind = 'policy.gray-allowed' AND json_extract(c.data, '$.category') = ?
           AND s.stage NOT IN (${terminalStageList})
           AND NOT EXISTS (
             SELECT 1 FROM events m WHERE m.subject_kind = 'task' AND m.subject_id = t.id
               AND m.kind = 'task.publish-result'
               AND json_extract(m.data, '$.step') = 'observe-merge'
               AND json_extract(m.data, '$.state') = 'merged'
           )
         ORDER BY c.rowid DESC LIMIT 50`,
        )
        .all(plannerQuestionCandidateCategory);
      return {
        ...(plannerQuestionCandidates.length > 0 && {
          plannerQuestionCandidates,
        }),
        ...unseenReviewCorrections(db),
        previous: decisionTypes.flatMap((type) => {
          const row = latestDecision(db, type);
          return row ? [{ type, answer: row.answer, count: row.count }] : [];
        }),
        candidates: db
          .query<{ id: string; data: string }>(
            `SELECT c.subject_id AS id, c.data FROM events c
         WHERE c.kind = 'policy.gray-allowed' AND json_extract(c.data, '$.category') = ?
         AND NOT EXISTS (
           SELECT 1 FROM events r WHERE r.subject_id = c.subject_id
             AND r.kind = 'decision.candidate-reviewed'
         ) ORDER BY c.rowid LIMIT 50`,
          )
          .all(candidateCategory)
          .map(({ id, data }) => {
            const { type, answer, count } = JSON.parse(data) as DecisionStreak;
            return { id, type, answer, count };
          }),
      };
    })
    .deferred();
}

export function adoptedDecisionRules(db: Connection): AdoptedDecisionRule[] {
  return db
    .query<{ id: string; data: string; adoptedAt: string }>(
      `SELECT c.subject_id AS id, c.data, r.at AS adoptedAt
       FROM events c JOIN events r ON r.subject_id = c.subject_id
       WHERE c.kind = 'policy.gray-allowed' AND json_extract(c.data, '$.category') = ?
         AND r.kind = 'decision.candidate-reviewed' AND json_extract(r.data, '$.decision') = 'adopt'
         AND NOT EXISTS (
           SELECT 1 FROM events x WHERE x.subject_id = c.subject_id
             AND x.kind = 'decision.candidate-removed'
         )
       ORDER BY r.rowid DESC`,
    )
    .all(candidateCategory)
    .map(({ id, data, adoptedAt }) => {
      const { type, answer, count } = JSON.parse(data) as DecisionStreak;
      return { id, type, answer, count, adoptedAt };
    });
}

export function reviewDecisionCandidate(
  db: Connection,
  audit: WorkflowAudit,
  id: string,
  decision: "adopt" | "reject" | "remove",
) {
  const candidate = db
    .query<{ kind: string; data: string }>(
      `SELECT kind, data FROM events WHERE subject_id = ?
       AND (kind IN ('decision.candidate-reviewed', 'decision.candidate-removed')
         OR (kind = 'policy.gray-allowed' AND json_extract(data, '$.category') = ?))
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(id, candidateCategory);
  if (!candidate) return false;
  if (candidate.kind === "decision.candidate-removed")
    return decision === "remove";
  if (decision === "remove") {
    if (
      candidate.kind !== "decision.candidate-reviewed" ||
      JSON.parse(candidate.data).decision !== "adopt"
    )
      return false;
    audit.append("decision.candidate-removed", "project", id, {
      origin: "operator-ui",
    });
    return true;
  }
  if (candidate.kind === "decision.candidate-reviewed")
    return JSON.parse(candidate.data).decision === decision;
  audit.append("decision.candidate-reviewed", "project", id, {
    decision,
    origin: "operator-ui",
  });
  return true;
}
