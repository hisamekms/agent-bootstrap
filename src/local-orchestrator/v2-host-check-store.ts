import {
  blockedHostCheckHold,
  type HostCheckBlock,
} from "../generated/domain/Workflow.ts";
import {
  matchesCheckApprovalBinding,
  validCheckApprovalBinding,
  type CheckApprovalBinding,
} from "./check-approval.ts";
import type { CheckRunStart } from "./check-runner.ts";
import { decideTaskFlowChange, taskFlowFromAnyState } from "./conductor.ts";
import { matchesHostCheckCarryOver } from "./host-check-carry-over.ts";
import {
  checkApprovalComparisonAudit,
  type CheckApprovalComparison,
} from "./check-approval-comparison.ts";
import type { HostCheckOutcome } from "./host-check-run.ts";
import type { HostCheckContent } from "./host-checks.ts";
import { canonicalJson, ContractError, contentDigest } from "./model.ts";
import type { Connection } from "./store.ts";
import { recordRejectedTaskHold } from "./task-hold-rejection.ts";
import {
  beginCheckRun,
  finishCheckRun,
  saveV2CheckEvidence,
  transitionV2Task,
  validateStoredV2TaskStage,
  v2CheckApprovalLineage,
  v2Task,
  type V2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

type ApprovalPin = HostCheckContent["hostCheck"];
type ComparablePin = ApprovalPin & { subjectDigest?: string };
export type V2HostCheckPin = Omit<ApprovalPin, "checks"> & {
  subjectDigest?: string;
  definitionDigest?: string;
  checks: readonly (ApprovalPin["checks"][number] & {
    readonly timeoutMs: number;
    readonly triggers?: readonly string[];
    readonly inputs?: readonly string[];
  })[];
};

export interface V2HostCheckRequest {
  type: "host-check";
  binding: CheckApprovalBinding;
  attempt: number;
  pin: V2HostCheckPin;
  exposure: string;
  carryOverNotice?: string | undefined;
  previousPinUnavailable?: true;
  rebaseComparison?: CheckApprovalComparison;
}

export type V2HostCheckAnswer = {
  origin: unknown;
  decision: "approve" | "reject";
  digest: string;
  acknowledgeExposure: boolean;
  binding: CheckApprovalBinding;
  pin: V2HostCheckPin;
};

export type V2HostCheckAuthorization = {
  approvalId: string;
  requestRevision: number;
  carriedOverFrom?: string;
};

type DirectApproval = V2HostCheckAuthorization & {
  request: V2HostCheckRequest;
  rebased: boolean;
  lapsed: boolean;
};

export type V2HostCheckStart = {
  index: number;
  msbHome: string | null;
  batchId?: string | undefined;
  declarationName?: string | undefined;
  authorization: V2HostCheckAuthorization;
};

export type V2HostCheckFinish = {
  status: "passed" | "failed" | "timed-out" | "error";
  result: { code?: string | undefined };
  last: boolean;
  approvalInputsChanged?: boolean;
};

const hostCheckHold = "host-check-required";

function requestAtRevision(db: Connection, taskId: string, revision: number) {
  const row = db
    .query<{ data: string }>(
      `SELECT data FROM v2_check_evidence
       WHERE task_id = ? AND revision = ? AND kind = 'approval'
         AND json_extract(data, '$.type') = 'host-check'`,
    )
    .get(taskId, revision);
  return row ? (JSON.parse(row.data) as V2HostCheckRequest) : undefined;
}

function matchesCandidate(state: V2Task, binding: CheckApprovalBinding) {
  // Check and review versions are checked against fresh inputs when the
  // conductor authorizes a run and when the operator answers the request.
  return (
    state.stage === "check" &&
    !!state.candidateDigest &&
    state.baseMainCommit === binding.base &&
    state.candidateCommit === binding.head &&
    validCheckApprovalBinding(binding)
  );
}

export function matchesV2HostCheckState(current: V2Task | null, state: V2Task) {
  return (
    current?.revision === state.revision &&
    current.goalId === state.goalId &&
    current.stage === state.stage &&
    current.holdReason === state.holdReason &&
    current.journalAttempt === state.journalAttempt &&
    current.baseMainCommit === state.baseMainCommit &&
    current.candidateCommit === state.candidateCommit &&
    current.candidateDigest === state.candidateDigest
  );
}

export function saveV2HostCheckRequest(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  request: V2HostCheckRequest,
) {
  if (
    !matchesCandidate(state, request.binding) ||
    state.journalAttempt !== request.attempt ||
    !/^[a-f0-9]{64}$/.test(request.pin.digest) ||
    !request.pin.checks.length
  )
    throw new ContractError();
  const revision = state.revision + 1;
  saveV2CheckEvidence(db, state.taskId, revision, "approval", request);
  if (request.rebaseComparison)
    audit.append("host-check.v2-approval-lapsed", "task", state.taskId, {
      ...request.binding,
      ...checkApprovalComparisonAudit(request.rebaseComparison),
    });
  audit.append("host-check.v2-requested", "task", state.taskId, {
    revision,
    ...request.binding,
    journalAttempt: request.attempt,
    digest: request.pin.digest,
    ...(request.pin.subjectDigest && {
      subjectDigest: request.pin.subjectDigest,
    }),
    requestDigest: contentDigest(request),
  });
}

export function readV2HostCheckRequest(db: Connection, state: V2Task) {
  if (state.holdReason !== hostCheckHold) return null;
  const request = requestAtRevision(db, state.taskId, state.revision);
  return request &&
    request.attempt === state.journalAttempt &&
    matchesCandidate(state, request.binding) &&
    db
      .query(
        `SELECT 1 FROM events WHERE kind = 'host-check.v2-requested'
         AND subject_kind = 'task' AND subject_id = ?
         AND json_extract(data, '$.revision') = ?
         AND json_extract(data, '$.requestDigest') = ?`,
      )
      .get(state.taskId, state.revision, contentDigest(request))
    ? { ...request, revision: state.revision }
    : null;
}

export function recordV2HostCheckDecision(
  audit: WorkflowAudit,
  state: V2Task,
  request: V2HostCheckRequest,
  decision: V2HostCheckAnswer["decision"],
  acknowledgeExposure: boolean,
) {
  return audit.append("host-check.v2-decided", "task", state.taskId, {
    decision,
    origin: "operator-ui",
    answerer: { kind: "human" },
    requestRevision: state.revision,
    ...request.binding,
    journalAttempt: state.journalAttempt,
    digest: request.pin.digest,
    ...(request.pin.subjectDigest && {
      subjectDigest: request.pin.subjectDigest,
    }),
    requestDigest: contentDigest(request),
    acknowledgeExposure,
  });
}

function directApprovals(
  db: Connection,
  state: V2Task,
  binding: CheckApprovalBinding,
): DirectApproval[] {
  return db
    .query<{
      approvalId: string;
      requestRevision: number;
      requestDigest: string;
      decisionData: string;
      lapsed: number;
    }>(
      `SELECT a.id AS approvalId,
         json_extract(a.data, '$.requestRevision') AS requestRevision,
         json_extract(a.data, '$.requestDigest') AS requestDigest,
         a.data AS decisionData,
         EXISTS (
           SELECT 1 FROM events lost
           WHERE lost.kind = 'host-check.v2-approval-lapsed'
             AND lost.subject_kind = 'task' AND lost.subject_id = ?1
             AND json_extract(lost.data, '$.approvalId') = a.id
         ) AS lapsed
       FROM events a
       WHERE a.kind = 'host-check.v2-decided' AND a.subject_kind = 'task' AND a.subject_id = ?1
         AND json_extract(a.data, '$.decision') = 'approve'
         AND json_extract(a.data, '$.origin') = 'operator-ui'
         AND json_extract(a.data, '$.answerer.kind') = 'human'
         AND json_extract(a.data, '$.acknowledgeExposure') = 1
         AND NOT EXISTS (
           SELECT 1 FROM events b
           WHERE b.subject_kind = 'task' AND b.subject_id = ?1
             AND b.rowid > a.rowid
             AND (
               b.kind IN ('host-check.v2-cleared', 'task.scope-granted')
               OR (b.kind = 'host-check.v2-settled'
                 AND json_extract(b.data, '$.status') IN ('interrupted', 'tampered', 'host-fault', 'credentials'))
               OR (b.kind = 'host-check.v2-decided'
                 AND (json_extract(b.data, '$.decision') = 'reject'
                   OR json_extract(a.data, '$.journalAttempt') < ?2))
             )
         )
       ORDER BY a.rowid DESC`,
    )
    .all(state.taskId, state.journalAttempt)
    .flatMap(
      ({
        approvalId,
        requestRevision,
        requestDigest,
        decisionData,
        lapsed,
      }) => {
        const request = requestAtRevision(db, state.taskId, requestRevision);
        if (
          !request ||
          request.previousPinUnavailable ||
          request.binding.reviewRuleVersion !== binding.reviewRuleVersion ||
          contentDigest(request) !== requestDigest ||
          !matchesCheckApprovalBinding(
            request.binding,
            JSON.parse(decisionData),
          )
        )
          return [];
        const sameAttempt =
          request.attempt === state.journalAttempt &&
          request.binding.base === binding.base &&
          request.binding.checkDefinitionVersion ===
            binding.checkDefinitionVersion;
        const rebase =
          request.attempt < state.journalAttempt &&
          hostApprovalRebase(db, state, approvalId, request);
        return sameAttempt || rebase
          ? [
              {
                approvalId,
                requestRevision,
                request,
                rebased: !!rebase,
                lapsed: lapsed === 1,
              },
            ]
          : [];
      },
    );
}

function hostApprovalRebase(
  db: Connection,
  state: V2Task,
  approvalId: string,
  request: V2HostCheckRequest,
) {
  const anchor = db
    .query<{
      id: string;
      base: string;
      head: string;
      attempt: number;
    }>(
      `SELECT carry.id, json_extract(carry.data, '$.base') AS base,
       json_extract(carry.data, '$.head') AS head,
       json_extract(carry.data, '$.journalAttempt') AS attempt
     FROM events approval JOIN events carry
       ON carry.subject_id = approval.subject_id AND carry.rowid > approval.rowid
     WHERE approval.id = ? AND approval.subject_id = ?
       AND CASE WHEN carry.subject_kind = 'task' AND carry.kind = 'host-check.v2-carried-over' THEN
         json_extract(carry.data, '$.approvalId') = approval.id
         AND json_extract(carry.data, '$.currentDigest') = ?
       END
     ORDER BY carry.rowid DESC LIMIT 1`,
    )
    .get(approvalId, state.taskId, request.pin.subjectDigest ?? null);
  if (anchor) {
    const lineage = v2CheckApprovalLineage(
      db,
      state,
      anchor.id,
      anchor,
      anchor.attempt,
    );
    // A recorded carry covers its own attempt. A retry after that host
    // batch needs another clean rebase before using the same approval.
    if (lineage)
      return lineage === "rebase" || anchor.attempt === state.journalAttempt;
  }
  return (
    v2CheckApprovalLineage(
      db,
      state,
      approvalId,
      request.binding,
      request.attempt,
    ) === "rebase"
  );
}

function carryOverSource({
  approvalId,
  request,
  rebased,
  lapsed,
}: DirectApproval) {
  return {
    proposalId: approvalId,
    candidate: request.binding.head,
    checks: request.pin.checks,
    ...(rebased && { rebase: request.pin, lapsed }),
  };
}

export function v2HostCheckCarryOverSource(
  db: Connection,
  state: V2Task,
  binding: CheckApprovalBinding,
) {
  if (!matchesCandidate(state, binding)) return;
  const approval = directApprovals(db, state, binding)[0];
  return approval && carryOverSource(approval);
}

function previouslyStarted(
  db: Connection,
  state: V2Task,
  binding: CheckApprovalBinding,
  pin: ApprovalPin,
  approvalId?: string,
) {
  return !!db
    .query(
      `SELECT 1 FROM events
       WHERE kind = 'host-check.v2-started' AND subject_kind = 'task' AND subject_id = ?1
         AND json_extract(data, '$.index') = 0
         AND (
           json_extract(data, '$.approvalId') = ?2 OR (
             ?2 IS NULL AND json_extract(data, '$.digest') = ?3
             AND json_extract(data, '$.head') = ?4
             AND json_extract(data, '$.base') = ?5
             AND json_extract(data, '$.checkDefinitionVersion') = ?6
             AND json_extract(data, '$.reviewRuleVersion') = ?7
             AND json_extract(data, '$.journalAttempt') = ?8
           )
         )`,
    )
    .get(
      state.taskId,
      approvalId ?? null,
      pin.digest,
      binding.head,
      binding.base,
      binding.checkDefinitionVersion,
      binding.reviewRuleVersion,
      state.journalAttempt,
    );
}

export function v2HostCheckAuthorization(
  db: Connection,
  state: V2Task,
  binding: CheckApprovalBinding,
  pin: ComparablePin,
): V2HostCheckAuthorization | undefined {
  if (!matchesCandidate(state, binding) || state.holdReason) return;
  const approvals = directApprovals(db, state, binding);
  const latestDecision = db
    .query<{ id: string }>(
      `SELECT id FROM events WHERE subject_kind = 'task' AND subject_id = ?
       AND kind IN ('host-check.v2-requested', 'host-check.v2-decided')
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId);
  const direct = approvals.find(
    ({ approvalId, request, requestRevision, rebased }) =>
      !rebased &&
      latestDecision?.id === approvalId &&
      requestRevision < state.revision &&
      request.pin.digest === pin.digest &&
      (request.pin.subjectDigest === undefined ||
        request.pin.subjectDigest === pin.subjectDigest) &&
      matchesCheckApprovalBinding(request.binding, binding) &&
      !previouslyStarted(db, state, binding, pin, approvalId),
  );
  if (direct)
    return {
      approvalId: direct.approvalId,
      requestRevision: direct.requestRevision,
    };
  const latest = approvals[0];
  if (
    !latest ||
    latest.lapsed ||
    ((latest.rebased || latest.request.pin.subjectDigest !== undefined) &&
      (pin.subjectDigest === undefined ||
        latest.request.pin.subjectDigest !== pin.subjectDigest)) ||
    (!latest.rebased &&
      (latest.request.binding.head === binding.head ||
        !pin.carryOverDiff ||
        !matchesHostCheckCarryOver(pin, carryOverSource(latest)))) ||
    (latest.rebased &&
      (pin.checks.some(
        ({ carryOver }) => !carryOver || carryOver.comparisonOnly,
      ) ||
        latest.request.pin.checks.some(
          ({ carryOver }) => !carryOver || carryOver.comparisonOnly,
        ))) ||
    previouslyStarted(db, state, binding, pin)
  )
    return;
  return {
    approvalId: latest.approvalId,
    requestRevision: latest.requestRevision,
    carriedOverFrom: latest.approvalId,
  };
}

type BlockStatus = "interrupted" | "tampered" | "host-fault";
type SettleStatus = BlockStatus | "finished" | "lapsed" | "credentials";

export type V2HostCheckJob = {
  workflow: "v2";
  proposalId: string;
  runId: string;
  taskId: string;
  retries: number;
  name: string;
  msbHome: string | null;
  pid: number;
  status: "running" | BlockStatus;
  fault: NonNullable<HostCheckOutcome["failure"]> | "cleanup" | null;
  signal?: NodeJS.Signals;
};

type Job = V2HostCheckJob & {
  approvalId: string;
  requestRevision: number;
  index: number;
  checkCount: number;
  revision: number;
  digest: string;
  binding: CheckApprovalBinding;
  carriedOverFrom?: string;
};

export function readV2HostCheckJob(db: Connection): Job | undefined {
  const row = db
    .query<{ taskId: string; start: string; settled: string | null }>(
      `WITH latest AS (
         SELECT start.subject_id, start.data FROM check_runs r
         CROSS JOIN events start ON start.subject_id = r.task_id
         WHERE r.location = 'host' AND r.status <> 'skipped'
           AND start.kind = 'host-check.v2-started' AND start.subject_kind = 'task'
           AND json_extract(start.data, '$.runId') = r.id
         ORDER BY r.rowid DESC LIMIT 1
       )
       SELECT start.subject_id AS taskId, start.data AS start, s.data AS settled
       FROM latest start
       LEFT JOIN events s ON s.kind = 'host-check.v2-settled'
         AND s.subject_kind = 'task' AND s.subject_id = start.subject_id
         AND json_extract(s.data, '$.proposalId') = json_extract(start.data, '$.proposalId')
       WHERE (s.id IS NULL OR json_extract(s.data, '$.status') IN ('interrupted', 'tampered', 'host-fault'))
         AND NOT EXISTS (
           SELECT 1 FROM events c
           WHERE c.kind = 'host-check.v2-cleared' AND c.subject_kind = 'task'
             AND c.subject_id = start.subject_id
             AND json_extract(c.data, '$.proposalId') = json_extract(start.data, '$.proposalId')
         )
       LIMIT 1`,
    )
    .get();
  if (!row) return;
  const settled = row.settled ? JSON.parse(row.settled) : null;
  const {
    base,
    head,
    checkDefinitionVersion,
    reviewRuleVersion,
    journalAttempt,
    ...start
  } = JSON.parse(row.start);
  return {
    ...start,
    workflow: "v2",
    taskId: row.taskId,
    retries: journalAttempt,
    binding: { base, head, checkDefinitionVersion, reviewRuleVersion },
    fault: settled?.fault ?? null,
    status: settled?.status ?? "running",
    ...(settled?.signal && { signal: settled.signal }),
  };
}

export function startV2HostCheck(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  binding: CheckApprovalBinding,
  pin: ComparablePin,
  run: CheckRunStart,
  options: V2HostCheckStart,
  currentJob: Job | undefined,
) {
  const {
    index,
    msbHome,
    batchId,
    declarationName = run.name,
    authorization,
  } = options;
  const check = pin.checks[index];
  if (
    !matchesCandidate(state, binding) ||
    state.holdReason ||
    !check ||
    check.name !== declarationName ||
    run.location !== "host" ||
    run.commit !== binding.head ||
    run.skipped ||
    run.rerun
  )
    return;
  const { approvalId, requestRevision, carriedOverFrom } = authorization;
  if (index === 0) {
    const current = v2HostCheckAuthorization(db, state, binding, pin);
    if (
      batchId ||
      currentJob ||
      !current ||
      current.approvalId !== approvalId ||
      current.requestRevision !== requestRevision ||
      current.carriedOverFrom !== carriedOverFrom
    )
      return;
  } else if (
    !currentJob ||
    currentJob.proposalId !== batchId ||
    currentJob.taskId !== state.taskId ||
    currentJob.revision !== state.revision ||
    currentJob.retries !== state.journalAttempt ||
    currentJob.pid !== process.pid ||
    currentJob.status !== "running" ||
    currentJob.index + 1 !== index ||
    currentJob.checkCount !== pin.checks.length ||
    currentJob.digest !== pin.digest ||
    currentJob.approvalId !== approvalId ||
    currentJob.requestRevision !== requestRevision ||
    currentJob.carriedOverFrom !== carriedOverFrom ||
    !matchesCheckApprovalBinding(currentJob.binding, binding) ||
    !directApprovals(db, state, binding).some(
      (approval) => approval.approvalId === approvalId,
    ) ||
    !db
      .query("SELECT 1 FROM check_runs WHERE id = ? AND status = 'passed'")
      .get(currentJob.runId)
  )
    return;
  const runId = beginCheckRun(db, audit, { ...run, taskId: state.taskId });
  const proposalId = batchId ?? runId;
  if (index === 0 && carriedOverFrom) {
    const source = directApprovals(db, state, binding).find(
      ({ approvalId }) => approvalId === carriedOverFrom,
    );
    const changedPaths: string[] = [];
    const carry = {
      proposalId,
      approvalId,
      requestRevision,
      ...binding,
      journalAttempt: state.journalAttempt,
      revision: state.revision,
      digest: pin.digest,
      previousDigest: source?.request.pin.subjectDigest ?? null,
      currentDigest: pin.subjectDigest ?? null,
      changedPaths,
    };
    let truncated = pin.carryOverDiff?.truncated ?? false;
    for (const path of pin.carryOverDiff?.changedPaths ?? []) {
      changedPaths.push(path);
      if (
        Buffer.byteLength(canonicalJson({ ...carry, truncated: true })) > 4096
      ) {
        changedPaths.pop();
        truncated = true;
        break;
      }
    }
    audit.append("host-check.v2-carried-over", "task", state.taskId, {
      ...carry,
      ...(truncated && { truncated }),
    });
  }
  audit.append("host-check.v2-started", "task", state.taskId, {
    proposalId,
    runId,
    index,
    checkCount: pin.checks.length,
    approvalId,
    requestRevision,
    origin: "operator-ui",
    approver: { kind: "human" },
    ...(carriedOverFrom && { carriedOverFrom }),
    role: "host-check",
    ...binding,
    journalAttempt: state.journalAttempt,
    revision: state.revision,
    digest: pin.digest,
    name: check.name,
    keychainServices: check.keychainServices,
    msbHome,
    pid: process.pid,
  });
  return runId;
}

function settle(
  audit: WorkflowAudit,
  job: Job,
  status: SettleStatus,
  fault?: V2HostCheckJob["fault"],
  signal?: NodeJS.Signals,
  interruption?:
    { interruptedRunId: string; name: string } | { beforeCheckIndex: number },
) {
  audit.append("host-check.v2-settled", "task", job.taskId, {
    proposalId: job.proposalId,
    approvalId: job.approvalId,
    status,
    ...(fault && { fault }),
    ...(signal && { signal }),
    ...interruption,
  });
}

function hold(
  db: Connection,
  audit: WorkflowAudit,
  job: Job,
  block: HostCheckBlock,
) {
  const state = v2Task(db, job.taskId);
  // Task の遷移を拒否しても、実行済みのホスト検査の決着は残す。
  if (
    !state ||
    !validateStoredV2TaskStage(
      db,
      { at: audit.at, append: audit.append },
      state,
    ) ||
    state.stage === undefined
  )
    return;
  if (
    state.revision === job.revision &&
    state.journalAttempt === job.retries &&
    matchesCandidate(state, job.binding)
  ) {
    const change = decideTaskFlowChange(state, (flow) =>
      taskFlowFromAnyState.holdBlockedHostCheck(flow, { block }),
    );
    if (!change?.holdReason) return recordRejectedTaskHold(db, audit, state);
    transitionV2Task(db, audit, state.taskId, state.revision, {
      ...change,
      reason: change.holdReason,
    });
  }
}

export function finishV2HostCheck(
  db: Connection,
  audit: WorkflowAudit,
  job: Job,
  outcome: HostCheckOutcome,
  tampered: boolean,
  { status, result, last, approvalInputsChanged }: V2HostCheckFinish,
) {
  if (last !== (job.index + 1 === job.checkCount)) return null;
  const {
    exitStatus,
    signal,
    timedOut,
    durationMs,
    stdoutDigest,
    stderrDigest,
    cleanupFailed,
  } = outcome;
  const failure =
    outcome.failure ??
    (exitStatus === null && !signal && !timedOut
      ? "no-exit-status"
      : undefined);
  const fault = cleanupFailed
    ? "cleanup"
    : approvalInputsChanged &&
        (failure === "executable-changed" || failure === "archive-changed")
      ? undefined
      : failure;
  const blocked = tampered ? "tampered" : fault ? "host-fault" : undefined;
  const block: HostCheckBlock | undefined = tampered
    ? "Tampered"
    : fault
      ? "Fault"
      : undefined;
  if (
    !finishCheckRun(db, audit, {
      runId: job.runId,
      status: blocked || approvalInputsChanged ? "error" : status,
      result,
    })
  )
    return null;
  audit.append("host-check.v2-finished", "task", job.taskId, {
    proposalId: job.proposalId,
    runId: job.runId,
    name: job.name,
    role: "host-check",
    exitStatus,
    ...(signal && { signal }),
    timedOut,
    durationMs,
    stdoutDigest,
    stderrDigest,
    ...(failure && { failure }),
    ...(cleanupFailed && { cleanupFailed }),
    tampered,
    interrupted: false,
  });
  if (blocked && block) {
    settle(audit, job, blocked, fault, signal);
    hold(db, audit, job, block);
    return { blockedReason: blockedHostCheckHold(block) };
  }
  if (result.code === "credential-leak" || result.code === "scan-incomplete")
    settle(audit, job, "credentials");
  else if (approvalInputsChanged) settle(audit, job, "lapsed");
  else if (last || status !== "passed") settle(audit, job, "finished");
  return {};
}

export function lapseV2HostChecks(
  db: Connection,
  audit: WorkflowAudit,
  job: Job,
) {
  if (
    db
      .query("SELECT 1 FROM check_runs WHERE id = ? AND status = 'running'")
      .get(job.runId)
  )
    return false;
  settle(audit, job, "lapsed");
  return true;
}

export function interruptV2HostCheck(
  db: Connection,
  audit: WorkflowAudit,
  job: Job,
) {
  // The batch settlement is the audit for this update. Recovery must be
  // independent of the normal finish audit that may have just failed.
  const interrupted = db
    .query(
      `UPDATE check_runs SET status = 'interrupted', finished_at = ?
       WHERE id = ? AND status = 'running' RETURNING id`,
    )
    .get(audit.at, job.runId);
  settle(
    audit,
    job,
    "interrupted",
    undefined,
    undefined,
    interrupted
      ? { interruptedRunId: job.runId, name: job.name }
      : { beforeCheckIndex: job.index + 1 },
  );
  hold(db, audit, job, "Interrupted");
}

export function clearV2HostCheck(audit: WorkflowAudit, job: V2HostCheckJob) {
  audit.append("host-check.v2-cleared", "task", job.taskId, {
    proposalId: job.proposalId,
    status: job.status,
    origin: "operator-ui",
    ...(job.fault && { fault: job.fault }),
  });
}
