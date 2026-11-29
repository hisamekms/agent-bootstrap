import { timingSafeEqual } from "node:crypto";
import { connect, type Socket } from "node:net";
import { boundedLines } from "../lines.ts";
import { fields, identifier } from "./model.ts";
import { workplaceEndedCode } from "../operator-ui/session-end.ts";
import { OrchestratorStoreError, validateRetryNote } from "./store.ts";

const csp =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const headers = {
  "Content-Security-Policy": csp,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
export const operatorBridgeMethods: ReadonlySet<string> = new Set([
  "inbox.list",
  "inbox.markSeen",
  "inbox.subscribe",
  "activity.get",
  "activity.subscribe",
  "status",
  "proposal.get",
  "proposal.answer",
  "proposal.answerMany",
  "policy.get",
  "policy.setDefault",
  "policy.setRules",
  "goal.setPolicy",
  "task.setIntegrationPolicy",
  "decision.history",
  "goal.list",
  "goal.get",
  "goal.discard",
  "goal.export",
  "goal.publish",
  "goal.completeAfterMerge",
  "goal.setAutoMerge",
  "goal.merge",
  "goal.closePr",
  "goal.updateBase",
  "goal.retryDecomposition",
  "environment.status",
  "environment.buildPreview",
  "environment.build",
  "workplace.stopPreview",
  "workplace.stop",
  "task.list",
  "task.get",
  "task.retry",
  "hostCheck.clearInterrupted",
  "problem.list",
  "concierge.attach",
  "concierge.input",
  "concierge.draft",
  "concierge.resize",
]);
const messageLimit = 64 * 1024;
const pendingLimit = 1024 * 1024;
const authTimeoutMs = 5000;
const address = "127.0.0.1";

type Client = {
  timer?: ReturnType<typeof setTimeout>;
  pending?: boolean;
  socket?: Socket;
  rejected?: boolean;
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
    development: boolean;
    error(error: Error): Response;
    fetch(request: Request, server: Server): Response | undefined;
    websocket: {
      maxPayloadLength: number;
      backpressureLimit: number;
      closeOnBackpressureLimit: boolean;
      idleTimeout: number;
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
}) {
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

  function authenticate(message: string) {
    try {
      const { token } = fields(JSON.parse(message), ["token"]);
      if (typeof token !== "string") return false;
      const supplied = Buffer.from(token);
      return (
        supplied.length === expected.length &&
        timingSafeEqual(supplied, expected)
      );
    } catch {
      return false;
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

  const server = Bun.serve({
    hostname: address,
    port: 0,
    development: false,
    error() {
      return new Response(null, { status: 500, headers });
    },
    fetch(request, server) {
      const host = `${address}:${server.port}`;
      if (request.headers.get("host") !== host)
        return new Response(null, { status: 403, headers });
      const { pathname } = new URL(request.url);
      const upgrade =
        pathname === "/ws" &&
        request.headers.get("upgrade")?.toLowerCase() === "websocket";
      if (upgrade && request.headers.get("origin") !== `http://${host}`)
        return new Response(null, { status: 403, headers });
      if (request.method !== "GET")
        return new Response(null, { status: 405, headers });
      if (upgrade) {
        if (unauthenticated >= 16)
          return new Response(null, { status: 503, headers });
        if (server.upgrade(request, { data: {}, headers })) return;
        return new Response(null, { status: 400, headers });
      }
      const asset = options.assets.get(
        pathname === "/" ? "/index.html" : pathname,
      );
      if (!asset) return new Response(null, { status: 404, headers });
      return new Response(Buffer.from(asset.body), {
        headers: { ...headers, "Content-Type": asset.contentType },
      });
    },
    websocket: {
      maxPayloadLength: messageLimit,
      backpressureLimit: pendingLimit,
      closeOnBackpressureLimit: true,
      idleTimeout: 0,
      open(ws) {
        browsers.add(ws);
        ws.data.pending = true;
        unauthenticated++;
        ws.data.timer = setTimeout(() => reject(ws, 1008), authTimeoutMs);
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
          if (connections.size >= 4 || !authenticate(message)) {
            reject(ws, 1008);
            return;
          }
          clearTimeout(ws.data.timer);
          settle(ws);
          ws.sendText(
            JSON.stringify({
              method: "bridge.ready",
              params: { allowHostChecks: options.allowHostChecks === true },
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
            request.method === "proposal.answer" &&
            request.params !== null &&
            typeof request.params === "object" &&
            Object.hasOwn(request.params, "approvalDigest")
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
      },
    },
  });

  let closing: Promise<void> | undefined;
  return {
    url: `http://${address}:${server.port}/#${token}`,
    close(sessionEnded = false) {
      if (!closing) {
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
