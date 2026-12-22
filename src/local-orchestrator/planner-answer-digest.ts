import {
  plannerQuestionGroundingFields,
  type PlannerQuestionGrounding,
} from "./question-schema.ts";
import type { Connection } from "./store.ts";

export type PlannerAnswerDigestRow = {
  basis: PlannerQuestionGrounding["basis"];
  answered: number;
  overturned: number;
  askHuman: boolean;
};

export function readPlannerAnswerDigest(
  db: Connection,
  previousPosition: number | null,
  firstSince: string,
): PlannerAnswerDigestRow[] {
  // Use journal order after the first digest. A recent overturn can refer to an older answer.
  const counts = db
    .query<{
      basis: string;
      answered: number;
      overturned: number;
      askHuman: number;
    }>(
      `WITH recent AS (
        SELECT id, kind, subject_id, data FROM events
        WHERE rowid > coalesce(?1, 0) AND (?1 IS NOT NULL OR at >= ?2)
          AND subject_kind = 'task'
          AND kind IN ('task.question-answered', 'decision.planner-overturned')
      ), activity AS (
        SELECT id AS answer_id, subject_id, kind FROM recent
        WHERE kind = 'task.question-answered'
        UNION ALL
        SELECT json_extract(data, '$.answerEventId'), subject_id, kind FROM recent
        WHERE kind = 'decision.planner-overturned'
      ), counts AS (
        SELECT json_extract(g.data, '$.basis') AS basis,
          count(DISTINCT CASE WHEN r.kind = 'task.question-answered' THEN a.id END) AS answered,
          count(DISTINCT CASE WHEN r.kind = 'decision.planner-overturned' THEN a.id END) AS overturned
        FROM activity r JOIN events a ON a.id = r.answer_id AND a.subject_id = r.subject_id
        JOIN events g ON g.id = json_extract(a.data, '$.grayId')
        WHERE a.subject_kind = 'task' AND a.kind = 'task.question-answered'
          AND g.kind = 'policy.gray-allowed'
        GROUP BY basis
      )
      SELECT c.*, coalesce((
        SELECT json_extract(data, '$.askHuman') = 1 FROM events
        WHERE subject_kind = 'project' AND kind = 'project.planner-question-routing-set'
          AND json_extract(data, '$.basis') = c.basis
        ORDER BY rowid DESC LIMIT 1
      ), 0) AS askHuman FROM counts c`,
    )
    .all(previousPosition, firstSince);
  return plannerQuestionGroundingFields.basis.enum.flatMap((basis) => {
    const count = counts.find((row) => row.basis === basis);
    return count ? [{ ...count, basis, askHuman: count.askHuman === 1 }] : [];
  });
}
