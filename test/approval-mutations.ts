// bun test/approval-mutations.ts
// DomainTrail が生成したガードとホストの配線を preload で置き換える。
// モデル、生成物、テスト対象のファイルは書き換えない。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mutationHarnessTimeoutMs,
  throwIfMutationHarnessTimedOut,
  throwIfMutationTestTimedOut,
} from "./mutation-harness-timeout.ts";
import ts from "typescript";
import { preloadStoreHoldSource } from "./v2-store-hold-process.ts";

const workflow = "src/generated/domain/Workflow.ts";
const model = readFileSync(workflow, "utf8");
const tree = ts.createSourceFile(workflow, model, ts.ScriptTarget.Latest);

function modelFunction(name: string) {
  const declaration = tree.statements.find(
    (node): node is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  assert.ok(declaration?.body, name);
  return declaration.body;
}

function removeGuard(fn: string, rule: string) {
  const guard = modelFunction(fn).statements.find(
    (node) =>
      ts.isIfStatement(node) && node.getText(tree).includes(`'${rule}'`),
  );
  assert.ok(guard, fn + " " + rule);
  return {
    label: fn + " " + rule,
    path: workflow,
    before: guard.getText(tree),
    after: "",
  };
}

function mutateFunction(fn: string, pattern: string | RegExp, after: string) {
  const body = modelFunction(fn).getText(tree);
  const before =
    typeof pattern === "string" ? pattern : body.match(pattern)?.[0];
  assert.ok(before, fn + " " + pattern);
  assert.ok(body.includes(before), fn + " " + before);
  assert.equal(body.split(before).length, 2, fn + " " + before);
  return {
    label: fn + " " + before,
    path: workflow,
    before: body,
    after: body.replace(before, after),
  };
}

const invariants = [
  "baseCommit",
  "headCommit",
  "checkVersion",
  "reviewVersion",
].map((rule) => removeGuard("checkCheckApprovalRecord", rule));
const requirements = [
  "queued",
  "checks",
  "validTuple",
  "boundTuple",
  "reviewDecision",
].map((rule) =>
  removeGuard("checkBindMergeApprovalMergeApprovalGateRequires", rule),
);
const modelPredicates = [
  ...[
    "checkApprovalBindingMatches",
    "mergeApprovalTupleMatches",
    "strictQueueApprovalCarries",
  ].flatMap((fn) =>
    ["base", "head"].map((pin) =>
      mutateFunction(fn, `(approved.${pin} === current.${pin})`, "true"),
    ),
  ),
  mutateFunction("queueApprovalNext", "(hasApprovals && allCarry)", "allCarry"),
  mutateFunction(
    "checkApprovalStep",
    "((next.base === previous.base) && (next.head === previous.head))",
    "(next.head === previous.head)",
  ),
  mutateFunction("checkApprovalStep", "(next.head === previous.head)", "true"),
  mutateFunction(
    "checkApprovalStep",
    "(next.attempt === (previous.attempt + 1))",
    "true",
  ),
  mutateFunction("humanApprovalRecorded", "(answerer === 'human')", "true"),
  mutateFunction("automaticMergeAuthorized", "!(humanOnly)", "true"),
  mutateFunction(
    "mergeReviewDecisionAllowed",
    "!(policy.humanPathPolicyUnavailable)",
    "true",
  ),
  mutateFunction(
    "mergeReviewDecisionAllowed",
    /sameApprovalNumber\(\$\d+\.goalRevision, policy\.goalRevision\)/,
    "true",
  ),
  mutateFunction(
    "mergeAuthorizationCurrent",
    "sameApprovalText(authorizationId, currentAuthorizationId)",
    "true",
  ),
  mutateFunction(
    "carriesRuleMergeApproval",
    "sameApprovalText(savedPatch, patch)",
    "true",
  ),
  mutateFunction("carriesRuleMergeApproval", "(tier === 'ai-tier')", "true"),
];

const wiring = [
  ...[
    ["to", "AND json_extract(approved.data, '$.to') = 'merge-queue'"],
    [
      "revision",
      "AND json_extract(approved.data, '$.revision') = json_extract(approval.data, '$.revision') + 1",
    ],
    [
      "base",
      "AND json_extract(approved.data, '$.base') = json_extract(approval.data, '$.base')",
    ],
    [
      "candidate",
      "AND json_extract(approved.data, '$.candidate') = json_extract(approval.data, '$.head')",
    ],
    [
      "prNumber",
      "AND json_extract(approved.data, '$.prNumber') = json_extract(approval.data, '$.prNumber')",
    ],
    [
      "attempt",
      "AND json_extract(approved.data, '$.attempt') = json_extract(approval.data, '$.journalAttempt')",
    ],
    ["approved kind", "AND approved.kind = 'task.stage-changed'"],
    ["approved after approval", "AND approved.rowid > approval.rowid"],
    ["action", "AND json_extract(approval.data, '$.action') = 'approve'"],
    [
      "carried marker",
      "AND json_type(approval.data, '$.answerer.carried') IS NULL",
    ],
    ["approval kind", "AND approval.kind = 'task.operator-action'"],
  ].map(([name, condition]) => ({
    label: `carry wait ignores ${name} binding`,
    path: "src/local-orchestrator/workflow-store.ts",
    before: condition!,
    after: "AND 1 = 1",
    assertionFailure: true,
    test: [
      `carry invalidation binding rejects a mismatch in ${name}`,
      "test/db-read-boundary.test.ts",
    ],
  })),
  ...[
    ["numeric tier", '(tier !== "ai" && tier !== "human") ||'],
    ["missing reasons", "!Array.isArray(reasons) ||", "false ||"],
    ["unknown reason entry", "!reasons.every(knownReviewTierReason) ||"],
    ["string paths", "!storedStrings(paths) ||"],
    ["negative outsidePredicted", "!reviewTierCount(outsidePredicted) ||"],
    ["null outsidePredictedPaths", "!storedStrings(outsidePredictedPaths) ||"],
    [
      "boolean changedFiles",
      "(changedFiles !== undefined && !reviewTierCount(changedFiles)) ||",
    ],
    [
      "null changedLines",
      "(changedLines !== undefined && !reviewTierCount(changedLines)) ||",
    ],
    ["boolean journalAttempt", "!reviewTierCount(journalAttempt) ||"],
    [
      "boolean goalAutoMergeRevision",
      "!reviewTierCount(goalAutoMergeRevision) ||",
    ],
    [
      "numeric head",
      'typeof head !== "string" ||\n    typeof base !== "string" ||',
      'typeof base !== "string" ||',
    ],
    [
      "numeric base",
      'typeof base !== "string" ||\n    !reviewTierCount(journalAttempt) ||',
      "!reviewTierCount(journalAttempt) ||",
    ],
    [
      "null reviewRulesVersion",
      'typeof reviewRulesVersion !== "string" ||\n    !reviewTierCount(goalAutoMergeRevision) ||',
      "!reviewTierCount(goalAutoMergeRevision) ||",
    ],
    [
      "string checksCurrent",
      'typeof checksCurrent !== "boolean"\n  )\n    return false;',
      "false\n  )\n    return false;",
    ],
    [
      "missing checkConfigVersion",
      '(checkConfigVersion !== null && typeof checkConfigVersion !== "string") ||',
    ],
    [
      "missing checkVersion",
      '(checkVersion !== null && typeof checkVersion !== "string") ||\n    typeof checksCurrent !== "boolean"',
      'typeof checksCurrent !== "boolean"',
    ],
    ["string prNumber", "(prNumber !== null && !reviewTierCount(prNumber)) ||"],
    [
      "numeric malformedReasons marker",
      '(malformedReasons !== undefined && typeof malformedReasons !== "boolean")',
      "false",
    ],
    [
      "duplicate reason check",
      "new Set(reasons).size !== reasons.length ||",
      "false ||",
    ],
    [
      "path count limit",
      "paths.length > REVIEW_TIER_PATH_LIMIT ||",
      "false ||",
    ],
    ["plain text path check", "!paths.every(plainText) ||", "false ||"],
  ].map(([field, before, after]) => ({
    label: `saved review tier accepts ${field}`,
    path: "src/local-orchestrator/workflow-store.ts",
    before: before!,
    after: after ?? "",
    assertionFailure: true,
    test: [
      field === "duplicate reason check"
        ? "Review tier evidence normalizes duplicate review reasons$"
        : field === "path count limit"
          ? "Review tier evidence normalizes too many review paths$"
          : field === "plain text path check"
            ? "Review tier evidence normalizes control character review path$"
            : `Review tier evidence normalizes ${field}$`,
      "test/db-read-boundary.test.ts",
    ],
  })),
  {
    label: "saved review tier drops the marker from a malformed binding",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "// Preserve the marker when repairing the latest record's binding as well.\n  if (!saved || !validReviewTierBinding(saved))\n    return malformedReviewTier(saved?.malformedReasons === true);",
    after:
      "// Preserve the marker when repairing the latest record's binding as well.\n  if (!saved || !validReviewTierBinding(saved))\n    return malformedReviewTier();",
    assertionFailure: true,
    test: [
      "Review tier evidence normalizes malformed binding with marker$",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label:
      "saved review tier drops the marker from an older matching malformed binding",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "saved = storedJsonObject(matching.data);\n    if (!saved || !validReviewTierBinding(saved))\n      return malformedReviewTier(saved?.malformedReasons === true);",
    after:
      "saved = storedJsonObject(matching.data);\n    if (!saved || !validReviewTierBinding(saved))\n      return malformedReviewTier();",
    assertionFailure: true,
    test: [
      "Review tier evidence preserves the marker on an older matching broken binding$",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "review tier skips the latest binding check for a nonmatching tuple",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "if (!saved || !validReviewTierBinding(saved))\n    return malformedReviewTier(saved?.malformedReasons === true);\n  if (!latest.matchesTuple) {",
    after:
      "if (!saved) return malformedReviewTier();\n  if (!latest.matchesTuple) {",
    assertionFailure: true,
    test: [
      "Review tier evidence checks the latest binding before using an older match",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "Publisher marks every malformed review tier record",
    path: "src/publish/tasks.ts",
    before:
      "malformedAuditExists && !preserveMarker\n        ? evidence\n        : { ...evidence, malformedReasons: true }",
    after: "{ ...evidence, malformedReasons: true }",
    assertionFailure: true,
    test: [
      "multiple malformed saved review records for one Task",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Publisher drops an existing malformed marker during binding repair",
    path: "src/publish/tasks.ts",
    before:
      "malformedAuditExists && !preserveMarker\n        ? evidence\n        : { ...evidence, malformedReasons: true }",
    after:
      "malformedAuditExists\n        ? evidence\n        : { ...evidence, malformedReasons: true }",
    assertionFailure: true,
    test: [
      "malformed binding preserves its saved marker during repair",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Publisher reports every malformed review tier record",
    path: "src/publish/tasks.ts",
    before: "!this.#reportedMalformedReviewReasons.has(state.taskId)",
    after: "true",
    assertionFailure: true,
    test: [
      "multiple malformed saved review records for one Task",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Publisher drops the malformed review reason when the diff recovers",
    path: "src/publish/tasks.ts",
    before:
      "malformedReasons || previousReasons.includes(reviewTierReasonsInvalid)",
    after: "malformedReasons",
    assertionFailure: true,
    test: [
      "malformed saved review reasons keep human review when the diff recovers",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Publisher carries a malformed saved reason into human approval",
    path: "src/publish/tasks.ts",
    before: "!evaluation.reasonsInvalid &&",
    after: "true &&",
    assertionFailure: true,
    test: [
      "clean sibling rebase uses the correct review path for human-malformed-reasons",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Publisher skips malformed review repair during PR recording",
    path: "src/publish/tasks.ts",
    before: "if (evaluation.malformedReasons) {",
    after: "if (false) {",
    also: [
      {
        before:
          'state.stage === "human-review" && evaluation?.malformedReasons',
        after: "false",
      },
    ],
    assertionFailure: true,
    test: [
      "clean sibling rebase uses the correct review path for human-malformed-reasons",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Publisher PR recording drops the saved malformed marker",
    path: "src/publish/tasks.ts",
    before: "              evaluation.malformedReasonsMarked,",
    after: "              false,",
    assertionFailure: true,
    test: [
      "PR recording preserves a malformed marker after recovering a created PR$",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "protocol accepts duplicate review reasons",
    path: "src/operator-ui/web/protocol.ts",
    before: "new Set(value.reasons).size === value.reasons.length",
    after: "true",
    assertionFailure: true,
    test: [
      "Workplace validates review tier reason limits and uniqueness$",
      "test/operator-ui-protocol.test.ts",
    ],
  },
  {
    label: "protocol accepts too many review reasons",
    path: "src/local-orchestrator/review-reasons.ts",
    before:
      "export const REVIEW_TIER_REASON_LIMIT = reviewTierReasonValues.length;",
    after: "export const REVIEW_TIER_REASON_LIMIT = 12;",
    assertionFailure: true,
    test: [
      "Workplace validates review tier reason limits and uniqueness$",
      "test/operator-ui-protocol.test.ts",
    ],
  },
  {
    label:
      "Publisher skips the transition when repairing malformed review reasons",
    path: "src/publish/tasks.ts",
    before:
      'return transitionV2Task(db, audit, state.taskId, state.revision, {\n          stage: "human-review",\n          reason: reviewTierReasonsInvalid,\n        });',
    after: "return null;",
    assertionFailure: true,
    test: [
      "multiple malformed saved review records for one Task",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "carry wait accepts an approval with carriedFrom",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "AND json_type(approval.data, '$.carriedFrom') IS NULL",
    after: "AND 1 = 1",
    test: [
      "unverified carry keeps human review after malformed reapproval: carriedFrom only",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "carry wait accepts an approval from another origin",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "AND json_extract(approval.data, '$.origin') IN ('cli', 'operator-ui')",
    after: "AND 1 = 1",
    test: [
      "unverified carry keeps human review after malformed reapproval: different origin",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "carry wait accepts a non-human approval",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "AND json_extract(approval.data, '$.answerer.kind') = 'human'",
    after: "AND 1 = 1",
    test: [
      "unverified carry keeps human review after malformed reapproval: non-human answerer",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "carry wait accepts an unpaired or mismatched stage change",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "ON approved.subject_id = approval.subject_id\n             AND approved.subject_kind = 'task' AND approved.kind = 'task.stage-changed'\n             AND approved.rowid > approval.rowid\n             AND json_extract(approved.data, '$.reason') = 'operator-approve'\n             AND json_extract(approved.data, '$.to') = 'merge-queue'\n             AND json_extract(approved.data, '$.revision') = json_extract(approval.data, '$.revision') + 1\n             AND json_extract(approved.data, '$.base') = json_extract(approval.data, '$.base')\n             AND json_extract(approved.data, '$.candidate') = json_extract(approval.data, '$.head')\n             AND json_extract(approved.data, '$.prNumber') = json_extract(approval.data, '$.prNumber')\n             AND json_extract(approved.data, '$.attempt') = json_extract(approval.data, '$.journalAttempt')",
    after: "ON approved.subject_id = approval.subject_id",
    test: [
      "unverified carry keeps human review after malformed reapproval: unpaired stage change",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "store approves unreadable Check evidence",
    path: "src/local-orchestrator/store.ts",
    before: "        !checkInputs\n",
    after: "        false\n",
    test: [
      "Check approval validates stored evidence",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "store resumes a Check approval hold from another stage",
    path: "src/local-orchestrator/store.ts",
    before:
      'state.holdReason === "check-approval-required" &&\n        state.stage !== "check"',
    after: "false",
    test: [
      "resuming a Check approval hold at another stage",
      "test/conductor-runtime.test.ts",
    ],
  },
  {
    label: "store revives Check approval after a new request",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "AND NOT EXISTS (\n        SELECT 1 FROM events later WHERE later.subject_kind = 'task'",
    after:
      "AND NOT EXISTS (\n        SELECT 1 FROM events later WHERE 0 AND later.subject_kind = 'task'",
    test: [
      "resuming unreadable Check evidence",
      "test/conductor-runtime.test.ts",
    ],
  },
  {
    label: "Publisher skips sampling when the saved rate is invalid",
    path: "src/publish/tasks.ts",
    before: "const sampled =\n          rateInvalid ||",
    after: "const sampled =\n          !rateInvalid &&",
    test: [
      "v2 ai-tier writes a rule approval and samples at saved rate",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "store records unreadable Check evidence as a stale display",
    path: "src/local-orchestrator/store.ts",
    before: 'throw new OperatorApprovalRejected(state, "evidence-unreadable");',
    after: 'throw new OperatorApprovalRejected(state, "stale-display");',
    test: [
      "Check approval validates stored evidence: missing input patch",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label:
      "store gives an unreadable Check binding priority over unreadable evidence",
    path: "src/local-orchestrator/store.ts",
    before: 'throw new OperatorApprovalRejected(state, "evidence-unreadable");',
    after: `throw new OperatorApprovalRejected(
      state, bindingReadable ? "evidence-unreadable" : "binding-unreadable",
    );`,
    test: [
      "Check approval validates stored evidence: unreadable binding and evidence",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "store records an unreadable Check binding as a stale display",
    path: "src/local-orchestrator/store.ts",
    before: 'bindingReadable ? "stale-display" : "binding-unreadable",',
    after: '"stale-display",',
    test: [
      "Check approval validates stored evidence: invalid config version",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "store drops the Check approval rejection reason from the audit",
    path: "src/local-orchestrator/store.ts",
    before: "auditRejectedTaskHold(db, audit, task, request, error.reason);",
    after: "auditRejectedTaskHold(db, audit, task, request);",
    test: [
      "Check approval validates stored evidence: invalid config version",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label:
      "store accepts a different source when the carried approval reference is missing",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "WHERE source.id = ? AND carried.id = ?",
    after: "WHERE ? IS NOT NULL AND carried.id = ?",
    test: ["carried-source-missing", "test/task-publish.test.ts"],
  },
  {
    label: "store skips verification of carried human approvals",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "if (!v2HumanApprovalCarryVerified(db, state.taskId, approval)) return null;\n  const id =",
    after: "const id =",
    test: [
      "human approval carry verifies its source: missing rebase",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "human approval carry verifies only the latest link",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "    current = source;",
    after: "    break;",
    test: [
      "human approval carry verifies its source: two approval-only rebases with a missing first rebase",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "human approval carry accepts a different approval origin",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "if (!source || source.data.origin !== current.data.origin) return false;",
    after: "if (!source) return false;",
    test: [
      "human approval carry verifies its source: different approval origin",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "rebase accepts an unverified carried human approval as its source",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "if (!v2HumanApprovalCarryVerified(db, state.taskId, approval)) return null;\n  const answerer =",
    after: "const answerer =",
    test: [
      "human approval carry verifies its source: missing rebase",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "PR republication ignores the renewed human review requirement",
    path: "src/publish/tasks.ts",
    before:
      "if (!carried && (evaluation.humanRebase || evaluation.carryRejected))",
    after: "if (!carried && evaluation.humanRebase)",
    test: [
      "Publisher waits for renewed human review after an unverified carry in human-review until revise",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Goal auto-merge accepts an unverified carried human approval",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "if (!v2HumanApprovalCarryVerified(db, state.taskId, approval)) return null;\n  const human =",
    after: "const human =",
    test: [
      "human approval carry verifies its source: missing rebase",
      "test/db-read-boundary.test.ts",
    ],
  },
  {
    label: "store accepts a carried human authorization without its source",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "if (carriedFrom !== null) {",
    after: "if (false) {",
    test: [
      "human merge authorization validates the saved carry reference",
      "test/db-read-boundary.test.ts",
    ],
  },
  ...[
    {
      label: "carry accepts a missing rebase record",
      before:
        "AND EXISTS (\n         SELECT 1 FROM events rebase WHERE rebase.subject_kind = 'task'",
      after:
        "AND NOT EXISTS (\n         SELECT 1 FROM events rebase WHERE 0 AND rebase.subject_kind = 'task'",
      test: "human approval carry rejects missing rebase",
    },
    {
      label: "carry accepts a different rebase previousBase",
      before:
        "AND json_extract(rebase.data, '$.previousBase') = json_extract(source.data, '$.base')",
      after: "",
      test: "human approval carry rejects rebase previousBase mismatch",
    },
    {
      label: "carry accepts a different rebase attempt",
      before: "AND json_extract(rebase.data, '$.journalAttempt') = ?",
      after: "AND ? IS NOT NULL",
      test: "human approval carry rejects rebase attempt mismatch",
    },
    {
      label: "carry accepts a different rebase base",
      before: "AND json_extract(rebase.data, '$.base') = ?",
      after: "AND ? IS NOT NULL",
      test: "human approval carry rejects rebase base mismatch",
    },
    {
      label: "carry accepts a rebase outside the approval interval",
      before: "AND rebase.rowid BETWEEN source.rowid + 1 AND carried.rowid - 1",
      after: "AND rebase.rowid >= source.rowid + 1",
      test: "human approval carry rejects rebase after carried approval",
    },
    {
      label: "carry accepts a rebase before the source approval",
      before: "source.rowid + 1",
      after: "0",
      test: "human approval carry rejects rebase before source approval",
    },
    {
      label: "carry accepts a different rebase event kind",
      before: "AND rebase.kind = 'task.base-updated'",
      after: "",
      test: "human approval carry rejects rebase kind mismatch",
    },
    {
      label: "carry accepts a different reviewRulesVersion",
      before: "    tuple.reviewRulesVersion !== target.reviewRulesVersion ||\n",
      after: "",
      test: "human approval carry rejects reviewRulesVersion mismatch",
    },
    {
      label: "carry accepts a different prNumber",
      before: "    tuple.prNumber !== target.prNumber ||\n",
      after: "",
      test: "human approval carry rejects prNumber mismatch",
    },
    {
      label: "human carry accepts a source that was revised",
      before: 'approvalText(source.action) ?? "",',
      after: '"approve",',
      test: "human approval carry rejects source revised",
    },
    {
      label: "human carry accepts a non-human source answerer",
      before:
        'approvalText(source.action) ?? "",\n          approvalText(answerer?.kind) ?? "",\n          approvalText(source.origin) ?? "",',
      after:
        'approvalText(source.action) ?? "",\n          "human",\n          approvalText(source.origin) ?? "",',
      test: "human approval carry rejects non-human source answerer",
    },
    {
      label: "human carry accepts a different source origin",
      before: 'approvalText(source.origin) ?? ""',
      after: '"operator-ui"',
      test: "human approval carry rejects different source origin",
    },
    {
      label: "human carry accepts a later source authorization",
      before: "AND (? IS NULL OR rowid < ?)",
      after: "AND (? IS NULL OR ? IS NOT NULL)",
      test: "human approval carry rejects source authorization after carried authorization",
    },
    {
      label: "carry accepts an empty source patchId",
      before: "    !source.patchId ||\n",
      after: "",
      test: "human approval carry rejects empty source patchId",
    },
    {
      label: "carry accepts a non-string source patchId",
      before: '    typeof source.patchId !== "string" ||\n',
      after: "",
      test: "human approval carry rejects non-string source patchId",
    },
    {
      label:
        "human carry tries to read authorization without a source approval",
      before: "      source &&\n      readV2HumanMergeAuthorization",
      after: `      source
        ? readV2HumanMergeAuthorization`,
      also: [
        {
          before: "        before: row.position,\n      });",
          after:
            "        before: row.position,\n      })\n        : { method, origin, reviewDigest };",
        },
      ],
      test: "human approval carry rejects missing source approval",
    },
    {
      label: "carry accepts an invalid source approval tuple",
      before: "    !validMergeApprovalTuple(tuple) ||\n",
      after: "",
      test: "human approval carry rejects invalid source tuple",
    },
    {
      label: "carry accepts an invalid carried approval tuple",
      before:
        "!validMergeApprovalTuple(target) || target.journalAttempt === undefined",
      after: "target.journalAttempt === undefined",
      test: "human approval carry rejects invalid carried tuple",
    },
    {
      label: "carry accepts a source from another Task",
      before: "carried.subject_id = source.subject_id AND carried.subject_kind",
      after: "carried.subject_kind",
      also: [
        {
          before: "AND carried.id = ? AND source.subject_id = ?",
          after: "AND carried.id = ? AND ? IS NOT NULL",
        },
      ],
      test: "human approval carry rejects source on another Task",
    },
    {
      label: "carry accepts a rebase on another Task",
      before: "rebase.subject_id = source.subject_id AND rebase.kind",
      after: "rebase.kind",
      test: "human approval carry rejects rebase on another Task",
    },
    {
      label: "carry accepts a source whose subject kind is not Task",
      before: "AND source.subject_kind = 'task' AND source.kind = ?",
      after: "AND source.kind = ?",
      test: "human approval carry rejects source subject kind is not Task",
    },
    {
      label: "human carry accepts a rule as its source",
      before: "AND source.subject_kind = 'task' AND source.kind = ?",
      after: "AND source.subject_kind = 'task' AND ? IS NOT NULL",
      also: [
        {
          before:
            'approvalText(source.action) ?? "",\n          approvalText(answerer?.kind) ?? "",\n          approvalText(source.origin) ?? "",',
          after: '"approve", "human", "operator-ui",',
        },
      ],
      test: "human approval carry rejects source is a rule approval",
    },
    {
      label: "carry accepts its own approval as the source",
      before: "       AND carried.rowid > source.rowid\n",
      after: "",
      also: [
        {
          before:
            "AND rebase.rowid BETWEEN source.rowid + 1 AND carried.rowid - 1",
          after: "",
        },
        {
          before:
            "tuple.journalAttempt === undefined ||\n    tuple.journalAttempt + 1 !== target.journalAttempt",
          after: "tuple.journalAttempt === undefined",
        },
      ],
      test: "human approval carry rejects approval points to itself",
    },
    {
      label: "carry accepts a different patchId",
      before: "    source.patchId !== data.patchId ||\n",
      after: "",
      test: "human approval carry rejects patchId mismatch",
    },
    {
      label: "carry accepts a jump in journalAttempt",
      before:
        "    tuple.journalAttempt === undefined ||\n    tuple.journalAttempt + 1 !== target.journalAttempt",
      after: "    tuple.journalAttempt === undefined",
      test: "human approval carry rejects attempt gap",
    },
    {
      label: "carry accepts a different human merge method",
      before: "      authorization.method !== method ||\n",
      after: "",
      test: "human approval carry rejects method mismatch",
    },
    {
      label: "carry accepts a different human merge reviewDigest",
      before:
        "      authorization.origin !== origin ||\n      authorization.reviewDigest !== reviewDigest",
      after: "      authorization.origin !== origin",
      test: "human approval carry rejects reviewDigest mismatch",
    },
    {
      label: "carry accepts a different rule aiReviewRunId",
      before:
        "        readV2ApprovalReviewRun(source.aiReviewRunId) === data.aiReviewRunId &&\n",
      after: "",
      test: "rule approval carry uses the correct review tuple: review run mismatch",
    },
  ].map(({ test, ...mutation }) => ({
    ...mutation,
    path: "src/local-orchestrator/workflow-store.ts",
    test: [test, "test/db-read-boundary.test.ts"],
  })),
  {
    label:
      "Publisher uses a candidate pass when the review run reference is malformed",
    path: "src/publish/review-evidence.ts",
    before:
      "if (run === null) return { digest: null, invalidRunReference: true };",
    after: "",
    test: ["a malformed saved AI review run", "test/task-publish.test.ts"],
  },
  {
    label:
      "Publisher accepts an observed PR pass despite a malformed approval run",
    path: "src/publish/tasks.ts",
    before: "const descriptionUnreviewed =\n      invalidRunReference ||",
    after: "const descriptionUnreviewed =",
    test: [
      "a malformed saved AI review run.*observed pass: true",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Check ignores the binding invariants",
    path: "src/local-orchestrator/check-approval.ts",
    before:
      "return checkCheckApprovalRecord(checkApprovalRecord(binding)).length === 0;",
    after: "return true;",
  },
  {
    label: "Check ignores a rejected lineage step",
    path: "src/local-orchestrator/workflow-store.ts",
    before: 'if (step === "Rejected") return;',
    after: "",
  },
  {
    label: "store uses unvalidated gate evidence",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "gates: validSkipped && storedStrings(gates) ? gates : [],",
    after: "gates: gates ?? [],",
  },
  {
    label: "store accepts an approval rejected by the model",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "return rejected === undefined &&\n    (base === null",
    after: "return (base === null",
  },
  {
    label: "store accepts an invalidation as a human approval",
    path: "src/local-orchestrator/workflow-store.ts",
    before: 'if (row.kind === "task.approval-invalidated") delete data.action;',
    after: "",
  },
  {
    label: "clean rebase remembers human review from the filtered decision",
    path: "src/local-orchestrator/workflow-store.ts",
    before:
      "const saved = storedJsonObject(row.data);\n  return (\n    saved?.action",
    after: `const saved = v2LatestReviewDecision(db, state.taskId)?.data;
  return (
    saved?.action`,
    test: ["clean rebase preserves human review", "test/task-publish.test.ts"],
  },
  {
    label:
      "store treats a merge-ready event on another subject as Task evidence",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "AND r.subject_kind = 'task' AND r.kind = 'task.merge-ready'",
    after: "AND r.kind = 'task.merge-ready'",
    test: ["only a Task merge-ready event", "test/task-publish.test.ts"],
  },
  {
    label: "store keeps the legacy Check version after the review rules change",
    path: "src/local-orchestrator/store.ts",
    before: `...(!legacyApprovalRulesMatch(
          checkedUnder ?? undefined,
          reviewRulesVersion,
        ) && {
          checkVersion: null,
        }),`,
    after: "",
    test: [
      "legacy verification loses its Check version",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Publisher skips the final approval and authorization check",
    path: "src/publish/tasks.ts",
    before: "!mergeAuthorizationCurrent(",
    after: "false && !mergeAuthorizationCurrent(",
    test: [
      "merge approval rejects a corrupted binding",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "review tier ignores a humanPaths match",
    path: "src/local-orchestrator/store.ts",
    before: 'if (human.length) reasons.push("human-review-paths");',
    after: "",
    test: [
      "requires a human for human-review-paths",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "review tier records the same reason twice",
    path: "src/local-orchestrator/store.ts",
    before: 'if (human.length) reasons.push("human-review-paths");',
    after:
      'if (human.length) reasons.push("human-review-paths", "human-review-paths");',
    assertionFailure: true,
    test: [
      "host writes evaluated review reasons without duplicates$",
      "test/task-publish.test.ts",
    ],
  },
  {
    label: "Conductor ignores the Check approval binding",
    path: "src/local-orchestrator/conductor-runtime.ts",
    before: "!matchesCheckApprovalBinding(approved.binding, binding)",
    after: "false",
    test: [
      "Check approval requests.*checkApproval.reviewRuleVersion",
      "test/conductor-runtime.test.ts",
    ],
  },
  {
    label: "store reports a stale Check approval as malformed",
    path: "src/local-orchestrator/workflow-store.ts",
    before: "if (lineage) return { approvalId: row.id, binding, lineage };",
    after:
      "if (lineage) return { approvalId: row.id, binding, lineage };\n  onInvalid?.(row.id);",
  },
  {
    label: "Conductor reports a valid but stale Check binding as malformed",
    path: "src/local-orchestrator/conductor-runtime.ts",
    before: "        invalidApprovalId,\n",
    after: "        invalidApprovalId ?? approved?.approvalId,\n",
    test: [
      "Check approval requests.*checkApproval.reviewRuleVersion",
      "test/conductor-runtime.test.ts",
    ],
  },
];

const mutations: readonly {
  label: string;
  path: string;
  before: string;
  after: string;
  also?: readonly { before: string; after: string }[];
  test?: readonly string[];
  assertionFailure?: boolean;
}[] = [...invariants, ...requirements, ...modelPredicates, ...wiring];
const testArgs = [
  "--test-name-pattern",
  [
    "approval parity:",
    "approval rejection:",
    "merge approval rejects",
    "Check approval requests",
    "requires a human for human-review-paths",
    "clean rebase preserves human review",
    "only a Task merge-ready event",
    "legacy verification loses its Check version",
    "Check approval validates stored evidence",
    "resuming a Check approval hold at another stage",
    "resuming unreadable Check evidence",
    "v2 ai-tier writes a rule approval and samples at saved rate",
    "human approval carry",
    "rule approval carry uses the correct review tuple",
    "carried-source-missing",
    "clean sibling rebase uses the correct review path for (carry|human-approve-and-merge)$",
    "human merge authorization validates the saved carry reference",
    "human approval carry verifies its source",
    "Publisher waits for renewed human review after an unverified carry",
    "unverified carry keeps human review after malformed reapproval",
    "a matching human reapproval and stage change clears the carry review wait",
    "Publisher replaces malformed saved review reasons with an array",
    "carry invalidation binding rejects a mismatch",
    "Review tier evidence",
    "multiple malformed saved review records for one Task",
    "malformed saved review reasons require human review after approval invalidation",
    "malformed saved review reasons keep human review when the diff recovers",
    "clean rebase preserves renewed human review",
    "a malformed saved AI review run",
  ].join("|"),
  "test/approval-equivalence.test.ts",
  "test/conductor-runtime.test.ts",
  "test/task-publish.test.ts",
  "test/db-read-boundary.test.ts",
];

function run(index?: number) {
  const mutation = index === undefined ? undefined : mutations[index];
  const selection = mutation?.test;
  const args =
    index === undefined
      ? testArgs
      : selection
        ? ["--test-name-pattern", ...selection]
        : ["test/approval-equivalence.test.ts"];
  const result = spawnSync(
    process.execPath,
    [
      "test",
      "--timeout",
      "30000",
      ...(index === undefined
        ? []
        : ["--preload", "./test/approval-mutations.ts"]),
      ...args,
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: { ...process.env, AB_APPROVAL_MUTATION: index?.toString() },
      encoding: "utf8",
      timeout: mutationHarnessTimeoutMs,
      killSignal: "SIGKILL",
    },
  );
  const label =
    index === undefined
      ? "approval baseline"
      : `approval mutation ${mutations[index]!.label}`;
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
    const failed = /^\(fail\) (?!<unknown>)([^\n]+)/m.exec(result.stderr)?.[1];
    if (
      result.status === 1 &&
      failed &&
      (!mutation.assertionFailure || /^AssertionError:/m.test(result.stderr)) &&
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
    `Detected ${detected}/${mutations.length} (${invariants.length} invariants, ${requirements.length} requires, ${modelPredicates.length} model predicates, ${wiring.length} wiring)`,
  );
  assert.equal(detected, mutations.length);
} else {
  const mutation = mutations[Number(process.env.AB_APPROVAL_MUTATION)];
  assert.ok(mutation);
  preloadStoreHoldSource(
    "approval-mutation",
    new RegExp("/" + mutation.path.replace(".", "\\.") + "$"),
    (path) => {
      let source = readFileSync(path, "utf8");
      for (const { before, after } of [mutation, ...(mutation.also ?? [])]) {
        assert.equal(source.split(before).length, 2, mutation.label);
        source = source.replace(before, after);
      }
      return source;
    },
  );
}
