import assert from "node:assert/strict";
import { Socket } from "node:net";
import { test } from "node:test";
import { startDevBridge } from "../src/local-orchestrator/dev-bridge.ts";
import { deviceMethod } from "../src/operator-ui/push/bridge.ts";
import { createDeviceRegistry } from "../src/operator-ui/push/devices.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

type Upgrade = { data: { deviceId?: string }; headers: HeadersInit };
type Server = {
  port: number;
  upgrade(request: Request, options: Upgrade): boolean;
};
type Handler = (
  request: Request,
  server: Server,
) => Response | Promise<Response> | undefined;
type Browser = {
  data: Upgrade["data"];
  sendText(message: string): number;
  close(code?: number): void;
};
type WebSocketHandlers = {
  open(ws: Browser): void;
  message(ws: Browser, message: string): void;
  close(ws: Browser): void;
};
const { Bun } = globalThis as unknown as {
  Bun: {
    serve(options: { fetch: Handler; websocket: WebSocketHandlers }): {
      port: number;
      stop(force: boolean): Promise<void>;
    };
  };
};

test("device settings are scoped to the session and revocations identify the acting device", async () => {
  using fixture = orchestratorFixture("push-device-method-");
  const registry = createDeviceRegistry({ store: fixture.store });
  const actor = registry.redeem(registry.issuePairingCode().code, "Actor");
  const target = registry.redeem(registry.issuePairingCode().code, "Target");
  assert.ok(actor.ok && target.ok);
  const devices = {
    registry,
    vapidPublicKey: "unused",
    notifier: {
      async sendTest() {
        return "rate-limited" as const;
      },
    },
  };
  const settings = {
    id: target.id,
    decision: false,
    failure: true,
    completion: false,
  };
  assert.deepEqual(deviceMethod(devices, actor.id, "push.settings", settings), {
    error: { code: "device-mismatch" },
  });
  assert.equal(
    registry.list().find(({ id }) => id === target.id)?.settings.decision,
    true,
  );
  assert.deepEqual(
    deviceMethod(devices, undefined, "push.settings", settings),
    { result: {} },
  );
  assert.equal(
    registry.list().find(({ id }) => id === target.id)?.settings.decision,
    false,
  );
  assert.deepEqual(await deviceMethod(devices, actor.id, "push.test", {}), {
    error: { code: "rate-limited" },
  });
  assert.deepEqual(
    deviceMethod(devices, actor.id, "device.revoke", { id: target.id }),
    { result: {} },
  );
  const audit = fixture.store.operatorDeviceRead((db) =>
    db
      .query<{ data: string }>(
        "SELECT data FROM events WHERE kind = 'operator.device-revoked' AND subject_id = ?",
      )
      .get(target.id),
  );
  assert.deepEqual(JSON.parse(audit!.data), { by: "device", actor: actor.id });
});

test("bridge audits device sessions before ready and fails closed when the audit write fails", async (t) => {
  using fixture = orchestratorFixture("push-session-audit-");
  const registry = createDeviceRegistry({ store: fixture.store });
  const device = registry.redeem(registry.issuePairingCode().code);
  assert.ok(device.ok);
  const { id: deviceId } = device;
  let handlers!: WebSocketHandlers;
  t.mock.method(
    Bun,
    "serve",
    ({ websocket }: { websocket: WebSocketHandlers }) => {
      handlers = websocket;
      return { port: 8050, async stop() {} };
    },
  );
  t.mock.method(Socket.prototype, "connect", function (this: Socket) {
    return this;
  });
  let stopping = false;
  const bridge = startDevBridge({
    api: "/unused.sock",
    assets: new Map(),
    allowOrigin: "https://workplace.example.ts.net",
    devices: { registry, vapidPublicKey: "unused", stopping: () => stopping },
  });
  const events = () =>
    fixture.store.operatorDeviceRead((db) =>
      db
        .query<{ kind: string; data: string }>(
          "SELECT kind, data FROM events WHERE kind LIKE 'operator.device-session-%' AND subject_id = ? ORDER BY rowid",
        )
        .all(deviceId),
    );
  function authenticate(onReady?: () => void) {
    const sent: unknown[] = [];
    const closed: (number | undefined)[] = [];
    const browser = {
      data: { deviceId },
      sendText(message: string) {
        onReady?.();
        sent.push(JSON.parse(message));
        return 1;
      },
      close(code?: number) {
        closed.push(code);
      },
    };
    handlers.open(browser);
    handlers.message(browser, '{"device":true}');
    return { sent, closed, disconnect: () => handlers.close(browser) };
  }
  try {
    const deviceSession = authenticate(() => {
      assert.equal(events()[0]?.kind, "operator.device-session-opened");
    });
    assert.deepEqual(deviceSession.sent, [
      {
        method: "bridge.ready",
        params: { allowHostChecks: false, auth: "device" },
      },
    ]);
    deviceSession.disconnect();
    const [opened, closed] = events();
    assert.equal(closed?.kind, "operator.device-session-closed");
    assert.equal(closed?.data, opened?.data);
    assert.match(JSON.parse(opened!.data).sessionId, /^[a-f0-9-]{36}$/);

    const shutdownSession = authenticate();
    const secondOpened = events()[2]!;
    assert.equal(secondOpened.kind, "operator.device-session-opened");
    assert.notEqual(secondOpened.data, opened!.data);
    stopping = true;
    shutdownSession.disconnect();
    const stopped = authenticate();
    assert.deepEqual(stopped.sent, []);
    assert.deepEqual(stopped.closed, [1008]);
    stopped.disconnect();
    assert.equal(events().length, 3);
    stopping = false;

    fixture.store.operatorDeviceWrite((db) =>
      db.exec(`
      CREATE TRIGGER reject_session_audit BEFORE INSERT ON events
        WHEN NEW.kind = 'operator.device-session-opened'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
    `),
    );
    const refused = authenticate();
    assert.deepEqual(refused.sent, []);
    assert.deepEqual(refused.closed, [1008]);
    refused.disconnect();
    assert.equal(events().length, 3);
  } finally {
    await bridge.close();
  }
});

test("bridge routes pairing and binds only same-origin remote cookies to upgrades", async (t) => {
  using fixture = orchestratorFixture("push-bridge-");
  const registry = createDeviceRegistry({ store: fixture.store });
  let handler: Handler | undefined;
  let upgrade: Upgrade | undefined;
  const server = {
    port: 8050,
    upgrade(_request: Request, options: Upgrade) {
      upgrade = options;
      return true;
    },
  };
  t.mock.method(Bun, "serve", ({ fetch }: { fetch: Handler }) => {
    handler = fetch;
    return { port: server.port, async stop() {} };
  });
  const host = "workplace.example.ts.net";
  const origin = `https://${host}`;
  const loopback = `http://127.0.0.1:${server.port}`;
  let stopping = false;
  const options = {
    api: "/unused.sock",
    assets: new Map(),
    devices: { registry, vapidPublicKey: "unused", stopping: () => stopping },
  };
  function route(path: string, init: RequestInit) {
    assert.ok(handler);
    return handler(new Request(loopback + path, init), server);
  }
  const withoutOrigin = startDevBridge(options);
  try {
    const disabled = await route("/api/pair", {
      method: "POST",
      headers: { host: new URL(loopback).host },
    });
    assert.equal(disabled?.status, 405);
  } finally {
    await withoutOrigin.close();
  }

  const bridge = startDevBridge({ ...options, allowOrigin: origin });
  try {
    const pairing = registry.issuePairingCode();
    const body = JSON.stringify({ code: pairing.code, name: "" });
    const post = (overrides: HeadersInit = {}, data: BodyInit = body) =>
      route("/api/pair", {
        method: "POST",
        body: data,
        headers: {
          host,
          origin,
          "content-type": "application/json",
          ...overrides,
        },
      });
    assert.equal((await post({ host: new URL(loopback).host }))?.status, 405);
    assert.equal((await post({ origin: loopback }))?.status, 403);
    assert.equal((await post({ "content-type": "text/plain" }))?.status, 415);
    assert.equal((await post({ "content-length": "1025" }))?.status, 413);
    assert.equal((await post({}, "x".repeat(1025)))?.status, 413);

    const response = await post();
    assert.equal(response?.status, 204);
    const setCookie = response.headers.get("Set-Cookie");
    assert.ok(setCookie);
    assert.match(
      setCookie,
      /^__Host-ab-device=[a-f0-9-]{36}\.[\w-]{43}; Path=\/; Max-Age=7776000; Secure; HttpOnly; SameSite=Strict$/,
    );
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.match(
      response.headers.get("Content-Security-Policy") ?? "",
      /manifest-src 'self'; worker-src 'self'/,
    );
    const cookie = setCookie.split(";")[0]!;
    for (const [value, paired] of [
      [cookie, true],
      [`${cookie}; ${cookie}`, false],
    ] as const) {
      const status = await route("/api/device", {
        headers: { host, cookie: value },
      });
      assert.deepEqual(await status?.json(), { paired });
    }

    const [device] = registry.list();
    assert.ok(device);
    for (const [headers, deviceId] of [
      [{ host, origin, cookie }, device.id],
      [{ host, origin }, undefined],
      [{ host, origin: loopback, cookie }, undefined],
      [{ host: new URL(loopback).host, origin, cookie }, undefined],
      [{ host, origin, cookie: `${cookie}; ${cookie}` }, undefined],
    ] as const) {
      upgrade = undefined;
      assert.equal(
        await route("/ws", { headers: { ...headers, upgrade: "websocket" } }),
        undefined,
      );
      assert.equal((upgrade as Upgrade | undefined)?.data.deviceId, deviceId);
    }
    assert.equal((await post())?.status, 400);

    const next = registry.issuePairingCode();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          Buffer.from(JSON.stringify({ code: next.code, name: "Second" })),
        );
        stopping = true;
        controller.close();
      },
    });
    const stopped = await post({}, stream);
    assert.equal(stopped?.status, 503);
    assert.deepEqual(await stopped.json(), { error: "workplace-stopping" });
    assert.equal(registry.list().length, 1);
    stopping = false;
    const wrong = JSON.stringify({ code: "!", name: "Second" });
    for (let i = 0; i < 12; i++)
      assert.equal((await post({}, wrong))?.status, 400);
    const replacement = registry.issuePairingCode();
    const invalidName = await post(
      {},
      JSON.stringify({ code: replacement.code, name: "x".repeat(41) }),
    );
    assert.equal(invalidName?.status, 400);
    assert.deepEqual(await invalidName.json(), { error: "name-invalid" });
    assert.equal(
      (
        await post(
          {},
          JSON.stringify({ code: replacement.code, name: "Second" }),
        )
      )?.status,
      204,
    );
  } finally {
    await bridge.close();
  }
});
