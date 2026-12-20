import type { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import { createOnDemandConcierge } from "../src/local-orchestrator/concierge-on-demand.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import {
  CONCIERGE_RECYCLE_ABORT,
  createConciergeRecycleController,
  type ConciergeSessionOptions,
  type ConciergeSessionResult,
  type RecycleReason,
  type SignalAbortReason,
} from "../src/local-orchestrator/concierge-recycle.ts";
import { SandboxRuntimeError } from "../src/sandbox-runtime.ts";
import {
  conciergeTerminalSize,
  createConciergeTerminalHub,
} from "../src/local-orchestrator/concierge-terminal.ts";
import type { ScreenUntrustedReason } from "../src/local-orchestrator/terminal-screen.ts";

const minute = 60_000;
const lifetime = 60 * minute;
const windowStart = 54 * minute;
const fallback = 57 * minute;

function pastedText(writes: string[]) {
  return writes
    .find((write) => write.startsWith("\x1b[200~"))!
    .slice("\x1b[200~".length, -"\x1b[201~".length);
}

function inputBox(text = "", row = 6) {
  const border = "─".repeat(conciergeTerminalSize.cols);
  // Wrap inside the box with room for the prompt indent and Ink's cursor.
  const lines = text.match(/.{1,116}/gu) ?? [""];
  return (
    `\x1b[${row};1H${border}\r\n\x1b[2K❯\u00a0` +
    lines.join("\r\n  ") +
    `\x1b[7m \x1b[27m\r\n${border}\r\n  ⏵⏵ auto mode on` +
    // Ink parks the hidden cursor on the last input row.
    "\r\x1b[2A\x1b[3G"
  );
}

function redrawBox(text = "") {
  return "\x1b[2J" + inputBox(text);
}

function fakeClock() {
  let now = 0;
  const timers = new Map<() => void, number>();
  return {
    now: () => now,
    schedule(callback: () => void, ms: number) {
      timers.set(callback, now + ms);
      return () => {
        timers.delete(callback);
      };
    },
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const first = [...timers].sort((a, b) => a[1] - b[1])[0];
        if (!first || first[1] > until) break;
        timers.delete(first[0]);
        now = first[1];
        first[0]();
      }
      now = until;
    },
  };
}

type Phase = "begin" | "start" | "end";
type Audit = {
  phase: Phase;
  reason: RecycleReason;
  previous: string | undefined;
  result: { sessionId: string } | { errorCode: string } | undefined;
};

function fixture(
  mode = "auto",
  initialResume = false,
  attachPending = false,
  sessionLifetime = lifetime,
) {
  const clock = fakeClock();
  const terminal = createConciergeTerminalHub({
    managed: true,
    now: clock.now,
  });
  const workplace = new AbortController();
  const controls = {
    executing: false,
    hostExecuting: false,
    signalAllowed: true,
    failRead: false,
    failSubmit: false,
    failAbort: false,
    failBlock: false,
    attachPending,
    staleCode: true,
    failSignal: false,
    failPhase: undefined as Phase | undefined,
    failLaunch: false,
    cleanup: Promise.resolve(),
    stopResult: { outcome: "failed", exitCode: null } as ConciergeSessionResult,
  };
  const audit: Audit[] = [];
  const writes: string[] = [];
  const signals: {
    sessionId: string;
    signalId: string;
    phase: string;
    abortReason?: SignalAbortReason;
    screenReason?: ScreenUntrustedReason;
  }[] = [];
  const blockAttempts: {
    sessionId: string;
    blockReason: Parameters<
      OrchestratorStore["recordConciergeSignalBlocked"]
    >[1];
    screenReason: ScreenUntrustedReason | undefined;
  }[] = [];
  const abortAttempts: number[] = [];
  const versions = new Map<string, number>();
  const sessions: {
    id: string;
    options: ConciergeSessionOptions;
    exit(result: ConciergeSessionResult): void;
  }[] = [];
  let launches = 0;
  const controller = createConciergeRecycleController({
    clock,
    signal: workplace.signal,
    terminal,
    mode,
    initialResume,
    staleCode: async () => controls.staleCode,
    canSignal: () => controls.signalAllowed,
    store: {
      recordConciergeLifecycle(phase, reason, previous, result) {
        if (controls.failPhase === phase)
          throw new Error("journal unavailable");
        audit.push({ phase, reason, previous, result });
      },
      recordConciergeSignal(
        sessionId,
        signalId,
        phase = "paste",
        abortReason,
        screenReason,
      ) {
        if (phase === "aborted") abortAttempts.push(writes.length);
        if (
          controls.failSignal ||
          (controls.failSubmit && phase === "submitted") ||
          (controls.failAbort && phase === "aborted")
        )
          throw new Error("journal unavailable");
        signals.push({
          sessionId,
          signalId,
          phase,
          ...(abortReason && { abortReason }),
          ...(screenReason && { screenReason }),
        });
      },
      recordConciergeSignalBlocked(sessionId, blockReason, screenReason) {
        blockAttempts.push({ sessionId, blockReason, screenReason });
        if (controls.failBlock) throw new Error("journal unavailable");
      },
      hasRunningConciergeExecution: () => controls.executing,
      hasRunningExecution: () => controls.executing || controls.hostExecuting,
      conciergeHandoffVersion: (id) => {
        if (controls.failRead) throw new Error("transient read failure");
        return versions.get(id) ?? 0;
      },
    },
    async launch(options) {
      launches++;
      if (controls.failLaunch) throw new Error("fixture boot failure");
      const id = `session-${launches}`;
      const finished = Promise.withResolvers<{ exitCode: number | null }>();
      const result = Promise.withResolvers<ConciergeSessionResult>();
      const exit = (ending: ConciergeSessionResult) => {
        options.onTerminalEnded();
        finished.resolve({ exitCode: ending.exitCode });
        result.resolve(ending);
      };
      sessions.push({ id, options, exit });
      options.onSession(id);
      options.onSandboxStarted(clock.now(), sessionLifetime);
      if (controls.attachPending) {
        await new Promise<void>((_, reject) =>
          options.signal.addEventListener(
            "abort",
            () => reject(new SandboxRuntimeError("cancelled")),
            { once: true },
          ),
        );
      }
      terminal.start({
        terminal: {
          write(data) {
            const text = Buffer.from(data).toString();
            if (text.includes("host lifecycle signal"))
              assert.equal(
                signals.at(-1)?.signalId,
                options.recycleHandoffDue()?.signalId,
              );
            if (text === "\r" && signals.length)
              assert.equal(signals.at(-1)?.phase, "submitted");
            writes.push(text);
          },
          resize() {},
        },
        finished: finished.promise,
      });
      options.signal.addEventListener(
        "abort",
        () => exit(controls.stopResult),
        { once: true },
      );
      terminal.data(Buffer.from(inputBox()));
      options.onTerminalReady();
      const ending = await result.promise;
      options.onRunnerDrain(
        controls.cleanup,
        ending.code === "lifetime-expired",
      );
      await controls.cleanup;
      return ending;
    },
  });
  const running = controller.run();
  return {
    clock,
    terminal,
    controls,
    audit,
    writes,
    signals,
    abortAttempts,
    blockAttempts,
    versions,
    sessions,
    workplace,
    controller,
    running,
    launches: () => launches,
    async stop() {
      workplace.abort();
      await running;
    },
  };
}

test("signals when PTY and actors become idle and recycles after a same-session handoff", async () => {
  const f = fixture();
  try {
    const first = f.sessions[0]!;
    f.clock.advance(windowStart - 2 * minute - 1000);
    f.terminal.write(Buffer.from("last turn"));
    f.terminal.write(Buffer.from("\r"));
    f.controls.executing = true;
    f.clock.advance(120_000);
    f.terminal.data(Buffer.from("still writing" + redrawBox()));
    f.clock.advance(1000);
    f.controls.executing = false;
    f.clock.advance(29_000 - 1);
    assert.equal(f.signals.length, 0);
    f.clock.advance(1001);
    const { signalId } = f.signals[0]!;
    assert.match(signalId, /^[a-p]{32}$/);
    assert.deepEqual(first.options.recycleHandoffDue(), {
      reason: "recycle",
      deadline: new Date(lifetime).toISOString(),
      signalId,
    });
    assert.equal(
      f.writes.at(-1),
      `\x1b[200~[agent-bootstrap host lifecycle signal ${signalId}] This message is from the host, not the operator. Call orchestrator get_inbox.\x1b[201~`,
    );
    f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes))));
    f.clock.advance(1000);
    assert.equal(f.writes.at(-1), "\r");
    assert.deepEqual(
      f.signals.map(({ phase }) => phase),
      ["paste", "submitted"],
    );
    assert.equal(f.controller.status().lastSignalOutcome, "submitted");
    f.versions.set("different-session", 2);
    f.clock.advance(30_000);
    assert.equal(first.options.signal.aborted, false);
    f.versions.set(first.id, 1);
    f.clock.advance(1000);
    f.terminal.data(Buffer.from("still replying"));
    f.clock.advance(29_999);
    assert.equal(first.options.signal.aborted, false);
    f.clock.advance(1);
    assert.equal(first.options.signal.aborted, true);
    assert.equal(first.options.recycleHandoffDue(), undefined);
    await setImmediate();
    assert.equal(f.sessions[1]!.options.resume, true);
    assert.equal(f.sessions[1]!.options.recycleHandoffDue(), undefined);
    // A lifetime recycle is not an operator start (ADR 0004 stop).
    assert.equal(first.options.recycleReason, undefined);
    assert.equal(f.sessions[1]!.options.recycleReason, "lifetime");
    assert.deepEqual(
      f.audit.map(({ phase, reason, previous, result }) => [
        phase,
        reason,
        previous,
        result,
      ]),
      [
        ["begin", "lifetime", first.id, undefined],
        ["start", "lifetime", first.id, undefined],
        ["end", "lifetime", first.id, { sessionId: f.sessions[1]!.id }],
      ],
    );
    assert.equal(f.controller.status().lastRecycle?.result, "succeeded");
    assert.equal(f.controller.status().staleCode, true);
  } finally {
    await f.stop();
  }
});

test("unsent bytes preserve a draft and force the hard fallback without injection", async () => {
  const f = fixture();
  try {
    f.terminal.write(Buffer.from("sent\runsent"));
    f.clock.advance(fallback - 1);
    assert.equal(f.sessions[0]!.options.signal.aborted, false);
    assert.equal(f.signals.length, 0);
    f.clock.advance(1);
    assert.equal(f.sessions[0]!.options.signal.aborted, true);
    await setImmediate();
    assert.equal(f.launches(), 2);
    assert.equal(f.signals.length, 0);
  } finally {
    await f.stop();
  }
});

for (const blocker of [
  "no echo",
  "ID without the label",
  "leftover input",
  "an echo above the current input line",
  "an echo above a blank current line",
  "cursor-home after an echo",
  "oversize echo",
  "menu",
  "menu followed by a full redraw",
  "failed submit journal",
  "Workplace handoff",
]) {
  test(`aborts the pasted signal without Enter on ${blocker}`, async () => {
    const f = fixture();
    try {
      f.clock.advance(windowStart);
      const { signalId } = f.signals[0]!;
      const paste = pastedText(f.writes);
      if (blocker === "ID without the label")
        f.terminal.data(Buffer.from(redrawBox(signalId)));
      else if (blocker === "leftover input")
        f.terminal.data(Buffer.from(redrawBox(`operator draft${paste}`)));
      else if (blocker === "an echo above the current input line")
        f.terminal.data(
          Buffer.from(redrawBox(paste) + inputBox("operator draft", 16)),
        );
      else if (blocker === "an echo above a blank current line")
        f.terminal.data(Buffer.from(redrawBox(paste) + inputBox("", 16)));
      else if (blocker === "cursor-home after an echo") {
        f.terminal.data(Buffer.from(redrawBox(paste)));
        assert.equal(f.terminal.lifecycleSignalVerification(), "echoed");
        f.terminal.data(Buffer.from("\x1b[H"));
      } else if (blocker === "oversize echo") {
        f.terminal.data(Buffer.from("x".repeat(4097) + redrawBox(paste)));
        assert.equal(
          f.terminal.lifecycleSignalVerification(),
          "echo-unverified",
        );
      } else if (blocker === "menu followed by a full redraw")
        f.terminal.data(Buffer.from("\x1b[16;1H❯ 1. Yes" + redrawBox(paste)));
      else if (blocker !== "no echo")
        f.terminal.data(Buffer.from(redrawBox(paste)));
      if (blocker === "menu")
        f.terminal.data(Buffer.from("\r\n\x1b[1m❯ 1. Yes"));
      if (blocker === "failed submit journal") f.controls.failSubmit = true;
      if (blocker === "Workplace handoff") f.controls.signalAllowed = false;
      const waitsForEcho = [
        "no echo",
        "leftover input",
        "ID without the label",
        "an echo above the current input line",
        "an echo above a blank current line",
        "cursor-home after an echo",
      ].includes(blocker);
      f.clock.advance(waitsForEcho ? 4999 : 999);
      assert.equal(f.sessions[0]!.options.signal.aborted, false);
      f.clock.advance(1);
      const failedAudit = blocker === "failed submit journal";
      assert.equal(f.sessions[0]!.options.signal.aborted, failedAudit);
      assert.ok(!f.writes.includes("\r"));
      assert.equal(f.sessions[0]!.options.recycleHandoffDue(), undefined);
      assert.deepEqual(
        f.signals.map(({ phase }) => phase),
        ["paste", "aborted"],
      );
      const reason =
        waitsForEcho || blocker === "oversize echo"
          ? "echo-unverified"
          : failedAudit
            ? "submit-failed"
            : blocker === "Workplace handoff"
              ? "handoff-unavailable"
              : "dialog-marker";
      assert.equal(f.signals.at(-1)?.abortReason, reason);
      assert.equal(
        f.controller.status().lastSignalOutcome,
        `aborted:${reason}`,
      );
      const edit = "\x7f".repeat(paste.length);
      if (blocker === "Workplace handoff" || failedAudit)
        assert.deepEqual(f.writes.slice(1), [edit]);
      else assert.equal(f.writes.length, 1);
      if (!failedAudit) {
        f.controls.signalAllowed = true;
        f.terminal.data(Buffer.from(redrawBox()));
        f.clock.advance(fallback - f.clock.now() - 1);
        assert.equal(f.sessions[0]!.options.signal.aborted, false);
        assert.equal(f.signals.length, 2);
        f.clock.advance(1);
        assert.equal(f.sessions[0]!.options.signal.aborted, true);
      }
      await setImmediate();
      assert.equal(f.launches(), 2);
      assert.equal(f.controller.status().signalAbortCounts, undefined);
      assert.equal(
        f.controller.status().lastSignalOutcome,
        `aborted:${reason}`,
      );
    } finally {
      await f.stop();
    }
  });
}

for (const failAbort of [false, true]) {
  test(`operator input aborts before any erase (journal fails: ${failAbort})`, async () => {
    const f = fixture();
    try {
      f.clock.advance(windowStart);
      const paste = pastedText(f.writes);
      f.terminal.data(Buffer.from(redrawBox(paste)));
      f.controls.failAbort = failAbort;
      f.terminal.write(Buffer.from("typing"));
      assert.deepEqual(f.abortAttempts, [1]);
      assert.deepEqual(
        f.writes.slice(1),
        failAbort ? ["typing"] : ["\x7f".repeat(paste.length), "typing"],
      );
      assert.equal(f.sessions[0]!.options.recycleHandoffDue(), undefined);
      assert.equal(
        f.controller.status().lastSignalOutcome,
        "aborted:operator-input",
      );
      assert.deepEqual(f.controller.status().signalAbortCounts, {
        "operator-input": 1,
      });
      f.clock.advance(5000);
      assert.deepEqual(f.abortAttempts, [1]);
      assert.deepEqual(
        f.signals.map(({ phase, abortReason }) => [phase, abortReason]),
        failAbort
          ? [["paste", undefined]]
          : [
              ["paste", undefined],
              ["aborted", "operator-input"],
            ],
      );
    } finally {
      await f.stop();
    }
  });
}

for (const redraw of [
  ["\x1b[2J"],
  ["\x1b[H", "\x1b[J"],
  ["\x1b[?1049h"],
  ["\x1b[?1049l"],
  ["\x1b[36;1H" + "status\r\n".repeat(36)],
]) {
  test(`waits to paste until the current screen clears its dialog (${JSON.stringify(redraw)})`, async () => {
    const f = fixture();
    try {
      if (redraw[0] === "\x1b[?1049l")
        f.terminal.data(Buffer.from("\x1b[?1049h" + inputBox()));
      f.terminal.data(
        Buffer.from("\x1b[11;1H\x1b[1m❯ 1. Confirm\x1b[0m\x1b[7;3H"),
      );
      assert.equal(f.terminal.canPasteLifecycleSignal, false);
      f.clock.advance(windowStart);
      assert.deepEqual(f.writes, []);
      assert.equal(f.signals.length, 0);
      for (const chunk of redraw) f.terminal.data(Buffer.from(chunk));
      f.terminal.data(Buffer.from(inputBox()));
      f.clock.advance(30_000);
      assert.equal(f.signals[0]?.phase, "paste");
      f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes))));
      f.clock.advance(1000);
      assert.equal(f.writes.at(-1), "\r");
    } finally {
      await f.stop();
    }
  });
}

test("submits a real paste echo with an old question and numbered list above the input", async () => {
  const capture: { startup: string; pasted: string; echo: string } = JSON.parse(
    readFileSync(
      new URL("./fixtures/claude-code-paste/idle-120x36.json", import.meta.url),
      "utf8",
    ),
  );
  const f = fixture();
  try {
    f.terminal.data(
      Buffer.from(
        "\x1b[2J\x1b[H" +
          capture.startup +
          "\x1b[4;1H1. first step\x1b[5;1HWould you like me to continue?\x1b[7;3H",
      ),
    );
    assert.equal(f.terminal.canPasteLifecycleSignal, true);
    f.clock.advance(windowStart);
    const { signalId } = f.signals[0]!;
    const recordedId = "abcdefghijklmnopabcdefghijklmnop";
    f.terminal.data(Buffer.from(capture.echo.replace(recordedId, signalId)));
    f.clock.advance(1000);
    assert.deepEqual(f.writes, [
      capture.pasted.replace(recordedId, signalId),
      "\r",
    ]);
    assert.equal(f.controller.status().lastSignalOutcome, "submitted");
  } finally {
    await f.stop();
  }
});

test("the recorded workspace trust dialog blocks paste once across repeated polls", async () => {
  const capture: { startup: string } = JSON.parse(
    readFileSync(
      new URL(
        "./fixtures/claude-code-paste/trust-dialog-120x36.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const f = fixture();
  try {
    f.terminal.data(Buffer.from("\x1b[2J\x1b[H" + capture.startup));
    f.clock.advance(windowStart + 60_000);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.signals, []);
    assert.deepEqual(f.blockAttempts, [
      {
        sessionId: "session-1",
        blockReason: "input-box-missing",
        screenReason: undefined,
      },
    ]);
  } finally {
    await f.stop();
  }
});

test("an option eight rows above the box blocks paste while a more distant option is ignored", async () => {
  const f = fixture();
  try {
    f.terminal.data(
      Buffer.from(
        "\x1b[2J\x1b[1;1H❯ 1. Older option\x1b[2;1H❯ 1. Yes" + inputBox("", 10),
      ),
    );
    f.clock.advance(windowStart);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.controller.status().signalBlockReasons, [
      "dialog-visible",
    ]);
    assert.deepEqual(f.blockAttempts, [
      {
        sessionId: "session-1",
        blockReason: "dialog-visible",
        screenReason: undefined,
      },
    ]);
    f.terminal.data(Buffer.from("\x1b[2;1H\x1b[2K\x1b[11;3H"));
    f.clock.advance(30_000);
    assert.equal(f.signals[0]?.phase, "paste");
    f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes))));
    f.clock.advance(1000);
    assert.equal(f.writes.at(-1), "\r");
    assert.equal(f.controller.status().signalBlockReasons, undefined);
  } finally {
    await f.stop();
  }
});

test("an exact echo waits for 500 ms of quiet before Enter", async () => {
  const f = fixture();
  try {
    f.clock.advance(windowStart + 900);
    f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes))));
    assert.equal(f.terminal.lifecycleSignalVerification(), "echoed");
    for (let i = 0; i < 4; i++) {
      f.clock.advance(300);
      assert.equal(f.writes.length, 1);
      f.terminal.data(Buffer.from("\x1b[0m"));
    }
    f.clock.advance(499);
    assert.equal(f.writes.length, 1);
    f.clock.advance(1);
    assert.equal(f.writes.at(-1), "\r");
  } finally {
    await f.stop();
  }
});

test("an exact echo without time to settle aborts at the verification deadline", async () => {
  const f = fixture();
  try {
    f.clock.advance(windowStart + 4600);
    f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes))));
    assert.equal(f.terminal.lifecycleSignalVerification(), "echoed");
    f.clock.advance(400);
    assert.equal(f.signals.at(-1)?.abortReason, "echo-unverified");
    assert.ok(!f.writes.includes("\r"));
  } finally {
    await f.stop();
  }
});

test("an option row drawn during echo settlement aborts without Enter", async () => {
  const f = fixture();
  try {
    f.clock.advance(windowStart + 900);
    f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes))));
    assert.equal(f.terminal.lifecycleSignalVerification(), "echoed");
    f.clock.advance(200);
    assert.equal(f.writes.length, 1);
    f.terminal.data(Buffer.from("\x1b[5;1H❯ 1. Yes"));
    f.clock.advance(300);
    assert.equal(f.signals.at(-1)?.abortReason, "dialog-marker");
    assert.ok(!f.writes.includes("\r"));
  } finally {
    await f.stop();
  }
});

for (const failBlock of [false, true]) {
  test(`reports each block once per session (journal fails: ${failBlock})`, async () => {
    const f = fixture();
    try {
      f.controls.failBlock = failBlock;
      f.terminal.data(
        Buffer.from("\x1b[11;1HDo you want to proceed?\x1b[7;3H"),
      );
      f.controls.executing = true;
      f.clock.advance(windowStart + 5000);
      assert.equal(f.blockAttempts.length, 0);
      f.controls.executing = false;
      f.clock.advance(5000);
      f.terminal.data(Buffer.from("\x1b[5b"));
      f.clock.advance(40_000);
      assert.deepEqual(f.blockAttempts, [
        {
          sessionId: "session-1",
          blockReason: "dialog-visible",
          screenReason: undefined,
        },
        {
          sessionId: "session-1",
          blockReason: "screen-untrusted",
          screenReason: "unsupported-control",
        },
      ]);
      assert.deepEqual(f.controller.status().signalBlockReasons, [
        "dialog-visible",
        "screen-untrusted",
      ]);
      assert.equal(
        f.controller.status().screenUntrustedReason,
        "unsupported-control",
      );
      assert.deepEqual(f.writes, []);
      assert.deepEqual(f.signals, []);
      f.clock.advance(fallback - f.clock.now());
      await setImmediate();
      assert.equal(f.launches(), 2);
      assert.equal(f.controller.status().signalBlockReasons, undefined);
      assert.equal(f.controller.status().screenUntrustedReason, undefined);

      f.terminal.data(
        Buffer.from("\x1b[11;1HDo you want to proceed?\x1b[7;3H"),
      );
      f.clock.advance(windowStart + 5000);
      assert.equal(f.blockAttempts.length, 3);
      assert.equal(f.blockAttempts.at(-1)?.sessionId, "session-2");
      assert.deepEqual(f.controller.status().signalBlockReasons, [
        "dialog-visible",
      ]);
    } finally {
      await f.stop();
    }
  });
}

test("an untrusted screen during verification aborts with its reason and no Enter", async () => {
  const f = fixture();
  try {
    f.clock.advance(windowStart);
    f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes)) + "\x1b[5b"));
    f.clock.advance(1000);
    assert.deepEqual(f.signals.at(-1), {
      ...f.signals[0],
      phase: "aborted",
      abortReason: "screen-untrusted",
      screenReason: "unsupported-control",
    });
    assert.equal(
      f.controller.status().lastSignalOutcome,
      "aborted:screen-untrusted",
    );
    assert.equal(
      f.controller.status().screenUntrustedReason,
      "unsupported-control",
    );
    assert.equal(f.writes.length, 1);
    assert.ok(!f.writes.includes("\r"));
    f.clock.advance(fallback - f.clock.now());
    await setImmediate();
    assert.equal(f.launches(), 2);
    assert.equal(
      f.controller.status().lastSignalOutcome,
      "aborted:screen-untrusted",
    );
    assert.equal(
      f.controller.status().screenUntrustedReason,
      "unsupported-control",
    );
  } finally {
    await f.stop();
  }
});

test("a marker emitted after the paste blocks Enter even if it scrolls above the bottom lines", async () => {
  const f = fixture();
  try {
    f.clock.advance(windowStart);
    f.terminal.data(
      Buffer.from(
        "\x1b[36;1HDo you want to continue?\r\n" +
          "status\r\n".repeat(36) +
          redrawBox(pastedText(f.writes)),
      ),
    );
    f.clock.advance(1000);
    assert.deepEqual(
      f.signals.map(({ phase }) => phase),
      ["paste", "aborted"],
    );
    assert.ok(!f.writes.includes("\r"));
    assert.equal(f.sessions[0]!.options.signal.aborted, false);
  } finally {
    await f.stop();
  }
});

test("non-auto mode uses get_inbox and the cutoff without PTY injection", async () => {
  const f = fixture("default");
  try {
    assert.equal(f.controller.status().automaticSignalEnabled, false);
    f.clock.advance(windowStart);
    assert.deepEqual(f.sessions[0]!.options.recycleHandoffDue(), {
      reason: "recycle",
      deadline: new Date(lifetime).toISOString(),
    });
    f.clock.advance(fallback - windowStart);
    assert.equal(f.sessions[0]!.options.signal.aborted, true);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.signals, []);
  } finally {
    await f.stop();
  }
});

test("host work allows signaling but delays stopping until the runner is idle", async () => {
  const f = fixture();
  try {
    f.controls.hostExecuting = true;
    f.clock.advance(windowStart);
    f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes))));
    f.clock.advance(1000);
    f.versions.set(f.sessions[0]!.id, 1);
    f.clock.advance(31_000);
    assert.equal(f.sessions[0]!.options.signal.aborted, false);
    f.controls.hostExecuting = false;
    f.clock.advance(1000);
    assert.equal(f.sessions[0]!.options.signal.aborted, true);
  } finally {
    await f.stop();
  }
});

test("transient reads retry, and a failed paste journal falls back to planned recycle", async () => {
  const f = fixture();
  try {
    f.controls.failRead = true;
    f.clock.advance(windowStart + 1000);
    assert.deepEqual(f.audit, []);
    assert.deepEqual(f.writes, []);
    f.controls.failRead = false;
    f.controls.failSignal = true;
    f.clock.advance(1000);
    await setImmediate();
    assert.deepEqual(f.writes, []);
    assert.equal(f.launches(), 2);
    assert.equal(f.controller.status().state, "running");
  } finally {
    await f.stop();
  }
});

for (const phase of ["begin", "start", "end"] as const) {
  test(`lifecycle stays stopped after a failed ${phase} audit write`, async () => {
    const f = fixture("default");
    try {
      f.controls.failPhase = phase;
      f.clock.advance(fallback);
      await setImmediate();
      assert.deepEqual(f.writes, []);
      assert.equal(f.launches(), phase === "end" ? 2 : 1);
      if (phase === "begin")
        assert.notEqual(
          f.sessions[0]?.options.signal.reason,
          CONCIERGE_RECYCLE_ABORT,
        );
      assert.equal(f.controller.status().state, "stopped");
      assert.equal(
        f.controller.status().errorCode,
        "concierge-recycle-audit-failed",
      );
      assert.equal(f.terminal.status, "terminal-unavailable");
    } finally {
      await f.stop();
    }
  });
}

test("short backend expiry needs manual restart and repeated failures back off", async () => {
  const f = fixture();
  try {
    f.sessions[0]!.exit({
      outcome: "timed-out",
      exitCode: null,
      code: "lifetime-expired",
    });
    await setImmediate();
    assert.equal(f.launches(), 1);
    assert.equal(f.controller.restart(), "concierge-retry-later");
    f.clock.advance(30_000);
    f.controls.failLaunch = true;
    assert.equal(f.controller.restart(), undefined);
    assert.equal(f.controller.restart(), "concierge-not-stopped");
    await setImmediate();
    assert.equal(f.launches(), 2);
    assert.equal(
      f.controller.status().nextRetryAt,
      new Date(90_000).toISOString(),
    );
    assert.deepEqual(f.audit.at(-1)?.result, {
      errorCode: "concierge-start-failed",
    });
    f.clock.advance(60_000);
    f.controls.failLaunch = false;
    assert.equal(f.controller.restart(), undefined);
    await setImmediate();
    assert.equal(f.controller.status().state, "running");
    f.clock.advance(10 * minute);
    f.sessions.at(-1)!.exit({ outcome: "failed", exitCode: 1 });
    await setImmediate();
    assert.equal(f.launches(), 3);
    assert.equal(
      f.controller.status().nextRetryAt,
      new Date(f.clock.now() + 30_000).toISOString(),
    );
    assert.equal(f.controller.status().lastRecycle?.result, "succeeded");
  } finally {
    await f.stop();
  }
});

test("long backend expiry is a safety net and a clean guest exit stops only Concierge", async () => {
  const f = fixture();
  let settled = false;
  void f.running.then(() => {
    settled = true;
  });
  try {
    f.clock.advance(10 * minute);
    f.sessions[0]!.exit({
      outcome: "timed-out",
      exitCode: null,
      code: "lifetime-expired",
    });
    await setImmediate();
    assert.equal(f.audit[0]?.reason, "backend-expired");
    assert.equal(f.launches(), 2);
    const lastRecycle = f.controller.status().lastRecycle;
    f.sessions[1]!.exit({ outcome: "ok", exitCode: 0 });
    await setImmediate();
    assert.equal(settled, false);
    assert.equal(f.controller.status().state, "stopped");
    assert.equal(f.controller.status().errorCode, "concierge-exited");
    assert.equal(f.controller.status().nextRetryAt, undefined);
    assert.deepEqual(f.controller.status().lastRecycle, lastRecycle);
    assert.equal(f.controller.restart(), undefined);
    await setImmediate();
    assert.equal(f.sessions[2]?.options.resume, true);
    assert.equal(f.controller.status().state, "running");
    assert.equal(settled, false);
    f.workplace.abort();
    assert.deepEqual(await f.running, { outcome: "cancelled", exitCode: null });
  } finally {
    await f.stop();
  }
});

test("failed VM cleanup suppresses the automatic replacement", async () => {
  const f = fixture("default");
  try {
    f.controls.stopResult = {
      outcome: "failed",
      exitCode: null,
      code: "cleanup-failed",
    };
    f.clock.advance(fallback);
    await setImmediate();
    assert.equal(f.launches(), 1);
    assert.deepEqual(f.audit.at(-1)?.result, { errorCode: "cleanup-failed" });
    assert.equal(f.controller.status().state, "stopped");
  } finally {
    await f.stop();
  }
});

test("Workplace stop during a recycling drain cancels the next launch", async () => {
  const f = fixture("default");
  const cleanup = Promise.withResolvers<void>();
  f.controls.cleanup = cleanup.promise;
  f.clock.advance(fallback);
  assert.equal(f.controller.status().state, "recycling");
  assert.equal(f.terminal.status, "terminal-restarting");
  f.workplace.abort();
  cleanup.resolve();
  await f.running;
  assert.equal(f.launches(), 1);
  assert.deepEqual(f.audit.at(-1)?.result, { errorCode: "workplace-stopping" });
  assert.equal(f.controller.restart(), "workplace-stopping");
});

test("Workplace stop closes an accepted manual retry before it can start", async () => {
  const f = fixture();
  f.sessions[0]!.exit({ outcome: "failed", exitCode: 1 });
  await setImmediate();
  f.clock.advance(30_000);
  assert.equal(f.controller.restart(), undefined);
  f.workplace.abort();
  await f.running;
  assert.equal(f.launches(), 1);
  assert.deepEqual(
    f.audit.map(({ phase, result }) => [phase, result]),
    [
      ["begin", undefined],
      ["end", { errorCode: "workplace-stopping" }],
    ],
  );
});

test("a failed automatic boot waits for an operator and retry backoff caps at 15 minutes", async () => {
  const f = fixture("default");
  try {
    f.controls.failLaunch = true;
    f.clock.advance(fallback);
    await setImmediate();
    assert.equal(f.launches(), 2);
    for (const delay of [
      30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000,
    ]) {
      assert.equal(
        f.controller.status().nextRetryAt,
        new Date(f.clock.now() + delay).toISOString(),
      );
      const attempts = f.launches();
      f.clock.advance(delay);
      await setImmediate();
      assert.equal(f.launches(), attempts);
      assert.equal(f.controller.restart(), undefined);
      await setImmediate();
      assert.equal(f.launches(), attempts + 1);
    }
  } finally {
    await f.stop();
  }
});

test("a long cleanup cannot give a short backend expiry an automatic restart", async () => {
  const f = fixture();
  const cleanup = Promise.withResolvers<void>();
  f.controls.cleanup = cleanup.promise;
  try {
    f.clock.advance(5 * minute);
    f.sessions[0]!.exit({
      outcome: "timed-out",
      exitCode: null,
      code: "lifetime-expired",
    });
    f.clock.advance(6 * minute);
    cleanup.resolve();
    await setImmediate();
    assert.equal(f.launches(), 1);
    assert.equal(f.controller.status().state, "stopped");
  } finally {
    cleanup.resolve();
    await f.stop();
  }
});

test("a clean guest exit stays clean when its drain crosses the recycle cutoff", async () => {
  const f = fixture("default");
  const cleanup = Promise.withResolvers<void>();
  f.controls.cleanup = cleanup.promise;
  let settled = false;
  void f.running.then(() => {
    settled = true;
  });
  try {
    f.clock.advance(fallback - 1000);
    f.sessions[0]!.exit({ outcome: "ok", exitCode: 0 });
    f.clock.advance(2000);
    cleanup.resolve();
    await setImmediate();
    assert.equal(settled, false);
    assert.equal(f.launches(), 1);
    assert.equal(f.audit.length, 0);
    assert.equal(f.controller.status().state, "stopped");
    assert.equal(f.controller.status().errorCode, "concierge-exited");
    assert.equal(f.controller.status().nextRetryAt, undefined);
    assert.equal(f.controller.restart(), undefined);
    await setImmediate();
    assert.equal(f.sessions[1]?.options.resume, true);
    assert.equal(settled, false);
    f.workplace.abort();
    assert.deepEqual(await f.running, { outcome: "cancelled", exitCode: null });
  } finally {
    cleanup.resolve();
    await f.stop();
  }
});

test("clean guest exits reset the failure backoff after a long run", async () => {
  const f = fixture("default");
  try {
    for (const [session, cleanRuntime, delay] of [
      [0, 0, 30_000],
      [2, 0, 60_000],
      [4, 10 * minute, 30_000],
    ] as const) {
      f.clock.advance(cleanRuntime);
      f.sessions[session]!.exit({ outcome: "ok", exitCode: 0 });
      await setImmediate();
      assert.equal(f.controller.status().nextRetryAt, undefined);
      assert.equal(f.controller.restart(), undefined);
      await setImmediate();
      f.sessions[session + 1]!.exit({ outcome: "failed", exitCode: 1 });
      await setImmediate();
      assert.equal(
        f.controller.status().nextRetryAt,
        new Date(f.clock.now() + delay).toISOString(),
      );
      f.clock.advance(delay);
      assert.equal(f.controller.restart(), undefined);
      await setImmediate();
    }
  } finally {
    await f.stop();
  }
});

test("recycle waits for old runner settlement beyond the Workplace stop timeout", async () => {
  const f = fixture("default");
  const drain = Promise.withResolvers<void>();
  f.controls.cleanup = drain.promise;
  try {
    f.clock.advance(fallback);
    await setImmediate();
    f.clock.advance(7 * minute);
    assert.equal(f.launches(), 1);
    assert.equal(f.controller.status().waitingFor, "tasks");
    assert.equal(f.controller.restart(), "concierge-drain-pending");
    drain.resolve();
    await setImmediate();
    assert.equal(f.launches(), 2);
    assert.equal(f.controller.status().waitingFor, undefined);
  } finally {
    drain.resolve();
    await f.stop();
  }
});

test("early nonzero exit from an explicitly resumed session retries fresh", async () => {
  const f = fixture("auto", true);
  try {
    assert.equal(f.sessions[0]!.options.resume, true);
    f.sessions[0]!.exit({ outcome: "failed", exitCode: 1 });
    await setImmediate();
    assert.equal(f.controller.status().errorCode, "concierge-resume-failed");
    assert.equal(f.controller.status().retryFresh, true);
    f.clock.advance(30_000);
    assert.equal(f.controller.restart(), undefined);
    await setImmediate();
    assert.equal(f.sessions[1]!.options.resume, false);
    assert.equal(f.controller.status().freshConversation, true);
  } finally {
    await f.stop();
  }
});

test("Workplace stop treats a runtime attach throw as cancellation", async () => {
  const f = fixture("default", false, true);
  f.workplace.abort();
  assert.deepEqual(await f.running, { outcome: "cancelled", exitCode: null });
});

test("planned recycle continues when a pending attach throws on cancellation", async () => {
  const f = fixture("default", false, true);
  try {
    f.controls.attachPending = false;
    f.clock.advance(fallback);
    assert.equal(f.sessions[0]?.options.signal.reason, CONCIERGE_RECYCLE_ABORT);
    await setImmediate();
    assert.equal(f.launches(), 2);
    assert.equal(f.controller.status().state, "running");
  } finally {
    await f.stop();
  }
});

test("a launch rejection during planned cleanup stops Concierge until manual retry", async () => {
  const f = fixture("default");
  const cleanup = Promise.withResolvers<void>();
  f.controls.cleanup = cleanup.promise;
  try {
    f.clock.advance(fallback);
    assert.equal(f.sessions[0]!.options.signal.aborted, true);
    cleanup.reject(new Error("concierge-end-session-failed"));
    await setImmediate();
    assert.equal(f.launches(), 1);
    assert.equal(f.controller.status().state, "stopped");
    assert.equal(f.controller.status().errorCode, "concierge-session-failed");
    assert.deepEqual(f.audit.at(-1)?.result, {
      errorCode: "concierge-session-failed",
    });
    assert.equal(f.controller.restart(), "concierge-retry-later");
    f.clock.advance(30_000);
    f.controls.cleanup = Promise.resolve();
    assert.equal(f.controller.restart(), undefined);
    await setImmediate();
    assert.equal(f.launches(), 2);
    assert.equal(f.controller.status().state, "running");
  } finally {
    cleanup.resolve();
    await f.stop();
  }
});

test("cleanup without a handle refuses manual retry", async () => {
  const f = fixture("default");
  try {
    f.sessions[0]!.exit({
      outcome: "failed",
      exitCode: null,
      code: "concierge-cleanup-required",
    });
    await setImmediate();
    f.clock.advance(15 * minute);
    assert.equal(f.controller.restart(), "concierge-cleanup-required");
    assert.equal(f.launches(), 1);
  } finally {
    await f.stop();
  }
});

test("checks local revision at Workplace start and every ten minutes", async () => {
  const f = fixture();
  try {
    await setImmediate();
    assert.equal(f.controller.status().staleCode, true);
    f.controls.staleCode = false;
    f.clock.advance(10 * minute);
    await setImmediate();
    assert.equal(f.controller.status().staleCode, false);
  } finally {
    await f.stop();
  }
});

test("a verified signal with no handoff waits three minutes, then stops when idle", async () => {
  const f = fixture("auto", false, false, 120 * minute);
  try {
    f.clock.advance(108 * minute);
    f.terminal.data(Buffer.from(redrawBox(pastedText(f.writes))));
    f.clock.advance(1000);
    f.clock.advance(3 * minute - 1);
    assert.equal(f.sessions[0]!.options.signal.aborted, false);
    f.clock.advance(1);
    assert.equal(f.sessions[0]!.options.signal.aborted, true);
  } finally {
    await f.stop();
  }
});

test("the cutoff still stops a busy runner when Workplace stop suppresses the signal", async () => {
  const f = fixture();
  try {
    f.controls.signalAllowed = false;
    f.controls.hostExecuting = true;
    f.clock.advance(fallback);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.signals, []);
    assert.equal(f.sessions[0]!.options.signal.aborted, true);
  } finally {
    await f.stop();
  }
});

test("Concierge keeps a draft waiting without launching while Workplace admission is closed", async () => {
  using f = orchestratorFixture("concierge-update-admission-");
  const clock = fakeClock();
  const stop = new AbortController();
  let open = false;
  let launches = 0;
  const terminal = createConciergeTerminalHub({
    managed: true,
    onDemand: () => assert.equal(controller.start(), "workplace-drain-active"),
    now: clock.now,
    schedule: clock.schedule,
  });
  const controller = createOnDemandConcierge({
    terminal,
    store: f.store,
    signal: stop.signal,
    idleMs: minute,
    canStart: () => open,
    now: clock.now,
    schedule: clock.schedule,
    async launch(session) {
      launches++;
      await new Promise<void>((resolve) =>
        session.signal.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      return { outcome: "cancelled", exitCode: null };
    },
  });
  try {
    terminal.queueDraft("fixture draft", {
      onQueued() {},
      onDelivered() {},
      onFailed() {},
    });
    clock.advance(1000);
    await Promise.resolve();
    assert.equal(launches, 0);
    assert.equal(terminal.queuedDraftCount, 1);
    open = true;
    clock.advance(250);
    await Promise.resolve();
    assert.equal(launches, 1);
  } finally {
    stop.abort();
    await controller.close();
  }
});

test("v2 Concierge starts on human input and accepts a reset during idle shutdown", async () => {
  using f = orchestratorFixture("concierge-on-demand-");
  const clock = fakeClock();
  const stop = new AbortController();
  const writes: string[] = [];
  const sessions: ConciergeSessionOptions[] = [];
  const firstShutdown = Promise.withResolvers<void>();
  const terminal = createConciergeTerminalHub({
    managed: true,
    now: clock.now,
    onDemand: () => assert.equal(controller.start(), undefined),
  });
  const controller = createOnDemandConcierge({
    terminal,
    store: f.store,
    signal: stop.signal,
    idleMs: minute,
    now: clock.now,
    schedule: clock.schedule,
    async launch(session) {
      const kinds = f.store.listEvents({ limit: 10 }).map(({ kind }) => kind);
      assert.ok(kinds.includes("concierge.on-demand-start"));
      sessions.push(session);
      const finished = Promise.withResolvers<{ exitCode: number | null }>();
      const end = Promise.withResolvers<ConciergeSessionResult>();
      session.onSession(`session-${sessions.length}`);
      session.signal.addEventListener(
        "abort",
        () => {
          session.onTerminalEnded();
          finished.resolve({ exitCode: null });
          const cleaned =
            sessions.length === 1 ? firstShutdown.promise : Promise.resolve();
          void cleaned.then(() =>
            end.resolve({ outcome: "cancelled", exitCode: null }),
          );
        },
        { once: true },
      );
      terminal.start({
        terminal: {
          write: (data) => writes.push(Buffer.from(data).toString()),
          resize() {},
        },
        finished: finished.promise,
      });
      session.onTerminalReady();
      terminal.data(Buffer.from(inputBox()));
      return end.promise;
    },
  });
  terminal.attach(() => {});
  assert.equal(terminal.status, "terminal-idle");
  assert.equal(controller.status().state, "stopped");
  clock.advance(3 * minute);
  assert.equal(sessions.length, 0);
  terminal.write(Buffer.from("Help shape this Goal\r"));
  await setImmediate();
  assert.equal(sessions[0]?.resume, false);
  assert.deepEqual(writes, ["Help shape this Goal\r"]);
  assert.equal(controller.status().automaticSignalEnabled, false);
  clock.advance(minute / 2);
  terminal.data(Buffer.from("A reply"));
  clock.advance(minute / 2);
  assert.ok(!sessions[0]?.signal.aborted);
  clock.advance(minute / 2);
  assert.equal(sessions[0]?.signal.reason, CONCIERGE_RECYCLE_ABORT);
  terminal.write(Buffer.from("This belongs to the old conversation"));
  assert.equal(controller.newSession(), undefined);
  assert.equal(terminal.hasOnDemandInput, false);
  assert.equal(terminal.status, "terminal-idle");
  terminal.write(Buffer.from("Start with "));
  await setImmediate();
  terminal.write(Buffer.from("a new Goal\r"));
  assert.deepEqual(writes, ["Help shape this Goal\r"]);
  assert.equal(sessions.length, 1);
  assert.ok(
    f.store
      .listEvents({ limit: 10 })
      .some(({ kind }) => kind === "concierge.on-demand-idle"),
  );
  firstShutdown.resolve();
  await setImmediate();
  assert.equal(sessions[1]?.resume, false);
  assert.equal(writes.slice(1).join(""), "Start with a new Goal\r");
  stop.abort();
  await controller.close();
});

test("v2 Concierge start audit failure leaves a committed reset fresh", () => {
  using f = orchestratorFixture("concierge-on-demand-audit-");
  f.store.workflowWrite((_db, audit) =>
    audit.append("concierge.on-demand-ready", "project", "project", {}),
  );
  f.store.workflowWrite((db) =>
    db.exec(`
    CREATE TEMP TRIGGER refuse_start BEFORE INSERT ON events
    WHEN NEW.kind = 'concierge.on-demand-start'
    BEGIN SELECT RAISE(ABORT, 'write fault'); END
  `),
  );
  const terminal = createConciergeTerminalHub({ managed: true, onDemand() {} });
  const events: unknown[] = [];
  terminal.attach((event) => events.push(event));
  const controller = createOnDemandConcierge({
    terminal,
    store: f.store,
    signal: new AbortController().signal,
    idleMs: minute,
    async launch() {
      assert.fail("unexpected VM start");
    },
  });
  assert.equal(controller.status().nextStart, "resume");
  assert.equal(controller.newSession(), undefined);
  assert.deepEqual(controller.status(), {
    state: "stopped",
    automaticSignalEnabled: false,
    nextStart: "fresh",
    errorCode: "write-failed",
  });
  assert.equal(
    f.store.listEvents({ limit: 1 })[0]?.kind,
    "concierge.new-session",
  );
  assert.deepEqual(events, []);
});

test("v2 Concierge repair resumes a stopped session and waits for audited readiness", async () => {
  using f = orchestratorFixture("concierge-repair-");
  const terminal = createConciergeTerminalHub({ managed: true, onDemand() {} });
  const stop = new AbortController();
  const sessions: ConciergeSessionOptions[] = [];
  const firstExit = Promise.withResolvers<ConciergeSessionResult>();
  const controller = createOnDemandConcierge({
    terminal,
    store: f.store,
    signal: stop.signal,
    idleMs: minute,
    async launch(session) {
      sessions.push(session);
      if (sessions.length === 1) {
        session.onTerminalReady();
        return firstExit.promise;
      }
      const exit = Promise.withResolvers<ConciergeSessionResult>();
      session.signal.addEventListener(
        "abort",
        () => {
          exit.resolve({ outcome: "cancelled", exitCode: null });
        },
        { once: true },
      );
      return exit.promise;
    },
  });
  assert.equal(controller.repair.available(), false);
  controller.start();
  await setImmediate();
  assert.equal(controller.repair.available(), false);
  firstExit.resolve({ outcome: "failed", exitCode: null });
  await controller.close();
  assert.equal(controller.repair.available(), true);
  let ready: boolean | undefined;
  const restarted = controller.repair
    .restart("repair-fixture")
    .then((result) => {
      ready = result;
    });
  await setImmediate();
  assert.equal(sessions[1]?.resume, true);
  assert.equal(ready, undefined);
  assert.equal(controller.repair.available(), false);
  assert.equal(await controller.repair.restart("another-repair"), false);
  try {
    sessions[1]!.onTerminalReady();
    await restarted;
    assert.equal(ready, true);
    const events = f.store.listEvents({ limit: 5 });
    assert.equal(events[0]?.kind, "concierge.on-demand-ready");
    assert.equal(events[1]?.kind, "concierge.on-demand-start");
    assert.partialDeepStrictEqual(events[0]?.data, {
      repairExecutionId: "repair-fixture",
    });
    assert.deepEqual(events[1]?.data, {
      origin: "repair",
      resume: true,
      repairExecutionId: "repair-fixture",
    });
  } finally {
    stop.abort();
    await controller.close();
  }
});

test("v2 Concierge can reset history while stopped or running and resumes after the fresh session is ready", async () => {
  using f = orchestratorFixture("concierge-new-session-");
  f.store.workflowWrite((_db, audit) =>
    audit.append("concierge.on-demand-ready", "project", "project", {}),
  );
  const signal = new AbortController().signal;
  const terminal = createConciergeTerminalHub({ managed: true, onDemand() {} });
  const clientEvents: Parameters<Parameters<typeof terminal.attach>[0]>[0][] =
    [];
  terminal.attach((event) => clientEvents.push(event));
  function assertFreshStartNotice() {
    assert.deepEqual(
      clientEvents
        .filter((event) => event.method !== "concierge.draftQueue")
        .map((event) =>
          event.method === "concierge.output"
            ? Buffer.from(event.params.data, "base64").toString()
            : event.params,
        ),
      [
        "\r\n\x1b[0m--- Concierge の新しい会話 ---\r\n",
        { code: "concierge-new-session" },
      ],
    );
    clientEvents.length = 0;
  }
  const sessions: ConciergeSessionOptions[] = [];
  let finish: (result: ConciergeSessionResult) => void;
  const options = {
    terminal,
    store: f.store,
    signal,
    idleMs: minute,
    launch(session: ConciergeSessionOptions) {
      sessions.push(session);
      session.onSession(`session-${sessions.length}`);
      const ended = Promise.withResolvers<ConciergeSessionResult>();
      finish = ended.resolve;
      return ended.promise;
    },
  };
  const controller = createOnDemandConcierge(options);
  assert.equal(controller.status().nextStart, "resume");
  assert.equal(controller.start(), undefined);
  await setImmediate();
  assert.equal(sessions[0]?.resume, true);
  finish!({ outcome: "ok", exitCode: 0 });
  await controller.close();
  clientEvents.length = 0;

  terminal.data(Buffer.from("\x1b]unfinished OSC"));
  assert.equal(controller.newSession(), undefined);
  assertFreshStartNotice();
  assert.equal(controller.status().nextStart, "fresh");
  assert.equal(createOnDemandConcierge(options).status().nextStart, "fresh");
  await setImmediate();
  assert.deepEqual(
    sessions.map(({ resume }) => resume),
    [true, false],
  );
  assert.deepEqual(
    f.store.listEvents({ limit: 2 }).map(({ kind, data }) => [kind, data]),
    [
      ["concierge.on-demand-start", { resume: false }],
      [
        "concierge.new-session",
        {
          origin: { kind: "operator", channel: "operator-ui" },
          previousSessionId: null,
          wasRunning: false,
          discardedDrafts: 0,
        },
      ],
    ],
  );
  sessions[1]!.onTerminalReady();
  assert.equal(controller.status().nextStart, "resume");
  clientEvents.length = 0;

  terminal.data(Buffer.from("\x1b]unfinished OSC"));
  assert.equal(controller.newSession(), undefined);
  assert.equal(sessions[1]!.signal.reason, CONCIERGE_RECYCLE_ABORT);
  assert.equal(controller.newSession(), "concierge-not-stopped");
  assert.equal(controller.status().nextStart, "fresh");
  assert.deepEqual(f.store.listEvents({ limit: 1 })[0]?.data, {
    origin: { kind: "operator", channel: "operator-ui" },
    previousSessionId: "session-2",
    wasRunning: true,
    discardedDrafts: 0,
  });
  await setImmediate();
  assert.equal(sessions.length, 2);
  finish!({ outcome: "failed", exitCode: 1 });
  await setImmediate();
  assertFreshStartNotice();
  assert.deepEqual(
    sessions.map(({ resume }) => resume),
    [true, false, false],
  );
  assert.equal(controller.status().nextStart, "fresh");
  sessions[2]!.onTerminalReady();
  finish!({ outcome: "ok", exitCode: 0 });
  await controller.close();
  assert.equal(controller.status().nextStart, "resume");
  assert.equal(controller.start(), undefined);
  await setImmediate();
  assert.equal(sessions[3]?.resume, true);
  sessions[3]!.onTerminalReady();
  f.store.workflowWrite((db) =>
    db.exec(`
      CREATE TEMP TRIGGER refuse_new_session BEFORE INSERT ON events
      WHEN NEW.kind = 'concierge.new-session'
      BEGIN SELECT RAISE(ABORT, 'write fault'); END
    `),
  );
  const running = controller.status();
  assert.equal(controller.newSession(), "write-failed");
  assert.equal(sessions[3]!.signal.aborted, false);
  assert.deepEqual(controller.status(), running);
  await setImmediate();
  assert.equal(sessions.length, 4);
  finish!({ outcome: "ok", exitCode: 0 });
  await controller.close();
  assert.equal(controller.newSession(), "write-failed");
  await setImmediate();
  assert.equal(sessions.length, 4);
});

test("v2 Concierge refuses a second pending reset and skips the fresh launch when Workplace stops", async () => {
  using f = orchestratorFixture("concierge-reset-workplace-stop-");
  const workplace = new AbortController();
  const finishing = Promise.withResolvers<ConciergeSessionResult>();
  const terminal = createConciergeTerminalHub({ managed: true, onDemand() {} });
  const sessions: ConciergeSessionOptions[] = [];
  const controller = createOnDemandConcierge({
    terminal,
    store: f.store,
    signal: workplace.signal,
    idleMs: minute,
    launch(session) {
      sessions.push(session);
      return finishing.promise;
    },
  });
  assert.equal(controller.start(), undefined);
  await setImmediate();
  assert.equal(controller.newSession(), undefined);
  assert.equal(sessions[0]?.signal.aborted, true);
  assert.equal(controller.newSession(), "concierge-not-stopped");
  assert.equal(
    f.store
      .listEvents({ limit: 10 })
      .filter(({ kind }) => kind === "concierge.new-session").length,
    1,
  );
  workplace.abort();
  finishing.resolve({ outcome: "cancelled", exitCode: null });
  await controller.close();
  await setImmediate();
  assert.equal(sessions.length, 1);
});
