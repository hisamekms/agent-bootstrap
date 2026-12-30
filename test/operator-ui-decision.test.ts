import { plannerQuestionBases } from "../src/local-orchestrator/question-schema.ts";
import { failureGuide } from "../src/local-orchestrator/operator-attention.ts";
import { memoryPanel } from "../src/operator-ui/web/memory-panel.ts";
import { outputLanguageSetting } from "../src/operator-ui/web/output-language-setting.ts";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import {
  configRoot,
  projectConfigDirectory,
  writePrivateConfig,
} from "../src/config/layers.ts";
import { watchAuthRenewalNotices } from "../src/local-orchestrator/auth-notices.ts";
import {
  operatorActivityRevision,
  operatorNow,
  projectOperatorInbox,
} from "../src/local-orchestrator/operator-read.ts";
import { configEnv } from "./config-fixture.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";
import {
  createPreviewMethods,
  decisionCardFixtures,
} from "../spike/operator-ui/preview-fixtures.ts";
import { workerNoChangesReason } from "../src/local-orchestrator/operator-attention.ts";
import { goalPublishConfirmation } from "../src/publish/protocol.ts";
import {
  goalDelegation,
  projectInstructionsEditor,
} from "../src/operator-ui/web/delegation-panel.ts";
import { disclosure, restoreFocus } from "../src/operator-ui/web/dom.ts";
import { createConciergeWindow } from "../src/operator-ui/web/concierge-window.ts";
import { decisionPresentation } from "../src/operator-ui/web/decision-card.ts";
import {
  checkApprovalControls,
  createHostPanel,
  createInboxPanel,
  environmentControls,
  executionDuration,
  goalBaseUpdate,
  goalExport,
  goalProgress,
  goalNoteSection,
  goalPublishPanel,
  problemActions,
  taskWorkflowControls,
  workplaceStopControls,
} from "../src/operator-ui/web/panel.ts";
import type { WorkplaceChannel } from "../src/operator-ui/web/channel.ts";
import {
  viewState,
  type ViewHistory,
  type ViewHistoryState,
} from "../src/operator-ui/web/view-history.ts";
import { restoreView, viewFromPath } from "../src/operator-ui/web/view-path.ts";
import {
  aiPending,
  countYourTurn,
  isProposal,
  pendingDecisions,
  validReviewFindings,
  validTaskChanges,
  type Activity,
  type AgentDecision,
  type GoalDetail,
  type Methods,
  type PanelInboxItem,
  type Proposal,
  type Problem,
  type ReviewFindings,
  type TaskDetail,
} from "../src/operator-ui/web/protocol.ts";

class TestElement extends EventTarget {
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  title = "";
  children: TestElement[] = [];
  parent: TestElement | undefined;
  id = "";
  className = "";
  disabled = false;
  hidden = false;
  open = false;
  tabIndex = 0;
  checked = false;
  value = "";
  rows = 0;
  maxLength = -1;
  selectionStart = 0;
  selectionEnd = 0;
  attributes = new Map<string, string>();

  readonly tag: string;

  constructor(tag = "") {
    super();
    this.tag = tag;
  }

  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild() {
    return this.children[0];
  }
  get parentElement() {
    return this.parent;
  }
  get lastElementChild() {
    return this.children.at(-1);
  }
  get isConnected() {
    return Boolean(this.parent);
  }

  contains(node: TestElement) {
    return Boolean(this.find((candidate) => candidate === node));
  }
  private text = "";

  get textContent(): string {
    return this.text + this.children.map((node) => node.textContent).join("");
  }

  get visibleText(): string {
    if (this.hidden || this.matches(".sr-only, .warning-explanation"))
      return "";
    const children =
      this.tag === "details" && !this.open
        ? this.children.filter(({ tag }) => tag === "summary")
        : this.children;
    return this.text + children.map((node) => node.visibleText).join("");
  }

  set textContent(value: string) {
    this.text = value;
    for (const child of this.children) child.parent = undefined;
    this.children = [];
  }

  append(...children: Array<TestElement | string>) {
    const adopted = this.adopt(children);
    this.children.push(...adopted);
  }

  prepend(...children: Array<TestElement | string>) {
    const adopted = this.adopt(children);
    this.children.unshift(...adopted);
  }

  private adopt(children: Array<TestElement | string>) {
    return children.map((value) => {
      const child = typeof value === "string" ? new TestElement() : value;
      if (typeof value === "string") child.textContent = value;
      child.remove();
      child.parent = this;
      return child;
    });
  }

  replaceChildren(...children: TestElement[]) {
    this.textContent = "";
    this.append(...children);
  }

  remove() {
    if (this.parent)
      this.parent.children = this.parent.children.filter(
        (child) => child !== this,
      );
    this.parent = undefined;
  }

  find(predicate: (node: TestElement) => boolean): TestElement | undefined {
    if (predicate(this)) return this;
    for (const child of this.children) {
      const match = child.find(predicate);
      if (match) return match;
    }
  }

  querySelector(selector: string) {
    if (selector === ":scope > summary")
      return this.children.find(({ tag }) => tag === "summary");
    return this.querySelectorAll(selector)[0];
  }

  private matches(selector: string): boolean {
    return selector.split(", ").some((part) => {
      if (part === "*") return true;
      if (part === "[hidden]") return this.hidden;
      if (part === ".decision-decline[aria-expanded=true]")
        return (
          this.matches(".decision-decline") &&
          this.getAttribute("aria-expanded") === "true"
        );
      if (part === "details[open]") return this.tag === "details" && this.open;
      if (part === "details:not([open])")
        return this.tag === "details" && !this.open;
      if (part.startsWith("[data-")) {
        const key = part
          .slice(6, -1)
          .replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
        return Object.hasOwn(this.dataset, key);
      }
      if (part.includes(".")) {
        const [tag, name] = part.split(".");
        return (
          (!tag || this.tag === tag) &&
          this.className.split(" ").includes(name!)
        );
      }
      return this.tag === part;
    });
  }

  querySelectorAll(selector: string): TestElement[] {
    return this.children.flatMap((child) => [
      ...(child.matches(selector) ? [child] : []),
      ...child.querySelectorAll(selector),
    ]);
  }

  closest(selector: string): TestElement | undefined {
    return this.matches(selector) ? this : this.parent?.closest(selector);
  }

  removeAttribute(key: string) {
    this.attributes.delete(key);
  }

  getAttribute(key: string) {
    return this.attributes.get(key) ?? null;
  }
  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
  }
  focus() {
    Object.assign(document, { activeElement: this });
  }
  click() {
    if (!this.disabled) this.dispatchEvent(new Event("click"));
  }
  setRangeText(text: string, start: number, end: number) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
}

function hasPhraseInput(root: TestElement) {
  return Boolean(
    root.find(
      (node) =>
        node.tag === "input" &&
        node.attributes.get("aria-label") !== "PR タイトル",
    ),
  );
}

function byName(root: TestElement, name: string | RegExp) {
  return root.find((node) => {
    const label = node.attributes.get("aria-label");
    return (
      label !== undefined &&
      (typeof name === "string" ? label === name : name.test(label))
    );
  });
}

function openWorkFold(root: TestElement, key: string) {
  const summary = root.find(
    (node) => node.tag === "summary" && node.dataset.focusKey === key,
  );
  assert.ok(summary?.parent, key);
  summary.parent.open = true;
  return summary.parent;
}

function operationsMenu(root: TestElement, subject: "Goal" | "Task") {
  const trigger = root.find(
    (node) =>
      node.tag === "button" &&
      node.getAttribute("aria-label") === `${subject} の操作`,
  );
  assert.ok(trigger);
  if (trigger.getAttribute("aria-expanded") === "false") trigger.click();
  const menu = root.find(
    (node) =>
      node.getAttribute("role") === "menu" &&
      node.id === trigger.getAttribute("aria-controls"),
  );
  assert.ok(menu && !menu.hidden);
  return { trigger, menu };
}

function operationItem(menu: TestElement, label: string) {
  const item = menu.find(
    (node) =>
      node.getAttribute("role") === "menuitem" && node.textContent === label,
  );
  assert.ok(item, label);
  return item;
}

function chooseOperation(
  root: TestElement,
  subject: "Goal" | "Task",
  label: string,
) {
  const { menu, trigger } = operationsMenu(root, subject);
  const item = operationItem(menu, label);
  assert.equal(item.getAttribute("aria-disabled"), null, label);
  item.click();
  assert.ok(menu.hidden, label);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
}

function assertUniqueGoalDecisions(
  root: TestElement,
  goal: GoalDetail,
  inbox: PanelInboxItem[],
) {
  const detail = root.querySelector(".goal-detail")!;
  const tasks = new Set(goal.tasks.map(({ id }) => id));
  const decisions = pendingDecisions(inbox).filter(
    (item) =>
      !aiPending(item) &&
      (item.subject.goalId === goal.id ||
        (item.subject.taskId && tasks.has(item.subject.taskId))),
  );
  assert.ok(decisions.length);
  for (const decision of decisions) {
    const control = detail.find(
      ({ dataset }) => dataset.focusKey === `detail:${decision.id}`,
    );
    const row =
      control?.closest(".goal-decision") ??
      control?.closest(".goal-pr-decision");
    assert.ok(row, decision.id);
    const matches = detail
      .querySelectorAll("*")
      .filter(
        (node) =>
          node.dataset.focusKey?.includes(decision.id) &&
          (node === control || !row.contains(node)),
      );
    assert.equal(matches.length, 1, decision.id);
    assert.equal(matches[0], control, decision.id);
    if (decision.kind === "host-check")
      assert.ok(
        !detail.find(
          ({ dataset }) => dataset.focusKey === `next-host-check:${goal.id}`,
        ),
      );
  }
}

function decisionDocument(t: TestContext, ids: string[] = []) {
  const elements = new Map(
    [
      "inbox-items",
      "answer-batch",
      "answer-results",
      "empty-inbox",
      "home-decisions-heading",
      ...ids,
    ].map((id) => [id, new TestElement()]),
  );
  const document = Object.assign(new EventTarget(), {
    activeElement: null,
    hidden: false,
    getElementById: (id: string) => elements.get(id),
    createElement: (tag: string) => new TestElement(tag),
    createElementNS: (_ns: string, tag: string) => new TestElement(tag),
    createTextNode(text: string) {
      const node = new TestElement();
      node.textContent = text;
      return node;
    },
  });
  const storage = new Map<string, string>();
  for (const [key, value] of Object.entries({
    document,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
    Node: TestElement,
    HTMLElement: TestElement,
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
    },
    window: Object.assign(new EventTarget(), { setInterval() {}, open() {} }),
    WebSocket: { OPEN: 1 },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const inbox = elements.get("inbox-items")!;
  const batch = elements.get("answer-batch")!;
  const scope = new TestElement();
  const findAction = (key: string, root = scope) =>
    root.find(({ dataset }) => dataset.focusKey === key);
  function click(key: string, root = scope) {
    const node = findAction(key, root);
    assert.ok(node && !node.disabled, key);
    node.dispatchEvent(new Event("click"));
  }
  scope.append(inbox, batch, elements.get("home-decisions-heading")!);
  return { inbox, batch, findAction, click, elements, storage };
}

const id = "proposal";
const first = "a".repeat(64);
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("Goal operation menus reveal controls and explain unavailable actions", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const noPr = methods["goal.get"]({ id: "G3" });
  noPr.discardWithoutPr = true;
  const requests: (keyof Methods)[] = [];
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      requests.push(method);
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  const goals = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  async function view(ref: string) {
    if (findAction("back-list", goals)) {
      click("back-list", goals);
      await settle();
    }
    click(`goal-${ref}`, goals);
    await settle();
  }

  await view("G1");
  const { trigger, menu } = operationsMenu(goals, "Goal");
  assert.equal(trigger.getAttribute("aria-haspopup"), "menu");
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, operationItem(menu, "Concierge に相談"));
  const anchor = trigger.parent!;
  const press = (key: string) =>
    anchor.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), { key }),
    );
  press("ArrowDown");
  assert.equal(document.activeElement, operationItem(menu, "任せ方を変える"));
  const unavailable = operationItem(menu, "PR を作る");
  assert.equal(unavailable.getAttribute("aria-disabled"), "true");
  const reason = menu.find(
    ({ id }) => id === unavailable.getAttribute("aria-describedby"),
  );
  assert.match(reason?.visibleText ?? "", /PR 公開が無効|統合/);
  unavailable.click();
  assert.equal(menu.hidden, false);
  press("Escape");
  assert.equal(document.activeElement, trigger);
  assert.equal(menu.hidden, true);
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.ok(!menu.textContent.includes("Goal を取り消す"));
  assert.ok(operationItem(menu, "Workplace を全停止"));
  assert.match(
    goals.querySelector(".work-header-main")!.visibleText,
    /Task\d+\/\d+ 完了 · 実行中/,
  );

  for (const [label, key] of [
    ["任せ方を変える", "goal-delegation:goal-G1"],
    ["ベースを更新", "goal-base:goal-G1"],
  ] as const) {
    chooseOperation(goals, "Goal", label);
    assert.equal(document.activeElement, findAction(key, goals));
    assert.equal(findAction(key, goals)?.getAttribute("aria-expanded"), "true");
  }
  chooseOperation(goals, "Goal", "任せ方を変える");
  assert.equal(
    findAction("goal-delegation:goal-G1", goals)?.getAttribute("aria-expanded"),
    "true",
  );

  await view("G2");
  assert.ok(!requests.includes("decision.history"));
  openWorkFold(goals, "goal-info:goal-G2");
  const history = openWorkFold(goals, "goal-agent-history:goal-G2");
  history.dispatchEvent(new Event("toggle"));
  await settle();
  assert.ok(requests.includes("decision.history"));
  assert.match(history.visibleText, /小さなテストの登録/);
  assert.ok(byName(history, "AI が却下"));

  await view("G3");
  assert.ok(
    operationItem(
      operationsMenu(goals, "Goal").menu,
      "Goal を取り消す",
    ).closest(".work-menu-danger"),
  );
  chooseOperation(goals, "Goal", "Goal を取り消す");
  assert.equal(
    document.activeElement,
    findAction("discard-nopr:goal-G3", goals),
  );
  assert.equal(
    operationItem(
      operationsMenu(goals, "Goal").menu,
      "Concierge に相談",
    ).getAttribute("aria-disabled"),
    "true",
  );

  await view("G5");
  chooseOperation(goals, "Goal", "書き出し");
  assert.equal(document.activeElement, findAction("export:goal-G5", goals));

  await view("G11");
  for (const [label, key, danger] of [
    ["届け方を変える", "goal-delivery:goal-G11", false],
    ["マージ", "pr-merge:goal-G11", false],
    ["自動マージ", "pr-auto:goal-G11", false],
    ["PR を閉じる", "pr-close:goal-G11", true],
    ["PR を閉じて Goal を取り消す", "pr-closeDiscard:goal-G11", true],
  ] as const) {
    assert.equal(
      Boolean(
        operationItem(operationsMenu(goals, "Goal").menu, label).closest(
          ".work-menu-danger",
        ),
      ),
      danger,
    );
    chooseOperation(goals, "Goal", label);
    assert.equal(document.activeElement, findAction(key, goals));
  }

  await view("G15");
  chooseOperation(goals, "Goal", "手で完了にする");
  assert.equal(
    document.activeElement,
    findAction("complete-after-merge:goal-G15", goals),
  );

  await view("G19");
  chooseOperation(goals, "Goal", "もう一度送る");
  assert.equal(
    document.activeElement,
    findAction("attention:publish:goal-G19", goals),
  );

  await view("G24");
  assert.equal(findAction("retry-decomposition:goal-G24", goals), undefined);
  assert.ok(
    !requests.some((method) =>
      [
        "goal.publish",
        "goal.export",
        "goal.discard",
        "goal.closePr",
        "goal.closePrAndDiscard",
        "goal.merge",
        "goal.setAutoMerge",
        "goal.updateBase",
      ].includes(method),
    ),
  );
});

test("Goal base controls show both commits and send the fresh preview phrase", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const first = { from: "1".repeat(40), to: "2".repeat(40) };
  const fresh = { from: first.from, to: "3".repeat(40) };
  const goal = {
    id: "goal-id",
    ref: "G1",
    baseUpdatePreview: first,
  } as GoalDetail;
  const requests: unknown[] = [];
  const refreshes: unknown[][] = [];
  const [card] = goalBaseUpdate(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        if (method === "goal.get")
          return { ...goal, baseUpdatePreview: fresh } as Methods[M]["result"];
        requests.push(params);
        throw new Error("stale-base");
      },
    },
    goal,
    (...args) => {
      refreshes.push(args);
    },
  );
  const root = card as unknown as TestElement;
  const view = new TestElement();
  view.append(root);
  click("base:goal-id", root);
  await settle();
  assert.match(root.textContent, /111111111111 → 333333333333/);
  assert.equal(hasPhraseInput(root), false);
  assert.doesNotMatch(root.textContent, /update-goal-base/);
  const submit = findAction("base:goal-id:confirm", root)!;
  assert.equal(submit.disabled, false);
  click("base:goal-id:confirm", root);
  // A second click while the request is in flight sends nothing more.
  assert.equal(submit.disabled, true);
  submit.dispatchEvent(new Event("click"));
  await settle();
  assert.deepEqual(requests, [
    { id: "goal-id", confirm: "update-goal-base G1 333333333333", ...fresh },
  ]);
  assert.match(root.textContent, /状況が変わりました/);
  // The stale rejection leaves a fresh preview one step away.
  assert.equal(findAction("base:goal-id:confirm", root), undefined);
  assert.equal(document.activeElement, findAction("base:goal-id", root));
  assert.equal(findAction("base:goal-id", root)?.disabled, false);
  assert.deepEqual(refreshes, [
    ["状況が変わりました。最新の内容を確認してください。", false],
  ]);

  // A view hidden mid-request reports that its status went unseen.
  click("base:goal-id", root);
  await settle();
  click("base:goal-id:confirm", root);
  view.hidden = true;
  await settle();
  assert.deepEqual(refreshes.at(-1), [
    "状況が変わりました。最新の内容を確認してください。",
    true,
  ]);
});

test("Workplace environment and shutdown confirm before dispatching", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const key = "a".repeat(64);
  const confirmation = "b".repeat(64);
  const revision = "c".repeat(64);
  const calls: Array<[string, unknown]> = [];
  let destinations = ["registry.npmjs.org:443", "registry.example.org:8443"];
  let failStop = false;
  const request = {
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      calls.push([method, params]);
      if (method === "workplace.stop" && failStop)
        throw new Error("write-failed");
      if (method === "environment.build" && destinations.length === 0)
        throw new Error("environment-build-running");
      const replies = {
        "environment.buildPreview": {
          key,
          confirmation,
          destinations,
          responsibilityNotice: "You are responsible for install scripts.",
        },
        "environment.build": { state: "running", key },
        "workplace.stopPreview": { runningTasks: 2, revision },
        "workplace.stop": { stopping: true },
      };
      return replies[method as keyof typeof replies] as Methods[M]["result"];
    },
  };
  const root = new TestElement();
  root.append(
    ...(environmentControls(
      request,
      {
        status: { key, state: "missing", hasLock: true, size: 0 },
        build: null,
      },
      () => {},
    ) as unknown as TestElement[]),
  );
  root.append(
    workplaceStopControls(request, () => {}) as unknown as TestElement,
  );
  click("environment:build", root);
  await settle();
  assert.match(root.textContent, /Provisioner VM がネットワークに接続します/);
  assert.match(
    root.textContent,
    /registry.npmjs.org:443、registry.example.org:8443/,
  );
  assert.match(root.textContent, /You are responsible for install scripts/);
  assert.deepEqual(calls, [["environment.buildPreview", {}]]);
  click("environment:build:confirm", root);
  await settle();
  assert.deepEqual(calls.at(-1), ["environment.build", { confirmation }]);
  destinations = [];
  click("environment:build", root);
  await settle();
  assert.match(root.textContent, /許可されたネットワーク接続先はありません/);
  click("environment:build:confirm", root);
  await settle();
  assert.match(root.textContent, /別の環境の準備が進行中です/);
  root.replaceChildren(
    ...(environmentControls(
      request,
      {
        status: { key, state: "missing", hasLock: true, size: 0 },
        build: { state: "running", key },
      },
      () => {},
    ) as unknown as TestElement[]),
  );
  assert.match(root.textContent, /環境を準備中/);
  assert.equal(findAction("environment:build", root), undefined);
  root.append(
    workplaceStopControls(request, () => {}) as unknown as TestElement,
  );
  click("workplace:stop", root);
  await settle();
  assert.match(root.textContent, /実行中の Task が 2 件あります/);
  assert.deepEqual(calls.at(-1), ["workplace.stopPreview", {}]);
  click("memory:handoff-draft", root);
  await settle();
  assert.deepEqual(calls.at(-1), [
    "concierge.draft",
    {
      text: "【ホストからの引き継ぎリマインダー】残作業と次の手順を handoff に保存してください。",
    },
  ]);
  assert.equal(
    calls.some(([method]) => method === "workplace.stop"),
    false,
  );
  assert.match(root.visibleText, /Enter を押して送信/);
  click("workplace:stop:confirm", root);
  await settle();
  assert.deepEqual(calls.at(-1), [
    "workplace.stop",
    { confirm: "Workplace を終える", revision },
  ]);
  failStop = true;
  click("workplace:stop", root);
  await settle();
  click("workplace:stop:confirm", root);
  await settle();
  assert.match(root.textContent, /終了を記録できませんでした。.*Ctrl-C/);
});

function details(digest: string): Extract<Proposal, { kind: "goal" }> {
  return {
    id,
    ref: null,
    goalRef: null,
    taskRef: null,
    digest,
    kind: "goal",
    status: "pending",
    gate: "goal-registration",
    effectivePolicy: "human",
    policySource: "default",
    loosening: [],
    origin: { kind: "operator" },
    diffStat: null,
    paths: ["src/"],
    actors: ["Executor"],
    profiles: ["base"],
    maxTasks: 1,
    budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 100 },
    pathViolations: [],
    modelText: {
      description:
        digest === first ? "Before" : "<em>Updated</em>\nSecond line",
      acceptance: ["Pass\nAlso pass"],
    },
  };
}

function row(digest: string, id = "proposal"): PanelInboxItem {
  return {
    id: `goal-registration:${id}`,
    kind: "goal-registration",
    weight: "action",
    state: "open",
    title: "Goal",
    at: "2026-11-26T00:00:00Z",
    subject: { proposalId: id },
    next: "approve proposal",
    answer: {
      id,
      digest,
      kind: "goal",
      title: "Title",
      agentGates: [],
      approve: true,
      reject: true,
    },
  };
}

test("decision cards show each subject and parent ref at most once", (t) => {
  decisionDocument(t);
  const panel = createInboxPanel(
    {
      async request() {
        throw new Error("Unexpected request");
      },
    },
    () => {},
    () => {},
    () => {},
  );
  const base = row(first);
  const subject = {
    ...base.subject,
    goalId: "goal-1",
    goalRef: "G1",
    ref: "G1",
  };
  const goalLink = (_id?: string | null, ref?: string | null) => {
    const link = document.createElement("button");
    link.className = "ref";
    link.textContent = `Goal ${ref}`;
    return [link];
  };
  const refs = (item: PanelInboxItem, goalRef?: string) =>
    Array.from(
      panel
        .card(item, goalLink, goalRef ? { goalRef } : {})
        .querySelectorAll(".ref"),
      ({ textContent }) => textContent,
    );
  const goal = { ...base, subject };
  const task = {
    ...base,
    kind: "task-registration",
    subject,
  } satisfies PanelInboxItem;
  const integration = {
    ...base,
    kind: "integration",
    subject: { ...subject, ref: "G1-4", taskRef: "G1-4" },
  } satisfies PanelInboxItem;
  assert.deepEqual(refs(goal), ["G1"]);
  assert.deepEqual(refs(task), ["Goal G1"]);
  assert.deepEqual(refs(task, "G1"), []);
  assert.deepEqual(refs(integration), ["G1-4", "Goal G1"]);
  assert.deepEqual(refs(integration, "G1"), ["G1-4"]);
});

test("v2 Task inbox cards link to the Task and any available PR", (t) => {
  const { inbox, click } = decisionDocument(t);
  const opened: string[][] = [];
  const panel = createInboxPanel(
    { request: async () => assert.fail("Unexpected request") },
    () => {},
    () => {},
    () => {},
    undefined,
    undefined,
    (goalId, taskId) => opened.push([goalId, taskId]),
  );
  const prUrl = "https://github.com/example/project/pull/17";
  const base = {
    state: "open",
    weight: "action",
    subject: { goalId: "goal", taskId: "task", taskRef: "G1-2" },
    at: "2026-12-06T00:00:00.000Z",
    prNumber: 17,
    prUrl,
  } as const;
  const items = [
    {
      ...base,
      id: "task-v2-review:task:3",
      kind: "task-v2-review",
      title: "Task G1-2 のレビュー待ち (PR #17)",
      next: "Task の変更をレビューしてください。",
    },
    {
      ...base,
      id: "task-v2-merge:task:4",
      kind: "task-v2-merge",
      title: "Task G1-2 の PR #17 を GitHub でマージしてください",
      next: "GitHub で squash merge してください。",
    },
    ...(
      [
        "task-v2-already-applied",
        "task-v2-auto-merge-sample",
        "task-v2-merge-queue-notice",
      ] as const
    ).map((kind) => ({
      ...base,
      kind,
      id: kind,
      weight: "info" as const,
      title: "Task G1-2 の通知",
      next: "変更を確認できます。",
    })),
    {
      ...base,
      kind: "task-v2-held",
      id: "task-v2-held:task:5",
      title: "Task G1-2 が止まっています（Executor の質問）",
      next: "agent-bootstrap --target project show task",
      workplaceNext: "質問に回答してください（Task 詳細で回答）。",
      reminder: {
        id: "reminder",
        at: "2026-12-06T12:00:00.000Z",
        waitedMs: 43_200_000,
        text: "判断待ちの再通知（12 時間経過） Goal G1「計画」 / Task G1-2「実装」 · Executor の質問",
      },
    },
  ] satisfies PanelInboxItem[];
  for (const item of items) {
    inbox.replaceChildren(panel.card(item, () => []) as unknown as TestElement);
    const link = inbox.querySelector("a");
    assert.equal(link?.attributes.get("href"), prUrl);
    assert.equal(link?.textContent, "PR #17");
    assert.match(inbox.visibleText, /Task G1-2 を開く/);
    assert.ok(
      inbox.visibleText.includes(
        "workplaceNext" in item ? item.workplaceNext : item.next,
      ),
    );
    assert.doesNotMatch(
      inbox.visibleText,
      /CLI コマンドをコピー|AI が回答予定|agent-bootstrap.*show task/,
    );
    click(`detail:${item.id}`);
  }
  assert.deepEqual(
    opened,
    items.map(() => ["goal", "task"]),
  );
  panel.render(
    items.filter(({ weight }) => weight === "action"),
    () => [],
    () => undefined,
  );
  assert.match(
    inbox.visibleText,
    /判断待ちの再通知（12 時間経過）.*Task G1-2「実装」.*Executor の質問/,
  );

  const goal = {
    ...base,
    kind: "goal-v2-held",
    id: "goal-v2-held:goal",
    subject: { goalId: "goal", goalRef: "G1" },
    title: "Goal G1 が止まっています（Goal ノートがない）",
    next: "agent-bootstrap --target project show goal",
    workplaceNext: "Goal 詳細で理由を確認してください。",
  } satisfies PanelInboxItem;
  inbox.replaceChildren(
    panel.card(goal, (id, ref) => {
      assert.equal(id, "goal");
      assert.equal(ref, "G1");
      const link = document.createElement("button");
      link.textContent = "Goal G1";
      return [link];
    }) as unknown as TestElement,
  );
  assert.match(
    inbox.visibleText,
    /Goal G1 が止まっています.*Goal 詳細で理由を確認してください。.*Goal G1/s,
  );
  assert.doesNotMatch(inbox.visibleText, /agent-bootstrap.*show goal/);
});

test("the home decision queue keeps an advisory credential notice unread until explicit acknowledgement", async (t) => {
  const { inbox, click, findAction } = decisionDocument(t, [
    "home-decision-change",
    "decision-compact",
  ]);
  const id = "task-v2-advisory-notice:credential-notice";
  const watched: string[] = [];
  const requests: unknown[] = [];
  let refreshes = 0;
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        assert.equal(method, "inbox.acknowledgeAdvisoryNotice");
        requests.push(params);
        return {} as Methods[M]["result"];
      },
    },
    () => refreshes++,
    (_node, ids) => watched.push(...ids),
    () => {},
    undefined,
    undefined,
    undefined,
    undefined,
    {
      root: document.createElement("section"),
      focusConcierge() {},
      allowHostChecks: () => false,
      waitingTasks: () => undefined,
      presentation: decisionPresentation,
      taskFor: async () => assert.fail("Unexpected Task read"),
      updateCounts() {},
    },
  );
  const item = {
    id,
    kind: "task-v2-advisory-notice",
    state: "open",
    weight: "action",
    title:
      "Task G1-2 (PR #17) の助言検査「advice」で認証情報を検出しました (credential-leak)",
    subject: { taskId: "task", taskRef: "G1-2" },
    at: "2026-12-06T00:00:00.000Z",
    next: "agent-bootstrap show task",
    workplaceNext: "Task の記録で助言検査の結果を確認できます。",
  } satisfies PanelInboxItem;
  panel.render(
    [item],
    () => [],
    () => undefined,
  );
  assert.equal(
    inbox.querySelector("[data-decision-id]")?.dataset.decisionId,
    id,
  );
  assert.deepEqual(watched, []);
  assert.deepEqual(requests, []);
  assert.deepEqual(decisionPresentation(item), {
    kind: "機密",
    question: item.title,
  });
  assert.ok(inbox.visibleText.includes(item.title));
  assert.equal(
    findAction(`advisory-seen:${id}`)?.textContent,
    "確認済みにする",
  );
  click(`advisory-seen:${id}`);
  await settle();
  assert.deepEqual(requests, [{ id }]);
  assert.equal(refreshes, 1);
});

test("Workplace accepts an observed GitHub merge at the displayed Task revision", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const id = "task-G1-8";
  const task = methods["task.get"]({ id });
  let refreshed = false;
  const controls = checkApprovalControls(
    task,
    {
      async request(method, params) {
        assert.equal(method, "task.review");
        assert.deepEqual(params, {
          id,
          revision: task.workflow!.revision,
          action: "accept-merged",
        });
        methods["task.review"](params as Methods["task.review"]["params"]);
        return {} as never;
      },
    },
    () => {
      refreshed = true;
    },
  ) as unknown as TestElement;
  assert.match(controls.visibleText, /PR は GitHub でマージ済みです/);
  assert.match(controls.visibleText, /この Task を完了として記録します/);
  assert.equal(
    findAction(`accept-merged:${id}`, controls)?.textContent,
    "マージを受け入れる",
  );
  click(`accept-merged:${id}`, controls);
  await settle();
  assert.equal(refreshed, true);
  assert.equal(methods["task.get"]({ id }).workflow?.stage, "done");
});

test("a v2 Task history link opens the Task and shows its approval carry", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const getTask = methods["task.get"];
  const getInbox = methods["inbox.list"];
  const item = {
    id: "task-v2-merge-queue-notice:carry",
    kind: "task-v2-merge-queue-notice",
    weight: "info",
    state: "open",
    subject: { goalId: "goal-G25", taskId: "task-G25-3", taskRef: "G25-3" },
    title: "Task G25-3 のマージキュー通知",
    at: new Date().toISOString(),
    next: "ホストが新しい先頭で検査を通し直します。",
  } satisfies PanelInboxItem;
  methods["inbox.list"] = (params) => [item, ...getInbox(params)];
  methods["task.get"] = (params) => {
    const { runningHostCheck: _running, ...task } = getTask(params);
    return {
      ...task,
      stage: "review",
      workflowStage: "ai-review",
      workflowHoldReason: null,
      workflowCarryPending: true,
    };
  };
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  click("goal-G25", goals);
  await settle();
  click(`detail:${item.id}`, goals);
  await settle();
  assert.match(goals.visibleText, /承認を引き継いでいます/);
  assert.doesNotMatch(goals.visibleText, /AI レビュー中/);
});

test("a stale approval reopens the card and previews the new digest before resubmitting", async (t) => {
  const { inbox, click } = decisionDocument(t);
  const updated = "b".repeat(64);
  let digest = first;
  const requests: string[] = [];
  const submitted: string[] = [];
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        requests.push(method);
        if (method === "proposal.get")
          return details(digest) as Methods[M]["result"];
        assert.equal(method, "proposal.answer");
        submitted.push((params as Methods["proposal.answer"]["params"]).digest);
        if (digest === first) {
          digest = updated;
          throw new Error("stale-digest");
        }
        return { id, ok: true, decision: "approve" } as Methods[M]["result"];
      },
    },
    refresh,
    () => {},
    () => {},
  );
  function refresh() {
    panel.render(
      [row(digest)],
      () => [],
      () => undefined,
    );
  }
  refresh();
  await settle();
  assert.deepEqual(requests, ["proposal.get"]);
  click("approve:goal-registration:proposal");
  await settle();
  click("submit-answer");
  await settle();
  assert.deepEqual(requests, [
    "proposal.get",
    "proposal.answer",
    "proposal.get",
  ]);
  const card = inbox.textContent;
  assert.match(card, /内容が変わりました。もう一度確認してください/);
  assert.match(card, /AI の記述説明<em>Updated<\/em>\nSecond line/);
  assert.ok(
    inbox.find(
      (node) =>
        node.className.includes("proposal-text") &&
        node.textContent === "Pass\nAlso pass",
    ),
  );
  assert.doesNotMatch(card, /a{12}|b{12}/);
  click("approve:goal-registration:proposal");
  await settle();
  assert.deepEqual(submitted, [first, updated]);
});

test("Goal registration cards show dependencies and overlap warnings alongside approval controls", async (t) => {
  const { inbox, findAction } = decisionDocument(t);
  const proposal = {
    ...details(first),
    dependsOn: [
      { id: "goal-16", ref: "G16", title: "準備する", status: "done" },
      { id: "goal-18", ref: "G18", title: "確認する", status: "active" },
    ],
    overlaps: [
      {
        goalId: "goal-17",
        goalRef: "G17",
        goalTitle: "設定を整理する",
        paths: ["src/a.ts", "src/b/"],
        omitted: 2,
      },
    ],
  };
  assert.ok(isProposal(proposal));
  assert.equal(
    isProposal({
      ...proposal,
      dependsOn: [{ ...proposal.dependsOn[0], ref: "T16" }],
    }),
    false,
  );
  assert.equal(
    isProposal({
      ...proposal,
      overlaps: [{ ...proposal.overlaps[0], paths: [] }],
    }),
    false,
  );
  const panel = createInboxPanel(
    {
      async request() {
        return proposal as never;
      },
    },
    () => {},
    () => {},
    () => {},
  );
  panel.render(
    [row(first)],
    () => [],
    () => undefined,
  );
  await settle();
  assert.match(
    inbox.visibleText,
    /開始条件G16 .*準備する（完了）、G18 .*確認する（進行中）の完了後/,
  );
  assert.match(inbox.visibleText, /他の Goal と範囲が重なっています/);
  assert.match(
    inbox.visibleText,
    /G17 .*設定を整理する: src\/a\.ts、src\/b\/（ほか 2 件）/,
  );
  assert.match(inbox.visibleText, /Goal 提案の dependsOn/);
  assert.equal(
    findAction("approve:goal-registration:proposal")?.disabled,
    false,
  );
  assert.equal(
    findAction("reject:goal-registration:proposal")?.disabled,
    false,
  );
});

test("Goal registration cards disable approval for a cancelled dependency", async (t) => {
  const { inbox, findAction } = decisionDocument(t);
  const proposal = {
    ...details(first),
    dependsOn: [
      { id: "goal-16", ref: "G16", title: "準備する", status: "cancelled" },
    ],
  };
  assert.ok(isProposal(proposal));
  const panel = createInboxPanel(
    {
      async request() {
        return proposal as never;
      },
    },
    () => {},
    () => {},
    () => {},
  );
  panel.render(
    [row(first)],
    () => [],
    () => undefined,
  );
  await settle();
  assert.match(inbox.visibleText, /準備する（取り消し済み）/);
  assert.match(
    inbox.visibleText,
    /依存先の Goal が取り消されています。この提案は承認できません。/,
  );
  assert.equal(
    findAction("approve:goal-registration:proposal")?.disabled,
    true,
  );
  assert.equal(
    findAction("reject:goal-registration:proposal")?.disabled,
    false,
  );
});

test("masked proposal fields show their names and allow single approval", async (t) => {
  const { inbox, click, findAction } = decisionDocument(t);
  const submitted: Methods["proposal.answer"]["params"][] = [];
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        if (method === "proposal.get")
          return {
            ...details(first),
            maskedFields: ["description", "acceptance"],
            modelText: {
              description: "説明の例 ［伏せ字］",
              acceptance: ["条件 ［伏せ字］"],
            },
          } as Methods[M]["result"];
        assert.equal(method, "proposal.answer");
        submitted.push(params as Methods["proposal.answer"]["params"]);
        return { id, ok: true } as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
  );
  panel.render(
    [row(first)],
    () => [],
    () => undefined,
  );
  await settle();
  const chip = inbox.find((node) => node.className.includes("warning-summary"));
  assert.match(chip!.visibleText, /伏せ字あり/);
  assert.ok(chip!.querySelector("svg"));
  assert.equal(
    findAction("approve:goal-registration:proposal")!.disabled,
    false,
  );
  click("detail:goal-registration:proposal");
  const detail = inbox.querySelector(".decision-detail")!;
  assert.match(
    detail.visibleText,
    /説明、受け入れ条件に資格情報らしい文字列があり、伏せています。/,
  );
  assert.match(detail.visibleText, /説明の例 ［伏せ字］/);
  click("detail:goal-registration:proposal");
  click("approve:goal-registration:proposal");
  await settle();
  assert.match(
    inbox.querySelector(".confirm")!.visibleText,
    /伏せ字を含む提案があります。/,
  );
  click("submit-answer");
  await settle();
  assert.deepEqual(submitted, [{ id, digest: first, decision: "approve" }]);
});

test("withheld proposal fields hide approval and batch selection before opening details", async (t) => {
  const { inbox, click, findAction } = decisionDocument(t);
  const submitted: Methods["proposal.answer"]["params"][] = [];
  const proposal = details(first);
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        if (method === "proposal.get")
          return {
            ...proposal,
            modelText: {
              ...proposal.modelText,
              acceptance: { withheld: true },
            },
          } as Methods[M]["result"];
        assert.equal(method, "proposal.answer");
        submitted.push(params as Methods["proposal.answer"]["params"]);
        return { id, ok: true, decision: "reject" } as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
  );
  panel.render(
    [row(first)],
    () => [],
    () => undefined,
  );
  const approve = findAction("approve:goal-registration:proposal")!;
  const checkbox = findAction("choose:goal-registration:proposal")!;
  assert.equal(approve.disabled, true);
  assert.equal(approve.hidden, false);
  assert.equal(checkbox.disabled, true);
  assert.equal(
    findAction("reject:goal-registration:proposal")!.disabled,
    false,
  );
  await settle();
  assert.equal(approve.hidden, true);
  assert.equal(checkbox.hidden, true);
  assert.equal(inbox.querySelector(".decision-detail")!.hidden, true);
  assert.match(
    inbox.visibleText,
    /隠した項目があるため、画面からは承認できません。CLI で内容を確認してください。/,
  );
  assert.match(inbox.visibleText, /非表示の項目は受け入れ条件です/);
  assert.match(inbox.visibleText, /approve proposal/);
  assert.deepEqual(submitted, []);

  click("detail:goal-registration:proposal");
  assert.equal(approve.hidden, true);
  assert.doesNotMatch(inbox.visibleText, /読んだ内容で確定します/);
  click("reject:goal-registration:proposal");
  click("submit-answer");
  await settle();
  assert.deepEqual(submitted, [{ id, digest: first, decision: "reject" }]);
});

test("answering instead of the AI requires confirmation and preserves credential withholding", async (t) => {
  const { inbox, click, findAction } = decisionDocument(t);
  const submitted: Methods["proposal.answer"]["params"][] = [];
  let blocked = false;
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        if (method === "proposal.get") {
          const { id } = params as Methods["proposal.get"]["params"];
          const proposal = {
            ...details(first),
            id,
            effectivePolicy: "agent",
            ...(submitted.some(
              (answer) => answer.id === id && answer.decision === "approve",
            ) && {
              status: "approved",
              goalRef: "G1",
            }),
          };
          if (!blocked) return proposal as Methods[M]["result"];
          return {
            ...proposal,
            modelText: {
              ...proposal.modelText,
              acceptance: { withheld: true },
            },
          } as Methods[M]["result"];
        }
        assert.equal(method, "proposal.answer");
        const answer = params as Methods["proposal.answer"]["params"];
        submitted.push(answer);
        return { id: answer.id, ok: true } as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
  );
  function render() {
    const item = row(first, blocked ? "blocked" : id);
    assert.ok("answer" in item);
    panel.render(
      [
        {
          ...item,
          answer: {
            ...item.answer,
            approve: false,
            reject: false,
            takeover: true,
          },
        },
      ],
      () => [],
      () => undefined,
    );
  }

  render();
  assert.equal(findAction("choose:goal-registration:proposal"), undefined);
  assert.equal(findAction("approve:goal-registration:proposal"), undefined);
  assert.equal(
    findAction("takeover:goal-registration:proposal")?.textContent,
    "自分で答える",
  );
  click("takeover:goal-registration:proposal");
  assert.match(inbox.textContent, /AI の代わりに回答します/);
  assert.ok(findAction("submit-takeover:approve")?.disabled);
  await settle();
  assert.match(inbox.textContent, /Before/);
  assert.deepEqual(submitted, []);
  click("cancel-answer");
  assert.equal(findAction("submit-takeover:approve"), undefined);
  click("takeover:goal-registration:proposal");
  await settle();
  click("submit-takeover:approve");
  await settle();
  assert.deepEqual(submitted, [
    { id, digest: first, decision: "approve", takeover: true },
  ]);

  blocked = true;
  render();
  click("takeover:goal-registration:blocked");
  await settle();
  assert.equal(findAction("submit-takeover:approve")?.hidden, true);
  assert.match(inbox.textContent, /隠した項目があるため/);
  click("submit-takeover:reject");
  await settle();
  assert.deepEqual(submitted[1], {
    id: "blocked",
    digest: first,
    decision: "reject",
    takeover: true,
  });
});

test("the closed card confirms on one line; opening detail approves the viewed digest directly", async (t) => {
  const { click, inbox, findAction } = decisionDocument(t);
  const approved: Array<[string, string]> = [];
  const calls: Array<[string, unknown]> = [];
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        calls.push([method, params]);
        if (method === "proposal.get") {
          const decided = calls.some(([name]) => name === "proposal.answer");
          return (
            decided
              ? { ...details(first), status: "approved", goalRef: "G12" }
              : details(first)
          ) as Methods[M]["result"];
        }
        return { id, ok: true } as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
    (item, ref) => approved.push([item.id, ref]),
  );
  panel.render(
    [row(first)],
    () => [],
    () => undefined,
  );
  await settle();
  click("approve:goal-registration:proposal");
  await settle();
  assert.equal(
    inbox.querySelector(".confirm")?.textContent,
    "「Title」を承認します。戻る承認を確定",
  );
  assert.doesNotMatch(inbox.visibleText, /AI の記述/);
  click("cancel-answer");
  click("detail:goal-registration:proposal");
  await settle();
  assert.equal(calls.length, 1);
  const detail = inbox.querySelector(".decision-detail")!;
  assert.match(detail.textContent, /読んだ内容で確定します/);
  assert.ok(findAction("approve:goal-registration:proposal", detail));
  click("approve:goal-registration:proposal", detail);
  await settle();
  assert.equal(findAction("submit-answer"), undefined);
  assert.deepEqual(calls[1], [
    "proposal.answer",
    { id, digest: first, decision: "approve" },
  ]);
  assert.deepEqual(approved, [["goal-registration:proposal", "G12"]]);
  const otherSurface = panel.card(row(first), () => [], {
    surface: "list",
  }) as unknown as TestElement;
  await settle();
  assert.deepEqual(
    calls.map(([method]) => method),
    ["proposal.get", "proposal.answer", "proposal.get", "proposal.get"],
  );
  assert.ok(
    findAction("approve:goal-registration:proposal", otherSurface)?.disabled,
  );
});

test("batch confirmation warns about masked proposals and excludes withheld ones", async (t) => {
  const { batch, click, findAction } = decisionDocument(t);
  const second = "b".repeat(64);
  const calls: unknown[] = [];
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        if (method === "proposal.get") {
          const { id } = params as Methods["proposal.get"]["params"];
          return {
            ...details(id === "proposal" ? first : second),
            id,
            ...(id === "another" && {
              maskedFields: ["acceptance"],
              modelText: {
                ...details(second).modelText,
                acceptance: ["Pass ［伏せ字］"],
              },
            }),
            ...(id === "withheld" && {
              modelText: {
                ...details(second).modelText,
                acceptance: { withheld: true },
              },
            }),
          } as Methods[M]["result"];
        }
        assert.equal(method, "proposal.answerMany");
        calls.push(params);
        return [] as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
  );
  panel.render(
    [row(second, "withheld"), row(first), row(second, "another")],
    () => [],
    () => undefined,
  );
  await settle();
  assert.ok(findAction("choose:goal-registration:withheld")!.hidden);
  for (const id of ["proposal", "another"]) {
    const check = findAction(`choose:goal-registration:${id}`)!;
    assert.equal(check.disabled, false);
    check.checked = true;
    check.dispatchEvent(new Event("change"));
  }
  assert.equal(batch.hidden, false);
  click("approve-batch");
  await settle();
  assert.equal(
    batch.querySelector(".confirm")?.textContent,
    "2 件を承認します。 伏せ字を含む提案があります。戻る承認を確定",
  );
  click("submit-answer");
  await settle();
  assert.deepEqual(calls, [
    {
      answers: [
        { id, digest: first, decision: "approve" },
        { id: "another", digest: second, decision: "approve" },
      ],
    },
  ]);
});

test("batch validation errors are announced in the confirmation", async (t) => {
  const { batch, click, findAction } = decisionDocument(t);
  const protectedRow = row(first, "protected");
  assert.ok("answer" in protectedRow);
  protectedRow.answer.kind = "integration";
  const entries = [row(first, "ready"), protectedRow];
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const integration = methods["proposal.get"]({
    id: "proposal-import-integration",
  });
  assert.equal(integration.kind, "integration");
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        assert.equal(method, "proposal.get");
        const { id } = params as Methods["proposal.get"]["params"];
        return {
          ...(id === "protected"
            ? { ...integration, protectedPaths: ["AGENTS.md"] }
            : details(first)),
          id,
          digest: first,
        } as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
  );
  panel.render(
    entries,
    () => [],
    () => undefined,
  );
  await settle();
  for (const { id } of entries) {
    const check = findAction(`choose:${id}`)!;
    assert.equal(check.disabled, false);
    check.checked = true;
    check.dispatchEvent(new Event("change"));
  }
  click("approve-batch");
  const feedback = batch.find(
    (node) => node.getAttribute("role") === "status",
  )!;
  assert.ok(feedback);
  assert.equal(feedback.hidden, false);
  assert.equal(feedback.textContent, "");
  await settle();
  assert.match(
    feedback.visibleText,
    /人の確認が必要なパスを含む提案は個別に承認/,
  );
  assert.equal(findAction("submit-answer", batch)?.disabled, true);
});

test("the activity popover restores focus only from inside and closes on outside focus or pointer input", (t) => {
  decisionDocument(t);
  const button = new TestElement();
  const popover = new TestElement();
  popover.hidden = true;
  const dialog = disclosure(
    button as unknown as HTMLElement,
    popover as unknown as HTMLElement,
  );
  dialog.toggle();
  assert.equal(button.attributes.get("aria-expanded"), "true");
  assert.equal(popover.hidden, false);
  assert.equal(document.activeElement, popover);
  assert.equal(dialog.close(), true);
  assert.equal(dialog.close(), false);
  assert.equal(document.activeElement, button);
  dialog.toggle();
  const terminal = new TestElement();
  terminal.focus();
  assert.equal(dialog.close(), true);
  assert.equal(document.activeElement, terminal);
  dialog.toggle();
  const focusout = new Event("focusout");
  Object.defineProperty(focusout, "relatedTarget", { value: terminal });
  terminal.focus();
  popover.dispatchEvent(focusout);
  assert.equal(popover.hidden, true);
  assert.equal(document.activeElement, terminal);
  dialog.toggle();
  const outside = new Event("pointerdown");
  Object.defineProperty(outside, "target", { value: new TestElement() });
  document.dispatchEvent(outside);
  assert.equal(button.attributes.get("aria-expanded"), "false");
  assert.equal(popover.hidden, true);
});

const failure = {
  title: "README の例を直す",
  at: "2026-11-26T00:00:00Z",
  goalId: "goal-id",
  taskId: "task-id",
  ref: "G10-1",
  goalRef: "G10",
  taskRef: "G10-1",
  expectedRetries: 2,
  kind: "task-failed",
  code: "budget-exceeded",
  detail: "",
} satisfies Problem;

test("Problems consultation stays in the Concierge draft", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const calls: Array<[string, unknown]> = [];
  const receipts: string[] = [];
  let focused = false;
  const root = problemActions(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        calls.push([method, params]);
        return {} as Methods[M]["result"];
      },
    },
    failure,
    "文書",
    (_id, ref) => {
      const link = document.createElement("button");
      link.textContent = ref ?? null;
      return [link];
    },
    () => {
      focused = true;
    },
    (receipt) => receipts.push(receipt),
  ) as unknown as TestElement;
  click("consult:task-id", root);
  await settle();
  assert.equal(focused, true);
  assert.match(
    root.textContent,
    /Concierge に下書きを入れました。送るまで何も起きません。/,
  );
  assert.equal(findAction("retry:task-id", root), undefined);
  assert.deepEqual(receipts, []);
  assert.deepEqual(calls, [
    [
      "concierge.draft",
      {
        text: "G10-1「README の例を直す」が予算超過で失敗しました。原因を調べて、次にどうするか提案してください。",
      },
    ],
  ]);
});

test("discard binds the confirmed branch head, requires reconfirmation, and refuses unreadable heads", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const calls: Array<[string, unknown]> = [];
  let head = "1".repeat(40);
  let headAvailable = true;
  let discardError = "stale-base";
  let discardBinding: Methods["goal.get"]["result"]["discardBinding"] = {
    withoutPr: true,
  };
  let prState: GoalDetail["prState"];
  let publishState: GoalDetail["publish"]["state"] = "pending";
  let status: GoalDetail["status"] = "active";
  const render = (problem: Problem) =>
    problemActions(
      {
        async request<M extends keyof Methods>(
          method: M,
          params: Methods[M]["params"],
        ) {
          calls.push([method, params]);
          if (method === "goal.get")
            return {
              id: "goal-id",
              title: "文書",
              ref: "G10",
              head,
              headAvailable,
              discardBinding,
              prState,
              status,
              publish: { state: publishState },
              turn: {
                owner: "done",
                reason: { kind: "exported", branch: "lo/goal-12345678" },
              },
            } as Methods[M]["result"];
          throw new Error(discardError);
        },
      },
      problem,
      undefined,
      () => [],
      () => {},
      () => assert.fail("stale discard"),
    ) as unknown as TestElement;
  const openPr = render(failure);
  assert.equal(findAction("discard:task-id", openPr), undefined);
  const root = render({ ...failure, goalDiscardable: true });
  click("discard:task-id", root);
  await settle();
  const confirmation = root.querySelector(".confirm")!.textContent;
  assert.match(
    confirmation,
    /G10「文書」を取り消します。取り消すと戻せません。/,
  );
  assert.match(
    confirmation,
    /この Goal に PR はありません。agent-bootstrap の状態ディレクトリに内部 Goal ブランチがあれば削除します。/,
  );
  assert.match(
    confirmation,
    /対象リポジトリに書き出したブランチ lo\/goal-12345678は削除されず、この操作でそのコミットが main にマージされることもありません。/,
  );
  head = "2".repeat(40);
  click("confirm:task-id", root);
  await settle();
  assert.deepEqual(calls, [
    ["goal.get", { id: "goal-id" }],
    [
      "goal.discard",
      {
        id: "goal-id",
        confirm: "G10",
        expectedHead: "1".repeat(40),
        withoutPr: true,
      },
    ],
  ]);
  assert.match(
    root.textContent,
    /Goal が変わりました。もう一度確認してください。/,
  );
  discardBinding = { expectedClosedPrNumber: 42 };
  discardError = "stale-confirmation";
  click("discard:task-id", root);
  await settle();
  assert.doesNotMatch(
    root.querySelector(".confirm")!.textContent,
    /PR はありません/,
  );
  click("confirm:task-id", root);
  await settle();
  assert.deepEqual(calls.at(-1), [
    "goal.discard",
    {
      id: "goal-id",
      confirm: "G10",
      expectedHead: "2".repeat(40),
      expectedClosedPrNumber: 42,
    },
  ]);
  assert.match(
    root.textContent,
    /Goal が変わりました。もう一度確認してください。/,
  );
  discardBinding = undefined;
  prState = "open";
  const discardCount = () =>
    calls.filter(([method]) => method === "goal.discard").length;
  const previousDiscardCount = discardCount();
  click("discard:task-id", root);
  await settle();
  assert.equal(findAction("confirm:task-id", root), undefined);
  assert.equal(discardCount(), previousDiscardCount);
  assert.equal(
    root.querySelector(".decision-event")?.textContent,
    "この Goal は現在取り消せません。PR を閉じてから取り消してください。",
  );
  assert.equal(findAction("discard:task-id", root)?.disabled, false);
  prState = undefined;
  click("discard:task-id", root);
  await settle();
  assert.equal(
    root.querySelector(".decision-event")?.textContent,
    "この Goal は現在取り消せません。",
  );
  publishState = "pushed";
  click("discard:task-id", root);
  await settle();
  assert.equal(
    root.querySelector(".decision-event")?.textContent,
    "この Goal は現在取り消せません。PR の公開を始めた Goal は、ホストの端末から discard-goal で取り消せます。",
  );
  status = "cancelled";
  click("discard:task-id", root);
  await settle();
  assert.equal(
    root.querySelector(".decision-event")?.textContent,
    "この Goal は現在取り消せません。",
  );
  headAvailable = false;
  click("discard:task-id", root);
  await settle();
  assert.equal(findAction("confirm:task-id", root), undefined);
  assert.match(
    root.textContent,
    /Goal のブランチを確認できないため、取り消せません。/,
  );
});

test("Goal export confirms the local branch and refreshes a conflict before reconfirming", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const branch = "lo/goal-12345678";
  const preview = (to: string, from: string | null = null) => ({
    branch,
    target: "demo",
    from,
    to,
  });
  const first = "1".repeat(40);
  const second = "2".repeat(40);
  let goal = {
    id: "goal-id",
    ref: "G10",
    turn: { owner: "done", reason: { kind: "exportable" } },
    exportPreview: preview(first),
    exportBlockReason: null,
  } as GoalDetail;
  const calls: Array<[string, unknown]> = [];
  const root = new TestElement();
  let refreshes = 0;
  let failureCode = "";
  const channel = {
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      calls.push([method, params]);
      if (method === "goal.get") return goal as Methods[M]["result"];
      assert.equal(method, "goal.export");
      if (failureCode) throw new Error(failureCode);
      const result = {
        id: goal.id,
        ref: goal.ref,
        ...goal.exportPreview,
      } as Methods[M]["result"];
      const head = goal.exportPreview!.to;
      goal = { ...goal, exportPreview: preview(head, head) };
      return result;
    },
  };
  const render = (detail: GoalDetail, message = "") =>
    root.replaceChildren(
      goalExport(channel, detail, message, async (notice) => {
        refreshes++;
        const current = await channel.request("goal.get", { id: detail.id });
        render(current, notice);
      }) as unknown as TestElement,
    );
  render({ ...goal, turn: { owner: "idle", reason: { kind: "idle" } } });
  assert.equal(findAction("export:goal-id", root), undefined);
  render({ ...goal, exportPreview: null });
  assert.equal(findAction("export:goal-id", root), undefined);
  assert.match(root.textContent, /agent-bootstrap export-goal-branch G10/);

  render(goal);
  assert.equal(
    findAction("export:goal-id", root)?.textContent,
    "ブランチを書き出す",
  );
  click("export:goal-id", root);
  await settle();
  assert.match(
    root.querySelector(".confirm")!.textContent,
    /lo\/goal-12345678.*demo.*なし → 111111111111.*ローカルブランチ.*プッシュは行いません/,
  );
  click("back-export:goal-id", root);
  assert.deepEqual(calls, [["goal.get", { id: "goal-id" }]]);
  click("export:goal-id", root);
  await settle();
  goal = { ...goal, exportPreview: preview(second, first) };
  failureCode = "stale-base";
  click("confirm-export:goal-id", root);
  assert.equal(findAction("confirm-export:goal-id", root)?.disabled, true);
  await settle();
  assert.equal(refreshes, 1);
  assert.equal(root.querySelector(".confirm"), undefined);
  assert.match(root.textContent, /更新した内容を確認してください/);

  failureCode = "";
  click("export:goal-id", root);
  await settle();
  assert.match(
    root.querySelector(".confirm")!.textContent,
    /111111111111 → 222222222222/,
  );
  click("confirm-export:goal-id", root);
  await settle();
  assert.deepEqual(
    calls.filter(([method]) => method === "goal.export"),
    [first, second].map((head) => [
      "goal.export",
      {
        id: "goal-id",
        confirm: `export-goal-branch G10 ${head.slice(0, 12)}`,
        expectedHead: head,
      },
    ]),
  );
  assert.match(
    root.textContent,
    /demo で lo\/goal-12345678 をレビュー.*プッシュし、main へのプルリクエストを作成/,
  );
  assert.equal(findAction("export:goal-id", root), undefined);
  assert.match(root.textContent, /すでに Goal の先端（222222222222）/);

  for (const [reason, message] of [
    [
      "branch-checked-out",
      /ワークツリーでチェックアウトされています。先に別のブランチに切り替えてください。/,
    ],
    [
      "non-fast-forward",
      /Goal に含まれないコミットがあるため、ブランチを移動できません。/,
    ],
  ] as const) {
    const blocked = { ...goal, exportPreview: null, exportBlockReason: reason };
    render(blocked);
    assert.match(root.textContent, message);
    assert.match(root.textContent, /agent-bootstrap export-goal-branch G10/);
    assert.equal(findAction("export:goal-id", root), undefined);

    goal = {
      ...goal,
      exportPreview: preview(second, first),
      exportBlockReason: null,
    };
    render(goal);
    click("export:goal-id", root);
    await settle();
    goal = blocked;
    failureCode = reason;
    click("confirm-export:goal-id", root);
    await settle();
    assert.match(root.textContent, message);
    assert.doesNotMatch(root.textContent, /更新した内容を確認してください/);
    assert.match(root.textContent, /agent-bootstrap export-goal-branch G10/);
    assert.equal(findAction("export:goal-id", root), undefined);
    assert.equal(root.querySelector(".confirm"), undefined);

    // Once the blocker is gone, its earlier message no longer shows.
    const blockerText = [
      "書き出し先のブランチはワークツリーでチェックアウトされています。先に別のブランチに切り替えてください。",
      "書き出し先のブランチに Goal に含まれないコミットがあるため、ブランチを移動できません。",
    ].find((text) => message.test(text))!;
    failureCode = "";
    render(
      {
        ...goal,
        exportPreview: preview(second, first),
        exportBlockReason: null,
      },
      blockerText,
    );
    assert.doesNotMatch(root.textContent, message);
    assert.ok(findAction("export:goal-id", root));
  }

  goal = {
    ...goal,
    exportPreview: preview(second, first),
    exportBlockReason: null,
  };
  render(goal);
  click("export:goal-id", root);
  await settle();
  goal = { ...goal, exportPreview: preview(second, second) };
  failureCode = "goal-export-record-failed";
  click("confirm-export:goal-id", root);
  await settle();
  assert.match(
    root.textContent,
    /demo の lo\/goal-12345678 は更新されましたが、書き出しの完了を記録できませんでした。ブランチはすでに Goal の先端にあるので、書き出し直す必要はありません。監査記録を確認してください。/,
  );
  assert.match(root.textContent, /すでに Goal の先端（222222222222）/);
  assert.equal(findAction("export:goal-id", root), undefined);
});

function hostDocument(t: TestContext) {
  const fixture = decisionDocument(t, [
    "inbox",
    "inbox-notice",
    "memory-handoff-notice",
    "concierge-lifecycle-notice",
    "workplace-menu-activity",
    "screen-back",
    "workplace-menu-goals",
    "workplace-menu-improvements",
    "activity",
    "activity-content",
    "workplace-more",
    "workplace-menu",
    "workplace-menu-settings",
    "workplace-stop-open",
    "workplace-stop-description",
    "conversation",
    "terminal",
    "settings",
    "connection",
    "settings-delegation",
    "settings-memory",
    "memory-settings",
    "settings-display",
    "settings-connection",
    "settings-workplace",
    "settings-notifications",
    "delegation",
    "display-settings",
    "connection-settings",
    "workplace-settings",
    "notification-settings",
    "workplace-controls",
    "workplace-stop",
    "workplace-settings-stop",
    "publish-settings",
    "improvements",
    "improvement-overview",
    "review-corrections",
    "accepted-unknown-verdict-count",
    "accepted-unknown-verdict-tasks",
    "accepted-unknown-verdict-omitted",
    "accepted-unknown-verdict-unlinked",
    "review-corrections-seen-note",
    "review-corrections-seen",
    "review-corrections-error",
    "empty-improvements",
    "problem-list-open",
    "repair-records",
    "home-decisions-heading",
    "connection-update",
    "home",
    "problem-list",
    "problem-list-heading",
    "problem-content",
    "goals",
    "goal-content",
    "decision-queue",
    "home-decisions-truncated",
    "home-decision-change",
    "home-layout",
    "home-overview",
    "home-goal-rows",
    "home-goals-heading",
    "home-all-goals",
    "home-problems",
    "screen-navigation",
    "improvement-pace",
    "host-check-detail",
    "decision-history-view",
    "planner-answer-history",
    "decision-history-open",
    "decision-history",
    "decision-history-search",
    "history-search-open",
    "decision-compact-toggle",
    "decision-compact",
    "decision-candidates",
    "review-samples",
    "adopted-rules",
  ]);
  const { elements } = fixture;
  const menu = elements.get("workplace-menu")!;
  menu.hidden = true;
  menu.append(
    elements.get("workplace-menu-goals")!,
    elements.get("workplace-menu-improvements")!,
    elements.get("workplace-menu-activity")!,
    elements.get("workplace-menu-settings")!,
    elements.get("workplace-stop-open")!,
  );
  elements
    .get("workplace-stop-open")!
    .append(elements.get("workplace-stop-description")!);
  new TestElement().append(
    elements.get("workplace-more")!,
    menu,
    elements.get("workplace-stop")!,
  );
  elements.get("settings")!.append(elements.get("workplace-settings")!);
  elements
    .get("workplace-settings")!
    .append(elements.get("workplace-settings-stop")!);
  return fixture;
}

test("an open Workplace updates an auth renewal card after expiry edits and midnight", async (t) => {
  using fixture = orchestratorFixture("workplace-auth-revision-");
  const env = configEnv(fixture.root);
  const directory = projectConfigDirectory("fixture", env);
  const configureExpiry = (date: string) =>
    writePrivateConfig(join(directory, "local.json"), configRoot(env), {
      version: 1,
      secretEnv: { FIXTURE_KEY: { secret: "fixture", actors: ["Executor"] } },
      authNotices: { secretEnv: { FIXTURE_KEY: date } },
    });
  configureExpiry("2026-12-20");
  const source = {
    store: fixture.store,
    target: "fixture",
    authNotices: watchAuthRenewalNotices("fixture", directory, env),
  };
  let now = new Date(2026, 11, 15, 12).getTime();
  const { elements, inbox } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  methods["inbox.list"] = () => projectOperatorInbox(source, { now });
  const panel = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  panel.connect();
  await settle();
  assert.match(inbox.visibleText, /2026-12-20（あと 5 日）/);
  assert.equal(
    elements.get("home-decisions-heading")!.textContent,
    "あなたの判断（0 件）",
  );

  let revision = operatorActivityRevision(source, now);
  // Mirror the activity.changed refresh without a socket.
  async function activityTick() {
    const next = operatorActivityRevision(source, now);
    if (next === revision) return;
    revision = next;
    await panel.refresh();
  }

  configureExpiry("2026-12-21");
  now += 5_000;
  await activityTick();
  assert.match(inbox.visibleText, /2026-12-21（あと 6 日）/);

  now = new Date(2026, 11, 16).getTime();
  await activityTick();
  assert.match(inbox.visibleText, /2026-12-21（あと 5 日）/);
  assert.doesNotMatch(inbox.visibleText, /あと 6 日/);
  assert.equal(operatorActivityRevision(source, now + 5_000), revision);
});

test("Goal list groups failed Goals and Goals with operator actions", async (t) => {
  const { elements } = hostDocument(t);
  const human = fixtureGoal("human", "G1");
  const failed: GoalDetail = {
    ...fixtureGoal("failed", "G2"),
    turn: {
      owner: "stopped",
      reason: { kind: "failed", taskRef: "G2-1", code: "host-error" },
    },
    nextAction: {
      kind: "failed",
      taskRef: "G2-1",
      code: "host-error",
      task: null,
    },
  };
  const working: GoalDetail = {
    ...fixtureGoal("working", "G3"),
    turn: { owner: "ai", reason: { kind: "planning" } },
  };
  const waiting: GoalDetail = {
    ...fixtureGoal("waiting", "G4"),
    turn: {
      owner: "idle",
      reason: { kind: "waiting-for-goals", goalRefs: ["G3"] },
    },
  };
  const cancelled: GoalDetail = {
    ...fixtureGoal("cancelled", "G5"),
    status: "cancelled",
    turn: { owner: "stopped", reason: { kind: "cancelled" } },
  };
  let goals = [human, failed, working, waiting, cancelled];
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(method: M) {
      const result = {
        "goal.list": goals,
        "inbox.list": [],
        "problem.list": [],
        "activity.get": {
          running: [],
          queued: [],
          queuedCount: 0,
          yourTurn: 0,
        },
      } as Partial<Record<keyof Methods, unknown>>;
      return (result[method] ?? []) as Methods[M]["result"];
    },
  } as unknown as WorkplaceChannel);

  host.show("goals");
  host.connect();
  await settle();
  const content = elements.get("goal-content")!;
  assert.equal(content.querySelectorAll(".goal-list-row").length, 5);
  assert.match(content.visibleText, /全部 5実行中 1待ち 3完了 1/);
  const failedRow = content
    .querySelectorAll(".goal-list-row")
    .find(({ dataset }) => dataset.goalRef === "G2")!;
  assert.equal(
    failedRow.querySelector(".work-state")?.getAttribute("aria-label"),
    "停止中",
  );
  assert.ok(failedRow.querySelector("svg"));
  assert.equal(failedRow.querySelector("button"), undefined);

  goals = [working, waiting, cancelled];
  await host.refresh();
  assert.match(content.visibleText, /全部 3実行中 1待ち 1完了 1/);
});

function fixtureNow(
  humanCount: number,
  goals: GoalDetail[] = [],
): Methods["workplace.now"]["result"] {
  return {
    at: new Date().toISOString(),
    yourTurn: { count: humanCount, longestWaitMs: null, truncated: false },
    goals: {
      entries: goals.map(({ id, ref, title }) => ({
        id,
        ref,
        title,
        state: "planning",
        planningElapsedMs: 180_000,
        tasks: [],
        runningTasks: [],
      })),
      truncated: false,
    },
    sinceLastVisit: null,
    pace: {
      daily: [],
      previousWeek: { completed: 0, straightThrough: 0, rate: null },
      medianDurationMs: null,
      medianHumanWaitMs: null,
      truncated: false,
    },
    repairCount: 0,
    repairs: [],
    repairBanner: null,
  };
}

test("a Goal and its Task show a missing dependency as the operator's turn", async (t) => {
  const { elements, findAction, click } = hostDocument(t);
  const goal = fixtureGoal("blocked-goal", "G1");
  goal.turn = { owner: "human", reason: { kind: "dependency-missing" } };
  goal.dependencies = [
    { status: "missing", released: false },
    { status: "missing", released: false },
  ];
  goal.progress.total = 1;
  const task = {
    id: "blocked-task",
    ref: "G1-1",
    title: "実行できない Task",
    status: "registered",
    stage: "registered",
    goalDependencyMissing: true,
    waitingFor: ["G1-0"],
    slow: null,
    retries: 0,
    attempt: { current: 0, max: 1 },
    elapsedMs: 0,
    estimate: { remainingMs: null, basis: "current-plan" },
  } satisfies GoalDetail["tasks"][number];
  goal.tasks = [task];
  const now = fixtureNow(1);
  now.goals.entries = [
    {
      id: goal.id,
      ref: goal.ref,
      title: goal.title,
      state: "dependency-missing",
      tasks: [{ id: task.id, ref: task.ref, state: "human" }],
      runningTasks: [],
    },
  ];
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async (method, params) =>
    method === "workplace.now" ? (now as never) : request(method, params);

  const host = createHostPanel(channel);
  host.connect();
  await settle();
  const home = elements.get("home-goal-rows")!;
  assert.match(home.visibleText, /あなたの番.*依存先が見つかりません/);
  assert.doesNotMatch(home.visibleText, /順番待ち/);

  host.show("activity");
  await settle();
  const activity = findAction(
    `now-goal:${goal.id}`,
    elements.get("activity-content")!,
  )!;
  assert.match(activity.visibleText, /依存先が見つかりません/);
  assert.ok(byName(activity, "あなたの番"));
  assert.doesNotMatch(activity.visibleText, /順番待ち/);
  click(`now-goal:${goal.id}`, activity);
  await settle();
  const detail = elements.get("goal-content")!;
  const flow = detail.querySelector("ol.task-flow")!;
  assert.ok(byName(flow, "あなたの番"));
  assert.equal(flow.textContent.match(/依存先が見つかりません/g)?.length, 1);
  assert.doesNotMatch(flow.textContent, /G1-0 待ち/);
  assert.doesNotMatch(flow.textContent, /完了待ち| のあと|順番待ち/);
  const section = detail
    .querySelectorAll("section")
    .find(
      (section) => section.querySelector("h2")?.textContent === "依存先の Goal",
    );
  assert.equal(
    section?.textContent.match(/依存先が見つかりません/g)?.length,
    1,
  );
});

test("a database Goal with no Tasks and a missing dependency is your turn", async (t) => {
  const { elements } = hostDocument(t);
  using fixture = orchestratorFixture("lo-v2-empty-missing-panel-");
  const { store, root } = fixture;
  store.enableV2Runtime();
  const content = {
    title: "依存先がない Goal",
    description: "",
    acceptance: ["Pass"],
    scope: {
      paths: ["src/"],
      profiles: ["base"],
      actors: ["Executor"],
      maxTasks: 4,
      budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
    },
  };
  const proposal = store.proposeGoal(content, { kind: "operator" });
  const { goalId } = store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human" },
  });
  assert.ok(goalId);
  store.workflowWrite((db) => {
    db.query(
      "UPDATE goals SET content_json = json_set(content_json, '$.dependsOn', json_array(?)) WHERE id = ?",
    ).run(randomUUID(), goalId);
  });
  const now = operatorNow({ store, target: root });
  const entry = now.goals.entries.find(({ id }) => id === goalId)!;
  assert.equal(entry.state, "dependency-missing");
  assert.deepEqual(entry.tasks, []);

  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async (method, params) =>
    method === "workplace.now" ? (now as never) : request(method, params);
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  const home = elements.get("home-goal-rows")!;
  assert.match(home.visibleText, /あなたの番.*依存先が見つかりません/);
  assert.doesNotMatch(home.visibleText, /順番待ち/);
});

test("Workplace refresh updates and clears its application badge when supported", async (t) => {
  hostDocument(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const badges: (number | "clear")[] = [];
  const browser = {
    async setAppBadge(count: number) {
      badges.push(count);
    },
    async clearAppBadge() {
      badges.push("clear");
    },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: browser,
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else Reflect.deleteProperty(globalThis, "navigator");
  });

  let count = 3;
  const badgeRequests: unknown[] = [];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.humanWaitCount") {
      badgeRequests.push(params);
      return { count } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const panel = createHostPanel(channel);
  panel.connect();
  await settle();
  assert.deepEqual(badgeRequests, [{}]);
  assert.deepEqual(badges, [3]);

  count = 0;
  await panel.refresh();
  assert.deepEqual(badgeRequests, [{}, {}]);
  assert.deepEqual(badges, [3, "clear"]);

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {},
  });
  await panel.refresh();
  assert.deepEqual(badgeRequests, [{}, {}]);
  assert.deepEqual(badges, [3, "clear"]);
});

test("Home sorts human decisions and compact decisions keep full Task refs", async (t) => {
  const { elements, findAction, click, inbox } = hostDocument(t);
  const rows = Array.from({ length: 6 }, (_, index): PanelInboxItem => {
    const item = row(first, `item-${index}`);
    return {
      ...item,
      at: index === 5 ? null : `2026-11-26T00:0${index}:00Z`,
      subject: { ...item.subject, ref: "G25", taskRef: `G25-${index + 12}` },
    };
  });
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list")
      return rows.toReversed() as Methods[M]["result"];
    if (method === "workplace.now")
      return fixtureNow(rows.length) as Methods[M]["result"];
    if (method === "proposal.get")
      return details(first) as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  const refs = (root: TestElement) =>
    root.querySelectorAll(".ref").map(({ textContent }) => textContent);
  const heading = elements.get("home-decisions-heading")!;
  assert.deepEqual(
    inbox
      .querySelectorAll("[data-decision-id]")
      .map(({ dataset }) => dataset.decisionId),
    [
      rows[0]!.id,
      rows[1]!.id,
      rows[2]!.id,
      rows[3]!.id,
      rows[4]!.id,
      rows[5]!.id,
    ],
  );
  assert.equal(heading.visibleText, "あなたの判断（6 件）");
  host.show("home");
  const toggle = elements.get("decision-compact-toggle")!;
  const list = elements.get("decision-compact")!;
  toggle.click();
  assert.equal(inbox.querySelector(".home-human-cards")!.hidden, true);
  assert.equal(list.hidden, false);
  assert.deepEqual(
    refs(list),
    rows.map(({ subject }) => subject.taskRef),
  );
  click(`compact-decision:${rows[0]!.id}`, list);
  assert.equal(inbox.querySelector(".home-human-cards")!.hidden, false);
  assert.equal(list.hidden, true);
  assert.equal(
    document.activeElement,
    findAction(`detail:${rows[0]!.id}`, inbox),
  );
});

test("home limits narrow decisions and keeps shortcuts on visible cards", async (t) => {
  const { elements, inbox, findAction } = hostDocument(t);
  const media = Object.assign(new EventTarget(), { matches: true });
  Object.assign(window, {
    matchMedia(query: string) {
      assert.equal(query, "(max-width: 840px)");
      return media;
    },
  });
  const entries = [
    row(first, "first"),
    row(first, "second"),
    row(first, "third"),
  ];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    if (method === "workplace.now")
      return fixtureNow(entries.length) as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  const cards = inbox.querySelectorAll("[data-decision-id]");
  const more = findAction("show-more-decisions", inbox)!;
  assert.equal(
    elements.get("home-decisions-heading")!.textContent,
    "あなたの判断（3 件）",
  );
  assert.deepEqual(
    cards.map(({ hidden }) => hidden),
    [false, true, true],
  );
  assert.equal(more.visibleText, "残り 2 件を見る");
  assert.equal(more.getAttribute("aria-expanded"), "false");
  function next() {
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key: "j",
    });
    Object.defineProperty(event, "target", { value: document.activeElement });
    elements.get("home")!.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  }
  cards[0]!.focus();
  next();
  assert.equal(document.activeElement, cards[0]);
  more.click();
  assert.equal(more.getAttribute("aria-expanded"), "true");
  assert.deepEqual(
    cards.map(({ hidden }) => hidden),
    [false, false, false],
  );
  next();
  assert.equal(document.activeElement, cards[1]);
  more.click();
  assert.equal(document.activeElement, more);
  assert.deepEqual(
    cards.map(({ hidden }) => hidden),
    [false, true, true],
  );
  media.matches = false;
  media.dispatchEvent(new Event("change"));
  assert.equal(more.hidden, true);
  assert.deepEqual(
    cards.map(({ hidden }) => hidden),
    [false, false, false],
  );
});

test("a narrow home keeps an untouched card until it disappears", async (t) => {
  const { elements, inbox, findAction } = hostDocument(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const reading = row(first, "reading");
  reading.at = "2026-11-26T10:00:00Z";
  const priority = row(first, "priority");
  priority.at = "2026-11-26T09:00:00Z";
  assert.ok("answer" in reading && reading.answer.kind === "goal");
  assert.ok("answer" in priority && priority.answer.kind === "goal");
  reading.answer.title = "Goal A の登録";
  priority.answer.title = "Goal B の登録";
  let entries = [reading];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();

  const card = findAction(`card:${reading.id}`, inbox)!;
  assert.equal(card.hidden, false);
  entries = [reading, priority];
  await host.refresh();
  const [firstCard, secondCard] = inbox.querySelectorAll("[data-decision-id]");
  assert.equal(firstCard?.dataset.decisionId, priority.id);
  assert.equal(firstCard?.hidden, true);
  assert.equal(secondCard, card);
  assert.equal(card.hidden, false);
  assert.equal(elements.get("home-decision-change")!.textContent, "");

  entries = [priority];
  await host.refresh();
  assert.equal(findAction(`card:${reading.id}`, inbox), undefined);
  assert.equal(firstCard?.hidden, false);
  const change = elements.get("home-decision-change")!;
  assert.match(change.textContent, /^次の判断を表示しました（.*Goal B/);

  t.mock.timers.tick(3001);
  assert.match(change.textContent, /^次の判断を表示しました（.*Goal B/);
  const beforeScroll = change.textContent;
  const touch = Object.assign(new Event("pointerdown", { bubbles: true }), {
    pointerType: "touch",
  });
  // The fixture does not propagate pointer events to ancestors.
  Object.defineProperty(touch, "target", { value: firstCard });
  inbox.dispatchEvent(touch);
  assert.equal(change.textContent, beforeScroll);
  entries = [reading];
  await host.refresh();
  assert.equal(findAction(`card:${reading.id}`, inbox)?.hidden, false);
  assert.match(change.textContent, /^次の判断を表示しました（.*Goal A/);
  const focus = new Event("focusin", { bubbles: true });
  Object.defineProperty(focus, "target", {
    value: findAction(`card:${reading.id}`, inbox),
  });
  inbox.dispatchEvent(focus);
  assert.equal(change.textContent, "");
  entries = [reading, priority];
  await host.refresh();
  elements.get("decision-compact-toggle")!.click();
  findAction("show-more-decisions", inbox)!.click();
  findAction(
    `compact-decision:${priority.id}`,
    elements.get("decision-compact"),
  )!.click();
  assert.equal(findAction(`card:${reading.id}`, inbox)!.hidden, false);
  assert.equal(findAction(`card:${priority.id}`, inbox)!.hidden, false);
  host.show("goals");
  host.show("home");
  await settle();
  assert.equal(findAction(`card:${reading.id}`, inbox)!.hidden, true);
});

test("a narrow home changes the replacement notice when answering one of two decisions with the same title", async (t) => {
  const { elements, inbox, click, findAction } = hostDocument(t);
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const a = row(first, "a");
  const b = row(first, "b");
  let entries = [b];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();

  entries = [a];
  await host.refresh();
  const notice = elements.get("home-decision-change")!;
  const before = notice.textContent;
  assert.match(before, /^次の判断を表示しました.*Title/);
  entries = [a, b];
  await host.refresh();
  const nextCard = findAction(`card:${b.id}`, inbox)!;
  assert.equal(nextCard.hidden, true);
  assert.equal(notice.textContent, before);

  click(`approve:${a.id}`, inbox);
  try {
    assert.equal(nextCard.hidden, false);
    assert.match(notice.textContent, /^次の判断を表示しました.*Title/);
    assert.notEqual(notice.textContent, before);
  } finally {
    click(`undo-answer:${a.id}`, inbox);
    await settle();
  }
});

test("a narrow home keeps the replacement notice through automatic focus changes", async (t) => {
  const { elements, inbox, click, findAction } = hostDocument(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const focus = TestElement.prototype.focus;
  t.mock.method(TestElement.prototype, "focus", function (this: TestElement) {
    if (Object.is(document.activeElement, this)) return;
    focus.call(this);
    // The fixture does not propagate focus events to ancestors.
    if (!inbox.contains(this)) return;
    const event = new Event("focusin", { bubbles: true });
    Object.defineProperty(event, "target", { value: this });
    inbox.dispatchEvent(event);
  });
  const answered = row(first, "answered");
  const next = row(first, "next");
  next.at = "2026-11-27T00:00:00Z";
  assert.ok("answer" in next);
  next.answer.title = "Goal B の登録";
  const later = row(first, "later");
  later.at = "2026-11-28T00:00:00Z";
  let entries = [answered, next];
  const writes: Methods["proposal.answer"]["params"][] = [];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    if (method === "proposal.answer") {
      const answer = params as Methods["proposal.answer"]["params"];
      writes.push(answer);
      entries = entries.filter(
        ({ subject }) => subject.proposalId !== answer.id,
      );
      return { id: answer.id, ok: true } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();

  const replace = inbox.replaceChildren.bind(inbox);
  inbox.replaceChildren = (...nodes) => {
    // Moving a focused card into the rebuilt list blurs it in the browser.
    if (document.activeElement?.closest("[data-decision-id]"))
      Object.assign(document, { activeElement: null });
    replace(...nodes);
  };
  const nextCard = findAction(`card:${next.id}`, inbox)!;
  const notice = elements.get("home-decision-change")!;
  assert.equal(nextCard.hidden, true);
  click(`approve:${answered.id}`, inbox);
  assert.equal(nextCard.hidden, false);
  assert.equal(document.activeElement, nextCard);
  t.mock.timers.tick(3001);
  assert.match(notice.textContent, /^次の判断を表示しました（.*Goal B/);

  entries = [answered, next, later];
  await host.refresh();
  assert.equal(findAction(`card:${later.id}`, inbox)?.hidden, true);
  assert.equal(document.activeElement, nextCard);
  assert.match(notice.textContent, /^次の判断を表示しました（.*Goal B/);
  click(`undo-answer:${answered.id}`, inbox);
  await settle();
  assert.equal(
    document.activeElement,
    findAction(`card:${answered.id}`, inbox),
  );
  assert.equal(notice.textContent, "");
  assert.deepEqual(writes, []);

  click(`approve:${answered.id}`, inbox);
  t.mock.timers.tick(10_001);
  assert.equal(document.activeElement, nextCard);
  assert.match(notice.textContent, /^次の判断を表示しました（.*Goal B/);
  await settle();
  assert.deepEqual(writes, [
    { id: "answered", digest: first, decision: "approve" },
  ]);
  assert.equal(document.activeElement, nextCard);
  assert.match(notice.textContent, /^次の判断を表示しました（.*Goal B/);

  const key = Object.assign(new Event("keydown", { cancelable: true }), {
    key: "j",
  });
  Object.defineProperty(key, "target", { value: nextCard });
  elements.get("home")!.dispatchEvent(key);
  assert.equal(key.defaultPrevented, true);
  assert.equal(notice.textContent, "");
});

test("a narrow home clears the replacement notice when a failed answer restores its card", async (t) => {
  const { elements, inbox, click, findAction } = hostDocument(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const answered = row(first, "answered");
  const next = row(first, "next");
  next.at = "2026-11-27T00:00:00Z";
  assert.ok("answer" in next);
  next.answer.title = "Goal B の登録";
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list")
      return [answered, next] as Methods[M]["result"];
    if (method === "proposal.answer")
      return {
        id: "answered",
        error: { code: "invalid-transition" },
      } as Methods[M]["result"];
    return request(method, params);
  };
  createHostPanel(channel).connect();
  await settle();

  const replace = inbox.replaceChildren.bind(inbox);
  inbox.replaceChildren = (...nodes) => {
    if (document.activeElement?.closest(".decision-answer-row"))
      Object.assign(document, { activeElement: null });
    replace(...nodes);
  };
  const notice = elements.get("home-decision-change")!;
  const nextCard = findAction(`card:${next.id}`, inbox)!;
  assert.equal(nextCard.hidden, true);
  click(`approve:${answered.id}`, inbox);
  assert.equal(nextCard.hidden, false);
  assert.match(notice.textContent, /^次の判断を表示しました（.*Goal B/);

  findAction(`undo-answer:${answered.id}`, inbox)!.focus();
  t.mock.timers.tick(10_000);
  const sending = inbox.querySelector(".decision-answer-row")!;
  assert.match(sending.visibleText, /送信中/);
  assert.equal(document.activeElement, sending);
  assert.match(notice.textContent, /^次の判断を表示しました（.*Goal B/);
  await settle();

  const restored = findAction(`card:${answered.id}`, inbox)!;
  assert.match(restored.visibleText, /すでに判断待ちではありません/);
  assert.equal(restored.hidden, false);
  assert.equal(nextCard.hidden, true);
  assert.equal(document.activeElement, restored);
  assert.equal(notice.textContent, "");
});

test("a narrow home shows only the source card when returning from a host check", async (t) => {
  const { elements, inbox, findAction, click } = hostDocument(t);
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const source = methods["inbox.list"]({}).find(
    ({ kind }) => kind === "host-check",
  )!;
  assert.ok("answer" in source && source.answer.kind === "host-check");
  const check = { ...source, at: "2026-11-27T00:00:00Z" };
  const entries = ["first", "second"].map((id) => {
    const entry = row(first, id);
    entry.subject = { ...source.subject, proposalId: id };
    return entry;
  });
  let rows: PanelInboxItem[] = [check];
  methods["inbox.list"] = () => rows;
  const host = createHostPanel({
    socket: { readyState: 1 },
    allowHostChecks: true,
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();

  const visibleCards = () =>
    inbox
      .querySelectorAll("[data-decision-id]")
      .filter(({ hidden }) => !hidden)
      .map(({ dataset }) => dataset.decisionId);
  rows = [...entries, check];
  await host.refresh();
  assert.equal(
    inbox.querySelectorAll("[data-decision-id]")[2]?.dataset.decisionId,
    check.id,
  );
  assert.deepEqual(visibleCards(), [check.id]);
  host.show({
    tab: "home",
    hostCheck: {
      id: check.answer.id,
      digest: check.answer.digest,
      back: { tab: "home" },
      itemId: check.id,
    },
  });
  await settle();
  const detail = elements.get("host-check-detail")!;
  assert.equal(detail.hidden, false);
  assert.equal(elements.get("decision-queue")!.hidden, true);

  click("host-check:back", detail);
  await settle();
  assert.equal(detail.hidden, true);
  assert.deepEqual(visibleCards(), [source.id]);
  const more = findAction("show-more-decisions", inbox)!;
  assert.equal(more.getAttribute("aria-expanded"), "false");
  assert.equal(more.textContent, "残り 2 件を見る");
  assert.equal(
    document.activeElement,
    findAction(`detail:${source.id}`, inbox),
  );
});

test("a narrow compact queue shares the pinned decision with the cards", async (t) => {
  const { elements, inbox, findAction } = hostDocument(t);
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const reading = row(first, "reading");
  reading.at = "2026-11-26T10:00:00Z";
  const priority = row(first, "priority");
  priority.at = "2026-11-26T09:00:00Z";
  let entries = [reading];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();

  const list = elements.get("decision-compact")!;
  const compactRows = () =>
    list.children.map((row) => [row.dataset.compactDecisionId, row.hidden]);
  const toggle = elements.get("decision-compact-toggle")!;
  toggle.click();
  assert.equal(list.hidden, false);
  assert.deepEqual(compactRows(), [[reading.id, false]]);
  entries = [reading, priority];
  await host.refresh();
  assert.deepEqual(compactRows(), [
    [priority.id, true],
    [reading.id, false],
  ]);

  toggle.click();
  assert.equal(findAction(`card:${reading.id}`, inbox)?.hidden, false);
  assert.equal(findAction(`card:${priority.id}`, inbox)?.hidden, true);
  toggle.click();
  assert.deepEqual(compactRows(), [
    [priority.id, true],
    [reading.id, false],
  ]);

  entries = [priority];
  await host.refresh();
  assert.deepEqual(compactRows(), [[priority.id, false]]);
  assert.match(
    elements.get("home-decision-change")!.textContent,
    /^次の判断を表示しました（/,
  );
  toggle.click();
  assert.equal(findAction(`card:${priority.id}`, inbox)?.hidden, false);
});

test("a narrow home keeps an unfinished answer visible when decisions are reordered", async (t) => {
  const { elements, inbox, findAction, click } = hostDocument(t);
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const editingGoal = fixtureGoal("editing", "G1");
  editingGoal.progress.total = 2;
  const priorityGoal = fixtureGoal("priority", "G2");
  priorityGoal.progress.total = 5;
  const entry = (goal: GoalDetail) => {
    const item = row(first, goal.id);
    return {
      ...item,
      subject: { ...item.subject, goalId: goal.id, goalRef: goal.ref },
    };
  };
  const editing = entry(editingGoal);
  const priority = entry(priorityGoal);
  let entries = [editing];
  const channel = goalChannel([editingGoal, priorityGoal]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    if (method === "proposal.get")
      return details(first) as Methods[M]["result"];
    if (method === "workplace.now")
      return fixtureNow(entries.length) as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();

  click(`reject:${editing.id}`, inbox);
  const route = `destination:${editing.id}`;
  findAction(`${route}:option:3`, inbox)!.dispatchEvent(new Event("change"));
  const field = findAction(`${route}:other`, inbox)!;
  field.value = "入力の前提を調べる";
  field.dispatchEvent(new Event("input"));
  assert.equal(document.activeElement, field);

  const replace = inbox.replaceChildren.bind(inbox);
  inbox.replaceChildren = (...nodes) => {
    replace(...nodes);
    Object.assign(document, { activeElement: null });
  };
  editingGoal.progress.total = 1;
  entries = [editing, priority];
  await host.refresh();
  const [firstCard, editingCard] = inbox.querySelectorAll("[data-decision-id]");
  assert.equal(firstCard?.dataset.decisionId, priority.id);
  assert.equal(firstCard?.hidden, true);
  assert.equal(editingCard?.dataset.decisionId, editing.id);
  assert.equal(editingCard?.hidden, false);
  assert.match(editingCard!.visibleText, /待ち 1 件/);
  assert.equal(findAction(`${route}:other`, inbox), field);
  assert.equal(field.value, "入力の前提を調べる");
  assert.equal(document.activeElement, field);
  assert.equal(
    findAction("show-more-decisions", inbox)?.visibleText,
    "残り 1 件を見る",
  );

  elements.get("home-decisions-heading")!.focus();
  priorityGoal.progress.total++;
  await host.refresh();
  assert.equal(editingCard?.hidden, false);
  assert.equal(field.value, "入力の前提を調べる");

  field.value = "";
  field.dispatchEvent(new Event("input"));
  priorityGoal.progress.total++;
  await host.refresh();
  assert.equal(editingCard?.hidden, false);
  assert.equal(
    findAction(`reject:${editing.id}`, inbox)?.getAttribute("aria-expanded"),
    "true",
  );

  entries = [priority];
  await host.refresh();
  assert.equal(findAction(`card:${priority.id}`, inbox)?.hidden, false);
  assert.equal(findAction(`card:${editing.id}`, inbox), undefined);
});

test("a narrow home keeps a selected Planner answer visible after focus leaves the card", async (t) => {
  const { elements, inbox, findAction } = hostDocument(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const methods = createPreviewMethods(
    () => {},
    () => {},
    true,
  );
  const examples = methods["inbox.list"]({});
  const planner = examples.find(
    (item) =>
      "askBack" in item &&
      item.askBack.actor === "Planner" &&
      item.askBack.state === "idle",
  )!;
  const priority = examples.find(
    (item) => "askBack" in item && item.askBack.actor === "Executor",
  )!;
  let entries = [planner];
  methods["inbox.list"] = () => entries;
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();

  const card = findAction(`card:${planner.id}`, inbox)!;
  const key = `answer:${planner.id}:option:0`;
  const option = findAction(key, card)!;
  const change = new Event("change", { bubbles: true });
  option.focus();
  option.dispatchEvent(change);
  // The DOM fixture uses EventTarget without bubbling to ancestors.
  Object.defineProperty(change, "target", { value: option });
  inbox.dispatchEvent(change);
  assert.equal(option.checked, true);
  const heading = elements.get("home-decisions-heading")!;
  heading.focus();

  entries = [planner, priority];
  await host.refresh();
  const [firstCard, secondCard] = inbox.querySelectorAll("[data-decision-id]");
  assert.equal(firstCard?.dataset.decisionId, priority.id);
  assert.equal(firstCard?.hidden, true);
  assert.equal(secondCard, card);
  assert.equal(card.hidden, false);
  assert.equal(findAction(key, card), option);
  assert.equal(option.checked, true);
  assert.equal(findAction(`answer:${planner.id}:send`, card)?.disabled, false);
  assert.equal(document.activeElement, heading);

  findAction(`answer:${planner.id}:send`, card)!.click();
  assert.equal(findAction(`card:${planner.id}`, inbox), undefined);
  assert.equal(firstCard?.hidden, false);
  findAction(`undo-answer:${planner.id}`, inbox)!.click();
  assert.equal(card.hidden, false);
  assert.equal(document.activeElement, card);

  const more = findAction("show-more-decisions", inbox)!;
  more.click();
  assert.equal(firstCard?.hidden, false);
  assert.equal(card.hidden, false);
  more.click();
  assert.equal(firstCard?.hidden, false);
  assert.equal(card.hidden, true);
});

test("a narrow home keeps the card whose evidence is open when a higher priority decision arrives", async (t) => {
  const { elements, inbox, findAction, click } = hostDocument(t);
  Object.assign(window, {
    matchMedia: () => Object.assign(new EventTarget(), { matches: true }),
  });
  const reading = row(first, "reading");
  reading.at = "2026-11-26T10:00:00Z";
  const priority = row(first, "priority");
  priority.at = "2026-11-26T09:00:00Z";
  let entries = [reading];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    if (method === "proposal.get")
      return details(first) as Methods[M]["result"];
    if (method === "workplace.now")
      return fixtureNow(entries.length) as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();

  const readingCard = findAction(`card:${reading.id}`, inbox)!;
  const trigger = findAction(`detail:${reading.id}`, readingCard)!;
  trigger.click();
  const evidence = elements.get("home")!.querySelector(".decision-evidence")!;
  const close = findAction("close-decision-evidence", evidence)!;
  assert.equal(evidence.hidden, false);
  assert.equal(document.activeElement, close);

  entries = [reading, priority];
  await host.refresh();
  const [firstCard, secondCard] = inbox.querySelectorAll("[data-decision-id]");
  assert.equal(firstCard?.dataset.decisionId, priority.id);
  assert.equal(firstCard?.hidden, true);
  assert.equal(secondCard, readingCard);
  assert.equal(readingCard.hidden, false);
  assert.equal(evidence.hidden, false);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, close);
  click("close-decision-evidence", evidence);
  assert.equal(evidence.hidden, true);
  assert.equal(trigger.closest("[hidden]"), undefined);
  assert.equal(document.activeElement, trigger);

  const focus = new Event("focusin", { bubbles: true });
  Object.defineProperty(focus, "target", { value: trigger });
  inbox.dispatchEvent(focus);
  elements.get("home-decisions-heading")!.focus();
  entries = [priority, reading];
  await host.refresh();
  assert.equal(firstCard?.hidden, true);
  assert.equal(readingCard.hidden, false);
  host.show("goals");
  await settle();
  host.show("home");
  await settle();
  assert.equal(firstCard?.hidden, false);
  assert.equal(readingCard.hidden, true);
});

test("home shows Goal progress and the latest unresolved problem", async (t) => {
  const { elements, findAction } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  goal.progress = { ...goal.progress, done: 1, total: 2 };
  const now = fixtureNow(0, [goal]);
  const current = {
    id: "task-2",
    ref: "G1-2",
    state: "running" as const,
    stage: "check",
    stageElapsedMs: 1000,
  };
  now.goals.entries[0] = {
    id: goal.id,
    ref: goal.ref,
    title: goal.title,
    state: "active",
    tasks: [
      { id: "task-1", ref: "G1-1", state: "done", note: "マージ" },
      current,
    ],
    runningTasks: [current],
  };
  let problems = [
    {
      ...failure,
      taskId: "old",
      taskRef: "G4-1",
      title: "前の失敗",
      at: "2026-12-20T12:00:00Z",
    },
    {
      ...failure,
      taskId: "new",
      taskRef: "G3-1",
      title: "新しい失敗",
      at: "2026-12-21T09:00:00Z",
    },
  ];
  let corrections = 0;
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "problem.list") return problems as Methods[M]["result"];
    if (method === "workplace.now") return now as Methods[M]["result"];
    if (method === "decision.humanHistory")
      return {
        previous: [],
        candidates: [],
        acceptedUnknownVerdictCount: corrections,
      } as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  const rows = elements.get("home-goal-rows")!;
  const band = elements.get("home-problems")!;
  const goalRow = findAction("home-goal:goal-1", rows)!;
  assert.match(goalRow.visibleText, /G1.*実行中.*1 \/ 2.*検査中/);
  assert.equal(
    goalRow.querySelector(".home-goal-fill")?.style.inlineSize,
    "50%",
  );
  assert.match(band.visibleText, /問題（2 件）G3-1.*新しい失敗/);
  assert.doesNotMatch(band.visibleText, /前の失敗/);
  now.outage = { cause: "host-network", since: "2026-12-19T00:00:00Z" };
  await host.refresh();
  assert.match(band.visibleText, /問題（3 件）ホストの通信障害/);
  delete now.outage;
  goalRow.click();
  await settle();
  assert.equal(elements.get("goals")!.hidden, false);
  assert.equal(
    elements.get("goal-content")!.querySelector("h1")?.visibleText,
    goal.title,
  );
  findAction("back-list", elements.get("goal-content"))!.click();
  await settle();
  findAction("home-problem-list", band)!.click();
  await settle();
  assert.match(
    elements.get("problem-content")!.visibleText,
    /前の失敗.*新しい失敗/,
  );
  elements.get("screen-back")!.click();
  await settle();
  problems = [];
  corrections = 5;
  await host.refresh();
  assert.match(
    band.visibleText,
    /問題（1 件）.*レビューの答え直し.*未確認 5 件/,
  );
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  assert.equal(
    elements.get("problem-list-open")!.textContent,
    "記録を見る（1 件）›",
  );
  elements.get("problem-list-open")!.click();
  await settle();
  assert.equal(
    elements.get("problem-list-heading")!.textContent,
    "問題（1 件）",
  );
  assert.equal(
    elements.get("problem-content")!.querySelectorAll("article").length,
    1,
  );
  corrections = 0;
  host.show("home");
  await settle();
  assert.equal(band.hidden, true);
});

test("human decisions use the same short headings and kinds in cards and compact rows", async (t) => {
  const { elements, findAction, inbox } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
    true,
  );
  const rows = methods["inbox.list"]({});
  const idFor = (actor: "Planner" | "Executor") =>
    rows.find((row) => "askBack" in row && row.askBack.actor === actor)!.id;
  const expected = [
    ["inbox-proposal-host-check-2", "承認 · ホストの検査", "VM の起動の検査"],
    ["inbox-proposal-import-integration", "レビュー", "インポートの列名の照合"],
    [
      "inbox-proposal-filter-task",
      "承認 · 範囲",
      "CSV の空欄のテストの作業範囲の追加",
    ],
    [idFor("Planner"), "質問 · Goal（Planner）", "領収書 CSV の出力形式"],
    [idFor("Executor"), "質問 · Task（Executor）", "金額が空欄の行の扱い"],
    [
      "preview-technical-limit",
      "技術上の制限",
      "外部サービスへの接続の検査方法",
    ],
    ["preview-limit-approval", "上限 · AI の案を承認", "残りの作業方針"],
    ["preview-human-only", "あなたにしかできない", "モデルの再ログイン"],
  ];

  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();
  elements.get("decision-compact-toggle")!.click();
  const compact = elements.get("decision-compact")!;

  for (const [id, kind, title] of expected) {
    const compactRow = findAction(`compact-decision:${id}`, compact);
    assert.equal(
      compactRow?.querySelector(".workplace-row-title")?.textContent,
      title,
      id,
    );
    assert.equal(
      compactRow?.querySelector(".workplace-row-kind")?.textContent,
      kind,
      id,
    );
    const card = inbox.find(({ dataset }) => dataset.decisionId === id);
    assert.equal(
      card?.querySelector(".decision-question")?.visibleText,
      title,
      id,
    );
    assert.equal(card?.querySelector(".status-text")?.visibleText, kind, id);
  }
  for (const cardTitle of inbox.querySelectorAll(".decision-question")) {
    assert.ok(
      Array.from(cardTitle.visibleText).length <= 20,
      cardTitle.visibleText,
    );
    assert.doesNotMatch(cardTitle.visibleText, /[？?…]/);
  }
});

test("Recent activity remembers a visit after ten visible seconds and keeps its history cutoff during polling", async (t) => {
  const { elements, storage } = hostDocument(t);
  const begin = Date.parse("2026-12-12T01:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: begin });
  const requests: unknown[] = [];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "workplace.now") {
      requests.push(params);
      return fixtureNow(0) as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  host.show("activity");
  await settle();
  assert.deepEqual(requests.at(-1), {});
  t.mock.timers.tick(9_999);
  assert.equal(storage.size, 0);
  Object.assign(document, { hidden: true });
  document.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(10_001);
  assert.equal(storage.size, 0);
  assert.deepEqual(requests, [{}, {}]);
  Object.assign(document, { hidden: false });
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  assert.deepEqual(requests.at(-1), {});
  t.mock.timers.tick(10_000);
  assert.deepEqual([...storage.values()], ["2026-12-12T01:00:30.000Z"]);
  await host.refresh();
  assert.deepEqual(requests.at(-1), {});
  t.mock.timers.tick(1_000);
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  host.show("activity");
  await settle();
  assert.deepEqual(requests.at(-1), { since: "2026-12-12T01:00:31.000Z" });
  const now = elements.get("activity-content")!;
  assert.match(now.visibleText, /最近の動き/);
  assert.equal(now.querySelector(".now-chips, section"), undefined);
});

test("time on the home and a Goal detail does not advance the recent activity cutoff", async (t) => {
  const { elements, findAction, storage } = hostDocument(t);
  const begin = Date.parse("2026-12-12T01:00:00Z");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: begin });
  const goal = fixtureGoal("goal-1", "G1");
  const requests: Methods["workplace.now"]["params"][] = [];
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "workplace.now") {
      requests.push(params as Methods["workplace.now"]["params"]);
      return fixtureNow(0, [goal]) as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  elements.get("workplace-menu-activity")!.click();
  await settle();
  t.mock.timers.tick(11_000);
  elements.get("screen-back")!.click();
  await settle();
  const lastVisit = "2026-12-12T01:00:11.000Z";
  assert.deepEqual([...storage.values()], [lastVisit]);

  t.mock.timers.tick(15_000);
  findAction("home-goal:goal-1", elements.get("home-goal-rows"))!.click();
  await settle();
  assert.equal(
    elements.get("goal-content")!.querySelector("h1")?.visibleText,
    goal.title,
  );
  t.mock.timers.tick(12_000);
  elements.get("workplace-menu-activity")!.click();
  await settle();
  assert.deepEqual(requests.at(-1), { since: lastVisit });
  assert.deepEqual([...storage.values()], [lastVisit]);
});

test("Home tracks approved Goal planning in the decision queue", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { inbox, click, elements, findAction } = hostDocument(t);
  const goals = elements.get("home-goal-rows")!;
  let rows = [row(first)];
  let approved = false;
  let focuses = 0;
  const goalList = Promise.withResolvers<void>();
  const calls: Array<[string, unknown]> = [];
  const activity: Activity = {
    running: [
      {
        id: "execution",
        status: "running",
        actor: "Executor",
        mode: "task",
        goalId: "another-goal",
        taskId: "task",
        goalRef: "G2",
        taskRef: "G2-1",
        goalTitle: "Other Goal",
        taskTitle: "Running Task",
        startedAt: new Date().toISOString(),
        slow: null,
      },
    ],
    queued: [],
    queuedCount: 0,
    yourTurn: 2,
  };
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        calls.push([method, params]);
        let result: unknown;
        switch (method) {
          case "inbox.list":
            result = rows;
            break;
          case "activity.get":
            result = activity;
            break;
          case "problem.list":
            result = [
              { ...failure, goalId: null },
              {
                ...failure,
                goalId: null,
                kind: "execution-over-budget",
                executionId: "budget-run",
              },
            ];
            break;
          case "workplace.now":
            result = fixtureNow(
              rows.length,
              approved ? [fixtureGoal("goal-id", "G12")] : [],
            );
            break;
          case "goal.list":
            if (approved) await goalList.promise;
            result = approved
              ? [
                  {
                    ...fixtureGoal("goal-id", "G12"),
                    title: "Title",
                    decomposition: {
                      executionId: null,
                      blockedReason: null,
                      status: null,
                      retryable: false,
                    },
                    turn: { owner: "ai", reason: { kind: "decomposing" } },
                    nextAction: { kind: "decomposing" },
                  },
                ]
              : [];
            break;
          case "proposal.get":
            result = approved
              ? { ...details(first), status: "approved", goalRef: "G12" }
              : details(first);
            break;
          case "proposal.answer":
            approved = true;
            rows = [];
            activity.yourTurn = 1;
            result = { id, ok: true };
            break;
          case "concierge.draft":
            result = { characters: 50 };
            break;
          default:
            result = [];
        }
        return result as Methods[M]["result"];
      },
    } as unknown as WorkplaceChannel,
    () => {
      focuses++;
    },
  );

  host.connect();
  await settle();
  assert.equal(
    elements.get("home-decisions-heading")!.textContent,
    "あなたの判断（1 件）",
  );
  assert.equal(inbox.querySelectorAll("[data-decision-id]").length, 1);
  assert.match(elements.get("home-problems")!.textContent, /問題（1 件）/);

  const reject = "reject:goal-registration:proposal";
  click(reject, inbox);
  assert.equal(
    findAction(reject, inbox)?.getAttribute("aria-expanded"),
    "true",
  );
  click(reject, inbox);
  assert.equal(
    findAction(reject, inbox)?.getAttribute("aria-expanded"),
    "false",
  );
  activity.running = [];
  await host.refresh();
  click("approve:goal-registration:proposal", inbox);
  t.mock.timers.tick(10_000);
  await settle();
  goalList.resolve();
  await settle();

  assert.match(inbox.textContent, /受け付けましたG12/);
  assert.doesNotMatch(inbox.textContent, /Concierge に知らせる/);
  assert.equal(inbox.querySelector(".decision-key-fact"), undefined);
  assert.ok(findAction("goal:goal-id", inbox));
  assert.equal(findAction("plan:G12", inbox), undefined);
  assert.match(inbox.textContent, /AI が Task を分ける待ち · 順番/);
  assert.equal(focuses, 0);
  assert.equal(
    calls.some(([method]) => method === "concierge.draft"),
    false,
  );
  rows = [
    {
      ...row(first, "next"),
      kind: "task-registration",
      subject: {
        proposalId: "next",
        goalId: "goal-id",
        goalRef: "G12",
        ref: "G12",
      },
    },
  ];
  activity.yourTurn = 2;
  await host.refresh();
  assert.ok(findAction("card:goal-registration:next", inbox));
  assert.ok(findAction("home-goal:goal-id", goals));
  const kind = byName(inbox, "承認 · 新しい Goal")!;
  assert.equal(kind.title, "承認 · 新しい Goal");
  assert.match(inbox.visibleText, /回答済み/);
});

test("decision cards load key facts for each kind and show only present exceptions", async (t) => {
  const { inbox, click } = decisionDocument(t);
  const goal = details(first);
  const task: Extract<Proposal, { kind: "task" }> = {
    ...goal,
    kind: "task",
    gate: "task-registration",
    actor: "Executor",
    profile: "base",
    paths: ["guide/start.md", "guide/end.md", "extra/example.md"],
    pathViolations: ["extra/example.md"],
    loosening: ["integration"],
    humanAnswerRequired: true,
  };
  const integration: Extract<Proposal, { kind: "integration" }> = {
    ...goal,
    kind: "integration",
    gate: "integration",
    changedPaths: ["guide/start.md"],
    changedFiles: 1,
    changedLines: 9,
    diffStat:
      "guide/start.md | 9 +++++++--\n1 file changed, 7 insertions(+), 2 deletions(-)",
    reviewExecutionId: "review-example",
    modelText: { verdict: "pass", findings: "目次を確認しました。" },
  };
  const previews = new Map<string, Proposal>([
    ["goal", goal],
    ["task", task],
    ["advisory-task", { ...task, pathsAreAdvisory: true, loosening: [] }],
    ["integration", integration],
    [
      "neutral",
      {
        ...integration,
        diffStat: "guide/start.md | 9 +++++++++",
        modelText: { verdict: "concern", findings: null },
      },
    ],
    [
      "withheld",
      {
        ...goal,
        modelText: {
          description: "説明",
          acceptance: { withheld: true },
        },
      },
    ],
  ]);
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        assert.equal(method, "proposal.get");
        const key = (params as Methods["proposal.get"]["params"]).id;
        const proposal = previews.get(key);
        if (!proposal) throw new Error("not-found");
        return { ...proposal, id: key } as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
  );
  panel.render(
    [
      "goal",
      "task",
      "advisory-task",
      "integration",
      "neutral",
      "withheld",
      "unavailable",
    ].map((key) => row(first, key)),
    () => [],
    () => undefined,
  );
  const card = (key: string) =>
    inbox
      .find(
        (node) => node.dataset.focusKey === `detail:goal-registration:${key}`,
      )!
      .closest("li")!;
  const keyFact = (key: string) =>
    card(key).querySelector(".decision-key-fact")!;
  assert.ok(keyFact("goal").hidden);
  await settle();
  assert.equal(byName(card("goal"), "Goal の提案")?.title, "Goal の提案");
  assert.ok(byName(keyFact("goal"), "受け入れ条件 1 件"));
  assert.ok(byName(keyFact("goal"), "Task 上限 1"));
  const paths = byName(
    keyFact("task"),
    "対象パス guide/start.md、guide/end.md、extra/example.md",
  )!;
  assert.equal(paths.visibleText, "guide/start.md+2");
  assert.ok(byName(keyFact("integration"), "AI レビュー合格"));
  assert.ok(byName(keyFact("integration"), "1 ファイル"));
  const split = byName(keyFact("integration"), "追加 7 行、削除 2 行")!;
  assert.equal(split.querySelectorAll(".diff-block").length, 5);
  assert.equal(split.querySelectorAll(".removed").length, 2);
  assert.ok(byName(keyFact("neutral"), "AI レビューに懸念あり"));
  assert.equal(
    byName(keyFact("neutral"), "変更 9 行")!.querySelectorAll(".neutral")
      .length,
    5,
  );
  assert.match(
    keyFact("withheld").visibleText,
    /資格情報のような文字列を含むため隠しました/,
  );
  assert.equal(keyFact("unavailable").visibleText, "");
  assert.doesNotMatch(card("unavailable").visibleText, /取得できませんでした/);

  assert.equal(
    card("goal").querySelector(".decision-warnings")!.childElementCount,
    0,
  );
  assert.equal(
    card("integration").querySelector(".decision-warnings")!.childElementCount,
    0,
  );
  assert.match(card("task").visibleText, /範囲外 1/);
  const summaries = card("task").querySelectorAll(".warning-summary");
  assert.equal(summaries[0]?.title, "範囲外のパス\nextra/example.md");
  assert.match(card("task").visibleText, /委任拡大の提案/);
  assert.match(
    summaries[1]!.title,
    /提案では、この先の判断を AI に任せるよう求めています（統合）。実際の判断者はホストが適用する設定で決まります。/,
  );
  assert.doesNotMatch(
    card("task").visibleText,
    /人の判断が必要|あなたが答える/,
  );
  click("detail:goal-registration:task");
  assert.match(
    card("task").visibleText,
    /範囲外のパスextra\/example\.md.*提案では/,
  );
  assert.doesNotMatch(card("task").visibleText, /人の判断が必要/);
  assert.equal(
    card("advisory-task").querySelector(".decision-warnings")!
      .childElementCount,
    0,
  );
  click("detail:goal-registration:advisory-task");
  assert.match(
    card("advisory-task").visibleText,
    /Goal の範囲外の計画パスextra\/example\.md/,
  );
  const taskConditions = card("task").querySelector(".execution-conditions")!;
  taskConditions.open = true;
  assert.match(taskConditions.visibleText, /人の判断が必要/);
  assert.match(
    card("withheld").visibleText,
    /隠した項目があるため.*approve proposal/,
  );
  assert.ok(card("withheld").querySelector(".decision-menu")!.hidden);
  assert.doesNotMatch(inbox.visibleText, /範囲外のパスなし/);

  click("detail:goal-registration:integration");
  const evidence = card("integration").querySelector(".decision-detail")!;
  assert.match(
    evidence.visibleText,
    /変更パスguide\/start\.md.*目次を確認しました。/s,
  );
  const conditions = evidence.querySelector(".execution-conditions")!;
  assert.equal(conditions.tag, "details");
  assert.equal(conditions.open, false);
  assert.equal(conditions.visibleText, "実行の条件");
  conditions.open = true;
  assert.match(conditions.visibleText, /提案元.*適用ポリシー.*予算/);
  assert.doesNotMatch(conditions.textContent, /変更ファイル数|変更行数/);

  click("detail:goal-registration:goal");
  const goalConditions = card("goal").querySelector(".execution-conditions")!;
  assert.equal(goalConditions.visibleText, "実行の条件");
  goalConditions.open = true;
  assert.match(
    goalConditions.visibleText,
    /実行ロールExecutor.*プロファイルbase.*Task 上限1/,
  );
});

test("focus returns to the disclosure when a refreshed card moves into a closed fold", (t) => {
  const { inbox } = decisionDocument(t);
  const button = new TestElement("button");
  button.dataset.focusKey = "detail:proposal";
  inbox.append(button);
  button.focus();

  const folded = new TestElement("details");
  const summary = new TestElement("summary");
  const moved = new TestElement("button");
  moved.dataset.focusKey = button.dataset.focusKey;
  folded.append(summary, moved);
  restoreFocus(inbox as unknown as HTMLElement, () => {
    inbox.replaceChildren(folded);
    Object.assign(document, { activeElement: null });
  });

  assert.equal(document.activeElement, summary);
});

test("the CLI copy command is in a disclosure and restores focus to its summary", async (t) => {
  const { inbox, click, findAction } = decisionDocument(t);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const copied: string[] = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        async writeText(command: string) {
          copied.push(command);
        },
      },
    },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else Reflect.deleteProperty(globalThis, "navigator");
  });
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>() {
        return details(first) as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
  );
  panel.render(
    [row(first)],
    () => [],
    () => undefined,
  );
  await settle();
  const menu = inbox.querySelector(".decision-menu")!;
  const summary = findAction("more:goal-registration:proposal")!;
  assert.equal(summary.tag, "summary");
  assert.ok(summary.attributes.get("aria-label"));
  assert.equal(menu.open, false);
  assert.doesNotMatch(inbox.visibleText, /CLI コマンドをコピー/);
  menu.open = true;
  assert.match(menu.visibleText, /CLI コマンドをコピー/);
  click("copy:goal-registration:proposal");
  await settle();
  assert.deepEqual(copied, ["approve proposal"]);
  assert.equal(menu.open, false);
  assert.equal(document.activeElement, summary);
  assert.match(inbox.visibleText, /コピーしました。/);
  assert.doesNotMatch(inbox.visibleText, /approve proposal/);
});

test("exhausted AI integration approvals show the human's turn and a takeover button", (t) => {
  const { inbox, findAction } = decisionDocument(t);
  const panel = createInboxPanel(
    {
      async request() {
        throw new Error("Unexpected request");
      },
    },
    () => {},
    () => {},
    () => {},
  );
  const base = row(first);
  assert.ok("answer" in base);
  const item = {
    ...base,
    id: "integration:proposal",
    kind: "integration",
    answer: {
      ...base.answer,
      kind: "integration",
      approve: false,
      reject: false,
      takeover: true,
      agentFailed: { code: "contract-violation" },
    },
  } satisfies PanelInboxItem;
  panel.render(
    [item],
    () => [],
    () => undefined,
  );
  assert.match(inbox.textContent, /あなたが答える/);
  assert.doesNotMatch(inbox.textContent, /AI が回答予定/);
  assert.match(
    inbox.textContent,
    /AI が判断できませんでした（回答の形式違反）/,
  );
  assert.equal(
    findAction("takeover:integration:proposal")?.textContent,
    "自分で答える",
  );
});

test("home counts human and AI decisions separately and keeps access to Goal details", async (t) => {
  const { inbox, elements, click, findAction } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  const waiting = (key: string) => {
    const base = row(first, key);
    assert.ok("answer" in base);
    return {
      ...base,
      answer: {
        ...base.answer,
        title: key,
        approve: false,
        reject: false,
        takeover: true,
      },
    } satisfies PanelInboxItem;
  };
  let rows = [row(first), waiting("AI 例 1"), waiting("AI 例 2")].map(
    (item) => ({
      ...item,
      subject: { ...item.subject, goalId: goal.id, goalRef: goal.ref },
    }),
  );
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(method: M) {
      const result = {
        "inbox.list": rows,
        "decision.humanHistory": { previous: [], candidates: [] },
        "goal.list": [goal],
        "goal.get": goal,
        "workplace.now": fixtureNow(
          pendingDecisions(rows).filter((item) => !aiPending(item)).length,
          [goal],
        ),
        "activity.get": {
          running: [],
          queued: [],
          queuedCount: 0,
          yourTurn: countYourTurn([goal], rows, []),
        },
        "proposal.get": details(first),
        "environment.status": { state: "disabled" },
      } as Partial<Record<keyof Methods, unknown>>;
      return (result[method] ?? []) as Methods[M]["result"];
    },
  } as unknown as WorkplaceChannel);
  const goalRows = elements.get("home-goal-rows")!;
  const title = elements.get("home-decisions-heading")!;
  host.connect();
  await settle();
  assert.equal(title.textContent, "あなたの判断（1 件）");
  assert.match(inbox.visibleText, /AI が答える予定（2 件）/);
  assert.doesNotMatch(inbox.visibleText, /AI 例/);
  const ai = inbox.querySelector("details.fold")!;
  assert.equal(ai.open, false);
  assert.equal(ai.querySelectorAll(".ai-pending-card").length, 2);
  const aiMark = ai.querySelector(".chip.ai")!.querySelector(".status-glyph")!;
  assert.equal(aiMark.textContent, "✦");
  assert.equal(aiMark.getAttribute("aria-hidden"), "true");
  assert.match(ai.textContent, /AI が回答予定.*自分で答える/);
  assert.equal(
    ai
      .querySelectorAll("[data-focus-key]")
      .some(({ dataset }) =>
        /^(?:choose|approve|reject):/.test(dataset.focusKey ?? ""),
      ),
    false,
  );

  assert.equal(goalRows.querySelectorAll(".home-goal").length, 1);
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  assert.match(goals.visibleText, /待ち 1/);
  assert.match(goals.visibleText, /Task 0\/0/);
  assert.ok(byName(goals, "あなたの番"));
  assert.equal(findAction(`inline:${goal.id}`, goals), undefined);
  click(goal.id, goals);
  await settle();
  assert.ok(findAction("detail:goal-registration:proposal", goals));
  assert.doesNotMatch(
    goals.querySelector(".work-header-main")!.visibleText,
    /AI 例/,
  );
  host.show("home");
  await settle();

  ai.open = true;
  ai.dispatchEvent(new Event("toggle"));
  rows = rows.slice(1).reverse();
  goal.turn = { owner: "ai", reason: { kind: "queued" } };
  await host.refresh();
  assert.equal(inbox.querySelector("details.fold")!.open, true);
  assert.equal(title.textContent, "あなたの判断（0 件）");
  assert.match(
    elements.get("home-goals-heading")!.textContent,
    /動いている Goal（1 件）/,
  );
});

test("a displayed Goal registration card refreshes when its dependency is cancelled", async (t) => {
  const { inbox, findAction } = hostDocument(t);
  const dependency = fixtureGoal("goal-16", "G16");
  const channel = goalChannel([dependency]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return [row(first)] as Methods[M]["result"];
    if (method === "goal.list")
      return [{ ...dependency }] as Methods[M]["result"];
    if (method === "proposal.get")
      return {
        ...details(first),
        dependsOn: [
          {
            id: dependency.id,
            ref: dependency.ref,
            title: "準備する",
            status: dependency.status,
          },
        ],
      } as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  const button = "approve:goal-registration:proposal";
  assert.equal(findAction(button)?.disabled, false);
  dependency.status = "cancelled";
  await host.refresh();
  await settle();
  assert.match(inbox.visibleText, /準備する（取り消し済み）/);
  assert.equal(findAction(button)?.disabled, true);
});

test("AI decision history opens from the home and returns to the decisions", async (t) => {
  const { elements } = hostDocument(t);
  const history: AgentDecision = {
    id: "history-entry",
    proposalId: "answered-proposal",
    ref: "G22-1",
    gate: "task-registration",
    result: "approve",
    at: "2026-11-26T00:00:00Z",
    goalId: null,
    taskId: null,
    goalRef: null,
    taskRef: null,
    setting: { policy: "agent", source: "default" },
    reasons: ["受け入れ条件を確認しました。"],
  };
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(method: M) {
      const result = {
        "inbox.list": [row(first)],
        "decision.history": [history],
        "proposal.get": details(first),
        "activity.get": {
          running: [],
          queued: [],
          queuedCount: 0,
          yourTurn: 1,
        },
        "environment.status": { state: "disabled" },
      } as Partial<Record<keyof Methods, unknown>>;
      return (result[method] ?? []) as Methods[M]["result"];
    },
  } as unknown as WorkplaceChannel);
  const open = elements.get("decision-history-open")!;
  const back = elements.get("screen-back")!;
  const queue = elements.get("decision-queue")!;
  const view = elements.get("decision-history-view")!;
  view.hidden = true;
  host.connect();
  await settle();
  await settle();
  assert.equal(open.textContent, "AI が判断したもの（1 件）›");
  assert.equal(queue.hidden, false);
  assert.ok(view.hidden);
  open.dispatchEvent(new Event("click"));
  assert.equal(elements.get("home")!.hidden, false);
  assert.ok(queue.hidden);
  assert.equal(view.hidden, false);
  assert.equal(document.activeElement, back);
  assert.ok(byName(elements.get("decision-history")!, "AI が承認"));
  back.dispatchEvent(new Event("click"));
  assert.equal(queue.hidden, false);
  assert.ok(view.hidden);
  assert.equal(document.activeElement, open);

  elements.get("workplace-menu-improvements")!.click();
  elements.get("history-search-open")!.click();
  await settle();
  const search = elements.get("decision-history-search")!;
  const results = elements.get("decision-history")!;
  assert.equal(document.activeElement, search);
  assert.match(results.visibleText, /G22-1/);
  search.value = "G22-2";
  search.dispatchEvent(new Event("input"));
  assert.match(results.visibleText, /一致する履歴はありません/);
  search.value = "g22-1";
  search.dispatchEvent(new Event("input"));
  assert.match(results.visibleText, /G22-1/);
});

test("Planner history lets an operator revise an answer and route its basis to humans", async (t) => {
  const { elements } = hostDocument(t);
  const answers = elements.get("planner-answer-history")!;
  const answerEventId = "12822200-0000-4000-8000-000000000001";
  const taskRef = "G3-1";
  let overturned = false;
  let askHuman = false;
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (method === "decision.overturnPlannerAnswer") {
        assert.deepEqual(params, {
          taskRef,
          answerEventId,
          text: "降順にします。",
          expectedRevision: 12,
        });
        overturned = true;
        return { delivery: "held" };
      }
      if (method === "settings.setPlannerQuestionRouting") {
        assert.deepEqual(params, { basis: "repo-doc", askHuman: true });
        askHuman = true;
        return { ok: true };
      }
      if (method === "decision.plannerAnswers")
        return {
          entries: [
            {
              id: "12822200-0000-4000-8000-000000000002",
              answerEventId,
              taskRef,
              revision: 12,
              overturned,
              canOverturn: !overturned,
              at: "2026-12-21T00:00:00.000Z",
              questionText: "どの順序\u202eですか？",
              text: "昇順\u202eにします。",
              basis: "repo-doc",
              citations: ["docs/ex\u202eample.md:3"],
            },
          ],
          stats: plannerQuestionBases.map((basis) => ({
            basis,
            total: basis === "repo-doc" ? 3 : 0,
            overturned: basis === "repo-doc" && overturned ? 1 : 0,
            askHuman: basis === "repo-doc" && askHuman,
          })),
        };
      if (method === "activity.get")
        return { running: [], queued: [], queuedCount: 0, yourTurn: 0 };
      if (
        method === "policy.get" ||
        method === "settings.getProjectInstructions"
      )
        return null;
      if (method === "environment.status") return { state: "disabled" };
      return [];
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();
  elements.get("decision-history-open")!.click();
  await settle();
  assert.match(
    answers.visibleText,
    /Planner が答えた質問.*G3-1.*どの順序\\u202eですか？.*昇順\\u202eにします。.*リポジトリの文書.*docs\/ex\\u202eample\.md:3/,
  );
  assert.doesNotMatch(answers.visibleText, /\u202e/u);
  answers
    .find((node) => node.tag === "button" && node.textContent === "見直す")!
    .click();
  const input = answers.find((node) => node.tag === "textarea")!;
  assert.equal(document.activeElement, input);
  input.value = "降順にします。";
  answers
    .find((node) => node.tag === "form")!
    .dispatchEvent(new Event("submit", { cancelable: true }));
  await settle();
  assert.ok(overturned);
  assert.match(
    answers.visibleText,
    /差し戻し回数の上限に達したため Task は保留中です。.*人が回答を修正済み/,
  );
  assert.ok(
    !answers.find(
      (node) => node.tag === "button" && node.textContent === "見直す",
    ),
  );

  answers
    .find(
      (node) =>
        node.tag === "button" && node.textContent === "根拠別の割合と設定",
    )!
    .click();
  await settle();
  const delegation = elements.get("delegation")!;
  assert.match(delegation.visibleText, /見直し 1 \/ 3 件（33%）/);
  byName(delegation, "リポジトリの文書 · 人に聞く")!.click();
  await settle();
  assert.ok(askHuman);
  assert.ok(byName(delegation, "リポジトリの文書 · Planner に任せる"));
});

test("slow runs surface on the next poll without changing the Goal group", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const content = elements.get("goal-content")!;
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const ticks: (() => void)[] = [];
  window.setInterval = ((callback: () => void) => {
    ticks.push(callback);
    return 0;
  }) as typeof window.setInterval;
  Object.assign(document, { querySelectorAll: () => [] });
  let crossed = false;
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (!crossed) {
        if (method === "goal.list")
          return methods["goal.list"]({}).map((goal) => ({
            ...goal,
            slow: null,
            slowCount: 0,
          }));
        if (method === "activity.get") {
          const activity = methods["activity.get"]({});
          return {
            ...activity,
            running: activity.running.map((row) => ({ ...row, slow: null })),
          };
        }
      }
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.show("goals");
  host.connect();
  await settle();
  const goalRow = () => findAction("goal-G1", content)!;
  const initial = goalRow().querySelector(".goal-list-status")?.textContent;
  assert.ok(initial);
  crossed = true;
  assert.equal(ticks.length, 1);
  ticks[0]!();
  await settle();
  assert.equal(
    goalRow().querySelector(".goal-list-status")?.textContent,
    initial,
  );
  click("goal-G1", content);
  await settle();
  assert.ok(
    content
      .querySelectorAll(".attention-card")
      .every((entry) => !entry.className.includes("caution")),
  );
  const task = findAction("task-G1-7", content)!;
  const progress = task.closest("li")!.querySelector(".work-row-progress")!;
  assert.equal(progress.querySelector(".slow")?.textContent, "長引いている");
  assert.equal(progress.title, "38 分（ふだん 10 分）");
  const switcher = content.querySelector("select")!;
  assert.match(
    switcher.children.find(({ value }) => value === "goal-G1")?.textContent ??
      "",
    /あなたの番/,
  );
  click("task-G1-7", content);
  await settle();
  assert.match(content.visibleText, /文字コードを検証する/);
});

test("a near-timeout caution keeps a running Goal in the AI group", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const goal = methods["goal.get"]({ id: "G9" });
  const [task] = goal.tasks;
  assert.ok(task);
  task.slow = { reason: "near-timeout", elapsedMs: 200_000, typicalMs: null };
  goal.slow = {
    ...task.slow,
    taskId: task.id,
    taskRef: task.ref,
    executionId: "near-timeout",
  };
  goal.slowCount = 1;
  const host = createHostPanel(goalChannel([goal]));
  const content = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  const row = findAction(goal.id, content)!;
  assert.equal(
    row.querySelector(".work-state")?.getAttribute("aria-label"),
    "実行中",
  );
  assert.equal(
    findAction("goal-filter:running", content)?.textContent,
    "実行中 1",
  );
  click(goal.id, content);
  await settle();
  assert.equal(
    findAction(task.id, content)
      ?.closest("li")
      ?.querySelector(".work-row-progress")
      ?.querySelector(".slow")?.textContent,
    "長引いている",
  );
  assert.ok(
    content
      .querySelectorAll(".attention-card")
      .every((entry) => !entry.className.includes("caution")),
  );
});

test("Goal list filters completed Goals and keeps answers in detail", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const active = fixtureGoal("goal-1", "G1");
  const aiOnly = {
    ...fixtureGoal("goal-2", "G2"),
    turn: { owner: "ai", reason: { kind: "queued" } },
  } satisfies GoalDetail;
  const completed = ["3", "4"].map((number): GoalDetail => ({
    ...fixtureGoal(`goal-${number}`, `G${number}`),
    status: "done",
    turn: { owner: "done", reason: { kind: "completed" } },
  }));
  const channel = goalChannel([active, aiOnly, ...completed]);
  const request = channel.request.bind(channel);
  const answers: unknown[] = [];
  channel.request = async (method, params) => {
    if (method === "proposal.answer") {
      answers.push(params);
      return { id: "human-goal-1", ok: true, decision: "approve" } as never;
    }
    if (method === "proposal.get")
      return { ...details(first), id: "human-goal-1" } as never;
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  assert.equal(findAction("goal-filter:all", goals)?.textContent, "全部 4");
  click("goal-filter:done", goals);
  assert.equal(
    findAction("goal-filter:done", goals)?.getAttribute("aria-pressed"),
    "true",
  );
  assert.deepEqual(
    goals
      .querySelectorAll(".goal-list-row")
      .map(({ dataset }) => dataset.goalRef),
    ["G3", "G4"],
  );
  click("goal-filter:all", goals);
  assert.equal(
    findAction("detail:goal-registration:human-goal-1", goals),
    undefined,
  );
  click("goal-1", goals);
  await settle();
  click("detail:goal-registration:human-goal-1", goals);
  await settle();
  click("approve:goal-registration:human-goal-1", goals);
  await settle();
  assert.deepEqual(answers, [
    { id: "human-goal-1", digest: first, decision: "approve" },
  ]);
});

test("completed Goals stay in the completed filter after replacing a Task", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const completedTask = methods["goal.get"]({ id: "G7" }).tasks[0]!;
  const completed = ["v2", "v1"].map((workflow, index): GoalDetail => {
    const goal = fixtureGoal(`goal-${workflow}`, `G${index + 1}`);
    const replacement = { id: `task-${workflow}-2`, ref: `${goal.ref}-2` };
    return {
      ...goal,
      // A v1 Goal can be ready to export while its host status is active.
      status: workflow === "v2" ? "done" : "active",
      turn: {
        owner: "done",
        reason: { kind: workflow === "v2" ? "completed" : "exportable" },
      },
      publish:
        workflow === "v2"
          ? {
              ...goal.publish,
              enabled: true,
              taskPullRequests: true,
              state: "pending",
            }
          : goal.publish,
      progress: {
        ...goal.progress,
        total: 2,
        done: 1,
        cancelled: 1,
        retired: 1,
      },
      tasks: [
        {
          ...completedTask,
          id: `task-${workflow}-1`,
          ref: `${goal.ref}-1`,
          status: "cancelled",
          stage: "cancelled",
          retired: { kind: "superseded", replacement },
        },
        { ...completedTask, ...replacement },
      ],
    };
  });
  const host = createHostPanel(goalChannel(completed));
  host.show("goals");
  host.connect();
  await settle();

  const goals = elements.get("goal-content")!;
  const done = findAction("goal-filter:done", goals)!;
  assert.equal(done.textContent, "完了 2");
  click("goal-filter:done", goals);
  for (const [goal, note] of [
    [completed[0]!, "マージ"],
    [completed[1]!, "コミットのみ"],
  ] as const) {
    const row = findAction(goal.id, goals)!;
    assert.equal(row.querySelector(".goal-list-status")?.textContent, "完了");
    assert.equal(row.querySelector(".goal-list-note")?.textContent, note);
    click(goal.id, goals);
    await settle();
    assert.equal(
      goals.querySelector(".goal-heading")?.querySelector(".goal-list-status")
        ?.textContent,
      "完了",
    );
    assert.match(
      goals.querySelector(".work-header-main")!.visibleText,
      /1\/2 完了/,
    );
    click("back-list", goals);
    await settle();
  }
});

test("Goal list preserves server order and shows all dependency refs", async (t) => {
  const { elements } = hostDocument(t);
  const failed = (id: string, ref: string): GoalDetail => ({
    ...fixtureGoal(id, ref),
    nextAction: {
      kind: "publish-failed",
      code: "publish-disabled",
      republish: false,
      discard: false,
    },
  });
  const waiting: GoalDetail = {
    ...fixtureGoal("waiting", "G6"),
    turn: {
      owner: "idle",
      reason: { kind: "waiting-for-goals", goalRefs: ["G3", "G5"] },
    },
  };
  const host = createHostPanel(
    goalChannel([
      fixtureGoal("yours", "G1"),
      failed("failed", "G2"),
      fixtureGoal("yours-blocking", "G3"),
      fixtureGoal("yours-later", "G4"),
      failed("failed-blocking", "G5"),
      waiting,
    ]),
  );
  host.show("goals");
  host.connect();
  await settle();
  const content = elements.get("goal-content")!;
  const entries = content.querySelectorAll(".goal-list-row");
  assert.deepEqual(
    entries.map(({ dataset }) => dataset.goalRef),
    ["G1", "G2", "G3", "G4", "G5", "G6"],
  );
  assert.match(entries.at(-1)!.visibleText, /← G3、G5/);
});

test("exported Goals without a PR offer discard in Goal detail", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const goal: GoalDetail = {
    ...fixtureGoal("exported", "G1"),
    head: "a".repeat(40),
    turn: {
      owner: "done",
      reason: { kind: "exported", branch: "lo/exported-example" },
    },
    discardWithoutPr: true,
  };
  const pr: GoalDetail = {
    ...fixtureGoal("has-pr", "G2"),
    publish: { ...goal.publish, enabled: true, state: "pr-open", prNumber: 12 },
    prState: "open",
  };
  const busy: GoalDetail = {
    ...fixtureGoal("busy", "G3"),
    turn: { owner: "ai", reason: { kind: "queued" } },
  };
  const channel = goalChannel([goal, pr, busy]);
  const request = channel.request.bind(channel);
  const requests: unknown[] = [];
  let hasNewPr = false;
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (
      method === "goal.get" &&
      (params as { id: string }).id === goal.id &&
      hasNewPr
    )
      return {
        ...goal,
        publish: pr.publish,
        prState: pr.prState,
      } as Methods[M]["result"];
    if (method === "goal.discard") {
      requests.push(params);
      goal.status = "cancelled";
      delete goal.discardWithoutPr;
      return {
        id: goal.id,
        ref: goal.ref,
        status: "cancelled",
      } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const root = elements.get("goal-content")!;
  const detailAction = `discard-nopr:${goal.id}`;
  assert.equal(findAction(detailAction, root), undefined);
  click(goal.id, root);
  await settle();
  assert.equal(findAction(detailAction, root)?.textContent, "Goal を取り消す");
  hasNewPr = true;
  click(detailAction, root);
  await settle();
  assert.equal(findAction(`${detailAction}:confirm`, root), undefined);
  assert.deepEqual(requests, []);
  hasNewPr = false;
  click(detailAction, root);
  await settle();
  assert.match(root.visibleText, /lo\/exported-exampleは削除されず/);
  assert.ok(!root.querySelector(".confirm input"));
  assert.deepEqual(requests, []);
  click(`${detailAction}:confirm`, root);
  await settle();
  assert.deepEqual(requests, [
    {
      id: goal.id,
      confirm: goal.ref,
      expectedHead: goal.head,
      withoutPr: true,
    },
  ]);
  assert.equal(findAction(detailAction, root), undefined);
});

test("Goal status prioritizes human decisions and stops over repairs on other Tasks", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  goal.turn = {
    owner: "stopped",
    reason: { kind: "failed", taskRef: "G1-1", code: "host-error" },
  };
  goal.progress = { ...goal.progress, total: 3, done: 1, failed: 1 };
  const now = fixtureNow(0);
  const task = {
    id: "task-1",
    ref: "G1-1",
    state: "stalled",
    inactiveMs: 25 * 60_000,
  } as const;
  const other = { id: "task-2", ref: "G1-2" } as const;
  now.goals.entries = [
    {
      id: goal.id,
      ref: goal.ref,
      title: goal.title,
      state: "active",
      tasks: [
        task,
        { ...other, state: "pending" },
        { id: "task-3", ref: "G1-3", state: "done", note: "コミットのみ" },
      ],
      runningTasks: [],
    },
  ];
  now.repairs = [
    {
      taskId: task.id,
      taskRef: task.ref,
      revision: 1,
      at: now.at,
      cause: "stalled",
      status: "repairing",
      action: "retry-stage",
    },
  ];
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async (method, params) =>
    method === "workplace.now" ? (now as never) : request(method, params);
  const host = createHostPanel(channel);
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  const state = () => goals.querySelector(".goal-list-status")?.textContent;
  assert.equal(state(), "実行中");
  assert.match(
    findAction(goal.id, goals)!.querySelector(".goal-list-note")!.textContent,
    /修理中/,
  );
  assert.equal(byName(goals, "実行中")?.className, "visual work-state ai");

  now.goals.entries[0]!.tasks[1] = {
    ...other,
    state: "stalled",
    inactiveMs: 25 * 60_000,
  };
  await host.refresh();
  assert.equal(state(), "停止中");
  now.goals.entries[0]!.tasks[0] = {
    id: task.id,
    ref: task.ref,
    state: "human",
    note: "段階の再試行上限に達した",
  };
  await host.refresh();
  assert.equal(state(), "あなたの番");

  now.goals.entries[0]!.tasks[0] = task;
  now.goals.entries[0]!.tasks[2] = {
    id: "task-3",
    ref: "G1-3",
    state: "human",
  };
  await host.refresh();
  assert.equal(state(), "あなたの番");

  now.goals.entries[0]!.tasks[2] = {
    id: "task-3",
    ref: "G1-3",
    state: "done",
    note: "コミットのみ",
  };
  now.goals.entries[0]!.tasks[1] = { ...other, state: "pending" };
  click(goal.id, goals);
  await settle();
  assert.equal(state(), "実行中");
  const info = openWorkFold(goals, `goal-info:${goal.id}`);
  assert.match(info.visibleText, /状態の内訳修理中/);
  assert.match(
    goals.querySelector(".work-header-main")!.visibleText,
    /1\/3 完了/,
  );
  click("back-list", goals);
  await settle();
  now.repairs = [
    {
      taskId: task.id,
      taskRef: task.ref,
      revision: 1,
      at: now.at,
      cause: "stalled",
      status: "failed",
      reason: "budget-exhausted",
    },
  ];
  await host.refresh();
  assert.equal(state(), "停止中");
  assert.match(
    goals.querySelector(".goal-list-note")!.visibleText,
    /修理を諦めた/,
  );
});

test("Goal rows show 計画し直し中 for a scope replan hold", async (t) => {
  const { elements } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  goal.turn = { owner: "idle", reason: { kind: "not-planned" } };
  const problem = {
    kind: "task-v2-held",
    code: "scope-replan",
    goalId: goal.id,
    goalRef: goal.ref,
    taskId: "task-1",
    taskRef: "G1-1",
    ref: "G1-1",
    title: "範囲を計画し直す",
    detail: "ワークフロー v2 の保留 (scope-replan)",
    at: goal.createdAt,
  } satisfies Problem;
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async (method, params) =>
    method === "problem.list" ? ([problem] as never) : request(method, params);
  const host = createHostPanel(channel);
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  assert.equal(goals.querySelector(".goal-list-status")?.textContent, "実行中");
  assert.equal(
    goals.querySelector(".goal-list-note")?.textContent,
    "計画し直し中",
  );
});

test("Goal rows show 計画し直し中 from a Task summary without a problem", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const goal = methods["goal.get"]({ id: "G9" });
  assert.ok(goal.tasks[0]);
  goal.turn = { owner: "idle", reason: { kind: "not-planned" } };
  goal.tasks[0] = { ...goal.tasks[0], workflowHoldReason: "scope-replan" };
  const channel = goalChannel([goal]);
  const host = createHostPanel(channel);
  host.show("goals");
  host.connect();
  await settle();
  click(goal.id, elements.get("goal-content")!);
  await settle();
  assert.match(
    elements.get("goal-content")!.querySelector(".goal-heading")!.visibleText,
    /計画し直し中/,
  );
});

test("Goal rows show the repeated scope request stop reason", async (t) => {
  const { elements } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  goal.turn = { owner: "idle", reason: { kind: "not-planned" } };
  const problem = {
    kind: "task-v2-held",
    code: "repeated-scope-request",
    goalId: goal.id,
    goalRef: goal.ref,
    taskId: "task-1",
    taskRef: "G1-1",
    ref: "G1-1",
    title: "範囲を再依頼した Task",
    detail: "ワークフロー v2 の保留 (repeated-scope-request)",
    at: goal.createdAt,
  } satisfies Problem;
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async (method, params) =>
    method === "problem.list" ? ([problem] as never) : request(method, params);
  const host = createHostPanel(channel);
  host.show("goals");
  host.connect();
  await settle();
  assert.ok(
    ["停止中", "あなたの番"].includes(
      elements.get("goal-content")!.querySelector(".goal-list-status")
        ?.textContent ?? "",
    ),
  );
  assert.equal(
    elements.get("goal-content")!.querySelector(".goal-list-note")?.textContent,
    "同じ範囲の依頼が続いたので止めました",
  );
});

test("Goal list refresh keeps an active Japanese search input mounted", async (t) => {
  const { findAction, elements } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  let offline = false;
  channel.request = async (method, params) => {
    if (method === "goal.list" && offline) throw new Error("read-failed");
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  const search = findAction("goal-search", goals)!;
  search.focus();
  search.dispatchEvent(new Event("compositionstart"));
  search.value = "あん";
  search.selectionStart = search.selectionEnd = 2;
  search.dispatchEvent(new Event("input"));
  goal.title = "案内と申請の手順";
  await host.refresh();
  offline = true;
  await host.refresh();
  assert.equal(findAction("goal-search", goals), search);
  assert.equal(document.activeElement, search);
  assert.equal(search.value, "あん");
  assert.equal(search.selectionStart, 2);
  search.value = "案内";
  search.dispatchEvent(new Event("compositionend"));
  search.dispatchEvent(new Event("input"));
  assert.match(
    goals.querySelector(".goal-list-rows")!.visibleText,
    /案内と申請の手順/,
  );
});

test("Goal list searches by ID, title and PR and exposes only detail navigation", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
    true,
  );
  const host = createHostPanel({
    socket: { readyState: 1 },
    request: async (method, params) => methods[method](params),
  } as WorkplaceChannel);
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  const search = findAction("goal-search", goals)!;
  const refs = () =>
    goals
      .querySelectorAll(".goal-list-row")
      .map(({ dataset }) => dataset.goalRef);
  assert.ok(
    goals
      .querySelectorAll(".goal-list-row")
      .every((row) => row.querySelector("button, a") === undefined),
  );
  for (const [query, matching] of [
    ["Ｇ２６", ["G26"]],
    ["月次レポート", ["G2"]],
    ["ＰＲ ＃１４", ["G13"]],
    ["PR 1", ["G7"]],
    ["該当なし", []],
  ] as const) {
    search.value = query;
    search.dispatchEvent(new Event("input"));
    assert.deepEqual(refs(), matching);
    assert.equal(
      findAction("goal-filter:all", goals)?.textContent,
      `全部 ${matching.length}`,
    );
  }
  assert.match(goals.visibleText, /該当する Goal はありません/);
  search.value = "";
  search.dispatchEvent(new Event("input"));
  assert.match(
    findAction("goal-G95", goals)!.visibleText,
    /実行中.*G95.*修理中/,
  );
  assert.match(findAction("goal-G21", goals)!.visibleText, /← G25/);
  assert.match(
    findAction("goal-G7", goals)!.visibleText,
    /完了.*マージ.*\d+\/\d+ · PR #1/,
  );
  assert.match(findAction("goal-G8", goals)!.visibleText, /完了.*コミットのみ/);
  click("goal-filter:done", goals);
  assert.ok(refs().includes("G23"));
  const cancelled = findAction("goal-G23", goals)!;
  assert.equal(
    cancelled.querySelector(".work-state")?.className,
    "work-state cancelled",
  );
  assert.equal(
    cancelled.querySelector(".goal-list-status")?.textContent,
    "取り消し",
  );
  assert.doesNotMatch(
    goals.visibleText,
    /最近の出来事|再試行|置き換えを頼む|もう一度送る/,
  );
  click("goal-G7", goals);
  await settle();
  assert.ok(goals.querySelector(".goal-detail"));
  assert.match(goals.visibleText, /完了.*PR #1/);
  assert.match(
    openWorkFold(goals, "goal-info:goal-G7").visibleText,
    /状態の内訳マージ/,
  );
});

test("Goal detail actions reuse the existing confirmation payloads and navigation", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const closed = methods["goal.get"]({ id: "G13" });
  const failing = methods["goal.get"]({ id: "G19" });
  const merged = methods["goal.get"]({ id: "G15" });
  const task = methods["task.get"]({ id: "G4-1" });
  const idle = methods["task.get"]({ id: "G21-1" });
  const requests: Array<[string, unknown]> = [];
  let busy = false;
  let discardError: string | undefined;
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ): Promise<Methods[M]["result"]> {
      requests.push([method, params]);
      if (
        busy &&
        method === "goal.get" &&
        (params as { id: string }).id === closed.id
      ) {
        const next = closed.nextAction;
        assert.ok(next && "discard" in next);
        return {
          ...closed,
          nextAction: { ...next, discard: false },
        } as Methods[M]["result"];
      }
      if (
        method === "goal.publish" &&
        (params as Methods["goal.publish"]["params"]).id === closed.id
      )
        return closed.publish as Methods[M]["result"];
      if (discardError && method === "goal.discard")
        throw new Error(discardError);
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  const calls = (method: string) =>
    requests.filter(([name]) => name === method).map(([, params]) => params);
  async function openGoal(id: string) {
    host.show("goals");
    await settle();
    click(id, goals);
    await settle();
  }
  for (const goal of [closed, failing]) {
    await openGoal(goal.id);
    click(`open:goal-failure:${goal.ref}`, goals);
    const key = `attention:publish:${goal.id}`;
    const { expectedHead } = goal.publishPreview!;
    const confirm = goalPublishConfirmation(goal.ref, expectedHead);
    const before = calls("goal.publish").length;
    click(key, goals);
    await settle();
    assert.equal(calls("goal.publish").length, before);
    assert.equal(hasPhraseInput(goals), false);
    const title = byName(goals, "PR タイトル");
    if (goal === failing) {
      assert.ok(title);
      title.value = "fix: 利用明細を更新";
    } else assert.equal(title, undefined);
    click(`${key}:confirm`, goals);
    await settle();
    assert.deepEqual(calls("goal.publish").at(-1), {
      id: goal.id,
      expectedHead,
      confirm,
      expectedPr: goal === closed ? { number: 14, state: "closed" } : null,
      ...(title && { operatorTitle: title.value }),
    });
  }

  await openGoal(closed.id);
  click(`open:goal-failure:${closed.ref}`, goals);
  const discard = `attention:publish-discard:${closed.id}`;
  busy = true;
  click(discard, goals);
  await settle();
  assert.match(goals.visibleText, /Goal は作業中のため、取り消せません/);
  assert.deepEqual(calls("goal.discard"), []);
  busy = false;
  await host.refresh();
  click(discard, goals);
  await settle();
  assert.deepEqual(calls("goal.discard"), []);
  assert.equal(
    findAction(`${discard}:confirm`, goals)?.textContent,
    "取り消す",
  );
  assert.ok(byName(goals, "G13 の 取り消す"));
  assert.ok(byName(goals, "G13 の 戻る"));
  click(`${discard}:cancel`, goals);
  await settle();
  assert.deepEqual(calls("goal.discard"), []);
  for (const [code, message] of [
    [
      "goal-pr-state-unavailable",
      /GitHub から PR の状態を読み取れないため、取り消せません/,
    ],
    [
      "host-check-blocked",
      /ホスト検査が実行中です。完了後にもう一度お試しください/,
    ],
  ] as const) {
    discardError = code;
    click(discard, goals);
    await settle();
    click(`${discard}:confirm`, goals);
    await settle();
    assert.match(goals.visibleText, message);
  }
  discardError = undefined;
  click(discard, goals);
  await settle();
  click(`${discard}:confirm`, goals);
  await settle();
  const discardParams = {
    id: closed.id,
    confirm: closed.ref,
    expectedHead: closed.head,
    expectedClosedPrNumber: 14,
  };
  assert.deepEqual(calls("goal.discard"), [
    discardParams,
    discardParams,
    discardParams,
  ]);
  assert.equal(findAction(discard, goals), undefined);

  await openGoal(merged.id);
  openWorkFold(goals, `goal-info:${merged.id}`);
  const merge = `complete-after-merge:${merged.id}`;
  const { confirm } = merged.mergeCompletion!;
  click(merge, goals);
  await settle();
  assert.deepEqual(calls("goal.completeAfterMerge"), []);
  assert.equal(
    findAction(`${merge}:confirm`, goals)?.textContent,
    "完了を確定",
  );
  assert.ok(byName(goals, "G15 の 完了を確定"));
  click(`${merge}:confirm`, goals);
  await settle();
  assert.deepEqual(calls("goal.completeAfterMerge"), [
    { id: merged.id, confirm },
  ]);

  await openGoal("goal-G4");
  assert.equal(findAction(`retry:${task.id}`, goals), undefined);

  await openGoal("goal-G3");
  assert.equal(findAction("plan:G3", goals), undefined);
  assert.deepEqual(calls("concierge.draft"), []);
  const previousReads = calls("task.get").length;
  await openGoal("goal-G21");
  click(`next-task:${idle.id}`, goals);
  await settle();
  assert.deepEqual(calls("task.get").slice(previousReads), [{ id: idle.id }]);
});

test("Workplace preview fixtures render refs, turns, and Goal detail disclosures", async (t) => {
  const { inbox, elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
    true,
  );
  methods["decision.humanHistory"] = () => ({
    previous: [],
    candidates: [
      {
        id: "sample-candidate",
        type: "spec-choice",
        answer: { kind: "Y" },
        count: 2,
      },
    ],
  });
  const getProposal = methods["proposal.get"];
  methods["proposal.get"] = (params) => {
    const proposal = getProposal(params);
    return proposal.id === "proposal-review-concern" &&
      proposal.kind === "integration"
      ? { ...proposal, hostChecksPassed: true }
      : proposal;
  };
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  const now = elements.get("activity-content")!;
  host.connect();
  await settle();
  const taskCardRefs = (root: TestElement) => {
    const card = findAction("detail:inbox-proposal-filter-task", root)!.closest(
      "li, article",
    )!;
    return card.querySelectorAll(".ref").map(({ textContent }) => textContent);
  };
  assert.deepEqual(taskCardRefs(inbox), ["G1"]);
  assert.match(
    inbox.visibleText,
    /領収書 CSV の出力形式.*A: 従来の列順.*B: 日付.*C: 出力時/,
  );
  assert.match(inbox.visibleText, /Planner に聞き返しています（質問中）/);
  assert.match(inbox.visibleText, /✦ Planner の答え.*今のテンプレート/);
  assert.match(inbox.visibleText, /金額が空欄の行の扱い.*行を読み飛ばす/);
  const goalRows = elements.get("home-goal-rows")!;
  const homeProblem = elements.get("home-problems")!;
  assert.match(
    elements.get("home-decisions-heading")!.visibleText,
    /あなたの判断（\d+ 件）/,
  );
  assert.match(
    elements.get("home-goals-heading")!.visibleText,
    /動いている Goal（\d+ 件）/,
  );
  assert.match(goalRows.visibleText, /G95.*修理中/);
  assert.ok(goalRows.querySelector(".home-goal-bar"));
  assert.equal(homeProblem.hidden, false);
  assert.match(homeProblem.visibleText, /問題（\d+ 件）/);
  click("home-problem-list", homeProblem);
  await settle();
  assert.equal(elements.get("problem-list")!.hidden, false);
  elements.get("screen-back")!.click();
  await settle();
  const humanOnly = "preview-human-only";
  assert.doesNotMatch(inbox.visibleText, /preview-human-only/);
  click(`detail:${humanOnly}`, inbox);
  assert.match(
    elements.get("home")!.querySelector(".decision-evidence-body")!.visibleText,
    /内部 IDpreview-human-only/,
  );
  elements.get("workplace-menu-activity")!.click();
  await settle();
  assert.ok(now.querySelector(".work-state.ai"));
  assert.match(now.visibleText, /前回から 48h.*ab の修理 1.*AI/);
  const past = () => now.querySelector(".now-history")!;
  assert.equal(past().open, false);
  assert.match(
    past().visibleText,
    /✓ Goal 完了 1⇡ マージ 1↻ 回復 1▶ 再開 1＋ Goal 1/,
  );
  click("now-last-visit", now);
  assert.equal(past().open, true);
  assert.equal(past().querySelectorAll(".now-history-row").length, 5);
  assert.match(past().visibleText, /G7/);
  await host.refresh(false);
  assert.equal(past().open, true);
  assert.match(now.visibleText, /計画中.*G25順番待ち/);
  assert.match(now.visibleText, /G1-8マージ結果の確認/);
  const cells = now.querySelectorAll(".now-task-cell");
  for (const [state, label] of [
    ["done", "完了"],
    ["running", "実行中"],
    ["stalled", "停止中"],
    ["failed", "停止中"],
    ["human", "あなたの番"],
    ["pending", "順番待ち"],
    ["cancelled", "取り消し"],
  ] as const) {
    const cell = cells.find((cell) =>
      cell.className.split(" ").includes(state),
    );
    assert.ok(cell, state);
    assert.ok(cell.getAttribute("aria-label")?.endsWith(` · ${label}`), state);
  }
  const repair = findAction("now-goal:goal-G95", now)!;
  assert.match(repair.visibleText, /G95-1✦修理中/);
  assert.equal(
    repair.querySelector(".now-task-cell")?.getAttribute("aria-label"),
    "G95-1 · 実行中",
  );
  assert.equal(
    repair.querySelector(".work-state")?.getAttribute("aria-label"),
    "実行中",
  );
  assert.doesNotMatch(now.visibleText, /止まり/);
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  const pace = elements.get("improvement-pace")!;
  assert.match(pace.visibleText, /素通り率 83%.*前週 65%/);
  assert.equal(
    pace
      .find((node) => node.getAttribute("class") === "now-sparkline")
      ?.querySelector("path")
      ?.getAttribute("d")
      ?.match(/M/g)?.length,
    2,
  );
  assert.equal(pace.querySelector(".now-human-wait")?.style.inlineSize, "25%");
  assert.match(pace.visibleText, /所要の中央値 24 分.*人待ち 6 分/);
  elements.get("workplace-menu-activity")!.click();
  await settle();
  if (!past().open) click("now-last-visit", now);
  const recovery = past()
    .querySelectorAll(".now-history-row")
    .find((item) =>
      item.dataset.focusKey?.startsWith("now-history:recoveries:"),
    )!;
  recovery.click();
  await settle();
  assert.equal(elements.get("goals")!.hidden, false);
  assert.match(
    elements.get("goal-content")!.visibleText,
    new RegExp(recovery.querySelector(".ref")!.textContent),
  );
  elements.get("workplace-menu-activity")!.click();
  await settle();
  click("now-goal:goal-G1", now);
  await settle();
  assert.equal(elements.get("goals")!.hidden, false);
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  assert.equal(
    findAction("goal-G11", goals)?.querySelector(".goal-list-status")
      ?.textContent,
    "あなたの番",
  );
  assert.equal(
    findAction("goal-G20", goals)?.querySelector(".goal-list-status")
      ?.textContent,
    "順番待ち",
  );
  assert.equal(findAction("inline:goal-G2", goals), undefined);
  click("goal-G1", goals);
  await settle();
  assert.equal(goals.querySelectorAll(".goal-decision-row").length, 6);
  const decisionsToggle = findAction("open:goal-decisions:goal-G1", goals)!;
  const integrationRow = findAction(
    "detail:inbox-proposal-import-integration",
    goals,
  )!.closest(".work-row")!;
  assert.equal(integrationRow.children[3]?.visibleText, "却下");
  assert.equal(integrationRow.children[4]?.visibleText, "統合");
  decisionsToggle.click();
  assert.equal(decisionsToggle.getAttribute("aria-expanded"), "false");
  assert.doesNotMatch(
    goals.visibleText,
    /インポートの列名を照合する1 ファイル.*却下統合/,
  );
  decisionsToggle.click();
  assert.equal(decisionsToggle.getAttribute("aria-expanded"), "true");
  assertUniqueGoalDecisions(
    goals,
    methods["goal.get"]({ id: "goal-G1" }),
    methods["inbox.list"]({}),
  );
  assert.deepEqual(taskCardRefs(goals), ["G1"]);
  const rows = goals.querySelectorAll(".goal-decision-row");
  assert.equal(new Set(rows.map(({ dataset }) => dataset.focusKey)).size, 6);
  for (const [id, label] of [
    ["out-of-scope", "範囲外"],
    ["loosen-policy", "委任拡大"],
    ["masked", "伏せ字あり"],
    ["withheld", "承認できません"],
  ]) {
    const row = findAction(`detail:inbox-proposal-${id}`, goals)!;
    const mark = row.closest(".goal-decision")!.querySelector(".caution")!;
    assert.equal(mark.visibleText, `▲ ${label}`);
    assert.equal(
      mark.querySelector(".status-glyph")?.getAttribute("aria-hidden"),
      "true",
    );
  }
  const registration = findAction("detail:inbox-proposal-filter-task", goals)!;
  const integration = findAction(
    "detail:inbox-proposal-import-integration",
    goals,
  )!;
  registration.dispatchEvent(new Event("click"));
  await settle();
  assert.equal(registration.getAttribute("aria-expanded"), "true");
  integration.dispatchEvent(new Event("click"));
  await settle();
  assert.equal(registration.getAttribute("aria-expanded"), "false");
  assert.equal(integration.getAttribute("aria-expanded"), "true");
  assert.match(
    integration.closest(".goal-decision")!.visibleText,
    /src\/receipts\/import.ts\+14 −4Reviewer: 指摘なし/,
  );
  const diffToggle = findAction("diff:proposal-import-integration", goals)!;
  const diff = integration
    .closest(".goal-decision")!
    .find(({ id }) => id === diffToggle.getAttribute("aria-controls"))!;
  assert.equal(diff.hidden, true);
  click("diff:proposal-import-integration", goals);
  assert.equal(diff.hidden, false);
  assert.match(
    integration.closest(".goal-decision")!.visibleText,
    /14 insertions/,
  );
  assert.ok(
    integration.closest(".goal-decision")!.querySelector(".diff-viewer"),
  );
  assert.ok(findAction("approve:inbox-proposal-import-integration", goals));
  click("detail:inbox-proposal-withheld", goals);
  await settle();
  assert.equal(integration.getAttribute("aria-expanded"), "false");
  const withheld = findAction("detail:inbox-proposal-withheld", goals)!.closest(
    ".goal-decision",
  )!;
  assert.match(withheld.visibleText, /CLI コマンドをコピー/);
  assert.ok(findAction("approve:inbox-proposal-withheld", withheld)?.hidden);
  openWorkFold(goals, "goal-info:goal-G1");
  for (const [key, expected] of [
    ["goal-delegation:goal-G1", /この Goal の任せ方/],
    ["goal-history:goal-G1", /履歴.*統合/],
    ["goal-base:goal-G1", /ベースを更新する/],
  ] as const) {
    click(key, goals);
    assert.match(goals.visibleText, expected);
  }
  assert.ok(
    goals
      .querySelectorAll(".goal-markdown")
      .some(
        (node) =>
          node.querySelector("h4")?.textContent === "確認すること" &&
          node.querySelector("li")?.textContent === "旧形式の CSV を読み込む",
      ),
  );
  assert.ok(
    goals
      .querySelectorAll(".goal-checklist")
      .some((node) => node.querySelector("code")?.textContent === "null"),
  );
  for (const [id, reason] of [
    ["goal-G4", /停止中.*G4-1/],
    ["goal-G9", /実行中.*Task/],
    ["goal-G6", /完了/],
    ["goal-G7", /マージ.*PR #1/],
  ] as const) {
    click("back-list", goals);
    await settle();
    click(id, goals);
    await settle();
    assert.match(goals.visibleText, reason);
  }
  click("back-list", goals);
  await settle();
  click("goal-G2", goals);
  await settle();
  const concern = "detail:inbox-proposal-review-concern";
  const concernRow = findAction(concern, goals)!.closest(".goal-decision")!;
  assert.equal(
    concernRow.querySelector(".caution")?.visibleText,
    "▲ Reviewer: 懸念あり",
  );
  click(concern, goals);
  await settle();
  const evidence = concernRow.querySelector(".decision-detail")!;
  assert.equal(
    evidence.querySelector(".caution")?.visibleText,
    "Reviewer: 懸念あり",
  );
  assert.match(evidence.visibleText, /VM 検証に合格ホスト検査に合格/);
  assert.match(
    evidence.querySelector("pre.model-content")!.textContent,
    /^AI の記述 /,
  );
  elements.get("workplace-more")!.click();
  elements.get("workplace-menu-settings")!.click();
  elements.get("settings-connection")!.dispatchEvent(new Event("click"));
  await settle();
  assert.match(
    elements.get("publish-settings")!.visibleText,
    /PR 公開.*有効.*origin.*main.*オフ.*local.json/,
  );
  elements.get("settings-workplace")!.dispatchEvent(new Event("click"));
  await settle();
  assert.equal(elements.get("workplace-settings")!.hidden, false);
  assert.equal(elements.get("connection-settings")!.hidden, true);
  const controls = elements.get("workplace-controls")!;
  assert.ok(findAction("environment:build", controls));
  const stop = elements.get("workplace-settings-stop")!;
  assert.ok(findAction("workplace:stop", stop));
  click("environment:build", controls);
  await settle();
  assert.ok(findAction("environment:build:confirm", controls));
  click("environment:build:cancel", controls);
  click("workplace:stop", stop);
  await settle();
  assert.ok(findAction("workplace:stop:confirm", stop));
  click("workplace:stop:cancel", stop);
});

function menuKey(target: EventTarget, key: string) {
  return target.dispatchEvent(
    Object.assign(new Event("keydown", { cancelable: true }), { key }),
  );
}

test("the Workplace menu includes the disabled stop item in keyboard navigation", (t) => {
  const { elements } = hostDocument(t);
  createHostPanel();
  const more = elements.get("workplace-more")!;
  const menu = elements.get("workplace-menu")!;
  const goals = elements.get("workplace-menu-goals")!;
  const improvements = elements.get("workplace-menu-improvements")!;
  const stopItem = elements.get("workplace-stop-open")!;

  assert.equal(menu.hidden, true);
  more.click();
  assert.equal(menu.hidden, false);
  assert.equal(more.getAttribute("aria-expanded"), "true");
  assert.equal(document.activeElement, goals);
  menuKey(menu, "ArrowDown");
  assert.equal(document.activeElement, improvements);
  menuKey(menu, "End");
  assert.equal(document.activeElement, stopItem);
  assert.equal(stopItem.getAttribute("aria-disabled"), "true");
  assert.equal(stopItem.disabled, false);
  assert.match(
    elements.get("workplace-stop-description")!.textContent,
    /接続されていません/,
  );
  stopItem.click();
  assert.equal(menu.hidden, false);
  menuKey(menu, "ArrowDown");
  assert.equal(document.activeElement, goals);
  menuKey(menu, "ArrowUp");
  assert.equal(document.activeElement, stopItem);
  assert.equal(menuKey(document, "Escape"), false);
  assert.equal(menu.hidden, true);
  assert.equal(more.getAttribute("aria-expanded"), "false");
  assert.equal(document.activeElement, more);

  menuKey(more, "ArrowUp");
  assert.equal(document.activeElement, stopItem);
  assert.equal(menuKey(menu, "Tab"), true);
  assert.equal(menu.hidden, true);
});

test("the Workplace menu leaves focus with the new target on focusout, outside clicks, and navigation", async (t) => {
  const { elements } = hostDocument(t);
  const host = createHostPanel();
  const more = elements.get("workplace-more")!;
  const menu = elements.get("workplace-menu")!;
  const goals = elements.get("workplace-menu-goals")!;
  const improvements = elements.get("workplace-menu-improvements")!;
  const input = new TestElement("input");
  more.click();
  const focusOut = (target: TestElement, relatedTarget: TestElement) => {
    relatedTarget.focus();
    target.dispatchEvent(
      Object.assign(new Event("focusout"), { relatedTarget }),
    );
  };
  focusOut(menu, more);
  assert.equal(menu.hidden, false);
  focusOut(more, goals);
  assert.equal(menu.hidden, false);
  focusOut(menu, input);
  assert.equal(menu.hidden, true);
  assert.equal(document.activeElement, input);

  more.click();
  for (const target of [goals, input]) {
    target.focus();
    const click = new Event("click");
    Object.defineProperty(click, "target", { value: target });
    document.dispatchEvent(click);
    assert.equal(menu.hidden, target !== goals);
  }
  assert.equal(document.activeElement, input);

  more.click();
  goals.click();
  assert.equal(elements.get("goals")!.hidden, false);
  assert.equal(menu.hidden, true);
  assert.equal(document.activeElement, elements.get("screen-back"));
  more.click();
  improvements.click();
  assert.equal(elements.get("improvements")!.hidden, false);
  more.click();
  host.show("activity");
  assert.equal(menu.hidden, true);
  assert.equal(document.activeElement, elements.get("screen-back"));
  await settle();
});

test("selecting all-stop in the Workplace menu opens the existing confirmation", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const calls: string[] = [];
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      calls.push(method);
      if (method === "workplace.stopPreview")
        return { runningTasks: 2, revision: "2" };
      return methods[method](params);
    },
  } as WorkplaceChannel);
  host.connect();
  await settle();
  const more = elements.get("workplace-more")!;
  const menu = elements.get("workplace-menu")!;
  const stopItem = elements.get("workplace-stop-open")!;
  const stop = elements.get("workplace-stop")!;

  more.click();
  menu.dispatchEvent(
    Object.assign(new Event("keydown", { cancelable: true }), {
      key: "ArrowUp",
    }),
  );
  assert.equal(document.activeElement, stopItem);
  stopItem.click();
  assert.equal(menu.hidden, true);
  assert.equal(more.getAttribute("aria-expanded"), "false");
  await settle();
  assert.match(stop.visibleText, /実行中の Task が 2 件あります/);
  assert.ok(findAction("workplace:stop:confirm", stop));
  assert.equal(
    document.activeElement,
    findAction("workplace:stop:cancel", stop),
  );
  assert.deepEqual(
    calls.filter((method) => method.startsWith("workplace.stop")),
    ["workplace.stopPreview"],
  );
  click("workplace:stop:cancel", stop);
  assert.equal(findAction("workplace:stop:confirm", stop), undefined);
  assert.equal(document.activeElement, more);
  await settle();
});

test("the Workplace menu preserves the settings confirmation and Escape dismisses each layer in order", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const conversation = Object.assign(elements.get("conversation")!, {
    ownerDocument: Object.assign(document, { defaultView: window }),
    hidden: true,
  });
  const fab = new TestElement("button");
  const close = new TestElement("button");
  conversation.append(close, elements.get("terminal")!);
  const html = (node: TestElement) => node as unknown as HTMLElement;
  const narrow = Object.assign(new EventTarget(), { matches: false });
  const concierge = createConciergeWindow(
    html(conversation),
    html(fab),
    html(close),
    html(new TestElement()),
    html(new TestElement()),
    narrow,
    () => {},
    () => close.focus(),
  );
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as WorkplaceChannel);
  host.connect();
  await settle();
  concierge.open();

  const more = elements.get("workplace-more")!;
  const menu = elements.get("workplace-menu")!;
  const settingsItem = elements.get("workplace-menu-settings")!;
  const settings = elements.get("settings")!;
  const workplace = elements.get("settings-workplace")!;
  const settingsStop = elements.get("workplace-settings-stop")!;
  more.click();
  settingsItem.click();
  assert.equal(elements.get("delegation")!.hidden, false);
  workplace.click();
  click("workplace:stop", settingsStop);
  await settle();
  const confirm = findAction("workplace:stop:confirm", settingsStop);
  assert.ok(confirm);

  more.click();
  assert.equal(findAction("workplace:stop:confirm", settingsStop), confirm);
  settingsItem.click();
  assert.equal(elements.get("workplace-settings")!.hidden, false);
  assert.equal(document.activeElement, workplace);
  assert.equal(findAction("workplace:stop:confirm", settingsStop), confirm);
  more.click();

  // The fixture dispatches separately to document and window.
  const escape = () => {
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key: "Escape",
    });
    document.dispatchEvent(event);
    if (!event.cancelBubble) window.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  };
  escape();
  assert.equal(menu.hidden, true);
  assert.equal(document.activeElement, more);
  assert.equal(findAction("workplace:stop:confirm", settingsStop), confirm);
  escape();
  assert.equal(findAction("workplace:stop:confirm", settingsStop), undefined);
  assert.equal(
    document.activeElement,
    findAction("workplace:stop", settingsStop),
  );
  assert.equal(settings.hidden, false);
  escape();
  assert.equal(settings.hidden, true);
  assert.equal(conversation.hidden, false);
  close.focus();
  escape();
  assert.equal(conversation.hidden, true);
  assert.equal(document.activeElement, fab);

  // A modal Concierge covers the confirmation without dismissing it.
  more.click();
  settingsItem.click();
  workplace.click();
  click("workplace:stop", settingsStop);
  await settle();
  const coveredConfirm = findAction("workplace:stop:confirm", settingsStop);
  assert.ok(coveredConfirm);
  narrow.matches = true;
  concierge.open();
  assert.equal(document.activeElement, close);
  escape();
  assert.equal(conversation.hidden, true);
  assert.equal(document.activeElement, fab);
  assert.equal(
    findAction("workplace:stop:confirm", settingsStop),
    coveredConfirm,
  );
  escape();
  assert.equal(findAction("workplace:stop:confirm", settingsStop), undefined);
  await settle();
});

test("the Workplace menu closes its own preview and disables all-stop during and after a stop request", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const response = Promise.withResolvers<Methods["workplace.stop"]["result"]>();
  const calls: string[] = [];
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (method.startsWith("workplace.stop")) calls.push(method);
      if (method === "workplace.stop") return response.promise;
      return methods[method](params);
    },
  } as WorkplaceChannel);
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  click("goal-G1", goals);
  await settle();
  const more = elements.get("workplace-more")!;
  const menu = elements.get("workplace-menu")!;
  const stop = elements.get("workplace-stop")!;
  const stopItem = elements.get("workplace-stop-open")!;
  const goalStop = (expected: RegExp) => {
    const { trigger, menu } = operationsMenu(goals, "Goal");
    const action = operationItem(menu, "Workplace を全停止");
    assert.equal(action.getAttribute("aria-disabled"), "true");
    assert.match(action.parent!.visibleText, expected);
    action.click();
    assert.equal(menu.hidden, false);
    menuKey(trigger.parent!, "Escape");
  };

  host.disconnect();
  goalStop(/ホストに接続されていません/);
  host.connect();
  await settle();
  more.click();
  stopItem.click();
  await settle();
  assert.ok(findAction("workplace:stop:confirm", stop));
  goalStop(/Workplace の停止を確認中/);
  more.click();
  assert.equal(menu.hidden, false);
  assert.equal(findAction("workplace:stop:confirm", stop), undefined);
  stopItem.click();
  await settle();
  const confirmation = findAction("workplace:stop:confirm", stop);
  click("workplace:stop:confirm", stop);
  more.click();
  assert.equal(menu.hidden, false);
  assert.equal(more.getAttribute("aria-expanded"), "true");
  more.click();
  menuKey(more, "ArrowUp");
  assert.equal(menu.hidden, false);
  assert.equal(document.activeElement, stopItem);
  assert.equal(stopItem.getAttribute("aria-disabled"), "true");
  assert.match(
    elements.get("workplace-stop-description")!.textContent,
    /停止を適用しています/,
  );
  stopItem.click();
  assert.equal(menu.hidden, false);
  assert.equal(findAction("workplace:stop:confirm", stop), confirmation);

  response.resolve({ stopping: true });
  await settle();
  assert.equal(findAction("workplace:stop:confirm", stop), undefined);
  assert.equal(menu.hidden, false);
  menuKey(menu, "End");
  assert.equal(document.activeElement, stopItem);
  assert.equal(stopItem.getAttribute("aria-disabled"), "true");
  assert.match(
    elements.get("workplace-stop-description")!.textContent,
    /終了しています/,
  );
  stopItem.click();
  assert.equal(menu.hidden, false);
  assert.deepEqual(calls, [
    "workplace.stopPreview",
    "workplace.stopPreview",
    "workplace.stop",
  ]);
  host.disconnect();
  host.connect(false);
  await settle();
  assert.equal(stopItem.getAttribute("aria-disabled"), "true");
  goalStop(/Workplace を終了しています/);
  const settingsStop = findAction(
    "workplace:stop",
    elements.get("workplace-settings-stop")!,
  )!;
  assert.equal(settingsStop.disabled, true);
  host.sessionEnded();
  goalStop(/Workplace は終了しました/);
  assert.equal(settingsStop.disabled, true);
  await settle();
});

test("a successful device reconnect enables all-stop for the new Workplace", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as WorkplaceChannel);
  host.connect(true);
  elements.get("workplace-menu-goals")!.click();
  await settle();
  const goals = elements.get("goal-content")!;
  click("goal-G1", goals);
  await settle();
  const stopItem = elements.get("workplace-stop-open")!;
  elements.get("workplace-more")!.click();
  stopItem.click();
  await settle();
  click("workplace:stop:confirm", elements.get("workplace-stop")!);
  await settle();
  assert.equal(stopItem.getAttribute("aria-disabled"), "true");

  host.disconnect();
  assert.equal(stopItem.getAttribute("aria-disabled"), "true");
  host.connect(true);
  await settle();
  assert.equal(stopItem.getAttribute("aria-disabled"), null);
  assert.match(
    elements.get("workplace-stop-description")!.textContent,
    /実行中の Task と Concierge を停止します/,
  );
  assert.equal(
    findAction("workplace:stop", elements.get("workplace-settings-stop")!)!
      .disabled,
    false,
  );
  const { menu } = operationsMenu(goals, "Goal");
  assert.equal(
    operationItem(menu, "Workplace を全停止").getAttribute("aria-disabled"),
    null,
  );
});

test("changing screens discards stop and build previews", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const calls: Array<[string, unknown]> = [];
  let runningTasks = 1;
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      calls.push([method, params]);
      if (method === "workplace.stopPreview")
        return { runningTasks, revision: String(runningTasks) };
      if (method === "workplace.stop") return { stopping: true };
      return methods[method](params);
    },
  } as WorkplaceChannel);
  const controls = elements.get("workplace-controls")!;
  const stop = elements.get("workplace-settings-stop")!;
  const notice = elements.get("inbox-notice")!;
  const openWorkplace = () =>
    elements.get("settings-workplace")!.dispatchEvent(new Event("click"));
  host.connect();
  await settle();
  notice.textContent = "前の画面のお知らせ";
  openWorkplace();
  assert.equal(notice.textContent, "");
  await settle();

  for (const [root, action, leave] of [
    [
      stop,
      "workplace:stop",
      () => elements.get("settings-display")!.dispatchEvent(new Event("click")),
    ],
    [controls, "environment:build", () => host.closeSettings()],
    [
      stop,
      "workplace:stop",
      () =>
        elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click")),
    ],
  ] as const) {
    click(action, root);
    await settle();
    assert.ok(findAction(`${action}:confirm`, root));
    leave();
    assert.equal(root.querySelector("[data-operator-confirming]"), undefined);
    openWorkplace();
    await settle();
    assert.equal(findAction(`${action}:confirm`, root), undefined);
    assert.ok(findAction(action, root));
  }
  assert.equal(
    calls.some(
      ([method]) =>
        method === "workplace.stop" || method === "environment.build",
    ),
    false,
  );

  runningTasks = 2;
  click("workplace:stop", stop);
  await settle();
  assert.match(stop.visibleText, /実行中の Task が 2 件あります/);
  click("workplace:stop:confirm", stop);
  await settle();
  assert.deepEqual(
    calls.filter(([method]) => method === "workplace.stop"),
    [["workplace.stop", { confirm: "Workplace を終える", revision: "2" }]],
  );
});

test("confirmed stop and build failures remain visible across navigation", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  let pending: PromiseWithResolvers<never> | undefined;
  let preview: PromiseWithResolvers<never> | undefined;
  let building = false;
  let statusReads = 0;
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (method === "workplace.stopPreview") {
        if (preview) return preview.promise;
        return { runningTasks: 0, revision: "1" };
      }
      if (method === "environment.status") statusReads++;
      if (method === "environment.status" && building)
        return {
          ...methods[method](params),
          build: { state: "running", key: "a".repeat(64) },
        } as Methods[M]["result"];
      if (method === "workplace.stop" || method === "environment.build") {
        pending = Promise.withResolvers<never>();
        return pending.promise;
      }
      return methods[method](params);
    },
  } as WorkplaceChannel);
  const controls = elements.get("workplace-controls")!;
  const stop = elements.get("workplace-stop")!;
  const settingsStop = elements.get("workplace-settings-stop")!;
  const notice = elements.get("inbox-notice")!;
  const openWorkplace = async () => {
    elements.get("settings-workplace")!.dispatchEvent(new Event("click"));
    await settle();
  };
  const submit = async (action: string) => {
    const root = action === "workplace:stop" ? stop : controls;
    if (root === stop) {
      elements.get("workplace-more")!.click();
      elements.get("workplace-stop-open")!.click();
    } else click(action, root);
    await settle();
    click(`${action}:confirm`, root);
    await settle();
  };
  const stopFailure = /終了を記録できませんでした。.*Ctrl-C/;
  const buildFailure = /別の環境の準備が進行中です/;
  host.connect();
  await settle();

  await submit("workplace:stop");
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  pending!.reject(new Error("write-failed"));
  await settle();
  assert.match(stop.visibleText, stopFailure);
  assert.equal(host.closeStop(), true);
  assert.doesNotMatch(stop.visibleText, stopFailure);
  await openWorkplace();

  // Closing Settings: the Goal list notice shows the failure until the
  // Workplace section has shown it.
  await submit("environment:build");
  host.closeSettings();
  await settle();
  pending!.reject(new Error("environment-build-running"));
  await settle();
  await settle();
  assert.match(notice.textContent, buildFailure);
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  assert.match(notice.textContent, buildFailure);
  await openWorkplace();
  assert.match(controls.visibleText, buildFailure);
  assert.doesNotMatch(stop.visibleText, stopFailure);
  host.closeSettings();
  await settle();
  assert.equal(notice.textContent, "");

  // Staying in the section: only the action's own status shows it.
  await openWorkplace();
  await submit("environment:build");
  pending!.reject(new Error("environment-build-running"));
  await settle();
  await settle();
  assert.match(controls.visibleText, buildFailure);
  assert.equal(notice.textContent, "");
  host.closeSettings();
  await settle();
  assert.equal(notice.textContent, "");

  // Staying while the environment changes: the rebuilt section still shows it.
  await openWorkplace();
  await submit("environment:build");
  building = true;
  pending!.reject(new Error("environment-build-running"));
  await settle();
  await settle();
  assert.match(controls.visibleText, /環境を準備中/);
  assert.match(controls.visibleText, buildFailure);
  assert.equal(notice.textContent, "");

  // A preview that fails after leaving was never confirmed: nothing is shown.
  host.closeSettings();
  await settle();
  await openWorkplace();
  preview = Promise.withResolvers<never>();
  click("workplace:stop", settingsStop);
  host.closeSettings();
  await settle();
  preview.reject(new Error("read-failed"));
  await settle();
  assert.equal(notice.textContent, "");
  await openWorkplace();
  assert.doesNotMatch(settingsStop.visibleText, stopFailure);

  // A preview that fails while shown does not claim a stop was attempted.
  preview = Promise.withResolvers<never>();
  click("workplace:stop", settingsStop);
  await settle();
  preview.reject(new Error("read-failed"));
  await settle();
  assert.doesNotMatch(settingsStop.visibleText, stopFailure);

  // A hidden preview failure still refreshes the current screen.
  preview = Promise.withResolvers<never>();
  click("workplace:stop", settingsStop);
  settingsStop.hidden = true;
  const beforeFailure = statusReads;
  preview.reject(new Error("read-failed"));
  await settle();
  assert.ok(statusReads > beforeFailure);
  assert.equal(notice.textContent, "");
});

test("Task detail shows Verification verdicts and keeps earlier output collapsed", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "G1-1" });
  const tail = "<img src=x onerror=alert(1)> fictional timeout output";
  task.verificationRounds = [
    {
      round: 4,
      verdict: "pass",
      totalDurationMs: 2000,
      candidate: "aaaaaabbbbbb",
    },
    {
      round: 3,
      verdict: "concern",
      timedOut: true,
      totalDurationMs: 120_000,
      cleanupFailedSandboxId: "sandbox-fixture",
      note: tail,
    },
    { round: 2, verdict: "revise", note: "second failure" },
    {
      round: 1,
      verdict: "concern",
      failure: "infrastructure",
      runtimeCode: "invalid-input",
    },
    {
      round: 5,
      verdict: "concern",
      failure: "no-result",
      runtimeCode: "output-limit",
    },
    { round: 6, verdict: "concern", failure: "infrastructure" },
  ];
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  click(task.goalId, goals);
  await settle();
  click(task.id, goals);
  await settle();

  const detail = goals.find(
    (node) =>
      node.tag === "details" &&
      node.querySelector(":scope > summary")?.textContent === "検証結果",
  );
  assert.ok(detail);
  detail.open = true;
  const rounds = detail.querySelector("ol")!.children;
  assert.equal(rounds.length, 6);
  assert.match(
    rounds[0]!.visibleText,
    /検証 4 回目✓通過（最新）所要（全体） 2 秒aaaaaabbbbbb/,
  );
  assert.match(
    rounds[1]!.visibleText,
    /検証 3 回目✕懸念あり✕時間切れ所要（全体） 2 分/,
  );
  assert.match(
    rounds[1]!.visibleText,
    /検証サンドボックスの削除に失敗しました。 sandbox-fixture/,
  );
  assert.match(rounds[2]!.visibleText, /検証 2 回目▲要修正/);
  assert.match(
    rounds[3]!.visibleText,
    /検証用の VM を起動できませんでした（invalid-input）。テストの結果ではありません。/,
  );
  assert.match(
    rounds[4]!.visibleText,
    /検証は結果を返しませんでした（output-limit）。/,
  );
  assert.match(
    rounds[5]!.visibleText,
    /検証環境の失敗。テストの結果ではありません。/,
  );
  const output = rounds[1]!.querySelector("details")!;
  assert.equal(output.open, false);
  assert.equal(output.visibleText, "検証の出力");
  output.open = true;
  assert.equal(output.querySelector("pre")?.visibleText, tail);
  assert.equal(output.querySelector("img"), undefined);
});

test("Task detail and Problems show a collapsed text-only actor failure", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "G1-1" });
  const tail = "<img src=x onerror=alert(1)> API error 529";
  const label = "Reviewer の実行に失敗（混雑）";
  const actorFailure = { class: "overloaded", label, tail } as const;
  task.failure = { code: "actor-failed", stage: "review", actorFailure };
  methods["problem.list"] = () => [
    {
      ...failure,
      goalId: task.goalId,
      goalRef: task.goalRef,
      taskId: task.id,
      taskRef: task.ref,
      ref: task.ref,
      kind: "task-failed",
      code: "actor-failed",
      actorFailure,
    },
  ];
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  click(task.goalId, goals);
  await settle();
  click(task.id, goals);
  await settle();

  function assertDiagnostic(container: TestElement) {
    assert.ok(container.visibleText.includes(label));
    const disclosure = container.find(
      (element) =>
        element.tag === "details" &&
        element.querySelector("summary")?.textContent === "実行エラーの出力",
    );
    assert.ok(disclosure);
    assert.equal(disclosure.open, false);
    assert.ok(!container.visibleText.includes(tail));
    disclosure.open = true;
    assert.equal(disclosure.querySelector("pre")?.visibleText, tail);
    assert.equal(disclosure.querySelector("img"), undefined);
  }

  assertDiagnostic(goals.querySelector(".banner-danger")!);
  elements.get("problem-list-open")!.click();
  await settle();
  assertDiagnostic(elements.get("problem-content")!);
});

test("Task detail renders the Executor reason and a collapsed text-only report", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "G1-1" });
  const report = "<img src=x onerror=alert(1)> final report";
  task.failure = { code: "candidate-failed", stage: "running" };
  task.executorFailure = { reason: "no-changes", report };
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  click(task.goalId, goals);
  await settle();
  click(task.id, goals);
  await settle();

  const failure = goals.querySelector(".banner-danger")!;
  assert.match(failure.visibleText, /変更なし/);
  const output = failure.querySelector("details")!;
  assert.equal(output.open, false);
  assert.equal(output.visibleText, "AI の実行報告");
  output.open = true;
  assert.equal(output.querySelector("pre")?.visibleText, report);
  assert.equal(output.querySelector("img"), undefined);
});

for (const status of ["tampered", "interrupted", "host-fault"] as const)
  test(`Workplace Task detail requires confirmation to clear a ${status} host check`, async (t) => {
    const { elements, click, findAction } = hostDocument(t);
    const methods = createPreviewMethods(
      () => {},
      () => {},
    );
    const goal = methods["goal.get"]({ id: "G1" });
    const task = methods["task.get"]({ id: goal.tasks[0]!.id });
    const job = {
      status,
      name: "fixture-check",
      proposalId: "check-a",
      taskId: task.id,
      msbHome: null,
      ...(status === "host-fault" &&
        ({
          fault: "cleanup",
          signal: "SIGABRT",
        } as const)),
    } as const;
    task.hostCheckJob = job;
    const tail = "[REDACTED] <img src=x onerror=alert(1)>";
    if (status === "host-fault")
      task.hostChecks = [
        {
          name: job.name,
          exitStatus: null,
          signal: "SIGABRT",
          durationMs: 20,
          timedOut: false,
          stdoutDigest: "a".repeat(64),
          stderrDigest: "b".repeat(64),
          cleanupFailed: true,
          tampered: false,
          tail,
        },
      ];
    const requests: Methods["hostCheck.clearInterrupted"]["params"][] = [];
    methods["hostCheck.clearInterrupted"] = (params) => {
      requests.push(params);
      delete task.hostCheckJob;
      return { id: params.id };
    };
    const host = createHostPanel({
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel);
    const goals = elements.get("goal-content")!;
    host.connect();
    elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
    await settle();
    click(goal.id, goals);
    await settle();
    click(task.id, goals);
    await settle();
    click("primary:clear-host-check", goals);
    assert.equal(document.activeElement, findAction("clear-host-check", goals));
    assert.match(
      goals.visibleText,
      status === "tampered"
        ? /ホスト検査後に改変を検出/
        : status === "interrupted"
          ? /ホスト検査が中断.*doctor で検査の MSB_HOME を確認/
          : /ホスト検査でホスト側のエラーが発生/,
    );
    if (status === "host-fault") {
      assert.match(
        goals.querySelector(".banner-danger")?.visibleText ?? "",
        /cleanup.*SIGABRT/,
      );
      openWorkFold(goals, `task-record:${task.id}`);
      const results = goals.find(
        (node) =>
          node.tag === "section" &&
          node.visibleText.includes("ホストで実行する検査"),
      );
      assert.ok(results);
      assert.match(results.visibleText, /失敗fixture-check.*SIGABRT.*cleanup/);
      const result = results.querySelector("details")!;
      assert.equal(result.open, false);
      result.open = true;
      assert.equal(result.querySelector("pre")?.visibleText, tail);
      assert.equal(result.querySelector("img"), undefined);
    }
    assert.match(goals.visibleText, /fixture-check/);
    click("clear-host-check", goals);
    await settle();
    assert.deepEqual(requests, []);
    assert.equal(hasPhraseInput(goals), false);
    click("clear-host-check:confirm", goals);
    await settle();
    assert.deepEqual(requests, [
      { id: "check-a", confirm: "clear-interrupted-host-check check-a" },
    ]);
    assert.equal(findAction("clear-host-check", goals), undefined);
  });

test("host-check decisions require a single-item read and both acknowledgements", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { elements, inbox, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const proposal = methods["proposal.get"]({ id: "proposal-host-check-1" });
  assert.equal(proposal.kind, "host-check");
  const card = "inbox-proposal-host-check-1";
  const requests: Methods["proposal.answer"]["params"][] = [];
  const originalAnswer = methods["proposal.answer"];
  methods["proposal.answer"] = (params) => {
    requests.push(params);
    return originalAnswer(params);
  };
  const host = createHostPanel({
    socket: { readyState: 1 },
    allowHostChecks: true,
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();
  assert.equal(findAction(`approve:${card}`, inbox), undefined);
  assert.equal(findAction(`choose:${card}`, inbox), undefined);
  assert.equal(findAction(`detail:${card}`, inbox)?.textContent, "▸ 詳しく");
  assert.ok(findAction(`reject:${card}`, inbox));
  click(`detail:${card}`, inbox);
  await settle();
  const detail = elements.get("home")!.querySelector(".decision-evidence")!;
  assert.equal(detail.hidden, false);
  assert.match(detail.visibleText, /この承認だけが歯止めです/);
  assert.match(
    detail.visibleText,
    /あなたのネットワーク、ファイル、キーチェーン/,
  );
  assert.match(detail.visibleText, /最低限.*一覧にない項目/);
  assert.match(detail.visibleText, /保護対象のパス.*人の確認が必要なパス/);
  assert.match(
    detail.visibleText,
    /条件に一致したパス.*src\/receipts\/import\.ts/,
  );
  assert.match(
    detail.visibleText,
    /runtime.*\/opt\/homebrew\/bin\/bun.*test:runtime/s,
  );
  assert.match(
    detail.visibleText,
    /環境変数名.*MSB_HOME.*RUNNER_KEY.*papertrail-runner-key.*VM の数1/s,
  );
  assert.doesNotMatch(detail.textContent, /\/private\/tmp\/preview-msb/);
  assert.ok(detail.visibleText.includes(proposal.approvalDigest.slice(0, 12)));
  const copied: string[] = [];
  const previousClipboard = Object.getOwnPropertyDescriptor(
    navigator,
    "clipboard",
  );
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      async writeText(value: string) {
        copied.push(value);
      },
    },
  });
  t.after(() => {
    if (previousClipboard)
      Object.defineProperty(navigator, "clipboard", previousClipboard);
    else Reflect.deleteProperty(navigator, "clipboard");
  });
  click(`host-check:copy:${proposal.id}`, detail);
  await settle();
  assert.deepEqual(copied, [proposal.approvalDigest]);
  assert.doesNotMatch(
    detail.visibleText,
    /この承認は、同じ Task の同じ試行かつ同じベースで/,
  );
  const viewer = detail.querySelector(".diff-viewer")!;
  assert.equal(viewer.open, false);
  assert.match(viewer.visibleText, /ファイルと差分/);
  viewer.open = true;
  viewer.dispatchEvent(new Event("toggle"));
  await settle();
  const sourceFile = viewer.querySelector(".diff-viewer-file")!;
  assert.match(sourceFile.visibleText, /src\/receipts\/import.ts/);
  sourceFile.click();
  await settle();
  assert.match(viewer.visibleText, /export const trim = true;/);
  const approve = findAction(`host-check:approve:${proposal.id}`, inbox)!;
  const combined = findAction(`host-check:integrate:${proposal.id}`, inbox)!;
  const exposure = findAction(`host-check:exposure:${proposal.id}`, inbox)!;
  const paths = findAction(`host-check:paths:${proposal.id}`, inbox)!;
  paths.checked = true;
  paths.dispatchEvent(new Event("change"));
  assert.equal(approve.disabled, true);
  approve.dispatchEvent(new Event("click"));
  assert.deepEqual(requests, []);
  paths.checked = false;
  exposure.checked = true;
  exposure.dispatchEvent(new Event("change"));
  assert.equal(approve.disabled, true);
  paths.checked = true;
  paths.dispatchEvent(new Event("change"));
  assert.equal(combined.disabled, true);
  combined.dispatchEvent(new Event("click"));
  assert.deepEqual(requests, []);
  click(`host-check:approve:${proposal.id}`, inbox);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(requests, [
    {
      id: proposal.id,
      decision: "approve",
      digest: proposal.digest,
      approvalDigest: proposal.approvalDigest,
      acknowledgeExposure: true,
    },
  ]);
  assert.equal(detail.hidden, true);
  assert.match(
    openWorkFold(inbox, "answered-decisions").visibleText,
    /回答済み.*検査を承認.*ホストで検査を実行/,
  );
});

test("decision card examples use the common fields and expose human-only instructions", async (t) => {
  const { elements, inbox, click, findAction } = hostDocument(t);
  const rows = decisionCardFixtures("2026-12-10T00:00:00Z");
  assert.equal(validTaskChanges("inbox.list", rows), true);
  assert.equal(
    validTaskChanges("inbox.list", [
      {
        ...rows[0],
        decisionCard: {
          kind: "technical-limit",
          stops: "Task",
          reason: "制限",
          options: [],
        },
      },
    ]),
    false,
  );
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return rows as Methods[M]["result"];
    return request(method, params);
  };
  createHostPanel(channel).connect();
  await settle();
  for (const { id } of rows) {
    const card = findAction(`card:${id}`, inbox)!;
    assert.match(
      card.querySelector(".decision-heading")!.visibleText,
      /待ち.*最新/,
    );
    assert.match(
      card.querySelector(".decision-fields")!.visibleText,
      /^止まる.*理由/,
    );
    assert.ok(card.querySelector(".decision-links"));
    assert.equal(card.lastElementChild?.visibleText, "▸ 詳しく");
    assert.equal(findAction(`example-answer:${id}:send`, card)?.disabled, true);
  }
  assert.match(
    inbox.visibleText,
    /技術上の制限.*✦ A 外部の検査.*検査 \+1.*保証 −1.*Task 保留/,
  );
  assert.match(
    inbox.visibleText,
    /上限 · AI の案を承認.*Task 12 件.*次の Goal を作る.*上限を上げる.*ここで止める/,
  );
  assert.match(
    inbox.visibleText,
    /あなたにしかできない.*何を.*モデルのログインを更新する.*済んだ.*手順を開く/,
  );
  click("instructions:preview-human-only", inbox);
  const details = elements.get("home")!.querySelector(".decision-evidence")!;
  assert.match(details.visibleText, /モデル提供元のログイン画面を開き/);
});

test("host-check history only counts accepted approvals of the same check definition", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { inbox, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const source = methods["inbox.list"]({}).find(
    ({ kind }) => kind === "host-check",
  )!;
  assert.ok("answer" in source);
  const proposal = methods["proposal.get"]({ id: source.answer.id });
  assert.equal(proposal.kind, "host-check");
  const row = (id: string, count?: number) => ({
    ...source,
    id: `inbox-${id}`,
    subject: { ...source.subject, proposalId: id },
    answer: { ...source.answer, id },
    ...(count && { hostCheckApprovalCount: count }),
  });
  let rows = [row("first", 2), row("same"), row("changed")];
  methods["inbox.list"] = () => rows;
  methods["proposal.get"] = ({ id }) => ({
    ...proposal,
    id,
    checks:
      id === "changed"
        ? proposal.checks.map((check) => ({
            ...check,
            declarationDigest: "b".repeat(64),
          }))
        : proposal.checks,
  });
  methods["proposal.answer"] = ({ id }) => {
    rows = rows.filter(({ answer }) => answer.id !== id);
    return { id, ok: true };
  };
  createHostPanel({
    socket: { readyState: 1 },
    allowHostChecks: true,
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel).connect();
  await settle();
  const card = (id: string) => findAction(`card:inbox-${id}`, inbox)!;
  assert.match(
    card("first").visibleText,
    /前回同じ承認 2 回目 · ルールにすれば次から来ない/,
  );
  assert.doesNotMatch(card("same").visibleText, /同じ承認/);
  for (const field of ["exposure", "paths"]) {
    const checkbox = findAction(`host-check:${field}:first`, inbox)!;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change"));
  }
  click("host-check:approve:first", inbox);
  assert.doesNotMatch(card("same").visibleText, /同じ承認/);
  t.mock.timers.tick(10_000);
  await settle();
  assert.match(card("same").visibleText, /前回同じ承認 3 回目/);
  assert.doesNotMatch(card("changed").visibleText, /同じ承認/);
});

test("host-check cards scope focus keys to each proposal", async (t) => {
  const { elements, inbox, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const source = methods["inbox.list"]({}).find(
    ({ kind }) => kind === "host-check",
  )!;
  assert.ok("answer" in source);
  const firstId = source.answer.id;
  const secondId = "another-host-check";
  const second = {
    ...source,
    id: `inbox-${secondId}`,
    subject: { ...source.subject, proposalId: secondId },
    answer: { ...source.answer, id: secondId },
  } satisfies PanelInboxItem;
  const proposal = methods["proposal.get"]({ id: firstId });
  assert.equal(proposal.kind, "host-check");
  let rows = [source, second];
  methods["inbox.list"] = () => rows;
  methods["proposal.get"] = ({ id }) => ({ ...proposal, id });
  const host = createHostPanel({
    socket: { readyState: 1 },
    allowHostChecks: true,
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();

  const cards = inbox.querySelectorAll(".decision-card");
  assert.equal(cards.length, 2);
  for (const [index, id] of [firstId, secondId].entries()) {
    const card = cards[index]!;
    for (const key of ["exposure", "paths", "approve", "integrate"])
      assert.ok(findAction(`host-check:${key}:${id}`, card), key);
    click(`detail:${rows[index]!.id}`, card);
    const detail = elements.get("home")!.querySelector(".decision-evidence")!;
    assert.ok(findAction(`host-check:copy:${id}`, detail));
    click("close-decision-evidence", detail);
  }
  const keys = inbox
    .querySelectorAll("[data-focus-key]")
    .map(({ dataset }) => dataset.focusKey)
    .filter((key) => key?.startsWith("host-check:"));
  assert.equal(keys.length, new Set(keys).size);

  const selected = findAction(`host-check:exposure:${secondId}`, inbox)!;
  selected.focus();
  const replace = inbox.replaceChildren.bind(inbox);
  inbox.replaceChildren = (...nodes) => {
    replace(...nodes);
    Object.assign(document, { activeElement: null });
  };
  rows = [{ ...source, at: "2026-12-11T00:00:00Z" }, second];
  await host.refresh();
  assert.equal(document.activeElement, selected);
});

test("Goal detail opens its host-check proposal and explains when approval is disabled", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const goal = methods["goal.get"]({ id: "G25" });
  const next = goal.nextAction;
  assert.ok(next?.kind === "host-check");
  const proposal = methods["proposal.get"]({ id: next.proposal.id });
  assert.ok(proposal.kind === "host-check" && proposal.title);
  assert.notEqual(proposal.title, goal.title);
  const requests: Array<[string, unknown]> = [];
  const session = sessionHistory(() => session.back(host));
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      allowHostChecks: false,
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        requests.push([method, params]);
        if (method === "inbox.list")
          return methods["inbox.list"]({}).filter(
            (item) => item.kind !== "host-check",
          ) as Methods[M]["result"];
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
  );
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  const action = `next-host-check:${goal.id}`;
  assert.equal(findAction(action, goals), undefined);
  click(goal.id, goals);
  await settle();
  const attention = goals.find(({ className }) =>
    className.includes("goal-main"),
  )!;
  click(action, attention);
  await settle();
  const detail = elements.get("host-check-detail")!;
  assert.ok(detail.visibleText.includes(proposal.title));
  click("host-check:back", detail);
  await settle();
  assert.equal(findAction("back-list", goals)?.textContent, "← すべての Goal");
  assert.equal(session.paths[session.index], "/goals/G25");
  assert.equal(session.paths.length, 4);
  click(action, goals);
  await settle();
  assert.ok(detail.visibleText.includes(proposal.title));
  assert.ok(!detail.visibleText.includes(goal.title));
  assert.deepEqual(
    requests.filter(([name]) => name === "proposal.get").at(-1),
    ["proposal.get", { id: next.proposal.id }],
  );
  assert.match(
    detail.visibleText,
    /承認を受け付けない設定.*--dev-bridge-host-checks/,
  );
  for (const key of ["exposure", "paths", "approve", "integrate"])
    assert.equal(
      findAction(`host-check:${key}:${next.proposal.id}`, detail)?.disabled,
      true,
      key,
    );
  click(`host-check:reject:${next.proposal.id}`, detail);
  await settle();
  assert.deepEqual(
    requests.filter(([name]) => name === "proposal.answer"),
    [["proposal.answer", { ...next.proposal, decision: "reject" }]],
  );
  assert.equal(goals.hidden, false);
  assert.equal(findAction("back-list", goals)?.textContent, "← すべての Goal");
  click("back-list", goals);
  await settle();
  assert.equal(goals.querySelector("h2")?.textContent, "すべての Goal");
  assert.equal(session.paths[session.index], "/goals");
  assert.equal(session.paths.length, 4);
});

test("Task detail opens the host-check decision and sends protected paths for combined approval", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const proposal = methods["proposal.get"]({ id: "proposal-host-check-2" });
  assert.equal(proposal.kind, "host-check");
  const check = proposal.checks[0]!;
  const carryOver = {
    pathsDigest: "c".repeat(64),
    executableSha256: "e".repeat(64),
    executablePath: "/fixture/check",
    environmentArchiveDigest: null,
    protectedPathsDigest: "f".repeat(64),
    since: {
      proposalId: "earlier-host-check",
      changedPaths: ["elsewhere/trigger.ts"],
      declarationChanged: true,
      executableChanged: false,
      keychainChanged: true,
      environmentChanged: true,
      protectedPathsChanged: false,
      truncated: true as const,
    },
  };
  const withEvidence = {
    ...proposal,
    checks: [{ ...check, carryOver }, ...proposal.checks.slice(1)],
  };
  assert.ok(isProposal(withEvidence));
  assert.equal(
    isProposal({
      ...withEvidence,
      checks: [
        {
          ...check,
          carryOver: {
            ...carryOver,
            since: { ...carryOver.since, changedPaths: ["../escape"] },
          },
        },
      ],
    }),
    false,
  );
  const originalProposal = methods["proposal.get"];
  methods["proposal.get"] = (params) =>
    params.id === proposal.id ? withEvidence : originalProposal(params);
  const originalTask = methods["task.get"];
  methods["task.get"] = (params) => ({
    ...originalTask(params),
    hostCheckCarryOvers: [
      {
        proposalId: "carried-gate",
        sourceProposalId: "source-gate",
        sourceApprovalId: "source-approval",
        approvedAt: "2026-12-01T08:00:00.000Z",
        approver: { kind: "human", channel: "operator-ui" },
        changedPaths: ["outside/triggers.ts"],
        truncated: true,
      },
    ],
  });
  const requests: Methods["proposal.answer"]["params"][] = [];
  const originalAnswer = methods["proposal.answer"];
  methods["proposal.answer"] = (params) => {
    requests.push(params);
    return originalAnswer(params);
  };
  const host = createHostPanel({
    socket: { readyState: 1 },
    allowHostChecks: true,
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  const goals = elements.get("goal-content")!;
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  click("goal-G25", goals);
  await settle();
  click("task-G25-2", goals);
  await settle();
  openWorkFold(goals, "task-record:task-G25-2");
  const carryOverCard = goals.find(
    (node) =>
      node.tag === "details" &&
      node.firstElementChild?.textContent ===
        "前回のホスト検査の承認を引き継ぎました",
  );
  assert.ok(carryOverCard);
  carryOverCard.open = true;
  assert.match(goals.visibleText, /前回の承認からの変更ファイル/);
  assert.match(goals.visibleText, /outside\/triggers\.ts/);
  assert.match(goals.visibleText, /ほか省略/);
  click("primary:task-decision", goals);
  await settle();
  const detail = elements.get("host-check-detail")!;
  assert.match(detail.visibleText, /前回の承認から変わった入力/);
  assert.match(detail.visibleText, /elsewhere\/trigger\.ts/);
  assert.match(detail.visibleText, /ほか省略/);
  assert.match(detail.visibleText, /検査の宣言変更あり/);
  assert.match(detail.visibleText, /argv\[0\] の実パス・SHA-256変更なし/);
  assert.match(detail.visibleText, /キーチェーン項目変更あり/);
  assert.match(detail.visibleText, /依存パッケージの環境変更あり/);
  assert.match(detail.visibleText, /保護パス変更なし/);
  assert.match(
    detail.visibleText,
    /この承認は、同じ Task の同じ試行かつ同じベースで.*トリガーに含まれないファイルの変更は確認されません。/,
  );
  for (const key of [
    `host-check:exposure:${proposal.id}`,
    `host-check:paths:${proposal.id}`,
  ]) {
    const box = findAction(key, detail)!;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
  }
  click(`host-check:integrate:${proposal.id}`, detail);
  await settle();
  assert.deepEqual(requests, [
    {
      id: proposal.id,
      digest: proposal.digest,
      approvalDigest: proposal.approvalDigest,
      acknowledgeExposure: true,
      decision: "approve",
      integrateOnPass: { acknowledgeProtected: [...proposal.protectedPaths] },
    },
  ]);
  assert.match(goals.visibleText, /ホスト検査中 · あなたは待つだけ/);
  openWorkFold(goals, "task-record:task-G25-2");
  assert.match(goals.visibleText, /実行中runtime/);
});

test("an open host-check detail disables answers when a revision replaces the proposal", async (t) => {
  const { elements, inbox, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const id = "proposal-host-check-1";
  const initialProposal = methods["proposal.get"];
  methods["proposal.get"] = (params) => {
    const proposal = initialProposal(params);
    assert.equal(proposal.kind, "host-check");
    return {
      ...proposal,
      protectedPathsOmitted: 12,
      humanReviewPaths: [],
      humanReviewPathsOmitted: 0,
    };
  };
  const initialItems = methods["inbox.list"];
  let revised = false;
  methods["inbox.list"] = (params) =>
    initialItems(params).map((item) =>
      revised && "answer" in item && item.answer.id === id
        ? {
            ...item,
            subject: { ...item.subject, proposalId: "proposal-revised" },
            answer: {
              ...item.answer,
              id: "proposal-revised",
              digest: "9".repeat(64),
            },
          }
        : item,
    );
  methods["proposal.answer"] = () => assert.fail("stale answer sent");
  const host = createHostPanel({
    socket: { readyState: 1 },
    allowHostChecks: true,
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();
  click(`detail:inbox-${id}`, inbox);
  await settle();
  const detail = elements.get("home")!.querySelector(".decision-evidence")!;
  assert.match(detail.visibleText, /\+ 12 件/);
  assert.match(detail.visibleText, /承認は表示されていない変更にも及びます/);
  assert.match(
    detail.visibleText,
    /変更全体は CLI の git diff でも確認できます。/,
  );
  for (const key of [`host-check:exposure:${id}`, `host-check:paths:${id}`]) {
    const box = findAction(key, inbox)!;
    box.checked = true;
    box.dispatchEvent(new Event("change"));
  }
  const approve = findAction(`host-check:approve:${id}`, inbox)!;
  const combined = findAction(`host-check:integrate:${id}`, inbox)!;
  const reject = findAction(`reject:inbox-${id}`, inbox)!;
  assert.equal(approve.disabled, false);
  assert.equal(combined.disabled, true);
  assert.equal(reject.disabled, false);
  revised = true;
  await host.refresh();
  assert.equal(detail.hidden, true);
  assert.equal(inbox.contains(approve), false);
  assert.equal(inbox.contains(reject), false);
  approve.dispatchEvent(new Event("click"));
  reject.dispatchEvent(new Event("click"));
});

test("Task detail shows running elapsed time, passed results, and a collapsed masked failure tail", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  click("goal-G25", goals);
  await settle();
  async function openTask(number: number) {
    click(`task-G25-${number}`, goals);
    await settle();
    openWorkFold(goals, `task-record:task-G25-${number}`);
    if (number >= 6) click("primary:clear-host-check", goals);
  }
  await openTask(3);
  assert.match(goals.visibleText, /実行中runtime/);
  assert.equal(
    goals.querySelector(".elapsed")?.dataset.startedAt,
    methods["task.get"]({ id: "G25-3" }).runningHostCheck?.startedAt,
  );
  assert.notEqual(goals.querySelector(".elapsed")?.visibleText, "—");
  for (const number of [4, 5, 6, 7]) {
    elements.get("screen-back")!.click();
    await settle();
    await openTask(number);
    if (number === 4) assert.match(goals.visibleText, /合格runtime/);
    if (number === 5) {
      assert.match(goals.visibleText, /失敗runtime/);
      assert.doesNotMatch(goals.visibleText, /runtime fixture failed/);
      const output = goals.find(
        (node) =>
          node.tag === "details" &&
          (node.firstElementChild?.textContent.startsWith("検査の出力") ??
            false),
      )!;
      assert.equal(output.open, false);
      output.open = true;
      assert.match(
        output.visibleText,
        /runtime fixture failed\\u202e\n［伏せ字］/,
      );
      assert.doesNotMatch(output.visibleText, /\u202e/u);
    }
    if (number === 6 || number === 7) {
      const banner = goals.querySelector(".banner-danger")!;
      assert.match(
        banner.visibleText,
        number === 6 ? /ホスト検査が中断/ : /ホスト検査後に改変を検出/,
      );
      assert.match(
        banner.visibleText,
        /Task、統合、修正、AI による回答、公開.*新しい VM ジョブ/,
      );
      assert.doesNotMatch(goals.textContent, /\/private\/tmp\/preview-msb/);
    }
  }
});

test("Goal publishing binds the fresh head and refreshes conflicts before accepting another phrase", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  let goal = methods["goal.get"]({ id: "G13" });
  const key = `publish:${goal.id}`;
  const id = goal.id;
  const first = "7".repeat(40);
  const second = "8".repeat(40);
  const requests: Methods["goal.publish"]["params"][] = [];
  const channel = {
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (method === "goal.get") return goal as Methods[M]["result"];
      assert.equal(method, "goal.publish");
      const attempt = params as Methods["goal.publish"]["params"];
      requests.push(attempt);
      if (attempt.expectedHead !== goal.publishPreview?.expectedHead)
        throw new Error("publish-stale-head");
      return goal.publish as Methods[M]["result"];
    },
  };
  const root = new TestElement();
  function render(message = "") {
    root.replaceChildren(
      ...(goalPublishPanel(
        channel,
        goal,
        message,
        render,
      ) as unknown as TestElement[]),
    );
  }
  render();
  assert.equal(findAction(key, root)?.textContent, "もう一度送る");
  assert.ok(findAction(`publish-discard:${id}`, root));
  assert.equal(byName(root, "マージの方式"), undefined);
  assert.match(root.textContent, /クローズ済み/);
  click(key, root);
  await settle();
  assert.equal(hasPhraseInput(root), false);
  goal = { ...goal, publishPreview: { expectedHead: second } };
  click(`${key}:confirm`, root);
  await settle();
  assert.match(root.visibleText, /Goal の先端が変更された/);
  assert.equal(findAction(`${key}:confirm`, root), undefined);
  assert.equal(
    (document.activeElement as unknown as TestElement | null)?.dataset.focusKey,
    key,
  );
  click(key, root);
  await settle();
  click(`${key}:confirm`, root);
  await settle();
  assert.deepEqual(requests, [
    {
      id,
      expectedHead: first,
      confirm: "publish-goal G13 777777777777",
      expectedPr: { number: 14, state: "closed" },
    },
    {
      id,
      expectedHead: second,
      confirm: "publish-goal G13 888888888888",
      expectedPr: { number: 14, state: "closed" },
    },
  ]);
});

test("Workplace offers a PR title in the publish retry confirmation", async (t) => {
  const { click } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const goal = methods["goal.get"]({ id: "G13" });
  goal.publish = {
    ...goal.publish,
    state: "failed",
    failure: "publish-invalid-title",
  };
  delete goal.publish.prNumber;
  delete goal.prState;
  const requests: unknown[] = [];
  const root = new TestElement();
  root.replaceChildren(
    ...(goalPublishPanel(
      {
        async request<M extends keyof Methods>(
          method: M,
          params: Methods[M]["params"],
        ) {
          if (method === "goal.get") return goal as Methods[M]["result"];
          assert.equal(method, "goal.publish");
          requests.push(params);
          return goal.publish as Methods[M]["result"];
        },
      },
      goal,
      "",
      () => {},
    ) as unknown as TestElement[]),
  );
  assert.match(root.visibleText, /コミット規約に合う PR タイトルを入力/);
  const key = `publish:${goal.id}`;
  click(key, root);
  await settle();
  byName(root, "PR タイトル")!.value = "fix(docs): 手順を修正";
  assert.equal(hasPhraseInput(root), false);
  click(`${key}:confirm`, root);
  await settle();
  assert.deepEqual(requests, [
    {
      id: goal.id,
      expectedHead: goal.publishPreview!.expectedHead,
      expectedPr: null,
      confirm: goalPublishConfirmation(
        goal.ref,
        goal.publishPreview!.expectedHead,
      ),
      operatorTitle: "fix(docs): 手順を修正",
    },
  ]);
});

for (const pending of [false, true]) {
  test(`Goal overview confirms close-and-discard and reports ${pending ? "pending" : "completion"}`, async (t) => {
    const { click, findAction } = decisionDocument(t);
    const methods = createPreviewMethods(
      () => {},
      () => {},
    );
    const goal = methods["goal.get"]({ id: "G11" });
    if (pending)
      methods["goal.closePrAndDiscard"] = () => ({
        id: goal.id,
        ref: goal.ref,
        status: "closing",
        stage: "close-pr",
      });
    const requests: unknown[] = [];
    const messages: (string | undefined)[] = [];
    const root = new TestElement();
    const key = `pr-closeDiscard:${goal.id}`;
    const render = (detail: GoalDetail) =>
      root.replaceChildren(
        ...(goalPublishPanel(
          {
            async request<M extends keyof Methods>(
              method: M,
              params: Methods[M]["params"],
            ) {
              requests.push({ method, params });
              return methods[method](params);
            },
          },
          detail,
          "",
          (message) => messages.push(message),
        ) as unknown as TestElement[]),
      );
    render({
      ...goal,
      prActions: {},
      publish: {
        ...goal.publish,
        closeDiscard: { stage: "close-pr" },
      },
    });
    assert.match(root.visibleText, /PR を閉じて取り消しています/);
    assert.equal(findAction(key, root), undefined);
    render(goal);
    assert.equal(
      findAction(key, root)?.visibleText,
      "PRを閉じてGoalを取り消す",
    );
    const confirm = goal.prActions!.closeAndDiscard!;
    click(key, root);
    assert.ok(
      root.visibleText.includes(
        `PR #12 を閉じ、リモートブランチ ${goal.publish.branch} を削除して Goal を取り消します。Workplace から元に戻すことはできません。`,
      ),
    );
    assert.deepEqual(requests, []);
    click(`${key}:confirm`, root);
    await settle();
    assert.deepEqual(requests, [
      {
        method: "goal.closePrAndDiscard",
        params: { id: goal.id, confirm },
      },
    ]);
    assert.deepEqual(messages, [
      pending
        ? "PR を閉じて Goal を取り消す処理を続けています。GitHub に届いたら自動で終わります。"
        : "PR #12 を閉じて Goal を取り消しました。",
    ]);
    assert.equal(goal.status, pending ? "active" : "cancelled");
  });
}

test("Goal overview shows PR facts, confirms its project method, and limits links", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const channel = {
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  };
  const root = new TestElement();
  const ready = methods["goal.get"]({ id: "G11" });
  ready.publish.mergeMethod = "merge";
  const render = (detail: GoalDetail) =>
    root.replaceChildren(
      ...(goalPublishPanel(
        channel,
        detail,
        "",
        () => {},
      ) as unknown as TestElement[]),
    );
  render(ready);
  const link = root.find(({ tag }) => tag === "a")!;
  assert.equal(link.attributes.get("href"), ready.publish.prUrl);
  assert.equal(link.attributes.get("target"), "_blank");
  assert.equal(link.attributes.get("rel"), "noopener noreferrer");
  assert.match(
    root.visibleText,
    /最終確認.*チェック.*build.*test.*レビュー承認.*変更3 ファイル\+57−4.*ぶつかりなし/,
  );
  assert.match(root.visibleText, /merge（既定）/);
  assert.equal(
    findAction(`pr-merge:${ready.id}`, root)?.visibleText,
    "マージ（merge）",
  );
  assert.equal(
    findAction(`pr-auto:${ready.id}`, root)?.visibleText,
    "自動マージ",
  );
  assert.equal(
    findAction(`pr-close:${ready.id}`, root)?.visibleText,
    "PR を閉じる",
  );
  render({
    ...ready,
    publish: { ...ready.publish, humanReviewDiffUnavailable: true },
  });
  assert.match(
    root.visibleText,
    /ベースのコミットを確認できません。GitHub で PR をレビューしてマージしてください。/,
  );
  assert.equal(findAction(`pr-merge:${ready.id}`, root), undefined);
  assert.equal(findAction(`pr-auto:${ready.id}`, root), undefined);
  const noChecks = {
    ...ready,
    publish: {
      ...ready.publish,
      checks: "none" as const,
      checkRuns: [],
      checkCounts: { pass: 0, pending: 0, fail: 0 },
    },
  };
  render(noChecks);
  assert.ok(
    root.find(
      (node) =>
        node.className === "chip neutral" &&
        node.visibleText === "○チェックなし",
    ),
  );
  assert.equal(
    findAction(`pr-merge:${ready.id}`, root)?.className,
    "btn secondary",
  );
  assert.ok(findAction(`pr-auto:${ready.id}`, root));
  click(`pr-merge:${ready.id}`, root);
  assert.match(root.visibleText, /チェックがありません/);
  click(`pr-merge:${ready.id}:cancel`, root);
  render({
    ...ready,
    publish: { ...ready.publish, checks: "unknown", checkRuns: [] },
  });
  assert.match(root.visibleText, /チェックの状態は不明/);
  assert.equal(findAction(`pr-merge:${ready.id}`, root), undefined);
  assert.ok(findAction(`pr-auto:${ready.id}`, root));
  render({
    ...ready,
    publish: { ...ready.publish, prActionOutcome: "unknown" },
    prActions: {},
  });
  assert.match(root.visibleText, /結果を確認中/);
  assert.equal(findAction(`pr-merge:${ready.id}`, root), undefined);
  render(ready);
  const select = byName(root, "マージの方式")!;
  select.value = "rebase";
  select.dispatchEvent(new Event("change"));
  click(`pr-merge:${ready.id}`, root);
  assert.match(
    root.visibleText,
    /PR #12 を rebase でマージします。 チェックは通過しています。/,
  );
  click(`pr-merge:${ready.id}:cancel`, root);
  assert.equal(ready.prState, "open");
  click(`pr-merge:${ready.id}`, root);
  click(`pr-merge:${ready.id}:confirm`, root);
  await settle();
  assert.equal(ready.status, "done");
  render(ready);
  assert.match(root.visibleText, /マージ済み/);
  assert.equal(findAction(`pr-merge:${ready.id}`, root), undefined);

  const failed = methods["goal.get"]({ id: "G12" });
  for (const prUrl of [
    "https://github.com/example/example/issues/13",
    "https://github.com/example/example/pull/14",
    "https://github.com/example/example/pull/13/files",
    "https://github.com/example/example/pull/13?x=1",
    "https://github.com/../example/pull/13",
    "https://github.com.example.org/pull/13",
  ]) {
    render({ ...failed, publish: { ...failed.publish, prUrl } });
    assert.equal(
      root.find(({ tag }) => tag === "a"),
      undefined,
      prUrl,
    );
  }
  render(failed);
  assert.match(root.visibleText, /チェック失敗.*PR を見るPR を閉じる/);
  assert.equal(byName(root, "マージの方式"), undefined);
  click(`pr-close:${failed.id}`, root);
  assert.match(
    root.visibleText,
    /PR #13 を閉じます。Goal は「あなたの番」に移ります。/,
  );
  click(`pr-close:${failed.id}:confirm`, root);
  await settle();
  const closed = methods["goal.get"]({ id: failed.id });
  render(closed);
  assert.ok(findAction(`publish-discard:${failed.id}`, root));
  const next = closed.nextAction;
  assert.ok(next && "discard" in next && next.discard);
  render({ ...closed, nextAction: { ...next, discard: false } });
  assert.equal(findAction(`publish-discard:${failed.id}`, root), undefined);

  const pending = methods["goal.get"]({ id: "G16" });
  render(pending);
  assert.match(
    root.visibleText,
    /自動マージは使えません（GitHub の設定を確認してください）/,
  );
  assert.equal(findAction(`pr-merge:${pending.id}`, root), undefined);
  assert.equal(
    findAction(`pr-auto:${pending.id}`, root)?.visibleText,
    "自動マージ",
  );

  const armed = methods["goal.get"]({ id: "G18" });
  render(armed);
  assert.match(
    root.visibleText,
    /チェックが通ったら、GitHub が squash でマージします。/,
  );
  assert.equal(
    findAction(`pr-off:${armed.id}`, root)?.visibleText,
    "自動マージを解除",
  );
  assert.equal(findAction(`pr-merge:${armed.id}`, root), undefined);

  render(methods["goal.get"]({ id: "G14" }));
  assert.match(
    root.visibleText,
    /自動マージを解除できない.*GitHub で PR の自動マージを解除/,
  );
});

test("Workplace PR cards use a split menu, confirm the choice, and move armed PRs out of the counts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { inbox, elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  methods["goal.get"]({ id: "G11" }).publish.prActionFailure = {
    code: "publish-merge-failed",
    at: "2026-11-28T00:00:00.000Z",
  };
  const sent: (keyof Methods)[] = [];
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      sent.push(method);
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  const ready = "goal-G11";
  const failed = "goal-G12";
  const pending = "goal-G16";
  const conflict = "goal-G17";
  const armed = "goal-G18";
  const badge = elements.get("home-decisions-heading")!;
  host.connect();
  await settle();
  assert.equal(badge.textContent, "あなたの判断（18 件）");
  assert.ok(byName(inbox, "レビュー"));
  assert.ok(byName(inbox, "通過 5"));
  assert.ok(byName(inbox, "GitHub のレビュー 承認"));
  assert.match(inbox.visibleText, /3 ファイル\+57−4/);
  assert.match(inbox.visibleText, /PR をマージできませんでした/);
  assert.equal(
    findAction(`pr-merge:${ready}`, inbox)?.visibleText,
    "マージ（squash）",
  );
  assert.equal(findAction(`pr-close:${ready}`, inbox), undefined);
  const prItem = methods["inbox.list"]({}).find(
    (item) => item.kind === "pr-merge" && item.subject.goalId === ready,
  )!;
  const mergeCard = findAction(`pr-merge:${ready}`, inbox)!.closest(
    ".decision-card",
  )!;
  click(`reject:${prItem.id}`, mergeCard);
  const destination = `destination:${prItem.id}`;
  findAction(`${destination}:option:1`, mergeCard)!.dispatchEvent(
    new Event("change"),
  );
  click(`${destination}:send`, mergeCard);
  t.mock.timers.tick(10_000);
  await settle();
  await host.refresh();
  assert.ok(sent.includes("concierge.draft"));
  assert.ok(!sent.includes("goal.merge"));
  assert.equal(mergeCard.closest(".answered"), undefined);
  assert.match(mergeCard.visibleText, /分ける.*下書き.*引き続き判断待ち/);
  assert.equal(
    elements.get("home-decisions-heading")!.textContent,
    "あなたの判断（18 件）",
  );
  assert.equal(badge.textContent, "あなたの判断（18 件）");
  click(`pr-method:${ready}`, inbox);
  const menu = byName(inbox, "マージの方式")!;
  assert.equal(menu.attributes.get("role"), "menu");
  const rebase = findAction(`pr-method:${ready}:rebase`, inbox)!;
  assert.equal(rebase.attributes.get("role"), "menuitemradio");
  assert.match(rebase.visibleText, /コミットを main に積み直す/);
  assert.equal(
    findAction(`pr-method:${ready}:squash`, inbox)?.attributes.get(
      "aria-checked",
    ),
    "true",
  );
  click(`pr-method:${ready}:rebase`, inbox);
  assert.equal(menu.hidden, true);
  click(`pr-merge:${ready}`, inbox);
  assert.match(inbox.visibleText, /PR #12 を rebase でマージします。/);
  assert.equal(
    findAction(`pr-merge:${ready}:confirm`, inbox)?.visibleText,
    "マージを確定",
  );
  click(`pr-merge:${ready}:cancel`, inbox);

  assert.match(inbox.visibleText, /チェック失敗 1（test）/);
  assert.match(inbox.visibleText, /main とぶつかっています/);
  assert.equal(findAction(`pr-auto:${failed}`, inbox), undefined);
  assert.equal(findAction(`pr-merge:${conflict}`, inbox), undefined);
  assert.equal(
    findAction(`pr-close:${failed}`, inbox)?.visibleText,
    "PR を閉じる",
  );
  assert.equal(
    findAction(`pr-close:${conflict}`, inbox)?.visibleText,
    "PR を閉じる",
  );

  const waiting = inbox
    .querySelectorAll("details.fold")
    .find((fold) => fold.visibleText.includes("自動マージ待ち"))!;
  assert.equal(waiting.open, false);
  assert.equal(waiting.visibleText, "自動マージ待ち（1 件）");
  waiting.open = true;
  waiting.dispatchEvent(new Event("toggle"));
  assert.match(waiting.visibleText, /G18.*チェック中 1○squash解除/);

  assert.match(inbox.visibleText, /チェック中のため、いまはマージできません/);
  click(`pr-method:${pending}`, inbox);
  click(`pr-method:${pending}:merge`, inbox);
  click(`pr-auto:${pending}`, inbox);
  assert.match(
    inbox.visibleText,
    /チェックが通ったら、PR #17 を merge で自動マージします。/,
  );
  click(`pr-auto:${pending}:confirm`, inbox);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(badge.textContent, "あなたの判断（17 件）");
  assert.match(inbox.visibleText, /自動マージ待ち（2 件）/);

  click(`pr-off:${armed}`, inbox);
  assert.match(inbox.visibleText, /PR #19 の自動マージを解除します。/);
  click(`pr-off:${armed}:confirm`, inbox);
  await settle();
  assert.equal(badge.textContent, "あなたの判断（18 件）");

  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  assert.equal(findAction(`inline:${pending}`, goals), undefined);
  assert.equal(findAction(`pr-merge:${ready}`, goals), undefined);
  click(ready, goals);
  await settle();
  assert.ok(findAction(`pr-merge:${ready}`, goals));
  click("task-G11-1", goals);
  await settle();
  openWorkFold(goals, "task-info:task-G11-1");
  assert.match(goals.visibleText, /この Task は PR #12 に含まれます/);
  assert.equal(
    goals
      .find((node) => node.tag === "a" && node.textContent === "PR #12")
      ?.attributes.get("rel"),
    "noopener noreferrer",
  );
});

test("Goal overview confirms the PR and commits a manual completion", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const goal = methods["goal.get"]({ id: "G15" });
  const root = new TestElement();
  const key = `complete-after-merge:${goal.id}`;
  const channel = {
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  };
  const render = () =>
    root.replaceChildren(
      ...(goalPublishPanel(
        channel,
        goal,
        "",
        render,
      ) as unknown as TestElement[]),
    );
  render();
  assert.equal(findAction(key, root)?.textContent, "手で完了にする");
  click(key, root);
  await settle();
  assert.match(root.visibleText, /PR #16 のマージ済みコミット 333333333333/);
  assert.equal(goal.status, "active");
  assert.equal(findAction(`${key}:confirm`, root)?.textContent, "完了を確定");
  click(`${key}:confirm`, root);
  await settle();
  assert.equal(goal.status, "done");
  assert.equal(findAction(key, root), undefined);
});

function fixtureGoal(id: string, ref: string): GoalDetail {
  const proposal = details(first);
  return {
    id,
    ref,
    title: `${ref} の案内を整える`,
    status: "active",
    createdAt: "2026-11-26T00:00:00Z",
    decomposition: null,
    slow: null,
    slowCount: 0,
    turn: { owner: "human", reason: { kind: "approvals", count: 1 } },
    progress: {
      total: 0,
      done: 0,
      failed: 0,
      running: 0,
      awaitingIntegration: 0,
    },
    estimate: { remainingMs: null, basis: "current-plan" },
    description: "案内の文章を整理します。",
    acceptance: ["作業手順を確認できる。"],
    scope: {
      paths: ["guide/"],
      profiles: ["base"],
      actors: ["Executor"],
      maxTasks: 3,
      budgets: proposal.budgets,
    },
    budgets: proposal.budgets,
    baseCommit: null,
    branch: "lo/goal-preview",
    policyOverrides: { "task-registration": "inherit", integration: "human" },
    effectivePolicies: {
      "task-registration": { policy: "human", source: "default" },
      integration: { policy: "human", source: "operator-goal" },
    },
    publish: {
      enabled: false,
      state: "disabled",
      branch: "ab/goal-preview",
      autoMerge: "off",
      autoMergeSource: "project",
    },
    autoMergeConfirmations: { off: "", squash: "", merge: "", rebase: "" },
    tasks: [],
    timeline: [],
    record: { entries: [] },
    head: null,
    headAvailable: true,
    exportPreview: null,
    exportBlockReason: null,
  };
}

test("v2 Goal publishing shows an auto-merge switch with Task PR guidance", (t) => {
  decisionDocument(t);
  const fixture = fixtureGoal("goal-v2", "G12");
  const goal: GoalDetail = {
    ...fixture,
    publish: {
      ...fixture.publish,
      enabled: true,
      state: "pending",
      taskPullRequests: true,
    },
  };
  const root = new TestElement();
  root.replaceChildren(
    ...(goalPublishPanel(
      { request: async () => assert.fail("Unexpected request") },
      goal,
      "",
      () => {},
    ) as unknown as TestElement[]),
  );
  assert.match(root.visibleText, /Task ごとに PR を公開/);
  const methods = byName(root, "自動マージの方式");
  assert.ok(methods);
  assert.ok(!methods.textContent.includes("Rebase"));
});

test("Goal and Task delegation label a superseded proposal beside the effective policy", (t) => {
  decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const goal = methods["goal.get"]({ id: "G1" });
  const task = methods["task.get"]({ id: goal.tasks[0]!.id });
  const effective = {
    policy: "agent",
    source: "default",
    supersededProposal: { source: "goal", policy: "human" },
  } as const;
  goal.effectivePolicies.integration = effective;
  task.effectiveIntegrationPolicy = effective;
  const channel = {
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as WorkplaceChannel;
  for (const panel of [goalDelegation(goal, channel, () => {})]) {
    const { visibleText } = panel as unknown as TestElement;
    assert.match(visibleText, /適用中の判断者: AI、全体の既定値/);
    assert.match(visibleText, /Goal 提案のポリシー: 人（適用外）/);
  }
});

function goalChannel(goals: GoalDetail[]): WorkplaceChannel {
  const rows = goals.flatMap((goal): PanelInboxItem[] => {
    if (goal.turn.owner === "done") return [];
    const base = row(first, `ai-${goal.id}`);
    assert.ok("answer" in base);
    const subject = { ...base.subject, goalId: goal.id, goalRef: goal.ref };
    return [
      ...(goal.turn.owner === "human"
        ? [
            {
              ...row(first, `human-${goal.id}`),
              subject: { ...subject, proposalId: `human-${goal.id}` },
            },
          ]
        : []),
      {
        ...base,
        subject,
        answer: {
          ...base.answer,
          title: "AI の提案例",
          approve: false,
          reject: false,
          takeover: true,
        },
      },
      {
        id: `recent:${goal.id}`,
        kind: "task-running",
        weight: "info",
        state: "seen",
        subject,
        at: "2026-11-26T00:00:00Z",
        title: "案内を確認",
        next: "",
      },
    ];
  });
  return {
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      const result = {
        "inbox.list": rows,
        "goal.list": goals,
        "goal.recent": { entries: [] },
        "goal.get": goals.find(
          (goal) => goal.id === (params as { id?: string }).id,
        ),
        "proposal.get": details(first),
        "activity.get": {
          running: [],
          queued: [],
          queuedCount: 0,
          yourTurn: 1,
        },
        "environment.status": { state: "disabled" },
      } as Partial<Record<keyof Methods, unknown>>;
      return (result[method] ?? []) as Methods[M]["result"];
    },
  } as unknown as WorkplaceChannel;
}

test("a waiting Goal shows the dependency and confirms release after cancellation", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const goal = fixtureGoal("goal-18", "G18");
  const dependency = {
    id: "goal-17",
    ref: "G17",
    title: "設定を整理する",
    status: "active" as const,
    released: false,
  };
  goal.turn = {
    owner: "idle",
    reason: { kind: "waiting-for-goals", goalRefs: ["G17"] },
  };
  goal.dependencies = [dependency];
  goal.baseUpdateBlocked = { reason: "goal-waiting" };
  delete goal.nextAction;
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  let releases = 0;
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "goal.releaseDependency") {
      assert.deepEqual(params, { id: goal.id, dependencyId: dependency.id });
      releases++;
      goal.dependencies = [
        { ...dependency, status: "cancelled", released: true },
      ];
      goal.turn = { owner: "idle", reason: { kind: "not-planned" } };
      delete goal.baseUpdateBlocked;
      delete goal.nextAction;
      return { ok: true } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  const goals = elements.get("goal-content")!;
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  assert.match(goals.visibleText, /← G17/);
  assert.match(goals.visibleText, /待ち 1/);
  click(goal.id, goals);
  await settle();
  assert.match(goals.visibleText, /待ち/);
  openWorkFold(goals, "goal-info:goal-18");
  assert.match(goals.visibleText, /依存先の GoalG17.*設定を整理する進行中/);
  assert.match(
    goals.visibleText,
    /依存先の Goal の完了を待っているため、ベースは更新できません。/,
  );

  goal.dependencies = [{ ...dependency, status: "cancelled" }];
  goal.turn = {
    owner: "human",
    reason: { kind: "dependency-cancelled", goalRefs: ["G17"] },
  };
  goal.nextAction = {
    kind: "dependency-cancelled",
    dependencies: [{ id: dependency.id, ref: dependency.ref }],
    discard: true,
  };
  goal.discardWithoutPr = true;
  await host.refresh();
  assert.match(goals.visibleText, /あなたの番.*順番← G17/);
  assert.match(
    goals.visibleText,
    /依存先の GoalG17.*設定を整理する取り消し済み/,
  );
  assert.equal(
    findAction("discard-nopr:goal-18", goals)?.textContent,
    "この Goal を取り消す",
  );
  click("release-dependency:goal-18:goal-17", goals);
  await settle();
  assert.equal(releases, 0);
  assert.match(goals.visibleText, /G18 の依存先から G17 を外します。/);
  click("release-dependency:goal-18:goal-17:confirm", goals);
  await settle();
  assert.equal(releases, 1);
  assert.equal(
    findAction("release-dependency:goal-18:goal-17", goals),
    undefined,
  );
  assert.match(goals.visibleText, /依存先の GoalG17.*設定を整理する外した/);
  assert.equal(
    findAction("release-dependency:goal-18:goal-17", goals),
    undefined,
  );
});

test("Goal detail confirms release of an active dependency and rechecks its status", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const goal = fixtureGoal("goal-18", "G18");
  const active = {
    id: "goal-17",
    ref: "G17",
    title: "設定を整理する",
    status: "active" as const,
    released: false,
  };
  const done = {
    ...active,
    id: "goal-16",
    ref: "G16",
    status: "done" as const,
  };
  const released = { ...active, id: "goal-15", ref: "G15", released: true };
  goal.dependencies = [active, done, released];
  goal.turn = {
    owner: "idle",
    reason: { kind: "waiting-for-goals", goalRefs: [active.ref] },
  };
  delete goal.nextAction;
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  let releases = 0;
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "goal.releaseDependency") {
      assert.deepEqual(params, { id: goal.id, dependencyId: active.id });
      releases++;
      goal.dependencies = [{ ...active, released: true }, done, released];
      goal.turn = { owner: "idle", reason: { kind: "not-planned" } };
      return { ok: true } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  const goals = elements.get("goal-content")!;
  const action = "release-dependency:goal-18:goal-17";
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  click(goal.id, goals);
  await settle();
  assert.ok(findAction(action, goals));
  assert.equal(
    findAction("release-dependency:goal-18:goal-16", goals),
    undefined,
  );
  assert.equal(
    findAction("release-dependency:goal-18:goal-15", goals),
    undefined,
  );

  goal.dependencies = [{ ...active, status: "done" }, done, released];
  chooseOperation(goals, "Goal", "依存を外す（G17）");
  assert.equal(document.activeElement, findAction(action, goals));
  click(action, goals);
  await settle();
  assert.equal(findAction(`${action}:confirm`, goals), undefined);
  assert.equal(releases, 0);

  goal.dependencies = [active, done, released];
  await host.refresh();
  click(action, goals);
  await settle();
  assert.equal(releases, 0);
  assert.match(
    goals.visibleText,
    /G17 の完了を待たずに Task を計画・実行します/,
  );
  click(`${action}:confirm`, goals);
  await settle();
  assert.equal(releases, 1);
  assert.equal(findAction(action, goals), undefined);
});

test("an empty legacy decomposition omits the Concierge planning action", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  goal.decomposition = {
    executionId: "successful-run",
    status: "succeeded",
    blockedReason: null,
    retryable: false,
  };
  goal.turn = { owner: "human", reason: { kind: "empty-decomposition" } };
  goal.nextAction = { kind: "empty-decomposition" };
  const drafts: unknown[] = [];
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async (method, params) => {
    if (method === "inbox.list") return [] as never;
    if (method === "concierge.draft") {
      drafts.push(params);
      return { characters: 1, queued: drafts.length === 1 } as never;
    }
    return request(method, params);
  };
  let focuses = 0;
  const host = createHostPanel(channel, () => focuses++);
  const goals = elements.get("goal-content")!;
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  assert.equal(findAction("plan:G1", goals), undefined);
  click("goal-1", goals);
  await settle();
  const attention = goals.find(({ className }) =>
    className.includes("goal-main"),
  )!;
  assert.equal(findAction("plan:G1", attention), undefined);
  assert.deepEqual(drafts, []);
});

test("Goal details show Task progress, decisions, and collapsible information", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const firstGoal = fixtureGoal("goal-1", "G1");
  firstGoal.goalNote = {
    goalId: firstGoal.id,
    version: 2,
    digest: "d".repeat(64),
    sections: {
      "purpose-acceptance": [
        {
          provenance: {
            writer: "human",
            trust: "canonical",
            taskId: null,
            executionId: null,
            sourceRecordId: "fixture-approval",
            timestampMs: 0,
          },
          purpose: "案内を整える",
          acceptance: [{ id: "criterion-1", text: "例を追加する" }],
        },
      ],
      decisions: [
        {
          provenance: {
            writer: "planner",
            trust: "ai-judgment",
            taskId: "failed-task",
            executionId: "planner-run",
            sourceRecordId: "fixture-answer",
            timestampMs: 1,
          },
          change: "implementation",
          text: "暫定の回答",
          sources: [],
          provisional: { basis: "repo-doc", citations: ["README.md"] },
        },
      ],
      qa: [],
      "plan-rationale": [],
      "findings-handoff": [],
      "settled-review-findings": [],
    },
  };
  firstGoal.tasks.push({
    id: "failed-task",
    ref: "G1-1",
    title: "取り込みを検証する",
    status: "failed",
    stage: "failed",
    slow: null,
    failureStage: "review",
    verification: true,
    retries: 0,
    attempt: { current: 1, max: 1 },
    elapsedMs: 100,
    estimate: { remainingMs: null, basis: "current-plan" },
  });
  firstGoal.progress = { ...firstGoal.progress, total: 1, failed: 1 };
  firstGoal.estimate.remainingMs = 12 * 60_000;
  firstGoal.timeline.push(
    {
      kind: "integrated",
      ref: "G1-1",
      at: firstGoal.createdAt,
      proposalKind: null,
    },
    {
      kind: "approved",
      ref: "G1",
      at: new Date(2020, 10, 28, 14, 52).toISOString(),
      proposalKind: "task",
    },
  );
  const secondGoal = fixtureGoal("goal-2", "G2");
  secondGoal.turn = { owner: "ai", reason: { kind: "queued" } };
  const host = createHostPanel(goalChannel([firstGoal, secondGoal]));
  const goals = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  assert.equal(elements.get("goals")!.hidden, false);
  assert.ok(elements.get("home")!.hidden);
  click("goal-1", goals);
  await settle();
  const detail = goals.querySelector(".goal-detail")!;
  assert.match(
    detail.querySelector(".goal-record")!.visibleText,
    /まだ出来事はありません。/,
  );
  const switcher = detail.querySelector("select")!;
  assert.equal(switcher.value, firstGoal.id);
  assert.equal(detail.querySelector("label")?.getAttribute("for"), switcher.id);
  assert.equal(detail.querySelector("label")?.textContent, "Goal");
  assert.deepEqual(
    switcher.children.map(({ textContent }) => textContent),
    ["G1 G1 の案内を整える（あなたの番）", "G2 G2 の案内を整える（順番待ち）"],
  );
  assert.match(detail.querySelector("h1")!.visibleText, /G1 の案内を整える/);
  const header = detail.querySelector(".work-header-main")!;
  assert.match(header.visibleText, /自動マージなし/);
  assert.match(header.visibleText, /Task0\/1 完了 · 実行中 0/);
  assert.match(header.visibleText, /決定1 件.*承認/);
  assert.doesNotMatch(header.visibleText, /暫定の回答/);
  const main = detail.querySelector(".goal-main")!;
  const side = detail.querySelector(".goal-side")!;
  assert.equal(side.closest("details")!.open, false);
  assert.equal(main.querySelector("h2")!.visibleText, "確認と操作");
  assert.match(main.visibleText, /判断 1.*Task · 1/);
  assert.deepEqual(
    side.querySelectorAll("h2").map(({ visibleText }) => visibleText),
    ["目的", "Task ごとの記録", "範囲と予算", "公開", "任せ方", "履歴"],
  );
  assert.ok(
    !side
      .querySelectorAll("dt")
      .some(({ textContent }) => textContent === "マージ"),
  );
  assert.ok(side.querySelector(".goal-markdown.model-content"));
  const cards = main.querySelectorAll(".attention-card");
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  assert.match(card.visibleText, /G1-1.*取り込みを検証する/);
  assert.ok(byName(card, "停止中"));
  assert.equal(card.querySelector(".work-fold")!.open, false);
  click("open:goal-failure:G1-1", card);
  assert.match(card.visibleText, /失敗の出力/);
  const flow = main.querySelector("ol.task-flow")!;
  assert.equal(flow.children.length, 1);
  assert.match(
    flow.visibleText,
    /G1-1.*取り込みを検証する.*検証で失敗.*停止中/,
  );
  assert.ok(findAction("failed-task", flow));
  assert.doesNotMatch(main.visibleText, /AI が答える予定/);
  openWorkFold(detail, "goal-info:goal-1");
  assert.match(side.visibleText, /AI が答える予定（1 件）/);
  assert.doesNotMatch(main.visibleText, /AI の提案例|書き出す|判断待ちを開く/);
  assert.equal(main.querySelectorAll(".goal-decision-row").length, 1);
  const decision = main.querySelector(".goal-decision-row")!;
  assert.equal(decision.getAttribute("aria-expanded"), "false");
  assert.deepEqual(
    main
      .querySelectorAll(".goal-decision")
      .map((node) => node.querySelector(".decision-detail")!.hidden),
    [true],
  );
  decision.dispatchEvent(new Event("click"));
  await settle();
  assert.equal(decision.getAttribute("aria-expanded"), "true");
  assert.equal(main.querySelector(".decision-detail")!.hidden, false);
  decision.dispatchEvent(new Event("click"));
  assert.equal(main.querySelector(".decision-detail")!.hidden, true);
  decision.dispatchEvent(new Event("click"));

  click("goal-delegation:goal-1", goals);
  assert.match(goals.visibleText, /この Goal の任せ方/);
  assert.match(
    goals.querySelector(".goal-history")!.visibleText,
    /\d{2}:\d{2}G1.*開始/,
  );
  assert.match(
    goals.querySelector(".goal-history")!.visibleText,
    /G1-1 を統合/,
  );
  assert.match(
    goals.querySelector(".goal-history")!.visibleText,
    /11\/28 14:52G1 の Task の提案を承認/,
  );
  assert.match(
    side.visibleText,
    /目的.*受け入れ条件.*アクターExecutor.*Task ごとの記録.*パスguide\//,
  );

  switcher.focus();
  switcher.value = secondGoal.id;
  switcher.dispatchEvent(new Event("change"));
  await settle();
  const secondSwitcher = goals.querySelector("select")!;
  assert.equal(secondSwitcher.value, secondGoal.id);
  assert.equal(document.activeElement, secondSwitcher);
  assert.ok(
    goals
      .querySelectorAll("h2")
      .every(({ visibleText }) => !visibleText.includes("停止中")),
  );
  assert.equal(goals.querySelector(".attention-card"), undefined);
  assert.ok(!goals.querySelector(".goal-head")!.querySelector(".eta"));

  secondSwitcher.value = firstGoal.id;
  secondSwitcher.dispatchEvent(new Event("change"));
  await settle();
  openWorkFold(goals, "goal-info:goal-1");
  assert.ok(goals.querySelector(".goal-markdown"));
  assert.equal(
    goals.querySelector(".goal-decision-row")?.getAttribute("aria-expanded"),
    "true",
  );
});

for (const [outcome, notice] of [
  ["approved", "『AI の提案例』（G1）を承認しました。"],
  [
    "missing-ref",
    "『AI の提案例』（G1）を承認しました。 Goal の参照を取得できませんでした。",
  ],
  [
    "failed",
    "『AI の提案例』（G1）の回答に失敗しました。 この提案はすでに判断待ちではありません。",
  ],
] as const) {
  test(`Goal details send an AI takeover immediately and show its titled notice (${outcome})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { click, elements, inbox } = hostDocument(t);
    const goal = fixtureGoal("goal-1", "G1");
    const proposalId = `ai-${goal.id}`;
    const answers: Methods["proposal.answer"]["params"][] = [];
    const channel = goalChannel([goal]);
    const request = channel.request.bind(channel);
    channel.request = async <M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) => {
      if (method === "proposal.get") {
        const { id } = params as Methods["proposal.get"]["params"];
        const proposal = { ...details(first), id, effectivePolicy: "agent" };
        return (
          answers.some((answer) => answer.id === id)
            ? {
                ...proposal,
                status: "approved",
                ...(outcome === "approved" && { goalRef: "G2" }),
              }
            : proposal
        ) as Methods[M]["result"];
      }
      if (method === "proposal.answer") {
        const answer = params as Methods["proposal.answer"]["params"];
        answers.push(answer);
        return (
          outcome === "failed"
            ? { id: answer.id, error: { code: "invalid-transition" } }
            : { id: answer.id, ok: true }
        ) as Methods[M]["result"];
      }
      return request(method, params);
    };

    const host = createHostPanel(channel);
    host.show("goals");
    host.connect();
    const goals = elements.get("goal-content")!;
    await settle();
    click(goal.id, goals);
    await settle();
    openWorkFold(goals, `goal-info:${goal.id}`);
    const ai = openWorkFold(goals, `ai-decisions:goal:${goal.id}`);
    click(`takeover:goal-registration:${proposalId}`, ai);
    await settle();
    assert.deepEqual(answers, []);
    click("submit-takeover:approve", ai);
    await settle();

    assert.deepEqual(answers, [
      { id: proposalId, digest: first, decision: "approve", takeover: true },
    ]);
    assert.equal(inbox.querySelector(".decision-answer-row"), undefined);
    assert.equal(elements.get("answer-results")!.visibleText, notice);
  });
}

test("compact answers keep the latest five failures and clear only the item that succeeds", async (t) => {
  const { click, elements, inbox } = decisionDocument(t);
  const entries = Array.from({ length: 6 }, (_, index) => ({
    ...row(first, `compact-${index}`),
    subject: { proposalId: `compact-${index}`, ref: `G${index + 1}` },
  }));
  let succeeds = false;
  let approvedId: string | undefined;
  const panel = createInboxPanel(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        const { id } = params as Methods["proposal.get"]["params"];
        if (method === "proposal.answer") {
          if (succeeds) approvedId = id;
          return (
            succeeds
              ? { id, ok: true }
              : { id, error: { code: "invalid-transition" } }
          ) as Methods[M]["result"];
        }
        assert.equal(method, "proposal.get");
        return {
          ...details(first),
          id,
          ...(approvedId === id && { status: "approved", goalRef: "G2" }),
        } as Methods[M]["result"];
      },
    },
    () => {},
    () => {},
    () => {},
  );
  const answer = async (item: PanelInboxItem, surface: "goal" | "list") => {
    const card = panel.card(item, () => [], {
      surface,
      compact: {},
    }) as unknown as TestElement;
    inbox.replaceChildren(card);
    await settle();
    click(`approve:${item.id}`, card);
    await settle();
    click("submit-answer", card);
    await settle();
    return card;
  };
  const results = elements.get("answer-results")!;
  const failures = () =>
    results
      .querySelectorAll(".status-error")
      .map((notice) => notice.dataset.answerFailureId);
  for (const item of entries) await answer(item, "list");
  assert.deepEqual(
    failures(),
    entries.slice(1).map(({ id }) => id),
  );
  const failedCard = await answer(entries[1]!, "list");
  assert.match(
    failedCard.querySelector(".status-error")!.textContent,
    /すでに判断待ちではありません/,
  );
  assert.deepEqual(
    failures(),
    [...entries.slice(2), entries[1]!].map(({ id }) => id),
  );
  succeeds = true;
  await answer(entries[1]!, "goal");
  assert.equal(failedCard.querySelector(".status-error"), undefined);
  assert.deepEqual(
    failures(),
    entries.slice(2).map(({ id }) => id),
  );
  assert.match(results.visibleText, /『Title』（G2）を承認しました/);
});

test("a stale answer reopens its compact decision and closes the other row", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const answer = Promise.withResolvers<never>();
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (method === "proposal.answer") return answer.promise;
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  const goals = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  click("goal-G1", goals);
  await settle();
  const integration = "detail:inbox-proposal-import-integration";
  const registration = "detail:inbox-proposal-filter-task";
  click(integration, goals);
  await settle();
  click("approve:inbox-proposal-import-integration", goals);
  click(registration, goals);
  assert.equal(
    findAction(registration, goals)?.getAttribute("aria-expanded"),
    "true",
  );
  answer.reject(new Error("stale-digest"));
  await settle();
  assert.equal(
    findAction(registration, goals)?.getAttribute("aria-expanded"),
    "false",
  );
  const reopened = findAction(integration, goals)!;
  assert.equal(reopened.getAttribute("aria-expanded"), "true");
  assert.match(
    reopened.closest(".goal-decision")!.visibleText,
    /内容が変わりました。もう一度確認してください/,
  );
  click(integration, goals);
  assert.match(
    reopened.closest(".goal-decision")!.visibleText,
    /▲ 内容が更新されました/,
  );
});

test("a stale prefetch does not close the decision the operator has open", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const prefetched = Promise.withResolvers<void>();
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      const result = await methods[method](params);
      if (
        method === "proposal.get" &&
        (params as { id: string }).id === "proposal-filter-task"
      ) {
        await prefetched.promise;
        return { ...(result as object), digest: "changed" } as typeof result;
      }
      return result;
    },
  } as unknown as WorkplaceChannel);
  const goals = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  click("goal-G1", goals);
  await settle();
  const integration = "detail:inbox-proposal-import-integration";
  const registration = "detail:inbox-proposal-filter-task";
  click(integration, goals);
  await settle();
  click("reject:inbox-proposal-import-integration", goals);
  const open = findAction(integration, goals)!;
  assert.ok(findAction("submit-answer", open.closest(".goal-decision")!));
  prefetched.resolve();
  await settle();
  assert.equal(open.getAttribute("aria-expanded"), "true");
  assert.ok(findAction("submit-answer", open.closest(".goal-decision")!));
  assert.equal(
    findAction(registration, goals)?.getAttribute("aria-expanded"),
    "false",
  );
  assert.match(
    findAction(registration, goals)!.closest(".goal-decision")!.visibleText,
    /▲ 内容が更新されました/,
  );
});

test("Workplace shows why the Goal base cannot be updated", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  goal.baseUpdateBlocked = { reason: "task-succeeded" };
  const host = createHostPanel(goalChannel([goal]));
  const goals = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  click(goal.id, goals);
  await settle();
  assert.equal(
    goals.querySelector(".goal-publication-links")?.querySelector(".meta")
      ?.visibleText,
    "成功した Task があるため、ベースは更新できません。",
  );
  assert.equal(findAction(`goal-base:${goal.id}`, goals), undefined);
  assert.equal(findAction(`base:${goal.id}`, goals), undefined);
});

test("closing Goal settings cancels confirmations and permits a refresh", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  goal.baseUpdatePreview = { from: "1".repeat(40), to: "2".repeat(40) };
  goal.publish = { ...goal.publish, enabled: true, state: "pending" };
  goal.publishPreview = { expectedHead: "2".repeat(40) };
  const channel = goalChannel([goal]);
  const preview = Promise.withResolvers<GoalDetail>();
  const request = channel.request.bind(channel);
  let deferPreview = false;
  channel.request = async (method, params) => {
    if (method === "goal.get" && deferPreview) {
      deferPreview = false;
      return preview.promise as never;
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  const goals = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  click(goal.id, goals);
  await settle();
  chooseOperation(goals, "Goal", "PR を作る");
  assert.equal(document.activeElement, findAction(`publish:${goal.id}`, goals));
  assert.match(goals.visibleText, /未公開。PR を作れます。PR を作る/);
  assert.equal(
    findAction(`goal-delivery:${goal.id}`, goals)?.getAttribute(
      "aria-expanded",
    ),
    "false",
  );
  assert.equal(
    goals
      .querySelector(".caution")
      ?.querySelector(".status-glyph")
      ?.getAttribute("aria-hidden"),
    "true",
  );

  for (const { disclosure, start, confirming } of [
    {
      disclosure: "goal-base",
      start: "base:goal-1",
      confirming: "[data-operator-confirming]",
    },
    {
      disclosure: "goal-delegation",
      start: "integration:agent",
      confirming: "[data-policy-editing]",
    },
  ]) {
    const toggle = `${disclosure}:${goal.id}`;
    click(toggle, goals);
    click(start, goals);
    await settle();
    assert.ok(goals.querySelector(confirming));
    goal.title += " 更新";
    await host.refresh();
    assert.notEqual(goals.querySelector("h1")!.visibleText, goal.title);
    click(toggle, goals);
    assert.equal(goals.querySelector(confirming), undefined);
    await host.refresh();
    await settle();
    assert.equal(goals.querySelector("h1")!.visibleText, goal.title);
    assert.equal(
      findAction(toggle, goals)?.getAttribute("aria-expanded"),
      "false",
    );
  }
  const base = `goal-base:${goal.id}`;
  click(base, goals);
  deferPreview = true;
  click(`base:${goal.id}`, goals);
  assert.ok(goals.querySelector("[data-operator-confirming]"));
  click(base, goals);
  preview.resolve(goal);
  await settle();
  assert.equal(goals.querySelector("[data-operator-confirming]"), undefined);
  assert.equal(findAction(`base:${goal.id}:confirm`, goals), undefined);
});

test("Workplace shows screened review findings in the held Task controls", (t) => {
  decisionDocument(t);
  const task = createPreviewMethods(
    () => {},
    () => {},
  )["task.get"]({ id: "task-G1-4" });
  const controls = taskWorkflowControls(
    {
      ...task,
      workflow: {
        ...task.workflow!,
        stage: "ai-review",
        holdReason: "investigator-human",
        originalHoldReason: "review-concern",
        reviewFindings: { text: "空の入力で記録が失われます。", masked: false },
      },
    },
    { request: async () => assert.fail("rendering sends no request") },
    () => {},
  );
  assert.match(
    (controls as unknown as TestElement).visibleText,
    /Reviewer の指摘.*空の入力で記録が失われます。/s,
  );
});

test("Workplace shows a pending Planner correction on a boundary hold and lets the operator resume", async (t) => {
  const { click } = decisionDocument(t);
  const task = createPreviewMethods(
    () => {},
    () => {},
  )["task.get"]({ id: "task-G1-4" });
  const revision = 42;
  const requests: unknown[] = [];
  const controls = taskWorkflowControls(
    {
      ...task,
      workflow: {
        ...task.workflow!,
        stage: "check",
        revision,
        holdReason: "unknown-stop",
        plannerOverturnBoundaryHeld: true,
        wait: {
          waitingFor: "unknown-stop",
          nextAutomatic: null,
          since: "2026-12-06T00:00:00.000Z",
          lastProgressAt: "2026-12-06T00:00:00.000Z",
        },
      },
    },
    {
      async request(method, params) {
        requests.push({ method, params });
        return {} as never;
      },
    },
    () => {},
  ) as unknown as TestElement;
  assert.match(controls.visibleText, /停止理由を確認できないため保留/);
  assert.match(controls.visibleText, /回答の見直しは反映待ちです/);
  assert.match(
    controls.visibleText,
    /待機対象\s*停止理由を確認できないため保留/,
  );
  assert.deepEqual(requests, []);
  click(`recovery-resume:${task.id}`, controls);
  await settle();
  assert.deepEqual(requests, [
    {
      method: "task.review",
      params: { id: task.id, revision, action: "resume" },
    },
  ]);
});

for (const stage of [
  "implement",
  "check",
  "ai-review",
  "human-review",
  "merge-queue",
] as const) {
  test(`Workplace offers collision-limit recovery during ${stage}`, async (t) => {
    const { click } = decisionDocument(t);
    const task = createPreviewMethods(
      () => {},
      () => {},
    )["task.get"]({
      id: "task-G1-4",
    });
    const publishing = stage === "human-review" || stage === "merge-queue";
    const revision = 42;
    const requests: unknown[] = [];
    const controls = taskWorkflowControls(
      {
        ...task,
        workflow: {
          ...task.workflow!,
          stage,
          revision,
          holdReason: "collision-limit",
          ...(!publishing && {
            originalHoldReason:
              stage === "implement" ? "base-import-failed" : "base-unavailable",
          }),
          wait: {
            waitingFor: "collision-limit",
            since: "2026-12-06T00:00:00.000Z",
            lastProgressAt: "2026-12-06T00:00:00.000Z",
            nextAutomatic: null,
          },
        },
      },
      {
        async request(method, params) {
          requests.push({ method, params });
          return {} as never;
        },
      },
      () => {},
    ) as unknown as TestElement;
    assert.match(controls.visibleText, /待機開始/);
    assert.match(controls.visibleText, /Operator の操作を待つ/);
    if (publishing) {
      assert.match(controls.visibleText, /rebase をもう 1 回だけ試します/);
      assert.doesNotMatch(controls.visibleText, /元の保留理由|止まった段階/);
    } else {
      assert.match(controls.visibleText, /止まった段階をやり直します/);
      assert.doesNotMatch(controls.visibleText, /rebase をもう 1 回/);
      const reason =
        stage === "implement"
          ? /元の保留理由 · 最新の main を取り込めない/
          : /元の保留理由 · ベースをまだ読めない/;
      assert.match(controls.visibleText, reason);
    }
    click(`collision-rebuild:${task.id}`, controls);
    click(`recovery-resume:${task.id}`, controls);
    await settle();
    assert.deepEqual(requests, [
      {
        method: "task.review",
        params: { id: task.id, revision, action: "rebuild" },
      },
      {
        method: "task.review",
        params: { id: task.id, revision, action: "resume" },
      },
    ]);
  });
}

test("Workplace shows a provisional Planner answer in Task details without an answer action", (t) => {
  const { findAction } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-4" });
  const controls = checkApprovalControls(
    {
      ...task,
      workflow: {
        ...task.workflow!,
        stage: "implement",
        holdReason: null,
        plannerAnswers: [
          {
            id: "fixture-question",
            questionText: "どちらの順序を使いますか？",
            text: "既存の例と同じ順序を使います。",
            basis: "repo-doc",
            citations: ["docs/examples.md:3"],
          },
        ],
      },
    },
    {
      async request() {
        return assert.fail("unexpected request");
      },
    },
    () => {},
  ) as unknown as TestElement;
  assert.match(
    controls.visibleText,
    /Planner が答えた質問.*どちらの順序を使いますか？.*回答（暫定）.*既存の例と同じ順序を使います。.*repo-doc.*docs\/examples\.md:3/,
  );
  assert.equal(findAction(`answer-question:${task.id}`, controls), undefined);
});

test("Workplace explains a host Check archive mismatch and offers resume", (t) => {
  const { findAction } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-4" });
  const hold = checkApprovalControls(
    {
      ...task,
      workflow: {
        ...task.workflow!,
        stage: "check",
        holdReason: "host-check-inputs-unavailable",
      },
    },
    {
      allowHostChecks: true,
      async request() {
        return {} as never;
      },
    },
    () => {},
  ) as unknown as TestElement;
  assert.match(hold.visibleText, /環境アーカイブが一致しません/);
  assert.match(hold.visibleText, /再開/);
  assert.equal(
    findAction(`task-host-check:approve:${task.id}`, hold),
    undefined,
  );
});

test("Workplace explains how to build a missing host Check environment before resuming", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-4" });
  const requests: unknown[] = [];
  const controls = checkApprovalControls(
    {
      ...task,
      workflow: {
        ...task.workflow!,
        stage: "check",
        holdReason: "host-check-env-missing",
      },
    },
    {
      async request(method, params) {
        requests.push({ method, params });
        return {} as never;
      },
    },
    () => {},
  ) as unknown as TestElement;
  assert.match(controls.visibleText, /環境がまだない/);
  assert.match(controls.visibleText, /environment\.autoBuild/);
  assert.match(controls.visibleText, /environment build/);
  assert.equal(
    findAction(`task-host-check:approve:${task.id}`, controls),
    undefined,
  );
  click(`recovery-resume:${task.id}`, controls);
  await settle();
  assert.deepEqual(requests, [
    {
      method: "task.review",
      params: {
        id: task.id,
        revision: task.workflow!.revision,
        action: "resume",
      },
    },
  ]);
});

test("Workplace shows pinned host Checks and requires exposure acknowledgement only for approval", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-4" });
  const approvalDigest = "a".repeat(64);
  const revision = task.workflow!.revision;
  const hostCheckRequest: NonNullable<TaskDetail["hostCheckRequest"]> = {
    approvalDigest,
    revision,
    base: "a".repeat(40),
    candidate: "b".repeat(40),
    protectedPaths: ["grading/fixture.sh"],
    carryOverDiff: {
      changedPaths: ["docs/overview.md"],
      truncated: true,
    },
    checks: [
      {
        name: "host-smoke",
        argv: ["bun", "test"],
        timeoutMs: 1000,
        envNames: ["MSB_HOME"],
        keychainServices: ["vm-fixture"],
        vmCount: 1,
        matchedPaths: ["native/fixture.ts"],
        carryOver: {
          since: {
            proposalId: "previous-check",
            changedPaths: ["bun.lock"],
            declarationChanged: false,
            executableChanged: true,
            keychainChanged: false,
            environmentChanged: true,
            protectedPathsChanged: false,
          },
        },
      },
    ],
    exposure: "Runs on the host",
  };
  const requests: unknown[] = [];
  const render = (
    allowHostChecks: boolean,
    previousPinUnavailable?: true,
    rebaseComparison?: typeof hostCheckRequest.rebaseComparison,
  ) =>
    checkApprovalControls(
      {
        ...task,
        hostCheckRequest: {
          ...hostCheckRequest,
          ...(previousPinUnavailable && { previousPinUnavailable }),
          ...(rebaseComparison && { rebaseComparison }),
        },
        workflow: {
          ...task.workflow!,
          stage: "check",
          holdReason: "host-check-required",
        },
      },
      {
        allowHostChecks,
        async request(method, params) {
          requests.push([method, params]);
          return {} as never;
        },
      },
      () => {},
    ) as unknown as TestElement;
  const disabled = render(false);
  const key = `task-host-check:approve:${task.id}`;
  const reject = `task-host-check:reject:${task.id}`;
  const exposure = `task-host-check:exposure:${task.id}`;
  assert.match(disabled.visibleText, /--dev-bridge-host-checks/);
  assert.equal(findAction(key, disabled)?.disabled, true);
  assert.equal(findAction(reject, disabled)?.disabled, false);
  assert.equal(findAction(exposure, disabled)?.disabled, true);
  click(reject, disabled);
  await settle();
  const unavailable = render(true, true);
  assert.match(unavailable.visibleText, /承認内容を再確認/);
  assert.equal(findAction(key, unavailable)?.disabled, true);
  assert.equal(findAction(exposure, unavailable)?.disabled, true);
  const renewed = render(true, undefined, {
    approvalId: "previous-check",
    previousHead: "c".repeat(40),
    previousDigest: "d".repeat(64),
    currentDigest: "e".repeat(64),
    reason: "approval-subject-changed",
    changedPaths: ["grading/fixture.sh"],
    patch: "-previous fixture\n+current fixture",
    omitted: false,
  });
  assert.match(
    renewed.visibleText,
    /前回の承認が切れました。.*前回の承認から変わった検査入力.*grading\/fixture\.sh.*-previous fixture.*\+current fixture/s,
  );
  const enabled = render(true);
  assert.match(enabled.visibleText, /host-smoke.*bun.*test/s);
  assert.match(enabled.visibleText, /Runs on the host/);
  assert.match(enabled.visibleText, /native\/fixture\.ts/);
  assert.match(
    enabled.visibleText,
    /前回の承認からの変更ファイル.*docs\/overview\.md.*ほか省略/s,
  );
  assert.match(
    enabled.visibleText,
    /前回の承認から変わった入力.*bun\.lock.*検査の宣言.*変更なし/s,
  );
  assert.match(
    enabled.visibleText,
    /argv\[0\] の実パス・SHA-256.*変更あり.*キーチェーン項目.*変更なし/s,
  );
  assert.match(
    enabled.visibleText,
    /依存パッケージの環境.*変更あり.*保護パス.*変更なし/s,
  );
  assert.match(enabled.visibleText, new RegExp(approvalDigest));
  assert.equal(findAction(key, enabled)?.disabled, true);
  assert.equal(findAction(reject, enabled)?.disabled, false);
  const acknowledge = findAction(exposure, enabled);
  assert.ok(acknowledge);
  acknowledge.checked = true;
  acknowledge.dispatchEvent(new Event("change"));
  click(key, enabled);
  await settle();
  assert.deepEqual(requests, [
    [
      "task.answerHostCheck",
      {
        taskId: task.id,
        revision,
        decision: "reject",
        approvalDigest,
        acknowledgeExposure: false,
      },
    ],
    [
      "task.answerHostCheck",
      {
        taskId: task.id,
        revision,
        decision: "approve",
        approvalDigest,
        acknowledgeExposure: true,
      },
    ],
  ]);
});

test("Workplace offers approve-with-merge using the displayed default method and approve only", async (t) => {
  const { click } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-4" });
  const workflow = {
    ...task.workflow!,
    merge: { ...task.workflow!.merge!, defaultMethod: "merge" as const },
  };
  const requests: unknown[] = [];
  for (const choice of ["merge", "only"]) {
    const controls = checkApprovalControls(
      { ...task, workflow },
      {
        async request(method, params) {
          requests.push([method, params]);
          return {} as never;
        },
      },
      () => {},
    ) as unknown as TestElement;
    assert.match(controls.visibleText, /承認してマージ/);
    assert.match(controls.visibleText, /承認のみ/);
    assert.match(controls.visibleText, /src\/config.ts/);
    assert.match(controls.visibleText, /AGENTS.md/);
    click(`task-approve:${task.id}:${choice}`, controls);
    await settle();
  }
  const approval = {
    id: task.id,
    revision: workflow.revision,
    action: "approve",
  };
  assert.deepEqual(requests, [
    [
      "task.review",
      {
        ...approval,
        merge: "merge",
        reviewDigest: workflow.merge.reviewDigest,
      },
    ],
    ["task.review", approval],
  ]);
});

test("Workplace sends a revision note for a rule-approved merge-queue Task", async (t) => {
  const { click } = decisionDocument(t);
  const requests: unknown[] = [];
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-8" });
  const workflow = {
    ...task.workflow!,
    stage: "merge-queue" as const,
    holdReason: null,
    canRevise: true as const,
  };
  const controls = checkApprovalControls(
    { ...task, workflow },
    {
      async request(method, params) {
        requests.push([method, params]);
        return {} as never;
      },
    },
    () => {},
  ) as unknown as TestElement;
  const note = controls.querySelector("textarea");
  assert.ok(note);
  note.value = "具体例を追加してください。";
  click(`task-revise:${task.id}`, controls);
  await settle();
  assert.deepEqual(requests, [
    [
      "task.review",
      {
        id: task.id,
        revision: workflow.revision,
        action: "revise",
        note: note.value,
      },
    ],
  ]);
});

test("Workplace distinguishes an unverified approval source from a failed rebase carry", (t) => {
  decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-8" });
  const since = "2026-12-06T00:00:00.000Z";
  const controls = (
    reason: "carry-source-unverified" | "human-approval-not-carried",
  ) =>
    checkApprovalControls(
      {
        ...task,
        workflow: {
          ...task.workflow!,
          stage: "human-review",
          holdReason: null,
          reviewTier: { tier: "human", reasons: [reason], paths: [] },
          wait: {
            waitingFor: "human-review",
            nextAutomatic: null,
            since,
            lastProgressAt: since,
            ...(reason === "carry-source-unverified" && { reason }),
          },
        },
      },
      { request: async () => assert.fail("Unexpected request") },
      () => {},
    ) as unknown as TestElement;

  const unverified = controls("carry-source-unverified");
  assert.match(
    unverified.visibleText,
    /引き継ぎ元を確認できないため、再承認待ち/,
  );
  assert.doesNotMatch(
    unverified.visibleText,
    /rebase 後に人の承認を引き継げなかった/,
  );
  const rebased = controls("human-approval-not-carried");
  assert.match(rebased.visibleText, /rebase 後に人の承認を引き継げなかった/);
  assert.doesNotMatch(
    rebased.visibleText,
    /引き継ぎ元を確認できないため、再承認待ち/,
  );
});

test("Workplace shows the human merge wait with a link to the approved Task PR", async (t) => {
  const { click } = decisionDocument(t);
  const requests: unknown[] = [];
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-8" });
  const since = "2026-12-06T00:00:00.000Z";
  const prUrl = "https://github.com/example/project/pull/17";
  const controls = checkApprovalControls(
    {
      ...task,
      workflow: {
        ...task.workflow!,
        stage: "merge-queue",
        holdReason: null,
        merge: {
          authorized: false,
          defaultMethod: "squash",
          actions: { squash: true, merge: true },
          reviewDigest: "a".repeat(64),
          humanReviewPaths: ["docs/decision.md"],
          protectedPaths: ["AGENTS.md"],
        },
        wait: {
          waitingFor: "human-merge",
          nextAutomatic: null,
          since,
          lastProgressAt: since,
          prNumber: 17,
          prUrl,
        },
      },
    },
    {
      request: async (method, params) => {
        requests.push([method, params]);
        return { queued: true, revision: task.workflow!.revision + 1 } as never;
      },
    },
    () => {},
  ) as unknown as TestElement;
  assert.match(controls.visibleText, /Operator によるマージの承認/);
  assert.match(controls.visibleText, /docs\/decision.md/);
  assert.match(controls.visibleText, /AGENTS.md/);
  assert.equal(controls.querySelector("a")?.attributes.get("href"), prUrl);
  assert.equal(controls.querySelector("a")?.textContent, "PR #17");
  assert.doesNotMatch(controls.visibleText, /マージ待ちを確認/);
  click(`task-merge:${task.id}:merge`, controls);
  await settle();
  assert.deepEqual(requests, [
    [
      "task.merge",
      {
        id: task.id,
        revision: task.workflow!.revision,
        method: "merge",
        reviewDigest: "a".repeat(64),
      },
    ],
  ]);
});

test("Workplace shows the Investigator wait, evidence as text and the actual routing decision", async (t) => {
  const { elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-8" });
  const since = "2026-12-06T00:00:00.000Z";
  const evidence = "<img src=x onerror=alert(1)>\u001b[31m";
  const controls = (workflow: NonNullable<typeof task.workflow>) =>
    checkApprovalControls(
      { ...task, workflow },
      { request: async () => assert.fail("Unexpected request") },
      () => {},
    ) as unknown as TestElement;
  const diagnosing = controls({
    ...task.workflow!,
    stage: "implement",
    holdReason: "no-changes",
    investigator: { since, attachment: false },
    wait: {
      waitingFor: "investigator",
      nextAutomatic: "investigator-result",
      since,
      lastProgressAt: since,
    },
  });
  assert.match(diagnosing.visibleText, /Investigator が診断中/);
  assert.match(diagnosing.visibleText, /Investigator の診断結果を受け取る/);

  const budgetHold = {
    ...task.workflow!,
    holdReason: "task-budget",
  };
  const attachment = {
    ...budgetHold,
    investigator: { since, attachment: true },
  };
  const attaching = controls(attachment);
  assert.match(attaching.visibleText, /Investigator が補足の診断を実行中/);
  assert.match(attaching.visibleText, /回復の総予算を使い切った/);
  assert.ok(
    attaching.find(
      ({ dataset }) => dataset.focusKey === `recovery-resume:${task.id}`,
    ),
  );

  const getTask = methods["task.get"];
  methods["task.get"] = (params) =>
    params.id === task.id
      ? { ...task, stage: "registered", workflow: attachment }
      : getTask(params);
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  host.show({ tab: "goals", taskId: task.id });
  await settle();
  const header = elements
    .get("goal-content")
    ?.querySelector(".work-detail-header");
  assert.match(header?.textContent ?? "", /回復の総予算を使い切った/);
  assert.doesNotMatch(header?.textContent ?? "", /あなたは待つだけ/);

  const diagnosed = controls({
    ...budgetHold,
    diagnosis: {
      diagnosis: {
        class: "task-content",
        evidence: [{ kind: "log", ref: evidence }],
        recommended: "executor-fix",
      },
      decision: { action: "human", reason: "task-budget" },
    },
  });
  assert.match(diagnosed.visibleText, /分類task-content/);
  assert.match(diagnosed.visibleText, /勧める対応Executor に差し戻す/);
  assert.match(
    diagnosed.visibleText,
    /Conductor が決めた対応Operator に引き継ぐ/,
  );
  assert.match(
    diagnosed.visibleText,
    /振り分けの理由Task の回復予算を使い切った/,
  );
  assert.equal(
    diagnosed.find(({ tag }) => tag === "img"),
    undefined,
  );
  assert.equal(
    diagnosed.find(({ tag }) => tag === "pre")?.textContent,
    "<img src=x onerror=alert(1)>\\u001b[31m",
  );
});

for (const holdReason of [
  "needs-scope",
  "investigator-human",
  "replan-retry-limit",
  "repeated-scope-request",
] as const) {
  test(`Workplace offers resume for the v2 scope hold ${holdReason}`, async (t) => {
    decisionDocument(t);
    const methods = createPreviewMethods(
      () => {},
      () => {},
    );
    const task = methods["task.get"]({ id: "task-G1-8" });
    const workflow = {
      ...task.workflow!,
      stage: "implement" as const,
      holdReason,
      ...(holdReason !== "needs-scope" && {
        originalHoldReason: "needs-scope",
      }),
      ...(holdReason === "investigator-human" && {
        diagnosis: {
          decision: { action: "human", reason: "recommended-human" },
        } as const,
      }),
    };
    const requests: Array<[string, unknown]> = [];
    const panel = checkApprovalControls(
      { ...task, workflow },
      {
        async request(method, params) {
          requests.push([method, params]);
          return {} as never;
        },
      },
      () => {},
    ) as unknown as TestElement;
    if (
      holdReason === "replan-retry-limit" ||
      holdReason === "repeated-scope-request"
    ) {
      assert.match(
        panel.visibleText,
        holdReason === "replan-retry-limit"
          ? /計画し直しの再試行上限に達した/
          : /同じ範囲の依頼が続いたので止めました/,
      );
      assert.doesNotMatch(
        panel.visibleText,
        /同じ Task で範囲外のファイルも編集できます/,
      );
    } else {
      assert.match(
        panel.visibleText,
        /同じ Task で範囲外のファイルも編集できます/,
      );
      assert.match(panel.visibleText, /マージの前に人が確認します/);
      assert.doesNotMatch(
        panel.visibleText,
        /recommended-human|needs-scope|計画し直す|範囲を足さずに取り下げる/,
      );
    }
    if (holdReason === "investigator-human") {
      assert.match(panel.visibleText, /振り分けの理由調査役が人の判断を推奨/);
      assert.match(panel.visibleText, /元の保留理由 · 範囲外のファイルが必要/);
    }
    const resume = panel.find(
      ({ dataset }) => dataset.focusKey === `recovery-resume:${task.id}`,
    );
    assert.ok(resume);
    assert.equal(resume.textContent, "再開");
    resume.click();
    await settle();
    assert.deepEqual(requests, [
      [
        "task.review",
        { id: task.id, revision: workflow.revision, action: "resume" },
      ],
    ]);
  });
}

test("the v2 Task menu offers review withdrawal without legacy actions", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-4" });
  const workflow = {
    ...task.workflow!,
    stage: "implement" as const,
    holdReason: "needs-scope",
  };
  const { revision } = workflow;
  const legacy = methods["task.get"]({ id: "task-G29-1" });
  let showWorkflow = true;
  const requests: Array<[string, unknown]> = [];
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (method === "task.review") {
        requests.push([method, params]);
        return {};
      }
      if (
        method === "task.get" &&
        (params as Methods["task.get"]["params"]).id === task.id
      ) {
        // Simulate stale legacy flags alongside the persisted workflow stamp.
        const { workflow: _workflow, ...detail } = task;
        return {
          ...detail,
          workflowVersion: "v2",
          ...(showWorkflow && { workflow }),
        };
      }
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  host.show({ tab: "goals", taskId: task.id });
  await settle();
  const root = elements.get("goal-content")!;
  openWorkFold(root, `task-record:${task.id}`);
  const assertNoLegacyOptions = (menu: TestElement) =>
    assert.doesNotMatch(menu.visibleText, /置き換え|やり直す|統合の判断者/);
  const { menu, trigger } = operationsMenu(root, "Task");
  assertNoLegacyOptions(menu);
  assert.match(root.visibleText, /同じ Task で範囲外のファイルも編集できます/);
  trigger.click();
  chooseOperation(root, "Task", "取り下げる");
  assert.deepEqual(requests, []);
  click(`task-withdraw:${task.id}:confirm`, root);
  await settle();
  assert.deepEqual(requests, [
    ["task.review", { id: task.id, revision, action: "withdraw" }],
  ]);
  host.show({ tab: "goals", taskId: legacy.id });
  await settle();
  assert.doesNotMatch(
    root.visibleText,
    /範囲を足して置き換える|やり直すコマンド/,
  );
  assert.equal(findAction(`task-withdraw:${legacy.id}`, root), undefined);

  showWorkflow = false;
  host.show({ tab: "goals", taskId: task.id });
  await settle();
  assert.equal(
    root.find(({ dataset }) => dataset.focusKey === `task-withdraw:${task.id}`),
    undefined,
  );
  assert.doesNotMatch(
    root.visibleText,
    /範囲を足して置き換える|やり直すコマンド/,
  );
  assert.deepEqual(requests, [
    ["task.review", { id: task.id, revision, action: "withdraw" }],
  ]);
});

test("Workplace offers Resume while an Investigator replan is pending", async (t) => {
  decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-8" });
  const workflow = {
    ...task.workflow!,
    holdReason: "investigator-replan",
  };
  let refreshed = false;
  const controls = checkApprovalControls(
    { ...task, workflow },
    {
      async request(method, params) {
        assert.equal(method, "task.review");
        assert.deepEqual(params, {
          id: task.id,
          revision: workflow.revision,
          action: "resume",
        });
        return {} as never;
      },
    },
    () => {
      refreshed = true;
    },
  ) as unknown as TestElement;
  const resume = controls.find(
    ({ dataset }) => dataset.focusKey === `recovery-resume:${task.id}`,
  );
  assert.ok(resume);
  assert.equal(resume.disabled, false);
  resume.dispatchEvent(new Event("click"));
  await settle();
  assert.equal(refreshed, true);
});

test("Workplace offers resume for legacy merge-queue and rebase holds", (t) => {
  decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-8" });
  for (const [stage, holdReason] of [
    ["merge-queue", "rebase-empty"],
    ["check", "clean-rebase-limit"],
  ] as const) {
    const controls = checkApprovalControls(
      { ...task, workflow: { ...task.workflow!, stage, holdReason } },
      {
        async request() {
          throw new Error("Unexpected request");
        },
      },
      () => {},
    ) as unknown as TestElement;
    assert.match(controls.textContent, new RegExp(holdReason));
    const resume = controls.find(
      ({ dataset }) => dataset.focusKey === `recovery-resume:${task.id}`,
    );
    assert.ok(resume);
    assert.equal(resume.disabled, false);
  }
});

test("Workplace shows the pending question alongside budget controls and handles screening errors", async (t) => {
  decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-8" });
  const channel = {
    async request() {
      throw new Error("scan-incomplete");
    },
  };
  const question = {
    id: "question-1",
    text: "Which order?",
    evidence: null,
    escalation: null,
    reason: null,
    response: null,
    writer: null,
    pending: true,
    canAnswer: true,
  } as const;
  const controls = (holdReason: string, canAnswer: boolean) =>
    checkApprovalControls(
      {
        ...task,
        workflow: {
          ...task.workflow!,
          stage: "implement",
          holdReason,
          question: { ...question, canAnswer },
        },
      },
      channel,
      () => assert.fail("Should not refresh after a refused answer"),
    ) as unknown as TestElement;
  const budget = controls("task-budget", true);
  assert.match(budget.textContent, /Which order/);
  assert.ok(
    budget.find(
      ({ dataset }) => dataset.focusKey === `recovery-resume:${task.id}`,
    ),
  );
  const answer = budget.find(
    ({ dataset }) => dataset.focusKey === `answer-question:${task.id}`,
  )!;
  answer.dispatchEvent(new Event("click"));
  await settle();
  assert.match(budget.textContent, /機密情報の検査が未完了/);
  assert.equal(answer.disabled, false);
  const leak = controls("credential-leak", false);
  assert.match(leak.textContent, /原因を解消してから再開/);
  assert.ok(
    leak.find(
      ({ dataset }) => dataset.focusKey === `recovery-resume:${task.id}`,
    ),
  );
  assert.match(leak.textContent, /Which order/);
  assert.equal(
    leak.find(({ tag }) => tag === "textarea"),
    undefined,
  );
  assert.equal(
    leak.find(
      ({ dataset }) => dataset.focusKey === `answer-question:${task.id}`,
    ),
    undefined,
  );
});

for (const state of [
  {
    name: "Planner working",
    holdReason: null,
    waitingFor: "planner",
    nextAutomatic: "planner-result",
    question: {},
    summary: ["Planner が回答を作成中", "Planner の結果を受け取る"],
    answerable: false,
  },
  {
    name: "escalated",
    holdReason: "executor-question",
    waitingFor: "operator-answer",
    nextAutomatic: null,
    question: {
      canAnswer: true,
      escalation: "The choice changes the specification.",
      reason: "planner-escalated",
    },
    summary: [
      "Operator の回答待ち",
      "The choice changes the specification.",
      "planner-escalated",
    ],
    answerable: true,
  },
  {
    name: "the Planner answer limit is reached",
    holdReason: "executor-question",
    waitingFor: "operator-answer",
    nextAutomatic: null,
    question: { canAnswer: true, reason: "planner-specification-limit" },
    summary: [
      "Operator の回答待ち",
      "Planner の回答が Task あたりの上限（3 件）に達しました",
    ],
    answerable: true,
  },
  {
    name: "answered by Planner",
    holdReason: null,
    waitingFor: null,
    nextAutomatic: null,
    question: {
      pending: false,
      response: "Use the base order.",
      writer: "planner",
    },
    summary: ["回答済み", "Planner の回答", "Use the base order."],
    answerable: false,
  },
] as const) {
  test(`Workplace shows the Executor question summary when ${state.name}`, (t) => {
    decisionDocument(t);
    const methods = createPreviewMethods(
      () => {},
      () => {},
    );
    const task = methods["task.get"]({ id: "task-G1-8" });
    const at = "2026-12-06T00:00:00.000Z";
    const panel = checkApprovalControls(
      {
        ...task,
        workflow: {
          ...task.workflow!,
          stage: "implement",
          holdReason: state.holdReason,
          ...(state.waitingFor && {
            wait: {
              waitingFor: state.waitingFor,
              nextAutomatic: state.nextAutomatic,
              since: at,
              lastProgressAt: at,
            },
          }),
          question: {
            id: "question-1",
            text: "Which order?",
            evidence: "The base uses ascending order.",
            escalation: null,
            reason: null,
            response: null,
            writer: null,
            pending: true,
            canAnswer: false,
            ...state.question,
          },
        },
      },
      { request: async () => assert.fail("Unexpected request") },
      () => {},
    ) as unknown as TestElement;
    for (const expected of [
      "Which order?",
      "The base uses ascending order.",
      ...state.summary,
    ]) {
      assert.ok(panel.visibleText.includes(expected), expected);
    }
    if (state.waitingFor) {
      assert.match(panel.visibleText, /待機開始/);
      assert.match(panel.visibleText, /最後に進んだ時点/);
      assert.match(panel.visibleText, /次に自動で起きること/);
    }
    assert.equal(
      Boolean(panel.find(({ tag }) => tag === "textarea")),
      state.answerable,
    );
    assert.equal(
      Boolean(
        panel.find(
          ({ dataset }) => dataset.focusKey === `answer-question:${task.id}`,
        ),
      ),
      state.answerable,
    );
  });
}

test("Workplace labels the host's planning base retry", (t) => {
  decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "task-G1-8" });
  const at = "2026-12-06T00:00:00.000Z";
  const panel = checkApprovalControls(
    {
      ...task,
      workflow: {
        ...task.workflow!,
        stage: "plan",
        holdReason: "base-unavailable",
        wait: {
          waitingFor: "base-unavailable",
          nextAutomatic: "base-retry",
          since: at,
          lastProgressAt: at,
        },
      },
    },
    { request: async () => assert.fail("Unexpected request") },
    () => {},
  ) as unknown as TestElement;
  assert.match(panel.visibleText, /ホストが最新の main の取得を再試行/);
});

test("Workplace escapes Check definition diff controls and displays evidence limits after an answered question", (t) =>
  checkApprovalAfterAnsweredQuestion(t, false));

test("Workplace displays unreadable Check evidence and lets the operator reject it", (t) =>
  checkApprovalAfterAnsweredQuestion(t, true));

async function checkApprovalAfterAnsweredQuestion(
  t: TestContext,
  evidenceUnreadable: boolean,
) {
  const { elements, click, inbox, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const id = "task-G1-8";
  const getTask = methods["task.get"];
  const task = getTask({ id });
  const held = task.workflow!;
  const item = {
    id: `task-v2-held:${id}:${held.revision}`,
    kind: "task-v2-held",
    subject: { goalId: task.goalId, taskId: id, taskRef: task.ref },
    title: "検査定義の変更",
    next: "検査の変更を確認してください。",
    at: new Date().toISOString(),
    state: "open",
    weight: "action",
  } satisfies PanelInboxItem;
  methods["inbox.list"] = () => [item];
  const changed = (argument: string) => ({
    v: 1,
    protectedPaths: [],
    definitions: [
      {
        name: "grading",
        when: ["before-ai-review" as const],
        where: "verification-vm" as const,
        argv: ["run-check", argument],
        needs: [],
        mode: "gate" as const,
        slots: 1,
        flaky: "none" as const,
      },
    ],
  });
  methods["task.get"] = (params) =>
    params.id === id
      ? {
          ...task,
          workflow: {
            ...held,
            stage: "check",
            holdReason: "check-approval-required",
            question: {
              id: "answered-question",
              text: "Which order?",
              evidence: null,
              escalation: "Ask the Operator.",
              reason: "planner-escalated",
              response: "Ascending.",
              writer: "human",
              pending: false,
              canAnswer: false,
            },
            checkApproval: evidenceUnreadable
              ? {
                  revision: held.revision,
                  base: "a".repeat(40),
                  head: "b".repeat(40),
                  definitionDiff: null,
                  inputsChanged: ["checks.ts"],
                  evidenceUnreadable: true,
                  unreadableEvidence: ["inputPatch"],
                }
              : {
                  base: "a".repeat(40),
                  head: "b".repeat(40),
                  configVersion: "c".repeat(64),
                  reviewRuleVersion: "d".repeat(64),
                  checkDefinitionVersion: "e".repeat(64),
                  revision: held.revision,
                  definitionDiff: {
                    before: changed("before\u202e"),
                    after: changed("after\u2066"),
                  },
                  inputsChanged: ["checks.ts"],
                  inputsOmitted: 0,
                  inputPatch: null,
                  inputPatchOmitted: true,
                },
          },
        }
      : getTask(params);
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();
  assert.ok(findAction(`reject:${item.id}`, inbox));
  assert.equal(
    Boolean(findAction(`approve:${item.id}`, inbox)),
    !evidenceUnreadable,
  );
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  click(task.goalId, goals);
  await settle();
  click(id, goals);
  await settle();

  const situation = openWorkFold(goals, `task-record:${id}`);
  assert.match(situation.visibleText, /Which order/);
  assert.match(situation.visibleText, /回答済み/);
  assert.match(situation.visibleText, /Operator の回答/);
  assert.match(situation.visibleText, /Ascending\./);
  assert.match(situation.visibleText, /Ask the Operator\./);
  assert.equal(
    situation.find(({ tag }) => tag === "textarea"),
    undefined,
  );
  assert.equal(
    situation.find(
      ({ dataset }) => dataset.focusKey === `answer-question:${id}`,
    ),
    undefined,
  );
  if (evidenceUnreadable) {
    assert.match(situation.visibleText, /承認証拠を読めません.*採点入力の差分/);
    assert.match(situation.visibleText, /a{40}/);
    assert.match(situation.visibleText, /b{40}/);
    assert.match(situation.visibleText, /checks\.ts/);
    assert.match(situation.visibleText, /検査の変更を差し戻す/);
    assert.doesNotMatch(situation.visibleText, /検査の変更を承認/);
    return;
  }
  assert.match(situation.visibleText, /検査の変更を承認/);
  assert.match(situation.visibleText, /before\\u202e/);
  assert.match(situation.visibleText, /after\\u2066/);
  assert.doesNotMatch(situation.visibleText, /[\u202e\u2066]/);
  assert.match(situation.visibleText, /採点入力の差分が表示上限を超えました/);
  assert.ok(
    situation.visibleText.includes(
      `git diff ${"a".repeat(40)} ${"b".repeat(40)} -- checks.ts`,
    ),
  );
}

async function mountReviewFailure(
  t: TestContext,
  initialFindings: ReviewFindings,
  { includeProblem = true, workerStopped = false } = {},
) {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const id = "task-G1-5";
  const getTask = methods["task.get"];
  const getGoal = methods["goal.get"];
  const task = getTask({ id });
  const goal = getGoal({ id: task.goalId });
  let retries = 1;
  let reviewFindings = initialFindings;
  const code = workerStopped ? "no-changes" : "review-concern";
  const note = () =>
    workerStopped ? { workerNote: reviewFindings } : { reviewFindings };
  methods["task.get"] = (params) =>
    params.id === id
      ? {
          ...task,
          failure: {
            code,
            stage: "review",
            ...note(),
            ...(workerStopped && { next: workerNoChangesReason }),
          },
          ...(workerStopped && {
            executorFailure: {
              reason: "no-changes" as const,
              report: "Duplicate note",
            },
          }),
          retries,
        }
      : getTask(params);
  methods["goal.get"] = (params) => {
    const result = getGoal(params);
    return result.id === goal.id
      ? {
          ...result,
          nextAction: {
            kind: "failed",
            code,
            taskRef: task.ref,
            task: {
              id,
              title: task.title,
              status: task.status ?? "failed",
              ...note(),
            },
          },
        }
      : result;
  };
  methods["problem.list"] = () =>
    includeProblem
      ? [
          {
            ...failure,
            kind: "task-failed",
            code,
            at: goal.createdAt,
            ref: task.ref,
            goalId: goal.id,
            goalRef: goal.ref,
            taskId: id,
            taskRef: task.ref,
            title: task.title,
            expectedRetries: retries,
            ...note(),
            ...(workerStopped && { detail: workerNoChangesReason }),
          },
        ]
      : [];
  const retriesSent: unknown[] = [];
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  const goals = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  click(goal.id, goals);
  await settle();
  const output = findAction(`attention-task:${id}`, goals);
  assert.ok(output);
  assert.equal(output.textContent, workerStopped ? "Task を開く" : "出力");
  const card = output.closest("article")!;
  return {
    host,
    card,
    id,
    goal,
    goals,
    click,
    findAction,
    elements,
    retriesSent,
    async updateReview(findings: ReviewFindings, attempt = retries) {
      reviewFindings = findings;
      retries = attempt;
      await host.refresh();
      return findAction(`attention-task:${id}`, goals)!.closest("article")!;
    },
  };
}

test("Worker notes render safely on the Goal, Task, and Problems cards", async (t) => {
  const html = "<img src=x onerror=alert(1)>";
  for (const [workerNote, expected] of [
    [
      { text: `1. \`src/cache.ts\`\n2. ${html} ［伏せ字］`, masked: true },
      "（一部を伏せました）",
    ],
    [
      { withheld: true },
      "安全に表示できると確かめられなかったため、メモを隠しました。",
    ],
    [null, "Worker のメモは残っていません。"],
  ] as const) {
    await t.test(expected, async (t) => {
      const { card, id, goals, click, elements, retriesSent } =
        await mountReviewFailure(t, workerNote, { workerStopped: true });
      const assertNote = (container: TestElement) => {
        assert.match(container.visibleText, /変更なしで停止/);
        assert.doesNotMatch(
          container.visibleText,
          /AI の実行報告|Duplicate note/,
        );
        const note = container.querySelector(".review-findings")!;
        assert.match(note.visibleText, /Worker のメモ/);
        assert.ok(note.visibleText.includes(expected));
        if (workerNote && "text" in workerNote) {
          assert.ok(note.visibleText.includes(html));
          assert.equal(note.querySelector("img"), undefined);
          assert.equal(note.querySelector("code")?.textContent, "src/cache.ts");
        }
      };
      assertNote(card);
      click(id, goals);
      await settle();
      assertNote(goals.querySelector(".banner-danger")!);
      elements.get("problem-list-open")!.click();
      await settle();
      assertNote(elements.get("problem-content")!);
      assert.deepEqual(retriesSent, []);
    });
  }
});

test("the Goal attention card shows the Worker note without a Problems row", async (t) => {
  const { card } = await mountReviewFailure(
    t,
    { text: "Clarify the Task scope.", masked: false },
    { workerStopped: true, includeProblem: false },
  );
  assert.match(card.visibleText, /変更なしで停止/);
  assert.match(
    card.querySelector(".review-findings")!.visibleText,
    /Worker のメモ.*Clarify the Task scope/,
  );
});

test("review findings render safely on the Goal, Task, and Problems views", async (t) => {
  const html = "<img src=x onerror=alert(1)>";
  const text = [
    "1. `src/cache.ts` の確認を追加",
    `2. ${html}`,
    ...Array.from({ length: 7 }, (_, i) => `${i + 3}. レビュー項目 ${i + 3}`),
  ].join("\n");
  const { host, card, id, goal, goals, click, findAction, elements } =
    await mountReviewFailure(t, { text, masked: false });
  click("open:goal-failure:G1-5", card);
  const findings = card.querySelector(".review-findings")!;
  assert.match(
    card.visibleText,
    /G1-5.*レビューで指摘あり.*試行.*Reviewer の指摘/,
  );
  assert.equal(findings.querySelector("ol")?.querySelectorAll("li").length, 8);
  assert.equal(findings.querySelector("code")?.textContent, "src/cache.ts");
  assert.equal(findings.querySelector("img"), undefined);
  assert.ok(findings.visibleText.includes(html));
  assert.doesNotMatch(findings.visibleText, /レビュー項目 9/);
  const expand = findings.querySelector("button")!;
  assert.equal(expand.textContent, "続きを読む");
  assert.equal(expand.getAttribute("aria-expanded"), "false");
  expand.dispatchEvent(new Event("click"));
  assert.equal(expand.textContent, "たたむ");
  assert.equal(expand.getAttribute("aria-expanded"), "true");
  assert.match(findings.visibleText, /レビュー項目 9/);
  goal.title += " 更新";
  await host.refresh();
  const currentCard = findAction(`attention-task:${id}`, goals)!.closest(
    "article",
  )!;
  const currentFindings = currentCard.querySelector(".review-findings")!;
  const collapse = currentFindings.querySelector("button")!;
  assert.equal(collapse.getAttribute("aria-expanded"), "true");
  collapse.dispatchEvent(new Event("click"));
  assert.equal(collapse.getAttribute("aria-expanded"), "false");
  assert.doesNotMatch(currentFindings.visibleText, /レビュー項目 9/);

  click(id, goals);
  await settle();
  openWorkFold(goals, `task-record:${id}`);
  assert.match(
    goals.querySelector(".banner-danger")!.visibleText,
    /Reviewer の指摘/,
  );
  assert.equal(
    goals.querySelector(".review-findings")!.querySelector("img"),
    undefined,
  );
  elements.get("problem-list-open")!.click();
  await settle();
  const problemFindings = elements
    .get("problem-content")!
    .querySelector(".review-findings")!;
  assert.match(problemFindings.visibleText, /Reviewer の指摘.*続きを読む/);
  assert.doesNotMatch(problemFindings.visibleText, /レビュー項目 9/);
});

test("the Reviewer findings excerpt keeps fenced code blocks whole", async (t) => {
  const code = Array.from(
    { length: 8 },
    (_, index) => `line ${index + 1}`,
  ).join("\n");
  const { card, updateReview } = await mountReviewFailure(t, {
    text: `Check the output.\n\n\`\`\`text\n${code}\n\`\`\`\n\nAdd a test.`,
    masked: false,
  });
  const findings = card.querySelector(".review-findings")!;
  assert.match(findings.visibleText, /Check the output/);
  assert.equal(findings.querySelector("pre"), undefined);
  assert.doesNotMatch(findings.visibleText, /line 1|Add a test/);
  const toggle = findings.querySelector("button")!;
  toggle.click();
  assert.equal(findings.querySelector("pre")?.textContent, code);
  assert.match(findings.visibleText, /Add a test/);
  const short = await updateReview({
    text: "One block" + "\n".repeat(10),
    masked: false,
  });
  assert.equal(
    short.querySelector(".review-findings")?.querySelector("button"),
    undefined,
  );
});

test("the Reviewer findings excerpt always shows an oversized first block", async (t) => {
  const long = "長い指摘".repeat(200);
  const { card, updateReview } = await mountReviewFailure(t, {
    text: `${long}\n\nAdd a test.`,
    masked: false,
  });
  const findings = card.querySelector(".review-findings")!;
  assert.match(findings.visibleText, /長い指摘/);
  assert.doesNotMatch(findings.visibleText, /Add a test/);
  assert.equal(findings.querySelector("button")?.textContent, "続きを読む");
  const list = await updateReview({
    text: `- ${long}\n- second item`,
    masked: false,
  });
  const listFindings = list.querySelector(".review-findings")!;
  assert.match(listFindings.visibleText, /長い指摘/);
  assert.doesNotMatch(listFindings.visibleText, /second item/);
});

test("each Goal progress segment names its stage and count on hover", (t) => {
  decisionDocument(t);
  const goal = fixtureGoal("goal-progress", "G7");
  const metrics = goalProgress({
    ...goal,
    progress: { ...goal.progress, total: 7, done: 1, running: 3, failed: 1 },
  });
  const titles = Array.from(
    metrics.querySelectorAll<HTMLElement>(".goal-progress-segment"),
    ({ title }) => title,
  );
  assert.deepEqual(titles, [
    "完了 1 件",
    "実行中 3 件",
    "待機 2 件",
    "失敗 1 件",
  ]);
});

test("slow-run durations add hours and drop leftover seconds", () => {
  assert.equal(executionDuration(38 * 60_000), "38 分");
  assert.equal(executionDuration(3_600_000 + 30_000), "1 時間");
  assert.equal(executionDuration(3_600_000 + 5 * 60_000), "1 時間 5 分");
});

test("output language settings show the effective source and save the Workplace choice", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const get = "settings.getOutputLanguage";
  const set = "settings.setOutputLanguage";
  const calls: Array<{ method: string; params: unknown }> = [];
  const config = { language: "en", source: "local" } as const;
  let workplace: Methods[typeof set]["params"]["language"] = null;
  let rejectSave = false;
  const setting = outputLanguageSetting({
    async request(method: string, params: unknown) {
      calls.push({ method, params });
      if (method === get)
        return { workplace, config, effective: workplace ?? config.language };
      if (rejectSave) throw new Error("write-failed");
      workplace = (params as Methods[typeof set]["params"]).language;
      return { ok: true };
    },
  } as Pick<WorkplaceChannel, "request">);
  const root = setting.element as unknown as TestElement;
  const file = findAction("output-language-config", root)!;
  const japanese = findAction("output-language-ja", root)!;
  const status = root.find((node) => node.getAttribute("role") === "status")!;
  const wait = () => new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(file.disabled, true);
  await setting.load();
  assert.equal(file.getAttribute("aria-pressed"), "true");
  assert.equal(japanese.getAttribute("aria-pressed"), "false");
  assert.match(root.textContent, /いま：English（設定ファイル local.json）/);
  click("output-language-ja", root);
  assert.equal(file.disabled, true);
  assert.equal(japanese.disabled, true);
  await wait();
  assert.deepEqual(calls, [
    { method: get, params: {} },
    { method: set, params: { language: "ja" } },
    { method: get, params: {} },
  ]);
  assert.equal(file.disabled, false);
  assert.equal(file.getAttribute("aria-pressed"), "false");
  assert.equal(japanese.getAttribute("aria-pressed"), "true");
  assert.match(root.textContent, /いま：日本語（Workplace）/);
  assert.equal(status.textContent, "");

  rejectSave = true;
  click("output-language-config", root);
  await wait();
  assert.equal(status.textContent, "言語を変えられませんでした。");
  assert.equal(japanese.getAttribute("aria-pressed"), "true");
  assert.equal(file.disabled, false);
});

test("Project instructions editor preserves a stale draft until explicit reload", async (t) => {
  const { click } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const get = "settings.getProjectInstructions";
  const set = "settings.setProjectInstructions";
  const calls: Array<{ method: string; params: unknown }> = [];
  const editor = projectInstructionsEditor(
    {
      request(method: string, params: unknown) {
        calls.push({ method, params });
        return Promise.resolve().then(() =>
          method === get
            ? methods[get]({})
            : methods[set](params as Methods[typeof set]["params"]),
        );
      },
    } as Pick<WorkplaceChannel, "request">,
    (value) => value,
  );
  const root = editor.element as unknown as TestElement;
  const input = root.querySelector("textarea")!;
  const save = root.find(
    ({ dataset }) => dataset.focusKey === "save-project-instructions",
  )!;
  function edit(value: string) {
    input.value = value;
    input.dispatchEvent(new Event("input"));
  }
  const wait = () => new Promise<void>((resolve) => setImmediate(resolve));
  editor.update(null);
  assert.match(root.textContent, /バージョン 0/);
  assert.equal(save.disabled, true);
  edit("é".repeat(16384) + "x");
  assert.match(root.textContent, /32,769 \/ 32,768/);
  assert.equal(save.disabled, true);
  const text = "方針 <mark>safe</mark>";
  edit(text);
  click("save-project-instructions", root);
  await wait();
  assert.deepEqual(calls, [
    { method: set, params: { text, expectedVersion: 0 } },
  ]);
  assert.equal(input.value, text);
  assert.equal(root.querySelector("mark"), undefined);
  assert.match(root.textContent, /バージョン 1 · 更新/);
  assert.match(root.textContent, /保存しました/);

  const other = methods[set]({ text: "Other operator", expectedVersion: 1 });
  edit("Unsubmitted draft");
  editor.update(other);
  assert.equal(input.value, "Unsubmitted draft");
  click("save-project-instructions", root);
  await wait();
  assert.deepEqual(calls.slice(1), [
    { method: set, params: { text: "Unsubmitted draft", expectedVersion: 1 } },
    { method: get, params: {} },
  ]);
  assert.equal(input.value, "Unsubmitted draft");
  assert.match(root.textContent, /バージョン 2 · 更新/);
  assert.match(
    root.textContent,
    new RegExp(other.createdAt.replaceAll(".", "\\.")),
  );
  assert.equal(save.disabled, true);
  click("reload-project-instructions", root);
  await wait();
  assert.equal(input.value, "Other operator");
  assert.match(root.textContent, /最新のプロジェクト指示を読み込みました/);
  edit("");
  click("save-project-instructions", root);
  await wait();
  assert.deepEqual(calls.at(-1), {
    method: set,
    params: { text: "", expectedVersion: 2 },
  });
  assert.match(root.textContent, /バージョン 3 · 更新/);

  methods[set]({ text: "Third operator", expectedVersion: 3 });
  edit("Second draft");
  click("save-project-instructions", root);
  await wait();
  assert.equal(save.disabled, true);
  click("rebase-project-instructions", root);
  await wait();
  assert.equal(input.value, "Second draft");
  assert.match(root.textContent, /編集中の内容を残し、バージョン 4/);
  assert.equal(save.disabled, false);
  click("save-project-instructions", root);
  await wait();
  assert.deepEqual(calls.at(-1), {
    method: set,
    params: { text: "Second draft", expectedVersion: 4 },
  });
  assert.match(root.textContent, /バージョン 5 · 更新/);
});

test("Project instructions editor can clear withheld text and surfaces a host check block", async (t) => {
  const { click } = decisionDocument(t);
  const requests: unknown[] = [];
  let blocked = true;
  const editor = projectInstructionsEditor(
    {
      async request(_method: string, params: unknown) {
        requests.push(params);
        if (blocked) throw new Error("host-check-blocked");
        return { ...metadata, version: 2, text: "", bytes: 0 };
      },
    } as Pick<WorkplaceChannel, "request">,
    (value) => value,
  );
  const metadata = {
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    origin: "operator-ui",
    sha256: "a".repeat(64),
    bytes: 50,
  } as const;
  const root = editor.element as unknown as TestElement;
  editor.update({ ...metadata, withheld: true });
  assert.equal(root.querySelector("textarea")!.disabled, false);
  assert.match(root.textContent, /本文を表示できません/);
  click("save-project-instructions", root);
  await settle();
  assert.match(root.textContent, /ホスト検査が完了/);
  blocked = false;
  click("save-project-instructions", root);
  await settle();
  assert.deepEqual(requests, [
    { text: "", expectedVersion: 1 },
    { text: "", expectedVersion: 1 },
  ]);
  assert.match(root.textContent, /バージョン 2/);
  assert.doesNotMatch(root.textContent, /本文を表示できません/);
});

test("memory view marks a Concierge version seen and preserves an edit on conflict", async (t) => {
  const { click } = decisionDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const calls: Array<[string, unknown]> = [];
  const panel = memoryPanel({
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      calls.push([method, params]);
      return methods[method](params);
    },
  });
  const root = panel.element as unknown as TestElement;
  const key = "preference/review";
  await panel.search();
  assert.match(root.visibleText, /新着/);
  click(`memory:open:${key}`, root);
  await settle();
  assert.doesNotMatch(root.visibleText, /新着/);
  assert.ok(
    calls.some(
      ([method, params]) =>
        method === "memory.markSeen" &&
        (params as { expectedVersion: number }).expectedVersion === 1,
    ),
  );

  const entry = methods["memory.get"]({ key })!;
  const { summary, tags, body: latestBody } = entry;
  methods["memory.put"]({
    key,
    summary,
    tags,
    body: latestBody,
    expectedVersion: 1,
  });
  const body = root.find(({ tag }) => tag === "textarea")!;
  body.value = "Workplace draft";
  const form = body.parent?.parent;
  assert.equal(form?.tag, "form");
  form!.dispatchEvent(new Event("submit", { cancelable: true }));
  await settle();
  assert.equal(body.value, "Workplace draft");
  assert.match(root.visibleText, /最新の版と競合しました/);
  assert.ok(
    calls.some(
      ([method, params]) =>
        method === "memory.put" &&
        (params as { expectedVersion: number }).expectedVersion === 1,
    ),
  );
});

test("the lifetime notice opens Concierge with a handoff draft and disappears when the signal clears", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const activity = methods["activity.get"]({});
  let handoffDue: Activity["handoffDue"];
  const conversation = Object.assign(new TestElement(), {
    ownerDocument: document,
    hidden: true,
  });
  const fab = new TestElement("button");
  const close = new TestElement("button");
  const input = new TestElement("textarea");
  conversation.append(close, input);
  const concierge = createConciergeWindow(
    conversation as unknown as HTMLElement,
    fab as unknown as HTMLElement,
    close as unknown as HTMLElement,
    new TestElement() as unknown as HTMLElement,
    new TestElement() as unknown as HTMLElement,
    Object.assign(new EventTarget(), { matches: false }),
    () => {
      assert.equal(conversation.hidden, false);
    },
    () => input.focus(),
  );
  const drafts: string[] = [];
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        if (method === "concierge.draft") {
          const { text } = params as Methods["concierge.draft"]["params"];
          drafts.push(text);
          return { characters: text.length, queued: drafts.length > 1 };
        }
        if (method === "activity.get") return { ...activity, handoffDue };
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    concierge.open,
  );
  const notice = elements.get("memory-handoff-notice")!;
  notice.hidden = true;
  host.connect();
  await settle();
  assert.equal(notice.hidden, true);
  handoffDue = { reason: "lifetime", deadline: "2026-12-01T00:00:00.000Z" };
  await host.refresh();
  assert.match(notice.visibleText, /Concierge の終了予定/);
  assert.deepEqual(drafts, []);
  assert.equal(conversation.hidden, true);
  click("memory:handoff-draft", notice);
  await settle();
  assert.deepEqual(drafts, [
    "【ホストからの引き継ぎリマインダー】残作業と次の手順を handoff に保存してください。",
  ]);
  assert.equal(conversation.hidden, false);
  assert.equal(fab.hidden, true);
  assert.equal(document.activeElement, input);
  assert.match(notice.visibleText, /Enter を押して送信/);
  close.click();
  assert.equal(document.activeElement, fab);
  click("memory:handoff-draft", notice);
  await settle();
  assert.equal(conversation.hidden, false);
  assert.equal(document.activeElement, input);
  assert.match(notice.visibleText, /下書きを送信待ちに追加しました。/);
  handoffDue = undefined;
  await host.refresh();
  assert.equal(notice.hidden, true);
  assert.equal(findAction("memory:handoff-draft", notice), undefined);
});

test("Workplace shows the next Concierge start and confirms a new conversation", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const activity = methods["activity.get"]({});
  let concierge: NonNullable<Activity["concierge"]> = {
    state: "stopped",
    automaticSignalEnabled: false,
    errorCode: "concierge-idle",
  };
  let requests = 0;
  let fail = true;
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (method === "activity.get") return { ...activity, concierge };
      if (method === "concierge.newSession") {
        assert.deepEqual(params, {});
        requests++;
        if (fail) throw new Error("write-failed");
        concierge = {
          state: "recycling",
          automaticSignalEnabled: false,
          nextStart: "fresh",
        };
        return {};
      }
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  const notice = elements.get("concierge-lifecycle-notice")!;
  host.connect();
  await settle();
  assert.equal(findAction("concierge-new-session", notice), undefined);
  concierge = { ...concierge, nextStart: "resume" };
  await host.refresh();
  assert.match(
    notice.visibleText,
    /入力すると前回の会話の続きから Concierge を起動します。/,
  );
  concierge = { ...concierge, nextStart: "fresh" };
  await host.refresh();
  assert.match(
    notice.visibleText,
    /入力すると新しい会話で Concierge を起動します。/,
  );
  const actions = notice.querySelector(".concierge-lifecycle-actions")!;
  assert.ok(findAction("concierge-restart", actions));
  assert.ok(findAction("concierge-new-session", actions));

  click("concierge-new-session", notice);
  await settle();
  assert.equal(requests, 0);
  assert.match(
    notice.visibleText,
    /応答中なら止めます。送信待ちの下書きは破棄します。会話の内容は記録しません。/,
  );
  assert.match(notice.visibleText, /新しい会話を始める/);
  click("concierge-new-session:confirm", notice);
  await settle();
  assert.match(notice.visibleText, /操作を完了できませんでした。/);
  fail = false;
  click("concierge-new-session", notice);
  await settle();
  click("concierge-new-session:confirm", notice);
  await settle();
  assert.equal(requests, 2);
  assert.doesNotMatch(
    notice.visibleText,
    /入力すると|操作を完了できませんでした/,
  );
  assert.ok(findAction("concierge-new-session", notice));

  concierge = {
    ...concierge,
    state: "stopped",
    errorCode: "concierge-cleanup-required",
  };
  await host.refresh();
  assert.equal(findAction("concierge-new-session", notice), undefined);
});

test("Workplace shows the managed recycle banner and persistent results", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const activity = methods["activity.get"]({});
  const at = "2026-12-01T00:00:00.000Z";
  let concierge: Activity["concierge"] = {
    state: "running",
    automaticSignalEnabled: true,
  };
  let handoffDue: Activity["handoffDue"] = { reason: "lifetime", deadline: at };
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      if (method === "activity.get")
        return { ...activity, handoffDue, concierge };
      if (method === "concierge.restart") throw new Error("restart failed");
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  const handoff = elements.get("memory-handoff-notice")!;
  const notice = elements.get("concierge-lifecycle-notice")!;
  host.connect();
  await settle();
  assert.match(handoff.visibleText, /入れ替え予定.*下書きが未送信/);
  assert.ok(findAction("memory:handoff-draft", handoff));
  assert.equal(notice.visibleText, "");
  assert.doesNotMatch(handoff.visibleText, /自動で handoff を頼めませんでした/);
  concierge = {
    ...concierge,
    automaticSignalEnabled: false,
    lastSignalOutcome: "aborted:operator-input",
    signalBlockReasons: ["screen-untrusted", "dialog-visible"],
    screenUntrustedReason: "unsupported-control",
  };
  await host.refresh();
  assert.equal(notice.visibleText, "");
  assert.match(
    handoff.visibleText,
    /自動で handoff を頼めませんでした（入力中だったため、端末の画面を確かめられなかったため、端末にダイアログが出ていたため）。.*Concierge に handoff の更新を頼む/,
  );
  assert.doesNotMatch(
    handoff.visibleText,
    /operator-input|screen-untrusted|dialog-visible|unsupported-control/,
  );
  assert.ok(findAction("memory:handoff-draft", handoff));
  handoffDue = undefined;
  concierge = { ...concierge, state: "recycling", waitingFor: "tasks" };
  await host.refresh();
  assert.match(notice.visibleText, /タスクの終了を待っています/);

  concierge = {
    state: "running",
    automaticSignalEnabled: false,
    lastRecycle: { at, result: "succeeded" },
    lastSignalOutcome: "submitted",
    freshConversation: true,
  };
  await host.refresh();
  assert.match(notice.visibleText, /入れ替えました（新しい会話）/);
  assert.doesNotMatch(notice.visibleText, /submitted/);
  assert.equal(handoff.visibleText, "");
  assert.doesNotMatch(notice.visibleText, /dialog-visible|unsupported-control/);
  concierge = {
    state: "stopped",
    errorCode: "concierge-exited",
    automaticSignalEnabled: false,
  };
  await host.refresh();
  assert.match(notice.visibleText, /Concierge を終了しました。再開できます。/);
  const restart = findAction("concierge-restart", notice);
  assert.equal(restart?.textContent, "Concierge を再開");
  assert.equal(restart?.disabled, false);
  click("concierge-restart", notice);
  await settle();
  assert.match(notice.visibleText, /Concierge を再開できませんでした。/u);
  concierge = {
    state: "stopped",
    errorCode: "concierge-cleanup-required",
    automaticSignalEnabled: false,
  };
  await host.refresh();
  assert.match(notice.visibleText, /Workplace を停止.*MSB_HOME/u);
  assert.match(notice.visibleText, /agent-bootstrap volume status <name>/u);
  assert.match(notice.visibleText, /agent-bootstrap doctor/u);
  assert.match(
    notice.visibleText,
    /agent-bootstrap volume detach <name> --force/u,
  );
  assert.equal(findAction("concierge-restart", notice), undefined);
});

test("memory panel protects drafts, isolates text, and supports recovery actions", async (t) => {
  const { click, findAction } = decisionDocument(t);
  const calls: Array<[string, unknown]> = [];
  let confirm = false;
  let markSeenError = "memory-stale";
  window.confirm = () => confirm;
  const updatedAt = "2026-12-01T00:00:00.000Z";
  const visible = {
    key: "visible",
    summary: "Old\u202e summary",
    tags: ["old\u200e"],
    snippet: "Some\u200d text",
    author: "concierge",
    version: 1,
    updatedAt,
  } as const;
  const withheld = {
    key: "withheld",
    withheld: "credential-screening",
    author: "human",
    version: 2,
    updatedAt,
  } as const;
  const deletion = { key: "deleted", version: 4, updatedAt };
  const panel = memoryPanel({
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      calls.push([method, params]);
      if (method === "memory.markSeen") throw new Error(markSeenError);
      if (method === "memory.search")
        return {
          items: [visible, withheld],
          truncated: false,
          deletions: [deletion],
        };
      if (method === "memory.get")
        return { ...visible, body: "existing\u202e\n👩\u200d💻" };
      return {};
    },
  } as Pick<WorkplaceChannel, "request">);
  const root = panel.element as unknown as TestElement;
  await panel.search();
  assert.ok(
    root.find(
      (node) => node.tag === "bdi" && node.textContent === "Old\\u202e summary",
    ),
  );
  assert.match(root.visibleText, /old\\u200e/);
  assert.match(root.visibleText, /Some\\u200d text/);
  assert.match(root.visibleText, /Concierge が削除/);
  assert.match(root.visibleText, /表示を保留/);
  assert.equal(findAction("memory:open:withheld", root), undefined);

  const body = root.find(({ tag }) => tag === "textarea")!;
  body.value = "unsaved text";
  click("memory:open:visible", root);
  assert.equal(
    calls.some(([method]) => method === "memory.get"),
    false,
  );
  assert.equal(body.value, "unsaved text");
  confirm = true;
  click("memory:open:visible", root);
  await settle();
  assert.equal(body.value, "existing\\u202e\n👩\u200d💻");
  assert.match(root.visibleText, /保存済みの制御文字をエスケープ/);
  assert.doesNotMatch(root.visibleText, /競合しました/);

  click("memory:delete-withheld:withheld", root);
  await settle();
  assert.ok(
    calls.some(
      ([method, params]) =>
        method === "memory.delete" &&
        JSON.stringify(params) ===
          JSON.stringify({ key: "withheld", expectedVersion: 2 }),
    ),
  );
  click("memory:seen-deletion:deleted:4", root);
  await settle();
  assert.deepEqual(
    calls.filter(([method]) => method === "memory.markSeen").at(-1),
    ["memory.markSeen", { key: "deleted", expectedVersion: 4, deleted: true }],
  );
  assert.doesNotMatch(root.visibleText, /競合しました/);
  assert.equal(calls.at(-1)?.[0], "memory.search");
  for (const [code, message] of [
    ["audit-unavailable", /監査を記録できなかった/],
    ["disconnected", /ホストに接続されていません/],
  ] as const) {
    markSeenError = code;
    click("memory:seen-deletion:deleted:4", root);
    await settle();
    assert.match(root.visibleText, message);
    assert.equal(calls.at(-1)?.[0], "memory.markSeen");
  }
});

function sessionHistory(onBack?: () => void) {
  const entries: unknown[] = [];
  const paths: string[] = [];
  let index = -1;
  const history: ViewHistory = {
    ...(onBack && { back: onBack }),
    push(state, path) {
      entries.splice(index + 1);
      paths.splice(index + 1);
      entries.push(structuredClone(state));
      paths.push(path);
      index++;
    },
    replace(state, path) {
      if (index < 0) index = 0;
      entries[index] = structuredClone(state);
      paths[index] = path;
    },
  };
  const screens = () =>
    entries.map((entry) => (entry as ViewHistoryState).workplaceView);
  return {
    history,
    screens,
    paths,
    currentState: () => structuredClone(entries[index]),
    get index() {
      return index;
    },
    back(host: { restore(state: unknown, path?: string): void }) {
      assert.ok(index > 0);
      index--;
      host.restore(structuredClone(entries[index]), paths[index]);
    },
    forward(host: { restore(state: unknown, path?: string): void }) {
      assert.ok(index < entries.length - 1);
      index++;
      host.restore(structuredClone(entries[index]), paths[index]);
    },
  };
}

test("Goal and problem screens return to their parent without adding history entries", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const session = sessionHistory(() => session.back(host));
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
  );
  const screenBack = elements.get("screen-back")!;
  const goals = elements.get("goal-content")!;
  host.connect();
  await settle();
  click("home-goal:goal-G1", elements.get("home-goal-rows")!);
  await settle();
  assert.equal(elements.get("screen-navigation")!.hidden, true);
  assert.equal(findAction("back-list", goals)?.textContent, "← ホーム");
  click("task-G1-7", goals);
  await settle();
  assert.equal(elements.get("screen-navigation")!.hidden, false);
  assert.equal(screenBack.textContent, "← Goal 詳細");
  assert.equal(
    goals.querySelector(".crumbs")?.querySelector("button, a"),
    undefined,
  );
  screenBack.click();
  await settle();
  assert.equal(session.index, 1);
  assert.equal(session.paths[session.index], "/goals/G1");
  assert.equal(findAction("back-list", goals)?.textContent, "← ホーム");
  click("back-list", goals);
  assert.equal(session.index, 0);
  assert.equal(session.paths.length, 3);

  elements.get("home-all-goals")!.click();
  await settle();
  click("goal-G1", goals);
  await settle();
  session.back(host);
  await settle();
  session.forward(host);
  await settle();
  assert.equal(findAction("back-list", goals)?.textContent, "← すべての Goal");
  click("task-G1-7", goals);
  await settle();
  assert.equal(elements.get("screen-navigation")!.hidden, false);
  assert.equal(screenBack.textContent, "← Goal 詳細");
  assert.equal(
    goals.querySelector(".crumbs")?.querySelector("button, a"),
    undefined,
  );
  screenBack.click();
  await settle();
  assert.equal(session.index, 2);
  assert.equal(session.paths.at(-1), "/tasks/G1-7");
  assert.equal(findAction("back-list", goals)?.textContent, "← すべての Goal");
  elements.get("workplace-menu-settings")!.click();
  await settle();
  assert.equal(screenBack.textContent, "← 戻る");
  screenBack.click();
  await settle();
  assert.equal(session.index, 2);
  assert.equal(session.paths.at(-1), "/settings/delegation");
  assert.equal(findAction("back-list", goals)?.textContent, "← すべての Goal");
  click("back-list", goals);
  await settle();
  assert.equal(goals.querySelector("h2")?.textContent, "すべての Goal");
  assert.equal(session.paths.length, 4);
  assert.equal(session.index, 1);
  screenBack.click();
  await settle();
  assert.equal(session.index, 0);

  elements.get("workplace-menu-improvements")!.click();
  await settle();
  elements.get("problem-list-open")!.click();
  await settle();
  assert.equal(screenBack.textContent, "← 改善と修理の記録");
  elements.get("workplace-menu-settings")!.click();
  await settle();
  screenBack.click();
  await settle();
  assert.equal(session.index, 2);
  assert.equal(elements.get("problem-list")!.hidden, false);
  assert.equal(screenBack.textContent, "← 改善と修理の記録");
  screenBack.click();
  await settle();
  assert.equal(elements.get("improvement-overview")!.hidden, false);
  assert.equal(session.index, 1);
  assert.equal(session.paths.length, 4);
  session.forward(host);
  await settle();
  assert.equal(screenBack.textContent, "← 改善と修理の記録");
  session.back(host);
  session.back(host);
  await settle();
  click("home-problem-list", elements.get("home-problems")!);
  await settle();
  assert.equal(screenBack.textContent, "← ホーム");
  screenBack.click();
  assert.equal(elements.get("home")!.hidden, false);
  assert.deepEqual(session.paths, ["/", "/problems"]);
  assert.equal(session.index, 0);
});

test("a reloaded Task returns to its Goal even when the Goal's parent is detached", async (t) => {
  const { click, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const session = sessionHistory(() => session.back(host));
  const goal = methods["goal.get"]({ id: "G1" });
  const task = methods["task.get"]({ id: "G1-7" });
  const goalView = { tab: "goals", goalId: goal.id } as const;
  const parent = {
    workplaceParent: "goals",
    workplaceParentDetached: true,
  } as const;
  session.history.push(viewState({ tab: "goals" }), "/goals");
  session.history.push(
    viewState(goalView, { workplaceParent: "goals" }),
    "/goals/G1",
  );
  session.history.push(viewState(goalView, parent), "/goals/G1");
  session.history.push(
    viewState(
      { ...goalView, taskId: task.id },
      { ...parent, workplaceSourceBack: true },
    ),
    "/tasks/G1-7",
  );
  const initialState = session.currentState();
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
    undefined,
    restoreView(initialState, "/tasks/G1-7"),
    initialState,
  );
  const screenBack = elements.get("screen-back")!;
  const goals = elements.get("goal-content")!;
  assert.equal(screenBack.textContent, "← Goal 詳細");
  host.connect();
  await settle();
  assert.equal(goals.querySelector("h1")?.visibleText, task.title);
  assert.equal(screenBack.textContent, "← Goal 詳細");
  assert.equal(
    goals.querySelector(".crumbs")?.querySelector("button, a"),
    undefined,
  );
  screenBack.click();
  await settle();
  assert.equal(goals.querySelector("h1")?.visibleText, goal.title);
  assert.equal(session.index, 2);
  click("back-list", goals);
  await settle();
  assert.equal(session.index, 2);
  assert.deepEqual(session.paths, [
    "/goals",
    "/goals/G1",
    "/goals",
    "/tasks/G1-7",
  ]);
});

test("direct links to settings, problems and Goal details return to home in place", (t) => {
  const { click, elements } = hostDocument(t);
  const session = sessionHistory(() => session.back(host));
  const host = createHostPanel(
    undefined,
    undefined,
    undefined,
    session.history,
    undefined,
    { tab: "goals", goalId: "direct" },
  );
  click("back-list", elements.get("goal-content")!);
  assert.equal(elements.get("home")!.hidden, false);
  assert.deepEqual(session.paths, ["/"]);
  host.restore(null, "/settings/display");
  elements.get("screen-back")!.click();
  assert.equal(elements.get("home")!.hidden, false);
  assert.deepEqual(session.paths, ["/"]);
  host.restore(null, "/problems");
  elements.get("screen-back")!.click();
  assert.equal(elements.get("home")!.hidden, false);
  assert.deepEqual(session.paths, ["/"]);
});

test("opening and closing settings repeatedly leaves one forward entry", (t) => {
  const { elements } = hostDocument(t);
  const session = sessionHistory(() => session.back(host));
  const host = createHostPanel(
    undefined,
    undefined,
    undefined,
    session.history,
  );
  for (let i = 0; i < 2; i++) {
    elements.get("workplace-menu-settings")!.click();
    elements.get("settings-display")!.click();
    elements.get("screen-back")!.click();
    assert.equal(elements.get("home")!.hidden, false);
    assert.equal(session.index, 0);
    assert.deepEqual(session.paths, ["/", "/settings/display"]);
  }
});

test("browser back and forward move between Goal list, Goal, Task, and home screens", async (t) => {
  const { click, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const requests: (keyof Methods)[] = [];
  const session = sessionHistory(() => session.back(host));
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        requests.push(method);
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
    undefined,
    { tab: "goals" },
  );
  const goals = elements.get("goal-content")!;
  host.connect();
  await settle();
  assert.deepEqual(session.screens(), [{ tab: "goals" }]);

  click("goal-G1", goals);
  await settle();
  const task = methods["goal.get"]({ id: "G1" }).tasks.find(
    ({ ref }) => ref === "G1-7",
  )!;
  click("task-G1-7", goals);
  await settle();
  assert.deepEqual(session.screens(), [
    { tab: "goals" },
    { tab: "goals", goalId: "goal-G1" },
    { tab: "goals", goalId: "goal-G1", taskId: task.id },
  ]);
  assert.deepEqual(session.paths, ["/goals", "/goals/G1", "/tasks/G1-7"]);
  const heading = () => goals.querySelector("h1")?.visibleText ?? "";
  assert.equal(heading(), task.title);

  session.back(host);
  await settle();
  assert.equal(heading(), methods["goal.get"]({ id: "G1" }).title);
  session.back(host);
  await settle();
  assert.ok(goals.find(({ dataset }) => dataset.focusKey === "goal-G1"));
  assert.equal(
    goals.find(({ dataset }) => dataset.focusKey === "back-list"),
    undefined,
  );
  session.forward(host);
  await settle();
  assert.equal(heading(), methods["goal.get"]({ id: "G1" }).title);
  // Moving through history never adds entries.
  assert.equal(session.screens().length, 3);
  assert.equal(session.index, 1);

  // A new screen after going back replaces the forward entries.
  host.show("home");
  await settle();
  host.show("home");
  host.show("home");
  elements.get("decision-history-open")!.dispatchEvent(new Event("click"));
  await settle();
  elements.get("problem-list-open")!.click();
  await settle();
  assert.deepEqual(session.screens(), [
    { tab: "goals" },
    { tab: "goals", goalId: "goal-G1" },
    { tab: "home" },
    { tab: "home", history: true },
    { tab: "improvements", problems: true },
  ]);
  session.back(host);
  assert.equal(elements.get("home")!.hidden, false);
  assert.equal(elements.get("decision-history-view")!.hidden, false);
  assert.equal(elements.get("decision-queue")!.hidden, true);
  session.back(host);
  assert.equal(elements.get("decision-history-view")!.hidden, true);
  assert.equal(elements.get("decision-queue")!.hidden, false);
  assert.equal(elements.get("screen-navigation")!.hidden, true);
  session.forward(host);
  session.forward(host);
  assert.equal(elements.get("problem-list")!.hidden, false);
  assert.equal(session.screens().length, 5);

  elements.get("workplace-more")!.click();
  elements.get("workplace-menu-settings")!.click();
  elements.get("settings-display")!.dispatchEvent(new Event("click"));
  assert.equal(elements.get("display-settings")!.hidden, false);
  assert.equal(host.closeSettings(), true);
  assert.deepEqual(session.paths, [
    "/goals",
    "/goals/G1",
    "/",
    "/history",
    "/problems",
    "/settings/display",
  ]);
  assert.equal(session.index, 4);
  assert.equal(elements.get("settings")!.hidden, true);
  session.back(host);
  assert.equal(elements.get("decision-history-view")!.hidden, false);
  session.forward(host);
  assert.equal(elements.get("problem-list")!.hidden, false);
  session.forward(host);
  assert.equal(elements.get("display-settings")!.hidden, false);
  elements.get("screen-back")!.click();
  assert.equal(elements.get("problem-list")!.hidden, false);
  assert.equal(session.screens().length, 6);
  assert.ok(!requests.includes("goal.discard"));
});

test("the home opens secondary screens that browser history can restore", (t) => {
  const { elements } = hostDocument(t);
  const session = sessionHistory();
  const host = createHostPanel(
    undefined,
    undefined,
    undefined,
    session.history,
  );
  const home = elements.get("home")!;
  const back = elements.get("screen-navigation")!;
  assert.equal(home.hidden, false);
  assert.equal(back.hidden, true);
  for (const [button, path, screen] of [
    ["home-all-goals", "/goals", "goals"],
    ["workplace-menu-improvements", "/improvements", "improvements"],
    ["workplace-menu-activity", "/activity", "activity"],
    ["workplace-menu-settings", "/settings/delegation", "settings"],
    ["history-search-open", "/history", "decision-history-view"],
  ] as const) {
    elements.get(button)!.click();
    assert.equal(session.paths[session.index], path);
    assert.equal(elements.get(screen)!.hidden, false);
    assert.equal(back.hidden, false);
    session.back(host);
    assert.equal(home.hidden, false);
    assert.equal(back.hidden, true);
    assert.equal(elements.get(screen)!.hidden, true);
    session.forward(host);
    assert.equal(elements.get(screen)!.hidden, false);
    session.back(host);
  }
});

test("a deep link keeps its screen before connecting and resolves refs and ids in place", async (t) => {
  const { elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const session = sessionHistory();
  const reads: string[] = [];
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        if (method === "goal.get" || method === "task.get")
          reads.push((params as { id: string }).id);
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
    undefined,
    { tab: "goals", goalId: "goal-G1" },
  );
  assert.deepEqual(session.paths, ["/goals/goal-G1"]);
  assert.deepEqual(reads, []);
  host.connect();
  await settle();
  assert.deepEqual(session.paths, ["/goals/G1"]);

  host.show({ tab: "goals", taskId: "G1-7" });
  assert.deepEqual(session.paths, ["/goals/G1", "/tasks/G1-7"]);
  const screenBack = elements.get("screen-back")!;
  assert.equal(screenBack.textContent, "← ホーム");
  await settle();
  const task = methods["task.get"]({ id: "G1-7" });
  assert.deepEqual(session.screens(), [
    { tab: "goals", goalId: "goal-G1" },
    { tab: "goals", taskId: task.id },
  ]);
  assert.deepEqual(session.paths, ["/goals/G1", "/tasks/G1-7"]);
  assert.equal(
    elements.get("goal-content")!.querySelector("h1")?.visibleText,
    task.title,
  );
  await host.refresh();
  assert.deepEqual(reads, ["goal-G1", "task-G94-1", "G1-7", task.id]);
  assert.equal(screenBack.textContent, "← Goal 詳細");
  screenBack.click();
  await settle();
  assert.deepEqual(session.paths, ["/goals/G1", "/goals/G1"]);
});

test("a host-check deep link keeps its path while deferring the proposal read", async (t) => {
  const { click, elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const id = "proposal-host-check-1";
  const { digest } = methods["proposal.get"]({ id });
  const initial = {
    tab: "home",
    hostCheck: { id, digest, back: { tab: "home" } },
  } as const;
  const session = sessionHistory();
  const requests: (keyof Methods)[] = [];
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      allowHostChecks: true,
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        requests.push(method);
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
    undefined,
    initial,
  );
  const detail = elements.get("host-check-detail")!;
  const path = `/host-checks/${id}/${digest}`;
  assert.deepEqual(session.paths, [path]);
  assert.ok(detail.hidden);
  assert.equal(requests.length, 0);
  host.connect();
  host.show(initial);
  await settle();
  assert.equal(detail.hidden, false);
  assert.ok(requests.includes("proposal.get"));
  assert.deepEqual(session.paths, [path]);
  click("host-check:back", detail);
  assert.deepEqual(session.paths, ["/"]);
});

test("browser history falls back to home for unknown screens and Goal list for missing records", async (t) => {
  const { elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const session = sessionHistory();
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
  );
  const goals = elements.get("goal-content")!;
  host.connect();
  await settle();
  elements.get("problem-list-open")!.click();
  await settle();
  for (const state of [
    null,
    { workplaceView: { tab: "settings" } },
    { workplaceView: { tab: "goals", goalId: "has space" } },
  ]) {
    elements.get("problem-list-open")!.click();
    host.restore(state);
    await settle();
    await settle();
    assert.equal(elements.get("home")!.hidden, false, JSON.stringify(state));
    assert.deepEqual(session.screens().at(session.index), { tab: "home" });
  }
  for (const workplaceView of [
    { tab: "goals", goalId: "goal-missing" },
    { tab: "goals", goalId: "goal-G1", taskId: "task-missing" },
    { tab: "goals", goalId: "<script>" },
  ]) {
    host.restore({ workplaceView });
    await settle();
    await settle();
    assert.deepEqual(session.screens().at(session.index), { tab: "goals" });
    assert.equal(
      goals.find(({ dataset }) => dataset.focusKey === "back-list"),
      undefined,
    );
    assert.ok(goals.find(({ dataset }) => dataset.focusKey === "goal-G1"));
  }

  // A restored screen that has loaded is not replaced when its Goal goes away.
  host.restore({ workplaceView: { tab: "goals", goalId: "goal-G2" } });
  await settle();
  await settle();
  assert.ok(goals.find(({ dataset }) => dataset.focusKey === "back-list"));
  const get = methods["goal.get"];
  methods["goal.get"] = () => {
    throw new Error("not-found");
  };
  await host.refresh();
  await settle();
  methods["goal.get"] = get;
  assert.ok(goals.find(({ dataset }) => dataset.focusKey === "back-list"));
  assert.match(goals.visibleText, /取得できませんでした/);
});

test("browser back cancels a pending confirmation without answering it", async (t) => {
  const { click, findAction, elements, inbox } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  methods["goal.get"]({ id: "G3" }).discardWithoutPr = true;
  const requests: (keyof Methods)[] = [];
  const session = sessionHistory();
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      allowHostChecks: true,
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        requests.push(method);
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
  );
  const goals = elements.get("goal-content")!;
  host.show("goals");
  host.connect();
  await settle();
  click("goal-G3", goals);
  await settle();
  chooseOperation(goals, "Goal", "Goal を取り消す");
  click("discard-nopr:goal-G3", goals);
  await settle();
  assert.ok(findAction("discard-nopr:goal-G3:confirm", goals));
  session.back(host);
  await settle();
  session.forward(host);
  await settle();
  assert.equal(findAction("discard-nopr:goal-G3:confirm", goals), undefined);
  assert.equal(goals.querySelector("[data-operator-confirming]"), undefined);

  elements.get("home")!.append(inbox);
  host.show("home");
  await settle();
  const card = methods["inbox.list"]({}).find(
    (item) => "answer" in item && item.answer.kind !== "host-check",
  )!;
  const decline = `reject:${card.id}`;
  const confirming = () =>
    findAction(decline, inbox)?.getAttribute("aria-expanded") === "true";
  click(decline, inbox);
  assert.ok(confirming());
  session.back(host);
  await settle();
  assert.equal(confirming(), false);
  session.forward(host);
  await settle();
  assert.equal(confirming(), false);

  const check = methods["inbox.list"]({}).find(
    (item) => "answer" in item && item.answer.kind === "host-check",
  )!;
  assert.ok("answer" in check);
  const entry = {
    tab: "home" as const,
    hostCheck: {
      id: check.answer.id,
      digest: check.answer.digest,
      back: { tab: "home" as const },
    },
  };
  const detail = elements.get("host-check-detail")!;
  assert.ok(!requests.includes("proposal.answer"));

  // A check that changed since its entry was made offers no approval.
  session.back(host);
  await settle();
  host.restore({
    workplaceView: {
      ...entry,
      hostCheck: { ...entry.hostCheck, digest: "b".repeat(64) },
    },
  });
  await settle();
  assert.equal(detail.hidden, false);
  assert.equal(
    findAction(`host-check:approve:${check.answer.id}`, detail),
    undefined,
  );
  assert.match(detail.visibleText, /内容が変わりました/);

  // An answered check replaces its own entry instead of adding another.
  session.history.push({ workplaceView: entry }, "/");
  host.restore({ workplaceView: entry });
  await settle();
  assert.deepEqual(session.screens().at(session.index), entry);
  const before = session.screens().length;
  click(`host-check:reject:${check.answer.id}`, detail);
  await settle();
  assert.ok(requests.includes("proposal.answer"));
  assert.equal(session.screens().length, before);
  assert.deepEqual(session.screens().at(session.index), { tab: "home" });
});

test("failed Goal rows have status only and detail keeps the failure actions", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  t.after(() => host.disconnect());
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  for (const ref of ["G32", "G31", "G26", "G27", "G28", "G4"]) {
    const row = findAction(`goal-${ref}`, goals)!;
    assert.match(
      row.querySelector(".goal-list-status")?.textContent ?? "",
      /停止中/,
    );
    assert.equal(row.querySelector("button, a"), undefined);
  }
  click("goal-G28", goals);
  await settle();
  assert.equal(findAction("retry:task-G28-1", goals), undefined);
  assert.ok(findAction("failure-detail:task-G28-1", goals));
  host.show({ tab: "goals", goalId: "goal-G27" });
  await settle();
  const wait = findAction("failure-wait:task-G27-1", goals);
  assert.ok(wait?.disabled);
  assert.match(
    wait.getAttribute("aria-label") ?? "",
    /Task の詳細で状況を確認してください/,
  );
  host.show({ tab: "improvements", problems: true });
  await settle();
  const problems = elements.get("problem-content")!;
  assert.equal(findAction("retry:task-G28-1", problems), undefined);
  assert.ok(findAction("failure-detail:task-G28-1", problems));
});

test("Task detail shows the record by attempt with text-only Concierge reasons and output", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "G31-1" });
  const reason = "<img src=x onerror=alert(1)> scope fixed";
  const concierge = task.timeline.attempts[2]!.events[0]!;
  concierge.reason = reason;
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  click(task.goalId, goals);
  await settle();
  click(task.id, goals);
  await settle();

  const record = goals.querySelector(".task-record")!;
  assert.equal(record.getAttribute("aria-label"), "記録");
  const toggles = record.querySelectorAll("button.record-attempt");
  assert.deepEqual(
    toggles.map((toggle) => toggle.getAttribute("aria-expanded")),
    ["true", "false", "false", "false"],
  );
  assert.ok(toggles[0]!.visibleText.includes("4 回目"));
  assert.ok(toggles[0]!.visibleText.includes("あなた · 上限を超えて"));
  assert.ok(toggles[2]!.visibleText.includes("Concierge"));
  assert.ok(toggles[3]!.visibleText.includes("置き換えで登録"));
  const lists = record.querySelectorAll("ol.record-events");
  assert.deepEqual(
    lists.map(({ hidden }) => hidden),
    [false, true, true, true],
  );
  // The failing event is bold, its dot red, and has a text equivalent.
  const failed = lists[0]!
    .querySelectorAll("span.record-dot")
    .find((dot) => dot.dataset.tone === "failed")!;
  const event = failed.parent!;
  assert.ok(event.querySelector("p.strong"));
  assert.ok(event.textContent.includes("失敗: "));
  const output = event.querySelector("details.record-details")!;
  assert.match(output.querySelector("summary")!.textContent, /最後の 4 行/);
  assert.match(output.querySelector("pre")!.textContent, /Cannot stat/);
  // Expanding an older attempt shows the Concierge reason as text only.
  toggles[2]!.dispatchEvent(new Event("click"));
  assert.equal(toggles[2]!.getAttribute("aria-expanded"), "true");
  assert.equal(lists[2]!.hidden, false);
  assert.ok(lists[2]!.visibleText.includes(reason));
  assert.equal(record.querySelector("img"), undefined);
  // Only status icons and dots carry the failure color, never the text.
  assert.equal(record.querySelectorAll(".danger").length, 0);
});

test("a single-attempt Task record lists its events without attempt groups", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "G1-1" });
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const goals = elements.get("goal-content")!;
  click(task.goalId, goals);
  await settle();
  click(task.id, goals);
  await settle();
  const record = goals.querySelector(".task-record")!;
  assert.equal(record.querySelectorAll("button.record-attempt").length, 0);
  assert.equal(
    record.querySelectorAll("li.record-event").length,
    task.timeline.attempts[0]!.events.length,
  );
  assert.ok(!record.visibleText.includes("回ごと"));
});

test("Goal detail shows when the record could not be read", async (t) => {
  const { elements, click } = hostDocument(t);
  const goal = fixtureGoal("goal-1", "G1");
  goal.record = { entries: [], unavailable: true };
  const host = createHostPanel(goalChannel([goal]));
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  click(goal.id, goals);
  await settle();
  const record = goals.querySelector(".goal-record")!;
  assert.match(record.visibleText, /記録を読めませんでした/);
  assert.doesNotMatch(record.visibleText, /まだ出来事はありません。/);
  assert.equal(record.querySelector("ol"), undefined);
});

test("Goal detail renders record events, screened reasons, and a Task link", async (t) => {
  const { elements, click } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "G31-1" });
  const goal = methods["goal.get"]({ id: task.goalId });
  const reason = "<img src=x onerror=alert(1)> 作業範囲を確認";
  goal.record = {
    earlierEventsOmitted: true,
    entries: [
      {
        at: new Date().toISOString(),
        tone: "failed",
        text: `${task.ref} が停止した`,
        taskRef: task.ref,
        note: "作業範囲を超過",
      },
      {
        at: new Date(2020, 10, 28, 14, 52).toISOString(),
        tone: "concierge",
        text: "Concierge が操作した",
        reason,
      },
      {
        at: new Date(2020, 10, 27, 10).toISOString(),
        tone: "concierge",
        text: "Concierge が判断した",
        reasonWithheld: true,
      },
    ],
  };
  const taskReads: string[] = [];
  const session = sessionHistory();
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        if (method === "task.get")
          taskReads.push((params as { id: string }).id);
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
  );
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  click(goal.id, goals);
  await settle();

  const detail = goals.querySelector(".goal-detail")!;
  const record = detail.querySelector(".goal-record")!;
  assert.equal(record.getAttribute("aria-label"), "記録");
  assert.equal(record.closest("details")?.open, false);
  openWorkFold(goals, `goal-record:${goal.id}`);
  const [failed, concierge, withheld] =
    record.querySelectorAll("li.record-event");
  assert.match(failed!.querySelector("time")!.textContent, /^\d\d:\d\d$/);
  assert.equal(concierge!.querySelector("time")!.textContent, "11/28 14:52");
  assert.equal(failed!.querySelector(".record-dot")!.dataset.tone, "failed");
  assert.equal(concierge!.querySelector(".record-dot")!.textContent, "✦");
  assert.match(failed!.querySelector("p.strong")!.textContent, /失敗: /);
  assert.match(failed!.visibleText, /作業範囲を超過/);
  const reasons = concierge!.querySelector("details.record-details")!;
  assert.ok(!reasons.visibleText.includes(reason));
  reasons.open = true;
  assert.ok(reasons.visibleText.includes(reason));
  assert.equal(record.querySelector("img"), undefined);
  assert.match(
    withheld!.visibleText,
    /理由は秘密情報の可能性があるため伏せました/,
  );
  assert.match(record.visibleText, /これより前の出来事は省略しました/);
  const link = failed!.querySelector("a.record-link")!;
  assert.equal(link.textContent, task.ref);
  assert.equal(link.getAttribute("href"), `/tasks/${task.ref}`);
  const hrefView = viewFromPath(link.getAttribute("href")!);
  const previousReads = taskReads.length;
  assert.equal(
    link.dispatchEvent(
      Object.assign(new Event("click", { cancelable: true }), { button: 1 }),
    ),
    true,
  );
  assert.equal(taskReads.length, previousReads);
  assert.equal(
    link.dispatchEvent(new Event("click", { cancelable: true })),
    false,
  );
  await settle();
  assert.deepEqual(taskReads.slice(previousReads), [task.id]);
  const clicked = session.screens().at(-1);
  assert.deepEqual(clicked, { tab: "goals", goalId: goal.id, taskId: task.id });
  assert.equal(
    methods["task.get"]({ id: hrefView!.taskId! }).id,
    clicked?.taskId,
  );
  assert.ok(goals.querySelector(".task-record"));
});

test("Goal list refreshes row timestamps from recent events", async (t) => {
  const { elements } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const task = methods["task.get"]({ id: "G31-1" });
  const goal = methods["goal.get"]({ id: task.goalId });
  const at = new Date().toISOString();
  let recent: Methods["goal.recent"]["result"] = { entries: [] };
  const requests: (keyof Methods)[] = [];
  const session = sessionHistory();
  const host = createHostPanel(
    {
      socket: { readyState: 1 },
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        requests.push(method);
        if (method === "goal.recent") return recent as Methods[M]["result"];
        return methods[method](params);
      },
    } as unknown as WorkplaceChannel,
    undefined,
    undefined,
    session.history,
  );
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  const time = () =>
    goals
      .querySelectorAll(".goal-list-row")
      .find(({ dataset }) => dataset.goalRef === goal.ref)!
      .querySelector("time")!;
  assert.equal(time().title, "登録");
  recent = {
    entries: [
      {
        goalRef: goal.ref,
        taskRef: task.ref,
        at,
        tone: "failed",
        text: `${task.ref} の検証で失敗した`,
      },
    ],
  };
  await host.refresh(false);
  assert.equal(time().title, "最近の出来事");
  assert.equal(time().textContent, "たった今");
  assert.ok(!goals.querySelector(".goal-record"));
  assert.equal(requests.filter((method) => method === "goal.recent").length, 2);
});

test("Problems counts only failures and holds without a question", async (t) => {
  const { elements, click } = hostDocument(t);
  const goal = fixtureGoal("held-goal", "G22");
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  const drafts: string[] = [];
  const base = {
    at: failure.at,
    goalId: goal.id,
    goalRef: goal.ref,
  };
  const goalHold = {
    ...base,
    ref: goal.ref,
    taskId: null,
    taskRef: null,
    title: "範囲を決める",
    detail: "ワークフロー v2 の保留 (needs-human)",
    kind: "goal-v2-held",
    code: "needs-human",
    holdInboxId: "goal-v2-held:planner",
  } as const;
  const taskHold = {
    ...base,
    taskId: "held-task",
    taskRef: "G22-1",
    ref: "G22-1",
    title: "依存を調べる",
    kind: "task-v2-held",
    code: "env-missing",
    detail: "ワークフロー v2 の保留 (env-missing)",
  } as const;
  const problems: Problem[] = [
    goalHold,
    taskHold,
    { ...failure, code: "old-failure-code" },
  ];
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "problem.list") return problems as Methods[M]["result"];
    if (method === "concierge.draft") {
      drafts.push((params as Methods["concierge.draft"]["params"]).text);
      return { queued: false } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  elements.get("problem-list-open")!.click();
  await settle();
  const content = elements.get("problem-content")!;
  const cards = content.querySelectorAll("article");
  assert.equal(cards.length, 2);
  assert.equal(
    elements.get("problem-list-open")!.textContent,
    "記録を見る（2 件）›",
  );
  assert.doesNotMatch(content.visibleText, /範囲を決める/);
  const [taskCard, failureCard] = cards;
  const taskLabel = failureGuide(taskHold.code).summary;
  assert.equal(
    taskCard?.querySelector(".chip.attention")?.title,
    `保留 · ${taskLabel}`,
  );
  assert.doesNotMatch(taskCard!.visibleText, /✕|失敗|needs-human/);
  assert.equal(
    failureCard?.querySelector(".chip.danger")?.title,
    "失敗（コード: old-failure-code）",
  );

  click(`consult:${taskHold.taskId}`, content);
  click(`consult:${failure.taskId}`, content);
  await settle();
  assert.deepEqual(drafts, [
    `G22-1「依存を調べる」が止まっています（${taskLabel}）。理由を調べて、次にどうするか提案してください。`,
    "G10-1「README の例を直す」が失敗（コード: old-failure-code）で失敗しました。原因を調べて、次にどうするか提案してください。",
  ]);

  problems.push({
    ...base,
    kind: "path-violation",
    taskId: taskHold.taskId,
    taskRef: taskHold.taskRef,
    ref: taskHold.ref,
    title: taskHold.title,
    detail: "パス違反で実行が拒否されました。",
  });
  await host.refresh();
  const mixed = content.querySelectorAll("article")[0]!;
  assert.equal(mixed.querySelector(".chip.danger")?.title, "パス違反");
  assert.ok(mixed.visibleText.includes(`保留 · ${taskLabel}`));
  const hold = mixed
    .querySelector(".hold-consultation")!
    .querySelector("button")!;
  click(hold.dataset.focusKey!, mixed);
  await settle();
  assert.equal(drafts.at(-1), drafts[0]);
});

test("Problems shows legacy records on a v2 Goal without actions or failure indicators", async (t) => {
  const { elements, click } = hostDocument(t);
  const goal = fixtureGoal("legacy-records", "G22");
  goal.turn = { owner: "ai", reason: { kind: "planning" } };
  goal.publish.taskPullRequests = true;
  const problem = {
    kind: "legacy-records-on-v2",
    workflowVersion: "v2",
    goalId: goal.id,
    goalRef: goal.ref,
    ref: goal.ref,
    at: goal.createdAt,
    taskId: null,
    taskRef: null,
    title: "",
    detail: "v2 の Goal に旧い提案・PR の記録が残っている",
  } as const satisfies Problem;
  assert.ok(validTaskChanges("problem.list", [problem]));
  assert.equal(
    validTaskChanges("problem.list", [{ ...problem, canRetry: false }]),
    false,
  );
  assert.equal(
    validTaskChanges("problem.list", [
      { ...problem, title: "Legacy PR title" },
    ]),
    false,
  );

  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  const drafts: string[] = [];
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "problem.list") return [problem] as Methods[M]["result"];
    if (method === "concierge.draft")
      drafts.push((params as Methods["concierge.draft"]["params"]).text);
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.show("goals");
  host.connect();
  await settle();
  const goals = elements.get("goal-content")!;
  click(goal.id, goals);
  await settle();
  assert.ok(goals.querySelector(".goal-detail"));
  assert.equal(goals.querySelector(".work-attention"), undefined);
  assert.doesNotMatch(goals.visibleText, /失敗|停止中|あなたの番/);

  elements.get("problem-list-open")!.click();
  await settle();
  const cards = elements.get("problem-content")!.querySelectorAll("article");
  assert.equal(cards.length, 1);
  const [card] = cards;
  assert.equal(card!.querySelector(".ref")?.textContent, goal.ref);
  assert.equal(card!.querySelector("p")?.visibleText, problem.detail);
  assert.equal(card!.querySelectorAll("button").length, 0);
  assert.equal(card!.querySelectorAll("a").length, 0);
  assert.equal(card!.querySelector(".chip.danger"), undefined);
  assert.doesNotMatch(card!.visibleText, /失敗|相談|再試行|取り下げ|置き換え/);
  assert.deepEqual(drafts, []);
});

test("Problems shows one Task card for a failure and a v2 hold with separate consultations", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const taskFailure = { ...failure, code: "old-failure-code" };
  const { at, goalId, goalRef, taskId, taskRef, ref, title } = taskFailure;
  assert.ok(goalId && goalRef && taskId);
  const goal = fixtureGoal(goalId, goalRef);
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  const taskHold = {
    at,
    goalId,
    goalRef,
    taskId,
    taskRef,
    ref,
    title,
    kind: "task-v2-held",
    code: "env-missing",
    detail: "ワークフロー v2 の保留 (env-missing)",
  } as const;
  const secondHold = {
    ...taskHold,
    code: "executor-question",
    detail: "Executor の質問",
  };
  const problems: Problem[] = [taskHold, taskFailure, secondHold];
  const drafts: string[] = [];
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "problem.list") return problems as Methods[M]["result"];
    if (method === "concierge.draft") {
      drafts.push((params as Methods["concierge.draft"]["params"]).text);
      return { queued: false } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  elements.get("problem-list-open")!.click();
  await settle();

  const cards = elements.get("problem-content")!.querySelectorAll("article");
  assert.equal(cards.length, 1);
  const card = cards[0]!;
  const reasonChip = card.querySelector(".card-top")?.querySelector(".chip");
  assert.equal(reasonChip?.title, "失敗（コード: old-failure-code）");
  assert.equal(reasonChip?.className, "chip danger");
  const holdLabel = failureGuide(taskHold.code).summary;
  assert.ok(
    card
      .querySelectorAll(".reason")
      .some(({ visibleText }) => visibleText.includes(`保留 · ${holdLabel}`)),
  );

  const holdButtons = card
    .querySelectorAll(".hold-consultation")
    .map((row) => row.querySelector("button")!);
  const keys = holdButtons.map((button) => button.dataset.focusKey!);
  assert.equal(new Set(keys).size, 2);
  for (const button of holdButtons) {
    assert.equal(button.textContent, "保留について Concierge に相談");
    assert.ok(button.closest(".reason"));
  }
  click(`consult:${taskId}`, card);
  for (const key of keys) click(key, card);
  await settle();
  assert.equal(drafts.length, 3);
  assert.match(drafts[0]!, /old-failure-code）で失敗しました/);
  assert.match(drafts[1]!, /止まっています/);
  assert.match(drafts[2]!, /Executor の質問/);
  assert.notEqual(drafts[1], drafts[2]);

  problems.splice(0, problems.length, taskFailure, {
    ...secondHold,
    holdInboxId: `task-v2-held:${taskId}:42`,
  });
  await host.refresh();
  const failureOnly = elements
    .get("problem-content")!
    .querySelectorAll("article");
  assert.equal(failureOnly.length, 1);
  assert.equal(
    elements.get("problem-list-open")!.textContent,
    "記録を見る（1 件）›",
  );
  assert.equal(
    failureOnly[0]!.querySelector(".chip.danger")?.title,
    reasonChip.title,
  );
  assert.doesNotMatch(failureOnly[0]!.visibleText, /保留|Executor の質問/);
  assert.ok(!failureOnly[0]!.querySelector(".hold-consultation"));

  assert.equal(findAction(`retry:${taskId}`, failureOnly[0]!), undefined);
});

test("a held Goal shows the Planner question and opens the decision editor", async (t) => {
  const { inbox, elements, click, findAction } = hostDocument(t);
  const text = `criterion-7 はどの案にしますか？\nA. 現状維持\nB. 新仕様\nC. 保留\n\n推奨: A\n${"互換性を維持します。".repeat(25)}`;
  const ask = {
    text,
    invocationId: "planner-invocation",
    holdEventId: "hold-1",
    noteVersion: 2,
  };
  const goal: GoalDetail = {
    ...fixtureGoal("goal-22", "G22"),
    plannerAsk: ask,
    goalNote: {
      goalId: "goal-22",
      version: 2,
      digest: "d".repeat(64),
      sections: {
        "purpose-acceptance": [
          {
            provenance: {
              writer: "human",
              trust: "canonical",
              timestampMs: 0,
              taskId: null,
              executionId: null,
              sourceRecordId: "proposal-ref",
            },
            purpose: "仕様の確認",
            acceptance: [{ id: "criterion-7", text: "互換性を維持する" }],
          },
        ],
        decisions: [],
        qa: [],
        "plan-rationale": [],
        "findings-handoff": [],
        "settled-review-findings": [],
      },
    },
  };
  const item = {
    id: "goal-v2-held:current",
    kind: "goal-v2-held",
    weight: "action",
    state: "open",
    at: "2026-11-26T00:00:00Z",
    subject: { goalId: goal.id, goalRef: goal.ref },
    title: "Goal G22 が止まっています（人の判断待ち）",
    next: "Goal 詳細で理由を確認してください。",
  } satisfies PanelInboxItem;
  const problem = {
    at: item.at,
    goalId: goal.id,
    goalRef: goal.ref,
    ref: goal.ref,
    taskId: null,
    taskRef: null,
    title: goal.title,
    detail: "ワークフロー v2 の保留 (needs-human)",
    kind: "goal-v2-held",
    code: "needs-human",
    holdInboxId: "goal-v2-held:older",
    plannerAsk: ask,
  } satisfies Methods["problem.list"]["result"][number];
  let problems: Methods["problem.list"]["result"] = [problem];
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return [item] as Methods[M]["result"];
    if (method === "problem.list") return problems as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  assert.doesNotMatch(inbox.visibleText, /Planner からの質問/);

  problems = [{ ...problem, holdInboxId: item.id }];
  await host.refresh();
  assert.match(inbox.visibleText, /質問 · Goal（Planner）.*仕様の選択/);
  assert.equal(
    elements.get("home-decisions-heading")!.textContent,
    "あなたの判断（1 件）",
  );
  assert.equal(elements.get("repair-records")!.hidden, true);
  assert.ok(!inbox.visibleText.includes(text));
  click(`detail:${item.id}`, inbox);
  const full = elements.get("home")!.querySelector(".decision-evidence")!;
  assert.equal(full.querySelector(".planner-ask-text")?.textContent, text);
  assert.ok(full.visibleText.includes(text));

  problems = [
    { ...problem, holdInboxId: item.id, plannerAsk: { withheld: true } },
  ];
  await host.refresh();
  assert.match(
    inbox.visibleText,
    /Planner の質問は認証情報の検査で非表示にしました/,
  );
  assert.doesNotMatch(inbox.textContent, /A\. 現状維持/);

  problems = [
    { ...problem, holdInboxId: item.id, plannerAsk: { unavailable: true } },
  ];
  await host.refresh();
  assert.match(
    inbox.visibleText,
    /Goal 詳細のメモ（plan-rationale）で Planner の質問を確認してください/,
  );

  problems = [{ ...problem, holdInboxId: item.id }];
  await host.refresh();
  assert.equal(
    findAction(`planner-decision:${item.id}`)?.textContent,
    "判断をメモに書く",
  );
  click(`planner-decision:${item.id}`);
  await settle();
  const detail = elements.get("goal-content")!;
  assert.match(detail.visibleText, /Planner からの質問/);
  assert.equal(detail.querySelector(".planner-ask-text")?.textContent, text);
  const editor = findAction(`goal-note-decision:${goal.id}`, detail)!;
  assert.equal(editor.tag, "textarea");
  assert.equal(document.activeElement, editor);
  assert.equal(
    findAction(`goal-note-edit:${goal.id}`, detail)?.parent?.open,
    true,
  );
  assert.equal(findAction(`goal-note:${goal.id}`, detail)?.parent?.open, true);
});

test("a structured Planner ask fills decision drafts without submitting and preserves edits on refresh", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const goal = fixtureGoal("goal-22", "G22");
  const criterionIds = ["criterion-7", "criterion-8"];
  goal.goalNote = {
    goalId: goal.id,
    version: 2,
    digest: "d".repeat(64),
    sections: {
      "purpose-acceptance": [
        {
          provenance: {
            writer: "human",
            trust: "canonical",
            timestampMs: 0,
            taskId: null,
            executionId: null,
            sourceRecordId: "proposal-ref",
          },
          purpose: "仕様の確認",
          acceptance: criterionIds.map((id) => ({
            id,
            text: "互換性を維持する",
          })),
        },
      ],
      decisions: [],
      qa: [],
      "plan-rationale": [],
      "findings-handoff": [],
      "settled-review-findings": [],
    },
  };
  goal.plannerAsk = {
    text: "仕様の範囲を決めてください。",
    invocationId: "planner-invocation",
    holdEventId: "hold-1",
    noteVersion: 2,
    criteria: criterionIds.map((id) => ({ id, text: "互換性を維持する" })),
    structured: {
      question: "どこまで変更しますか？",
      options: [
        { label: "A", text: "現状維持" },
        { label: "B", text: "<新仕様>" },
      ],
      recommended: { label: "A", reason: "互換性を維持できます。" },
      criterionIds,
    },
  };
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  const calls: (keyof Methods)[] = [];
  const edits: unknown[] = [];
  channel.request = async (method, params) => {
    calls.push(method);
    if (method === "goal.editNote") edits.push(params);
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const detail = elements.get("goal-content")!;
  click(goal.id, detail);
  await settle();
  openWorkFold(detail, `goal-info:${goal.id}`);
  openWorkFold(detail, `goal-note:${goal.id}`);
  openWorkFold(detail, `goal-note-edit:${goal.id}`);
  assert.match(
    detail.visibleText,
    /仕様の範囲を決めてください。.*どこまで変更しますか？/,
  );
  assert.match(detail.visibleText, /A — 現状維持.*B — <新仕様>/);
  assert.match(
    detail.visibleText,
    /criterion-7 — 互換性を維持する.*criterion-8 — 互換性を維持する/,
  );
  assert.match(detail.visibleText, /判断に条件 ID を書かない場合/);
  assert.match(
    detail.visibleText,
    /Planner のおすすめ: A\s+互換性を維持できます。/,
  );
  assert.match(
    detail.visibleText,
    /おすすめは参考情報です。決めるのは人です。/,
  );

  const editor = () => findAction(`goal-note-decision:${goal.id}`, detail)!;
  const original = editor();
  assert.equal(original.value, "criterion-7: \ncriterion-8: ");
  const change = () =>
    detail.find(
      (node) =>
        node.tag === "select" &&
        node.children.some((option) => option.textContent === "仕様"),
    )!;
  change().value = "scope";
  change().dispatchEvent(new Event("change"));
  const option = detail.find(
    (node) =>
      node.tag === "button" && node.textContent === "「B」を下書きに入れる",
  )!;
  const requestCount = calls.length;
  const submit = detail.find(
    (node) => node.tag === "button" && node.textContent === "人の判断を記録",
  )!;
  assert.equal(submit.disabled, true);
  submit.dispatchEvent(new Event("click"));
  option.dispatchEvent(new Event("click"));
  await settle();
  assert.equal(calls.length, requestCount);
  assert.equal(change().value, "scope");
  assert.equal(document.activeElement, original);
  assert.equal(submit.disabled, false);
  assert.equal(original.value, "criterion-7: \ncriterion-8: \nB: <新仕様>");

  for (const draft of ["criterion-7: 人が書いた判断", ""]) {
    const previous = editor();
    previous.value = draft;
    previous.dispatchEvent(new Event("input"));
    goal.goalNote = { ...goal.goalNote, version: goal.goalNote.version + 1 };
    await host.refresh();
    assert.notEqual(editor(), previous);
    assert.equal(editor().value, draft);
    assert.equal(change().value, "scope");
  }

  const button = (text: string) =>
    detail.find((node) => node.tag === "button" && node.textContent === text)!;
  button("「B」を下書きに入れる").dispatchEvent(new Event("click"));
  assert.equal(editor().value, "B: <新仕様>");
  editor().value = "criterion-7:\ncriterion-8: ";
  editor().dispatchEvent(new Event("input"));
  assert.equal(button("人の判断を記録").disabled, true);

  // A new Planner ask replaces the previous ask's draft with its own prefill.
  goal.plannerAsk = {
    ...goal.plannerAsk,
    invocationId: "planner-invocation-2",
    holdEventId: "hold-2",
    criteria: [{ id: "criterion-8", text: "互換性を維持する" }],
    structured: {
      ...goal.plannerAsk.structured!,
      criterionIds: ["criterion-8"],
    },
  };
  await host.refresh();
  assert.equal(editor().value, "criterion-8: ");
  const decision = { text: "現状維持を選びます。", change: "implementation" };
  const submitDecision = async () => {
    change().value = decision.change;
    editor().value = decision.text;
    editor().dispatchEvent(new Event("input"));
    button("人の判断を記録").dispatchEvent(new Event("click"));
    await settle();
  };
  const params = {
    id: goal.id,
    version: goal.goalNote!.version,
    edit: decision,
  };
  await submitDecision();
  assert.deepEqual(edits.pop(), {
    ...params,
    answeredAsk: {
      invocationId: "planner-invocation-2",
      holdEventId: "hold-2",
      noteVersion: 2,
    },
  });
  for (const plannerAsk of [
    { withheld: true },
    { unavailable: true },
    {
      text: "旧形式の質問",
      invocationId: "legacy",
      holdEventId: "hold-3",
      noteVersion: 2,
    },
  ] as const) {
    goal.plannerAsk = plannerAsk;
    await host.refresh();
    await submitDecision();
    assert.deepEqual(edits.pop(), params);
  }
});

test("Goal note shows canonical provenance, completion evidence and operator controls", async (t) => {
  decisionDocument(t);
  const goal = fixtureGoal("goal", "G1");
  const provenance = {
    writer: "human",
    trust: "canonical",
    timestampMs: 0,
    taskId: null,
    executionId: null,
    sourceRecordId: "proposal-ref",
  } as const;
  const edits: unknown[] = [];
  let clears = 0;
  const nodes = goalNoteSection(
    {
      ...goal,
      goalBoundaryHeld: true,
      goalBoundaryHoldReason: "scan-incomplete",
      goalNote: {
        goalId: goal.id,
        version: 3,
        digest: "d".repeat(64),
        sections: {
          "purpose-acceptance": [
            {
              provenance,
              purpose: "Explain setup",
              acceptance: [{ id: "criterion-1", text: "Show a local example" }],
            },
          ],
          decisions: [],
          qa: [],
          "plan-rationale": [],
          "findings-handoff": [],
          "settled-review-findings": [],
        },
      },
      completionEvidence: {
        main: "main-commit",
        noteVersion: 3,
        executionId: "execution",
        invocationId: "invocation",
        triggerEventId: "event",
        evidence: [
          {
            criterionId: "criterion-1",
            refs: [{ kind: "check-run", id: "check-ref" }],
          },
        ],
      },
    },
    async (edit) => edits.push(edit),
    async () => {
      clears++;
    },
  ) as unknown as TestElement[];
  const root = new TestElement("div");
  root.append(...nodes);
  assert.match(root.textContent, /Goal ノート · v3/);
  assert.match(root.textContent, /境界保留 · scan-incomplete/);
  assert.match(root.textContent, /"trust": "canonical"/);
  assert.match(root.textContent, /proposal-ref/);
  assert.match(root.textContent, /check-run check-ref/);
  root
    .find(
      (node) =>
        node.textContent === "目的・受け入れ条件を保存" &&
        node.tag === "button",
    )
    ?.dispatchEvent(new Event("click"));
  root
    .find(
      (node) =>
        node.textContent.includes("境界保留を解除") && node.tag === "button",
    )
    ?.dispatchEvent(new Event("click"));
  assert.deepEqual(edits, [
    { purpose: "Explain setup", acceptance: ["Show a local example"] },
  ]);
  assert.equal(clears, 1);
});

test("v2 Goal discard requires the typed ref and shows pending withdrawal", async (t) => {
  const { click, findAction, elements } = hostDocument(t);
  const goal: GoalDetail = {
    ...fixtureGoal("v2-discard", "G14"),
    turn: { owner: "human", reason: { kind: "approvals", count: 1 } },
    v2Discard: { tasks: 2 },
  };
  goal.publish.taskPullRequests = true;
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  const requests: unknown[] = [];
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "goal.discard") {
      requests.push(params);
      goal.status = "discarding";
      goal.turn = { owner: "ai", reason: { kind: "discarding" } };
      delete goal.v2Discard;
      return {
        id: goal.id,
        ref: goal.ref,
        status: "discarding",
      } as Methods[M]["result"];
    }
    if (method === "inbox.list" && goal.status === "discarding")
      return [] as Methods[M]["result"];
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  elements.get("workplace-menu-goals")!.dispatchEvent(new Event("click"));
  await settle();
  const root = elements.get("goal-content")!;
  click(goal.id, root);
  await settle();
  const { menu, trigger } = operationsMenu(root, "Goal");
  assert.doesNotMatch(
    menu.visibleText,
    /ベースを更新|書き出し|PR を作る|PR を閉じる/,
  );
  trigger.click();
  const discard = `discard-v2:${goal.id}`;
  click(discard, root);
  await settle();
  assert.match(root.visibleText, /Task 2 件/);
  assert.match(root.visibleText, /PR を閉じます/);
  const field = root.querySelector(".confirm")?.querySelector("input");
  assert.ok(field);
  const confirm = findAction(`${discard}:confirm`, root)!;
  assert.equal(confirm.disabled, true);
  field.value = "g14";
  field.dispatchEvent(new Event("input"));
  assert.equal(confirm.disabled, true);
  assert.deepEqual(requests, []);
  field.value = goal.ref;
  field.dispatchEvent(new Event("input"));
  assert.equal(confirm.disabled, false);
  click(`${discard}:confirm`, root);
  await settle();
  assert.deepEqual(requests, [{ id: goal.id, confirm: goal.ref }]);
  assert.equal(findAction(discard, root), undefined);
  assert.match(root.visibleText, /取り消し中/);
});

test("an empty decision queue omits keyboard help", async (t) => {
  const { inbox } = hostDocument(t);
  createHostPanel(goalChannel([])).connect();
  await settle();
  assert.equal(inbox.querySelector(".decision-key-help"), undefined);
});

test("decision queue sorts cards, handles shortcuts, and undoes an unsent answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { elements, inbox, click, findAction } = hostDocument(t);
  const goals = [
    fixtureGoal("few", "G1"),
    fixtureGoal("recent", "G2"),
    fixtureGoal("old", "G3"),
  ];
  goals[0]!.progress.total = 1;
  goals[1]!.progress.total = 4;
  goals[2]!.progress.total = 5;
  goals[2]!.progress.done = 1;
  const entries = goals.map(({ id, ref }, index) => {
    const item = row(first, id);
    assert.ok("answer" in item);
    return {
      ...item,
      at: ["2026-11-20", "2026-11-25", "2026-11-23"][index]!,
      subject: { ...item.subject, goalId: id, goalRef: ref },
      answer: { ...item.answer, humanReviewRequired: true },
    };
  });
  const calls: Methods["proposal.answer"]["params"][] = [];
  const channel = goalChannel(goals);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    if (method === "proposal.get")
      return details(first) as Methods[M]["result"];
    if (method === "proposal.answer") {
      const answer = params as Methods["proposal.answer"]["params"];
      calls.push(answer);
      return { id: answer.id, ok: true } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  const tab = elements.get("home-decisions-heading")!;
  const root = elements.get("home")!;
  const badge = elements.get("home-decisions-heading")!;
  host.show("home");
  await settle();

  const [few, recent, old] = entries.map(({ id }) => id);
  const order = () =>
    inbox
      .querySelectorAll("[data-decision-id]")
      .map(({ dataset }) => dataset.decisionId);
  const card = (id: string | undefined) => findAction(`card:${id}`, inbox)!;
  function key(key: string, modifiers: KeyboardEventInit = {}, surface = root) {
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key,
      ...modifiers,
    });
    Object.defineProperty(event, "target", { value: document.activeElement });
    return (
      surface === elements.get("home-decisions-heading") ? root : surface
    ).dispatchEvent(event);
  }

  assert.match(inbox.visibleText, /待っている作業が多い順.*j \/ k.*Enter.*Esc/);
  assert.deepEqual(order(), [old, recent, few]);
  const focusLabel = "選択中（y / n はこのカードに答えます）";
  for (const id of [old, recent, few]) {
    const label = card(id).querySelector(".decision-focus-label");
    assert.ok(label);
    assert.equal(label, card(id).firstElementChild);
    assert.equal(label.textContent, focusLabel);
    assert.equal(label.getAttribute("aria-hidden"), "true");
  }
  assert.equal(badge.textContent, "あなたの判断（3 件）");
  for (const [surface, shortcut] of [
    [tab, "y"],
    [root, "n"],
  ] as const) {
    surface.focus();
    assert.equal(key(shortcut, { repeat: true }, surface), true);
    assert.equal(document.activeElement, surface);
    assert.equal(key(shortcut, {}, surface), false);
    assert.equal(document.activeElement, card(old));
    assert.equal(
      findAction(`reject:${old}`, inbox)?.getAttribute("aria-expanded"),
      "false",
    );
    assert.deepEqual(order(), [old, recent, few]);
    assert.deepEqual(calls, []);
  }
  tab.focus();
  assert.equal(key("j", {}, tab), false);
  assert.equal(document.activeElement, card(old));
  assert.equal(card(old).tabIndex, -1);
  key("j");
  assert.equal(document.activeElement, card(recent));
  key("k");
  assert.equal(document.activeElement, card(old));
  const evidence = root.querySelector(".decision-evidence")!;
  key("Enter");
  assert.equal(evidence.hidden, false);
  assert.equal(key("Escape", { shiftKey: true }), true);
  assert.equal(evidence.hidden, false);
  key("Escape");
  assert.equal(evidence.hidden, true);
  card(old).focus();

  for (const modifiers of [
    { altKey: true },
    { ctrlKey: true },
    { metaKey: true },
    { shiftKey: true },
    { isComposing: true },
  ])
    assert.equal(key("y", modifiers), true);
  assert.equal(key("y"), false);
  assert.equal(findAction("submit-answer", inbox), undefined);
  assert.match(inbox.visibleText, /受け付けました.*取り消す/);
  assert.deepEqual(order(), [recent, few]);
  assert.equal(document.activeElement, card(recent));
  assert.equal(badge.textContent, "あなたの判断（2 件）");
  t.mock.timers.tick(9_999);
  await settle();
  assert.deepEqual(calls, []);
  click(`undo-answer:${old}`, inbox);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(calls, []);
  assert.deepEqual(order(), [old, recent, few]);
  assert.equal(document.activeElement, card(old));
  assert.equal(card(old).querySelectorAll(".decision-focus-label").length, 1);
  assert.equal(badge.textContent, "あなたの判断（3 件）");

  assert.equal(key("n"), false);
  const decline = findAction(`reject:${old}`, inbox)!;
  assert.equal(decline.getAttribute("aria-expanded"), "true");
  const destination = `destination:${old}`;
  findAction(`${destination}:option:3`, inbox)!.dispatchEvent(
    new Event("change"),
  );
  const input = findAction(`${destination}:other`, inbox)!;
  for (const shortcut of ["j", "k", "y", "n", "Enter", "Escape"])
    assert.equal(key(shortcut), true);
  assert.equal(document.activeElement, input);
  findAction(`${destination}:option:2`, inbox)!.dispatchEvent(
    new Event("change"),
  );
  click(`${destination}:send`, inbox);
  t.mock.timers.tick(9_999);
  await settle();
  assert.deepEqual(calls, []);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(calls, [{ id: "old", digest: first, decision: "reject" }]);
  assert.equal(badge.textContent, "あなたの判断（2 件）");
  assert.deepEqual(order(), [recent, few]);
  const answered = inbox.lastElementChild!;
  assert.equal(answered.tag, "details");
  assert.equal(answered.open, true);
  assert.match(
    answered.visibleText,
    /回答済み（1 件）.*却下 · 止めておく.*作業は保留/,
  );
  assert.equal(findAction(`undo-answer:${old}`, inbox), undefined);
  assert.match(
    inbox.querySelector(".decision-answer-row")!.visibleText,
    /回答済み · 却下 · 止めておく.*作業は保留/,
  );
  assert.match(
    elements.get("answer-results")!.visibleText,
    /『Title』（G3）を却下しました/,
  );
});

test("an AI takeover keeps focus on its answer and unload warns through serialized writes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { elements, inbox, click, findAction } = hostDocument(t);
  const ai = row(first, "ai");
  assert.ok("answer" in ai);
  Object.assign(ai.answer, { approve: false, reject: false, takeover: true });
  const human = row(first, "human");
  const answers: Methods["proposal.answer"]["params"][] = [];
  let finishAnswer: (() => void) | undefined;
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return [human, ai] as Methods[M]["result"];
    if (method === "proposal.get") {
      return {
        ...details(first),
        ...(finishAnswer && { status: "approved", goalRef: "G1" }),
      } as Methods[M]["result"];
    }
    if (method === "proposal.answer") {
      const answer = params as Methods["proposal.answer"]["params"];
      answers.push(answer);
      await new Promise<void>((resolve) => {
        finishAnswer = resolve;
      });
      return { id: answer.id, ok: true } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const replaceChildren = inbox.replaceChildren.bind(inbox);
  inbox.replaceChildren = (...children) => {
    // Removing the focused DOM node blurs it before restoreFocus runs.
    if (inbox.contains(document.activeElement as unknown as TestElement))
      Object.assign(document, { activeElement: null });
    replaceChildren(...children);
  };
  createHostPanel(channel).connect();
  await settle();
  const fold = openWorkFold(inbox, "ai-decisions:decisions");
  fold.dispatchEvent(new Event("toggle"));
  const root = elements.get("home")!;
  const warns = () => {
    const event = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };
  async function takeOver() {
    click(`takeover:${ai.id}`, inbox);
    await settle();
    click("submit-takeover:approve", inbox);
  }

  assert.equal(warns(), false);
  await takeOver();
  assert.equal(warns(), true);
  assert.equal(
    document.activeElement,
    findAction(`undo-answer:${ai.id}`, inbox),
  );
  for (const key of ["y", "n"]) {
    const shortcut = Object.assign(new Event("keydown", { cancelable: true }), {
      key,
    });
    assert.equal(root.dispatchEvent(shortcut), true);
  }
  assert.ok(findAction(`card:${human.id}`, inbox));
  click(`undo-answer:${ai.id}`, inbox);
  assert.equal(warns(), false);
  assert.deepEqual(answers, []);

  await takeOver();
  t.mock.timers.tick(9_999);
  assert.equal(warns(), true);
  assert.deepEqual(answers, []);
  t.mock.timers.tick(1);
  assert.equal(warns(), true);
  const sending = inbox.querySelector(".decision-answer-row")!;
  assert.match(sending.visibleText, /送信中/);
  assert.equal(document.activeElement, sending);
  assert.equal(sending.tabIndex, -1);
  // Let a second answer expire while the first write still awaits its reply.
  click(`approve:${human.id}`, inbox);
  await settle();
  assert.deepEqual(answers, [
    { id: "ai", digest: first, decision: "approve", takeover: true },
  ]);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(findAction(`undo-answer:${human.id}`, inbox), undefined);
  assert.equal(answers.length, 1);
  assert.equal(warns(), true);
  finishAnswer!();
  await settle();
  assert.deepEqual(answers[1], {
    id: "human",
    digest: first,
    decision: "approve",
  });
  assert.equal(warns(), true);
  finishAnswer!();
  await settle();
  const completed = inbox.querySelector(".decision-answer-row")!;
  assert.match(completed.visibleText, /回答済み/);
  assert.equal(warns(), false);
});

test("batch undo cancels the timers and lets an undone row be answered again", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const { inbox, batch, click, findAction } = hostDocument(t);
  const firstRow = row(first, "keep-first");
  const cancelledRow = row(first, "undo");
  const lastRow = row(first, "keep-last");
  const entries = [firstRow, cancelledRow, lastRow];
  const writes: Methods["proposal.answerMany"]["params"][] = [];
  const singleWrites: Methods["proposal.answer"]["params"][] = [];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    if (method === "proposal.get") {
      const { id } = params as Methods["proposal.get"]["params"];
      return {
        ...details(first),
        id,
        ...((singleWrites.some((answer) => answer.id === id) ||
          writes.some(({ answers }) =>
            answers.some((answer) => answer.id === id),
          )) && {
          status: "approved",
          goalRef: "G1",
        }),
      } as Methods[M]["result"];
    }
    if (method === "proposal.answerMany") {
      const write = params as Methods["proposal.answerMany"]["params"];
      writes.push(write);
      return write.answers.map(({ id }) => ({
        id,
        ok: true,
      })) as Methods[M]["result"];
    }
    if (method === "proposal.answer") {
      const write = params as Methods["proposal.answer"]["params"];
      singleWrites.push(write);
      return { id: write.id, ok: true } as Methods[M]["result"];
    }
    return request(method, params);
  };
  createHostPanel(channel).connect();
  await settle();
  for (const { id } of entries) {
    const choice = findAction(`choose:${id}`, inbox)!;
    choice.checked = true;
    choice.dispatchEvent(new Event("change"));
  }
  const submitBatch = async () => {
    click("approve-batch", batch);
    await settle();
    click("submit-answer", batch);
    assert.equal(inbox.querySelectorAll(".decision-undo").length, 3);
  };
  await submitBatch();
  t.mock.timers.tick(1_000);
  for (const { id } of entries) {
    click(`undo-answer:${id}`, inbox);
    assert.equal(findAction(`choose:${id}`, inbox)!.checked, true);
  }
  assert.equal(inbox.querySelectorAll(".decision-undo").length, 0);
  assert.equal(
    window.dispatchEvent(new Event("beforeunload", { cancelable: true })),
    true,
  );
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(writes, []);
  assert.deepEqual(singleWrites, []);

  await submitBatch();
  t.mock.timers.tick(4_000);
  click(`undo-answer:${cancelledRow.id}`, inbox);
  const restored = findAction(`card:${cancelledRow.id}`, inbox)!;
  assert.equal(document.activeElement, restored);
  assert.equal(restored.parent!.children[1], restored);
  assert.equal(
    findAction(`choose:${cancelledRow.id}`, restored)!.checked,
    true,
  );
  click(`approve:${cancelledRow.id}`, restored);
  assert.match(
    findAction(`undo-answer:${cancelledRow.id}`, inbox)!.parent!.visibleText,
    /送信まで 10 秒/,
  );
  for (const { id } of [firstRow, lastRow])
    assert.match(
      findAction(`undo-answer:${id}`, inbox)!.parent!.visibleText,
      /送信まで 6 秒/,
    );
  const unload = new Event("beforeunload", { cancelable: true });
  assert.equal(window.dispatchEvent(unload), false);

  t.mock.timers.tick(5_999);
  await settle();
  assert.deepEqual(writes, []);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(writes, [
    {
      answers: [
        { id: "keep-first", digest: first, decision: "approve" },
        { id: "keep-last", digest: first, decision: "approve" },
      ],
    },
  ]);
  assert.deepEqual(singleWrites, []);
  assert.equal(inbox.querySelectorAll(".decision-undo").length, 1);
  t.mock.timers.tick(4_000);
  await settle();
  assert.deepEqual(singleWrites, [
    { id: "undo", digest: first, decision: "approve" },
  ]);
  assert.equal(inbox.querySelectorAll(".decision-undo").length, 0);
  assert.equal(inbox.querySelectorAll(".decision-answer-row").length, 3);
});

test("single button approvals stay in place through undo, failure, and refresh", async (t) => {
  t.mock.timers.enable({
    apis: ["Date", "setTimeout", "setInterval"],
    now: Date.now(),
  });
  const { elements, inbox, click, findAction } = hostDocument(t);
  const before = { ...row(first, "before"), at: "2026-11-24" };
  const middle = row(first, "middle");
  middle.subject.ref = "G9";
  const after = { ...row(first, "after"), at: "2026-11-28" };
  assert.ok("answer" in after);
  after.answer.title = "次の Goal";
  let entries = [before, middle, after];
  let written = 0;
  let fail = true;
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    if (method === "proposal.get")
      return details(first) as Methods[M]["result"];
    if (method === "proposal.answer") {
      const { id } = params as Methods["proposal.answer"]["params"];
      written++;
      if (fail)
        return {
          id,
          error: { code: "invalid-transition" },
        } as Methods[M]["result"];
      entries = entries.filter((item) => item.subject.proposalId !== id);
      return { id, ok: true } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  const card = (item: PanelInboxItem) => findAction(`card:${item.id}`, inbox)!;
  const approve = (item: PanelInboxItem) => click(`approve:${item.id}`, inbox);
  const results = elements.get("answer-results")!;
  const list = () => card(before).parent!;
  function inline() {
    const answer = inbox.querySelector(".decision-answer-row")!;
    assert.ok(answer);
    assert.deepEqual(list().children, [card(before), answer, card(after)]);
    return answer;
  }

  approve(middle);
  assert.equal(inbox.querySelector(".decision-pending"), undefined);
  assert.match(
    inline().visibleText,
    /承認 · 新しい Goal.*G9.*Title.*承認.*送信まで 10 秒.*取り消す/,
  );
  t.mock.timers.tick(4_000);
  assert.match(inline().visibleText, /送信まで 6 秒/);
  await host.refresh();
  assert.match(inline().visibleText, /送信まで 6 秒/);
  click(`undo-answer:${middle.id}`, inbox);
  assert.deepEqual(list().children, [card(before), card(middle), card(after)]);
  assert.equal(document.activeElement, card(middle));
  t.mock.timers.tick(6_000);
  await settle();
  assert.equal(written, 0);

  approve(middle);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(written, 1);
  assert.deepEqual(list().children, [card(before), card(middle), card(after)]);
  assert.match(card(middle).visibleText, /すでに判断待ちではありません/);
  assert.match(
    results.visibleText,
    /『Title』（G9）の回答に失敗しました.*すでに判断待ちではありません/,
  );
  assert.equal(findAction("answered-decisions", inbox), undefined);

  fail = false;
  approve(middle);
  t.mock.timers.tick(9_999);
  await settle();
  assert.equal(written, 1);
  t.mock.timers.tick(1);
  await settle();
  assert.equal(written, 2);
  assert.match(
    inline().visibleText,
    /回答済み · 承認.*承認した内容で作業が進みます/,
  );
  assert.match(results.visibleText, /『Title』（G9）を承認しました/);
  assert.equal(findAction("answered-decisions", inbox)!.parent!.open, true);
  await host.refresh();
  assert.match(inline().visibleText, /回答済み · 承認/);
  click("clear-inline-answers", inbox);
  assert.deepEqual(list().children, [card(before), card(after)]);
  const history = findAction("answered-decisions", inbox)!.parent!;
  assert.match(history.visibleText, /回答済み（1 件）/);
  history.open = false;
  history.dispatchEvent(new Event("toggle"));

  approve(after);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(written, 3);
  assert.match(results.visibleText, /『次の Goal』を承認しました/);
  assert.match(results.visibleText, /『Title』（G9）を承認しました/);
  assert.doesNotMatch(
    results.visibleText,
    /『Title』（G9）の回答に失敗しました/,
  );
  assert.equal(inbox.querySelectorAll(".decision-answer-row").length, 1);
  const updatedHistory = findAction("answered-decisions", inbox)!.parent!;
  assert.equal(updatedHistory.open, true);
  assert.match(updatedHistory.visibleText, /回答済み（2 件）/);
  assert.match(updatedHistory.visibleText, /次の Goal.*G9.*Title/);
  elements.get("workplace-menu-goals")!.click();
  host.show("home");
  await settle();
  assert.equal(inbox.querySelectorAll(".decision-answer-row").length, 0);
  assert.match(inbox.visibleText, /回答済み（2 件）/);
});

test("decision queue answers scope cards and opens only one evidence panel", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { elements, inbox, click, findAction } = hostDocument(t);
  const goal = fixtureGoal("goal-24", "G24");
  const base = row(first, "scope-1");
  assert.ok("answer" in base);
  const entries = ["scope-1", "scope-2"].map((id): PanelInboxItem => ({
    ...base,
    id: `task-registration:${id}`,
    kind: "task-registration",
    subject: { proposalId: id, goalId: goal.id, goalRef: goal.ref },
    answer: { ...base.answer, id, kind: "task" },
  }));
  const proposal: Extract<Proposal, { kind: "task" }> = {
    ...details(first),
    kind: "task",
    gate: "task-registration",
    actor: "Executor",
    profile: "base",
    paths: ["docs/ops/index.md", "docs/ops/start.md"],
    modelText: { description: "移行手順の全文", acceptance: ["確認できる"] },
  };
  const calls: [string, unknown][] = [];
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return entries as Methods[M]["result"];
    if (method === "proposal.get") return proposal as Methods[M]["result"];
    if (method === "proposal.answer") {
      calls.push([method, params]);
      const { id } = params as Methods["proposal.answer"]["params"];
      return { id, ok: true } as Methods[M]["result"];
    }
    if (method === "concierge.draft") {
      calls.push([method, params]);
      return { queued: false } as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  const root = elements.get("home")!;
  await settle();
  const firstId = entries[0]!.id;
  const secondId = entries[1]!.id;
  assert.equal(inbox.querySelectorAll(".decision-card").length, 2);
  assert.match(
    inbox.visibleText,
    /承認 · 範囲.*G24.*待ち 1 件.*作業範囲の追加/,
  );
  const heading = inbox.querySelector(".decision-question")!;
  assert.equal(
    heading.querySelector("bdi")?.textContent,
    "Titleの作業範囲の追加",
  );
  assert.equal(heading.querySelector(".sr-only")?.textContent, "AI の記述 ");
  assert.doesNotMatch(inbox.visibleText, /移行手順の全文/);
  click(`detail:${firstId}`, inbox);
  const evidence = root.querySelector(".decision-evidence")!;
  assert.ok(evidence.querySelector(".decision-scope"));
  assert.match(evidence.visibleText, /docs\/ops\/index\.mdstart\.md/);
  assert.match(evidence.visibleText, /移行手順の全文/);
  click(`detail:${secondId}`, inbox);
  assert.equal(root.querySelectorAll(".decision-evidence").length, 1);
  assert.equal(
    findAction(`detail:${firstId}`, inbox)?.getAttribute("aria-expanded"),
    "false",
  );
  root.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  assert.equal(evidence.hidden, true);
  assert.equal(document.activeElement, findAction(`detail:${secondId}`, inbox));
  click(`detail:${secondId}`, inbox);
  click("close-decision-evidence", evidence);
  assert.equal(evidence.hidden, true);

  click(`reject:${firstId}`, inbox);
  const route = `destination:${firstId}`;
  assert.equal(findAction(`${route}:send`, inbox)?.disabled, true);
  findAction(`${route}:option:3`, inbox)!.dispatchEvent(new Event("change"));
  const other = findAction(`${route}:other`, inbox)!;
  assert.equal(other.hidden, false);
  assert.deepEqual(calls, []);
  other.value = "入力の前提を調べる";
  other.dispatchEvent(new Event("input"));
  click(`${route}:send`, inbox);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(calls[0], [
    "proposal.answer",
    { id: "scope-1", digest: first, decision: "reject" },
  ]);
  assert.equal(calls[1]?.[0], "concierge.draft");
  assert.match(
    openWorkFold(inbox, "answered-decisions").visibleText,
    /回答済み.*却下 · 入力の前提を調べる.*下書き/,
  );
  assert.match(inbox.visibleText, /前回 · 却下 · 入力の前提を調べる/);
  click(`detail:${secondId}`, inbox);
  assert.match(evidence.visibleText, /同じ型の前回の回答.*入力の前提を調べる/);
  click(`approve:${secondId}`, inbox);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(calls[2], [
    "proposal.answer",
    { id: "scope-2", digest: first, decision: "approve" },
  ]);
  assert.equal(inbox.querySelectorAll(".decision-receipt").length, 2);
  assert.equal(findAction(`undo-answer:${secondId}`, inbox), undefined);
  click(`decision-follow-up:${secondId}`, inbox);
  await settle();
  const followUp = calls[3];
  assert.ok(followUp);
  assert.equal(followUp[0], "concierge.draft");
  assert.match((followUp[1] as { text: string }).text, /追加の指示/);
});

test("decision queue asks each author for an explanation and submits the human choices separately", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { elements, inbox, click, findAction } = hostDocument(t);
  const goal = fixtureGoal("goal-24", "G24");
  const ask = {
    text: "選択肢の背景です。",
    invocationId: "planner-invocation",
    holdEventId: "hold-1",
    noteVersion: 2,
    criteria: [{ id: "criterion-1", text: "既存データを使う" }],
    structured: {
      question: "既存仕様との互換性",
      options: [
        { label: "A", text: "既存仕様" },
        { label: "B", text: "新仕様" },
      ],
      recommended: { label: "A", reason: "互換性を維持できます。" },
      criterionIds: ["criterion-1"],
    },
  };
  goal.plannerAsk = ask;
  goal.goalNote = {
    goalId: goal.id,
    version: 3,
    digest: first,
    sections: {
      "purpose-acceptance": [],
      decisions: [],
      qa: [],
      "plan-rationale": [],
      "findings-handoff": [],
      "settled-review-findings": [],
    },
  };
  const preview = createPreviewMethods(
    () => {},
    () => {},
  );
  const original = preview["task.get"]({ id: "task-G1-8" });
  const task: TaskDetail = {
    ...original,
    title: "CSV の列順を確認する",
    goalId: goal.id,
    goalRef: goal.ref,
    workflow: {
      ...original.workflow!,
      stage: "implement",
      revision: 42,
      holdReason: "executor-question",
      question: {
        id: "q-executor",
        text: "どちらを\u202e先にしますか？\nA. 先に確認する\nB. \u2066先に実装する",
        evidence: "以前の確認では差がありました。",
        escalation: null,
        reason: "planner-escalated",
        response: null,
        writer: null,
        pending: true,
        canAnswer: true,
      },
    },
  };
  const plannerId = "goal-v2-held:hold-1";
  const executorId = `task-v2-held:${task.id}:42`;
  type AskBack = Extract<PanelInboxItem, { askBack: unknown }>["askBack"];
  let plannerProgress: AskBack = {
    actor: "Planner",
    questionId: "hold-1",
    state: "idle",
    round: 0,
    remaining: 3,
  };
  let executorProgress: AskBack = {
    actor: "Executor",
    questionId: "q-executor",
    state: "idle",
    round: 0,
    remaining: 3,
  };
  const asked: unknown[] = [];
  const sending = Promise.withResolvers<void>();
  const at = "2026-12-10T00:00:00Z";
  const entries = [
    {
      id: plannerId,
      kind: "goal-v2-held",
      subject: { goalId: goal.id, goalRef: goal.ref },
      title: "仕様の判断待ち",
      next: "Goal を確認",
      at,
      state: "open",
      weight: "action",
    },
    {
      id: executorId,
      kind: "task-v2-held",
      subject: {
        goalId: goal.id,
        goalRef: goal.ref,
        taskId: task.id,
        taskRef: task.ref,
      },
      title: "Executor の質問",
      next: "Task を確認",
      at,
      state: "open",
      weight: "action",
    },
  ] satisfies PanelInboxItem[];
  const problems = [
    {
      at,
      goalId: goal.id,
      goalRef: goal.ref,
      ref: goal.ref,
      taskId: null,
      taskRef: null,
      title: goal.title,
      detail: "人の判断待ち",
      kind: "goal-v2-held",
      code: "needs-human",
      holdInboxId: plannerId,
      plannerAsk: ask,
    },
    {
      at,
      goalId: goal.id,
      goalRef: goal.ref,
      ref: task.ref,
      taskId: task.id,
      taskRef: task.ref,
      title: task.title,
      detail: "Executor の質問",
      kind: "task-v2-held",
      code: "executor-question",
      holdInboxId: executorId,
    },
  ] satisfies Problem[];
  const calls: [string, unknown][] = [];
  const channel = goalChannel([goal]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") {
      const rows = entries.map((entry) => ({
        ...entry,
        askBack: entry.id === plannerId ? plannerProgress : executorProgress,
      }));
      assert.equal(validTaskChanges("inbox.list", rows), true);
      return rows as Methods[M]["result"];
    }
    if (method === "problem.list") return problems as Methods[M]["result"];
    if (method === "task.get") return task as Methods[M]["result"];
    if (method === "decision.askBack") {
      asked.push(params);
      if ("kind" in params && params.kind === "goal") {
        await sending.promise;
        plannerProgress = {
          ...plannerProgress,
          state: "asking",
          round: 1,
          remaining: 2,
        };
      } else {
        executorProgress = {
          ...executorProgress,
          state: "finished",
          failure: "timed-out",
          round: 1,
          remaining: 2,
        };
      }
      return { queued: true } as Methods[M]["result"];
    }
    if (method === "goal.editNote" || method === "task.answerQuestion") {
      calls.push([method, params]);
      return {} as Methods[M]["result"];
    }
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  assert.match(
    inbox.visibleText,
    /既存仕様との互換性.*✦ おすすめ · A.*既存仕様/,
  );
  assert.match(
    inbox.visibleText,
    /質問 · Task（Executor）.*CSV の列順の確認の進め方.*先に確認する/,
  );
  assert.equal(
    elements.get("home-decisions-heading")!.textContent,
    "あなたの判断（2 件）",
  );
  assert.equal(elements.get("repair-records")!.hidden, true);
  const question = inbox.find(
    (node) => node.tag === "h3" && node.visibleText.startsWith("CSV の列順"),
  )!;
  assert.equal(
    question.querySelector("bdi")?.textContent,
    "CSV の列順の確認の進め方",
  );
  assert.equal(question.querySelector(".sr-only")?.textContent, "AI の記述 ");
  const pills = inbox.querySelector(".pills")!;
  assert.ok(pills.visibleText.includes("B. \\u2066先に実装する"));
  for (const [id, submitLabel] of [
    [plannerId, "Goal のメモに記録して計画を続ける"],
    [executorId, "回答を送って Executor を再開"],
  ]) {
    const unsure = findAction(`unsure:${id}`, inbox)!;
    const option = findAction(`answer:${id}:option:0`, inbox)!;
    const choices = option.closest(".decision-options")!;
    const card = choices.closest(".decision-card")!;
    assert.match(
      card.visibleText,
      /選択肢を選んで送ります。 分からなければ「分からない」で AI に聞き返せます。.*分からない/,
    );
    assert.equal(unsure.parent, choices);
    assert.equal(unsure.tag, "button");
    assert.ok(unsure.className.split(" ").includes("decision-option"));
    assert.equal(unsure.getAttribute("aria-expanded"), "false");
    assert.ok(!choices.contains(findAction(`decision-consult:${id}`, card)!));
    assert.equal(
      findAction(`answer:${id}:send`, card)?.textContent,
      submitLabel,
    );
    const note = findAction(`ask-back-note:${id}`, card)!;
    assert.equal(note.parent?.hidden, true);
    assert.equal(note.getAttribute("aria-label"), "AI に伝える補足（任意）");
  }
  for (const control of ["\u202e", "\u2066"])
    assert.ok(!inbox.textContent.includes(control));
  assert.doesNotMatch(inbox.visibleText, /以前の確認では/);
  const evidence = elements.get("home")!.querySelector(".decision-evidence")!;
  click(`detail:${plannerId}`, inbox);
  assert.match(evidence.visibleText, /互換性を維持できます/);
  click(`detail:${executorId}`, inbox);
  assert.match(
    elements.get("home")!.querySelector(".decision-evidence")!.visibleText,
    /以前の確認では差がありました/,
  );

  findAction(`answer:${plannerId}:option:0`, inbox)!.dispatchEvent(
    new Event("change"),
  );
  findAction(`answer:${executorId}:option:1`, inbox)!.dispatchEvent(
    new Event("change"),
  );
  assert.deepEqual(calls, []);
  assert.ok(findAction(`decision-consult:${plannerId}`, inbox));
  assert.ok(findAction(`decision-consult:${executorId}`, inbox));
  click(`unsure:${plannerId}`, inbox);
  assert.equal(
    findAction(`unsure:${plannerId}`, inbox)?.getAttribute("aria-expanded"),
    "true",
  );
  assert.equal(
    document.activeElement,
    findAction(`ask-back-note:${plannerId}`, inbox),
  );
  assert.equal(
    findAction(`ask-back-send:${plannerId}`, inbox)?.visibleText,
    "聞き返す",
  );
  findAction(`ask-back-note:${plannerId}`, inbox)!.value =
    "切り替えると何が変わりますか？";
  click(`ask-back-send:${plannerId}`, inbox);
  assert.match(inbox.visibleText, /Planner に聞き返しています（質問中）/);
  assert.equal(findAction(`answer:${plannerId}:send`, inbox)!.disabled, false);
  sending.resolve();
  await settle();
  assert.match(inbox.visibleText, /Planner に聞き返しています（質問中）/);
  plannerProgress = {
    ...plannerProgress,
    state: "finished",
    answer: "呼び出し方が変わります。\n既存仕様ならそのまま使えます。",
  };
  await host.refresh();
  assert.match(inbox.visibleText, /✦ Planner の答え.*呼び出し方が変わります/);
  assert.doesNotMatch(inbox.visibleText, /Planner に聞き返しています/);
  click(`unsure:${executorId}`, inbox);
  click(`ask-back-send:${executorId}`, inbox);
  await settle();
  assert.match(inbox.visibleText, /聞き返しが時間切れになりました/);
  executorProgress = {
    ...executorProgress,
    state: "finished",
    failure: "config-invalid",
  };
  await host.refresh();
  assert.match(
    inbox.visibleText,
    /VM の予算設定に誤りがあるため、聞き返しを開始できません/,
  );
  assert.match(inbox.visibleText, /✦ Planner の答え.*呼び出し方が変わります/);
  assert.deepEqual(asked, [
    {
      kind: "goal",
      id: goal.id,
      questionId: "hold-1",
      note: "切り替えると何が変わりますか？",
    },
    { kind: "task", id: task.id, questionId: "q-executor" },
  ]);
  assert.deepEqual(calls, []);
  assert.equal(findAction(`answer:${executorId}:send`, inbox)!.disabled, false);
  click(`answer:${plannerId}:send`, inbox);
  t.mock.timers.tick(9_999);
  await settle();
  assert.deepEqual(calls, []);
  click(`undo-answer:${plannerId}`, inbox);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(calls, []);
  assert.match(inbox.visibleText, /✦ Planner の答え.*呼び出し方が変わります/);
  click(`answer:${plannerId}:send`, inbox);
  t.mock.timers.tick(10_000);
  await settle();
  click(`answer:${executorId}:send`, inbox);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(calls, [
    [
      "goal.editNote",
      {
        id: goal.id,
        version: 3,
        edit: { text: "A: 既存仕様", change: "specification" },
        answeredAsk: {
          invocationId: ask.invocationId,
          holdEventId: ask.holdEventId,
          noteVersion: 2,
        },
      },
    ],
    [
      "task.answerQuestion",
      {
        id: task.id,
        revision: 42,
        questionId: "q-executor",
        text: "B. \\u2066先に実装する",
      },
    ],
  ]);
  assert.match(
    openWorkFold(inbox, "answered-decisions").visibleText,
    /回答済み.*A: 既存仕様.*判断を Goal のメモに記録/,
  );
  assert.match(
    openWorkFold(inbox, "answered-decisions").visibleText,
    /回答済み.*B\. \\u2066先に実装する.*Executor の再開/,
  );
  const answered = openWorkFold(inbox, "answered-decisions");
  assert.equal(findAction(`unsure:${plannerId}`, answered), undefined);
  assert.ok(findAction(`decision-follow-up:${plannerId}`, answered));
});

for (const actor of ["Planner", "Executor"] as const) {
  test(`decision queue submits only the checked scope paths for ${actor}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { elements, inbox, click, findAction } = hostDocument(t);
    const goal = fixtureGoal("goal-24", "G24");
    const preview = createPreviewMethods(
      () => {},
      () => {},
    );
    const original = preview["task.get"]({ id: "task-G1-8" });
    const card = {
      type: "scope-add" as const,
      question: "作業範囲を追加しますか？",
      options: [
        { label: "Y", outcome: "追加する" },
        { label: "N", outcome: "追加しない" },
      ],
      points: ["変更が必要なファイル"],
      paths: ["src/index.ts", "docs/index.ts", ".claude/settings.json"],
    };
    const humanReviewPaths = [".claude/settings.json"];
    const answeredAsk = {
      invocationId: "planner-invocation",
      holdEventId: "hold-1",
      noteVersion: 2,
    };
    const ask = {
      ...answeredAsk,
      text: "範囲の追加が必要です。",
      structured: {
        question: card.question,
        options: card.options.map(({ label, outcome }) => ({
          label,
          text: outcome,
        })),
        recommended: null,
        criterionIds: [],
        card,
      },
      criteria: [],
      humanReviewPaths,
    };
    goal.plannerAsk = ask;
    goal.goalNote = {
      goalId: goal.id,
      version: 3,
      digest: first,
      sections: {
        "purpose-acceptance": [],
        decisions: [],
        qa: [],
        "plan-rationale": [],
        "findings-handoff": [],
        "settled-review-findings": [],
      },
    };
    const revision = 42;
    const questionId = "q-executor";
    const task: TaskDetail = {
      ...original,
      goalId: goal.id,
      goalRef: goal.ref,
      workflow: {
        ...original.workflow!,
        stage: "implement",
        revision,
        holdReason: "executor-question",
        question: {
          id: questionId,
          text: ask.text,
          evidence: "変更が必要です。",
          escalation: null,
          reason: "scope",
          response: null,
          writer: null,
          pending: true,
          canAnswer: true,
          card,
          humanReviewPaths,
        },
      },
    };
    const planner = actor === "Planner";
    const id = planner
      ? `goal-v2-held:${answeredAsk.holdEventId}`
      : `task-v2-held:${task.id}:${revision}`;
    const at = "2026-12-10T00:00:00Z";
    const entry = {
      id,
      kind: planner ? "goal-v2-held" : "task-v2-held",
      subject: {
        goalId: goal.id,
        goalRef: goal.ref,
        ...(!planner && { taskId: task.id, taskRef: task.ref }),
      },
      title: "範囲の追加を判断",
      next: "質問を確認",
      at,
      state: "open",
      weight: "action",
    } satisfies PanelInboxItem;
    const problem = {
      at,
      goalId: goal.id,
      goalRef: goal.ref,
      ref: goal.ref,
      taskId: null,
      taskRef: null,
      title: goal.title,
      detail: "人の判断待ち",
      kind: "goal-v2-held",
      code: "needs-human",
      holdInboxId: `goal-v2-held:${answeredAsk.holdEventId}`,
      plannerAsk: ask,
    } satisfies Problem;
    assert.equal(validReviewFindings("problem.list", [problem]), true);
    assert.equal(validReviewFindings("task.get", task), true);
    assert.equal(
      validReviewFindings("problem.list", [
        { ...problem, plannerAsk: { ...ask, humanReviewPaths: ["other.txt"] } },
      ]),
      false,
    );
    const calls: [string, unknown][] = [];
    const adoptedAt = "2026-12-12T12:00:00Z";
    const adoptionDate = new Intl.DateTimeFormat("ja-JP", {
      dateStyle: "medium",
    }).format(new Date(adoptedAt));
    let declineFailed = false;
    let adoptedRules: Methods["decision.adoptedRules"]["result"] = [
      {
        id: "a".repeat(64),
        type: "spec-choice",
        answer: { kind: "choice", label: "A" },
        count: 3,
        adoptedAt,
      },
      {
        id: "b".repeat(64),
        type: "scope-add",
        answer: { kind: "Y" },
        count: 3,
        adoptedAt,
      },
    ];
    const channel = goalChannel([goal]);
    const request = channel.request.bind(channel);
    channel.request = async <M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) => {
      if (method === "inbox.list") return [entry] as Methods[M]["result"];
      if (method === "decision.humanHistory")
        return {
          previous: [
            {
              type: "spec-choice",
              answer: { kind: "choice", label: "B" },
              count: 4,
            },
            { type: "scope-add", answer: { kind: "Y" }, count: 2 },
          ],
          candidates: [],
        } as Methods[M]["result"];
      if (method === "decision.adoptedRules")
        return adoptedRules as Methods[M]["result"];
      if (method === "problem.list")
        return (planner ? [problem] : []) as Methods[M]["result"];
      if (method === "task.get") return task as Methods[M]["result"];
      if (
        method === "goal.editNote" ||
        method === "task.answerQuestion" ||
        method === "decision.declineScope"
      ) {
        calls.push([method, params]);
        if (method === "decision.declineScope" && !declineFailed) {
          declineFailed = true;
          throw new Error("write-failed");
        }
        return {} as Methods[M]["result"];
      }
      return request(method, params);
    };
    const host = createHostPanel(channel);
    host.connect();
    await settle();
    assert.equal(
      inbox.querySelector(".decision-question")?.visibleText,
      "作業範囲の追加",
    );

    const yes = findAction(`approve:${id}`, inbox)!;
    assert.equal(
      inbox.querySelector(".decision-previous")?.visibleText,
      `前回：Y ×2 · ルールにした（${adoptionDate}）`,
    );
    assert.deepEqual(calls, []);
    adoptedRules = adoptedRules.filter(({ type }) => type !== "scope-add");
    await host.refresh();
    assert.equal(
      inbox.querySelector(".decision-previous")?.visibleText,
      "前回：Y ×2",
    );
    const chips = inbox.querySelectorAll(".scope-path-choice");
    assert.equal(yes.textContent, "3 件足す");
    assert.equal(yes.disabled, false);
    assert.deepEqual(
      chips.map((chip) => chip.textContent),
      ["index.ts", "index.ts", "settings.json"],
    );
    assert.deepEqual(
      chips.map((chip) => chip.title),
      card.paths,
    );
    assert.ok(
      chips.every((chip) => chip.getAttribute("aria-pressed") === "true"),
    );
    assert.doesNotMatch(inbox.visibleText, /人の確認/);
    click(`detail:${id}`, inbox);
    const evidence = elements.get("home")!.querySelector(".decision-evidence")!;
    assert.match(evidence.visibleText, /\.claude\/settings\.json人の確認/);
    click("close-decision-evidence", evidence);

    click(`reject:${id}`, inbox);
    const destination = findAction(`destination:${id}:option:0`, inbox)!;
    assert.match(destination.parent!.visibleText, /やり直す/);
    assert.match(destination.parent!.parent!.visibleText, /分ける.*止めておく/);
    findAction(`destination:${id}:option:2`, inbox)!.dispatchEvent(
      new Event("change"),
    );
    click(`destination:${id}:send`, inbox);
    t.mock.timers.tick(9_999);
    await settle();
    assert.deepEqual(calls, []);
    click(`undo-answer:${id}`, inbox);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(calls, []);
    const declineRequest = [
      [
        "decision.declineScope",
        {
          destination: "止めておく",
          target: planner
            ? { kind: "goal", id: goal.id, ...answeredAsk }
            : { kind: "task", id: task.id, revision, questionId },
        },
      ],
    ];
    const sendDecline = async () => {
      click(`destination:${id}:send`, inbox);
      t.mock.timers.tick(10_000);
      await settle();
      assert.deepEqual(calls.splice(0), declineRequest);
    };
    const results = elements.get("answer-results")!;
    await sendDecline();
    assert.match(results.visibleText, /の回答に失敗しました/);
    assert.match(
      inbox.querySelector(".decision-answer-error")!.visibleText,
      /回答の結果を確認できませんでした/,
    );
    await sendDecline();
    assert.doesNotMatch(results.visibleText, /の回答に失敗しました/);
    assert.equal(inbox.querySelector(".decision-answer-error"), undefined);
    assert.match(inbox.visibleText, /引き続き判断待ちです/);
    assert.equal(findAction("answered-decisions", inbox), undefined);
    click(`reject:${id}`, inbox);

    chips[2]!.click();
    assert.equal(chips[2]!.getAttribute("aria-pressed"), "false");
    assert.equal(yes.textContent, "2 件足す");
    click(`detail:${id}`, inbox);
    assert.equal(
      evidence.querySelector(".scope-path-omitted")?.textContent,
      "settings.json",
    );
    click("close-decision-evidence", evidence);
    chips[2]!.click();
    assert.equal(chips[2]!.getAttribute("aria-pressed"), "true");
    assert.equal(yes.textContent, "3 件足す");
    click(`detail:${id}`, inbox);
    assert.equal(evidence.querySelector(".scope-path-omitted"), undefined);
    click("close-decision-evidence", evidence);
    for (const chip of chips) chip.click();
    assert.equal(yes.textContent, "1 件以上選ぶ");
    assert.equal(yes.disabled, true);
    yes.click();
    assert.deepEqual(calls, []);

    chips[1]!.click();
    assert.equal(yes.textContent, "1 件足す");
    yes.click();
    t.mock.timers.tick(9_999);
    assert.deepEqual(calls, []);
    click(`undo-answer:${id}`, inbox);
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(calls, []);
    const restored = findAction(`approve:${id}`, inbox)!;
    assert.equal(restored.textContent, "1 件足す");
    restored.click();
    t.mock.timers.tick(10_000);
    await settle();
    const text = "追加するパス\ndocs/index.ts";
    assert.deepEqual(calls, [
      planner
        ? [
            "goal.editNote",
            {
              id: goal.id,
              version: 3,
              edit: { text, change: "scope" },
              answeredAsk,
            },
          ]
        : ["task.answerQuestion", { id: task.id, revision, questionId, text }],
    ]);
  });
}

test("Improvements shows question and answer excerpts for a Planner rule candidate", async (t) => {
  const { elements } = hostDocument(t);
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "decision.humanHistory")
      return {
        previous: [],
        candidates: [],
        plannerQuestionCandidates: [
          {
            id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            taskId: "task-G1-4",
            taskRef: "G1-4",
            basis: "repo-doc",
            digest: "b".repeat(64),
            questionText: "例の順序は？",
            text: "昇順にします。".padEnd(160, "例") + "続き",
          },
        ],
      } satisfies Methods["decision.humanHistory"]["result"] as Methods[M]["result"];
    return request(method, params);
  };
  createHostPanel(channel).connect();
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  const panel = elements.get("decision-candidates")!;
  assert.match(
    panel.visibleText,
    /Planner が答えた質問.*質問 · 例の順序は？.*回答（暫定） · 昇順にします。例+….*G1-4.*repo-doc/,
  );
  assert.doesNotMatch(panel.visibleText, /続き/);
});

test("the improvements screen lets the operator adopt or reject durable rule candidates", async (t) => {
  const { elements, click } = hostDocument(t);
  const scopeId = "a".repeat(64);
  const choiceId = "b".repeat(64);
  let candidates: Methods["decision.humanHistory"]["result"]["candidates"] = [
    {
      id: scopeId,
      type: "scope-add",
      answer: { kind: "N", destination: "分ける" },
      count: 3,
    },
    {
      id: choiceId,
      type: "spec-choice",
      answer: { kind: "choice", label: "A" },
      count: 3,
    },
  ];
  const calls: Methods["decision.reviewCandidate"]["params"][] = [];
  let adopted: Methods["decision.adoptedRules"]["result"] = [];
  const removed: string[] = [];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "decision.humanHistory")
      return { previous: [], candidates } as Methods[M]["result"];
    if (method === "decision.adoptedRules")
      return adopted as Methods[M]["result"];
    if (method === "decision.reviewCandidate") {
      const review = params as Methods["decision.reviewCandidate"]["params"];
      calls.push(review);
      if (review.decision === "adopt")
        adopted = [
          {
            ...candidates.find(({ id }) => id === review.id)!,
            adoptedAt: "2026-12-12T12:00:00Z",
          },
        ];
      candidates = candidates.filter(({ id }) => id !== review.id);
      return {} as Methods[M]["result"];
    }
    if (method === "decision.removeRule") {
      const { id } = params as Methods["decision.removeRule"]["params"];
      removed.push(id);
      adopted = adopted.filter((rule) => rule.id !== id);
      return {} as Methods[M]["result"];
    }
    return request(method, params);
  };
  createHostPanel(channel).connect();
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  const panel = elements.get("decision-candidates")!;
  const more = elements.get("workplace-more")!;
  const menuItem = elements.get("workplace-menu-improvements")!;
  assert.equal(menuItem.textContent, "改善と修理の記録（2 件）");
  assert.equal(more.getAttribute("data-pending-improvements"), "");
  assert.equal(more.getAttribute("aria-label"), "その他、未処理の改善 2 件");
  assert.match(
    panel.visibleText,
    /ルールの候補.*範囲の追加 → N · 分ける ×3.*仕様の選択 → A ×3/,
  );
  assert.doesNotMatch(panel.visibleText, /[ab]{64}/);
  click(`candidate-adopt:${scopeId}`, panel);
  await settle();
  assert.doesNotMatch(panel.visibleText, /分ける/);
  click(`candidate-reject:${choiceId}`, panel);
  await settle();
  assert.equal(panel.hidden, true);
  assert.equal(menuItem.textContent, "改善と修理の記録");
  assert.equal(more.getAttribute("data-pending-improvements"), null);
  assert.equal(more.getAttribute("aria-label"), "その他");
  const rules = elements.get("adopted-rules")!;
  assert.match(rules.visibleText, /採ったルール.*N · 分ける.*ルールにした/);
  click(`rule-remove:${scopeId}`, rules);
  await settle();
  assert.equal(rules.hidden, true);
  assert.deepEqual(removed, [scopeId]);
  assert.match(
    elements.get("empty-improvements")!.visibleText,
    /確認する改善項目はありません/,
  );
  assert.deepEqual(calls, [
    { id: scopeId, decision: "adopt" },
    { id: choiceId, decision: "reject" },
  ]);
});

test("Improvements shows truncated review correction lists and acknowledges through the displayed snapshot", async (t) => {
  const { elements } = hostDocument(t);
  const firstThrough = "7fc9c95f-81b1-4fc8-84b2-8be636ce5c10";
  const laterThrough = "c938a5f4-5461-46cf-b59f-6011b4fe74c1";
  let snapshotThrough: string | undefined = firstThrough;
  const opened: string[] = [];
  const marks: Methods["decision.markReviewCorrectionsSeen"]["params"][] = [];
  const saving = Promise.withResolvers<void>();
  const tasksFixture = createPreviewMethods(
    () => {},
    () => {},
  );
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "decision.humanHistory")
      return {
        previous: [],
        candidates: [],
        ...(snapshotThrough && {
          acceptedUnknownVerdictCount:
            snapshotThrough === firstThrough ? 54 : 1,
          acceptedUnknownVerdictTaskCount:
            snapshotThrough === firstThrough ? 51 : 1,
          acceptedUnknownVerdictUnlinkedEventCount:
            snapshotThrough === firstThrough ? 2 : 0,
          acceptedUnknownVerdictTaskRefs:
            snapshotThrough === firstThrough
              ? ["G1-2", ...Array.from({ length: 49 }, (_, i) => `G${i + 2}-1`)]
              : ["G1-2"],
          acceptedUnknownVerdictThrough: snapshotThrough,
        }),
      } as Methods[M]["result"];
    if (method === "decision.markReviewCorrectionsSeen") {
      marks.push(
        params as Methods["decision.markReviewCorrectionsSeen"]["params"],
      );
      if (marks.length === 1) throw new Error("write-failed");
      if (marks.length === 2) await saving.promise;
      else snapshotThrough = undefined;
      return {} as Methods[M]["result"];
    }
    if (method === "task.get") {
      const { id } = params as Methods["task.get"]["params"];
      opened.push(id);
      return tasksFixture["task.get"]({ id }) as Methods[M]["result"];
    }
    return request(method, params);
  };
  createHostPanel(channel).connect();
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  assert.equal(elements.get("review-corrections")!.hidden, false);
  assert.match(
    elements.get("accepted-unknown-verdict-count")!.visibleText,
    /答え直しの合格を受理 · 未確認 54 件/,
  );
  assert.equal(elements.get("empty-improvements")!.hidden, true);
  const tasks = elements.get("accepted-unknown-verdict-tasks")!;
  assert.equal(tasks.children.length, 50);
  const omitted = elements.get("accepted-unknown-verdict-omitted")!;
  const unlinked = elements.get("accepted-unknown-verdict-unlinked")!;
  const note = elements.get("review-corrections-seen-note")!;
  assert.equal(omitted.visibleText, "ほか 1 件は一覧にない");
  assert.equal(
    unlinked.visibleText,
    "Task 参照を表示できない記録が 2 件あります。",
  );
  assert.match(note.visibleText, /一覧にない分も確認済みになります/);
  const link = tasks.children[0]!.children[0]!;
  assert.equal(link.textContent, "G1-2");
  assert.equal(link.getAttribute("href"), "/tasks/G1-2");
  link.click();
  await settle();
  assert.deepEqual(opened, ["G1-2"]);
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  const confirm = elements.get("review-corrections-seen")!;
  const error = elements.get("review-corrections-error")!;
  assert.equal(confirm.hidden, false);
  confirm.click();
  await settle();
  assert.deepEqual(marks, [{ through: firstThrough }]);
  assert.match(error.visibleText, /確認を保存できませんでした/);
  assert.equal(confirm.disabled, false);
  assert.match(
    elements.get("accepted-unknown-verdict-count")!.visibleText,
    /未確認 54 件/,
  );

  // A correction that arrives before the click is still outside the displayed snapshot.
  snapshotThrough = laterThrough;
  confirm.click();
  assert.equal(confirm.disabled, true);
  confirm.click();
  assert.deepEqual(marks, [
    { through: firstThrough },
    { through: firstThrough },
  ]);
  saving.resolve();
  await settle();
  assert.equal(confirm.disabled, false);
  assert.equal(error.hidden, true);
  assert.match(
    elements.get("accepted-unknown-verdict-count")!.visibleText,
    /未確認 1 件/,
  );
  assert.equal(omitted.hidden, true);
  assert.equal(unlinked.hidden, true);
  assert.equal(note.hidden, true);
  confirm.focus();
  confirm.click();
  await settle();
  assert.deepEqual(marks.at(-1), { through: laterThrough });
  assert.equal(confirm.hidden, true);
  assert.equal(elements.get("review-corrections")!.hidden, true);
  assert.equal(tasks.children.length, 0);
  assert.equal(elements.get("empty-improvements")!.hidden, false);
  assert.equal(document.activeElement, elements.get("screen-back"));
});

test("Workplace reviews auto-merge samples only in Improvements", async (t) => {
  const { elements, inbox, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const sample = methods["inbox.list"]({}).find(
    ({ kind }) => kind === "task-v2-auto-merge-sample",
  )!;
  const calls: Methods["inbox.markSeen"]["params"][] = [];
  const markSeen = methods["inbox.markSeen"];
  methods["inbox.markSeen"] = (params) => {
    calls.push(params);
    if (calls.length === 1) throw new Error("offline");
    return markSeen(params);
  };
  const host = createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel);
  host.connect();
  await settle();
  assert.doesNotMatch(inbox.visibleText, /抜き取り/);

  elements.get("workplace-menu-improvements")!.click();
  await settle();
  const panel = elements.get("review-samples")!;
  const okay = `sample-ok:${sample.id}`;
  assert.equal(panel.hidden, false);
  assert.match(panel.visibleText, /抜き取り.*G5-1.*自動マージの確認/);
  assert.deepEqual(
    panel
      .querySelectorAll("a")
      .map((link) => [link.textContent, link.getAttribute("href")]),
    [["差分を見る", `${sample.prUrl}/files`]],
  );
  assert.deepEqual(calls, []);

  click(okay, panel);
  await settle();
  assert.match(panel.visibleText, /抜き取りの確認を保存できませんでした/);
  assert.equal(findAction(okay, panel)!.disabled, false);
  click(okay, panel);
  await settle();
  assert.deepEqual(calls, [{ ids: [sample.id] }, { ids: [sample.id] }]);
  assert.equal(panel.hidden, true);
  assert.equal(elements.get("decision-candidates")!.hidden, false);
  assert.equal(elements.get("empty-improvements")!.hidden, true);
});

test("returning a sample opens its PR and records the decision", async (t) => {
  const { elements, click, findAction } = hostDocument(t);
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const sample = methods["inbox.list"]({}).find(
    ({ kind }) => kind === "task-v2-auto-merge-sample",
  )!;
  const calls: unknown[] = [];
  t.mock.method(window, "open", (...args: Parameters<typeof window.open>) => {
    calls.push(args);
    return null;
  });
  const returnSample = methods["inbox.returnSample"];
  let returns = 0;
  methods["inbox.returnSample"] = (params) => {
    calls.push(params);
    if (++returns === 1) throw new Error("offline");
    return returnSample(params);
  };
  createHostPanel({
    socket: { readyState: 1 },
    async request<M extends keyof Methods>(
      method: M,
      params: Methods[M]["params"],
    ) {
      return methods[method](params);
    },
  } as unknown as WorkplaceChannel).connect();
  elements.get("workplace-menu-improvements")!.click();
  await settle();
  const panel = elements.get("review-samples")!;
  const key = `sample-return:${sample.id}`;
  click(key, panel);
  await settle();
  assert.match(panel.visibleText, /抜き取りの差し戻しを保存できませんでした/);
  assert.equal(findAction(key, panel)!.disabled, false);
  click(key, panel);
  await settle();
  const expected = [
    [sample.prUrl, "_blank", "noopener,noreferrer"],
    { id: sample.id },
  ];
  assert.deepEqual(calls, [...expected, ...expected]);
  assert.equal(panel.hidden, true);
});

test("decision queue merges a Task with the current revision and review digest", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { elements, inbox, click, findAction } = hostDocument(t);
  const preview = createPreviewMethods(
    () => {},
    () => {},
  );
  const original = preview["task.get"]({ id: "task-G1-8" });
  const { id, goalId, goalRef, ref } = original;
  const revision = 42;
  const at = "2026-12-10T00:00:00Z";
  const task: TaskDetail = {
    ...original,
    workflow: {
      ...original.workflow!,
      revision,
      stage: "merge-queue",
      holdReason: null,
      merge: {
        authorized: false,
        defaultMethod: "merge",
        actions: { squash: true, merge: true },
        reviewDigest: first,
        humanReviewPaths: ["docs/decision.md"],
        protectedPaths: ["AGENTS.md"],
      },
    },
  };
  const item = {
    id: `task-v2-merge:${id}:${revision}`,
    kind: "task-v2-merge",
    state: "open",
    weight: "action",
    at,
    title: "Task のマージ待ち",
    next: "マージを承認してください。",
    subject: { taskId: id, taskRef: ref, goalId, goalRef },
    prNumber: 17,
    prUrl: "https://github.com/example/project/pull/17",
    taskMerge: { revision, actions: { squash: true, merge: true } },
  } satisfies PanelInboxItem;
  const calls: Methods["task.merge"]["params"][] = [];
  const unexpected: (keyof Methods)[] = [];
  const channel = goalChannel([]);
  const request = channel.request.bind(channel);
  channel.request = async <M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
  ) => {
    if (method === "inbox.list") return [item] as Methods[M]["result"];
    if (method === "task.get") return task as Methods[M]["result"];
    if (method === "task.merge") {
      calls.push(params as Methods["task.merge"]["params"]);
      return { queued: true, revision: revision + 1 } as Methods[M]["result"];
    }
    if (method === "task.review" || method === "concierge.draft")
      unexpected.push(method);
    return request(method, params);
  };
  const host = createHostPanel(channel);
  host.connect();
  await settle();
  assert.match(inbox.visibleText, /レビュー.*docs\/decision\.md.*AGENTS\.md/);
  click(`detail:${item.id}`, inbox);
  const detail = elements.get("home")!.querySelector(".decision-evidence")!;
  assert.match(detail.visibleText, /CI.*レビュー.*マージ待ち/);
  assert.match(detail.visibleText, /PR #17/);
  const card = findAction(`card:${item.id}`, inbox)!;
  assert.doesNotMatch(card.visibleText, /PR #17/);
  assert.deepEqual(
    card
      .querySelector(".decision-links")
      ?.children.map(({ visibleText }) => visibleText),
    ["⧉ Task", "◎ Goal", "± 差分", "↗ PR", "≡ 記録"],
  );
  const diff = detail.find(
    ({ tag, textContent }) =>
      tag === "a" && textContent === "GitHub で差分を開く",
  );
  assert.equal(diff?.getAttribute("href"), `${item.prUrl}/files`);
  assert.equal(
    findAction(`approve:${item.id}`, inbox)?.textContent,
    "マージする",
  );
  const destination = `destination:${item.id}`;
  click(`reject:${item.id}`, inbox);
  findAction(`${destination}:option:2`, inbox)!.dispatchEvent(
    new Event("change"),
  );
  click(`${destination}:send`, inbox);
  t.mock.timers.tick(10_000);
  await settle();
  await host.refresh();
  assert.deepEqual(calls, []);
  assert.deepEqual(unexpected, []);
  assert.match(inbox.visibleText, /止めておく.*引き続き判断待ち/);
  assert.doesNotMatch(inbox.visibleText, /回答済み/);
  assert.equal(
    elements.get("home-decisions-heading")!.textContent,
    "あなたの判断（1 件）",
  );
  assert.equal(
    elements.get("home-decisions-heading")!.textContent,
    "あなたの判断（1 件）",
  );
  click(`approve:${item.id}`, inbox);
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(calls, [
    { id, revision, method: "merge", reviewDigest: first },
  ]);
  assert.match(
    openWorkFold(inbox, "answered-decisions").visibleText,
    /回答済み.*マージの処理に進みます/,
  );
});
