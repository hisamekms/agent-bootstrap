import { createConnection } from "node:net";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { loadWorkplaceAssets } from "../src/operator-ui/assets.ts";
import {
  runWorkplace,
  runRecyclingWorkplace,
  workplaceStop,
} from "../src/local-orchestrator/workplace.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";
import { workplaceStopAction } from "../src/local-orchestrator/operator-api.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    exec(sql: string): void;
    close(): void;
  };
};

test(
  "workplace keeps the API and optional bridge open until Concierge exits",
  { timeout: 5000 },
  async () => {
    using fixture = orchestratorFixture("lo-work-", realpathSync("/tmp"));
    const { root, store } = fixture;
    const options = { stateDirectory: root, store, target: "/fixture" };
    const socket = join(root, "operator", "api.sock");
    const urls: string[] = [];
    const ready = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<{ exitCode: number }>();
    const started = runWorkplace(
      options,
      async (hub) => {
        hub.start({
          terminal: { write() {}, resize() {} },
          finished: finished.promise,
        });
        ready.resolve();
        return finished.promise;
      },
      {
        allowOrigin: "https://workplace.example.ts.net",
        loadAssets: loadWorkplaceAssets,
        printUrl(url) {
          urls.push(url);
        },
      },
    );
    try {
      await Promise.race([ready.promise, started]);
      assert.ok(existsSync(socket));
      assert.equal(urls.length, 2);
      assert.equal(
        urls[1],
        `https://workplace.example.ts.net/${new URL(urls[0]!).hash}`,
      );
      assert.equal((await fetch(new URL(urls[0]!))).status, 200);
      await assert.rejects(
        runWorkplace(options, async () =>
          assert.fail("started a second session"),
        ),
        /already running/,
      );
    } finally {
      finished.resolve({ exitCode: 7 });
      assert.deepEqual(await started, { exitCode: 7 });
    }
    assert.equal(existsSync(socket), false);
    await assert.rejects(fetch(new URL(urls[0]!)));
  },
);

test(
  "workplace closes the API when bridge asset loading fails",
  { timeout: 5000 },
  async () => {
    using fixture = orchestratorFixture("lo-work-", realpathSync("/tmp"));
    const { root, store } = fixture;
    await assert.rejects(
      runWorkplace(
        { stateDirectory: root, store, target: "/fixture" },
        async () => assert.fail("unexpected Concierge launch"),
        {
          async loadAssets() {
            throw new Error("assets unavailable");
          },
          printUrl: () => assert.fail("unexpected URL"),
        },
      ),
      /assets unavailable/,
    );
    assert.equal(existsSync(join(root, "operator", "api.sock")), false);
  },
);

test("an overdue Workplace shutdown keeps the first signal exit code", async () => {
  const signals = new EventEmitter();
  const timeout = Promise.withResolvers<number>();
  const stop = workplaceStop(signals, timeout.resolve, undefined, 20);
  assert.equal(stop.signal.aborted, false);
  try {
    signals.emit("SIGINT");
    assert.equal(stop.signal.aborted, true);
    assert.equal(stop.exitCode, 130);
    signals.emit("SIGTERM");
    assert.equal(stop.exitCode, 130);
    assert.equal(await timeout.promise, 130);
  } finally {
    stop.dispose();
  }
  assert.equal(signals.listenerCount("SIGINT"), 0);
  assert.equal(signals.listenerCount("SIGTERM"), 0);
  assert.equal(signals.listenerCount("SIGHUP"), 0);
});

for (const [signal, exitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
  [undefined, 143],
] as const) {
  test(
    signal
      ? `the Workplace CLI forwards ${signal} and waits for launcher cleanup`
      : "the launcher requests shutdown when the Workplace CLI disappears",
    {
      timeout: 5000,
    },
    async () => {
      using fixture = orchestratorFixture("lo-work-signals-");
      const launcher = join(fixture.root, "spike", "local-orchestrator");
      mkdirSync(launcher, { recursive: true });
      const stopModule = new URL(
        "../src/local-orchestrator/workplace.ts",
        import.meta.url,
      );
      writeFileSync(
        join(launcher, "concierge.ts"),
        `
          import { openWorkplaceLifeline, workplaceStop } from ${JSON.stringify(stopModule.href)};
          const stop = workplaceStop(process, () => process.exit(99), openWorkplaceLifeline(), 3000);
          stop.signal.addEventListener("abort", () => {
            console.log("stopping");
            const finish = () => {
              console.log("audit flushed", stop.exitCode);
              stop.dispose();
              process.exitCode = stop.exitCode;
            };
            // Keep cleanup pending until a second signal when the parent is alive.
            if (process.connected) process.once("SIGTERM", finish);
            else finish();
          }, { once: true });
          console.log("ready");
        `,
      );
      const cli = new URL("../src/onboarding/cli.ts", import.meta.url);
      const child = spawn(
        process.execPath,
        [
          "--no-env-file",
          "-e",
          `
            import { launchWorkplace } from ${JSON.stringify(cli.href)};
            process.exitCode = await launchWorkplace(${JSON.stringify(fixture.root)}, []);
          `,
        ],
        {
          stdio: ["ignore", "pipe", "inherit"],
          timeout: 4000,
          killSignal: "SIGKILL",
        },
      );
      const closed = once(child, "close");
      const lines = createInterface({ input: child.stdout })[
        Symbol.asyncIterator
      ]();
      try {
        assert.equal((await lines.next()).value, "ready");
        assert.ok(child.kill(signal ?? "SIGKILL"));
        assert.equal((await lines.next()).value, "stopping");
        if (signal) assert.ok(child.kill("SIGTERM"));
        assert.equal((await lines.next()).value, `audit flushed ${exitCode}`);
        assert.deepEqual(
          await closed,
          signal ? [exitCode, null] : [null, "SIGKILL"],
        );
      } finally {
        child.kill("SIGKILL");
        await closed;
      }
    },
  );
}

test("a closed lifeline stops the workplace as SIGTERM does", () => {
  const signals = new EventEmitter();
  const emitter = new EventEmitter();
  const lifeline = {
    closed: false,
    onClose(listener: () => void) {
      emitter.once("close", listener);
    },
    close() {
      this.closed = true;
      emitter.emit("close");
    },
  };
  const stop = workplaceStop(signals, () => assert.fail(), lifeline);
  emitter.emit("close");
  assert.equal(stop.signal.aborted, true);
  assert.equal(stop.exitCode, 143);
  stop.dispose();
  assert.equal(lifeline.closed, true);
});

test("disposing the stop control does not count as a stop", () => {
  const signals = new EventEmitter();
  const emitter = new EventEmitter();
  const lifeline = {
    onClose(listener: () => void) {
      emitter.once("close", listener);
    },
    close() {
      emitter.emit("close");
    },
  };
  const stop = workplaceStop(signals, () => assert.fail(), lifeline);
  stop.dispose();
  assert.equal(stop.signal.aborted, false);
  assert.equal(stop.exitCode, undefined);
});

test("confirmed Workplace stop is audited, state-bound and idempotent", () => {
  using fixture = orchestratorFixture("lo-work-stop-");
  const { store } = fixture;
  const signals = new EventEmitter();
  const control = workplaceStop(signals, () => assert.fail("forced exit"));
  try {
    const call = (params: object) =>
      workplaceStopAction(store, control, "workplace.stop", params);
    assert.deepEqual(
      workplaceStopAction(store, undefined, "workplace.stopPreview", {}),
      {
        error: { code: "workplace-unavailable" },
      },
    );
    const { revision } = store.workplaceStopPreview();
    assert.deepEqual(
      workplaceStopAction(store, control, "workplace.stopPreview", {}),
      {
        result: { runningTasks: 0, revision },
      },
    );
    const input = { confirm: "Workplace を終える", revision };
    assert.deepEqual(call({ ...input, revision: "x" }), {
      error: { code: "invalid-params" },
    });
    assert.deepEqual(call({ ...input, confirm: "yes" }), {
      error: { code: "confirmation-mismatch" },
    });
    assert.deepEqual(call({ ...input, revision: "1".repeat(64) }), {
      error: { code: "stale-confirmation" },
    });
    assert.equal(control.signal.aborted, false);
    assert.deepEqual(call(input), { result: { stopping: true } });
    assert.equal(control.signal.aborted, true);
    assert.deepEqual(call(input), { error: { code: "workplace-stopping" } });
    assert.deepEqual(
      store
        .listEvents({ subjectId: "workplace", limit: 10 })
        .map(({ data }) => data),
      [{ runningTasks: 0, origin: "operator-ui" }],
    );
  } finally {
    control.dispose();
  }
});

test("Workplace stop cannot begin when its authorization record fails", () => {
  using fixture = orchestratorFixture("lo-work-stop-audit-");
  const db = new Database(fixture.filename);
  try {
    db.exec(`CREATE TRIGGER reject_stop BEFORE INSERT ON events
      WHEN NEW.kind = 'workplace.stop-authorized'
      BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END`);
    const { revision } = fixture.store.workplaceStopPreview();
    const control = {
      signal: new AbortController().signal,
      stop: () => assert.fail("stopped"),
    };
    assert.deepEqual(
      workplaceStopAction(fixture.store, control, "workplace.stop", {
        revision,
        confirm: "Workplace を終える",
      }),
      { error: { code: "write-failed" } },
    );
  } finally {
    db.close();
  }
});

test("opening the Workplace stop preview publishes a bounded host reminder before shutdown", async () => {
  using fixture = orchestratorFixture(
    "lo-work-reminder-",
    realpathSync("/tmp"),
  );
  const { root, store } = fixture;
  const controller = new AbortController();
  const workplace = {
    signal: controller.signal,
    stop: () => controller.abort(),
  };
  await runWorkplace(
    { stateDirectory: root, store, target: "/fixture", workplace },
    async (_terminal, _stopWrites, handoffDue, onSandboxStarted) => {
      assert.equal(handoffDue(), undefined);
      const socket = createConnection(join(root, "operator", "api.sock"));
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
      try {
        await once(socket, "connect");
        socket.write(
          JSON.stringify({
            id: 1,
            method: "workplace.stopPreview",
            params: {},
          }) + "\n",
        );
        assert.ok(JSON.parse((await lines.next()).value!).result.revision);
        const due = handoffDue();
        assert.equal(due?.reason, "workplace-stop");
        assert.ok(Date.parse(due.deadline) > Date.now());
        assert.ok(Date.parse(due.deadline) <= Date.now() + 5 * 60_000);
        assert.equal(controller.signal.aborted, false);
        const startedAt = Date.now() - 57_000;
        onSandboxStarted(startedAt, 60_000);
        socket.write(
          JSON.stringify({ id: 2, method: "activity.get", params: {} }) + "\n",
        );
        assert.deepEqual(
          JSON.parse((await lines.next()).value!).result.handoffDue,
          {
            reason: "lifetime",
            deadline: new Date(startedAt + 60_000).toISOString(),
          },
        );
      } finally {
        socket.destroy();
      }
    },
  );
});

test(
  "Workplace keeps operator reads and shutdown available after Concierge startup fails",
  { timeout: 5000 },
  async () => {
    using fixture = orchestratorFixture("lo-work-", realpathSync("/tmp"));
    const workplace = new AbortController();
    const starting = Promise.withResolvers<void>();
    const running = runRecyclingWorkplace(
      {
        store: fixture.store,
        stateDirectory: fixture.root,
        target: "/fixture",
        bootstrapRoot: fixture.root,
        workplace: { signal: workplace.signal, stop: () => workplace.abort() },
      },
      async () => {
        starting.resolve();
        throw new Error("fake Concierge startup failure");
      },
    );
    try {
      await Promise.race([starting.promise, running]);
      const socket = createConnection(
        join(fixture.root, "operator", "api.sock"),
      );
      const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
      try {
        await once(socket, "connect");
        let id = 0;
        async function request(method: string) {
          socket.write(JSON.stringify({ id: ++id, method, params: {} }) + "\n");
          const reply = JSON.parse((await lines.next()).value!);
          assert.equal(reply.id, id);
          return reply;
        }
        const { result } = await request("activity.get");
        assert.equal(result.concierge.state, "stopped");
        assert.equal(result.concierge.errorCode, "concierge-start-failed");
        assert.deepEqual((await request("concierge.restart")).error, {
          code: "concierge-retry-later",
        });
        assert.ok((await request("workplace.stopPreview")).result.revision);
      } finally {
        socket.destroy();
      }
    } finally {
      workplace.abort();
      assert.equal((await running).outcome, "cancelled");
    }
  },
);
