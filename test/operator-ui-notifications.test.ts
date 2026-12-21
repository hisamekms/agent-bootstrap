import { updateAppBadge } from "../src/operator-ui/web/app-badge.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  notificationFor,
  notificationView,
} from "../src/operator-ui/web/notification-text.ts";
import {
  decodeVapidKey,
  encodePushKey,
} from "../src/operator-ui/web/notifications.ts";

test("visible notification text is built locally from kind and count", () => {
  for (const [k, n, t, body] of [
    ["decision", 1, "decisions", "判断待ちが 1 件あります"],
    ["failure", 25, "problems", "新たに失敗した Task が 25 件あります"],
    ["completion", 999, "goals", "新たに完了した Goal が 999 件あります"],
    ["test", 1, "goals", "通知のテストです"],
  ] as const) {
    assert.deepEqual(notificationFor({ v: 1, k, n, t }), {
      title: "Workplace",
      options: { body, tag: k, data: { view: t } },
      badgeCount: undefined,
    });
  }
});

test("invalid push payloads still produce a generic visible notification", () => {
  const valid = { v: 1, k: "decision", n: 1, t: "decisions" };
  for (const input of [
    null,
    "server-provided text",
    [valid],
    { ...valid, v: "1" },
    { ...valid, n: 1000 },
    { ...valid, n: 0 },
    { ...valid, n: 1.5 },
    { ...valid, n: "1" },
    { ...valid, k: "constructor" },
    { ...valid, t: "settings" },
    { ...valid, b: -1 },
    { ...valid, h: "server-provided text" },
    { ...valid, h: 3, k: "failure" },
    { ...valid, d: "server-provided text" },
    { ...valid, d: true, k: "failure" },
  ]) {
    assert.deepEqual(notificationFor(input), {
      title: "Workplace",
      options: {
        body: "Workplace に新しい知らせがあります",
        tag: "workplace",
        data: { view: "goals" },
      },
      badgeCount: undefined,
    });
  }
});

test("additional payload keys cannot change the locally generated text", () => {
  const payload = { v: 1, k: "decision", n: 1, t: "decisions", b: 2 };
  assert.deepEqual(
    notificationFor({ ...payload, body: "server-provided text", future: {} }),
    notificationFor(payload),
  );
  for (const [fields, title] of [
    [{ d: true }, "判断待ち 2 件"],
    [{ h: 0 }, "判断待ち 2 件（いちばん古いもの 0 時間）"],
  ] as const)
    assert.deepEqual(notificationFor({ ...payload, ...fields, future: 1 }), {
      title,
      options: {
        body: "",
        tag: "decision-digest",
        data: { view: "decisions" },
      },
      badgeCount: 2,
    });
});

test("the page updates the application badge and clears it at zero", async () => {
  const calls: (number | string)[] = [];
  const browser = {
    async setAppBadge(count: number) {
      calls.push(count);
    },
    async clearAppBadge() {
      calls.push("clear");
    },
  };
  await updateAppBadge(browser, 3);
  await updateAppBadge(browser, 0);
  await updateAppBadge({}, 2);
  await updateAppBadge(
    {
      async setAppBadge() {
        throw new Error("permission denied");
      },
    },
    2,
  );
  assert.deepEqual(calls, [3, "clear"]);
});

test("notification navigation accepts only the three panel tabs", () => {
  for (const view of ["goals", "decisions", "problems"])
    assert.equal(notificationView(view), view);
  for (const view of ["/goals", "settings", "Goals", "", 1, undefined])
    assert.equal(notificationView(view), undefined);
});

test("the browser round-trips canonical base64url push keys", () => {
  assert.equal(encodePushKey(new Uint8Array([251, 255]).buffer), "-_8");
  const point = new Uint8Array(65).fill(255);
  point[0] = 4;
  const encoded = encodePushKey(point.buffer);
  assert.deepEqual(decodeVapidKey(encoded), point);
  for (const bad of [
    null,
    encoded + "=",
    encoded.slice(0, -1) + "9",
    encodePushKey(new Uint8Array(65).buffer),
  ])
    assert.throws(() => decodeVapidKey(bad), /invalid-response/);
});
