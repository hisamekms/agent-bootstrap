export type NotificationView = "goals" | "decisions" | "problems";

export function notificationView(value: unknown): NotificationView | undefined {
  if (value === "goals" || value === "decisions" || value === "problems")
    return value;
}

const messages = {
  decision: (count: number) => `判断待ちが ${count} 件あります`,
  failure: (count: number) => `失敗・停止した作業が ${count} 件あります`,
  completion: (count: number) => `完了した Goal が ${count} 件あります`,
  test: () => "通知のテストです",
};

export function notificationFor(payload: unknown) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const { v, k, n, t } = payload as Record<string, unknown>;
    const view = notificationView(t);
    if (
      Object.keys(payload).length === 4 &&
      v === 1 &&
      (k === "decision" ||
        k === "failure" ||
        k === "completion" ||
        k === "test") &&
      typeof n === "number" &&
      Number.isInteger(n) &&
      n >= 1 &&
      n <= 999 &&
      view
    )
      return { body: messages[k](n), tag: k, data: { view } };
  }
  return {
    body: "Workplace に新しい知らせがあります",
    tag: "workplace",
    data: { view: "goals" as const },
  };
}
