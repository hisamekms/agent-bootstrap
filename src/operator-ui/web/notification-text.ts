export type NotificationView = "goals" | "decisions" | "problems";

export function notificationView(value: unknown): NotificationView | undefined {
  if (value === "goals" || value === "decisions" || value === "problems")
    return value;
}

const messages = {
  decision: (count: number) => `判断待ちが ${count} 件あります`,
  failure: (count: number) => `新たに失敗した Task が ${count} 件あります`,
  completion: (count: number) => `新たに完了した Goal が ${count} 件あります`,
  "auth-renewal": () => "そろそろ認証をやり直してください",
  test: () => "通知のテストです",
};

export function notificationFor(payload: unknown) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const { v, k, n, t, b, h, d } = payload as Record<string, unknown>;
    const view = notificationView(t);
    if (
      v === 1 &&
      (k === "decision" ||
        k === "failure" ||
        k === "completion" ||
        k === "auth-renewal" ||
        k === "test") &&
      typeof n === "number" &&
      Number.isInteger(n) &&
      n >= 1 &&
      n <= 999 &&
      view &&
      (b === undefined ||
        (typeof b === "number" && Number.isSafeInteger(b) && b >= 0)) &&
      (d === undefined ||
        (d === true && k === "decision" && view === "decisions")) &&
      (h === undefined ||
        (k === "decision" &&
          view === "decisions" &&
          typeof h === "number" &&
          Number.isSafeInteger(h) &&
          h >= 0))
    ) {
      const digest = d === true || h !== undefined;
      return {
        title: digest
          ? `判断待ち ${b ?? n} 件${h === undefined ? "" : `（いちばん古いもの ${h} 時間）`}`
          : "Workplace",
        options: {
          body: digest ? "" : messages[k](n),
          tag: digest ? "decision-digest" : k,
          data: { view },
        },
        badgeCount: b,
      };
    }
  }
  return {
    title: "Workplace",
    options: {
      body: "Workplace に新しい知らせがあります",
      tag: "workplace",
      data: { view: "goals" as const },
    },
    badgeCount: undefined,
  };
}
