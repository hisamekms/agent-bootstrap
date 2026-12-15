import {
  aiPending,
  environmentMissingReason,
  failureGuide,
} from "../../src/local-orchestrator/operator-attention.ts";
import {
  memoryPut,
  memorySnippet,
  normalizeMemoryText,
  parseMemoryQuery,
  type MemoryEntry,
} from "../../src/local-orchestrator/memory.ts";
import {
  InstructionLayerError,
  validateProjectInstructionText,
} from "../../src/instruction-layers.ts";
import {
  POLICY_INVARIANTS,
  resolveDelegation,
  validateDelegationRules,
} from "../../src/local-orchestrator/delegation.ts";
import {
  allowsPath,
  contentDigest,
  fields,
  identifier,
  integer,
  oneOf,
  validateTaskContent,
} from "../../src/local-orchestrator/model.ts";
import { hostCheckExposure } from "../../src/local-orchestrator/host-checks.ts";
import { supersedePathNeedsCaution } from "../../src/local-orchestrator/human-review-paths.ts";
import { findSupersedeContradictions } from "../../src/local-orchestrator/supersede-contradictions.ts";
import { parsePanelAnswer } from "../../src/local-orchestrator/proposal-answer.ts";
import { credentialMaskMarker } from "../../src/local-orchestrator/proposal-screening.ts";
import {
  goalTasksComplete,
  goalWithdrawalOutcome,
  MAX_TASK_RETRIES,
  MAX_TASK_RETRY_OVERRIDES,
  OrchestratorStoreError,
  validateRetryNote,
} from "../../src/local-orchestrator/store.ts";
import { remoteGoalBranch } from "../../src/publish/journal.ts";
import {
  autoMergeMethods,
  publishDefaults,
  type MergeMethod,
} from "../../src/publish/port.ts";
import {
  goalMergeCompletionConfirmation,
  goalPublishConfirmation,
  goalPrConfirmation,
} from "../../src/publish/protocol.ts";
import {
  countYourTurn,
  pendingDecisions,
  type ActivityRow,
  type AgentDecision,
  type ConciergeActionsView,
  type GoalDetail,
  type GoalSummary,
  type GoalTimelineEntry,
  type HostCheckProposal,
  type Methods,
  type PanelInboxItem,
  type PolicySettings,
  type Problem,
  type Proposal,
  type Push,
  type RecentGoalEvents,
  type TaskDetail,
  type TaskSummary,
} from "../../src/operator-ui/web/protocol.ts";
import { createHash } from "node:crypto";

export type PreviewMethods = {
  [M in keyof Methods]: (params: Methods[M]["params"]) => Methods[M]["result"];
};

const project = "papertrail";
const path = "src/receipts/**";
const importPath = "src/receipts/import.ts";
const budgets = { maxExecutionMs: 600_000, maxRetries: 2, maxTokens: 12_000 };
const scope = {
  paths: [path, "test/receipts/**"],
  profiles: ["bun"],
  actors: ["Planner", "Executor", "Reviewer"],
  maxTasks: 8,
  budgets,
} satisfies GoalDetail["scope"];
const baseCommit = "3".repeat(40);
const candidate = "7".repeat(40);
const nextBase = "4".repeat(40);
const environmentKey = "e".repeat(64);
const environmentConfirmation = "b".repeat(64);
const revision = "f".repeat(64);
type MinutesAgo = (minutes: number) => string;
const estimate = (remainingMs: number | null) =>
  ({ remainingMs, basis: "current-plan" }) as const;
const plannerPreviewExplanation =
  "A なら今のテンプレートをそのまま使えます。B では列の参照先を変える必要があり、C では出力のたびに形式を選べます。";
const executorPreviewExplanation =
  "読み飛ばすと残りの行を取り込めます。エラーにすると、空欄の行を修正するまで取り込みを止めます。";

function progress(tasks: TaskSummary[]): GoalSummary["progress"] {
  const retired = tasks.filter((task) => task.retired).length;
  return {
    ...(retired && { retired }),
    total: tasks.length,
    done: tasks.filter(({ stage }) => stage === "done").length,
    failed: tasks.filter(({ stage }) => stage === "failed").length,
    cancelled: tasks.filter(({ stage }) => stage === "cancelled").length,
    running: tasks.filter(({ status }) => status === "running").length,
    awaitingIntegration: tasks.filter(
      ({ stage }) => stage === "awaiting-integration",
    ).length,
  };
}

function renewAutoMergeConfirmations(entry: GoalDetail) {
  for (const method of autoMergeMethods)
    entry.autoMergeConfirmations[method] = createHash("sha256")
      .update(entry.autoMergeConfirmations[method])
      .digest("hex");
}

function fixtureGoal(
  minutesAgo: MinutesAgo,
  ref: string,
  title: string,
  turn: GoalSummary["turn"],
): GoalDetail {
  const status =
    turn.reason.kind === "merged"
      ? "done"
      : turn.reason.kind === "cancelled"
        ? "cancelled"
        : "active";
  const exportable = turn.reason.kind === "exportable";
  const branch = `lo/goal-${ref.slice(1).padStart(8, "0")}`;
  const id = `goal-${ref}`;
  const { reason } = turn;
  const createdAt = minutesAgo(58);
  return {
    id,
    ref,
    title,
    status,
    turn,
    createdAt,
    decomposition: null,
    slow: null,
    slowCount: 0,
    progress: progress([]),
    estimate: estimate(null),
    description: `${title}。既存の領収書データとの互換性を保つ。`,
    acceptance: ["既存データと新しいデータの両方で確認できる。"],
    scope,
    budgets,
    baseCommit,
    branch,
    policyOverrides: { "task-registration": "inherit", integration: "inherit" },
    effectivePolicies: {
      "task-registration": { policy: "human", source: "default" },
      integration: { policy: "human", source: "default" },
    },
    publish: {
      branch: remoteGoalBranch({ id, ref }),
      enabled: true,
      state: "pending",
      autoMerge: "off",
      autoMergeSource: "project",
    },
    autoMergeConfirmations: {
      off: "0".repeat(64),
      squash: "1".repeat(64),
      merge: "2".repeat(64),
      rebase: "3".repeat(64),
    },
    tasks: [],
    timeline: [],
    record: {
      entries: [{ at: createdAt, tone: "neutral", text: "Goal を登録した" }],
    },
    head: exportable || reason.kind === "exported" ? candidate : baseCommit,
    headAvailable: true,
    exportPreview: exportable
      ? { branch, from: null, to: candidate, target: project }
      : null,
    exportBlockReason: null,
  };
}

function taskChangeFlags(status: TaskDetail["status"], parent: GoalDetail) {
  const allowed =
    parent.status === "active" &&
    parent.prState !== "open" &&
    parent.prState !== "merged" &&
    (status === "failed" || status === "registered");
  return { canWithdraw: allowed, canSupersede: allowed };
}

function fixtureTimeline(
  minutesAgo: MinutesAgo,
  status: TaskDetail["status"],
): TaskDetail["timeline"] {
  const started = status !== "registered";
  return {
    attempts: [
      {
        attempt: 1,
        startedAt: minutesAgo(6),
        origin: "plan",
        outcome:
          status === "succeeded"
            ? "succeeded"
            : status === "failed"
              ? "failed"
              : "active",
        summary:
          status === "succeeded"
            ? "完了した"
            : status === "registered"
              ? "順番を待っている"
              : "進行中",
        events: [
          { at: minutesAgo(6), tone: "neutral", text: "計画から登録した" },
          ...(started
            ? [
                {
                  at: minutesAgo(5),
                  tone: "neutral" as const,
                  text: "AI が実行を始めた",
                },
              ]
            : []),
          ...(status === "succeeded"
            ? [
                {
                  at: minutesAgo(3),
                  tone: "success" as const,
                  text: "AI の実行が終わった",
                },
                {
                  at: minutesAgo(2),
                  tone: "success" as const,
                  text: "Goal のブランチに統合した",
                },
              ]
            : []),
        ],
      },
    ],
  };
}

/** A Task retried by the person and by the Concierge, as in a long failure. */
function retriedTimeline(): TaskDetail["timeline"] {
  const at = (minutes: number, seconds = 0) =>
    new Date(Date.now() - minutes * 60_000 + seconds * 1000).toISOString();
  return {
    attempts: [
      {
        attempt: 4,
        startedAt: at(12),
        origin: "operator",
        beyondLimit: true,
        outcome: "failed",
        summary: "依存の環境がない（env-missing）",
        failureCode: "env-missing",
        events: [
          {
            at: at(12),
            tone: "neutral",
            text: "やり直しを始めた",
            note: "回数の上限を超えたやり直し。予算は戻した。",
          },
          {
            at: at(12, 1),
            tone: "neutral",
            text: "依存の更新を始めた（pdfkit）",
          },
          {
            at: at(11, 50),
            tone: "success",
            text: "依存の更新が終わった",
            note: "pdfkit 0.15.0 → 0.16.0、ほか 172 件",
          },
          {
            at: at(11, 52),
            tone: "failed",
            text: "依存の環境がありません",
            output: {
              path: "/Users/example/.local/state/agent-bootstrap/guest-output/7f3c.log",
              lines: 4,
              tail: "== archive  exit 2 ==\n-- stderr --\n| tar: packages/core/node_modules: Cannot stat: No such file or directory\n| tar: Exiting with failure status due to previous errors",
            },
          },
          {
            at: at(11, 54),
            tone: "waiting",
            text: "Concierge への知らせを待たせた",
            note: "あなたが 2 分以内に入力していたため",
          },
          {
            at: at(9),
            tone: "neutral",
            text: "Concierge に失敗を知らせた",
          },
        ],
      },
      {
        attempt: 3,
        startedAt: at(60),
        origin: "operator",
        outcome: "failed",
        summary: "依存の環境がない（env-missing）",
        failureCode: "env-missing",
        events: [
          { at: at(60), tone: "neutral", text: "やり直しを始めた" },
          { at: at(59), tone: "failed", text: "依存の環境がありません" },
        ],
      },
      {
        attempt: 2,
        startedAt: at(90),
        origin: "concierge",
        outcome: "failed",
        summary: "依存の環境がない（env-missing）",
        failureCode: "env-missing",
        events: [
          {
            at: at(90),
            tone: "concierge",
            text: "Concierge がやり直しを始めた",
            reason:
              "範囲の外の package.json が原因で、agent-bootstrap で直った。環境の作り直しは要らない。",
          },
          { at: at(89), tone: "failed", text: "依存の環境がありません" },
        ],
      },
      {
        attempt: 1,
        startedAt: at(300),
        origin: "supersede",
        outcome: "failed",
        summary: "依存のロックを確かめられない（env-lock-mismatch）",
        failureCode: "env-lock-mismatch",
        events: [
          {
            at: at(300),
            tone: "neutral",
            text: "G31-0 の置き換えとして登録した",
          },
          {
            at: at(299),
            tone: "failed",
            text: "依存のロックを確かめられません",
          },
        ],
      },
    ],
  };
}

function fixtureTask(
  minutesAgo: MinutesAgo,
  parent: GoalDetail,
  number: number,
  title: string,
  stage: TaskSummary["stage"],
): TaskDetail {
  const ref = `${parent.ref}-${number}`;
  const status =
    stage === "done" ? "succeeded" : stage === "review" ? "running" : stage;
  return {
    id: `task-${ref}`,
    ref,
    goalId: parent.id,
    goalRef: parent.ref,
    title,
    stage,
    status,
    slow: null,
    retries: 0,
    canRetry: status === "failed" && parent.status !== "cancelled",
    ...taskChangeFlags(status, parent),
    attempt: { current: stage === "registered" ? 0 : 1, max: 3 },
    elapsedMs: stage === "registered" ? 0 : 160_000,
    estimate: estimate(
      stage === "done" ? 0 : stage === "failed" ? null : 240_000,
    ),
    description: `${title}。入力が欠けている場合も画面を操作できるようにする。`,
    acceptance: ["空の入力と通常の入力で動作を確認する。"],
    actor: "Executor",
    category: "feature",
    paths: [importPath],
    budgets,
    integrationPolicy: "rule",
    effectiveIntegrationPolicy: { source: "default", policy: "human" },
    tokensUsed: stage === "registered" ? 0 : 4380,
    tokensIncomplete: false,
    verificationRounds: [],
    retryHistory: [],
    timeline: fixtureTimeline(minutesAgo, status),
    executions: [],
    events: [
      {
        kind: stage === "done" ? "task.integrated" : "task.status",
        at: minutesAgo(2),
      },
      { kind: "task.registered", at: minutesAgo(6) },
    ],
  };
}

function summary(details: TaskDetail): TaskSummary {
  const {
    id,
    ref,
    title,
    status,
    stage,
    retries,
    attempt,
    elapsedMs,
    estimate,
    verification,
    failureStage,
    failure,
    waitingFor,
    retired,
    supersedes,
    slow,
    workflowStage,
    workflowHoldReason,
    workflowHoldOwner,
  } = details;
  return {
    id,
    ref,
    title,
    status,
    stage,
    slow,
    ...(workflowStage && {
      workflowStage,
      workflowHoldReason: workflowHoldReason ?? null,
    }),
    ...(workflowHoldOwner && { workflowHoldOwner }),
    ...(retired && { retired }),
    ...(supersedes && { supersedes }),
    ...(verification && { verification }),
    ...(waitingFor && { waitingFor }),
    ...(failure && { failureStage: failureStage ?? failure.stage }),
    retries,
    attempt,
    elapsedMs,
    estimate,
  };
}

function proposalFixtures(main: GoalDetail, active: GoalDetail) {
  const text = {
    description:
      "検索条件に店舗名を追加し、保存した条件から検索を再開できるようにします。",
    acceptance: [
      "条件を保存し、次回に復元できる。",
      "空の条件でも検索できる。",
    ],
  };
  const common = {
    status: "pending",
    effectivePolicy: "human",
    policySource: "default",
    origin: { kind: "actor", actor: "Planner" },
    loosening: [] as never[],
    pathViolations: [] as never[],
    budgets,
  } as const;
  const goalProposal = {
    ...common,
    id: "proposal-filter-goal",
    digest: "1".repeat(64),
    kind: "goal",
    ref: null,
    goalRef: null,
    taskRef: null,
    gate: "goal-registration",
    origin: { kind: "actor", actor: "Concierge" },
    policySource: "invariant",
    invariant: "concierge-proposal",
    humanAnswerRequired: true,
    diffStat: null,
    modelText: text,
    ...scope,
  } satisfies Proposal;
  const taskProposal = {
    ...common,
    id: "proposal-filter-task",
    digest: "2".repeat(64),
    kind: "task",
    ref: main.ref,
    goalRef: main.ref,
    taskRef: null,
    gate: "task-registration",
    diffStat: null,
    modelText: {
      description:
        "日付指定のない CSV ファイルに対応する境界値テストを追加します。",
      acceptance: ["日付列が空のサンプルを読み込める。"],
    },
    paths: ["test/receipts/import.test.ts", "test/receipts/fixtures/"],
    actor: "Executor",
    profile: "bun",
  } satisfies Proposal;
  const integration = {
    ...common,
    id: "proposal-import-integration",
    digest: "3".repeat(64),
    kind: "integration",
    ref: `${main.ref}-4`,
    goalRef: main.ref,
    taskRef: `${main.ref}-4`,
    gate: "integration",
    origin: { kind: "host" },
    diffStat:
      "src/receipts/import.ts | 18 ++++++++++++++----\n1 file changed, 14 insertions(+), 4 deletions(-)",
    changedPaths: [importPath],
    changedFiles: 1,
    changedLines: 18,
    reviewExecutionId: "review-import",
    modelText: {
      verdict: "pass",
      findings: "列の並び順が変わったときも既存データを読めます。",
    },
  } satisfies Proposal;
  return [
    { proposal: goalProposal, title: "領収書の検索条件を保存する" },
    { proposal: taskProposal, title: "CSV の空欄をテストする" },
    { proposal: integration, title: "インポートの列名を照合する" },
    {
      proposal: {
        ...taskProposal,
        id: "proposal-out-of-scope",
        digest: "4".repeat(64),
        policySource: "invariant",
        invariant: "scope-exception",
        humanAnswerRequired: true,
        paths: ["src/shared/dates.ts"],
        pathViolations: ["src/shared/dates.ts"],
        modelText: {
          description: "共通の日付変換器を変更します。",
          acceptance: ["タイムゾーンを含む日付を扱える。"],
        },
      },
      title: "共通の日付変換器を更新する",
    },
    {
      proposal: {
        ...taskProposal,
        id: "proposal-loosen-policy",
        digest: "5".repeat(64),
        policySource: "invariant",
        invariant: "policy-loosening",
        humanApprovalRequired: true,
        loosening: ["integration"],
        modelText: {
          description:
            "テンプレートの更新と一緒に、統合の判断を AI に委ねるポリシーを提案します。",
          acceptance: ["新しいテンプレートで合計金額を表示できる。"],
        },
      },
      title: "テンプレート更新の統合を AI に委ねる",
    },
    {
      proposal: {
        ...taskProposal,
        id: "proposal-masked",
        digest: "b".repeat(64),
        maskedFields: ["description"],
        modelText: {
          ...taskProposal.modelText,
          description:
            `接続例にある sk-ant-${"x".repeat(30)} を環境変数に置き換えます。`.replace(
              /sk-ant-x{30}/,
              credentialMaskMarker,
            ),
        },
      },
      title: "接続例を更新する",
    },
    {
      proposal: {
        ...taskProposal,
        id: "proposal-withheld",
        digest: "6".repeat(64),
        modelText: {
          ...taskProposal.modelText,
          description: { withheld: true },
        },
      },
      title: "仕入先の識別子を整理する",
    },
    {
      proposal: {
        ...taskProposal,
        id: "proposal-agent-task",
        digest: "7".repeat(64),
        ref: active.ref,
        goalRef: active.ref,
        effectivePolicy: "agent",
        policySource: "rule",
        ruleId: "small-tests",
        ruleName: "小さなテストの登録",
      },
      title: "小数値を読み込むフィクスチャを追加する",
    },
    {
      proposal: {
        ...integration,
        id: "proposal-agent-integration",
        digest: "8".repeat(64),
        ref: `${active.ref}-2`,
        goalRef: active.ref,
        taskRef: `${active.ref}-2`,
        effectivePolicy: "agent",
        policySource: "operator-goal",
      },
      title: "金額セルの書式をそろえる",
    },
    {
      proposal: {
        ...integration,
        id: "proposal-review-concern",
        digest: "9".repeat(64),
        ref: `${active.ref}-2`,
        goalRef: active.ref,
        taskRef: `${active.ref}-2`,
        diffStat: "src/receipts/import.ts | 18 ++++++++++++++----",
        modelText: {
          verdict: "concern",
          findings: "丸め処理の確認が必要です。",
        },
      },
      title: "月次レポートの丸め処理を確認する",
    },
  ] satisfies { proposal: Proposal; title: string }[];
}

export function decisionCardFixtures(at: string): PanelInboxItem[] {
  const sample = {
    state: "open",
    weight: "action",
    at,
  } as const;
  const goal = { goalId: "goal-G25", goalRef: "G25" };
  return [
    {
      ...sample,
      id: "preview-technical-limit",
      kind: "task-v2-held",
      subject: {
        ...goal,
        taskId: "task-G25-1",
        taskRef: "G25-1",
        ref: "G25-1",
      },
      title: "外部サービスへの接続の検査方法",
      next: "ローカルの検証環境では外部サービスに接続できません。",
      decisionCard: {
        kind: "technical-limit",
        stops: "Task の検証",
        reason: "外部サービスへの接続をローカルの検証環境で再現できません。",
        options: [
          {
            text: "A 外部の検査",
            result: "接続できる環境で検査を 1 件追加します。",
            chips: ["検査 +1"],
            recommended: true,
          },
          {
            text: "B 規則を緩める",
            result: "接続確認を省いてほかの検査を続けます。",
            chips: ["保証 −1"],
          },
          {
            text: "C 待つ",
            result: "検査環境が整うまで Task を保留します。",
            chips: ["Task 保留"],
          },
        ],
      },
    },
    {
      ...sample,
      id: "preview-limit-approval",
      kind: "goal-v2-held",
      subject: { ...goal, ref: goal.goalRef },
      title: "残りの作業方針",
      next: "残りの作業は現行の Goal の上限に収まりません。",
      decisionCard: {
        kind: "limit-approval",
        stops: "Goal への Task の追加",
        reason: "現在の Goal に 12 件の Task を登録しました。",
        limit: "Task 12 件",
        options: [
          {
            text: "次の Goal を作る",
            result: "残りを次の Goal に移します。",
            recommended: true,
          },
          { text: "上限を上げる", result: "同じ Goal に Task を追加します。" },
          {
            text: "ここで止める",
            result: "現在の Task までで作業を終えます。",
          },
        ],
      },
    },
    {
      ...sample,
      id: "preview-human-only",
      kind: "task-v2-held",
      subject: {},
      title: "モデルの再ログイン",
      next: "ログイン後に作業を再開できます。",
      decisionCard: {
        kind: "human-only",
        stops: "モデルを使う作業の再開",
        reason: "モデルのログイン期限が切れました。",
        work: "モデルのログインを更新する",
        instructions:
          "モデル提供元のログイン画面を開き、ログインを完了します。\nログインが確認できたら「済んだ」を押します。",
      },
    },
  ];
}

export function createPreviewMethods(
  publish: (push: Push) => void,
  stop: () => void,
  showScreenExamples = false,
): PreviewMethods {
  const openedAt = Date.now();
  const minutesAgo = (minutes: number) =>
    new Date(openedAt - minutes * 60_000).toISOString();
  const goal = fixtureGoal.bind(null, minutesAgo);
  const task = fixtureTask.bind(null, minutesAgo);
  const publishConfig = { ...publishDefaults, enabled: true };
  let nextPr = 21;
  function pr(number: number) {
    return {
      prNumber: number,
      prUrl: `https://github.com/example/example/pull/${number}`,
    };
  }
  function updatePrActions(entry: GoalDetail) {
    const { prNumber } = entry.publish;
    if (entry.prState !== "open" || entry.status !== "active" || !prNumber) {
      delete entry.prActions;
      return;
    }
    const current = {
      number: prNumber,
      head: entry.head ?? candidate,
      ...(entry.publish.checks !== undefined && {
        checks: entry.publish.checks,
      }),
    };
    entry.prActions = {
      merge: {
        squash: goalPrConfirmation(entry.ref, current, "squash"),
        merge: goalPrConfirmation(entry.ref, current, "merge"),
        rebase: goalPrConfirmation(entry.ref, current, "rebase"),
      },
      close: goalPrConfirmation(entry.ref, current, "close"),
      closeAndDiscard: goalPrConfirmation(entry.ref, current, "close-discard"),
      autoMerge: entry.autoMergeConfirmations,
    };
  }

  function publishGoal(
    ref: string,
    title: string,
    turn: GoalSummary["turn"],
    details: Partial<GoalDetail["publish"]>,
  ) {
    const entry = goal(ref, title, turn);
    Object.assign(entry.publish, {
      enabled: publishConfig.enabled,
      lastCheckedAt: minutesAgo(2),
      base: publishConfig.base,
      mergeMethod: publishConfig.mergeMethod,
      ...details,
    });
    entry.head = candidate;
    if (entry.publish.prNumber) {
      entry.prState =
        entry.publish.state === "closed"
          ? "closed"
          : entry.publish.state === "merged" ||
              entry.publish.state === "merged-stale"
            ? "merged"
            : "open";
    }
    if (entry.publish.state === "merged-stale" && entry.publish.prNumber) {
      entry.status = "active";
      const prNumber = entry.publish.prNumber;
      entry.mergeCompletion = {
        prNumber,
        mergedHead: baseCommit,
        goalHead: candidate,
        confirm: goalMergeCompletionConfirmation(ref, prNumber, baseCommit),
      };
    }
    if (["pushing", "closed", "failed"].includes(entry.publish.state))
      entry.publishPreview = { expectedHead: candidate };
    updatePrActions(entry);
    return entry;
  }
  const main = goal("G1", "領収書の CSV インポートを改善する", {
    owner: "human",
    reason: { kind: "approvals", count: 5 },
  });
  const active = goal("G2", "月次レポートを整える", {
    owner: "ai",
    reason: { kind: "running", actor: "Executor", taskRef: "G2-1" },
  });
  active.policyOverrides.integration = "agent";
  const idle = goal("G3", "支払い方法ごとの集計を検討する", {
    owner: "idle",
    reason: { kind: "not-planned" },
  });
  const stopped = goal("G4", "旧形式の領収書を変換する", {
    owner: "stopped",
    reason: { kind: "failed", taskRef: "G4-1", code: "verification-failed" },
  });
  const stoppedTask = task(stopped, 1, "旧形式のサンプルを検証する", "failed");
  stoppedTask.verification = true;
  stoppedTask.failure = {
    code: "verification-failed",
    stage: "review",
    next: "検証ログで旧形式の列を確認してください。",
  };
  const reviewStopped = goal("G26", "領収書の再取り込みを改善する", {
    owner: "stopped",
    reason: { kind: "failed", taskRef: "G26-1", code: "review-concern" },
  });
  const reviewStoppedTask = task(
    reviewStopped,
    1,
    "重複する明細を更新する",
    "failed",
  );
  const reviewFindings = {
    masked: false,
    text: [
      "1. 同じ領収書を続けて取り込むと、明細が二重に登録されます。",
      "2. `receiptId` を使って、既存の明細を更新してください。",
      "3. 二度取り込んでも明細が増えないことをテストしてください。",
      "",
      "### 追加で確認すること",
      "",
      "- 日付が空でも既存の明細を見つけられるか。",
      "- 別の領収書の明細を上書きしないか。",
      "- 一部の列が欠けていても、保存済みの値を保てるか。",
      "",
      "既存の CSV のサンプルも使って確認してください。",
    ].join("\n"),
  };
  reviewStoppedTask.failure = {
    code: "review-concern",
    stage: "review",
    reviewFindings,
  };
  const scopeStopped = goal("G29", "検証コマンドを整理する", {
    owner: "stopped",
    reason: { kind: "failed", taskRef: "G29-1", code: "needs-scope" },
  });
  const scopeStoppedTask = task(
    scopeStopped,
    1,
    "CSV の検証を追加する",
    "failed",
  );
  scopeStoppedTask.description = "package.json は変えない。";
  scopeStoppedTask.failure = {
    code: "needs-scope",
    stage: "running",
    scopeRequest: {
      paths: ["package.json", ".github/workflows/ci.yml"],
      reason: {
        text: "検証コマンドを登録して CI から実行したいです。",
        masked: false,
      },
      observedPaths: ["scripts/check-csv.ts"],
      humanReviewPaths: [".github/workflows/ci.yml"],
    },
  };
  const exportable = goal("G5", "領収書のプレビューを印刷に対応させる", {
    owner: "done",
    reason: { kind: "exportable" },
  });
  const processing = goal("G9", "領収書の集計を自動化する", {
    owner: "ai",
    reason: { kind: "running", actor: "Executor", taskRef: "G9-1" },
  });
  const blockedDecomposition = goal("G24", "精算の通知を追加する", {
    owner: "human",
    reason: { kind: "retry-decomposition" },
  });
  blockedDecomposition.decomposition = {
    executionId: null,
    blockedReason: "enqueue-failed",
    status: null,
    retryable: true,
  };
  const pendingDecomposition = {
    executionId: null,
    blockedReason: null,
    status: null,
    retryable: false,
  };
  const failureExamples = [
    [
      "G32",
      "dt を 0.17.0 に上げてモデルと生成コードを合わせる",
      "prompt-too-large",
    ],
    ["G31", "請求書の PDF 出力を足す", "env-missing"],
    ["G27", "月次の集計を速くする", "rate-limited"],
    ["G28", "取引先の一覧を取り込む", "credential-leak"],
  ].map(([ref, title, code]) => {
    const parent = goal(ref!, title!, {
      owner: "stopped",
      reason: { kind: "failed", taskRef: `${ref}-1`, code: code! },
    });
    const entry = task(parent, 1, title!, "failed");
    entry.failure = {
      code: code!,
      stage: "running",
      ...(code === "env-missing" && { next: environmentMissingReason(false) }),
    };
    if (code === "env-missing") entry.timeline = retriedTimeline();
    return { parent, entry };
  });
  const replacementExample = failureExamples[0]!;
  const repeatDescription = (sentence: string, length: number) =>
    sentence.repeat(Math.ceil(length / sentence.length)).slice(0, length);
  replacementExample.entry.description = repeatDescription(
    "dt の更新に合わせて、モデル定義と生成コードの互換性を確認する。",
    5696,
  );
  replacementExample.entry.acceptance = Array.from(
    { length: 12 },
    (_, i) => `モデルと生成コードの互換性を確認する（ケース ${i + 1}）。`,
  );
  const failureTime = new Date(Date.now() - 2 * 60_000).toISOString();
  let draftingReplacement = false;
  const v2Goal = goal("G90", "Task ごとの公開を設定する", {
    owner: "idle",
    reason: { kind: "idle" },
  });
  v2Goal.publish.taskPullRequests = true;
  const plannerExamples = (["idle", "asking", "finished"] as const).map(
    (state, index) => {
      const parent = goal(`G${91 + index}`, "領収書の CSV 出力形式を決める", {
        owner: "human",
        reason: { kind: "approvals", count: 1 },
      });
      const holdEventId = `preview-planner-question-${parent.ref}`;
      const at = minutesAgo(1);
      const criterion = {
        id: "criterion-1",
        text: "既存の表計算テンプレートで領収書の CSV を開ける。",
      };
      const plannerAsk = {
        text: "利用中の表計算テンプレートによって、必要な出力形式が変わります。",
        invocationId: `preview-planner-${parent.ref}`,
        holdEventId,
        noteVersion: 1,
        structured: {
          question: "領収書 CSV の出力形式",
          options: [
            { label: "A", text: "従来の列順を維持する" },
            { label: "B", text: "日付を先頭の列に移す" },
            { label: "C", text: "出力時に列順を選べるようにする" },
          ],
          recommended: {
            label: "A",
            reason: "既存の表計算テンプレートを変更せずに使えます。",
          },
          criterionIds: [criterion.id],
        },
        criteria: [criterion],
      } satisfies GoalDetail["plannerAsk"];
      parent.acceptance = [criterion.text];
      parent.plannerAsk = plannerAsk;
      const row = {
        id: `goal-v2-held:${holdEventId}`,
        kind: "goal-v2-held",
        weight: "action",
        title: "領収書 CSV の出力形式",
        next: "出力形式を選んでください。",
        at,
        state: "open",
        subject: { goalId: parent.id, goalRef: parent.ref, ref: parent.ref },
        askBack: {
          actor: "Planner",
          questionId: holdEventId,
          ...(state === "finished"
            ? {
                state,
                round: 1,
                remaining: 2,
                answer: plannerPreviewExplanation,
              }
            : { state, round: index, remaining: 3 - index }),
        },
      } satisfies PanelInboxItem;
      const problem = {
        kind: row.kind,
        code: "needs-human",
        goalId: parent.id,
        goalRef: parent.ref,
        ref: parent.ref,
        taskId: null,
        taskRef: null,
        title: parent.title,
        detail: "Planner の質問への回答を待っています。",
        at,
        holdInboxId: row.id,
        plannerAsk,
      } satisfies Problem;
      return { parent, row, problem };
    },
  );
  const executorExample = goal("G94", "領収書 CSV の空欄を扱う", {
    owner: "human",
    reason: { kind: "task-held", count: 1 },
  });
  const repairing = goal("G95", "領収書の出力形式をそろえる", {
    owner: "ai",
    reason: { kind: "running", actor: "Planner", taskRef: "G95-1" },
  });
  repairing.publish.taskPullRequests = true;
  const repairingTask = task(
    repairing,
    1,
    "出力形式の計画を立て直す",
    "running",
  );
  repairingTask.workflowStage = "plan";
  repairingTask.workflowHoldReason = "investigator-replan";
  repairingTask.workflowHoldOwner = "ai";
  const goals = [
    main,
    active,
    idle,
    stopped,
    scopeStopped,
    ...failureExamples.map(({ parent }) => parent),
    exportable,
    goal("G6", "レシート一覧の読み込みを速くする", {
      owner: "done",
      reason: { kind: "exported", branch: "lo/goal-00000006" },
    }),
    publishGoal(
      "G7",
      "重複した取引の警告を追加する",
      {
        owner: "done",
        reason: { kind: "merged", prNumber: 1 },
      },
      { state: "merged", checks: "passed", ...pr(1) },
    ),
    goal("G8", "税率の表示を揃える", {
      owner: "done",
      reason: { kind: "completed" },
    }),
    processing,
    v2Goal,
    ...plannerExamples.map(({ parent }) => parent),
    executorExample,
    ...(showScreenExamples ? [repairing] : []),
    publishGoal(
      "G10",
      "レシートを月ごとにまとめる",
      {
        owner: "ai",
        reason: { kind: "publishing" },
      },
      { state: "pushing" },
    ),
    publishGoal(
      "G11",
      "支払い先でレシートを探す",
      {
        owner: "human",
        reason: {
          kind: "pr-open",
          prNumber: 12,
          checks: "passed",
          autoMerge: "off",
        },
      },
      {
        state: "pr-open",
        checks: "passed",
        mergeable: "clean",
        review: "approved",
        checkRuns: ["build", "test", "lint", "typecheck", "format"].map(
          (name) => ({ name, state: "pass" }),
        ),
        additions: 57,
        deletions: 4,
        changedFiles: 3,
        ...pr(12),
      },
    ),
    publishGoal(
      "G12",
      "税率の一覧を更新する",
      {
        owner: "human",
        reason: {
          kind: "pr-open",
          prNumber: 13,
          checks: "failed",
          autoMerge: "off",
        },
      },
      {
        state: "pr-open",
        checks: "failed",
        mergeable: "clean",
        review: "changes-requested",
        checkRuns: [
          { name: "build", state: "pass" },
          { name: "test", state: "fail" },
        ],
        additions: 22,
        deletions: 2,
        changedFiles: 2,
        ...pr(13),
      },
    ),
    publishGoal(
      "G13",
      "会計用の書き出し項目を加える（リモートブランチ削除済み）",
      {
        owner: "stopped",
        reason: { kind: "pr-closed", prNumber: 14 },
      },
      { state: "closed", ...pr(14) },
    ),
    publishGoal(
      "G14",
      "レシートにメモを追加する",
      {
        owner: "stopped",
        reason: { kind: "publish-failed", code: "auto-merge-disarm-failed" },
      },
      {
        state: "failed",
        checks: "pending",
        failure: "auto-merge-disarm-failed",
        autoMerge: "squash",
        autoMergeEnabled: "squash",
        ...pr(15),
      },
    ),
    publishGoal(
      "G15",
      "精算レポートの集計を見直す",
      { owner: "stopped", reason: { kind: "merged", prNumber: 16 } },
      { state: "merged-stale", checks: "passed", ...pr(16) },
    ),
    publishGoal(
      "G16",
      "領収書の添付を整理する",
      {
        owner: "human",
        reason: {
          kind: "pr-open",
          prNumber: 17,
          checks: "pending",
          autoMerge: "off",
        },
      },
      {
        state: "pr-open",
        checks: "pending",
        mergeable: "clean",
        review: "none",
        checkRuns: ["build", "lint", "format", "test", "typecheck"].map(
          (name, i) => ({ name, state: i < 3 ? "pass" : "pending" }),
        ),
        additions: 18,
        deletions: 9,
        changedFiles: 2,
        autoMergeUnavailable: true,
        ...pr(17),
      },
    ),
    publishGoal(
      "G17",
      "取引の並び順を調整する",
      {
        owner: "human",
        reason: {
          kind: "pr-open",
          prNumber: 18,
          checks: "passed",
          autoMerge: "off",
        },
      },
      { state: "pr-open", checks: "passed", mergeable: "conflict", ...pr(18) },
    ),
    publishGoal(
      "G18",
      "精算の締め日を設定できるようにする",
      {
        owner: "ai",
        reason: {
          kind: "pr-open",
          prNumber: 19,
          checks: "pending",
          autoMerge: "squash",
        },
      },
      {
        state: "pr-open",
        checks: "pending",
        mergeable: "clean",
        autoMerge: "squash",
        autoMergeEnabled: "squash",
        checkRuns: [{ name: "test", state: "pending" }],
        ...pr(19),
      },
    ),
    publishGoal(
      "G19",
      "利用明細の見出しを整える",
      {
        owner: "stopped",
        reason: { kind: "publish-failed", code: "publish-invalid-title" },
      },
      { state: "failed", failure: "publish-invalid-title" },
    ),
    publishGoal(
      "G20",
      "領収書の検索インデックスを更新する",
      {
        owner: "stopped",
        reason: {
          kind: "pr-open",
          prNumber: 20,
          checks: "pending",
          autoMerge: "off",
        },
      },
      { state: "pr-open", checks: "pending", ...pr(20) },
    ),
    goal("G21", "経費の出力結果を確認する", {
      owner: "idle",
      reason: { kind: "idle" },
    }),
    goal("G22", "支払いの取り込み設定を整理する", {
      owner: "stopped",
      reason: { kind: "cancelled" },
    }),
    goal("G23", "旧形式の書き出しを更新する", {
      owner: "stopped",
      reason: { kind: "cancelled" },
    }),
    blockedDecomposition,
  ];
  const idleWithTask = goals.find(({ ref }) => ref === "G21")!;
  const cancelledWithTask = goals.find(({ ref }) => ref === "G23")!;
  goals.find(({ ref }) => ref === "G20")!.prActions = {};
  const disarmFailed = goals.find(({ ref }) => ref === "G14")!;
  const hostCheckGoal = goal("G25", "ローカルの実行環境を確認する", {
    owner: "human",
    reason: { kind: "approvals", count: 2 },
  });
  goals.push(hostCheckGoal, reviewStopped);
  if (showScreenExamples) {
    idleWithTask.turn = {
      owner: "idle",
      reason: { kind: "waiting-for-goals", goalRefs: [hostCheckGoal.ref] },
    };
    idleWithTask.dependencies = [
      {
        id: hostCheckGoal.id,
        ref: hostCheckGoal.ref,
        title: hostCheckGoal.title,
        status: "active",
        released: false,
      },
    ];
  }
  disarmFailed.status = "cancelled";
  updatePrActions(disarmFailed);
  main.baseUpdatePreview = { from: baseCommit, to: nextBase };
  main.description =
    "CSV の列名が変わっても、領収書を取り込めるようにする。日付が空欄の場合は `null` として保存する。\n\n## 確認すること\n- 旧形式の CSV を読み込む\n- 既存の領収書データを保つ";
  main.acceptance = [
    "列の並びを変えても読み込める。",
    "空の日付を `null` として保存する。",
  ];
  main.policyOverrides["task-registration"] = "human";
  exportable.policyOverrides.integration = "human";
  const earlierFailure = task(
    exportable,
    2,
    "旧形式の余白を確認する",
    "failed",
  );
  const failed = task(main, 5, "旧 CSV の日付表記を変換する", "failed");
  const rejectedPaths = [{ path: "src/shared/dates.ts", symlink: false }];
  failed.failure = { code: "path-violation", stage: "running", rejectedPaths };
  earlierFailure.failure = { code: "verification-failed", stage: "review" };
  earlierFailure.retries = MAX_TASK_RETRIES;
  earlierFailure.canRetry = false;
  earlierFailure.verification = true;
  earlierFailure.attempt = { current: 2, max: 3 };
  failed.events.unshift({ kind: "task.status", at: minutesAgo(1) });
  main.timeline = [
    {
      kind: "approved",
      at: minutesAgo(43),
      ref: main.ref,
      proposalKind: "goal",
    },
    {
      kind: "rejected",
      at: minutesAgo(16),
      ref: "G1-4",
      proposalKind: "integration",
    },
    { kind: "integrated", at: minutesAgo(20), ref: "G1-1", proposalKind: null },
  ];
  exportable.timeline = [
    { kind: "exported", at: minutesAgo(12), ref: null, proposalKind: null },
    { kind: "integrated", at: minutesAgo(30), ref: "G5-1", proposalKind: null },
  ];
  const verifying = task(main, 7, "文字コードを検証する", "review");
  verifying.verification = true;
  verifying.slow = {
    reason: "longer-than-usual",
    elapsedMs: 38 * 60_000,
    typicalMs: 10 * 60_000,
  };
  verifying.elapsedMs = verifying.slow.elapsedMs;
  const waiting = task(main, 6, "エラーの表示を更新する", "registered");
  waiting.waitingFor = [failed.ref];
  const reviewTask = task(
    main,
    4,
    "インポートの列名を照合する",
    "awaiting-integration",
  );
  reviewTask.workflow = {
    taskId: reviewTask.id,
    goalId: reviewTask.goalId,
    stage: "human-review",
    holdReason: null,
    branch: "lo/task-g1-4",
    baseMainCommit: baseCommit,
    candidateCommit: candidate,
    candidateDigest: null,
    patchId: null,
    journalAttempt: 0,
    prNumber: 19,
    roundTrips: 0,
    collisions: 0,
    workSessionId: null,
    checkDigest: null,
    revision: 0,
    updatedAt: minutesAgo(2),
    wait: {
      waitingFor: "human-review",
      since: minutesAgo(2),
      lastProgressAt: minutesAgo(2),
      nextAutomatic: null,
      prNumber: 19,
      prUrl: "https://github.com/example/workplace/pull/19",
    },
    reviewTier: {
      tier: "human",
      reasons: ["human-review-paths", "protected-paths"],
      paths: ["AGENTS.md", "src/config.ts"],
    },
    merge: {
      authorized: false,
      defaultMethod: "squash",
      reviewDigest: "a".repeat(64),
      humanReviewPaths: ["src/config.ts"],
      protectedPaths: ["AGENTS.md"],
    },
  };
  const mergedUnboundTask = task(
    main,
    8,
    "書き出しの見出しを更新する",
    "awaiting-integration",
  );
  mergedUnboundTask.workflow = {
    ...reviewTask.workflow,
    taskId: mergedUnboundTask.id,
    stage: "merge-queue",
    holdReason: "merged-unbound",
    branch: "lo/task-g1-8",
    prNumber: 20,
    mergedObservation: {
      number: 20,
      head: candidate,
      mergeCommit: "b".repeat(40),
      mergeBase: baseCommit,
      main: "b".repeat(40),
      detail: "approval-not-bound",
    },
  };
  delete mergedUnboundTask.workflow.wait;
  delete mergedUnboundTask.workflow.merge;
  const executorQuestionTask = task(
    executorExample,
    1,
    "金額が空欄の行を取り込む",
    "running",
  );
  executorQuestionTask.workflow = {
    taskId: executorQuestionTask.id,
    goalId: executorExample.id,
    stage: "implement",
    holdReason: "executor-question",
    branch: "lo/task-g94-1",
    baseMainCommit: baseCommit,
    candidateCommit: null,
    candidateDigest: null,
    patchId: null,
    journalAttempt: 0,
    prNumber: null,
    roundTrips: 0,
    collisions: 0,
    workSessionId: null,
    checkDigest: null,
    revision: 1,
    updatedAt: minutesAgo(1),
    question: {
      id: "preview-executor-question",
      card: {
        type: "executor-pick",
        question: "金額が空欄の行の扱い",
        options: [
          { label: "行を読み飛ばす", outcome: "入力を続ける" },
          { label: "エラーとして報告", outcome: "入力を止める" },
        ],
        points: [],
      },
      text: "金額が空欄の行をどう扱いますか？\nA. 空欄の行を読み飛ばす\nB. 空欄の行をエラーとして報告する",
      evidence:
        "既存の CSV の一部では、集計対象外の行は金額が空欄になっています。",
      escalation: null,
      reason: "planner-escalated",
      response: null,
      writer: null,
      pending: true,
      canAnswer: true,
    },
  };
  const executorQuestionRow = {
    id: `task-v2-held:${executorQuestionTask.id}:${executorQuestionTask.workflow.revision}`,
    kind: "task-v2-held",
    weight: "action",
    title: "金額が空欄の行の扱い",
    next: "空欄の扱いを選んでください。",
    at: executorQuestionTask.workflow.updatedAt,
    state: "open",
    subject: {
      goalId: executorExample.id,
      goalRef: executorExample.ref,
      taskId: executorQuestionTask.id,
      taskRef: executorQuestionTask.ref,
      ref: executorQuestionTask.ref,
    },
    askBack: {
      actor: "Executor",
      questionId: "preview-executor-question",
      state: "idle",
      round: 0,
      remaining: 3,
    },
  } satisfies PanelInboxItem;
  const tasks = [
    executorQuestionTask,
    stoppedTask,
    scopeStoppedTask,
    reviewStoppedTask,
    ...failureExamples.map(({ entry }) => entry),
    task(main, 1, "サンプル CSV を追加する", "done"),
    task(main, 2, "空欄の扱いを確認する", "running"),
    task(main, 3, "列の並び順を検証する", "review"),
    reviewTask,
    mergedUnboundTask,
    failed,
    waiting,
    verifying,
    task(active, 1, "月次の合計金額を計算する", "running"),
    task(active, 2, "金額セルの書式をそろえる", "awaiting-integration"),
    ...goals
      .filter(
        ({ turn, publish }) =>
          turn.owner === "done" || publish.state !== "pending",
      )
      .map((entry) => task(entry, 1, entry.title, "done")),
    task(processing, 1, "日別の合計金額を集計する", "running"),
    earlierFailure,
    task(exportable, 3, "印刷幅の指定を見直す", "cancelled"),
    task(idleWithTask, 1, "書き出しファイルを確認する", "awaiting-host-check"),
    ...(showScreenExamples
      ? [
          repairingTask,
          task(repairing, 2, "旧書式の案を取り下げる", "cancelled"),
        ]
      : []),
    task(cancelledWithTask, 1, "旧形式の出力を検証する", "failed"),
  ];
  const hostCheckName = "runtime";
  const startedAt = minutesAgo(2);
  const passedCheck = {
    name: hostCheckName,
    exitStatus: 0,
    durationMs: 3_200,
    timedOut: false,
    stdoutDigest: "7".repeat(64),
    stderrDigest: "8".repeat(64),
    tail: "",
    tampered: false,
  };
  const protectedGate = task(
    hostCheckGoal,
    1,
    "実行環境の設定を検査する",
    "awaiting-host-check",
  );
  const combinedGate = task(
    hostCheckGoal,
    2,
    "VM の起動を検査する",
    "awaiting-host-check",
  );
  const runningCheck = task(
    hostCheckGoal,
    3,
    "VM の停止を検査する",
    "awaiting-host-check",
  );
  const passedTask = task(
    hostCheckGoal,
    4,
    "実行ログを検査する",
    "awaiting-integration",
  );
  const failedTask = task(hostCheckGoal, 5, "異常終了を検査する", "failed");
  runningCheck.runningHostCheck = { name: hostCheckName, startedAt };
  passedTask.hostChecks = [passedCheck];
  failedTask.hostChecks = [
    {
      ...passedCheck,
      exitStatus: 1,
      tail: "runtime fixture failed\\u202e\n［伏せ字］",
    },
  ];
  const blockedTasks = (["interrupted", "tampered"] as const).map(
    (status, index) => {
      const entry = task(
        hostCheckGoal,
        6 + index,
        status === "interrupted"
          ? "中断した検査から復旧する"
          : "改変を検出した検査から復旧する",
        "failed",
      );
      entry.hostCheckJob = {
        status,
        name: hostCheckName,
        proposalId: `host-check-${status}`,
        taskId: entry.id,
        msbHome: "/private/tmp/preview-msb",
      };
      return entry;
    },
  );
  tasks.push(
    protectedGate,
    combinedGate,
    runningCheck,
    passedTask,
    failedTask,
    ...blockedTasks,
  );
  const recentGoalEvents: RecentGoalEvents["entries"] = [];
  function recentMilestone(
    entry: GoalDetail,
    event: GoalTimelineEntry,
    recentText = event.text,
  ) {
    entry.record.entries.unshift(event);
    const { at, tone, taskRef } = event;
    recentGoalEvents.push({
      at,
      tone,
      text: recentText,
      goalRef: entry.ref,
      ...(taskRef && { taskRef }),
    });
  }
  const merged = find(goals, "G7");
  merged.createdAt = minutesAgo(2 * 24 * 60);
  merged.record.entries[0]!.at = merged.createdAt;
  recentMilestone(
    merged,
    {
      at: minutesAgo(24 * 60 + 1),
      tone: "success",
      text: "PR #1 がマージされた",
    },
    "G7 で PR #1 がマージされた",
  );
  recentMilestone(
    merged,
    {
      at: minutesAgo(24 * 60),
      tone: "success",
      text: "Goal が完了した",
    },
    "G7 が完了した",
  );
  main.record.entries.unshift({
    at: minutesAgo(39),
    tone: "neutral",
    text: "計画を立てた（Task 7 件）",
  });
  recentMilestone(main, {
    at: minutesAgo(20),
    tone: "success",
    text: "G1-1 が完了した",
    taskRef: "G1-1",
  });
  const exportTask = tasks.find(
    ({ goalId, status }) => goalId === exportable.id && status === "succeeded",
  )!;
  recentMilestone(exportable, {
    at: minutesAgo(12),
    tone: "success",
    text: `${exportTask.ref} が完了した`,
    taskRef: exportTask.ref,
  });
  recentMilestone(
    find(goals, "G11"),
    {
      at: minutesAgo(8),
      tone: "neutral",
      text: "PR #12 を作った",
    },
    "G11 で PR #12 を作った",
  );
  recentMilestone(hostCheckGoal, {
    at: minutesAgo(6),
    tone: "success",
    text: `${passedTask.ref} が完了した`,
    taskRef: passedTask.ref,
  });
  blockedDecomposition.record.entries.unshift({
    at: minutesAgo(5),
    tone: "failed",
    text: "計画を立てられなかった",
  });
  recentMilestone(reviewStopped, {
    at: minutesAgo(3),
    tone: "failed",
    text: `${reviewStoppedTask.ref} が失敗した`,
    taskRef: reviewStoppedTask.ref,
    note: "レビューで変更を求められた",
  });
  recentMilestone(hostCheckGoal, {
    at: minutesAgo(2),
    tone: "waiting",
    text: `${protectedGate.ref} がホスト検査の承認待ちになった`,
    taskRef: protectedGate.ref,
  });
  recentMilestone(main, {
    at: minutesAgo(1),
    tone: "failed",
    text: `${failed.ref} が失敗した`,
    taskRef: failed.ref,
    note: "許可された範囲の外にあるファイルを変更した",
  });
  main.record.entries.splice(1, 0, {
    at: minutesAgo(4),
    tone: "concierge",
    text: `Concierge が ${failed.ref} をやり直した`,
    taskRef: failed.ref,
    reason: "旧形式の日付の扱いを確認するため、同じ範囲でやり直します。",
  });
  // A longer Goal record whose oldest milestones fell off the cap.
  main.record.entries.push(
    {
      at: minutesAgo(5),
      tone: "waiting",
      text: "G1-3 が統合の承認待ちになった",
      taskRef: "G1-3",
    },
    {
      at: minutesAgo(9),
      tone: "failed",
      text: `${failed.ref} が失敗した`,
      taskRef: failed.ref,
      note: "検証が通らなかった",
    },
    {
      at: minutesAgo(16),
      tone: "neutral",
      text: `${failed.ref} を始めた`,
      taskRef: failed.ref,
    },
    {
      at: minutesAgo(19),
      tone: "success",
      text: "G1-1 を統合した",
      taskRef: "G1-1",
    },
    {
      at: minutesAgo(36),
      tone: "neutral",
      text: "G1-1 を始めた",
      taskRef: "G1-1",
    },
    { at: minutesAgo(41), tone: "neutral", text: "Goal を承認した" },
  );
  main.record.entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  main.record.earlierEventsOmitted = true;
  const problem: Problem = {
    canWithdraw: false,
    canSupersede: false,
    kind: "path-violation",
    code: "path-violation",
    canRetry: true,
    expectedRetries: failed.retries,
    ref: failed.ref,
    taskRef: failed.ref,
    goalRef: failed.goalRef,
    taskId: failed.id,
    goalId: failed.goalId,
    title: failed.title,
    detail: "許可された範囲の外にあるファイルを変更しました。やり直せます。",
    rejectedPaths,
    at: minutesAgo(1),
  };
  const exportProblem = {
    canWithdraw: false,
    canSupersede: false,
    kind: "task-failed",
    code: "verification-failed",
    canRetry: false,
    expectedRetries: earlierFailure.retries,
    ref: earlierFailure.ref,
    taskRef: earlierFailure.ref,
    goalRef: earlierFailure.goalRef,
    taskId: earlierFailure.id,
    goalId: earlierFailure.goalId,
    title: earlierFailure.title,
    detail: "旧形式の確認に失敗しました。",
    at: minutesAgo(8),
  } satisfies Problem;
  const reviewProblem = {
    canWithdraw: false,
    canSupersede: false,
    kind: "task-failed",
    code: "review-concern",
    canRetry: true,
    expectedRetries: reviewStoppedTask.retries,
    ref: reviewStoppedTask.ref,
    taskRef: reviewStoppedTask.ref,
    goalRef: reviewStoppedTask.goalRef,
    taskId: reviewStoppedTask.id,
    goalId: reviewStoppedTask.goalId,
    title: reviewStoppedTask.title,
    detail: "レビューで変更を求められました。やり直せます。",
    at: minutesAgo(2),
  } satisfies Problem;
  const hostCheckExamples = [protectedGate, combinedGate].map(
    (entry, index) => ({
      title: entry.title,
      proposal: {
        id: `proposal-host-check-${index + 1}`,
        kind: "host-check",
        ref: entry.ref,
        goalRef: hostCheckGoal.ref,
        taskRef: entry.ref,
        title: entry.title,
        digest: contentDigest({ task: entry.id }),
        status: "pending",
        gate: "host-check",
        effectivePolicy: "human",
        policySource: "invariant",
        invariant: "host-check",
        loosening: [],
        origin: { kind: "host" },
        diff: {
          branch: hostCheckGoal.branch,
          base: baseCommit,
          candidate,
          digest: "b".repeat(64),
        },
        diffStat:
          " " +
          importPath +
          " | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n",
        patch: `diff --git a/${importPath} b/${importPath}\n--- a/${importPath}\n+++ b/${importPath}\n@@ -1 +1 @@\n-export const trim = false;\n+export const trim = true;\n`,
        patchTruncated: false,
        diffStatTruncated: false,
        protectedPaths: [importPath],
        protectedPathsOmitted: 0,
        humanReviewPaths: index === 0 ? [importPath] : [],
        humanReviewPathsOmitted: 0,
        approvalDigest: contentDigest({ check: entry.id }),
        exposure: hostCheckExposure,
        checks: [
          {
            name: hostCheckName,
            declarationDigest: "c".repeat(64),
            matchedPaths: [importPath],
            matchedPathsOmitted: 0,
            argv: ["/opt/homebrew/bin/bun", "run", "test:runtime"],
            envNames: ["MSB_HOME", "RUNNER_KEY"],
            keychainServices: ["papertrail-runner-key"],
            vmCount: 1,
          },
        ],
      } satisfies HostCheckProposal,
    }),
  );
  const examples = [...proposalFixtures(main, active), ...hostCheckExamples];
  const proposals: Proposal[] = examples.map(({ proposal }) => proposal);
  function previewProposalFile(id: string, path: string) {
    const proposal = proposals.find((entry) => entry.id === id);
    if (
      (proposal?.kind !== "integration" && proposal?.kind !== "host-check") ||
      path !== importPath
    )
      throw new PreviewError("not-found");
    const before =
      proposal.kind === "host-check"
        ? ["export const trim = false;"]
        : [
            "export function readRow(cells: string[]) {",
            "  const [date, amount, description] = cells;",
            "  return { date, amount, description };",
            "}",
          ];
    const after =
      proposal.kind === "host-check"
        ? ["export const trim = true;"]
        : [
            "export function readRow(",
            "  headings: string[],",
            "  cells: string[],",
            ") {",
            "  const keys = headings.map((heading) => heading.trim());",
            "  const row = Object.fromEntries(",
            '    keys.map((key, index) => [key, cells[index]?.trim() ?? ""]),',
            "  );",
            "  return {",
            '    date: row.date ?? "",',
            '    amount: row.amount ?? "",',
            '    description: row.description ?? "",',
            "  };",
            "}",
          ];
    const content = after.join("\n") + "\n";
    const range = (length: number) => (length === 1 ? "1" : `1,${length}`);
    const patch = [
      `@@ -${range(before.length)} +${range(after.length)} @@`,
      ...before.map((line) => "-" + line),
      ...after.map((line) => "+" + line),
      "",
    ].join("\n");
    const section =
      `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n` + patch;
    const pin =
      proposal.kind === "host-check"
        ? proposal.diff
        : {
            base: baseCommit,
            candidate,
            digest: createHash("sha256").update(section).digest("hex"),
          };
    return {
      binding: {
        id,
        digest: proposal.digest,
        diffDigest: pin.digest,
        base: pin.base,
        candidate: pin.candidate,
      },
      file: {
        path,
        status: "modified" as const,
        oldMode: "100644",
        newMode: "100644",
        binary: false,
        symlink: false,
      },
      kind: proposal.kind,
      humanReview: proposal.kind === "host-check",
      added: after.length,
      removed: before.length,
      content,
      patch,
      patchBytes: new TextEncoder().encode(section).length,
    };
  }

  const rows: PanelInboxItem[] = examples.map(({ proposal, title }, index) => {
    const parent = goals.find(({ ref }) => ref === proposal.goalRef);
    const subjectTask = tasks.find(({ ref }) => ref === proposal.taskRef);
    const takeover = proposal.effectivePolicy === "agent";
    return {
      id: `inbox-${proposal.id}`,
      kind: proposal.gate,
      weight: "action",
      title,
      modelText: title,
      at: minutesAgo(index + 1),
      next: `agent-bootstrap show ${proposal.id}`,
      subject: {
        proposalId: proposal.id,
        ...(parent && {
          goalId: parent.id,
          goalRef: parent.ref,
          ref: parent.ref,
        }),
        ...(subjectTask && {
          taskId: subjectTask.id,
          taskRef: subjectTask.ref,
          ref: subjectTask.ref,
        }),
      },
      state: "open",
      answer: {
        id: proposal.id,
        kind: proposal.kind,
        digest: proposal.digest,
        title,
        agentGates: proposal.loosening,
        approve:
          !takeover &&
          proposal.kind !== "host-check" &&
          proposal.id !== "proposal-review-concern",
        reject: !takeover,
        ...(proposal.kind === "host-check" && {
          approveReason: "host-check-detail-required" as const,
        }),
        ...(takeover && { takeover: true }),
      },
      ...(showScreenExamples &&
        proposal.kind === "host-check" &&
        index === examples.length - 1 && {
          hostCheckApprovalCount: 3,
        }),
    };
  });
  rows.push(
    ...(showScreenExamples ? decisionCardFixtures(minutesAgo(3)) : []),
    ...plannerExamples.map(({ row }) => row),
    executorQuestionRow,
    {
      id: "inbox-path-violation",
      kind: "task-failed",
      weight: "action",
      state: "open",
      subject: {
        goalId: main.id,
        goalRef: main.ref,
        taskId: failed.id,
        taskRef: failed.ref,
        ref: failed.ref,
      },
      title: "対象パスが許可範囲外です。",
      modelText: failed.title,
      at: minutesAgo(1),
      next: `agent-bootstrap retry-task ${failed.ref}`,
    },
    ...failureExamples.map(({ entry }): PanelInboxItem => ({
      id: `failure:${entry.id}`,
      kind: "task-failed",
      weight: "action",
      state: "open",
      subject: {
        goalId: entry.goalId,
        goalRef: entry.goalRef,
        taskId: entry.id,
        taskRef: entry.ref,
        ref: entry.ref,
      },
      title: failureGuide(entry.failure?.code).label,
      modelText: entry.title,
      at: failureTime,
      next: `agent-bootstrap show ${entry.ref}`,
    })),
    ...tasks
      .filter(({ ref }) => ["G1-1", "G1-2", "G5-1"].includes(ref))
      .map((entry): PanelInboxItem => ({
        id: `activity-${entry.id}`,
        kind: entry.stage === "done" ? "task-succeeded" : "task-running",
        weight: "info",
        state: "open",
        subject: {
          goalId: entry.goalId,
          goalRef: entry.goalRef,
          taskId: entry.id,
          taskRef: entry.ref,
          ref: entry.ref,
        },
        title: entry.title,
        modelText: entry.title,
        at: minutesAgo(4),
        next: `agent-bootstrap show ${entry.ref}`,
      })),
  );

  const sampledTask = tasks.find(({ ref }) => ref === "G5-1")!;
  rows.push({
    id: "task-v2-auto-merge-sample:preview",
    kind: "task-v2-auto-merge-sample",
    weight: "info",
    state: "open",
    at: minutesAgo(24 * 60),
    subject: {
      goalId: sampledTask.goalId,
      goalRef: sampledTask.goalRef,
      taskId: sampledTask.id,
      taskRef: sampledTask.ref,
    },
    title: `Task ${sampledTask.ref} の自動マージ抜き取り確認 (PR #16)`,
    next: "PR を開いて変更を確認できます。",
    ...pr(16),
  });

  let ruleCandidates: Methods["decision.humanHistory"]["result"]["candidates"] =
    [
      {
        id: contentDigest({
          type: "scope-add",
          answer: { kind: "N", destination: "分ける" },
        }),
        type: "scope-add",
        answer: { kind: "N", destination: "分ける" },
        count: 3,
      },
      {
        id: contentDigest({
          type: "spec-choice",
          answer: { kind: "choice", label: "A" },
        }),
        type: "spec-choice",
        answer: { kind: "choice", label: "A" },
        count: 3,
      },
    ];
  let adoptedRules: Methods["decision.adoptedRules"]["result"] = [
    {
      id: contentDigest({
        type: "executor-pick",
        answer: { kind: "choice", label: "B" },
      }),
      type: "executor-pick",
      answer: { kind: "choice", label: "B" },
      count: 3,
      adoptedAt: minutesAgo(2 * 24 * 60),
    },
  ];
  const removedRules = new Set<string>();

  const rules = [
    {
      id: "small-tests",
      name: "小さなテストの登録",
      gate: "task-registration",
      action: "agent",
      enabled: true,
      order: 0,
      hitsLast7Days: 4,
      conditions: {
        pathsWithin: ["test/**"],
        maxTokens: 8000,
        categories: ["test"],
      },
    },
    {
      id: "protected-import",
      name: "CSV の変更は人が確認する",
      gate: "integration",
      action: "human",
      enabled: true,
      order: 1,
      hitsLast7Days: 2,
      conditions: { pathsWithin: [path] },
    },
  ] satisfies PolicySettings["rules"];
  const policy: PolicySettings = {
    scopeGrowth: "on",
    bindsScopeGrowth: true,
    defaults: {
      "goal-registration": "human",
      "task-registration": "human",
      integration: "human",
    },
    explicitDefaults: ["task-registration", "integration"],
    rulesRevision: contentDigest(rules),
    rules,
    invariants: POLICY_INVARIANTS,
  };
  const goalScopeGrowth = new Map<string, "on" | "off">();
  const goalScopeBindings = new Map<string, boolean>();
  const history: AgentDecision[] = [
    {
      id: "decision-example-test",
      proposalId: "resolved-example-test",
      gate: "task-registration",
      result: "approve",
      at: minutesAgo(20),
      goalId: active.id,
      taskId: null,
      ref: active.ref,
      goalRef: active.ref,
      taskRef: null,
      setting: {
        policy: "agent",
        source: "rule",
        ruleId: "small-tests",
        ruleName: "小さなテストの登録",
      },
      reasons: ["テストの変更が許可された範囲と予算に収まっています。"],
    },
    {
      id: "decision-example-report",
      proposalId: "resolved-example-report",
      gate: "integration",
      result: "reject",
      at: minutesAgo(30),
      goalId: active.id,
      taskId: tasks.find(({ ref }) => ref === "G2-1")!.id,
      ref: "G2-1",
      goalRef: active.ref,
      taskRef: "G2-1",
      setting: { policy: "agent", source: "operator-goal" },
      reasons: ["差分に不要な表示文言の変更が含まれています。"],
    },
  ];

  const activeTurn = active.turn;

  function nextAction(entry: GoalDetail): GoalSummary["nextAction"] {
    if (entry.status === "cancelled") return;
    const { reason, owner } = entry.turn;
    switch (reason.kind) {
      case "approvals":
      case "not-planned":
      case "empty-decomposition":
      case "decomposing":
      case "retry-decomposition":
        return reason;
      case "pr-open":
        if (owner !== "ai")
          return { kind: owner === "human" ? "pr-review" : "waiting-for-pr" };
        return;
      case "pr-closed":
      case "publish-failed":
        return {
          ...reason,
          republish: Boolean(entry.publishPreview),
          discard:
            entry.status === "active" &&
            entry.prState === "closed" &&
            entry.headAvailable,
        };
      case "merged":
        if (entry.status === "active")
          return { kind: "merged", completion: entry.mergeCompletion ?? null };
        return;
      case "failed": {
        const task = tasks.find(({ ref }) => ref === reason.taskRef);
        const next = task?.failure?.next;
        return {
          ...reason,
          ...(next && { next }),
          task: task
            ? {
                id: task.id,
                title: task.title,
                status: task.status,
                retry: task.retries < MAX_TASK_RETRIES ? task.retries : null,
                ...taskChangeFlags(task.status, entry),
                ...(task.status === "failed" &&
                  task.supersedeDraft &&
                  taskChangeFlags(task.status, entry).canSupersede && {
                    supersedeDraft: true as const,
                  }),
                ...(reason.code === "rate-limited" && {
                  failedAt: failureTime,
                }),
                ...retryOffer(task, entry),
              }
            : null,
        };
      }
      case "idle": {
        const unfinished = entry.tasks
          .filter(
            ({ status }) => status !== "succeeded" && status !== "cancelled",
          )
          .map(({ id, ref }) => ({ id, ref }));
        return unfinished.length
          ? { kind: "idle", tasks: unfinished }
          : { kind: "waiting-for-work" };
      }
    }
  }

  function listGoals() {
    const decisions = pendingDecisions(rows);
    return goals.map((entry) => {
      entry.tasks = tasks
        .filter(({ goalId }) => goalId === entry.id)
        .map(summary);
      const slowTasks = entry.tasks.filter(
        (task) => task.status === "running" && task.slow,
      );
      const first = slowTasks[0];
      entry.slowCount = slowTasks.length;
      entry.slow = first?.slow
        ? {
            ...first.slow,
            executionId: `activity-${first.id}`,
            taskId: first.id,
            taskRef: first.ref,
          }
        : null;
      const block = blockedTasks.find(
        (task) => task.goalId === entry.id && task.hostCheckJob,
      );
      if (block?.hostCheckJob)
        entry.hostCheckBlock = {
          taskId: block.id,
          taskRef: block.ref,
          status: block.hostCheckJob.status,
        };
      else delete entry.hostCheckBlock;
      entry.progress = progress(entry.tasks);
      if (
        entry.status === "active" &&
        entry.publish.state === "pending" &&
        goalTasksComplete(entry.progress) &&
        entry.head
      )
        entry.publishPreview = { expectedHead: entry.head };
      entry.estimate = estimate(
        entry.status === "active" && entry.progress.total
          ? (entry.progress.total -
              entry.progress.done -
              (entry.progress.retired ?? 0)) *
              180_000
          : null,
      );
      const count = decisions.filter(
        (row) =>
          row.subject.goalId === entry.id &&
          "answer" in row &&
          (row.answer.approve || row.answer.reject),
      ).length;
      if (count && !entry.decomposition?.retryable) {
        entry.turn = { owner: "human", reason: { kind: "approvals", count } };
      } else if (entry === active && entry.status === "active") {
        entry.turn = activeTurn;
      } else if (entry === main && entry.status === "active") {
        entry.turn =
          failed.status === "failed"
            ? {
                owner: "stopped",
                reason: {
                  kind: "failed",
                  taskRef: failed.ref,
                  code: "path-violation",
                },
              }
            : { owner: "ai", reason: { kind: "queued" } };
      } else if (entry === stopped && stoppedTask.status === "registered") {
        entry.turn = { owner: "ai", reason: { kind: "queued" } };
      } else if (
        entry === reviewStopped &&
        reviewStoppedTask.status === "registered"
      ) {
        entry.turn = { owner: "ai", reason: { kind: "queued" } };
      } else if (
        entry === scopeStopped &&
        (scopeStoppedTask.status === "registered" ||
          scopeStoppedTask.retired?.kind === "superseded")
      ) {
        entry.turn = { owner: "ai", reason: { kind: "queued" } };
      }
      const example = failureExamples.find(({ parent }) => parent === entry);
      if (
        example &&
        entry.status === "active" &&
        example.entry.status !== "failed"
      ) {
        const running = entry.tasks.find(({ status }) => status === "running");
        entry.turn = running
          ? {
              owner: "ai",
              reason: {
                kind: "running",
                actor: "Executor",
                taskRef: running.ref,
              },
            }
          : { owner: "ai", reason: { kind: "queued" } };
      }
      const check = decisions.find(
        (row) =>
          row.subject.goalId === entry.id &&
          "answer" in row &&
          row.answer.kind === "host-check",
      );
      const action =
        entry.status !== "cancelled" && check && "answer" in check
          ? {
              kind: "host-check" as const,
              proposal: { id: check.answer.id, digest: check.answer.digest },
            }
          : nextAction(entry);
      if (action) entry.nextAction = action;
      else delete entry.nextAction;
      const last = entry.tasks.at(-1);
      if (entry.status === "cancelled" && last)
        entry.lastTask = { ref: last.ref, status: last.status };
      else delete entry.lastTask;
      return entry;
    });
  }

  function find<T extends { id: string; ref?: string | null }>(
    entries: T[],
    id: string,
  ) {
    const entry = entries.find((row) => row.id === id || row.ref === id);
    if (!entry) throw new PreviewError("not-found");
    return entry;
  }

  const seenPullRequests = new Set<string>();

  function pullRequestRowId(entry: GoalDetail) {
    return `pr-merge:${entry.id}:${entry.publish.prNumber}`;
  }

  function pullRequestRows(): PanelInboxItem[] {
    return goals.flatMap((entry): PanelInboxItem[] => {
      if (entry.status !== "active" || entry.prState !== "open") return [];
      if (!entry.publish.failure && !Object.keys(entry.prActions ?? {}).length)
        return [];
      const id = pullRequestRowId(entry);
      return [
        {
          id,
          kind: entry.publish.autoMergeEnabled ? "pr-auto-merge" : "pr-merge",
          weight: "action",
          state: seenPullRequests.has(id) ? "seen" : "open",
          subject: { goalId: entry.id, ref: entry.ref, goalRef: entry.ref },
          title: entry.title,
          next: `merge-goal ${entry.ref}`,
          at: entry.publish.lastCheckedAt ?? null,
          pullRequest: {
            publish: entry.publish,
            actions: entry.prActions ?? {},
          },
        },
      ];
    });
  }

  function finishPullRequest(
    id: string,
    method: MergeMethod | "close",
    confirm: string,
  ) {
    const entry = find(goals, id);
    const { prNumber } = entry.publish;
    if (entry.prState !== "open" || !prNumber || entry.status !== "active")
      throw new PreviewError("invalid-transition");
    const expected =
      method === "close"
        ? entry.prActions?.close
        : entry.prActions?.merge?.[method];
    if (confirm !== expected) throw new PreviewError("stale-confirmation");
    const closed = method === "close";
    entry.prState = closed ? "closed" : "merged";
    entry.publish.state = entry.prState;
    delete entry.publish.autoMergeEnabled;
    delete entry.publish.autoMergeUnavailable;
    if (!closed) entry.status = "done";
    else if (entry.head) entry.publishPreview = { expectedHead: entry.head };
    entry.turn = closed
      ? { owner: "stopped", reason: { kind: "pr-closed", prNumber } }
      : { owner: "done", reason: { kind: "merged", prNumber } };
    updatePrActions(entry);
    changed([pullRequestRowId(entry)]);
    return {
      ...entry.publish,
      ...(!closed && { goalCompleted: true as const }),
    };
  }

  function activity() {
    const rowsForTasks: ActivityRow[] = tasks.flatMap((entry) => {
      const parent = find(goals, entry.goalId);
      if (
        parent.status !== "active" ||
        !["registered", "running"].includes(entry.status)
      )
        return [];
      const reviewing = entry.stage === "review";
      const queuedAt =
        entry.status === "registered"
          ? entry.events.find(({ kind }) => kind === "task.registered")?.at
          : undefined;
      return [
        {
          id: `activity-${entry.id}`,
          actor: reviewing ? "Reviewer" : entry.actor,
          mode: entry.verification
            ? "verification"
            : reviewing
              ? "review"
              : "task",
          status: entry.status === "running" ? "running" : "registered",
          goalId: parent.id,
          goalRef: parent.ref,
          goalTitle: parent.title,
          taskId: entry.id,
          taskRef: entry.ref,
          taskTitle: entry.title,
          startedAt:
            entry.status === "running"
              ? minutesAgo(entry.slow ? entry.slow.elapsedMs / 60_000 : 3)
              : null,
          ...(entry.status === "running" && { slow: entry.slow }),
          ...(queuedAt && { queuedAt }),
          ...(entry.waitingFor && { waitingFor: entry.waitingFor }),
        },
      ];
    });
    const running = rowsForTasks
      .filter(({ status }) => status === "running")
      .map((row) => ({ ...row, slow: row.slow ?? null }));
    const queued = rowsForTasks.filter(({ status }) => status !== "running");
    return {
      running,
      queued,
      queuedCount: queued.length,
      yourTurn: countYourTurn(
        listGoals(),
        [...pullRequestRows(), ...rows],
        problems(),
      ),
    };
  }

  const nowHistory = {
    goalsCompleted: [historyEntry(merged, minutesAgo(24 * 60))],
    merges: [historyEntry(merged, minutesAgo(24 * 60 + 1))],
    recoveries: [historyEntry(failed, minutesAgo(4))],
    resumes: [historyEntry(earlierFailure, minutesAgo(36))],
    goalsAdded: [historyEntry(hostCheckGoal, hostCheckGoal.createdAt)],
  };
  function historyEntry(
    { id, ref, title }: Pick<GoalSummary, "id" | "ref" | "title">,
    at: string,
  ) {
    return { id, ref, title, at };
  }

  function workplaceNow({
    since = showScreenExamples ? minutesAgo(48 * 60) : undefined,
  }: Methods["workplace.now"]["params"]): Methods["workplace.now"]["result"] {
    const at = Date.now();
    const dayMs = 86_400_000;
    const elapsed = (start: string) => Math.max(0, at - Date.parse(start));
    const pending = pendingDecisions(methods["inbox.list"]({})).filter(
      (item) => !aiPending(item),
    );
    const waits = pending.flatMap(({ at }) =>
      at === null ? [] : [elapsed(at)],
    );
    const humanTasks = new Set(pending.map(({ subject }) => subject.taskId));
    const running = new Map(
      activity().running.map((row) => [row.taskId, row.startedAt]),
    );
    const entries = listGoals()
      .filter(({ status }) => status === "active")
      .map((goal) => {
        const tasks = goal.tasks.map((task) => {
          const subject = { id: task.id, ref: task.ref };
          if (task.status === "cancelled")
            return { ...subject, state: "cancelled" as const };
          if (task.status === "succeeded")
            return { ...subject, state: "done" as const, note: "コミットのみ" };
          if (task.id === stoppedTask.id)
            return {
              ...subject,
              state: "stalled" as const,
              inactiveMs: 25 * 60_000,
            };
          if (task.id === repairingTask.id)
            return {
              ...subject,
              state: "running" as const,
              stage: "plan",
              stageElapsedMs: 0,
              note: "修理中",
            };
          if (task.id === mergedUnboundTask.id)
            return {
              ...subject,
              state: "human" as const,
              note: "マージ結果の確認",
            };
          if (humanTasks.has(task.id))
            return { ...subject, state: "human" as const };
          if (task.status === "failed")
            return { ...subject, state: "failed" as const, note: "失敗" };
          const startedAt = running.get(task.id);
          return startedAt
            ? {
                ...subject,
                state: "running" as const,
                stage: task.stage,
                stageElapsedMs: elapsed(startedAt),
              }
            : { ...subject, state: "pending" as const };
        });
        const waitingFor =
          goal.id === idleWithTask.id && hostCheckGoal.status === "active"
            ? [{ id: hostCheckGoal.id, ref: hostCheckGoal.ref }]
            : (goal.dependencies ?? [])
                .filter(
                  ({ status, released }) => status !== "done" && !released,
                )
                .map(({ id, ref }) => ({ id, ref }));
        return {
          id: goal.id,
          ref: goal.ref,
          title: goal.title,
          tasks,
          runningTasks: tasks.filter((task) => task.state === "running"),
          ...(waitingFor.length
            ? { state: "dependency-wait" as const, waitingFor }
            : goal.turn.reason.kind === "decomposing" ||
                goal.turn.reason.kind === "planning" ||
                !tasks.length
              ? {
                  state: "planning" as const,
                  planningElapsedMs: elapsed(goal.createdAt),
                }
              : { state: "active" as const }),
        };
      });
    const week = [3, 4, 2, 0, 4, 3, 4];
    const today = Math.floor(at / dayMs) * dayMs;
    const sinceMs = since === undefined ? undefined : Date.parse(since);
    if (sinceMs !== undefined && !Number.isFinite(sinceMs))
      throw new PreviewError("invalid-params");
    const from =
      sinceMs === undefined ? undefined : Math.max(sinceMs, at - 90 * dayMs);
    function changes(kind: keyof typeof nowHistory) {
      const entries = nowHistory[kind].flatMap(({ id, ref, title, at }) =>
        from !== undefined && Date.parse(at) > from
          ? [{ id, ref, title, at }]
          : [],
      );
      return { count: entries.length, entries };
    }
    return {
      at: new Date(at).toISOString(),
      yourTurn: {
        count: pending.length,
        longestWaitMs: waits.length ? Math.max(...waits) : null,
        truncated: false,
      },
      goals: { entries, truncated: false },
      sinceLastVisit:
        sinceMs === undefined || from === undefined
          ? null
          : {
              since: new Date(sinceMs).toISOString(),
              from: new Date(from).toISOString(),
              truncated: from > sinceMs,
              goalsCompleted: changes("goalsCompleted"),
              merges: changes("merges"),
              recoveries: changes("recoveries"),
              resumes: changes("resumes"),
              goalsAdded: changes("goalsAdded"),
            },
      pace: {
        daily: week.map((straightThrough, index) => ({
          day: new Date(today - (6 - index) * dayMs).toISOString().slice(0, 10),
          completed: index === 3 ? 0 : 4,
          straightThrough,
          rate: index === 3 ? null : straightThrough / 4,
        })),
        previousWeek: { completed: 20, straightThrough: 13, rate: 0.65 },
        medianDurationMs: 24 * 60_000,
        medianHumanWaitMs: 6 * 60_000,
        truncated: false,
      },
      repairCount: 1,
      repairs: [],
      repairBanner: null,
    };
  }

  function retryOffer(entry: TaskDetail | TaskSummary, parent: GoalDetail) {
    const retries = entry.retries;
    const overrides = retries - MAX_TASK_RETRIES;
    return entry.status === "failed" &&
      parent.status !== "cancelled" &&
      overrides >= 0 &&
      overrides < MAX_TASK_RETRY_OVERRIDES
      ? {
          retryBeyondLimit: {
            limit: MAX_TASK_RETRIES,
            retries,
            overrides,
            overrideLimit: MAX_TASK_RETRY_OVERRIDES,
          },
        }
      : {};
  }

  function taskChangeSource(id: string) {
    const entry = find(tasks, id);
    const parent = find(goals, entry.goalId);
    if (parent.status !== "active") throw new PreviewError("goal-inactive");
    if (parent.prState === "open" || parent.prState === "merged")
      throw new PreviewError("goal-pr-open");
    if (!taskChangeFlags(entry.status, parent).canWithdraw)
      throw new PreviewError("invalid-transition");
    return { entry, parent };
  }

  const previewWithdrawal: PreviewMethods["task.withdrawPreview"] = ({
    id,
  }) => {
    const { entry, parent } = taskChangeSource(id);
    return {
      id: entry.id,
      ref: entry.ref,
      confirm: `withdraw-task ${entry.ref} ${entry.retries}`,
      dependents: [],
      goalOutcome: goalWithdrawalOutcome(parent.progress, false),
      revision: contentDigest({
        id: entry.id,
        status: entry.status,
        retries: entry.retries,
        progress: parent.progress,
      }),
    };
  };

  const previewSupersession: PreviewMethods["task.supersedePreview"] = ({
    id,
    addedPaths,
    description,
    acceptance,
  }) => {
    const { entry, parent } = taskChangeSource(id);
    if (addedPaths.some((path) => path.endsWith("/")))
      throw new PreviewError("scope-grant-directory");
    const paths = [...entry.paths, ...addedPaths];
    const goalPaths = parent.scope.paths;
    const outsideGoalScope = paths.filter(
      (path) =>
        !allowsPath(
          goalPaths.map((scope) => scope.replace(/\*\*$/, "")),
          path,
        ),
    );
    if (
      outsideGoalScope.length > 8 ||
      new Set(paths).size !== paths.length ||
      addedPaths.some(
        (path) =>
          path.includes(":") ||
          path.includes("\r") ||
          path.trim() !== path ||
          path.toLowerCase().split("/").includes(".git"),
      )
    )
      throw new PreviewError("scope-grant-invalid");
    const original = {
      description: entry.description,
      acceptance: entry.acceptance,
      paths: entry.paths,
    };
    const next = {
      description: description ?? entry.description,
      acceptance: acceptance ?? entry.acceptance,
      paths,
    };
    if (contentDigest(next) === contentDigest(original))
      throw new PreviewError("task-supersede-unchanged");
    let validated;
    try {
      validated = validateTaskContent({
        ...next,
        title: entry.title,
        actor: entry.actor,
        goalId: parent.id,
        profile: "bun",
        budgets: entry.budgets,
        dependsOn: [],
        supersedes: entry.id,
      });
    } catch {
      throw new PreviewError("task-constraints");
    }
    const content = { ...validated, supersedes: entry.id };
    const digest = contentDigest(content);
    return {
      id: entry.id,
      ref: entry.ref,
      content,
      digest,
      original,
      goalPaths,
      confirm: `supersede-task ${entry.ref} ${digest.slice(0, 12)}`,
      scopeDelta: { addedPaths, outsideGoalScope },
      contradictions: findSupersedeContradictions(content, addedPaths),
      addedFiles: addedPaths.map((path) => ({
        path,
        humanReview:
          path === "package.json" ||
          (entry.failure?.scopeRequest?.humanReviewPaths?.includes(path) ??
            false),
        caution: supersedePathNeedsCaution(path),
      })),
      revision: contentDigest({
        id: entry.id,
        status: entry.status,
        retries: entry.retries,
      }),
    };
  };

  function retireTask(
    entry: TaskDetail,
    retired: NonNullable<TaskDetail["retired"]>,
  ) {
    entry.status = entry.stage = "cancelled";
    entry.retired = retired;
    entry.canRetry = entry.canWithdraw = entry.canSupersede = false;
    delete entry.failure;
    delete entry.retryBeyondLimit;
    const resolved = rows.filter(
      (row) => row.kind === "task-failed" && row.subject.taskId === entry.id,
    );
    for (const row of resolved) closeRow(row);
    changed(resolved.map(({ id }) => id));
  }

  function problems(includeResolved = false) {
    const open = failed.status === "failed" && main.status !== "cancelled";
    const reviewOpen =
      reviewStoppedTask.status === "failed" &&
      reviewStopped.status !== "cancelled";
    return [
      ...(open || includeResolved
        ? [
            {
              ...problem,
              canRetry: open,
              ...taskChangeFlags(open ? failed.status : "cancelled", main),
              resolved: !open,
            },
          ]
        : []),
      ...(earlierFailure.status === "failed" || includeResolved
        ? [
            {
              ...exportProblem,
              expectedRetries: earlierFailure.retries,
              ...retryOffer(earlierFailure, find(goals, earlierFailure.goalId)),
              ...taskChangeFlags(
                earlierFailure.status === "failed" ? "failed" : "cancelled",
                find(goals, earlierFailure.goalId),
              ),
            },
          ]
        : []),
      ...(reviewOpen
        ? [
            {
              ...reviewProblem,
              ...taskChangeFlags(reviewStoppedTask.status, reviewStopped),
              reviewFindings,
            },
          ]
        : includeResolved
          ? [{ ...reviewProblem, canRetry: false }]
          : []),
      ...failureExamples.flatMap(({ parent, entry }): Problem[] => {
        const open = entry.status === "failed" && parent.status === "active";
        if (!open && !includeResolved) return [];
        const failure = entry.failure;
        return [
          {
            kind: "task-failed",
            code: failure?.code ?? "unknown",
            at: failureTime,
            goalId: parent.id,
            goalRef: parent.ref,
            taskId: entry.id,
            taskRef: entry.ref,
            ref: entry.ref,
            title: entry.title,
            expectedRetries: entry.retries,
            canRetry: open && entry.retries < MAX_TASK_RETRIES,
            ...taskChangeFlags(open ? entry.status : "cancelled", parent),
            ...(open && entry.supersedeDraft && { supersedeDraft: true }),
            detail: failure?.next ?? failureGuide(failure?.code).why,
          },
        ];
      }),
      ...(showScreenExamples
        ? [
            {
              kind: "task-v2-held",
              code: "investigator-replan",
              goalId: repairing.id,
              goalRef: repairing.ref,
              taskId: repairingTask.id,
              taskRef: repairingTask.ref,
              ref: repairingTask.ref,
              title: repairingTask.title,
              detail: "修理役の判断を受けて計画を立て直しています。",
              at: failureTime,
            } satisfies Problem,
          ]
        : []),
      ...plannerExamples.map(({ problem }) => problem),
      {
        kind: executorQuestionRow.kind,
        code: "executor-question",
        ...executorQuestionRow.subject,
        title: executorQuestionTask.title,
        detail: "Executor の質問への回答を待っています。",
        at: executorQuestionRow.at,
        holdInboxId: executorQuestionRow.id,
      } satisfies Problem,
    ];
  }

  function changed(ids: string[] = []) {
    if (ids.length) publish({ method: "inbox.changed", params: { ids } });
    publish({ method: "activity.changed", params: {} });
  }

  function closeRow(row: PanelInboxItem) {
    row.state = "resolved";
    if ("answer" in row) Reflect.deleteProperty(row, "answer");
    row.next = `agent-bootstrap show ${row.subject.proposalId ?? row.subject.taskRef}`;
  }

  function answer(input: Methods["proposal.answer"]["params"]) {
    const {
      id,
      digest,
      decision,
      takeover,
      approvalDigest,
      acknowledgeExposure,
      integrateOnPass,
    } = parsePanelAnswer(input);
    const proposal = proposals.find((entry) => entry.id === id);
    const row = rows.find((entry) => entry.subject.proposalId === id);
    if (!proposal || !row) throw new AnswerFailure("not-found");
    if (proposal.digest !== digest) throw new AnswerFailure("stale-digest");
    if (proposal.status !== "pending" || !("answer" in row))
      throw new AnswerFailure("invalid-transition");
    if (proposal.kind === "host-check" && decision === "approve") {
      if (approvalDigest !== proposal.approvalDigest)
        throw new AnswerFailure("stale-digest");
      if (acknowledgeExposure !== true)
        throw new AnswerFailure("approval-forbidden");
      if (integrateOnPass && proposal.humanReviewPaths.length)
        throw new AnswerFailure("human-review-required");
      if (
        integrateOnPass &&
        JSON.stringify(integrateOnPass.acknowledgeProtected) !==
          JSON.stringify(proposal.protectedPaths)
      )
        throw new AnswerFailure("approval-forbidden");
    } else if (
      takeover !== row.answer.takeover ||
      (!takeover && !row.answer[decision])
    )
      throw new AnswerFailure("approval-forbidden");
    if (decision === "approve" && proposal.id === "proposal-withheld")
      throw new AnswerFailure("write-failed");

    proposal.status = decision === "approve" ? "approved" : "rejected";
    if (proposal.kind === "host-check") {
      const entry = find(tasks, proposal.taskRef ?? "");
      if (decision === "approve")
        entry.runningHostCheck = {
          name: hostCheckName,
          startedAt: new Date().toISOString(),
        };
      else entry.status = entry.stage = "failed";
    } else if (decision === "approve") {
      if (proposal.kind === "goal") {
        const created = goal(
          `G${Math.max(...goals.map(({ ref }) => Number(ref.slice(1)))) + 1}`,
          row.title,
          {
            owner: "ai",
            reason: { kind: "decomposing" },
          },
        );
        created.decomposition = pendingDecomposition;
        goals.push(created);
        proposal.ref =
          proposal.goalRef =
          row.subject.ref =
          row.subject.goalRef =
            created.ref;
        row.subject.goalId = created.id;
      } else if (proposal.kind === "task") {
        const parent = find(goals, proposal.goalRef ?? "");
        const created = task(
          parent,
          tasks.filter(({ goalId }) => goalId === parent.id).length + 1,
          row.title,
          "registered",
        );
        tasks.push(created);
        proposal.taskRef = row.subject.taskRef = created.ref;
        row.subject.taskId = created.id;
      } else {
        const integrated = find(tasks, proposal.taskRef ?? "");
        integrated.status = "succeeded";
        integrated.stage = "done";
        integrated.estimate = estimate(0);
        integrated.events.unshift({
          kind: "task.integrated",
          at: new Date().toISOString(),
        });
      }
    }
    const parent = goals.find(({ id }) => id === row.subject.goalId);
    if (parent) {
      const at = new Date().toISOString();
      if (decision === "approve" && proposal.kind === "integration")
        parent.timeline.unshift({
          kind: "integrated",
          at,
          ref: row.subject.taskRef ?? null,
          proposalKind: null,
        });
      parent.timeline.unshift({
        kind: decision === "approve" ? "approved" : "rejected",
        at,
        ref: row.subject.taskRef ?? parent.ref,
        proposalKind: proposal.kind,
      });
    }
    closeRow(row);
    changed([row.id]);
    return { id, ok: true } as const;
  }

  const environment: Methods["environment.status"]["result"] = {
    status: { key: environmentKey, state: "missing", hasLock: true, size: 0 },
    build: null,
  };
  const settingsReceipt = { ok: true } as const;
  let outputLanguage: Methods["settings.setOutputLanguage"]["params"]["language"] =
    null;
  let projectInstructions: Methods["settings.getProjectInstructions"]["result"] =
    null;
  const conciergeActions: ConciergeActionsView = {
    state: {
      enabled: true,
      groups: ["recovery"],
      source: "local",
      at: new Date(Date.now() - 30 * 60_000).toISOString(),
    },
    actions: [
      {
        id: "preview-concierge-retry",
        at: new Date(Date.now() - 5 * 60_000).toISOString(),
        action: "task.retry",
        taskId: "preview-retry-task",
        taskRef: "G3-2",
        goalId: "preview-concierge-goal",
        goalRef: "G3",
        title: "領収書の読み込みを検証する",
        basis: "operator-request",
        reason: "読み込みの検証をもう一度実行するよう頼まれました。",
        outcome: "ok",
        code: null,
      },
      {
        id: "preview-concierge-withdraw",
        at: new Date(Date.now() - 10 * 60_000).toISOString(),
        action: "task.withdraw",
        taskId: "preview-withdraw-task",
        taskRef: "G3-1",
        goalId: "preview-concierge-goal",
        goalRef: "G3",
        title: "領収書のサンプルを整理する",
        basis: "own-judgement",
        reason: "別の Task と作業が重複していると判断しました。",
        outcome: "denied",
        code: "concierge-action-refused",
        refusal: "withdraw-not-cleanup",
      },
    ],
  };
  const unavailable = () => {
    throw new PreviewError("unknown-method");
  };

  const memories = new Map([
    [
      "preference/review",
      {
        key: "preference/review",
        summary: "レビューでは検証結果を先に確認する",
        body: "レビューの概要には、実行した検証と結果を書きます。",
        tags: ["pinned"],
        author: "concierge",
        updatedAt: new Date().toISOString(),
        version: 1,
      } satisfies MemoryEntry,
    ],
  ] as [string, MemoryEntry][]);
  const memoryVersions = new Map([["preference/review", 1]]);
  const seenMemories = new Set<string>();
  const methods: PreviewMethods = {
    "decision.askBack": ({ kind, id, questionId }) => {
      const row = rows.find(
        (item) =>
          (kind === "goal" ? item.subject.goalId : item.subject.taskId) ===
            id &&
          "askBack" in item &&
          item.askBack?.questionId === questionId,
      );
      if (
        !row ||
        !("askBack" in row) ||
        !row.askBack ||
        row.state === "resolved"
      )
        throw new PreviewError("invalid-transition");
      const { actor, state, round, remaining } = row.askBack;
      if (state === "asking") throw new PreviewError("ask-back-pending");
      if (!remaining) throw new PreviewError("ask-back-limit");
      const asking = {
        actor,
        questionId,
        round: round + 1,
        remaining: remaining - 1,
      };
      row.askBack = { ...asking, state: "asking" };
      changed([row.id]);
      setTimeout(() => {
        row.askBack = {
          ...asking,
          state: "finished",
          answer:
            actor === "Planner"
              ? plannerPreviewExplanation
              : executorPreviewExplanation,
        };
        changed([row.id]);
      }, 1_500).unref();
      return { queued: true };
    },
    "task.answerQuestion": unavailable,
    "task.answerHostCheck": unavailable,
    "goal.editNote": unavailable,
    "goal.clearBoundaryHold": unavailable,

    "device.list": unavailable,
    "device.revoke": unavailable,
    "device.pairingCode": unavailable,
    "push.config": unavailable,
    "push.subscribe": unavailable,
    "push.unsubscribe": unavailable,
    "push.settings": unavailable,
    "push.test": unavailable,
    status: () => {
      const pending = proposals
        .filter(({ status }) => status === "pending")
        .map((proposal) => {
          const {
            id,
            ref,
            goalRef,
            taskRef,
            kind,
            gate,
            effectivePolicy,
            policySource,
            loosening,
            invariant,
            humanApprovalRequired,
            humanAnswerRequired,
          } = proposal;
          const row = rows.find(({ subject }) => subject.proposalId === id)!;
          return {
            id,
            ref,
            goalRef,
            taskRef,
            kind,
            gate,
            effectivePolicy,
            policySource,
            loosening,
            ...(invariant && { invariant }),
            ...(humanApprovalRequired && { humanApprovalRequired }),
            ...(humanAnswerRequired && { humanAnswerRequired }),
            ...(kind === "integration"
              ? { goalId: row.subject.goalId!, taskId: row.subject.taskId! }
              : { title: row.title }),
          };
        });
      return {
        project,
        repositoryPath: `examples/${project}`,
        counts: {
          goals: goals.length,
          tasks: tasks.length,
          proposals: proposals.length,
          pending: pending.length,
        },
        pending,
        recentExecutions: [],
        recentTasks: [],
        publish: { ...publishConfig },
      };
    },
    "memory.search": (query) => {
      const { terms, tags, key, author, updatedAfter, updatedBefore, limit } =
        parseMemoryQuery(query);
      const matches = [...memories.values()]
        .filter(
          (entry) =>
            (!key ||
              (key.endsWith("/")
                ? entry.key.startsWith(key)
                : entry.key === key)) &&
            (!author || author === entry.author) &&
            (!updatedAfter || entry.updatedAt > updatedAfter) &&
            (!updatedBefore || entry.updatedAt < updatedBefore) &&
            (!tags.all || tags.all.every((tag) => entry.tags.includes(tag))) &&
            (!tags.any || tags.any.some((tag) => entry.tags.includes(tag))) &&
            (!tags.none ||
              tags.none.every((tag) => !entry.tags.includes(tag))) &&
            terms.every((term) =>
              [entry.key, entry.summary, entry.body].some((text) =>
                normalizeMemoryText(text).includes(term),
              ),
            ),
        )
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return {
        items: matches.slice(0, limit).map(({ body, ...entry }) => {
          const snippet = memorySnippet({ ...entry, body }, terms);
          return {
            ...entry,
            unseen:
              entry.author === "concierge" && !seenMemories.has(entry.key),
            ...(snippet === undefined ? {} : { snippet }),
          };
        }),
        truncated: matches.length > limit,
      };
    },
    "memory.get": ({ key }) => memories.get(key) ?? null,
    "memory.put": (input) => {
      const { expectedVersion, ...entry } = memoryPut(input);
      if (expectedVersion !== (memories.get(entry.key)?.version ?? 0))
        throw new PreviewError("memory-stale");
      const version = (memoryVersions.get(entry.key) ?? 0) + 1;
      const updatedAt = new Date().toISOString();
      memoryVersions.set(entry.key, version);
      memories.set(entry.key, {
        ...entry,
        version,
        updatedAt,
        author: "human",
      });
      return { key: entry.key, version, updatedAt };
    },
    "memory.delete": ({ key, expectedVersion }) => {
      if (memories.get(key)?.version !== expectedVersion)
        throw new PreviewError("memory-stale");
      memories.delete(key);
      memoryVersions.set(key, expectedVersion + 1);
      return {
        key,
        version: expectedVersion + 1,
        updatedAt: new Date().toISOString(),
      };
    },
    "memory.markSeen": ({ key, expectedVersion }) => {
      if (memories.get(key)?.version !== expectedVersion)
        throw new PreviewError("memory-stale");
      seenMemories.add(key);
      return { ok: true };
    },
    "settings.getProjectInstructions": () => projectInstructions,
    "settings.getOutputLanguage": () => ({
      workplace: outputLanguage,
      config: null,
      effective: outputLanguage,
    }),
    "settings.setOutputLanguage": ({ language }) => {
      outputLanguage = language;
      changed();
      return settingsReceipt;
    },
    "concierge.actions": () => ({ ...conciergeActions }),
    "concierge.stopActions": () => {
      if (!conciergeActions.state.enabled) return { stopped: false };
      conciergeActions.state = {
        enabled: false,
        groups: [],
        source: "workplace",
        at: new Date().toISOString(),
        stoppedGroups: conciergeActions.state.groups,
      };
      changed();
      return { stopped: true };
    },
    "settings.setProjectInstructions": ({ text, expectedVersion }) => {
      if (expectedVersion !== (projectInstructions?.version ?? 0))
        throw new PreviewError("project-instructions-stale");
      try {
        validateProjectInstructionText(text);
      } catch (error) {
        if (error instanceof InstructionLayerError)
          throw new PreviewError(error.code);
        throw error;
      }
      projectInstructions = {
        text,
        version: expectedVersion + 1,
        bytes: Buffer.byteLength(text),
        sha256: createHash("sha256").update(text).digest("hex"),
        createdAt: new Date().toISOString(),
        origin: "operator-ui",
      };
      changed();
      return projectInstructions;
    },
    "policy.get": () => policy,
    "policy.setDefault": ({ gate, policy: value, bindsScopeGrowth }) => {
      policy.defaults[gate] = value;
      if (gate === "task-registration" && bindsScopeGrowth !== undefined)
        policy.bindsScopeGrowth = bindsScopeGrowth;
      if (!policy.explicitDefaults.includes(gate))
        policy.explicitDefaults.push(gate);
      changed();
      return settingsReceipt;
    },
    "policy.getScopeGrowth": ({ goalId }) => {
      const { scopeGrowth, bindsScopeGrowth } = policy;
      const project = { scopeGrowth, bindsScopeGrowth };
      if (goalId === undefined) return { project };
      const entry = find(goals, goalId);
      return {
        project,
        goal: {
          scopeGrowth: goalScopeGrowth.get(entry.id) ?? "on",
          bindsScopeGrowth: {
            "task-registration":
              goalScopeBindings.get(entry.id + "/task-registration") ?? false,
            integration:
              goalScopeBindings.get(entry.id + "/integration") ?? false,
          },
        },
      };
    },
    "policy.setScopeGrowth": ({ goalId, scopeGrowth }) => {
      if (goalId === undefined) policy.scopeGrowth = scopeGrowth;
      else goalScopeGrowth.set(find(goals, goalId).id, scopeGrowth);
      changed();
      return settingsReceipt;
    },
    "policy.setRules": ({ rules, expectedRevision }) => {
      if (
        expectedRevision !== undefined &&
        expectedRevision !== policy.rulesRevision
      )
        throw new PreviewError("stale-policy");
      const validated = validateDelegationRules(rules);
      policy.rules = validated.map((rule) => ({
        ...rule,
        hitsLast7Days:
          policy.rules.find(({ id }) => id === rule.id)?.hitsLast7Days ?? 0,
      }));
      policy.rulesRevision = contentDigest(validated);
      changed();
      return settingsReceipt;
    },
    "goal.setPolicy": ({ goalId, gate, value, expected, bindsScopeGrowth }) => {
      const entry = find(goals, goalId);
      if (expected !== undefined && entry.policyOverrides[gate] !== expected)
        throw new PreviewError("stale-policy");
      entry.policyOverrides[gate] = value;
      if (bindsScopeGrowth !== undefined || value === "inherit")
        goalScopeBindings.set(entry.id + "/" + gate, bindsScopeGrowth ?? false);
      changed();
      return settingsReceipt;
    },
    "task.setIntegrationPolicy": ({ taskId, value, expected }) => {
      const entry = find(tasks, taskId);
      if (expected !== undefined && entry.integrationPolicy !== expected)
        throw new PreviewError("stale-policy");
      entry.integrationPolicy = value;
      changed();
      return settingsReceipt;
    },
    "decision.history": ({ limit = 20 }) => history.slice(0, limit),
    "decision.humanHistory": () => ({
      previous: [],
      candidates: ruleCandidates,
    }),
    "decision.markReviewCorrectionsSeen": () => {
      throw new PreviewError("invalid-transition");
    },
    "decision.reviewCandidate": ({ id, decision }) => {
      const candidate = ruleCandidates.find((entry) => entry.id === id);
      if (!candidate) throw new PreviewError("invalid-transition");
      if (decision === "adopt")
        adoptedRules = [
          { ...candidate, adoptedAt: new Date().toISOString() },
          ...adoptedRules,
        ];
      ruleCandidates = ruleCandidates.filter(
        (candidate) => candidate.id !== id,
      );
      changed();
      return {};
    },
    "decision.adoptedRules": () => adoptedRules,
    "decision.removeRule": ({ id }) => {
      if (removedRules.has(id)) return {};
      if (!adoptedRules.some((entry) => entry.id === id))
        throw new PreviewError("invalid-transition");
      adoptedRules = adoptedRules.filter((entry) => entry.id !== id);
      removedRules.add(id);
      changed();
      return {};
    },
    "decision.declineScope": () => ({}),
    "inbox.list": ({ includeResolved }) => [
      ...pullRequestRows(),
      ...tasks.flatMap((entry): PanelInboxItem[] => {
        const workflow = entry.workflow;
        if (!workflow?.wait || workflow.wait.waitingFor !== "human-merge")
          return [];
        const { prNumber, prUrl } = workflow.wait;
        return [
          {
            id: `task-v2-merge:${entry.id}:${workflow.revision}`,
            kind: "task-v2-merge",
            weight: "action",
            title: entry.title,
            next: "GitHub でのマージも可能です。",
            subject: {
              taskId: entry.id,
              taskRef: entry.ref,
              goalId: entry.goalId,
              goalRef: entry.goalRef,
            },
            state: "open",
            at: workflow.updatedAt,
            ...(prNumber && { prNumber }),
            ...(prUrl && { prUrl }),
            ...(workflow.merge?.actions && {
              taskMerge: {
                revision: workflow.revision,
                actions: workflow.merge.actions,
              },
            }),
          },
        ];
      }),
      ...rows.filter(({ state }) => includeResolved || state !== "resolved"),
    ],
    "inbox.subscribe": () => ({ subscribed: true }),
    "inbox.markSeen": ({ ids }) => {
      for (const row of pullRequestRows())
        if (ids.includes(row.id)) seenPullRequests.add(row.id);
      const seen = rows.filter(
        ({ id, state }) => state === "open" && ids.includes(id),
      );
      for (const row of seen) row.state = "seen";
      if (seen.length)
        publish({
          method: "inbox.changed",
          params: { ids: seen.map(({ id }) => id) },
        });
      return { marked: seen.length };
    },
    "inbox.returnSample": ({ id }) => {
      const row = rows.find(
        (row) => row.id === id && row.kind === "task-v2-auto-merge-sample",
      );
      if (!row) throw new PreviewError("invalid-transition");
      if (row.state !== "resolved") {
        row.state = "resolved";
        changed([id]);
      }
      return {};
    },
    "proposal.get": ({ id }) => {
      const proposal = proposals.find((entry) => entry.id === id);
      if (!proposal) throw new PreviewError("not-found");
      return proposal;
    },
    "proposal.files": ({ id }) => {
      const { binding, file, kind, humanReview, added, removed } =
        previewProposalFile(id, importPath);
      return {
        ...binding,
        kind,
        files: [{ ...file, humanReview, outOfScope: false, added, removed }],
        omitted: 0,
      };
    },
    "proposal.fileDiff": ({ id, path }) => {
      const { binding, file, patch, patchBytes } = previewProposalFile(
        id,
        path,
      );
      return {
        ...binding,
        ...file,
        patch,
        patchBytes,
        truncated: false,
        masked: false,
      };
    },
    "proposal.fileContent": ({ id, path }) => {
      const { binding, file, content, added } = previewProposalFile(id, path);
      return {
        ...binding,
        ...file,
        content,
        size: new TextEncoder().encode(content).length,
        truncated: false,
        masked: false,
        changedLines: Array.from({ length: added }, (_, index) => index + 1),
      };
    },
    "proposal.answer": answer,
    "proposal.answerMany": ({ answers }) => {
      if (!Array.isArray(answers) || !answers.length || answers.length > 20)
        throw new PreviewError("invalid-params");
      const parsed = answers.map(parsePanelAnswer);
      if (parsed.some(({ takeover }) => takeover))
        throw new PreviewError("invalid-params");
      return parsed.map((entry) => {
        try {
          if (
            proposals.some(
              ({ id, kind }) => entry.id === id && kind === "host-check",
            )
          )
            throw new AnswerFailure("approval-forbidden");
          return answer(entry);
        } catch (error) {
          return {
            id: entry.id,
            error: {
              code:
                error instanceof AnswerFailure ? error.code : "write-failed",
            },
          };
        }
      });
    },
    "goal.list": ({ status }) =>
      listGoals()
        .filter((entry) => !status || entry.status === status)
        .map(
          ({
            id,
            ref,
            title,
            status,
            createdAt,
            decomposition,
            slow,
            slowCount,
            turn,
            publish,
            progress,
            estimate,
            nextAction,
            lastTask,
          }) => ({
            id,
            ref,
            title,
            status,
            createdAt,
            decomposition,
            slow,
            slowCount,
            turn,
            publish,
            progress,
            estimate,
            ...(nextAction && { nextAction }),
            ...(lastTask && { lastTask }),
          }),
        ),
    "goal.recent": () => ({ entries: recentGoalEvents.toReversed() }),
    "goal.retryDecomposition": ({ id }) => {
      const entry = find(goals, id);
      if (entry.status !== "active") throw new PreviewError("goal-inactive");
      if (!entry.decomposition) throw new PreviewError("not-found");
      if (!entry.decomposition.retryable)
        throw new PreviewError("invalid-transition");
      entry.decomposition = pendingDecomposition;
      entry.turn = { owner: "ai", reason: { kind: "decomposing" } };
      changed();
      return { id: entry.id };
    },
    "goal.releaseDependency": ({ id }) => {
      find(goals, id);
      throw new PreviewError("invalid-transition");
    },
    "activity.get": activity,
    "workplace.now": workplaceNow,
    "activity.subscribe": () => ({ subscribed: true }),
    "task.merge": (params) => {
      const input = fields(params, [
        "id",
        "revision",
        "method",
        "reviewDigest",
      ]);
      const id = identifier(input.id);
      const revision = integer(input.revision, 0, Number.MAX_SAFE_INTEGER);
      if (input.method === "rebase")
        throw new PreviewError("merge-method-unsupported");
      const method = oneOf(input.method, ["squash", "merge"] as const);
      const entry = find(tasks, id);
      const current = entry.workflow;
      if (
        !current ||
        current.revision !== revision ||
        current.stage !== "merge-queue" ||
        current.holdReason
      )
        throw new PreviewError("invalid-transition");
      if (
        typeof input.reviewDigest !== "string" ||
        !/^[a-f0-9]{64}$/.test(input.reviewDigest)
      )
        throw new PreviewError("invalid-params");
      if (input.reviewDigest !== current.merge?.reviewDigest)
        throw new PreviewError("confirmation-mismatch");
      if (current.merge.authorized && current.merge.method === method)
        return { queued: true, revision };
      if (current.merge.authorized && !current.merge.actions?.[method])
        throw new PreviewError("merge-in-flight");
      if (!current.merge?.actions?.[method])
        throw new PreviewError("invalid-transition");
      const updatedAt = new Date().toISOString();
      entry.workflow = {
        ...current,
        updatedAt,
        revision: revision + 1,
        merge: { ...current.merge, authorized: true, trigger: "human", method },
        wait: {
          ...current.wait,
          waitingFor: "host-merge",
          nextAutomatic: "host-merge",
          since: updatedAt,
          lastProgressAt: updatedAt,
        },
      };
      changed();
      return { queued: true, revision: revision + 1 };
    },
    "task.review": (params) => {
      const input = fields(params, [
        "id",
        "revision",
        "action",
        "note",
        "merge",
        "reviewDigest",
      ]);
      const id = identifier(input.id);
      const revision = integer(input.revision, 0, Number.MAX_SAFE_INTEGER);
      const action = oneOf(input.action, [
        "approve",
        "revise",
        "withdraw",
        "resume",
        "accept-merged",
        "close-as-withdrawn",
      ]);
      if (input.merge !== undefined && action !== "approve")
        throw new PreviewError("invalid-params");
      if (input.merge === "rebase")
        throw new PreviewError("merge-method-unsupported");
      const merge =
        input.merge === undefined
          ? undefined
          : oneOf(input.merge, ["squash", "merge"] as const);
      if (
        merge
          ? typeof input.reviewDigest !== "string" ||
            !/^[a-f0-9]{64}$/.test(input.reviewDigest)
          : input.reviewDigest !== undefined
      )
        throw new PreviewError("invalid-params");
      if (action === "revise") {
        try {
          if (!validateRetryNote(input.note))
            throw new PreviewError("invalid-params");
        } catch (error) {
          if (error instanceof OrchestratorStoreError)
            throw new PreviewError(error.code);
          throw error;
        }
      } else if (input.note !== undefined) {
        throw new PreviewError("invalid-params");
      }
      const entry = find(tasks, id);
      const current = entry.workflow;
      const resolvingMerge =
        action === "accept-merged" || action === "close-as-withdrawn";
      if (
        !current ||
        current.revision !== revision ||
        current.stage === "done" ||
        current.stage === "withdrawn" ||
        resolvingMerge !== (current.holdReason === "merged-unbound") ||
        current.holdReason === "withdraw-pending" ||
        (action === "resume" && !current.holdReason) ||
        ((action === "approve" || action === "revise") &&
          (current.stage !== "human-review" || current.holdReason))
      )
        throw new PreviewError("invalid-transition");
      const next = {
        ...current,
        revision: revision + 1,
        updatedAt: new Date().toISOString(),
      };
      if (action === "approve") {
        next.stage = "merge-queue";
        if (merge && input.reviewDigest !== current.merge?.reviewDigest)
          throw new PreviewError("confirmation-mismatch");
        next.merge = {
          ...current.merge,
          defaultMethod: current.merge?.defaultMethod ?? "squash",
          authorized: !!merge,
          actions: { squash: true, merge: true },
          ...(merge && { trigger: "human", method: merge }),
        };
        next.wait = {
          ...current.wait,
          waitingFor: merge ? "host-merge" : "human-merge",
          nextAutomatic: merge ? "host-merge" : null,
          since: next.updatedAt,
          lastProgressAt: next.updatedAt,
        };
      }
      if (action === "revise") {
        next.stage = "implement";
        next.journalAttempt++;
        next.roundTrips++;
        next.candidateCommit = next.candidateDigest = next.patchId = null;
        delete next.wait;
        delete next.merge;
      }
      if (action === "withdraw") next.holdReason = "withdraw-pending";
      if (action === "resume" || resolvingMerge) next.holdReason = null;
      if (resolvingMerge) {
        delete next.mergedObservation;
        next.stage = action === "accept-merged" ? "done" : "withdrawn";
        entry.stage = action === "accept-merged" ? "done" : "cancelled";
        entry.status = action === "accept-merged" ? "succeeded" : "cancelled";
      }
      entry.workflow = next;
      changed();
      return next;
    },
    "task.retry": ({ id, expectedRetries, note, beyondLimit, confirm }) => {
      const entry = find(tasks, id);
      if (
        beyondLimit &&
        confirm !== `retry-beyond-limit ${entry.id} ${expectedRetries}`
      )
        throw new PreviewError("confirmation-mismatch");
      if (entry.retries !== expectedRetries)
        throw new PreviewError("task-retry-changed");
      if (entry.status !== "failed")
        throw new PreviewError("invalid-transition");
      if (find(goals, entry.goalId).status === "cancelled")
        throw new PreviewError("goal-inactive");
      if (beyondLimit && entry.retries < MAX_TASK_RETRIES)
        throw new PreviewError("task-retry-available");
      if (
        beyondLimit &&
        entry.retries >= MAX_TASK_RETRIES + MAX_TASK_RETRY_OVERRIDES
      )
        throw new PreviewError("task-retry-override-limit");
      if (!beyondLimit && entry.retries >= MAX_TASK_RETRIES)
        throw new PreviewError("task-retry-limit");
      entry.stage = entry.status = "registered";
      entry.attempt.current = entry.elapsedMs = 0;
      entry.estimate = estimate(240_000);
      entry.retries++;
      entry.canRetry = false;
      delete entry.retryBeyondLimit;
      delete entry.failure;
      const at = new Date().toISOString();
      entry.events.unshift({ kind: "task.retried", at });
      entry.retryHistory.push({
        attempt: entry.retries,
        at,
        note: note ?? null,
      });
      const resolved = rows.filter(
        (row) => row.kind === "task-failed" && row.subject.taskId === entry.id,
      );
      for (const row of resolved) closeRow(row);
      changed(resolved.map(({ id }) => id));
      return {
        id: entry.id,
        ref: entry.ref,
        status: "registered",
        retries: entry.retries,
      };
    },
    "task.withdrawPreview": previewWithdrawal,
    "task.withdraw": ({ id, confirm, revision }) => {
      const preview = previewWithdrawal({ id });
      if (confirm !== preview.confirm || revision !== preview.revision)
        throw new PreviewError("confirmation-mismatch");
      const entry = find(tasks, preview.id);
      retireTask(entry, { kind: "withdrawn" });
      return { id: entry.id, ref: entry.ref, status: "cancelled" };
    },
    "task.supersedePreview": previewSupersession,
    "task.supersede": ({ confirm, revision, source, ...params }) => {
      if (
        source === "concierge-draft" &&
        params.id === replacementExample.entry.id &&
        !replacementExample.entry.supersedeDraft
      )
        throw new PreviewError("supersede-source-invalid");
      const preview = previewSupersession(params);
      if (confirm !== preview.confirm || revision !== preview.revision)
        throw new PreviewError("confirmation-mismatch");
      const { entry, parent } = taskChangeSource(preview.id);
      const sequence =
        Math.max(
          ...tasks
            .filter(({ goalId }) => goalId === parent.id)
            .map(({ ref }) => Number(ref.split("-").at(-1))),
        ) + 1;
      const replacement = task(
        parent,
        sequence,
        entry.title,
        entry === replacementExample.entry ? "running" : "registered",
      );
      Object.assign(replacement, {
        paths: preview.content.paths,
        description: preview.content.description,
        acceptance: preview.content.acceptance,
        supersedes: { id: entry.id, ref: entry.ref },
      });
      tasks.push(replacement);
      const { id: replacementTaskId, ref: replacementRef } = replacement;
      retireTask(entry, {
        kind: "superseded",
        replacement: { id: replacementTaskId, ref: replacementRef },
      });
      return {
        id: entry.id,
        ref: entry.ref,
        status: "cancelled",
        replacementTaskId,
        replacementRef,
        proposalId: `proposal-${replacementTaskId}`,
        digest: preview.digest,
        scopeDelta: preview.scopeDelta,
      };
    },
    "goal.discard": ({ id, confirm, expectedHead, expectedClosedPrNumber }) => {
      const entry = find(goals, id);
      if (
        expectedClosedPrNumber !== undefined &&
        (entry.prState !== "closed" ||
          entry.publish.prNumber !== expectedClosedPrNumber)
      )
        throw new PreviewError("stale-confirmation");
      if (expectedHead !== entry.head) throw new PreviewError("stale-base");
      if (confirm !== entry.ref)
        throw new PreviewError("confirmation-mismatch");
      if (entry.status !== "active")
        throw new PreviewError("invalid-transition");
      entry.status = "cancelled";
      entry.turn = { owner: "stopped", reason: { kind: "cancelled" } };
      delete entry.publishPreview;
      delete entry.baseUpdatePreview;
      const closed = rows.filter(
        (row) => row.subject.goalId === entry.id && row.weight === "action",
      );
      for (const row of closed) {
        const proposal = proposals.find(
          ({ id }) => id === row.subject.proposalId,
        );
        if (proposal?.status === "pending") proposal.status = "rejected";
        closeRow(row);
      }
      for (const entryTask of tasks.filter(
        ({ goalId }) => goalId === entry.id,
      )) {
        if (entryTask.status !== "registered") continue;
        entryTask.status = entryTask.stage = "cancelled";
        entryTask.estimate = estimate(null);
        delete entryTask.failure;
      }
      changed(closed.map(({ id }) => id));
      return { id: entry.id, ref: entry.ref, status: "cancelled" };
    },
    "goal.completeAfterMerge": ({ id, confirm }) => {
      const entry = find(goals, id);
      if (!entry.mergeCompletion || entry.mergeCompletion.confirm !== confirm)
        throw new PreviewError("stale-confirmation");
      entry.status = "done";
      entry.turn = {
        owner: "done",
        reason: { kind: "merged", prNumber: entry.mergeCompletion.prNumber },
      };
      delete entry.mergeCompletion;
      changed([]);
      return { id: entry.id, ref: entry.ref, status: "done" };
    },
    "goal.merge": ({ id, method, confirm }) =>
      finishPullRequest(id, method, confirm),
    "goal.closePr": ({ id, confirm }) =>
      finishPullRequest(id, "close", confirm),
    "goal.closePrAndDiscard": ({ id, confirm }) => {
      const entry = find(goals, id);
      const number = entry.publish.prNumber;
      if (!number || entry.prState !== "open" || entry.status !== "active")
        throw new PreviewError("invalid-transition");
      if (confirm !== entry.prActions?.closeAndDiscard)
        throw new PreviewError("stale-confirmation");
      finishPullRequest(id, "close", entry.prActions.close!);
      methods["goal.discard"]({
        id,
        confirm: entry.ref,
        expectedHead: entry.head,
        expectedClosedPrNumber: number,
      });
      return { id: entry.id, ref: entry.ref, status: "cancelled" };
    },
    "goal.publish": ({ id, expectedHead, confirm, expectedPr }) => {
      const entry = find(goals, id);
      if (!entry.publish.enabled) throw new PreviewError("publish-disabled");
      const existingNumber = entry.publish.prNumber;
      const existingState = entry.prState;
      if (
        expectedPr !== undefined &&
        (expectedPr?.number !== existingNumber ||
          expectedPr?.state !== existingState)
      )
        throw new PreviewError("stale-confirmation");
      if (!entry.publishPreview) throw new PreviewError("publish-not-ready");
      if (expectedHead !== entry.publishPreview.expectedHead)
        throw new PreviewError("publish-stale-head");
      if (confirm !== goalPublishConfirmation(entry.ref, expectedHead))
        throw new PreviewError("confirmation-mismatch");
      const number =
        entry.prState === "closed"
          ? nextPr++
          : (entry.publish.prNumber ?? nextPr++);
      const {
        failure: _failure,
        autoMergeEnabled: _effectiveMethod,
        ...previous
      } = entry.publish;
      entry.publish = {
        ...previous,
        ...pr(number),
        state: "pr-open",
        checks: "pending",
        mergeable: "clean",
        checkRuns: [{ name: "test", state: "pending" }],
        lastCheckedAt: new Date().toISOString(),
        ...(previous.autoMerge !== "off" && {
          autoMergeEnabled: previous.autoMerge,
        }),
      };
      entry.prState = "open";
      entry.turn = {
        owner: entry.publish.autoMergeEnabled ? "ai" : "human",
        reason: {
          kind: "pr-open",
          prNumber: number,
          checks: "pending",
          autoMerge: entry.publish.autoMerge,
        },
      };
      delete entry.publishPreview;
      renewAutoMergeConfirmations(entry);
      updatePrActions(entry);
      changed([pullRequestRowId(entry)]);
      return entry.publish;
    },
    "goal.setAutoMerge": ({ id, method, confirm }) => {
      const entry = find(goals, id);
      if (!autoMergeMethods.includes(method) || !/^[a-f0-9]{64}$/.test(confirm))
        throw new PreviewError("invalid-params");
      if (entry.publish.taskPullRequests && method === "rebase")
        throw new PreviewError("merge-method-unsupported");
      if (!entry.publish.taskPullRequests && !entry.publish.enabled)
        throw new PreviewError("publish-disabled");
      if (
        entry.status !== "active" ||
        entry.prState === "closed" ||
        entry.prState === "merged"
      )
        throw new PreviewError("invalid-transition");
      if (entry.autoMergeConfirmations[method] !== confirm)
        throw new PreviewError("stale-confirmation");
      entry.publish.autoMerge = method;
      entry.publish.autoMergeSource = "goal";
      delete entry.publish.autoMergeUnavailable;
      if (entry.turn.reason.kind === "pr-open") {
        entry.turn = {
          owner: method === "off" ? "human" : "ai",
          reason: { ...entry.turn.reason, autoMerge: method },
        };
        if (method === "off") delete entry.publish.autoMergeEnabled;
        else entry.publish.autoMergeEnabled = method;
      }
      renewAutoMergeConfirmations(entry);
      updatePrActions(entry);
      changed(entry.prState === "open" ? [pullRequestRowId(entry)] : []);
      return { autoMerge: method, autoMergeSource: "goal" };
    },
    "goal.export": ({ id, confirm, expectedHead }) => {
      const entry = find(goals, id);
      const preview = entry.exportPreview;
      if (!preview || preview.from === preview.to)
        throw new PreviewError("already-exported");
      const { branch, from, to } = preview;
      if (expectedHead !== to) throw new PreviewError("stale-base");
      if (confirm !== `export-goal-branch ${entry.ref} ${to.slice(0, 12)}`)
        throw new PreviewError("confirmation-mismatch");
      preview.from = to;
      entry.timeline.unshift({
        kind: "exported",
        at: new Date().toISOString(),
        ref: null,
        proposalKind: null,
      });
      changed();
      return { id: entry.id, ref: entry.ref, branch, from, to };
    },
    "goal.updateBase": ({ id, confirm, from, to }) => {
      const entry = find(goals, id);
      if (
        from !== entry.baseUpdatePreview?.from ||
        to !== entry.baseUpdatePreview.to
      )
        throw new PreviewError("stale-base");
      if (confirm !== `update-goal-base ${entry.ref} ${to.slice(0, 12)}`)
        throw new PreviewError("confirmation-mismatch");
      entry.baseCommit = entry.head = to;
      delete entry.baseUpdatePreview;
      changed();
      return { id: entry.id, ref: entry.ref, from, to };
    },
    "workplace.stopPreview": () => ({
      runningTasks: activity().running.length,
      revision,
    }),
    "workplace.stop": ({ confirm, revision: expected }) => {
      if (expected !== revision) throw new PreviewError("stale-confirmation");
      if (confirm !== "Workplace を終える")
        throw new PreviewError("confirmation-mismatch");
      stop();
      return { stopping: true };
    },
    "environment.status": () => environment,
    "environment.buildPreview": () => ({
      confirmation: environmentConfirmation,
      key: environmentKey,
      destinations: [],
      responsibilityNotice: null,
    }),
    "environment.build": ({ confirmation }) => {
      if (confirmation !== environmentConfirmation)
        throw new PreviewError("confirmation-mismatch");
      const size = 8192;
      environment.status = {
        key: environmentKey,
        state: "current",
        hasLock: true,
        size,
      };
      environment.build = {
        state: "succeeded",
        key: environmentKey,
        cacheHit: false,
        size,
      };
      changed();
      return { state: "running", key: environmentKey };
    },
    "concierge.draft": ({ text }) => {
      const { entry } = replacementExample;
      if (
        entry.status === "failed" &&
        !entry.supersedeDraft &&
        !draftingReplacement &&
        text.startsWith(`${entry.ref} `) &&
        text.includes("短く")
      ) {
        draftingReplacement = true;
        setTimeout(() => {
          draftingReplacement = false;
          if (entry.status !== "failed") return;
          entry.supersedeDraft = {
            description: repeatDescription(
              "dt を更新し、モデルの互換性を確認する。",
              1840,
            ),
            acceptance: entry.acceptance.slice(0, 5),
            addedFiles: [],
            at: new Date().toISOString(),
          };
          changed([`failure:${entry.id}`]);
        }, 2000);
      }
      return { characters: Array.from(text).length };
    },
    "goal.get": ({ id }) => {
      const entry = find(listGoals(), id);
      for (const gate of ["task-registration", "integration"] as const)
        entry.effectivePolicies[gate] = resolveDelegation(gate, {
          goal: entry.policyOverrides[gate],
          rules: [],
          fallback: {
            policy: policy.defaults[gate] ?? "human",
            source: "default",
          },
        });
      const next = entry.nextAction;
      if (
        next?.kind === "failed" &&
        next.code === "review-concern" &&
        next.task
      )
        return {
          ...entry,
          nextAction: { ...next, task: { ...next.task, reviewFindings } },
        };
      return entry;
    },
    "task.list": ({ goalId }) => find(listGoals(), goalId).tasks,
    "task.get": ({ id }) => {
      const entry = find(tasks, id);
      const parent = find(goals, entry.goalId);
      Object.assign(entry, taskChangeFlags(entry.status, parent));
      entry.canRetry =
        entry.status === "failed" &&
        entry.retries < MAX_TASK_RETRIES &&
        parent.status !== "cancelled";
      delete entry.retryBeyondLimit;
      Object.assign(entry, retryOffer(entry, parent));
      const { prNumber, prUrl } = parent.publish;
      if (prNumber && prUrl) entry.pullRequest = { prNumber, prUrl };
      entry.effectiveIntegrationPolicy = resolveDelegation("integration", {
        task: entry.integrationPolicy,
        goal: parent.policyOverrides.integration,
        rules: policy.rules,
        fallback: {
          policy: policy.defaults.integration ?? "human",
          source: "default",
        },
        facts: { paths: entry.paths, category: entry.category },
      });
      return entry;
    },
    "hostCheck.clearInterrupted": ({ id, confirm }) => {
      const entry = blockedTasks.find(
        ({ hostCheckJob }) => hostCheckJob?.proposalId === id,
      );
      if (!entry) throw new PreviewError("invalid-transition");
      if (confirm !== `clear-interrupted-host-check ${id}`)
        throw new PreviewError("confirmation-mismatch");
      delete entry.hostCheckJob;
      changed();
      return { id };
    },
    "problem.list": ({ includeResolved }) => problems(includeResolved),
    "concierge.restart": unavailable,
    "concierge.newSession": unavailable,
    "concierge.attach": () => ({
      replay: Buffer.from(
        "Workplace preview\r\nConcierge is available as a placeholder.\r\n",
      ).toString("base64"),
    }),
    "concierge.input": () => ({}),
    "concierge.resize": () => ({}),
  };
  return methods;
}

type AnswerError = Extract<
  Methods["proposal.answerMany"]["result"][number],
  { error: unknown }
>["error"]["code"];

export class PreviewError<Code extends string = string> extends Error {
  readonly code: Code;

  constructor(code: Code) {
    super(code);
    this.code = code;
  }
}

class AnswerFailure extends PreviewError<AnswerError> {}
