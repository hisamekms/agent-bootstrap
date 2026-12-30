import { reviewedObservedPrText } from "./observed-pr.ts";
import { join } from "node:path";
import {
  IntegrationJournal,
  matchesAuthorizedPrDigests,
} from "../integration-journal.ts";
import type { OrchestratorStore } from "../local-orchestrator/store.ts";
import { v2AttemptJournalName } from "../local-orchestrator/host-outage-probe.ts";
import {
  readV2ApprovalReviewRun,
  v2CarriedRuleReviewTuple,
  type V2Task,
  type v2MergeApproval,
} from "../local-orchestrator/workflow-store.ts";

type Approval = NonNullable<ReturnType<typeof v2MergeApproval>>;

/** Undefined is legacy evidence. Null means the referenced evidence is invalid. */
export async function reviewedPrDescription(
  store: OrchestratorStore,
  directory: string,
  state: V2Task,
  approval: Approval,
): Promise<{
  digest: string | null | undefined;
  humanApproved?: true;
  reviewedObservedContent?: boolean;
  invalidRunReference?: true;
}> {
  const run = readV2ApprovalReviewRun(approval.data.aiReviewRunId);
  if (run === null) return { digest: null, invalidRunReference: true };
  const pass = store.workflowRead((db) => {
    const carried =
      approval.kind === "rule"
        ? v2CarriedRuleReviewTuple(db, state.taskId, approval)
        : null;
    return db
      .query<{
        run: unknown;
        head: string;
        base: string;
        attempt: number;
        descriptionDigest: string | null;
        prContentDigest: string | null;
      }>(
        `SELECT json_extract(data, '$.run') AS run,
          json_extract(data, '$.head') AS head,
          json_extract(data, '$.base') AS base,
          json_extract(data, '$.journalAttempt') AS attempt,
          json_extract(data, '$.prDescriptionDigest') AS descriptionDigest,
          json_extract(data, '$.prContentDigest') AS prContentDigest
        FROM events WHERE subject_id = ?1 AND subject_kind = 'task'
          AND kind = 'task.ai-review-passed'
          AND (?2 IS NULL OR json_extract(data, '$.run') = ?2)
          AND json_extract(data, '$.head') = ?3
          AND json_extract(data, '$.base') = ?4
          AND json_extract(data, '$.journalAttempt') = ?5
        ORDER BY rowid DESC LIMIT 1`,
      )
      .get(
        state.taskId,
        run ?? null,
        carried?.head ?? state.candidateCommit,
        carried?.base ?? state.baseMainCommit,
        carried?.journalAttempt ?? state.journalAttempt,
      );
  });
  const passRun = readV2ApprovalReviewRun(pass?.run);
  if (pass && !passRun) return { digest: null };
  if (!pass && run)
    return approval.kind === "human"
      ? { digest: undefined, humanApproved: true }
      : { digest: null };
  if (pass?.descriptionDigest != null) {
    const { prContentDigest } = pass;
    const number = state.prNumber;
    const reviewedObservedContent =
      prContentDigest !== null &&
      number !== null &&
      store.workflowRead(
        (db) =>
          !!reviewedObservedPrText(
            db,
            state,
            { number, head: pass.head },
            prContentDigest,
          ),
      );
    return { digest: pass.descriptionDigest, reviewedObservedContent };
  }

  // Older pass events omit the digest even when the journal already has it.
  const journal = new IntegrationJournal(
    join(
      directory,
      "integrations",
      state.taskId,
      store.workflowRead((db) =>
        v2AttemptJournalName(
          db,
          state.taskId,
          pass?.attempt ?? state.journalAttempt,
        ),
      ),
    ),
    state.taskId,
  );
  try {
    const events = await journal.read();
    const index = events.findLastIndex(
      (event) =>
        event.kind === "review.submitted" && (!pass || event.run === passRun),
    );
    const submitted = events[index];
    if (submitted?.kind !== "review.submitted")
      return !pass && approval.kind === "human"
        ? { digest: undefined, humanApproved: true }
        : { digest: events.length ? null : undefined };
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
      return !pass && approval.kind === "human" && submitted.review !== "pass"
        ? { digest: undefined, humanApproved: true }
        : { digest: null };
    if (!matchesAuthorizedPrDigests(authorized, submitted))
      return { digest: null };
    return { digest: submitted.prDescriptionDigest };
  } catch (error) {
    // Older stores and fixtures can predate the v2 journal directory.
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return {
        digest: undefined,
        ...(!pass && approval.kind === "human" && { humanApproved: true }),
      };
    return { digest: null };
  }
}
