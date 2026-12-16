import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  resumeAction,
  WorkplaceChannel,
} from "../src/operator-ui/web/channel.ts";

test("Workplace reconnects on resume when the socket has closed or stopped responding", () => {
  assert.equal(resumeAction(WebSocket.CLOSED, 0, false), "reconnect");
  assert.equal(resumeAction(WebSocket.CLOSING, 0, true), "reconnect");
  assert.equal(resumeAction(WebSocket.CONNECTING, 9_999, false), "wait");
  assert.equal(resumeAction(WebSocket.CONNECTING, 10_000, false), "reconnect");
  assert.equal(resumeAction(WebSocket.OPEN, 9_999, false), "wait");
  assert.equal(resumeAction(WebSocket.OPEN, 10_000, false), "reconnect");
  assert.equal(resumeAction(WebSocket.OPEN, 0, true), "probe");
  assert.equal(resumeAction(WebSocket.OPEN, 0, true, true), "reconnect");
});

function channelFixture(t: TestContext) {
  const { OPEN } = WebSocket;
  class FakeSocket extends EventTarget {
    static readonly OPEN = OPEN;
    readonly readyState = OPEN;

    send() {}
    close() {}
  }

  for (const [key, value] of [
    ["location", { protocol: "https:", host: "workplace.example" }],
    ["WebSocket", FakeSocket],
  ] as const) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  const channel = new WorkplaceChannel(() => {});
  const reply = (id: number, result: unknown = {}) =>
    channel.socket.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ id, result }) }),
    );
  return { channel, reply };
}

test("Workplace times out only the bounded request and removes it from pending", async (t) => {
  const { channel, reply } = channelFixture(t);
  const bounded = channel.request("status", {}, 10);
  const unbounded = channel.request("status", {});
  assert.equal(channel["pending"].size, 2);
  await assert.rejects(bounded, { message: "timeout" });
  assert.deepEqual([...channel["pending"].keys()], [2]);
  reply(1);
  reply(2);
  assert.deepEqual(await unbounded, {});

  const answered = channel.request("status", {}, 1_000);
  reply(3);
  assert.deepEqual(await answered, {});

  const language = channel.request("settings.getOutputLanguage", {});
  reply(4, { workplace: null, config: null, effective: "en" });
  await assert.rejects(language, { message: "invalid-response" });

  const actions = channel.request("activity.workflow", {});
  reply(5, {
    state: { enabled: true, groups: [], source: "local", at: null },
    actions: [],
  });
  await assert.rejects(actions, { message: "invalid-response" });

  const recent = channel.request("goal.recent", {});
  reply(6, {
    entries: [
      {
        at: "2026-12-01T08:00:00Z",
        tone: "success",
        text: "G1-3 が完了した",
        goalRef: "G2",
        taskRef: "G1-3",
      },
    ],
  });
  await assert.rejects(recent, { message: "invalid-response" });

  for (const [id, reason] of [
    [7, "stale-goal-note"],
    [8, "stale-planner-ask"],
  ] as const) {
    const edit = channel.request("goal.editNote", {
      id: "goal-1",
      version: 1,
      edit: { text: "Use the local fixture.", change: "specification" },
    });
    channel.socket.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          id,
          error: { code: "invalid-params", message: reason },
        }),
      }),
    );
    await assert.rejects(edit, { message: reason });
  }

  const abandoned = channel.request("status", {});
  channel.reconnect();
  await assert.rejects(abandoned, { message: "disconnected" });
  assert.equal(channel["pending"].size, 0);

  const interrupted = channel.request("status", {}, 1_000);
  channel.socket.dispatchEvent(new Event("close"));
  await assert.rejects(interrupted, { message: "disconnected" });
  assert.equal(channel["pending"].size, 0);
});

test("Workplace validates the optional review correction count alongside decision history", async (t) => {
  const { channel, reply } = channelFixture(t);
  const previous = { type: "scope-add", answer: { kind: "Y" }, count: 3 };
  const history = {
    previous: [previous],
    candidates: [{ ...previous, id: "a".repeat(64) }],
  };
  let id = 0;
  const exchange = (result: unknown) => {
    const pending = channel.request("decision.humanHistory", {});
    reply(++id, result);
    return pending;
  };
  assert.deepEqual(await exchange(history), history);
  for (const count of [2, 0, Number.MAX_SAFE_INTEGER]) {
    const result = { ...history, acceptedUnknownVerdictCount: count };
    assert.deepEqual(await exchange(result), result);
  }
  for (const count of [-1, "2", 1.5, Number.MAX_SAFE_INTEGER + 1, null]) {
    await assert.rejects(
      exchange({ ...history, acceptedUnknownVerdictCount: count }),
      { message: "invalid-response" },
    );
  }
  const corrections = { ...history, acceptedUnknownVerdictCount: 2 };
  const withRefs = { ...corrections, acceptedUnknownVerdictTaskRefs: ["G1-2"] };
  assert.deepEqual(await exchange(withRefs), withRefs);
  for (const refs of [
    ["/tasks/G1-2"],
    [{ ref: "G1-2", text: "body" }],
    ["G1-2", "G1-3", "G1-4"],
  ]) {
    await assert.rejects(
      exchange({ ...corrections, acceptedUnknownVerdictTaskRefs: refs }),
      { message: "invalid-response" },
    );
  }
});
