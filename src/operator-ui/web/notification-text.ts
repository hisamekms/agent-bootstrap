import type { PlannerAnswerDigestRow } from "../../local-orchestrator/planner-answer-digest.ts";

export type NotificationView =
  "goals" | "decisions" | "problems" | "delegation";

export function notificationView(value: unknown): NotificationView | undefined {
  if (
    value === "goals" ||
    value === "decisions" ||
    value === "problems" ||
    value === "delegation"
  )
    return value;
}

const basisLabels = {
  "repo-doc": "リポジトリの文書",
  "existing-behavior": "既存の振る舞い",
  "acceptance-criteria": "受け入れ条件",
  "implementation-means": "実装手段",
  "goal-note": "Goal note",
} satisfies Record<PlannerAnswerDigestRow["basis"], string>;

function plannerAnswerLines(value: unknown) {
  if (!Array.isArray(value) || value.length > Object.keys(basisLabels).length)
    return [];
  return Object.entries(basisLabels).flatMap(([basis, label]) => {
    const row = value.find((entry) => entry?.basis === basis);
    if (!row) return [];
    const { answered, overturned, askHuman } = row as Record<string, unknown>;
    if (
      typeof answered !== "number" ||
      !Number.isSafeInteger(answered) ||
      answered < 0 ||
      typeof overturned !== "number" ||
      !Number.isSafeInteger(overturned) ||
      overturned < 0 ||
      typeof askHuman !== "boolean" ||
      (!answered && !overturned)
    )
      return [];
    return [
      {
        text: `${label}の回答 ${answered} 件、覆された ${overturned} 件（${askHuman ? "人に聞く" : "任せる"}）`,
        overturned,
      },
    ];
  });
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
    const { v, k, n, t, b, h, d, p } = payload as Record<string, unknown>;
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
      view !== "delegation" &&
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
      const lines = digest ? plannerAnswerLines(p) : [];
      const openDelegation = lines.some(({ overturned }) => overturned > 0);
      return {
        title: digest
          ? b === 0 && lines.length
            ? "Planner の回答まとめ"
            : `判断待ち ${b ?? n} 件${h === undefined ? "" : `（いちばん古いもの ${h} 時間）`}`
          : "Workplace",
        options: {
          body: digest
            ? lines.map(({ text }) => text).join("\n")
            : messages[k](n),
          tag: digest ? "decision-digest" : k,
          data: { view: openDelegation ? ("delegation" as const) : view },
          ...(openDelegation && {
            actions: [{ action: "delegation", title: "任せ方を開く" }],
          }),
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
