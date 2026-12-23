import assert from "node:assert/strict";
import { test } from "node:test";
import type { AutomaticRecoveryWait } from "../src/generated/domain/Workflow.ts";
import {
  decideTaskFlowChange,
  taskFlowFromAnyState as commands,
  type Stage,
} from "../src/local-orchestrator/conductor.ts";

const timed: AutomaticRecoveryWait = {
  code: "transient-stage-retry",
  startedAtMs: 10,
  deadlineMs: 30,
  condition: { kind: "Timed", retryAtMs: 15, hostResponseId: "fixture" },
};
const resume = { wait: timed, nowMs: 20, hostOutageActive: false };
const probe = {
  wait: timed,
  selectedAtMs: 20,
  launchedAtMs: 21,
  outageDeadlineMs: 40,
  journalRoom: true,
};
const active = (holdReason: string, stage: Stage = "check") => ({
  stage,
  holdReason,
  roundTrips: 1,
});
const saved = active("transient-stage-retry");
const held = active("credential-leak");
const check = decideTaskFlowChange;

test("requires: ResumeAutomaticRecovery matchingWait", () => {
  assert.equal(
    check(held, (flow) =>
      commands.resumeAutomaticRecovery(flow, {
        ...resume,
        wait: { ...timed, code: "credential-leak" },
      }),
    ),
    null,
  );
  assert.equal(
    check(saved, (flow) =>
      commands.resumeAutomaticRecovery(flow, {
        ...resume,
        wait: { ...timed, code: "rate-limit" },
      }),
    ),
    null,
  );
});

test("requires: ResumeAutomaticRecovery waitDue", () => {
  for (const nowMs of [9, 14, 30])
    assert.equal(
      check(saved, (flow) =>
        commands.resumeAutomaticRecovery(flow, {
          ...resume,
          nowMs,
        }),
      ),
      null,
    );
  assert.equal(
    check(saved, (flow) =>
      commands.resumeAutomaticRecovery(flow, {
        wait: timed,
        hostOutageActive: false,
      }),
    ),
    null,
  );
  for (const condition of [
    { kind: "Timed", retryAtMs: 15, hostResponseId: "" },
    { kind: "Outage", outageEventId: "fixture", recovered: false },
    { kind: "Outage", outageEventId: "", recovered: true },
  ] as const)
    assert.equal(
      check(saved, (flow) =>
        commands.resumeAutomaticRecovery(flow, {
          ...resume,
          wait: { ...timed, condition },
        }),
      ),
      null,
    );
});

test("requires: ResumeAutomaticRecovery hostAvailable", () => {
  assert.equal(
    check(saved, (flow) =>
      commands.resumeAutomaticRecovery(flow, {
        ...resume,
        hostOutageActive: true,
      }),
    ),
    null,
  );
});

test("requires: StartHostOutageProbe transientWait", () => {
  assert.equal(
    check(active("rate-limit"), (flow) =>
      commands.startHostOutageProbe(flow, {
        ...probe,
        wait: { ...timed, code: "rate-limit" },
      }),
    ),
    null,
  );
  assert.equal(
    check(saved, (flow) =>
      commands.startHostOutageProbe(flow, {
        ...probe,
        wait: {
          ...timed,
          condition: {
            kind: "Outage",
            outageEventId: "fixture",
            recovered: true,
          },
        },
      }),
    ),
    null,
  );
});

test("requires: StartHostOutageProbe waitDue", () => {
  assert.equal(
    check(saved, (flow) =>
      commands.startHostOutageProbe(flow, {
        ...probe,
        selectedAtMs: 14,
      }),
    ),
    null,
  );
});

test("automatic wait: retry due before the wait started", () => {
  const wait: AutomaticRecoveryWait = {
    ...timed,
    condition: { kind: "Timed", retryAtMs: 5, hostResponseId: "fixture" },
  };
  assert.deepEqual(
    {
      resume: check(saved, (flow) =>
        commands.resumeAutomaticRecovery(flow, { ...resume, wait, nowMs: 7 }),
      ),
      probe: check(saved, (flow) =>
        commands.startHostOutageProbe(flow, {
          ...probe,
          wait,
          selectedAtMs: 7,
        }),
      ),
    },
    { resume: null, probe: null },
  );
});

test("automatic wait: the start instant is included", () => {
  for (const condition of [
    { kind: "Timed", retryAtMs: timed.startedAtMs, hostResponseId: "fixture" },
    { kind: "Outage", outageEventId: "fixture", recovered: true },
  ] as const) {
    const wait = { ...timed, condition };
    const hold =
      condition.kind === "Outage" ? "host-network-outage" : wait.code;
    assert.deepEqual(
      check(active(hold), (flow) =>
        commands.resumeAutomaticRecovery(flow, {
          ...resume,
          nowMs: timed.startedAtMs,
          wait: { ...wait, code: hold },
        }),
      ),
      { ...saved, holdReason: null },
    );
    if (condition.kind === "Timed")
      assert.deepEqual(
        check(saved, (flow) =>
          commands.startHostOutageProbe(flow, {
            ...probe,
            selectedAtMs: timed.startedAtMs,
            wait,
          }),
        ),
        { ...saved, holdReason: null },
      );
  }
});

test("requires: StartHostOutageProbe probeWindow", () => {
  for (const params of [
    { ...probe, launchedAtMs: 30 },
    { ...probe, outageDeadlineMs: 21 },
    { ...probe, outageDeadlineMs: 20, launchedAtMs: 19 },
    { wait: timed, selectedAtMs: 20, outageDeadlineMs: 40, journalRoom: true },
  ])
    assert.equal(
      check(saved, (flow) => commands.startHostOutageProbe(flow, params)),
      null,
    );
});

test("requires: StartHostOutageProbe journalRoom", () => {
  assert.equal(
    check(saved, (flow) =>
      commands.startHostOutageProbe(flow, {
        ...probe,
        journalRoom: false,
      }),
    ),
    null,
  );
});

test("requires: HoldAdvisoryBoundary boundaryFinding", () => {
  assert.equal(
    check(saved, (flow) =>
      commands.holdAdvisoryBoundary(flow, {
        code: "ordinary-failure",
      }),
    ),
    null,
  );
});

test("requires: HoldAdvisoryBoundary replaceableHold", () => {
  for (const hold of [
    "merged-unbound",
    "withdraw-pending",
    "planner-overturn-pending",
  ])
    assert.equal(
      check(active(hold, "human-review"), (flow) =>
        commands.holdAdvisoryBoundary(flow, {
          code: "scan-incomplete",
        }),
      ),
      null,
    );
});

test("requires: ResumeWithdrawal resumableHold", () => {
  assert.equal(
    check(held, (flow) =>
      commands.resumeWithdrawal(flow, {
        goalDiscarding: true,
        unresolvedMerge: true,
        boundary: false,
      }),
    ),
    null,
  );
  for (const goalDiscarding of [false, true]) {
    for (const unresolvedMerge of [false, true])
      assert.deepEqual(
        check(held, (flow) =>
          commands.resumeWithdrawal(flow, {
            goalDiscarding,
            unresolvedMerge,
            boundary: true,
          }),
        ),
        {
          ...held,
          holdReason:
            goalDiscarding && unresolvedMerge ? null : "withdraw-pending",
        },
      );
  }
});
