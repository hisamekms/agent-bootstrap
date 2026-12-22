import assert from "node:assert/strict";
import { test } from "node:test";
import {
  settingsSectionNames,
  type View,
} from "../src/operator-ui/web/view-history.ts";
import {
  isWorkplaceAppPath,
  restoreView,
  viewFromNotification,
  viewFromPath,
  viewPath,
} from "../src/operator-ui/web/view-path.ts";

test("Workplace screen paths round-trip", () => {
  const digest = "a".repeat(64);
  for (const [path, view] of [
    ["/activity", { tab: "activity" }],
    ["/goals", { tab: "goals" }],
    ["/goals/goal%3F", { tab: "goals", goalId: "goal?" }],
    ["/tasks/task%23", { tab: "goals", taskId: "task#" }],
    ["/history", { tab: "home", history: true }],
    [
      `/host-checks/proposal%3A1/${digest}`,
      {
        tab: "home",
        hostCheck: { id: "proposal:1", digest, back: { tab: "home" } },
      },
    ],
    ["/improvements", { tab: "improvements" }],
    ["/problems", { tab: "improvements", problems: true }],
    ...settingsSectionNames.map(
      (settings) =>
        [`/settings/${settings}`, { tab: "home", settings }] as const,
    ),
  ] satisfies (readonly [string, View])[]) {
    assert.equal(viewPath(view), path);
    assert.deepEqual(viewFromPath(path), view);
    assert.ok(isWorkplaceAppPath(path), path);
    assert.deepEqual(viewFromPath(`${path}/`), view);
    assert.ok(isWorkplaceAppPath(`${path}/`), path);
  }
  assert.deepEqual(viewFromPath("/"), { tab: "home" });
  assert.equal(viewPath({ tab: "home" }), "/");
  assert.deepEqual(viewFromPath("/tasks/G20-2", "?view=decisions"), {
    tab: "home",
  });
  assert.deepEqual(viewFromPath("/tasks/G20-2", "?view=invalid"), {
    tab: "goals",
    taskId: "G20-2",
  });
});

test("paths prefer refs and carry only the fields needed to open the screen", () => {
  const goal: View = { tab: "goals", goalId: "opaque-goal-id" };
  const task: View = { ...goal, taskId: "opaque-task-id" };
  assert.equal(viewPath(goal), "/goals/opaque-goal-id");
  assert.equal(viewPath(task), "/tasks/opaque-task-id");
  assert.equal(viewPath(goal, { goalRef: "G20" }), "/goals/G20");
  assert.equal(
    viewPath(task, { goalRef: "G20", taskRef: "G20-2" }),
    "/tasks/G20-2",
  );
  assert.deepEqual(viewFromPath("/tasks/G20-2"), {
    tab: "goals",
    taskId: "G20-2",
  });
  assert.equal(
    viewPath({ ...task, settings: "delegation" }),
    "/settings/delegation",
  );
});

test("Workplace paths reject unknown routes and unsafe or malformed segments", () => {
  for (const path of [
    "",
    "goals",
    "//",
    "/foo",
    "/../etc/passwd",
    "/index.html/x",
    "/goals//",
    "/goals//id",
    "/now/history",
    "/improvements/history",
    "/tasks",
    "/tasks/a/b",
    "/tasks/id//",
    "/tasks/.",
    "/tasks/..",
    "/tasks/%2e%2e",
    "/tasks/a%2fb",
    "/tasks/a%2Fb",
    "/tasks/a\\b",
    "/tasks/a%5Cb",
    "/tasks/%",
    "/tasks/%00",
    "/tasks/%20",
    "/tasks/%7f",
    "/tasks/%e3%81%82",
    "/tasks/id?view=goals",
    "/tasks/id#fragment",
    "/tasks/id\n",
    `/tasks/${"a".repeat(257)}`,
    "/decisions/host-checks/id",
    "/decisions/host-checks//digest",
    "/decisions/host-checks/id/digest/junk",
    `/decisions/host-checks/${"%21".repeat(256)}/${"%21".repeat(256)}`,
    "/decisions/history/junk",
    "/settings/unknown",
    "/settings/memory//",
  ]) {
    assert.equal(viewFromPath(path), undefined, JSON.stringify(path));
    assert.equal(isWorkplaceAppPath(path), false, JSON.stringify(path));
  }
});

test("history restoration prefers valid state and otherwise reads the path", () => {
  const path = "/tasks/G31-1/";
  const task = { tab: "goals", taskId: "G31-1" };
  assert.deepEqual(restoreView(null, path), task);
  assert.deepEqual(restoreView({ workplaceView: { tab: "bad" } }, path), task);
  assert.deepEqual(restoreView({ workplaceView: { tab: "decisions" } }, path), {
    tab: "home",
  });
  assert.equal(restoreView(null, "/unrecognized"), undefined);
});

test("notifications open the same destinations as their saved URLs", () => {
  for (const [notification, path] of [
    ["decisions", "/"],
    ["goals", "/goals"],
    ["problems", "/problems"],
    ["delegation", "/settings/delegation"],
  ]) {
    const expected = viewFromPath(path!);
    assert.deepEqual(viewFromNotification(notification), expected);
    assert.deepEqual(viewFromPath("/", `?view=${notification}`), expected);
  }
  assert.equal(viewFromNotification("improvements"), undefined);
});

test("saved URLs from the four tabs open their corresponding screens", () => {
  for (const [oldPath, path] of [
    ["/now", "/"],
    ["/decisions", "/"],
    ["/decisions/history", "/history"],
    ["/decisions/host-checks/proposal/digest", "/host-checks/proposal/digest"],
    ["/goals", "/goals"],
    ["/improvements", "/improvements"],
    ["/problems", "/problems"],
  ] as const) {
    const view = viewFromPath(oldPath);
    assert.ok(view, oldPath);
    assert.deepEqual(view, viewFromPath(path));
    assert.equal(viewPath(view), path);
  }
});
