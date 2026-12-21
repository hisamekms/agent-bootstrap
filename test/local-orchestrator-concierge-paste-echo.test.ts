import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { createConciergeTerminalHub } from "../src/local-orchestrator/concierge-terminal.ts";

const directory = new URL("./fixtures/claude-code-paste/", import.meta.url);
const signalId = "abcdefghijklmnopabcdefghijklmnop";

type Capture = {
  cols: number;
  rows: number;
  pasted: string;
  startup: string;
  echo: string;
  afterInterrupt: string;
};

function capture(name: string): Capture {
  return JSON.parse(readFileSync(new URL(name, directory), "utf8"));
}

function terminal(fixture: Capture) {
  const hub = createConciergeTerminalHub({ managed: true });
  const writes: string[] = [];
  hub.start({
    terminal: {
      write(data) {
        writes.push(Buffer.from(data).toString());
      },
      resize() {},
    },
    finished: new Promise(() => {}),
  });
  hub.resize(fixture.cols, fixture.rows);
  hub.data(Buffer.from(fixture.startup));
  return { hub, writes };
}

const idleCaptures = readdirSync(directory).filter((name) =>
  /^idle-.*\.json$/u.test(name),
);
assert.ok(idleCaptures.length);

for (const name of idleCaptures) {
  const fixture = capture(name);
  const echo = Buffer.from(fixture.echo);
  for (const chunkSize of [echo.length, 1, 7]) {
    test(`${name} verifies the echo delivered in ${chunkSize}-byte chunks`, () => {
      const { hub, writes } = terminal(fixture);
      assert.equal(hub.canPasteLifecycleSignal, true);
      hub.pasteLifecycleSignal(signalId, () => true);
      assert.deepEqual(writes, [fixture.pasted]);
      for (let offset = 0; offset < echo.length; offset += chunkSize)
        hub.data(echo.subarray(offset, offset + chunkSize));
      assert.equal(hub.lifecycleSignalVerification(), "echoed");
      hub.submitLifecycleSignal();
      assert.deepEqual(writes, [fixture.pasted, "\r"]);
    });
  }

  test(`${name} invalidates its verified echo after interruption`, () => {
    const { hub, writes } = terminal(fixture);
    hub.pasteLifecycleSignal(signalId, () => true);
    hub.data(echo);
    assert.equal(hub.lifecycleSignalVerification(), "echoed");
    hub.data(Buffer.from(fixture.afterInterrupt));
    assert.equal(hub.lifecycleSignalVerification(), "waiting");
    hub.abortLifecycleSignal(true);
    assert.deepEqual(writes, [fixture.pasted]);
  });

  test(`${name} reports a response after a live OSC 0 title leaves and returns to waiting`, () => {
    const { hub } = terminal(fixture);
    const notices: string[] = [];
    const replay = hub.attach((event) => {
      if (event.method === "concierge.notice") notices.push(event.params.code);
    });
    assert.equal(Buffer.from(replay, "base64").includes("\x1b]0;"), false);
    const waiting = fixture.startup.split("\x1b]0;")[1]?.split("\x07")[0];
    assert.ok(typeof waiting === "string" && waiting.startsWith("✳"));
    const title = (text: string) => `\x1b]0;${text}\x07`;
    const data = (text: string) => hub.data(Buffer.from(text));
    function splitTitle(text: string) {
      for (const byte of Buffer.from(title(text))) hub.data(Buffer.of(byte));
    }

    hub.resize(100, 30);
    data(fixture.startup);
    data(title(waiting));
    data("✶ Thinking…");
    data("\x1b]9;4;3;\x07\x1b]9;4;0;\x07");
    assert.deepEqual(notices, []);

    splitTitle("⠋ Claude Code");
    data(title("⠙ Claude Code"));
    assert.deepEqual(notices, ["response-started"]);
    splitTitle(waiting);
    data(title(waiting));
    assert.deepEqual(notices, ["response-started", "response-finished"]);
  });
}

const idle = capture("idle-120x36.json");
const sync = capture("idle-120x36-sync.json");

test("the first waiting title after startup does not complete a response", () => {
  const hub = createConciergeTerminalHub({ managed: true });
  const notices: string[] = [];
  hub.attach((event) => {
    if (event.method === "concierge.notice") notices.push(event.params.code);
  });
  hub.start(
    { terminal: { write() {}, resize() {} }, finished: new Promise(() => {}) },
    () => hub.data(Buffer.from("\x1b]0;Starting Claude Code\x07")),
  );
  hub.data(Buffer.from(idle.startup));
  assert.deepEqual(notices, []);
});

for (const progressFirst of [true, false]) {
  test(`the first response after recycle finishes once via ${progressFirst ? "OSC progress" : "the waiting title"}`, () => {
    const { hub } = terminal(idle);
    const notices: string[] = [];
    hub.attach((event) => {
      if (event.method === "concierge.notice") notices.push(event.params.code);
    });
    hub.beginRecycle();
    hub.start({
      terminal: { write() {}, resize() {} },
      finished: new Promise(() => {}),
    });
    hub.finishRecycle();
    const busy = "\x1b]0;⠋ Claude Code\x07";
    const waiting = "\x1b]0;✳ Claude Code\x07";
    const progress = "\x1b]9;4;0;\x1b\\";
    const data = (value: string) => {
      for (const byte of Buffer.from(value)) hub.data(Buffer.of(byte));
    };
    data(busy);
    data("\x1b]9;4;3;\x07");
    const start = ["recycle-started", "recycle-finished", "response-started"];
    assert.deepEqual(notices, start);
    data(progressFirst ? progress : waiting);
    assert.deepEqual(notices, [...start, "response-finished"]);
    if (progressFirst) data(busy);
    data(progressFirst ? waiting : progress);
    assert.deepEqual(notices, [...start, "response-finished"]);

    data(busy + "\x1b]9;4;0\x07" + waiting);
    assert.deepEqual(notices, [
      ...start,
      "response-finished",
      "response-started",
      "response-finished",
    ]);
    const replay = Buffer.from(
      hub.attach(() => {}),
      "base64",
    );
    assert.equal(replay.includes("\x1b]"), false);
  });
}

test("assistant text above a narrow input box still allows Enter", () => {
  const fixture = capture("idle-50x36.json");
  const { hub, writes } = terminal(fixture);
  hub.data(
    Buffer.from("\x1b[4;1HDo you want another example?\r\n1. foo\x1b[7;3H"),
  );
  assert.equal(hub.canPasteLifecycleSignal, true);
  hub.pasteLifecycleSignal(signalId, () => true);
  hub.data(Buffer.from(fixture.echo));
  assert.equal(hub.lifecycleSignalVerification(), "echoed");
  hub.submitLifecycleSignal();
  assert.deepEqual(writes, [fixture.pasted, "\r"]);
});

test("a missing box waits even with an old assistant question above it", () => {
  const { hub, writes } = terminal(idle);
  hub.data(Buffer.from("\x1b[5;1HWould you like me to continue?\x1b[7;3H"));
  hub.pasteLifecycleSignal(signalId, () => true);
  hub.data(Buffer.from("\x1b[6;1H\x1b[J"));
  assert.equal(hub.lifecycleSignalVerification(), "waiting");
  assert.throws(() => hub.submitLifecycleSignal(), /not verified/);
  assert.deepEqual(writes, [idle.pasted]);
});

test("unsupported CSI blocks paste and reports the screen reason", () => {
  const { hub, writes } = terminal(idle);
  hub.data(Buffer.from("\x1b[?2026h\x1b[5b"));
  assert.equal(hub.lifecycleSignalBlock, "screen-untrusted");
  assert.equal(hub.screenUntrustedReason, "unsupported-control");
  assert.equal(hub.canPasteLifecycleSignal, false);
  assert.deepEqual(writes, []);
});

const variations = [
  [
    "different signal ID",
    idle,
    idle.echo.replace(signalId, "p" + signalId.slice(1)),
  ],
  ["extra text", idle, idle.echo.replace("\x1b[7m", "x\x1b[7m")],
  [
    "cursor before the end",
    idle,
    idle.echo.replace("\x1b[7m ", "\x1b[7m\x1b[1D."),
  ],
  ["two inverse cells", idle, idle.echo.replace("\x1b[7m ", "\x1b[7m  ")],
  [
    "truncated before the bottom border",
    idle,
    idle.echo.slice(0, idle.echo.indexOf("─")),
  ],
  [
    "unfinished synchronized output",
    sync,
    sync.echo.slice(0, -"\x1b[?2026l".length),
  ],
] as const;

for (const [name, fixture, echo] of variations) {
  test(`waits on ${name}`, () => {
    const { hub, writes } = terminal(fixture);
    hub.pasteLifecycleSignal(signalId, () => true);
    hub.data(Buffer.from(echo));
    assert.equal(hub.lifecycleSignalVerification(), "waiting");
    assert.throws(() => hub.submitLifecycleSignal(), /not verified/);
    hub.abortLifecycleSignal(true);
    assert.deepEqual(writes, [fixture.pasted]);
  });
}

test("recalled text blocks paste even without a tracked draft", () => {
  const { hub, writes } = terminal(idle);
  assert.equal(hub.canPasteLifecycleSignal, true);
  hub.data(Buffer.from("\x1b[113Gdraft\x1b[3G"));
  assert.equal(hub.activity.pendingDraft, false);
  assert.equal(hub.lifecycleSignalBlock, "input-not-empty");
  assert.equal(hub.canPasteLifecycleSignal, false);
  assert.deepEqual(writes, []);
});

test("resize invalidates an echoed paste and prevents submission or erase", () => {
  const { hub, writes } = terminal(idle);
  hub.pasteLifecycleSignal(signalId, () => true);
  hub.data(Buffer.from(idle.echo));
  assert.equal(hub.lifecycleSignalVerification(), "echoed");
  hub.resize(idle.cols, idle.rows + 1);
  assert.equal(hub.lifecycleSignalVerification(), "echo-unverified");
  assert.throws(() => hub.submitLifecycleSignal(), /not verified/);
  hub.abortLifecycleSignal(true);
  assert.deepEqual(writes, [idle.pasted]);
});

test("a clamped screen cannot authorize a paste even with a visible empty box", () => {
  const { hub } = terminal(idle);
  hub.resize(idle.cols, 201);
  assert.equal(hub.screenUntrustedReason, "screen-limit");
  assert.equal(hub.canPasteLifecycleSignal, false);
});

test("an unmodelled scroll region prevents submission of an exact echo", () => {
  const { hub, writes } = terminal(idle);
  hub.pasteLifecycleSignal(signalId, () => true);
  hub.data(Buffer.from(idle.echo));
  assert.equal(hub.lifecycleSignalVerification(), "echoed");
  hub.data(Buffer.from("\x1b[2;20r"));
  assert.equal(hub.lifecycleSignalVerification(), "screen-untrusted");
  assert.equal(hub.screenUntrustedReason, "scroll-region");
  assert.throws(() => hub.submitLifecycleSignal(), /not verified/);
  hub.abortLifecycleSignal(true);
  assert.deepEqual(writes, [idle.pasted]);
});

test("a MiB of display clears during a paste completes within two seconds", () => {
  const { hub } = terminal(idle);
  hub.pasteLifecycleSignal(signalId, () => true);
  const clears = Buffer.from("\x1b[2J".repeat(256 * 1024));
  const start = performance.now();
  hub.data(clears);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 2000, `display clears took ${elapsed.toFixed(0)} ms`);
  assert.equal(hub.lifecycleSignalVerification(), "echo-unverified");
});

for (const cleanup of [
  "",
  "\x1b[2K",
  "\r\n".repeat(36) + idle.startup + idle.echo,
]) {
  test(`a dialog below the input blocks Enter and erase (cleanup length ${cleanup.length})`, () => {
    const { hub, writes } = terminal(idle);
    hub.pasteLifecycleSignal(signalId, () => true);
    hub.data(Buffer.from(idle.echo));
    assert.equal(hub.lifecycleSignalVerification(), "echoed");
    // Write the words out of order so only the screen can see the marker.
    hub.data(Buffer.from("\x1b[19;8Hwant\x1b[1GDo\x1b[4Gyou" + cleanup));
    assert.equal(hub.lifecycleSignalVerification(), "dialog-marker");
    assert.throws(() => hub.submitLifecycleSignal(), /not verified/);
    hub.abortLifecycleSignal(true);
    assert.deepEqual(writes, [idle.pasted]);
  });
}

test("a full final text row allows the inverse cursor on the next input row", () => {
  const { hub, writes } = terminal(idle);
  hub.pasteLifecycleSignal(signalId, () => true);
  const text = idle.pasted.slice("\x1b[200~".length, -"\x1b[201~".length);
  const border = "─".repeat(idle.cols);
  const first = text.slice(0, idle.cols - 2);
  const last = text.slice(first.length);
  hub.data(
    Buffer.from(
      `\x1b[2J\x1b[H${border}\r\n❯\u00a0${first}\r\n\x1b[${idle.cols - last.length + 1}G${last}` +
        `\r\n  \x1b[7m \x1b[27m\r\n${border}\r\n  ⏵⏵ auto mode on`,
    ),
  );
  assert.equal(hub.lifecycleSignalVerification(), "echoed");
  hub.submitLifecycleSignal();
  assert.deepEqual(writes, [idle.pasted, "\r"]);
});

test("the raw output fallback recognizes a marker separated by CSI", () => {
  const { hub } = terminal(idle);
  hub.pasteLifecycleSignal(signalId, () => true);
  hub.data(Buffer.from(idle.echo));
  hub.data(Buffer.from("\x1b[19;1HDo\x1b[1Gyou\x1b[1Gwant"));
  assert.equal(hub.lifecycleSignalVerification(), "dialog-marker");
});

test("workspace trust wording drawn with CHA blocks paste beside a valid box", () => {
  const { hub } = terminal(idle);
  assert.equal(hub.canPasteLifecycleSignal, true);
  hub.data(Buffer.from("\x1b[19;1HQuick\x1b[7Gsafety\x1b[14Gcheck"));
  assert.equal(hub.lifecycleSignalBlock, "dialog-visible");
  assert.equal(hub.canPasteLifecycleSignal, false);
});

test("the workspace trust dialog has no safe input box", () => {
  const { hub, writes } = terminal(capture("trust-dialog-120x36.json"));
  assert.equal(hub.lifecycleSignalBlock, "input-box-missing");
  assert.equal(hub.canPasteLifecycleSignal, false);
  assert.throws(
    () => hub.pasteLifecycleSignal(signalId, () => true),
    /unavailable/,
  );
  assert.deepEqual(writes, []);
});
