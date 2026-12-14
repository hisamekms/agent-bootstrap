import { contentDigest } from "./model.ts";
import type { Connection, PlannerAskReference } from "./store.ts";
import type { WorkflowAudit } from "./workflow-store.ts";
import { reviewCorrectionWindowDays } from "./review-criteria.ts";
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
export type DecisionSnapshot = {
  previous: DecisionStreak[];
  candidates: DecisionCandidate[];
  acceptedUnknownVerdictCount?: number;
  acceptedUnknownVerdictTaskRefs?: string[];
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

export function decisionSnapshot(db: Connection): DecisionSnapshot {
  const now = Date.now();
  const cutoff = new Date(now - reviewCorrectionWindowDays * 86_400_000);
  const corrections = db
    .query<{ ref: string; count: number }>(
      `SELECT t.ref, count(*) AS count FROM events e
       JOIN tasks t ON t.id = e.subject_id
       WHERE e.kind = 'task.review-answer' AND e.subject_kind = 'task'
         AND json_extract(e.data, '$.attempt') = 2
         AND json_extract(e.data, '$.result') = 'accepted-unknown-verdict'
         AND e.at BETWEEN ? AND ?
       GROUP BY t.ref ORDER BY max(e.at) DESC, t.ref`,
    )
    .all(cutoff.toISOString(), new Date(now).toISOString())
    .filter(({ ref }) => /^G[1-9][0-9]*-[1-9][0-9]*$/u.test(ref));
  const acceptedUnknownVerdictCount = corrections.reduce(
    (total, { count }) => total + count,
    0,
  );
  return {
    ...(acceptedUnknownVerdictCount > 0 && {
      acceptedUnknownVerdictCount,
      acceptedUnknownVerdictTaskRefs: corrections.map(({ ref }) => ref),
    }),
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
