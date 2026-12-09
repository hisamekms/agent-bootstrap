import assert from "node:assert/strict";
import { test } from "node:test";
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

test("Workplace times out only the bounded request and removes it from pending", async (t) => {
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

  const actions = channel.request("concierge.actions", {});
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
