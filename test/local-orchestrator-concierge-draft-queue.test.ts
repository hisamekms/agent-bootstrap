import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createOnDemandConcierge } from "../src/local-orchestrator/concierge-on-demand.ts";
import {
  createConciergeTerminalHub,
  type ConciergeDraftFailureReason,
  type ConciergeDraftQueue,
  type ConciergeNoticeCode,
  type ConciergeVmWait,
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

function fixture(managed = true, useDefaultWait = false) {
  let now = 0;
  let starts = 0;
  let timeout: { fn: () => void; at: number } | undefined;
  const writes: Buffer[] = [];
  const notices: ConciergeNoticeCode[] = [];
  const exits: (number | null)[] = [];
  const queued: [string, number][] = [];
  const delivered: number[] = [];
  const failed: [ConciergeDraftFailureReason, number][] = [];
  const queueUpdates: ConciergeDraftQueue[] = [];
  const hub = createConciergeTerminalHub({
    managed,
    onDemand: () => starts++,
    now: () => now,
    ...(!useDefaultWait && { draftWaitMs: waitMs }),
    schedule(fn, ms) {
      assert.equal(timeout, undefined);
      timeout = {
        fn: () => {
          timeout = undefined;
          fn();
        },
        at: now + ms,
      };
      return () => {
        timeout = undefined;
      };
    },
  });
  const client: Parameters<typeof hub.attach>[0] = (event) => {
    if (event.method === "concierge.notice") notices.push(event.params.code);
    if (event.method === "concierge.exit") exits.push(event.params.exitCode);
    if (event.method === "concierge.draftQueue")
      queueUpdates.push(event.params);
  };
  hub.attach(client);
  return {
    hub,
    client,
    writes,
    notices,
    exits,
    queued,
    delivered,
    failed,
    queueUpdates,
    starts: () => starts,
    setTime: (ms: number) => {
      now = ms;
    },
    timeout(at = timeout?.at) {
      assert.ok(timeout);
      assert.ok(at !== undefined);
      now = at;
      if (now >= timeout.at) timeout.fn();
    },
    start(onReady?: () => void, onWrite?: (bytes: Uint8Array) => void) {
      hub.start(
        {
          terminal: {
            write(bytes) {
              writes.push(Buffer.from(bytes));
              onWrite?.(bytes);
            },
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
      return hub.queueDraft(bytes.toString().slice(6, -6), {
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

test("a ten-minute VM slot wait preserves drafts in order across reconnect", async () => {
  const f = fixture(true, true);
  f.draft(paste("first"));
  const vmWait: ConciergeVmWait = {
    detail: "The shared VM job slot is busy.",
    runningActors: ["Executor"],
  };
  f.hub.beginStartup();
  f.hub.setVmWait(vmWait);
  f.setTime(10 * 60_000);
  f.draft(paste("second"));
  await Promise.resolve();
  const queued = { drafts: ["first", "second"], phase: "starting", vmWait };
  assert.deepEqual(f.queueUpdates.at(-1), queued);
  f.hub.detach(f.client);
  f.hub.attach(f.client);
  assert.deepEqual(f.hub.draftQueue, queued);
  assert.deepEqual(f.queued, [
    ["terminal-idle", 15 * 60_000],
    ["terminal-idle", 15 * 60_000],
  ]);

  f.hub.setVmWait();
  f.start();
  f.data();
  assert.deepEqual(f.writes, [paste("first")]);
  f.data(echo);
  f.data(echo);
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste("first"), paste("second")]);
  assert.deepEqual(f.delivered, [10 * 60_000, 0]);
  assert.deepEqual(f.failed, []);
  assert.deepEqual(f.queueUpdates.at(-1), { drafts: [] });
});

test("the first draft expires at fifteen minutes and a later draft still reaches the terminal", async () => {
  const f = fixture(true, true);
  f.draft(paste("expired"));
  f.setTime(14 * 60_000);
  f.draft(paste("still queued"));
  f.timeout();
  await Promise.resolve();
  assert.deepEqual(f.failed, [["wait-timeout", 15 * 60_000]]);
  assert.deepEqual(f.hub.draftQueue.drafts, ["still queued"]);
  f.start();
  f.data();
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste("still queued")]);
  assert.deepEqual(f.delivered, [60_000]);
});

test("recycle retains drafts already accepted and admits new drafts in order", async () => {
  using state = orchestratorFixture("concierge-draft-recycle-");
  const f = fixture();
  f.start();
  f.draft(paste("before"));
  f.hub.write(enter);
  f.hub.beginRecycle();
  assert.deepEqual(
    draftToConcierge(state.store, f.hub, f.client, { text: "during" }),
    { result: { characters: 6, queued: true } },
  );
  assert.deepEqual(f.hub.draftQueue, {
    drafts: ["before", "during"],
    phase: "restarting",
  });
  f.data();
  f.start(() => f.hub.finishRecycle());
  f.data(echo);
  f.data(echo);
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste("before"), paste("during")]);
  assert.deepEqual(f.failed, []);
  assert.equal(f.hub.queuedDraftCount, 0);
  assert.deepEqual(
    state.store
      .listEvents({ subjectId: "Concierge", limit: 3 })
      .map(({ kind }) => kind),
    [
      "concierge.draft-delivered",
      "concierge.draft-queued",
      "concierge.draft-authorized",
    ],
  );
});

for (const managed of [true, false]) {
  test(`a failed ready audit in ${managed ? "managed" : "standalone"} mode prevents startup replay from flushing`, async () => {
    const f = fixture(managed);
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
    assert.deepEqual(f.exits, managed ? [] : [null]);
    assert.equal(f.hub.status, managed ? "terminal-idle" : "terminal-exited");
    if (!managed) assert.throws(() => f.start(), /already started/);
  });
}

for (const dialog of [
  "Quick safety check\r\n❯ 1. Yes",
  startup + "\x1b[6;1H❯ 1. Resume",
]) {
  test(`startup forwards dialog keys ${dialog.startsWith(startup) ? "above the input box" : "before the input box appears"}`, async () => {
    const f = fixture();
    const wake = Buffer.from(" ");
    const answer = Buffer.from("1");
    const draft = paste("a draft");
    f.hub.write(wake);
    f.draft(draft);
    f.hub.write(enter);
    f.start();
    f.data("\x1b[?2026h" + dialog);
    assert.deepEqual(f.writes, []);
    f.data("\x1b[?2026l");
    assert.deepEqual(f.writes, [wake]);

    f.hub.write(answer);
    f.hub.write(enter);
    assert.deepEqual(f.writes, [wake, answer, enter]);
    f.data("\x1b[2J\x1b[H" + startup);
    assert.deepEqual(f.writes, [wake, answer, enter, draft]);
    f.data(echo);
    assert.deepEqual(f.writes, [wake, answer, enter, draft, enter]);
    await Promise.resolve();
    assert.deepEqual(f.delivered, [0]);
  });
}

test("synchronous PTY output during a queued write preserves input order", async () => {
  const f = fixture();
  const wake = Buffer.from(" ");
  const draft = paste("a draft");
  f.hub.write(wake);
  f.draft(draft);
  f.hub.write(enter);
  f.start(undefined, (bytes) => {
    f.data(Buffer.from(bytes).equals(draft) ? echo : "\x1b[0m");
  });
  f.data();
  assert.deepEqual(f.writes, [wake, draft, enter]);
  assert.equal(f.hub.hasOnDemandInput, false);
  await Promise.resolve();
  assert.deepEqual(f.delivered, [0]);
});

test("a queued write that throws fails the draft and discards the remaining input", async () => {
  const f = fixture();
  f.draft();
  f.hub.write(enter);
  f.start(undefined, () => {
    f.data(echo);
    throw new Error("write failed");
  });
  f.data();
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste("a draft")]);
  assert.deepEqual(f.delivered, []);
  assert.deepEqual(f.failed, [["terminal-stopped", 0]]);
  assert.deepEqual(f.notices, ["draft-failed"]);
  assert.equal(f.hub.hasOnDemandInput, false);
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
  assert.deepEqual(f.notices, ["input-transferred"]);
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
  assert.deepEqual(f.failed, [["wait-timeout", waitMs]]);
  assert.deepEqual(f.notices, ["draft-failed"]);
  assert.equal(f.hub.hasOnDemandInput, false);
});

test("a later draft keeps its own deadline after the first draft is delivered", async () => {
  const f = fixture();
  f.draft();
  f.hub.write(enter);
  f.setTime(500);
  f.draft(paste("another draft"));
  f.start();
  f.setTime(750);
  f.data();
  f.timeout(waitMs);
  assert.equal(f.hub.hasOnDemandInput, true);
  f.timeout();
  f.data(echo);
  await Promise.resolve();
  assert.deepEqual(f.writes, [paste("a draft")]);
  assert.deepEqual(f.delivered, [750]);
  assert.deepEqual(f.failed, [["wait-timeout", waitMs]]);
  assert.deepEqual(f.notices, ["input-discarded", "draft-failed"]);
});

for (const reason of ["timeout", "session stop"]) {
  test(`${reason} reports discarded keys after a delivered draft`, async () => {
    const f = fixture();
    f.draft();
    f.hub.write(enter);
    f.start();
    f.data();
    if (reason === "timeout") f.timeout();
    else f.hub.stopSession();
    f.data(echo);
    await Promise.resolve();
    assert.deepEqual(f.writes, [paste("a draft")]);
    assert.deepEqual(f.delivered, [0]);
    assert.deepEqual(f.failed, []);
    assert.equal(f.notices.at(-1), "input-discarded");
    assert.equal(f.hub.hasOnDemandInput, false);
  });
}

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

test("a draft outlives the repair deadline and reaches the ordinary launch once", async () => {
  using state = orchestratorFixture("concierge-draft-repair-deadline-");
  const f = fixture(true, true);
  const stop = new AbortController();
  const repairWaiting = Promise.withResolvers<void>();
  const slotAvailable = Promise.withResolvers<void>();
  let repairDeadline: (() => void) | undefined;
  let launches = 0;
  const controller = createOnDemandConcierge({
    terminal: f.hub,
    store: state.store,
    signal: stop.signal,
    initialResume: true,
    idleMs: 10 * 60_000,
    schedule(poll, ms) {
      if (ms === 2 * 60_000) repairDeadline = poll;
      return () => {
        if (repairDeadline === poll) repairDeadline = undefined;
      };
    },
    async launch(session) {
      switch (++launches) {
        case 1:
          return { outcome: "failed", exitCode: null };
        case 2: {
          const aborted = Promise.withResolvers<void>();
          session.signal.addEventListener("abort", () => aborted.resolve(), {
            once: true,
          });
          f.hub.setVmWait({
            detail: "The shared VM job slot is busy.",
            runningActors: ["Executor"],
          });
          repairWaiting.resolve();
          await aborted.promise;
          return { outcome: "cancelled", exitCode: null };
        }
        default:
          await slotAvailable.promise;
          session.signal.throwIfAborted();
          f.start(session.onTerminalReady);
          f.data();
          f.data(echo);
          return { outcome: "ok", exitCode: 0 };
      }
    },
  });
  try {
    assert.equal(controller.start(), undefined);
    await controller.close();
    assert.equal(controller.repair.available(), true);
    const repaired = controller.repair.restart("repair-fixture");
    await repairWaiting.promise;
    f.setTime(60_000);
    f.draft();

    f.timeout(2 * 60_000);
    assert.ok(repairDeadline);
    repairDeadline();
    assert.equal(await repaired, false);
    assert.equal(launches, 3);
    assert.deepEqual(f.hub.draftQueue.drafts, ["a draft"]);
    assert.deepEqual(f.failed, []);

    f.timeout(10 * 60_000);
    slotAvailable.resolve();
    await controller.close();
    assert.deepEqual(f.writes, [paste("a draft")]);
    assert.deepEqual(f.delivered, [9 * 60_000]);
    assert.deepEqual(f.failed, []);
    const starts = state.store
      .listEvents({ limit: 10 })
      .filter(({ kind }) => kind === "concierge.on-demand-start");
    assert.deepEqual(
      starts.map(({ data }) => data),
      [
        { resume: true },
        { resume: true, origin: "repair", repairExecutionId: "repair-fixture" },
        { resume: true },
      ],
    );
  } finally {
    stop.abort();
    slotAvailable.resolve();
    await controller.close();
  }
});

test("a draft queued during v2 lifetime cleanup wakes the replacement terminal", async () => {
  using state = orchestratorFixture("concierge-draft-lifetime-");
  const f = fixture();
  const stop = new AbortController();
  const ending = Promise.withResolvers<void>();
  const expired = Promise.withResolvers<void>();
  const replacementReady = Promise.withResolvers<void>();
  const controller = createOnDemandConcierge({
    terminal: f.hub,
    store: state.store,
    signal: stop.signal,
    idleMs: 60_000,
    async launch(session) {
      f.start(session.onTerminalReady);
      f.data();
      if (!session.resume) {
        session.onTerminalEnded();
        ending.resolve();
        await expired.promise;
        return { outcome: "failed", code: "lifetime-expired", exitCode: null };
      }
      replacementReady.resolve();
      return { outcome: "ok", exitCode: 0 };
    },
  });
  try {
    assert.equal(controller.start(), undefined);
    await ending.promise;
    f.draft();
    assert.deepEqual(f.hub.draftQueue, {
      drafts: ["a draft"],
      phase: "restarting",
    });
    expired.resolve();
    await replacementReady.promise;
    await controller.close();
    assert.deepEqual(f.writes, [paste("a draft")]);
    assert.deepEqual(f.delivered, [0]);
    assert.deepEqual(f.failed, []);
  } finally {
    stop.abort();
    expired.resolve();
    await controller.close();
  }
});

test("queued input updates activity and defers on-demand idle shutdown", async () => {
  using state = orchestratorFixture("concierge-queued-idle-");
  const f = fixture();
  const stop = new AbortController();
  let now = 0;
  let idlePoll: (() => void) | undefined;
  let idleDelay: number | undefined;
  let sessionSignal: AbortSignal | undefined;
  const controller = createOnDemandConcierge({
    terminal: f.hub,
    store: state.store,
    signal: stop.signal,
    idleMs: 100,
    now: () => now,
    schedule(poll, ms) {
      idlePoll = poll;
      idleDelay = ms;
      return () => {
        idlePoll = undefined;
      };
    },
    async launch(session) {
      sessionSignal = session.signal;
      f.start(session.onTerminalReady);
      await new Promise<void>((resolve) =>
        session.signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      return { outcome: "cancelled", exitCode: null };
    },
  });
  try {
    assert.equal(controller.start(), undefined);
    await Promise.resolve();
    assert.equal(idleDelay, 100);
    now = 75;
    f.setTime(now);
    f.draft();
    assert.equal(f.hub.activity.lastInputAt, 75);

    now = 100;
    idlePoll!();
    assert.equal(idleDelay, 75);
    now = 175;
    idlePoll!();
    assert.equal(idleDelay, 100);
    assert.equal(sessionSignal?.aborted, false);
    assert.equal(controller.status().state, "running");

    f.setTime(now);
    f.data();
    assert.deepEqual(f.writes, [paste("a draft")]);
    now = 275;
    idlePoll!();
    assert.equal(sessionSignal?.aborted, true);
  } finally {
    stop.abort();
    await controller.close();
  }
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

test("a new Concierge conversation discards drafts and keys queued before the reset", async () => {
  using state = orchestratorFixture("concierge-draft-new-session-");
  const f = fixture();
  const starting = Promise.withResolvers<AbortSignal>();
  const cleaned = Promise.withResolvers<void>();
  const fresh = Promise.withResolvers<void>();
  let launches = 0;
  const controller = createOnDemandConcierge({
    terminal: f.hub,
    store: state.store,
    signal: new AbortController().signal,
    idleMs: 60_000,
    async launch(session) {
      if (++launches === 1) {
        starting.resolve(session.signal);
        await cleaned.promise;
        return { outcome: "cancelled", exitCode: null };
      }
      f.start(session.onTerminalReady);
      f.data();
      session.onTerminalEnded();
      fresh.resolve();
      return { outcome: "ok", exitCode: 0 };
    },
  });
  assert.equal(controller.start(), undefined);
  const oldSignal = await starting.promise;
  assert.deepEqual(
    draftToConcierge(state.store, f.hub, f.client, { text: "draft" }),
    { result: { characters: 5, queued: true } },
  );
  f.hub.write(enter);
  f.setTime(100);
  assert.equal(controller.newSession(), undefined);
  assert.equal(oldSignal.aborted, true);
  assert.equal(f.hub.hasOnDemandInput, false);
  assert.deepEqual(f.writes, []);
  const nextInput = Buffer.from("For the new conversation");
  f.hub.write(nextInput);
  cleaned.resolve();
  await fresh.promise;
  await controller.close();

  assert.deepEqual(f.writes, [nextInput]);
  assert.equal(f.hub.hasOnDemandInput, false);
  assert.ok(f.notices.includes("draft-failed"));
  const events = state.store.listEvents({ limit: 10 });
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "concierge.new-session")?.data,
    { discardedDrafts: 1 },
  );
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "concierge.draft-failed")?.data,
    { reason: "new-session" },
  );
});

test("a rejected fresh launch discards input queued after a Concierge reset", async () => {
  using state = orchestratorFixture("concierge-draft-reset-launch-failure-");
  const f = fixture();
  const firstLaunched = Promise.withResolvers<void>();
  const cleanup = Promise.withResolvers<void>();
  const freshLaunched = Promise.withResolvers<void>();
  const fresh = Promise.withResolvers<never>();
  let launches = 0;
  const controller = createOnDemandConcierge({
    terminal: f.hub,
    store: state.store,
    signal: new AbortController().signal,
    idleMs: 60_000,
    async launch() {
      if (++launches === 1) {
        firstLaunched.resolve();
        await cleanup.promise;
        return { outcome: "cancelled", exitCode: null };
      }
      freshLaunched.resolve();
      return fresh.promise;
    },
  });
  assert.equal(controller.start(), undefined);
  await firstLaunched.promise;
  assert.equal(controller.newSession(), undefined);
  assert.deepEqual(
    draftToConcierge(state.store, f.hub, f.client, { text: "draft" }),
    { result: { characters: 5, queued: true } },
  );
  f.hub.write(enter);
  cleanup.resolve();
  await freshLaunched.promise;
  assert.equal(f.hub.hasOnDemandInput, true);
  fresh.reject(new Error("launch failed"));
  await controller.close();

  assert.deepEqual(f.writes, []);
  assert.equal(launches, 2);
  assert.equal(f.hub.hasOnDemandInput, false);
  assert.equal(controller.status().errorCode, "concierge-start-failed");
  assert.deepEqual(f.notices, [
    "concierge-new-session",
    "concierge-idle",
    "draft-failed",
  ]);
  assert.partialDeepStrictEqual(
    state.store
      .listEvents({ limit: 10 })
      .find(({ kind }) => kind === "concierge.draft-failed")?.data,
    { reason: "terminal-stopped" },
  );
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
