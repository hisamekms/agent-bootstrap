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
};

const generated = readFileSync(model, "utf8");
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
    before: "malformed: held.malformedRoutingRecord,",
    after: "malformed: false,",
  },
  {
    label: "不正な置き換え元を候補から除外しない",
    path: runtime,
    before: "invalidOrigin: replacedTaskDiagnosis === null,",
    after: "invalidOrigin: false,",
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
    label: "対象外で人を待つ Task も対象にする",
    path: runtime,
    before: '}) === "Excluded"\n  )\n    return;\n\n  const snapshot',
    after: '}) === "RejectStage"\n  )\n    return;\n\n  const snapshot',
  },
  {
    label: "添付の候補を絞る前に保存履歴を拒否する",
    path: runtime,
    before: "const previous = held.prior.find(",
    after: `if (attachment && held.malformedRoutingRecord)
      return { kind: "rejected", rejection: { state } };
    const previous = held.prior.find(`,
  },
  {
    label: "壊れた回復記録の試行件数を添付の上限判定に使わない",
    path: runtime,
    before: "investigatorAttachmentExhausted(db, taskId, budget)",
    after: "false",
  },
  {
    label: "null の回復記録を添付の予算切れとして扱う",
    path: store,
    before: 'if (!stored || typeof stored !== "object") return false;',
    after: 'if (!stored || typeof stored !== "object") return true;',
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
    before: "sameHold: prior?.decision?.reason === holdReason,",
    after: "sameHold: false,",
  },
  {
    label: "中断した添付の実行も上限で飛ばす",
    path: runtime,
    before: "investigatorTargetFresh(!!run, !!reviewConcernExpired)",
    after: "investigatorTargetFresh(false, !!reviewConcernExpired)",
  },
  {
    label: "同じ revision で完了した診断を繰り返す",
    path: runtime,
    before: "const priorFacts = prior && { priorRevision: prior.revision };",
    after: "const priorFacts = undefined;",
  },
  {
    label: "保存した実行の原因を検査しない",
    path: runtime,
    before: "validRunCause: validInvestigatorCause(run?.cause),",
    after: "validRunCause: true,",
  },
  {
    label: "保存した実行 ID の型を検査しない",
    path: runtime,
    before: 'typeof run?.executionId === "string" &&',
    after: "run &&",
  },
  {
    label: "保存した空の実行 ID を許す",
    path: runtime,
    before: "{ runId: run.executionId }",
    after: '{ runId: run.executionId || "missing" }',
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
    before: "!validRecordedStop(savedStop, state.holdReason, now)",
    after: "false",
  },
  {
    label: "保存された停止理由を保留コードで検査する",
    path: store,
    before: "const observed = classifyStop({ code }, now);",
    after: "const observed = classifyStop({ code: hold }, now);",
  },
];
// 対象判定だけを書き換える。union match の一時変数名は生成物から取る。
function targetRule(name: string, before: string, after: string): Mutation {
  const start = generated.indexOf(`export function ${name}(`);
  assert.ok(start >= 0, name);
  const end = generated.indexOf("\n}", start) + 2;
  const source = generated.slice(start, end);
  const alias = source.match(/const (\$\d+) = facts;/)?.[1] ?? "";
  const from = before.replaceAll("@facts", alias);
  const to = after.replaceAll("@facts", alias);
  assert.equal(source.split(from).length, 2, `${name}: ${from}`);
  return {
    label: `${name}: ${before} → ${after}`,
    path: model,
    before: source,
    after: source.replace(from, () => to),
  };
}

const targetRules = [
  ...[
    "replan-retry-limit",
    "repeated-scope-request",
    "replan-limit",
    "investigator-replan",
    "scope-replan",
    "check-retry",
    "goal-note-scan-retry",
    "host-recovery-resumed",
    "recovery-resumed",
    "base-unavailable",
    "review-concern",
  ].map((code) =>
    targetRule("investigatorTargetHold", `'${code}'`, `'removed-${code}'`),
  ),
  ...(
    [
      ["investigatorScopeStops", "(hold === 'ReplanLimit')", "true"],
      ["investigatorScopeStops", "'human'", "'reply'"],
      ["investigatorScopeStops", "'replan'", "'reply'"],
      ["investigatorTargetReviewConcern", "(hold === 'ReviewConcern')", "true"],
      ["investigatorTargetReviewConcern", "(stage === 'ai-review')", "true"],
      ["investigatorTargetFresh", "!(hasRun)", "true"],
      ["investigatorTargetFresh", "!(reviewExpired)", "true"],
      ["investigatorTargetCanStart", "investigate ||", "false ||"],
      ["investigatorTargetCanStart", "|| replanning", "|| false"],
      ["investigatorTargetCanStart", "|| reviewConcern", "|| false"],
      ["investigatorTargetStop", "(kind === 'human-only')", "true"],
      ["investigatorTargetStop", "&& diagnosable", "&& true"],
      ["investigatorTargetStop", "(kind === 'budget-exhausted')", "true"],
      ["investigatorTargetStop", "!(code === taskBudgetHold())", "true"],
      ["investigatorTargetChecksAttachment", "!(replanning)", "true"],
      ["investigatorTargetChecksAttachment", "&& fresh", "&& true"],
      ["investigatorTargetChecksAttachment", "!(repeated)", "true"],
      ["investigatorTargetChecksAttachment", "(stop === 'Attachment')", "true"],
      ["investigatorTargetReadsAttachmentBudget", "!(exhausted)", "true"],
      ["investigatorTargetReadsAttachmentBudget", "!(hasSnapshot)", "true"],
    ] as const
  ).map(([name, before, after]) => targetRule(name, before, after)),
  ...(
    [
      ["@facts.validStage", "true"],
      ["(@facts.hold === 'ReplanStopped')", "false"],
      ["@facts.fresh && ((((", "true && (((("],
      ["!(@facts.canStart)", "false"],
      ["@facts.goalBoundary", "false"],
      ["@facts.goalWaiting", "false"],
      ["@facts.recoveryWaiting", "false"],
      ["(@facts.stage === 'plan')", "true"],
      ["(@facts.hold === 'BaseUnavailable')", "false"],
      ["(@facts.hold === 'HostRetry')", "false"],
      ["!(@facts.replanning)", "true"],
      [
        "@facts.priorRevision, @facts.revision,",
        "@facts.priorRevision, @facts.revision + 1,",
      ],
      ["(@facts.fresh && !(@facts.repeated))", "(true && !(@facts.repeated))"],
      ["!(@facts.repeated)", "true"],
      ["(@facts.stop === 'Other')", "false"],
      ["@facts.checkAttachment", "true"],
      ["@facts.exhausted", "false"],
      ["@facts.fallbackExhausted", "false"],
      ["(@facts.revision - 1)", "(@facts.revision - 2)"],
      ["@facts.sameHold", "true"],
      ["@facts.sameCause", "false"],
      ["!(@facts.reviewConcern)", "true"],
      ["@facts.invalidRepair", "false"],
      ["@facts.malformed", "false"],
      ["@facts.invalidOrigin", "false"],
      ["!(@facts.hasSnapshot)", "false"],
      ["@facts.hasRun", "true"],
      ["!(@facts.validRunCause)", "false"],
      ["!(@facts.runId != null)", "false"],
      ["(@facts.runId === '')", "false"],
      ["!(@facts.validRunAttachment)", "false"],
    ] as const
  ).map(([before, after]) =>
    targetRule("investigatorTargetDecision", before, after),
  ),
];

const targetWiring: Mutation[] = [
  {
    label: "修復記録の検証前に置き換え元の証拠を読む",
    path: runtime,
    before: "  const lastRepair = latestRepair(db, taskId);",
    after:
      "  diagnosisOrigin(db, state);\n  const lastRepair = latestRepair(db, taskId);",
  },
  {
    label: "読める回復記録でも添付上限のために読み直す",
    path: runtime,
    before: "investigatorTargetReadsAttachmentBudget(exhausted, !!snapshot) &&",
    after: "",
  },
];

const mutations = [
  ...invariants,
  ...requirements,
  ...modelPredicates,
  ...targetRules,
  ...wiring,
  ...targetWiring,
];

function run(index?: number) {
  const targetParity = "test/investigator-target-equivalence.test.ts";
  const files =
    index !== undefined && targetRules.includes(mutations[index]!)
      ? [targetParity]
      : [
          "test/investigator-routing-equivalence.test.ts",
          "test/investigator-holds.test.ts",
          ...(index === undefined ? [targetParity] : []),
        ];
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(index === undefined
        ? []
        : ["--preload", "./test/investigator-routing-mutations.ts"]),
      "--test-name-pattern",
      "^investigator routing ",
      ...files,
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: {
        ...process.env,
        AB_INVESTIGATOR_ROUTING_MUTATION: index?.toString(),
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

if (import.meta.main) {
  const baseline = run();
  assert.equal(baseline.status, 0, baseline.stdout + baseline.stderr);
  let detected = 0;
  for (const [index, mutation] of mutations.entries()) {
    const result = run(index);
    const failed = /^\(fail\) (investigator routing [^\n]+)/m.exec(
      result.stderr,
    )?.[1];
    if (
      result.status === 1 &&
      failed &&
      !result.stderr.includes("Unhandled error between tests")
    ) {
      detected++;
      console.log("FAILS AS EXPECTED " + mutation.label + " — " + failed);
    } else {
      console.error(
        "NOT DETECTED " + mutation.label + "\n" + result.stdout + result.stderr,
      );
    }
  }
  console.log(
    `Detected ${detected}/${mutations.length} (${invariants.length} invariants, ${requirements.length} requires, ${modelPredicates.length} model predicates, ${wiring.length} wiring, ${targetRules.length} target rules, ${targetWiring.length} target wiring)`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation =
    mutations[Number(process.env.AB_INVESTIGATOR_ROUTING_MUTATION)];
  assert.ok(mutation);
  preloadStoreHoldSource(
    "investigator-routing-mutation",
    new RegExp("/" + mutation.path.replace(".", "\\.") + "$"),
    (path) => {
      const source = readFileSync(path, "utf8");
      assert.equal(source.split(mutation.before).length, 2, mutation.label);
      return source.replace(mutation.before, mutation.after);
    },
  );
}
