// origin/main e2d8851ed07e6b1d33931b256facad5e4390314f から判定本体を固定。
// import と抜き出し位置だけを調整する。現行の判定を参照しない。
import type { MergeQueueResult } from "../../src/local-orchestrator/merge-queue.ts";
import type {
  Connection,
  OrchestratorStore,
} from "../../src/local-orchestrator/store.ts";
import type { V2Task } from "../../src/local-orchestrator/workflow-store.ts";
import type { ReviewAutoMerge } from "../../src/local-orchestrator/review-tier.ts";
import {
  isTaskMergeMethod,
  type TaskMergeMethod,
} from "../../src/publish/port.ts";

export interface CheckApprovalBinding {
  readonly base: string;
  readonly head: string;
  readonly checkDefinitionVersion: string;
  readonly reviewRuleVersion: string;
}

export function matchesCheckApprovalBinding(
  approved: CheckApprovalBinding,
  current: CheckApprovalBinding,
): boolean {
  return (
    approved.base === current.base &&
    approved.head === current.head &&
    approved.checkDefinitionVersion === current.checkDefinitionVersion &&
    approved.reviewRuleVersion === current.reviewRuleVersion &&
    validCheckApprovalBinding(current)
  );
}

export function validCheckApprovalBinding(binding: CheckApprovalBinding) {
  const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  return (
    fullSha.test(binding.base) &&
    fullSha.test(binding.head) &&
    [binding.checkDefinitionVersion, binding.reviewRuleVersion].every(
      (version) => typeof version === "string" && version.trim().length > 0,
    )
  );
}

export interface ApprovalBinding {
  readonly kind: string;
  readonly head: string;
  readonly base: string;
  readonly patchId: string;
  readonly checkDefinitionVersion: string;
  readonly reviewRuleVersion: string;
}

interface QueueApprovalCandidate {
  readonly base: string;
  readonly head: string;
  readonly patchId: string;
  readonly sameIdentity: boolean;
  readonly checkDefinitionVersion: string;
  readonly reviewRuleVersion: string;
}

/** Permissive policy for future use only under human-defined low-risk conditions. */
export function carriesMergeQueueApproval(
  approval: ApprovalBinding,
  candidate: QueueApprovalCandidate,
): boolean {
  return (
    candidate.sameIdentity &&
    approval.patchId === candidate.patchId &&
    approval.checkDefinitionVersion === candidate.checkDefinitionVersion &&
    approval.reviewRuleVersion === candidate.reviewRuleVersion
  );
}

export function carriesStrictMergeQueueApproval(
  approval: ApprovalBinding,
  candidate: QueueApprovalCandidate,
): boolean {
  return (
    approval.base === candidate.base &&
    approval.head === candidate.head &&
    carriesMergeQueueApproval(approval, candidate)
  );
}

/**
 * A clean candidate reruns gate checks. It also reruns AI and human review
 * unless it has approvals and every approval carries.
 */
export function decideMergeQueueResult<T extends ApprovalBinding>(
  result: MergeQueueResult,
  {
    approvals,
    versions,
    carries = carriesStrictMergeQueueApproval,
  }: {
    readonly approvals: readonly T[];
    readonly versions: {
      readonly checkDefinition: string;
      readonly reviewRule: string;
    };
    readonly carries?: (
      approval: T,
      candidate: QueueApprovalCandidate,
    ) => boolean;
  },
): {
  readonly next: "check" | "review" | "implement" | "no-op";
  readonly carriedApprovals: readonly T[];
  readonly rerunGateChecks: boolean;
} {
  if (result.result !== "clean")
    return {
      next: result.result === "conflict" ? "implement" : "no-op",
      carriedApprovals: [],
      rerunGateChecks: false,
    };
  const candidate = {
    base: result.ontoMain,
    head: result.rebasedCommit,
    patchId: result.patchIdAfter,
    sameIdentity: result.sameIdentity,
    checkDefinitionVersion: versions.checkDefinition,
    reviewRuleVersion: versions.reviewRule,
  };
  const allCarry =
    approvals.length > 0 &&
    approvals.every((approval) => carries(approval, candidate));
  return {
    next: allCarry ? "check" : "review",
    carriedApprovals: allCarry ? [...approvals] : [],
    rerunGateChecks: true,
  };
}

export function v2PlannedVerificationDigest(db: Connection, taskId: string) {
  return db
    .query<{ digest: string }>(
      `SELECT json_extract(data, '$.verificationDigest') AS digest
     FROM events WHERE subject_kind = 'task' AND subject_id = ?
       AND kind = 'task.verification-pinned' ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId)?.digest;
}

// Retries can advance the journal attempt while keeping the pinned candidate.
// A new base or head must come from a clean rebase to keep this lineage.
export function v2CheckApprovalLineage(
  db: Connection,
  state: V2Task,
  approvalId: string,
  source: Pick<CheckApprovalBinding, "base" | "head">,
  sourceAttempt: number,
) {
  const transitions = db
    .query<{ data: string }>(
      `SELECT next.data FROM events approval JOIN events next
       ON next.subject_kind = 'task' AND next.subject_id = approval.subject_id
       AND next.rowid > approval.rowid AND next.kind = 'task.stage-changed'
     WHERE approval.id = ? AND approval.subject_id = ?
     ORDER BY next.rowid`,
    )
    .all(approvalId, state.taskId);
  let { base, head } = source;
  let attempt = sourceAttempt;
  let rebased = false;
  for (const { data } of transitions) {
    const next = JSON.parse(data);
    if (next.base === base && next.candidate === head) {
      if (!Number.isSafeInteger(next.attempt) || next.attempt < attempt) return;
      attempt = next.attempt;
      continue;
    }
    if (
      next.reason !== "clean-rebase" ||
      next.to !== "check" ||
      next.base === base ||
      typeof next.base !== "string" ||
      typeof next.candidate !== "string" ||
      next.attempt !== attempt + 1
    )
      return;
    base = next.base;
    head = next.candidate;
    attempt = next.attempt;
    rebased = true;
  }
  if (
    base === state.baseMainCommit &&
    head === state.candidateCommit &&
    attempt === state.journalAttempt
  )
    return rebased ? "rebase" : "same";
}

export function v2ApprovedChecks(db: Connection, state: V2Task) {
  const row = db
    .query<{ id: string; data: string }>(
      `SELECT a.id, a.data FROM events a WHERE a.subject_kind = 'task'
      AND a.subject_id = ? AND a.kind = 'task.operator-action'
      AND json_extract(a.data, '$.action') IN ('approve-checks', 'reject-checks')
      AND NOT EXISTS (
        SELECT 1 FROM events later WHERE later.subject_kind = 'task'
        AND later.subject_id = a.subject_id AND later.rowid > a.rowid
        AND later.kind = 'task.check-approval-required'
      )
      ORDER BY a.rowid DESC LIMIT 1`,
    )
    .get(state.taskId);
  if (!row) return;
  const action = JSON.parse(row.data);
  if (action.action !== "approve-checks" || !action.checkApproval) return;
  const binding: CheckApprovalBinding = action.checkApproval;
  const lineage = v2CheckApprovalLineage(
    db,
    state,
    row.id,
    binding,
    action.journalAttempt,
  );
  if (lineage) return { approvalId: row.id, binding, lineage };
}

export function v2ChecksCurrent(
  db: Connection,
  state: V2Task,
  versions: { checkVersion: string | null; verificationVersion?: string },
) {
  return (
    !!versions.checkVersion &&
    versions.checkVersion === state.checkDigest &&
    (versions.verificationVersion === undefined ||
      versions.verificationVersion ===
        v2PlannedVerificationDigest(db, state.taskId))
  );
}

type MergeVersions = {
  checkVersion: string | null;
  verificationVersion?: string;
  reviewRulesVersion: string;
  tierRule?: ReviewAutoMerge;
  humanPathPolicyUnavailable?: boolean;
  goalAutoMerge?: { method: string; revision: number };
};

type ApprovalData = ReturnType<typeof v2MergeTuple> & {
  goalAutoMergeRevision?: number;
  patchId?: string;
  aiReviewRunId?: string;
  sampleRate?: number;
  humanReasons?: string[];
  carriedFrom?: string;
};

export function v2LatestReviewDecision(db: Connection, taskId: string) {
  const row = db
    .query<{
      id: string;
      kind: string;
      data: string;
      ready: number;
    }>(
      `SELECT a.id, a.kind, a.data, EXISTS (
       SELECT 1 FROM events r WHERE r.subject_id = a.subject_id
         AND r.kind = 'task.merge-ready' AND json_extract(r.data, '$.approvalId') = a.id
     ) AS ready FROM events a
     WHERE a.subject_id = ? AND (
       a.kind = 'task.rule-approval' OR a.kind = 'task.approval-invalidated' OR
       (a.kind = 'task.operator-action' AND json_extract(a.data, '$.action') IN ('approve', 'revise', 'rebuild', 'withdraw'))
     ) ORDER BY a.rowid DESC LIMIT 1`,
    )
    .get(taskId);
  if (!row) return null;
  return {
    id: row.id,
    ready: row.ready,
    kind:
      row.kind === "task.rule-approval"
        ? ("rule" as const)
        : ("human" as const),
    data: JSON.parse(row.data) as ApprovalData & {
      action?: string;
      changed?: string[];
      tuple?: ReturnType<typeof v2MergeTuple>;
      origin?: string;
      answerer?: { kind: string; rule?: string; carried?: true };
    },
  };
}

export function v2MergeApproval(
  db: Connection,
  state: V2Task,
  versions: MergeVersions,
  observedRuleApprovalId?: string,
) {
  if (
    state.stage !== "merge-queue" ||
    !state.prNumber ||
    !v2ChecksCurrent(db, state, versions)
  )
    return null;
  const approval = v2LatestReviewDecision(db, state.taskId);
  if (!approval) return null;
  const { data } = approval;
  if (approval.kind === "rule") {
    if (
      data.answerer?.kind !== "rule" ||
      data.answerer.rule !== "ai-tier" ||
      versions.tierRule?.mode !== "ai-tier" ||
      versions.humanPathPolicyUnavailable ||
      (observedRuleApprovalId !== undefined
        ? approval.id !== observedRuleApprovalId
        : state.collisions > 0 ||
          !isTaskMergeMethod(versions.goalAutoMerge?.method) ||
          data.goalAutoMergeRevision !== versions.goalAutoMerge?.revision)
    )
      return null;
  } else if (
    data.action !== "approve" ||
    data.answerer?.kind !== "human" ||
    (data.origin !== "cli" && data.origin !== "operator-ui")
  )
    return null;
  const tuple = v2MergeTuple(state, versions.reviewRulesVersion);
  return (Object.keys(tuple) as (keyof typeof tuple)[]).every(
    (key) => data[key] === tuple[key],
  )
    ? approval
    : null;
}

function v2RebaseApprovalEvidence(db: Connection, state: V2Task) {
  return db
    .query<{ approvalId: string | null; humanApproval: number | null }>(
      `SELECT json_extract(data, '$.carryApprovalId') AS approvalId,
        json_extract(data, '$.humanApproval') AS humanApproval
    FROM events WHERE subject_id = ? AND kind = 'task.base-updated'
      AND json_extract(data, '$.base') = ? AND json_extract(data, '$.head') = ?
      AND json_extract(data, '$.journalAttempt') = ?
    ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.baseMainCommit,
      state.candidateCommit,
      state.journalAttempt,
    );
}

export function v2RebaseRequiresHumanReview(db: Connection, state: V2Task) {
  return v2RebaseApprovalEvidence(db, state)?.humanApproval === 1;
}

export function v2RebaseApprovalSource(db: Connection, state: V2Task) {
  const row = v2RebaseApprovalEvidence(db, state);
  if (!row?.approvalId) return null;
  const approval = v2LatestReviewDecision(db, state.taskId);
  return approval?.id === row.approvalId ? approval : null;
}

export function v2MergeTuple(state: V2Task, reviewRulesVersion: string) {
  return {
    base: state.baseMainCommit,
    head: state.candidateCommit,
    checkVersion: state.checkDigest,
    reviewRulesVersion,
    prNumber: state.prNumber,
    journalAttempt: state.journalAttempt,
  };
}

export function v2HumanMergeAuthorization(
  db: Connection,
  taskId: string,
  approval: { id: string; data: ReturnType<typeof v2MergeTuple> },
) {
  const { data: tuple } = approval;
  return db
    .query<{
      id: string;
      method: TaskMergeMethod;
      reviewDigest: string;
      origin: "cli" | "operator-ui";
      carriedFrom: string | null;
    }>(
      `SELECT id, json_extract(data, '$.method') AS method,
        json_extract(data, '$.origin') AS origin,
        json_extract(data, '$.reviewDigest') AS reviewDigest,
        json_extract(data, '$.carriedFrom') AS carriedFrom
      FROM events WHERE subject_id = ? AND kind = 'task.merge-authorized'
        AND json_extract(data, '$.answerer.kind') = 'human'
        AND json_extract(data, '$.origin') IN ('cli', 'operator-ui')
        AND json_extract(data, '$.approvalId') = ?
        AND json_extract(data, '$.method') IN ('squash', 'merge')
        AND json_extract(data, '$.tuple.base') = ?
        AND json_extract(data, '$.tuple.head') = ?
        AND json_extract(data, '$.tuple.prNumber') = ?
        AND json_extract(data, '$.tuple.journalAttempt') = ?
        AND json_extract(data, '$.tuple.checkVersion') = ?
        AND json_extract(data, '$.tuple.reviewRulesVersion') = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      taskId,
      approval.id,
      tuple.base,
      tuple.head,
      tuple.prNumber,
      tuple.journalAttempt,
      tuple.checkVersion,
      tuple.reviewRulesVersion,
    );
}

export function v2MergeAuthorization(
  db: Connection,
  state: V2Task,
  versions: Parameters<typeof v2MergeApproval>[2],
  approval = v2MergeApproval(db, state, versions),
  humanOnly = false,
) {
  if (!approval) return null;
  const human = v2HumanMergeAuthorization(db, state.taskId, approval);
  if (human)
    return {
      ...human,
      trigger:
        human.carriedFrom === null
          ? ("human" as const)
          : ("carried-human" as const),
    };
  if (humanOnly || !isTaskMergeMethod(versions.goalAutoMerge?.method))
    return null;
  const { revision, method } = versions.goalAutoMerge!;
  const trigger =
    approval.kind === "rule" ? ("rule" as const) : ("goal-auto-merge" as const);
  return {
    id: `${trigger}:${approval.id}:${revision}`,
    method: method as TaskMergeMethod,
    trigger,
    goalAutoMergeRevision: revision,
  };
}

// 各呼び出し元の判定を、設定・状態の取得から切り離して固定する。
export function v2CheckGateEvidence(db: Connection, state: V2Task) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM events WHERE subject_id = ? AND kind = 'task.checks-passed'
      AND json_extract(data, '$.head') = ? AND json_extract(data, '$.base') = ?
      AND json_extract(data, '$.checkDefinitionVersion') = ?
      ORDER BY rowid DESC LIMIT 1`,
    )
    .get(
      state.taskId,
      state.candidateCommit,
      state.baseMainCommit,
      state.checkDigest,
    );
  return row
    ? (JSON.parse(row.data) as CheckApprovalBinding & {
        configVersion: string;
        approvalRequired: boolean;
        gates: string[];
        skippedGates?: string[];
      })
    : null;
}

export function checkVersionFromGates(
  evidence: ReturnType<typeof v2CheckGateEvidence>,
  current: { configVersion: string },
  reviewRulesVersion: string,
  state: V2Task,
) {
  const checkVersion =
    evidence?.gates.length &&
    evidence.configVersion === current.configVersion &&
    evidence.reviewRuleVersion === reviewRulesVersion
      ? state.checkDigest
      : null;
  return checkVersion;
}

export function legacyCheckVersion(
  legacy: { checkVersion: string | null },
  checkedUnder: string | null | undefined,
  reviewRulesVersion: string,
) {
  return {
    ...legacy,
    ...(checkedUnder &&
      checkedUnder !== reviewRulesVersion && { checkVersion: null }),
  }.checkVersion;
}

export function checkRequestConfigurationCurrent(
  checkApproval: Pick<
    CheckApprovalBinding,
    "base" | "head" | "reviewRuleVersion"
  > & {
    configVersion: string;
  },
  checkConfiguration: object,
  reviewRulesVersion: string,
  pinnedCheckConfiguration: (
    configuration: object,
    base: string,
    head: string,
  ) => { configVersion: string },
) {
  const checkConfigurationCurrent =
    checkApproval.reviewRuleVersion === reviewRulesVersion &&
    pinnedCheckConfiguration(
      checkConfiguration,
      checkApproval.base,
      checkApproval.head,
    ).configVersion === checkApproval.configVersion;
  return checkConfigurationCurrent;
}

export function canSendMerge(
  db: Connection,
  state: V2Task,
  currentVersions: Parameters<typeof v2MergeApproval>[2],
  store: { getGoal(id: string): { status: string } | undefined },
  approval: { id: string },
  authorization: { id: string },
) {
  const currentApproval = v2MergeApproval(db, state, currentVersions);
  if (
    store.getGoal(state.goalId)?.status !== "active" ||
    currentApproval?.id !== approval.id ||
    currentApproval.ready !== 1 ||
    v2MergeAuthorization(db, state, currentVersions, currentApproval)?.id !==
      authorization.id
  ) {
    return false;
  }
  return true;
}

export class LegacyApprovalStore {
  v2ApprovalVoided(db: Connection, state: V2Task) {
    return this.#v2ApprovalVoided(db, state);
  }

  #v2ApprovalVoided(db: Connection, state: V2Task) {
    const latest = v2LatestReviewDecision(db, state.taskId)?.data;
    return (
      latest?.changed?.includes("goalAutoMergeRevision") &&
      latest.tuple?.journalAttempt === state.journalAttempt &&
      latest.tuple?.head === state.candidateCommit &&
      latest.tuple?.base === state.baseMainCommit
    );
  }

  v2RuleRevisionChanged(db: Connection, state: V2Task, goalRevision: number) {
    const latest = v2LatestReviewDecision(db, state.taskId);
    return (
      latest?.kind === "rule" &&
      latest.data.goalAutoMergeRevision !== goalRevision
    );
  }

  v2CarryApproval(
    db: Connection,
    state: V2Task,
    versions: ReturnType<OrchestratorStore["v2MergeVersions"]>,
  ) {
    const source = v2RebaseApprovalSource(db, state);
    if (
      source?.kind !== "rule" ||
      !source.data.aiReviewRunId ||
      source.data.patchId !== state.patchId ||
      source.data.checkVersion !== state.checkDigest ||
      source.data.reviewRulesVersion !== versions.reviewRulesVersion ||
      source.data.goalAutoMergeRevision !== versions.goalAutoMerge.revision ||
      !isTaskMergeMethod(versions.goalAutoMerge.method) ||
      versions.tierRule.mode !== "ai-tier" ||
      !versions.pinnedChecks ||
      versions.humanPathPolicyUnavailable ||
      !v2ChecksCurrent(db, state, versions)
    )
      return null;
    return source;
  }
}
