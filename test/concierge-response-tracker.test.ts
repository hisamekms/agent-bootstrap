import assert from "node:assert/strict";
import { test } from "node:test";
import {
  advanceResponse,
  type ResponseInput,
} from "../src/local-orchestrator/concierge-response-tracker.ts";

const inputs = [
  { type: "reset" },
  { type: "ready" },
  { type: "title", title: "✳ Claude Code" },
  { type: "title", title: "⠋ Claude Code" },
  { type: "progress", state: 2 },
  { type: "progress", state: 0 },
  { type: "grace-elapsed" },
] as const satisfies readonly ResponseInput[];

const start = ["responding", "response-started"] as const;
const finishAtWaiting = ["waiting", "response-finished"] as const;
const finishAfterGrace = ["finished", "response-finished"] as const;

type State = Parameters<typeof advanceResponse>[0];
for (const [state, expected] of Object.entries({
  inactive: [
    "inactive",
    "starting",
    "inactive",
    "inactive",
    "inactive",
    "inactive",
    "inactive",
  ],
  starting: [
    "inactive",
    "starting",
    "waiting",
    "starting",
    "starting",
    "starting",
    "starting",
  ],
  waiting: [
    "inactive",
    "waiting",
    "waiting",
    start,
    start,
    "waiting",
    "waiting",
  ],
  responding: [
    "inactive",
    "responding",
    finishAtWaiting,
    "responding",
    "responding",
    "cleared",
    "responding",
  ],
  cleared: [
    "inactive",
    "cleared",
    finishAtWaiting,
    "cleared",
    "responding",
    "cleared",
    finishAfterGrace,
  ],
  finished: [
    "inactive",
    "finished",
    "waiting",
    "finished",
    start,
    "finished",
    "finished",
  ],
} satisfies Record<
  State,
  readonly (State | ReturnType<typeof advanceResponse>)[]
>)) {
  test(`response transitions from ${state}`, () => {
    assert.equal(expected.length, inputs.length);
    for (const [index, input] of inputs.entries()) {
      const result = expected[index];
      assert.deepEqual(
        advanceResponse(state as State, input),
        typeof result === "string" ? [result] : result,
        JSON.stringify(input),
      );
    }
  });
}
