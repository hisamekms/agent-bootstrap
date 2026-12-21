import assert from "node:assert/strict";
import { test } from "node:test";
import {
  browserViewHistory,
  historyContext,
  viewFromState,
  viewKey,
  viewState,
  type View,
} from "../src/operator-ui/web/view-history.ts";

const digest = "a".repeat(64);

test("history entries keep only the screen and read back unchanged", () => {
  for (const view of [
    { tab: "activity" },
    { tab: "goals" },
    { tab: "goals", goalId: "goal-G1" },
    { tab: "goals", goalId: "goal-G1", taskId: "task-G1-7" },
    { tab: "goals", taskId: "task-G1-7" },
    { tab: "home" },
    { tab: "home", history: true },
    { tab: "improvements" },
    { tab: "improvements", problems: true },
    { tab: "improvements", problems: true, settings: "connection" },
    { tab: "goals", goalId: "goal-G1", settings: "memory" },
    {
      tab: "home",
      hostCheck: {
        id: "proposal-host-check-1",
        digest,
        itemId: "inbox-proposal-host-check-1",
        back: { tab: "home" },
      },
      settings: "display",
    },
    {
      tab: "home",
      hostCheck: {
        id: "proposal-host-check-2",
        digest,
        goalId: "goal-G25",
        back: { tab: "goals", goalId: "goal-G25", taskId: "task-G25-2" },
      },
    },
  ] satisfies View[]) {
    const state = structuredClone(viewState(view));
    assert.deepEqual(viewFromState(state), view);
    assert.equal(viewKey(viewFromState(state)!), viewKey(view));
  }
});

test("history entries drop fields that are not part of the screen", () => {
  const view = {
    tab: "goals",
    goalId: "goal-G1",
    token: "secret-token",
    title: "Goal",
  } as View;
  const state = viewState(view);
  assert.deepEqual(state, {
    workplaceView: { tab: "goals", goalId: "goal-G1" },
  });
  assert.doesNotMatch(JSON.stringify(state), /secret-token/);
  assert.deepEqual(
    viewFromState({
      workplaceView: { tab: "goals", goalId: "goal-G1", token: "secret" },
      other: true,
    }),
    { tab: "goals", goalId: "goal-G1" },
  );
});

test("the same screen has the same key regardless of field order", () => {
  assert.equal(
    viewKey({ taskId: "t", goalId: "g", tab: "goals" } as View),
    viewKey({ tab: "goals", goalId: "g", taskId: "t" }),
  );
  assert.notEqual(
    viewKey({ tab: "home" }),
    viewKey({ tab: "home", history: true }),
  );
});

test("unexpected history state is rejected", () => {
  const back = { tab: "home" };
  for (const state of [
    undefined,
    null,
    "goals",
    [],
    {},
    { workplaceView: null },
    { workplaceView: [] },
    { workplaceView: { tab: "settings" } },
    { workplaceView: { tab: "__proto__" } },
    { workplaceView: { tab: "goals", goalId: "" } },
    { workplaceView: { tab: "goals", goalId: 1 } },
    { workplaceView: { tab: "goals", goalId: "has space" } },
    { workplaceView: { tab: "goals", goalId: "x".repeat(257) } },
    { workplaceView: { tab: "goals", taskId: "line\nbreak" } },
    { workplaceView: { tab: "goals", goalId: "ゴール" } },
    { workplaceView: { tab: "goals", settings: "other" } },
    { workplaceView: { tab: "goals", settings: true } },
    { workplaceView: { tab: "goals", history: true } },
    { workplaceView: { tab: "home", history: "yes" } },
    { workplaceView: { tab: "home", goalId: "goal-G1" } },
    { workplaceView: { tab: "problems", taskId: "task-1" } },
    { workplaceView: { tab: "activity", problems: true } },
    { workplaceView: { tab: "improvements", problems: "yes" } },
    { workplaceView: { tab: "home", hostCheck: true } },
    { workplaceView: { tab: "goals", hostCheck: { id: "p", digest, back } } },
    {
      workplaceView: {
        tab: "home",
        history: true,
        hostCheck: { id: "p", digest, back },
      },
    },
    { workplaceView: { tab: "home", hostCheck: { id: "p", back } } },
    { workplaceView: { tab: "home", hostCheck: { id: "p", digest } } },
    {
      workplaceView: {
        tab: "home",
        hostCheck: { id: "p", digest, back: { tab: "other" } },
      },
    },
    {
      workplaceView: {
        tab: "home",
        hostCheck: { id: "p", digest, itemId: 3, back },
      },
    },
  ])
    assert.equal(viewFromState(state), undefined, JSON.stringify(state));
});

test("a host check opened from another one returns where the first returned", () => {
  const nested = viewFromState({
    workplaceView: {
      tab: "home",
      hostCheck: {
        id: "p",
        digest,
        back: { tab: "home", hostCheck: { id: "q", digest, back: {} } },
      },
    },
  });
  // The back screen is a plain screen; a nested check is not kept.
  assert.deepEqual(nested, {
    tab: "home",
    hostCheck: { id: "p", digest, back: { tab: "home" } },
  });
});

test("browser history records each screen's path", () => {
  const calls: unknown[][] = [];
  const history = browserViewHistory({
    pushState: (...args: unknown[]) => calls.push(["push", ...args]),
    replaceState: (...args: unknown[]) => calls.push(["replace", ...args]),
  } as unknown as History);
  history.push(
    { workplaceView: { tab: "goals", goalId: "goal-G1" } },
    "/goals/G1",
  );
  history.replace({ workplaceView: { tab: "goals" } }, "/goals");
  assert.deepEqual(calls, [
    [
      "push",
      { workplaceView: { tab: "goals", goalId: "goal-G1" } },
      "",
      "/goals/G1",
    ],
    ["replace", { workplaceView: { tab: "goals" } }, "", "/goals"],
  ]);
});

test("history restores a legacy problems entry inside improvements", () => {
  assert.deepEqual(viewFromState({ workplaceView: { tab: "problems" } }), {
    tab: "improvements",
    problems: true,
  });
});

test("history preserves the parent through a Task, host check and settings", () => {
  const goal = { tab: "goals", goalId: "goal-G1" } as const;
  const task = { ...goal, taskId: "task-G1-7" };
  const check = {
    tab: "home",
    hostCheck: { id: "p", digest, back: goal },
  } as const;
  const context = {
    workplaceParent: "goals",
    workplaceSourceBack: true,
    workplaceSettingsBack: true,
  } as const;
  for (const view of [task, check]) {
    const settings = { ...view, settings: "display" } as const;
    const state = structuredClone(viewState(settings, context));
    assert.deepEqual(historyContext(state, viewFromState(state)!), context);
    assert.deepEqual(historyContext(state, goal), { workplaceParent: "goals" });
  }
  const detached = {
    workplaceParent: "goals",
    workplaceParentDetached: true,
  } as const;
  assert.deepEqual(historyContext(viewState(goal, detached), goal), detached);
});
