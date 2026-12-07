import {
  isTerminalSize,
  type TerminalAttachment,
  type TerminalExit,
  type TerminalSink,
} from "../sandbox-runtime.ts";
import { isLifecycleSignalId } from "./memory.ts";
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
const menuRowsAboveInput = 8;
const outputLimit = 4096;
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
// oxlint-disable-next-line no-control-regex -- Match a partial bracketed-paste marker.
const partialPasteMarker = /\x1b(?:\[(?:2(?:0[01]?)?)?)?$/u;
const signalLabels = {
  lifecycle: "[agent-bootstrap host lifecycle signal ",
  // Wakes the Concierge after a Task failure while recovery actions are on.
  "task-failure": "[agent-bootstrap host task-failure signal ",
} as const;
export type HostSignalKind = keyof typeof signalLabels;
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
  | "terminal-ready"
  | "host-signal"
  | "recycle-started"
  | "recycle-finished"
  | "task-failure-signal-stuck"
  | "concierge-idle"
  | "concierge-stopped";

type TerminalEvent =
  | { method: "concierge.output"; params: { data: string } }
  | { method: "concierge.exit"; params: TerminalExit }
  | { method: "concierge.notice"; params: { code: ConciergeNoticeCode } };

type TerminalClient = (event: TerminalEvent) => void;

export type ConciergeTerminalHub = ReturnType<
  typeof createConciergeTerminalHub
>;

export function createConciergeTerminalHub({
  managed = false,
  now = Date.now,
  onDemand,
}: { managed?: boolean; now?: () => number; onDemand?: () => void } = {}) {
  let filter = createTerminalFilter();
  const replay = Buffer.alloc(replayLimit);
  const clients = new Set<TerminalClient>();
  let cursor = 0;
  let size = 0;
  let startupBytes: number | undefined = 0;
  let owner: TerminalClient | undefined;
  let attached: TerminalAttachment | undefined;
  let dormantInput: { owner: TerminalClient; bytes: Buffer } | undefined;
  let exited = false;
  let restarting = false;
  let idling = false;
  let stopped = false;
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

  function exit(result: TerminalExit) {
    if (exited) return;
    exited = true;
    attached = undefined;
    owner = undefined;
    for (const client of clients)
      client({ method: "concierge.exit", params: result });
    clients.clear();
  }

  const hub = {
    exit,
    managed,
    notice,
    get activity() {
      return { lastInputAt, lastOutputAt, pendingDraft };
    },
    prepareOnDemand() {
      stopped = false;
      idling = false;
      filter = createTerminalFilter();
      startupBytes = 0;
      screen.reset();
    },
    flushOnDemandInput() {
      const first = dormantInput;
      dormantInput = undefined;
      if (first && first.owner === owner) hub.write(first.bytes);
    },
    disableOnDemand() {
      onDemand = undefined;
    },
    beginIdleShutdown() {
      idling = true;
    },
    get hasOnDemandInput() {
      return dormantInput !== undefined && dormantInput.owner === owner;
    },
    beginRecycle() {
      stopped = false;
      restarting = true;
      attached = undefined;
      filter = createTerminalFilter();
      hub.data(Buffer.from("\r\n\x1b[0m--- Concierge VM restart ---\r\n"));
      screen.reset();
      startupBytes = 0;
      notice("recycle-started");
    },
    finishRecycle() {
      restarting = false;
      notice("recycle-finished");
    },
    stopSession(preserveOnDemandInput = false) {
      attached = undefined;
      restarting = false;
      idling = false;
      if (stopped) return;
      stopped = true;
      if (!preserveOnDemandInput) dormantInput = undefined;
      notice(onDemand ? "concierge-idle" : "concierge-stopped");
    },
    get screenUntrustedReason() {
      return screen.untrustedReason;
    },
    get lifecycleSignalBlock(): SignalBlockReason | undefined {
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
      kind: HostSignalKind = "lifecycle",
    ) {
      if (!isLifecycleSignalId(signalId))
        throw new Error("Invalid Concierge lifecycle signal ID");
      if (!hub.canPasteLifecycleSignal)
        throw new Error(
          "Concierge terminal is unavailable for lifecycle input",
        );
      if (signalPaste)
        throw new Error("Another host signal is pending in the terminal");
      const text = `${signalLabels[kind]}${signalId}] This message is from the host, not the operator. Call orchestrator get_inbox.`;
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
        (box &&
          (menuOptionAboveInput(rows, box.top) ||
            rows.slice(box.bottom + 1).some(hasDialogMarker))) ||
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
    start(attachment: TerminalAttachment) {
      if (attached || exited)
        throw new Error("Concierge terminal already started");
      stopped = false;
      attached = attachment;
      screen.resize(conciergeTerminalSize.cols, conciergeTerminalSize.rows);
      screen.reset();
      // The PTY sink can receive startup bytes before its attachment resolves.
      // Only replay a complete startup, beginning at this session's boundary.
      if (startupBytes && startupBytes <= replayLimit)
        screen.write(readReplay(startupBytes).toString());
      startupBytes = undefined;
      pendingDraft = submittedDraft = inPaste = false;
      inputFragment = "";
      previousInputByte = undefined;
      signalPaste = undefined;
      lastInputAt = lastOutputAt = now();
      const finished = (result: TerminalExit) => {
        if (attached !== attachment) return;
        if (managed) attached = undefined;
        else exit(result);
      };
      void attachment.finished.then(finished, () =>
        finished({ exitCode: null }),
      );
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
      if (!filtered.length) return;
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
      const tail = filtered.subarray(
        Math.max(0, filtered.length - replayLimit),
      );
      const first = Math.min(tail.length, replayLimit - cursor);
      replay.set(tail.subarray(0, first), cursor);
      replay.set(tail.subarray(first), 0);
      cursor = (cursor + tail.length) % replayLimit;
      size = Math.min(size + tail.length, replayLimit);
      if (clients.size) {
        const data = Buffer.from(
          filtered.buffer,
          filtered.byteOffset,
          filtered.byteLength,
        ).toString("base64");
        for (const client of clients)
          client({ method: "concierge.output", params: { data } });
      }
    },
    attach(client: TerminalClient) {
      const previous = owner;
      clients.add(client);
      owner = client;
      if (previous && previous !== client)
        previous({
          method: "concierge.notice",
          params: { code: "input-transferred" },
        });
      return readReplay(size).toString("base64");
    },
    detach(client: TerminalClient) {
      clients.delete(client);
      if (owner === client) owner = undefined;
    },
    ownsInput(client: TerminalClient) {
      return owner === client;
    },
    write(input: Uint8Array) {
      if (hub.status === "terminal-idle") {
        if (!input.length || !owner) return;
        const queued =
          dormantInput?.owner === owner ? dormantInput.bytes : Buffer.alloc(0);
        if (queued.byteLength + input.byteLength > 16 * 1024)
          throw new Error("Concierge startup input limit exceeded");
        if (!idling && (stopped || !queued.length)) onDemand?.();
        dormantInput = { owner, bytes: Buffer.concat([queued, input]) };
        return;
      }
      if (hub.status !== "ready") throw new Error(hub.status);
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
    },
    resize(cols: number, rows: number) {
      if (hub.status !== "ready") throw new Error(hub.status);
      if (signalPaste) signalPaste.resized = true;
      attached!.terminal.resize(cols, rows);
      screen.resize(cols, rows);
    },
  };
  return hub;
}
