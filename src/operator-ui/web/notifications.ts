import {
  action,
  element,
  group,
  restoreFocus,
  sectionTitle,
  textElement,
} from "./dom.ts";
import type { BridgeAuth, PairedDevice } from "./protocol.ts";
import type { WorkplaceChannel } from "./channel.ts";

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value))
    return value as Record<string, unknown>;
}

const pairingErrors: ReadonlyMap<string, string> = new Map([
  ["invalid", "コードか端末名を確認してください。"],
  ["expired", "コードの期限が切れました。新しいコードを発行してください。"],
  ["locked", "試行回数が上限に達しました。しばらく待ってください。"],
  [
    "write-failed",
    "端末を登録できませんでした。新しいコードを発行してください。",
  ],
  ["workplace-stopping", "Workplace は終了処理中です。"],
]);

const homeScreenSteps =
  "Safari で開き、共有 → ホーム画面に追加。アプリを開いてコードを入力してください。";

export function showPairing() {
  const screen = element("pairing");
  const code = document.createElement("input");
  code.type = "text";
  code.inputMode = "text";
  code.autocapitalize = "characters";
  code.autocomplete = "one-time-code";
  code.required = true;
  code.maxLength = 32;
  const name = document.createElement("input");
  name.type = "text";
  name.value = "iPhone";
  name.maxLength = 80;
  const submit = textElement("button", "つなぐ", "btn primary");
  submit.type = "submit";
  const status = textElement("p", "", "meta");
  status.setAttribute("role", "status");
  const form = group(
    "form",
    "card stack",
    textElement("h1", "Workplace", "title large"),
    textElement(
      "p",
      "すでに開いている Workplace の設定 → 通知 →「コードを発行」でコードを取得してください。",
      "meta",
    ),
    group(
      "label",
      "stack label",
      document.createTextNode("ペアリングコード"),
      code,
    ),
    group(
      "label",
      "stack label",
      document.createTextNode("この端末の名前"),
      name,
    ),
    submit,
    status,
  );
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    const deviceName = name.value.trim();
    if ([...deviceName].length > 40) {
      status.textContent = "端末名は 40 文字までです。";
      name.focus();
      return;
    }
    status.textContent = "";
    const body = JSON.stringify({ code: code.value.trim(), name: deviceName });
    submit.disabled = true;
    try {
      const response = await fetch("/api/pair", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body,
      });
      if (response.status === 204) {
        location.replace("/");
        return;
      }
      const reason = record(
        await response.json().catch(() => undefined),
      )?.error;
      status.textContent =
        (typeof reason === "string" ? pairingErrors.get(reason) : undefined) ??
        "接続できませんでした。";
    } catch {
      status.textContent =
        "ホストに接続できませんでした。接続を確認してください。";
    } finally {
      submit.disabled = false;
    }
  });
  element("workplace").hidden = true;
  screen.replaceChildren(form);
  screen.hidden = false;
}

export type DeviceStatus = "paired" | "unpaired" | "disabled" | "unavailable";
export async function readDeviceStatus(): Promise<DeviceStatus> {
  try {
    const response = await fetch("/api/device", { credentials: "same-origin" });
    if (response.status === 404) return "disabled";
    if (response.ok) {
      const paired = record(await response.json())?.paired;
      if (paired === true) return "paired";
      if (paired === false) return "unpaired";
    }
  } catch {
    // Keep the connection screen available when the host cannot be reached.
  }
  return "unavailable";
}

export function encodePushKey(key: ArrayBuffer) {
  const bytes = Array.from(new Uint8Array(key), (byte) =>
    String.fromCharCode(byte),
  );
  return btoa(bytes.join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function decodeVapidKey(value: unknown): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{87}$/.test(value))
    throw new Error("invalid-response");
  const bytes = Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/") + "="),
    (character) => character.charCodeAt(0),
  );
  if (
    bytes.length !== 65 ||
    bytes[0] !== 4 ||
    encodePushKey(bytes.buffer) !== value
  )
    throw new Error("invalid-response");
  return bytes;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function isDevice(value: unknown): value is PairedDevice {
  const device = record(value);
  const settings = record(device?.settings);
  return (
    !!device &&
    !!settings &&
    typeof device.id === "string" &&
    device.id.length > 0 &&
    typeof device.name === "string" &&
    isTimestamp(device.createdAt) &&
    (device.lastUsedAt === null || isTimestamp(device.lastUsedAt)) &&
    isTimestamp(device.expiresAt) &&
    device.revoked === false &&
    typeof device.expired === "boolean" &&
    typeof device.subscribed === "boolean" &&
    typeof device.current === "boolean" &&
    typeof settings.decision === "boolean" &&
    typeof settings.failure === "boolean" &&
    typeof settings.completion === "boolean"
  );
}

function checkReceipt(value: unknown) {
  const receipt = record(value);
  if (!receipt || Object.keys(receipt).length !== 0)
    throw new Error("invalid-response");
}

const dateFormat = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "short",
  timeStyle: "short",
});

function deviceDetails(device: PairedDevice) {
  return group(
    "dl",
    "detail",
    textElement("dt", "作成日"),
    textElement("dd", dateFormat.format(new Date(device.createdAt))),
    textElement("dt", "最終利用"),
    textElement(
      "dd",
      device.lastUsedAt === null
        ? "—"
        : dateFormat.format(new Date(device.lastUsedAt)),
    ),
    textElement("dt", "期限"),
    textElement(
      "dd",
      dateFormat.format(new Date(device.expiresAt)) +
        (device.expired ? "（期限切れ）" : ""),
    ),
    textElement("dt", "通知"),
    textElement("dd", device.subscribed ? "オン" : "オフ"),
  );
}

const categories = {
  decision: "判断待ち",
  failure: "失敗・停止",
  completion: "完了",
} as const;

function needsHomeScreen() {
  // iPadOS can present a desktop user agent. Safari exposes standalone there too.
  const standalone = (navigator as Navigator & { standalone?: boolean })
    .standalone;
  return (
    standalone === false ||
    (/iPhone|iPad|iPod/.test(navigator.userAgent) && standalone !== true)
  );
}

export function createNotificationSettings(
  channel: WorkplaceChannel | undefined,
  worker: Promise<ServiceWorkerRegistration | undefined>,
) {
  const section = element("notification-settings");
  const content = group("div", "stack");
  const status = textElement("p", "", "meta");
  status.setAttribute("role", "status");
  section.append(status, content);

  let auth: BridgeAuth | undefined;
  let devices: PairedDevice[] = [];
  let registration: ServiceWorkerRegistration | undefined;
  let workerPending = true;
  let key: Uint8Array<ArrayBuffer> | undefined;
  let localSubscription: PushSubscription | null = null;
  let code: { value: string; expiry: number } | undefined;
  let countdown: ReturnType<typeof setInterval> | undefined;
  let confirm: string | undefined;
  let busy = false;
  let revision = 0;
  void worker.then((result) => {
    registration = result;
    workerPending = false;
    if (auth === "device" && !section.hidden) void refresh();
  });

  function render(...nodes: Node[]) {
    restoreFocus(
      content,
      () => content.replaceChildren(...nodes),
      element("settings-notifications"),
    );
  }

  function pairingCard() {
    clearInterval(countdown);
    const card = group(
      "section",
      "card stack",
      sectionTitle("ペアリング"),
      textElement("p", homeScreenSteps, "meta"),
      action(
        "コードを発行",
        "pairing-code",
        () =>
          void perform("コードを発行できませんでした。", async (session) => {
            const reply = record(
              await session.request("device.pairingCode", {}),
            );
            if (
              typeof reply?.code !== "string" ||
              !/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/.test(
                reply.code,
              ) ||
              !isTimestamp(reply.expiresAt)
            )
              throw new Error("invalid-response");
            code = { value: reply.code, expiry: Date.parse(reply.expiresAt) };
          }),
      ),
    );
    if (code) {
      const display = textElement("p", code.value, "pairing-code");
      const remaining = textElement("p", "", "meta");
      const expiry = code.expiry;
      const update = () => {
        const seconds = Math.max(0, Math.ceil((expiry - Date.now()) / 1000));
        if (!seconds) {
          code = undefined;
          clearInterval(countdown);
          display.hidden = true;
          remaining.textContent = "コードの期限が切れました。";
          return;
        }
        const minutes = Math.floor(seconds / 60);
        remaining.textContent = `5 分間・1 回だけ有効（残り ${minutes}:${String(seconds % 60).padStart(2, "0")}）`;
      };
      countdown = setInterval(update, 1000);
      update();
      card.append(display, remaining);
    }
    return card;
  }

  function deviceCard(device: PairedDevice) {
    const card = group("section", "card stack", sectionTitle("この端末の通知"));
    const permission =
      typeof Notification === "undefined" ? undefined : Notification.permission;
    const enabled =
      device.subscribed && !!localSubscription && permission === "granted";
    card.append(
      textElement(
        "p",
        enabled ? "通知はオンです。" : "通知はオフです。",
        "meta",
      ),
    );
    if (needsHomeScreen()) {
      card.append(
        textElement(
          "p",
          "通知はホーム画面から開いたアプリで使えます。" + homeScreenSteps,
          "meta",
        ),
      );
    } else if (permission === "denied") {
      card.append(
        textElement(
          "p",
          "通知が許可されていません。端末の設定を確認してください。",
          "meta",
        ),
      );
    } else if (permission === undefined || typeof PushManager === "undefined") {
      card.append(
        textElement("p", "このブラウザーでは通知を使えません。", "meta"),
      );
    } else if (!enabled && registration && key) {
      const manager = registration.pushManager;
      const applicationServerKey = key;
      card.append(
        action(
          permission === "default" ? "通知を許可" : "通知をオン",
          "push-enable",
          () =>
            void perform("通知をオンにできませんでした。", async (session) => {
              if (
                Notification.permission !== "granted" &&
                (await Notification.requestPermission()) !== "granted"
              )
                return "通知が許可されていません。";
              const subscription = await manager.subscribe({
                userVisibleOnly: true,
                applicationServerKey,
              });
              const p256dh = subscription.getKey("p256dh");
              const authKey = subscription.getKey("auth");
              if (p256dh?.byteLength !== 65 || authKey?.byteLength !== 16)
                throw new Error("invalid-subscription");
              checkReceipt(
                await session.request("push.subscribe", {
                  endpoint: subscription.endpoint,
                  p256dh: encodePushKey(p256dh),
                  auth: encodePushKey(authKey),
                }),
              );
            }),
        ),
      );
    } else if (!enabled) {
      card.append(
        textElement(
          "p",
          workerPending
            ? "通知を準備しています…"
            : "通知を準備できませんでした。",
          "meta",
        ),
      );
    }
    const buttons = group("div", "setting");
    if (enabled)
      buttons.append(
        action(
          "テスト通知を送る",
          "push-test",
          () =>
            void perform("テスト通知を送れませんでした。", async (session) => {
              const result = record(
                await session.request("push.test", {}),
              )?.result;
              if (result === "sent") return "テスト通知を送りました。";
              if (result === "gone")
                return "通知の登録が切れました。もう一度オンにしてください。";
              throw new Error("push-test-failed");
            }),
        ),
      );
    if (device.subscribed || localSubscription)
      buttons.append(
        action(
          "通知を止める",
          "push-stop",
          () =>
            void perform("通知を止められませんでした。", async (session) => {
              const subscription =
                await registration?.pushManager?.getSubscription();
              await subscription?.unsubscribe();
              checkReceipt(await session.request("push.unsubscribe", {}));
            }),
        ),
      );
    if (buttons.childElementCount) card.append(buttons);
    for (const kind of Object.keys(categories) as (keyof typeof categories)[]) {
      const control = document.createElement("input");
      control.type = "checkbox";
      control.checked = device.settings[kind];
      control.dataset.focusKey = kind;
      control.addEventListener(
        "change",
        () =>
          void perform(
            "通知の設定を保存できませんでした。",
            async (session) => {
              const { decision, failure, completion } = device.settings;
              checkReceipt(
                await session.request("push.settings", {
                  id: device.id,
                  decision,
                  failure,
                  completion,
                  [kind]: control.checked,
                }),
              );
            },
          ),
      );
      card.append(
        group(
          "label",
          "setting",
          textElement("span", categories[kind], "label"),
          control,
        ),
      );
    }
    return card;
  }

  function deviceList() {
    const list = group("section", "stack", sectionTitle("端末"));
    if (!devices.length)
      list.append(textElement("p", "登録した端末はありません。", "meta"));
    for (const device of devices) {
      const key = `revoke-${device.id}`;
      const confirmRevoke = confirm === device.id;
      const button = action(
        confirmRevoke ? "取り消しを確定" : "取り消す",
        key,
        () => {
          if (confirm !== device.id) {
            confirm = device.id;
            draw();
            content
              .querySelector<HTMLElement>(
                `[data-focus-key="${CSS.escape(key)}"]`,
              )
              ?.focus();
            return;
          }
          void perform("端末を取り消せませんでした。", async (session) => {
            checkReceipt(
              await session.request("device.revoke", { id: device.id }),
            );
            if (device.current) location.replace("/");
          });
        },
      );
      const buttons = group("div", "setting", button);
      if (confirmRevoke)
        buttons.append(
          action("キャンセル", "cancel-revoke", () => {
            confirm = undefined;
            draw();
          }),
        );
      list.append(
        group(
          "article",
          "card stack",
          textElement("h4", device.name, "title"),
          ...(device.current ? [textElement("p", "このデバイス", "meta")] : []),
          deviceDetails(device),
          buttons,
        ),
      );
    }
    return list;
  }

  function draw() {
    const current = devices.find((device) => device.current);
    if (auth === "token") render(pairingCard(), deviceList());
    else if (current) render(deviceCard(current), deviceList());
    else render(deviceList());
  }

  async function perform(
    failure: string,
    run: (session: WorkplaceChannel) => Promise<string | void>,
  ) {
    if (busy || !auth || !channel) return;
    const socket = channel.socket;
    busy = true;
    confirm = undefined;
    status.textContent = "";
    for (const control of content.querySelectorAll("button, input"))
      control.setAttribute("disabled", "");
    try {
      const message = await run(channel);
      if (channel.socket === socket && auth) status.textContent = message ?? "";
    } catch {
      if (channel.socket === socket && auth) status.textContent = failure;
    } finally {
      busy = false;
      await refresh();
    }
  }

  async function refresh() {
    if (section.hidden || busy) return;
    const request = ++revision;
    if (!auth || !channel) {
      render(textElement("p", "ホストに接続されていません。", "meta"));
      return;
    }
    try {
      const list = await channel.request("device.list", {});
      if (
        !Array.isArray(list) ||
        !list.every(isDevice) ||
        list.filter((device) => device.current).length !==
          (auth === "device" ? 1 : 0)
      )
        throw new Error("invalid-response");
      if (request !== revision || busy) return;
      devices = list;
      draw();
    } catch (error) {
      if (request !== revision || busy) return;
      render(
        textElement(
          "p",
          error instanceof Error && error.message === "unknown-method"
            ? "この Workplace ではペアリングを使えません。"
            : "端末の一覧を取得できませんでした。",
          "meta",
        ),
      );
      return;
    }
    if (auth !== "device" || !registration?.pushManager || needsHomeScreen())
      return;
    const [config, subscription] = await Promise.allSettled([
      channel.request("push.config", {}),
      registration.pushManager.getSubscription(),
    ]);
    if (request !== revision || busy) return;
    key = undefined;
    localSubscription =
      subscription.status === "fulfilled" ? subscription.value : null;
    try {
      if (config.status === "fulfilled")
        key = decodeVapidKey(record(config.value)?.vapidPublicKey);
    } catch {
      // An invalid key leaves the enable action unavailable.
    }
    draw();
  }

  return {
    open() {
      confirm = undefined;
      if (!busy) {
        status.textContent = "";
        render(textElement("p", "読み込み中…", "meta"));
      }
      void refresh();
    },
    setAuth(mode: BridgeAuth | undefined) {
      auth = mode;
      ++revision;
      if (!mode) {
        clearInterval(countdown);
        code = undefined;
        key = undefined;
        localSubscription = null;
        devices = [];
        confirm = undefined;
        status.textContent = "";
        content.replaceChildren();
      }
      void refresh();
    },
  };
}
