import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { realpathSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { parseConciergeArgs } from "../src/local-orchestrator/concierge.ts";
import { createConciergeTerminalHub } from "../src/local-orchestrator/concierge-terminal.ts";
import {
  operatorBridgeMethods,
  DevBridgePortInUseError,
  parseAllowedOrigin,
  requiresHostCheckOptIn,
  startDevBridge,
} from "../src/local-orchestrator/dev-bridge.ts";
import { socketUrl } from "../src/operator-ui/web/channel.ts";
import { listenOperatorApi } from "../src/local-orchestrator/operator-api.ts";
import { operatorStatus } from "../src/local-orchestrator/operator-read.ts";
import { parseWorkplaceArgs } from "../src/local-orchestrator/workplace.ts";
import { createDeviceRegistry } from "../src/operator-ui/push/devices.ts";
import { loadWorkplaceAssets } from "../src/operator-ui/assets.ts";
import { bridgeAuthTimeoutCode } from "../src/operator-ui/session-end.ts";
import type { TerminalExit } from "../src/sandbox-runtime.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const csp =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const remoteHost = "workplace.example.ts.net";
const remoteOrigin = `https://${remoteHost}`;

test("bridge requires host Check opt-in for approval and permits rejection", () => {
  const request = "task.answerHostCheck";
  assert.equal(requiresHostCheckOptIn(request, { decision: "reject" }), false);
  assert.equal(requiresHostCheckOptIn(request, { decision: "approve" }), true);
  assert.equal(
    requiresHostCheckOptIn(request, Object.create({ decision: "reject" })),
    true,
  );
  assert.equal(requiresHostCheckOptIn(request, null), true);
  assert.equal(
    requiresHostCheckOptIn("proposal.answer", { approvalDigest: "digest" }),
    true,
  );
});

function assertSecurityHeaders(
  headers: import("node:http").IncomingHttpHeaders,
  websocketHost?: string,
) {
  assert.equal(
    headers["content-security-policy"],
    websocketHost
      ? csp.replace(
          "connect-src 'self'",
          `connect-src 'self' wss://${websocketHost}`,
        )
      : csp,
  );
  assert.equal(headers["x-content-type-options"], "nosniff");
  assert.equal(headers["referrer-policy"], "no-referrer");
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["set-cookie"], undefined);
}

async function http(
  url: URL,
  path: string,
  method: string,
  headers: Record<string, string> = {},
  body?: string,
) {
  return new Promise<{
    status: number | undefined;
    headers: import("node:http").IncomingHttpHeaders;
    body: string;
  }>((resolve, reject) => {
    const client = request(url, { path, method, headers });
    client.on("response", (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk: string) => {
        body += chunk;
      });
      response.on("error", reject);
      response.on("end", () =>
        resolve({
          status: response.statusCode,
          headers: response.headers,
          body,
        }),
      );
    });
    client.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve({
        status: response.statusCode,
        headers: response.headers,
        body: "",
      });
    });
    client.on("error", reject);
    client.end(body);
  });
}

const websocketHeaders = {
  connection: "Upgrade",
  upgrade: "websocket",
  "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
  "sec-websocket-version": "13",
};

async function openWebSocket(
  url: URL,
  headers: { origin: string; host?: string; cookie?: string } = {
    origin: url.origin,
  },
) {
  const WebSocketClient = WebSocket as unknown as new (
    url: string,
    options: { headers: typeof headers },
  ) => WebSocket;
  const ws = new WebSocketClient(`ws://${url.host}/ws`, {
    headers,
  });
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<number>();
  const messages: unknown[] = [];
  let waiting: (() => void) | undefined;
  ws.addEventListener("open", () => opened.resolve(), { once: true });
  ws.addEventListener("error", () =>
    opened.reject(new Error("WebSocket failed")),
  );
  ws.addEventListener(
    "close",
    (event) => {
      opened.reject(new Error("WebSocket closed before opening"));
      closed.resolve(event.code);
      waiting?.();
    },
    { once: true },
  );
  ws.addEventListener("message", (event) => {
    messages.push(JSON.parse(event.data as string));
    waiting?.();
  });
  await opened.promise;
  return {
    ws,
    closed: closed.promise,
    async authenticate(allowHostChecks = false) {
      ws.send(JSON.stringify({ token: url.hash.slice(1) }));
      assert.deepEqual(await this.next(), {
        method: "bridge.ready",
        params: { allowHostChecks, auth: "token" },
      });
    },
    async next() {
      if (!messages.length && ws.readyState === WebSocket.OPEN)
        await new Promise<void>((resolve) => {
          waiting = resolve;
        });
      assert.ok(messages.length, "Expected a WebSocket message");
      return messages.shift();
    },
  };
}

test("bridge enables WebSocket keepalive with a finite idle timeout", async (t) => {
  const { Bun } = globalThis as unknown as {
    Bun: {
      serve(options: {
        websocket: { idleTimeout: number; sendPings: boolean };
      }): { port: number; stop(): Promise<void> };
    };
  };
  const serve = t.mock.method(
    Bun,
    "serve",
    ({ websocket }: Parameters<typeof Bun.serve>[0]) => {
      assert.equal(websocket.sendPings, true);
      assert.equal(websocket.idleTimeout, 120);
      return { port: 8050, async stop() {} };
    },
  );
  const bridge = startDevBridge({ api: "/unused.sock", assets: new Map() });
  await bridge.close();
  assert.equal(serve.mock.callCount(), 1);
});

test("bridge gives auth timeouts a different close code from credential rejection", async (t) => {
  type Socket = { data: object; close(code: number): void };
  type ServeOptions = {
    websocket: {
      open(socket: Socket): void;
      message(socket: Socket, message: string): void;
      close(socket: Socket): void;
    };
  };
  const { Bun } = globalThis as unknown as {
    Bun: {
      serve(options: ServeOptions): { port: number; stop(): Promise<void> };
    };
  };
  const serve = t.mock.method(Bun, "serve", () => ({
    port: 8050,
    async stop() {},
  }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const bridge = startDevBridge({ api: "/unused.sock", assets: new Map() });
  try {
    const { websocket } = serve.mock.calls[0]!.arguments[0]!;
    const codes: number[] = [];
    const client = (): Socket => ({
      data: {},
      close(code) {
        codes.push(code);
        websocket.close(this);
      },
    });
    const idle = client();
    const invalid = client();
    websocket.open(idle);
    websocket.open(invalid);
    websocket.message(invalid, JSON.stringify({ token: "wrong" }));
    assert.deepEqual(codes, [1008]);
    t.mock.timers.tick(5000);
    assert.deepEqual(codes, [1008, bridgeAuthTimeoutCode]);
  } finally {
    await bridge.close();
    t.mock.timers.reset();
  }
});

test("bridge serves the Workplace shell only for app paths and prefers real assets", async (t) => {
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
  const assets = new Map(await loadWorkplaceAssets());
  assets.set("/goals/asset", {
    body: new TextEncoder().encode("real asset"),
    contentType: "text/plain",
  });
  const bridge = startDevBridge({ api: "/unused.sock", assets });
  try {
    const { fetch } = serve.mock.calls[0]!.arguments[0]!;
    const get = (path: string, method = "GET") =>
      fetch(
        {
          url: `http://127.0.0.1:8050${path}`,
          method,
          headers: new Headers({ host: "127.0.0.1:8050" }),
        } as Request,
        server,
      );
    const index = get("/index.html");
    const html = await index.text();
    for (const path of [
      "/",
      "/goals/G20",
      "/goals/",
      "/tasks/G20-2",
      "/tasks/G31-1/",
      "/decisions/history",
      "/decisions/host-checks/proposal/digest",
      "/settings/connection",
      "/problems",
      "/?view=decisions",
    ]) {
      const response = get(path);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
      assert.equal(
        response.headers.get("content-security-policy"),
        index.headers.get("content-security-policy"),
      );
      assert.match(
        response.headers.get("content-security-policy") ?? "",
        /default-src 'none'/,
      );
      assert.equal(await response.text(), html);
    }
    for (const path of [
      "/../etc/passwd",
      "/tasks/a/b",
      "/tasks/%2e%2e",
      "/goals/../problems",
      "/foo",
      "/index.html/x",
    ])
      assert.equal(get(path).status, 404, path);
    const asset = get("/goals/asset");
    assert.equal(asset.headers.get("content-type"), "text/plain");
    assert.equal(await asset.text(), "real asset");
    assert.match(
      get("/app.js").headers.get("content-type") ?? "",
      /javascript/,
    );
    assert.equal(get("/goals/G20", "POST").status, 405);
  } finally {
    await bridge.close();
  }
});

test("bridge parses canonical HTTPS DNS origins", () => {
  assert.deepEqual(parseAllowedOrigin(remoteOrigin), {
    origin: remoteOrigin,
    hosts: [remoteHost, `${remoteHost}:443`],
  });
  assert.deepEqual(parseAllowedOrigin(`${remoteOrigin}:8443`), {
    origin: `${remoteOrigin}:8443`,
    hosts: [`${remoteHost}:8443`],
  });
  for (const invalid of [
    `http://${remoteHost}`,
    `${remoteOrigin}/`,
    `${remoteOrigin}/path`,
    `${remoteOrigin}?q`,
    `${remoteOrigin}#f`,
    `https://user@${remoteHost}`,
    `https://user:pw@${remoteHost}`,
    "*.example.ts.net",
    "https://*.example.ts.net",
    "https://WORKPLACE.example.ts.net",
    `${remoteOrigin}:443`,
    `${remoteOrigin}:0`,
    "https://127.0.0.1",
    "https://[::1]",
    "https://exa%6dple.ts.net",
    "https://workplace.123",
    "https://büro.example.ts.net",
    `${remoteOrigin}.`,
    "https://-workplace.example.ts.net",
    "https://workplace_.example.ts.net",
    `https://${"a".repeat(64)}.example.ts.net`,
    `https://${Array(5).fill("a".repeat(50)).join(".")}`,
    `ws://${remoteHost}`,
    "",
    "https://",
  ])
    assert.throws(
      () => parseAllowedOrigin(invalid),
      /must be a lowercase https origin/,
      invalid,
    );
});

test("workplace parses bridge port and origin only with the dev bridge", () => {
  const target = ["--target", "/fixture"];
  const port = ["--dev-bridge-port", "8443"];
  const origin = ["--dev-bridge-allow-origin", remoteOrigin];
  const dev = [...target, "--dev-bridge"];
  const flags = parseWorkplaceArgs([...dev, ...port, ...origin]);
  assert.equal(flags.devBridgePort, 8443);
  assert.equal(flags.devBridgeAllowOrigin, remoteOrigin);
  for (const value of ["1024", "65535"])
    assert.equal(
      parseWorkplaceArgs([...dev, "--dev-bridge-port", value]).devBridgePort,
      Number(value),
    );
  for (const option of [port, origin]) {
    assert.throws(
      () => parseConciergeArgs([...target, ...option]),
      /Invalid Concierge arguments/,
    );
    assert.throws(
      () => parseWorkplaceArgs([...target, ...option]),
      /Invalid workplace arguments/,
    );
    assert.throws(() => parseWorkplaceArgs([...dev, ...option, ...option]));
    assert.throws(() => parseWorkplaceArgs([...dev, option[0]!]));
    assert.throws(() => parseWorkplaceArgs([...dev, option[0]!, "--continue"]));
  }
  for (const value of ["80", "1023", "65536", "08080", "abc"])
    assert.throws(
      () => parseWorkplaceArgs([...dev, "--dev-bridge-port", value]),
      /decimal integer/,
    );
  assert.throws(
    () =>
      parseWorkplaceArgs([
        ...dev,
        "--dev-bridge-allow-origin",
        `http://${remoteHost}`,
      ]),
    /must be a lowercase https origin/,
  );
});

test("the page uses wss: behind HTTPS and ws: on loopback", () => {
  assert.equal(
    socketUrl({ protocol: "https:", host: remoteHost }),
    `wss://${remoteHost}/ws`,
  );
  assert.equal(
    socketUrl({ protocol: "http:", host: "127.0.0.1:8443" }),
    "ws://127.0.0.1:8443/ws",
  );
});

test("delegation and Goal export methods are explicitly allowlisted on the bridge", () => {
  for (const method of [
    "policy.get",
    "policy.setDefault",
    "policy.setRules",
    "settings.getProjectInstructions",
    "settings.setProjectInstructions",
    "settings.getOutputLanguage",
    "settings.setOutputLanguage",
    "concierge.actions",
    "concierge.stopActions",
    "concierge.newSession",
    "memory.search",
    "memory.get",
    "memory.put",
    "memory.delete",
    "memory.markSeen",
    "goal.setPolicy",
    "goal.editNote",
    "goal.clearBoundaryHold",
    "task.setIntegrationPolicy",
    "decision.history",
    "decision.humanHistory",
    "decision.reviewCandidate",
    "decision.adoptedRules",
    "decision.removeRule",
    "inbox.returnSample",
    "decision.declineScope",
    "goal.export",
    "goal.updateBase",
    "task.retry",
    "environment.status",
    "environment.buildPreview",
    "environment.build",
    "workplace.stopPreview",
    "workplace.now",
    "workplace.stop",
  ])
    assert.equal(operatorBridgeMethods.has(method), true);
  assert.equal(operatorBridgeMethods.has("policy.reset"), false);
  assert.equal(operatorBridgeMethods.has("memory_get"), false);
  assert.equal(operatorBridgeMethods.has("draft_task"), false);
  assert.equal(operatorBridgeMethods.has("reconcile"), false);
});

test("workplace assets contain no remote URLs except the GitHub link origin", async () => {
  const assets = await loadWorkplaceAssets();
  assert.ok(assets.has("/index.html"));
  for (const [path, asset] of assets) {
    const text = new TextDecoder().decode(asset.body);
    // Pull request links navigate to GitHub; nothing is loaded from there.
    assert.doesNotMatch(
      text.replaceAll('"https://github.com"', '""'),
      /https?:/i,
      path,
    );
  }
});

test(
  "bridge checks Host and upgrade Origin and hardens HTTP responses",
  { timeout: 5000 },
  async () => {
    const bridge = startDevBridge({
      api: "/unused.sock",
      assets: await loadWorkplaceAssets(),
    });
    try {
      const url = new URL(bridge.url);
      assert.equal(url.protocol, "http:");
      assert.equal(url.hostname, "127.0.0.1");
      assert.equal(url.search, "");
      assert.match(url.hash, /^#[\da-f]{64}$/);
      assert.equal(bridge.remoteUrl, undefined);

      for (const { response, status } of [
        { response: await http(url, "/", "GET"), status: 200 },
        { response: await http(url, "/index.html", "GET"), status: 200 },
        { response: await http(url, "/tasks/G20-2", "GET"), status: 200 },
        // The server normalizes dot segments before routing: this is "/".
        { response: await http(url, "/tasks/%2e%2e", "GET"), status: 200 },
        { response: await http(url, "/tasks/a%2fb", "GET"), status: 404 },
        { response: await http(url, "/tasks/G20-2/x", "GET"), status: 404 },
        { response: await http(url, "/goals/", "GET"), status: 200 },
        { response: await http(url, "/goals//", "GET"), status: 404 },
        { response: await http(url, "/index.html/x", "GET"), status: 404 },
        { response: await http(url, "/missing", "GET"), status: 404 },
        { response: await http(url, "/ws", "GET"), status: 404 },
        { response: await http(url, "/", "HEAD"), status: 405 },
        {
          response: await http(url, "/", "GET", { host: remoteHost }),
          status: 403,
        },
        {
          response: await http(url, "/ws", "GET", {
            ...websocketHeaders,
            origin: remoteOrigin,
          }),
          status: 403,
        },
        {
          response: await http(url, "/", "POST", { host: "localhost" }),
          status: 403,
        },
        {
          response: await http(url, "/ws", "GET", websocketHeaders),
          status: 403,
        },
        {
          response: await http(url, "/ws", "GET", {
            ...websocketHeaders,
            origin: "http://localhost",
          }),
          status: 403,
        },
        {
          response: await http(url, "/ws", "GET", {
            ...websocketHeaders,
            origin: url.origin,
            host: "localhost",
          }),
          status: 403,
        },
        {
          response: await http(url, "/ws", "GET", {
            connection: "Upgrade",
            upgrade: "websocket",
            origin: url.origin,
          }),
          status: 400,
        },
        {
          response: await http(url, "/ws", "GET", {
            ...websocketHeaders,
            origin: url.origin,
          }),
          status: 101,
        },
      ]) {
        assert.equal(response.status, status);
        assertSecurityHeaders(response.headers);
        if (status === 200) {
          assert.match(response.headers["content-type"] ?? "", /^text\/html/);
          assert.match(response.body, /<!doctype html>/i);
        }
      }
    } finally {
      await bridge.close();
    }
  },
);

test(
  "bridge accepts only the configured remote Host and Origin and requires a token",
  { timeout: 5000 },
  async () => {
    using fixture = orchestratorFixture("lo-bridge-", realpathSync("/tmp"));
    const { root, store } = fixture;
    const assets = await loadWorkplaceAssets();
    const api = await listenOperatorApi({
      stateDirectory: root,
      store,
      target: "/fixture",
    });
    try {
      const bridge = startDevBridge({
        api: api.path,
        assets,
        allowOrigin: remoteOrigin,
      });
      try {
        const url = new URL(bridge.url);
        assert.equal(bridge.remoteUrl, `${remoteOrigin}/${url.hash}`);
        for (const host of [remoteHost, `${remoteHost}:443`]) {
          const response = await http(url, "/", "GET", { host });
          assert.equal(response.status, 200, host);
          assert.match(response.body, /<!doctype html>/i);
          assertSecurityHeaders(response.headers, remoteHost);
        }
        for (const host of [
          `${remoteHost}.evil.test`,
          `evil${remoteHost}`,
          `a.${remoteHost}`,
          `${remoteHost}.`,
          `${remoteHost}:8443`,
          "WORKPLACE.example.ts.net",
        ]) {
          const response = await http(url, "/ws", "GET", {
            ...websocketHeaders,
            host,
            origin: remoteOrigin,
          });
          assert.equal(response.status, 403, host);
          assertSecurityHeaders(response.headers, remoteHost);
        }
        for (const origin of [
          `http://${remoteHost}`,
          `${remoteOrigin}:8443`,
          `${remoteOrigin}.evil.test`,
          "https://WORKPLACE.example.ts.net",
          `${remoteOrigin}/`,
          "null",
          undefined,
        ]) {
          const response = await http(url, "/ws", "GET", {
            ...websocketHeaders,
            host: remoteHost,
            ...(origin === undefined ? {} : { origin }),
          });
          assert.equal(response.status, 403, origin ?? "Missing Origin");
          assertSecurityHeaders(response.headers, remoteHost);
        }
        for (const host of [url.host, remoteHost]) {
          for (const origin of [url.origin, remoteOrigin]) {
            const response = await http(url, "/ws", "GET", {
              ...websocketHeaders,
              host,
              origin,
            });
            assert.equal(response.status, 101, `${host} ${origin}`);
            assertSecurityHeaders(response.headers, remoteHost);
          }
        }
        const headers = { host: remoteHost, origin: remoteOrigin };
        const invalid = await openWebSocket(url, headers);
        invalid.ws.send(JSON.stringify({ token: "0".repeat(63) }));
        assert.equal(await invalid.closed, 1008);
        const valid = await openWebSocket(url, headers);
        await valid.authenticate();
      } finally {
        await bridge.close();
      }
    } finally {
      await api.close();
    }
  },
);

test(
  "bridge accepts the exact remote Host port for a non-default HTTPS origin",
  { timeout: 5000 },
  async () => {
    const bridge = startDevBridge({
      api: "/unused.sock",
      assets: await loadWorkplaceAssets(),
      allowOrigin: `${remoteOrigin}:8443`,
    });
    try {
      const url = new URL(bridge.url);
      const configuredHost = `${remoteHost}:8443`;
      const allowed = await http(url, "/", "GET", { host: configuredHost });
      assert.equal(allowed.status, 200);
      assertSecurityHeaders(allowed.headers, configuredHost);
      for (const host of [
        remoteHost,
        `${remoteHost}:443`,
        `${remoteHost}:8444`,
      ])
        assert.equal((await http(url, "/", "GET", { host })).status, 403, host);
    } finally {
      await bridge.close();
    }
  },
);

test(
  "bridge reports an occupied port and binds a requested free port",
  { timeout: 5000 },
  async () => {
    const listener = createServer();
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const address = listener.address();
    assert.ok(address && typeof address !== "string");
    const options = {
      api: "/unused.sock",
      assets: new Map(),
      port: address.port,
    };
    try {
      assert.throws(
        () => startDevBridge(options),
        (error: unknown) =>
          error instanceof DevBridgePortInUseError &&
          error.message === `Dev bridge port ${address.port} is already in use`,
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      );
    }
    const bridge = startDevBridge(options);
    try {
      const url = new URL(bridge.url);
      assert.equal(url.hostname, "127.0.0.1");
      assert.equal(Number(url.port), address.port);
      // A second listener asking to share the port must not take it over.
      const serve = (
        globalThis as unknown as {
          Bun: {
            serve(options: {
              hostname: string;
              port: number;
              reusePort: boolean;
              fetch(): Response;
            }): { stop(force: boolean): Promise<void> };
          };
        }
      ).Bun.serve;
      let squatter: { stop(force: boolean): Promise<void> } | undefined;
      try {
        squatter = serve({
          hostname: "127.0.0.1",
          port: address.port,
          reusePort: true,
          fetch: () => new Response("squatter"),
        });
      } catch {}
      await squatter?.stop(true);
      assert.equal(squatter, undefined, "a reusePort listener took the port");
    } finally {
      await bridge.close();
    }
  },
);

test(
  "bridge limits unauthenticated upgrades and hardens the capacity response",
  { timeout: 5000 },
  async () => {
    const bridge = startDevBridge({ api: "/unused.sock", assets: new Map() });
    try {
      const url = new URL(bridge.url);
      const clients = await Promise.all(
        Array.from({ length: 16 }, () => openWebSocket(url)),
      );
      const response = await http(url, "/ws", "GET", {
        ...websocketHeaders,
        origin: url.origin,
      });
      assert.equal(response.status, 503);
      assertSecurityHeaders(response.headers);
      for (const client of clients) client.ws.close();
      await Promise.all(clients.map(({ closed }) => closed));
    } finally {
      await bridge.close();
    }
  },
);

test(
  "bridge rejects invalid first messages and times out clients without a token",
  { timeout: 9000 },
  async () => {
    const bridge = startDevBridge({ api: "/unused.sock", assets: new Map() });
    try {
      const url = new URL(bridge.url);
      const idle = await openWebSocket(url);
      const wrongToken = url.hash[1] === "a" ? "b" : "a";
      for (const first of [
        JSON.stringify({ token: wrongToken + url.hash.slice(2) }),
        JSON.stringify({ id: 1, method: "status", params: {} }),
        Buffer.from(JSON.stringify({ token: url.hash.slice(1) })),
      ]) {
        const client = await openWebSocket(url);
        client.ws.send(first);
        assert.equal(await client.closed, 1008);
      }
      assert.equal(await idle.closed, bridgeAuthTimeoutCode);
    } finally {
      await bridge.close();
    }
  },
);

test(
  "bridge relays panel decisions and rejects methods outside the allowlist",
  { timeout: 5000 },
  async () => {
    using fixture = orchestratorFixture("lo-bridge-", realpathSync("/tmp"));
    const api = join(fixture.root, "api.sock");
    const server = createServer((socket) => {
      createInterface({ input: socket }).on("line", (line) => {
        const { id } = JSON.parse(line);
        socket.write(JSON.stringify({ id, result: line }) + "\n");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(api, resolve);
    });
    try {
      const bridge = startDevBridge({ api, assets: new Map() });
      try {
        const client = await openWebSocket(new URL(bridge.url));
        await client.authenticate();
        const retry = {
          id: "retry",
          method: "task.retry",
          params: {
            id: "G1-1",
            expectedRetries: 0,
            note: "  line one\n\tline two  ",
          },
        };
        client.ws.send(JSON.stringify(retry));
        assert.deepEqual(await client.next(), {
          id: retry.id,
          result: JSON.stringify(retry),
        });
        const override = {
          ...retry,
          params: {
            ...retry.params,
            expectedRetries: 3,
            beyondLimit: true,
            confirm: "retry-beyond-limit G1-1 3",
          },
        };
        client.ws.send(JSON.stringify(override));
        assert.deepEqual(await client.next(), {
          id: override.id,
          result: JSON.stringify(override),
        });
        client.ws.send(
          JSON.stringify({
            ...override,
            params: { ...override.params, extra: true },
          }),
        );
        assert.deepEqual(await client.next(), {
          id: override.id,
          error: { code: "invalid-params" },
        });
        client.ws.send(
          JSON.stringify({
            ...retry,
            params: { ...retry.params, note: "bad\r\nnote" },
          }),
        );
        assert.deepEqual(await client.next(), {
          id: retry.id,
          error: { code: "retry-note-invalid" },
        });
        for (const method of ["gate.answer", "policy.set"]) {
          client.ws.send(JSON.stringify({ id: method, method, params: {} }));
          assert.deepEqual(await client.next(), {
            id: method,
            error: { code: "unknown-method" },
          });
        }
        const hostApproval = {
          id: "host-approval",
          method: "proposal.answer",
          params: {
            id: "host-check",
            decision: "approve",
            digest: "a".repeat(64),
            approvalDigest: "b".repeat(64),
            acknowledgeExposure: true,
          },
        };
        client.ws.send(JSON.stringify(hostApproval));
        assert.deepEqual(await client.next(), {
          id: hostApproval.id,
          error: { code: "bridge-host-checks-disabled" },
        });
        const taskHostApproval = {
          id: "task-host-approval",
          method: "task.answerHostCheck",
          params: {
            taskId: "G1-1",
            revision: 4,
            decision: "approve",
            approvalDigest: "b".repeat(64),
            acknowledgeExposure: true,
          },
        };
        client.ws.send(JSON.stringify(taskHostApproval));
        assert.deepEqual(await client.next(), {
          id: taskHostApproval.id,
          error: { code: "bridge-host-checks-disabled" },
        });
        const taskHostRejection = {
          ...taskHostApproval,
          id: "task-host-rejection",
          params: {
            ...taskHostApproval.params,
            decision: "reject",
            acknowledgeExposure: false,
          },
        };
        client.ws.send(JSON.stringify(taskHostRejection));
        assert.deepEqual(await client.next(), {
          id: taskHostRejection.id,
          result: JSON.stringify(taskHostRejection),
        });
        const flags = parseWorkplaceArgs([
          "--target",
          fixture.root,
          "--dev-bridge",
          "--dev-bridge-host-checks",
        ]);
        const enabled = startDevBridge({
          api,
          assets: new Map(),
          allowHostChecks: flags.devBridgeHostChecks,
        });
        try {
          const operator = await openWebSocket(new URL(enabled.url));
          await operator.authenticate(true);
          operator.ws.send(JSON.stringify(hostApproval));
          assert.deepEqual(await operator.next(), {
            id: hostApproval.id,
            result: JSON.stringify(hostApproval),
          });
          operator.ws.send(JSON.stringify(taskHostApproval));
          assert.deepEqual(await operator.next(), {
            id: taskHostApproval.id,
            result: JSON.stringify(taskHostApproval),
          });
        } finally {
          await enabled.close();
        }
        for (const method of [
          "status",
          "proposal.answer",
          "proposal.answerMany",
          "policy.get",
          "policy.setDefault",
          "policy.setRules",
          "goal.setPolicy",
          "goal.editNote",
          "goal.clearBoundaryHold",
          "task.setIntegrationPolicy",
          "decision.history",
          "goal.list",
          "goal.recent",
          "goal.get",
          "task.list",
          "task.get",
          "problem.list",
        ]) {
          const allowed = { id: method, method, params: {} };
          client.ws.send(JSON.stringify(allowed, null, 2));
          assert.deepEqual(await client.next(), {
            id: method,
            result: JSON.stringify(allowed),
          });
        }
      } finally {
        await bridge.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test(
  "bridge relays terminal traffic through the operator API and closes on binary input",
  { timeout: 5000 },
  async () => {
    using fixture = orchestratorFixture("lo-bridge-", realpathSync("/tmp"));
    const { root, store } = fixture;
    const terminal = createConciergeTerminalHub();
    const finished = Promise.withResolvers<TerminalExit>();
    const input: string[] = [];
    terminal.start({
      terminal: {
        write: (data) => input.push(Buffer.from(data).toString()),
        resize() {},
      },
      finished: finished.promise,
    });
    terminal.data(Buffer.from("initial"));
    const api = await listenOperatorApi({
      stateDirectory: root,
      store,
      target: "/fixture",
      terminal,
    });
    try {
      const bridge = startDevBridge({ api: api.path, assets: new Map() });
      try {
        const url = new URL(bridge.url);
        const client = await openWebSocket(url);
        await client.authenticate();
        let id = 0;
        async function call(method: string, params: object = {}) {
          client.ws.send(JSON.stringify({ id: ++id, method, params }));
          return client.next();
        }

        assert.deepEqual(await call("status"), {
          id,
          result: operatorStatus(store),
        });
        assert.deepEqual(await call("concierge.attach"), {
          id,
          result: { replay: Buffer.from("initial").toString("base64") },
        });
        terminal.data(Buffer.from("live"));
        assert.deepEqual(await client.next(), {
          method: "concierge.output",
          params: { data: Buffer.from("live").toString("base64") },
        });
        assert.deepEqual(await call("concierge.input", { data: "eA==" }), {
          id,
          result: {},
        });
        assert.deepEqual(input, ["x"]);

        finished.resolve({ exitCode: 7 });
        assert.deepEqual(await client.next(), {
          method: "concierge.exit",
          params: { exitCode: 7 },
        });
        client.ws.send(new Uint8Array([0x78]));
        assert.equal(await client.closed, 1008);

        const reconnect = await openWebSocket(url);
        await reconnect.authenticate();
        reconnect.ws.send(
          JSON.stringify({ id: 1, method: "status", params: {} }),
        );
        assert.deepEqual(await reconnect.next(), {
          id: 1,
          result: operatorStatus(store),
        });
        await api.close();
        await reconnect.closed;
      } finally {
        await bridge.close();
      }
    } finally {
      await api.close();
    }
  },
);

test(
  "remote pairing enforces HTTP boundaries, validates names, and issues a strict cookie",
  { timeout: 5000 },
  async () => {
    using fixture = orchestratorFixture("lo-bridge-", realpathSync("/tmp"));
    const registry = createDeviceRegistry({ store: fixture.store });
    const bridge = startDevBridge({
      api: "/unused.sock",
      assets: new Map(),
      allowOrigin: remoteOrigin,
      devices: { registry, vapidPublicKey: "unused" },
    });
    try {
      const url = new URL(bridge.url);
      const { code } = registry.issuePairingCode();
      const remote = {
        host: remoteHost,
        origin: remoteOrigin,
        "content-type": "application/json; charset=utf-8",
      };
      const body = JSON.stringify({ code, name: "Phone" });
      async function post(headers: Record<string, string> = {}, data = body) {
        return http(
          url,
          "/api/pair",
          "POST",
          {
            ...remote,
            "content-length": String(Buffer.byteLength(data)),
            ...headers,
          },
          data,
        );
      }
      for (const [response, status] of [
        [await post({ host: url.host }), 405],
        [await post({ origin: url.origin }), 403],
        [await post({ "content-type": "text/plain" }), 415],
        [await post({ "content-type": "application/json; other=value" }), 415],
        [await post({}, "a".repeat(1025)), 413],
        [
          await http(
            url,
            "/api/pair",
            "POST",
            { ...remote, "transfer-encoding": "chunked" },
            "a".repeat(1025),
          ),
          413,
        ],
        [
          await post({}, JSON.stringify({ code, name: "Phone", extra: true })),
          400,
        ],
      ] as const) {
        assert.equal(response.status, status);
        assertSecurityHeaders(response.headers, remoteHost);
        assert.ok(!response.body.includes(code));
      }

      for (let i = 0; i < 6; i++) {
        const invalidName = await post(
          {},
          JSON.stringify({ code, name: "a".repeat(41) }),
        );
        assert.equal(invalidName.status, 400);
        assert.equal(invalidName.body, '{"error":"name-invalid"}');
      }
      const result = await post();
      assert.equal(result.status, 204);
      assert.equal(result.body, "");
      const [setCookie] = result.headers["set-cookie"] ?? [];
      assert.ok(setCookie);
      const cookie = setCookie.split(";")[0]!;
      assert.match(
        setCookie,
        /^__Host-ab-device=[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}; Path=\/; Max-Age=7776000; Secure; HttpOnly; SameSite=Strict$/,
      );
      assertSecurityHeaders(
        { ...result.headers, "set-cookie": undefined },
        remoteHost,
      );
      for (const [cookieHeader, paired] of [
        [cookie, true],
        [`other=1; ${cookie}`, true],
        [undefined, false],
        [`${cookie}; ${cookie}`, false],
        [`__Host-ab-device ; ${cookie}`, false],
        [`__Host-ab-device="${cookie.split("=")[1]}"`, false],
      ] as const) {
        const status = await http(url, "/api/device", "GET", {
          host: remoteHost,
          ...(cookieHeader === undefined ? {} : { cookie: cookieHeader }),
        });
        assert.equal(status.status, 200);
        assert.equal(status.body, JSON.stringify({ paired }));
        assertSecurityHeaders(status.headers, remoteHost);
      }
      assert.equal(
        (await http(url, "/api/device", "GET", { cookie })).status,
        404,
      );
      for (let i = 0; i < 12; i++) {
        const response = await post();
        assert.equal(response.status, 400);
        assert.equal(response.body, '{"error":"invalid"}');
      }
      const replacement = await post(
        {},
        JSON.stringify({
          code: registry.issuePairingCode().code,
          name: "Phone",
        }),
      );
      assert.equal(replacement.status, 204);
    } finally {
      await bridge.close();
    }
  },
);

test(
  "paired WebSockets enforce auth, keep push methods local, and close on revocation",
  { timeout: 5000 },
  async () => {
    using fixture = orchestratorFixture("lo-bridge-", realpathSync("/tmp"));
    const registry = createDeviceRegistry({ store: fixture.store });
    const api = await listenOperatorApi({
      stateDirectory: fixture.root,
      store: fixture.store,
      target: "/fixture",
    });
    let tested: string | undefined;
    let stopping = false;
    const bridge = startDevBridge({
      api: api.path,
      assets: new Map(),
      allowOrigin: remoteOrigin,
      devices: {
        registry,
        vapidPublicKey: "public-key",
        stopping: () => stopping,
        notifier: {
          async sendTest(id) {
            if (tested === id) return "rate-limited";
            tested = id;
            return "sent";
          },
        },
      },
    });
    try {
      const url = new URL(bridge.url);
      const remote = { host: remoteHost, origin: remoteOrigin };
      const result = registry.redeem(registry.issuePairingCode().code, "Phone");
      assert.ok(result.ok);
      const cookie = `__Host-ab-device=${result.credential}`;
      const pairedHeaders = { ...remote, cookie };
      async function rejected(headers: Parameters<typeof openWebSocket>[1]) {
        const client = await openWebSocket(url, headers);
        client.ws.send('{"device":true}');
        assert.equal(await client.closed, 1008);
      }
      await rejected(remote);
      await rejected({ ...pairedHeaders, origin: url.origin });
      await rejected({ ...pairedHeaders, host: url.host });
      await rejected({ ...pairedHeaders, cookie: `${cookie}; ${cookie}` });

      stopping = true;
      await rejected(pairedHeaders);
      stopping = false;

      const token = await openWebSocket(url, pairedHeaders);
      await token.authenticate();
      const device = await openWebSocket(url, pairedHeaders);
      device.ws.send('{"device":true}');
      assert.deepEqual(await device.next(), {
        method: "bridge.ready",
        params: { allowHostChecks: false, auth: "device" },
      });
      const opened = fixture.store.operatorDeviceRead((db) =>
        db
          .query<{ data: string }>(
            "SELECT data FROM events WHERE subject_id = ? AND kind = 'operator.device-session-opened'",
          )
          .get(result.id),
      );
      assert.ok(opened);
      assert.match(JSON.parse(opened!.data).sessionId, /^[a-f0-9-]{36}$/);

      async function call(
        client: typeof device,
        method: string,
        params: object = {},
      ) {
        client.ws.send(JSON.stringify({ id: method, method, params }));
        return client.next();
      }
      assert.deepEqual(await call(device, "gate.answer"), {
        id: "gate.answer",
        error: { code: "unknown-method" },
      });
      assert.deepEqual(await call(device, "device.pairingCode"), {
        id: "device.pairingCode",
        error: { code: "token-required" },
      });
      assert.match(
        JSON.stringify(await call(token, "device.pairingCode")),
        /"code":"[0-9A-Z]{4}-[0-9A-Z]{4}"/,
      );
      assert.deepEqual(await call(device, "status"), {
        id: "status",
        result: operatorStatus(fixture.store),
      });
      assert.deepEqual(await call(device, "push.config"), {
        id: "push.config",
        result: { vapidPublicKey: "public-key" },
      });
      assert.deepEqual(await call(device, "device.list"), {
        id: "device.list",
        result: registry.list().map((row) => ({ ...row, current: true })),
      });

      const subscription = {
        endpoint: "https://web.push.apple.com/private-path",
        p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
        auth: Buffer.alloc(16, 1).toString("base64url"),
      };
      assert.deepEqual(await call(token, "push.subscribe", subscription), {
        id: "push.subscribe",
        error: { code: "device-required" },
      });
      assert.deepEqual(await call(device, "push.subscribe", subscription), {
        id: "push.subscribe",
        result: {},
      });
      assert.deepEqual(
        await call(device, "push.settings", {
          id: result.id,
          decision: true,
          failure: false,
          completion: false,
        }),
        { id: "push.settings", result: {} },
      );
      const settings = {
        id: "another-device",
        decision: true,
        failure: false,
        completion: false,
      };
      assert.deepEqual(await call(device, "push.settings", settings), {
        id: "push.settings",
        error: { code: "device-mismatch" },
      });
      assert.deepEqual(await call(token, "push.settings", settings), {
        id: "push.settings",
        error: { code: "not-found" },
      });
      assert.deepEqual(await call(device, "push.test"), {
        id: "push.test",
        result: { result: "sent" },
      });
      assert.deepEqual(await call(device, "push.test"), {
        id: "push.test",
        error: { code: "rate-limited" },
      });
      assert.equal(tested, result.id);
      assert.deepEqual(await call(device, "push.unsubscribe"), {
        id: "push.unsubscribe",
        result: {},
      });
      assert.deepEqual(await call(device, "push.subscribe", subscription), {
        id: "push.subscribe",
        result: {},
      });

      const pending = await openWebSocket(url, pairedHeaders);
      assert.deepEqual(await call(token, "device.revoke", { id: result.id }), {
        id: "device.revoke",
        result: {},
      });
      assert.equal(await device.closed, 1008);
      assert.deepEqual(registry.subscriptions(), []);
      pending.ws.send('{"device":true}');
      assert.equal(await pending.closed, 1008);
      await rejected(pairedHeaders);
      assert.deepEqual(await call(token, "device.list"), {
        id: "device.list",
        result: [],
      });
    } finally {
      await bridge.close();
      await api.close();
    }
  },
);
