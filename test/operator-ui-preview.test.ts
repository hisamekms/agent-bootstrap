import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { createPreviewMethods } from "../spike/operator-ui/preview-fixtures.ts";
import { startWorkplacePreview } from "../spike/operator-ui/preview.ts";
import { operatorBridgeMethods } from "../src/local-orchestrator/dev-bridge.ts";
import {
  legacyOperatorMethods,
  workflowV1Removed,
} from "../src/local-orchestrator/workflow-runtime.ts";
import type { PanelAnswer } from "../src/local-orchestrator/proposal-answer.ts";
import {
  isProposal,
  pendingDecisions,
  validReviewFindings,
  type Push,
} from "../src/operator-ui/web/protocol.ts";

test("preview fixtures cover Workplace panes and keep answers in memory", () => {
  const pushes: Push[] = [];
  const methods = createPreviewMethods(
    (push) => pushes.push(push),
    () => {},
  );
  const deviceMethods = [
    "device.list",
    "device.revoke",
    "device.pairingCode",
    "push.config",
    "push.subscribe",
    "push.unsubscribe",
    "push.settings",
    "push.test",
  ];
  for (const method of deviceMethods)
    assert.equal(operatorBridgeMethods.has(method), false);
  // Historical fixtures still exercise the old controls in memory.
  for (const method of legacyOperatorMethods)
    assert.equal(operatorBridgeMethods.has(method), false);
  assert.deepEqual(
    new Set(Object.keys(methods)),
    new Set([
      ...operatorBridgeMethods,
      ...legacyOperatorMethods,
      ...deviceMethods,
    ]),
  );
  assert.throws(() => methods["device.list"]({}), /unknown-method/);

  const current = methods["workplace.now"]({});
  assert.equal(current.sinceLastVisit, null);
  assert.equal(current.pace.daily.length, 7);
  assert.ok(
    current.goals.entries.some(({ runningTasks }) => runningTasks.length > 0),
  );
  const revisit = methods["workplace.now"]({ since: current.at });
  assert.equal(revisit.sinceLastVisit?.since, current.at);
  assert.equal(revisit.sinceLastVisit?.truncated, false);
  assert.equal(revisit.sinceLastVisit?.goalsCompleted.count, 0);

  const pending = pendingDecisions(methods["inbox.list"]({}));
  const approvals: PanelAnswer[] = [];
  const withheldId = "proposal-withheld";
  for (const row of pending) {
    if (!("answer" in row)) continue;
    const { id, digest, takeover } = row.answer;
    const evidence = methods["proposal.get"]({ id });
    assert.ok(isProposal(evidence), id);
    if (evidence.kind === "host-check") {
      const answer = { id, digest, decision: "approve" as const };
      assert.equal(row.answer.approve, false);
      assert.throws(() => methods["proposal.answer"](answer), {
        message: "stale-digest",
      });
      assert.deepEqual(
        methods["proposal.answerMany"]({
          answers: [
            {
              ...answer,
              approvalDigest: evidence.approvalDigest,
              acknowledgeExposure: true,
            } as PanelAnswer,
          ],
        }),
        [{ id, error: { code: "approval-forbidden" } }],
      );
      assert.equal(
        isProposal({
          ...evidence,
          checks: [
            {
              ...evidence.checks[0],
              env: { MSB_HOME: "/private/tmp/preview-msb" },
            },
          ],
        }),
        false,
      );
    }
    if (id === withheldId) {
      assert.equal(evidence.kind, "task");
      assert.deepEqual(evidence.modelText.description, { withheld: true });
      assert.equal(row.answer.approve, true);
      assert.equal(row.answer.reject, true);
      assert.ok(row.next.includes(id));
    }
    if (id === "proposal-masked") {
      assert.equal(evidence.kind, "task");
      assert.deepEqual(evidence.maskedFields, ["description"]);
      assert.equal(
        evidence.modelText.description,
        "接続例にある ［伏せ字］ を環境変数に置き換えます。",
      );
      assert.doesNotMatch(JSON.stringify(evidence), /sk-ant-/);
    }
    if (row.answer.approve && id !== withheldId)
      approvals.push({ id, digest, decision: "approve" });
    if (takeover) assert.equal(evidence.effectivePolicy, "agent");
  }
  assert.equal(
    pending.filter((row) => "answer" in row && row.answer.takeover).length,
    2,
  );
  assert.equal(pending.length, 20);
  assert.equal(pending.filter(({ kind }) => kind === "pr-merge").length, 4);
  assert.equal(
    methods["inbox.list"]({}).filter(({ kind }) => kind === "pr-auto-merge")
      .length,
    1,
  );
  assert.equal(approvals.length, 6);
  assert.ok(
    methods["proposal.get"]({ id: "proposal-out-of-scope" })
      .humanAnswerRequired,
  );
  assert.ok(
    methods["proposal.get"]({ id: "proposal-loosen-policy" })
      .humanApprovalRequired,
  );
  assert.equal(
    new Set(approvals.map(({ id }) => methods["proposal.get"]({ id }).kind))
      .size,
    3,
  );
  assert.ok(methods["decision.history"]({}).length);

  const goals = methods["goal.list"]({});
  assert.deepEqual(
    new Set(goals.map(({ turn }) => turn.owner)),
    new Set(["human", "ai", "idle", "stopped", "done"]),
  );
  assert.ok(goals.filter(({ turn }) => turn.owner === "done").length > 2);
  for (const { id, turn, publish } of goals) {
    const count = pending.filter(
      (row) =>
        row.subject.goalId === id &&
        (row.kind === "goal-v2-held" ||
          ("answer" in row && (row.answer.approve || row.answer.reject))),
    ).length;
    assert.equal(
      turn.owner === "human",
      count > 0 ||
        turn.reason.kind === "task-held" ||
        turn.reason.kind === "retry-decomposition" ||
        (turn.reason.kind === "pr-open" &&
          !publish.autoMergeEnabled &&
          Object.keys(methods["goal.get"]({ id }).prActions ?? {}).length > 0),
      id,
    );
    if (count) assert.deepEqual(turn.reason, { kind: "approvals", count });
    const detail = methods["goal.get"]({ id });
    assert.deepEqual(detail.turn, turn);
    assert.deepEqual(detail.publish, publish);
  }
  const detailed = methods["goal.get"]({ id: "G1" });
  assert.deepEqual(detailed.turn, {
    owner: "human",
    reason: { kind: "approvals", count: 6 },
  });
  assert.deepEqual(
    new Set(detailed.timeline.map(({ kind }) => kind)),
    new Set(["approved", "rejected", "integrated"]),
  );
  assert.ok(detailed.tasks.some(({ verification }) => verification));
  assert.ok(detailed.tasks.some(({ failureStage }) => failureStage));
  const concern = methods["proposal.get"]({ id: "proposal-review-concern" });
  assert.equal(concern.kind, "integration");
  assert.equal(concern.modelText.verdict, "concern");
  const completedBefore = detailed.progress.done;
  assert.ok(new Set(detailed.tasks.map(({ stage }) => stage)).size >= 5);
  assert.equal(detailed.policyOverrides["task-registration"], "human");
  const activity = methods["activity.get"]({});
  assert.ok(activity.running.length);
  const slowRuns = activity.running.filter(({ slow }) => slow);
  assert.equal(slowRuns.length, 1);
  assert.equal(slowRuns[0]?.mode, "verification");
  assert.equal(detailed.slow?.executionId, slowRuns[0]?.id);
  assert.deepEqual(
    detailed.tasks.find(({ id }) => id === slowRuns[0]?.taskId)?.slow,
    slowRuns[0]?.slow,
  );
  assert.equal(detailed.slowCount, 1);
  assert.equal(activity.yourTurn, 25);
  const exportable = methods["goal.get"]({ id: "G5" });
  assert.equal(exportable.turn.reason.kind, "exportable");
  assert.ok(exportable.exportPreview);
  assert.ok(exportable.timeline.some(({ kind }) => kind === "exported"));
  assert.ok(new Set(exportable.tasks.map(({ stage }) => stage)).size >= 3);
  assert.ok(
    methods["problem.list"]({}).some(({ goalId }) => goalId === exportable.id),
  );
  assert.ok(
    methods["inbox.list"]({}).some(
      ({ subject, weight }) =>
        subject.goalId === exportable.id && weight === "info",
    ),
  );
  assert.equal(exportable.policyOverrides.integration, "human");

  const takeoverRow = pending.find(
    (row) => "answer" in row && row.answer.takeover,
  );
  assert.ok(takeoverRow && "answer" in takeoverRow);
  const { id, digest } = takeoverRow.answer;
  assert.throws(
    () => methods["proposal.answer"]({ id, digest, decision: "approve" }),
    { message: "approval-forbidden" },
  );
  assert.deepEqual(
    methods["proposal.answer"]({
      id,
      digest,
      decision: "reject",
      takeover: true,
    }),
    { id, ok: true },
  );
  assert.ok(
    !methods["inbox.list"]({}).some((row) => row.id === takeoverRow.id),
  );

  const withheld = methods["proposal.get"]({ id: withheldId });
  assert.throws(
    () =>
      methods["proposal.answer"]({
        id: withheldId,
        digest: withheld.digest,
        decision: "approve",
      }),
    { message: "write-failed" },
  );
  const outcomes = methods["proposal.answerMany"]({ answers: approvals });
  assert.ok(outcomes.every((outcome) => "ok" in outcome));
  const afterApproval = methods["goal.list"]({});
  assert.equal(afterApproval.length, goals.length + 1);
  const created = afterApproval.find(
    ({ id }) => !goals.some((goal) => goal.id === id),
  );
  assert.ok(created?.decomposition);
  assert.deepEqual(created.turn, {
    owner: "ai",
    reason: { kind: "decomposing" },
  });
  assert.deepEqual(created.nextAction, { kind: "decomposing" });

  const beforeRetry = methods["activity.get"]({}).yourTurn;
  const blocked = methods["goal.get"]({ id: "G24" });
  assert.deepEqual(blocked.nextAction, { kind: "retry-decomposition" });
  assert.deepEqual(methods["goal.retryDecomposition"]({ id: blocked.id }), {
    id: blocked.id,
  });
  assert.deepEqual(methods["goal.get"]({ id: blocked.id }).nextAction, {
    kind: "decomposing",
  });
  assert.equal(methods["activity.get"]({}).yourTurn, beforeRetry - 1);
  assert.equal(
    methods["goal.get"]({ id: detailed.id }).progress.done,
    completedBefore + 1,
  );
  assert.ok(pushes.some((push) => push.method === "inbox.changed"));

  const [problem] = methods["problem.list"]({});
  assert.ok(problem?.taskId && problem.expectedRetries === 0);
  const note = "既存のテストを使う。";
  methods["task.retry"]({
    id: problem.taskId,
    expectedRetries: problem.expectedRetries,
    note,
  });
  assert.ok(
    methods["problem.list"]({}).every(
      ({ taskId }) => taskId !== problem.taskId,
    ),
  );
  assert.equal(methods["task.get"]({ id: problem.taskId }).stage, "registered");
  const retried = methods["task.get"]({ id: problem.taskId });
  assert.deepEqual(retried.retryHistory, [
    { attempt: 1, at: retried.events[0]!.at, note },
  ]);
  const limited = methods["problem.list"]({}).find(
    (row) => "retryBeyondLimit" in row && row.retryBeyondLimit,
  );
  assert.ok(limited?.taskId && limited.expectedRetries === 6);
  const overrideTaskId = limited.taskId;
  const taskParams = { id: overrideTaskId };
  assert.deepEqual(methods["task.get"](taskParams).retryBeyondLimit, {
    limit: 6,
    retries: 6,
    overrides: 0,
    overrideLimit: 6,
  });
  assert.equal(
    methods["task.retry"]({
      ...taskParams,
      expectedRetries: 6,
      beyondLimit: true,
      confirm: `retry-beyond-limit ${overrideTaskId} 6`,
    }).retries,
    7,
  );
  assert.equal(methods["task.get"](taskParams).retryBeyondLimit, undefined);
  assert.ok(
    methods["problem.list"]({}).every(
      ({ taskId }) => taskId !== overrideTaskId,
    ),
  );
});

test("preview shows matching review findings until the failed task is retried", () => {
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const goal = methods["goal.get"]({ id: "G26" });
  const next = goal.nextAction;
  assert.equal(next?.kind, "failed");
  assert.equal(next.code, "review-concern");
  assert.ok(next.task);
  const { id, reviewFindings } = next.task;
  assert.ok(reviewFindings && "text" in reviewFindings);
  assert.equal(reviewFindings.masked, false);
  assert.match(reviewFindings.text, /^1\. .*\n2\. `receiptId`/);
  assert.ok(reviewFindings.text.split("\n").length > 8);
  assert.ok(validReviewFindings("goal.get", goal));

  const goals = methods["goal.list"]({});
  assert.ok(goals.some(({ id }) => id === goal.id));
  assert.doesNotMatch(JSON.stringify(goals), /"reviewFindings":/);
  assert.ok(validReviewFindings("goal.list", goals));

  const task = methods["task.get"]({ id });
  assert.deepEqual(task.failure?.reviewFindings, reviewFindings);
  assert.ok(validReviewFindings("task.get", task));
  const problems = methods["problem.list"]({});
  const problem = problems.find(({ taskId }) => taskId === id);
  assert.ok(problem?.kind === "task-failed");
  assert.deepEqual(problem.reviewFindings, reviewFindings);
  assert.ok(validReviewFindings("problem.list", problems));

  methods["task.retry"]({ id, expectedRetries: task.retries });
  assert.equal(methods["task.get"]({ id }).failure, undefined);
  assert.notEqual(
    methods["goal.get"]({ id: goal.id }).nextAction?.kind,
    "failed",
  );
  assert.ok(!methods["problem.list"]({}).some(({ taskId }) => taskId === id));
  const resolved = methods["problem.list"]({ includeResolved: true }).find(
    ({ taskId }) => taskId === id,
  );
  assert.ok(resolved && !Object.hasOwn(resolved, "reviewFindings"));
});

test("preview exposes Planner clarification states and the Executor question", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const inbox = () => methods["inbox.list"]({});
  const items = pendingDecisions(inbox());
  const planner = items.filter((item) => item.kind === "goal-v2-held");
  assert.equal(planner.length, 3);
  assert.deepEqual(
    planner.map((item) =>
      "askBack" in item ? item.askBack?.state : undefined,
    ),
    ["idle", "asking", "finished"],
  );
  assert.ok(validReviewFindings("inbox.list", inbox()));
  const problems = methods["problem.list"]({});
  assert.ok(validReviewFindings("problem.list", problems));
  for (const item of planner) {
    const goal = methods["goal.get"]({ id: item.subject.goalId! });
    const problem = problems.find(
      (entry) => "holdInboxId" in entry && entry.holdInboxId === item.id,
    );
    assert.ok(problem && "plannerAsk" in problem);
    const ask = problem.plannerAsk;
    assert.deepEqual(goal.plannerAsk, ask);
    assert.ok(validReviewFindings("goal.get", goal));
    assert.ok(ask && "text" in ask && ask.structured);
    assert.deepEqual(
      ask.structured.options.map(({ label }) => label),
      ["A", "B", "C"],
    );
    assert.equal(ask.structured.recommended?.label, "A");
    assert.equal(ask.criteria?.[0]?.text, goal.acceptance[0]);
  }
  const executor = items.find((item) => item.kind === "task-v2-held");
  assert.ok(executor && "askBack" in executor && executor.askBack);
  const task = methods["task.get"]({ id: executor.subject.taskId! });
  assert.ok(validReviewFindings("task.get", task));
  assert.equal(task.workflow?.question?.id, executor.askBack.questionId);
  assert.equal(
    executor.id,
    `task-v2-held:${task.id}:${task.workflow?.revision}`,
  );
  assert.equal(task.workflow?.question?.canAnswer, true);

  const [initial] = planner;
  assert.ok(initial && "askBack" in initial && initial.askBack);
  assert.deepEqual(
    methods["decision.askBack"]({
      kind: "goal",
      id: initial.subject.goalId!,
      questionId: initial.askBack.questionId,
      note: "違いを教えてください。",
    }),
    { queued: true },
  );
  assert.equal(initial.askBack.state, "asking");
  t.mock.timers.tick(1_500);
  const updated = inbox().find(({ id }) => id === initial.id);
  assert.ok(
    updated && "askBack" in updated && updated.askBack?.state === "finished",
  );
  assert.ok(
    "answer" in updated.askBack &&
      updated.askBack.answer.includes("テンプレート"),
  );
});

async function loopbackBlocked() {
  const server = createServer();
  return new Promise<boolean>((resolve, reject) => {
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EPERM" || error.code === "EACCES") resolve(true);
      else reject(error);
    });
    server.listen(0, "127.0.0.1", () => {
      server.close((error) => (error ? reject(error) : resolve(false)));
    });
  });
}

test("preview serves the Workplace shell at app paths", async (t) => {
  type ServeOptions = {
    fetch(request: Request, server: { port: number }): Response;
  };
  const { Bun } = globalThis as unknown as {
    Bun: {
      serve(options: ServeOptions): { port: number; stop(): Promise<void> };
    };
  };
  const server = { port: 8050, async stop() {} };
  const serve = t.mock.method(Bun, "serve", () => server);
  const preview = await startWorkplacePreview(0);
  try {
    const { fetch } = serve.mock.calls[0]!.arguments[0]!;
    const get = (path: string) =>
      fetch(
        {
          url: `http://127.0.0.1:8050${path}`,
          method: "GET",
          headers: new Headers({ host: "127.0.0.1:8050" }),
        } as Request,
        server,
      );
    const index = get("/");
    const detail = get("/tasks/G1-7/");
    assert.equal(detail.status, 200);
    for (const path of [
      "/now",
      "/decisions",
      "/goals/",
      "/improvements",
      "/problems",
    ])
      assert.equal(get(path).status, 200, path);
    assert.equal(
      detail.headers.get("content-type"),
      index.headers.get("content-type"),
    );
    assert.equal(
      detail.headers.get("content-security-policy"),
      index.headers.get("content-security-policy"),
    );
    assert.equal(await detail.text(), await index.text());
    assert.equal(get("/tasks/%2e%2e").status, 404);
    assert.equal(get("/tasks/a/b").status, 404);
  } finally {
    await preview.close();
  }
});

test(
  "preview serves the Workplace and answers an authenticated inbox request",
  { timeout: 5000 },
  async (t) => {
    if (await loopbackBlocked()) {
      t.skip("The runtime denies loopback listening");
      return;
    }

    const preview = await startWorkplacePreview(0);
    try {
      const url = new URL(preview.url);
      assert.equal(url.hostname, "127.0.0.1");
      assert.equal(url.search, "");
      assert.match(url.hash, /^#[\da-f]{64}$/);

      const index = await fetch(new URL("/", url), {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(index.status, 200);
      assert.match(index.headers.get("content-type") ?? "", /^text\/html/);
      assert.equal(
        index.headers.get("content-security-policy"),
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      assert.match(
        await index.text(),
        /<script type="module" src="\/app\.js"><\/script>/,
      );
      const script = await fetch(new URL("/app.js", url), {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(script.status, 200);
      assert.match(
        script.headers.get("content-type") ?? "",
        /^text\/javascript/,
      );
      assert.match(await script.text(), /inbox\.list/);

      const Client = WebSocket as unknown as new (
        url: string,
        options: { headers: { origin: string } },
      ) => WebSocket;
      const socket = new Client(`ws://${url.host}/ws`, {
        headers: { origin: url.origin },
      });
      try {
        const response = await new Promise<unknown>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("No inbox reply")),
            2000,
          );
          socket.addEventListener(
            "open",
            () => {
              socket.send(JSON.stringify({ token: url.hash.slice(1) }));
            },
            { once: true },
          );
          let ready = false;
          socket.addEventListener("message", ({ data }) => {
            try {
              const message = JSON.parse(data as string);
              if (!ready) {
                assert.deepEqual(message, {
                  method: "bridge.ready",
                  params: { allowHostChecks: true, auth: "token" },
                });
                ready = true;
                socket.send(
                  JSON.stringify({ id: 1, method: "inbox.list", params: {} }),
                );
              } else if (message.id === 1) {
                clearTimeout(timer);
                resolve(message);
              }
            } catch (error) {
              clearTimeout(timer);
              reject(error);
            }
          });
          socket.addEventListener(
            "error",
            () => {
              clearTimeout(timer);
              reject(new Error("WebSocket connection failed"));
            },
            { once: true },
          );
        });
        assert.ok(
          response && typeof response === "object" && "result" in response,
        );
        assert.ok(Array.isArray(response.result) && response.result.length);

        function receive(
          client: WebSocket,
          key: "id" | "method",
          value: number | string,
        ) {
          return new Promise<Record<string, unknown>>((resolve, reject) => {
            const timer = setTimeout(() => {
              client.removeEventListener("message", onMessage);
              reject(new Error(`No preview reply for ${value}`));
            }, 1000);
            function onMessage({ data }: MessageEvent) {
              const message = JSON.parse(data as string) as Record<
                string,
                unknown
              >;
              if (message[key] !== value) return;
              clearTimeout(timer);
              client.removeEventListener("message", onMessage);
              resolve(message);
            }
            client.addEventListener("message", onMessage);
          });
        }
        const request = (
          client: WebSocket,
          id: number,
          method: string,
          params: object = {},
        ) => {
          const response = receive(client, "id", id);
          client.send(JSON.stringify({ id, method, params }));
          return response;
        };
        for (const method of [
          "task.retry",
          "goal.publish",
          "concierge.stopActions",
        ])
          assert.deepEqual((await request(socket, 8, method)).error, {
            code: workflowV1Removed,
          });
        assert.ok((await request(socket, 2, "concierge.attach")).result);
        const other = new Client(`ws://${url.host}/ws`, {
          headers: { origin: url.origin },
        });
        try {
          const ready = receive(other, "method", "bridge.ready");
          other.addEventListener(
            "open",
            () => other.send(JSON.stringify({ token: url.hash.slice(1) })),
            { once: true },
          );
          await ready;
          const transferred = receive(socket, "method", "concierge.notice");
          assert.ok((await request(other, 3, "concierge.attach")).result);
          assert.deepEqual((await transferred).params, {
            code: "input-transferred",
          });
          assert.deepEqual(
            (
              await request(socket, 4, "concierge.draft", {
                text: "preview draft",
              })
            ).error,
            { code: "terminal-read-only" },
          );
          assert.deepEqual(
            (await request(socket, 5, "concierge.input", { data: "YQ==" }))
              .error,
            { code: "terminal-read-only" },
          );
          const returned = receive(other, "method", "concierge.notice");
          assert.ok((await request(socket, 6, "concierge.attach")).result);
          assert.deepEqual((await returned).params, {
            code: "input-transferred",
          });
          assert.deepEqual(
            (
              await request(socket, 7, "concierge.draft", {
                text: "preview draft",
              })
            ).result,
            { characters: 13 },
          );
        } finally {
          other.close();
        }
      } finally {
        socket.close();
      }
    } finally {
      await preview.close();
    }
  },
);

test(
  "the prompt-size preview sends a draft update and starts the replacement",
  { timeout: 5000 },
  async () => {
    const pushes: Push[] = [];
    let notify: () => void = () => {};
    const ready = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const methods = createPreviewMethods(
      (push) => {
        pushes.push(push);
        if (push.method === "activity.changed") notify();
      },
      () => {},
    );
    const goal = methods["goal.list"]({}).find(
      ({ nextAction }) =>
        nextAction?.kind === "failed" && nextAction.code === "prompt-too-large",
    )!;
    const next = goal.nextAction;
    assert.ok(next?.kind === "failed" && next.task?.canSupersede);
    const task = methods["task.get"]({ id: next.task.id });
    assert.equal(Array.from(task.description).length, 5696);
    assert.equal(task.acceptance.length, 12);
    methods["concierge.draft"]({
      text: `${task.ref} 中身を短くしてください。`,
    });
    assert.equal(
      methods["task.get"]({ id: task.id }).supersedeDraft,
      undefined,
    );
    await ready;
    assert.deepEqual(
      pushes.map(({ method }) => method),
      ["inbox.changed", "activity.changed"],
    );
    const latest = methods["goal.get"]({ id: goal.id }).nextAction;
    assert.ok(latest?.kind === "failed" && latest.task?.supersedeDraft);
    const draft = methods["task.get"]({ id: task.id }).supersedeDraft!;
    assert.equal(Array.from(draft.description ?? "").length, 1840);
    assert.equal(draft.acceptance?.length, 5);
    const params = {
      id: task.id,
      description: draft.description!,
      acceptance: [...draft.acceptance!],
      addedPaths: [],
    };
    const { confirm, revision } = methods["task.supersedePreview"](params);
    const result = methods["task.supersede"]({
      ...params,
      confirm,
      revision,
      source: "concierge-draft",
    });
    assert.equal(methods["task.get"]({ id: task.id }).status, "cancelled");
    assert.equal(
      methods["task.get"]({ id: result.replacementTaskId }).status,
      "running",
    );
    assert.equal(methods["goal.get"]({ id: goal.id }).turn.owner, "ai");
  },
);

for (const action of ["accept-merged", "close-as-withdrawn"] as const) {
  test(`preview ${action} resolves the merged-unbound Task at the current revision`, () => {
    const methods = createPreviewMethods(
      () => {},
      () => {},
    );
    const id = "task-G1-8";
    const workflow = methods["task.get"]({ id }).workflow!;
    assert.equal(workflow.holdReason, "merged-unbound");
    assert.throws(
      () =>
        methods["task.review"]({ id, action, revision: workflow.revision + 1 }),
      {
        message: "invalid-transition",
      },
    );
    const result = methods["task.review"]({
      id,
      action,
      revision: workflow.revision,
    });
    assert.equal(
      result?.stage,
      action === "accept-merged" ? "done" : "withdrawn",
    );
    assert.equal(result?.holdReason, null);
  });
}

test("preview supports both Task merge authorization paths", () => {
  for (const merge of ["merge", undefined] as const) {
    const methods = createPreviewMethods(
      () => {},
      () => {},
    );
    const id = "task-G1-4";
    const task = methods["task.get"]({ id });
    const revision = task.workflow!.revision;
    const reviewDigest = task.workflow!.merge!.reviewDigest!;
    if (merge)
      assert.throws(
        () =>
          methods["task.review"]({
            id,
            revision,
            action: "approve",
            merge,
            reviewDigest: "b".repeat(64),
          }),
        { message: "confirmation-mismatch" },
      );
    const approval = methods["task.review"]({
      id,
      revision,
      action: "approve",
      ...(merge ? { merge, reviewDigest } : {}),
    });
    assert.equal(approval?.stage, "merge-queue");
    if (!merge) {
      const [item] = methods["inbox.list"]({}).filter(
        (item) => item.kind === "task-v2-merge" && item.subject.taskId === id,
      );
      assert.ok(item && "taskMerge" in item && item.taskMerge?.actions.squash);
      assert.throws(
        () =>
          methods["task.merge"]({
            id,
            revision,
            method: "squash",
            reviewDigest,
          }),
        {
          message: "invalid-transition",
        },
      );
      assert.deepEqual(
        methods["task.merge"]({
          id,
          revision: revision + 1,
          method: "squash",
          reviewDigest,
        }),
        {
          queued: true,
          revision: revision + 2,
        },
      );
    }
    const workflow = methods["task.get"]({ id }).workflow;
    assert.equal(workflow?.wait?.waitingFor, "host-merge");
    assert.equal(workflow?.merge?.method, merge ?? "squash");
    assert.ok(
      !methods["inbox.list"]({}).some(
        ({ kind, subject }) =>
          kind === "task-v2-merge" && subject.taskId === id,
      ),
    );
  }
});

test("preview exposes a v2 Goal switch and Task review tier", () => {
  const methods = createPreviewMethods(
    () => {},
    () => {},
  );
  const goal = methods["goal.get"]({ id: "G90" });
  assert.equal(goal.publish.taskPullRequests, true);
  assert.equal(goal.publish.autoMerge, "off");
  const stale = goal.autoMergeConfirmations.squash;
  assert.throws(
    () =>
      methods["goal.setAutoMerge"]({
        id: goal.id,
        method: "rebase",
        confirm: goal.autoMergeConfirmations.rebase,
      }),
    { message: "merge-method-unsupported" },
  );
  assert.deepEqual(
    methods["goal.setAutoMerge"]({
      id: goal.id,
      method: "squash",
      confirm: stale,
    }),
    { autoMerge: "squash", autoMergeSource: "goal" },
  );
  assert.throws(
    () =>
      methods["goal.setAutoMerge"]({
        id: goal.id,
        method: "squash",
        confirm: stale,
      }),
    { message: "stale-confirmation" },
  );
  assert.deepEqual(
    methods["task.get"]({ id: "task-G1-4" }).workflow?.reviewTier,
    {
      tier: "human",
      reasons: ["human-review-paths", "protected-paths"],
      paths: ["AGENTS.md", "src/config.ts"],
    },
  );
});
