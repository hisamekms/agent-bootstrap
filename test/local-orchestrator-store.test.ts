import {
  parseChecksConfig,
  resolveChecks,
} from "../src/local-orchestrator/checks.ts";
import {
  beginCheckRun,
  finishCheckRun,
  initV2Task,
  recordCollision,
  recordFootprint,
  recordPacing,
  transitionV2Task,
  v2Task,
} from "../src/local-orchestrator/workflow-store.ts";
import { INSTRUCTION_LAYER_MAX_BYTES } from "../src/instruction-layers.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, test } from "node:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportOrchestrator } from "../src/local-orchestrator/export.ts";
import {
  ContractError,
  canonicalJson,
  contentDigest,
  goalBranch,
  resolvePolicy,
  validateGoalContent,
  validateResearchQuestion,
  validateResearchReport,
  validateTaskContent,
} from "../src/local-orchestrator/model.ts";
import {
  goalDependencyCycle,
  pathsOverlap,
} from "../src/local-orchestrator/goal-overlap.ts";
import {
  MAX_TASK_RETRIES,
  MAX_TASK_RETRY_OVERRIDES,
  OrchestratorStore,
  OrchestratorStoreError,
  type Answerer,
  type GoalDiscardBinding,
  type Operator,
  type Origin,
  type ResearchRequest,
} from "../src/local-orchestrator/store.ts";
import {
  type HostCheckContent,
  type HostCheckDeclaration,
  validateHostCheckContent,
} from "../src/local-orchestrator/host-checks.ts";
import { hostCheckApproval } from "../src/local-orchestrator/host-check-carry-over.ts";
import { readOperatorTask } from "../src/local-orchestrator/operator-read.ts";
import { remoteGoalBranch } from "../src/publish/journal.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    exec(sql: string): unknown;
    query(sql: string): {
      get(...values: string[]): unknown;
      all(...values: string[]): unknown[];
      run(...values: (string | number)[]): unknown;
    };
    close(): void;
  };
};

const operator: Operator = { kind: "operator" };
const human: Answerer = { kind: "human" };
const host = { kind: "host" } as const;

function reviewerAnswer(executionId: string) {
  return { kind: "agent", executionId, model: "claude-test" } as const;
}
const budgets = { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 };
const goal = {
  title: "Goal",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["src/x/"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 3,
    budgets,
  },
};
const task = {
  title: "Task",
  description: "",
  acceptance: ["Pass"],
  actor: "Executor",
  profile: "base",
  paths: ["src/x/a.ts"],
  dependsOn: [],
  budgets,
};

let folder: string;
let filename: string;
let store: OrchestratorStore;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "local-orchestrator-"));
  filename = join(folder, "state.sqlite");
  store = OrchestratorStore.open(filename, null);
});

afterEach(() => {
  store.close();
  rmSync(folder, { recursive: true, force: true });
});

test("upgrades v10 state without host-check run tables", () => {
  const id = goalId();
  const events = store.listEvents({ limit: 20 });
  store.close();
  const v10 = new Database(filename);
  try {
    v10.exec(`
      DROP TABLE task_retry_notes; DROP TABLE goal_decompositions;
      DROP TABLE host_check_results;
      DROP TABLE host_check_runs;
      PRAGMA user_version=10;
    `);
  } finally {
    v10.close();
  }
  assert.equal(OrchestratorStore.inspectHostCheckJob(filename), null);
  store = OrchestratorStore.open(filename, null);
  assert.equal(store.getGoal(id)?.id, id);
  assert.deepEqual(store.listEvents({ limit: 20 }), events);
  assert.equal(store.hostCheckJob(), null);
  const upgraded = new Database(filename);
  try {
    assert.deepEqual(upgraded.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    assert.deepEqual(upgraded.query("PRAGMA foreign_key_check").all(), []);
  } finally {
    upgraded.close();
  }
});

test("upgrades v11 host-check runs and preserves their result foreign keys", () => {
  const registered = store.proposeTask({ ...task, goalId: goalId() }, operator);
  assert.equal(registered.status, "registered");
  store.close();
  const runs = "SELECT rowid, * FROM host_check_runs ORDER BY rowid";
  const results = "SELECT * FROM host_check_results ORDER BY rowid";
  const addFault =
    "UPDATE host_check_runs SET status = 'host-fault' WHERE rowid = 23";
  const v11 = new Database(filename);
  let previousRuns: unknown[];
  let previousResults: unknown[];
  try {
    v11.exec(`
      PRAGMA foreign_keys=ON;
      DROP TABLE task_retry_notes; DROP TABLE goal_decompositions;
      DROP TABLE host_check_results;
      DROP TABLE host_check_runs;
      CREATE TABLE host_check_runs (
        proposal_id TEXT PRIMARY KEY REFERENCES proposals(id),
        task_id TEXT NOT NULL REFERENCES tasks(id),
        retries INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'interrupted', 'tampered', 'cleared', 'passed', 'failed', 'lapsed')),
        check_name TEXT NOT NULL, msb_home TEXT, pid INTEGER NOT NULL,
        integration_proposal_id TEXT REFERENCES proposals(id)
      ) STRICT;
      CREATE UNIQUE INDEX host_check_job ON host_check_runs ((1))
        WHERE status IN ('running', 'interrupted', 'tampered');
      CREATE TABLE host_check_results (
        proposal_id TEXT NOT NULL REFERENCES host_check_runs(proposal_id),
        check_name TEXT NOT NULL, result TEXT NOT NULL CHECK (json_valid(result)),
        PRIMARY KEY (proposal_id, check_name)
      ) STRICT;
      INSERT INTO host_check_runs (rowid, proposal_id, task_id, retries,
        status, check_name, msb_home, pid, integration_proposal_id)
        SELECT 23, proposal_id, id, 1, 'failed', 'fixture', NULL, 123, NULL FROM tasks;
      INSERT INTO host_check_runs (rowid, proposal_id, task_id, retries,
        status, check_name, msb_home, pid, integration_proposal_id)
        SELECT 42, p.id, t.id, 2, 'interrupted', 'next', '/fixture/msb', 456, t.proposal_id
        FROM tasks t CROSS JOIN proposals p WHERE p.kind = 'goal';
      INSERT INTO host_check_results SELECT proposal_id, check_name, '{"cleanupFailed":true}'
        FROM host_check_runs WHERE rowid = 23;
      PRAGMA user_version=11;
    `);
    previousRuns = v11.query(runs).all();
    previousResults = v11.query(results).all();
    assert.equal(previousRuns.length, 2);
    assert.equal(previousResults.length, 1);
    assert.throws(() => v11.exec(addFault), /CHECK constraint failed/);
    assert.deepEqual(v11.query("PRAGMA foreign_key_check").all(), []);
  } finally {
    v11.close();
  }

  store = OrchestratorStore.open(filename, null);
  const upgraded = new Database(filename);
  try {
    assert.deepEqual(upgraded.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    assert.deepEqual(upgraded.query(runs).all(), previousRuns);
    assert.deepEqual(upgraded.query(results).all(), previousResults);
    assert.deepEqual(upgraded.query("PRAGMA foreign_key_check").all(), []);
    assert.throws(
      () => upgraded.exec(addFault),
      /UNIQUE constraint failed.*host_check_job/,
    );
    upgraded.exec(
      "UPDATE host_check_runs SET status = 'cleared' WHERE rowid = 42",
    );
    upgraded.exec(addFault);
    assert.partialDeepStrictEqual(store.blockedHostCheck(), {
      status: "host-fault",
      fault: "cleanup",
    });
    upgraded.exec("PRAGMA foreign_keys=ON");
    assert.throws(
      () => upgraded.exec("DELETE FROM host_check_runs WHERE rowid = 23"),
      /FOREIGN KEY constraint failed/,
    );
  } finally {
    upgraded.close();
  }
});

function approve(
  proposal: { id: string; digest: string },
  answerer: Answerer = human,
) {
  return store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer,
  });
}

function goalId(content: unknown = goal): string {
  const registered = approve(store.proposeGoal(content, operator));
  if (!registered.goalId) throw new Error("Goal registration failed");
  return registered.goalId;
}

const researchReport = {
  report: "The source describes the behavior.",
  sources: [
    { url: "https://example.com/private-path?q=1", title: "Reference" },
  ],
};
const researchRequest = {
  callerExecutionId: "caller-run",
  callerActor: "Concierge",
  question: "What does the source say?\n\t調査",
} as const satisfies ResearchRequest;

function requestResearch(overrides: Partial<ResearchRequest> = {}) {
  const receipt = store.requestResearch({ ...researchRequest, ...overrides });
  assert.equal(receipt.status, "requested");
  return receipt.id;
}

test("Researcher question validation bounds the UTF-8 question and rejects control characters", () => {
  const question = "あ".repeat(2729) + "\n\tx";
  assert.equal(Buffer.byteLength(question), 8190);
  assert.equal(validateResearchQuestion(question), question);
  // Escaping may double the JSON form; it still fits the exec input.
  const escaped = "\\".repeat(8192);
  assert.equal(validateResearchQuestion(escaped), escaped);
  for (const invalid of [
    null,
    "",
    " \t\n",
    question + "xyz",
    "\\".repeat(8193),
    "a\0",
    "a\r",
    "a\u001b",
    "a\u007f",
    "a\u0085",
    "a\ud800",
  ])
    assert.throws(() => validateResearchQuestion(invalid), ContractError);
});

test("Researcher report validation enforces UTF-8 sizes, counts and exact fields", () => {
  const report = "あ".repeat(21845) + "x";
  const url = "https://example.com/" + "あ".repeat(676);
  assert.equal(Buffer.byteLength(url), 2048);
  const source = { url, title: "😀".repeat(200) };
  const sources = Array.from({ length: 64 }, () => source);
  assert.deepEqual(validateResearchReport({ report, sources }), {
    report,
    sources,
  });
  assert.deepEqual(validateResearchReport({ report: "x", sources: [] }), {
    report: "x",
    sources: [],
  });
  for (const invalid of [
    null,
    { report: "", sources: [] },
    { report: report + "x", sources: [] },
    { report, sources: [...sources, source] },
    { report, sources: [{ ...source, url: url + "x" }] },
    { report, sources: [{ ...source, title: source.title + "x" }] },
    { report, sources: [{ ...source, url: "http://example.com" }] },
    { report, sources: [{ ...source, url: "https://" }] },
    { report, sources: [{ ...source, url: "https:///example.com" }] },
    { report, sources: [{ url }] },
    { report, sources: [{ ...source, extra: true }] },
    { report, sources, extra: true },
  ])
    assert.throws(() => validateResearchReport(invalid), ContractError);
});

test("Research requests persist the caller and atomically audit question metadata", () => {
  const { callerExecutionId, question } = researchRequest;
  const digest = createHash("sha256").update(question).digest("hex");
  const id = requestResearch();
  const call = store.researchCall(id);
  assert.partialDeepStrictEqual(call, {
    id,
    callerExecutionId,
    callerActor: "Concierge",
    goalId: null,
    taskId: null,
    question,
    questionSha256: digest,
    status: "requested",
    researcherExecutionId: null,
    report: null,
    reportSha256: null,
    failureCode: null,
    startedAt: null,
    finishedAt: null,
  });
  assert.deepEqual(store.researchCallsForExecution(callerExecutionId), [call]);
  assert.deepEqual(store.researchCallsForExecution("other-run"), []);
  assert.equal(store.researchCall("missing"), null);
  const [event] = store.listEvents({ subjectId: id, limit: 10 });
  assert.equal(event?.kind, "policy.gray-allowed");
  assert.equal(event.at, call?.createdAt);
  assert.equal(event.executionId, callerExecutionId);
  assert.partialDeepStrictEqual(event.data, {
    category: "research-disclosure",
    bytes: Buffer.byteLength(question),
    callerExecutionId,
    callerActor: "Concierge",
    goalId: null,
    taskId: null,
    subject: { kind: "research-call", id },
  });
  assert.ok(!JSON.stringify(event.data).includes("What does the source say?"));
  assert.ok(!JSON.stringify(event.data).includes(digest));
});

const limitRefusal = { status: "refused", code: "research-limit" } as const;

test("Known caller executions supply authoritative actor, Goal and Task context", () => {
  const goal = goalId();
  const taskReceipt = store.proposeTask({ ...task, goalId: goal }, operator);
  assert.equal(taskReceipt.status, "registered");
  const taskId = taskReceipt.taskId!;
  assert.ok(store.claimTask(taskId));
  const executor = store.createExecution({
    actor: "Executor",
    mode: "task",
    requestedBy: host,
    taskId,
  });
  const verification = store.createExecution({
    actor: "Reviewer",
    mode: "verification",
    requestedBy: host,
    taskId,
  });
  const id = requestResearch({
    callerExecutionId: executor.id,
    callerActor: "Planner",
    goalId: "unrelated-goal",
    taskId: "unrelated-task",
  });
  const context = { callerActor: "Executor", goalId: goal, taskId };
  assert.partialDeepStrictEqual(store.researchCall(id), context);
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: id, limit: 1 })[0]?.data,
    context,
  );
  assert.throws(
    () =>
      store.requestResearch({
        ...researchRequest,
        callerActor: "Reviewer",
        callerExecutionId: verification.id,
      }),
    { code: "context-mismatch" },
  );
});

test("Unknown research callers must be Concierge without Goal or Task context", () => {
  for (const invalid of [
    { ...researchRequest, callerActor: "Executor" },
    { ...researchRequest, callerActor: "Researcher" },
    { ...researchRequest, goalId: "goal" },
    { ...researchRequest, taskId: "task" },
  ] as const)
    assert.throws(() => store.requestResearch(invalid as ResearchRequest), {
      code: "context-mismatch",
    });
  assert.deepEqual(
    store.researchCallsForExecution(researchRequest.callerExecutionId),
    [],
  );
});

test("Researcher execution IDs cannot be reused or call research recursively", async () => {
  const id = requestResearch();
  assert.throws(
    () => store.startResearch(id, researchRequest.callerExecutionId),
    {
      code: "context-mismatch",
    },
  );
  const otherCaller = "other-caller";
  requestResearch({ callerExecutionId: otherCaller });
  assert.throws(() => store.startResearch(id, otherCaller), {
    code: "context-mismatch",
  });
  store.startResearch(id, "research-run");
  const recursive = { ...researchRequest, callerExecutionId: "research-run" };
  assert.throws(() => store.requestResearch(recursive), {
    code: "context-mismatch",
  });
  assert.throws(() => store.refuseResearch(recursive, "credential-leak"), {
    code: "context-mismatch",
  });
  await store.failResearch(id, "timeout");
  assert.throws(() => store.requestResearch(recursive), {
    code: "context-mismatch",
  });
  const nextId = requestResearch();
  assert.throws(() => store.startResearch(nextId, "research-run"), {
    code: "context-mismatch",
  });
  assert.deepEqual(store.startResearch(nextId, "different-research-run"), {
    status: "running",
  });
});

test("Research quotas count successful and failed calls and ignore refused calls", async () => {
  // A failed call already disclosed its question, so it uses quota.
  for (let index = 0; index < 16; index++) {
    await store.failResearch(requestResearch(), "timeout");
    store.refuseResearch(researchRequest, "credential-leak");
  }
  for (let index = 0; index < 16; index++) {
    const id = requestResearch();
    const runId = `research-${index}`;
    store.startResearch(id, runId);
    await store.completeResearch(id, runId, researchReport);
  }
  const events = store.listEvents({ limit: 100 });
  assert.deepEqual(store.requestResearch(researchRequest), limitRefusal);
  assert.deepEqual(store.listEvents({ limit: 100 }), events);
  requestResearch({ callerExecutionId: "other-caller" });
});

test("Research concurrency counts pending requests and uses store configuration", async () => {
  const first = requestResearch();
  assert.deepEqual(store.requestResearch(researchRequest), limitRefusal);
  store.startResearch(first, "research-one");
  assert.deepEqual(store.requestResearch(researchRequest), limitRefusal);
  await store.failResearch(first, "timeout", "VM deadline expired");
  assert.deepEqual(store.listEvents({ subjectId: first, limit: 1 })[0]?.data, {
    code: "timeout",
    detail: "VM deadline expired",
  });

  store.close();
  store = OrchestratorStore.open(filename, null, undefined, {
    researchLimits: { maxCalls: 3, maxConcurrent: 2 },
  });
  const second = requestResearch();
  const third = requestResearch();
  assert.deepEqual(store.requestResearch(researchRequest), limitRefusal);
  assert.deepEqual(store.startResearch(second, "research-two"), {
    status: "running",
  });
  assert.deepEqual(store.startResearch(third, "research-three"), {
    status: "running",
  });

  store.close();
  store = OrchestratorStore.open(filename, null, undefined, {
    researchLimits: { maxCalls: 1, maxConcurrent: 2 },
  });
  const other = { ...researchRequest, callerExecutionId: "other-caller" };
  requestResearch(other);
  assert.deepEqual(store.requestResearch(other), limitRefusal);
});

test("Research start enforces the store concurrency limit for queued calls", () => {
  store.close();
  store = OrchestratorStore.open(filename, null, undefined, {
    researchLimits: { maxConcurrent: 2 },
  });
  const first = requestResearch();
  const second = requestResearch();
  store.startResearch(first, "research-one");
  store.close();
  store = OrchestratorStore.open(filename, null);
  assert.deepEqual(store.startResearch(second, "research-two"), limitRefusal);
  assert.equal(store.researchCall(second)?.status, "requested");
  assert.equal(store.researchCall(second)?.researcherExecutionId, null);
});

test("Credential refusal is recorded at quota without question text or digest", () => {
  store.close();
  store = OrchestratorStore.open(filename, null, undefined, {
    researchLimits: { maxCalls: 1 },
  });
  requestResearch();
  assert.deepEqual(store.requestResearch(researchRequest), limitRefusal);
  const question = "sk-ant-" + "z".repeat(32) + " 調査";
  const digest = createHash("sha256").update(question).digest("hex");
  const receipt = store.refuseResearch(
    { ...researchRequest, question },
    "credential-leak",
  );
  assert.equal(receipt.status, "refused");
  assert.partialDeepStrictEqual(store.researchCall(receipt.id), {
    status: "refused",
    question: null,
    questionSha256: null,
    failureCode: "credential-leak",
  });
  const events = store.listEvents({ subjectId: receipt.id, limit: 10 });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.kind, "research.refused");
  assert.deepEqual(events[0]?.data, {
    code: "credential-leak",
    bytes: Buffer.byteLength(question),
    callerActor: "Concierge",
    goalId: null,
    taskId: null,
  });
  assert.deepEqual(
    store.operatorDeviceRead((db) => db.query("PRAGMA secure_delete").get()),
    { secure_delete: 1 },
  );
  assert.ok(readFileSync(filename + "-wal").length > 0);
  for (const path of [filename, filename + "-wal"]) {
    const file = readFileSync(path);
    assert.ok(!file.includes(Buffer.from(question)));
    assert.ok(!file.includes(Buffer.from(digest)));
  }
  assert.throws(() => store.startResearch(receipt.id, "late"), {
    code: "invalid-transition",
  });
});

test("Research completion stores report and audits only digests, sizes and distinct hostnames", async () => {
  const id = requestResearch();
  store.startResearch(id, "research-run");
  const report = {
    ...researchReport,
    sources: [
      ...researchReport.sources,
      { url: "https://EXAMPLE.COM/elsewhere", title: "Same host" },
      { url: "https://example.org:443/reference", title: "Other host" },
    ],
  };
  assert.deepEqual(await store.completeResearch(id, "research-run", report), {
    status: "succeeded",
    report,
  });
  const digest = contentDigest(report);
  const call = store.researchCall(id);
  assert.partialDeepStrictEqual(call, {
    id,
    status: "succeeded",
    report,
    reportSha256: digest,
    researcherExecutionId: "research-run",
    failureCode: null,
  });
  assert.ok(call?.startedAt && call.finishedAt);
  const events = store.listEvents({ subjectId: id, limit: 10 });
  const recorded = events.find(({ kind }) => kind === "research.recorded");
  assert.equal(recorded?.at, call.finishedAt);
  assert.equal(recorded?.executionId, researchRequest.callerExecutionId);
  assert.deepEqual(recorded?.data, {
    digest,
    bytes: Buffer.byteLength(canonicalJson(report)),
    sourceHosts: ["example.com", "example.org"],
  });
  const fetches = events.filter(
    ({ data }) =>
      (data as { category?: string }).category === "research-public-fetch",
  );
  assert.deepEqual(
    fetches.map(({ data }) => (data as { hostname: string }).hostname).sort(),
    ["example.com", "example.org"],
  );
  assert.ok(fetches.every(({ at }) => at === call.finishedAt));
  assert.ok(!JSON.stringify(events).includes("private-path"));
  assert.ok(!JSON.stringify(events).includes("Same host"));
});

test("Research completion fails on invalid output", async () => {
  const id = requestResearch();
  store.startResearch(id, "research-run");
  await assert.rejects(
    store.completeResearch(id, "research-run", {
      ...researchReport,
      report: "",
    }),
    ContractError,
  );
  assert.partialDeepStrictEqual(store.researchCall(id), {
    status: "failed",
    failureCode: "research-report-invalid",
    report: null,
    reportSha256: null,
  });
});

test("Research completion requires the execution that started the call", async () => {
  const id = requestResearch();
  store.startResearch(id, "research-run");
  const events = store.listEvents({ subjectId: id, limit: 10 });
  await assert.rejects(
    store.completeResearch(id, "wrong-run", researchReport),
    { code: "context-mismatch" },
  );
  assert.equal(store.researchCall(id)?.status, "running");
  assert.deepEqual(store.listEvents({ subjectId: id, limit: 10 }), events);
});

const sampleCredential = "sk-ant-" + "a".repeat(32);
test("Research failure drops detail on credential hits and scanner errors", async () => {
  for (const [detail, scan] of [
    [sampleCredential, undefined],
    [
      "Sensitive provider detail",
      async (subject: string | Uint8Array) => {
        if (subject === "Sensitive provider detail") throw new Error("hit");
      },
    ],
    [
      "Ordinary provider detail",
      async () => {
        throw new Error("scanner unavailable");
      },
    ],
  ] as const) {
    const id = requestResearch();
    await store.failResearch(id, "provider-failed", detail, scan);
    const [event] = store.listEvents({ subjectId: id, limit: 1 });
    assert.equal(event?.kind, "research.failed");
    assert.deepEqual(event.data, { code: "provider-failed" });
  }
});

test("Exclusive Concierge startup recovers only research interrupted before this process", async () => {
  const pending = requestResearch({ question: sampleCredential });
  const running = requestResearch({ callerExecutionId: "old-run" });
  store.startResearch(running, "research-run");
  const finished = requestResearch({ callerExecutionId: "finished-run" });
  await store.failResearch(finished, "timeout");
  const live = requestResearch({ callerExecutionId: "live-run" });
  const db = new Database(filename);
  try {
    const age = db.query(
      "UPDATE research_calls SET created_at = ? WHERE id = ?",
    );
    for (const id of [pending, running, finished])
      age.get("2000-01-01T00:00:00.000Z", id);
  } finally {
    db.close();
  }

  store.close();
  store = OrchestratorStore.open(filename, null);
  assert.equal(store.researchCall(pending)?.status, "requested");
  const started = store.researchCall(running);
  assert.ok(started?.question && started.questionSha256);
  store.startSession("Concierge", "runtime", true);
  assert.equal(statSync(`${filename}-wal`).size, 0);
  assert.partialDeepStrictEqual(store.researchCall(pending), {
    question: null,
    questionSha256: null,
  });
  assert.partialDeepStrictEqual(store.researchCall(running), {
    question: started.question,
    questionSha256: started.questionSha256,
  });
  for (const id of [pending, running]) {
    const call = store.researchCall(id);
    assert.partialDeepStrictEqual(call, {
      status: "failed",
      failureCode: "interrupted",
    });
    const failures = store
      .listEvents({ subjectId: id, limit: 10 })
      .filter(({ kind }) => kind === "research.failed");
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.at, call?.finishedAt);
    assert.equal(failures[0]?.executionId, call?.callerExecutionId);
    assert.deepEqual(failures[0]?.data, { code: "interrupted" });
  }
  assert.equal(store.researchCall(finished)?.failureCode, "timeout");
  assert.equal(store.researchCall(live)?.status, "requested");
  const events = store.listEvents({ limit: 20 });
  store.recoverInterruptedResearch();
  assert.deepEqual(store.listEvents({ limit: 20 }), events);
});

test("v27 active Concierge sessions migrate as resident sessions", () => {
  const { id } = store.startSession("Concierge", "legacy-launcher", true);
  store.close();
  const legacy = new Database(filename);
  try {
    legacy.exec(`
      ALTER TABLE actor_sessions DROP COLUMN session_kind;
      PRAGMA user_version=27;
    `);
  } finally {
    legacy.close();
  }

  store = OrchestratorStore.open(filename, null);
  assert.equal(store.isActiveConciergeSession(id), true);
  for (const kind of ["scheduler", "interactive"] as const)
    assert.throws(() => store.startSession("Concierge", "new-launcher", kind), {
      code: "session-busy",
    });
  store.endSession(id);
  const interactive = store.startSession(
    "Concierge",
    "on-demand",
    "interactive",
  );
  const scheduler = store.startSession("Concierge", "workplace", "scheduler");
  assert.deepEqual(
    store.reconciliationPreview().sessions,
    [interactive.id, scheduler.id].sort(),
  );
});

test("Launch-time scrubbing commits even when a reader prevents WAL truncation", async () => {
  const id = requestResearch({ question: sampleCredential });
  const reader = new Database(filename);
  try {
    reader.exec("BEGIN");
    reader.query("SELECT question FROM research_calls").get();
    await store.failResearch(id, "credential-leak", { scrubQuestion: true });
    assert.partialDeepStrictEqual(store.researchCall(id), {
      status: "failed",
      failureCode: "credential-leak",
      question: null,
      questionSha256: null,
    });
    assert.ok(statSync(`${filename}-wal`).size > 0);
    reader.exec("ROLLBACK");
    const next = requestResearch({
      callerExecutionId: "next-run",
      question: sampleCredential,
    });
    await store.failResearch(next, "credential-leak", { scrubQuestion: true });
    assert.equal(statSync(`${filename}-wal`).size, 0);
  } finally {
    reader.close();
  }
});

for (const [field, value] of Object.entries({
  report: { ...researchReport, report: sampleCredential },
  title: {
    ...researchReport,
    sources: [{ ...researchReport.sources[0]!, title: sampleCredential }],
  },
  url: {
    ...researchReport,
    sources: [{ url: `https://example.com/${sampleCredential}`, title: "" }],
  },
  hostname: {
    ...researchReport,
    sources: [
      {
        url: `https://${sampleCredential.replace("-", "%2D")}.example.com/`,
        title: "",
      },
    ],
  },
  "serialized report": {
    report: '"accessToken":"fixture-access"',
    sources: [
      { url: "https://example.com", title: '"refreshToken":"fixture-refresh"' },
      { url: "https://example.org", title: '"expiresAt":123' },
    ],
  },
})) {
  test(`Researcher rejects a credential hit in the ${field}`, async () => {
    const id = requestResearch();
    store.startResearch(id, "research-run");
    assert.deepEqual(await store.completeResearch(id, "research-run", value), {
      status: "failed",
      code: "credential-leak",
    });
    assert.partialDeepStrictEqual(store.researchCall(id), {
      status: "failed",
      failureCode: "credential-leak",
      report: null,
      reportSha256: null,
    });
    const events = store.listEvents({ subjectId: id, limit: 10 });
    assert.equal(events[0]?.kind, "research.failed");
    assert.deepEqual(events[0]?.data, { code: "credential-leak" });
    assert.ok(
      !events.some(
        ({ kind, data }) =>
          kind === "research.recorded" ||
          (data as { category?: string }).category === "research-public-fetch",
      ),
    );
    assert.ok(!JSON.stringify(events).includes(sampleCredential));
    const db = new Database(filename);
    try {
      assert.deepEqual(
        db.query("SELECT report_json, report_sha256 FROM research_calls").all(),
        [{ report_json: null, report_sha256: null }],
      );
    } finally {
      db.close();
    }
  });
}

for (const [operation, predicate] of [
  ["request", "NEW.kind = 'policy.gray-allowed'"],
  ["start", "NEW.kind = 'research.started'"],
  ["screening refusal", "NEW.kind = 'research.refused'"],
  ["fail", "NEW.kind = 'research.failed'"],
  ["complete", "NEW.kind = 'research.recorded'"],
  ["complete", "json_extract(NEW.data, '$.hostname') = 'example.org'"],
] as const) {
  test(`Research ${operation} rolls back when audit rejects ${predicate}`, async () => {
    const id =
      operation === "request" || operation === "screening refusal"
        ? "unused"
        : requestResearch();
    if (operation === "complete") store.startResearch(id, "research-run");
    const before = store.researchCallsForExecution(
      researchRequest.callerExecutionId,
    );
    const events = store.listEvents({ limit: 50 });
    const db = new Database(filename);
    try {
      db.exec(`CREATE TRIGGER deny_research_audit BEFORE INSERT ON events
        WHEN ${predicate} BEGIN SELECT RAISE(ABORT, 'audit write failed'); END;`);
      const operations = {
        request: () => store.requestResearch(researchRequest),
        start: () => store.startResearch(id, "research-run"),
        "screening refusal": () =>
          store.refuseResearch(
            { ...researchRequest, question: sampleCredential },
            "credential-leak",
          ),
        fail: () =>
          store.failResearch(id, "credential-leak", { scrubQuestion: true }),
        complete: () =>
          store.completeResearch(id, "research-run", {
            ...researchReport,
            sources: [
              ...researchReport.sources,
              { url: "https://example.org", title: "" },
            ],
          }),
      };
      await assert.rejects(async () => operations[operation](), {
        code: "write-failed",
      });
      assert.deepEqual(
        store.researchCallsForExecution(researchRequest.callerExecutionId),
        before,
      );
      assert.deepEqual(store.listEvents({ limit: 50 }), events);
    } finally {
      db.close();
    }
  });
}

test("A Researcher result cannot complete a call that failed during screening", async () => {
  const id = requestResearch();
  store.startResearch(id, "research-run");
  const scan = Promise.withResolvers<void>();
  const pending = store.completeResearch(
    id,
    "research-run",
    researchReport,
    () => scan.promise,
  );
  await store.failResearch(id, "timeout");
  scan.resolve();
  await assert.rejects(pending, { code: "invalid-transition" });
  assert.partialDeepStrictEqual(store.researchCall(id), {
    status: "failed",
    failureCode: "timeout",
    report: null,
  });
});

test("Migration from version 22 adds the Researcher schema and preserves audit", async () => {
  const goal = goalId();
  const taskReceipt = store.proposeTask({ ...task, goalId: goal }, operator);
  assert.equal(taskReceipt.status, "registered");
  const taskId = taskReceipt.taskId!;
  assert.ok(store.claimTask(taskId));
  const run = store.createExecution({
    actor: "Executor",
    mode: "task",
    requestedBy: host,
    taskId,
  });
  store.close();
  const db = new Database(filename);
  try {
    db.exec(`DROP TABLE research_calls; PRAGMA user_version=22`);
    const { sql } = db
      .query("SELECT sql FROM sqlite_schema WHERE name = 'events'")
      .get() as { sql: string };
    const previousSchema = sql
      .replace("CREATE TABLE events", "CREATE TABLE previous_events")
      .replace(/^\s*WHEN 'research\.[^']+' THEN \d+$/gm, "");
    db.exec(`
        ${previousSchema};
        INSERT INTO previous_events (rowid, id, at, kind, subject_kind, subject_id, session_id, execution_id, data)
          SELECT rowid, id, at, kind, subject_kind, subject_id, session_id, execution_id, data FROM events;
        DROP TABLE events;
        ALTER TABLE previous_events RENAME TO events;
      `);
    const journal = "SELECT rowid, * FROM events ORDER BY rowid";
    const before = db.query(journal).all();
    store = OrchestratorStore.open(filename, null);
    assert.deepEqual(db.query(journal).all(), before);
    assert.deepEqual(db.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
    assert.equal(store.getTask(taskId)?.status, "running");
    assert.equal(store.getExecution(run.id)?.status, "queued");
    const id = requestResearch({
      goalId: goal,
      taskId,
      callerExecutionId: run.id,
      callerActor: "Executor",
    });
    store.startResearch(id, "research-run");
    await store.completeResearch(id, "research-run", {
      report: "Sources with long hostnames",
      sources: Array.from({ length: 32 }, (_, index) => ({
        url: `https://${index}.${"x".repeat(150)}.example.com/`,
        title: "",
      })),
    });
    assert.equal(store.researchCall(id)?.status, "succeeded");
    assert.equal(store.getTask(taskId)?.status, "running");
    assert.equal(store.getExecution(run.id)?.status, "queued");
  } finally {
    db.close();
  }
});

for (const version of [23, 24]) {
  test(`Migration from version ${version} preserves research rows and allows scrubbing`, async () => {
    const id = requestResearch();
    const pending = requestResearch({
      callerExecutionId: "old-run",
      question: sampleCredential,
    });
    store.startResearch(id, "research-run");
    const expected = store.researchCall(id);
    const expectedPending = store.researchCall(pending);
    store.close();
    const db = new Database(filename);
    try {
      const { sql } = db
        .query("SELECT sql FROM sqlite_schema WHERE name = 'research_calls'")
        .get() as { sql: string };
      const schema = sql.replace(
        /CREATE TABLE "?research_calls"?/,
        "CREATE TABLE previous_research_calls",
      );
      const previousSchema =
        version === 23
          ? schema.replace(
              /CHECK \(\(question IS NULL\) = \(question_sha256 IS NULL\)\),\s*CHECK \(CASE[\s\S]+?END\)/,
              `CHECK ((question IS NULL) = (status = 'refused')),
             CHECK ((question_sha256 IS NULL) = (status = 'refused'))`,
            )
          : schema.replace(
              /^\s*WHEN .*failure_code = 'interrupted'.* THEN 1$/m,
              "",
            );
      db.exec(`
      ${previousSchema};
      INSERT INTO previous_research_calls SELECT * FROM research_calls;
      DROP TABLE research_calls;
      ALTER TABLE previous_research_calls RENAME TO research_calls;
      CREATE INDEX research_calls_caller ON research_calls(caller_execution_id, status);
      CREATE INDEX research_calls_researcher ON research_calls(researcher_execution_id);
      PRAGMA user_version=${version};
    `);
      assert.throws(
        () =>
          db
            .query(
              "UPDATE research_calls SET question = NULL, question_sha256 = NULL, status = 'failed', failure_code = 'interrupted' WHERE id = ?",
            )
            .get(pending),
        /CHECK constraint failed/,
      );
      store = OrchestratorStore.open(filename, null);
      assert.deepEqual(db.query("PRAGMA user_version").get(), {
        user_version: 28,
      });
      assert.deepEqual(store.researchCall(id), expected);
      assert.deepEqual(store.researchCall(pending), expectedPending);
      db.query("UPDATE research_calls SET created_at = ? WHERE id = ?").get(
        "2000-01-01T00:00:00.000Z",
        pending,
      );
      store.recoverInterruptedResearch();
      assert.partialDeepStrictEqual(store.researchCall(pending), {
        status: "failed",
        failureCode: "interrupted",
        question: null,
        questionSha256: null,
      });
      assert.deepEqual(
        db
          .query(
            "SELECT name FROM sqlite_schema WHERE type = 'index' AND name GLOB 'research_calls_*' ORDER BY name",
          )
          .all(),
        [
          { name: "research_calls_caller" },
          { name: "research_calls_researcher" },
        ],
      );
      await store.failResearch(id, "credential-leak", { scrubQuestion: true });
      assert.partialDeepStrictEqual(store.researchCall(id), {
        status: "failed",
        failureCode: "credential-leak",
        question: null,
        questionSha256: null,
      });
      assert.deepEqual(store.listEvents({ subjectId: id, limit: 1 })[0]?.data, {
        code: "credential-leak",
      });
    } finally {
      db.close();
    }
  });
}

test("scope growth only migrates human uniform gates into binding settings", () => {
  const id = goalId();
  const receipt = store.proposeTask({ ...task, goalId: id }, operator);
  const taskId =
    receipt.status === "registered" ? receipt.taskId : approve(receipt).taskId;
  assert.ok(taskId);
  store.setGoalPolicy(id, "task-registration", "human", "cli");
  const rule = {
    id: "human-uniform",
    name: "Human uniform",
    gate: "integration",
    action: "human",
    enabled: true,
    order: 0,
    conditions: { maxChangedFiles: 3 },
  };
  const disabledRule = {
    ...rule,
    id: "disabled-human-uniform",
    enabled: false,
    order: 3,
  };
  store.setRules(
    [
      rule,
      { ...rule, id: "agent-uniform", action: "agent", order: 1 },
      {
        ...rule,
        id: "human-path",
        order: 2,
        conditions: { pathsWithin: ["src/x/**"] },
      },
      disabledRule,
    ],
    "cli",
  );
  assert.equal(store.policySettings().bindsScopeGrowth, false);
  assert.equal(
    store.scopeGrowthSettings(id).goal?.bindsScopeGrowth["task-registration"],
    false,
  );
  assert.ok(
    store.policySettings().rules.every((rule) => !rule.bindsScopeGrowth),
  );
  assert.equal(
    store.scopeGrowthPolicy(store.getTask(taskId)!, "src/x/b.ts", {
      changedFiles: 2,
      changedLines: 2,
    }).unmarkedUniformGate,
    true,
  );

  store.close();
  const legacy = new Database(filename);
  try {
    legacy.exec(`
      DROP TABLE scope_growth_goal_bindings;
      DROP TABLE scope_growth_goals;
      DROP TABLE scope_growth_project;
      PRAGMA user_version=21;
    `);
  } finally {
    legacy.close();
  }
  store = OrchestratorStore.open(filename, null);
  assert.equal(store.policySettings().bindsScopeGrowth, true);
  assert.equal(
    store.scopeGrowthSettings(id).goal?.bindsScopeGrowth["task-registration"],
    true,
  );
  assert.deepEqual(
    store
      .policySettings()
      .rules.map(({ bindsScopeGrowth }) => bindsScopeGrowth),
    [true, undefined, undefined, true],
  );
  const subject = store.getTask(taskId)!;
  const diffSize = { changedFiles: 2, changedLines: 2 };
  assert.equal(
    store.scopeGrowthPolicy(subject, "src/x/b.ts", diffSize).humanRule,
    true,
  );

  store.setProjectDefaults(
    { "task-registration": "agent" },
    operator,
    "cli",
    false,
  );
  store.setGoalPolicy(
    id,
    "task-registration",
    "agent",
    "cli",
    undefined,
    false,
  );
  const migratedBinding = store
    .policySettings()
    .rules.find(({ id }) => id === disabledRule.id)?.bindsScopeGrowth;
  const migratedRule = {
    ...disabledRule,
    order: 0,
    bindsScopeGrowth: migratedBinding,
  };
  store.setRules([migratedRule], "cli");
  assert.deepEqual(store.scopeGrowthPolicy(subject, "src/x/b.ts", diffSize), {
    disabled: false,
    humanRule: false,
    unmarkedUniformGate: false,
  });
  store.setRules([{ ...migratedRule, enabled: true }], "cli");
  assert.deepEqual(store.scopeGrowthPolicy(subject, "src/x/b.ts", diffSize), {
    disabled: false,
    humanRule: true,
    unmarkedUniformGate: false,
  });
});

for (const source of [
  "project default",
  "operator-goal",
  "uniform rule",
] as const) {
  test(`scope growth honors a binding mark only when the ${source} resolves to human`, () => {
    const id = goalId();
    const receipt = store.proposeTask({ ...task, goalId: id }, host);
    assert.equal(receipt.status, "registered");
    const subject = store.getTask(receipt.taskId)!;
    store.setProjectDefaults({ "task-registration": "agent" }, operator);

    for (const [policy, marked] of [
      ["human", true],
      ["human", false],
      ["agent", true],
      ["agent", false],
    ] as const) {
      switch (source) {
        case "project default":
          store.setProjectDefaults(
            { "task-registration": policy },
            operator,
            "cli",
            marked,
          );
          break;
        case "operator-goal":
          store.setGoalPolicy(
            id,
            "integration",
            policy,
            "cli",
            undefined,
            marked,
          );
          break;
        case "uniform rule":
          store.setRules(
            [
              {
                id: "uniform",
                name: "Uniform",
                gate: "integration",
                action: policy,
                enabled: true,
                order: 0,
                conditions: { maxChangedFiles: 3 },
                bindsScopeGrowth: marked,
              },
            ],
            "cli",
          );
          break;
      }
      assert.deepEqual(
        store.scopeGrowthPolicy(subject, "src/x/b.ts", {
          changedFiles: 2,
          changedLines: 2,
        }),
        {
          disabled: false,
          humanRule: policy === "human" && marked,
          unmarkedUniformGate: policy === "human" && !marked,
        },
        `${policy}, marked=${marked}`,
      );
    }
  });
}

test("scope growth respects an unmarked path-based human rule", () => {
  const id = goalId();
  const receipt = store.proposeTask({ ...task, goalId: id }, host);
  assert.equal(receipt.status, "registered");
  const subject = store.getTask(receipt.taskId)!;
  store.setProjectDefaults({ "task-registration": "agent" }, operator);
  store.setRules(
    [
      {
        id: "path",
        name: "Path",
        gate: "integration",
        action: "human",
        enabled: true,
        order: 0,
        conditions: { pathsWithin: ["src/x/review/**"] },
      },
    ],
    "cli",
  );
  assert.deepEqual(store.scopeGrowthPolicy(subject, "src/x/review/b.ts"), {
    disabled: false,
    humanRule: true,
    unmarkedUniformGate: false,
  });
  assert.deepEqual(store.scopeGrowthPolicy(subject, "src/x/b.ts"), {
    disabled: false,
    humanRule: false,
    unmarkedUniformGate: false,
  });
});

test("scope grants must be recorded again for a retried Task with the same candidate", () => {
  const id = goalId();
  const receipt = store.proposeTask({ ...task, goalId: id }, host);
  assert.equal(receipt.status, "registered");
  const { taskId } = receipt;
  const pin = {
    base: "a".repeat(40),
    candidate: "b".repeat(40),
    digest: "c".repeat(64),
  };
  const changes = [{ path: "src/x/b.ts", newMode: "100644" }];
  assert.ok(store.claimTask(taskId));
  const first = store.recordScopeGrants(taskId, pin, changes, {});
  assert.ok(first.grantId);
  store.finishScopeGrant(taskId, first.grantId, true);
  assert.deepEqual(store.taskScopeGrants(taskId, pin), first.grants);

  store.failTask(taskId, "review-concern");
  store.retryTask(taskId, 0);
  assert.deepEqual(store.taskScopeGrants(taskId), []);
  assert.ok(store.claimTask(taskId));
  assert.deepEqual(store.taskScopeGrants(taskId, pin), []);
  const second = store.recordScopeGrants(taskId, pin, changes, {});
  assert.ok(second.grantId);
  assert.notEqual(second.grantId, first.grantId);
  store.finishScopeGrant(taskId, second.grantId, true);
  assert.deepEqual(store.taskScopeGrants(taskId, pin), first.grants);
});

test("active-only pinning accepts an existing different Goal pin without writing", () => {
  for (const kind of ["planning", "base"] as const) {
    const id = goalId();
    const pinned = "a".repeat(40);
    const stale = "b".repeat(40);
    store.recordGoalCommit(id, pinned, kind);
    const before = store.getGoal(id);
    const events = store.listEvents({ subjectId: id, limit: 20 });
    assert.equal(
      store.recordGoalCommit(id, stale, "planning", { activeOnly: true }),
      true,
    );
    assert.throws(() => store.recordGoalCommit(id, stale, "planning"), {
      code: "context-mismatch",
    });
    assert.deepEqual(store.getGoal(id), before);
    assert.deepEqual(store.listEvents({ subjectId: id, limit: 20 }), events);
  }
});

test("Goal content validates and normalizes optional dependencies", () => {
  const independent = validateGoalContent(goal);
  assert.equal(Object.hasOwn(independent, "dependsOn"), false);
  assert.equal(
    contentDigest(independent),
    "17fd8eae83222eba2c72e7f188309c5bbf96918141e71744628ec950f96ff792",
  );
  const id = randomUUID();
  assert.deepEqual(
    validateGoalContent({ ...goal, dependsOn: ["g17", id] }).dependsOn,
    ["G17", id],
  );
  for (const dependsOn of [
    [],
    ["g17", "G17"],
    [id, id],
    ["bad id"],
    ["not-a-uuid"],
    ["G1", 2],
    "G1",
    null,
    undefined,
    Array.from({ length: 9 }, (_, i) => `G${i + 1}`),
  ]) {
    assert.throws(
      () => validateGoalContent({ ...goal, dependsOn }),
      ContractError,
    );
  }
});

test("Goal dependency cycles require a path back to the starting Goal", () => {
  assert.equal(goalDependencyCycle(new Map([["a", ["a"]]]), "a"), true);
  assert.equal(
    goalDependencyCycle(
      new Map([
        ["a", ["b"]],
        ["b", ["a"]],
      ]),
      "a",
    ),
    true,
  );
  assert.equal(
    goalDependencyCycle(
      new Map([
        ["a", ["b"]],
        ["b", ["c"]],
        ["c", ["a"]],
      ]),
      "a",
    ),
    true,
  );
  assert.equal(
    goalDependencyCycle(
      new Map([
        ["a", ["b", "c"]],
        ["b", ["c"]],
      ]),
      "a",
    ),
    false,
  );
});

test("Goal proposals bind canonical dependency IDs and refuse invalid dependencies", () => {
  const first = goalId();
  const second = goalId();
  const receipt = store.proposeGoal(
    { ...goal, dependsOn: ["g2", first] },
    operator,
  );
  assert.deepEqual(store.getProposal(receipt.id)?.content, {
    ...goal,
    dependsOn: [second, first],
  });
  assert.equal(
    receipt.digest,
    contentDigest({ ...goal, dependsOn: [second, first] }),
  );
  for (const dependsOn of [["G99"], [randomUUID()], ["g1", first]]) {
    assert.throws(() => store.proposeGoal({ ...goal, dependsOn }, operator), {
      code: "goal-dependency-invalid",
    });
  }
  const db = new Database(filename);
  try {
    db.query("UPDATE goals SET status = 'cancelled' WHERE id = ?").get(first);
  } finally {
    db.close();
  }
  assert.throws(
    () => store.proposeGoal({ ...goal, dependsOn: ["G1"] }, operator),
    {
      code: "goal-dependency-invalid",
    },
  );
});

test("Dependent Goals defer planning pins, decomposition and Task claims until dependencies are done", () => {
  const dependency = goalId();
  const base = "b".repeat(40);
  const proposal = store.proposeGoal(
    { ...goal, dependsOn: ["G1"] },
    operator,
    base,
  );
  const { goalId: id } = approve(proposal);
  assert.ok(id);
  assert.equal(store.getGoal(id)?.planningCommit, null);
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: id, limit: 10 })
      .find(({ kind }) => kind === "goal.registered")?.data,
    { dependsOn: [dependency], planningDeferred: true },
  );
  assert.throws(() => store.proposeTask({ ...task, goalId: id }, operator), {
    code: "goal-waiting",
  });
  // Seed a registered Task from before the waiting-Goal proposal guard.
  const legacy = new Database(filename);
  let taskId: string;
  try {
    legacy
      .query("UPDATE goals SET status = 'done' WHERE id = ?")
      .get(dependency);
    const registered = store.proposeTask({ ...task, goalId: id }, operator);
    assert.equal(registered.status, "registered");
    taskId = registered.taskId;
    legacy
      .query("UPDATE goals SET status = 'active' WHERE id = ?")
      .get(dependency);
  } finally {
    legacy.close();
  }
  assert.deepEqual(store.readyTasks(10, []), []);
  assert.equal(store.claimTask(taskId), null);
  assert.deepEqual(
    store.activityRows().find(({ id }) => id === taskId)?.waitingForGoals,
    ["G1"],
  );
  assert.ok(
    !store.schedulableGoalDecompositions().some(({ goalId }) => goalId === id),
  );
  assert.equal(store.enqueueGoalDecomposition(id), null);
  assert.throws(
    () =>
      store.createExecution({
        actor: "Planner",
        mode: "replanning",
        goalId: id,
        requestedBy: host,
      }),
    {
      code: "goal-waiting",
    },
  );
  const db = new Database(filename);
  try {
    db.query("UPDATE goals SET status = 'done' WHERE id = ?").get(dependency);
  } finally {
    db.close();
  }
  assert.deepEqual(
    store.readyTasks(10, []).map(({ id }) => id),
    [taskId],
  );
  assert.ok(store.claimTask(taskId));
  assert.ok(
    store.schedulableGoalDecompositions().some(({ goalId }) => goalId === id),
  );
  assert.ok(store.enqueueGoalDecomposition(id));
  assert.throws(() => store.releaseGoalDependency(id, dependency), {
    code: "invalid-transition",
  });
});

test("legacy Task proposals remain pending while a Goal is waiting", () => {
  const dependency = goalId();
  const id = goalId({ ...goal, dependsOn: [dependency] });
  const origin = { kind: "actor", actor: "Planner" } as const;
  const db = new Database(filename);
  try {
    db.query("UPDATE goals SET status = 'done' WHERE id = ?").get(dependency);
    store.setProjectDefaults({ "task-registration": "agent" }, operator);
    const proposal = store.proposeTask({ ...task, goalId: id }, origin);
    assert.equal(proposal.status, "pending");
    assert.deepEqual(store.pendingRegistrationApprovals(0, 10).ids, [
      proposal.id,
    ]);
    db.query("UPDATE goals SET status = 'active' WHERE id = ?").get(dependency);

    assert.throws(() => store.proposeTask({ ...task, goalId: id }, origin), {
      code: "goal-waiting",
    });
    assert.deepEqual(store.pendingRegistrationApprovals(0, 10).ids, []);
    assert.throws(() => store.getProposalForAgentApproval(proposal.id), {
      code: "goal-waiting",
    });
    assert.throws(() => approve(proposal), { code: "goal-waiting" });
    assert.equal(store.getProposal(proposal.id)?.status, "pending");

    store.releaseGoalDependency(id, dependency);
    assert.deepEqual(store.pendingRegistrationApprovals(0, 10).ids, [
      proposal.id,
    ]);
    assert.ok(approve(proposal).taskId);
  } finally {
    db.close();
  }
});

test("a waiting Goal refuses every base update path", async () => {
  const id = goalId({ ...goal, dependsOn: [goalId()] });
  const from = "a".repeat(40);
  const to = "b".repeat(40);
  const waiting = { code: "goal-waiting" };
  for (const key of [id, store.getGoal(id)!.ref.toLowerCase()]) {
    for (const branchless of [false, true])
      assert.throws(() => store.goalBaseForUpdate(key, branchless), waiting);
    for (const kind of ["branch", "branchless", "legacy"] as const)
      assert.throws(
        () => store.authorizeGoalBaseUpdate(key, from, to, kind),
        waiting,
      );
    assert.throws(
      () => store.repinBranchlessGoal(key, from, to, null, "cli"),
      waiting,
    );
    await assert.rejects(
      store.updateGoalBase(key, from, to, async () =>
        assert.fail("unexpected ref update"),
      ),
      waiting,
    );
  }
  assert.equal(store.getGoal(id)?.planningCommit, null);
  assert.equal(store.getGoal(id)?.baseCommit, null);
});

test("human and agent approval recheck a Goal proposal's dependency inside the write", async () => {
  const dependency = goalId();
  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  const proposal = store.proposeGoal(
    { ...goal, dependsOn: [dependency] },
    operator,
  );
  const reviewer = startReviewer({ approvalProposalId: proposal.id });
  await store.discardGoal(dependency, null, async () => {});
  for (const answerer of [human, reviewer]) {
    assert.throws(() => approve(proposal, answerer), {
      code: "goal-dependency-invalid",
    });
    assert.equal(store.getProposal(proposal.id)?.status, "pending");
  }
  assert.equal(store.listGoals().length, 1);
});

test("Goal dependency release rolls back if the audit event cannot be written", () => {
  const dependency = goalId();
  const id = goalId({ ...goal, dependsOn: [dependency] });
  const db = new Database(filename);
  try {
    db.exec(`CREATE TRIGGER refuse_release_event BEFORE INSERT ON events
      WHEN NEW.kind = 'goal.dependency-released'
      BEGIN SELECT RAISE(ABORT, 'fixture'); END`);
    assert.throws(() => store.releaseGoalDependency(id, dependency), {
      code: "write-failed",
    });
    assert.deepEqual(
      db.query("SELECT * FROM goal_dependency_releases").all(),
      [],
    );
    assert.equal(store.goalDependencies(id)[0]?.released, false);
  } finally {
    db.close();
  }
});

test("Approving a dependent Goal does not require reading local main", async () => {
  const dependency = goalId();
  const proposal = store.proposeGoal(
    { ...goal, dependsOn: [dependency] },
    operator,
  );
  store.close();
  let reads = 0;
  store = OrchestratorStore.open(filename, async () => {
    reads++;
    throw new Error("local main unavailable");
  });
  const receipt = await store.decideAsync(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: human,
  });
  assert.equal(reads, 0);
  assert.equal(store.getGoal(receipt.goalId!)?.planningCommit, null);
});

test("v20 migrates to the same dependency release schema as a fresh store", () => {
  const dependency = goalId();
  const active = goalId();
  store.close();
  const db = new Database(filename);
  const schema =
    "SELECT name, type, tbl_name, sql FROM sqlite_schema ORDER BY name";
  let fresh: unknown[];
  try {
    fresh = db.query(schema).all();
    db.exec("DROP TABLE goal_dependency_releases; PRAGMA user_version=20");
  } finally {
    db.close();
  }
  store = OrchestratorStore.open(filename, null);
  const dependent = goalId({ ...goal, dependsOn: [dependency] });
  assert.throws(() => store.releaseGoalDependency(dependent, active), {
    code: "invalid-transition",
  });
  store.releaseGoalDependency(dependent, dependency);
  assert.throws(() => store.releaseGoalDependency(dependent, dependency), {
    code: "invalid-transition",
  });
  const upgraded = new Database(filename);
  try {
    assert.deepEqual(upgraded.query(schema).all(), fresh);
    assert.deepEqual(upgraded.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    assert.deepEqual(upgraded.query("PRAGMA foreign_key_check").all(), []);
    assert.partialDeepStrictEqual(
      upgraded.query("SELECT * FROM goal_dependency_releases").get(),
      {
        goal_id: dependent,
        dependency_goal_id: dependency,
      },
    );
    assert.throws(
      () => upgraded.exec("UPDATE goal_dependency_releases SET at = 'changed'"),
      /append-only/,
    );
    assert.throws(
      () => upgraded.exec("DELETE FROM goal_dependency_releases"),
      /append-only/,
    );
    assert.throws(
      () =>
        upgraded.exec(
          "INSERT OR REPLACE INTO goal_dependency_releases SELECT goal_id, dependency_goal_id, at FROM goal_dependency_releases",
        ),
      /append-only/,
    );
  } finally {
    upgraded.close();
  }
});

test("Scope overlap uses exact paths and directory descendants", () => {
  assert.equal(pathsOverlap("src/a.ts", "src/a.ts"), true);
  assert.equal(pathsOverlap("src/", "src/lib/a.ts"), true);
  assert.equal(pathsOverlap("src/lib/", "src/"), true);
  assert.equal(pathsOverlap("src/a.ts", "src/a.ts.bak"), false);
  assert.equal(pathsOverlap("src/a/", "src/ab/"), false);
  assert.equal(pathsOverlap("src/a", "src/a/child"), false);
});

test("Scope overlap uses live Task footprints and skips ordered or inactive Goals", () => {
  const ancestor = goalId();
  const middle = goalId({ ...goal, dependsOn: [ancestor] });
  const own = goalId({ ...goal, dependsOn: [middle] });
  const downstream = goalId({ ...goal, dependsOn: [own] });
  const other = goalId();
  const done = goalId();
  const cancelled = goalId();
  const research = goalId();
  const legacyTask = store.proposeTask({ ...task, goalId: research }, operator);
  assert.equal(legacyTask.status, "registered");
  const db = new Database(filename);
  try {
    const content = validateTaskContent({
      ...task,
      goalId: research,
      actor: "Researcher",
      paths: [],
    });
    db.query("UPDATE tasks SET content_json = ?, digest = ? WHERE id = ?").get(
      JSON.stringify(content),
      contentDigest(content),
      legacyTask.taskId,
    );
    db.query("UPDATE goals SET status = 'done' WHERE id = ?").get(done);
    db.query("UPDATE goals SET status = 'cancelled' WHERE id = ?").get(
      cancelled,
    );
  } finally {
    db.close();
  }
  const source = { kind: "actor", actor: "Concierge" } as const;
  // Use a legacy Task proposal so the unreleased dependency edges remain visible.
  const legacy = new Database(filename);
  let taskProposal;
  try {
    legacy.query("UPDATE goals SET status = 'done' WHERE id = ?").get(middle);
    taskProposal = store.proposeTask({ ...task, goalId: own }, source);
    legacy.query("UPDATE goals SET status = 'active' WHERE id = ?").get(middle);
  } finally {
    legacy.close();
  }
  const details = store.getProposalDetails(taskProposal.id)!;
  assert.deepEqual(store.scopeOverlaps(details), [
    {
      goalId: other,
      goalRef: "G5",
      goalTitle: goal.title,
      paths: ["src/x/a.ts", "src/x/"],
      omitted: 0,
    },
    {
      goalId: research,
      goalRef: "G8",
      goalTitle: goal.title,
      paths: ["src/x/a.ts", "src/x/"],
      omitted: 0,
    },
  ]);
  const pending = store.proposeTask(
    { ...task, goalId: other, paths: ["src/x/b.ts"] },
    source,
  );
  assert.equal(pending.status, "pending");
  assert.deepEqual(
    store.scopeOverlaps(details).map(({ goalId }) => goalId),
    [research],
  );
  const registered = store.proposeTask({ ...task, goalId: other }, operator);
  assert.equal(registered.status, "registered");
  assert.deepEqual(store.scopeOverlaps(details)[0]?.paths, ["src/x/a.ts"]);
  const goalProposal = store.proposeGoal(
    { ...goal, dependsOn: [downstream] },
    operator,
  );
  const goalDetails = store.getProposalDetails(goalProposal.id)!;
  assert.equal(goalDetails.kind, "goal");
  assert.equal(details.kind, "task");
  const batch = store.scopeOverlapsMany([details, goalDetails]);
  assert.deepEqual(batch.get(details.id), store.scopeOverlaps(details));
  assert.deepEqual(
    batch.get(goalDetails.id)?.map(({ goalId, paths }) => ({ goalId, paths })),
    [
      { goalId: other, paths: ["src/x/", "src/x/a.ts", "src/x/b.ts"] },
      { goalId: research, paths: ["src/x/"] },
    ],
  );
  store.releaseGoalDependency(own, middle);
  assert.deepEqual(
    store.scopeOverlaps(details).map(({ goalId }) => goalId),
    [ancestor, middle, other, research],
  );
});

test("Scope overlap caps sorted footprints at 64 paths and results at 16 Goals", () => {
  const footprint = goalId();
  const kept = Array.from(
    { length: 64 },
    (_, i) => `src/x/a${String(i).padStart(2, "0")}.ts`,
  );
  const omitted = "src/x/z.ts";
  // Register the last path first to check sorting across Task footprints.
  store.proposeTask(
    { ...task, goalId: footprint, paths: [omitted, kept[0]] },
    operator,
  );
  store.proposeTask(
    { ...task, goalId: footprint, paths: kept.toReversed() },
    operator,
  );
  const proposal = (paths: string[]) =>
    store.getProposalDetails(
      store.proposeGoal({ ...goal, scope: { ...goal.scope, paths } }, operator)
        .id,
    )!;
  const exact = proposal([kept[63]!, omitted]);
  assert.deepEqual(
    store.scopeOverlaps(exact).map(({ goalId, paths }) => ({ goalId, paths })),
    [{ goalId: footprint, paths: [kept[63]] }],
  );

  const others = Array.from({ length: 17 }, () => goalId());
  const broad = proposal(goal.scope.paths);
  const overlaps = store.scopeOverlaps(broad);
  assert.deepEqual(
    overlaps.map(({ goalId }) => goalId),
    [footprint, ...others.slice(0, 15)],
  );
  assert.equal(overlaps[0]?.omitted, 57);
});

test("Goal defaults and Task proposals use the selected Bun toolchain", () => {
  store.close();
  store = OrchestratorStore.open(filename, null, "bun-glibc");
  const { profiles: _profiles, ...scope } = goal.scope;
  const id = goalId({ ...goal, scope: { ...scope, maxTasks: 4 } });
  assert.deepEqual(store.getGoal(id)?.content.scope.profiles, [
    "bun-glibc",
    "base",
    "db",
    "browser",
  ]);
  assert.throws(
    () =>
      store.proposeGoal(
        { ...goal, scope: { ...scope, profiles: ["bun-glibc", "bun"] } },
        operator,
      ),
    { code: "toolchain-profile", message: /Use bun-glibc.*profile is bun\./ },
  );
  assert.throws(
    () => store.proposeTask({ ...task, goalId: id, profile: "bun" }, operator),
    {
      code: "toolchain-profile",
    },
  );
  for (const profile of ["base", "db", "browser", "bun-glibc"] as const) {
    const receipt = store.proposeTask(
      { ...task, goalId: id, profile },
      operator,
    );
    assert.equal(receipt.status, "registered");
    const proposal = store.getProposal(receipt.id);
    assert.ok(proposal?.kind === "task");
    assert.equal(proposal.content.profile, profile);
  }
});

test("stored Goal and Task proposals remain readable when the target toolchain changes", () => {
  const pendingGoal = store.proposeGoal(
    {
      ...goal,
      scope: { ...goal.scope, profiles: ["bun"] },
    },
    operator,
  );
  const id = goalId();
  const pendingTask = store.proposeTask(
    { ...task, goalId: id, profile: "bun" },
    operator,
  );
  assert.equal(pendingTask.status, "pending");
  store.close();
  store = OrchestratorStore.open(filename, null, "bun-glibc");
  const oldGoal = store.getProposal(pendingGoal.id);
  const oldTask = store.getProposal(pendingTask.id);
  assert.ok(oldGoal?.kind === "goal" && oldTask?.kind === "task");
  assert.deepEqual(oldGoal.content.scope.profiles, ["bun"]);
  assert.equal(oldTask.content.profile, "bun");
  for (const proposal of [pendingGoal, pendingTask]) {
    assert.equal(
      store.getProposalDetails(proposal.id)?.expectedToolchainProfile,
      "bun-glibc",
    );
    assert.throws(() => approve(proposal), { code: "toolchain-profile" });
    assert.equal(store.getProposal(proposal.id)?.status, "pending");
    assert.equal(
      store.decide(proposal.id, {
        digest: proposal.digest,
        decision: "reject",
        answerer: human,
      }).status,
      "rejected",
    );
  }
});

function startReviewer(
  context: {
    goalId?: string;
    taskId?: string;
    approvalProposalId?: string;
  } = {},
) {
  const execution = store.createExecution({
    actor: "Reviewer",
    mode: "approval",
    requestedBy: host,
    ...context,
  });
  store.startExecution(execution.id);
  return reviewerAnswer(execution.id);
}

test("discard refuses busy goals before Git and rolls back a failed audit write", async () => {
  const id = goalId();
  const registered = store.proposeTask({ ...task, goalId: id }, operator);
  assert.equal(registered.status, "registered");
  if (registered.status !== "registered")
    throw new Error("Task registration failed");
  const { taskId } = registered;
  let refChecks = 0;
  const discard = () =>
    store.discardGoal(id, null, async (head) => {
      assert.equal(head, null);
      refChecks++;
    });
  const goalRun = store.createExecution({
    actor: "Planner",
    mode: "plan",
    requestedBy: host,
    goalId: id,
  });
  await assert.rejects(discard(), { code: "goal-busy" });
  store.finishExecution(goalRun.id, "cancelled");
  const taskRun = startReviewer({ taskId });
  await assert.rejects(discard(), { code: "goal-busy" });
  store.finishExecution(taskRun.executionId, "succeeded");
  const db = new Database(filename);
  try {
    for (const status of ["running", "awaiting-integration"]) {
      db.query("UPDATE tasks SET status = ? WHERE id = ? RETURNING id").get(
        status,
        taskId,
      );
      await assert.rejects(discard(), { code: "goal-busy" });
    }
    db.query(
      "UPDATE tasks SET status = 'registered' WHERE id = ? RETURNING id",
    ).get(taskId);
    assert.equal(refChecks, 0);
    db.exec(`
      CREATE TRIGGER deny_goal_status BEFORE INSERT ON events
      WHEN NEW.kind = 'goal.status'
      BEGIN SELECT RAISE(ABORT, 'audit failure'); END
    `);
    await assert.rejects(discard(), { code: "goal-discard-record-failed" });
    assert.equal(refChecks, 1);
    assert.equal(store.getGoal(id)?.status, "active");
    assert.equal(store.getTask(taskId)?.status, "registered");
    assert.equal(
      store.listEvents({ subjectId: id, limit: 1 })[0]?.kind,
      "goal.discard-authorized",
    );
    assert.ok(
      !store
        .listEvents({ subjectId: taskId, limit: 20 })
        .some(({ kind }) => kind === "task.status"),
    );
  } finally {
    db.close();
  }
});

const withoutPr = { withoutPr: true } as const;

test("discard without a PR cancels the Goal and audits the binding", async () => {
  const id = goalId();
  const registered = store.proposeTask({ ...task, goalId: id }, operator);
  assert.equal(registered.status, "registered");
  const invalid = { ...withoutPr, expectedClosedPrNumber: 1 };
  assert.throws(
    () =>
      store.assertGoalDiscardable(
        id,
        invalid as unknown as GoalDiscardBinding,
        "cli",
      ),
    { code: "invalid-params" },
  );
  const head = "a".repeat(40);
  store.assertGoalDiscardable(id, withoutPr, "cli");
  await store.discardGoal(
    id,
    head,
    async (expected) => {
      assert.equal(expected, head);
    },
    "operator-ui",
    withoutPr,
  );
  assert.equal(store.getGoal(id)?.status, "cancelled");
  assert.equal(store.getTask(registered.taskId)?.status, "cancelled");
  const origin = { kind: "operator", channel: "operator-ui" };
  assert.partialDeepStrictEqual(store.listEvents({ subjectId: id, limit: 2 }), [
    {
      kind: "goal.status",
      data: {
        status: "cancelled",
        discardedHead: head,
        origin,
        withoutPr: true,
      },
    },
    {
      kind: "goal.discard-authorized",
      data: { head, origin, withoutPr: true },
    },
  ]);
  assert.throws(() => store.assertGoalDiscardable(id, withoutPr, "cli"), {
    code: "goal-inactive",
  });
  const done = goalId();
  const db = new Database(filename);
  try {
    db.query("UPDATE goals SET status = 'done' WHERE id = ? RETURNING id").get(
      done,
    );
    assert.throws(() => store.assertGoalDiscardable(done, withoutPr, "cli"), {
      code: "goal-inactive",
    });
  } finally {
    db.close();
  }
});

test("a fresh Goal requires a discard binding in Workplace and accepts no binding in the CLI", () => {
  const id = goalId();
  assert.throws(
    () => store.assertGoalDiscardable(id, undefined, "operator-ui"),
    { code: "invalid-params" },
  );
  store.assertGoalDiscardable(id, undefined, "cli");
});

test("operator UI discard requires a binding and CLI discard refuses an unbound open PR", async () => {
  const id = goalId();
  const head = "a".repeat(40);
  store.recordGoalPublish(id, "publish.pr-opened", {
    destination: {
      repository: "example/project",
      remote: "origin",
      base: "main",
      branch: remoteGoalBranch(store.getGoal(id)!),
    },
    phase: "complete",
    head,
    pr: {
      number: 1,
      url: "https://github.com/example/project/pull/1",
      head,
      state: "open",
      autoMerge: "off",
    },
  });
  assert.throws(
    () => store.assertGoalDiscardable(id, undefined, "operator-ui"),
    {
      code: "invalid-params",
    },
  );
  await assert.rejects(
    store.discardGoal(
      id,
      head,
      async () => assert.fail("unexpected ref deletion"),
      "operator-ui",
    ),
    { code: "invalid-params" },
  );
  assert.equal(store.getGoal(id)?.status, "active");
  assert.throws(() => store.assertGoalDiscardable(id, undefined, "cli"), {
    code: "goal-pr-open",
  });
  await assert.rejects(
    store.discardGoal(
      id,
      head,
      async () => assert.fail("unexpected ref deletion"),
      "cli",
    ),
    { code: "goal-pr-open" },
  );
  assert.equal(store.getGoal(id)?.status, "active");
});

test("discard without a PR refuses publish activity, including bare authorization", async () => {
  for (const state of ["open", "closed", "merged", null] as const) {
    const id = goalId();
    const goal = store.getGoal(id)!;
    const head = "a".repeat(40);
    if (state === null) {
      store.recordGoalPublish(id, "publish.authorized", null, { step: "push" });
      assert.equal(store.goalPublishRecord(id), null);
    } else {
      store.recordGoalPublish(id, "publish.polled", {
        destination: {
          repository: "example/project",
          remote: "origin",
          base: "main",
          branch: remoteGoalBranch(goal),
        },
        phase: "complete",
        head,
        pr: {
          number: 1,
          url: "https://github.com/example/project/pull/1",
          head,
          state,
          autoMerge: "off",
        },
      });
    }
    await assert.rejects(
      store.discardGoal(
        id,
        null,
        async () => assert.fail("unexpected ref deletion"),
        "cli",
        withoutPr,
      ),
      { code: "stale-confirmation" },
    );
  }
});

test("awaiting-finish alone permits no-PR discard until publishing is authorized", async () => {
  const id = goalId();
  const registered = store.proposeTask({ ...task, goalId: id }, operator);
  assert.equal(registered.status, "registered");
  const integrated = store.proposeTask(
    { ...task, title: "Previously integrated Task", goalId: id },
    operator,
  );
  assert.equal(integrated.status, "registered");
  const db = new Database(filename);
  try {
    // Seed a prior integration while leaving the Goal's registered Task pending.
    db.query(
      "UPDATE tasks SET status = 'succeeded' WHERE id = ? RETURNING id",
    ).get(integrated.taskId);
    db.query(
      `
      INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
      VALUES ('integration-fixture', '', 'task.integrated', 'task', ?, '{}')
      RETURNING id
    `,
    ).get(integrated.taskId);
  } finally {
    db.close();
  }
  store.goalPublishOptIn();
  assert.equal(
    store.listEvents({ subjectId: id, limit: 1 })[0]?.kind,
    "publish.awaiting-finish",
  );
  store.assertGoalDiscardable(id, withoutPr, "operator-ui");
  store.recordGoalPublish(id, "publish.authorized", null);
  await assert.rejects(
    store.discardGoal(
      id,
      null,
      async () => assert.fail("unexpected ref deletion"),
      "operator-ui",
      withoutPr,
    ),
    { code: "stale-confirmation" },
  );
});

test("discard without a PR rechecks for publishing after its authorization", async () => {
  const id = goalId();
  store.assertGoalDiscardable(id, withoutPr, "operator-ui");
  const discard = (id: string) =>
    store.discardGoal(
      id,
      null,
      async () => assert.fail("unexpected ref deletion"),
      "operator-ui",
      withoutPr,
    );
  const db = new Database(filename);
  try {
    db.exec(`
      CREATE TRIGGER publish_after_discard_authorization AFTER INSERT ON events
      WHEN NEW.kind = 'goal.discard-authorized'
      BEGIN
        INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
        VALUES ('publish-race-' || NEW.subject_id, NEW.at, 'publish.authorized', 'goal', NEW.subject_id, '{"record":null}');
      END
    `);
    await assert.rejects(discard(id), { code: "stale-confirmation" });
    assert.equal(store.getGoal(id)?.status, "active");
    assert.partialDeepStrictEqual(
      store.listEvents({ subjectId: id, limit: 1 })[0],
      {
        kind: "goal.discard-refused",
        data: {
          code: "stale-confirmation",
          origin: { kind: "operator", channel: "operator-ui" },
        },
      },
    );

    const nextId = goalId();
    db.exec(`
      CREATE TRIGGER deny_discard_refusal BEFORE INSERT ON events
      WHEN NEW.kind = 'goal.discard-refused'
      BEGIN SELECT RAISE(ABORT, 'audit failure'); END
    `);
    await assert.rejects(discard(nextId), { code: "stale-confirmation" });
    assert.equal(store.getGoal(nextId)?.status, "active");
  } finally {
    db.close();
  }
});

test("discard without a PR refuses queued or running work and pending integrations", async () => {
  const id = goalId();
  const registered = store.proposeTask({ ...task, goalId: id }, operator);
  assert.equal(registered.status, "registered");
  const { taskId } = registered;
  const discard = () =>
    store.discardGoal(
      id,
      null,
      async () => assert.fail("unexpected ref deletion"),
      "cli",
      withoutPr,
    );
  const execution = store.createExecution({
    actor: "Planner",
    mode: "plan",
    requestedBy: host,
    goalId: id,
  });
  await assert.rejects(discard(), { code: "goal-busy" });
  store.startExecution(execution.id);
  await assert.rejects(discard(), { code: "goal-busy" });
  store.finishExecution(execution.id, "cancelled");
  const db = new Database(filename);
  try {
    for (const status of [
      "running",
      "awaiting-integration",
      "awaiting-host-check",
      "registered",
    ]) {
      db.query("UPDATE tasks SET status = ? WHERE id = ? RETURNING id").get(
        status,
        taskId,
      );
      if (status !== "registered")
        await assert.rejects(discard(), { code: "goal-busy" });
    }
    db.query(
      `
      INSERT INTO proposals (id, kind, content_json, digest, source_json, status, created_at)
      VALUES ('pending-integration', 'integration', json_object('goalId', ?, 'taskId', ?), '', '{}', 'pending', '')
      RETURNING id
    `,
    ).get(id, taskId);
    await assert.rejects(discard(), { code: "goal-busy" });
  } finally {
    db.close();
  }
  const decomposing = goalId();
  const executionId = store.enqueueGoalDecomposition(decomposing)!;
  assert.throws(
    () => store.assertGoalDiscardable(decomposing, withoutPr, "operator-ui"),
    { code: "goal-busy" },
  );
  await assert.rejects(
    store.discardGoal(
      decomposing,
      null,
      async () => assert.fail("unexpected ref deletion"),
      "operator-ui",
      withoutPr,
    ),
    { code: "goal-busy" },
  );
  assert.equal(store.getExecution(executionId)?.status, "queued");
});

test("CLI discard without a binding checks pending mutations and recorded PRs", async () => {
  const id = goalId();
  const head = "a".repeat(40);
  const record = {
    destination: {
      repository: "example/project",
      remote: "origin",
      base: "main",
      branch: remoteGoalBranch(store.getGoal(id)!),
    },
    phase: "push",
    head,
  } as const;
  const pr = {
    number: 1,
    url: "https://github.com/example/project/pull/1",
    head,
    autoMerge: "off",
  } as const;
  for (const [publish, code] of [
    [{ pendingMutation: { step: "push" } }, "goal-busy"],
    [{ pendingMutation: { step: "open-pr" } }, "goal-pr-open"],
    [{ pr: { ...pr, state: "open" } }, "goal-pr-open"],
    [{ pr: { ...pr, state: "merged" } }, "goal-pr-open"],
    [{ pr: { ...pr, state: "closed" } }, "stale-confirmation"],
  ] as const) {
    store.recordGoalPublish(id, "publish.polled", { ...record, ...publish });
    if (code === "goal-busy") store.assertGoalDiscardable(id, undefined, "cli");
    await assert.rejects(
      store.discardGoal(id, null, async () =>
        assert.fail("unexpected deletion"),
      ),
      { code },
    );
  }
  assert.equal(store.getGoal(id)?.status, "active");
  store.recordGoalPublish(id, "publish.failed", {
    ...record,
    failure: "publish-non-fast-forward",
    pendingMutation: { step: "push" },
  });
  await store.discardGoal(id, null, async () => {}, "cli", undefined, {
    locked: true,
  });
  assert.equal(store.getGoal(id)?.status, "cancelled");
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: id, limit: 20 })
      .find(({ kind }) => kind === "goal.discard-authorized"),
    { data: { pendingMutation: "push" } },
  );
});

test("Workplace discard with a verified closed PR cancels a queued decomposition", async () => {
  const id = goalId();
  const executionId = store.enqueueGoalDecomposition(id)!;
  const head = "a".repeat(40);
  const record = {
    destination: {
      repository: "example/project",
      remote: "origin",
      base: "main",
      branch: remoteGoalBranch(store.getGoal(id)!),
    },
    phase: "complete",
    head,
    pr: {
      number: 1,
      url: "https://github.com/example/project/pull/1",
      head,
      state: "closed",
      autoMerge: "off",
    },
  } as const;
  store.recordGoalPublish(id, "publish.pr-closed", record);
  const binding = { expectedClosedPrNumber: 1 };
  store.assertGoalDiscardable(id, binding, "operator-ui");
  const observedPr = { number: 1, state: "closed", head } as const;
  await assert.rejects(
    store.discardGoal(
      id,
      head,
      async () => assert.fail("unexpected deletion"),
      "operator-ui",
      binding,
    ),
    { code: "goal-pr-state-unavailable" },
  );
  for (const observation of [
    { ...observedPr, head: "b".repeat(40) },
    { ...observedPr, number: 2 },
  ]) {
    await assert.rejects(
      store.discardGoal(
        id,
        head,
        async () => assert.fail("unexpected deletion"),
        "operator-ui",
        binding,
        { locked: true, observedPr: observation },
      ),
      { code: "stale-confirmation" },
    );
  }
  store.recordGoalPublish(id, "publish.polled", {
    ...record,
    pendingMutation: { step: "push" },
  });
  await assert.rejects(
    store.discardGoal(
      id,
      head,
      async () => assert.fail("unexpected deletion"),
      "operator-ui",
      binding,
      { locked: true, observedPr },
    ),
    { code: "goal-busy" },
  );
  // A leftover auto-merge marker is settled once the PR is observed closed.
  store.recordGoalPublish(id, "publish.pr-closed", {
    ...record,
    pendingMutation: {
      step: "auto-merge",
      method: "off",
      head,
      revision: 0,
    },
  });
  await store.discardGoal(id, head, async () => {}, "operator-ui", binding, {
    locked: true,
    observedPr,
  });
  assert.equal(store.getGoal(id)?.status, "cancelled");
  assert.equal(store.getExecution(executionId)?.status, "cancelled");
  assert.partialDeepStrictEqual(
    store
      .listEvents({ subjectId: id, limit: 20 })
      .find((event) => event.kind === "goal.discard-authorized"),
    { data: { observedPr, pendingMutation: "auto-merge" } },
  );
});

test("closed PR discard rechecks the journal under the writer lock", async () => {
  const id = goalId();
  const head = "a".repeat(40);
  const pr = {
    number: 1,
    head,
    state: "closed",
    autoMerge: "off",
    url: "https://github.com/example/project/pull/1",
  } as const;
  store.recordGoalPublish(id, "publish.pr-closed", {
    destination: {
      repository: "example/project",
      remote: "origin",
      base: "main",
      branch: remoteGoalBranch(store.getGoal(id)!),
    },
    head,
    phase: "complete",
    pr,
  });
  const db = new Database(filename);
  try {
    db.exec(`
    CREATE TRIGGER reopen_after_discard_authorization AFTER INSERT ON events
    WHEN NEW.kind = 'goal.discard-authorized'
    BEGIN
      INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
      SELECT 'reopened-pr', NEW.at, 'publish.polled', 'goal', NEW.subject_id,
        json_set(data, '$.record.pr.state', 'open')
      FROM events WHERE subject_id = NEW.subject_id AND kind = 'publish.pr-closed';
    END
    `);
  } finally {
    db.close();
  }
  await assert.rejects(
    store.discardGoal(
      id,
      head,
      async () => assert.fail("unexpected deletion"),
      "cli",
      { expectedClosedPrNumber: 1 },
      { locked: true, observedPr: pr },
    ),
    { code: "stale-confirmation" },
  );
  assert.equal(store.getGoal(id)?.status, "active");
  assert.equal(store.goalPublishRecord(id)?.pr?.state, "open");
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: id, limit: 1 })[0],
    {
      kind: "goal.discard-refused",
      data: {
        code: "stale-confirmation",
        origin: { kind: "operator", channel: "cli" },
      },
    },
  );
});

test("discard cancels a queued host decomposition with the Goal", async () => {
  const id = goalId();
  const executionId = store.enqueueGoalDecomposition(id)!;
  let refChecks = 0;
  const discard = () =>
    store.discardGoal(id, null, async () => {
      refChecks++;
    });
  store.assertGoalDiscardable(id, undefined, "cli");
  const db = new Database(filename);
  try {
    db.exec(`
      CREATE TRIGGER deny_cancel_audit BEFORE INSERT ON events
      WHEN NEW.kind = 'execution.finished'
      BEGIN SELECT RAISE(ABORT, 'audit failure'); END
    `);
    await assert.rejects(discard(), { code: "write-failed" });
    assert.equal(refChecks, 0);
    assert.equal(store.getExecution(executionId)?.status, "queued");
    assert.equal(store.getGoal(id)?.status, "active");
    db.exec("DROP TRIGGER deny_cancel_audit");
    const staleRef = new OrchestratorStoreError("stale-confirmation");
    await assert.rejects(
      store.discardGoal(id, null, async () => {
        throw staleRef;
      }),
      (error) => error === staleRef,
    );
    assert.equal(
      store.listEvents({ subjectId: id, limit: 1 })[0]?.kind,
      "goal.discard-authorized",
    );
    assert.equal(store.getExecution(executionId)?.status, "queued");
    assert.equal(store.getGoal(id)?.status, "active");
  } finally {
    db.close();
  }
  await discard();
  assert.equal(refChecks, 1);
  assert.equal(store.getGoal(id)?.status, "cancelled");
  assert.equal(store.getExecution(executionId)?.status, "cancelled");
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: executionId, limit: 1 })[0],
    {
      kind: "execution.finished",
      data: { status: "cancelled" },
    },
  );
  assert.deepEqual(store.schedulableGoalDecompositions(), []);
});

test("discard keeps a Goal with a running host decomposition busy", async () => {
  const id = goalId();
  const executionId = store.enqueueGoalDecomposition(id)!;
  store.startExecution(executionId);
  assert.throws(() => store.assertGoalDiscardable(id, undefined, "cli"), {
    code: "goal-busy",
  });
  await assert.rejects(
    store.discardGoal(id, null, async () =>
      assert.fail("unexpected ref deletion"),
    ),
    { code: "goal-busy" },
  );
  assert.equal(store.getExecution(executionId)?.status, "running");
  assert.equal(store.getGoal(id)?.status, "active");
});

test("decomposition retry refuses Goals with Tasks or a succeeded decomposition", () => {
  for (const completed of ["task", "execution"] as const) {
    const id = goalId();
    const executionId = store.enqueueGoalDecomposition(id)!;
    store.startExecution(executionId);
    store.finishExecution(executionId, "failed");
    assert.equal(store.goalDecomposition(id)?.retryable, true);
    if (completed === "task") {
      assert.equal(
        store.proposeTask({ ...task, goalId: id }, operator).status,
        "registered",
      );
    } else {
      const manual = store.createExecution({
        actor: "Planner",
        mode: "task-decomposition",
        goalId: id,
        requestedBy: host,
      });
      store.startExecution(manual.id);
      store.finishExecution(manual.id, "succeeded");
      assert.equal(store.listTasks(id).length, 0);
    }
    assert.equal(store.goalDecomposition(id)?.retryable, false);
    assert.throws(() => store.retryGoalDecomposition(id), {
      code: "invalid-transition",
    });
    assert.equal(store.goalDecomposition(id)?.executionId, executionId);
  }
});

test("persists private WAL state, approvals and immutable read records across reopen", () => {
  assert.equal(statSync(filename).mode & 0o777, 0o600);
  const pending = store.proposeGoal(goal, {
    kind: "actor",
    actor: "Planner",
    sessionId: "session-1",
    executionId: "execution-1",
  });
  assert.partialDeepStrictEqual(pending, {
    gate: "goal-registration",
    policy: "human",
    source: "default",
    loosening: [],
  });
  assert.deepEqual(
    store.listProposals({ status: "pending" }).map((row) => row.id),
    [pending.id],
  );
  assert.deepEqual(store.listGoals(), []);
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: pending.id, limit: 1 })[0],
    {
      kind: "goal.proposed",
      executionId: "execution-1",
      sessionId: "session-1",
    },
  );

  const { goalId } = approve(pending);
  assert.ok(goalId);
  store.close();
  store = OrchestratorStore.open(filename, null);
  const registered = store.getGoal(goalId!);
  assert.partialDeepStrictEqual(registered, {
    status: "active",
    digest: pending.digest,
    proposalId: pending.id,
    content: goal,
  });
  assert.equal(Object.isFrozen(registered?.content.scope.paths), true);
  assert.equal(Object.isFrozen(store.listGoals()), true);
  assert.equal(store.getProposal(pending.id)?.status, "approved");
  assert.deepEqual(
    store.listEvents({ limit: 4 }).map((event) => event.kind),
    [
      "goal.decomposition-requested",
      "goal.registered",
      "proposal.decided",
      "goal.proposed",
    ],
  );

  const db = new Database(filename);
  try {
    assert.deepEqual(db.query("PRAGMA journal_mode").get(), {
      journal_mode: "wal",
    });
    assert.deepEqual(
      db
        .query(
          "SELECT gate, digest, policy, policy_source, answerer_kind, decision FROM approvals WHERE proposal_id = ?",
        )
        .get(pending.id),
      {
        gate: "goal-registration",
        digest: pending.digest,
        policy: "human",
        policy_source: "default",
        answerer_kind: "human",
        decision: "approve",
      },
    );
  } finally {
    db.close();
  }
});

test("rejects stale decisions and agent answers under a human policy without writing", () => {
  const proposal = store.proposeGoal(goal, operator);
  const agent = startReviewer();
  assert.throws(
    () => approve({ ...proposal, digest: "stale" }),
    new OrchestratorStoreError("stale-digest"),
  );
  assert.throws(
    () => approve(proposal, agent),
    new OrchestratorStoreError("approval-forbidden"),
  );
  assert.equal(
    store.listEvents({ subjectId: proposal.id, limit: 10 }).length,
    1,
  );
  assert.equal(store.getProposal(proposal.id)?.status, "pending");
  assert.deepEqual(
    store.decide(proposal.id, {
      digest: proposal.digest,
      decision: "reject",
      answerer: human,
    }),
    { status: "rejected" },
  );
  assert.throws(
    () => approve(proposal),
    new OrchestratorStoreError("invalid-transition"),
  );
  assert.deepEqual(store.listGoals(), []);
});

test("validates delegation before writing and records it as a human approval", () => {
  const pending = store.proposeGoal(goal, operator);
  const delegate = {
    agent: "claude-code",
    session: "s".repeat(200),
    authorization: "a".repeat(500),
  } as const;
  for (const invalid of [
    undefined,
    null,
    { ...delegate, agent: "other" },
    { ...delegate, session: "bad session" },
    { ...delegate, authorization: "control\u009b" },
    { ...delegate, extra: true },
    { agent: delegate.agent, session: delegate.session },
  ]) {
    assert.throws(
      () => approve(pending, { kind: "human", delegate: invalid } as Answerer),
      ContractError,
    );
  }
  assert.equal(store.getProposal(pending.id)?.status, "pending");
  assert.ok(approve(pending, { kind: "human", delegate }).goalId);

  const db = new Database(filename);
  try {
    assert.deepEqual(
      db
        .query(
          "SELECT answerer_kind, json_extract(answerer_json, '$.delegate.agent') AS agent, json_extract(answerer_json, '$.delegate.session') AS session, json_extract(answerer_json, '$.delegate.authorization') AS authorization FROM approvals WHERE proposal_id = ?",
        )
        .get(pending.id),
      { answerer_kind: "human", ...delegate },
    );
  } finally {
    db.close();
  }
});

test("allows an eligible reviewer and refuses the producer and Concierge origins", () => {
  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  assert.deepEqual(store.effectivePolicy("integration"), {
    policy: "human",
    source: "default",
  });
  const agent = startReviewer();
  const own = store.proposeGoal(goal, {
    kind: "actor",
    actor: "Planner",
    executionId: agent.executionId,
  });
  const concierge = store.proposeGoal(goal, {
    kind: "actor",
    actor: "Concierge",
  });
  assert.equal(own.policy, "agent");
  assert.throws(
    () => approve(own, agent),
    new OrchestratorStoreError("approval-forbidden"),
  );
  assert.throws(
    () => approve(concierge, agent),
    new OrchestratorStoreError("approval-forbidden"),
  );
  const other = startReviewer();
  assert.ok(approve(own, other).goalId);
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: own.id, limit: 1 })[0],
    {
      executionId: other.executionId,
    },
  );
  assert.equal(
    store.listEvents({ subjectId: "project", limit: 1 })[0]?.kind,
    "project.defaults-set",
  );
});

test("an eligible Reviewer can reject a goal that loosens integration policy", () => {
  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  const { id, digest } = store.proposeGoal(
    { ...goal, policies: { integration: "agent" } },
    operator,
  );
  assert.deepEqual(
    store.decide(id, {
      digest,
      decision: "reject",
      answerer: startReviewer(),
    }),
    { status: "rejected" },
  );
});

test("takeover cannot authorize policy loosening or answer for a Concierge proposal", () => {
  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  const loosening = store.proposeGoal(
    { ...goal, policies: { integration: "agent" } },
    operator,
  );
  const concierge = store.proposeGoal(goal, {
    kind: "actor",
    actor: "Concierge",
  });
  for (const [proposal, decision] of [
    [loosening, "approve"],
    [concierge, "approve"],
    [concierge, "reject"],
  ] as const) {
    assert.throws(
      () =>
        store.decide(proposal.id, {
          digest: proposal.digest,
          decision,
          answerer: { kind: "human", channel: "operator-ui" },
          takeover: true,
        }),
      { code: "approval-forbidden" },
    );
    assert.equal(store.getProposal(proposal.id)?.status, "pending");
  }
});

test("completion and recovery recognize a durable takeover", () => {
  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  for (const completion of ["failed", "succeeded", "reconcile"] as const) {
    const proposal = store.proposeGoal(goal, operator);
    const { executionId } = startReviewer({ approvalProposalId: proposal.id });
    store.decide(proposal.id, {
      digest: proposal.digest,
      decision: "reject",
      answerer: { kind: "human", channel: "operator-ui" },
      takeover: true,
    });
    if (completion === "reconcile")
      store.reconcile(store.reconciliationPreview());
    else store.finishExecution(executionId, completion);
    assert.partialDeepStrictEqual(store.getExecution(executionId), {
      status: "cancelled",
      result: { code: "approval-superseded" },
    });
  }
  const proposal = store.proposeGoal(goal, operator);
  const { executionId } = startReviewer({ approvalProposalId: proposal.id });
  store.decide(proposal.id, {
    digest: proposal.digest,
    decision: "approve",
    answerer: { kind: "human", channel: "operator-ui" },
    takeover: true,
  });
  store.finishExecution(executionId, "failed", { code: "credential-leak" });
  assert.partialDeepStrictEqual(store.getExecution(executionId), {
    status: "cancelled",
    result: { code: "approval-superseded", supersededCode: "credential-leak" },
  });
});

test("version 12 upgrades to 13 by adding only the decomposition table", () => {
  const approve = () => {
    const proposal = store.proposeGoal(goal, operator);
    const { goalId } = store.decide(proposal.id, {
      digest: proposal.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    assert.ok(goalId);
    return goalId;
  };
  const legacyGoalId = approve();
  const registered = store.proposeTask(
    { ...task, goalId: legacyGoalId },
    operator,
  );
  assert.equal(registered.status, "registered");
  store.close();
  const db = new Database(filename);
  const schema =
    "SELECT * FROM sqlite_schema WHERE tbl_name NOT IN ('goal_decompositions', 'task_retry_notes', 'research_calls') ORDER BY name";
  const runs = "SELECT rowid, * FROM host_check_runs";
  const results = "SELECT rowid, * FROM host_check_results";
  let before: unknown[][];
  try {
    db.exec(`
      DROP TABLE task_retry_notes; DROP TABLE goal_decompositions;
      INSERT INTO host_check_runs (rowid, proposal_id, task_id, retries,
        status, check_name, msb_home, pid, integration_proposal_id)
        SELECT 23, proposal_id, id, 0, 'failed', 'fixture', NULL, 123, NULL FROM tasks;
      INSERT INTO host_check_results SELECT proposal_id, check_name, '{}'
        FROM host_check_runs;
      PRAGMA user_version=12;
    `);
    before = [schema, runs, results].map((sql) => db.query(sql).all());
  } finally {
    db.close();
  }
  store = OrchestratorStore.open(filename, null);
  assert.equal(store.getGoal(legacyGoalId)?.status, "active");
  assert.equal(store.goalDecomposition(legacyGoalId), null);
  const goalId = approve();
  assert.deepEqual(store.schedulableGoalDecompositions(), [
    { goalId, executionId: null },
  ]);
  const migrated = new Database(filename);
  try {
    assert.deepEqual(migrated.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    assert.deepEqual(
      [schema, runs, results].map((sql) => migrated.query(sql).all()),
      before,
    );
    assert.deepEqual(migrated.query("PRAGMA foreign_key_check").all(), []);
    const revision = migrated.query("PRAGMA data_version").get();
    const reopened = OrchestratorStore.open(filename, null);
    reopened.close();
    assert.deepEqual(migrated.query("PRAGMA data_version").get(), revision);
  } finally {
    migrated.close();
  }
});

test("upgrades v13 state and preserves existing Tasks and retry events", async () => {
  const id = goalId();
  const registered = store.proposeTask({ ...task, goalId: id }, host);
  assert.equal(registered.status, "registered");
  const { taskId } = registered;
  assert.ok(store.claimTask(taskId));
  store.failTask(taskId, "test-failed");
  store.retryTask(taskId, 0);
  assert.ok(store.claimTask(taskId));
  store.failTask(taskId, "test-failed");
  const priorTask = store.getTask(taskId);
  const priorEvents = store.listEvents({ subjectId: taskId, limit: 20 });
  store.close();
  const legacy = new Database(filename);
  try {
    legacy.exec("DROP TABLE task_retry_notes; PRAGMA user_version=13");
  } finally {
    legacy.close();
  }

  store = OrchestratorStore.open(filename, null);
  const migrated = new Database(filename);
  try {
    assert.deepEqual(migrated.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    assert.deepEqual(migrated.query("PRAGMA foreign_key_check").all(), []);
  } finally {
    migrated.close();
  }
  assert.deepEqual(store.getTask(taskId), priorTask);
  assert.deepEqual(
    store.listEvents({ subjectId: taskId, limit: 20 }),
    priorEvents,
  );
  assert.deepEqual(store.taskRetryHistory(taskId), [
    {
      attempt: 1,
      at: priorEvents.find(({ kind }) => kind === "task.retried")!.at,
      note: null,
    },
  ]);
  const note = "Keep existing behavior.";
  await store.retryTask(taskId, 1, "operator-ui", note);
  store.close();
  store = OrchestratorStore.open(filename, null);
  assert.equal(store.taskRetryNote(taskId, 2), note);
});

test("only the operator UI channel can attach a retry instruction", () => {
  const registered = store.proposeTask({ ...task, goalId: goalId() }, host);
  assert.equal(registered.status, "registered");
  const { taskId } = registered;
  assert.ok(store.claimTask(taskId));
  store.failTask(taskId, "test-failed");
  assert.throws(
    () => store.retryTask(taskId, 0, "cli", "Use the helper."),
    (error: unknown) =>
      error instanceof OrchestratorStoreError &&
      error.code === "retry-note-invalid",
  );
  assert.equal(store.getTask(taskId)?.status, "failed");
  assert.equal(store.taskRetryNote(taskId, 1), undefined);
});

function failedRetryTask(retries: number) {
  const registered = store.proposeTask({ ...task, goalId: goalId() }, host);
  assert.equal(registered.status, "registered");
  const { taskId } = registered;
  for (let attempt = 0; attempt <= retries; attempt++) {
    assert.ok(store.claimTask(taskId));
    store.failTask(taskId, "test-failed");
    if (attempt < retries) store.retryTask(taskId, attempt);
  }
  return taskId;
}

test("retry override refusals leave the task, audit and retry notes unchanged", async (t) => {
  const limit = MAX_TASK_RETRIES;
  const cases = [
    {
      code: "invalid-transition",
      retries: limit - 1,
      prepare(id: string) {
        store.retryTask(id, limit - 1);
        assert.equal(store.getTask(id)?.status, "registered");
      },
    },
    {
      code: "goal-inactive",
      prepare(id: string) {
        return store.discardGoal(
          store.getTask(id)!.goalId,
          null,
          async () => {},
        );
      },
    },
    { code: "host-check-blocked", hostCheck: "interrupted" },
    { code: "session-busy", hostCheck: "running" },
    { code: "retry-note-invalid", note: " " },
  ];
  for (const { code, retries, prepare, hostCheck, note } of cases) {
    await t.test(code, async () => {
      const id = failedRetryTask(retries ?? limit);
      await prepare?.(id);
      if (hostCheck) {
        const db = new Database(filename);
        try {
          db.exec(`
            INSERT INTO host_check_runs (proposal_id, task_id, retries, status, check_name, pid)
              SELECT proposal_id, id, ${limit}, '${hostCheck}', 'fixture', 123
              FROM tasks WHERE id = '${id}';
          `);
        } finally {
          db.close();
        }
      }
      const before = store.getTask(id);
      const events = store.listEvents({ limit: 100 });
      await assert.rejects(
        async () =>
          store.retryTask(
            id,
            limit,
            "operator-ui",
            note ?? "Use the helper.",
            undefined,
            {
              confirm: `retry-beyond-limit ${id} ${limit}`,
            },
          ),
        { code },
      );
      assert.deepEqual(store.getTask(id), before);
      assert.deepEqual(store.listEvents({ limit: 100 }), events);
      assert.equal(store.taskRetryNote(id, limit + 1), undefined);
      if (hostCheck) {
        const db = new Database(filename);
        try {
          db.exec(`DELETE FROM host_check_runs WHERE task_id = '${id}'`);
        } finally {
          db.close();
        }
      }
    });
  }
});

test("retry override grants one attempt per confirmation, with a separate hard cap", async () => {
  const limit = MAX_TASK_RETRIES;
  const overrideLimit = MAX_TASK_RETRY_OVERRIDES;
  assert.equal(limit, 6);
  assert.equal(overrideLimit, 6);
  const normal = failedRetryTask(limit - 1);
  const confirmation = (id: string, retries: number) => ({
    confirm: `retry-beyond-limit ${id} ${retries}`,
  });
  assert.throws(
    () =>
      store.retryTask(
        normal,
        limit - 1,
        "operator-ui",
        undefined,
        undefined,
        confirmation(normal, limit - 1),
      ),
    { code: "task-retry-available" },
  );
  const id = failedRetryTask(limit);
  const ref = store.getTask(id)!.ref;
  const override = confirmation(id, limit);
  assert.throws(() => store.retryTask(id, limit), { code: "task-retry-limit" });
  assert.throws(
    () => store.retryTask(id, limit, "cli", undefined, undefined, override),
    {
      code: "retry-override-channel",
    },
  );
  assert.throws(
    () =>
      store.retryTask(
        ref,
        limit,
        "operator-ui",
        undefined,
        undefined,
        confirmation(ref, limit),
      ),
    { code: "confirmation-mismatch" },
  );
  assert.throws(
    () =>
      store.retryTask(
        id,
        limit - 1,
        "operator-ui",
        undefined,
        undefined,
        confirmation(id, limit - 1),
      ),
    { code: "task-retry-changed" },
  );

  const note = "Use the helper 🛠.";
  await assert.rejects(
    async () =>
      store.retryTask(
        id,
        limit,
        "operator-ui",
        "Bearer " + "a".repeat(24),
        undefined,
        override,
      ),
    { code: "retry-note-credential" },
  );
  assert.equal(store.taskRetryNote(id, limit + 1), undefined);
  assert.equal(store.taskRetryOverrideCount(id), 0);
  const receipt = await store.retryTask(
    ref,
    limit,
    "operator-ui",
    note,
    undefined,
    override,
  );
  assert.deepEqual(receipt, {
    id,
    ref,
    status: "registered",
    retries: limit + 1,
  });
  assert.equal(store.taskRetryNote(id, limit + 1), note);
  const events = () =>
    store
      .listEvents({ subjectId: id, limit: 50 })
      .filter(({ kind }) => kind === "task.retried");
  assert.equal(events().length, limit + 1);
  assert.deepEqual(events()[0]!.data, {
    retries: limit + 1,
    origin: { kind: "operator", channel: "operator-ui" },
    budgetReset: true,
    beyondLimit: true,
    limit,
    overrides: 1,
    overrideLimit,
    note: {
      sha256: createHash("sha256").update(note).digest("hex"),
      length: Array.from(note).length,
    },
  });

  for (let used = 1; used <= overrideLimit; used++) {
    assert.ok(store.claimTask(id));
    store.failTask(id, "test-failed");
    const retries = limit + used;
    assert.throws(() => store.retryTask(id, retries), {
      code: "task-retry-limit",
    });
    assert.throws(
      () =>
        store.retryTask(
          id,
          retries,
          "operator-ui",
          undefined,
          undefined,
          override,
        ),
      { code: "confirmation-mismatch" },
    );
    const retry = () =>
      store.retryTask(
        id,
        retries,
        "operator-ui",
        undefined,
        undefined,
        confirmation(id, retries),
      );
    if (used < overrideLimit)
      assert.equal((await retry()).retries, retries + 1);
    else assert.throws(retry, { code: "task-retry-override-limit" });
  }
  assert.equal(store.taskRetryOverrideCount(id), overrideLimit);
  assert.equal(events().length, limit + overrideLimit);
  assert.equal(store.getTask(id)?.status, "failed");
});

test("retry override rechecks the count after asynchronous credential screening", async () => {
  const retries = MAX_TASK_RETRIES;
  const id = failedRetryTask(retries);
  const override = { confirm: `retry-beyond-limit ${id} ${retries}` };
  let releaseScan!: () => void;
  const scan = new Promise<void>((resolve) => {
    releaseScan = resolve;
  });
  const withNote = store.retryTask(
    id,
    retries,
    "operator-ui",
    "Use the helper.",
    () => scan,
    override,
  );
  try {
    const receipt = await store.retryTask(
      id,
      retries,
      "operator-ui",
      undefined,
      undefined,
      override,
    );
    assert.equal(receipt.retries, retries + 1);
  } finally {
    releaseScan();
  }
  await assert.rejects(async () => withNote, { code: "task-retry-changed" });
  assert.equal(store.taskRetryOverrideCount(id), 1);
  assert.equal(store.taskRetryNote(id, retries + 1), undefined);
});

test("retry override rolls back the status and instruction when the audit write fails", async () => {
  const retries = MAX_TASK_RETRIES;
  const id = failedRetryTask(retries);
  const events = store.listEvents({ subjectId: id, limit: 50 });
  const db = new Database(filename);
  try {
    db.exec(`CREATE TRIGGER block_override BEFORE INSERT ON events
             WHEN NEW.kind = 'task.retried'
             BEGIN SELECT RAISE(ABORT, 'audit write failed'); END;`);
    await assert.rejects(
      async () =>
        store.retryTask(
          id,
          retries,
          "operator-ui",
          "Use the helper.",
          undefined,
          { confirm: `retry-beyond-limit ${id} ${retries}` },
        ),
      { code: "write-failed" },
    );
    assert.equal(store.getTask(id)?.status, "failed");
    assert.equal(store.getTask(id)?.retries, retries);
    assert.equal(store.taskRetryNote(id, retries + 1), undefined);
    assert.deepEqual(store.listEvents({ subjectId: id, limit: 50 }), events);
  } finally {
    db.close();
  }
});

test("version 7 event migration preserves ordering and accepts a full environment authorization", () => {
  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  store.proposeGoal(goal, operator);
  const revision = store.activityRevision();
  const prior = store.listEvents({ limit: 10 });
  store.close();
  const db = new Database(filename);
  try {
    db.exec(
      "DROP TABLE goal_publish_audit; DROP TABLE task_retry_notes; DROP TABLE goal_decompositions; PRAGMA user_version=7",
    );
  } finally {
    db.close();
  }
  store = OrchestratorStore.open(filename, null);
  assert.equal(store.activityRevision(), revision);
  assert.deepEqual(store.listEvents({ limit: 10 }), prior);
  const destinations = Array.from(
    { length: 128 },
    (_, i) =>
      `registry-${i}.${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(45)}.example:443`,
  );
  const authorization = {
    commit: "a".repeat(40),
    key: "b".repeat(64),
    destinations,
    noticeShown: false,
  };
  store.recordWorkplaceEnvironmentBuild(authorization);
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: "workplace", limit: 1 })[0],
    {
      kind: "environment.build-authorized",
      data: { ...authorization, origin: "operator-ui" },
    },
  );
  const migrated = new Database(filename);
  try {
    assert.throws(() => migrated.exec("DELETE FROM events"), /append-only/);
  } finally {
    migrated.close();
  }
});

function normalizeSchemaSql(row: unknown) {
  const value = row as { sql: string };
  return { ...value, sql: value.sql.replace(/\s+/g, " ").trim() };
}

test("opening a current database restores the missing host-check inputs table", () => {
  store.close();
  const db = new Database(filename);
  try {
    db.exec("DROP TABLE host_check_inputs");
  } finally {
    db.close();
  }
  store = OrchestratorStore.open(filename, null);
  assert.deepEqual(store.waitingHostCheckInputs(), []);
});

test("opening a current database removes unversioned Task publish indexes", () => {
  store.close();
  const db = new Database(filename);
  try {
    db.exec(`
      CREATE INDEX events_task_publish_close_results ON events(subject_id);
      CREATE INDEX events_task_publish_branch_outcomes ON events(subject_id, kind);
    `);
  } finally {
    db.close();
  }
  store = OrchestratorStore.open(filename, null);
  const indexes = store.workflowRead((db) =>
    db
      .query(
        `SELECT name FROM sqlite_schema WHERE type = 'index'
        AND name GLOB 'events_task_publish_*' ORDER BY name`,
      )
      .all(),
  );
  assert.deepEqual(indexes, [
    { name: "events_task_publish_branch_outcomes_v1" },
    { name: "events_task_publish_close_results_v1" },
  ]);
});

test("host-check migration preserves legacy evidence and constrains the new approval", () => {
  const id = goalId();
  const registered = store.proposeTask({ ...task, goalId: id }, operator);
  assert.equal(registered.status, "registered");
  if (registered.status !== "registered")
    throw new Error("Task registration failed");
  const { taskId } = registered;
  const previous = store.listEvents({ limit: 20 });
  store.close();
  const oldDb = new Database(filename);
  const schemaObjects = `SELECT name, type, tbl_name, sql FROM sqlite_schema
    WHERE type IN ('index', 'trigger') AND sql IS NOT NULL
      AND name NOT IN ('memory_session_writes', 'events_goal_record_milestones_v1',
        'events_recent_goal_milestones_v1', 'events_goal_pr_state_v1', 'executions_goal_decomposition_v1',
        'events_task_publish_close_results_v1', 'events_task_publish_branch_outcomes_v1',
        'events_human_decision_candidate', 'events_human_decision_type',
        'events_review_answer_result', 'events_stall_state_v1')
    ORDER BY name`;
  const approvalRows = `SELECT id, proposal_id, gate, digest, policy, policy_source, answerer_kind,
        answerer_json, decision, at, policy_details_json, reasons_json FROM approvals ORDER BY rowid`;
  let legacyApprovals: unknown[];
  let legacyObjects: unknown[];
  try {
    // Rebuild the altered tables with the version 9 constraints and indexes.
    // The shared tables and their populated foreign keys stay in place.
    oldDb.exec(`
      PRAGMA foreign_keys=OFF;
      DROP TABLE host_check_inputs;
      CREATE TABLE v9_proposals (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('goal', 'task', 'integration')),
    content_json TEXT NOT NULL, digest TEXT NOT NULL, source_json TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'registered')),
    created_at TEXT NOT NULL, decided_at TEXT
      ) STRICT;
      INSERT INTO v9_proposals SELECT * FROM proposals;
      DROP TABLE proposals;
      ALTER TABLE v9_proposals RENAME TO proposals;
      CREATE TABLE v9_tasks (
    id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goals(id),
    proposal_id TEXT NOT NULL UNIQUE REFERENCES proposals(id),
    content_json TEXT NOT NULL, digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('registered', 'running', 'awaiting-integration', 'succeeded', 'failed', 'cancelled')),
    attempts INTEGER NOT NULL CHECK (attempts >= 0), created_at TEXT NOT NULL, ref TEXT NOT NULL DEFAULT ''
      ) STRICT;
      INSERT INTO v9_tasks SELECT * FROM tasks;
      DROP TABLE tasks;
      ALTER TABLE v9_tasks RENAME TO tasks;
      CREATE TABLE v9_approvals (
    id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL UNIQUE REFERENCES proposals(id),
    gate TEXT NOT NULL CHECK (gate IN ('goal-registration', 'task-registration', 'integration')),
    digest TEXT NOT NULL, policy TEXT NOT NULL CHECK (policy IN ('human', 'agent')),
    policy_source TEXT NOT NULL CHECK (policy_source IN ('default', 'request', 'goal', 'task', 'invariant', 'operator-task', 'operator-goal', 'rule')),
    answerer_kind TEXT NOT NULL CHECK (answerer_kind IN ('human', 'agent')), answerer_json TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('approve', 'reject')), at TEXT NOT NULL,
    policy_details_json TEXT, reasons_json TEXT
      ) STRICT;
      INSERT INTO v9_approvals SELECT id, proposal_id, gate, digest, policy, policy_source, answerer_kind,
        answerer_json, decision, at, policy_details_json, reasons_json FROM approvals;
      DROP TABLE approvals;
      ALTER TABLE v9_approvals RENAME TO approvals;
      CREATE TABLE v9_events (
  id TEXT PRIMARY KEY, at TEXT NOT NULL, kind TEXT NOT NULL, subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL, session_id TEXT, execution_id TEXT,
  data TEXT NOT NULL CHECK (
    length(CAST(data AS BLOB)) <= CASE WHEN kind = 'environment.build-authorized'
      THEN 65536 ELSE 4096 END
    AND json_valid(data)
  )
      ) STRICT;
      INSERT INTO v9_events (rowid, id, at, kind, subject_kind, subject_id, session_id, execution_id, data) SELECT rowid, * FROM events;
      DROP TABLE events;
      ALTER TABLE v9_events RENAME TO events;
      CREATE INDEX tasks_goal ON tasks(goal_id);
      CREATE UNIQUE INDEX tasks_ref ON tasks(ref COLLATE NOCASE);
      CREATE TRIGGER tasks_ref_required BEFORE INSERT ON tasks
        WHEN NEW.ref = '' BEGIN SELECT RAISE(ABORT, 'ref required'); END;
      CREATE TRIGGER tasks_ref_immutable BEFORE UPDATE OF ref ON tasks
        WHEN NEW.ref <> OLD.ref BEGIN SELECT RAISE(ABORT, 'immutable ref'); END;
  CREATE INDEX events_subject ON events(subject_id);
  CREATE INDEX events_decisions_at ON events(at) WHERE kind = 'proposal.decided';
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'append-only'); END;
  CREATE TRIGGER events_no_replace BEFORE INSERT ON events
    WHEN EXISTS (SELECT 1 FROM events WHERE id = NEW.id OR rowid = NEW.rowid)
    BEGIN SELECT RAISE(ABORT, 'append-only'); END;
      DROP TABLE task_retry_notes; DROP TABLE goal_decompositions;
      PRAGMA user_version=9;
    `);
    for (const statement of [
      "UPDATE proposals SET kind = 'host-check'",
      "UPDATE proposals SET status = 'lapsed'",
      "UPDATE tasks SET status = 'awaiting-host-check'",
      "UPDATE approvals SET gate = 'host-check'",
    ])
      assert.throws(() => oldDb.exec(statement), /CHECK constraint/);
    legacyApprovals = oldDb.query(approvalRows).all();
    assert.ok(legacyApprovals.length > 0);
    legacyObjects = oldDb.query(schemaObjects).all();
    assert.deepEqual(oldDb.query("PRAGMA foreign_key_check").all(), []);
  } finally {
    oldDb.close();
  }
  store = OrchestratorStore.open(filename, null);
  assert.deepEqual(store.listEvents({ limit: 20 }), previous);
  assert.equal(store.getTask("G1-1")?.id, taskId);
  assert.ok(store.claimTask(taskId));
  const pin = {
    base: "a".repeat(40),
    candidate: "b".repeat(40),
    digest: "c".repeat(64),
  };
  const verification = store.createExecution({
    actor: "Reviewer",
    mode: "verification",
    taskId,
    requestedBy: host,
  });
  store.startExecution(verification.id);
  store.finishExecution(verification.id, "succeeded", { pin, tokens: 0 });
  const review = store.createExecution({
    actor: "Reviewer",
    mode: "review",
    taskId,
    requestedBy: host,
  });
  store.startExecution(review.id);
  store.finishExecution(review.id, "succeeded", {
    review: "pass",
    pin,
    tokens: 0,
  });
  const pinned = "d".repeat(64);
  const gateId = store.proposeHostCheck(
    {
      ...pin,
      taskId,
      goalId: id,
      branch: goalBranch(id),
      changedPaths: task.paths,
      review: { result: "pass" },
      verified: true,
      symlinks: [],
      hostCheck: {
        digest: pinned,
        protectedPaths: [],
        checks: [
          {
            name: "fixture",
            declarationDigest: "e".repeat(64),
            argv: ["/fixture/check"],
            matchedPaths: task.paths,
            envNames: [],
            keychainServices: [],
            vmCount: 0,
          },
        ],
      },
    },
    review.id,
  );
  store.decide(gateId, {
    digest: store.getProposal(gateId)!.digest,
    decision: "approve",
    approvalDigest: pinned,
    acknowledgeExposure: true,
    answerer: { kind: "human", channel: "operator-ui" },
    integrateOnPass: { acknowledgeProtected: [] },
  });
  const db = new Database(filename);
  try {
    assert.deepEqual(
      db
        .query(
          approvalRows.replace(
            "ORDER BY",
            "WHERE gate <> 'host-check' ORDER BY",
          ),
        )
        .all(),
      legacyApprovals,
    );
    assert.deepEqual(
      db.query(schemaObjects).all().map(normalizeSchemaSql),
      legacyObjects.map(normalizeSchemaSql),
    );
    assert.deepEqual(
      db
        .query(
          `SELECT name FROM sqlite_schema WHERE type = 'index'
           AND name IN ('events_review_answer_result', 'events_stall_state_v1')
           ORDER BY name`,
        )
        .all(),
      [
        { name: "events_review_answer_result" },
        { name: "events_stall_state_v1" },
      ],
    );
    assert.throws(
      () => db.exec("UPDATE tasks SET ref = 'changed'"),
      /immutable ref/,
    );
    assert.throws(() => db.exec("DELETE FROM events"), /append-only/);
    assert.deepEqual(
      db
        .query(
          `SELECT gate, policy, policy_source, host_check_digest,
      integrate_on_pass FROM approvals WHERE proposal_id = ?`,
        )
        .get(gateId),
      {
        gate: "host-check",
        policy: "human",
        policy_source: "invariant",
        host_check_digest: pinned,
        integrate_on_pass: 1,
      },
    );
    assert.throws(
      () =>
        db.exec(
          "UPDATE approvals SET policy = 'agent' WHERE gate = 'host-check'",
        ),
      /CHECK constraint/,
    );
    assert.throws(
      () =>
        db.exec(
          "UPDATE approvals SET host_check_digest = NULL WHERE gate = 'host-check'",
        ),
      /CHECK constraint/,
    );
    assert.deepEqual(db.query("PRAGMA foreign_key_check").get(), null);
  } finally {
    db.close();
  }
});

test("migrates v16 without carry-over records or changes to existing evidence", () => {
  const goal = goalId();
  const events = store.listEvents({ limit: 20 });
  store.close();
  const legacy = new Database(filename);
  try {
    const { sql } = legacy
      .query("SELECT sql FROM sqlite_schema WHERE name = 'events'")
      .get() as { sql: string };
    const oldEvents = sql
      .replace(
        /^CREATE TABLE (?:"events"|events) /,
        "CREATE TABLE fixture_events ",
      )
      .replace(/ *WHEN 'host-check\.carried-over' THEN \d+\n/, "");
    legacy.exec(`
      DROP TABLE host_check_carry_overs;
      ${oldEvents};
      INSERT INTO fixture_events SELECT * FROM events ORDER BY rowid;
      DROP TABLE events;
      ALTER TABLE fixture_events RENAME TO events;
      PRAGMA user_version=16;
    `);
  } finally {
    legacy.close();
  }
  store = OrchestratorStore.open(filename, null);
  assert.ok(store.getGoal(goal));
  assert.deepEqual(store.listEvents({ limit: 20 }), events);
  const upgraded = new Database(filename);
  try {
    assert.deepEqual(upgraded.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    assert.deepEqual(
      upgraded.query("SELECT * FROM host_check_carry_overs").all(),
      [],
    );
    assert.deepEqual(upgraded.query("PRAGMA foreign_key_check").all(), []);
  } finally {
    upgraded.close();
  }
});

const hostCheckApprover = { kind: "human", channel: "operator-ui" } as const;

function carryOverGate(
  taskId: string,
  goal: string,
  base = "a".repeat(40),
  hostCheck?: HostCheckContent["hostCheck"],
) {
  assert.ok(store.claimTask(taskId));
  const pin = { base, candidate: "b".repeat(40), digest: "c".repeat(64) };
  const verification = store.createExecution({
    actor: "Reviewer",
    mode: "verification",
    taskId,
    requestedBy: host,
  });
  store.startExecution(verification.id);
  store.finishExecution(verification.id, "succeeded", { pin, tokens: 0 });
  const review = store.createExecution({
    actor: "Reviewer",
    mode: "review",
    taskId,
    requestedBy: host,
  });
  store.startExecution(review.id);
  store.finishExecution(review.id, "succeeded", {
    review: "pass",
    pin,
    tokens: 0,
  });
  const content: HostCheckContent = {
    ...pin,
    taskId,
    goalId: goal,
    branch: goalBranch(goal),
    changedPaths: task.paths,
    review: { result: "pass" },
    verified: true,
    symlinks: [],
    hostCheck: hostCheck ?? {
      digest: "d".repeat(64),
      protectedPaths: [],
      checks: [
        {
          name: "fixture",
          declarationDigest: "e".repeat(64),
          argv: ["/fixture/check"],
          matchedPaths: task.paths,
          envNames: [],
          keychainServices: ["fixture-item", "second-item"],
          vmCount: 0,
          carryOver: {
            pathsDigest: "f".repeat(64),
            executableSha256: "a".repeat(64),
            executablePath: "/fixture/check",
            environmentArchiveDigest: null,
            protectedPathsDigest: contentDigest([]),
          },
        },
      ],
    },
  };
  return { id: store.proposeHostCheck(content, review.id), content };
}

function carryOverTask(id: string) {
  const registered = store.proposeTask({ ...task, goalId: id }, host);
  assert.equal(registered.status, "registered");
  return registered.taskId;
}

function approveCarryOverSource(hostCheck?: HostCheckContent["hostCheck"]) {
  const goal = goalId();
  const taskId = carryOverTask(goal);
  const { id, content } = carryOverGate(taskId, goal, undefined, hostCheck);
  store.decide(id, {
    digest: store.getProposal(id)!.digest,
    decision: "approve",
    approvalDigest: content.hostCheck.digest,
    acknowledgeExposure: true,
    answerer: hostCheckApprover,
    integrateOnPass: { acknowledgeProtected: [] },
  });
  const source = store.hostCheckCarryOverSource(taskId, content.base);
  assert.ok(source);
  const check = content.hostCheck.checks[0]!;
  const { carryOver, ...withoutCarryOver } = check;
  assert.ok(carryOver);
  const since = {
    proposalId: id,
    changedPaths: [],
    declarationChanged: false,
    executableChanged: false,
    keychainChanged: false,
    environmentChanged: false,
    protectedPathsChanged: false,
  };
  return {
    id,
    goal,
    taskId,
    source,
    since,
    content,
    carryOver,
    withoutCarryOver,
    replacement: {
      ...content.hostCheck,
      digest: "b".repeat(64),
      carryOverDiff: { changedPaths: ["outside.txt"] },
      checks: [{ ...check, carryOver: { ...carryOver, since } }],
    },
  };
}

test("carry-over closes the new gate atomically and chains directly to the human answer", () => {
  const { id, taskId, source, replacement } = approveCarryOverSource();
  store.lapseHostCheck(id, "approval-inputs-changed", replacement);
  const [first] = store.activeHostCheckGates();
  assert.equal(first?.status, "approved");
  assert.notEqual(first.id, id);
  assert.equal(store.hasApprovedHostCheck(), true);
  assert.deepEqual(
    store.hostCheckCarryOverSource(taskId, first.content.base),
    source,
  );

  const [check] = replacement.checks;
  const wrongSource = {
    ...check!.carryOver,
    since: { ...check!.carryOver.since, proposalId: first.id },
  };
  store.lapseHostCheck(first.id, "approval-inputs-changed", {
    ...replacement,
    checks: [{ ...check!, carryOver: wrongSource }],
  });
  const [pending] = store.activeHostCheckGates();
  assert.equal(pending?.status, "pending");
  store.lapseHostCheck(pending.id, "approval-inputs-changed", replacement);
  const [second] = store.activeHostCheckGates();
  assert.equal(second?.status, "approved");

  const db = new Database(filename);
  try {
    assert.deepEqual(
      db
        .query("SELECT proposal_id FROM approvals WHERE gate = 'host-check'")
        .all(),
      [{ proposal_id: id }],
    );
    assert.deepEqual(
      db
        .query(
          `
      SELECT source_proposal_id, source_approval_id, host_check_digest
      FROM host_check_carry_overs WHERE proposal_id = ?
    `,
        )
        .get(second.id),
      {
        source_proposal_id: id,
        source_approval_id: source.approvalId,
        host_check_digest: replacement.digest,
      },
    );
    assert.partialDeepStrictEqual(
      store
        .listEvents({ subjectId: taskId, limit: 40 })
        .find(({ kind }) => kind === "host-check.carried-over"),
      {
        data: {
          proposalId: second.id,
          sourceProposalId: id,
          sourceApprovalId: source.approvalId,
          approvedAt: source.approvedAt,
          approver: hostCheckApprover,
          digest: replacement.digest,
          changedPaths: ["outside.txt"],
          checks: [
            {
              name: check!.name,
              pathsDigest: check!.carryOver.pathsDigest,
              executableSha256: check!.carryOver.executableSha256,
              declarationDigest: check!.declarationDigest,
            },
          ],
        },
      },
    );
    assert.deepEqual(store.getProposalDetails(second.id)?.carriedOver, {
      sourceProposalId: source.proposalId,
      sourceApprovalId: source.approvalId,
      approvedAt: source.approvedAt,
      approver: source.approver,
    });
    store.beginHostCheck(second.id, 0, null);
    assert.partialDeepStrictEqual(
      store
        .listEvents({ subjectId: taskId, limit: 40 })
        .find(({ kind }) => kind === "host-check.started"),
      {
        data: {
          approvalId: source.approvalId,
          approver: hostCheckApprover,
          carriedOverFrom: id,
        },
      },
    );
  } finally {
    db.close();
  }
});

test("carry-over requires all check inputs and deltas to match", () => {
  const { id, replacement, carryOver, since, withoutCarryOver, content } =
    approveCarryOverSource();
  const [check] = replacement.checks;
  let pendingId = id;
  for (const checks of [
    [withoutCarryOver],
    [check!, { ...withoutCarryOver, name: "non-opted-in" }],
    [{ ...check!, carryOver }],
    [{ ...check!, name: "new-check" }],
    [
      {
        ...check!,
        carryOver: { ...check!.carryOver, pathsDigest: "0".repeat(64) },
      },
    ],
    [{ ...check!, declarationDigest: "0".repeat(64) }],
    [
      {
        ...check!,
        carryOver: { ...check!.carryOver, executableSha256: "0".repeat(64) },
      },
    ],
    ...[
      { environmentArchiveDigest: "0".repeat(64) },
      { protectedPathsDigest: "0".repeat(64) },
      { executablePath: "/another/check" },
    ].map((changed) => [
      { ...check!, carryOver: { ...carryOver, since, ...changed } },
    ]),
    [{ ...check!, keychainServices: [...check!.keychainServices].reverse() }],
    ...[
      { changedPaths: ["outside-integration.ts"] },
      { truncated: true as const },
      { declarationChanged: true },
      { executableChanged: true },
      { keychainChanged: true },
    ].map((delta) => [
      { ...check!, carryOver: { ...carryOver, since: { ...since, ...delta } } },
    ]),
  ]) {
    store.lapseHostCheck(pendingId, "approval-inputs-changed", {
      ...replacement,
      checks,
    });
    const [pending] = store.activeHostCheckGates();
    assert.equal(pending?.status, "pending", JSON.stringify(checks));
    assert.notEqual(pending.id, pendingId);
    pendingId = pending.id;
  }
  for (const invalid of [
    { ...carryOver, extra: true },
    { ...carryOver, executablePath: "relative/command" },
    { ...carryOver, environmentArchiveDigest: "not-a-digest" },
    { ...carryOver, protectedPathsDigest: null },
    { ...carryOver, since: { ...since, environmentChanged: null } },
    { ...carryOver, since: { ...since, protectedPathsChanged: 1 } },
    { ...carryOver, pathsDigest: "G".repeat(64) },
    { ...carryOver, since: { ...since, changedPaths: ["z", "a"] } },
    { ...carryOver, since: { ...since, changedPaths: ["a", "a"] } },
    { ...carryOver, since: { ...since, changedPaths: ["../escape"] } },
    { ...carryOver, since: { ...since, executableChanged: 0 } },
    { ...carryOver, since: { ...since, truncated: false } },
    {
      ...carryOver,
      since: {
        ...since,
        changedPaths: Array.from({ length: 257 }, (_, i) => String(i)),
      },
    },
  ])
    assert.throws(
      () =>
        validateHostCheckContent({
          ...content,
          hostCheck: {
            ...replacement,
            checks: [{ ...check!, carryOver: invalid }],
          },
        }),
      ContractError,
    );
});

test("carry-over requires the same checks in the approved order", () => {
  const goal = goalId();
  const taskId = carryOverTask(goal);
  const { id, content } = carryOverGate(taskId, goal);
  const check = content.hostCheck.checks[0]!;
  const checks = [check, { ...check, name: "second" }];
  store.lapseHostCheck(id, "approval-inputs-changed", {
    ...content.hostCheck,
    checks,
  });
  const [source] = store.activeHostCheckGates();
  assert.ok(source);
  const original = source.id;
  store.decide(original, {
    digest: source.digest,
    approvalDigest: content.hostCheck.digest,
    decision: "approve",
    acknowledgeExposure: true,
    answerer: hostCheckApprover,
  });
  const comparable = checks.map((check) => ({
    ...check,
    carryOver: {
      ...check.carryOver!,
      since: {
        proposalId: original,
        changedPaths: [],
        declarationChanged: false,
        executableChanged: false,
        keychainChanged: false,
        environmentChanged: false,
        protectedPathsChanged: false,
      },
    },
  }));
  let pendingId = original;
  for (const changed of [comparable.slice(0, 1), [...comparable].reverse()]) {
    store.lapseHostCheck(pendingId, "approval-inputs-changed", {
      ...content.hostCheck,
      carryOverDiff: { changedPaths: [] },
      checks: changed,
    });
    const [pending] = store.activeHostCheckGates();
    assert.equal(pending?.status, "pending");
    pendingId = pending.id;
  }
});

for (const { input, flag } of [
  { input: "archive", flag: "environmentChanged" },
  { input: "protected paths", flag: "protectedPathsChanged" },
  { input: "executable real path", flag: "executableChanged" },
] as const) {
  test(`changing only the ${input} leaves the host-check gate pending`, async () => {
    const argv0 = join(folder, "command");
    const executables = [join(folder, "before"), join(folder, "after")];
    for (const path of executables)
      writeFileSync(path, "identical executable contents", { mode: 0o700 });
    symlinkSync(executables[0]!, argv0);
    const declaration: HostCheckDeclaration = {
      argv: [argv0],
      name: "fixture",
      timeoutMs: 1000,
      vmCount: 0,
      approvalCarryOver: true,
    };
    const required = [{ declaration, matched: [] }];
    const pin = { base: "a".repeat(40), candidate: "b".repeat(40) };
    const git = {
      async commitTreeEntries() {
        return [];
      },
      async commitTreeChanges() {
        return [];
      },
    };
    const first = await hostCheckApproval(pin, required, [], null, {
      git,
      source: () => undefined,
    });
    const { id, source } = approveCarryOverSource(first);
    if (input === "executable real path") {
      unlinkSync(argv0);
      symlinkSync(executables[1]!, argv0);
    }
    const replacement = await hostCheckApproval(
      pin,
      required,
      input === "protected paths" ? task.paths : [],
      input === "archive" ? "9".repeat(64) : null,
      { git, source: () => source },
    );
    assert.notEqual(first.digest, replacement.digest);
    const initial = first.checks[0]?.carryOver;
    const current = replacement.checks[0]?.carryOver;
    assert.ok(initial && current);
    assert.equal(initial.executableSha256, current.executableSha256);
    assert.deepEqual(current.since, {
      proposalId: id,
      changedPaths: [],
      declarationChanged: false,
      executableChanged: false,
      environmentChanged: false,
      keychainChanged: false,
      protectedPathsChanged: false,
      [flag]: true,
    });
    store.lapseHostCheck(id, "approval-inputs-changed", replacement);
    const [pending] = store.activeHostCheckGates();
    assert.equal(pending?.status, "pending");
    assert.deepEqual(pending.content.hostCheck.checks[0]?.carryOver, current);
  });
}

test("older source evidence requires a new human host-check approval", () => {
  const taskId = carryOverTask(goalId());
  const taskRow = store.getTask(taskId)!;
  const { id, content } = carryOverGate(taskId, taskRow.goalId);
  const check = content.hostCheck.checks[0]!;
  const { pathsDigest, executableSha256 } = check.carryOver!;
  store.lapseHostCheck(id, "approval-inputs-changed", {
    ...content.hostCheck,
    checks: [{ ...check, carryOver: { pathsDigest, executableSha256 } }],
  });
  const [legacy] = store.activeHostCheckGates();
  assert.ok(legacy);
  store.decide(legacy.id, {
    digest: legacy.digest,
    approvalDigest: legacy.content.hostCheck.digest,
    decision: "approve",
    acknowledgeExposure: true,
    answerer: hostCheckApprover,
  });
  store.lapseHostCheck(legacy.id, "approval-inputs-changed", {
    ...content.hostCheck,
    carryOverDiff: { changedPaths: [] },
    checks: [
      {
        ...check,
        carryOver: {
          ...check.carryOver!,
          since: {
            proposalId: legacy.id,
            changedPaths: [],
            declarationChanged: false,
            executableChanged: false,
            keychainChanged: false,
            environmentChanged: false,
            protectedPathsChanged: false,
          },
        },
      },
    ],
  });
  assert.equal(store.activeHostCheckGates()[0]?.status, "pending");
});

test("carry-over excludes other tasks, bases and earlier Task retries", () => {
  const { id, goal, taskId, content, replacement } = approveCarryOverSource();
  const otherTask = carryOverGate(
    carryOverTask(goal),
    goal,
    content.base,
    replacement,
  );
  assert.equal(store.getProposal(otherTask.id)?.status, "pending");
  assert.equal(
    store.hostCheckCarryOverSource(otherTask.content.taskId, content.base),
    undefined,
  );
  const otherBase = "0".repeat(40);
  assert.equal(store.hostCheckCarryOverSource(taskId, otherBase), undefined);
  store.lapseHostCheck(id, "approval-inputs-changed");
  const differentBase = carryOverGate(taskId, goal, otherBase, replacement);
  assert.equal(store.getProposal(differentBase.id)?.status, "pending");

  store.lapseHostCheck(differentBase.id, "approval-inputs-changed");
  assert.equal(store.getTask(taskId)?.retries, 2);
  assert.equal(store.hostCheckCarryOverSource(taskId, content.base), undefined);
  const newAttempt = carryOverGate(taskId, goal, content.base, replacement);
  assert.equal(store.getProposal(newAttempt.id)?.status, "pending");
});

test("carry-over excludes sources with unsafe runs, even after clear", () => {
  const { id, taskId, content, replacement } = approveCarryOverSource();
  store.beginHostCheck(id, 0, null);
  const db = new Database(filename);
  try {
    let currentId = id;
    for (const status of ["tampered", "host-fault", "interrupted", "cleared"]) {
      db.query(
        "UPDATE host_check_runs SET status = ? WHERE proposal_id = ? RETURNING proposal_id",
      ).get(status, id);
      assert.equal(
        store.hostCheckCarryOverSource(taskId, content.base),
        undefined,
        status,
      );
      store.lapseHostCheck(currentId, "approval-inputs-changed", replacement);
      const [pending] = store.activeHostCheckGates();
      assert.equal(pending?.status, "pending");
      currentId = pending.id;
    }
  } finally {
    db.close();
  }
});

test("a carried-over host check rechecks its original approval before a run", () => {
  const { id, replacement, taskId } = approveCarryOverSource();
  store.lapseHostCheck(id, "approval-inputs-changed", replacement);
  const [carried] = store.activeHostCheckGates();
  assert.equal(carried?.status, "approved");
  const db = new Database(filename);
  try {
    db.query(
      `
        INSERT INTO events
        (id, at, kind, subject_kind, subject_id, data)
        VALUES ('fixture-retry', 'fixture-time', 'task.retried', 'task', ?, '{}')
        RETURNING id
      `,
    ).get(taskId);
    assert.throws(() => store.beginHostCheck(carried.id, 0, null), {
      code: "invalid-transition",
    });
    assert.equal(store.hostCheckJob(), null);
  } finally {
    db.close();
  }
});

test("sources of unsafe carried-over runs cannot authorize another gate", () => {
  const { id, replacement, taskId, content } = approveCarryOverSource();
  store.lapseHostCheck(id, "approval-inputs-changed", replacement);
  const [carried] = store.activeHostCheckGates();
  assert.equal(carried?.status, "approved");
  store.beginHostCheck(carried.id, 0, null);
  const db = new Database(filename);
  try {
    for (const status of ["tampered", "host-fault", "interrupted", "cleared"]) {
      db.query(
        "UPDATE host_check_runs SET status = ? WHERE proposal_id = ? RETURNING proposal_id",
      ).get(status, carried.id);
      assert.equal(
        store.hostCheckCarryOverSource(taskId, content.base),
        undefined,
        status,
      );
    }
    store.lapseHostCheck(carried.id, "approval-inputs-changed", replacement);
    assert.equal(store.activeHostCheckGates()[0]?.status, "pending");
  } finally {
    db.close();
  }
});

test("Task detail skips malformed carry-over events and preserves valid rows", async () => {
  const { id, replacement, taskId } = approveCarryOverSource();
  const changedPaths = Array.from(
    { length: 256 },
    (_, index) => `outside/${String(index).padStart(3, "0")}-${"a".repeat(20)}`,
  );
  store.lapseHostCheck(id, "approval-inputs-changed", {
    ...replacement,
    carryOverDiff: { changedPaths, truncated: true },
  });
  const expected = store.hostCheckCarryOverEvents(taskId);
  assert.equal(expected.length, 1);
  assert.deepEqual(expected[0]?.changedPaths, changedPaths);
  assert.equal(expected[0]?.truncated, true);
  const db = new Database(filename);
  try {
    const valid = store
      .listEvents({ subjectId: taskId, limit: 20 })
      .find(({ kind }) => kind === "host-check.carried-over")?.data;
    assert.ok(valid);
    const inserted = db.query(`
      INSERT INTO events (id, at, kind, subject_kind, subject_id, data)
      SELECT ?, at, kind, subject_kind, subject_id, ?
      FROM events WHERE kind = 'host-check.carried-over' AND subject_id = ?
      ORDER BY rowid LIMIT 1 RETURNING id
    `);
    for (const [index, data] of [
      null,
      [],
      { ...valid, approver: { kind: "agent" } },
      { ...valid, changedPaths: ["../escape"] },
      { ...valid, checks: [null] },
    ].entries()) {
      inserted.get(`malformed-${index}`, JSON.stringify(data), taskId);
    }
    const detail = await readOperatorTask(store, folder, taskId);
    assert.deepEqual(detail?.hostCheckCarryOvers, expected);
    const longPaths = Array.from(
      { length: 256 },
      (_, i) => `outside/${String(i).padStart(3, "0")}/${"z".repeat(3000)}`,
    );
    inserted.get(
      "large-valid-event",
      JSON.stringify({
        ...valid,
        changedPaths: longPaths,
        truncated: undefined,
      }),
      taskId,
    );
    assert.deepEqual(
      store.hostCheckCarryOverEvents(taskId)[0]?.changedPaths,
      longPaths,
    );
    const bounded = await readOperatorTask(store, folder, taskId);
    const preview = bounded?.hostCheckCarryOvers?.[0];
    assert.ok(preview?.truncated);
    assert.ok(preview.changedPaths.length > 0);
    assert.ok(preview.changedPaths.length < longPaths.length);
    assert.deepEqual(
      preview.changedPaths,
      longPaths.slice(0, preview.changedPaths.length),
    );
  } finally {
    db.close();
  }
});

test("clearing a carried-over host fault requires a human answer after a refresh", () => {
  const { id, replacement, taskId, content } = approveCarryOverSource();
  store.lapseHostCheck(id, "approval-inputs-changed", replacement);
  const [carried] = store.activeHostCheckGates();
  assert.equal(carried?.status, "approved");
  store.beginHostCheck(carried.id, 0, null);
  store.recordHostCheck(
    carried.id,
    {
      exitStatus: null,
      timedOut: false,
      durationMs: 0,
      stdoutDigest: "0".repeat(64),
      stderrDigest: "0".repeat(64),
      failure: "setup",
      tail: "",
    },
    false,
  );
  store.clearInterruptedHostCheck(carried.id, "operator-ui");
  const [pending] = store.activeHostCheckGates();
  assert.equal(pending?.status, "pending");
  assert.deepEqual(
    pending.content.hostCheck.checks[0]?.carryOver,
    content.hostCheck.checks[0]?.carryOver,
  );
  assert.equal(pending.content.hostCheck.carryOverDiff, undefined);
  assert.deepEqual(validateHostCheckContent(pending.content), pending.content);
  assert.equal(pending.digest, contentDigest(pending.content));
  assert.equal(store.hostCheckCarryOverSource(taskId, content.base), undefined);
  store.lapseHostCheck(pending.id, "approval-inputs-changed", replacement);
  assert.equal(store.activeHostCheckGates()[0]?.status, "pending");
});

test("tamper evidence includes a lapsed source approval and its carry-over record", () => {
  const { id, replacement, taskId, source } = approveCarryOverSource();
  const other = approveCarryOverSource();
  store.lapseHostCheck(other.id, "approval-inputs-changed", other.replacement);
  const [otherCarried] = store
    .activeHostCheckGates()
    .filter(({ content }) => content.taskId === other.taskId);
  assert.equal(otherCarried?.status, "approved");
  store.lapseHostCheck(otherCarried.id, "approval-inputs-changed");
  assert.ok(store.claimTask(other.taskId));
  store.failTask(other.taskId, "test-failed");
  store.lapseHostCheck(id, "approval-inputs-changed", replacement);
  const [carried] = store.activeHostCheckGates();
  assert.equal(carried?.status, "approved");
  const db = new Database(filename);
  try {
    store.beginHostCheck(carried.id, 0, null);
    const snapshot = () => store.hostCheckTamperDigest(carried.id, taskId);
    const before = snapshot();
    store.retryTask(other.taskId, 1);
    assert.equal(store.getTask(other.taskId)?.retries, 2);
    assert.equal(snapshot(), before);
    db.query(
      "UPDATE proposals SET created_at = ? WHERE id = ? RETURNING id",
    ).get("fixture-time", other.id);
    db.query("UPDATE approvals SET at = ? WHERE id = ? RETURNING id").get(
      "fixture-time",
      other.source.approvalId,
    );
    db.query(
      "UPDATE host_check_carry_overs SET at = ? WHERE proposal_id = ? RETURNING proposal_id",
    ).get("fixture-time", otherCarried.id);
    assert.equal(snapshot(), before);
    db.query("UPDATE approvals SET at = ? WHERE id = ? RETURNING id").get(
      "fixture-time",
      source.approvalId,
    );
    assert.notEqual(snapshot(), before);
    db.query("UPDATE approvals SET at = ? WHERE id = ? RETURNING id").get(
      source.approvedAt,
      source.approvalId,
    );
    assert.equal(snapshot(), before);
    db.query(
      "UPDATE host_check_carry_overs SET at = ? WHERE proposal_id = ? RETURNING proposal_id",
    ).get("fixture-time", carried.id);
    assert.notEqual(snapshot(), before);
  } finally {
    db.close();
  }
});

for (const failure of ["audit event", "carry-over row"]) {
  test(`carry-over rolls back when the ${failure} cannot be inserted`, () => {
    const { id, replacement, withoutCarryOver } = approveCarryOverSource();
    store.lapseHostCheck(id, "approval-inputs-changed", {
      ...replacement,
      checks: [withoutCarryOver],
    });
    const [pending] = store.activeHostCheckGates();
    assert.equal(pending?.status, "pending");
    const db = new Database(filename);
    try {
      db.exec(
        failure === "audit event"
          ? `CREATE TRIGGER fail_carry_audit BEFORE INSERT ON events
        WHEN NEW.kind = 'host-check.carried-over' BEGIN SELECT RAISE(ABORT, 'fixture'); END;`
          : `CREATE TRIGGER fail_carry_row BEFORE INSERT ON host_check_carry_overs
        BEGIN SELECT RAISE(ABORT, 'fixture'); END;`,
      );
      assert.throws(
        () =>
          store.lapseHostCheck(
            pending.id,
            "approval-inputs-changed",
            replacement,
          ),
        { code: "write-failed" },
      );
      assert.equal(store.getProposal(pending.id)?.status, "pending");
      assert.equal(store.hasApprovedHostCheck(), false);
      assert.deepEqual(
        db.query("SELECT * FROM host_check_carry_overs").all(),
        [],
      );
      assert.deepEqual(
        db
          .query("SELECT * FROM events WHERE kind = 'host-check.carried-over'")
          .all(),
        [],
      );
      assert.deepEqual(
        db
          .query("SELECT proposal_id FROM approvals WHERE gate='host-check'")
          .all(),
        [{ proposal_id: id }],
      );
    } finally {
      db.close();
    }
  });
}

test("rejects fabricated, non-Reviewer, non-approval, queued and finished executions", () => {
  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  const proposal = store.proposeGoal(goal, operator);
  const concierge = store.createExecution({
    actor: "Concierge",
    mode: "approval",
    requestedBy: host,
  });
  store.startExecution(concierge.id);
  const review = store.createExecution({
    actor: "Reviewer",
    mode: "review",
    requestedBy: host,
  });
  store.startExecution(review.id);
  const queued = store.createExecution({
    actor: "Reviewer",
    mode: "approval",
    requestedBy: host,
  });
  const finished = startReviewer();
  store.finishExecution(finished.executionId, "succeeded");

  for (const id of [
    "fabricated",
    concierge.id,
    review.id,
    queued.id,
    finished.executionId,
  ]) {
    assert.throws(
      () => approve(proposal, reviewerAnswer(id)),
      new OrchestratorStoreError("approval-forbidden"),
      id,
    );
  }
  assert.throws(
    () =>
      store.decide(proposal.id, {
        digest: proposal.digest,
        decision: "reject",
        answerer: finished,
      }),
    new OrchestratorStoreError("approval-forbidden"),
  );
  assert.equal(store.getProposal(proposal.id)?.status, "pending");
  assert.equal(
    store.listEvents({ subjectId: proposal.id, limit: 10 }).length,
    1,
  );
});

test("requires a host origin for Reviewer approval executions", () => {
  const planner: Origin = { kind: "actor", actor: "Planner" };
  for (const [actor, requestedBy] of [
    ["Reviewer", planner],
    ["Reviewer", operator],
    ["Planner", planner],
  ] as const) {
    assert.throws(
      () => store.createExecution({ actor, mode: "approval", requestedBy }),
      new OrchestratorStoreError("approval-forbidden"),
    );
  }
  assert.deepEqual(store.listEvents({ limit: 10 }), []);

  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  const proposal = store.proposeGoal(goal, operator);
  const agent = startReviewer();
  const db = new Database(filename);
  try {
    // Simulate an operator-origin approval execution persisted before the guard.
    db.exec(`UPDATE executions SET requested_by_json = '{"kind":"operator"}'`);
  } finally {
    db.close();
  }
  assert.throws(
    () => approve(proposal, agent),
    new OrchestratorStoreError("approval-forbidden"),
  );
  assert.equal(store.getProposal(proposal.id)?.status, "pending");
});

test("requires the Reviewer execution's goal to match a task proposal", () => {
  const id = goalId();
  const unrelatedGoal = goalId();
  const unrelated = store.proposeTask(
    { ...task, goalId: unrelatedGoal },
    operator,
  );
  if (unrelated.status !== "registered")
    throw new Error("Expected registration");
  const related = store.proposeTask({ ...task, goalId: id }, operator);
  if (related.status !== "registered") throw new Error("Expected registration");
  store.setProjectDefaults({ "task-registration": "agent" }, operator);
  const proposal = store.proposeTask({ ...task, goalId: id }, operator);
  for (const agent of [
    startReviewer(),
    startReviewer({ goalId: unrelatedGoal }),
    startReviewer({ taskId: unrelated.taskId }),
  ]) {
    assert.throws(
      () => approve(proposal, agent),
      new OrchestratorStoreError("approval-forbidden"),
    );
  }
  const agent = startReviewer({ taskId: related.taskId });
  assert.ok(approve(proposal, agent).taskId);
});

test("holds goal loosening until human approval, even with an agent registration default", () => {
  const agent = startReviewer();
  const content = {
    ...goal,
    policies: { integration: "agent", "goal-registration": "agent" },
  };
  const proposal = store.proposeGoal(content, operator);
  assert.partialDeepStrictEqual(proposal, {
    policy: "human",
    source: "default",
    loosening: ["goal-registration", "integration"],
  });
  assert.throws(
    () => approve(proposal, agent),
    new OrchestratorStoreError("approval-forbidden"),
  );
  const registered = approve(proposal);
  assert.deepEqual(
    store.effectivePolicy("integration", { goalId: registered.goalId! }),
    { policy: "agent", source: "goal" },
  );
  assert.deepEqual(store.effectivePolicy("integration"), {
    policy: "human",
    source: "default",
  });

  store.setProjectDefaults({ "goal-registration": "agent" }, operator);
  const crossGate = store.proposeGoal(
    { ...goal, policies: { integration: "agent" } },
    operator,
  );
  assert.deepEqual(crossGate.loosening, ["integration"]);
  assert.throws(
    () => approve(crossGate, agent),
    new OrchestratorStoreError("approval-forbidden"),
  );
  assert.ok(approve(crossGate).goalId);
});

test("auto-registers in scope and accepts only existing dependencies from the same goal", () => {
  const id = goalId();
  const first = store.proposeTask({ ...task, goalId: id }, operator);
  if (first.status !== "registered")
    throw new Error("Expected automatic registration");
  const second = store.proposeTask(
    { ...task, goalId: id, dependsOn: [first.taskId] },
    operator,
  );
  assert.equal(second.status, "registered");
  assert.equal(store.getProposal(first.id)?.status, "registered");
  assert.partialDeepStrictEqual(store.listTasks(id)[0], {
    id: first.taskId,
    status: "registered",
    attempts: 0,
    digest: first.digest,
  });
  assert.equal(
    store.listEvents({ subjectId: first.taskId, limit: 1 })[0]?.kind,
    "task.auto-registered",
  );
  const unrelated = store.proposeTask(
    { ...task, goalId: goalId(), dependsOn: [first.taskId] },
    operator,
  );
  assert.partialDeepStrictEqual(unrelated, {
    status: "pending",
    reasons: ["dependsOn"],
  });
  assert.throws(
    () => approve(unrelated),
    new OrchestratorStoreError("task-constraints"),
  );
  assert.equal(store.getProposal(unrelated.id)?.status, "pending");
});

test("host proposal writes reject Researcher regardless of drafting actor", () => {
  const id = goalId();
  for (const actor of ["Planner", "Concierge"] as const) {
    const origin = { kind: "actor", actor, executionId: "draft" } as const;
    assert.throws(
      () =>
        store.proposeGoal(
          { ...goal, scope: { ...goal.scope, actors: ["Researcher"] } },
          origin,
        ),
      { code: "actor-unavailable" },
    );
    assert.throws(
      () =>
        store.proposeTask(
          { ...task, goalId: id, actor: "Researcher", paths: [] },
          origin,
        ),
      { code: "actor-unavailable" },
    );
  }
  assert.deepEqual(store.listProposals({ status: "pending" }), []);
  assert.deepEqual(store.listTasks(id), []);
});

test("approval rejects pending Researcher proposals from before the upgrade", () => {
  const id = goalId();
  const concierge = { kind: "actor", actor: "Concierge" } as const;
  for (const [row, content] of [
    [
      store.proposeGoal(goal, concierge),
      validateGoalContent({
        ...goal,
        scope: { ...goal.scope, actors: ["Researcher"] },
      }),
    ],
    [
      store.proposeTask({ ...task, goalId: id }, concierge),
      validateTaskContent({
        ...task,
        goalId: id,
        actor: "Researcher",
        paths: [],
      }),
    ],
  ] as const) {
    const digest = contentDigest(content);
    const db = new Database(filename);
    try {
      db.query(
        "UPDATE proposals SET content_json = ?, digest = ? WHERE id = ?",
      ).get(JSON.stringify(content), digest, row.id);
    } finally {
      db.close();
    }
    assert.throws(() => approve({ id: row.id, digest }), {
      code: "actor-unavailable",
    });
    assert.equal(store.getProposal(row.id)?.status, "pending");
    store.decide(row.id, { digest, decision: "reject", answerer: human });
    assert.equal(store.getProposal(row.id)?.status, "rejected");
  }
  assert.equal(store.listGoals().length, 1);
  assert.deepEqual(store.listTasks(id), []);
});

test("registers explicit scope exceptions and policy changes, while rechecking hard limits", () => {
  const id = goalId({ ...goal, scope: { ...goal.scope, maxTasks: 1 } });
  const agent = startReviewer({ goalId: id });
  const outOfScope = store.proposeTask(
    {
      ...task,
      goalId: id,
      paths: ["outside/file.ts"],
      profile: "db",
    },
    operator,
  );
  assert.partialDeepStrictEqual(outOfScope, {
    status: "pending",
    reasons: ["paths", "profile"],
    gate: "task-registration",
    policy: "human",
  });
  const loosened = store.proposeTask(
    { ...task, goalId: id, policies: { integration: "agent" } },
    operator,
  );
  assert.partialDeepStrictEqual(loosened, {
    status: "pending",
    reasons: ["policy-loosening"],
    loosening: ["integration"],
  });
  assert.throws(
    () => approve(loosened, agent),
    new OrchestratorStoreError("approval-forbidden"),
  );
  const otherBudget = store.proposeTask(
    { ...task, goalId: goalId(), budgets: { ...budgets, maxTokens: 501 } },
    operator,
  );
  assert.partialDeepStrictEqual(otherBudget, { status: "registered" });
  assert.ok(approve(outOfScope).taskId);
  assert.throws(
    () => approve(loosened),
    new OrchestratorStoreError("task-constraints"),
  );

  const overCount = store.proposeTask({ ...task, goalId: id }, operator);
  assert.partialDeepStrictEqual(overCount, {
    status: "pending",
    reasons: ["maxTasks"],
  });
  assert.throws(
    () => approve(overCount),
    new OrchestratorStoreError("task-constraints"),
  );
  const otherGoalId = goalId();
  const other = store.proposeTask(
    { ...task, goalId: otherGoalId, policies: { integration: "agent" } },
    operator,
  );
  const { taskId } = approve(other);
  assert.deepEqual(store.effectivePolicy("integration", { taskId: taskId! }), {
    policy: "agent",
    source: "task",
  });
  assert.throws(
    () => store.effectivePolicy("integration", { goalId: id, taskId: taskId! }),
    new OrchestratorStoreError("context-mismatch"),
  );
});

test("only humans can answer Task registrations outside the Goal scope", () => {
  const id = goalId({ ...goal, scope: { ...goal.scope, maxTasks: 4 } });
  store.setRules(
    [
      {
        id: "small",
        name: "Small Tasks",
        gate: "task-registration",
        action: "agent",
        enabled: true,
        order: 0,
        conditions: { maxTokens: 1000 },
      },
    ],
    "cli",
  );
  const planner = store.createExecution({
    actor: "Planner",
    mode: "plan",
    requestedBy: host,
    goalId: id,
  });
  const origin = {
    kind: "actor",
    actor: "Planner",
    executionId: planner.id,
  } as const;
  for (const [reason, override] of [
    ["paths", { paths: [".github/workflows/"] }],
    ["profile", { profile: "db" }],

    ["maxExecutionMs", { budgets: { ...budgets, maxExecutionMs: 1001 } }],
  ] as const) {
    const pending = store.proposeTask(
      { ...task, goalId: id, ...override },
      origin,
    );
    const setting = {
      policy: "human",
      source: "invariant",
      invariant: "scope-exception",
    };
    assert.partialDeepStrictEqual(pending, {
      status: "pending",
      reasons: [reason],
      ...setting,
    });
    assert.partialDeepStrictEqual(store.getProposalDetails(pending.id), {
      ...setting,
      humanAnswerRequired: true,
    });
    assert.deepEqual(store.pendingRegistrationApprovals(0, 10).ids, []);
    assert.throws(
      () => startReviewer({ goalId: id, approvalProposalId: pending.id }),
      { code: "approval-forbidden" },
    );
    const agent = startReviewer({ goalId: id });
    assert.throws(() => approve(pending, agent), {
      code: "approval-forbidden",
    });
    if (reason === "maxExecutionMs") {
      assert.throws(() => approve(pending), { code: "task-constraints" });
    } else {
      assert.ok(approve(pending).taskId);
      assert.partialDeepStrictEqual(
        store.getProposalDetails(pending.id),
        setting,
      );
    }
  }
});

test("rechecks scope at decision time for an already running Reviewer", () => {
  const id = goalId({ ...goal, scope: { ...goal.scope, maxTasks: 1 } });
  store.setProjectDefaults({ "task-registration": "agent" }, operator);
  const pending = store.proposeTask({ ...task, goalId: id }, operator);
  const agent = startReviewer({ goalId: id, approvalProposalId: pending.id });
  const other = store.proposeTask(
    { ...task, goalId: id, title: "First Task" },
    operator,
  );
  assert.ok(approve(other).taskId);
  assert.deepEqual(store.pendingRegistrationApprovals(0, 10).ids, []);
  assert.partialDeepStrictEqual(store.getProposalDetails(pending.id), {
    policy: "human",
    source: "invariant",
    invariant: "scope-exception",
  });
  assert.throws(() => approve(pending, agent), { code: "approval-forbidden" });
});

test("keeps events append-only, including replacement", () => {
  store.proposeGoal(goal, operator);
  const db = new Database(filename);
  try {
    assert.throws(
      () => db.exec("UPDATE events SET kind = 'edited'"),
      /append-only/,
    );
    assert.throws(() => db.exec("DELETE FROM events"), /append-only/);
    assert.throws(
      () => db.exec("INSERT OR REPLACE INTO events SELECT * FROM events"),
      /append-only/,
    );
    assert.throws(
      () =>
        db.exec(`INSERT OR REPLACE INTO events(rowid,id,at,kind,subject_kind,subject_id,session_id,execution_id,data)
      SELECT rowid, 'replacement', at, kind, subject_kind, subject_id, session_id, execution_id, data FROM events`),
      /append-only/,
    );
  } finally {
    db.close();
  }
  assert.equal(store.listEvents({ limit: 10 }).length, 1);
});

test("rolls back an approval and its preceding event when registration evidence cannot be written", () => {
  const proposal = store.proposeGoal(goal, operator);
  const db = new Database(filename);
  try {
    db.exec(`CREATE TRIGGER test_event_failure BEFORE INSERT ON events
      WHEN NEW.kind = 'goal.registered' BEGIN SELECT RAISE(IGNORE); END`);
    assert.throws(
      () => approve(proposal),
      new OrchestratorStoreError("write-failed"),
    );
    assert.equal(store.getProposal(proposal.id)?.status, "pending");
    assert.deepEqual(store.listGoals(), []);
    assert.deepEqual(
      store.listEvents({ limit: 10 }).map((event) => event.kind),
      ["goal.proposed"],
    );
    assert.deepEqual(
      db.query("SELECT count(*) AS count FROM approvals").get(),
      {
        count: 0,
      },
    );
  } finally {
    db.close();
  }
});

test("Goal approval uses the proposal snapshot and only requires a fresh base for unpinned drafts", async () => {
  const designed = "a".repeat(40);
  const moved = "b".repeat(40);
  let current: string | undefined;
  store.close();
  store = OrchestratorStore.open(filename, async () => {
    if (!current) throw new Error("Local main unavailable");
    return current;
  });
  const { id: sessionId } = store.startSession("Concierge", "runtime-1");
  const origin = { kind: "actor", actor: "Concierge", sessionId } as const;
  store.recordSessionSnapshot(sessionId, moved);
  const pinned = store.proposeGoal(goal, origin, designed);
  const unpinned = store.proposeGoal(goal, origin, null);
  const approve = ({ id, digest }: { id: string; digest: string }) =>
    store.decideAsync(id, { digest, decision: "approve", answerer: human });
  const registered = (id: string) =>
    store
      .listEvents({ subjectId: id, limit: 10 })
      .find(({ kind }) => kind === "goal.registered")?.data;

  const { goalId: pinnedId } = await approve(pinned);
  assert.ok(pinnedId);
  assert.equal(store.getGoal(pinnedId)?.planningCommit, designed);
  assert.deepEqual(registered(pinnedId), {
    proposalId: pinned.id,
    autoMerge: "off",
    planningCommit: designed,
    conciergeCommit: designed,
  });

  await assert.rejects(
    approve(unpinned),
    new OrchestratorStoreError("local-main-unavailable"),
  );
  assert.equal(store.getProposal(unpinned.id)?.status, "pending");
  current = moved;
  const { goalId: unpinnedId } = await approve(unpinned);
  assert.ok(unpinnedId);
  assert.equal(store.getGoal(unpinnedId)?.planningCommit, moved);
  assert.deepEqual(registered(unpinnedId), {
    proposalId: unpinned.id,
    autoMerge: "off",
    planningCommit: moved,
    baseAtApproval: moved,
  });
});

test("snapshot recording refuses an inactive session without writing an event", () => {
  const session = store.startSession("Concierge", "runtime-1");
  const original = "a".repeat(40);
  store.recordSessionSnapshot(session.id, original);
  store.endSession(session.id);
  assert.throws(
    () => store.recordSessionSnapshot(session.id, "b".repeat(40)),
    new OrchestratorStoreError("session-inactive"),
  );
  assert.equal(store.sessionSnapshotCommit(session.id), original);
  assert.deepEqual(
    store
      .listEvents({ subjectId: session.id, limit: 10 })
      .filter(({ kind }) => kind === "session.snapshot")
      .map(({ data }) => data),
    [{ snapshotCommit: original, source: "local-main" }],
  );
});

test("base tree removals require an active Concierge session", () => {
  const concierge = store.startSession("Concierge", "runtime-1").id;
  const planner = store.startSession("Planner", "runtime-2").id;
  const data = {
    reason: "over-cap",
    commit: "a".repeat(40),
    bytes: 0,
  } as const;
  const event = {
    kind: "base-tree-removed",
    ...data,
    path: "/private/path",
  } as const;
  store.recordSessionBaseEvent(concierge, event);
  store.endSession(concierge);
  for (const id of [concierge, planner, "missing"])
    assert.throws(
      () => store.recordSessionBaseEvent(id, event),
      new OrchestratorStoreError("session-inactive"),
    );
  assert.deepEqual(
    store
      .listEvents({ limit: 10 })
      .filter(({ kind }) => kind === "session.base-tree-removed")
      .map(({ subjectId, sessionId, data }) => ({
        subjectId,
        sessionId,
        data,
      })),
    [{ subjectId: concierge, sessionId: concierge, data }],
  );
});

test("base tree removal events validate reason and field pairing before writing", () => {
  const { id } = store.startSession("Concierge", "runtime-1");
  const commit = "a".repeat(40);
  const entry = randomUUID();
  const invalid = [
    { reason: "unknown", commit, bytes: 1 },
    { reason: "retired", commit: "/private/path", bytes: 1 },
    { reason: "retired", commit },
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "1"].map((bytes) => ({
      reason: "over-cap",
      commit,
      bytes,
    })),
    { reason: "over-cap", commit, bytes: 1, entry },
    { reason: "previous-run", entry: "/private/path" },
    { reason: "previous-run", entry: [entry] },
    { reason: "previous-run", entry, commit },
    { reason: "previous-run", entry, bytes: 0 },
  ];
  type BaseEvent = Parameters<OrchestratorStore["recordSessionBaseEvent"]>[1];
  for (const data of invalid)
    assert.throws(
      () =>
        store.recordSessionBaseEvent(id, {
          kind: "base-tree-removed",
          ...data,
        } as BaseEvent),
      ContractError,
    );
  assert.ok(
    store
      .listEvents({ subjectId: id, limit: 100 })
      .every(({ kind }) => kind !== "session.base-tree-removed"),
  );
});

test("Concierge uses separate signal and drain checks and journals signal phases", () => {
  const session = store.startSession("Concierge", "signal-invocation", true);
  const hostRun = store.createExecution({
    actor: "Reviewer",
    mode: "approval",
    requestedBy: host,
  });
  store.startExecution(hostRun.id);
  assert.equal(store.hasRunningExecution(), true);
  assert.equal(store.hasRunningConciergeExecution(session.id), false);

  const turnRun = store.createExecution({
    actor: "Planner",
    mode: "plan",
    requestedBy: { kind: "actor", actor: "Concierge", sessionId: session.id },
  });
  store.startExecution(turnRun.id);
  assert.equal(store.hasRunningConciergeExecution(session.id), true);
  store.finishExecution(hostRun.id, "succeeded");
  store.finishExecution(turnRun.id, "succeeded");
  assert.equal(store.hasRunningExecution(), false);

  assert.throws(
    () => store.recordConciergeSignal(session.id, "1".repeat(32)),
    ContractError,
  );
  const signalId = "abcdefghijklmnop".repeat(2);
  store.recordConciergeSignal(session.id, signalId);
  store.recordConciergeSignal(session.id, signalId, "submitted");
  store.recordConciergeSignal(session.id, "a".repeat(32));
  store.recordConciergeSignal(
    session.id,
    "a".repeat(32),
    "aborted",
    "echo-unverified",
  );
  assert.throws(
    () => store.recordConciergeSignalBlocked(session.id, "unknown" as never),
    ContractError,
  );
  // Task-failure wait reasons belong only to task-failure signals.
  assert.throws(
    () => store.recordConciergeSignalBlocked(session.id, "operator-active"),
    ContractError,
  );
  assert.throws(
    () =>
      store.recordConciergeSignalBlocked(
        session.id,
        "dialog-visible",
        undefined,
        "unknown" as never,
      ),
    ContractError,
  );
  assert.throws(
    () =>
      store.recordConciergeSignalBlocked(
        session.id,
        "screen-untrusted",
        "unknown" as never,
      ),
    ContractError,
  );
  assert.throws(
    () =>
      store.recordConciergeSignalBlocked(
        session.id,
        "dialog-visible",
        "unsupported-control",
      ),
    ContractError,
  );
  assert.throws(
    () =>
      store.recordConciergeSignal(
        session.id,
        signalId,
        "aborted",
        "unknown" as never,
      ),
    ContractError,
  );
  assert.throws(
    () =>
      store.recordConciergeSignal(
        session.id,
        signalId,
        "aborted",
        "screen-untrusted",
        "unknown" as never,
      ),
    ContractError,
  );
  store.recordConciergeSignalBlocked(session.id, "dialog-visible");
  store.recordConciergeSignalBlocked(
    session.id,
    "screen-untrusted",
    "unsupported-control",
  );
  store.recordConciergeSignalBlocked(
    session.id,
    "concierge-executing",
    undefined,
    "task-failure",
  );
  store.recordConciergeSignal(
    session.id,
    signalId,
    "aborted",
    "screen-untrusted",
    "unsupported-control",
  );
  const phases = store
    .listEvents({ subjectId: session.id, limit: 100 })
    .filter(({ kind }) => kind.startsWith("concierge."));
  assert.deepEqual(phases.map(({ kind }) => kind).sort(), [
    "concierge.host-signal",
    "concierge.host-signal",
    "concierge.signal-aborted",
    "concierge.signal-aborted",
    "concierge.signal-blocked",
    "concierge.signal-blocked",
    "concierge.signal-blocked",
    "concierge.signal-submitted",
  ]);
  assert.deepEqual(
    phases
      .filter(({ kind }) => kind === "concierge.signal-aborted")
      .map(({ data }) => data)
      .reverse(),
    [
      {
        signalId: "a".repeat(32),
        reason: "recycle",
        abortReason: "echo-unverified",
      },
      {
        signalId,
        reason: "recycle",
        abortReason: "screen-untrusted",
        screenReason: "unsupported-control",
      },
    ],
  );
  assert.deepEqual(
    phases
      .filter(({ kind }) => kind === "concierge.signal-blocked")
      .map(({ data }) => data)
      .reverse(),
    [
      { reason: "recycle", blockReason: "dialog-visible" },
      {
        reason: "recycle",
        blockReason: "screen-untrusted",
        screenReason: "unsupported-control",
      },
      { reason: "task-failure", blockReason: "concierge-executing" },
    ],
  );
  store.endSession(session.id);
});

test("enforces execution and session transitions and keeps results out of events", () => {
  const session = store.startSession("Concierge", "runtime-1");
  const execution = store.createExecution({
    actor: "Planner",
    mode: "plan",
    requestedBy: { kind: "actor", actor: "Concierge", sessionId: session.id },
  });
  assert.partialDeepStrictEqual(store.getExecution(execution.id), {
    status: "queued",
    startedAt: null,
    finishedAt: null,
  });
  assert.throws(
    () => store.finishExecution(execution.id, "succeeded"),
    new OrchestratorStoreError("invalid-transition"),
  );
  store.startExecution(execution.id);
  assert.throws(
    () => store.startExecution(execution.id),
    new OrchestratorStoreError("invalid-transition"),
  );
  assert.throws(
    () => store.finishExecution(execution.id, "succeeded", "é".repeat(131_072)),
    ContractError,
  );
  assert.equal(store.getExecution(execution.id)?.status, "running");
  store.finishExecution(execution.id, "succeeded", {
    output: ["private result"],
  });
  const finished = store.getExecution(execution.id);
  assert.partialDeepStrictEqual(finished, {
    status: "succeeded",
    result: { output: ["private result"] },
  });
  assert.ok(finished);
  assert.equal(
    Object.isFrozen((finished.result as { output: string[] }).output),
    true,
  );
  assert.throws(
    () => store.finishExecution(execution.id, "failed"),
    new OrchestratorStoreError("invalid-transition"),
  );
  const queued = store.createExecution({
    actor: "Reviewer",
    mode: "approval",
    requestedBy: host,
  });
  store.finishExecution(queued.id, "cancelled");
  assert.partialDeepStrictEqual(store.getExecution(queued.id), {
    status: "cancelled",
    startedAt: null,
  });
  store.endSession(session.id);
  assert.throws(
    () => store.endSession(session.id),
    new OrchestratorStoreError("invalid-transition"),
  );
  const events = store.listEvents({ subjectId: execution.id, limit: 10 });
  assert.deepEqual(
    events.map(({ kind, executionId, sessionId }) => [
      kind,
      executionId,
      sessionId,
    ]),
    ["execution.finished", "execution.started", "execution.queued"].map(
      (kind) => [kind, execution.id, session.id],
    ),
  );
  assert.doesNotMatch(JSON.stringify(events), /private result/);
  assert.deepEqual(
    store
      .listEvents({ subjectId: session.id, limit: 2 })
      .map((event) => event.kind),
    ["session.ended", "session.started"],
  );
});

test("Goal and rule settings apply to Task registrations and preserve the recorded deciding rule", () => {
  const id = goalId();
  const planner = { kind: "actor", actor: "Planner" } as const;
  const rule = {
    id: "small-source",
    name: "Small source change",
    gate: "task-registration",
    action: "agent",
    enabled: true,
    order: 0,
    conditions: {
      pathsWithin: ["src/**"],
      maxTokens: 500,
      categories: ["bugfix"],
    },
  };
  store.setRules([rule], "cli");
  const unmatched = store.proposeTask(
    { ...task, goalId: id, category: "docs" },
    planner,
  );
  assert.partialDeepStrictEqual(unmatched, {
    status: "pending",
    policy: "human",
    source: "default",
  });
  const pending = store.proposeTask(
    {
      ...task,
      goalId: id,
      category: "bugfix",
      policies: { "task-registration": "human" },
    },
    planner,
  );
  assert.partialDeepStrictEqual(pending, {
    status: "pending",
    policy: "agent",
    source: "rule",
    ruleId: rule.id,
  });
  store.setGoalPolicy(id, "task-registration", "human", "operator-ui");
  const agent = startReviewer({ goalId: id });
  assert.throws(() => approve(pending, agent), { code: "approval-forbidden" });
  assert.partialDeepStrictEqual(store.getProposalDetails(pending.id), {
    source: "operator-goal",
    policy: "human",
  });
  store.setGoalPolicy(id, "task-registration", "inherit", "operator-ui");
  assert.throws(() => approve(pending, agent), { code: "approval-forbidden" });
  const other = store.proposeTask(
    { ...task, goalId: id, category: "bugfix" },
    planner,
  );
  const bound = startReviewer({ goalId: id, approvalProposalId: other.id });
  assert.throws(() => approve(pending, bound), { code: "approval-forbidden" });
  const { taskId } = store.decide(pending.id, {
    digest: pending.digest,
    decision: "approve",
    answerer: startReviewer({ goalId: id, approvalProposalId: pending.id }),
    reasons: ["Meets the pinned scope."],
  });
  const setting = {
    policy: "agent",
    source: "rule",
    ruleId: rule.id,
    ruleName: rule.name,
  };
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: pending.id, limit: 1 })[0]?.data,
    {
      ...setting,
      answererKind: "agent",
    },
  );
  assert.equal(store.policySettings().rules[0]?.hitsLast7Days, 1);
  store.setRules([{ ...rule, name: "Renamed", enabled: false }], "operator-ui");
  assert.partialDeepStrictEqual(store.getProposalDetails(pending.id), setting);
  assert.partialDeepStrictEqual(store.decisionHistory(1)[0], {
    goalId: id,
    taskId,
    setting,
    result: "approve",
    reasons: ["Meets the pinned scope."],
  });
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: "project", limit: 1 })[0],
    {
      kind: "project.rule-set",
      data: {
        origin: "operator-ui",
        before: rule,
        after: { name: "Renamed", enabled: false },
      },
    },
  );
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: id, limit: 1 })[0],
    {
      kind: "goal.policy-set",
      data: { origin: "operator-ui", before: "human", after: "inherit" },
    },
  );
});

test("model loosening needs human approval even when the Goal delegates Task registration", () => {
  const id = goalId();
  store.setGoalPolicy(id, "task-registration", "agent", "operator-ui");
  const pending = store.proposeTask(
    { ...task, goalId: id, policies: { integration: "agent" } },
    operator,
  );
  assert.partialDeepStrictEqual(store.getProposalDetails(pending.id), {
    source: "operator-goal",
    humanApprovalRequired: true,
    loosening: ["integration"],
  });
  assert.throws(() => approve(pending, startReviewer({ goalId: id })), {
    code: "approval-forbidden",
  });
  assert.ok(approve(pending).taskId);
  assert.partialDeepStrictEqual(store.getProposalDetails(pending.id), {
    policy: "human",
    source: "invariant",
    invariant: "policy-loosening",
  });
});

test("an explicit project default supersedes legacy model delegation after a Goal registers", () => {
  const id = goalId({ ...goal, policies: { integration: "agent" } });
  assert.deepEqual(store.effectivePolicy("integration", { goalId: id }), {
    policy: "agent",
    source: "goal",
  });
  store.setProjectDefaults({ integration: "human" }, operator, "operator-ui");
  assert.deepEqual(store.effectivePolicy("integration", { goalId: id }), {
    policy: "human",
    source: "default",
  });
  assert.partialDeepStrictEqual(
    store.listEvents({ subjectId: "project", limit: 1 })[0]?.data,
    {
      origin: "operator-ui",
      before: { integration: "human" },
      after: { integration: "human" },
      beforeExplicit: [],
      afterExplicit: ["integration"],
    },
  );
});

test("schema 6 migration preserves legacy Goal policies over project defaults", () => {
  const defaults = {
    integration: "agent",
    "task-registration": "agent",
  } as const;
  const policies = {
    integration: "human",
    "task-registration": "human",
  } as const;
  const gates = ["integration", "task-registration"] as const;
  const legacy = { policy: "human", source: "goal" };
  store.setProjectDefaults(defaults, operator);
  const id = goalId({ ...goal, policies });
  for (const gate of gates)
    assert.deepEqual(resolvePolicy(gate, { defaults, goal: policies }), legacy);

  // Recreate the version 5 schema with its persisted defaults and audit event.
  store.close();
  const db = new Database(filename);
  try {
    db.exec(`
      DROP TRIGGER goals_ref_required;
      DROP TRIGGER goals_ref_immutable;
      DROP TRIGGER tasks_ref_required;
      DROP TRIGGER tasks_ref_immutable;
      DROP INDEX goals_ref;
      DROP INDEX tasks_ref;
      ALTER TABLE goals DROP COLUMN ref;
      ALTER TABLE tasks DROP COLUMN ref;
      DROP TABLE delegation_rules;
      DROP TABLE goal_policy;
      DROP TABLE task_policy;
      DROP TABLE integration_policy_facts;
      DROP INDEX events_decisions_at;
      ALTER TABLE project_policy DROP COLUMN explicit_json;
      ALTER TABLE proposal_approval_runs RENAME TO integration_approval_runs;
      ALTER TABLE approvals DROP COLUMN policy_details_json;
      ALTER TABLE approvals DROP COLUMN reasons_json;
      DROP TABLE goal_publish_audit;
      DROP TABLE task_retry_notes; DROP TABLE goal_decompositions;
      PRAGMA user_version=5;
    `);
  } finally {
    db.close();
  }
  store = OrchestratorStore.open(filename, null);
  assert.deepEqual(store.policySettings().defaults, {
    "goal-registration": "human",
    ...defaults,
  });
  assert.deepEqual(store.policySettings().explicitDefaults, []);
  for (const gate of gates)
    assert.deepEqual(store.effectivePolicy(gate, { goalId: id }), legacy);

  store.setProjectDefaults({ integration: "agent" }, operator);
  assert.deepEqual(store.policySettings().explicitDefaults, ["integration"]);
  assert.deepEqual(store.effectivePolicy("integration", { goalId: id }), {
    policy: "agent",
    source: "default",
  });
  assert.deepEqual(
    store.effectivePolicy("task-registration", { goalId: id }),
    legacy,
  );
});

test("Workplace output language is audited and clearing restores the file setting", () => {
  assert.equal(store.outputLanguage(), undefined);
  const config = { language: "en", source: "approved" } as const;
  store.configureOutputLanguage(config);
  assert.deepEqual(store.outputLanguageSettings(), {
    workplace: null,
    config,
    effective: "en",
  });
  const revision = store.activityRevision();
  assert.throws(
    () => store.setOutputLanguage("fr" as "en", "operator-ui"),
    ContractError,
  );
  assert.throws(
    () => store.setOutputLanguage("ja", "cli" as "operator-ui"),
    ContractError,
  );
  assert.equal(store.activityRevision(), revision);
  store.setOutputLanguage("ja", "operator-ui");
  assert.notEqual(store.activityRevision(), revision);
  assert.equal(store.outputLanguage(), "ja");
  store.setOutputLanguage("ja", "operator-ui");
  store.close();
  store = OrchestratorStore.open(filename, null);
  store.configureOutputLanguage(config);
  assert.equal(store.outputLanguage(), "ja");
  store.setOutputLanguage(null, "operator-ui");
  assert.deepEqual(store.outputLanguageSettings(), {
    workplace: null,
    config,
    effective: "en",
  });
  assert.deepEqual(
    store
      .listEvents({ subjectId: "project", limit: 20 })
      .filter(({ kind }) => kind === "project.output-language-set")
      .map(({ data }) => data),
    [
      { before: "ja", language: null, origin: "operator-ui" },
      { before: "ja", language: "ja", origin: "operator-ui" },
      { before: null, language: "ja", origin: "operator-ui" },
    ],
  );
  store.configureOutputLanguage(undefined);
  assert.equal(store.outputLanguage(), undefined);
  const analysis = join(realpathSync(dirname(filename)), "analysis");
  exportOrchestrator(filename, analysis);
  const eventsDir = join(analysis, "orchestrator", "events");
  const exported = readdirSync(eventsDir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) =>
      readFileSync(join(eventsDir, name), "utf8").trimEnd().split("\n"),
    )
    .map((line) => JSON.parse(line))
    .filter(({ kind }) => kind === "project.output-language-set")
    .map(({ before, language, origin }) => ({ before, language, origin }));
  assert.deepEqual(exported, [
    { before: null, language: "ja", origin: "operator-ui" },
    { before: "ja", language: "ja", origin: "operator-ui" },
    { before: "ja", language: null, origin: "operator-ui" },
  ]);
});

test("a host check blocks Project instruction writes", () => {
  const original = store.setProjectInstructions("original", "operator-ui", 0);
  const { id } = approveCarryOverSource();
  store.beginHostCheck(id, 0, null);
  assert.throws(() => store.setProjectInstructions("", "operator-ui", 1), {
    code: "host-check-blocked",
  });
  assert.deepEqual(store.getProjectInstructions(), original);
  assert.equal(
    store
      .listEvents({ limit: 100 })
      .filter(({ kind }) => kind === "project.instructions-set").length,
    1,
  );
});

test("project instructions append audited versions and reject stale, invalid and nonhuman edits", () => {
  assert.equal(store.getProjectInstructions(), null);
  for (const text of [null, 1, "\ud800", "x\0", "x\r\ny", "x\x1b", "x\x85"]) {
    assert.throws(() => store.setProjectInstructions(text, "cli", 0), {
      code: "instruction-layer-invalid",
    });
  }
  assert.throws(
    () =>
      store.setProjectInstructions(
        "é".repeat(INSTRUCTION_LAYER_MAX_BYTES / 2) + "x",
        "cli",
        0,
      ),
    { code: "instruction-layer-too-large" },
  );
  assert.throws(
    () => store.setProjectInstructions("agent text", "Concierge" as "cli", 0),
    ContractError,
  );
  assert.throws(
    () => store.setProjectInstructions("text", "cli", -1),
    ContractError,
  );
  assert.equal(store.getProjectInstructions(), null);
  const text = "方針\n\tLiteral <b>text</b>";
  const first = store.setProjectInstructions(text, "cli", 0);
  assert.partialDeepStrictEqual(first, {
    text,
    version: 1,
    bytes: Buffer.byteLength(text),
    sha256: createHash("sha256").update(text).digest("hex"),
    origin: "cli",
  });
  assert.equal(new Date(first.createdAt).toISOString(), first.createdAt);
  assert.throws(() => store.setProjectInstructions("stale", "operator-ui", 0), {
    code: "project-instructions-stale",
  });
  assert.deepEqual(store.getProjectInstructions(), first);
  const cleared = store.setProjectInstructions("", "operator-ui", 1);
  assert.partialDeepStrictEqual(cleared, { version: 2, bytes: 0, text: "" });
  assert.deepEqual(store.getProjectInstructions(), cleared);
  const events = store
    .listEvents({ limit: 10 })
    .filter(({ kind }) => kind === "project.instructions-set");
  assert.deepEqual(
    events.map(({ data }) => data),
    [
      {
        version: 2,
        previousVersion: 1,
        bytes: 0,
        beforeSha256: first.sha256,
        sha256: cleared.sha256,
        origin: "operator-ui",
      },
      {
        version: 1,
        previousVersion: 0,
        bytes: first.bytes,
        beforeSha256: null,
        sha256: first.sha256,
        origin: "cli",
      },
    ],
  );
  const db = new Database(filename);
  try {
    for (const statement of [
      "UPDATE project_instruction_versions SET origin = 'cli' WHERE version = 2",
      "DELETE FROM project_instruction_versions WHERE version = 1",
      "INSERT OR REPLACE INTO project_instruction_versions SELECT * FROM project_instruction_versions WHERE version = 1",
      "INSERT INTO project_instruction_versions SELECT 4, text, bytes, sha256, created_at, origin FROM project_instruction_versions WHERE version = 1",
    ])
      assert.throws(() => db.exec(statement));
    assert.deepEqual(
      db
        .query(
          "SELECT version, text FROM project_instruction_versions ORDER BY version",
        )
        .all(),
      [
        { version: 1, text },
        { version: 2, text: "" },
      ],
    );
  } finally {
    db.close();
  }
});

test("a failed project instruction audit rolls back the version", () => {
  const db = new Database(filename);
  try {
    db.exec(`CREATE TRIGGER deny_project_instruction_audit BEFORE INSERT ON events
      WHEN NEW.kind = 'project.instructions-set' BEGIN SELECT RAISE(ABORT, 'audit failure'); END;`);
    assert.throws(
      () => store.setProjectInstructions("operator policy", "operator-ui", 0),
      { code: "write-failed" },
    );
    assert.equal(store.getProjectInstructions(), null);
  } finally {
    db.close();
  }
});

test("migrates version 17 state with no project instructions", () => {
  const defaults = store.policySettings();
  store.close();
  const legacy = new Database(filename);
  try {
    legacy.exec(
      "DROP TABLE project_instruction_versions; PRAGMA user_version=17;",
    );
  } finally {
    legacy.close();
  }
  store = OrchestratorStore.open(filename, null);
  assert.deepEqual(store.policySettings(), defaults);
  assert.equal(store.getProjectInstructions(), null);
  assert.equal(store.setProjectInstructions("New policy", "cli", 0).version, 1);
  const upgraded = new Database(filename);
  try {
    assert.deepEqual(upgraded.query("PRAGMA user_version").get(), {
      user_version: 28,
    });
    assert.throws(() =>
      upgraded.exec("DELETE FROM project_instruction_versions"),
    );
  } finally {
    upgraded.close();
  }
});

test("Research refusals keep no question digest for any code", () => {
  const { id } = store.refuseResearch(researchRequest, "screen-error");
  const call = store.researchCall(id);
  assert.equal(call?.question, null);
  assert.equal(call?.questionSha256, null);
});

test("Research failure of a never-launched call keeps no question", async () => {
  const id = requestResearch();
  await store.failResearch(id, "interrupted");
  const call = store.researchCall(id);
  assert.equal(call?.question, null);
  assert.equal(call?.questionSha256, null);
});

test("Research refuses a disallowed scrub without stopping store writes", async () => {
  const id = requestResearch();
  store.startResearch(id, "research-scrub");
  await assert.rejects(
    store.failResearch(id, "timeout", { scrubQuestion: true }),
    /invalid-transition/,
  );
  await store.failResearch(id, "timeout");
  assert.equal(store.researchCall(id)?.status, "failed");
  const pending = requestResearch({ callerExecutionId: "other-caller" });
  await assert.rejects(
    store.failResearch(pending, "research-limit", { scrubQuestion: true }),
    /invalid-transition/,
  );
  requestResearch({ callerExecutionId: "third-caller" });
});

const workflowTables = [
  "goal_workflows",
  "task_stages",
  "check_configs",
  "footprints",
  "collisions",
  "pacing_decisions",
  "check_runs",
];

function workflowTask(goal = goalId()) {
  const receipt = store.proposeTask({ ...task, goalId: goal }, operator);
  assert.equal(receipt.status, "registered");
  return { goal, taskId: receipt.taskId };
}

test("v25 upgrades additively to the fresh v26 schema and reopens without changes", () => {
  const { goal, taskId } = workflowTask();
  const schema =
    "SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name";
  const snapshot = (db: InstanceType<typeof Database>) =>
    ["goals", "tasks", "events"].map((table) =>
      db.query(`SELECT rowid, * FROM ${table} ORDER BY rowid`).all(),
    );
  store.close();
  const fresh = new Database(filename);
  let expectedSchema: unknown[];
  let existingRows: unknown[];
  try {
    expectedSchema = fresh.query(schema).all();
    existingRows = snapshot(fresh);
    for (const table of workflowTables) {
      assert.deepEqual(
        fresh
          .query("SELECT strict FROM pragma_table_list WHERE name = ?")
          .get(table),
        { strict: 1 },
      );
      fresh.exec(`DROP TABLE ${table}`);
    }
    fresh.exec("PRAGMA user_version=25");
  } finally {
    fresh.close();
  }

  for (let reopen = 0; reopen < 2; reopen++) {
    store = OrchestratorStore.open(filename, null);
    assert.equal(store.goalWorkflow(goal), "v1");
    assert.equal(
      store.workflowRead((db) => v2Task(db, taskId)),
      null,
    );
    assert.deepEqual(
      store.workflowRead((db) =>
        workflowTables.map((table) =>
          db.query(`SELECT COUNT(*) AS count FROM ${table}`).get(),
        ),
      ),
      workflowTables.map(() => ({ count: 0 })),
    );
    store.close();

    const upgraded = new Database(filename);
    try {
      assert.deepEqual(upgraded.query("PRAGMA user_version").get(), {
        user_version: 28,
      });
      assert.deepEqual(upgraded.query(schema).all(), expectedSchema);
      assert.deepEqual(snapshot(upgraded), existingRows);
      assert.deepEqual(upgraded.query("PRAGMA foreign_key_check").all(), []);
    } finally {
      upgraded.close();
    }
  }
});

test("v2 stage rows enforce stage invariants and transition by revision", () => {
  const { goal, taskId } = workflowTask();
  assert.equal(store.goalWorkflow(goal), "v1");
  store.configureWorkflow("v2");
  assert.equal(store.goalWorkflow(goal), "v1");
  assert.equal(store.recordGoalWorkflow(goal), true);
  store.configureWorkflow("v1");
  assert.equal(store.recordGoalWorkflow(goal), false);
  assert.equal(store.goalWorkflow(goal), "v2");

  const created = store.workflowWrite((db, audit) =>
    initV2Task(db, audit, taskId, goal),
  );
  assert.equal(created.revision, 0);
  assert.equal(created.stage, "plan");
  assert.deepEqual(
    store.workflowWrite((db, audit) => initV2Task(db, audit, taskId, goal)),
    created,
  );
  const db = new Database(filename);
  try {
    for (const sql of [
      "branch = 'wrong'",
      "branch = 'lo/task-deadbeef' || char(0) || 'extra'",
      "base_main_commit = 'BAD'",
      `base_main_commit = '${"a".repeat(40)}' || char(0) || 'extra'`,
      "hold_reason = 'BAD'",
      "hold_reason = 'undefined'",
      "hold_reason = 'valid' || char(0) || 'extra'",
      "check_digest = 'bad'",
      ...["candidate_digest", "patch_id", "work_session_id"].flatMap((field) =>
        ["''", "'valid' || char(0) || 'extra'", `'${"a".repeat(201)}'`].map(
          (value) => `${field} = ${value}`,
        ),
      ),
      "journal_attempt = 65",
      "pr_number = 0",
      "stage = 'implement'",
      ...["human-review", "merge-queue", "done"].map(
        (stage) => `stage = '${stage}', base_main_commit = '${"a".repeat(40)}'`,
      ),
    ])
      assert.throws(
        () => db.exec(`UPDATE task_stages SET revision = revision + 1, ${sql}`),
        /CHECK constraint failed/,
        sql,
      );
  } finally {
    db.close();
  }

  const transition = (
    revision: number,
    patch: Parameters<typeof transitionV2Task>[4],
  ) =>
    store.workflowWrite((db, audit) =>
      transitionV2Task(db, audit, taskId, revision, patch),
    );
  assert.throws(() => transition(0, { stage: "implement", reason: "start" }), {
    code: "invalid-params",
  });
  const baseMainCommit = "a".repeat(40);
  const branch = "lo/task-deadbeef";
  const next = transition(0, {
    stage: "implement",
    baseMainCommit,
    branch,
    reason: "start",
  });
  assert.equal(next?.revision, 1);
  assert.equal(next?.baseMainCommit, baseMainCommit);
  assert.equal(next?.branch, branch);
  const before = store.listEvents({ limit: 20 });
  assert.equal(transition(0, { stage: "implement", reason: "stale" }), null);
  assert.deepEqual(store.listEvents({ limit: 20 }), before);
  assert.equal(
    transition(1, {
      stage: "human-review",
      candidateCommit: "b".repeat(64),
      reason: "review",
    })?.revision,
    2,
  );
  assert.equal(
    store.workflowRead((db) => v2Task(db, taskId))?.stage,
    "human-review",
  );
  assert.deepEqual(
    store
      .listEvents({ limit: 20 })
      .filter(({ kind }) => kind === "task.stage-changed")
      .map(({ data }) => data),
    [
      {
        from: "implement",
        to: "human-review",
        reason: "review",
        revision: 2,
        roundTrips: 0,
        collisions: 0,
        attempt: 0,
        base: baseMainCommit,
        candidate: "b".repeat(64),
        stop: { kind: "human-only", code: "human-review" },
      },
      {
        from: "plan",
        to: "implement",
        reason: "start",
        revision: 1,
        roundTrips: 0,
        collisions: 0,
        attempt: 0,
        base: baseMainCommit,
      },
      {
        from: null,
        to: "plan",
        reason: "initialized",
        revision: 0,
        roundTrips: 0,
        collisions: 0,
        attempt: 0,
      },
    ],
  );
});

test("v2 task stages cannot be deleted, replaced or updated without the next revision", () => {
  const first = workflowTask();
  const second = workflowTask();
  store.workflowWrite((db, audit) => {
    initV2Task(db, audit, first.taskId, first.goal);
    initV2Task(db, audit, second.taskId, second.goal);
    transitionV2Task(db, audit, first.taskId, 0, {
      stage: "plan",
      branch: "lo/task-deadbeef",
      reason: "assigned",
    });
  });
  const db = new Database(filename);
  try {
    const before = db.query("SELECT rowid, * FROM task_stages ORDER BY rowid");
    const original = before.all();
    for (const assignments of [
      "updated_at = 'changed'",
      "revision = revision + 2",
      "revision = revision + 1, rowid = rowid + 10",
      "revision = revision + 1, task_id = 'changed'",
      "revision = revision + 1, goal_id = 'changed'",
    ])
      assert.throws(
        () => db.exec(`UPDATE task_stages SET ${assignments}`),
        /invalid stage update/,
      );
    for (const sql of [
      "DELETE FROM task_stages",
      "INSERT OR REPLACE INTO task_stages SELECT * FROM task_stages",
      `INSERT OR REPLACE INTO task_stages (task_id, goal_id, stage, branch, updated_at)
       VALUES ('other', 'other', 'plan', 'lo/task-deadbeef', 'now')`,
      `INSERT OR REPLACE INTO task_stages (rowid, task_id, goal_id, stage, updated_at)
       SELECT rowid, 'other', 'other', 'plan', 'now' FROM task_stages LIMIT 1`,
      `UPDATE OR REPLACE task_stages SET branch = 'lo/task-deadbeef', revision = revision + 1
       WHERE branch IS NULL`,
    ])
      assert.throws(() => db.exec(sql), /append-only/, sql);
    assert.throws(
      () =>
        db.exec(`INSERT INTO task_stages (task_id, goal_id, stage, revision, updated_at)
                 VALUES ('other', 'other', 'plan', -1, 'now')`),
      /CHECK constraint failed/,
    );
    assert.deepEqual(before.all(), original);
  } finally {
    db.close();
  }
});

test("plan can be withdrawn without a base and terminal stages cannot be left", () => {
  for (const stage of ["withdrawn", "done"] as const) {
    const { goal, taskId } = workflowTask();
    const transition = (patch: Parameters<typeof transitionV2Task>[4]) =>
      store.workflowWrite((db, audit) =>
        transitionV2Task(db, audit, taskId, 1, patch),
      );
    const terminal = store.workflowWrite((db, audit) => {
      initV2Task(db, audit, taskId, goal);
      const commit = "a".repeat(40);
      return transitionV2Task(db, audit, taskId, 0, {
        stage,
        ...(stage === "done" && {
          baseMainCommit: commit,
          candidateCommit: commit,
        }),
        reason: "finished",
      });
    })!;
    assert.equal(terminal.stage, stage);
    assert.equal(
      terminal.baseMainCommit,
      stage === "withdrawn" ? null : "a".repeat(40),
    );
    const before = store.listEvents({ limit: 20 });
    assert.throws(() => transition({ stage: "plan", reason: "reopen" }), {
      code: "invalid-params",
    });
    assert.deepEqual(
      store.workflowRead((db) => v2Task(db, taskId)),
      terminal,
    );
    assert.deepEqual(store.listEvents({ limit: 20 }), before);
  }
});

test("undefined stage fields preserve current values and null clears nullable fields", () => {
  const { goal, taskId } = workflowTask();
  store.workflowWrite((db, audit) => {
    initV2Task(db, audit, taskId, goal);
    const held = transitionV2Task(db, audit, taskId, 0, {
      stage: "implement",
      reason: "held",
      baseMainCommit: "a".repeat(40),
      holdReason: "waiting",
      roundTrips: 2,
    })!;
    const next = transitionV2Task(db, audit, taskId, 1, {
      stage: "implement",
      reason: "still-waiting",
      holdReason: undefined,
      baseMainCommit: undefined,
      branch: undefined,
      candidateCommit: undefined,
      candidateDigest: undefined,
      patchId: undefined,
      journalAttempt: undefined,
      prNumber: undefined,
      roundTrips: undefined,
      collisions: undefined,
      workSessionId: undefined,
      checkDigest: undefined,
    });
    assert.deepEqual(next, { ...held, revision: 2 });
    assert.throws(
      () =>
        transitionV2Task(db, audit, taskId, 2, {
          stage: "implement",
          reason: "invalid-hold",
          holdReason: "undefined",
        }),
      ContractError,
    );
    assert.deepEqual(v2Task(db, taskId), next);
    assert.equal(
      transitionV2Task(db, audit, taskId, 2, {
        stage: "implement",
        reason: "released",
        holdReason: null,
      })?.holdReason,
      null,
    );
  });
});

test("a stage change rolls back if the event cannot be appended", () => {
  const { goal, taskId } = workflowTask();
  const saved = store.workflowWrite((db, audit) =>
    initV2Task(db, audit, taskId, goal),
  );
  const before = store.listEvents({ limit: 20 });
  const db = new Database(filename);
  try {
    db.exec(`CREATE TRIGGER refuse_stage_audit BEFORE INSERT ON events WHEN NEW.kind = 'task.stage-changed'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;`);
    assert.throws(
      () =>
        store.workflowWrite((connection, audit) =>
          transitionV2Task(connection, audit, taskId, 0, {
            stage: "implement",
            baseMainCommit: "a".repeat(40),
            reason: "start",
          }),
        ),
      { code: "write-failed" },
    );
    assert.deepEqual(
      store.workflowRead((connection) => v2Task(connection, taskId)),
      saved,
    );
    assert.deepEqual(store.listEvents({ limit: 20 }), before);
  } finally {
    db.close();
  }
});

test("Check configuration write failures leave ordinary audited writes available", () => {
  const checks = resolveChecks(
    parseChecksConfig(
      {
        definitions: [
          {
            name: "unit",
            argv: ["bun", "test"],
            where: "verification-vm",
            mode: "gate",
            inputs: ["package.json"],
            when: ["before-pr"],
          },
        ],
      },
      "approved",
    ),
  )!;
  const db = new Database(filename);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      assert.throws(() => store.recordCheckConfiguration(checks), {
        code: "write-failed",
      });
    } finally {
      db.exec("ROLLBACK");
    }
    workflowTask();
    db.exec(`CREATE TRIGGER refuse_check_configuration_audit BEFORE INSERT ON events
      WHEN NEW.kind = 'checks.configured' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
    const before = store.listEvents({ limit: 20 });
    assert.throws(() => store.recordCheckConfiguration(checks), {
      code: "write-failed",
    });
    assert.deepEqual(db.query("SELECT * FROM check_configs").all(), []);
    assert.deepEqual(store.listEvents({ limit: 20 }), before);
    workflowTask();
    assert.ok(store.listEvents({ limit: 20 }).length > before.length);
    db.exec("DROP TRIGGER refuse_check_configuration_audit");
    assert.equal(store.recordCheckConfiguration(checks), true);
  } finally {
    db.close();
  }
});

test("workflow evidence remains append-only and Check configuration is deduplicated", () => {
  const { goal, taskId } = workflowTask();
  const commit = "a".repeat(40);
  store.configureWorkflow("v2");
  store.recordGoalWorkflow(goal);
  const checks = resolveChecks(
    parseChecksConfig(
      {
        definitions: [
          {
            name: "unit",
            argv: ["bun", "test"],
            where: "verification-vm",
            mode: "gate",
            inputs: ["package.json"],
            when: ["before-pr"],
          },
        ],
      },
      "approved",
    ),
  )!;
  assert.equal(store.recordCheckConfiguration(checks, commit), true);
  const before = store.listEvents({ limit: 20 });
  assert.equal(store.recordCheckConfiguration(checks, "b".repeat(40)), false);
  assert.deepEqual(store.listEvents({ limit: 20 }), before);
  const footprint = store.workflowWrite((db, audit) =>
    recordFootprint(db, audit, {
      kind: "actual",
      goalId: goal,
      taskId,
      commit,
      paths: ["README.md"],
    }),
  );
  store.workflowWrite((db, audit) =>
    recordCollision(db, audit, {
      taskId,
      baseMainCommit: commit,
      ontoMainCommit: commit,
      candidateCommit: commit,
      files: ["README.md"],
    }),
  );
  store.workflowWrite((db, audit) =>
    recordPacing(db, audit, {
      goalId: goal,
      resolved: "start",
      rule: "no-planner",
    }),
  );
  const runId = store.workflowWrite((db, audit) =>
    beginCheckRun(db, audit, {
      taskId,
      name: "unit",
      digest: checks.digest,
      location: "verification-vm",
      mode: "gate",
      point: "before-pr",
      commit,
    }),
  );
  const db = new Database(filename);
  try {
    assert.deepEqual(
      db.query("SELECT approved_commit, sources_json FROM check_configs").get(),
      { approved_commit: commit, sources_json: '{"unit":"approved"}' },
    );
    assert.deepEqual(
      db
        .query(
          "SELECT paths_json, paths_count, truncated FROM footprints WHERE id = ?",
        )
        .get(String(footprint)),
      {
        paths_json: '["README.md"]',
        paths_count: 1,
        truncated: 0,
      },
    );
    assert.deepEqual(
      db
        .query("SELECT files_json, files_count, truncated FROM collisions")
        .get(),
      { files_json: '["README.md"]', files_count: 1, truncated: 0 },
    );
    const insertCollision = db.query(
      `INSERT INTO collisions
       (task_id, base_main_commit, onto_main_commit, candidate_commit, files_json, files_count, truncated, extra_round_trips, at)
       SELECT task_id, base_main_commit, onto_main_commit, candidate_commit, ?, ?, 0, ?, at
       FROM collisions`,
    );
    for (const [files, count, trips] of [
      ["{}", 0, 0],
      [JSON.stringify(Array<string>(1025).fill("x")), 1025, 0],
      [JSON.stringify(["漢".repeat(90_000)]), 1, 0],
      ['["x"]', 0, 0],
      ["[]", 0, -1],
    ] as const)
      assert.throws(
        () => insertCollision.run(files, count, trips),
        /CHECK constraint failed/,
      );
    assert.throws(
      () =>
        db.exec(`INSERT INTO footprints (goal_id, kind, paths_json, paths_count, truncated, at)
                 SELECT goal_id, 'predicted', '["README.md"]', 0, 0, at FROM footprints`),
      /CHECK constraint failed/,
    );
    for (const [name, point] of [
      ["'unit'", "'unknown'"],
      ["''", "'before-pr'"],
      ["'-unit'", "'before-pr'"],
      ["'unit!'", "'before-pr'"],
      ["'unit' || char(0)", "'before-pr'"],
      [`'${"x".repeat(65)}'`, "'before-pr'"],
    ]) {
      assert.throws(
        () =>
          db.exec(`INSERT INTO check_runs (id, task_id, check_name, location, mode, point, commit_oid, status, started_at)
                   SELECT 'invalid', task_id, ${name}, location, mode, ${point}, commit_oid, 'running', started_at FROM check_runs`),
        /CHECK constraint failed/,
      );
    }
    assert.throws(
      () => db.exec("UPDATE check_runs SET check_name = 'altered'"),
      /finish-only/,
    );
    assert.equal(
      store.workflowWrite((connection, audit) =>
        finishCheckRun(connection, audit, {
          runId,
          status: "passed",
          result: { exitCode: 0 },
        }),
      ),
      true,
    );
    assert.deepEqual(
      db
        .query(
          "SELECT status, result_json, finished_at IS NOT NULL AS finished FROM check_runs",
        )
        .get(),
      {
        status: "passed",
        result_json: '{"exitCode":0}',
        finished: 1,
      },
    );
    const finished = store.listEvents({ limit: 20 });
    assert.equal(
      store.workflowWrite((connection, audit) =>
        finishCheckRun(connection, audit, { runId, status: "failed" }),
      ),
      false,
    );
    assert.deepEqual(store.listEvents({ limit: 20 }), finished);
    assert.throws(
      () => db.exec("UPDATE check_runs SET status = 'failed'"),
      /finish-only/,
    );
    for (const table of workflowTables.filter(
      (table) => table !== "task_stages",
    )) {
      assert.throws(
        () => db.exec(`DELETE FROM ${table}`),
        /append-only/,
        table,
      );
      assert.throws(
        () => db.exec(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`),
        /append-only/,
        table,
      );
      if (table !== "check_runs")
        assert.throws(
          () => db.exec(`UPDATE ${table} SET rowid = rowid`),
          /append-only/,
          table,
        );
    }
    assert.deepEqual(db.query("PRAGMA foreign_key_check").all(), []);
  } finally {
    db.close();
  }
});

test("every new audit payload stays within 4096 bytes at field limits", () => {
  const { goal, taskId } = workflowTask();
  const waitGoal = goalId();
  const commit = "a".repeat(64);
  const max = Number.MAX_SAFE_INTEGER;
  const digest = "b".repeat(64);
  const longName = "n".repeat(64);
  const fullPaths = Array.from(
    { length: 1025 },
    (_, index) => `source/${index}`,
  );
  const widePaths = Array.from(
    { length: 64 },
    (_, i) => `${i}/${'漢"'.repeat(2045)}`,
  );
  store.configureWorkflow("v2");
  store.recordGoalWorkflow(goal);

  const layer = (prefix: string) => ({
    definitions: Array.from({ length: 16 }, (_, i) => ({
      name: `${prefix}${i.toString().padStart(2, "0")}${"n".repeat(61)}`,
      argv: ["bun", "test"],
      where: "verification-vm",
      mode: "gate",
      inputs: ["package.json"],
      when: ["before-pr"],
    })),
  });
  const checks = resolveChecks(
    parseChecksConfig(layer("a"), "approved"),
    parseChecksConfig(layer("b"), "local"),
  )!;
  assert.equal(checks.definitions.length, 32);
  store.recordCheckConfiguration(checks, commit);
  store.workflowWrite((db, audit) => {
    const countLimited = recordFootprint(db, audit, {
      kind: "actual",
      goalId: goal,
      taskId,
      commit,
      paths: fullPaths,
    });
    const bytesLimited = recordFootprint(db, audit, {
      kind: "predicted",
      goalId: goal,
      taskId,
      commit,
      paths: widePaths,
    });
    const footprint = (id: number) =>
      db
        .query<{
          stored: number;
          bytes: number;
          paths_count: number;
          truncated: number;
        }>(
          `SELECT
      json_array_length(paths_json) AS stored, length(CAST(paths_json AS BLOB)) AS bytes, paths_count, truncated
      FROM footprints WHERE id = ?`,
        )
        .get(id)!;
    const byCount = footprint(countLimited);
    assert.equal(byCount.stored, 1024);
    assert.equal(byCount.paths_count, fullPaths.length);
    assert.equal(byCount.truncated, 1);
    const byBytes = footprint(bytesLimited);
    assert.ok(byBytes.stored < widePaths.length);
    assert.ok(byBytes.bytes <= 256 * 1024);
    assert.equal(byBytes.paths_count, widePaths.length);
    assert.equal(byBytes.truncated, 1);

    const collision = (files: readonly string[]) =>
      recordCollision(db, audit, {
        taskId,
        baseMainCommit: commit,
        ontoMainCommit: commit,
        candidateCommit: commit,
        files,
        extraRoundTrips: max,
      });
    const readCollision = (id: number) =>
      db
        .query<{ files_json: string; files_count: number; truncated: number }>(
          "SELECT files_json, files_count, truncated FROM collisions WHERE id = ?",
        )
        .get(id)!;
    const wideCollision = readCollision(collision(widePaths));
    const retained = JSON.parse(wideCollision.files_json);
    assert.ok(retained.length > 0 && retained.length < widePaths.length);
    assert.ok(Buffer.byteLength(wideCollision.files_json) <= 256 * 1024);
    assert.deepEqual(retained, widePaths.slice(0, retained.length));
    assert.equal(wideCollision.files_count, widePaths.length);
    assert.equal(wideCollision.truncated, 1);
    const fullCollision = readCollision(collision(fullPaths));
    assert.deepEqual(
      JSON.parse(fullCollision.files_json),
      fullPaths.slice(0, 1024),
    );
    assert.equal(fullCollision.files_count, fullPaths.length);
    assert.equal(fullCollision.truncated, 1);
    recordPacing(db, audit, {
      goalId: goal,
      taskId,
      proposed: "start-with-caution",
      waitGoalId: waitGoal,
      overlap: "high",
      impact: "漢".repeat(2000),
      caution: "漢".repeat(2000),
      resolved: "start-with-caution",
      rule: "wait-target-idle",
      waitedMs: max,
    });
    const runId = beginCheckRun(db, audit, {
      taskId,
      name: longName,
      location: "verification-vm",
      mode: "advisory",
      point: "before-ai-review",
      commit,
      digest,
      rerun: true,
    });
    assert.throws(
      () =>
        finishCheckRun(db, audit, {
          runId,
          status: "interrupted",
          result: "x".repeat(4095),
        }),
      ContractError,
    );
    finishCheckRun(db, audit, {
      runId,
      status: "interrupted",
      result: "x".repeat(4094),
    });
    initV2Task(db, audit, taskId, goal);
    transitionV2Task(db, audit, taskId, 0, {
      stage: "human-review",
      reason: "\u0001".repeat(256),
      holdReason: "h".repeat(64),
      roundTrips: max,
      collisions: max,
      journalAttempt: 64,
      prNumber: max,
      baseMainCommit: commit,
      candidateCommit: commit,
      checkDigest: digest,
    });
  });

  const events = store.workflowRead((db) =>
    db
      .query<{ kind: string; data: string }>(
        `SELECT kind, data FROM events WHERE kind IN (
      'goal.workflow-set', 'checks.configured', 'footprint.recorded', 'collision.recorded',
      'pacing.resolved', 'check.run-started', 'check.run-finished', 'task.stage-changed'
    ) ORDER BY rowid`,
      )
      .all(),
  );
  assert.equal(new Set(events.map(({ kind }) => kind)).size, 8);
  for (const { kind, data } of events)
    assert.ok(Buffer.byteLength(data) <= 4096, kind);
  const collision = JSON.parse(
    events.find(({ kind }) => kind === "collision.recorded")!.data,
  );
  assert.equal(collision.files.length, 8);
  assert.equal(collision.count, widePaths.length);
  assert.equal(collision.filesDigest, contentDigest(widePaths));
  assert.equal(collision.truncated, true);
});
