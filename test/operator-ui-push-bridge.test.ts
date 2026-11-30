import assert from "node:assert/strict";
import { test } from "node:test";
import { startDevBridge } from "../src/local-orchestrator/dev-bridge.ts";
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
const { Bun } = globalThis as unknown as {
  Bun: {
    serve(options: { fetch: Handler }): {
      port: number;
      stop(force: boolean): Promise<void>;
    };
  };
};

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
    for (let i = 0; i < 8; i++)
      assert.equal((await post({}, wrong))?.status, 400);
    const locked = await post({}, wrong);
    assert.equal(locked?.status, 429);
    assert.deepEqual(await locked.json(), { error: "locked" });
  } finally {
    await bridge.close();
  }
});
