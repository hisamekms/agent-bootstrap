// 4ec3385e の goalPlanningCandidates の判定部分。比較に使う入口だけを足す。
import type { OrchestratorStore } from "../../../src/local-orchestrator/store.ts";
import {
  GOAL_NOTE_SCAN_LIMIT,
  holdForIncompletePlannerScan,
  plannerScanFailures,
  planningState,
} from "./goal-planning-store.ts";

type Turn = ReturnType<typeof planningState> & {
  event: string;
  scan: ReturnType<typeof plannerScanFailures>;
};

export class PreviousPlanningCandidates {
  private readonly getGoal: OrchestratorStore["getGoal"];
  private readonly workflowWrite: OrchestratorStore["workflowWrite"];

  constructor(
    getGoal: OrchestratorStore["getGoal"],
    workflowWrite: OrchestratorStore["workflowWrite"],
  ) {
    this.getGoal = getGoal;
    this.workflowWrite = workflowWrite;
  }

  *goalPlanningCandidates(
    now: number,
    turns: Iterable<{ id: string; turn: Turn | undefined }>,
  ) {
    for (const { id, turn } of turns) {
      if (!turn || turn.settled || turn.blocked) continue;
      const { scan, ...planning } = turn;
      if (scan.length >= GOAL_NOTE_SCAN_LIMIT) {
        // A store may already have reached the cap before the upgrade.
        this.workflowWrite((db, audit) =>
          holdForIncompletePlannerScan(db, audit, id, turn.event),
        );
        continue;
      }
      if (scan[0] && now < Date.parse(scan[0].at) + 30_000 * scan.length)
        continue;
      const goal = this.getGoal(id);
      if (!goal) continue;
      yield {
        goal,
        ...planning,
        scanFailures: scan.length,
        retryAt: scan[0] && Date.parse(scan[0].at) + 30_000 * scan.length,
      };
    }
  }
}
