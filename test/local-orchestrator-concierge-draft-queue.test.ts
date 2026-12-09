import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createConciergeTerminalHub,
  type ConciergeDraftFailureReason,
  type ConciergeNoticeCode,
} from "../src/local-orchestrator/concierge-terminal.ts";
import { draftToConcierge } from "../src/local-orchestrator/operator-api.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const { startup, echo } = JSON.parse(
  readFileSync(
    new URL("./fixtures/claude-code-paste/idle-120x36.json", import.meta.url),
    "utf8",
  ),
) as { startup: string; echo: string };
const waitMs = 1_000;
const paste = (text: string) => Buffer.from(`\x1b[200~${text}\x1b[201~`);
const enter = Buffer.from("\r");

function fixture() {
  let now = 0;
  let starts = 0;
  let timeout: (() => void) | undefined;
  const writes: Buffer[] = [];
  const notices: ConciergeNoticeCode[] = [];
  const queued: [string, number][] = [];
  const delivered: number[] = [];
  const failed: [ConciergeDraftFailureReason, number][] = [];
  const hub = createConciergeTerminalHub({
    managed: true,
    onDemand: () => starts++,
    now: () => now,
    draftWaitMs: waitMs,
    schedule(fn, ms) {
      assert.equal(ms, waitMs);
      assert.equal(timeout, undefined);
      timeout = fn;
      return () => {
        timeout = undefined;
      };
    },
  });
  const client: Parameters<typeof hub.attach>[0] = (event) => {
    if (event.method === "concierge.notice") notices.push(event.params.code);
  };
  hub.attach(client);
  return {
    hub,
    client,
    writes,
    notices,
    queued,
    delivered,
    failed,
    starts: () => starts,
    setTime: (ms: number) => {
      now = ms;
    },
    timeout() {
      assert.ok(timeout);
      now = waitMs;
      timeout();
    },
    start(onReady?: () => void) {
      hub.start(
        {
          terminal: {
            write: (bytes) => writes.push(Buffer.from(bytes)),
            resize() {},
          },
          finished: new Promise(() => {}),
        },
        onReady,
      );
    },
    data(output = startup) {
      hub.data(Buffer.from(output));
    },
    draft(bytes = paste("a draft")) {
      return hub.queueDraft(bytes, {
        onQueued: (status, ms) => queued.push([status, ms]),
        onDelivered: (ms) => delivered.push(ms),
        onFailed: (reason, ms) => failed.push([reason, ms]),
      });
    },
  };
}

test("an idle draft starts Concierge once and waits for the input box", async () => {
  const f = fixture();
  const bytes = paste("日".repeat(4000));
  assert.ok(bytes.length > 4096);
  assert.equal(f.draft(bytes), true);
  f.hub.write(enter);
  assert.equal(f.starts(), 1);
  assert.equal(f.hub.hasOnDemandInput, true);
  assert.equal(f.hub.lifecycleSignalBlock, "pending-draft");
  assert.deepEqual(f.queued, [["terminal-idle", waitMs]]);
  f.start();
  f.data("Starting Claude Code");
  assert.deepEqual(f.writes, []);
  assert.equal(f.hub.lifecycleSignalBlock, "pending-draft");

  f.setTime(250);
  f.data();
  assert.deepEqual(f.writes, [bytes]);
  assert.deepEqual(f.delivered, []);
  await Promise.resolve();
  assert.deepEqual(f.delivered, [250]);

  // The first post-paste output starts a synchronized redraw.
  f.data("\x1b[?2026h" + echo);
  assert.deepEqual(f.writes, [bytes]);
  f.data("\x1b[?2026l");
  assert.deepEqual(f.writes, [bytes, enter]);
  assert.equal(f.hub.hasOnDemandInput, false);
  f.data("\x1b[0m");
  await Promise.resolve();
  assert.deepEqual(f.delivered, [250]);
  assert.deepEqual(f.failed, []);
});

test("startup replay flushes a draft as soon as the PTY attaches", async () => {
  const f = fixture();
  assert.equal(f.draft(), true);
  f.data();
  assert.deepEqual(f.writes, []);
  f.start(() => assert.deepEqual(f.writes, []));
  assert.deepEqual(f.writes, [paste("a draft")]);
  await Promise.resolve();
  assert.deepEqual(f.delivered, [0]);
});

test("a failed ready audit prevents startup replay from flushing", async () => {
  const f = fixture();
  f.draft();
  f.data();
  assert.throws(
    () =>
      f.start(() => {
        throw new Error("ready audit failed");
      }),
    /ready audit failed/,
  );
  f.data();
  await Promise.resolve();
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.failed, [["terminal-stopped", 0]]);
});

test("a ready terminal queues startup drafts and following keys until the input box appears", async () => {
  const f = fixture();
  f.start();
  f.hub.write(Buffer.from("answer startup dialog"));
  assert.equal(f.draft(), true);
  f.hub.write(enter);
  assert.deepEqual(f.queued, [["ready", waitMs]]);
  assert.deepEqual(f.writes, [Buffer.from("answer startup dialog")]);
  f.data();
  assert.deepEqual(f.writes, [
    Buffer.from("answer startup dialog"),
    paste("a draft"),
  ]);

  f.data("\x1b[12;1HDo you want to proceed?");
  assert.deepEqual(f.writes, [
    Buffer.from("answer startup dialog"),
    paste("a draft"),
  ]);
  f.data("\x1b[12;1H\x1b[2K");
  assert.deepEqual(f.writes, [
    Buffer.from("answer startup dialog"),
    paste("a draft"),
    enter,
  ]);
  await Promise.resolve();
  assert.deepEqual(f.delivered, [0]);
});

for (const replayStartup of [false, true]) {
  test(`a dialog after ${replayStartup ? "startup replay" : "live startup output"} accepts immediate drafts and keys`, () => {
    const f = fixture();
    if (replayStartup) f.data();
    f.start();
    if (!replayStartup) f.data();
    f.data("\x1b[12;1HDo you want to proceed?");
    assert.equal(f.hub.lifecycleSignalBlock, "dialog-visible");

    assert.equal(f.draft(), false);
    f.hub.write(enter);
    assert.deepEqual(f.writes, [paste("a draft"), enter]);
    assert.deepEqual(f.queued, []);
    assert.equal(f.hub.hasOnDemandInput, false);
  });
}

test("input takeover drops the previous owner's queued Enter", async () => {
  const f = fixture();
  f.draft();
  f.hub.write(enter);
  f.hub.attach(() => {});
  f.start();
  f.data();
  f.data(echo);
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste("a draft")]);
  assert.deepEqual(f.delivered, [0]);
});

test("timeout drops the entire unwritten queue and reports draft failure", async () => {
  const f = fixture();
  f.draft();
  f.hub.write(enter);
  f.start();
  f.timeout();
  f.data();
  await Promise.resolve();
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.failed, [["terminal-not-ready", waitMs]]);
  assert.deepEqual(f.notices, ["draft-failed"]);
  assert.equal(f.hub.hasOnDemandInput, false);
});

test("timeout drops the remaining input after a delivered draft", async () => {
  const f = fixture();
  f.draft();
  f.hub.write(enter);
  f.draft(paste("another draft"));
  f.start();
  f.data();
  f.timeout();
  f.data(echo);
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste("a draft")]);
  assert.deepEqual(f.delivered, [0]);
  assert.deepEqual(f.failed, [["terminal-not-ready", waitMs]]);
  assert.deepEqual(f.notices, ["draft-failed"]);
});

for (const [reason, end] of [
  [
    "terminal-stopped",
    (hub: ReturnType<typeof createConciergeTerminalHub>) =>
      hub.stopSession(false),
  ],
  [
    "terminal-exited",
    (hub: ReturnType<typeof createConciergeTerminalHub>) =>
      hub.exit({ exitCode: 0 }),
  ],
  [
    "terminal-restarting",
    (hub: ReturnType<typeof createConciergeTerminalHub>) => hub.beginRecycle(),
  ],
] as const) {
  test(`${reason} fails the queue`, async () => {
    const f = fixture();
    f.draft();
    f.hub.write(enter);
    f.start();
    f.setTime(100);
    end(f.hub);
    f.data();
    await Promise.resolve();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.failed, [[reason, 100]]);
    assert.equal(f.notices.at(-1), "draft-failed");
    assert.equal(f.hub.hasOnDemandInput, false);
  });
}

test("idle shutdown preserves queued input and its original wait", async () => {
  const f = fixture();
  f.start();
  f.hub.beginIdleShutdown();
  f.draft();
  f.hub.stopSession(true);
  assert.equal(f.starts(), 0);
  assert.equal(f.hub.hasOnDemandInput, true);
  f.setTime(500);
  f.hub.prepareOnDemand();
  f.start();
  f.data();
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste("a draft")]);
  assert.deepEqual(f.delivered, [500]);
  assert.deepEqual(f.failed, []);
});

test("a visible input box accepts an immediate draft even when it contains text", () => {
  const f = fixture();
  f.start();
  f.data();
  f.data(echo);
  assert.equal(f.hub.lifecycleSignalBlock, "input-not-empty");
  assert.equal(f.draft(), false);
  assert.deepEqual(f.writes, [paste("a draft")]);
  assert.deepEqual(f.queued, []);
  assert.equal(f.hub.hasOnDemandInput, false);
});

test("the 16 KiB limit is shared by drafts and operator keys", () => {
  const f = fixture();
  const bytes = paste("日".repeat(4000));
  f.draft(bytes);
  f.hub.write(Buffer.alloc(16 * 1024 - bytes.length, 0x20));
  assert.throws(
    () => f.hub.write(enter),
    /Concierge startup input limit exceeded/,
  );
  assert.throws(() => f.draft(), /Concierge startup input limit exceeded/);
  assert.equal(f.queued.length, 1);
});

test("draft requests audit queueing and terminal outcomes", async () => {
  using state = orchestratorFixture("concierge-draft-queue-");
  const f = fixture();
  const origin = { kind: "operator", channel: "operator-ui" };
  const text = "queued draft";
  const sha256 = createHash("sha256").update(text).digest("hex");
  assert.deepEqual(draftToConcierge(state.store, f.hub, f.client, { text }), {
    result: { characters: text.length, queued: true },
  });
  const events = () =>
    state.store.listEvents({ subjectId: "Concierge", limit: 10 });
  assert.deepEqual(
    events().map(({ kind, data }) => [kind, data]),
    [
      [
        "concierge.draft-queued",
        {
          origin,
          sha256,
          characters: text.length,
          status: "terminal-idle",
          waitMs,
        },
      ],
      [
        "concierge.draft-authorized",
        { origin, sha256, characters: text.length },
      ],
    ],
  );

  f.start();
  f.setTime(400);
  f.data();
  await Promise.resolve();
  assert.equal(events()[0]?.kind, "concierge.draft-delivered");
  assert.deepEqual(events()[0]?.data, { origin, sha256, waitedMs: 400 });

  f.hub.stopSession();
  f.hub.prepareOnDemand();
  f.start();
  assert.deepEqual(draftToConcierge(state.store, f.hub, f.client, { text }), {
    result: { characters: text.length, queued: true },
  });
  f.setTime(500);
  f.hub.stopSession();
  await Promise.resolve();
  assert.equal(events()[0]?.kind, "concierge.draft-failed");
  assert.deepEqual(events()[0]?.data, {
    origin,
    sha256,
    waitedMs: 100,
    reason: "terminal-stopped",
  });
});

test("a failed authorization audit queues nothing and never starts Concierge", () => {
  using state = orchestratorFixture("concierge-draft-audit-refused-");
  state.store.workflowWrite((db) =>
    db.exec(`
    CREATE TEMP TRIGGER refuse_draft BEFORE INSERT ON events
    WHEN NEW.kind = 'concierge.draft-authorized'
    BEGIN SELECT RAISE(ABORT, 'audit failure'); END
  `),
  );
  const f = fixture();
  assert.deepEqual(
    draftToConcierge(state.store, f.hub, f.client, { text: "draft" }),
    {
      error: { code: "write-failed" },
    },
  );
  assert.equal(f.starts(), 0);
  assert.equal(f.hub.hasOnDemandInput, false);
  f.start();
  f.data();
  assert.deepEqual(f.writes, []);
});

test("outcome audit failure does not interrupt terminal output or failure notices", async () => {
  using state = orchestratorFixture("concierge-draft-outcome-refused-");
  state.store.workflowWrite((db) =>
    db.exec(`
    CREATE TEMP TRIGGER refuse_outcome BEFORE INSERT ON events
    WHEN NEW.kind IN ('concierge.draft-delivered', 'concierge.draft-failed')
    BEGIN SELECT RAISE(ABORT, 'audit failure'); END
  `),
  );
  const f = fixture();
  const text = "draft";
  for (const draft of [text, "second draft"]) {
    assert.deepEqual(
      draftToConcierge(state.store, f.hub, f.client, { text: draft }),
      { result: { characters: draft.length, queued: true } },
    );
  }
  f.start();
  f.data();
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste(text)]);
  f.timeout();
  await Promise.resolve();
  assert.deepEqual(f.notices, ["draft-failed"]);
});
