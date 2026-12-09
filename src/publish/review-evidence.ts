import { join } from "node:path";
import {
  IntegrationJournal,
  matchesAuthorizedPrDigests,
} from "../integration-journal.ts";
import type { OrchestratorStore } from "../local-orchestrator/store.ts";
import type {
  V2Task,
  v2MergeApproval,
} from "../local-orchestrator/workflow-store.ts";

type Approval = NonNullable<ReturnType<typeof v2MergeApproval>>;

/** Undefined is legacy evidence. Null means the referenced evidence is invalid. */
export async function reviewedPrDescription(
  store: OrchestratorStore,
  directory: string,
  state: V2Task,
  approval: Approval,
): Promise<string | null | undefined> {
  const run = approval.data.aiReviewRunId ?? null;
  const carriedReview = approval.kind === "rule" && !!approval.data.carriedFrom;
  const pass = store.workflowRead((db) =>
    db
      .query<{
        run: string;
        head: string;
        base: string;
        attempt: number;
        descriptionDigest: string | null;
      }>(
        `SELECT json_extract(data, '$.run') AS run,
          json_extract(data, '$.head') AS head,
          json_extract(data, '$.base') AS base,
          json_extract(data, '$.journalAttempt') AS attempt,
          json_extract(data, '$.prDescriptionDigest') AS descriptionDigest
        FROM events WHERE subject_id = ?1 AND kind = 'task.ai-review-passed'
          AND (?2 IS NULL OR json_extract(data, '$.run') = ?2)
          AND (?3 OR (json_extract(data, '$.head') = ?4
            AND json_extract(data, '$.base') = ?5
            AND json_extract(data, '$.journalAttempt') = ?6))
        ORDER BY rowid DESC LIMIT 1`,
      )
      .get(
        state.taskId,
        run,
        Number(carriedReview),
        state.candidateCommit,
        state.baseMainCommit,
        state.journalAttempt,
      ),
  );
  if (!pass && run) return null;
  if (pass?.descriptionDigest != null) return pass.descriptionDigest;

  // Older pass events omit the digest even when the journal already has it.
  const journal = new IntegrationJournal(
    join(
      directory,
      "integrations",
      state.taskId,
      `v2-${pass?.attempt ?? state.journalAttempt}`,
    ),
    state.taskId,
  );
  try {
    const events = await journal.read();
    const index = events.findLastIndex(
      (event) =>
        event.kind === "review.submitted" && (!pass || event.run === pass.run),
    );
    const submitted = events[index];
    if (submitted?.kind !== "review.submitted")
      return events.length ? null : undefined;
    const authorized = events
      .slice(0, index)
      .findLast(({ kind }) => kind === "review.authorized");
    if (
      authorized?.kind !== "review.authorized" ||
      authorized.candidate !== (pass?.head ?? state.candidateCommit) ||
      authorized.base !== (pass?.base ?? state.baseMainCommit) ||
      authorized.digest !== submitted.digest ||
      submitted.review !== "pass"
    )
      return null;
    if (!matchesAuthorizedPrDigests(authorized, submitted)) return null;
    return submitted.prDescriptionDigest;
  } catch (error) {
    // Older stores and fixtures can predate the v2 journal directory.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return null;
  }
}
