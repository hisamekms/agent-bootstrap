import { Workflow } from "../src/generated/domain/index.ts";
import {
  register,
  Workflow as WorkflowTests,
} from "./generated/domain/index.ts";

register(
  WorkflowTests.contract({
    make: {
      TaskId: Workflow.makeTaskId,
      GoalId: Workflow.makeGoalId,
      HoldCode: Workflow.makeHoldCode,
      BranchName: Workflow.makeBranchName,
      CommitId: Workflow.makeCommitId,
      Digest64: Workflow.makeDigest64,
      JournalAttempt: Workflow.makeJournalAttempt,
    },
  }),
);
