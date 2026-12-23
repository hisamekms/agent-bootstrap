import { ok, err, Workflow } from "../src/generated/domain/index.ts";

// 固定したモデルの 4 コマンドを比較用の旧ホスト呼び出しから実行する。
function setHold(flow: Workflow.TaskFlow, hold: string) {
  return flow.state === "Done" || flow.state === "Withdrawn"
    ? err({ kind: "InvalidTaskTransition" })
    : ok({ [flow.state]: { aggregate: { ...flow, hold }, events: {} } });
}

export const legacyTaskFlow = {
  requestWithdrawal: (flow: Workflow.TaskFlow) =>
    setHold(flow, "withdraw-pending"),
  holdJournalAttemptLimit: (flow: Workflow.TaskFlow) =>
    setHold(flow, "journal-attempt-limit"),
  resumeWithdrawal(
    flow: Workflow.TaskFlow,
    { mergeInFlight, boundary }: { mergeInFlight: boolean; boundary: boolean },
  ) {
    return Workflow.operatorResumeHoldAllowed(
      flow.hold,
      flow.state === "Check",
      boundary,
    )
      ? setHold(flow, mergeInFlight ? "" : "withdraw-pending")
      : err({ kind: "InvalidTaskTransition" });
  },
  holdAdvisoryBoundary(flow: Workflow.TaskFlow, { code }: { code: string }) {
    return flow.state === "Check" &&
      ["credential-leak", "scan-incomplete"].includes(code) &&
      ![
        "withdraw-pending",
        "planner-overturn-pending",
        "merged-unbound",
      ].includes(flow.hold)
      ? setHold(flow, flow.hold === "credential-leak" ? flow.hold : code)
      : err({ kind: "InvalidTaskTransition" });
  },
};
