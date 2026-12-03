import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { RESEARCH_QUESTION_MAX_BYTES } from "../claude-code.ts";
import type { HostService } from "../egress-policy.ts";
import {
  RESEARCH_MCP_BASE_URL,
  RESEARCH_MCP_IP,
  RESEARCH_MCP_PATH,
  RESEARCH_MCP_PORT,
  RESEARCH_TOOL_TIMEOUT_MS,
} from "../research-tool.ts";
import { validateResearchQuestion } from "./model.ts";
import { researchToolOutput, type ResearchResult } from "./research.ts";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
// Keep a long tools/call response alive through the gateway's 60-second idle limit.
const heartbeatMs = 15_000;
// A JSON escape can use six bytes for one input byte.
const maxBodyBytes = 6 * RESEARCH_QUESTION_MAX_BYTES + 2048;
const tool = {
  name: "research",
  description:
    "Research a question using public web sources. Questions can be sent to third parties and are recorded by the host.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", maxLength: RESEARCH_QUESTION_MAX_BYTES },
    },
    required: ["question"],
    additionalProperties: false,
  },
};

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

export function createResearchHttpServer(handle: RequestListener) {
  // These limits cover receiving the request. tools/call streams its response.
  const server = createServer(
    {
      headersTimeout: 10_000,
      requestTimeout: RESEARCH_TOOL_TIMEOUT_MS,
      connectionsCheckingInterval: 1_000,
    },
    handle,
  );
  server.maxConnections = 4;
  return server;
}

export async function openResearchEndpoint(
  research: (
    question: string,
    signal: AbortSignal,
    callerDeadline: number,
  ) => Promise<ResearchResult>,
) {
  const nonce = randomUUID();
  const path = `${RESEARCH_MCP_PATH}/${nonce}`;
  const stop = new AbortController();
  const sockets = new Set<Socket>();
  const requests = new Set<Promise<void>>();
  let invocation:
    | { signal?: AbortSignal; ensureAudit: () => void; callerDeadline: number }
    | undefined;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (
      req.url !== path ||
      !invocation ||
      stop.signal.aborted ||
      invocation.signal?.aborted
    ) {
      res.writeHead(404).end();
      return;
    }
    if (req.headers.origin !== undefined) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    if (
      req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !==
      "application/json"
    ) {
      res.writeHead(415).end();
      return;
    }
    const send = (payload: object) => {
      if (!res.destroyed && !stop.signal.aborted)
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            jsonrpc: "2.0",
            ...payload,
          }),
        );
    };
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBodyBytes) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    let message: Record<string, unknown> | undefined;
    try {
      message = object(
        JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            Buffer.concat(chunks),
          ),
        ),
      );
    } catch {
      send({ id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const id = message?.id;
    if (
      message?.jsonrpc !== "2.0" ||
      typeof message.method !== "string" ||
      (id !== undefined && typeof id !== "string" && typeof id !== "number")
    ) {
      send({ id: null, error: { code: -32600, message: "Invalid request" } });
      return;
    }
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const result = (value: object) => send({ id, result: value });
    const error = (code: number, message: string) =>
      send({ id, error: { code, message } });
    const params = object(message.params);
    switch (message.method) {
      case "initialize": {
        const version = params?.protocolVersion;
        if (typeof version !== "string") {
          error(-32602, "Invalid params");
          return;
        }
        result({
          protocolVersion: versions.includes(version) ? version : versions[0],
          capabilities: { tools: {} },
          serverInfo: { name: "agent-bootstrap-research", version: "0.1.0" },
        });
        return;
      }
      case "ping":
        result({});
        return;
      case "tools/list":
        result({ tools: [tool] });
        return;
      case "tools/call": {
        let question: string;
        try {
          if (params?.name !== "research") throw new Error();
          question = validateResearchQuestion(
            object(params.arguments)?.question,
          );
        } catch {
          error(-32602, "Invalid research tool or question");
          return;
        }
        const disconnected = new AbortController();
        res.once("close", () => disconnected.abort());
        const signal = AbortSignal.any([
          stop.signal,
          disconnected.signal,
          ...(invocation.signal ? [invocation.signal] : []),
        ]);
        if (signal.aborted || res.destroyed) return;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const heartbeat = () => res.write(": research in progress\n\n");
        const finish = (payload: object) => {
          if (!signal.aborted && !res.destroyed)
            res.end(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, ...payload })}\n\n`,
            );
        };
        heartbeat();
        const timer = setInterval(heartbeat, heartbeatMs);
        try {
          invocation.ensureAudit();
          finish({
            result: researchToolOutput(
              await research(question, signal, invocation.callerDeadline),
            ),
          });
        } catch {
          finish({ error: { code: -32603, message: "Research unavailable" } });
        } finally {
          clearInterval(timer);
        }
        return;
      }
      default:
        error(-32601, "Method not found");
    }
  }

  const server = createResearchHttpServer((req, res) => {
    const pending = handle(req, res).catch(() => {
      res.destroy();
    });
    requests.add(pending);
    void pending.finally(() => requests.delete(pending));
  });
  server.on("connection", (socket) => {
    if (sockets.size >= server.maxConnections) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port: loopbackPort } = server.address() as AddressInfo;
  const service: HostService = {
    ip: RESEARCH_MCP_IP,
    port: RESEARCH_MCP_PORT,
    loopbackPort,
  };
  let closing: Promise<void> | undefined;
  return {
    service,
    url: `${RESEARCH_MCP_BASE_URL}/${nonce}`,
    activate(
      ensureAudit: () => void,
      signal: AbortSignal | undefined,
      callerDeadline: number,
    ) {
      invocation = { ensureAudit, callerDeadline, ...(signal && { signal }) };
    },
    deactivate() {
      stop.abort();
    },
    close() {
      if (closing) return closing;
      stop.abort();
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      for (const socket of sockets) socket.destroy();
      return (closing = Promise.all([closed, ...requests]).then(() => {}));
    },
  };
}
