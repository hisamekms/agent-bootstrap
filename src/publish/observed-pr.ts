import { pullRequestContentDigest } from "./pr-content.ts";
import type { Connection } from "../local-orchestrator/store.ts";
import type { V2Task } from "../local-orchestrator/workflow-store.ts";

type PrIdentity = { number: number; head: string };

export type ObservedPrText = {
  title: string;
  body: string;
  digest: string;
};

export function lastPublishedPrContent(
  db: Connection,
  taskId: string,
  number: number,
  head: string,
) {
  return db
    .query<{ digest: string; sequence: number }>(
      `SELECT json_extract(data, '$.content') AS digest, rowid AS sequence
    FROM events WHERE subject_id = ?1 AND kind = 'task.publish-result'
      AND json_extract(data, '$.step') IN ('create-pr', 'update-pr')
      AND json_extract(data, '$.number') = ?2
      AND json_extract(data, '$.head') = ?3
    ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId, number, head);
}

export function latestObservedPrText(db: Connection, state: V2Task) {
  if (state.prNumber === null || state.candidateCommit === null) return null;
  const lastPublish = lastPublishedPrContent(
    db,
    state.taskId,
    state.prNumber,
    state.candidateCommit,
  );
  const latest = db
    .query<ObservedPrText & { kind: string }>(
      `SELECT kind, json_extract(data, '$.title') AS title,
      json_extract(data, '$.body') AS body,
      json_extract(data, '$.digest') AS digest
    FROM events WHERE subject_id = ?
      AND kind IN ('task.pr-content-observed', 'task.pr-content-restored')
      AND json_extract(data, '$.number') = ?
      AND json_extract(data, '$.head') = ?
      AND rowid > ?
    ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.prNumber,
      state.candidateCommit,
      lastPublish?.sequence ?? 0,
    );
  if (latest?.kind !== "task.pr-content-observed") return null;
  const { title, body, digest } = latest;
  return { title, body, digest };
}

export function reviewedObservedPrText(
  db: Connection,
  state: V2Task,
  pr: PrIdentity,
  digest: string,
) {
  return db
    .query<ObservedPrText & { current: number }>(
      `SELECT json_extract(observed.data, '$.title') AS title,
      json_extract(observed.data, '$.body') AS body, ?4 AS digest,
      coalesce(max(json_extract(pass.data, '$.journalAttempt') = ?6
        AND json_extract(pass.data, '$.base') = ?5), 0) AS current
    FROM events observed JOIN events pass ON pass.subject_id = observed.subject_id
      AND pass.kind = 'task.ai-review-passed'
      AND pass.rowid > observed.rowid
      AND json_extract(pass.data, '$.head') = ?3
      AND json_extract(pass.data, '$.prContentDigest') = ?4
    WHERE observed.subject_id = ?1 AND observed.kind = 'task.pr-content-observed'
      AND json_extract(observed.data, '$.number') = ?2
      AND json_extract(observed.data, '$.head') = ?3
      AND json_extract(observed.data, '$.digest') = ?4
    GROUP BY title, body ORDER BY max(observed.rowid) DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      pr.number,
      pr.head,
      digest,
      state.baseMainCommit,
      state.journalAttempt,
    );
}

// A branch push leaves the previous candidate's PR text in place until the
// new head is ready. After that, matching historical text can be a new edit.
export function wasPrContentOnOlderHead(
  db: Connection,
  taskId: string,
  pr: PrIdentity,
  digest: string,
) {
  const ready = db
    .query(
      `SELECT 1 FROM events WHERE subject_id = ?1
      AND CASE WHEN kind = 'task.publish-ready' THEN
        json_extract(data, '$.number') = ?2
        AND json_extract(data, '$.head') = ?3
      END
    LIMIT 1`,
    )
    .get(taskId, pr.number, pr.head);
  if (ready) return false;
  const match = db
    .query(
      `SELECT 1 FROM events WHERE subject_id = ?1
      AND CASE WHEN kind IN ('task.pr-content-observed', 'task.publish-ready', 'task.publish-result') THEN
        json_extract(data, '$.number') = ?2
        AND json_extract(data, '$.head') != ?3
        AND (
          (kind = 'task.pr-content-observed' AND json_extract(data, '$.digest') = ?4)
          OR (kind = 'task.publish-ready' AND json_extract(data, '$.prContentDigest') = ?4)
          OR (kind = 'task.publish-result'
            AND json_extract(data, '$.step') IN ('create-pr', 'update-pr')
            AND json_extract(data, '$.content') = ?4)
        )
      END
    LIMIT 1`,
    )
    .get(taskId, pr.number, pr.head, digest);
  if (match) return true;
  // Older observed edits were hashed before body line endings were normalized.
  return db
    .query<{ title: string; body: string }>(
      `SELECT json_extract(data, '$.title') AS title,
        json_extract(data, '$.body') AS body
      FROM events WHERE subject_id = ?1
        AND CASE WHEN kind = 'task.pr-content-observed' THEN
          json_extract(data, '$.number') = ?2
          AND json_extract(data, '$.head') != ?3
          AND instr(json_extract(data, '$.body'), char(13)) > 0
        END`,
    )
    .all(taskId, pr.number, pr.head)
    .some(
      ({ title, body }) => pullRequestContentDigest(title, body) === digest,
    );
}
