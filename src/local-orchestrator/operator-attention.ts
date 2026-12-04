import type { InboxItem } from "./inbox.ts";

type DecisionItem = InboxItem & {
  answer?: {
    takeover?: boolean;
    approve: boolean;
    reject: boolean;
    agentFailed?: { code: string };
  };
};

export function aiPending({ answer }: DecisionItem) {
  return (
    answer?.takeover === true &&
    !answer.approve &&
    !answer.reject &&
    !answer.agentFailed
  );
}

export function isPendingDecision({ weight, state, kind }: InboxItem) {
  return (
    weight === "action" &&
    state !== "resolved" &&
    kind !== "pr-auto-merge" &&
    kind !== "task-failed" &&
    kind !== "execution-over-budget"
  );
}

export function pendingDecisions<T extends InboxItem>(items: readonly T[]) {
  return items.filter(isPendingDecision);
}

type GroupedGoal = {
  status: string;
  nextAction?: { kind: string };
  publish: { state: string };
  turn: { owner: "idle" | "ai" | "human" | "stopped" | "done" };
};

export function goalListGroup(goal: GroupedGoal) {
  if (goal.status === "cancelled") return "done";
  const next = goal.nextAction;
  if (next?.kind === "decomposing") return "ai";
  if (next)
    return next.kind === "waiting-for-pr" || next.kind === "waiting-for-work"
      ? "stopped"
      : "human";
  if (
    goal.status === "done" &&
    (goal.publish.state === "merged" || goal.publish.state === "merged-stale")
  )
    return "done";
  return goal.turn.owner === "idle" ? "stopped" : goal.turn.owner;
}

export function countYourTurn(
  goals: readonly (GroupedGoal & { id: string })[],
  items: readonly DecisionItem[],
  problems: readonly { taskId: string | null; goalId: string | null }[],
) {
  const humanGoals = new Set(
    goals.filter((goal) => goalListGroup(goal) === "human").map(({ id }) => id),
  );
  return (
    humanGoals.size +
    pendingDecisions(items).filter(
      (item) => !humanGoals.has(item.subject.goalId ?? "") && !aiPending(item),
    ).length +
    groupProblems(problems).filter(([problem]) => !problem?.goalId).length
  );
}

export function groupProblems<T extends { taskId: string | null }>(
  problems: readonly T[],
) {
  const groups = new Map<string, T[]>();
  for (const [index, problem] of problems.entries()) {
    const key = problem.taskId ? `task:${problem.taskId}` : `problem:${index}`;
    const group = groups.get(key);
    if (group) group.push(problem);
    else groups.set(key, [problem]);
  }
  return [...groups.values()];
}

export const researcherUnavailable =
  "Researcher は未対応（取り下げるか置き換えてください）";

const failureLabels = new Map([
  ["actor-unavailable", researcherUnavailable],
  ["actor-failed", "エージェントの実行エラー"],
  ["human-review-required", "変更パスの確認が必要"],
  ["human-review-diff-unavailable", "確認対象の差分を取得できません"],
  ["auth-required", "認証が必要"],
  ["budget-exceeded", "予算超過"],
  ["candidate-mismatch", "変更候補の不一致"],
  ["config-invalid", "設定エラー"],
  ["contract-violation", "回答の形式違反"],
  ["credential-leak", "機密情報の検出"],
  ["directory-path", "ディレクトリのパスに末尾の / がありません"],
  ["env-update-disabled", "依存の更新が無効"],
  ["env-missing", "環境が未構築"],
  ["toolchain-profile", "対象プロジェクトの Bun プロファイルと不一致"],
  ["goal-base-mismatch", "Goal のベースの不一致"],
  [
    "goal-dependency-invalid",
    "依存先の Goal が見つからないか、取り消されています",
  ],
  ["goal-waiting", "依存先の Goal の完了を待っています"],
  [
    "base-unavailable",
    "ベースをまだ読めません。少し待ってから再試行してください。",
  ],
  ["host-error", "ホストエラー"],
  ["instruction-layer-too-large", "指示ファイルが大きすぎる"],
  ["instruction-layer-invalid", "指示ファイルが不正"],
  ["instruction-layer-unreadable", "指示ファイルを読めない"],
  ["integration-rejected", "統合の却下"],
  ["interrupted", "中断"],
  ["invalid-commit-subject", "コミット件名が規約に従っていません"],
  ["mount-busy", "マウントが使用中"],
  ["no-changes", "変更なしで停止"],
  ["needs-scope", "範囲外のファイルが必要"],
  ["path-violation", "パス違反"],
  ["prompt-too-large", "入力サイズ超過"],
  ["worker-path-rules-too-large", "Worker のパスルールが 64 KiB を超過"],
  ["rate-limited", "利用頻度の上限"],
  ["review-concern", "レビューで指摘あり"],
  ["revision-limit", "修正回数の上限"],
  ["secret-test-required", "シークレットの動作確認が必要"],
  ["session-ended", "セッションの終了"],
  ["shell-disabled", "シェルの実行が無効"],
  ["timed-out", "時間切れ"],
  ["unsafe-input-symlink", "入力のシンボリックリンクが不正"],
  ["verification-failed", "検証の失敗"],
  ["verification-infrastructure", "検証環境の失敗"],
  ["verification-selection-changed", "検証手順の選択が変更されました"],
  ["volume-detached", "ボリュームの切断"],
  ["volume-quarantined", "ボリュームの隔離"],
]);

export function failureLabel(code: string | null) {
  return failureLabels.get(code ?? "");
}

export function failureReason(code: string | null) {
  return (
    failureLabel(code) ?? (code ? `失敗（コード: ${code}）` : "実行エラー")
  );
}

export function environmentMissingReason(verification: boolean): string {
  return verification
    ? "変更候補のキーの環境がありません。environment build はローカルの main にコミットされた内容だけをビルドします。変更候補が依存関係の宣言を変更して新しい環境が必要な場合は、environment.autoBuild を有効にしてください。"
    : "このキーの環境がありません。agent-bootstrap environment build --target <dir> --allow-network を実行するか、environment.autoBuild を有効にしてください。";
}

export const verificationInfrastructureReason =
  "検証環境の失敗で、テストの結果ではありません。Task を再試行してください。";

export const workerNoChangesReason =
  "Worker は変更を加えずに停止しました。メモを読んで Task や Goal を見直してください。そのまま再試行すると、また停止する可能性があります。";

export const environmentUpdateDisabledReason =
  "依存を更新するには、非公開の設定で environment.enabled と environment.autoBuild を有効にしてから Task を再試行してください。";

export const workerNeedsScopeReason =
  "Worker が範囲外のファイルを求めています。内容を確かめ、必要なら範囲を足して置き換えてください。";

export const workerPathRulesTooLargeReason =
  "Worker のパスルールが 64 KiB を超えています。保護パス、human-review のパターン、または委任ルールを減らして再試行してください。";
