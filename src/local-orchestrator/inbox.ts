import { createHash } from "node:crypto";
import { publishFailure } from "../publish/journal.ts";
import { escapeTerminalControls } from "./analysis.ts";
import type { PlannerAnswerDigestRow } from "./planner-answer-digest.ts";
import {
  defaultHumanWaitReminderStagesMs,
  defaultHumanWaitDigestTimes,
  hourMs,
  isHumanWait,
  humanWait,
  humanWaitReceipt,
  humanWaitSchedule,
  humanWaitText,
  type HumanWaitReminder,
} from "./human-wait-reminder.ts";
import {
  builtInCredentialScanner,
  credentialHoldReason,
  type CredentialScanner,
} from "./credential-scan.ts";
import { strictSources, withheldField } from "./proposal-screening.ts";
import {
  conciergeSecretTestMissing,
  conciergeSecretTestNext,
  secretTestCommand,
  shellWord,
} from "./secret-test-record.ts";
import { holdReason, researcherUnavailable } from "./operator-attention.ts";
import { MISSING_GOAL_DEPENDENCY } from "./display-text.ts";
import type { Connection, OrchestratorStore } from "./store.ts";
import { carrySourceUnverified } from "./workflow-store.ts";

export const inboxLimit = 200;
const week = 7 * 24 * 60 * 60 * 1000;
const inboxOverlapBytes = 32 * 1024;
const inboxItemOverlapBytes = 4 * 1024;
const inboxPlannerAsksBytes = 32 * 1024;
const inboxPlannerAskBytes = 16 * 1024;
const goalRecoveryHolds = [
  "usage-limit",
  "rate-limited",
  "rate-limit",
  "host-network-outage",
  "transient-stage-retry",
];

export type ConciergePlannerAskUnavailable = {
  unavailable: true;
  reason: "scan-incomplete" | "response-budget";
};

type Kind =
  | "goal-registration"
  | "goal-dependency-cancelled"
  | "goal-dependency-missing"
  | "task-registration"
  | "integration"
  | "host-check"
  | "task-failed"
  | "task-v2-held"
  | "task-v2-review"
  | "task-v2-merge"
  | "task-v2-auto-merge-sample"
  | "task-v2-already-applied"
  | "task-v2-merge-queue-notice"
  | "task-v2-advisory-notice"
  | "goal-v2-held"
  | "execution-over-budget"
  | "pr-merge"
  | "pr-auto-merge"
  | "secret-test-required"
  | "workplace-update"
  | "auth-renewal"
  | "task-succeeded"
  | "goal-completed"
  | "task-running";

export interface InboxRow {
  id: string;
  kind: Exclude<
    Kind,
    | "auth-renewal"
    | "workplace-update"
    | "secret-test-required"
    | "pr-merge"
    | "pr-auto-merge"
  >;
  at: string;
  goalId: string | null;
  workflow: "v1" | "v2" | null;
  taskId: string | null;
  goalRef: string | null;
  taskRef: string | null;
  retries: number;
  proposalId: string | null;
  executionId: string | null;
  modelText: string | null;
  resolved: 0 | 1;
  info: 0 | 1;
  code: string | null;
  holdCommandRejected: 0 | 1 | null;
  approvalRejectionReason: string | null;
  checkName: string | null;
  rejectedCount: number | null;
  rejectedPathsJson: string | null;
  missingEnvironmentRole: "Executor" | "Verification" | null;
  prNumber: number | null;
  prUrl: string | null;
  approvalCarriedFrom: string | null;
}

export interface SecretTestFact {
  variable: string;
  version: string;
  passed: boolean;
  actor?: "Concierge";
}

export interface InboxItem {
  id: string;
  kind: Kind;
  weight: "action" | "info";
  subject: {
    goalId?: string;
    taskId?: string;
    ref?: string;
    goalRef?: string;
    taskRef?: string;
    proposalId?: string;
    executionId?: string;
  };
  title: string;
  modelText?: string;
  next: string;
  /** Operator guidance when next contains a CLI command. */
  workplaceNext?: string;
  workplace?: string;
  prNumber?: number;
  prUrl?: string;
  at: string | null;
  state: "open" | "seen" | "resolved";
  recoveryWait?: true;
  reminder?: HumanWaitReminder;
}

export interface InboxSource {
  store: OrchestratorStore;
  target: string;
  secretTests?: () => readonly SecretTestFact[];
  authNotices?: (now: number) => readonly InboxItem[];
  workplaceUpdates?: (now: number) => readonly InboxItem[];
  workplaceAdmission?: () => readonly InboxItem[];
}

export interface InboxTaskMerge {
  revision: number;
  actions: { squash?: true; merge?: true };
}

export function isAgentTaskProposalHold(
  store: OrchestratorStore,
  row: InboxRow,
) {
  if (
    row.kind !== "goal-v2-held" ||
    row.code !== "pending-task-proposal" ||
    !row.proposalId
  )
    return false;
  return store.proposalAwaitsAgentApproval(row.proposalId);
}

function pendingPlannerAsk(store: OrchestratorStore, entry: InboxItem) {
  if (
    entry.kind !== "goal-v2-held" ||
    entry.state === "resolved" ||
    !entry.subject.goalId
  )
    return undefined;
  const ask = store.v2GoalPlannerAsk(entry.subject.goalId);
  if (ask && entry.id === `goal-v2-held:${ask.holdEventId}`) return ask;
}

async function conciergePlannerAsk(
  ask: NonNullable<ReturnType<typeof pendingPlannerAsk>>,
  budget: { remaining: number },
  scan?: CredentialScanner,
) {
  if (ask.status === "unavailable" || budget.remaining <= 0)
    return { unavailable: true } as const;
  const { structured } = ask;
  const source = structured
    ? {
        question: structured.question,
        options: structured.options,
        recommended: structured.recommended,
      }
    : { text: ask.text };
  const clean = (text: string) => escapeTerminalControls(text.toWellFormed());
  const summary = structured
    ? {
        question: clean(structured.question),
        options: structured.options.map(({ label, text }) => ({
          label: clean(label),
          text: clean(text),
        })),
        recommended: structured.recommended && {
          label: clean(structured.recommended.label),
          reason: clean(structured.recommended.reason),
        },
      }
    : { text: clean(ask.text) };
  const bytes = Buffer.byteLength(JSON.stringify(summary));
  if (bytes > Math.min(budget.remaining, inboxPlannerAskBytes))
    return { unavailable: true } as const;
  const sources = new Set([
    ...strictSources(source),
    ...strictSources(summary),
  ]);
  try {
    await builtInCredentialScanner(...sources);
    await scan?.(...sources);
    budget.remaining -= bytes;
    return summary;
  } catch (error) {
    const reason = credentialHoldReason(error);
    if (reason === "credential-leak") return withheldField;
    return {
      unavailable: true,
      reason,
    } satisfies ConciergePlannerAskUnavailable;
  }
}

/** The Concierge receives host summaries without operator-only diagnostics. */
export async function conciergeInbox(
  source: InboxSource,
  scan?: CredentialScanner,
) {
  let availableOverlapBytes = inboxOverlapBytes;
  const pending = projectInbox(source)
    .map((entry) => ({
      entry,
      plannerAsk: pendingPlannerAsk(source.store, entry),
    }))
    // Seen tracks delivery. An unresolved v2 decision can still need an answer.
    .filter(
      ({ entry, plannerAsk }) =>
        entry.state === "open" ||
        plannerAsk ||
        (entry.state === "seen" &&
          entry.weight === "action" &&
          (entry.kind === "task-v2-review" ||
            entry.kind === "task-v2-merge" ||
            entry.kind === "task-v2-held" ||
            entry.kind === "goal-v2-held" ||
            entry.kind === "goal-dependency-cancelled" ||
            entry.kind === "goal-dependency-missing")),
    );
  const proposals = pending.flatMap(({ entry: { kind, subject } }) => {
    if (
      !subject.proposalId ||
      (kind !== "goal-registration" && kind !== "task-registration")
    )
      return [];
    const proposal = source.store.getProposal(subject.proposalId);
    return proposal?.kind === "goal" || proposal?.kind === "task"
      ? [proposal]
      : [];
  });
  const overlapsByProposal = source.store.scopeOverlapsMany(proposals);
  const plannerAsks = new Map<
    string,
    Awaited<ReturnType<typeof conciergePlannerAsk>>
  >();
  const plannerAskBudget = { remaining: inboxPlannerAsksBytes };
  // Screen one ask at a time. Configured scans can start a subprocess.
  for (const { entry, plannerAsk } of pending) {
    if (!plannerAsk) continue;
    plannerAsks.set(
      entry.id,
      await conciergePlannerAsk(plannerAsk, plannerAskBudget, scan),
    );
  }
  return pending.map(({ entry }) => {
    const { id, kind, weight, subject, title, state, next } = entry;
    const item = {
      // Self-test item IDs derive from variable names.
      id: kind === "secret-test-required" ? kind : id,
      kind,
      weight,
      subject,
      title:
        kind === "task-failed" && title !== researcherUnavailable
          ? `Task ${subject.taskId?.slice(0, 8)} failed`
          : title,
      state,
      ...(entry.workplace && { workplace: entry.workplace }),
    };
    const plannerAsk = plannerAsks.get(id);
    if (plannerAsk)
      return {
        ...item,
        title: `Goal ${subject.goalRef ?? subject.goalId?.slice(0, 8)} は Planner の質問への人の判断待ちです`,
        next: "オペレーターが Workplace の「判断待ち」で「判断をメモに書く」を選んで回答してください。",
        plannerAsk,
      };
    if (
      kind === "goal-dependency-cancelled" ||
      kind === "goal-dependency-missing"
    )
      return { ...item, next };
    if (
      kind === "task-v2-review" ||
      kind === "task-v2-merge" ||
      kind === "task-v2-auto-merge-sample" ||
      kind === "task-v2-already-applied" ||
      kind === "task-v2-merge-queue-notice"
    )
      return {
        ...item,
        next,
        prNumber: entry.prNumber,
        ...(entry.prUrl && { prUrl: entry.prUrl }),
      };
    if (
      !subject.proposalId ||
      (kind !== "goal-registration" && kind !== "task-registration")
    )
      return item;
    const matches = overlapsByProposal.get(subject.proposalId);
    if (!matches) return item;
    const itemBudget = Math.min(availableOverlapBytes, inboxItemOverlapBytes);
    let remaining = itemBudget;
    const overlaps = [];
    for (const { goalRef, paths, omitted } of matches) {
      const summary = {
        goalRef,
        paths: [] as string[],
        omitted: omitted + paths.length,
      };
      const overhead = Buffer.byteLength(JSON.stringify(summary)) + 1;
      if (overhead > remaining) break;
      remaining -= overhead;
      for (const path of paths) {
        const bytes = Buffer.byteLength(JSON.stringify(path)) + 1;
        if (bytes > remaining) continue;
        remaining -= bytes;
        summary.paths.push(path);
        summary.omitted--;
      }
      overlaps.push(summary);
    }
    availableOverlapBytes -= itemBudget - remaining;
    return {
      ...item,
      overlaps,
      ...(overlaps.length < matches.length && {
        overlapsOmitted: matches.length - overlaps.length,
      }),
    };
  });
}

type InboxOptions = {
  includeResolved?: boolean;
  now?: number;
  limit?: number;
  taskMerges?: Map<string, InboxTaskMerge | null>;
};

export function projectInbox(source: InboxSource, options: InboxOptions = {}) {
  return source.store.workflowRead((db) =>
    db
      .transaction(() => {
        const { items, rows } = readInbox(source, options);
        return items.map((item) => {
          const wait = humanWait(db, source.store, item, rows.get(item.id));
          const receipt = wait && humanWaitReceipt(db, wait);
          if (!wait || !receipt) return item;
          return {
            ...item,
            reminder: {
              id: receipt.id,
              at: receipt.at,
              waitedMs: receipt.waitedMs,
              text: humanWaitText(db, item, wait.kind, receipt.waitedMs),
            },
          };
        });
      })
      .deferred(),
  );
}

export function remindHumanWaits(
  source: InboxSource,
  stages: readonly number[] = defaultHumanWaitReminderStagesMs,
  clock = Date.now,
) {
  const now = clock();
  const { store } = source;
  return store.observeHumanWaitReminders((db) => {
    const { items, rows } = readInbox(source, { now, limit: -1 });
    const observed = new Set<string>();
    return items.flatMap((item) => {
      const wait = humanWait(db, store, item, rows.get(item.id));
      if (!wait || observed.has(wait.key)) return [];
      observed.add(wait.key);
      const waitedMs = now - Date.parse(wait.since);
      // After downtime, issue only the latest elapsed stage.
      const stage = stages.findLastIndex((threshold) => waitedMs >= threshold);
      if (stage < 0) return [];
      const thresholdMs = stages[stage]!;
      if (humanWaitReceipt(db, wait, stage, thresholdMs)) return [];
      return [{ wait, waitedMs, thresholdMs }];
    });
  });
}

export function pendingHumanWaitReminders(source: InboxSource) {
  const { store } = source;
  return store.workflowRead((db) =>
    db
      .transaction(() => {
        const { items, rows } = readInbox(source, { limit: -1 });
        const pending = new Set<string>();
        for (const item of items) {
          const wait = humanWait(db, store, item, rows.get(item.id));
          const receipt = wait && humanWaitReceipt(db, wait);
          if (receipt?.pendingDelivery) pending.add(receipt.id);
        }
        return pending;
      })
      .deferred(),
  );
}

export function countHumanWaits(source: InboxSource) {
  return source.store.workflowRead((db) =>
    db
      .transaction(() => {
        const { items } = readInbox(source, { limit: -1 });
        return items.filter((item) => isHumanWait(source.store, item)).length;
      })
      .deferred(),
  );
}

function summarizeHumanWaits(source: InboxSource, db: Connection, now: number) {
  const { items, rows } = readInbox(source, { now, limit: -1 });
  let count = 0;
  let oldestMs: number | undefined;
  for (const item of items) {
    const row = rows.get(item.id);
    if (!isHumanWait(source.store, item)) continue;
    count++;
    const wait = humanWait(db, source.store, item, row);
    if (wait) oldestMs = Math.max(oldestMs ?? 0, now - Date.parse(wait.since));
  }
  return {
    count,
    ...(oldestMs !== undefined && {
      oldestHours: Math.floor(oldestMs / hourMs),
    }),
  };
}

export function readHumanWaitSummary(source: InboxSource, now: number) {
  return source.store.workflowRead((db) =>
    db.transaction(() => summarizeHumanWaits(source, db, now)).deferred(),
  );
}

export function collectHumanWaitDigest(
  source: InboxSource,
  slot: string,
  now: number,
  firstSince = now - 12 * hourMs,
) {
  return source.store.observeHumanWaitDigest(
    slot,
    (db) => summarizeHumanWaits(source, db, now),
    new Date(firstSince).toISOString(),
  );
}

export type HumanWaitSummary = ReturnType<typeof summarizeHumanWaits>;
export type HumanWaitDigest = HumanWaitSummary & {
  expiresAt: number;
  plannerAnswers?: readonly PlannerAnswerDigestRow[];
};

export function createHumanWaitDigestPoll(
  source: InboxSource,
  times?: () => readonly string[] | undefined,
  clock = Date.now,
) {
  let checkedMinute: number | undefined;
  let sentSlot: string | undefined;
  const readTimes = humanWaitSchedule(
    times,
    "local.json の判断待ちまとめ設定を読み取れないため、既定の時刻を使います。",
  );
  return (): HumanWaitDigest | undefined => {
    const now = clock();
    const minute = Math.floor(now / 60_000);
    if (minute === checkedMinute) return;
    const schedule = readTimes() ?? defaultHumanWaitDigestTimes;
    const date = new Date(now);
    const pad = (value: number) => String(value).padStart(2, "0");
    const slots = [-1, 0, 1]
      .flatMap((offset) => {
        const day = new Date(
          date.getFullYear(),
          date.getMonth(),
          date.getDate() + offset,
        );
        const label = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
        return schedule.map((time) => {
          const [hours, minutes] = time.split(":").map(Number);
          const at = new Date(
            day.getFullYear(),
            day.getMonth(),
            day.getDate(),
            hours,
            minutes,
          ).getTime();
          return { at, slot: `${label}T${time}` };
        });
      })
      .sort((a, b) => a.at - b.at);
    const latest = slots.findLastIndex(({ at }) => at <= now);
    const current = slots[latest];
    const next = slots[latest + 1];
    const digest =
      current &&
      next &&
      current.slot !== sentSlot &&
      now - current.at <= 3 * hourMs
        ? collectHumanWaitDigest(
            source,
            current.slot,
            now,
            slots[latest - 1]?.at,
          )
        : undefined;
    checkedMinute = minute;
    if (digest && current && next) {
      sentSlot = current.slot;
      return { ...digest, expiresAt: next.at };
    }
  };
}

function readInbox(
  {
    store,
    target,
    secretTests,
    authNotices,
    workplaceUpdates,
    workplaceAdmission,
  }: InboxSource,
  {
    includeResolved = false,
    now = Date.now(),
    limit = inboxLimit,
    taskMerges,
  }: InboxOptions = {},
) {
  const command = `agent-bootstrap --target ${shellWord(target)}`;
  const workplace = `agent-bootstrap workplace --target ${shellWord(target)}`;
  const rows = store.inboxRows(
    includeResolved,
    new Date(now - week).toISOString(),
    false,
    limit,
    taskMerges,
  );
  const cancelledDependencyGoals = new Set(
    rows.flatMap(({ kind, goalId }) =>
      kind === "goal-dependency-cancelled" && goalId ? [goalId] : [],
    ),
  );
  const dependencies = cancelledDependencyGoals.size
    ? store.goalDependenciesByGoal([...cancelledDependencyGoals])
    : undefined;
  const discardDependencyGoal = "Workplace でこの Goal を破棄してください。";
  const items = rows.map((row): InboxItem => {
    const {
      id,
      kind,
      at,
      goalId,
      taskId,
      goalRef,
      taskRef,
      proposalId,
      executionId,
    } = row;
    const ref = taskRef ?? goalRef;
    const task = taskRef ?? taskId?.slice(0, 8);

    const taskReview = kind === "task-v2-review";
    const dependencyNotice =
      kind === "goal-dependency-cancelled" ||
      kind === "goal-dependency-missing";
    const taskMerge =
      kind === "task-v2-merge" ||
      kind === "task-v2-auto-merge-sample" ||
      kind === "task-v2-already-applied" ||
      kind === "task-v2-merge-queue-notice";
    let title: string;
    let next: string;
    let workplaceNext: string | undefined;
    let needsWorkplace = false;
    let weight: InboxItem["weight"] = "action";
    switch (kind) {
      case "goal-registration":
      case "task-registration":
      case "host-check":
      case "integration": {
        const gate =
          kind === "goal-registration"
            ? "Goal registration"
            : kind === "task-registration"
              ? "Task registration"
              : kind === "host-check"
                ? "Host check"
                : "Integration";
        title = row.resolved
          ? `${gate} proposal ${proposalId?.slice(0, 8)} closed`
          : `${gate} approval waiting for ${task ? `Task ${task}` : `proposal ${proposalId?.slice(0, 8)}`}`;
        needsWorkplace =
          kind === "integration" &&
          !row.resolved &&
          !!proposalId &&
          Boolean(
            store.getProposalDetails(proposalId)?.humanReviewPaths?.length,
          );
        next =
          kind === "host-check" && !row.resolved
            ? "Open the host-check detail in Workplace to answer."
            : `${row.resolved ? "show" : "approve"} ${proposalId}`;
        break;
      }
      case "task-failed": {
        if (row.code === "actor-unavailable") {
          title = researcherUnavailable;
          next = `show ${taskId}`;
          break;
        }
        const code = escapeTerminalControls(row.code ?? "unknown");
        const count =
          code === "path-violation"
            ? `, ${row.rejectedCount ?? 0} rejected paths recorded`
            : "";
        title = `Task ${task} failed (${code}${count})`;
        next = `show ${taskId}`;
        break;
      }
      case "task-v2-held":
      case "goal-v2-held": {
        const isTask = kind === "task-v2-held";
        const subject = isTask
          ? `Task ${task}`
          : `Goal ${goalRef ?? goalId?.slice(0, 8)}`;
        const code = row.code;
        if (row.approvalRejectionReason === "evidence-unreadable") {
          title = `${subject} · 検査の承認証拠を読めません`;
          workplaceNext = "Task 詳細で残っている証拠を確認してください。";
          next = `show ${taskId}`;
          break;
        }
        if (row.approvalRejectionReason === "binding-unreadable") {
          title = `${subject} · 検査の承認に必要な構成やコミットの情報を読めません`;
          workplaceNext = "Task 詳細で保留理由と監査記録を確認してください。";
          next = `show ${taskId}`;
          break;
        }
        if (row.approvalRejectionReason === "stale-display") {
          title = `${subject} · 表示した検査の承認情報が古くなりました`;
          workplaceNext = "Task 詳細で保留理由と監査記録を確認してください。";
          next = `show ${taskId}`;
          break;
        }
        if (row.holdCommandRejected) {
          title = `${subject} が止まっています（保留コマンドが拒否されました）`;
          workplaceNext = "Task 詳細で保留理由と監査記録を確認してください。";
          next = `show ${taskId}`;
          break;
        }
        if (isTask && code === "check-approval-required") {
          title = `${subject} · 検査定義の変更`;
          workplaceNext = "Task 詳細で検査定義の変更を確認してください。";
          next = `show ${taskId}`;
          break;
        }
        if (isTask && (code === "auth-required" || code === "usage-limit")) {
          title =
            code === "auth-required"
              ? `${subject} · モデルへのログインが必要です`
              : `${subject} · モデルの使用量上限に達しました`;
          workplaceNext =
            code === "auth-required"
              ? "モデルにログインして Task を再開してください。"
              : "使用量が回復したら Task を再開してください。";
          next = `show ${taskId}`;
          break;
        }
        const agentApproval = isAgentTaskProposalHold(store, row);
        const label = holdReason(code);
        title = agentApproval
          ? `${subject} は AI による Task 提案の承認待ちです`
          : `${subject} が止まっています（${label}）`;
        if (agentApproval) weight = "info";
        workplaceNext =
          code === "executor-question"
            ? "質問に回答してください（Task 詳細で回答）。"
            : code === "merged-unbound"
              ? "Task 詳細で PR のマージ結果を確認してください。"
              : code === "merge-method-not-allowed"
                ? "Task を再開し、GitHub で許可されているもう一方のマージ方式を承認してください。"
                : agentApproval
                  ? "AI が Task 提案を確認します。"
                  : `${isTask ? "Task" : "Goal"} 詳細で理由を確認してください。`;
        next =
          code === "merge-method-not-allowed"
            ? workplaceNext
            : `show ${taskId ?? goalId}`;
        break;
      }
      case "task-v2-review":
        title =
          row.code === carrySourceUnverified
            ? `Task ${task} の引き継ぎ元を確認できません。再承認待ち (PR #${row.prNumber})`
            : `Task ${task} のレビュー待ち (PR #${row.prNumber})`;
        next = `CLI で \`agent-bootstrap task-review ${shellWord(task ?? "")} approve --merge squash\`、承認のみは \`agent-bootstrap task-review ${shellWord(task ?? "")} approve\`、修正依頼は \`agent-bootstrap task-review ${shellWord(task ?? "")} revise --note-file <path>\` を実行してください。API では \`task.review\` を使ってください。`;
        break;
      case "task-v2-already-applied":
        weight = "info";
        title =
          row.code === "empty"
            ? `Task ${task} は main との差分がないため取り下げました`
            : `Task ${task} は変更が main にあるため取り下げました`;
        next = row.prNumber
          ? "PR を開いて取り下げの理由を確認できます。"
          : "Goal で進捗を確認できます。";
        break;
      case "task-v2-merge-queue-notice":
        weight = "info";
        title = `Task ${task} はマージキューからの連続 3 回の clean rebase により、次にマージキューへ入ったときに優先されます`;
        next = "ホストが新しい先頭で検査を通し直します。";
        break;
      case "task-v2-advisory-notice": {
        weight = row.info ? "info" : "action";
        const result =
          row.code === "credential-leak"
            ? "認証情報を検出しました"
            : row.code === "scan-incomplete"
              ? "認証情報の検査を完了できませんでした"
              : row.code === "advisory-preparation-failed"
                ? "準備に失敗しました"
                : "問題が見つかりました";
        const pr = row.prNumber ? ` (PR #${row.prNumber})` : "";
        const check = row.checkName ? `「${row.checkName}」` : "";
        const code =
          row.code === "credential-leak" || row.code === "scan-incomplete"
            ? ` (${row.code})`
            : "";
        title = `Task ${task}${pr} の助言検査${check}で${result}${code}`;
        next = `show ${taskId}`;
        workplaceNext = "Task の記録で助言検査の結果を確認できます。";
        break;
      }
      case "task-v2-auto-merge-sample":
        weight = "info";
        title = row.resolved
          ? `Task ${task} の抜き取りを差し戻しました (PR #${row.prNumber})`
          : `Task ${task} の自動マージ抜き取り確認 (PR #${row.prNumber})`;
        next = "PR を開いて変更を確認できます。";
        break;
      case "task-v2-merge": {
        const carried = row.approvalCarriedFrom
          ? ` (carried from ${escapeTerminalControls(row.approvalCarriedFrom)})`
          : "";
        title = `Task ${task} の PR #${row.prNumber} のマージを承認してください${row.code === "remote-enforcement-unverified" ? " (remote-enforcement-unverified)" : ""}${carried}`;
        next = `Workplace で Task を開くか、CLI の \`agent-bootstrap task-merge ${shellWord(task ?? "")} <squash|merge>\` でホストのマージを承認できます。GitHub でのマージも可能です。`;
        break;
      }
      case "execution-over-budget":
        title = `Execution ${executionId?.slice(0, 8)} exceeded its budget`;
        next = `show-execution ${executionId}`;
        break;
      case "goal-dependency-cancelled":
        title = `${goalRef} の依存先 ${row.modelText} が取り消されました`;
        next =
          goalId &&
          dependencies?.get(goalId)?.some(({ status }) => status === "missing")
            ? discardDependencyGoal
            : "Workplace で依存を外すか、この Goal を取り消してください。";
        break;
      case "goal-dependency-missing":
        title = `${goalRef} の${MISSING_GOAL_DEPENDENCY}`;
        next = discardDependencyGoal;
        break;
      case "task-succeeded":
      case "task-running":
        weight = "info";
        title = `Task ${task} ${kind === "task-succeeded" ? "succeeded" : "started running"}`;
        next = `show ${taskId}`;
        break;
      case "goal-completed":
        weight = "info";
        title = `Goal ${goalRef ?? goalId?.slice(0, 8)} completed`;
        next = `show ${goalId}`;
        break;
    }
    return {
      id,
      kind,
      weight,
      title,
      at,
      // Active Tasks with a recorded automatic wait are already excluded by inboxRows.
      ...(kind === "goal-v2-held" &&
        goalRecoveryHolds.includes(row.code ?? "") && {
          recoveryWait: true as const,
        }),
      ...(workplaceNext && { workplaceNext }),
      ...(row.prNumber && { prNumber: row.prNumber }),
      ...(row.prUrl && { prUrl: row.prUrl }),
      ...(kind === "task-failed" && {
        workplace: "Workplace の Task 詳細で失敗と保留理由を確認してください。",
      }),
      next:
        dependencyNotice || taskReview || taskMerge
          ? next
          : needsWorkplace
            ? workplace
            : `${command} ${next}`,
      subject: {
        ...(goalId && { goalId }),
        ...(taskId && { taskId }),
        ...(ref && { ref }),
        ...(goalRef && { goalRef }),
        ...(taskRef && { taskRef }),
        ...(proposalId && { proposalId }),
        ...(executionId && { executionId }),
      },
      ...(!dependencyNotice &&
        row.modelText && {
          modelText: escapeTerminalControls(row.modelText),
        }),
      state: row.resolved ? "resolved" : "open",
    };
  });
  const checks: InboxItem[] = [];
  for (const { variable, version, passed, actor } of secretTests?.() ?? []) {
    if (passed && !includeResolved) continue;
    const key = createHash("sha256")
      .update(
        JSON.stringify(
          actor ? [variable, version, actor] : [variable, version],
        ),
      )
      .digest("hex");
    checks.push({
      id: `secret-test-required:${key}`,
      kind: "secret-test-required",
      weight: "action",
      subject: {},
      title: passed
        ? actor
          ? "Concierge secret self-test passed"
          : "Secret self-test passed"
        : actor
          ? conciergeSecretTestMissing
          : "Secret self-test required",
      next: passed
        ? `${command} inbox`
        : actor
          ? conciergeSecretTestNext
          : secretTestCommand(variable, target),
      at: null,
      state: passed ? "resolved" : "open",
    });
  }
  const pullRequests = store
    .openGoalPullRequests()
    .flatMap(({ id, ref, title, number, autoMerge, at }): InboxItem[] => {
      if (store.goalWorkflow(id) === "v2") return [];
      const record = store.goalPublishRecord(id);
      const failure = publishFailure(record);
      const paths = store.goalReviewPathsIfAvailable(id);
      const actions = store.goalPrActions(id, paths);
      if (!failure && Object.keys(actions).length === 0) return [];
      const waiting = !failure && autoMerge !== "off";
      return [
        {
          id: `pr-merge:${id}:${number}`,
          kind: waiting ? "pr-auto-merge" : "pr-merge",
          weight: "action",
          state: "open",
          subject: { goalId: id, ref, goalRef: ref },
          title: escapeTerminalControls(title),
          next: `${command} events --subject ${ref}`,
          at,
        },
      ];
    });
  const unresolvedAction = ({ weight, state }: InboxItem) =>
    weight === "action" && state !== "resolved";
  // Keep automatic waits and history behind decisions that still need action.
  const combined = [
    ...(workplaceAdmission?.() ?? []),
    ...checks.filter(unresolvedAction),
    ...pullRequests.filter(({ kind }) => kind === "pr-merge"),
    ...items.filter(unresolvedAction),
    ...(authNotices?.(now) ?? []),
    ...(workplaceUpdates?.(now) ?? []),
    ...pullRequests.filter(({ kind }) => kind === "pr-auto-merge"),
    ...items.filter((item) => !unresolvedAction(item)),
    ...checks.filter(({ state }) => state === "resolved"),
  ];
  const bounded = limit < 0 ? combined : combined.slice(0, limit);
  const seen = store.inboxSeen(bounded.map(({ id }) => id));
  return {
    rows: new Map(rows.map((row) => [row.id, row])),
    items: bounded.map((item): InboxItem =>
      item.state === "open" && seen.has(item.id)
        ? { ...item, state: "seen" }
        : item,
    ),
  };
}

export function changedInboxIds(
  previous: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
): string[] {
  return [
    ...[...current]
      .filter(([id, value]) => previous.get(id) !== value)
      .map(([id]) => id),
    ...[...previous.keys()].filter((id) => !current.has(id)),
  ];
}

export function inboxSnapshot(items: readonly InboxItem[]) {
  return new Map(items.map((item) => [item.id, JSON.stringify(item)]));
}

export function formatInboxItem(item: InboxItem): string {
  const { goalId, taskId, goalRef, taskRef, proposalId, executionId } =
    item.subject;
  const ids = [
    goalRef ?? goalId?.slice(0, 8),
    taskRef ?? taskId?.slice(0, 8),
    proposalId?.slice(0, 8),
    executionId?.slice(0, 8),
  ]
    .filter(Boolean)
    .join(" ");
  // Model text goes last and quoted, so it never sits next to the host's command.
  const model = item.modelText
    ? ` | untrusted model text: "${item.modelText.replaceAll('"', '\\"')}"`
    : "";
  const workplace = item.workplace ? `  ${item.workplace}\n` : "";
  const link = item.prUrl ? ` | ${item.prUrl}` : "";
  const reminder = item.reminder ? `  ${item.reminder.text}\n` : "";
  return `[${item.weight}] ${item.kind} ${item.state}${ids ? ` ${ids}` : ""} | ${item.title}${link} | ${item.next}${model}\n${workplace}${reminder}`;
}
