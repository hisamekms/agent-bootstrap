import { v2VerificationDigest } from "./tasks.ts";
import { configuredVerification } from "./verification.ts";
import { CHECK_DEFINITION_FILE } from "./checks.ts";
import { gitDiffCommand } from "./display-text.ts";
import { guestOutputForOperator } from "../guest-output.ts";
import { isInstructionLayerCode } from "../instruction-layers.ts";
import { isBunProfile } from "../sandbox-profiles.ts";
import { tryLockVmJob } from "./vm-job.ts";
import {
  goalHumanReviewReader,
  humanReviewReason,
} from "./human-review-paths.ts";
import {
  goalPrOpenGuidance,
  goalPublishConfirmation,
} from "../publish/protocol.ts";
import {
  taskMergeAction,
  taskQuestionAction,
  taskReviewAction,
} from "./operator-api.ts";
import { GoalPublisher } from "../publish/goals.ts";
import { githubGh } from "../publish/github-gh.ts";
import {
  autoMergeMethods,
  mergeMethods,
  type MergeMethod,
  PublishError,
  type AutoMerge,
  type PublishProvider,
} from "../publish/port.ts";
import {
  approvalFailureDisplay,
  boundField,
  executionDisplay,
} from "./execution-display.ts";
import {
  GOAL_POLICIES,
  RULE_GATES,
  TASK_POLICIES,
  validateDelegationRules,
  type GoalPolicy,
  type RuleGate,
  type TaskPolicy,
} from "./delegation.ts";
import {
  SCOPE_GROWTH_MODES,
  type ScopeGrowthMode,
} from "./scope-growth-settings.ts";
import {
  loadConfig,
  mergeConfig,
  readLayer,
  targetVerificationProfile,
} from "../config/layers.ts";
import { ConfigError } from "../config/messages.ts";
import { loadClaudeConfig } from "./claude-config.ts";
import {
  checkWorkplaceText,
  configuredCredentialScanner,
  createCredentialScanner,
  credentialHoldReason,
  recordedCredentialScanner,
  type CredentialScanner,
} from "./credential-scan.ts";
import type { RepairDraftQuery } from "./repair-store.ts";
import { readPathViolations, type PathViolation } from "./path-violations.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import { readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
  PROFILE_LOCK_PATH,
  profileCatalog,
  parseProfileLock,
} from "../profile-lock.ts";
import { ALPINE_3_23 } from "../image-recipes.ts";
import { privatePath, userStateDirectory } from "../config/layers.ts";
import { secretTestFacts } from "./secret-test-record.ts";
import {
  operatorProposal,
  operatorStatus,
  operatorTask,
  readTaskExecutorFailure,
  readTaskVerificationNote,
  screenPathViolations,
} from "./operator-read.ts";
import {
  changedInboxIds,
  formatInboxItem,
  inboxSnapshot,
  projectInbox,
} from "./inbox.ts";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  GitIntegrationError,
  type GitIntegrationCode,
} from "../git-integration.ts";
import {
  analyze,
  escapeTerminalControls,
  type AnalysisCommand,
} from "./analysis.ts";
import {
  ContractError,
  contentDigest,
  GATES,
  GoalTextTooLargeError,
  identifier,
  integer,
  oneOf,
  type Gate,
  type Policy,
} from "./model.ts";
import {
  MAX_TASK_RETRIES,
  OrchestratorStore,
  storeOptionsFromConfig,
  OrchestratorStoreError,
  parseHumanDelegate,
} from "./store.ts";
import {
  localMainCommit,
  previewGoalBaseUpdate,
  previewGoalDiscard,
  previewGoalBranchExport,
  reconciliationIntegrationHeads,
  readGoalBranchHead,
} from "./tasks.ts";
import { displayProposal, proposalDecisionPreview } from "./proposal-answer.ts";

import {
  prepareTargetDirectory,
  resolveTarget,
  bootstrapCheckout,
  rejectLegacyState,
} from "./target.ts";
import {
  parseVerificationConfig,
  readVerificationConfig,
  writeVerificationConfig,
  type VerificationConfig,
} from "./verification.ts";

export interface CliIo {
  json?(serialized: string): void;
  stdin: NodeJS.ReadableStream;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  isTTY: boolean;
  prompt(question: string): string | undefined | Promise<string | undefined>;
}

type ProposalDetails = NonNullable<
  ReturnType<OrchestratorStore["getProposalDetails"]>
>;
type ProposalStatus = ProposalDetails["status"];
const statuses = ["pending", "approved", "rejected", "registered"] as const;
const hostCheckHoldNext =
  "Open this Task in Workplace with --dev-bridge-host-checks to answer the host Check request.";
const usage = `Usage: bun run src/local-orchestrator/cli.ts [--db <path>] [--target <path>] <command>
  bun run src/local-orchestrator/cli.ts [--target <path> | --all-targets] analyze [--audit <file>] [--out <dir>] [--sql <file>]
  bun run src/local-orchestrator/cli.ts [--target <path> | --all-targets] denials [--since <iso>] [--limit <1-1000>]
  reconcile
  status
  inbox [--all] [--json]
  watch
  task-review <taskId> <approve|withdraw|accept-merged|close-as-withdrawn|approve-checks|reject-checks>
  task-review <taskId> approve --merge <squash|merge>
  task-merge <taskId> <squash|merge>
  task-review <taskId> revise --note-file <path>
  task-resume <taskId>
  task-answer <taskId>
  goal-clear-boundary-hold <goalId>
  retry-task <taskId>  (up to ${MAX_TASK_RETRIES} regular retries per Task)
  update-goal-base <goalId>
  discard-goal <goalId>
  export-goal-branch <goalId> [--target <checkout>]
  publish-goal <goalId>
  merge-goal <goalId> [--method <squash|merge|rebase>] [--no-checks]
  close-goal-pr <goalId>
  complete-goal <goalId>
  set-auto-merge <goalId> <off|squash|merge|rebase>
  show-execution <executionId>
  proposals [--status <pending|approved|rejected|registered>]
  show <proposalId|goalId|taskId>
  approve <proposalId> [--on-behalf --delegate-session <id> --authorization <text>]
  reject <proposalId> [--on-behalf --delegate-session <id> --authorization <text>]
  verification show
  verification set --profile <name> [--timeout-ms <1..3600000>] -- <argv...>
  verification clear
  policy show
  policy set <gate> <human|agent> [--binds-scope-growth <true|false>]
  policy rules set --file <json>
  policy goal <goalId> <task-registration|integration> <inherit|human|agent> [--binds-scope-growth <true|false>]
  policy scope-growth <show|on|off> [--goal <goalId>]
  policy task <taskId> <rule|human|agent>
  events [--subject <id>] [--limit <1-1000>]
  repair-drafts [--since <event-id|UTC-ISO-8601>] [--limit <1-1000>]`;

type Command =
  | { kind: "status" | "policy-show" | "reconcile" | "watch" }
  | { kind: "inbox"; all: boolean; json: boolean }
  | AnalysisCommand
  | { kind: "proposals"; status?: ProposalStatus }
  | { kind: "show"; id: string }
  | { kind: "task-merge"; id: string; method: "squash" | "merge" | "rebase" }
  | { kind: "task-resume" | "task-answer"; id: string }
  | { kind: "goal-clear-boundary-hold"; id: string }
  | {
      kind: "task-review";
      id: string;
      action:
        | "approve"
        | "revise"
        | "withdraw"
        | "accept-merged"
        | "close-as-withdrawn"
        | "approve-checks"
        | "reject-checks";
      noteFile?: string;
      merge?: "squash" | "merge" | "rebase";
    }
  | {
      kind:
        | "show-execution"
        | "retry-task"
        | "update-goal-base"
        | "discard-goal"
        | "complete-goal"
        | "close-goal-pr"
        | "publish-goal";
      id: string;
    }
  | { kind: "export-goal-branch"; id: string; checkout?: string }
  | { kind: "merge-goal"; id: string; method?: MergeMethod; noChecks?: true }
  | { kind: "set-auto-merge"; id: string; method: AutoMerge }
  | {
      kind: "approve" | "reject";
      id: string;
      delegate?: ReturnType<typeof parseHumanDelegate>;
    }
  | { kind: "verification-show" | "verification-clear" }
  | { kind: "verification-set"; config: VerificationConfig }
  | {
      kind: "policy-set";
      gate: Gate;
      value: Policy;
      bindsScopeGrowth?: boolean;
    }
  | { kind: "policy-rules"; file: string }
  | {
      kind: "policy-goal";
      id: string;
      gate: RuleGate;
      value: GoalPolicy;
      bindsScopeGrowth?: boolean;
    }
  | {
      kind: "policy-scope-growth";
      value: ScopeGrowthMode | "show";
      goalId?: string;
    }
  | { kind: "policy-task"; id: string; value: TaskPolicy }
  | { kind: "events"; subjectId?: string; limit: number }
  | ({ kind: "repair-drafts" } & RepairDraftQuery);

function parseRepairDraftSince(
  value: string | undefined,
): NonNullable<RepairDraftQuery["since"]> {
  const input = identifier(value);
  if (!/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(input)) return { id: input };
  const timestamp =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|\+00:00)$/.exec(
      input,
    );
  if (!timestamp) throw new ContractError();
  const [, day] = timestamp;
  const date = new Date(input);
  if (!Number.isFinite(date.getTime())) throw new ContractError();
  const at = date.toISOString();
  if (at.slice(0, 10) !== day) throw new ContractError();
  return { at };
}

function parseCommand([kind, ...args]: readonly string[]): Command {
  switch (kind) {
    case "analyze": {
      const command: Extract<AnalysisCommand, { kind: "analyze" }> = { kind };
      for (let i = 0; i < args.length; i += 2) {
        const flag = args[i];
        const value = args[i + 1];
        if (!value || value.startsWith("--") || value.includes("\0"))
          throw new ContractError();
        if (flag === "--out" && command.out === undefined) command.out = value;
        else if (flag === "--sql" && command.sql === undefined)
          command.sql = value;
        else if (flag === "--audit" && command.audit === undefined)
          command.audit = value;
        else throw new ContractError();
      }
      return command;
    }
    case "denials": {
      const command: Extract<AnalysisCommand, { kind: "denials" }> = { kind };
      for (let i = 0; i < args.length; i += 2) {
        const flag = args[i];
        const value = args[i + 1];
        if (
          flag === "--since" &&
          command.since === undefined &&
          value !== undefined &&
          /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(
            value,
          )
        ) {
          const date = new Date(value);
          const day = value.slice(0, 10);
          const midnight = new Date(day);
          if (
            !Number.isFinite(date.getTime()) ||
            !Number.isFinite(midnight.getTime()) ||
            !midnight.toISOString().startsWith(day)
          )
            throw new ContractError();
          command.since =
            value.length === 10
              ? `${value}T00:00:00Z`
              : value.replace(/(T\d{2}:\d{2})(?=Z|[+-])/, "$1:00");
        } else if (
          flag === "--limit" &&
          command.limit === undefined &&
          value !== undefined &&
          /^[0-9]+$/.test(value)
        ) {
          command.limit = integer(Number(value), 1, 1000);
        } else throw new ContractError();
      }
      return command;
    }
    case "inbox":
      if (
        new Set(args).size === args.length &&
        args.every((flag) => flag === "--all" || flag === "--json")
      )
        return {
          kind,
          all: args.includes("--all"),
          json: args.includes("--json"),
        };
      break;
    case "watch":
    case "status":
    case "reconcile":
      if (args.length === 0) return { kind };
      break;
    case "proposals":
      if (args.length === 0) return { kind };
      if (args.length === 2 && args[0] === "--status")
        return { kind, status: oneOf(args[1], statuses) };
      break;
    case "task-merge":
      if (args.length === 2)
        return {
          kind,
          id: identifier(args[0]),
          method: oneOf(args[1], mergeMethods),
        };
      break;
    case "task-review": {
      const action = oneOf(args[1], [
        "approve",
        "revise",
        "withdraw",
        "accept-merged",
        "close-as-withdrawn",
        "approve-checks",
        "reject-checks",
      ] as const);
      if (action === "approve" && args.length === 4 && args[2] === "--merge")
        return {
          kind,
          id: identifier(args[0]),
          action,
          merge: oneOf(args[3], mergeMethods),
        };
      if (action === "revise") {
        if (args.length !== 4 || args[2] !== "--note-file" || !args[3]) break;
      } else if (args.length !== 2) break;
      return {
        kind,
        id: identifier(args[0]),
        action,
        ...(action === "revise" && { noteFile: args[3]! }),
      };
    }
    case "goal-clear-boundary-hold":
    case "task-resume":
    case "task-answer":
    case "show":
    case "show-execution":
    case "retry-task":
    case "update-goal-base":
    case "discard-goal":
    case "complete-goal":
    case "close-goal-pr":
    case "publish-goal":
      if (args.length === 1) return { kind, id: identifier(args[0]) };
      break;
    case "merge-goal": {
      const [id, ...flags] = args;
      const command: Extract<Command, { kind: "merge-goal" }> = {
        kind,
        id: identifier(id),
      };
      for (let i = 0; i < flags.length; i++) {
        const flag = flags[i];
        if (flag === "--method" && command.method === undefined)
          command.method = oneOf(flags[++i], mergeMethods);
        else if (flag === "--no-checks" && !command.noChecks)
          command.noChecks = true;
        else throw new ContractError();
      }
      return command;
    }
    case "set-auto-merge":
      if (args.length === 2)
        return {
          kind,
          id: identifier(args[0]),
          method: oneOf(args[1], autoMergeMethods),
        };
      break;
    case "export-goal-branch": {
      const id = identifier(args[0]);
      if (args.length === 1) return { kind, id };
      const checkout = args[2];
      if (
        args.length === 3 &&
        isTargetFlag(args[1]) &&
        checkout &&
        !checkout.startsWith("--") &&
        !checkout.includes("\0")
      )
        return { kind, id, checkout };
      break;
    }
    case "approve":
    case "reject": {
      const [proposalId, ...flags] = args;
      const id = identifier(proposalId);
      if (flags.length === 0) return { kind, id };
      let onBehalf = false;
      let session: string | undefined;
      let authorization: string | undefined;
      for (let i = 0; i < flags.length; i++) {
        if (flags[i] === "--on-behalf" && !onBehalf) onBehalf = true;
        else if (flags[i] === "--delegate-session" && session === undefined)
          session = flags[++i];
        else if (flags[i] === "--authorization" && authorization === undefined)
          authorization = flags[++i];
        else throw new ContractError();
      }
      if (!onBehalf) throw new ContractError();
      return {
        kind,
        id,
        delegate: parseHumanDelegate({
          agent: "claude-code",
          session,
          authorization,
        }),
      };
    }
    case "verification":
      if (args.length === 1 && args[0] === "show")
        return { kind: "verification-show" };
      if (args.length === 1 && args[0] === "clear")
        return { kind: "verification-clear" };
      if (args[0] === "set" && args[1] === "--profile") {
        const duration = args[3] === "--timeout-ms" ? args[4] : undefined;
        const separator = args[3] === "--timeout-ms" ? 5 : 3;
        if (
          args[separator] !== "--" ||
          (separator === 5 && !/^[0-9]+$/.test(duration ?? ""))
        )
          throw new ContractError();
        return {
          kind: "verification-set",
          config: parseVerificationConfig({
            profile: args[2],
            argv: args.slice(separator + 1),
            ...(duration !== undefined ? { timeoutMs: Number(duration) } : {}),
          }),
        };
      }
      break;
    case "policy":
      if (args.length === 1 && args[0] === "show")
        return { kind: "policy-show" };
      if (
        args.length === 4 &&
        args[0] === "rules" &&
        args[1] === "set" &&
        args[2] === "--file" &&
        args[3]
      )
        return { kind: "policy-rules", file: args[3] };
      if ((args.length === 4 || args.length === 6) && args[0] === "goal")
        return {
          kind: "policy-goal",
          id: identifier(args[1]),
          gate: oneOf(args[2], RULE_GATES),
          value: oneOf(args[3], GOAL_POLICIES),
          ...parseScopeGrowthBindingFlag(args.slice(4)),
        };
      if (
        args[0] === "scope-growth" &&
        (args.length === 2 || (args.length === 4 && args[2] === "--goal"))
      )
        return {
          kind: "policy-scope-growth",
          value: oneOf(args[1], ["show", ...SCOPE_GROWTH_MODES]),
          ...(args.length === 4 && { goalId: identifier(args[3]) }),
        };
      if (args.length === 3 && args[0] === "task")
        return {
          kind: "policy-task",
          id: identifier(args[1]),
          value: oneOf(args[2], TASK_POLICIES),
        };
      if ((args.length === 3 || args.length === 5) && args[0] === "set")
        return {
          kind: "policy-set",
          gate: oneOf(args[1], GATES),
          value: oneOf(args[2], ["human", "agent"]),
          ...parseScopeGrowthBindingFlag(args.slice(3)),
        };
      break;
    case "events":
    case "repair-drafts": {
      let subjectId: string | undefined;
      let since: RepairDraftQuery["since"];
      let limit: number | undefined;
      for (let i = 0; i < args.length; i += 2) {
        const option = args[i];
        const value = args[i + 1];
        if (
          kind === "events" &&
          option === "--subject" &&
          subjectId === undefined
        ) {
          subjectId = identifier(value);
        } else if (
          kind === "repair-drafts" &&
          option === "--since" &&
          since === undefined
        ) {
          since = parseRepairDraftSince(value);
        } else if (
          option === "--limit" &&
          limit === undefined &&
          value !== undefined &&
          /^[0-9]+$/.test(value)
        ) {
          limit = integer(Number(value), 1, 1000);
        } else {
          throw new ContractError();
        }
      }
      return kind === "events"
        ? { kind, limit: limit ?? 50, ...(subjectId && { subjectId }) }
        : { kind, limit: limit ?? 50, ...(since && { since }) };
    }
  }
  throw new ContractError();
}

function parseScopeGrowthBindingFlag([flag, value]: readonly string[]) {
  if (flag === undefined) return {};
  if (flag !== "--binds-scope-growth") throw new ContractError();
  return { bindsScopeGrowth: oneOf(value, ["true", "false"]) === "true" };
}

function writeJson(io: CliIo, value: unknown, boundStrings = true): void {
  const json = JSON.stringify(
    value,
    (_key: string, field: unknown) =>
      boundStrings && typeof field === "string" ? boundField(field) : field,
    2,
  );
  // JSON escapes ASCII control characters. Escape C1 and Unicode formatting
  // characters in both keys and values, preserving JSON's own newlines.
  const output = json.split("\n").map(escapeTerminalControls).join("\n");
  if (io.json) io.json(output);
  else io.stdout.write(`${output}\n`);
}

function requireProposalDetails(store: OrchestratorStore, id: string) {
  const proposal = store.getProposalDetails(id);
  if (!proposal) throw new OrchestratorStoreError("not-found");
  return proposal;
}

function refuse(io: CliIo, message: string): 1 {
  io.stderr.write(`${message}\n`);
  return 1;
}

async function execute(
  io: CliIo,
  store: OrchestratorStore,
  command: Exclude<Command, AnalysisCommand | { kind: "repair-drafts" }>,
  directory: string | undefined,
  repoRoot: string,
  scan?: CredentialScanner,
  configDirectory?: string,
  env = process.env,
  bootstrapRoot = bootstrapCheckout,
  publisher?: GoalPublisher,
): Promise<0 | 1> {
  const writeCheckedJson = async (value: unknown) => {
    await scan?.(JSON.stringify(value));
    writeJson(io, value);
  };
  const writePathSummary = (paths: readonly PathViolation[] | undefined) => {
    if (io.json || !paths) return;
    const [first] = paths;
    if (first)
      io.stdout.write(
        `Rejected path ${escapeTerminalControls(first.path)}${first.reason || first.symlink ? ` (${first.reason ?? "symlink"})` : ""}${paths.length > 1 ? ` and ${paths.length - 1} more listed` : ""}\n`,
      );
  };
  switch (command.kind) {
    case "verification-show":
      await writeCheckedJson(readVerificationConfig(configDirectory!, env));
      return 0;
    case "verification-clear":
    case "verification-set": {
      const config =
        command.kind === "verification-set" ? command.config : null;
      const preview = () => {
        const layers = loadConfig(env, configDirectory, undefined, {
          allowProfileConflict: true,
        });
        const { verification: localVerification, ...local } = layers.local;
        return {
          current: layers.config.verification ?? null,
          local: localVerification ?? null,
          verification:
            mergeConfig(
              layers.user,
              layers.approved?.config,
              config === null ? local : { ...local, verification: config },
              env,
              configDirectory,
            ).config.verification ?? null,
        };
      };
      const previous = preview();
      const digest = config === null ? null : contentDigest(config);
      await writeCheckedJson({
        target: repoRoot,
        current: previous.current,
        verification: previous.verification,
      });
      const phrase =
        config === null
          ? "verification clear"
          : `verification set ${contentDigest(config).slice(0, 12)}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      const previousDigest = contentDigest(previous);
      const applied = store.changeVerification(digest, () => {
        if (contentDigest(preview()) !== previousDigest) return false;
        writeVerificationConfig(configDirectory!, config, env);
        return true;
      });
      if (!applied)
        return refuse(
          io,
          "Verification changed. Review the current configuration.",
        );
      return 0;
    }
    case "update-goal-base": {
      if (directory === undefined)
        return refuse(
          io,
          "update-goal-base with --db requires --target <path>.",
        );
      const { from, to, apply } = await previewGoalBaseUpdate(
        store,
        repoRoot,
        directory,
        command.id,
      );
      await writeCheckedJson({ goalId: command.id, from, to });
      const phrase = `update-goal-base ${command.id} ${to.slice(0, 12)}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      await apply();
      await writeCheckedJson(store.getGoal(command.id));
      return 0;
    }
    case "discard-goal": {
      const goal = store.getGoal(command.id);
      if (goal && store.goalWorkflow(goal.id) === "v2") {
        await writeCheckedJson({
          id: goal.id,
          ref: goal.ref,
          tasksToWithdraw: store.v2GoalDiscardTaskCount(goal.id),
          pullRequests: "Open Task PRs will be closed.",
        });
        if ((await io.prompt(`Type "${goal.ref}" to confirm: `)) !== goal.ref)
          return refuse(io, "Confirmation did not match. Operation cancelled.");
        await writeCheckedJson(store.discardV2Goal(goal.id, goal.ref, "cli"));
        return 0;
      }
      if (directory === undefined)
        return refuse(io, "discard-goal with --db requires --target <path>.");
      if (!goal) throw new OrchestratorStoreError("not-found");
      const pr = store.goalPublishRecord(goal.id)?.pr;
      const binding = !store.goalHasPublishActivity(goal.id)
        ? { withoutPr: true as const }
        : pr?.state === "closed"
          ? { expectedClosedPrNumber: pr.number }
          : undefined;
      const { branch, head, apply } = await previewGoalDiscard(
        store,
        directory,
        goal.id,
        "cli",
        binding,
        publisher,
      );
      await writeCheckedJson({
        goalId: command.id,
        branch,
        head,
        ...binding,
        ...(binding?.expectedClosedPrNumber !== undefined && {
          prCheck:
            "The PR state is read again from the publish provider before the discard.",
        }),
      });
      const phrase = `discard-goal ${command.id} ${head?.slice(0, 12) ?? "none"}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      await apply();
      await writeCheckedJson(store.getGoal(command.id));
      return 0;
    }
    case "merge-goal":
    case "close-goal-pr": {
      if (!publisher) return refuse(io, "publish-disabled");
      if (store.hostCheckJob()) return refuse(io, "host-check-blocked");
      const goal = store.getGoal(command.id);
      if (!goal) return refuse(io, "not-found");
      const operation =
        command.kind === "merge-goal"
          ? (command.method ?? store.goalPublishConfig.mergeMethod)
          : "close";
      if (operation !== "close") {
        const head = store.goalIntegrationHead(goal.id);
        if (
          head &&
          (!directory ||
            (await readGoalBranchHead(directory, goal.id)) !== head)
        )
          return refuse(io, "export-head-mismatch");
        if (store.goalReviewPathsIfAvailable(goal.id) === null)
          await publisher.verifyRecordedReviewBase(goal.id);
        const humanReviewPaths = store.goalPrHumanReviewPaths(goal.id);
        if (humanReviewPaths.length) {
          await writeCheckedJson({
            reason: humanReviewReason,
            humanReviewPaths,
          });
          return refuse(
            io,
            "human-review-required: Merge this PR in Workplace.",
          );
        }
      }
      const actions = store.goalPrActions(goal.id);
      const confirm =
        operation === "close" ? actions.close : actions.merge?.[operation];
      if (!confirm) return refuse(io, "invalid-transition");
      if (command.kind === "merge-goal") {
        const pr = store.goalPublishRecord(goal.id)?.pr;
        await writeCheckedJson({
          ref: goal.ref,
          prNumber: pr?.number,
          checks: pr?.checks ?? "unknown",
        });
      }
      if ((await io.prompt(`Type "${confirm}" to confirm: `)) !== confirm)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      await writeCheckedJson(
        await publisher.actOnPullRequest(
          goal.id,
          operation,
          confirm,
          "cli",
          command.kind === "merge-goal" && command.noChecks === true,
        ),
      );
      return 0;
    }
    case "complete-goal": {
      const goal = store.getGoal(command.id);
      if (!goal) return refuse(io, "not-found");
      const preview = store.goalMergeCompletion(goal.id);
      if (!preview) return refuse(io, "invalid-transition");
      const { confirm, prNumber, mergedHead, goalHead } = preview;
      await writeCheckedJson({ ref: goal.ref, prNumber, mergedHead, goalHead });
      if ((await io.prompt(`Type "${confirm}" to confirm: `)) !== confirm)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      await writeCheckedJson(
        store.completeGoalAfterMerge(goal.id, confirm, "cli"),
      );
      return 0;
    }
    case "publish-goal": {
      if (!directory || !publisher || !store.goalPublishEnabled)
        return refuse(io, "publish-disabled");
      const goal = store.getGoal(command.id);
      if (!goal) return refuse(io, "not-found");
      const head = await readGoalBranchHead(directory, goal.id);
      if (!head) return refuse(io, "goal-head-unavailable");
      const phrase = goalPublishConfirmation(goal.ref, head);
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      await writeCheckedJson(await publisher.publish(goal.id, head));
      return 0;
    }
    case "set-auto-merge": {
      const goal = store.getGoal(command.id);
      if (!goal) return refuse(io, "not-found");
      const v2 = store.goalWorkflow(goal.id) === "v2";
      if (v2 && command.method === "rebase")
        return refuse(io, "merge-method-unsupported");
      if (!v2 && command.method !== "off") {
        if (!directory)
          return refuse(
            io,
            "With a custom --db, pass --target for the launcher target before the command.",
          );
        const head = store.goalIntegrationHead(goal.id);
        if (
          head &&
          (!directory ||
            (await readGoalBranchHead(directory, goal.id)) !== head)
        )
          return refuse(io, "export-head-mismatch");
      }
      const confirm = store.goalAutoMergeConfirmations(goal.id)[command.method];
      const revision = v2 ? ` ${store.goalAutoMerge(goal.id).revision}` : "";
      const phrase = `set-auto-merge ${goal.ref}${revision} ${command.method}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      const { method: autoMerge, source: autoMergeSource } =
        store.setGoalAutoMerge(goal.id, command.method, confirm, "cli");
      await writeCheckedJson({ autoMerge, autoMergeSource });
      return 0;
    }
    case "export-goal-branch": {
      const checkout = resolve(command.checkout ?? repoRoot);
      const { from, to, branch, apply } = await previewGoalBranchExport(
        store,
        checkout,
        directory!,
        command.id,
        scan,
      );
      if (from === to) throw new GitIntegrationError("already-exported");
      await writeCheckedJson({
        goalId: command.id,
        checkout,
        branch,
        from,
        to,
      });
      const phrase = `export-goal-branch ${command.id} ${to.slice(0, 12)}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      await apply();
      io.stdout.write(`Exported ${branch} into the operator checkout.\n`);
      return 0;
    }
    case "goal-clear-boundary-hold": {
      if (!directory)
        return refuse(io, "This command requires a configured target.");
      await store.clearGoalBoundaryHold(command.id, "cli", directory);
      io.stdout.write(
        "Goal boundary hold cleared. Planner session discarded.\n",
      );
      return 0;
    }
    case "task-answer": {
      if (!io.isTTY)
        return refuse(
          io,
          "This command requires a terminal on stdin and stdout.",
        );
      const state = store.v2TaskOperatorView(command.id);
      const question = state?.question;
      if (!state || !question?.canAnswer)
        return refuse(io, "invalid-transition");
      await writeCheckedJson({ id: state.taskId, question, wait: state.wait });
      const text = await io.prompt(
        "Answer for the Executor (credential-free): ",
      );
      if (text === undefined) return refuse(io, "No answer entered.");
      const reply = await taskQuestionAction(
        store,
        {
          id: state.taskId,
          revision: state.revision,
          questionId: question.id,
          text,
        },
        "cli",
        scan,
      );
      if ("error" in reply)
        return refuse(
          io,
          reply.error.code === "scan-incomplete"
            ? "scan-incomplete: Credential screening did not complete. The answer was not saved."
            : reply.error.code,
        );
      await writeCheckedJson(reply.result);
      return 0;
    }
    case "task-merge": {
      if (command.method === "rebase")
        return refuse(io, "merge-method-unsupported");
      const state = store.v2TaskOperatorView(command.id);
      if (!state) return refuse(io, "not-found");
      const { merge } = state;
      if (
        !merge?.reviewDigest ||
        (!merge.authorized && !merge.actions?.[command.method])
      )
        return refuse(io, "invalid-transition");
      const preview = {
        id: state.taskId,
        revision: state.revision,
        method: command.method,
        humanReviewPaths: merge.humanReviewPaths,
        protectedPaths: merge.protectedPaths,
        reviewDigest: merge.reviewDigest,
      };
      await checkWorkplaceText(scan, JSON.stringify(preview));
      writeJson(io, preview, false);
      const phrase = `task-merge ${state.taskId} ${state.revision} ${command.method}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      const reply = taskMergeAction(
        store,
        {
          id: state.taskId,
          revision: state.revision,
          method: command.method,
          reviewDigest: merge.reviewDigest,
        },
        "cli",
      );
      if ("error" in reply) return refuse(io, reply.error.code);
      await writeCheckedJson(reply.result);
      return 0;
    }
    case "task-review":
    case "task-resume": {
      const state = store.v2TaskOperatorView(command.id);
      if (!state) return refuse(io, "not-found");
      const action = command.kind === "task-review" ? command.action : "resume";
      const merge = command.kind === "task-review" ? command.merge : undefined;
      if (merge === "rebase") return refuse(io, "merge-method-unsupported");
      const reviewDigest = merge ? state.merge?.reviewDigest : undefined;
      if (merge && !reviewDigest) return refuse(io, "invalid-transition");
      const { checkApproval } = state;
      if (merge) {
        const preview = { action, ...state, mergeMethod: merge };
        await checkWorkplaceText(scan, JSON.stringify(preview));
        writeJson(io, preview, false);
      } else if (checkApproval) {
        const { inputPatch, ...evidence } = checkApproval;
        const preview = { action, ...state };
        await scan?.(JSON.stringify(preview));
        // Stored approval evidence already has display limits. Show every
        // retained line without applying the CLI's generic field limit.
        if (io.json) writeJson(io, preview, false);
        else {
          writeJson(io, { ...preview, checkApproval: evidence }, false);
          if (inputPatch !== null)
            io.stdout.write(
              `Grading input diff\n${inputPatch.split("\n").map(escapeTerminalControls).join("\n")}\n`,
            );
        }
        if (checkApproval.inputPatchOmitted)
          io.stdout.write(
            `The grading input diff exceeds the display limit. Review it in repository.git in the target state directory before approving.\n${diffHint(gitDiffCommand(checkApproval.base, checkApproval.head, checkApproval.inputsOmitted ? [] : checkApproval.inputsChanged))}`,
          );
        if (checkApproval.definitionDiffOmitted)
          io.stdout.write(
            `The Check definition diff exceeds the display limit. Review it in repository.git in the target state directory before approving.\n${diffHint(gitDiffCommand(checkApproval.base, checkApproval.head, [CHECK_DEFINITION_FILE]))}`,
          );
      } else {
        await writeCheckedJson({
          action,
          ...state,
          ...(state.holdReason === "host-check-required" && {
            next: hostCheckHoldNext,
          }),
        });
      }
      const phrase = `task-${action} ${command.id} ${state.revision}${merge ? ` --merge ${merge}` : ""}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      let note: string | undefined;
      if (command.kind === "task-review" && command.noteFile) {
        try {
          await using file = await open(command.noteFile, "r");
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > 8000)
            return refuse(io, "retry-note-invalid");
          const bytes = Buffer.alloc(8001);
          const { bytesRead } = await file.read(bytes);
          if (bytesRead > 8000) return refuse(io, "retry-note-invalid");
          note = new TextDecoder("utf-8", { fatal: true }).decode(
            bytes.subarray(0, bytesRead),
          );
        } catch {
          return refuse(io, "retry-note-invalid");
        }
      }
      const reply = await taskReviewAction(
        store,
        {
          id: state.taskId,
          revision: state.revision,
          action,
          ...(note !== undefined && { note }),
          ...(merge && { merge, reviewDigest }),
        },
        "cli",
        scan,
      );
      if ("error" in reply) return refuse(io, reply.error.code);
      await writeCheckedJson(reply.result);
      return 0;
    }
    case "retry-task": {
      const task = store.getTask(command.id);
      if (!task) return refuse(io, "Task was not found.");
      if (task.status !== "failed")
        return refuse(io, "Only failed Tasks can be retried.");
      if (task.retries >= MAX_TASK_RETRIES)
        return refuse(io, "Task retry limit reached.");
      const phrase = `retry-task ${command.id === task.id ? task.id : task.ref}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      await writeCheckedJson(store.retryTask(task.id, task.retries));
      return 0;
    }
    case "show-execution": {
      const execution = store.getExecution(command.id);
      if (!execution) return refuse(io, "Execution was not found.");
      await writeCheckedJson(execution);
      const result = execution.result as {
        code?: string;
        rejectedPaths?: unknown;
        next?: unknown;
      } | null;
      if (result?.code === "path-violation")
        writePathSummary(readPathViolations(result.rejectedPaths));
      const { next } = executionDisplay(result);
      if (!io.json && next) io.stdout.write(`next: ${next}\n`);
      return 0;
    }
    case "reconcile": {
      const rows = store.reconciliationPreview();
      const recoverySlot = directory ? () => tryLockVmJob(env) : undefined;
      const count =
        rows.sessions.length +
        rows.executions.length +
        rows.tasks.length +
        (rows.checkRuns?.length ?? 0);
      if (count > 0) {
        await writeCheckedJson({ pending: rows });
        const phrase = `reconcile ${count}`;
        if (
          (await io.prompt(
            `Stop the launcher first. Type "${phrase}" to confirm: `,
          )) !== phrase
        )
          return refuse(io, "Confirmation did not match. Operation cancelled.");
      }
      const reconciled =
        count === 0
          ? rows
          : store.reconcile(
              rows,
              await reconciliationIntegrationHeads(
                store,
                directory,
                rows.tasks,
              ),
              recoverySlot,
            );
      if (!count) {
        store.recoverHostCheck(recoverySlot);
        store.recoverV2GoalDiscards();
      }
      await writeCheckedJson({ reconciled });
      return 0;
    }
    case "inbox":
    case "watch": {
      const read = () =>
        projectInbox(
          {
            store,
            target: repoRoot,
            secretTests: () => {
              if (!directory) return [];
              const { config } = loadConfig(env, configDirectory);
              if (!Object.keys(config.secretEnv ?? {}).length) return [];
              const lock = parseProfileLock(
                readFileSync(join(bootstrapRoot, PROFILE_LOCK_PATH), "utf8"),
              );
              const profiles = profileCatalog(
                ALPINE_3_23.reference,
                lock,
                config.profileResources,
              );
              return secretTestFacts(
                config,
                userStateDirectory(env),
                profiles.get("base").image,
                profiles.has("concierge")
                  ? profiles.get("concierge")
                  : undefined,
              );
            },
          },
          {
            includeResolved:
              command.kind === "watch" ||
              (command.kind === "inbox" && command.all),
          },
        );
      if (command.kind === "inbox") {
        const items = read();
        if (command.json || io.json) {
          const output = JSON.stringify(items, null, 2);
          await scan?.(output);
          if (io.json) io.json(output);
          else io.stdout.write(output + "\n");
        } else {
          const output = items.map(formatInboxItem).join("");
          await scan?.(output);
          if (output) io.stdout.write(output);
        }
        return 0;
      }

      const stop = new AbortController();
      const interrupt = () => stop.abort();
      process.on("SIGINT", interrupt);
      try {
        let previous = new Map<string, string>();
        while (!stop.signal.aborted) {
          const items = read();
          const current = inboxSnapshot(items);
          const changed = new Set(changedInboxIds(previous, current));
          const output = items
            .filter(
              (item) =>
                changed.has(item.id) &&
                (item.state !== "resolved" || previous.has(item.id)),
            )
            .map(formatInboxItem)
            .join("");
          if (output) {
            await scan?.(output);
            io.stdout.write(output);
          }
          previous = current;
          await delay(2000, undefined, { signal: stop.signal });
        }
      } catch (error) {
        if (!stop.signal.aborted) throw error;
      } finally {
        process.off("SIGINT", interrupt);
      }
      return 0;
    }
    case "status": {
      await writeCheckedJson(operatorStatus(store));
      return 0;
    }
    case "proposals": {
      const proposals = store.listProposals(
        command.status === undefined ? {} : { status: command.status },
      );
      await writeCheckedJson(
        proposals.map(({ id }) =>
          displayProposal(requireProposalDetails(store, id)),
        ),
      );
      return 0;
    }
    case "show":
    case "approve":
    case "reject": {
      if (command.kind === "show") {
        const goal = store.getGoal(command.id);
        if (goal) {
          const { progress } = store.goalTurnFacts([goal.id]).get(goal.id)!;
          await writeCheckedJson({
            ...goal,
            ...(progress.retired && { progress }),
          });
          return 0;
        }
        const task = store.getTask(command.id);
        if (task) {
          const workflow = store.v2TaskOperatorView(task.id);
          const usage = store.taskUsage(task.id);
          const failure =
            task.status === "failed"
              ? operatorTask(store, task.id)?.failure
              : undefined;
          const [verificationNote, executorFailure] = directory
            ? await Promise.all([
                readTaskVerificationNote(directory, task, scan),
                readTaskExecutorFailure(directory, task, scan),
              ])
            : [];
          const rejectedPaths =
            executorFailure?.reason === "path-violation"
              ? executorFailure.rejectedPaths
              : task.status === "failed"
                ? await screenPathViolations(
                    store.taskPathViolations(task.id),
                    scan,
                  )
                : undefined;
          const hostChecks = store.hostCheckResults(task.id);
          const hostCheckJob = store.blockedHostCheck();
          let guestOutput;
          if (directory && failure?.code.startsWith("env-"))
            try {
              guestOutput = await guestOutputForOperator(
                directory,
                store.taskGuestOutput(task.id),
                scan,
              );
            } catch {
              // The rest of the Task stays readable without the log.
            }
          await writeCheckedJson({
            ...task,
            ...(workflow && {
              workflow: {
                ...workflow,
                ...(workflow.holdReason === "host-check-required" && {
                  next: hostCheckHoldNext,
                }),
              },
            }),
            ...usage,
            ...(hostChecks.length && { hostChecks }),
            ...(hostCheckJob && { hostCheckJob }),
            budgetTokens: usage.tokens,
            totalTokens: store.taskTokens(task.id),
            ...(rejectedPaths && { rejectedPaths }),
            ...(verificationNote ? { verificationNote } : {}),
            ...(executorFailure && { executorFailure }),
            ...(guestOutput && { guestOutput }),
            ...((failure?.code === "env-missing" ||
              failure?.code === "env-update-disabled" ||
              failure?.code === "env-update-out-of-scope" ||
              failure?.code === "verification-infrastructure" ||
              failure?.code === "no-changes" ||
              failure?.code === "needs-scope" ||
              (failure && isInstructionLayerCode(failure.code))) && {
              code: failure.code,
              next: failure.next,
            }),
          });
          writePathSummary(rejectedPaths);
          return 0;
        }
      }
      const proposal = store.getProposalDetails(command.id, {
        includeDelegation: command.kind === "show",
      });
      if (!proposal) return refuse(io, "Proposal was not found.");
      if (proposal.kind === "host-check" && command.kind !== "show")
        return refuse(
          io,
          "Host checks require an answer through the operator UI.",
        );
      let scopeGrowthEnvironment;
      if (
        proposal.kind === "host-check" &&
        store
          .taskScopeGrants(proposal.content.taskId, proposal.content)
          .some(({ categories }) => categories.includes("environment-key"))
      ) {
        if (directory === undefined)
          return refuse(
            io,
            "Host check scope growth evidence with --db also requires --target <path>.",
          );
        const display = await operatorProposal(
          store,
          directory,
          proposal.id,
          scan,
        );
        if (display?.kind === "host-check")
          scopeGrowthEnvironment = display.scopeGrowthEnvironment;
      }
      if (proposal.kind === "integration" && directory === undefined)
        return refuse(
          io,
          "Integration proposals with --db also require --target <path>.",
        );
      if (
        proposal.kind === "goal" &&
        command.kind === "approve" &&
        directory === undefined
      )
        return refuse(io, "Goal approval with --db requires --target <path>.");
      if (
        proposal.kind === "task" &&
        command.kind === "approve" &&
        directory === undefined &&
        isBunProfile(proposal.content.profile)
      )
        return refuse(
          io,
          "Bun Task approval with --db requires --target <path>.",
        );
      if (proposal.kind === "integration" && command.kind === "approve") {
        const { goalId, base } = proposal.content;
        const head =
          store.goalIntegrationHead(goalId) ??
          store.getGoal(goalId)?.baseCommit ??
          base;
        if (
          !directory ||
          (await readGoalBranchHead(directory, goalId)) !== head
        )
          return refuse(io, "export-head-mismatch");
      }
      const approvalFailure =
        command.kind === "show" && proposal.status === "pending"
          ? approvalFailureDisplay(
              store.latestProposalApprovalResult(proposal.id),
            )
          : undefined;
      await writeCheckedJson({
        ...(await proposalDecisionPreview(
          directory,
          proposal,
          command.kind,
          scan,
        )),
        ...(approvalFailure && { approvalFailure }),
        ...(scopeGrowthEnvironment && { scopeGrowthEnvironment }),
        ...(command.kind === "show" &&
        proposal.kind === "goal" &&
        proposal.status === "approved"
          ? {
              baseCommit:
                store
                  .listGoals()
                  .find((goal) => goal.proposalId === proposal.id)
                  ?.baseCommit ?? null,
            }
          : {}),
      });
      if (command.kind === "show") return 0;
      if (proposal.humanReviewPaths?.length)
        return refuse(
          io,
          "human-review-required: Answer this proposal in Workplace.",
        );
      if (proposal.status !== "pending")
        return refuse(io, "Proposal is no longer pending.");
      await scan?.(JSON.stringify(command));
      const { digest } = proposal;
      if (!/^[a-f0-9]{64}$/.test(digest))
        return refuse(io, "Proposal digest is invalid.");

      const phrase = `${command.kind} ${digest.slice(0, 12)}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      await writeCheckedJson(
        await store.decideAsync(
          proposal.id,
          {
            digest,
            decision: command.kind,
            answerer: {
              kind: "human",
              ...(command.delegate && { delegate: command.delegate }),
            },
          },
          undefined,
          scan,
        ),
      );
      if (command.delegate) io.stdout.write("Answer recorded as delegated.\n");
      return 0;
    }
    case "policy-show": {
      const { defaults, rules, scopeGrowth, bindsScopeGrowth } =
        store.policySettings();
      await writeCheckedJson({
        ...defaults,
        rules,
        scopeGrowth,
        bindsScopeGrowth,
        overrides: store.policyOverrides(),
      });
      return 0;
    }
    case "policy-rules": {
      const rules = validateDelegationRules(
        JSON.parse(readFileSync(command.file, "utf8")),
      );
      await scan?.(JSON.stringify(rules));
      if (
        (await io.prompt(
          'Type "set rules" to replace the delegation rule list: ',
        )) !== "set rules"
      )
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      store.setRules(rules, "cli");
      io.stdout.write("Delegation rules updated.\n");
      return 0;
    }
    case "policy-goal":
    case "policy-task": {
      if (
        command.value !== "human" &&
        (await io.prompt(
          'Type "set policy" to confirm this setting can allow eligible AI answers: ',
        )) !== "set policy"
      )
        return refuse(io, "Confirmation did not match. Operation cancelled.");
      if (command.kind === "policy-goal")
        store.setGoalPolicy(
          command.id,
          command.gate,
          command.value,
          "cli",
          undefined,
          command.bindsScopeGrowth,
        );
      else store.setTaskIntegrationPolicy(command.id, command.value, "cli");
      io.stdout.write("Delegation override updated.\n");
      return 0;
    }
    case "policy-set":
      store.setProjectDefaults(
        { [command.gate]: command.value },
        { kind: "operator" },
        "cli",
        command.bindsScopeGrowth,
      );
      io.stdout.write("Project default updated.\n");
      return 0;
    case "policy-scope-growth":
      if (command.value !== "show")
        store.setScopeGrowth(command.value, "cli", command.goalId);
      await writeCheckedJson(store.scopeGrowthSettings(command.goalId));
      return 0;
    case "events": {
      const { kind: _kind, ...options } = command;
      await writeCheckedJson(store.listEvents(options));
      return 0;
    }
  }
}

function isTargetFlag(flag: string | undefined): boolean {
  return flag === "--target" || flag === "--repo";
}

export async function runCli(
  argv: readonly string[],
  io: CliIo,
  bootstrapRoot = bootstrapCheckout,
  env = process.env,
  publisherProvider: (
    checkout: string,
    env: NodeJS.ProcessEnv,
    scan?: CredentialScanner,
  ) => PublishProvider = (checkout, env, scan) =>
    githubGh(checkout, env, undefined, scan),
): Promise<0 | 1 | 2> {
  let db: string | undefined;
  let targetPath: string | undefined;
  let allTargets = false;
  let command: Command;
  try {
    let i = 0;
    while (
      argv[i] === "--db" ||
      argv[i] === "--all-targets" ||
      isTargetFlag(argv[i])
    ) {
      const flag = argv[i++];
      if (flag === "--all-targets" && !allTargets) {
        allTargets = true;
        continue;
      }
      const value = argv[i++];
      if (!value || value.startsWith("--") || value.includes("\0"))
        throw new ContractError();
      if (flag === "--db" && db === undefined) db = value;
      else if (isTargetFlag(flag) && targetPath === undefined)
        targetPath = value;
      else throw new ContractError();
    }
    command = parseCommand(argv.slice(i));
    const analysis = command.kind === "analyze" || command.kind === "denials";
    if (
      (allTargets && (targetPath !== undefined || !analysis)) ||
      (db !== undefined && analysis) ||
      (allTargets && command.kind === "analyze" && command.audit !== undefined)
    )
      throw new ContractError();
  } catch {
    io.stderr.write(`${usage}\n`);
    return 2;
  }

  if (
    ([
      "approve",
      "reject",
      "policy-set",
      "policy-rules",
      "policy-goal",
      "policy-task",
      "reconcile",
      "retry-task",
      "task-review",
      "task-merge",
      "task-resume",
      "task-answer",
      "goal-clear-boundary-hold",
      "update-goal-base",
      "discard-goal",
      "export-goal-branch",
      "publish-goal",
      "complete-goal",
      "merge-goal",
      "close-goal-pr",
      "set-auto-merge",
      "verification-set",
      "verification-clear",
    ].includes(command.kind) ||
      (command.kind === "policy-scope-growth" && command.value !== "show")) &&
    !io.isTTY
  )
    return refuse(io, "This command requires a terminal on stdin and stdout.");

  if (
    (command.kind === "export-goal-branch" ||
      command.kind === "publish-goal" ||
      command.kind === "merge-goal" ||
      command.kind === "close-goal-pr") &&
    db !== undefined &&
    targetPath === undefined
  )
    return refuse(
      io,
      "With a custom --db, pass --target for the launcher target before the command.",
    );

  if (db !== undefined && command.kind.startsWith("verification-"))
    return refuse(io, "Verification commands use the target's state database.");

  try {
    const custom = db !== undefined && targetPath === undefined;
    if (custom) await rejectLegacyState(bootstrapRoot);
    const target = custom
      ? undefined
      : await resolveTarget(targetPath, bootstrapRoot, env);
    if (command.kind === "analyze" || command.kind === "denials")
      return await analyze(target!, allTargets, command, io);
    const repoRoot = target?.repoRoot ?? bootstrapRoot;
    const directory = target?.directory;
    if (command.kind === "policy-set") {
      if (command.value === "agent")
        io.stdout.write(
          "Warning: setting this gate to agent allows eligible agent answers.\n",
        );
      const phrase = `set ${command.gate} ${command.value}`;
      if ((await io.prompt(`Type "${phrase}" to confirm: `)) !== phrase)
        return refuse(io, "Confirmation did not match. Operation cancelled.");
    }
    if (command.kind === "repair-drafts") {
      if (db === undefined) privatePath(directory!, userStateDirectory(env));
      const drafts = OrchestratorStore.readRepairDrafts(
        resolve(db ?? join(directory!, "state.db")),
        command,
      );
      let scan: CredentialScanner;
      try {
        scan = createCredentialScanner(
          loadClaudeConfig(env, target?.configDirectory),
          undefined,
          () => {},
        );
      } catch {
        return refuse(io, "scan-incomplete");
      }
      const screened = [];
      for (const row of drafts) {
        const { id, at, goalId, taskId } = row;
        const incomplete = `scan-incomplete: ${escapeTerminalControls(id)}`;
        try {
          await scan(id, at, goalId, taskId);
        } catch (error) {
          if (credentialHoldReason(error) === "credential-leak")
            return refuse(io, "credential-leak");
          // Report the cursor only if it can itself be screened.
          try {
            await scan(id);
          } catch (idError) {
            return refuse(io, credentialHoldReason(idError));
          }
          return refuse(io, incomplete);
        }
        if ("withheld" in row) {
          screened.push({ id, withheld: row.withheld });
          continue;
        }
        const { draft, reason } = row;
        try {
          // Screen the raw fields and retain checks that depend on their
          // serialized representation.
          await scan(
            draft.title,
            draft.objective,
            ...draft.acceptance,
            draft.trustBoundary,
            draft.suggestedIntegration,
            reason,
            JSON.stringify({ draft, reason }),
          );
          screened.push(row);
        } catch (error) {
          if (credentialHoldReason(error) !== "credential-leak")
            return refuse(io, incomplete);
          screened.push({
            id,
            at,
            goalId,
            taskId,
            withheld: "credential-leak",
          });
        }
      }
      writeJson(io, screened, false);
      return 0;
    }
    if (db === undefined)
      await prepareTargetDirectory(bootstrapRoot, directory, env);
    const layers = loadConfig(env, target?.configDirectory, undefined, {
      allowProfileConflict:
        command.kind === "verification-set" ||
        command.kind === "verification-clear",
    });
    const { config, sources } = layers;
    const store: OrchestratorStore = OrchestratorStore.open(
      db ?? join(directory!, "state.db"),
      async () => {
        if (!target) throw new Error("Goal registration requires a target");
        const snapshot = store.activeConciergeSnapshotCommit();
        if (snapshot !== null) return snapshot;
        return localMainCommit(repoRoot, true);
      },
      targetVerificationProfile(config),
      storeOptionsFromConfig(config),
    );
    try {
      const note = (message: string) => io.stderr.write(message + "\n");
      const targetScan = configuredCredentialScanner(
        directory,
        note,
        env,
        undefined,
        target?.configDirectory,
        loadClaudeConfig(env, target?.configDirectory, undefined, layers),
      );
      const dbScan =
        db && dirname(resolve(db)) !== directory
          ? recordedCredentialScanner(dirname(resolve(db)), note)
          : undefined;
      const scan: CredentialScanner | undefined =
        targetScan && dbScan
          ? async (...text) => {
              await targetScan(...text);
              await dbScan(...text);
            }
          : (targetScan ?? dbScan);
      const publishConfig = config.publish;
      const { commits } = config;
      if (directory)
        store.configureHumanReview(
          goalHumanReviewReader(
            directory,
            () =>
              readLayer("local", target?.configDirectory, env).review
                ?.humanPaths ?? [],
          ),
        );
      store.configureWorkflow(config.workflow ?? "v1");
      store.configureGoalPublishing(publishConfig);
      if (directory && config.workflow === "v2")
        store.configureV2Checks({
          gitDir: join(directory, "repository.git"),
          readLocal() {
            const current = loadConfig(env, target?.configDirectory);
            return {
              checks: current.local.checks,
              hostChecks: current.config.hostChecks,
              profile: targetVerificationProfile(current.config),
            };
          },
        });
      store.configureV2MergeVersions(
        () => {
          const { verification } = loadConfig(
            env,
            target?.configDirectory,
          ).config;
          if (!verification) return { checkVersion: null };
          const verificationVersion = v2VerificationDigest(
            configuredVerification(verification),
          );
          return {
            checkVersion: verificationVersion,
            verificationVersion,
          };
        },
        () => loadConfig(env, target?.configDirectory).config.review?.autoMerge,
      );
      const language = config.language?.output;
      const source = sources["language.output"];
      store.configureOutputLanguage(
        language && typeof source === "string"
          ? { language, source }
          : undefined,
      );
      const publisher =
        [
          "publish-goal",
          "merge-goal",
          "close-goal-pr",
          "discard-goal",
        ].includes(command.kind) && directory
          ? new GoalPublisher(
              store,
              directory,
              repoRoot,
              publisherProvider(repoRoot, env, scan),
              publishConfig,
              scan,
              commits,
            )
          : undefined;
      return await execute(
        io,
        store,
        command,
        db !== undefined && targetPath === undefined ? undefined : directory,
        repoRoot,
        scan,
        target?.configDirectory,
        env,
        bootstrapRoot,
        publisher,
      );
    } finally {
      store.close();
    }
  } catch (error) {
    if (
      command.kind === "repair-drafts" &&
      error instanceof OrchestratorStoreError &&
      error.code === "not-found"
    )
      return refuse(io, "Audit event specified by --since was not found.");
    if (error instanceof GoalTextTooLargeError)
      return refuse(
        io,
        `goal-text-too-large: ${error.message}. Reject this proposal and ask Concierge to draft a shorter Goal or split it into several Goals.`,
      );
    if (
      error instanceof OrchestratorStoreError &&
      error.code === "local-main-unavailable"
    )
      return refuse(
        io,
        "local-main-unavailable\nnext: Restore the target repository's local main branch, then retry Goal approval.",
      );
    if (error instanceof ClaudeRunError || error instanceof PublishError)
      return refuse(io, error.code);
    if (
      error instanceof OrchestratorStoreError &&
      error.code === "goal-pr-open"
    )
      return refuse(
        io,
        command.kind === "discard-goal"
          ? `goal-pr-open: If the PR is open, close it with close-goal-pr ${command.id}, in Workplace, or on GitHub, then retry. For a merged PR, the Goal completes when Workplace records the merge, or you can run complete-goal ${command.id}. If PR creation is pending, wait for Workplace to reconcile it.`
          : `goal-pr-open: ${goalPrOpenGuidance}`,
      );
    if (
      [
        "set-auto-merge",
        "complete-goal",
        "merge-goal",
        "close-goal-pr",
      ].includes(command.kind) &&
      error instanceof OrchestratorStoreError
    )
      return refuse(io, error.code);
    if (error instanceof ConfigError)
      return refuse(io, `${error.message}\nnext: ${error.next}`);
    if (command.kind === "analyze" || command.kind === "denials")
      return refuse(io, "Local orchestrator analysis export failed.");
    if (
      command.kind === "export-goal-branch" &&
      error instanceof GitIntegrationError
    ) {
      const reasons: Partial<Record<GitIntegrationCode, string>> = {
        "branch-checked-out":
          "The branch is checked out in a worktree. Switch that worktree to another branch first.",
        "non-fast-forward":
          "The branch has commits that are not in the Goal, so it cannot be moved.",
        "already-exported": "The branch already points to the Goal head.",
      };
      const reason = reasons[error.code];
      const message = `Goal branch export refused (${error.code}).`;
      return refuse(io, reason ? `${message} ${reason}` : message);
    }
    if (
      command.kind === "export-goal-branch" &&
      error instanceof OrchestratorStoreError
    ) {
      if (
        error.code === "export-head-mismatch" ||
        error.code === "goal-inactive"
      )
        return refuse(io, `Goal branch export refused (${error.code}).`);
      if (error.code === "goal-export-record-failed")
        return refuse(
          io,
          "The local branch was updated, but recording goal.exported failed. Inspect the local branch and audit before retrying.",
        );
      if (error.code === "integration-uncertain")
        return refuse(
          io,
          "Goal branch export paused during integration. Use reconcile if the launcher stopped.",
        );
    }
    if (
      command.kind === "reconcile" &&
      error instanceof OrchestratorStoreError &&
      error.code === "integration-uncertain"
    )
      return refuse(
        io,
        "Integration is still uncertain. Inspect the private Goal branch and integration journal. With a custom --db, pass --target for the launcher target.",
      );
    if (command.kind === "update-goal-base") {
      if (
        error instanceof OrchestratorStoreError &&
        error.code === "goal-base-tasks-pending"
      )
        return refuse(
          io,
          "Goal base update refused (goal-base-tasks-pending). Cancel the Goal's pending Tasks before retrying.",
        );
      if (
        error instanceof OrchestratorStoreError &&
        error.code === "goal-base-ineligible"
      )
        return refuse(io, "Goal base update refused (ineligible).");
      if (
        error instanceof OrchestratorStoreError &&
        error.code === "goal-inactive"
      )
        return refuse(io, "Goal base update refused (goal-inactive).");
      if (
        (error instanceof OrchestratorStoreError &&
          error.code === "goal-base-stale") ||
        (error instanceof GitIntegrationError && error.code === "stale-base")
      )
        return refuse(io, "Goal base update refused (stale-base).");
      if (
        error instanceof GitIntegrationError &&
        error.code === "unsafe-repository"
      )
        return refuse(io, "Goal base update refused (unsafe-repository).");
      if (
        error instanceof OrchestratorStoreError &&
        error.code === "goal-base-record-failed"
      )
        return refuse(
          io,
          "Goal branch update completed, but recording the base and audit event failed. Inspect the branch and store before retrying.",
        );
      if (
        error instanceof GitIntegrationError &&
        error.code === "ambiguous-update"
      )
        return refuse(
          io,
          "Goal branch update outcome is unknown. Inspect the branch and store before retrying.",
        );
    }
    if (command.kind === "discard-goal") {
      if (
        error instanceof OrchestratorStoreError &&
        error.code === "goal-pr-state-unavailable"
      )
        return refuse(
          io,
          "goal-pr-state-unavailable: Could not read the PR state from GitHub. Check gh auth and network, then retry.",
        );
      if (
        error instanceof OrchestratorStoreError &&
        error.code === "goal-discard-record-failed"
      )
        return refuse(
          io,
          "The Git step completed, but recording the Goal cancellation failed. Inspect the branch and store before retrying.",
        );
      if (
        error instanceof GitIntegrationError &&
        error.code === "ambiguous-update"
      )
        return refuse(
          io,
          "Goal branch deletion outcome is unknown. Inspect the branch and store before retrying.",
        );
      if (
        error instanceof OrchestratorStoreError ||
        error instanceof GitIntegrationError
      )
        return refuse(io, `Goal discard refused (${error.code}).`);
    }
    if (
      error instanceof OrchestratorStoreError &&
      error.code === "stale-digest"
    )
      return refuse(io, "Proposal content changed. Review the proposal again.");
    if (
      error instanceof OrchestratorStoreError &&
      error.code === "reconcile-changed"
    )
      return refuse(
        io,
        "The reconciliation list changed. Run reconcile again.",
      );
    if (
      command.kind === "retry-task" &&
      error instanceof OrchestratorStoreError &&
      error.code === "goal-inactive"
    )
      return refuse(io, "Task retry refused (goal-inactive).");
    if (
      command.kind === "retry-task" &&
      error instanceof OrchestratorStoreError &&
      ["invalid-transition", "task-retry-changed"].includes(error.code)
    )
      return refuse(
        io,
        "Task changed. Run retry-task again to check its status.",
      );
    if (
      error instanceof OrchestratorStoreError &&
      error.code === "toolchain-profile"
    )
      return refuse(io, `toolchain-profile: ${error.message}`);
    return refuse(io, "Local orchestrator command failed.");
  }
}

async function promptOnTerminal(question: string): Promise<string | undefined> {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await new Promise((resolve) => {
      terminal.once("close", () => resolve(undefined));
      terminal.question(question, resolve);
    });
  } finally {
    terminal.close();
  }
}

if (import.meta.main) {
  process.exitCode = await runCli(process.argv.slice(2), {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
    prompt: promptOnTerminal,
  });
}

function diffHint(command: string | null) {
  return command === null ? "" : `${command}\n`;
}
