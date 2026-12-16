import {
  isProposal,
  isProposalFiles,
  isProposalFileDiff,
  isProposalFileContent,
  validReviewFindings,
  validWorkflowActivity,
  validGoalRecords,
  validOutputLanguageSettings,
  validProjectInstructions,
  validGoalFailureSummary,
  validTaskChanges,
  type Methods,
  type Push,
} from "./protocol.ts";

type Reply =
  | { id: number; result: unknown }
  | { id: number; error: { code: string; message?: string } };

/** Use wss: on an https page (such as behind an HTTPS reverse proxy). */
export function socketUrl(page: { protocol: string; host: string }) {
  return `${page.protocol === "https:" ? "wss:" : "ws:"}//${page.host}/ws`;
}

export function resumeAction(
  state: number,
  connectionAgeMs: number,
  connected: boolean,
  probeFailed = false,
) {
  if (
    state === WebSocket.CLOSED ||
    state === WebSocket.CLOSING ||
    // A socket that never finished connecting or subscribing is stale too.
    ((state === WebSocket.CONNECTING ||
      (state === WebSocket.OPEN && !connected)) &&
      connectionAgeMs >= 10_000)
  )
    return "reconnect";
  if (state === WebSocket.OPEN && connected)
    return probeFailed ? "reconnect" : "probe";
  return "wait";
}

export class WorkplaceChannel {
  private currentSocket: WebSocket;
  get socket() {
    return this.currentSocket;
  }
  private hostChecksAllowed = false;
  get allowHostChecks() {
    return this.hostChecksAllowed;
  }
  private nextId = 0;
  private readonly pending = new Map<
    number,
    {
      socket: WebSocket;
      method: keyof Methods;
      timer: ReturnType<typeof setTimeout> | undefined;
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
    }
  >();

  private readonly onPush: (message: Push) => void;

  constructor(onPush: (message: Push) => void) {
    this.onPush = onPush;
    this.currentSocket = this.open();
  }

  reconnect() {
    this.currentSocket.close();
    this.rejectPending(this.currentSocket);
    this.hostChecksAllowed = false;
    this.currentSocket = this.open();
    return this.currentSocket;
  }

  private rejectPending(socket: WebSocket) {
    for (const [id, request] of this.pending) {
      if (request.socket !== socket) continue;
      this.pending.delete(id);
      clearTimeout(request.timer);
      request.reject(new Error("disconnected"));
    }
  }

  private open() {
    const socket = new WebSocket(socketUrl(location));
    socket.addEventListener("message", ({ data }) => {
      if (socket !== this.currentSocket || typeof data !== "string") return;
      const message = JSON.parse(data) as Reply | Push;
      if (!("id" in message)) {
        if (message.method === "bridge.ready") {
          this.hostChecksAllowed = message.params.allowHostChecks === true;
        }
        this.onPush(message);
        return;
      }
      const request = this.pending.get(message.id);
      if (!request || request.socket !== socket) return;
      this.pending.delete(message.id);
      clearTimeout(request.timer);
      if ("error" in message) {
        const { code, message: reason } = message.error;
        request.reject(
          new Error(
            request.method === "goal.editNote" &&
              code === "invalid-params" &&
              (reason === "stale-goal-note" || reason === "stale-planner-ask")
              ? reason
              : code,
          ),
        );
      } else request.resolve(message.result);
    });
    socket.addEventListener("close", () => this.rejectPending(socket));
    return socket;
  }

  request<M extends keyof Methods>(
    method: M,
    params: Methods[M]["params"],
    timeoutMs?: number,
  ): Promise<Methods[M]["result"]> {
    return new Promise<unknown>((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) {
        reject(new Error("disconnected"));
        return;
      }
      const id = ++this.nextId;
      this.socket.send(JSON.stringify({ id, method, params }));
      this.pending.set(id, {
        socket: this.socket,
        method,
        timer:
          timeoutMs === undefined
            ? undefined
            : setTimeout(() => {
                this.pending.delete(id);
                reject(new Error("timeout"));
              }, timeoutMs),
        reject,
        resolve(value) {
          if (
            (method === "proposal.get" && !isProposal(value)) ||
            (method === "proposal.files" && !isProposalFiles(value)) ||
            (method === "proposal.fileDiff" && !isProposalFileDiff(value)) ||
            (method === "proposal.fileContent" &&
              !isProposalFileContent(value)) ||
            !validGoalFailureSummary(method, value) ||
            !validTaskChanges(method, value) ||
            !validGoalRecords(method, value) ||
            !validReviewFindings(method, value) ||
            !validProjectInstructions(method, value) ||
            !validOutputLanguageSettings(method, value) ||
            !validWorkflowActivity(method, value)
          )
            reject(new Error("invalid-response"));
          else resolve(value);
        },
      });
    }) as Promise<Methods[M]["result"]>;
  }
}
