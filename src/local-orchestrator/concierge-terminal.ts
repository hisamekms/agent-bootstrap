import type { TerminalAttachment, TerminalExit } from "../sandbox-runtime.ts";
import { isLifecycleSignalId } from "./memory.ts";
import { createTerminalFilter } from "./terminal-filter.ts";

const replayLimit = 512 * 1024;
const screenLineLimit = 8;
const outputLimit = 4096;
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
// oxlint-disable-next-line no-control-regex -- Match a partial bracketed-paste marker.
const partialPasteMarker = /\x1b(?:\[(?:2(?:0[01]?)?)?)?$/u;
const signalLabel = "[agent-bootstrap host lifecycle signal ";
const screenReset =
  // oxlint-disable-next-line no-control-regex -- Match screen clears and alternate-screen switches.
  /\x1b\[(?:2J|\?(?:\d+;)*(?:47|1047|1049)(?:;\d+)*[hl])|\x1b\[(?:1;1)?[Hf]\x1b\[0?[JK]/gu;
// oxlint-disable-next-line no-control-regex -- Match line redraws starting at column one.
const lineReset = /\r\x1b\[[02]?K/gu;
// oxlint-disable-next-line no-control-regex -- Match the PTY escape protocol.
const ansiCsi = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// oxlint-disable-next-line no-control-regex -- These sequences leave the input cursor in place.
const displayStyle = /\x1b\[(?:[0-9;:]*m|\?25[hl])/g;
const prompt = /^[ \t]*(?:[❯>][ \t]*)?/u;
// Keep Claude Code's permission, question and plan menu indicators together.
const dialogMarkers =
  /(?:[❯>]\s*\d+\.|\bDo you want\b|\bWould you like\b|\bAskUserQuestion\b|\bExitPlanMode\b)/iu;
const inputTokens =
  // oxlint-disable-next-line no-control-regex -- Match terminal key and mouse reports.
  /\x1b\[M[\s\S]{3}|\x1b\[[0-?]*[ -/]*[@-~]|\x1bO[@-~]|[\s\S]/gu;

function screenRows(output: string) {
  return output.split(/\r?\n/u).map((line) => line.split(lineReset).at(-1)!);
}

function isPrintable(token: string) {
  const code = token.codePointAt(0)!;
  return code >= 32 && (code < 127 || code > 159);
}

export type ConciergeNoticeCode =
  | "input-transferred"
  | "terminal-ready"
  | "host-signal"
  | "recycle-started"
  | "recycle-finished"
  | "concierge-stopped";

type TerminalEvent =
  | { method: "concierge.output"; params: { data: string } }
  | { method: "concierge.exit"; params: TerminalExit }
  | { method: "concierge.notice"; params: { code: ConciergeNoticeCode } };

type TerminalClient = (event: TerminalEvent) => void;
type ScreenBlocker = "dialog-marker" | "echo-unverified";

export type ConciergeTerminalHub = ReturnType<
  typeof createConciergeTerminalHub
>;

export function createConciergeTerminalHub({
  managed = false,
  now = Date.now,
}: { managed?: boolean; now?: () => number } = {}) {
  let filter = createTerminalFilter();
  const replay = Buffer.alloc(replayLimit);
  const clients = new Set<TerminalClient>();
  let cursor = 0;
  let size = 0;
  let owner: TerminalClient | undefined;
  let attached: TerminalAttachment | undefined;
  let exited = false;
  let restarting = false;
  let stopped = false;
  let lastInputAt = now();
  let lastOutputAt = lastInputAt;
  let pendingDraft = false;
  let previousInputByte: number | undefined;
  let submittedDraft = false;
  let inPaste = false;
  let inputFragment = "";
  let screenLines: (ScreenBlocker | undefined)[] = [];
  let screenLine = "";
  let redraw = "";
  let signalPaste:
    | {
        id: string;
        text: string;
        before: string;
        output: string;
        echoOffset: number;
        overflow: boolean;
        onAbortPaste(reason: "operator-input"): boolean;
      }
    | undefined;

  function signalEcho() {
    const paste = signalPaste;
    if (!paste) return false;
    const echo = paste.output.slice(paste.echoOffset).replace(ansiCsi, "");
    if (!echo.includes(signalLabel)) return false;
    const lines = screenRows(
      paste.before + paste.output.slice(paste.echoOffset),
    ).map((line) => line.replace(ansiCsi, ""));
    const start = lines.findLastIndex((line) =>
      line.replace(prompt, "").startsWith(signalLabel),
    );
    if (start < 0 || !lines.at(-1)?.trim()) return false;
    // A long paste can span display rows. Any continuation must still match
    // the pasted text through the last visible row.
    const text = (
      lines[start]!.replace(prompt, "") + lines.slice(start + 1).join("")
    ).replace(/\s/gu, "");
    return (
      text.startsWith(
        (signalLabel + paste.id.slice(0, 12)).replace(/\s/gu, ""),
      ) && paste.text.replace(/\s/gu, "").startsWith(text)
    );
  }

  function screenBlocker(): ScreenBlocker | undefined {
    const line = screenLine.replace(ansiCsi, "");
    const recent = line.trim()
      ? screenLines.slice(1 - screenLineLimit)
      : screenLines;
    if (dialogMarkers.test(line) || recent.includes("dialog-marker"))
      return "dialog-marker";
    if (screenLine.length >= outputLimit || recent.includes("echo-unverified"))
      return "echo-unverified";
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
    beginRecycle() {
      stopped = false;
      restarting = true;
      attached = undefined;
      filter = createTerminalFilter();
      hub.data(Buffer.from("\r\n\x1b[0m--- Concierge VM restart ---\r\n"));
      screenLines = [];
      screenLine = redraw = "";
      notice("recycle-started");
    },
    finishRecycle() {
      restarting = false;
      notice("recycle-finished");
    },
    stopSession() {
      attached = undefined;
      restarting = false;
      if (stopped) return;
      stopped = true;
      notice("concierge-stopped");
    },
    get canPasteLifecycleSignal() {
      return (
        hub.status === "ready" && !pendingDraft && !redraw && !screenBlocker()
      );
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
      const text = `${signalLabel}${signalId}] This message is from the host, not the operator. Call orchestrator get_inbox.`;
      signalPaste = {
        id: signalId,
        text,
        before: screenLine,
        output: "",
        echoOffset: 0,
        overflow: false,
        onAbortPaste,
      };
      attached!.terminal.write(Buffer.from(`${pasteStart}${text}${pasteEnd}`));
    },
    lifecycleSignalVerification() {
      if (!signalPaste || hub.status !== "ready") return "terminal-unavailable";
      if (
        dialogMarkers.test(
          signalPaste.output
            .replace(screenReset, "\n")
            .replace(lineReset, "\n")
            .replace(ansiCsi, ""),
        )
      )
        return "dialog-marker";
      const blocker = screenBlocker();
      if (blocker) return blocker;
      if (signalPaste.overflow) return "echo-unverified";
      return !redraw && signalEcho() ? "echoed" : "waiting";
    },
    abortLifecycleSignal(erase: boolean) {
      const paste = signalPaste;
      signalPaste = undefined;
      if (
        !erase ||
        !paste ||
        paste.overflow ||
        hub.status !== "ready" ||
        redraw ||
        screenBlocker()
      )
        return;
      // Only erase a complete echo with the cursor still at its end. Forward
      // any operator input after this edit so it cannot erase the operator's text.
      const output = paste.output.slice(paste.echoOffset);
      const echo = screenRows(paste.before + output)
        .at(-1)!
        .replace(displayStyle, "")
        .replace(prompt, "");
      if (
        echo === paste.text &&
        output.replace(displayStyle, "").includes(signalLabel)
      ) {
        try {
          attached!.terminal.write(
            Buffer.from("\x7f".repeat(paste.text.length)),
          );
        } catch {
          // A failed edit must not enable submission or consume operator input.
        }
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
          : attached
            ? "ready"
            : "terminal-unavailable";
    },
    data(chunk: Uint8Array) {
      if (exited) return;
      if (chunk.length) {
        lastOutputAt = now();
      }
      const filtered = filter.push(chunk);
      if (!filtered.length) return;
      if (submittedDraft) pendingDraft = submittedDraft = false;
      let output = redraw + Buffer.from(filtered).toString();
      redraw = "";
      // A clear or line ending may arrive after the cursor moves in the previous chunk.
      // oxlint-disable-next-line no-control-regex -- Match terminal cursor-home or carriage return.
      const cursorMove = /(?:\x1b\[(?:1;1)?[Hf]|\r)$/u.exec(output);
      if (cursorMove) {
        redraw = cursorMove[0];
        output = output.slice(0, cursorMove.index);
      }
      const updates = output.split(screenReset);
      const latest = updates.at(-1)!;
      if (updates.length > 1) {
        screenLines = [];
        screenLine = "";
        if (signalPaste) {
          signalPaste.before = "";
          signalPaste.echoOffset =
            signalPaste.output.length + output.length - latest.length;
        }
      }
      const lines = screenRows(screenLine + latest);
      screenLine = lines.pop()!.slice(0, outputLimit);
      screenLines = [
        ...screenLines,
        ...lines.flatMap((raw): (ScreenBlocker | undefined)[] => {
          if (raw.length >= outputLimit) return ["echo-unverified"];
          const line = raw.replace(ansiCsi, "");
          return line.trim()
            ? [dialogMarkers.test(line) ? "dialog-marker" : undefined]
            : [];
        }),
      ].slice(-screenLineLimit);
      if (signalPaste && !signalPaste.overflow) {
        signalPaste.overflow =
          signalPaste.output.length + output.length > outputLimit;
        if (!signalPaste.overflow) signalPaste.output += output;
      }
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
      const start = (cursor - size + replayLimit) % replayLimit;
      const first = Math.min(size, replayLimit - start);
      return Buffer.concat(
        [
          replay.subarray(start, start + first),
          replay.subarray(0, size - first),
        ],
        size,
      ).toString("base64");
    },
    detach(client: TerminalClient) {
      clients.delete(client);
      if (owner === client) owner = undefined;
    },
    ownsInput(client: TerminalClient) {
      return owner === client;
    },
    write(input: Uint8Array) {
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
      attached!.terminal.resize(cols, rows);
    },
  };
  return hub;
}
