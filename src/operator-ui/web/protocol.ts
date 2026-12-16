import { acceptedUnknownVerdictRefLimit } from "../../local-orchestrator/review-criteria.ts";
import type { ConciergeLifecycleStatus } from "../../local-orchestrator/concierge-recycle.ts";
import type {
  ConciergeDraftFailureReason,
  ConciergeNoticeCode,
} from "../../local-orchestrator/concierge-terminal.ts";
import {
  isConciergeRefusalReason,
  type ConciergeRefusalReason,
} from "../../local-orchestrator/concierge-refusals.ts";
import type {
  HandoffDue,
  MemoryEntry,
  MemoryPut,
  MemoryQuery,
  MemoryReceipt,
  MemorySearchResult,
} from "../../local-orchestrator/memory.ts";
import { INSTRUCTION_LAYER_MAX_BYTES } from "../../instruction-layer-limits.ts";
import {
  isOutputLanguage,
  type OutputLanguage,
} from "../../output-language.ts";
import type {
  DeviceRegistry,
  PushSettings,
  PushSubscription,
} from "../push/devices.ts";
import type { PushResult } from "../push/send.ts";
import { isBunProfile, ROLE_PROFILES } from "../../sandbox-profiles.ts";
import type { PlannerAskReference } from "../../local-orchestrator/store.ts";
import type {
  AdoptedDecisionRule,
  DecisionSnapshot,
  ScopeDecisionTarget,
} from "../../local-orchestrator/decision-history.ts";
import {
  decisionAskCardMismatch,
  decisionAskCardSchema,
  type DecisionAskCard,
} from "../../local-orchestrator/decision-ask-card.ts";
import type { GoalPublishMethods } from "../../publish/protocol.ts";
import {
  plannerStructuredAskMismatch,
  plannerStructuredAskSchema,
} from "../../local-orchestrator/planner-answer.ts";
import { matchesAnswer } from "../../local-orchestrator/policy-answer-schema.ts";
import { legacyRecordsOnV2Message } from "../../local-orchestrator/operator-attention.ts";
export {
  aiPending,
  countYourTurn,
  goalListGroup,
  groupProblems,
  pendingDecisions,
} from "../../local-orchestrator/operator-attention.ts";
import type {
  DelegationRule,
  EffectivePolicy,
  GoalPolicy,
  PolicyInvariant,
  RuleGate,
  TaskPolicy,
  RuleConditions,
} from "../../local-orchestrator/delegation.ts";
import type {
  Gate,
  Policy,
  PolicyGate,
} from "../../local-orchestrator/model.ts";
import type {
  hostCheckRequestDisplay,
  readOperatorGoal,
  readOperatorGoalList,
  TaskSupersedePreview,
} from "../../local-orchestrator/operator-api.ts";
import type {
  GoalDiscardBinding,
  OrchestratorStore,
  TaskSupersedeSource,
} from "../../local-orchestrator/store.ts";
import type { WorkplaceEnvironment } from "../../local-orchestrator/workplace-environment.ts";
import type {
  goalStatuses,
  operatorInbox,
  operatorProposal,
  operatorActivity,
  operatorNow,
  operatorStatus,
  operatorTaskList,
  readOperatorProblems,
  readOperatorTask,
  RecentGoalEvents,
} from "../../local-orchestrator/operator-read.ts";
export type {
  GoalTimeline,
  GoalTimelineEntry,
  RecentGoalEvents,
} from "../../local-orchestrator/operator-read.ts";
import {
  credentialMaskMarker,
  isWithheld as withheld,
  proposalField,
  proposalMaskableFields,
} from "../../local-orchestrator/proposal-screening.ts";
import type {
  PanelAnswer,
  PanelAnswerResult,
} from "../../local-orchestrator/proposal-answer.ts";

import type {
  ProposalFiles,
  ProposalFileDiff,
  ProposalFileContent,
} from "../../local-orchestrator/proposal-files.ts";
export type { ProposalFiles, ProposalFileDiff, ProposalFileContent };

export const scopeGrowthLabels = {
  deletion: "削除",
  "executable-mode": "実行モード変更",
  "environment-key": "環境の鍵ファイル",
  "human-review": "人の確認対象",
  protected: "保護ファイル",
  "many-grants": "付与が多数",
  "goal-scope-outside": "Goal の範囲外",
  "unmarked-uniform-gate": "印のない一律ゲート",
} satisfies Record<
  NonNullable<ProposalFiles["files"][number]["scopeGrant"]>[number],
  string
>;

function validScopeCategories(value: unknown) {
  const categories = Object.keys(scopeGrowthLabels);
  return (
    Array.isArray(value) &&
    value.length <= categories.length &&
    new Set(value).size === value.length &&
    value.every((category: unknown) => choice(category, categories))
  );
}

type HostProposal = NonNullable<Awaited<ReturnType<typeof operatorProposal>>>;
type IntegrationProposal = Extract<HostProposal, { kind: "integration" }>;
export type HostCheckProposal = Omit<
  Extract<HostProposal, { kind: "host-check" }>,
  "maskedFields"
>;
export type ReviewableProposal = Exclude<Proposal, HostCheckProposal>;
export type Proposal =
  | Exclude<HostProposal, { kind: "integration" | "host-check" }>
  | HostCheckProposal
  | (Omit<IntegrationProposal, "modelText"> & {
      modelText: Omit<IntegrationProposal["modelText"], "verdict"> & {
        verdict: "pass" | "concern";
      };
    });
type Repository = { project: string; repositoryPath: string };
export type Status = ReturnType<typeof operatorStatus> &
  (Repository | { project?: never; repositoryPath?: never });
export type GoalSummary = Awaited<
  ReturnType<typeof readOperatorGoalList>
>[number];
export type GoalDetail = NonNullable<
  Awaited<ReturnType<typeof readOperatorGoal>>
>;
export type Activity = ReturnType<typeof operatorActivity> & {
  handoffDue?: HandoffDue;
  concierge?: ConciergeLifecycleStatus;
};
type RunningActivityRow = Activity["running"][number];
export type SlowExecution = NonNullable<RunningActivityRow["slow"]>;
export type ActivityRow = Activity["queued"][number] & {
  slow?: RunningActivityRow["slow"];
};
export type TaskSummary = NonNullable<
  ReturnType<typeof operatorTaskList>
>[number];
export type TaskDetail = NonNullable<
  Awaited<ReturnType<typeof readOperatorTask>>
> & {
  hostCheckRequest?: Awaited<ReturnType<typeof hostCheckRequestDisplay>>;
};
export type VerificationRound = TaskDetail["verificationRounds"][number];
export type TaskTimelineAttempt = TaskDetail["timeline"]["attempts"][number];
export type TaskTimelineEntry = TaskTimelineAttempt["events"][number];
export type ExecutorFailure = NonNullable<TaskDetail["executorFailure"]>;
export type Problem = Awaited<ReturnType<typeof readOperatorProblems>>[number];
export type { ReviewFindings } from "../../local-orchestrator/operator-read.ts";
export type DecisionCardOption = {
  text: string;
  result: string;
  chips?: readonly string[];
  recommended?: boolean;
};

export type DecisionCardData = {
  stops: string;
  reason: string;
} & (
  | { kind: "technical-limit"; options: readonly DecisionCardOption[] }
  | {
      kind: "limit-approval";
      limit: string;
      options: readonly DecisionCardOption[];
    }
  | { kind: "human-only"; work: string; instructions: string }
);

export type PanelInboxItem = ReturnType<typeof operatorInbox>[number] & {
  decisionCard?: DecisionCardData;
  /** Ordinal for this request, based on previous approvals of the same check. */
  hostCheckApprovalCount?: number;
};
export type AnswerableProposal = Extract<
  PanelInboxItem,
  { answer: unknown }
>["answer"];

export type PolicySettings = ReturnType<OrchestratorStore["policySettings"]>;
export type AgentDecision = ReturnType<
  OrchestratorStore["decisionHistory"]
>[number];
export type SettingsReceipt = { ok: true };
const conciergeActionGroups = ["recovery", "planning", "answers"] as const;
export type ConciergeActionGroup = (typeof conciergeActionGroups)[number];

export interface ConciergeActionRecord {
  id: string;
  at: string;
  action: "task.retry" | "task.withdraw" | "task.supersede";
  taskId: string;
  taskRef: string | null;
  goalId: string;
  goalRef: string | null;
  title: string;
  basis: "operator-request" | "own-judgement";
  reason: string;
  outcome: "ok" | "denied" | "error" | "pending";
  code: string | null;
  /** Why the host left the action to the operator. */
  refusal?: ConciergeRefusalReason;
}

export interface ConciergeActionsView {
  state: {
    enabled: boolean;
    groups: ConciergeActionGroup[];
    source: "local" | "workplace" | null;
    at: string | null;
    stoppedGroups?: ConciergeActionGroup[];
  };
  actions: ConciergeActionRecord[];
  workflowEvents?: { kind: string; at: string; ref: string | null }[];
}

type StoredProjectInstructions = NonNullable<
  ReturnType<OrchestratorStore["getProjectInstructions"]>
>;
export type ProjectInstructions =
  | (StoredProjectInstructions & { withheld?: never })
  | (Omit<StoredProjectInstructions, "text"> & {
      withheld: true;
      text?: never;
    });

type ProjectInstructionsReceipt = StoredProjectInstructions & {
  warning?: string;
};

export const gateLabels: Record<Gate, string> = {
  "goal-registration": "Goal の登録",
  "task-registration": "Task の登録",
  integration: "統合",
  "host-check": "ホスト検査",
};

export const invariantLabels: Record<PolicyInvariant, string> = {
  "host-check": "ホスト検査は操作画面で人が判断します。",
  "human-review-paths": "指定されたパスの変更は操作画面で人が判断します。",
  "integration-verification": "検証に合格していない統合は人が判断します。",
  "integration-symlinks":
    "シンボリックリンクの変更を含む統合は人が判断します。",
  "integration-symlink-evidence":
    "シンボリックリンクの確認記録がない統合は人が判断します。",
  "integration-protected-paths": "保護パスの変更を含む統合は人が判断します。",
  "integration-review":
    "統合を AI に任せるにはレビューに合格している必要があります。",
  "concierge-proposal": "Concierge の提案は人が判断します。",
  "scope-exception": "Goal の範囲外に関わる変更は人が判断します。",
  "policy-loosening": "モデルからの委任拡大は人の承認が必要です。",
  "operator-commands":
    "Goal を取り消す操作とブランチのエクスポートはオペレーターが行います。",
};

export function settingLabel(setting: EffectivePolicy): string {
  switch (setting.source) {
    case "invariant":
      return setting.invariant
        ? invariantLabels[setting.invariant]
        : "固定条件";
    case "rule":
      return `ルール「${setting.ruleName ?? setting.ruleId ?? "—"}」`;
    case "operator-task":
      return "この Task の設定";
    case "operator-goal":
      return "この Goal の設定";
    case "task":
      return "Task 提案のポリシー";
    case "goal":
      return "Goal 提案のポリシー";
    case "request":
      return "提案のポリシー";
    case "default":
      return "全体の既定値";
  }
}

export function orderedRules(rules: readonly DelegationRule[]) {
  return rules.map(
    ({ id, name, gate, action, enabled, conditions }, order) => ({
      id,
      name,
      gate,
      action,
      enabled,
      conditions,
      order,
    }),
  );
}

export function moveRule(
  rules: readonly DelegationRule[],
  index: number,
  offset: -1 | 1,
) {
  const next = [...rules];
  const neighbor = index + offset;
  const first = next[index];
  const second = next[neighbor];
  if (first && second) {
    next[index] = second;
    next[neighbor] = first;
  }
  return orderedRules(next);
}

function conditionsEqual(a: RuleConditions, b: RuleConditions) {
  const sorted = (conditions: RuleConditions) =>
    Object.entries(conditions)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => [
        key,
        Array.isArray(value) ? [...value].sort() : value,
      ]);
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

export function ruleChangeCanWiden(
  before: readonly DelegationRule[],
  after: readonly DelegationRule[],
) {
  for (const prior of before) {
    const next = after.find(({ id }) => id === prior.id);
    if (!prior.enabled || prior.action !== "human") continue;
    if (
      !next?.enabled ||
      next.action !== "human" ||
      next.gate !== prior.gate ||
      !conditionsEqual(next.conditions, prior.conditions)
    )
      return true;
    if (
      before.some((agent) => {
        if (
          !agent.enabled ||
          agent.action !== "agent" ||
          agent.gate !== prior.gate ||
          agent.order < prior.order
        )
          return false;
        const updated = after.find(({ id }) => id === agent.id);
        return (
          updated?.enabled &&
          updated.action === "agent" &&
          updated.gate === prior.gate &&
          updated.order < next.order
        );
      })
    )
      return true;
  }
  return after.some((next) => {
    if (!next.enabled || next.action !== "agent") return false;
    const prior = before.find(({ id }) => id === next.id);
    return (
      !prior?.enabled ||
      prior.action !== "agent" ||
      prior.gate !== next.gate ||
      !conditionsEqual(prior.conditions, next.conditions)
    );
  });
}

type SupersedeParams = { id: string } & Parameters<
  OrchestratorStore["previewSupersedeTask"]
>[1];

export type BridgeAuth = "token" | "device";
export type PairedDevice = ReturnType<DeviceRegistry["list"]>[number] & {
  current: boolean;
};

export interface Methods extends GoalPublishMethods {
  "device.list": { params: Record<string, never>; result: PairedDevice[] };
  "device.revoke": { params: { id: string }; result: Record<string, never> };
  "device.pairingCode": {
    params: Record<string, never>;
    result: ReturnType<DeviceRegistry["issuePairingCode"]>;
  };
  "push.config": {
    params: Record<string, never>;
    result: { vapidPublicKey: string };
  };
  "push.subscribe": { params: PushSubscription; result: Record<string, never> };
  "push.unsubscribe": {
    params: Record<string, never>;
    result: Record<string, never>;
  };
  "push.settings": {
    params: { id: string } & PushSettings;
    result: Record<string, never>;
  };
  "push.test": {
    params: Record<string, never>;
    result: { result: PushResult };
  };
  status: { params: Record<string, never>; result: Status };
  "concierge.actions": {
    params: Record<string, never>;
    result: ConciergeActionsView;
  };
  "concierge.stopActions": {
    params: Record<string, never>;
    result: { stopped: boolean };
  };
  "memory.search": { params: MemoryQuery; result: MemorySearchResult };
  "memory.get": { params: { key: string }; result: MemoryEntry | null };
  "memory.put": { params: MemoryPut; result: MemoryReceipt };
  "memory.delete": {
    params: { key: string; expectedVersion: number };
    result: MemoryReceipt;
  };
  "memory.markSeen": {
    params: { key: string; expectedVersion: number; deleted?: true };
    result: { ok: true };
  };
  "settings.getProjectInstructions": {
    params: Record<string, never>;
    result: ProjectInstructions | null;
  };
  "settings.setProjectInstructions": {
    params: { text: string; expectedVersion: number };
    result: ProjectInstructionsReceipt;
  };
  "settings.getOutputLanguage": {
    params: Record<string, never>;
    result: ReturnType<OrchestratorStore["outputLanguageSettings"]>;
  };
  "settings.setOutputLanguage": {
    params: { language: OutputLanguage | null };
    result: SettingsReceipt;
  };
  "policy.get": { params: Record<string, never>; result: PolicySettings };
  "policy.setDefault": {
    params: { gate: PolicyGate; policy: Policy; bindsScopeGrowth?: boolean };
    result: SettingsReceipt;
  };
  "policy.getScopeGrowth": {
    params: { goalId?: string };
    result: ReturnType<OrchestratorStore["scopeGrowthSettings"]>;
  };
  "policy.setScopeGrowth": {
    params: { goalId?: string; scopeGrowth: "on" | "off" };
    result: SettingsReceipt;
  };
  "policy.setRules": {
    params: { rules: DelegationRule[]; expectedRevision?: string };
    result: SettingsReceipt;
  };
  "goal.clearBoundaryHold": {
    params: { id: string };
    result: SettingsReceipt;
  };
  "goal.editNote": {
    params: {
      id: string;
      version: number;
      answeredAsk?: PlannerAskReference;
      selectedLabel?: string | null;
      edit:
        | { purpose: string; acceptance: readonly string[] }
        | {
            text: string;
            change: "implementation" | "specification" | "scope";
          };
    };
    result: SettingsReceipt;
  };
  "goal.setPolicy": {
    params: {
      goalId: string;
      gate: RuleGate;
      value: GoalPolicy;
      expected?: GoalPolicy;
      bindsScopeGrowth?: boolean;
    };
    result: SettingsReceipt;
  };
  "task.setIntegrationPolicy": {
    params: { taskId: string; value: TaskPolicy; expected?: TaskPolicy };
    result: SettingsReceipt;
  };
  "decision.history": { params: { limit?: number }; result: AgentDecision[] };
  "decision.humanHistory": {
    params: Record<string, never>;
    result: DecisionSnapshot;
  };
  "decision.markReviewCorrectionsSeen": {
    params: { through: string };
    result: Record<string, never>;
  };
  "decision.reviewCandidate": {
    params: { id: string; decision: "adopt" | "reject" };
    result: Record<string, never>;
  };
  "decision.adoptedRules": {
    params: Record<string, never>;
    result: AdoptedDecisionRule[];
  };
  "decision.removeRule": {
    params: { id: string };
    result: Record<string, never>;
  };
  "decision.declineScope": {
    params: { target: ScopeDecisionTarget; destination: string };
    result: Record<string, never>;
  };
  "decision.askBack": {
    params: {
      kind: "goal" | "task";
      id: string;
      questionId: string;
      note?: string;
    };
    result: { queued: true };
  };
  "inbox.list": {
    params: { includeResolved?: boolean };
    result: PanelInboxItem[];
  };
  "inbox.subscribe": {
    params: Record<string, never>;
    result: { subscribed: true };
  };
  "inbox.markSeen": { params: { ids: string[] }; result: { marked: number } };
  "inbox.returnSample": {
    params: { id: string };
    result: Record<string, never>;
  };
  "proposal.get": { params: { id: string }; result: Proposal };
  "proposal.files": { params: { id: string }; result: ProposalFiles };
  "proposal.fileDiff": {
    params: { id: string; path: string };
    result: ProposalFileDiff;
  };
  "proposal.fileContent": {
    params: { id: string; path: string };
    result: ProposalFileContent;
  };
  "proposal.answer": {
    params: PanelAnswer;
    result: Extract<PanelAnswerResult, { ok: true }>;
  };
  "proposal.answerMany": {
    params: {
      answers: Omit<
        PanelAnswer,
        "approvalDigest" | "acknowledgeExposure" | "integrateOnPass"
      >[];
    };
    result: PanelAnswerResult[];
  };
  "goal.list": {
    params: { status?: (typeof goalStatuses)[number] };
    result: GoalSummary[];
  };
  "activity.get": {
    params: Record<string, never>;
    result: Activity;
  };
  "activity.subscribe": {
    params: Record<string, never>;
    result: { subscribed: true };
  };
  "task.answerQuestion": {
    params: {
      id: string;
      revision: number;
      questionId: string;
      text: string;
      selectedLabel?: string | null;
    };
    result: NonNullable<
      ReturnType<OrchestratorStore["operatorAnswerExecutorQuestion"]>
    >;
  };
  "task.answerHostCheck": {
    params: {
      taskId: string;
      revision: number;
      decision: "approve" | "reject";
      approvalDigest: string;
      acknowledgeExposure: boolean;
    };
    result: ReturnType<OrchestratorStore["answerV2HostCheck"]>;
  };
  "task.merge": {
    params: {
      id: string;
      revision: number;
      method: "squash" | "merge";
      reviewDigest: string;
    };
    result: ReturnType<OrchestratorStore["operatorV2TaskMerge"]>;
  };
  "task.review": {
    params: { id: string; revision: number } & (
      | { action: "revise"; note: string }
      | { action: "approve"; merge?: never; reviewDigest?: never }
      | { action: "approve"; merge: "squash" | "merge"; reviewDigest: string }
      | {
          action:
            | "withdraw"
            | "resume"
            | "accept-merged"
            | "close-as-withdrawn"
            | "approve-checks"
            | "reject-checks";
          note?: never;
        }
    );
    result: ReturnType<OrchestratorStore["operatorV2TaskAction"]>;
  };
  "task.retry": {
    params: { id: string; expectedRetries: number; note?: string } & (
      | { beyondLimit: true; confirm: string }
      | { beyondLimit?: never; confirm?: never }
    );
    result: Awaited<ReturnType<OrchestratorStore["retryTask"]>>;
  };
  "task.withdrawPreview": {
    params: { id: string };
    result: ReturnType<OrchestratorStore["previewWithdrawTask"]>;
  };
  "task.withdraw": {
    params: { id: string; confirm: string; revision: string };
    result: ReturnType<OrchestratorStore["withdrawTask"]>;
  };
  "task.supersedePreview": {
    params: SupersedeParams;
    result: TaskSupersedePreview;
  };
  "task.supersede": {
    params: SupersedeParams & {
      confirm: string;
      revision: string;
      source?: TaskSupersedeSource;
    };
    result: Awaited<ReturnType<OrchestratorStore["supersedeTask"]>>;
  };
  "goal.retryDecomposition": {
    params: { id: string };
    result: ReturnType<OrchestratorStore["retryGoalDecomposition"]>;
  };
  "goal.releaseDependency": {
    params: { id: string; dependencyId: string };
    result: { ok: true };
  };
  "goal.discard": {
    params: { id: string; confirm: string } & (
      | {
          expectedHead?: never;
          expectedClosedPrNumber?: never;
          withoutPr?: never;
        }
      | ({ expectedHead: string | null } & GoalDiscardBinding)
    );
    result: { id: string; ref: string; status: "discarding" | "cancelled" };
  };
  "goal.export": {
    params: { id: string; confirm: string; expectedHead: string };
    result: {
      id: string;
      ref: string;
      branch: string;
      from: string | null;
      to: string;
    };
  };
  "goal.updateBase": {
    params: { id: string; confirm: string; from: string; to: string };
    result: { id: string; ref: string; from: string; to: string };
  };
  "workplace.now": {
    params: { since?: string };
    result: ReturnType<typeof operatorNow>;
  };
  "workplace.stopPreview": {
    params: Record<string, never>;
    result: { runningTasks: number; revision: string };
  };
  "workplace.stop": {
    params: { confirm: string; revision: string };
    result: { stopping: true };
  };
  "environment.status": {
    params: Record<string, never>;
    result: Awaited<ReturnType<WorkplaceEnvironment["status"]>>;
  };
  "environment.buildPreview": {
    params: Record<string, never>;
    result: Awaited<ReturnType<WorkplaceEnvironment["preview"]>>;
  };
  "environment.build": {
    params: { confirmation: string };
    result: Awaited<ReturnType<WorkplaceEnvironment["start"]>>;
  };
  "concierge.draft": {
    params: { text: string };
    result: { characters: number; queued?: boolean };
  };
  "goal.get": { params: { id: string }; result: GoalDetail };
  "goal.recent": { params: Record<string, never>; result: RecentGoalEvents };
  "task.list": { params: { goalId: string }; result: TaskSummary[] };
  "task.get": { params: { id: string }; result: TaskDetail };
  "hostCheck.clearInterrupted": {
    params: { id: string; confirm: string };
    result: { id: string };
  };
  "problem.list": { params: { includeResolved?: boolean }; result: Problem[] };
  "concierge.restart": { params: Record<string, never>; result: object };
  "concierge.newSession": { params: Record<string, never>; result: object };
  "concierge.attach": {
    params: Record<string, never>;
    result: {
      replay: string;
      status?: "terminal-restarting" | "terminal-unavailable" | "terminal-idle";
    };
  };
  "concierge.input": { params: { data: string }; result: object };
  "concierge.resize": {
    params: { cols: number; rows: number };
    result: object;
  };
}

export type Push =
  | {
      method: "bridge.ready";
      params: { allowHostChecks: boolean; auth: BridgeAuth };
    }
  | { method: "activity.changed"; params: Record<string, never> }
  | { method: "inbox.changed"; params: { ids: string[] } }
  | { method: "concierge.output"; params: { data: string } }
  | { method: "concierge.exit"; params: { exitCode: number | null } }
  | {
      method: "concierge.notice";
      params: {
        code: ConciergeNoticeCode;
        reason?: ConciergeDraftFailureReason;
      };
    };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function keys(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function plainText(value: unknown): value is string {
  return (
    typeof value === "string" && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
  );
}

function multilineText(value: unknown): value is string {
  return typeof value === "string" && value.split("\n").every(plainText);
}

function token(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.test(value);
}

function count(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}

const proposalBindingKeys = ["id", "digest", "diffDigest", "base", "candidate"];
const proposalFileKeys = [
  "path",
  "status",
  "binary",
  "symlink",
  "oldMode",
  "newMode",
];
const proposalTextFlags = ["crlf", "invalidUtf8"];

function validProposalTextFlags(value: Record<string, unknown>) {
  return proposalTextFlags.every(
    (flag) => value[flag] === undefined || value[flag] === true,
  );
}
const proposalFileMetadataKeys = [
  "renamedFrom",
  "renamedTo",
  "oldSize",
  "newSize",
];

function validProposalBinding(value: Record<string, unknown>) {
  const { id, digest, diffDigest, base, candidate } = value;
  return (
    token(id, /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/) &&
    token(digest, /^[a-f0-9]{64}$/) &&
    token(diffDigest, /^[a-f0-9]{64}$/) &&
    token(base, /^[a-f0-9]{40}$/) &&
    token(candidate, /^[a-f0-9]{40}$/)
  );
}

function validProposalPath(value: unknown): value is string {
  return (
    plainText(value) &&
    value.length > 0 &&
    value.isWellFormed() &&
    !/\p{Default_Ignorable_Code_Point}/u.test(value) &&
    new TextEncoder().encode(value).length <= 4096
  );
}

function validProposalFile(value: Record<string, unknown>) {
  return (
    choice(value.status, ["added", "deleted", "modified", "type-changed"]) &&
    typeof value.binary === "boolean" &&
    typeof value.symlink === "boolean" &&
    choice(value.oldMode, ["000000", "100644", "100755", "120000"]) &&
    choice(value.newMode, ["000000", "100644", "100755", "120000"])
  );
}

function validProposalFileMetadata(value: Record<string, unknown>) {
  return (
    (value.renamedFrom === undefined ||
      (value.status === "added" && validProposalPath(value.renamedFrom))) &&
    (value.renamedTo === undefined ||
      (value.status === "deleted" && validProposalPath(value.renamedTo))) &&
    (value.oldSize === undefined ||
      (value.binary === true &&
        value.status !== "added" &&
        count(value.oldSize))) &&
    (value.newSize === undefined ||
      (value.binary === true &&
        value.status !== "deleted" &&
        count(value.newSize)))
  );
}

function validProposalFileText(value: unknown) {
  return (
    withheld(value) ||
    (typeof value === "string" &&
      value.isWellFormed() &&
      !/\p{Default_Ignorable_Code_Point}/u.test(value) &&
      plainText(value.replace(/[\t\n]/g, "")))
  );
}

export function isProposalFiles(value: unknown): value is ProposalFiles {
  return (
    record(value) &&
    keys(value, [...proposalBindingKeys, "kind", "files", "omitted"]) &&
    validProposalBinding(value) &&
    choice(value.kind, ["integration", "host-check"]) &&
    count(value.omitted) &&
    Array.isArray(value.files) &&
    count(value.files.length, 0, 2000) &&
    value.files.every(
      (file: unknown) =>
        record(file) &&
        keys(file, [
          ...proposalFileKeys,
          ...proposalFileMetadataKeys,
          "added",
          "removed",
          "outOfScope",
          "humanReview",
          "scopeGrant",
          "withheld",
          "escapedPath",
        ]) &&
        validProposalFile(file) &&
        validProposalFileMetadata(file) &&
        typeof file.outOfScope === "boolean" &&
        typeof file.humanReview === "boolean" &&
        (file.scopeGrant === undefined ||
          validScopeCategories(file.scopeGrant)) &&
        (file.binary
          ? file.added === null && file.removed === null
          : count(file.added) && count(file.removed)) &&
        (file.withheld === true
          ? withheld(file.path) &&
            file.scopeGrant === undefined &&
            file.escapedPath === undefined &&
            file.renamedFrom === undefined &&
            file.renamedTo === undefined &&
            file.oldSize === undefined &&
            file.newSize === undefined
          : file.withheld === undefined &&
            validProposalPath(file.path) &&
            (file.escapedPath === undefined ||
              (file.escapedPath === true && /\\u[0-9a-f]{4}/.test(file.path)))),
    )
  );
}

export function isProposalFileDiff(value: unknown): value is ProposalFileDiff {
  return (
    record(value) &&
    keys(value, [
      ...proposalBindingKeys,
      ...proposalFileKeys,
      ...proposalTextFlags,
      ...proposalFileMetadataKeys,
      "oldTarget",
      "newTarget",
      "patch",
      "patchBytes",
      "truncated",
      "masked",
    ]) &&
    validProposalBinding(value) &&
    validProposalFile(value) &&
    validProposalFileMetadata(value) &&
    validProposalPath(value.path) &&
    (value.oldTarget === undefined ||
      (value.symlink === true &&
        value.status !== "added" &&
        validProposalFileText(value.oldTarget))) &&
    (value.newTarget === undefined ||
      (value.symlink === true &&
        value.status !== "deleted" &&
        validProposalFileText(value.newTarget))) &&
    validProposalFileText(value.patch) &&
    validProposalTextFlags(value) &&
    count(value.patchBytes) &&
    typeof value.truncated === "boolean" &&
    typeof value.masked === "boolean"
  );
}

export function isProposalFileContent(
  value: unknown,
): value is ProposalFileContent {
  return (
    record(value) &&
    keys(value, [
      ...proposalBindingKeys,
      ...proposalFileKeys,
      ...proposalTextFlags,
      "tooLarge",
      "size",
      "content",
      "truncated",
      "masked",
      "changedLines",
    ]) &&
    validProposalBinding(value) &&
    validProposalFile(value) &&
    validProposalPath(value.path) &&
    count(value.size) &&
    validProposalTextFlags(value) &&
    (value.tooLarge === undefined ||
      (value.tooLarge === true &&
        withheld(value.content) &&
        count(value.size, 8 * 1024 * 1024 + 1))) &&
    typeof value.truncated === "boolean" &&
    typeof value.masked === "boolean" &&
    Array.isArray(value.changedLines) &&
    count(value.changedLines.length, 0, 20_000) &&
    (value.binary || value.status === "deleted"
      ? value.content === null && value.changedLines.length === 0
      : validProposalFileText(value.content) &&
        value.changedLines.every(
          (line: unknown, index, lines) =>
            count(line, 1) && (index === 0 || Number(line) > lines[index - 1]),
        ))
  );
}

function validRetryOffer(
  value: Record<string, unknown>,
  eligible: boolean,
  expectedRetries?: unknown,
) {
  if (!Object.hasOwn(value, "retryBeyondLimit")) return true;
  const offer = value.retryBeyondLimit;
  if (!eligible || !record(offer)) return false;
  const { limit, retries, overrides, overrideLimit } = offer;
  return (
    keys(offer, ["limit", "retries", "overrides", "overrideLimit"]) &&
    typeof limit === "number" &&
    count(limit, 1) &&
    typeof overrideLimit === "number" &&
    count(overrideLimit, 1) &&
    count(limit + overrideLimit) &&
    count(retries, limit, limit + overrideLimit - 1) &&
    count(overrides, 0, overrideLimit - 1) &&
    (expectedRetries === undefined || retries === expectedRetries)
  );
}

export function validRetryOffers(method: keyof Methods, value: unknown) {
  const validGoal = (goal: unknown) => {
    if (!record(goal)) return false;
    const next = goal.nextAction;
    if (!record(next) || next.kind !== "failed") return true;
    if (Object.hasOwn(next, "next") && !plainText(next.next)) return false;
    if (next.task === null || next.task === undefined) return true;
    const { task } = next;
    return (
      record(task) &&
      choice(task.status, taskStatuses) &&
      (record(goal.publish) && goal.publish.taskPullRequests === true
        ? !Object.hasOwn(task, "retry") && noLegacyTaskActions(task)
        : typeof task.canWithdraw === "boolean" &&
          typeof task.canSupersede === "boolean" &&
          (!Object.hasOwn(task, "supersedeDraft") ||
            (task.status === "failed" &&
              task.canSupersede &&
              task.supersedeDraft === true)) &&
          validRetryOffer(
            task,
            task.retry === null && goal.status !== "cancelled",
          )) &&
      (!Object.hasOwn(task, "failedAt") ||
        (typeof task.failedAt === "string" &&
          token(
            task.failedAt,
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
          ) &&
          Number.isFinite(Date.parse(task.failedAt))))
    );
  };
  switch (method) {
    case "goal.list":
      return Array.isArray(value) && value.every(validGoal);
    case "goal.get":
      return validGoal(value);
    case "task.get":
      return (
        record(value) &&
        validRetryOffer(
          value,
          value.status === "failed" &&
            value.canRetry === false &&
            count(value.retries),
          value.retries,
        )
      );
    case "problem.list":
      return (
        Array.isArray(value) &&
        value.every(
          (problem: unknown) =>
            record(problem) &&
            validRetryOffer(
              problem,
              (problem.kind === "task-failed" ||
                problem.kind === "path-violation") &&
                problem.canRetry === false &&
                count(problem.expectedRetries),
              problem.expectedRetries,
            ),
        )
      );
    default:
      return true;
  }
}

const taskStatuses = [
  "registered",
  "running",
  "awaiting-host-check",
  "awaiting-integration",
  "succeeded",
  "failed",
  "cancelled",
];

function taskRef(value: unknown): value is string {
  return token(value, /^G[1-9][0-9]*-[1-9][0-9]*$/);
}

function taskId(value: unknown): value is string {
  return token(value, /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/);
}

function taskPointer(value: unknown) {
  return (
    record(value) &&
    keys(value, ["id", "ref"]) &&
    taskId(value.id) &&
    taskRef(value.ref)
  );
}

function validTaskRetirement(value: unknown) {
  if (!record(value)) return false;
  const { retired, supersedes } = value;
  return (
    (!Object.hasOwn(value, "supersedes") || taskPointer(supersedes)) &&
    (!Object.hasOwn(value, "retired") ||
      (value.status === "cancelled" &&
        record(retired) &&
        (retired.kind === "withdrawn"
          ? keys(retired, ["kind"])
          : retired.kind === "superseded" &&
            keys(retired, ["kind", "replacement"]) &&
            taskPointer(retired.replacement))))
  );
}

function taskChangeFlags(value: Record<string, unknown>, eligible: boolean) {
  return (
    typeof value.canWithdraw === "boolean" &&
    typeof value.canSupersede === "boolean" &&
    (eligible || (!value.canWithdraw && !value.canSupersede))
  );
}

function noLegacyTaskActions(value: Record<string, unknown>) {
  return ![
    "canRetry",
    "canWithdraw",
    "canSupersede",
    "retryBeyondLimit",
    "supersedeDraft",
  ].some((key) => Object.hasOwn(value, key));
}

function retirementProgress(goal: unknown) {
  if (!record(goal)) return false;
  const { progress } = goal;
  if (!record(progress) || !Object.hasOwn(progress, "retired")) return true;
  return (
    count(progress.retired, 1) &&
    typeof progress.cancelled === "number" &&
    count(progress.retired, 1, progress.cancelled)
  );
}

function scopeDelta(
  value: unknown,
): value is Methods["task.supersede"]["result"]["scopeDelta"] {
  return (
    record(value) &&
    keys(value, ["addedPaths", "outsideGoalScope"]) &&
    textList(value.addedPaths, 64, 0, taskScopePath) &&
    textList(value.outsideGoalScope, 8, 0, taskScopePath)
  );
}

function taskText(value: unknown): value is string {
  return (
    typeof value === "string" && value.length <= 20_000 && !value.includes("\0")
  );
}

// The draft contains model text for the replacement editor.
function validSupersedeDraft(value: unknown) {
  return (
    record(value) &&
    keys(value, [
      "description",
      "acceptance",
      "addedFiles",
      "at",
      "conciergeRefusal",
    ]) &&
    (!Object.hasOwn(value, "conciergeRefusal") ||
      isConciergeRefusalReason(value.conciergeRefusal)) &&
    (!Object.hasOwn(value, "description") || taskText(value.description)) &&
    (!Object.hasOwn(value, "acceptance") ||
      textList(value.acceptance, 32, 0, taskText)) &&
    textList(value.addedFiles, 8, 0, taskScopePath) &&
    token(value.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  );
}

function taskTitle(value: unknown): value is string {
  return (
    typeof value === "string" &&
    count(value.length, 1, 200) &&
    !/\p{Cc}/u.test(value)
  );
}

function taskScopePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    count(value.length, 1, 4096) &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  );
}

function validBudgets(value: unknown) {
  return (
    record(value) &&
    keys(value, ["maxExecutionMs", "maxRetries", "maxTokens"]) &&
    count(value.maxExecutionMs, 1, 3_600_000) &&
    count(value.maxRetries, 0, 10) &&
    count(value.maxTokens, 1, 10_000_000)
  );
}

function validTaskEnvironment(value: unknown) {
  return (
    record(value) &&
    keys(value, ["update"]) &&
    record(value.update) &&
    keys(value.update, ["adapter", "packages", "allowMajor"]) &&
    value.update.adapter === "bun" &&
    typeof value.update.allowMajor === "boolean" &&
    (value.update.packages === "all"
      ? !value.update.allowMajor
      : textList(value.update.packages, 256, 1))
  );
}

function replacementContent(
  value: unknown,
  sourceId: string,
): value is { acceptance: string[] } {
  if (!record(value)) return false;
  return (
    keys(value, [
      "goalId",
      "title",
      "description",
      "acceptance",
      "actor",
      "category",
      "profile",
      "paths",
      "dependsOn",
      "supersedes",
      "environment",
      "budgets",
      "policies",
    ]) &&
    taskId(value.goalId) &&
    taskTitle(value.title) &&
    taskText(value.description) &&
    textList(value.acceptance, 32, 1, taskText) &&
    choice(value.actor, ["Executor", "Researcher"]) &&
    choice(value.profile, ROLE_PROFILES.Worker) &&
    (!Object.hasOwn(value, "category") ||
      choice(value.category, [
        "bugfix",
        "docs",
        "test",
        "refactor",
        "feature",
        "chore",
      ])) &&
    textList(value.paths, 64, 0, taskScopePath) &&
    textList(value.dependsOn, 1000, 0, taskId) &&
    value.supersedes === sourceId &&
    validBudgets(value.budgets) &&
    (!Object.hasOwn(value, "environment") ||
      validTaskEnvironment(value.environment)) &&
    (!Object.hasOwn(value, "policies") ||
      (record(value.policies) &&
        keys(value.policies, [
          "goal-registration",
          "task-registration",
          "integration",
        ]) &&
        Object.values(value.policies).every((policy) =>
          choice(policy, ["human", "agent"]),
        )))
  );
}

const carryOverProvenanceKeys = [
  "sourceProposalId",
  "sourceApprovalId",
  "approvedAt",
  "approver",
];

function validCarryOverProvenance(value: Record<string, unknown>) {
  return (
    taskId(value.sourceProposalId) &&
    taskId(value.sourceApprovalId) &&
    typeof value.approvedAt === "string" &&
    token(value.approvedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) &&
    Number.isFinite(Date.parse(value.approvedAt)) &&
    record(value.approver) &&
    keys(value.approver, ["kind", "channel"]) &&
    value.approver.kind === "human" &&
    value.approver.channel === "operator-ui"
  );
}

function validHostCheckCarryOverEvents(events: unknown) {
  return (
    Array.isArray(events) &&
    events.every(
      (event: unknown) =>
        record(event) &&
        keys(event, [
          "proposalId",
          ...carryOverProvenanceKeys,
          "changedPaths",
          "truncated",
        ]) &&
        taskId(event.proposalId) &&
        validCarryOverProvenance(event) &&
        validCarryOverPaths(event),
    )
  );
}

export function validOutputLanguageSettings(
  method: keyof Methods,
  value: unknown,
) {
  if (method !== "settings.getOutputLanguage") return true;
  if (
    !record(value) ||
    !keys(value, ["workplace", "config", "effective"]) ||
    (value.workplace !== null && !isOutputLanguage(value.workplace)) ||
    !Object.hasOwn(value, "effective")
  )
    return false;
  const { config } = value;
  if (config === null) return value.effective === value.workplace;
  return (
    record(config) &&
    keys(config, ["language", "source"]) &&
    isOutputLanguage(config.language) &&
    (config.source === "user" ||
      config.source === "approved" ||
      config.source === "local") &&
    value.effective === (value.workplace ?? config.language)
  );
}

function validConciergeActionGroups(
  value: unknown,
): value is ConciergeActionGroup[] {
  if (!Array.isArray(value)) return false;
  for (const group of value)
    if (!choice(group, conciergeActionGroups)) return false;
  return true;
}

function validConciergeAction(value: unknown) {
  return (
    record(value) &&
    keys(value, [
      "id",
      "at",
      "action",
      "taskId",
      "taskRef",
      "goalId",
      "goalRef",
      "title",
      "basis",
      "reason",
      "outcome",
      "code",
      "refusal",
    ]) &&
    typeof value.id === "string" &&
    typeof value.at === "string" &&
    choice(value.action, ["task.retry", "task.withdraw", "task.supersede"]) &&
    typeof value.taskId === "string" &&
    (value.taskRef === null || typeof value.taskRef === "string") &&
    typeof value.goalId === "string" &&
    (value.goalRef === null || typeof value.goalRef === "string") &&
    typeof value.title === "string" &&
    choice(value.basis, ["operator-request", "own-judgement"]) &&
    typeof value.reason === "string" &&
    choice(value.outcome, ["ok", "denied", "error", "pending"]) &&
    (value.code === null || typeof value.code === "string") &&
    (!Object.hasOwn(value, "refusal") ||
      (value.code === "concierge-action-refused" &&
        isConciergeRefusalReason(value.refusal)))
  );
}

export function validConciergeActions(method: keyof Methods, value: unknown) {
  if (method === "concierge.stopActions")
    return (
      record(value) &&
      keys(value, ["stopped"]) &&
      typeof value.stopped === "boolean"
    );
  if (method !== "concierge.actions") return true;
  if (!record(value) || !keys(value, ["state", "actions"])) return false;
  const { state, actions } = value;
  if (
    !record(state) ||
    !keys(state, ["enabled", "groups", "source", "at", "stoppedGroups"]) ||
    typeof state.enabled !== "boolean" ||
    !validConciergeActionGroups(state.groups) ||
    state.enabled !== state.groups.length > 0 ||
    (state.source !== null && !choice(state.source, ["local", "workplace"])) ||
    (state.at !== null && typeof state.at !== "string") ||
    (Object.hasOwn(state, "stoppedGroups") &&
      (state.source !== "workplace" ||
        !validConciergeActionGroups(state.stoppedGroups))) ||
    !Array.isArray(actions) ||
    actions.length > 100
  )
    return false;
  for (const action of actions) if (!validConciergeAction(action)) return false;
  return true;
}

export function validProjectInstructions(
  method: keyof Methods,
  value: unknown,
) {
  if (
    method !== "settings.getProjectInstructions" &&
    method !== "settings.setProjectInstructions"
  )
    return true;
  if (value === null) return method === "settings.getProjectInstructions";
  if (!record(value)) return false;
  const hasWarning =
    method === "settings.setProjectInstructions" &&
    typeof value.warning === "string" &&
    value.warning.length > 0;
  return (
    Object.keys(value).length === 6 + Number(hasWarning) &&
    typeof value.version === "number" &&
    Number.isSafeInteger(value.version) &&
    value.version > 0 &&
    typeof value.bytes === "number" &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes >= 0 &&
    value.bytes <= INSTRUCTION_LAYER_MAX_BYTES &&
    typeof value.sha256 === "string" &&
    /^[a-f0-9]{64}$/.test(value.sha256) &&
    typeof value.createdAt === "string" &&
    Number.isFinite(Date.parse(value.createdAt)) &&
    (value.origin === "cli" || value.origin === "operator-ui") &&
    (method === "settings.getProjectInstructions" && value.withheld === true
      ? !Object.hasOwn(value, "text")
      : typeof value.text === "string" &&
        value.text.isWellFormed() &&
        new TextEncoder().encode(value.text).byteLength === value.bytes)
  );
}

/** Screened guest command output: plain text lines and a host path. */
export function validTaskGuestOutput(failure: unknown) {
  if (!record(failure) || !Object.hasOwn(failure, "guestOutput")) return true;
  const output = failure.guestOutput;
  return (
    record(output) &&
    typeof failure.code === "string" &&
    failure.code.startsWith("env-") &&
    keys(output, [
      "path",
      "tail",
      "truncated",
      "redactions",
      "withheld",
      "withheldStreams",
    ]) &&
    plainText(output.path) &&
    output.path.startsWith("/") &&
    output.path.length <= 4096 &&
    (Object.hasOwn(output, "withheld")
      ? output.withheld === true && !Object.hasOwn(output, "tail")
      : typeof output.tail === "string" &&
        output.tail.length <= 64 * 1024 &&
        multilineText(output.tail)) &&
    (!Object.hasOwn(output, "truncated") || output.truncated === true) &&
    (!Object.hasOwn(output, "redactions") || count(output.redactions)) &&
    (!Object.hasOwn(output, "withheldStreams") || count(output.withheldStreams))
  );
}

const timelineTones = ["failed", "success", "waiting", "concierge", "neutral"];
const timelineOrigins = ["operator", "concierge", "host", "supersede", "plan"];
const timelineOutcomes = [
  "failed",
  "succeeded",
  "cancelled",
  "active",
  "interrupted",
];

function timelineTime(value: unknown) {
  return (
    token(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/) &&
    Number.isFinite(Date.parse(value as string))
  );
}

function boundedText(value: unknown, max: number, min = 0) {
  return plainText(value) && value.length >= min && value.length <= max;
}

function validTimelineReason(value: Record<string, unknown>) {
  if (Object.hasOwn(value, "reasonWithheld"))
    return value.reasonWithheld === true && !Object.hasOwn(value, "reason");
  return (
    !Object.hasOwn(value, "reason") ||
    (typeof value.reason === "string" &&
      value.reason.length <= 4096 &&
      multilineText(value.reason))
  );
}

function validMilestone(value: Record<string, unknown>) {
  return (
    timelineTime(value.at) &&
    choice(value.tone, timelineTones) &&
    boundedText(value.text, 500, 1)
  );
}

function validGoalRef(value: unknown): value is string {
  return plainText(value) && token(value, /^G[1-9][0-9]*$/);
}

/** Find the only standalone occurrence, excluding longer references. */
export function linkedRecordRefIndex(text: string, ref: string) {
  let index: number | undefined;
  for (const match of text.matchAll(
    /(?<![A-Za-z0-9_-])G[1-9][0-9]*(?:-[1-9][0-9]*)?(?![A-Za-z0-9_-])/g,
  )) {
    if (match[0] !== ref) continue;
    if (index !== undefined) return undefined;
    index = match.index;
  }
  return index;
}

function linkedTaskRef(
  entry: Record<string, unknown>,
  goalRef?: string,
): boolean {
  return (
    !Object.hasOwn(entry, "taskRef") ||
    (plainText(entry.taskRef) &&
      taskRef(entry.taskRef) &&
      (goalRef === undefined || entry.taskRef.startsWith(`${goalRef}-`)) &&
      typeof entry.text === "string" &&
      linkedRecordRefIndex(entry.text, entry.taskRef) !== undefined)
  );
}

export function validGoalTimeline(value: unknown, goalRef?: string) {
  return (
    record(value) &&
    keys(value, ["entries", "earlierEventsOmitted", "unavailable"]) &&
    (!Object.hasOwn(value, "earlierEventsOmitted") ||
      value.earlierEventsOmitted === true) &&
    Array.isArray(value.entries) &&
    value.entries.length <= 100 &&
    (!Object.hasOwn(value, "unavailable") ||
      (value.unavailable === true &&
        value.entries.length === 0 &&
        !Object.hasOwn(value, "earlierEventsOmitted"))) &&
    value.entries.every(
      (entry: unknown) =>
        record(entry) &&
        keys(entry, [
          "at",
          "tone",
          "text",
          "note",
          "taskRef",
          "reason",
          "reasonWithheld",
        ]) &&
        validMilestone(entry) &&
        (!Object.hasOwn(entry, "note") || boundedText(entry.note, 1000)) &&
        linkedTaskRef(entry, goalRef) &&
        validTimelineReason(entry),
    )
  );
}

export function validRecentGoalEvents(value: unknown) {
  return (
    record(value) &&
    keys(value, ["entries"]) &&
    Array.isArray(value.entries) &&
    value.entries.length <= 20 &&
    value.entries.every(
      (entry: unknown) =>
        record(entry) &&
        keys(entry, ["at", "tone", "text", "goalRef", "taskRef"]) &&
        validMilestone(entry) &&
        validGoalRef(entry.goalRef) &&
        linkedTaskRef(entry, entry.goalRef) &&
        (Object.hasOwn(entry, "taskRef") ||
          (typeof entry.text === "string" &&
            linkedRecordRefIndex(entry.text, entry.goalRef) !== undefined)),
    )
  );
}

export function validGoalRecords(method: keyof Methods, value: unknown) {
  switch (method) {
    case "goal.get":
      return (
        record(value) &&
        validGoalRef(value.ref) &&
        validGoalTimeline(value.record, value.ref)
      );
    case "goal.recent":
      return validRecentGoalEvents(value);
    default:
      return true;
  }
}

function validTimelineOutput(value: unknown) {
  return (
    record(value) &&
    keys(value, ["path", "lines", "tail", "withheld", "truncated"]) &&
    plainText(value.path) &&
    value.path.startsWith("/") &&
    value.path.length <= 4096 &&
    count(value.lines, 0, 1000) &&
    (Object.hasOwn(value, "withheld")
      ? value.withheld === true && !Object.hasOwn(value, "tail")
      : typeof value.tail === "string" &&
        value.tail.length <= 64 * 1024 &&
        multilineText(value.tail)) &&
    (!Object.hasOwn(value, "truncated") || value.truncated === true)
  );
}

function validTimelineEntry(value: unknown) {
  return (
    record(value) &&
    keys(value, [
      "at",
      "tone",
      "text",
      "note",
      "reason",
      "reasonWithheld",
      "output",
      "verificationRound",
      "retryNote",
    ]) &&
    validMilestone(value) &&
    (!Object.hasOwn(value, "note") || boundedText(value.note, 1000)) &&
    validTimelineReason(value) &&
    (!Object.hasOwn(value, "output") || validTimelineOutput(value.output)) &&
    (!Object.hasOwn(value, "verificationRound") ||
      count(value.verificationRound, 1, 10_000)) &&
    (!Object.hasOwn(value, "retryNote") || count(value.retryNote, 1, 10_000))
  );
}

/** The Task record: attempts newest first, each with bounded host text. */
export function validTaskTimeline(value: unknown) {
  if (
    !record(value) ||
    !keys(value, [
      "attempts",
      "earlierAttemptsOmitted",
      "attemptEventsOmitted",
    ]) ||
    (Object.hasOwn(value, "earlierAttemptsOmitted") &&
      value.earlierAttemptsOmitted !== true) ||
    (Object.hasOwn(value, "attemptEventsOmitted") &&
      value.attemptEventsOmitted !== true)
  )
    return false;
  const { attempts } = value;
  if (!Array.isArray(attempts) || attempts.length > 100) return false;
  let events = 0;
  return attempts.every((attempt: unknown) => {
    if (
      !record(attempt) ||
      !keys(attempt, [
        "attempt",
        "startedAt",
        "origin",
        "beyondLimit",
        "outcome",
        "summary",
        "failureCode",
        "events",
      ]) ||
      !count(attempt.attempt, 1, 10_000) ||
      !timelineTime(attempt.startedAt) ||
      !choice(attempt.origin, timelineOrigins) ||
      (Object.hasOwn(attempt, "beyondLimit") && attempt.beyondLimit !== true) ||
      !choice(attempt.outcome, timelineOutcomes) ||
      !boundedText(attempt.summary, 500) ||
      (Object.hasOwn(attempt, "failureCode") &&
        (attempt.outcome !== "failed" ||
          !token(attempt.failureCode, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/))) ||
      !Array.isArray(attempt.events)
    )
      return false;
    events += attempt.events.length;
    return events <= 1000 && attempt.events.every(validTimelineEntry);
  });
}

function validVerificationRounds(value: unknown) {
  return (
    Array.isArray(value) &&
    value.every(
      (round: unknown) =>
        record(round) &&
        (!Object.hasOwn(round, "failure") ||
          round.failure === "infrastructure" ||
          round.failure === "no-result") &&
        (!Object.hasOwn(round, "runtimeCode") ||
          (typeof round.runtimeCode === "string" &&
            /^[a-z][a-z0-9-]{0,47}$/.test(round.runtimeCode))),
    )
  );
}

function validTaskMergeActions(actions: unknown) {
  return (
    record(actions) &&
    keys(actions, ["squash", "merge"]) &&
    Object.keys(actions).length > 0 &&
    Object.values(actions).every((allowed) => allowed === true)
  );
}

function validTaskMerge(value: unknown) {
  if (!record(value)) return false;
  const {
    authorized,
    trigger,
    approvalCarriedFrom,
    method,
    actions,
    lastPrecheck,
    remoteEnforcement,
    defaultMethod,
    reviewDigest,
    protectedPaths,
    humanReviewPaths,
  } = value;
  const mergeMethods = ["squash", "merge"];
  return (
    typeof authorized === "boolean" &&
    (trigger === undefined ||
      choice(trigger, ["human", "carried-human", "goal-auto-merge", "rule"])) &&
    (approvalCarriedFrom === undefined ||
      boundedText(approvalCarriedFrom, 120, 1)) &&
    (method === undefined || choice(method, mergeMethods)) &&
    (!authorized || (trigger !== undefined && choice(method, mergeMethods))) &&
    (defaultMethod === undefined || choice(defaultMethod, mergeMethods)) &&
    (reviewDigest === undefined || token(reviewDigest, /^[a-f0-9]{64}$/)) &&
    (protectedPaths === undefined ||
      (Array.isArray(protectedPaths) && protectedPaths.every(plainText))) &&
    (humanReviewPaths === undefined ||
      (Array.isArray(humanReviewPaths) && humanReviewPaths.every(plainText))) &&
    (actions === undefined || validTaskMergeActions(actions)) &&
    (lastPrecheck === undefined ||
      (record(lastPrecheck) &&
        keys(lastPrecheck, ["at", "matched", "reason"]) &&
        timelineTime(lastPrecheck.at) &&
        typeof lastPrecheck.matched === "boolean" &&
        (lastPrecheck.reason === undefined ||
          plainText(lastPrecheck.reason)))) &&
    (remoteEnforcement === undefined ||
      choice(remoteEnforcement, ["strict", "not-strict", "unknown"]))
  );
}

function validReviewTier(value: unknown) {
  return (
    record(value) &&
    keys(value, ["tier", "reasons", "paths"]) &&
    choice(value.tier, ["human", "ai"]) &&
    Array.isArray(value.reasons) &&
    value.reasons.length <= 12 &&
    value.reasons.every((reason) =>
      choice(reason, [
        "project-human-only",
        "goal-auto-merge-off",
        "human-review-paths",
        "repository-control-paths",
        "protected-paths",
        "check-approval",
        "size-limit",
        "diff-unavailable",
        "rule-approval-void",
        "human-approval-not-carried",
        "ai-review-unavailable",
        "check-evidence-unavailable",
      ]),
    ) &&
    Array.isArray(value.paths) &&
    value.paths.length <= 32 &&
    value.paths.every(plainText)
  );
}

export function validTaskChanges(method: keyof Methods, value: unknown) {
  switch (method) {
    case "decision.humanHistory": {
      if (!record(value)) return false;
      const {
        acceptedUnknownVerdictCount: eventCount,
        acceptedUnknownVerdictTaskCount: taskCount,
        acceptedUnknownVerdictUnlinkedEventCount: unlinkedEventCount,
        acceptedUnknownVerdictTaskRefs: taskRefs,
      } = value;
      return (
        keys(value, [
          "previous",
          "candidates",
          "acceptedUnknownVerdictCount",
          "acceptedUnknownVerdictTaskCount",
          "acceptedUnknownVerdictUnlinkedEventCount",
          "acceptedUnknownVerdictTaskRefs",
          "acceptedUnknownVerdictThrough",
        ]) &&
        (value.acceptedUnknownVerdictThrough === undefined ||
          (typeof value.acceptedUnknownVerdictCount === "number" &&
            token(
              value.acceptedUnknownVerdictThrough,
              /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
            ))) &&
        (eventCount === undefined || count(eventCount)) &&
        (taskRefs === undefined ||
          (typeof eventCount === "number" &&
            Array.isArray(taskRefs) &&
            taskRefs.length <=
              Math.min(acceptedUnknownVerdictRefLimit, eventCount) &&
            taskRefs.every((ref) => taskRef(ref) && ref.length <= 200))) &&
        ((taskCount === undefined && unlinkedEventCount === undefined) ||
          (typeof eventCount === "number" &&
            typeof taskCount === "number" &&
            typeof unlinkedEventCount === "number" &&
            count(taskCount, 0, eventCount) &&
            count(unlinkedEventCount, 0, eventCount - taskCount) &&
            Array.isArray(taskRefs) &&
            taskRefs.length ===
              Math.min(acceptedUnknownVerdictRefLimit, taskCount))) &&
        Array.isArray(value.previous) &&
        value.previous.every((entry) => validDecisionStreak(entry, false)) &&
        Array.isArray(value.candidates) &&
        value.candidates.every((entry) => validDecisionStreak(entry, true))
      );
    }
    case "decision.adoptedRules":
      return (
        Array.isArray(value) &&
        value.every((entry) => {
          if (!record(entry)) return false;
          const { adoptedAt, ...candidate } = entry;
          return (
            timelineTime(adoptedAt) && validDecisionStreak(candidate, true)
          );
        })
      );
    case "decision.markReviewCorrectionsSeen":
    case "decision.removeRule":
    case "inbox.returnSample":
      return record(value) && keys(value, []);
    case "decision.askBack":
      return record(value) && keys(value, ["queued"]) && value.queued === true;
    case "goal.setAutoMerge":
      return (
        record(value) &&
        keys(value, ["autoMerge", "autoMergeSource"]) &&
        choice(value.autoMerge, ["off", "squash", "merge", "rebase"]) &&
        choice(value.autoMergeSource, ["goal", "project"])
      );
    case "task.merge":
      return (
        record(value) &&
        keys(value, ["queued", "revision"]) &&
        value.queued === true &&
        count(value.revision)
      );
    case "inbox.list":
      return (
        Array.isArray(value) &&
        value.every(
          (item: unknown) =>
            record(item) &&
            (item.decisionCard === undefined ||
              ((item.kind === "goal-v2-held" || item.kind === "task-v2-held") &&
                validDecisionCardData(item.decisionCard))) &&
            (item.hostCheckApprovalCount === undefined ||
              ((item.kind === "host-check" || item.kind === "task-v2-held") &&
                count(item.hostCheckApprovalCount, 1))) &&
            (item.askBack === undefined ||
              ((item.kind === "goal-v2-held" || item.kind === "task-v2-held") &&
                validDecisionAskBack(
                  item.askBack,
                  item.kind === "goal-v2-held",
                ))) &&
            (item.taskMerge === undefined ||
              (item.kind === "task-v2-merge" &&
                record(item.taskMerge) &&
                keys(item.taskMerge, ["revision", "actions"]) &&
                count(item.taskMerge.revision) &&
                validTaskMergeActions(item.taskMerge.actions))),
        )
      );
    case "task.get":
      return (
        record(value) &&
        validTaskTimeline(value.timeline) &&
        validTaskRetirement(value) &&
        (!Object.hasOwn(value, "verificationRounds") ||
          validVerificationRounds(value.verificationRounds)) &&
        (!Object.hasOwn(value, "attention") ||
          (value.status === "registered" &&
            value.actor === "Researcher" &&
            typeof value.attention === "string")) &&
        (!Object.hasOwn(value, "hostCheckCarryOvers") ||
          validHostCheckCarryOverEvents(value.hostCheckCarryOvers)) &&
        (!Object.hasOwn(value, "hostCheckRequest") ||
          validTaskHostCheckRequest(value.hostCheckRequest)) &&
        (!Object.hasOwn(value, "outsideGoalPaths") ||
          (record(value.workflow) &&
            textList(value.outsideGoalPaths, 64, 1))) &&
        (value.scopeGrants === undefined
          ? value.scopeGrantsOmitted === undefined
          : Array.isArray(value.scopeGrants) &&
            count(value.scopeGrants.length, 1, 500) &&
            count(value.scopeGrantsOmitted) &&
            value.scopeGrants.every(
              (grant: unknown) =>
                record(grant) &&
                keys(grant, ["path", "categories"]) &&
                plainText(grant.path) &&
                grant.path.length > 0 &&
                validScopeCategories(grant.categories),
            )) &&
        (value.workflowVersion === "v2"
          ? noLegacyTaskActions(value)
          : taskChangeFlags(
              value,
              value.status === "failed" || value.status === "registered",
            ) &&
            (!Object.hasOwn(value, "supersedeDraft") ||
              (value.status === "failed" &&
                validSupersedeDraft(value.supersedeDraft)))) &&
        validTaskGuestOutput(value.failure) &&
        (!record(value.workflow) ||
          ((value.workflow.merge === undefined ||
            validTaskMerge(value.workflow.merge)) &&
            (value.workflow.reviewTier === undefined ||
              validReviewTier(value.workflow.reviewTier)) &&
            (value.workflow.canRevise === undefined ||
              value.workflow.canRevise === true) &&
            (!record(value.workflow.wait) ||
              ![
                "remote-checks",
                "merge-fence",
                "merge-commit-pending",
              ].includes(String(value.workflow.wait.waitingFor)) ||
              timelineTime(value.workflow.wait.deadline))))
      );
    case "task.list":
      return Array.isArray(value) && value.every(validTaskRetirement);
    case "goal.get":
      return (
        record(value) &&
        retirementProgress(value) &&
        Array.isArray(value.tasks) &&
        value.tasks.every(validTaskRetirement)
      );
    case "goal.list":
      return Array.isArray(value) && value.every(retirementProgress);
    case "problem.list":
      return (
        Array.isArray(value) &&
        value.every((problem: unknown) => {
          if (!record(problem)) return false;
          if (problem.kind === "legacy-records-on-v2")
            return (
              keys(problem, [
                "kind",
                "workflowVersion",
                "goalId",
                "goalRef",
                "ref",
                "at",
                "taskId",
                "taskRef",
                "title",
                "detail",
              ]) &&
              problem.workflowVersion === "v2" &&
              taskId(problem.goalId) &&
              token(problem.goalRef, /^G[1-9][0-9]*$/) &&
              problem.ref === problem.goalRef &&
              timelineTime(problem.at) &&
              problem.taskId === null &&
              problem.taskRef === null &&
              problem.title === "" &&
              problem.detail === legacyRecordsOnV2Message
            );
          if (problem.workflowVersion === "v2")
            return (
              !Object.hasOwn(problem, "goalDiscardable") &&
              noLegacyTaskActions(problem)
            );
          return (
            (!Object.hasOwn(problem, "supersedeDraft") ||
              ((problem.kind === "task-failed" ||
                problem.kind === "path-violation") &&
                problem.canSupersede === true &&
                problem.supersedeDraft === true)) &&
            (problem.kind === "task-failed" || problem.kind === "path-violation"
              ? taskChangeFlags(
                  problem,
                  !problem.resolved && taskId(problem.taskId),
                )
              : !Object.hasOwn(problem, "canWithdraw") &&
                !Object.hasOwn(problem, "canSupersede"))
          );
        })
      );
    case "task.withdrawPreview":
      return (
        record(value) &&
        keys(value, [
          "id",
          "ref",
          "confirm",
          "dependents",
          "goalOutcome",
          "revision",
        ]) &&
        taskId(value.id) &&
        taskRef(value.ref) &&
        token(
          value.confirm,
          /^withdraw-task G[1-9][0-9]*-[1-9][0-9]* [0-9]+$/,
        ) &&
        (value.confirm as string).startsWith(`withdraw-task ${value.ref} `) &&
        token(value.revision, digestPattern) &&
        choice(value.goalOutcome, [
          "complete",
          "others-remain",
          "no-success",
        ]) &&
        Array.isArray(value.dependents) &&
        (value.goalOutcome === "others-remain" ||
          value.dependents.length === 0) &&
        value.dependents.every(
          (item: unknown) =>
            record(item) &&
            keys(item, ["id", "ref", "title", "status"]) &&
            taskId(item.id) &&
            taskTitle(item.title) &&
            (item.ref === null
              ? item.status === "pending"
              : taskRef(item.ref) && choice(item.status, taskStatuses)),
        )
      );
    case "task.withdraw":
      return (
        record(value) &&
        keys(value, ["id", "ref", "status"]) &&
        taskId(value.id) &&
        taskRef(value.ref) &&
        value.status === "cancelled"
      );
    case "task.supersedePreview": {
      if (
        !record(value) ||
        !taskId(value.id) ||
        !taskRef(value.ref) ||
        !scopeDelta(value.scopeDelta) ||
        !token(value.digest, digestPattern) ||
        !plainText(value.revision) ||
        !count(value.revision.length, 1, 200)
      )
        return false;
      const {
        scopeDelta: { addedPaths, outsideGoalScope },
        digest,
        original,
        content,
        addedFiles,
        contradictions,
      } = value;
      return (
        keys(value, [
          "id",
          "ref",
          "digest",
          "confirm",
          "revision",
          "content",
          "scopeDelta",
          "original",
          "goalPaths",
          "addedFiles",
          "contradictions",
          "inheritedHumanReviewPaths",
        ]) &&
        value.confirm ===
          `supersede-task ${value.ref} ${(digest as string).slice(0, 12)}` &&
        replacementContent(content, value.id) &&
        Array.isArray(contradictions) &&
        contradictions.length <= 32 &&
        contradictions.every(
          (item: unknown) =>
            record(item) &&
            keys(item, ["field", "index", "line", "path"]) &&
            taskText(item.line) &&
            item.line.trim().length > 0 &&
            typeof item.path === "string" &&
            addedPaths.includes(item.path) &&
            (item.field === "description"
              ? !Object.hasOwn(item, "index")
              : item.field === "acceptance" &&
                count(item.index, 0, content.acceptance.length - 1)),
        ) &&
        record(original) &&
        keys(original, ["description", "acceptance", "paths"]) &&
        taskText(original.description) &&
        textList(original.acceptance, 32, 1, taskText) &&
        textList(original.paths, 64, 0, taskScopePath) &&
        textList(value.goalPaths, 64, 1, taskScopePath) &&
        (value.inheritedHumanReviewPaths === undefined ||
          textList(
            value.inheritedHumanReviewPaths,
            8,
            1,
            (path): path is string =>
              taskScopePath(path) &&
              outsideGoalScope.includes(path) &&
              !addedPaths.includes(path),
          )) &&
        Array.isArray(addedFiles) &&
        addedFiles.length === addedPaths.length &&
        addedFiles.every(
          (file: unknown, index) =>
            record(file) &&
            keys(file, ["path", "humanReview", "caution"]) &&
            file.path === addedPaths[index] &&
            typeof file.humanReview === "boolean" &&
            typeof file.caution === "boolean",
        )
      );
    }
    case "task.supersede":
      return (
        record(value) &&
        keys(value, [
          "id",
          "ref",
          "status",
          "replacementTaskId",
          "replacementRef",
          "proposalId",
          "digest",
          "scopeDelta",
        ]) &&
        taskId(value.id) &&
        taskRef(value.ref) &&
        value.status === "cancelled" &&
        taskId(value.replacementTaskId) &&
        taskRef(value.replacementRef) &&
        taskId(value.proposalId) &&
        token(value.digest, digestPattern) &&
        scopeDelta(value.scopeDelta)
      );
    default:
      return true;
  }
}

function validDecisionAskBack(value: unknown, goal: boolean) {
  if (
    !record(value) ||
    !keys(value, [
      "questionId",
      "actor",
      "round",
      "remaining",
      "state",
      "answer",
      "failure",
    ]) ||
    typeof value.questionId !== "string" ||
    !value.questionId ||
    value.actor !== (goal ? "Planner" : "Executor") ||
    !count(value.round) ||
    !count(value.remaining)
  )
    return false;
  if (value.state === "idle" || value.state === "asking")
    return value.answer === undefined && value.failure === undefined;
  return (
    value.state === "finished" &&
    (value.failure === undefined
      ? multilineText(value.answer) &&
        new TextEncoder().encode(value.answer).length <= 2048
      : value.answer === undefined &&
        choice(value.failure, [
          "timed-out",
          "failed",
          "session-unavailable",
          "invalid-answer",
          "credential-leak",
          "scan-incomplete",
        ]))
  );
}

function validModelNoteField(
  value: unknown,
  field: "reviewFindings" | "workerNote" | "reason",
  eligible: boolean,
) {
  if (!record(value) || !Object.hasOwn(value, field)) return true;
  if (!eligible) return false;
  const findings = value[field];
  const maxBytes = 16 * 1024;
  return (
    findings === null ||
    withheld(findings) ||
    (record(findings) &&
      keys(findings, ["text", "masked"]) &&
      Object.hasOwn(findings, "text") &&
      Object.hasOwn(findings, "masked") &&
      typeof findings.masked === "boolean" &&
      typeof findings.text === "string" &&
      findings.text.length > 0 &&
      findings.text.length <= maxBytes &&
      new TextEncoder().encode(findings.text).byteLength <= maxBytes &&
      multilineText(findings.text))
  );
}

export function validScopeRequest(request: unknown) {
  if (
    !record(request) ||
    !keys(request, ["paths", "reason", "observedPaths", "humanReviewPaths"]) ||
    !Object.hasOwn(request, "reason") ||
    !validModelNoteField(request, "reason", true) ||
    !textList(
      request.paths,
      8,
      1,
      (path): path is string =>
        taskScopePath(path) &&
        new TextEncoder().encode(path).byteLength <= 4096 &&
        path.trim() === path &&
        !/[\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
        !/[:\\]/.test(path) &&
        !path.split("/").some((part) => {
          const folded = part.replace(/[. ]+$/, "").toLowerCase();
          return (
            !part ||
            part === "." ||
            part === ".." ||
            folded === ".git" ||
            folded === "git~1"
          );
        }),
    )
  )
    return false;
  const { paths } = request;
  return (
    new Set(paths.map((path) => path.normalize("NFC").toLowerCase())).size ===
      paths.length &&
    (!Object.hasOwn(request, "observedPaths") ||
      textList(
        request.observedPaths,
        20,
        0,
        (path): path is string => taskScopePath(path) && path.length <= 256,
      )) &&
    (!Object.hasOwn(request, "humanReviewPaths") ||
      textList(
        request.humanReviewPaths,
        8,
        0,
        (path): path is string =>
          typeof path === "string" && paths.includes(path),
      ))
  );
}

function validScopeRequestField(value: unknown, eligible: boolean) {
  return (
    !record(value) ||
    !Object.hasOwn(value, "scopeRequest") ||
    (eligible &&
      value.code === "needs-scope" &&
      validScopeRequest(value.scopeRequest))
  );
}

function validPlannerAskCriteria(value: unknown, ids: readonly string[]) {
  return (
    Array.isArray(value) &&
    value.length <= ids.length &&
    new Set(value.map((criterion) => criterion?.id)).size === value.length &&
    value.every(
      (criterion) =>
        record(criterion) &&
        keys(criterion, ["id", "text"]) &&
        typeof criterion.id === "string" &&
        ids.includes(criterion.id) &&
        typeof criterion.text === "string" &&
        criterion.text.length > 0,
    )
  );
}

function validScopeAskReviewPaths(
  value: Record<string, unknown>,
  card?: DecisionAskCard,
) {
  if (!Object.hasOwn(value, "humanReviewPaths")) return true;
  const paths = card?.type === "scope-add" ? card.paths : undefined;
  return (
    !!paths &&
    textList(
      value.humanReviewPaths,
      paths.length,
      1,
      (path): path is string =>
        typeof path === "string" && paths.includes(path),
    )
  );
}

function validDecisionStreak(value: unknown, candidate: boolean) {
  if (
    !record(value) ||
    !keys(
      value,
      candidate
        ? ["type", "answer", "count", "id"]
        : ["type", "answer", "count"],
    ) ||
    !choice(value.type, decisionAskCardSchema.properties.type.enum) ||
    !count(value.count, 1) ||
    (candidate && (value.count !== 3 || !token(value.id, /^[a-f0-9]{64}$/))) ||
    !record(value.answer)
  )
    return false;
  const answer = value.answer;
  if (answer.kind === "other")
    return !candidate && value.count === 1 && keys(answer, ["kind"]);
  if (value.type !== "scope-add")
    return (
      answer.kind === "choice" &&
      keys(answer, ["kind", "label"]) &&
      plainText(answer.label) &&
      Boolean(answer.label.trim())
    );
  return (
    (answer.kind === "Y" && keys(answer, ["kind"])) ||
    (answer.kind === "N" &&
      keys(answer, ["kind", "destination"]) &&
      plainText(answer.destination) &&
      Boolean(answer.destination.trim()))
  );
}

function validTaskDecisionCard(workflow: unknown) {
  if (!record(workflow) || !record(workflow.question)) return true;
  const { question } = workflow;
  const { card } = question;
  if (card === undefined) return validScopeAskReviewPaths(question);
  return (
    matchesAnswer(decisionAskCardSchema, card) &&
    !decisionAskCardMismatch(
      card,
      decisionAskCardSchema.properties.type.enum,
    ) &&
    validScopeAskReviewPaths(question, card)
  );
}

function validPlannerAskField(
  value: Record<string, unknown>,
  eligible: boolean,
) {
  if (!Object.hasOwn(value, "plannerAsk")) return true;
  const ask = value.plannerAsk;
  return (
    eligible &&
    (withheld(ask) ||
      (record(ask) &&
        ((keys(ask, ["unavailable"]) && ask.unavailable === true) ||
          (keys(ask, [
            "text",
            "invocationId",
            "holdEventId",
            "noteVersion",
            "structured",
            "criteria",
            "humanReviewPaths",
          ]) &&
            typeof ask.text === "string" &&
            ask.text.length > 0 &&
            plainText(ask.invocationId) &&
            ask.invocationId.length > 0 &&
            plainText(ask.holdEventId) &&
            ask.holdEventId.length > 0 &&
            count(ask.noteVersion, 1, Number.MAX_SAFE_INTEGER) &&
            (Object.hasOwn(ask, "structured")
              ? matchesAnswer(plannerStructuredAskSchema, ask.structured) &&
                !plannerStructuredAskMismatch(ask.structured) &&
                validScopeAskReviewPaths(ask, ask.structured.card) &&
                validPlannerAskCriteria(
                  ask.criteria,
                  ask.structured.criterionIds,
                )
              : !Object.hasOwn(ask, "criteria") &&
                validScopeAskReviewPaths(ask))))))
  );
}

export function validReviewFindings(method: keyof Methods, value: unknown) {
  const validFields = (slot: unknown, code?: unknown, taskFailure = false) =>
    validModelNoteField(slot, "reviewFindings", code === "review-concern") &&
    validModelNoteField(slot, "workerNote", code === "no-changes") &&
    validScopeRequestField(slot, taskFailure);
  switch (method) {
    case "goal.list": {
      if (!Array.isArray(value)) return false;
      // List replies are JSON trees. Reject the field at any depth.
      const pending: object[] = [value];
      while (pending.length) {
        const entry = pending.pop()!;
        if (!validFields(entry)) return false;
        for (const child of Object.values(entry))
          if (child && typeof child === "object") pending.push(child);
      }
      return true;
    }
    case "goal.get": {
      if (
        !record(value) ||
        !validFields(value) ||
        !validPlannerAskField(value, value.status === "active")
      )
        return false;
      const next = value.nextAction;
      return (
        !record(next) ||
        (validFields(next) &&
          validFields(
            next.task,
            next.kind === "failed" ? next.code : undefined,
          ))
      );
    }
    case "task.get":
      return (
        record(value) &&
        validTaskDecisionCard(value.workflow) &&
        validFields(value) &&
        validFields(
          value.failure,
          record(value.failure) ? value.failure.code : undefined,
          value.status === "failed",
        )
      );
    case "problem.list":
      return (
        Array.isArray(value) &&
        value.every(
          (problem: unknown) =>
            record(problem) &&
            validPlannerAskField(
              problem,
              problem.kind === "goal-v2-held" &&
                problem.code === "needs-human" &&
                typeof problem.goalId === "string" &&
                typeof problem.holdInboxId === "string" &&
                problem.holdInboxId.startsWith("goal-v2-held:"),
            ) &&
            validFields(
              problem,
              problem.kind === "task-failed" ? problem.code : undefined,
            ),
        )
      );
    default:
      return true;
  }
}

function textList(
  value: unknown,
  max: number,
  min = 0,
  validate = plainText,
): value is string[] {
  return (
    Array.isArray(value) &&
    count(value.length, min, max) &&
    value.every(validate)
  );
}

export { withheld };

const actors = ["Concierge", "Planner", "Researcher", "Executor", "Reviewer"];

function choice<T extends string>(value: unknown, values: readonly T[]) {
  return values.some((item) => item === value);
}

export function isRef(value: unknown): value is string {
  return token(value, /^G[1-9][0-9]*(-[1-9][0-9]*)?$/);
}

const digestPattern = /^[a-f0-9]{64}$/;
const proposalIdentity = [
  "id",
  "ref",
  "goalRef",
  "taskRef",
  "kind",
  "digest",
  "status",
  "gate",
  "effectivePolicy",
  "policySource",
  "ruleId",
  "ruleName",
  "invariant",
  "loosening",
  "humanApprovalRequired",
  "humanAnswerRequired",
  "origin",
  "diffStat",
];

function validVerificationSteps(value: Record<string, unknown>) {
  if (!Object.hasOwn(value, "verificationSteps")) return true;
  const steps = value.verificationSteps;
  return (
    Array.isArray(steps) &&
    count(steps.length, 1, 16) &&
    steps.every(
      (step) =>
        record(step) &&
        keys(step, [
          "name",
          "status",
          "reason",
          "matchedPaths",
          "matchedPathsOmitted",
        ]) &&
        token(step.name, /^[a-z0-9][a-z0-9._-]{0,63}$/) &&
        (step.status === "skipped"
          ? step.reason === "no-trigger"
          : step.status === "ran" &&
            choice(step.reason, ["always", "matched", "diff-unavailable"])) &&
        textList(step.matchedPaths, 512) &&
        (!Object.hasOwn(step, "matchedPathsOmitted") ||
          count(step.matchedPathsOmitted, 1, 10_000)),
    )
  );
}

function validCarryOverPaths(value: Record<string, unknown>) {
  return (
    textList(
      value.changedPaths,
      256,
      0,
      (path): path is string =>
        taskScopePath(path) &&
        !path.includes("\\") &&
        !/^[a-z]:/i.test(path) &&
        path
          .replace(/\/$/, "")
          .split("/")
          .every(
            (segment) => segment !== "" && segment !== "." && segment !== "..",
          ),
    ) &&
    value.changedPaths.every(
      (path, index, paths) => index === 0 || paths[index - 1]! < path,
    ) &&
    (!Object.hasOwn(value, "truncated") || value.truncated === true)
  );
}

function isHostCheckCarryOver(value: unknown) {
  if (
    !record(value) ||
    !keys(value, [
      "pathsDigest",
      "executableSha256",
      "environmentArchiveDigest",
      "protectedPathsDigest",
      "executablePath",
      "since",
    ]) ||
    !token(value.pathsDigest, digestPattern) ||
    !token(value.executableSha256, digestPattern) ||
    (Object.hasOwn(value, "environmentArchiveDigest") &&
      value.environmentArchiveDigest !== null &&
      !token(value.environmentArchiveDigest, digestPattern)) ||
    (Object.hasOwn(value, "protectedPathsDigest") &&
      !token(value.protectedPathsDigest, digestPattern)) ||
    (Object.hasOwn(value, "executablePath") &&
      !(
        typeof value.executablePath === "string" &&
        value.executablePath.startsWith("/") &&
        value.executablePath.length <= 4096 &&
        !value.executablePath.includes("\0")
      ))
  )
    return false;
  if (!Object.hasOwn(value, "since")) return true;
  return validHostCheckCarryOverSince(value.since);
}

function validHostCheckCarryOverSince(since: unknown) {
  return (
    record(since) &&
    keys(since, [
      "proposalId",
      "changedPaths",
      "declarationChanged",
      "executableChanged",
      "keychainChanged",
      "environmentChanged",
      "protectedPathsChanged",
      "truncated",
    ]) &&
    taskId(since.proposalId) &&
    validCarryOverPaths(since) &&
    typeof since.declarationChanged === "boolean" &&
    typeof since.executableChanged === "boolean" &&
    typeof since.keychainChanged === "boolean" &&
    (!Object.hasOwn(since, "environmentChanged") ||
      typeof since.environmentChanged === "boolean") &&
    (!Object.hasOwn(since, "protectedPathsChanged") ||
      typeof since.protectedPathsChanged === "boolean")
  );
}

function validDecisionCardData(value: unknown) {
  if (!record(value) || !plainText(value.stops) || !plainText(value.reason))
    return false;
  if (value.kind === "human-only")
    return plainText(value.work) && multilineText(value.instructions);
  return (
    (value.kind === "technical-limit" ||
      (value.kind === "limit-approval" && plainText(value.limit))) &&
    Array.isArray(value.options) &&
    count(value.options.length, 1, 8) &&
    value.options.every(
      (option: unknown) =>
        record(option) &&
        plainText(option.text) &&
        plainText(option.result) &&
        (option.chips === undefined || textList(option.chips, 8)) &&
        (option.recommended === undefined ||
          typeof option.recommended === "boolean"),
    )
  );
}

function validTaskHostCheckRequest(value: unknown) {
  return (
    record(value) &&
    (!Object.hasOwn(value, "previousPinUnavailable") ||
      value.previousPinUnavailable === true) &&
    (!Object.hasOwn(value, "carryOverDiff") ||
      (record(value.carryOverDiff) &&
        keys(value.carryOverDiff, ["changedPaths", "truncated"]) &&
        validCarryOverPaths(value.carryOverDiff))) &&
    Array.isArray(value.checks) &&
    value.checks.every(
      (check: unknown) =>
        record(check) &&
        (!Object.hasOwn(check, "carryOver") ||
          (record(check.carryOver) &&
            keys(check.carryOver, ["since"]) &&
            validHostCheckCarryOverSince(check.carryOver.since))),
    )
  );
}

function validScopeGrowthEnvironment(value: unknown) {
  return (
    record(value) &&
    keys(value, ["paths", "scripts", "lockfiles", "truncated"]) &&
    textList(value.paths, 40) &&
    typeof value.truncated === "boolean" &&
    Array.isArray(value.scripts) &&
    count(value.scripts.length, 0, 40) &&
    value.scripts.every(
      (item: unknown) =>
        record(item) &&
        keys(item, ["path", "diff", "truncated"]) &&
        plainText(item.path) &&
        (item.diff === null || multilineText(item.diff)) &&
        (item.truncated === undefined || item.truncated === true),
    ) &&
    Array.isArray(value.lockfiles) &&
    count(value.lockfiles.length, 0, 40) &&
    value.lockfiles.every(
      (item: unknown) =>
        record(item) &&
        keys(item, ["path", "status", "added", "removed"]) &&
        plainText(item.path) &&
        choice(item.status, ["added", "deleted", "modified"]) &&
        ((item.added === null && item.removed === null) ||
          (count(item.added) && count(item.removed))),
    )
  );
}

function isHostCheckEvidence(value: Record<string, unknown>) {
  const { diff, checks } = value;
  return (
    keys(value, [
      ...proposalIdentity,
      "title",
      "diff",
      "protectedPaths",
      "protectedPathsOmitted",
      "humanReviewPaths",
      "humanReviewPathsOmitted",
      "checks",
      "carriedOver",
      "verificationSteps",
      "approvalDigest",
      "exposure",
      "scopeGrowthEnvironment",
      "patch",
      "patchTruncated",
      "diffStatTruncated",
      "maskedFields",
    ]) &&
    value.maskedFields === undefined &&
    (value.scopeGrowthEnvironment === undefined ||
      validScopeGrowthEnvironment(value.scopeGrowthEnvironment)) &&
    (!Object.hasOwn(value, "carriedOver") ||
      (record(value.carriedOver) &&
        keys(value.carriedOver, carryOverProvenanceKeys) &&
        validCarryOverProvenance(value.carriedOver))) &&
    validVerificationSteps(value) &&
    (value.title === undefined || plainText(value.title)) &&
    value.gate === "host-check" &&
    value.effectivePolicy === "human" &&
    value.policySource === "invariant" &&
    value.invariant === "host-check" &&
    record(value.origin) &&
    value.origin.kind === "host" &&
    token(value.approvalDigest, digestPattern) &&
    record(diff) &&
    keys(diff, ["branch", "base", "candidate", "digest"]) &&
    plainText(diff.branch) &&
    token(diff.base, /^[a-f0-9]{40,64}$/) &&
    token(diff.candidate, /^[a-f0-9]{40,64}$/) &&
    token(diff.digest, digestPattern) &&
    textList(
      value.protectedPaths,
      500,
      0,
      (path: unknown) => typeof path === "string",
    ) &&
    count(value.protectedPathsOmitted) &&
    textList(
      value.humanReviewPaths,
      500,
      0,
      (path: unknown) => typeof path === "string",
    ) &&
    count(value.humanReviewPathsOmitted) &&
    multilineText(value.exposure) &&
    multilineText(value.diffStat) &&
    multilineText(value.patch) &&
    typeof value.patchTruncated === "boolean" &&
    typeof value.diffStatTruncated === "boolean" &&
    Array.isArray(checks) &&
    count(checks.length, 1, 8) &&
    checks.every(
      (check) =>
        record(check) &&
        keys(check, [
          "name",
          "declarationDigest",
          "matchedPaths",
          "matchedPathsOmitted",
          "argv",
          "envNames",
          "keychainServices",
          "vmCount",
          "carryOver",
        ]) &&
        (!Object.hasOwn(check, "carryOver") ||
          isHostCheckCarryOver(check.carryOver)) &&
        plainText(check.name) &&
        token(check.declarationDigest, digestPattern) &&
        textList(
          check.matchedPaths,
          500,
          0,
          (path: unknown) => typeof path === "string",
        ) &&
        count(check.matchedPathsOmitted) &&
        textList(
          check.argv,
          32,
          1,
          (arg: unknown) => typeof arg === "string",
        ) &&
        textList(check.envNames, 40, 0, (name: unknown): name is string =>
          token(name, /^[A-Z_][A-Z0-9_]*$/),
        ) &&
        textList(check.keychainServices, 8) &&
        count(check.vmCount, 0, 4),
    )
  );
}

export function isProposal(value: unknown): value is Proposal {
  if (!record(value)) return false;
  const { budgets, origin, modelText, pathViolations } = value;
  if (
    !["ref", "goalRef", "taskRef"].every(
      (key) =>
        !Object.hasOwn(value, key) || value[key] === null || isRef(value[key]),
    ) ||
    !token(value.digest, digestPattern) ||
    !plainText(value.id) ||
    !value.id ||
    !choice(value.status, ["pending", "approved", "rejected", "registered"]) ||
    !(value.gate === null || choice(value.gate, Object.keys(gateLabels))) ||
    !(
      value.effectivePolicy === null ||
      choice(value.effectivePolicy, ["human", "agent"])
    ) ||
    !(
      value.policySource === null ||
      choice(value.policySource, [
        "default",
        "request",
        "goal",
        "task",
        "operator-task",
        "operator-goal",
        "rule",
        "invariant",
      ])
    ) ||
    !Array.isArray(value.loosening) ||
    !value.loosening.every((gate) => choice(gate, Object.keys(gateLabels))) ||
    !["ruleId", "ruleName"].every(
      (key) =>
        !Object.hasOwn(value, key) ||
        plainText(value[key]) ||
        withheld(value[key]),
    ) ||
    (Object.hasOwn(value, "invariant") &&
      !choice(value.invariant, Object.keys(invariantLabels))) ||
    !["humanApprovalRequired", "humanAnswerRequired"].every(
      (key) => !Object.hasOwn(value, key) || value[key] === true,
    ) ||
    !record(origin) ||
    !(origin.kind === "actor"
      ? keys(origin, ["kind", "actor"]) && choice(origin.actor, actors)
      : keys(origin, ["kind"]) && choice(origin.kind, ["operator", "host"]))
  )
    return false;
  if (value.kind === "host-check") return isHostCheckEvidence(value);
  if (!validBudgets(budgets) || !record(modelText)) return false;
  if (Object.hasOwn(value, "approvalFailure")) {
    const { approvalFailure } = value;
    if (
      value.status !== "pending" ||
      !record(approvalFailure) ||
      !keys(approvalFailure, ["code", "next"]) ||
      !choice(approvalFailure.code, [
        "goal-text-too-large",
        "instruction-layer-too-large",
        "instruction-layer-invalid",
        "instruction-layer-unreadable",
      ]) ||
      !plainText(approvalFailure.next) ||
      approvalFailure.next.length > 160
    )
      return false;
  }
  if (Object.hasOwn(value, "maskedFields")) {
    const { maskedFields } = value;
    if (
      !textList(maskedFields, proposalMaskableFields.length, 1) ||
      new Set(maskedFields).size !== maskedFields.length ||
      !maskedFields.every((field) => {
        const known = proposalMaskableFields.find((name) => name === field);
        if (!known) return false;
        const text = proposalField(value, modelText, known);
        return (Array.isArray(text) ? text : [text]).some(
          (item) =>
            typeof item === "string" && item.includes(credentialMaskMarker),
        );
      })
    )
      return false;
  }
  const common = [
    ...proposalIdentity,
    "budgets",
    "pathViolations",
    "modelText",
    "maskedFields",
    "approvalFailure",
  ];
  if (value.kind === "integration")
    return (
      keys(value, [
        ...common,
        "changedPaths",
        "changedFiles",
        "changedLines",
        "reviewExecutionId",
        "protectedPaths",
        "humanReviewPaths",
        "protectedDigest",
        "hostChecksPassed",
        "verified",
        "verificationSteps",
      ]) &&
      validVerificationSteps(value) &&
      (["protectedPaths", "humanReviewPaths", "protectedDigest"].every(
        (key) => !Object.hasOwn(value, key),
      ) ||
        (textList(value.protectedPaths, 10_000, 1) &&
          textList(value.humanReviewPaths, 10_000, 1) &&
          token(value.protectedDigest, digestPattern))) &&
      (!Object.hasOwn(value, "hostChecksPassed") ||
        value.hostChecksPassed === true) &&
      (!Object.hasOwn(value, "verified") ||
        typeof value.verified === "boolean") &&
      (withheld(value.diffStat) || multilineText(value.diffStat)) &&
      count(value.changedFiles, 1, 10_000) &&
      (value.changedLines === null || count(value.changedLines)) &&
      (withheld(value.changedPaths) ||
        (textList(value.changedPaths, 10_000, 1) &&
          value.changedPaths.length === value.changedFiles)) &&
      textList(pathViolations, 0) &&
      plainText(value.reviewExecutionId) &&
      value.reviewExecutionId.length > 0 &&
      keys(modelText, ["verdict", "findings"]) &&
      choice(modelText.verdict, ["pass", "concern"]) &&
      (modelText.findings === null ||
        multilineText(modelText.findings) ||
        withheld(modelText.findings))
    );
  if (
    value.diffStat !== null ||
    (Object.hasOwn(value, "expectedToolchainProfile") &&
      !isBunProfile(value.expectedToolchainProfile)) ||
    !keys(modelText, ["description", "acceptance"]) ||
    !(
      multilineText(modelText.description) || withheld(modelText.description)
    ) ||
    !(
      textList(modelText.acceptance, 32, 1, multilineText) ||
      withheld(modelText.acceptance)
    )
  )
    return false;
  if (
    Object.hasOwn(value, "overlaps") &&
    !(
      Array.isArray(value.overlaps) &&
      value.overlaps.length <= 16 &&
      value.overlaps.every(
        (overlap: unknown) =>
          record(overlap) &&
          keys(overlap, [
            "goalId",
            "goalRef",
            "goalTitle",
            "paths",
            "omitted",
          ]) &&
          taskId(overlap.goalId) &&
          token(overlap.goalRef, /^G[1-9][0-9]*$/) &&
          plainText(overlap.goalTitle) &&
          textList(overlap.paths, 8, 1) &&
          count(overlap.omitted),
      )
    )
  )
    return false;
  const registration = [...common, "expectedToolchainProfile", "overlaps"];
  if (value.kind === "goal")
    return (
      keys(value, [
        ...registration,
        "paths",
        "profiles",
        "actors",
        "maxTasks",
        "dependsOn",
      ]) &&
      (!Object.hasOwn(value, "dependsOn") ||
        (Array.isArray(value.dependsOn) &&
          value.dependsOn.length >= 1 &&
          value.dependsOn.length <= 8 &&
          value.dependsOn.every(
            (dependency: unknown) =>
              record(dependency) &&
              keys(dependency, ["id", "ref", "title", "status"]) &&
              plainText(dependency.id) &&
              dependency.id.length > 0 &&
              token(dependency.ref, /^G[1-9][0-9]*$/) &&
              plainText(dependency.title) &&
              choice(dependency.status, ["active", "done", "cancelled"]),
          ))) &&
      (textList(value.paths, 64, 1) || withheld(value.paths)) &&
      textList(value.profiles, ROLE_PROFILES.Worker.length) &&
      value.profiles.every((profile) =>
        choice(profile, ROLE_PROFILES.Worker),
      ) &&
      Array.isArray(value.actors) &&
      value.actors.length <= 4 &&
      value.actors.every((actor) => choice(actor, actors.slice(1))) &&
      count(value.maxTasks, 1, 1000) &&
      textList(pathViolations, 0)
    );
  return (
    value.kind === "task" &&
    keys(value, [
      ...registration,
      "paths",
      "actor",
      "profile",
      "pathsAreAdvisory",
    ]) &&
    (!Object.hasOwn(value, "pathsAreAdvisory") ||
      value.pathsAreAdvisory === true) &&
    (textList(value.paths, 64) || withheld(value.paths)) &&
    (textList(pathViolations, 64) || withheld(pathViolations)) &&
    choice(value.actor, ["Executor", "Researcher"]) &&
    choice(value.profile, ROLE_PROFILES.Worker)
  );
}

export function statusRepository(value: unknown): Repository | null {
  if (!record(value)) throw new Error("invalid-response");
  const { project, repositoryPath } = value;
  if (
    !Object.hasOwn(value, "project") &&
    !Object.hasOwn(value, "repositoryPath")
  )
    return null;
  if (
    typeof project !== "string" ||
    !/^[a-z][a-z0-9-]{0,47}$/.test(project) ||
    !plainText(repositoryPath) ||
    (repositoryPath !== "." &&
      repositoryPath
        .split("/")
        .some((part) => !part || part === "." || part === ".."))
  )
    throw new Error("invalid-response");
  return { project, repositoryPath };
}

export function decodeBase64(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

const maxInputBytes = 16 * 1024;

export function* chunkInput(bytes: Uint8Array) {
  for (let offset = 0; offset < bytes.length; offset += maxInputBytes) {
    yield bytes.subarray(offset, offset + maxInputBytes);
  }
}

function clamp(value: number, min: number, max: number): number {
  return Number.isNaN(value)
    ? min
    : Math.min(max, Math.max(min, Math.trunc(value)));
}

export function clampSize(cols: number, rows: number) {
  return { cols: clamp(cols, 20, 500), rows: clamp(rows, 5, 200) };
}

export function estimateLabel(remainingMs: number | null) {
  if (remainingMs === null || remainingMs <= 0) return "";
  const minutes = Math.max(1, Math.round(remainingMs / 60_000));
  return `あと約 ${minutes} 分（現時点の計画では）`;
}

const localTime = new Intl.DateTimeFormat("ja-JP", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export function formatTimestamp(at: string | null, now = Date.now()) {
  if (at === null) return "—";
  const timestamp = Date.parse(at);
  if (!Number.isFinite(timestamp)) return "—";
  const age = now - timestamp;
  if (age >= 0 && age < 86_400_000) {
    const minutes = Math.floor(age / 60_000);
    return minutes === 0 ? "たった今" : `${minutes} 分前`;
  }
  return localTime.format(timestamp);
}

export function formatDuration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  return minutes === 0 ? "1 分未満" : `${minutes} 分`;
}

const tokenCount = new Intl.NumberFormat("ja-JP");

export function formatTokens(tokens: number | null) {
  return tokens === null ? "—" : tokenCount.format(tokens);
}

export function planningDraft(ref: string, title: string) {
  return `${ref}「${title}」が承認されました。Task に分けてください。`;
}

export function activityLabel({ running, queuedCount, yourTurn }: Activity) {
  const work = running.some(
    ({ resolvingDependencies }) => resolvingDependencies,
  )
    ? "依存を解決中"
    : running.some(({ preparingEnvironment }) => preparingEnvironment)
      ? "環境を準備中"
      : running.length
        ? `実行中 ${running.length}`
        : "AI は待機中";
  const queue =
    running.length || queuedCount ? ` · 順番待ち ${queuedCount}` : "";
  return `${work}${queue}${yourTurn ? ` · あなたの番 ${yourTurn}` : ""}`;
}

export function retryCommand(taskId: string, items: readonly PanelInboxItem[]) {
  // Reuse the host's shell quoting and retry eligibility for this target.
  return items.find(
    (item) =>
      item.kind === "task-failed" &&
      item.state !== "resolved" &&
      item.subject.taskId === taskId &&
      item.next.endsWith(` retry-task ${taskId}`),
  )?.next;
}
