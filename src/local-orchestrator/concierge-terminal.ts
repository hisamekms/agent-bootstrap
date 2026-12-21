import {
  isTerminalSize,
  type TerminalAttachment,
  type TerminalExit,
  type TerminalSink,
} from "../sandbox-runtime.ts";
import {
  advanceResponse,
  responseGraceMs,
  type ResponseInput,
  type ResponseNotice,
  type ResponseState,
} from "./concierge-response-tracker.ts";
import { isLifecycleSignalId } from "./memory.ts";
import type { ActorKind } from "./model.ts";
import { createTerminalFilter } from "./terminal-filter.ts";
import { createTerminalScreen } from "./terminal-screen.ts";

export const conciergeTerminalSize = { cols: 120, rows: 36 } as const;

/** The standalone CLI still presents the host-screened PTY to the operator. */
export async function attachConciergeConsole(
  attach: (sink: TerminalSink) => Promise<TerminalAttachment>,
  signal?: AbortSignal,
  input = process.stdin,
  output = process.stdout,
): Promise<TerminalExit> {
  if (!input.isTTY || !output.isTTY)
    throw new Error("Concierge requires an operator TTY");
  signal?.throwIfAborted();
  const size = () =>
    isTerminalSize(output.columns, output.rows)
      ? { cols: output.columns, rows: output.rows }
      : conciergeTerminalSize;
  const filter = createTerminalFilter();
  const { terminal, finished } = await attach({
    ...size(),
    data(chunk) {
      if (!signal?.aborted) {
        const filtered = filter.push(chunk);
        if (filtered.length) output.write(filtered);
      }
    },
  });
  const raw = input.isRaw === true;
  const flowing = input.readableFlowing === true;
  const failed = Promise.withResolvers<never>();
  let active = true;
  const interact = (action: () => void) => {
    if (!active || signal?.aborted) return;
    try {
      action();
    } catch (error) {
      active = false;
      failed.reject(error);
    }
  };
  const write = (chunk: Uint8Array | string) => {
    interact(() => {
      terminal.write(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
  };
  const resize = () => {
    const { cols, rows } = size();
    interact(() => terminal.resize(cols, rows));
  };
  const restore = () => {
    active = false;
    input.off("data", write);
    output.off("resize", resize);
    if (!flowing) input.pause();
    if (input.isRaw !== raw) input.setRawMode(raw);
  };
  const restoreOnAbort = () => {
    try {
      restore();
    } catch (error) {
      failed.reject(error);
    }
  };
  try {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", restoreOnAbort, { once: true });
    input.setRawMode(true);
    input.on("data", write);
    output.on("resize", resize);
    const exit = Promise.race([finished, failed.promise]);
    resize();
    return await exit;
  } finally {
    signal?.removeEventListener("abort", restoreOnAbort);
    restore();
  }
}

const replayLimit = 512 * 1024;
const startupInputLimit = 16 * 1024;
const startupKeyWaitMs = 90_000;
const menuRowsAboveInput = 8;
const outputLimit = 4096;
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
// oxlint-disable-next-line no-control-regex -- Match a partial bracketed-paste marker.
const partialPasteMarker = /\x1b(?:\[(?:2(?:0[01]?)?)?)?$/u;
const lifecycleSignalLabel = "[agent-bootstrap host lifecycle signal ";
// oxlint-disable-next-line no-control-regex -- Match the PTY escape protocol.
const ansiCsi = /\x1b\[[0-?]*[ -/]*[@-~]/gu;
// Keep Claude Code's permission, question, plan and workspace trust indicators together.
const dialogMarkers =
  /(?:[❯>]\s*\d+\.|\bDo you want\b|\bWould you like\b|\bAskUserQuestion\b|\bExitPlanMode\b|\bQuick safety check\b)/iu;
const promptIndent = 2;
const inputTokens =
  // oxlint-disable-next-line no-control-regex -- Match terminal key and mouse reports.
  /\x1b\[M[\s\S]{3}|\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[@-~]|[\s\S]/gu;

function hasDialogMarker(row: string) {
  return dialogMarkers.test(row.replace(/\s+/gu, " "));
}

function isPrintable(token: string) {
  const code = token.codePointAt(0)!;
  return code >= 32 && (code < 127 || code > 159);
}

export const SIGNAL_BLOCK_REASONS = [
  "terminal-unavailable",
  "pending-draft",
  "synchronizing",
  "screen-untrusted",
  "input-box-missing",
  "input-not-empty",
  "cursor-outside-input",
  "input-cursor-unverified",
  "dialog-visible",
] as const;

export type SignalBlockReason = (typeof SIGNAL_BLOCK_REASONS)[number];

export type ConciergeNoticeCode =
  | "input-transferred"
  | ResponseNotice
  | "terminal-ready"
  | "draft-failed"
  | "input-discarded"
  | "host-signal"
  | "recycle-started"
  | "recycle-finished"
  | "concierge-idle"
  | "concierge-new-session"
  | "concierge-stopped";

export interface ConciergeVmWait {
  detail: string;
  runningActors: ActorKind[];
}

export interface ConciergeDraftQueue {
  drafts: string[];
  phase?: "starting" | "restarting";
  vmWait?: ConciergeVmWait;
}

type TerminalEvent =
  | { method: "concierge.output"; params: { data: string } }
  | { method: "concierge.exit"; params: TerminalExit }
  | { method: "concierge.draftQueue"; params: ConciergeDraftQueue }
  | {
      method: "concierge.notice";
      params: {
        code: ConciergeNoticeCode;
        reason?: ConciergeDraftFailureReason;
      };
    };

type TerminalClient = (event: TerminalEvent) => void;

export type ConciergeTerminalHub = ReturnType<
  typeof createConciergeTerminalHub
>;

export const CONCIERGE_DRAFT_FAILURE_REASONS = [
  "terminal-not-ready",
  "wait-timeout",
  "terminal-stopped",
  "terminal-exited",
  "terminal-restarting",
  "new-session",
] as const;

export type ConciergeDraftFailureReason =
  (typeof CONCIERGE_DRAFT_FAILURE_REASONS)[number];

export type ConciergeDraftQueueStatus =
  "ready" | "terminal-idle" | "terminal-unavailable" | "terminal-restarting";

type DraftCallbacks = {
  onQueued(status: ConciergeDraftQueueStatus, waitMs: number): void;
  onDelivered(waitedMs: number): void;
  onFailed(reason: ConciergeDraftFailureReason, waitedMs: number): void;
};

type InputSegment = { deadline: number } & (
  | { kind: "keys"; bytes: Uint8Array }
  | {
      kind: "draft";
      bytes: Uint8Array;
      text: string;
      queuedAt: number;
      callbacks: DraftCallbacks;
    }
);

export function createConciergeTerminalHub({
  managed = false,
  now = Date.now,
  onDemand,
  // Match the 15-minute Concierge recycle retry cap. Allow a 10-minute
  // VM job ahead of boot, with five minutes for boot and PTY readiness.
  draftWaitMs = 15 * 60_000,
  schedule = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
}: {
  managed?: boolean;
  now?: () => number;
  onDemand?: () => void;
  draftWaitMs?: number;
  schedule?: (fn: () => void, ms: number) => () => void;
} = {}) {
  let responseState: ResponseState = "inactive";
  let cancelResponseGrace: (() => void) | undefined;
  let responseNotices: ResponseNotice[] = [];
  const filterOptions = {
    onTitle: (title: string) => queueResponseNotice({ type: "title", title }),
    onProgress: (state: number) =>
      queueResponseNotice({ type: "progress", state }),
  };
  let filter = createTerminalFilter(filterOptions);
  const replay = Buffer.alloc(replayLimit);
  const clients = new Set<TerminalClient>();
  let cursor = 0;
  let size = 0;
  let startupBytes: number | undefined = 0;
  let owner: TerminalClient | undefined;
  let attached: TerminalAttachment | undefined;
  let attachmentReady = false;
  let requestedSize: { cols: number; rows: number } | undefined;
  let inputQueue: InputSegment[] = [];
  let queuedBytes = 0;
  let cancelInputTimeout: (() => void) | undefined;
  let inputTimeoutAt: number | undefined;
  let queueUpdateScheduled = false;
  let lastDraftQueue = "";
  let awaitingPasteOutput = false;
  let flushingInput = false;
  let inputSeenUsable = false;
  let exited = false;
  let starting = false;
  let restarting = false;
  let idling = false;
  let stopped = false;
  let vmWait: ConciergeVmWait | undefined;
  let lastInputAt = now();
  let lastOutputAt = lastInputAt;
  let pendingDraft = false;
  let previousInputByte: number | undefined;
  let submittedDraft = false;
  let inPaste = false;
  let inputFragment = "";
  const screen = createTerminalScreen(
    conciergeTerminalSize.cols,
    conciergeTerminalSize.rows,
  );
  let signalPaste:
    | {
        text: string;
        output: string;
        outputBytes: number;
        dialogSeen: boolean;
        overflow: boolean;
        resized: boolean;
        onAbortPaste(reason: "operator-input"): boolean;
      }
    | undefined;

  function inputBox(rows: string[]) {
    const isBorder = (row: string) =>
      row.length * 2 >= screen.cols && /^─+$/u.test(row);
    const bottom = rows.findLastIndex(isBorder);
    if (bottom < 2) return;
    const top = rows.slice(0, bottom).findLastIndex(isBorder);
    if (top < 0 || bottom - top < 2) return;
    const [prompt, gap] = screen.cells(top + 1);
    if (prompt?.text !== "❯" || (gap?.text !== " " && gap?.text !== "\u00a0"))
      return;
    return { top, bottom };
  }

  function menuOptionAboveInput(rows: string[], top: number) {
    // A dialog may keep a bordered free-text field below its menu options.
    return rows
      .slice(Math.max(0, top - menuRowsAboveInput), top)
      .some((row) => /^\s*[❯>]\s*\d+\./u.test(row.replace(/\s+/gu, " ")));
  }

  function signalEcho(
    text: string,
    rows: string[],
    { top, bottom }: { top: number; bottom: number },
  ) {
    const content =
      rows[top + 1]!.slice(promptIndent) + rows.slice(top + 2, bottom).join("");
    if (content.replace(/\s/gu, "") !== text.replace(/\s/gu, "")) return false;

    let last = { row: top + 1, col: promptIndent - 1 };
    let inverse: { row: number; col: number } | undefined;
    for (let row = top + 1; row < bottom; row++) {
      const cells = screen.cells(row);
      for (let col = 0; col < cells.length; col++) {
        const cell = cells[col]!;
        if (cell.inverse) {
          if (inverse) return false;
          inverse = { row, col };
        }
        if ((row !== top + 1 || col >= promptIndent) && cell.text.trim())
          last = { row, col: col + cell.width - 1 };
      }
    }
    const next =
      last.col + 1 < screen.cols
        ? { row: last.row, col: last.col + 1 }
        : { row: last.row + 1, col: promptIndent };
    return inverse?.row === next.row && inverse.col === next.col;
  }

  function readReplay(length: number) {
    const start = (cursor - length + replayLimit) % replayLimit;
    const first = Math.min(length, replayLimit - start);
    return Buffer.concat(
      [
        replay.subarray(start, start + first),
        replay.subarray(0, length - first),
      ],
      length,
    );
  }

  function notice(code: ConciergeNoticeCode) {
    for (const client of clients)
      client({ method: "concierge.notice", params: { code } });
  }

  function updateResponse(input: ResponseInput) {
    const [next, code] = advanceResponse(responseState, input);
    if (next !== responseState) {
      cancelResponseGrace?.();
      cancelResponseGrace = undefined;
      responseState = next;
      if (next === "cleared") {
        cancelResponseGrace = schedule(() => {
          cancelResponseGrace = undefined;
          const finished = updateResponse({ type: "grace-elapsed" });
          if (finished) notice(finished);
        }, responseGraceMs);
      }
    }
    return code;
  }

  function queueResponseNotice(input: ResponseInput) {
    const code = updateResponse(input);
    if (code) responseNotices.push(code);
  }

  function resetFilter() {
    updateResponse({ type: "reset" });
    filter = createTerminalFilter(filterOptions);
  }

  function readyResponse() {
    if (attachmentReady && hub.status === "ready")
      updateResponse({ type: "ready" });
  }

  function publishOutput(bytes: Uint8Array) {
    const tail = bytes.subarray(Math.max(0, bytes.length - replayLimit));
    const first = Math.min(tail.length, replayLimit - cursor);
    replay.set(tail.subarray(0, first), cursor);
    replay.set(tail.subarray(first), 0);
    cursor = (cursor + tail.length) % replayLimit;
    size = Math.min(size + tail.length, replayLimit);
    if (clients.size) {
      const data = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).toString("base64");
      for (const client of clients)
        client({ method: "concierge.output", params: { data } });
    }
  }

  function dialogVisible(rows: string[], box: { top: number; bottom: number }) {
    return (
      menuOptionAboveInput(rows, box.top) ||
      rows.slice(box.bottom + 1).some(hasDialogMarker)
    );
  }

  function inputScreen() {
    if (
      !attachmentReady ||
      hub.status !== "ready" ||
      !screen.trusted ||
      screen.synchronizing
    )
      return;
    const rows = screen.rows();
    const box = inputBox(rows);
    if (box ? dialogVisible(rows, box) : rows.some(hasDialogMarker))
      return "dialog";
    if (box) return "usable";
  }

  function publishDraftQueue() {
    if (queueUpdateScheduled) return;
    queueUpdateScheduled = true;
    queueMicrotask(() => {
      queueUpdateScheduled = false;
      const params = hub.draftQueue;
      const snapshot =
        params.phase || params.vmWait || params.drafts.length
          ? JSON.stringify(params)
          : "";
      if (snapshot === lastDraftQueue) return;
      lastDraftQueue = snapshot;
      for (const client of clients) {
        try {
          client({ method: "concierge.draftQueue", params });
        } catch {
          // A disconnected client cannot interrupt queued input.
        }
      }
    });
  }

  function scheduleInputTimeout() {
    const deadline = inputQueue[0]?.deadline;
    if (inputTimeoutAt === deadline) return;
    cancelInputTimeout?.();
    inputTimeoutAt = deadline;
    cancelInputTimeout =
      deadline === undefined
        ? undefined
        : schedule(
            () => {
              inputTimeoutAt = undefined;
              cancelInputTimeout = undefined;
              tryFlushInput();
            },
            Math.max(0, deadline - now()),
          );
  }

  function resetQueueWait() {
    cancelInputTimeout?.();
    cancelInputTimeout = undefined;
    inputTimeoutAt = undefined;
    awaitingPasteOutput = false;
  }

  function changeInputOwner(client: TerminalClient | undefined) {
    if (owner === client) return;
    owner = client;
    // A draft is authorized at admission. Unsent keystrokes belong to the old owner.
    // The previous owner already receives input-transferred.
    inputQueue = inputQueue.filter((segment) => segment.kind === "draft");
    queuedBytes = inputQueue.reduce(
      (total, segment) => total + segment.bytes.byteLength,
      0,
    );
    if (!inputQueue.length) resetQueueWait();
    else scheduleInputTimeout();
  }

  function notifyDraft(callback: () => void) {
    queueMicrotask(() => {
      try {
        callback();
      } catch {
        // An outcome audit failure cannot interrupt terminal I/O.
      }
    });
  }

  function notifyInputDiscarded(
    code: "draft-failed" | "input-discarded",
    reason: ConciergeDraftFailureReason,
  ) {
    // Let the terminal's lifecycle notice arrive before the discard notice.
    const recipients = [...clients];
    queueMicrotask(() => {
      for (const client of recipients) {
        try {
          client({ method: "concierge.notice", params: { code, reason } });
        } catch {
          // Continue notifying other clients after a disconnect.
        }
      }
    });
  }

  function reportDiscarded(
    discarded: InputSegment[],
    reason: ConciergeDraftFailureReason,
  ) {
    const discardedAt = now();
    for (const segment of discarded) {
      if (segment.kind !== "draft") continue;
      notifyDraft(() =>
        segment.callbacks.onFailed(reason, discardedAt - segment.queuedAt),
      );
    }
    if (!discarded.length) return;
    const lostDraft = discarded.some((segment) => segment.kind === "draft");
    if (lostDraft) publishDraftQueue();
    notifyInputDiscarded(
      lostDraft ? "draft-failed" : "input-discarded",
      reason,
    );
  }

  function discardInput(reason: ConciergeDraftFailureReason) {
    const discarded = inputQueue.splice(0);
    queuedBytes = 0;
    resetQueueWait();
    reportDiscarded(discarded, reason);
  }

  function shiftInput() {
    const segment = inputQueue.shift()!;
    queuedBytes -= segment.bytes.byteLength;
    return segment;
  }

  function enqueueInput(
    segment: InputSegment,
    status: ConciergeDraftQueueStatus,
  ) {
    if (queuedBytes + segment.bytes.byteLength > startupInputLimit)
      throw new Error("Concierge startup input limit exceeded");
    const first = inputQueue.length === 0;
    if (segment.kind === "draft")
      segment.callbacks.onQueued(status, draftWaitMs);
    inputQueue.push(segment);
    queuedBytes += segment.bytes.byteLength;
    lastInputAt = now();
    if (first) scheduleInputTimeout();
    if (segment.kind === "draft") publishDraftQueue();
    if (
      status === "terminal-idle" &&
      !starting &&
      !idling &&
      (stopped || first)
    ) {
      try {
        onDemand?.();
      } catch (error) {
        discardInput("terminal-stopped");
        throw error;
      }
    }
  }

  function tryFlushInput() {
    if (flushingInput || (inputSeenUsable && !inputQueue.length)) return;
    flushingInput = true;
    try {
      const expired: InputSegment[] = [];
      const at = now();
      while (inputQueue[0] && inputQueue[0].deadline <= at)
        expired.push(shiftInput());
      reportDiscarded(expired, "wait-timeout");
      while (!awaitingPasteOutput) {
        const state = inputScreen();
        if (state === "usable" && !inputSeenUsable) {
          inputSeenUsable = true;
          publishDraftQueue();
        }
        const segment = inputQueue[0];
        if (!segment) break;
        // A startup dialog can consume keys before the first draft. Keys left
        // after a delivered draft still need the usable input box.
        if (
          state !== "usable" &&
          (state !== "dialog" || inputSeenUsable || segment.kind !== "keys")
        )
          break;
        shiftInput();
        if (segment.kind === "draft") awaitingPasteOutput = true;
        try {
          writeNow(segment.bytes);
        } catch {
          inputQueue.unshift(segment);
          discardInput("terminal-stopped");
          return;
        }
        if (segment.kind === "draft") {
          publishDraftQueue();
          const waitedMs = now() - segment.queuedAt;
          notifyDraft(() => segment.callbacks.onDelivered(waitedMs));
        }
      }
      if (!inputQueue.length) resetQueueWait();
      else scheduleInputTimeout();
    } finally {
      flushingInput = false;
    }
  }

  function writeNow(input: Uint8Array) {
    if (input.length) {
      if (signalPaste) {
        // Operator bytes are always forwarded, even if the abort fails.
        let erase = false;
        try {
          erase = signalPaste.onAbortPaste("operator-input");
        } catch {
          erase = false;
        }
        try {
          hub.abortLifecycleSignal(erase);
        } catch {
          signalPaste = undefined;
        }
      }
      lastInputAt = now();
      if (input.includes(13)) submittedDraft = false;
      let previous = previousInputByte;
      const combined = inputFragment + Buffer.from(input).toString();
      inputFragment = partialPasteMarker.exec(combined)?.[0] ?? "";
      const text = combined.slice(0, combined.length - inputFragment.length);
      for (const { 0: token, index } of text.matchAll(inputTokens)) {
        if (token === pasteEnd) inPaste = false;
        else if (token === "\x03") {
          if (!inPaste) pendingDraft = submittedDraft = false;
        } else if (token === "\r" && !inPaste) {
          submittedDraft =
            pendingDraft &&
            index === combined.length - 1 &&
            previous !== 27 &&
            previous !== 92;
        } else {
          if (token === pasteStart) inPaste = true;
          if (inPaste || isPrintable(token)) {
            pendingDraft = true;
            submittedDraft = false;
          }
        }
        previous = token.charCodeAt(token.length - 1);
      }
      previousInputByte = input.at(-1);
    }
    attached!.terminal.write(input);
  }

  function exit(result: TerminalExit) {
    if (exited) return;
    exited = true;
    resetFilter();
    attached = undefined;
    inputSeenUsable = false;
    owner = undefined;
    starting = restarting = idling = false;
    vmWait = undefined;
    discardInput("terminal-exited");
    for (const client of clients)
      client({ method: "concierge.exit", params: result });
    clients.clear();
  }

  const hub = {
    exit,
    managed,
    notice,
    discardQueuedInput: discardInput,
    get queuedDraftCount() {
      return inputQueue.filter((segment) => segment.kind === "draft").length;
    },
    get draftQueue(): ConciergeDraftQueue {
      const drafts = inputQueue.flatMap((segment) =>
        segment.kind === "draft" ? [segment.text] : [],
      );
      const phase =
        restarting || (idling && drafts.length)
          ? "restarting"
          : starting || (drafts.length && !inputSeenUsable)
            ? "starting"
            : undefined;
      return {
        drafts,
        ...(phase && { phase }),
        ...(vmWait && { vmWait }),
      };
    },
    get acceptsDraft() {
      return (
        !exited &&
        (hub.status === "ready" || !!onDemand || starting || restarting)
      );
    },
    get terminalSize() {
      return requestedSize ?? conciergeTerminalSize;
    },
    get activity() {
      return { lastInputAt, lastOutputAt, pendingDraft };
    },
    prepareOnDemand() {
      hub.beginStartup();
      stopped = false;
      idling = false;
      inputSeenUsable = false;
      resetFilter();
      startupBytes = 0;
      screen.reset();
    },
    beginStartup() {
      if (starting) return;
      starting = true;
      publishDraftQueue();
    },
    setVmWait(wait?: ConciergeVmWait) {
      if (
        wait?.detail === vmWait?.detail &&
        wait?.runningActors.join(",") === vmWait?.runningActors.join(",")
      )
        return;
      vmWait = wait;
      publishDraftQueue();
    },
    announceNewSession() {
      // The host banner belongs in client replay, outside the guest screen.
      publishOutput(
        Buffer.from("\r\n\x1b[0m--- Concierge の新しい会話 ---\r\n"),
      );
      notice("concierge-new-session");
    },
    disableOnDemand() {
      onDemand = undefined;
    },
    beginIdleShutdown() {
      idling = true;
      updateResponse({ type: "reset" });
      publishDraftQueue();
    },
    get hasOnDemandInput() {
      return inputQueue.length > 0;
    },
    beginRecycle() {
      stopped = false;
      restarting = true;
      attached = undefined;
      inputSeenUsable = false;
      awaitingPasteOutput = false;
      // Raw keys belong to the old PTY. Keep authorized drafts and their deadlines.
      inputQueue = inputQueue.filter((segment) => segment.kind === "draft");
      queuedBytes = inputQueue.reduce(
        (total, segment) => total + segment.bytes.byteLength,
        0,
      );
      scheduleInputTimeout();
      resetFilter();
      hub.data(Buffer.from("\r\n\x1b[0m--- Concierge VM restart ---\r\n"));
      screen.reset();
      startupBytes = 0;
      notice("recycle-started");
      publishDraftQueue();
    },
    finishRecycle() {
      restarting = false;
      readyResponse();
      notice("recycle-finished");
      publishDraftQueue();
      tryFlushInput();
    },
    stopSession(preserveOnDemandInput = false, notify = true) {
      resetFilter();
      attached = undefined;
      starting = restarting = false;
      vmWait = undefined;
      idling = false;
      inputSeenUsable = false;
      if (!preserveOnDemandInput) discardInput("terminal-stopped");
      publishDraftQueue();
      if (stopped) return;
      stopped = true;
      if (notify) notice(onDemand ? "concierge-idle" : "concierge-stopped");
    },
    get screenUntrustedReason() {
      return screen.untrustedReason;
    },
    get lifecycleSignalBlock(): SignalBlockReason | undefined {
      if (inputQueue.length) return "pending-draft";
      if (hub.status !== "ready") return "terminal-unavailable";
      if (!screen.trusted) return "screen-untrusted";
      if (pendingDraft) return "pending-draft";
      if (screen.synchronizing) return "synchronizing";
      const rows = screen.rows();
      const box = inputBox(rows);
      if (!box) return "input-box-missing";
      if (menuOptionAboveInput(rows, box.top)) return "dialog-visible";
      if (box.bottom - box.top !== 2 || rows[box.top + 1]!.trim() !== "❯")
        return "input-not-empty";
      if (rows.slice(box.bottom + 1).some(hasDialogMarker))
        return "dialog-visible";
      if (screen.cursor.row !== box.top + 1) return "cursor-outside-input";
      if (!signalEcho("", rows, box)) return "input-cursor-unverified";
      return undefined;
    },
    get canPasteLifecycleSignal(): boolean {
      return hub.lifecycleSignalBlock === undefined;
    },
    /** Whether a host signal is pasted and not yet submitted or aborted. */
    get signalPending(): boolean {
      return signalPaste !== undefined;
    },
    pasteLifecycleSignal(
      signalId: string,
      onAbortPaste: (reason: "operator-input") => boolean,
    ) {
      if (!isLifecycleSignalId(signalId))
        throw new Error("Invalid Concierge lifecycle signal ID");
      if (!hub.canPasteLifecycleSignal)
        throw new Error(
          "Concierge terminal is unavailable for lifecycle input",
        );
      if (signalPaste)
        throw new Error("Another host signal is pending in the terminal");
      const text = `${lifecycleSignalLabel}${signalId}] This message is from the host, not the operator. Call orchestrator get_inbox.`;
      signalPaste = {
        text,
        output: "",
        outputBytes: 0,
        dialogSeen: false,
        overflow: false,
        resized: false,
        onAbortPaste,
      };
      attached!.terminal.write(Buffer.from(`${pasteStart}${text}${pasteEnd}`));
    },
    lifecycleSignalVerification() {
      const paste = signalPaste;
      if (!paste || hub.status !== "ready") return "terminal-unavailable";
      if (paste.overflow || paste.resized) return "echo-unverified";
      if (!screen.trusted) return "screen-untrusted";
      const rows = screen.rows();
      const box = inputBox(rows);
      if (
        paste.dialogSeen ||
        (box && dialogVisible(rows, box)) ||
        hasDialogMarker(paste.output.replace(ansiCsi, " "))
      )
        return "dialog-marker";
      // Enter and erase both require a complete, exact echo with Ink's
      // cursor at its end. A dialog stays disqualifying after it is erased.
      // A cursor parked above the box can be the start of a new redraw.
      return !screen.synchronizing &&
        box &&
        screen.cursor.row > box.top &&
        signalEcho(paste.text, rows, box)
        ? "echoed"
        : "waiting";
    },
    abortLifecycleSignal(erase: boolean) {
      const paste = signalPaste;
      const verified =
        erase && paste && hub.lifecycleSignalVerification() === "echoed";
      signalPaste = undefined;
      if (!paste || !verified) return;
      try {
        attached!.terminal.write(Buffer.from("\x7f".repeat(paste.text.length)));
      } catch {
        // A failed edit must not enable submission or consume operator input.
      }
    },
    submitLifecycleSignal() {
      if (hub.lifecycleSignalVerification() !== "echoed")
        throw new Error("Concierge lifecycle input was not verified");
      signalPaste = undefined;
      attached!.terminal.write(Buffer.from("\r"));
      try {
        notice("host-signal");
      } catch {
        // A disconnected client cannot change the result of the PTY write.
      }
    },
    start(
      attachment: TerminalAttachment,
      onReady?: () => void,
      attachedSize: { cols: number; rows: number } = requestedSize ??
        conciergeTerminalSize,
    ) {
      if (attached || exited)
        throw new Error("Concierge terminal already started");
      stopped = false;
      inputSeenUsable = false;
      attached = attachment;
      attachmentReady = false;
      updateResponse({ type: "reset" });
      const { cols, rows } = hub.terminalSize;
      screen.resize(attachedSize.cols, attachedSize.rows);
      screen.reset();
      // The PTY sink can receive startup bytes before its attachment resolves.
      // Only replay a complete startup, beginning at this session's boundary.
      if (startupBytes && startupBytes <= replayLimit)
        screen.write(readReplay(startupBytes).toString());
      const sizeChanged =
        cols !== attachedSize.cols || rows !== attachedSize.rows;
      startupBytes = undefined;
      pendingDraft = submittedDraft = inPaste = false;
      inputFragment = "";
      previousInputByte = undefined;
      signalPaste = undefined;
      lastInputAt = lastOutputAt = now();
      const finished = (result: TerminalExit) => {
        if (attached !== attachment) return;
        if (managed) {
          resetFilter();
          attached = undefined;
        } else exit(result);
      };
      void attachment.finished.then(finished, () =>
        finished({ exitCode: null }),
      );
      if (sizeChanged) {
        try {
          attachment.terminal.resize(cols, rows);
          screen.resize(cols, rows);
        } catch {
          // The remembered size is best effort during startup. Keep the
          // screen at the size the PTY still renders.
        }
      }
      try {
        onReady?.();
      } catch (error) {
        attached = undefined;
        discardInput("terminal-stopped");
        if (!managed) exit({ exitCode: null });
        throw error;
      }
      starting = false;
      attachmentReady = true;
      readyResponse();
      publishDraftQueue();
      tryFlushInput();
    },
    get status() {
      return exited
        ? "terminal-exited"
        : restarting
          ? "terminal-restarting"
          : attached && !idling
            ? "ready"
            : onDemand
              ? "terminal-idle"
              : "terminal-unavailable";
    },
    data(chunk: Uint8Array) {
      if (exited) return;
      if (chunk.length) {
        lastOutputAt = now();
      }
      const paste = signalPaste;
      if (paste && !paste.overflow && !paste.resized) {
        paste.outputBytes += chunk.length;
        paste.overflow = paste.outputBytes > outputLimit;
      }
      const filtered = filter.push(chunk);
      const notices = responseNotices;
      if (notices.length) responseNotices = [];
      if (filtered.length) {
        awaitingPasteOutput = false;
        if (submittedDraft) pendingDraft = submittedDraft = false;
        const output = Buffer.from(filtered).toString();
        if (paste && paste.output.length < outputLimit)
          paste.output += output.slice(0, outputLimit - paste.output.length);
        if (startupBytes !== undefined)
          startupBytes = Math.min(
            replayLimit + 1,
            startupBytes + filtered.length,
          );
        else
          screen.write(
            output,
            paste && !paste.overflow && !paste.resized && !paste.dialogSeen
              ? (row) => {
                  paste.dialogSeen ||= hasDialogMarker(row);
                }
              : undefined,
          );
        publishOutput(filtered);
      }
      for (const code of notices) notice(code);
      if (filtered.length) tryFlushInput();
    },
    attach(client: TerminalClient) {
      const previous = owner;
      clients.add(client);
      changeInputOwner(client);
      if (previous && previous !== client)
        previous({
          method: "concierge.notice",
          params: { code: "input-transferred" },
        });
      return readReplay(size).toString("base64");
    },
    detach(client: TerminalClient) {
      clients.delete(client);
      if (owner === client) changeInputOwner(undefined);
    },
    ownsInput(client: TerminalClient) {
      return owner === client;
    },
    write(input: Uint8Array) {
      const status = hub.status;
      if (status !== "ready" && status !== "terminal-idle")
        throw new Error(status);
      if (
        status === "terminal-idle" ||
        (inputQueue.length && inputScreen() !== "dialog")
      ) {
        if (input.length && (status === "ready" || owner))
          enqueueInput(
            {
              kind: "keys",
              bytes: Buffer.from(input),
              deadline: inputQueue.at(-1)?.deadline ?? now() + startupKeyWaitMs,
            },
            status,
          );
        return;
      }
      writeNow(input);
    },
    queueDraft(text: string, callbacks: DraftCallbacks) {
      const status = hub.status;
      if (status === "terminal-exited" || !hub.acceptsDraft)
        throw new Error(status);
      const bytes = Buffer.from(`${pasteStart}${text}${pasteEnd}`);
      if (status === "ready" && inputSeenUsable && !inputQueue.length) {
        writeNow(bytes);
        return false;
      }
      const queuedAt = now();
      enqueueInput(
        {
          kind: "draft",
          bytes,
          text,
          queuedAt,
          deadline: queuedAt + draftWaitMs,
          callbacks,
        },
        status,
      );
      tryFlushInput();
      return true;
    },
    resize(cols: number, rows: number) {
      requestedSize = { cols, rows };
      if (hub.status !== "ready") return;
      if (signalPaste) signalPaste.resized = true;
      attached!.terminal.resize(cols, rows);
      screen.resize(cols, rows);
    },
  };
  return hub;
}
