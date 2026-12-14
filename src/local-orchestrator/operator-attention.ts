import { escapeTerminalControls } from "./display-text.ts";
import type { InboxItem } from "./inbox.ts";

export const legacyRecordsOnV2Message =
  "v2 の Goal に旧い提案・PR の記録が残っている";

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

export function taskStopHold(code: string) {
  return ![
    "merged-unbound",
    "auth-required",
    "usage-limit",
    "merge-method-not-allowed",
    "credential-leak",
    "scan-incomplete",
    "task-budget",
    "executor-question",
    "host-check-required",
  ].includes(code);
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

/**
 * How the operator moves a failed Task forward. The Workplace primary button
 * follows this: only an action that moves toward a fix becomes primary.
 */
export type FailureFix =
  | "retry"
  | "retry-with-notes"
  | "change-task"
  | "host-setup"
  | "wait"
  | "investigate";

export interface FailureGuide {
  /** Display name of the code. */
  readonly label: string;
  readonly fix: FailureFix;
  /** Short note for the Goal list row. */
  readonly summary: string;
  /** One line: why this action is the next step. */
  readonly why: string;
  /** One line: what pressing the primary button does. */
  readonly outcome: string;
  /** Primary button label, at most 7 characters. */
  readonly action: string;
  /** Concierge replacement request for change-task codes. */
  readonly ask?: string;
  /** Host steps for host-setup codes when the failure carries none. */
  readonly steps?: string;
  /** A host command the operator can copy. */
  readonly command?: string;
  /** Minutes to wait after the failure before a retry for wait codes. */
  readonly waitMinutes?: number;
}

export const failureFixActions: Readonly<Record<FailureFix, string>> = {
  retry: "やり直す",
  "retry-with-notes": "指示して直す",
  "change-task": "置き換えを頼む",
  "host-setup": "手順を見る",
  wait: "待つ",
  investigate: "詳細を見る",
};

const outcomeByFix: Readonly<Record<FailureFix, string>> = {
  retry: "AI が同じ内容でもう一度作業します。予算は戻ります。",
  "retry-with-notes":
    "指示を添えて、AI がもう一度作業します。指示は確認の段で書けます。",
  "change-task":
    "Concierge に置き換えの案を頼む下書きを入れます。あなたは案を見て確定するだけです。",
  "host-setup":
    "ホストで行う手順を表示します（コピーできます）。済んだら「やり直す」が主ボタンになります。",
  wait: "待つ時間が過ぎると「やり直す」が押せるようになります。",
  investigate: "Task の詳細を開きます。",
};

const replaceRule =
  "Concierge への頼み方：get_task_failure で失敗の内容を読み、draft_supersede で置き換えの案を作ってください。確定は人が Workplace で行います。";

type GuideInput = Omit<FailureGuide, "outcome" | "action"> &
  Partial<Pick<FailureGuide, "outcome" | "action">>;

function guide(input: GuideInput): FailureGuide {
  return {
    ...input,
    outcome: input.outcome ?? outcomeByFix[input.fix],
    action: input.action ?? failureFixActions[input.fix],
  };
}

const retry = (label: string, summary: string, why: string) =>
  guide({ label, fix: "retry", summary, why });
const doctor = "agent-bootstrap doctor";
const environmentBuild =
  "agent-bootstrap environment build --target <dir> --allow-network";

export const researcherUnavailable =
  "Researcher は未対応（取り下げるか置き換えてください）";

export const environmentUpdateDisabledReason =
  "依存を更新するには、非公開の設定で environment.enabled と environment.autoBuild を有効にしてから Task を再試行してください。";

/** Names the files a dependency update needed outside the Task's paths. */
export function environmentUpdateOutOfScopeNext(
  paths: readonly { readonly path: string }[] | undefined,
) {
  if (!paths?.length) return undefined;
  const shown = paths.slice(0, 8).map(({ path }) => path);
  const more = paths.length - shown.length;
  return `依存の更新が次のファイルを変えます：${shown.join("、")}${more > 0 ? ` ほか ${more} 件` : ""}。これらをパスに足した Task に置き換えてください。`;
}

export const workerPathRulesTooLargeReason =
  "Worker のパスルールが 64 KiB を超えています。保護パス、human-review のパターン、または委任ルールを減らして再試行してください。";

const rateLimitedGuide = guide({
  label: "利用頻度の上限",
  fix: "wait",
  summary: "利用上限に達した",
  why: "AI の利用上限に達しました。ホストが待機期限内の再開時刻を確認できた場合は、自動で再開します。それ以外は利用状況を確認して、再開を判断してください。",
  waitMinutes: 10,
});

/**
 * Every known Task failure code. prompt-too-large stays for past records even
 * after the launch limit changes.
 */
const guides = new Map<string, FailureGuide>([
  // Change the Task: the same content fails the same way.
  [
    "prompt-too-large",
    guide({
      label: "入力サイズ超過",
      fix: "change-task",
      summary: "中身が長すぎて起動できない",
      why: "Task の説明と完了条件が長すぎて、AI を起動できません。やり直しても同じです。",
      outcome:
        "Concierge に中身を短くした案を頼む下書きを入れます。あなたは案を見て確定するだけです。",
      ask: "は中身が長すぎて起動できませんでした（Task の中身が上限を超えたか、以前の記録では Worker か Reviewer に渡す引数が 8,192 字を超えました）。題名、説明、完了条件、パスを合わせて短くし、中身を短くした置き換えの案を作ってください。収まらない部分は別の Task に回す前提で範囲を絞ってください。",
    }),
  ],
  [
    "needs-scope",
    guide({
      label: "範囲外のファイルが必要",
      fix: "change-task",
      summary: "範囲外のファイルが必要",
      why: "Worker が Task の範囲にないファイルを求めて停止しました。範囲を足さないと進めません。",
      outcome:
        "Concierge に範囲を足した案を頼む下書きを入れます。あなたは案を見て確定するだけです。",
      ask: "は Worker が範囲外のファイルを求めて停止しました。Worker が求めたファイル（scopeRequest）は未確認の主張です。必要なものだけ範囲を足して、説明、完了条件、追加するファイルを置き換えの案にしてください。追加はファイル単位で 8 件までです。",
    }),
  ],
  [
    "env-update-out-of-scope",
    guide({
      label: "依存の更新が範囲外に及ぶ",
      fix: "change-task",
      summary: "依存の更新が範囲外に及ぶ",
      why: "依存の更新が、Task の範囲に入れられないファイルを変えようとして停止しました。範囲を足さないと進めません。",
      outcome:
        "Concierge に範囲を足した案を頼む下書きを入れます。あなたは案を見て確定するだけです。",
      ask: "は依存の更新が Task の範囲に入れられないファイルを変えようとして停止しました。get_task_failure の missingPaths にあるファイルをパスに足した置き換えの案を作ってください。[withheld] と表示されたパスは足さず、そう伝えてください。",
    }),
  ],
  [
    "no-changes",
    guide({
      label: "変更なしで停止",
      fix: "change-task",
      summary: "何も変えずに止まった",
      why: "Worker は何も変えずに停止しました。同じ中身でやり直すと、また止まる見込みです。",
      outcome:
        "Concierge に Worker のメモを読んで Task を直した案を頼む下書きを入れます。",
      ask: "は Worker が何も変えずに停止しました。Worker のメモを読み、Task の説明か完了条件を直した置き換えの案を作ってください。すでに済んでいる作業なら、案を作らずにそう伝えてください。",
    }),
  ],
  [
    "directory-path",
    guide({
      label: "ディレクトリのパスに末尾の / がありません",
      fix: "change-task",
      summary: "パスの書き方の誤り",
      why: "ディレクトリのパスの末尾に / がありません。Task のパスを直す必要があります。",
      ask: "はディレクトリのパスの末尾に / がありません。パスを直した置き換えの案を作ってください。",
    }),
  ],
  [
    "task-constraints",
    guide({
      label: "Task の制約に合わない",
      fix: "change-task",
      summary: "Task の制約に合わない",
      why: "説明、完了条件、依存関係、Goal の制約のどれかに合いません。Task を直す必要があります。",
      ask: "は Task の制約に合いませんでした。説明、完了条件、Goal の制約に合うように直した置き換えの案を作ってください。",
    }),
  ],
  [
    "file-limits",
    guide({
      label: "変えるファイルが多すぎる",
      fix: "change-task",
      summary: "変えるファイルが多すぎる",
      why: "Task が変えるファイルの数が上限を超えました。範囲を小さくする必要があります。",
      ask: "は変えるファイルが多すぎて停止しました。Task を分けるか、変えるファイルを減らした置き換えの案を作ってください。",
    }),
  ],
  [
    "planner-input-too-large",
    guide({
      label: "Planner への入力が大きすぎる",
      fix: "investigate",
      summary: "Planner の入力上限を超えました",
      why: "承認済みの Goal が現在の入力上限を超えているため、Planner が Task に分割できません。",
      outcome:
        "Goal の詳細でこの Goal を取り消し、Concierge に短い Goal か複数の Goal の案を頼んでください。",
    }),
  ],
  [
    "goal-text-too-large",
    guide({
      label: "Goal の入力が大きすぎる",
      fix: "investigate",
      summary: "Goal のサイズが上限を超えました",
      why: "Goal の説明・完了条件・範囲のパスがサイズ上限に収まりません。",
      outcome:
        "この提案を却下し、Concierge に短い Goal か複数の Goal の案を頼んでください。",
    }),
  ],
  [
    "actor-unavailable",
    guide({
      label: researcherUnavailable,
      fix: "change-task",
      summary: "Researcher は未対応",
      why: "Researcher はまだ Task を実行できません。やり直しはできません。",
      ask: "は Researcher の Task なので実行できません。Executor の Task として置き換えの案を作ってください。",
    }),
  ],
  // Retry with an instruction or the findings.
  [
    "review-concern",
    guide({
      label: "レビューで指摘あり",
      fix: "retry-with-notes",
      summary: "レビューで指摘あり",
      why: "Reviewer が指摘を出しました。指摘を渡せば直る見込みです。",
      outcome: "指摘を添えて、AI がもう一度作業します。予算は戻ります。",
      action: "指摘で直す",
    }),
  ],
  [
    "revision-limit",
    guide({
      label: "修正回数の上限",
      fix: "retry-with-notes",
      summary: "修正回数の上限",
      why: "Reviewer が修正を求め続けて上限に達しました。指摘を渡すか、Task を分けます。",
      outcome:
        "指摘を添えて、AI がもう一度作業します。大きすぎるなら置き換えを頼んでください。",
      action: "指摘で直す",
    }),
  ],
  [
    "verification-failed",
    guide({
      label: "検証の失敗",
      fix: "retry-with-notes",
      summary: "検証が通らなかった",
      why: "テストなどの検証が通りませんでした。失敗の出力を渡せば直る見込みです。",
    }),
  ],
  [
    "no-gates",
    guide({
      label: "ゲートが未設定",
      fix: "investigate",
      summary: "この段階にゲートが設定されていない",
      why: "この段階で実行するゲートを Check の設定に追加してください。",
    }),
  ],
  [
    "gates-skipped",
    guide({
      label: "すべてのゲートを省略",
      fix: "investigate",
      summary: "実行されたゲートがない",
      why: "変更に該当するトリガーがなく、ホストのゲートがすべて省略されました。同じ候補でやり直しても結果は変わりません。Check の設定を直すか、Task を取り下げてください。",
    }),
  ],
  [
    "invalid-commit-subject",
    guide({
      label: "コミット件名が規約に従っていません",
      fix: "retry-with-notes",
      summary: "コミット件名が規約外",
      why: "Worker のコミット件名が規約に合いませんでした。規約を書き添えれば直ります。",
    }),
  ],
  [
    "integration-rejected",
    guide({
      label: "統合の却下",
      fix: "retry-with-notes",
      summary: "統合が却下された",
      why: "統合が却下されました。却下の理由を指示に書けば直る見込みです。",
    }),
  ],
  [
    "path-violation",
    guide({
      label: "パス違反",
      fix: "retry-with-notes",
      summary: "範囲の外に書き込んだ",
      why: "Task の範囲の外に書き込んで拒否されました。範囲内で直すよう指示します。外が必要なら置き換えます。",
    }),
  ],
  [
    "shell-disabled",
    guide({
      label: "シェルの実行が無効",
      fix: "retry-with-notes",
      summary: "シェルを使おうとした",
      why: "AI がシェルを使おうとしました。シェルを使わずに直すよう指示します。",
    }),
  ],
  // Retry: a temporary failure.
  [
    "stale-base",
    retry(
      "ベースが古くなった",
      "ベースが古くなった",
      "実行中にベースが進みました。やり直すと、新しいベースで確かめます。",
    ),
  ],
  [
    "integration-interrupted",
    retry(
      "統合が中断された",
      "統合が中断された",
      "変更を統合する途中で処理が中断されました。やり直して統合を試せます。",
    ),
  ],
  [
    "recycled",
    retry(
      "実行環境が入れ替わった",
      "実行環境が入れ替わった",
      "作業中に実行環境が入れ替わりました。やり直すと、新しい環境で実行します。",
    ),
  ],
  [
    "session-busy",
    retry(
      "ほかの実行と重なった",
      "ほかの実行と重なった",
      "同じセッションをほかの実行が使っていました。その実行が終わったらやり直せます。",
    ),
  ],
  [
    "queue-full",
    retry(
      "順番待ちがいっぱい",
      "順番待ちがいっぱい",
      "実行を待つ作業が上限に達しました。空きができたらやり直せます。",
    ),
  ],
  [
    "write-failed",
    retry(
      "書き込みに失敗",
      "書き込みに失敗",
      "作業に必要なデータを書き込めませんでした。一時的な失敗なら、やり直せば直ります。",
    ),
  ],
  [
    "read-failed",
    retry(
      "読み込みに失敗",
      "読み込みに失敗",
      "作業に必要なデータを読み込めませんでした。一時的な失敗なら、やり直せば直ります。",
    ),
  ],
  [
    "verification-diff-unavailable",
    retry(
      "検証する差分を取り出せない",
      "検証する差分を取り出せない",
      "検証に必要な差分を読み込めませんでした。やり直すと、差分の取得から試します。",
    ),
  ],
  [
    "context-mismatch",
    retry(
      "前提が食い違った",
      "前提が食い違った",
      "実行に使う前提が Task の現在の状態と食い違いました。やり直すと、現在の状態で確かめます。",
    ),
  ],
  [
    "actor-failed",
    retry(
      "エージェントの実行エラー",
      "AI の実行エラー",
      "AI の実行が途中で失敗しました。一時的な失敗なら、やり直せば直ります。",
    ),
  ],
  [
    "host-error",
    retry(
      "ホストエラー",
      "ホストのエラー",
      "ホストで一時的なエラーが起きました。やり直せば直る見込みです。",
    ),
  ],
  [
    "session-ended",
    retry(
      "セッションの終了",
      "セッションが終わった",
      "実行の途中でセッションが終わりました。やり直せば続きから作業します。",
    ),
  ],
  [
    "interrupted",
    retry(
      "中断",
      "中断された",
      "実行が中断されました。やり直せば直る見込みです。",
    ),
  ],
  [
    "mount-busy",
    retry(
      "マウントが使用中",
      "マウントが使用中",
      "ほかの実行がマウントを使っていました。終わっていれば、やり直せば直ります。",
    ),
  ],
  [
    "volume-detached",
    retry(
      "ボリュームの切断",
      "ボリュームが外れた",
      "ボリュームが外れていました。つなぎ直されていれば、やり直せば直ります。",
    ),
  ],
  [
    "verification-infrastructure",
    retry(
      "検証環境の失敗",
      "検証環境の失敗",
      "検証環境の失敗で、テストの結果ではありません。やり直せば直る見込みです。",
    ),
  ],
  [
    "candidate-mismatch",
    retry(
      "変更候補の不一致",
      "変更候補が食い違った",
      "確かめた変更候補と実際の候補が食い違いました。やり直すと、もう一度確かめます。",
    ),
  ],
  [
    "verification-selection-changed",
    retry(
      "検証手順の選択が変更されました",
      "検証手順が変わった",
      "検証手順の選び方が変わりました。やり直すと、新しい手順で確かめます。",
    ),
  ],
  [
    "approval-inputs-unavailable",
    retry(
      "承認の材料を用意できない",
      "承認の材料がない",
      "承認に使う材料を用意できませんでした。やり直せば直る見込みです。",
    ),
  ],
  [
    "integration-evidence",
    retry(
      "統合の証跡を確かめられない",
      "統合の証跡がない",
      "統合の証跡を確かめられませんでした。やり直せば直る見込みです。",
    ),
  ],
  [
    "host-check-verification-required",
    retry(
      "ホスト検査の前に検証が必要",
      "検証がまだ",
      "ホスト検査の前に検証が必要でした。やり直すと、検証から進めます。",
    ),
  ],
  [
    "invalid-transition",
    retry(
      "状態の食い違い",
      "状態が食い違った",
      "作業中に Task の状態が変わりました。やり直せば直る見込みです。",
    ),
  ],
  [
    "contract-violation",
    retry(
      "回答の形式違反",
      "回答の形が崩れた",
      "AI の回答が決められた形になりませんでした。多くはやり直せば直ります。",
    ),
  ],
  [
    "timed-out",
    retry(
      "時間切れ",
      "時間切れ",
      "時間内に終わりませんでした。1 回はやり直し、続くなら Task を分けてください。",
    ),
  ],
  [
    "budget-exceeded",
    retry(
      "予算超過",
      "予算を使い切った",
      "予算を使い切りました。1 回はやり直し、続くなら Task を分けてください。",
    ),
  ],
  // Wait, then retry.
  ["rate-limited", rateLimitedGuide],
  // Alias for waits persisted before the code rename.
  ["rate-limit", rateLimitedGuide],
  [
    "base-unavailable",
    guide({
      label: "ベースをまだ読めません。少し待ってから再試行してください。",
      fix: "wait",
      summary: "ベースをまだ読めない",
      why: "ベースをまだ読めません。少し待てば読めるようになります。",
      waitMinutes: 3,
    }),
  ],
  [
    "goal-waiting",
    guide({
      label: "依存先の Goal の完了を待っています",
      fix: "wait",
      summary: "依存先の Goal を待っている",
      why: "依存先の Goal が終わるのを待っています。",
      outcome: "依存先の Goal が終わると、自動で進みます。",
    }),
  ],
  // Fix the host first, then retry.
  [
    "env-missing",
    guide({
      label: "環境が未構築",
      fix: "host-setup",
      summary: "実行環境がまだない",
      why: "依存の環境がまだ作られていません。やり直す前にホストで作る必要があります。",
      steps:
        "このキーの環境がありません。agent-bootstrap environment build --target <dir> --allow-network を実行するか、environment.autoBuild を有効にしてください。",
      command: environmentBuild,
    }),
  ],
  [
    "env-update-disabled",
    guide({
      label: "依存の更新が無効",
      fix: "host-setup",
      summary: "依存の更新が無効",
      why: "依存の更新が設定で無効です。やり直す前に設定を変える必要があります。",
      steps: environmentUpdateDisabledReason,
    }),
  ],
  [
    "env-build-failed",
    guide({
      label: "環境のビルドに失敗",
      fix: "host-setup",
      summary: "実行環境を作れない",
      why: "依存の環境を作れませんでした。やり直す前にホストでビルドを確かめる必要があります。",
      steps:
        "agent-bootstrap environment build --target <dir> --allow-network を実行し、失敗の内容を確かめてください。",
      command: environmentBuild,
    }),
  ],
  [
    "env-fetch-failed",
    guide({
      label: "依存の取得に失敗",
      fix: "host-setup",
      summary: "依存を取得できない",
      why: "依存を取得できませんでした。やり直す前にホストでビルドを確かめる必要があります。",
      steps:
        "agent-bootstrap environment build --target <dir> --allow-network を実行し、取得できるか確かめてください。",
      command: environmentBuild,
    }),
  ],
  [
    "env-output-collision",
    guide({
      label: "環境の出力の衝突",
      fix: "host-setup",
      summary: "環境の出力が衝突",
      why: "環境の出力先がほかのファイルとぶつかりました。やり直す前にホストで確かめる必要があります。",
      steps:
        "environment の出力先とリポジトリのファイルが重ならないように設定を直してから、やり直してください。",
    }),
  ],
  [
    "toolchain-profile",
    guide({
      label: "対象プロジェクトの Bun プロファイルと不一致",
      fix: "host-setup",
      summary: "Bun のプロファイルが合わない",
      why: "対象プロジェクトの Bun とサンドボックスのプロファイルが合いません。設定を合わせる必要があります。",
      steps:
        "対象プロジェクトの Bun のバージョンと、サンドボックスのプロファイルの設定を合わせてから、やり直してください。",
    }),
  ],
  ...(
    [
      ["instruction-layer-too-large", "指示ファイルが大きすぎる"],
      ["instruction-layer-invalid", "指示ファイルが不正"],
      ["instruction-layer-unreadable", "指示ファイルを読めない"],
    ] as const
  ).map(
    ([code, label]) =>
      [
        code,
        guide({
          label,
          fix: "host-setup",
          summary: label,
          why: "指示ファイルを直さないと、この Goal の Task はどれも起動できません。",
          steps:
            "AGENTS.md や役割ごとの指示ファイルを直してから、やり直してください。",
        }),
      ] as const,
  ),
  [
    "worker-path-rules-too-large",
    guide({
      label: "Worker のパスルールが 64 KiB を超過",
      fix: "host-setup",
      summary: "パスのルールが大きすぎる",
      why: "Worker に渡すパスのルールが大きすぎます。ルールを減らす必要があります。",
      steps: workerPathRulesTooLargeReason,
    }),
  ],
  [
    "auth-required",
    guide({
      label: "認証が必要",
      fix: "host-setup",
      summary: "AI の認証が必要",
      why: "AI の認証が通りませんでした。やり直す前にホストで認証を確かめる必要があります。",
      steps:
        "agent-bootstrap doctor で Claude の認証の設定を確かめてください。",
      command: doctor,
    }),
  ],
  [
    "config-invalid",
    guide({
      label: "設定エラー",
      fix: "host-setup",
      summary: "AI の設定の誤り",
      why: "AI の設定に誤りがあります。やり直す前にホストで設定を直す必要があります。",
      steps: "agent-bootstrap doctor で Claude の設定を確かめてください。",
      command: doctor,
    }),
  ],
  [
    "credentials-detached",
    guide({
      label: "資格情報が外れている",
      fix: "host-setup",
      summary: "資格情報が外れている",
      why: "資格情報が外れていました。やり直す前にホストで確かめる必要があります。",
      steps: "agent-bootstrap doctor で資格情報の状態を確かめてください。",
      command: doctor,
    }),
  ],
  ...(["siwc-missing", "siwc-rejected"] as const).map(
    (code) =>
      [
        code,
        guide({
          label: "Codex の認可が必要",
          fix: "host-setup",
          summary: "Codex の認可が必要",
          why: "Codex の認可がないか、拒否されました。やり直す前にホストで認可する必要があります。",
          steps:
            "ホストで agent-bootstrap codex authorize を実行してください。",
          command: "agent-bootstrap codex authorize",
        }),
      ] as const,
  ),
  [
    "siwc-unavailable",
    guide({
      label: "Codex の資格情報を読めない",
      fix: "host-setup",
      summary: "Codex の資格情報を読めない",
      why: "Codex の資格情報を読めませんでした。Keychain と接続を確かめる必要があります。",
      steps: "Keychain と接続を確かめてから、やり直してください。",
    }),
  ],
  [
    "secret-test-required",
    guide({
      label: "シークレットの動作確認が必要",
      fix: "host-setup",
      summary: "シークレットの確認がまだ",
      why: "シークレットの動作確認がまだです。やり直す前にホストで確認する必要があります。",
      steps:
        "示されたコマンドでシークレットの動作を確かめてから、やり直してください。",
    }),
  ],
  [
    "goal-base-mismatch",
    guide({
      label: "Goal のベースの不一致",
      fix: "host-setup",
      summary: "Goal のベースが合わない",
      why: "Goal のベースが合いません。やり直す前にベースを更新する必要があります。",
      steps:
        "Goal 詳細でベースを更新してから、やり直してください。更新できなければ Goal を作り直してください。",
    }),
  ],
  [
    "missing-goal-note",
    guide({
      label: "Goal ノートがない",
      fix: "host-setup",
      summary: "Goal ノートがない",
      why: "この Goal の Goal ノートがありません。ノートが保留になったか、まだ作られていません。",
      steps:
        "Goal 詳細で Goal ノートと保留の理由を確かめてください。直せなければ Goal を作り直してください。",
    }),
  ],
  // Investigate first: a safety stop or an unclear cause.
  [
    "env-lock-mismatch",
    guide({
      label: "依存のロックを確かめられない",
      fix: "investigate",
      summary: "依存のロックを確かめられない",
      why: "依存のロックファイルを確かめられませんでした。原因はいくつかあります。ロックファイルが壊れている、package.json とロックファイルが食い違っている、ロックファイルが Task の範囲の外にある、などです。環境を作り直す前に、Task の詳細とベースのファイルで原因を確かめてください。",
      outcome:
        "原因がロックファイルの古さなら、ロックファイルをコミットしてから agent-bootstrap environment build --target <dir> --allow-network を実行します。範囲の問題なら、範囲を直した置き換えを頼みます。",
    }),
  ],
  [
    "integration-uncertain",
    guide({
      label: "統合の結果が分からない",
      fix: "investigate",
      summary: "統合の結果が分からない",
      why: "変更が統合されたかを確認できませんでした。やり直す前に統合の記録を確かめてください。",
    }),
  ],
  [
    "branch-collision",
    guide({
      label: "ブランチがぶつかった",
      fix: "investigate",
      summary: "ブランチがぶつかった",
      why: "作業に使うブランチが既存のブランチとぶつかりました。やり直す前にブランチの状態を確かめてください。",
    }),
  ],
  [
    "credential-leak",
    guide({
      label: "機密情報の検出",
      fix: "investigate",
      summary: "機密情報を検出して止めた",
      why: "機密情報らしい文字列が見つかったので止めました。やり直す前に原因を確かめてください。",
      outcome:
        "Task の詳細を開き、検出した場所を確かめます（値は伏せてあります）。",
    }),
  ],
  [
    "scan-incomplete",
    guide({
      label: "機密情報の検査が未完了",
      fix: "investigate",
      summary: "機密情報の検査を終えられずに止めた",
      why: "機密情報の検査を最後まで終えられなかったので、安全のために止めました。検査の失敗の原因を確かめてから再開してください。",
      outcome:
        "Task の詳細を開き、検査が終わらなかった場所と理由を確かめます。再開すると、保存した会話を捨てて新しいセッションで始めます。",
    }),
  ],
  [
    "unsafe-input-symlink",
    guide({
      label: "入力のシンボリックリンクが不正",
      fix: "investigate",
      summary: "入力に危ないリンク",
      why: "入力に安全でないシンボリックリンクがありました。やり直す前に原因を確かめてください。",
    }),
  ],
  [
    "volume-quarantined",
    guide({
      label: "ボリュームの隔離",
      fix: "investigate",
      summary: "ボリュームを隔離した",
      why: "ボリュームを隔離しました。隔離を解くまでは、やり直しても進めません。",
    }),
  ],
  [
    "config-tampered",
    guide({
      label: "設定の改変を検出",
      fix: "investigate",
      summary: "設定の改変を検出",
      why: "AI の設定が書き換えられていました。やり直す前に原因を確かめてください。",
    }),
  ],
  [
    "codex-auth",
    guide({
      label: "Codex の資格情報が拒否された",
      fix: "investigate",
      summary: "Codex の資格情報が拒否された",
      why: "提供元が Codex の資格情報を拒否しました。実行の記録を確かめてください。",
    }),
  ],
  [
    "human-review-required",
    guide({
      label: "変更パスの確認が必要",
      fix: "investigate",
      summary: "人の確認が必要なパス",
      why: "人の確認が必要なパスを変えています。やり直しても同じ箇所で停止します。",
      outcome: "Task の詳細を開き、差分を確かめて判断します。",
    }),
  ],
  [
    "human-review-diff-unavailable",
    guide({
      label: "確認対象の差分を取得できません",
      fix: "investigate",
      summary: "確認する差分がない",
      why: "人が確認する差分を取り出せませんでした。原因を確かめてください。",
    }),
  ],
  [
    "goal-dependency-invalid",
    guide({
      label: "依存先の Goal が見つからないか、取り消されています",
      fix: "investigate",
      summary: "依存先の Goal がない",
      why: "依存先の Goal が見つからないか、取り消されています。依存を外すか Goal を取り消します。",
      outcome: "Goal の詳細を開き、依存を外すか取り消すかを決めます。",
    }),
  ],
]);

for (const [code, label, why] of [
  [
    "task-budget",
    "回復の総予算を使い切った",
    "Task の自動回復で試行回数か経過時間の上限に達しました。",
  ],
  [
    "stage-retry-limit",
    "段階の再試行上限に達した",
    "同じ段階を自動でやり直せる上限に達しました。",
  ],
  [
    "round-trip-limit",
    "実装の往復の上限に達した",
    "実装を差し戻せる回数の上限に達しました。Task の実行の記録を確認してください。",
  ],
  [
    "collision-limit",
    "変更の衝突の上限に達した",
    "変更の衝突から自動で回復できる回数の上限に達しました。Task の実行の記録を確認してください。",
  ],
  [
    "replan-limit",
    "計画し直しの上限に達した",
    "この Goal で続けて計画し直せる回数の上限に達しました。Task の実行の記録を確認してください。",
  ],
  [
    "investigator-human",
    "Operator の確認が必要",
    "Task の実行の記録を確認し、原因を解消してから次の対応を決めてください。",
  ],
  [
    "investigator-replan",
    "Planner による計画し直しを待っている",
    "Conductor は診断をもとに Planner に次の Task の計画を依頼します。",
  ],
  [
    "checkpoint-limit",
    "チェックポイントの上限に達した",
    "この実装の往復で保存できるチェックポイントを使い切りました。",
  ],
  [
    "journal-attempt-limit",
    "作業履歴の試行上限に達した",
    "Task の作業履歴に新しい試行を作れる上限に達しました。",
  ],
  [
    "interrupted-limit",
    "中断からの回復上限に達した",
    "作業が繰り返し中断されたため保留しています。",
  ],
  [
    "authentication-failed",
    "認証に失敗した",
    "ホストの認証を確認してください。",
  ],
  [
    "recovery-deadline-passed",
    "自動回復の待機期限を過ぎた",
    "待機期限までに再開できなかったため保留しています。待機した理由を実行の記録で確認し、原因が解消してから Task を再開してください。",
  ],
  [
    "host-network-outage",
    "ホストの通信障害",
    "ホストの通信障害を確認しました。通信の復旧を確認してから Task を再開できます。",
  ],
  [
    "question-session-unavailable",
    "質問のあとに会話を再開できない",
    "質問への答えのあと、保存した Executor の会話を再開できませんでした。実行の記録を確認してから Task を再開してください。",
  ],
  [
    "transient-stage-retry",
    "段階の再試行を待っている",
    "ホストが通信障害を確認しました。待機中は VM の枠を返しています。",
  ],
] as const) {
  guides.set(code, guide({ label, fix: "investigate", summary: label, why }));
}

export const failureGuides: ReadonlyMap<string, FailureGuide> = guides;

const unknownGuide = guide({
  label: "実行エラー",
  fix: "investigate",
  summary: "原因が分からない失敗",
  why: "この失敗の直し方は分かっていません。やり直す前に原因を確かめてください。",
});

/** The guide for a failure code. Unknown codes are investigated first. */
export function failureGuide(code: string | null | undefined): FailureGuide {
  return failureGuides.get(code ?? "") ?? unknownGuide;
}

export function knownFailureCode(code: string | null | undefined) {
  return failureGuides.has(code ?? "");
}

/** The Concierge request for a change-task failure. */
export function replacementRequest(ref: string, code: string | null) {
  const { ask } = failureGuide(code);
  return `${ref} ${ask ?? "の置き換えの案を作ってください。"}${replaceRule}`;
}

// The Workplace screen and button for each fix. Concierge reads this.
const workplaceSteps: Readonly<Record<FailureFix, string>> = {
  retry: "Goal 一覧の行の「やり直す」を押す（確認の段で確定）",
  "retry-with-notes":
    "Goal 一覧の行の主ボタン（「指摘で直す」か「指示して直す」）を押し、指示を書いて確定する",
  "change-task":
    "Goal 一覧の行の「置き換えを頼む」を押すと、Concierge に下書きが入る。案ができたら行の「案を確認」を押し、比べてから「置き換える」で確定する（人だけが確定できる）",
  "host-setup":
    "Goal 一覧の行の「手順を見る」で手順とコマンドを見て、ホストで実行する。済んだら同じ行の「やり直す」を押す",
  wait: "待つ（Goal 一覧の行の主ボタンは時刻まで押せない）。時刻を過ぎたら「やり直す」を押す",
  investigate:
    "Goal 一覧の行の「詳細を見る」で Task 詳細を開き、原因を確かめる。直せないなら Task 詳細の「この Task を取り下げる」",
};

export function workplaceStep(code: string | null | undefined) {
  if (code === "planner-input-too-large" || code === "goal-text-too-large")
    return failureGuide(code).outcome;
  return workplaceSteps[failureGuide(code).fix];
}

/** One line per fix, with the codes it covers, for the Concierge prompt. */
export function workplaceActionGuide() {
  const codes = new Map<FailureFix, string[]>();
  for (const [code, { fix }] of failureGuides)
    if (code !== "planner-input-too-large" && code !== "goal-text-too-large")
      codes.set(fix, [...(codes.get(fix) ?? []), code]);
  return [
    ...[...codes].map(
      ([fix, list]) => `${list.join(", ")}: ${workplaceSteps[fix]}.`,
    ),
    `planner-input-too-large: ${workplaceStep("planner-input-too-large")}`,
    `goal-text-too-large: ${workplaceStep("goal-text-too-large")}`,
  ].join(" ");
}

const failureLabels = new Map<string, string>(
  [...failureGuides].map(([code, { label }]) => [code, label]),
);

export function failureLabel(code: string | null) {
  return failureLabels.get(code ?? "");
}

export function failureReason(code: string | null) {
  return (
    failureLabel(code) ?? (code ? `失敗（コード: ${code}）` : "実行エラー")
  );
}

const holdLabels: ReadonlyMap<string, string> = new Map([
  ["needs-human", "人の判断待ち"],
  ["executor-question", "Executor の質問"],
  ["question-session-unavailable", "Executor の会話を再開できない"],
  ["merged-unbound", "ホストの承認に結びついていないマージ"],
  ["merge-method-not-allowed", "マージ方式が許可されていない"],
  ["merge-unconfirmed", "マージ結果を確認できない"],
  ["pending-task-proposal", "Task 提案の承認待ち"],
  ["invalid-answer", "Planner の回答形式が不正"],
  ["invalid-json", "Planner の回答形式が不正"],
  ["task-constraints", "Task が制約を満たしていない"],
  ["task-too-large", "Task の提案が大きすぎる"],
]);

export function holdReason(code: string | null, fallback?: string) {
  const reason = escapeTerminalControls(code ?? "unknown");
  return (
    holdLabels.get(reason) ??
    (knownFailureCode(reason)
      ? failureGuide(reason).summary
      : (fallback ?? `理由コード ${reason}`))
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

export const workerNeedsScopeReason =
  "Worker が範囲外のファイルを求めています。内容を確かめ、必要なら範囲を足して置き換えてください。";
