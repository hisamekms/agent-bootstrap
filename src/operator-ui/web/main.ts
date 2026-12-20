import { bridgeAuthTimeoutCode, workplaceEndedCode } from "../session-end.ts";
import type { ConciergeDraftQueue } from "../../local-orchestrator/concierge-terminal.ts";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { resumeAction, WorkplaceChannel } from "./channel.ts";
import { action, element, group, textElement } from "./dom.ts";
import { createConciergeDrawer, createDrawerResizer } from "./drawer.ts";
import {
  createNotificationSettings,
  readDeviceStatus,
  showPairing,
} from "./notifications.ts";
import { createHostPanel } from "./panel.ts";
import {
  chunkInput,
  clampSize,
  decodeBase64,
  encodeBase64,
  statusRepository,
  type Methods,
} from "./protocol.ts";
import { installTerminalTouch } from "./terminal-touch.ts";
import { clearSessionToken, readSessionToken } from "./session-token.ts";
import { browserViewHistory, type View } from "./view-history.ts";
import { viewFromNotification, viewFromPath, viewPath } from "./view-path.ts";

const token = readSessionToken(location.hash);
const url = new URL(location.href);
const initialView: View = viewFromNotification(url.searchParams.get("view")) ??
  viewFromPath(url.pathname) ?? { tab: "now" };
let pendingView: View | undefined = initialView.hostCheck
  ? initialView
  : undefined;
if (url.hash || url.search) {
  url.hash = "";
  url.search = "";
  history.replaceState(null, "", url);
}

const remote =
  location.protocol === "https:" && location.hostname !== "127.0.0.1";
const worker =
  isSecureContext && remote && "serviceWorker" in navigator
    ? navigator.serviceWorker
        .register("/sw.js", { scope: "/" })
        .then(() => navigator.serviceWorker.ready)
        .catch(() => undefined)
    : Promise.resolve(undefined);

let connected = false;
let checkConnection: (() => void) | undefined;
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", ({ data }) => {
    if (data?.type !== "workplace-open") return;
    const view = viewFromNotification(data.view);
    if (!view) return;
    if (connected) panel.show(view);
    else {
      pendingView = view;
      checkConnection?.();
    }
  });
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") checkConnection?.();
});
window.addEventListener("pageshow", ({ persisted }) => {
  if (persisted) checkConnection?.();
});
window.addEventListener("online", () => checkConnection?.());

function retryWithBackoff(retry: () => void) {
  let delay = 2_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => clearTimeout(timer);
  return {
    cancel,
    reset() {
      cancel();
      delay = 2_000;
    },
    schedule() {
      cancel();
      timer = setTimeout(retry, delay);
      delay = Math.min(delay * 2, 30_000);
    },
  };
}

const deviceStatus = remote && !token ? await readDeviceStatus() : undefined;
const credentials = token
  ? { token }
  : deviceStatus === "paired"
    ? { device: true }
    : undefined;

const workplace = element("workplace");
const conversation = element("conversation");
const conversationContent = element("conversation-content");
const drawerToggle = element("drawer-toggle");
const terminal = element("terminal");
const host = element("host");
const connection = element("connection");
const reconnect = element("connection-reconnect") as HTMLButtonElement;
const terminalNotice = element("terminal-notice");
const terminalDraftQueue = element("terminal-draft-queue");
const terminalDraftSummary = element("terminal-draft-summary");
const terminalDraftDetails = element("terminal-draft-details");
const terminalDraftContents = element("terminal-draft-contents");

const term = new Terminal({
  allowProposedApi: true,
  disableStdin: true,
  scrollback: 10_000,
  linkHandler: { activate() {} },
  // xterm's default (Courier New first) draws block and box characters
  // wider than one cell on macOS, which breaks banners. Menlo keeps them
  // at one cell.
  fontFamily: 'Menlo, "DejaVu Sans Mono", Consolas, monospace',
});
for (const osc of [0, 1, 2, 4, 7, 8, 9, 10, 11, 12, 52, 104, 133, 777, 1337]) {
  term.parser.registerOscHandler(osc, () => true);
}
const fit = new FitAddon();
term.loadAddon(fit);
term.open(terminal);

const overlay = matchMedia("(max-width: 840px)");
const drawerResizer = createDrawerResizer(
  conversation,
  element("drawer-resizer"),
  workplace,
  overlay,
  () => requestAnimationFrame(fitTerminal),
);
window.addEventListener("resize", drawerResizer.update);
const drawer = createConciergeDrawer(
  conversation,
  conversationContent,
  drawerToggle,
  host,
  element("drawer-backdrop"),
  overlay,
  (collapsed) => {
    drawerResizer.update();
    if (!collapsed) requestAnimationFrame(fitTerminal);
  },
);

function focusOtherRegion(event: KeyboardEvent, fromTerminal: boolean) {
  event.preventDefault();
  event.stopPropagation();
  if (event.type !== "keydown" || event.repeat) return;
  if (fromTerminal || conversation.hidden) {
    if (host.inert) drawer.close();
    host.focus();
  } else if (drawer.collapsed) drawerToggle.focus();
  else term.focus();
}

term.attachCustomKeyEventHandler((event) => {
  if (event.key === "Escape" && event.type === "keydown" && panel.closeStop()) {
    event.preventDefault();
    event.stopPropagation();
    return false;
  }
  if (event.key !== "F6") return true;
  focusOtherRegion(event, true);
  return false;
});
document.addEventListener("keydown", (event) => {
  if (!workplace.hidden && event.key === "F6")
    focusOtherRegion(event, conversation.contains(document.activeElement));
});
conversationContent.addEventListener("click", () => {
  if (!conversationContent.contains(document.activeElement)) term.focus();
});
host.addEventListener("click", () => {
  if (!host.contains(document.activeElement))
    host.focus({ preventScroll: true });
});

type TerminalState =
  | "attaching"
  | "interactive"
  | "idle"
  | "starting"
  | "read-only"
  | "ended"
  | "unavailable"
  | "restarting";
let terminalOwner = false;
const terminalSettleMs = 250;
let terminalReplayUntil = Infinity;
/** Output after attachment settles is new; the redraw right after it is not. */
function settleReplay() {
  if (terminalReplayUntil === Infinity)
    terminalReplayUntil = performance.now() + terminalSettleMs;
}
let terminalState: TerminalState = "attaching";
const terminalLabels: Record<TerminalState, string> = {
  attaching: "接続しています",
  interactive: "入力できます",
  idle: "入力すると Concierge を起動します",
  starting: "新しい会話で Concierge を起動しています。",
  "read-only": "別の画面で入力中",
  ended: "終了",
  unavailable: "未接続",
  restarting: "VM を入れ替え中",
};
let lastSize: ReturnType<typeof clampSize> | undefined;

function terminalAcceptsInput() {
  return (
    terminalState === "interactive" ||
    terminalState === "idle" ||
    terminalState === "starting"
  );
}

function setTerminalState(state: TerminalState) {
  terminalState = state;
  term.options.disableStdin = !terminalAcceptsInput();
  element("connection-terminal").textContent = terminalLabels[state];
}

function fitTerminal() {
  if (!conversation.hidden && !drawer.collapsed) fit.fit();
  if (!channel || !terminalAcceptsInput()) return;
  const size = clampSize(term.cols, term.rows);
  if (size.cols === lastSize?.cols && size.rows === lastSize.rows) return;
  lastSize = size;
  void channel.request("concierge.resize", size).catch((error: Error) => {
    lastSize = undefined;
    terminalError(error);
  });
}
new ResizeObserver(fitTerminal).observe(terminal);

function terminalAttached({
  replay,
  status,
  draftQueue,
}: Methods["concierge.attach"]["result"]) {
  terminalOwner = true;
  term.write(decodeBase64(replay));
  settleReplay();
  lastSize = undefined;
  showDraftQueue(draftQueue);
  setTerminalState(
    status === "terminal-restarting"
      ? "restarting"
      : status === "terminal-unavailable"
        ? "unavailable"
        : status === "terminal-idle"
          ? "idle"
          : "interactive",
  );
  fitTerminal();
}

function showDraftQueue(
  { drafts, phase, vmWait }: ConciergeDraftQueue = {
    drafts: [],
  },
) {
  const reason = vmWait
    ? "VM 枠の空き待ち"
    : phase === "restarting"
      ? "入れ替え中"
      : phase === "starting"
        ? "起動中"
        : "";
  const running = vmWait?.runningActors
    .map((actor) => (actor === "Executor" ? "Worker" : actor))
    .join("・");
  terminalDraftSummary.textContent = [
    reason,
    running ? `この対象で ${running} が実行中` : "",
    drafts.length ? `下書き ${drafts.length} 件を送信待ち` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  terminalDraftQueue.hidden = !terminalDraftSummary.textContent;
  terminalDraftDetails.hidden = !vmWait && !drafts.length;
  const details = vmWait ? [textElement("p", vmWait.detail)] : [];
  const list = document.createElement("ol");
  for (const draft of drafts) list.append(textElement("li", draft));
  terminalDraftContents.replaceChildren(
    ...details,
    ...(drafts.length ? [list] : []),
  );
}

export async function takeConciergeInput(): Promise<boolean> {
  if (!channel) return false;
  const socket = channel.socket;
  const error = "Concierge に接続できませんでした。";
  try {
    const attached = await channel.request("concierge.attach", {});
    if (channel.socket !== socket) return false;
    term.reset();
    terminalAttached(attached);
    if (attached.status === "terminal-restarting") {
      terminalNotice.textContent = "Concierge の VM を入れ替え中です。";
      return true;
    }
    terminalNotice.textContent =
      attached.status === "terminal-idle"
        ? terminalLabels.idle
        : attached.status
          ? error
          : "";
    return !attached.status || attached.status === "terminal-idle";
  } catch {
    if (channel.socket === socket) {
      if (terminalState === "read-only") showTerminalTakeover(error);
      else terminalNotice.textContent = error;
    }
    return false;
  }
}

function showTerminalTakeover(message: string) {
  const button = action(
    "この画面で入力する",
    "terminal-takeover",
    () => {
      if (button.disabled) return;
      button.disabled = true;
      void takeConciergeInput().finally(() => {
        button.disabled = false;
      });
    },
    "btn primary",
  );
  terminalNotice.replaceChildren(message, button);
}

function transferInput() {
  terminalOwner = false;
  if (
    !terminalAcceptsInput() &&
    terminalState !== "attaching" &&
    terminalState !== "read-only"
  )
    return;
  setTerminalState("read-only");
  showTerminalTakeover("入力は別の画面にあります");
}

function terminalError(error: Error) {
  if (error.message === "terminal-read-only") transferInput();
  else if (error.message === "terminal-restarting")
    setTerminalState("restarting");
  else if (error.message !== "disconnected" && terminalState === "interactive")
    terminalNotice.textContent = "Concierge に入力を送れませんでした。";
}

function sendInput(bytes: Uint8Array) {
  if (!channel || !terminalAcceptsInput()) return;
  for (const chunk of chunkInput(bytes)) {
    void channel
      .request("concierge.input", { data: encodeBase64(chunk) })
      .catch(terminalError);
  }
}

const encoder = new TextEncoder();
const resetTerminalTouch = installTerminalTouch(
  terminal,
  term,
  () => terminalAcceptsInput() && !term.options.disableStdin,
  (text) => sendInput(encoder.encode(text)),
);
term.onData((text) => sendInput(encoder.encode(text)));
term.onBinary((bytes) =>
  sendInput(Uint8Array.from(bytes, (byte) => byte.charCodeAt(0))),
);

const bridgeReadySockets = new WeakSet<WebSocket>();
function openChannel() {
  return new WorkplaceChannel(({ method, params }) => {
    switch (method) {
      case "bridge.ready":
        if (channel) bridgeReadySockets.add(channel.socket);
        notifications.setAuth(
          params.auth === "token" || params.auth === "device"
            ? params.auth
            : undefined,
        );
        break;
      case "activity.changed":
      case "inbox.changed":
        void panel.refresh();
        break;
      case "concierge.output":
        term.write(decodeBase64(params.data));
        if (performance.now() >= terminalReplayUntil) drawer.notice("output");
        break;
      case "concierge.exit":
        showDraftQueue();
        setTerminalState("ended");
        terminalNotice.textContent =
          params.exitCode === null
            ? "Concierge が終了しました。終了コードはありません。"
            : `Concierge が終了しました（コード: ${params.exitCode}）。`;
        break;
      case "concierge.draftQueue":
        showDraftQueue(params);
        break;
      case "concierge.notice":
        if (params.code !== "terminal-ready") drawer.notice("notice");
        switch (params.code) {
          case "input-transferred":
            transferInput();
            break;
          case "host-signal":
            if (terminalState === "read-only") break;
            terminalNotice.textContent =
              "ホストからの通知を Concierge に送りました";
            break;
          case "recycle-started":
            setTerminalState("restarting");
            terminalNotice.textContent = "Concierge の VM を入れ替えています。";
            break;
          case "terminal-ready":
          case "recycle-finished":
            settleReplay();
            setTerminalState(terminalOwner ? "interactive" : "read-only");
            lastSize = undefined;
            fitTerminal();
            if (!terminalOwner) {
              transferInput();
              break;
            }
            terminalNotice.textContent =
              params.code === "recycle-finished"
                ? "Concierge の VM を入れ替えました（会話は継続）"
                : "";
            break;
          case "draft-failed":
          case "input-discarded": {
            const message =
              params.code === "draft-failed"
                ? params.reason === "new-session"
                  ? "新しい会話を始めたため、送信待ちの下書きを破棄しました。"
                  : params.reason === "wait-timeout"
                    ? "待ち時間の上限に達したため、下書きを入れられませんでした。"
                    : "Concierge が停止したため、下書きを入れられませんでした。"
                : params.reason === "new-session"
                  ? "新しい会話を始めたため、送信待ちの入力を破棄しました。"
                  : "Concierge の準備ができなかったため、入力を捨てました。もう一度入力してください。";
            if (terminalState === "read-only") showTerminalTakeover(message);
            else terminalNotice.textContent = message;
            break;
          }
          case "concierge-idle":
            setTerminalState(terminalOwner ? "idle" : "read-only");
            terminalNotice.textContent = terminalLabels.idle;
            break;
          case "concierge-new-session":
            setTerminalState(terminalOwner ? "starting" : "read-only");
            if (terminalOwner)
              terminalNotice.textContent = terminalLabels.starting;
            else showTerminalTakeover(terminalLabels.starting);
            break;
          case "concierge-stopped":
            setTerminalState("unavailable");
            terminalNotice.textContent = "Concierge が停止しました。";
            break;
        }
        break;
    }
  });
}
const channel = credentials ? openChannel() : undefined;
const notifications = createNotificationSettings(channel, worker);
const panel = createHostPanel(
  channel,
  () => {
    drawer.open();
    term.focus();
  },
  notifications.open,
  browserViewHistory(history),
  takeConciergeInput,
  initialView,
);
// Entries hold only the screen; the token stays out of the URL and the state.
// Each screen sets its own scroll position.
history.scrollRestoration = "manual";
window.addEventListener("popstate", ({ state }) => {
  pendingView = undefined;
  panel.restore(state, location.pathname);
});

function connectionState(
  state: "connecting" | "connected" | "disconnected",
  label: string,
) {
  element("connection-dot").dataset.state = state;
  connection.title = label;
  connection.setAttribute("aria-label", label);
  element("connection-state").textContent = label;
}

element("connection-host").textContent = location.host;
setTerminalState(terminalState);
if (channel) {
  const workplaceChannel = channel;
  const authMessage = JSON.stringify(credentials);
  const isDevice = credentials && "device" in credentials;
  const retry = retryWithBackoff(reconnectSocket);
  bindSocket(workplaceChannel.socket);
  reconnect.addEventListener("click", reconnectSocket);

  function reconnectSocket() {
    retry.cancel();
    connected = false;
    notifications.setAuth(undefined);
    panel.disconnect();
    bindSocket(workplaceChannel.reconnect());
  }

  function bindSocket(socket: WebSocket) {
    const startedAt = Date.now();
    let probing = false;
    let disconnected = false;
    const current = () =>
      socket === workplaceChannel.socket &&
      socket.readyState === WebSocket.OPEN;
    reconnect.disabled = true;
    lastSize = undefined;
    terminalOwner = false;
    // Initial terminal output can include the redraw triggered by attachment.
    terminalReplayUntil = Infinity;
    resetTerminalTouch();
    term.reset();
    terminalNotice.textContent = "";
    setTerminalState("attaching");
    connectionState("connecting", "接続しています");
    checkConnection = () => {
      const age = Date.now() - startedAt;
      const action = resumeAction(socket.readyState, age, connected);
      if (action === "reconnect") recover();
      if (action !== "probe" || probing) return;
      probing = true;
      void workplaceChannel
        .request("status", {}, 5_000)
        .catch((error: Error) => {
          // Only a missing reply means a dead link. A server error reply
          // proves the link works, and a close goes to the close listener.
          if (error.message !== "timeout") return;
          if (
            socket === workplaceChannel.socket &&
            !disconnected &&
            resumeAction(socket.readyState, age, connected, true) ===
              "reconnect"
          )
            recover();
        })
        .finally(() => {
          probing = false;
        });
    };

    function recover() {
      if (isDevice) reconnectSocket();
      else if (!disconnected) {
        showDisconnected();
        socket.close();
      }
    }

    function showDisconnected(code?: number) {
      const ended = code === workplaceEndedCode;
      if (disconnected && !ended) return;
      disconnected = true;
      connected = false;
      notifications.setAuth(undefined);
      reconnect.disabled = ended && !isDevice;
      setTerminalState(ended ? "ended" : "unavailable");
      showDraftQueue();
      panel.disconnect();
      if (ended && !isDevice) panel.sessionEnded();
      connectionState(
        "disconnected",
        ended
          ? "Workplace は終了しました。"
          : code === bridgeAuthTimeoutCode
            ? "接続の認証が時間切れになりました。"
            : "切断されました",
      );
    }

    socket.addEventListener("open", () => {
      if (!current()) return;
      socket.send(authMessage);
      void Promise.all([
        workplaceChannel.request("inbox.subscribe", {}),
        workplaceChannel.request("activity.subscribe", {}),
      ])
        .then(() => {
          if (!current()) return;
          connectionState("connected", "接続中");
          panel.connect();
          connected = true;
          retry.reset();
          if (pendingView) {
            panel.show(pendingView);
            pendingView = undefined;
          }
        })
        .catch(() => {
          if (current()) {
            connectionState("disconnected", "受信項目を購読できませんでした");
            if (isDevice) socket.close();
          }
        })
        .finally(() => {
          if (current()) reconnect.disabled = false;
        });
      void workplaceChannel
        .request("status", {})
        .then((status) => {
          if (!current()) return;
          const repository = statusRepository(status);
          element("connection-project").textContent =
            repository?.project ?? "—";
          element("connection-repository").textContent =
            repository?.repositoryPath ?? "—";
        })
        .catch(() => {
          if (!current()) return;
          element("connection-project").textContent = "取得できませんでした";
          element("connection-repository").textContent = "—";
        });
      void workplaceChannel
        .request("concierge.attach", {})
        .then((attached) => {
          if (current()) terminalAttached(attached);
        })
        .catch(() => {
          if (current()) {
            settleReplay();
            setTerminalState("unavailable");
            terminalNotice.textContent = "Concierge に接続できませんでした。";
          }
        });
    });
    socket.addEventListener("close", ({ code }) => {
      if (socket !== workplaceChannel.socket) return;
      if (token && code === 1008 && !bridgeReadySockets.has(socket))
        clearSessionToken();
      showDisconnected(code);
      if (isDevice) retry.schedule();
      if (isDevice && code === 1008)
        void readDeviceStatus().then((status) => {
          if (status === "unpaired" && socket === workplaceChannel.socket)
            location.reload();
        });
    });
  }
} else {
  reconnect.disabled = true;
  connectionState("disconnected", "ホストから Workplace を開いてください");
  setTerminalState("unavailable");
  if (deviceStatus === "unpaired") showPairing();
  if (deviceStatus === "unavailable") {
    const screen = element("pairing");
    const button = action("やり直す", "retry-host", () => void checkHost());
    const retry = retryWithBackoff(() => void checkHost());
    checkConnection = () => void checkHost();
    workplace.hidden = true;
    screen.setAttribute("aria-label", "接続");
    screen.replaceChildren(
      group(
        "div",
        "card stack",
        textElement("h1", "ホストに接続できません", "title large"),
        button,
      ),
    );
    screen.hidden = false;
    retry.schedule();

    async function checkHost() {
      if (button.disabled) return;
      retry.cancel();
      button.disabled = true;
      const status = await readDeviceStatus();
      if (status === "paired") {
        const path = pendingView && viewPath(pendingView);
        if (path && path !== location.pathname) location.replace(path);
        else location.reload();
        return;
      }
      button.disabled = false;
      if (status === "unavailable") {
        retry.schedule();
        return;
      }
      checkConnection = undefined;
      if (status === "unpaired") showPairing();
      else {
        screen.hidden = true;
        workplace.hidden = false;
      }
    }
  }
}

document.addEventListener("keydown", (event) => {
  if (event.defaultPrevented || event.isComposing) return;
  if (event.key === "Escape" && panel.closeStop()) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  if (
    event.key === "Escape" &&
    !conversation.contains(document.activeElement) &&
    !document.activeElement?.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable=false])",
    )
  ) {
    if (panel.closeSettings()) event.preventDefault();
  }
});

const themeKey = "workplace-theme";
const themes = ["system", "light", "dark"] as const;
type Theme = (typeof themes)[number];
const systemTheme = matchMedia("(prefers-color-scheme: dark)");
let preference: Theme = "system";
try {
  const saved = localStorage.getItem(themeKey);
  if (saved === "dark" || saved === "light") preference = saved;
} catch {
  // The theme still works when storage is unavailable.
}
function applyTheme() {
  const dark =
    preference === "dark" || (preference === "system" && systemTheme.matches);
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.classList.toggle("light", !dark);
  const colors = getComputedStyle(terminal);
  const color = (token: string) => colors.getPropertyValue(token).trim();
  term.options.theme = {
    background: color("--bg"),
    foreground: color("--text"),
    cursor: color("--text"),
    cursorAccent: color("--bg"),
    black: color("--text-2"),
    red: color("--danger"),
    green: color("--done"),
    yellow: color("--attention"),
    blue: color("--action"),
    magenta: color("--terminal-magenta"),
    cyan: color("--terminal-cyan"),
    white: color("--text"),
    brightBlack: color("--text-3"),
    brightRed: color("--diff-removed"),
    brightGreen: color("--diff-added"),
    brightYellow: color("--attention"),
    brightBlue: color("--action"),
    brightMagenta: color("--terminal-magenta"),
    brightCyan: color("--terminal-cyan"),
    brightWhite: color("--text"),
  };
  for (const theme of themes)
    element(`theme-${theme}`).setAttribute(
      "aria-pressed",
      String(theme === preference),
    );
}
for (const theme of themes) {
  element(`theme-${theme}`).addEventListener("click", () => {
    preference = theme;
    applyTheme();
    try {
      localStorage.setItem(themeKey, theme);
    } catch {
      // Keep the current preference for this session.
    }
  });
}
systemTheme.addEventListener("change", applyTheme);
applyTheme();
