// リポジトリのルートで bun test/investigator-routing-mutations.ts を実行する。
// 変異は Bun の preload で適用し、生成物は書き換えない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const model = "src/generated/domain/Workflow.ts";
const adapter = "src/local-orchestrator/investigator.ts";
const runtime = "src/local-orchestrator/investigator-runtime.ts";
const store = "src/local-orchestrator/investigator-store.ts";

type Mutation = {
  label: string;
  path: string;
  before: string;
  after: string;
  pattern?: string;
  additional?: { path: string; before: string; after: string }[];
  expectPass?: true;
};

const routingTests = "^investigator routing (?!target selection|SQL:)";
const targetTests = "^investigator routing (target selection|SQL:)";
const sqlTests = "^investigator routing SQL:";

const generated = readFileSync(model, "utf8");
const targetRecordFunction = generated.match(
  /^export function investigatorTargetRecordDecision\([^\n]*\n    return [^\n]*\n}/m,
)?.[0];
assert.ok(targetRecordFunction);
const emptyClassification = generated.match(
  /\(\((\$\d+)\.classification != null\) && \(\1\.classification === ''\)\)/,
)?.[0];
assert.ok(emptyClassification);

function omitGuard(rule: string, failure: "push" | "return"): Mutation {
  const marker =
    failure === "push" ? `violated.push('${rule}');` : `return '${rule}';`;
  const before = generated
    .split("\n")
    .find(
      (line) => line.trimStart().startsWith("if (") && line.endsWith(marker),
    );
  assert.ok(before, rule);
  return { label: rule, path: model, before, after: "" };
}

const invariants = [
  "stagePresent",
  "targetPresent",
  "evidencePresent",
  "savedRoundTrips",
  "savedCollisions",
].map((rule) => omitGuard(rule, "push"));
const requirements = [
  "roundTripLimit",
  "collisionLimit",
  "stageRetryCount",
  "replanCount",
].map((rule) => omitGuard(rule, "return"));
const modelPredicates: Mutation[] = [
  {
    label: "同じ Task で証拠を比較しない",
    path: model,
    before:
      "return (((prior.stage === current.stage) && (prior.target === current.target)) && (prior.evidence === current.evidence));",
    after:
      "return (prior.stage === current.stage) && (prior.target === current.target);",
  },
  {
    label: "置き換え Task で証拠まで比較する",
    path: model,
    before:
      "return (((priorClass === currentClass) && (prior.stage === current.stage)) && (prior.target === current.target));",
    after:
      "return priorClass === currentClass && investigatorCauseMatches(prior, current);",
  },
  {
    label: "再計画を上限と同じ回数で許す",
    path: model,
    before: "(consecutiveReplans >= diagnosisReplanLimit())",
    after: "(consecutiveReplans > diagnosisReplanLimit())",
  },
  {
    label: "段階を上限と同じ回数で再試行する",
    path: model,
    before: "(stageRetries >= stageRetryLimit)",
    after: "(stageRetries > stageRetryLimit)",
  },
  {
    label: "空文字の診断分類を許す",
    path: model,
    before: emptyClassification,
    after: "false",
  },
];
const queueStageGuard =
  'AND NOT ${v2StageRecordRejected("task_stages.task_id", "task_stages.revision")}';
const routingRejection = `EXISTS (
    SELECT 1 FROM events e WHERE e.subject_kind = 'task'
      AND e.subject_id = task_stages.task_id
      AND e.kind = 'task.hold-command-rejected'
      AND json_extract(e.data, '$.revision') = task_stages.revision
      AND json_extract(e.data, '$.request.route') = 'investigator-routing'
  )`;
const liveExecution = `EXISTS (
    SELECT 1 FROM executions e WHERE e.task_id = task_stages.task_id
      AND e.status IN ('queued', 'running')
  )`;
const wiring: Mutation[] = [
  {
    label: "保存した回数の invariant を迂回する",
    path: adapter,
    before: "checkInvestigatorRoutingCounts(counts).length ||",
    after: "",
  },
  {
    label: "振り分けコマンドの requires を迂回する",
    path: adapter,
    before:
      "checkRouteDiagnosisInvestigatorRoutingRequires(pendingRouting, params)",
    after: "false",
  },
  {
    label: "文字列の往復上限を生成関数に渡す",
    path: adapter,
    before: "safeTime(state.roundTripLimit)",
    after: "state.roundTripLimit",
  },
  {
    label: "欠損した診断分類を置き換え元と比べる",
    path: adapter,
    before: "diagnosis.class != null &&",
    after: "",
  },
  {
    label: "モデルの振り分け前に置き換え元の cause を検査しない",
    path: adapter,
    before:
      "(holds.replacedTaskDiagnosis &&\n          !validInvestigatorCause(holds.replacedTaskDiagnosis.cause))",
    after: "false",
  },
  {
    label: "不正な保存履歴を候補から除外しない",
    path: runtime,
    before: "held.malformedRoutingRecord,",
    after: "false,",
    pattern: targetTests,
  },
  {
    label: "モデルずれ時に置き換え元のガード節を削除する",
    path: runtime,
    before: "replacedTaskDiagnosis === null ||\n          snapshot === null",
    after: "snapshot === null",
    pattern:
      "^investigator routing target selection: host guards reject one corrupt Task",
  },
  {
    label: "モデルずれ時に中断記録のガード節を削除する",
    path: runtime,
    before: "run === null ||",
    after: "",
    pattern:
      "^investigator routing target selection: host guards reject one corrupt Task",
  },
  {
    label: "モデルずれ時に回復記録のガード節を削除する",
    path: runtime,
    before: "||\n          snapshot === null",
    after: "",
    pattern:
      "^investigator routing target selection: host guards reject one corrupt Task",
  },
  {
    label: "診断後の回復記録の拒否を無視する",
    path: runtime,
    before: "if (!snapshot) throw new InvestigatorHoldRejected(true);",
    after: "",
  },
  {
    label: "保護の保留前に始まったホスト検査ジョブを検査しない",
    path: runtime,
    before:
      "if (\n          store.hostCheckJob() ||\n          store.v2GoalDiscardRequested(state.goalId) ||",
    after: "if (\n          store.v2GoalDiscardRequested(state.goalId) ||",
  },
  {
    label: "実行が残っていない拒否 Task の Goal 枠を解放する",
    path: "src/local-orchestrator/workflow-store.ts",
    before: queueStageGuard,
    after: `${queueStageGuard} AND NOT (${routingRejection} AND NOT ${liveExecution})`,
  },
  {
    label: "拒否した Task の実行中に Goal の枠を解放する",
    path: "src/local-orchestrator/workflow-store.ts",
    before: queueStageGuard,
    after: `${queueStageGuard} AND NOT (${routingRejection} AND ${liveExecution})`,
  },
  {
    label: "対象外で人を待つ Task を再発した review-concern として扱う",
    path: runtime,
    before: "!!reviewConcern?.repeated",
    after: "true",
    pattern: targetTests,
  },
  {
    label: "添付の候補を絞る前に保存履歴を拒否する",
    path: runtime,
    before: "const previous = held.prior.find(",
    after: `if (attachment && held.malformedRoutingRecord) {
          rejected.push({ state });
          return [];
        }
        const previous = held.prior.find(`,
    pattern: targetTests,
  },
  {
    label: "壊れた回復記録の試行件数を添付の上限判定に使わない",
    path: runtime,
    before: "investigatorAttachmentExhausted(db, taskId, budget)",
    after: "false",
    pattern: targetTests,
  },
  {
    label: "null の回復記録を添付の予算切れとして扱う",
    path: store,
    before: "if (!stored) return false;",
    after: "if (!stored) return true;",
  },
  {
    label: "配列でない試行記録を添付の予算切れとして扱う",
    path: store,
    before: "if (!Array.isArray(attempts)) return false;",
    after: "if (!Array.isArray(attempts)) return true;",
  },
  {
    label: "停止理由を添付済みかどうかの判定に使わない",
    path: runtime,
    before: "storedObject(held.prior[0].decision)?.reason === state.holdReason",
    after: "false",
    pattern: targetTests,
  },
  {
    label: "中断した添付の実行も上限で飛ばす",
    path: runtime,
    before:
      "investigatorNeedsNewAttachment(\n            hold,\n            newDiagnosis,",
    after:
      "investigatorNeedsNewAttachment(\n            hold,\n            true,",
    pattern: targetTests,
  },
  {
    label: "同じ revision で完了した診断を繰り返す",
    path: runtime,
    before: "held.prior[0]?.revision === state.revision,",
    after: "false,",
    pattern: targetTests,
  },
  {
    label: "保存した実行の原因を検査しない",
    path: store,
    before:
      '!validInvestigatorCause(cause) ||\n    typeof attachment !== "boolean"',
    after: 'typeof attachment !== "boolean"',
  },
  {
    label: "保存した実行 ID の型を検査しない",
    path: store,
    before: 'typeof executionId !== "string" ||',
    after: "",
  },
  {
    label: "保存した空の実行 ID を許す",
    path: store,
    before: 'executionId === "" ||',
    after: "",
  },
  {
    label: "候補の拒否時に段階の検査を飛ばす",
    path: runtime,
    before: "if (!validateStoredV2TaskStage(db, audit, current)) return false;",
    after: "",
  },
  {
    label: "証拠を走査せず候補を拒否する",
    path: runtime,
    before: "    if (evidence) {\n      try {",
    after: "    if (false) {\n      try {",
  },
  {
    label: "拒否済みの revision でも保護の保留を書こうとする",
    path: runtime,
    before:
      "hasLiveWork(db, state.taskId) ||\n          hasRejectedTaskHold(db, state.taskId, state.revision)",
    after: "hasLiveWork(db, state.taskId)",
  },
  {
    label: "Goal の破棄要求後も拒否した候補に保護の保留を書く",
    path: runtime,
    before:
      "store.v2GoalDiscardRequested(state.goalId) ||\n          hasLiveWork(db, state.taskId) ||",
    after: "hasLiveWork(db, state.taskId) ||",
  },
  {
    label: "実行中の作業がある拒否候補にも保護の保留を書く",
    path: runtime,
    before:
      "hasLiveWork(db, state.taskId) ||\n          hasRejectedTaskHold(db, state.taskId, state.revision)",
    after: "hasRejectedTaskHold(db, state.taskId, state.revision)",
  },
  {
    label: "証拠の準備中に回復記録が壊れたら保護の保留も拒否する",
    path: runtime,
    before: "if (!boundary) throw new InvestigatorHoldRejected(true);",
    after: "throw new InvestigatorHoldRejected(true);",
  },
  {
    label: "証拠の準備中の scan-incomplete を境界として渡さない",
    path: runtime,
    before: 'failure === "credential-leak" || failure === "scan-incomplete"',
    after: 'failure === "credential-leak"',
  },
  {
    label: "モデルの記録拒否を保留の変更として扱う",
    path: runtime,
    before:
      'if (decision.reason === "investigator-routing-record")\n          throw new InvestigatorHoldRejected(true);',
    after: "",
  },
  {
    label: "段階の再試行回数を振り分けに渡さない",
    path: runtime,
    before: "stageRetries: context.stageRetries,",
    after: "stageRetries: 0,",
  },
  {
    label: "保護の保留でも壊れた回復記録を拒否する",
    path: runtime,
    before:
      'const hardStop = !!boundary || stop.kind === "boundary-violation";',
    after: "const hardStop = false;",
  },
  {
    label: "保存した境界違反の停止理由を保護に使わない",
    path: runtime,
    before:
      'const hardStop = !!boundary || stop.kind === "boundary-violation";',
    after: "const hardStop = !!boundary;",
  },
  {
    label: "境界違反の結果を修復の振り分けにも渡す",
    path: runtime,
    before: "          !boundary &&\n          diagnosis?.class",
    after: "          diagnosis?.class",
  },
  {
    label: "ハードストップより先に回数を検査する",
    path: adapter,
    before:
      'if (investigatorHardStop(modeledStop, answer))\n    return { action: "human", reason: "hard-stop" };',
    after: "",
  },
  {
    label: "不正な記録を監査に残さない",
    path: runtime,
    before:
      '      recordRejectedTaskHold(db, audit, current, {\n        actor: "host",\n        route: "investigator-routing",\n      });',
    after: "",
  },
  {
    label: "振り分けに診断結果を渡さない",
    path: runtime,
    before: "routeDiagnosis(result, routing)",
    after: 'routeDiagnosis("failed", routing)',
  },
  {
    label: "保存された停止理由を検査しない",
    path: store,
    before: "savedStop !== undefined && parsedStop === null",
    after: "false",
  },
  {
    label: "保存された停止理由を保留コードで検査する",
    path: store,
    before: "const observed = classifyStop({ code }, now);",
    after: "const observed = classifyStop({ code: hold }, now);",
  },
];
const targetWiring: Mutation[] = [
  {
    label: "今回の範囲変更を人に渡した場合も前の経路を読む",
    path: runtime,
    before: "!currentRoutedToHuman &&",
    after: "",
    pattern: "^investigator routing SQL: 現在の scope route",
  },
  {
    label: "Goal の境界があっても Goal 待ちを読む",
    path: runtime,
    before:
      "goalNoteBoundaryHold(db, state.goalId) ||\n                goalWaiting(store, state.goalId)",
    after: `(goalNoteBoundaryHold(db, state.goalId)
      ? (goalWaiting(store, state.goalId), true)
      : goalWaiting(store, state.goalId))`,
    pattern: "^investigator routing SQL: Goal 境界",
  },
  {
    label: "Goal 待ちがあっても回復待ちを読む",
    path: runtime,
    before:
      "goalWaiting(store, state.goalId) ||\n                v2RecoveryWait(db, state)",
    after: `(goalWaiting(store, state.goalId)
      ? (v2RecoveryWait(db, state), true)
      : v2RecoveryWait(db, state))`,
    pattern: "^investigator routing SQL: Goal 待ち",
  },
  {
    label: "新規添付が不要でも壊れた予算を読み直す",
    path: runtime,
    before: "const previous = held.prior.find(",
    after: `if (!snapshot && !investigatorNeedsNewAttachment(
      hold, newDiagnosis, repeatedReviewConcern, attachment
    )) investigatorAttachmentExhausted(db, taskId, budget);
    const previous = held.prior.find(`,
    pattern: "^investigator routing SQL: 診断だけでは",
  },
  {
    label: "回復記録が読めていても添付の予算を読み直す",
    path: runtime,
    before:
      "(!snapshot &&\n                investigatorAttachmentExhausted(db, taskId, budget))",
    after: "(investigatorAttachmentExhausted(db, taskId, budget) && !snapshot)",
    pattern: "^investigator routing SQL: 添付で正常な上限前の予算",
  },
  {
    label: "Investigator の有無を常に真として渡す",
    path: runtime,
    before: "!!investigate,",
    after: "true,",
  },
  {
    label: "Goal 待ちを無視する",
    path: runtime,
    before:
      "goalWaiting(store, state.goalId) ||\n                v2RecoveryWait",
    after: "v2RecoveryWait",
  },
  {
    label: "回復待ちを無視する",
    path: runtime,
    before: "||\n                v2RecoveryWait(db, state)",
    after: "",
  },
  {
    label: "review-concern の期限切れで中断した調査を無視する",
    path: runtime,
    before: "reviewConcernCanExpire(interrupted) &&",
    after: "",
  },
  {
    label: "review-concern の再発を常に偽として渡す",
    path: runtime,
    before: "const repeatedReviewConcern = !!reviewConcern?.repeated;",
    after: "const repeatedReviewConcern = false;",
  },
  {
    label: "同じ原因の添付判定に review-concern を渡さない",
    path: runtime,
    before: "!!previous,\n            !!reviewConcern,",
    after: "!!previous,\n            false,",
  },
  {
    label: "壊れた中断記録を調査なしとして渡す",
    path: runtime,
    before: 'run === null ? "Corrupt" : "Resumable"',
    after: 'run === null ? "None" : "Resumable"',
  },
  {
    label: "修復記録の検証結果に関わらず置き換え元の証拠を読む",
    path: runtime,
    before: "lastRepair === null ? undefined : diagnosisOrigin(db, state)",
    after: "diagnosisOrigin(db, state)",
    pattern: "^investigator routing SQL: 壊れた修復記録",
  },
].map(({ pattern = targetTests, ...mutation }) => ({ ...mutation, pattern }));

function targetRule(
  label: string,
  name: string,
  branch: string,
  changed: string,
  pattern = targetTests,
): Mutation {
  const before = generated.match(
    new RegExp(
      `^export function ${name}\\([^\\n]*\\n    return [^\\n]*\\n}`,
      "m",
    ),
  )?.[0];
  assert.ok(before, name);
  assert.equal(before.split(branch).length, 2, label);
  return {
    label,
    path: model,
    before,
    after: before.replace(branch, changed),
    pattern,
  };
}

const targetRules: Mutation[] = [
  ...[
    "replan-retry-limit",
    "repeated-scope-request",
    "replan-limit",
    "check-retry",
    "goal-note-scan-retry",
    "host-recovery-resumed",
    "recovery-resumed",
    "base-unavailable",
  ].map((code) =>
    targetRule(
      `${code} の保留を分類しない`,
      "investigatorHoldKind",
      `'${code}'`,
      "'unrecognized'",
      sqlTests,
    ),
  ),
  ...["investigatorReplanHold()", "'scope-replan'"].map((code) =>
    targetRule(
      `${code} の保留を再計画とみなさない`,
      "investigatorReplanningHold",
      code,
      "'unrecognized'",
    ),
  ),
  targetRule(
    "計画以外の base 待ちもホストに委ねる",
    "investigatorHoldKind",
    "planning &&",
    "true &&",
  ),
  targetRule(
    "その他の保留もホストに委ねる",
    "investigatorHoldKind",
    "'Other'",
    "'HostRecovery'",
  ),
  targetRule(
    "今回の人への振り分けを無視する",
    "scopeReplanLimitNeedsOperator",
    "return (currentRoutedToHuman",
    "return (false",
  ),
  targetRule(
    "前の再計画への振り分けを無視する",
    "scopeReplanLimitNeedsOperator",
    "|| previousRoutedToReplan",
    "|| false",
  ),
  targetRule(
    "AI Review 以外の review-concern も特別に扱う",
    "investigatorReviewConcernHold",
    "reviewing &&",
    "true &&",
  ),
  targetRule(
    "AI Review の保留を全て review-concern として扱う",
    "investigatorReviewConcernHold",
    "'review-concern'",
    "'actor-failed'",
  ),
  targetRule(
    "中断した調査にも review-concern の期限を適用する",
    "reviewConcernCanExpire",
    "!(interrupted === 'Resumable')",
    "true",
  ),
  targetRule(
    "壊れた中断記録にも新規診断の条件を適用する",
    "investigatorAppliesNewDiagnosisConditions",
    "(interrupted === 'None')",
    "(interrupted !== 'Resumable')",
  ),
  targetRule(
    "期限切れの review-concern にも新規診断の条件を適用する",
    "investigatorAppliesNewDiagnosisConditions",
    "!(reviewConcernExpired)",
    "true",
  ),
  targetRule(
    "通常の保留を Investigator がいても診断しない",
    "investigatorHasDiagnosisRoute",
    "((investigatorAvailable ||",
    "((false ||",
  ),
  targetRule(
    "Investigator が不在なら再計画を診断しない",
    "investigatorHasDiagnosisRoute",
    "(hold === 'Replanning')",
    "false",
  ),
  targetRule(
    "Investigator が不在なら review-concern を診断しない",
    "investigatorHasDiagnosisRoute",
    "|| reviewConcern",
    "|| false",
  ),
  targetRule(
    "Goal や回復の待ちを無視する",
    "investigatorNewDiagnosisDeferred",
    "return (waiting",
    "return (false",
  ),
  targetRule(
    "ホストによる回復を待たない",
    "investigatorNewDiagnosisDeferred",
    "(hold === 'HostRecovery')",
    "false",
  ),
  targetRule(
    "診断できない human-only 停止を診断する",
    "investigatorDiagnosableStop",
    "'Diagnosable'",
    "'HumanOnly'",
  ),
  targetRule(
    "上限以外の停止理由にも診断を添付する",
    "investigatorAttachmentStop",
    "'BudgetExhausted'",
    "'Diagnosable'",
  ),
  targetRule(
    "Task の予算切れに診断を添付する",
    "investigatorAttachmentStop",
    "!(code === taskBudgetHold())",
    "true",
  ),
  targetRule(
    "再計画も既診断なら対象外にする",
    "investigatorDiagnosisExcluded",
    "!(hold === 'Replanning')",
    "true",
  ),
  targetRule(
    "同じ revision の診断を繰り返す",
    "investigatorDiagnosisExcluded",
    "(diagnosedRevision ||",
    "(false ||",
  ),
  targetRule(
    "中断した調査も新規診断の停止条件で除く",
    "investigatorDiagnosisExcluded",
    "newDiagnosis &&",
    "true &&",
  ),
  targetRule(
    "review-concern の再発に通常の停止条件を求める",
    "investigatorDiagnosisExcluded",
    "!(repeatedReviewConcern)",
    "true",
  ),
  targetRule(
    "診断できる停止を除外する",
    "investigatorDiagnosisExcluded",
    "!(diagnosable)",
    "true",
  ),
  targetRule(
    "添付できる停止を除外する",
    "investigatorDiagnosisExcluded",
    "!(attachment)",
    "true",
  ),
  targetRule(
    "再計画も新規添付の条件で除く",
    "investigatorNeedsNewAttachment",
    "!(hold === 'Replanning')",
    "true",
  ),
  targetRule(
    "中断した調査も新規添付の条件で除く",
    "investigatorNeedsNewAttachment",
    "&& newDiagnosis",
    "&& true",
  ),
  targetRule(
    "review-concern の再発も新規添付の条件で除く",
    "investigatorNeedsNewAttachment",
    "!(repeatedReviewConcern)",
    "true",
  ),
  targetRule(
    "添付しない調査も新規添付の条件で除く",
    "investigatorNeedsNewAttachment",
    "&& attachment",
    "&& true",
  ),
  targetRule(
    "添付の予算切れを無視する",
    "investigatorAttachmentBlocked",
    "(budgetExhausted ||",
    "(false ||",
  ),
  targetRule(
    "直前に添付した保留にも添付する",
    "investigatorAttachmentBlocked",
    "|| sameHoldAttached",
    "|| false",
  ),
  targetRule(
    "同じ原因にも添付する",
    "investigatorAttachmentBlocked",
    "(sameCauseAttached &&",
    "(false &&",
  ),
  targetRule(
    "同じ原因の review-concern に再添付しない",
    "investigatorAttachmentBlocked",
    "!(reviewConcern)",
    "true",
  ),
  targetRule(
    "修復記録の拒否を普通の振り分け拒否にする",
    "investigatorTargetRecordDecision",
    "'RejectRepairRecord'",
    "'RejectRoutingRecord'",
  ),
  targetRule(
    "壊れた保存履歴を受け入れる",
    "investigatorTargetRecordDecision",
    "(invalidRouting ||",
    "(false ||",
    "^investigator routing target selection: record decision truth table",
  ),
  targetRule(
    "壊れた置き換え元を受け入れる",
    "investigatorTargetRecordDecision",
    "|| invalidOrigin",
    "|| false",
    "^investigator routing target selection: record decision truth table",
  ),
  targetRule(
    "壊れた回復記録を受け入れる",
    "investigatorTargetRecordDecision",
    "|| invalidRecovery",
    "|| false",
    "^investigator routing target selection: record decision truth table",
  ),
  targetRule(
    "壊れた中断記録を受け入れる",
    "investigatorTargetRecordDecision",
    "(interrupted === 'Corrupt')",
    "false",
    "^investigator routing target selection: record decision truth table",
  ),
  {
    label: "モデルが Accept を返すずれでも壊れた Task だけを拒否する",
    path: model,
    before: targetRecordFunction,
    after: targetRecordFunction.replace(/return [^\n]+/, "return 'Accept';"),
    pattern:
      "^investigator routing target selection: host guards reject one corrupt Task",
    expectPass: true,
  },
  targetRule(
    "正常な記録を振り分け拒否にする",
    "investigatorTargetRecordDecision",
    "'Accept'",
    "'RejectRoutingRecord'",
    "^investigator routing SQL: 有効な修復記録",
  ),
  targetRule(
    "review-concern の期限切れを無効にする",
    "reviewConcernCanExpire",
    "!(interrupted === 'Resumable')",
    "false",
    "^investigator routing target selection: review concern expiry truth table",
  ),
];

const mutations = [
  ...invariants,
  ...requirements,
  ...modelPredicates,
  ...wiring,
  ...targetWiring,
  ...targetRules,
];

function run(index?: number) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/investigator-routing-mutations.ts"]),
      "--test-name-pattern",
      index === undefined
        ? "^investigator routing "
        : (mutations[index]!.pattern ?? routingTests),
      "test/investigator-routing-equivalence.test.ts",
      "test/investigator-holds.test.ts",
      "test/investigator-target-equivalence.test.ts",
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: {
        ...process.env,
        AB_ONLY_INVESTIGATOR_MUTATION_INDEX: index?.toString(),
      },
      encoding: "utf8",
      timeout: mutationHarnessTimeoutMs,
      killSignal: "SIGKILL",
    },
  );
  const label =
    index === undefined
      ? "investigator-routing baseline"
      : `investigator-routing mutation ${mutations[index]!.label}`;
  throwIfMutationHarnessTimedOut(result, label);
  throwIfMutationTestTimedOut(result, label);
  assert.ifError(result.error);
  return result;
}

function selectedMutationIndex() {
  const rawIndex = process.env.AB_ONLY_INVESTIGATOR_MUTATION_INDEX;
  if (rawIndex === undefined) return undefined;
  assert.match(
    rawIndex,
    /^(0|[1-9]\d*)$/,
    `AB_ONLY_INVESTIGATOR_MUTATION_INDEX must be a non-negative decimal integer; received ${String(rawIndex)}`,
  );
  const index = Number(rawIndex);
  assert.ok(
    Number.isInteger(index) && index >= 0 && index < mutations.length,
    `AB_ONLY_INVESTIGATOR_MUTATION_INDEX must be an integer from 0 to ${mutations.length - 1}; received ${String(rawIndex)}`,
  );
  return index;
}

if (import.meta.main) {
  const selectedIndex = selectedMutationIndex();
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  let detected = 0;
  const notDetected: string[] = [];
  const entries =
    selectedIndex === undefined
      ? mutations.entries()
      : [[selectedIndex, mutations[selectedIndex]!] as const][
          Symbol.iterator
        ]();
  for (const [index, mutation] of entries) {
    const result = run(index);
    const output = result.stdout + result.stderr;
    if (mutation.expectPass) {
      if (result.status === 0) {
        detected++;
        console.log("SAFE UNDER MODEL DRIFT " + mutation.label);
      } else {
        notDetected.push(mutation.label);
        console.error(
          "UNSAFE UNDER MODEL DRIFT " +
            mutation.label +
            "\n" +
            result.stdout +
            result.stderr,
        );
      }
      continue;
    }
    const failed = /^\(fail\) (investigator routing [^\n]+)/m.exec(output)?.[1];
    if (
      result.status === 1 &&
      failed &&
      !output.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log("FAILS AS EXPECTED " + mutation.label + " — " + failed);
    } else {
      notDetected.push(mutation.label);
      console.error(
        "NOT DETECTED " + mutation.label + "\n" + result.stdout + result.stderr,
      );
    }
  }
  console.log(
    `Detected ${detected}/${selectedIndex === undefined ? mutations.length : 1} (${invariants.length} invariants, ${requirements.length} requires, ${modelPredicates.length} routing predicates, ${wiring.length} routing wiring, ${targetRules.length} target rules, ${targetWiring.length} target wiring)`,
  );
  if (notDetected.length)
    console.error("NOT DETECTED MUTATIONS: " + notDetected.join("、"));
  assert.equal(
    detected,
    selectedIndex === undefined ? mutations.length : 1,
    notDetected.join("、"),
  );
} else {
  const index = selectedMutationIndex();
  assert.ok(index !== undefined, "Mutation preload requires a selected index");
  const mutation = mutations[index]!;
  const edits = [mutation, ...(mutation.additional ?? [])];
  const paths = [...new Set(edits.map(({ path }) => path))];
  preloadStoreHoldSource(
    "investigator-routing-mutation",
    new RegExp(
      "/(?:" +
        paths.map((path) => path.replaceAll(".", "\\.")).join("|") +
        ")$",
    ),
    (path) => {
      return edits
        .filter((edit) => path.endsWith(edit.path))
        .reduce(
          (source, edit) => {
            assert.equal(source.split(edit.before).length, 2, mutation.label);
            return source.replace(edit.before, edit.after);
          },
          readFileSync(path, "utf8"),
        );
    },
  );
}
