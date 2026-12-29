// f9dcd1aa の決着の判定を比較用に固定する。修復記録は現行の latestRepair で読む。
import {
  latestRepair,
  recordRepair,
  recordRepairActionOutcome,
} from "../../../src/local-orchestrator/repair-store.ts";
import type { RepairAction } from "../../../src/local-orchestrator/investigator.ts";
import type { Connection } from "../../../src/local-orchestrator/store.ts";
import {
  classifyStop,
  type StopReason,
} from "../../../src/local-orchestrator/stop-reasons.ts";
import type {
  V2Task,
  WorkflowAudit,
} from "../../../src/local-orchestrator/workflow-store.ts";

type RepairOutcome =
  | { status: "fixed" }
  | { status: "failed"; reason: string; action?: RepairAction };

// A restart was authorized at the previous revision. Only actual Task
// progress confirms that it worked. Human gates keep their own authority.
export function settleRepairOnTransition(
  db: Connection,
  audit: WorkflowAudit,
  previous: V2Task,
  next: V2Task,
  reason: string,
  stop?: StopReason,
) {
  const repair = latestRepair(db, next.taskId);
  if (
    (repair?.status !== "repairing" && repair?.status !== "investigating") ||
    repair.revision > previous.revision
  )
    return;
  const hold = next.holdReason
    ? (stop ?? classifyStop({ code: next.holdReason }, Date.parse(audit.at)))
    : undefined;
  const staysWithConductor =
    hold?.kind === "recoverable" ||
    (hold?.kind === "human-only" && hold.diagnosable);
  let outcome: RepairOutcome | undefined;
  if (
    reason === "operator-resume" ||
    next.stage === "withdrawn" ||
    next.holdReason === "withdraw-pending"
  ) {
    outcome = { status: "failed", reason: "repair-superseded" };
  } else if (
    repair.status === "repairing" &&
    repair.action !== "restart-workplace-component" &&
    hold?.kind === "human-only" &&
    hold.diagnosable
  ) {
    outcome = {
      status: "failed",
      action: repair.action,
      reason: "repair-action-failed",
    };
  } else if (
    repair.status === "repairing" &&
    next.stage !== previous.stage &&
    !next.holdReason
  ) {
    const progressed =
      (previous.stage === "plan" && next.stage === "implement") ||
      (previous.stage === "implement" && next.stage === "check") ||
      (previous.stage === "check" && next.stage === "ai-review") ||
      (previous.stage === "ai-review" &&
        ["human-review", "merge-queue"].includes(next.stage)) ||
      next.stage === "done";
    outcome = progressed
      ? { status: "fixed" }
      : { status: "failed", reason: "repair-superseded" };
  } else if (
    repair.status === "investigating" ||
    (hold && !staysWithConductor)
  ) {
    outcome = { status: "failed", reason: "repair-superseded" };
  }
  if (outcome) {
    if (
      repair.status === "repairing" &&
      repair.action !== "restart-workplace-component" &&
      repair.executionId
    )
      recordRepairActionOutcome(
        audit,
        next.taskId,
        repair.executionId,
        repair.action,
        outcome.status === "fixed"
          ? "fixed"
          : outcome.reason === "repair-action-failed"
            ? "failed"
            : "superseded",
      );
    recordRepair(audit, next, repair.cause, outcome, repair.executionId);
  }
}
