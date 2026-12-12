import { randomUUID, timingSafeEqual } from "node:crypto";
import { connect, type Socket } from "node:net";
import { boundedLines } from "../lines.ts";
import { fields, identifier } from "./model.ts";
import {
  cookieDevice,
  deviceMethod,
  pairDevice,
  type BridgeDevices,
} from "../operator-ui/push/bridge.ts";
import {
  bridgeAuthTimeoutCode,
  workplaceEndedCode,
} from "../operator-ui/session-end.ts";
import {
  isWorkplaceAppPath,
  workplaceRequestPath,
} from "../operator-ui/web/view-path.ts";
import { OrchestratorStoreError, validateRetryNote } from "./store.ts";

const csp =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const headers = {
  "Content-Security-Policy": csp,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

export class DevBridgePortInUseError extends Error {
  readonly code = "dev-bridge-port-in-use";
  readonly port: number;
  constructor(port: number) {
    super(`Dev bridge port ${port} is already in use`);
    this.port = port;
  }
}

export function parseAllowedOrigin(value: string): {
  origin: string;
  hosts: readonly string[];
} {
  const invalid = () =>
    new Error(
      "--dev-bridge-allow-origin must be a lowercase https origin such as https://<host>.<tailnet>.ts.net",
    );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid();
  }
  const { hostname, port } = url;
  const labels = hostname.split(".");
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    value !== url.origin ||
    port === "0" ||
    hostname.length > 253 ||
    labels.some(
      (label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label),
    ) ||
    /(?:^|\.)[0-9]+$/.test(hostname)
  )
    throw invalid();
  return {
    origin: url.origin,
    hosts: port ? [url.host] : [hostname, `${hostname}:443`],
  };
}

export const operatorBridgeMethods: ReadonlySet<string> = new Set([
  "inbox.list",
  "inbox.markSeen",
  "inbox.returnSample",
  "inbox.subscribe",
  "activity.get",
  "activity.subscribe",
  "workplace.now",
  "status",
  "proposal.get",
  "proposal.files",
  "proposal.fileDiff",
  "proposal.fileContent",
  "proposal.answer",
  "proposal.answerMany",
  "policy.get",
  "policy.setDefault",
  "policy.setRules",
  "policy.getScopeGrowth",
  "policy.setScopeGrowth",
  "settings.getProjectInstructions",
  "settings.setProjectInstructions",
  "settings.getOutputLanguage",
  "settings.setOutputLanguage",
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
  "decision.declineScope",
  "decision.askBack",
  "goal.list",
  "goal.recent",
  "goal.get",
  "goal.discard",
  "goal.export",
  "goal.publish",
  "task.review",
  "task.merge",
  "task.answerQuestion",
  "task.answerHostCheck",
  "goal.completeAfterMerge",
  "goal.setAutoMerge",
  "goal.merge",
  "goal.closePr",
  "goal.closePrAndDiscard",
  "goal.updateBase",
  "goal.retryDecomposition",
  "goal.releaseDependency",
  "environment.status",
  "environment.buildPreview",
  "environment.build",
  "workplace.stopPreview",
  "workplace.stop",
  "task.list",
  "task.get",
  "task.retry",
  "task.withdrawPreview",
  "task.withdraw",
  "task.supersedePreview",
  "task.supersede",
  "hostCheck.clearInterrupted",
  "problem.list",
  "concierge.attach",
  "concierge.restart",
  "concierge.newSession",
  "concierge.input",
  "concierge.draft",
  "concierge.resize",
  "concierge.actions",
  "concierge.stopActions",
]);

export function requiresHostCheckOptIn(method: string, params: unknown) {
  const object = params !== null && typeof params === "object";
  if (method === "task.answerHostCheck")
    return (
      !object ||
      Object.getOwnPropertyDescriptor(params, "decision")?.value !== "reject"
    );
  return (
    method === "proposal.answer" &&
    object &&
    Object.hasOwn(params, "approvalDigest")
  );
}

const messageLimit = 64 * 1024;
const pendingLimit = 1024 * 1024;
const authTimeoutMs = 5000;
const address = "127.0.0.1";

type Client = {
  timer?: ReturnType<typeof setTimeout>;
  pending?: boolean;
  socket?: Socket;
  rejected?: boolean;
  deviceId?: string;
  sessionId?: string;
  auth?: "token" | "device";
};
type Asset = { contentType: string; body: Uint8Array };
type WebSocket = {
  data: Client;
  sendText(message: string): number;
  close(code?: number): void;
};
type Server = {
  port: number;
  upgrade(
    request: Request,
    options: { data: Client; headers: HeadersInit },
  ): boolean;
  stop(force: boolean): Promise<void>;
};
declare const Bun: {
  serve(options: {
    hostname: string;
    port: number;
    reusePort: boolean;
    development: boolean;
    error(error: Error): Response;
    fetch(
      request: Request,
      server: Server,
    ): Response | Promise<Response> | undefined;
    websocket: {
      maxPayloadLength: number;
      backpressureLimit: number;
      closeOnBackpressureLimit: boolean;
      idleTimeout: number;
      sendPings: boolean;
      open(ws: WebSocket): void;
      message(ws: WebSocket, message: string | Buffer): void;
      close(ws: WebSocket): void;
    };
  }): Server;
};

export function startDevBridge(options: {
  api: string;
  assets: ReadonlyMap<string, Asset>;
  allowHostChecks?: boolean;
  port?: number;
  allowOrigin?: string;
  devices?: BridgeDevices;
}) {
  const allowed =
    options.allowOrigin === undefined
      ? undefined
      : parseAllowedOrigin(options.allowOrigin);
  const devices = allowed ? options.devices : undefined;
  const responseHeaders = allowed
    ? {
        ...headers,
        "Content-Security-Policy": csp.replace(
          "connect-src 'self'",
          `connect-src 'self' ${allowed.origin.replace(/^https:/, "wss:")}`,
        ),
      }
    : headers;
  const port = options.port ?? 0;
  const token = Buffer.from(
    crypto.getRandomValues(new Uint8Array(32)),
  ).toString("hex");
  const expected = Buffer.from(token);
  const connections = new Set<Socket>();
  const browsers = new Set<WebSocket>();
  // Count only connections that have not authenticated yet, so they cannot
  // take the slots of the operator's authenticated page.
  let unauthenticated = 0;
  function settle(ws: WebSocket) {
    if (!ws.data.pending) return;
    ws.data.pending = false;
    unauthenticated--;
  }

  function authenticate(ws: WebSocket, message: string): Client["auth"] {
    try {
      const { token, device } = fields(JSON.parse(message), [
        "token",
        "device",
      ]);
      if (
        device === true &&
        token === undefined &&
        ws.data.deviceId &&
        devices &&
        !devices.stopping?.() &&
        devices.registry.isActive(ws.data.deviceId)
      ) {
        devices.registry.touch(ws.data.deviceId);
        const sessionId = randomUUID();
        devices.registry.auditSession(ws.data.deviceId, sessionId, "opened");
        ws.data.sessionId = sessionId;
        return "device";
      }
      if (device !== undefined || typeof token !== "string") return;
      const supplied = Buffer.from(token);
      if (
        supplied.length === expected.length &&
        timingSafeEqual(supplied, expected)
      )
        return "token";
    } catch {
      // Invalid credentials and unavailable device state both fail closed.
    }
  }

  async function sendLines(ws: WebSocket, socket: Socket) {
    for await (const line of boundedLines(socket, pendingLimit)) {
      if (ws.sendText(line) === 0) return;
    }
  }

  function relay(ws: WebSocket) {
    const socket = connect(options.api);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      connections.delete(socket);
      ws.close();
    });
    void sendLines(ws, socket)
      .catch(() => {})
      .finally(() => socket.destroy());
    return socket;
  }

  function reject(ws: WebSocket, code: number) {
    settle(ws);
    ws.data.rejected = true;
    ws.close(code);
  }

  const serverOptions: Parameters<typeof Bun.serve>[0] = {
    hostname: address,
    port,
    // Refuse a second listener on the same fixed port, so no other process
    // can take over connections that a reverse proxy forwards to it.
    reusePort: false,
    development: false,
    error() {
      return new Response(null, { status: 500, headers: responseHeaders });
    },
    fetch(request, server) {
      const loopbackHost = `${address}:${server.port}`;
      const host = request.headers.get("host");
      if (
        host !== loopbackHost &&
        (host === null || !allowed?.hosts.includes(host))
      )
        return new Response(null, { status: 403, headers: responseHeaders });
      const { pathname } = new URL(request.url);
      const upgrade =
        pathname === "/ws" &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket";
      const origin = request.headers.get("origin");
      if (
        upgrade &&
        origin !== `http://${loopbackHost}` &&
        origin !== allowed?.origin
      )
        return new Response(null, { status: 403, headers: responseHeaders });
      const remote = host !== loopbackHost && allowed !== undefined;
      if (remote && devices) {
        if (pathname === "/api/device" && request.method === "GET")
          return Response.json(
            { paired: cookieDevice(request, devices.registry) !== undefined },
            { headers: responseHeaders },
          );
        if (pathname === "/api/pair" && request.method === "POST")
          return pairDevice(request, devices, allowed.origin, responseHeaders);
      }
      if (request.method !== "GET")
        return new Response(null, { status: 405, headers: responseHeaders });
      if (upgrade) {
        if (unauthenticated >= 16)
          return new Response(null, { status: 503, headers: responseHeaders });
        const deviceId =
          remote && origin === allowed.origin && devices
            ? cookieDevice(request, devices.registry)
            : undefined;
        if (
          server.upgrade(request, {
            data: deviceId ? { deviceId } : {},
            headers: responseHeaders,
          })
        )
          return;
        return new Response(null, { status: 400, headers: responseHeaders });
      }
      const assetPath = workplaceRequestPath(request.url);
      const asset =
        options.assets.get(assetPath) ??
        (isWorkplaceAppPath(assetPath)
          ? options.assets.get("/index.html")
          : undefined);
      if (!asset)
        return new Response(null, { status: 404, headers: responseHeaders });
      return new Response(Buffer.from(asset.body), {
        headers: { ...responseHeaders, "Content-Type": asset.contentType },
      });
    },
    websocket: {
      maxPayloadLength: messageLimit,
      backpressureLimit: pendingLimit,
      closeOnBackpressureLimit: true,
      idleTimeout: 120,
      sendPings: true,
      open(ws) {
        browsers.add(ws);
        ws.data.pending = true;
        unauthenticated++;
        ws.data.timer = setTimeout(
          () => reject(ws, bridgeAuthTimeoutCode),
          authTimeoutMs,
        );
      },
      message(ws, message) {
        if (ws.data.rejected) return;
        if (typeof message !== "string") {
          reject(ws, 1008);
          return;
        }
        if (Buffer.byteLength(message) > messageLimit) {
          reject(ws, ws.data.socket ? 1009 : 1008);
          return;
        }
        if (!ws.data.socket) {
          // A full bridge is not a rejected credential: the tab keeps its token.
          if (connections.size >= 4) {
            reject(ws, 1013);
            return;
          }
          const auth = authenticate(ws, message);
          if (!auth) {
            reject(ws, 1008);
            return;
          }
          ws.data.auth = auth;
          clearTimeout(ws.data.timer);
          settle(ws);
          ws.sendText(
            JSON.stringify({
              method: "bridge.ready",
              params: {
                allowHostChecks: options.allowHostChecks === true,
                auth,
              },
            }),
          );
          ws.data.socket = relay(ws);
          connections.add(ws.data.socket);
          return;
        }

        let id: string | number;
        let line: string;
        try {
          const request = fields(JSON.parse(message), [
            "id",
            "method",
            "params",
          ]);
          id =
            typeof request.id === "number" && Number.isSafeInteger(request.id)
              ? request.id
              : identifier(request.id);
          if (
            typeof request.method !== "string" ||
            !Object.hasOwn(request, "params")
          )
            throw new Error();
          const local =
            devices &&
            deviceMethod(
              devices,
              ws.data.auth === "device" ? ws.data.deviceId : undefined,
              request.method,
              request.params,
            );
          if (local) {
            if (local instanceof Promise)
              void local.then((reply) => {
                if (!ws.data.rejected && browsers.has(ws))
                  ws.sendText(JSON.stringify({ id, ...reply }));
              });
            else ws.sendText(JSON.stringify({ id, ...local }));
            return;
          }
          if (!operatorBridgeMethods.has(request.method)) {
            ws.sendText(
              JSON.stringify({ id, error: { code: "unknown-method" } }),
            );
            return;
          }
          if (request.method === "task.retry") {
            try {
              const { note } = fields(request.params, [
                "id",
                "expectedRetries",
                "note",
                "beyondLimit",
                "confirm",
              ]);
              validateRetryNote(note);
            } catch (error) {
              ws.sendText(
                JSON.stringify({
                  id,
                  error: {
                    code:
                      error instanceof OrchestratorStoreError
                        ? error.code
                        : "invalid-params",
                  },
                }),
              );
              return;
            }
          }
          if (
            options.allowHostChecks !== true &&
            requiresHostCheckOptIn(request.method, request.params)
          ) {
            ws.sendText(
              JSON.stringify({
                id,
                error: { code: "bridge-host-checks-disabled" },
              }),
            );
            return;
          }
          // Re-encode to keep each WebSocket message on exactly one API line.
          line = JSON.stringify({
            id,
            method: request.method,
            params: request.params,
          });
        } catch {
          ws.sendText(
            JSON.stringify({ id: null, error: { code: "invalid-request" } }),
          );
          return;
        }
        const bytes = Buffer.byteLength(line);
        const socket = ws.data.socket;
        if (
          bytes > messageLimit ||
          socket.writableLength + bytes + 1 > pendingLimit
        ) {
          reject(ws, 1009);
          return;
        }
        socket.write(line + "\n");
      },
      close(ws) {
        browsers.delete(ws);
        settle(ws);
        clearTimeout(ws.data.timer);
        ws.data.socket?.destroy();
        const { deviceId, sessionId } = ws.data;
        if (deviceId && sessionId && devices && !devices.stopping?.()) {
          try {
            devices.registry.auditSession(deviceId, sessionId, "closed");
          } catch {
            // Closing the connection does not depend on the audit being available.
          }
        }
      },
    },
  };
  let server: Server;
  try {
    server = Bun.serve(serverOptions);
  } catch (error) {
    if (
      port !== 0 &&
      error instanceof Error &&
      ("code" in error && error.code !== undefined
        ? error.code === "EADDRINUSE"
        : /\bEADDRINUSE\b|address already in use|is port \d+ in use\?/i.test(
            error.message,
          ))
    )
      throw new DevBridgePortInUseError(port);
    throw error;
  }

  const unsubscribe = devices?.registry.onRevoke((id) => {
    for (const ws of browsers) {
      if (ws.data.auth !== "device" || ws.data.deviceId !== id) continue;
      ws.data.rejected = true;
      // Let a session that revoked itself receive its reply before closing.
      queueMicrotask(() => reject(ws, 1008));
    }
  });
  const sweep =
    devices &&
    setInterval(() => {
      for (const ws of browsers) {
        if (ws.data.auth !== "device" || !ws.data.deviceId) continue;
        try {
          if (devices.registry.isActive(ws.data.deviceId)) continue;
        } catch {
          // Close device sessions if their authorization cannot be checked.
        }
        reject(ws, 1008);
      }
    }, 60_000);
  sweep?.unref();

  let closing: Promise<void> | undefined;
  return {
    url: `http://${address}:${server.port}/#${token}`,
    ...(allowed ? { remoteUrl: `${allowed.origin}/#${token}` } : {}),
    close(sessionEnded = false) {
      if (!closing) {
        unsubscribe?.();
        clearInterval(sweep);
        if (sessionEnded)
          for (const browser of browsers)
            browser.close(browser.data.socket ? workplaceEndedCode : 1001);
        closing = server.stop(!sessionEnded);
        for (const socket of connections) socket.destroy();
      }
      return closing;
    },
  };
}
