import {
  lastPublishedPrContent,
  latestObservedPrText,
  reviewedObservedPrText,
  wasPrContentOnOlderHead,
  type ObservedPrText,
} from "./observed-pr.ts";
import { reviewedPrDescription } from "./review-evidence.ts";
import { storedObject } from "../local-orchestrator/stored-json.ts";
import { v2GoalDiscardAuthorized } from "../local-orchestrator/goal-discard-store.ts";
import { goalNoteBoundaryHold } from "../local-orchestrator/goal-planning-store.ts";
import {
  plannerOverturnsSincePublish,
  plannerQuestionAnswers,
} from "../local-orchestrator/executor-question.ts";
import {
  pullRequestContentDigest,
  renderTaskPullRequest,
  TASK_PR_BODY_LIMIT,
} from "./pr-content.ts";
import { containsCredentialToken } from "../outbound-screen.ts";
import { reviewTierReasonsInvalid } from "../local-orchestrator/review-reasons.ts";
import type { ReviewTier } from "../local-orchestrator/review-tier.ts";
import type { ReviewTierReason } from "../local-orchestrator/review-reasons.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import {
  stripDefaultIgnorable,
  type CommitConvention,
} from "../commit-convention.ts";
import { ConfigError } from "../config/messages.ts";
import { mergeAuthorizationCurrent } from "../generated/domain/Workflow.ts";
import { GitIntegrationError } from "../git-integration.ts";
import {
  BaseCheckConfigurationError,
  CandidateCheckDeclarationError,
} from "../local-orchestrator/check-approval.ts";
import {
  requireV2CheckInputs,
  type ChecksConfig,
} from "../local-orchestrator/checks.ts";
import { VerificationConfigError } from "../local-orchestrator/verification.ts";
import {
  assessRecoveryBudget,
  DEFAULT_RECOVERY_DEADLINE_MS,
  DEFAULT_TASK_RECOVERY_BUDGET,
  EMPTY_RECOVERY_SNAPSHOT,
  type TaskRecoveryBudget,
} from "../local-orchestrator/stop-reasons.ts";
import { decide } from "../local-orchestrator/conductor.ts";
import {
  builtInCredentialScanner,
  type CredentialScanner,
} from "../local-orchestrator/credential-scan.ts";
import {
  mergeQueuePatchId,
  prepareMergeQueueCandidate,
  type AlreadyAppliedResult,
  type MergeQueueInput,
  type MergeQueueResult,
} from "../local-orchestrator/merge-queue.ts";
import { contentDigest, gitCommit } from "../local-orchestrator/model.ts";
import {
  OrchestratorStoreError,
  type Connection,
  type OrchestratorStore,
} from "../local-orchestrator/store.ts";
import {
  gitCommandHistory,
  localGit,
  pinnedDiff,
  taskBranch,
} from "../local-orchestrator/tasks.ts";
import {
  cleanRebasePriorityThreshold,
  collisionLimit,
  recordCollision,
  recordV2RecoveryAttempt,
  v2AlreadyApplied,
  v2CleanRebaseReruns,
  v2RecoverySnapshot,
  v2MergeCommitPending,
  restartV2CheckChange,
  transitionV2Task,
  validateStoredV2TaskStage,
  v2StageRecordRejected,
  knownV2Task,
  v2Task,
  v2TaskPullRequestCheck,
  v2MergeApproval,
  v2HumanMergeAuthorization,
  v2LatestReviewDecision,
  v2UnverifiedHumanApprovalCarry,
  carrySourceUnverified,
  v2CarrySourceRequiresHumanReview,
  v2RebaseApprovalSource,
  v2RebaseMustKeepHumanReview,
  v2RebaseRequiresHumanReview,
  v2ReviewTierEvidence,
  v2MergePrecheck,
  v2ChecksCurrent,
  v2MergeAuthorization,
  v2MergeTuple,
  v2BaseFenced,
  v2MergeWait,
  hasV2UnresolvedMergeIntent,
  v2UnresolvedMergeIntents,
  recordV2MergeResult,
  recordV2FailedMergePrecheck,
  v2RejectedMergeMethod,
  v2PublishReady,
  v2PlannerOverturnBoundaryHeld,
  type V2Task,
  type V2AlreadyApplied,
  type V2TaskChange,
  type WorkflowAudit,
} from "../local-orchestrator/workflow-store.ts";
import { lockPublisher } from "./lock.ts";
import {
  PublishError,
  publishDefaults,
  githubPullRequestUrl,
  type BaseEnforcement,
  type PublishConfig,
  type PublishDestination,
  type PublishProvider,
  type PublishPullRequest,
  type PullRequestCommentOutcome,
} from "./port.ts";

const pollMs = 15_000;
const emptyDiffDigest = createHash("sha256").digest("hex");
const alreadyAppliedAnswerer = {
  kind: "rule",
  rule: "already-applied",
} as const;
const withdrawalComments = {
  empty:
    "This Task was withdrawn because its candidate had no changes against its main base.",
  "already-applied":
    "This Task was withdrawn because its change is already on main.",
};
const withdrawalCancelledComment =
  "The Task withdrawal was cancelled because main moved.";
const reconcileDeadlineMs = 10 * 60_000;
const taskLookup = { taskLookup: true } as const;
const detailOptions = { detectRetarget: true, taskDetails: true } as const;
type Task = NonNullable<ReturnType<OrchestratorStore["getTask"]>>;
type Candidate = V2Task & {
  branch: string;
  baseMainCommit: string;
  candidateCommit: string;
  candidateDigest: string;
};
type PrContentMatch =
  | { kind: "expected" | "host-published" | "operator-edit" }
  | { kind: "reviewed" | "prior-review"; text: ObservedPrText };
type Operation =
  | "export"
  | "push"
  | "create-pr"
  | "update-pr"
  | "observe-merge"
  | "merge"
  | "close-pr"
  | "comment-pr"
  | "delete-branch"
  | "refresh-base"
  | "rebase";
type Rebase = MergeQueueResult & { digest?: string };

export interface TaskPublishGit {
  /** Screen the pinned history and return the candidate commit message. */
  screen(state: Candidate, scan: CredentialScanner): Promise<string>;
  export(
    state: Candidate,
    previous: readonly string[],
    authorize: () => void,
  ): Promise<void>;
  repository(state: Candidate): Promise<string>;
  probeAlreadyApplied?(
    state: Candidate,
    onto: string,
  ): Promise<AlreadyAppliedResult | undefined>;
  rebase(
    state: Candidate,
    onto: string,
    authorize: () => void,
  ): Promise<Rebase>;
}

function prDescriptionEvidence(
  digest: string | null | undefined,
  humanApproved?: true,
) {
  if (humanApproved) return "human-approved";
  if (digest === undefined) return "legacy";
  return digest === null ? "unavailable" : "recorded";
}

async function screen(
  scan: CredentialScanner,
  ...text: (string | Uint8Array)[]
) {
  try {
    if (
      text.some((value) =>
        containsCredentialToken(
          typeof value === "string"
            ? value
            : Buffer.from(value).toString("utf8"),
        ),
      )
    )
      throw new PublishError("publish-screen-blocked");
    await scan(...text);
  } catch {
    throw new PublishError("publish-screen-blocked");
  }
}

export function taskPublishGit(
  directory: string,
  checkout: string,
): TaskPublishGit {
  async function mergeQueueInput(
    state: Candidate,
    onto: string,
  ): Promise<MergeQueueInput> {
    const { branch, baseMainCommit: base, candidateCommit: head } = state;
    const message = new TextDecoder("utf-8", { fatal: true }).decode(
      await localGit(directory, branch).candidateMessage(head),
    );
    return {
      repository: join(directory, "repository.git"),
      stagingRoot: join(directory, "worktrees"),
      baseMain: base,
      ontoMain: onto,
      candidate: head,
      commitMessage: message,
    };
  }
  return {
    async screen(state, scan) {
      const {
        branch,
        baseMainCommit: base,
        candidateCommit: head,
        candidateDigest: digest,
      } = state;
      const git = localGit(directory, branch);
      await git.assertTaskBranchBase(state.taskId, base);
      await pinnedDiff(git, { base, candidate: head, digest });
      const { stdout } = await gitCommandHistory(directory, base, head);
      let previous = base;
      let commitMessage = "";
      for (const commit of stdout.trim().split("\n").map(gitCommit)) {
        const message = await git.candidateMessage(commit);
        await screen(
          scan,
          await git.candidateCommitObject(commit),
          await git.diff(previous, commit),
        );
        commitMessage = new TextDecoder("utf-8", { fatal: true }).decode(
          message,
        );
        previous = commit;
      }
      if (previous !== head) throw new PublishError("publish-stale-head");
      return commitMessage;
    },
    async export(state, previous, authorize) {
      const preview = await localGit(directory, state.branch).previewTaskExport(
        checkout,
        state.candidateCommit,
        { id: state.taskId, base: state.baseMainCommit, previous },
      );
      if (preview.from !== preview.to) await preview.apply(authorize);
    },
    async repository(state) {
      await localGit(directory, state.branch).assertTaskBranchBase(
        state.taskId,
        state.baseMainCommit,
      );
      return join(directory, "repository.git");
    },
    async probeAlreadyApplied(state, onto) {
      return prepareMergeQueueCandidate(
        await mergeQueueInput(state, onto),
        true,
      );
    },
    async rebase(state, onto, authorize) {
      const input = await mergeQueueInput(state, onto);
      authorize();
      const result = await prepareMergeQueueCandidate(input);
      if (result.result !== "clean") return result;
      const git = localGit(directory, state.branch);
      const diff = await git.diff(onto, result.rebasedCommit);
      await git.pinTaskCandidate(
        state.taskId,
        input.baseMain,
        result.rebasedCommit,
      );
      return {
        ...result,
        digest: createHash("sha256").update(diff).digest("hex"),
      };
    },
  };
}

export function requireV2Publish(
  v2: boolean,
  verification: unknown,
  publish?: Partial<PublishConfig>,
  ...checks: (ChecksConfig | null | undefined)[]
) {
  if (!v2) return;
  for (const config of checks) {
    try {
      requireV2CheckInputs(config);
    } catch (error) {
      if (!(error instanceof VerificationConfigError)) throw error;
      throw new ConfigError(
        error.key,
        error.hint,
        "Declare grading inputs in the Check configuration.",
      );
    }
  }
  if (!verification && !checks.some((config) => config?.definitions.length))
    throw new ConfigError(
      "verification",
      "Workflow v2 requires verification or Checks.",
      "Configure a verification suite or Checks.",
    );
  if (!publish?.enabled)
    throw new ConfigError(
      "publish.enabled",
      "Workflow v2 requires publishing.",
      "Enable publishing in private local.json.",
    );
}

interface TaskPublisherOptions {
  store: OrchestratorStore;
  directory: string;
  provider: PublishProvider;
  git: TaskPublishGit;
  config?: Partial<PublishConfig>;
  scan?: CredentialScanner;
  commits?: CommitConvention;
  clock?: () => number;
  recoveryDeadlineMs?: number;
  recoveryBudget?: TaskRecoveryBudget;
  wakeConductor?: () => void;
  onError?: (error: unknown) => void;
  canStart?: () => boolean;
  updateAuditFailed?: () => void;
}

export class InvalidReviewTierReasons extends Error {
  constructor(taskId: string) {
    super(`${reviewTierReasonsInvalid} task=${taskId}`);
    this.name = "InvalidReviewTierReasons";
  }
}

class RemoteHeadMismatch extends PublishError {
  constructor() {
    super("publish-poll-failed");
  }
}

class ChangedTask extends OrchestratorStoreError {
  constructor() {
    super("invalid-transition");
  }
}

const maxBranchDeleteFailures = 10;
const publishableTaskStages = `g.status = 'active' AND s.stage NOT IN ('done','withdrawn')
  AND NOT ${v2StageRecordRejected("s.task_id", "s.revision")}
  AND (s.hold_reason = 'withdraw-pending' OR (
       ${v2GoalDiscardAuthorized("g.id")} AND s.hold_reason IS NOT 'merged-unbound'
       AND ${hasV2UnresolvedMergeIntent("s.task_id")}) OR (
       NOT ${v2GoalDiscardAuthorized("g.id")}
       AND (s.pr_number IS NOT NULL OR
         (s.stage IN ('human-review','merge-queue') AND s.hold_reason IS NULL))))`;

const waitingFailures = new Set([
  "publish-merge-pending",
  "publish-merge-outcome-unknown",
  "publish-merge-head-changed",
  "publish-merge-base-moved",
  "publish-merge-failed",
  "publish-poll-failed",
  "publish-pr-failed",
  "publish-push-failed",
  "publish-close-failed",
  "publish-close-unconfirmed",
  "publish-busy",
]);
type ExternalIntent = {
  id: string;
  taskId: string;
  at: string;
  data: {
    operationId: string;
    destination: PublishDestination;
    head: string;
    base: string;
    step:
      | "push"
      | "create-pr"
      | "update-pr"
      | "merge"
      | "close-pr"
      | "comment-pr"
      | "delete-branch";
    number?: number;
    content?: string;
    reason?: keyof typeof withdrawalComments | "withdrawal-cancelled";
  };
};

const updateOperationLabels: Record<ExternalIntent["data"]["step"], string> = {
  push: "push",
  "create-pr": "PR 作成",
  "update-pr": "PR 更新",
  merge: "マージ",
  "close-pr": "PR 終了",
  "comment-pr": "PR コメント",
  "delete-branch": "リモートブランチ削除",
};

type MergeCycle = {
  sent: Set<string>;
  enforcement: Map<string, BaseEnforcement>;
};

export class TaskPublisher {
  readonly #o: TaskPublisherOptions;
  readonly #config: PublishConfig;
  readonly #scan: CredentialScanner;
  #pending: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running = false;
  #wakeRequested = false;
  readonly #reportedMalformedReviewReasons = new Set<string>();
  readonly #updateWaits = new Map<string, string>();
  #abortCleanup: (() => void) | undefined;
  readonly #wait = new Map<
    string,
    {
      revision: number;
      first: number;
      next: number;
      delay: number;
      mismatch?: boolean;
    }
  >();

  constructor(options: TaskPublisherOptions) {
    this.#o = options;
    this.#config = { ...publishDefaults, ...options.config };
    this.#scan = options.scan ?? builtInCredentialScanner;
  }

  start(signal?: AbortSignal) {
    if (this.#running || signal?.aborted) return;
    if (this.#o.store.v2Runtime) this.#o.store.assertWorkflowV2Startup();
    this.#running = true;
    const stop = () => {
      void this.stop();
    };
    signal?.addEventListener("abort", stop, { once: true });
    this.#abortCleanup = () => signal?.removeEventListener("abort", stop);
    this.wake();
  }

  wake() {
    if (!this.#running) return;
    if (this.#pending) {
      this.#wakeRequested = true;
      return;
    }
    clearTimeout(this.#timer);
    void this.tick().catch(this.#o.onError ?? (() => {}));
  }

  busy() {
    return this.#pending !== undefined;
  }

  async stop() {
    this.#running = false;
    this.#abortCleanup?.();
    clearTimeout(this.#timer);
    await this.#pending?.catch(() => {});
  }

  tick(): Promise<void> {
    this.#pending ??= this.#cycle().finally(() => {
      this.#pending = undefined;
      if (!this.#running) return;
      clearTimeout(this.#timer);
      const delay = this.#wakeRequested ? 0 : pollMs;
      this.#wakeRequested = false;
      this.#timer = setTimeout(() => this.wake(), delay);
    });
    return this.#pending;
  }

  #hasActiveStates() {
    const { store } = this.#o;
    if (!store.hasV2Work()) return false;
    return store.workflowRead((db) =>
      db
        .query<{ goalId: string; withdrawing: number }>(
          `SELECT DISTINCT s.goal_id AS goalId, (s.hold_reason IS 'withdraw-pending' OR ${v2GoalDiscardAuthorized("g.id")}) AS withdrawing
           FROM task_stages s JOIN goals g ON g.id = s.goal_id
           WHERE ${publishableTaskStages}`,
        )
        .all()
        .some(
          ({ goalId, withdrawing }) =>
            withdrawing || !goalNoteBoundaryHold(db, goalId),
        ),
    );
  }

  #activeStates() {
    const { store } = this.#o;
    if (!store.hasV2Work()) return [];
    return store.workflowRead((db) =>
      db
        .query<{ id: string; busy: number }>(
          `SELECT s.task_id AS id, (EXISTS (
              SELECT 1 FROM executions e WHERE e.task_id = s.task_id
                AND e.status IN ('queued','running')
                AND (e.mode <> 'advisory-check' OR ${v2GoalDiscardAuthorized("g.id")})
            ) OR EXISTS (
              SELECT 1 FROM check_runs c WHERE c.task_id = s.task_id
                AND c.status = 'running' AND ${v2GoalDiscardAuthorized("g.id")}
            )) AS busy FROM task_stages s JOIN goals g ON g.id = s.goal_id
            WHERE ${publishableTaskStages}
            ORDER BY s.stage = 'merge-queue' DESC,
              CASE WHEN s.stage = 'merge-queue' THEN (
                SELECT max(e.rowid) FROM events e
                  WHERE e.subject_id = s.task_id AND e.kind = 'task.stage-changed'
                    AND json_extract(e.data, '$.to') = 'merge-queue'
                    AND json_extract(e.data, '$.from') IS NOT 'merge-queue'
              ) END,
              s.rowid`,
        )
        .all()
        .flatMap(({ id, busy }) => {
          const state = knownV2Task(db, id);
          if (!state) return [];
          return [
            {
              state,
              busy: !!busy,
              priority:
                state.stage === "merge-queue" &&
                v2CleanRebaseReruns(db, id) >= cleanRebasePriorityThreshold,
            },
          ];
        })
        .filter(
          ({ state }) =>
            state.holdReason === "withdraw-pending" ||
            store.v2GoalDiscardRequested(state.goalId) ||
            !goalNoteBoundaryHold(db, state.goalId),
        )
        .sort((a, b) => Number(b.priority) - Number(a.priority)),
    );
  }

  #externalIntents(): ExternalIntent[] {
    return this.#o.store.workflowRead((db) =>
      db
        .query<{ id: string; taskId: string; at: string; data: string }>(
          `SELECT a.id, a.subject_id AS taskId, a.at, a.data
         FROM events a
         WHERE a.kind = 'task.publish-authorized'
           AND json_extract(a.data, '$.step') IN
             ('push','create-pr','update-pr','merge','close-pr','comment-pr','delete-branch')
           AND NOT EXISTS (
             SELECT 1 FROM events r WHERE r.subject_id = a.subject_id AND r.rowid > a.rowid
              AND r.kind = 'task.publish-result'
              AND json_extract(r.data, '$.operationId') = json_extract(a.data, '$.operationId')
              AND json_extract(r.data, '$.accepted') IS NOT 1
           )
           AND NOT EXISTS (
             SELECT 1 FROM events r WHERE r.kind = 'workplace.publish-reconciled'
               AND r.subject_id = a.subject_id AND json_extract(r.data, '$.intent') = a.id
           )
         ORDER BY a.rowid`,
        )
        .all()
        .map((row) => ({
          ...row,
          data: JSON.parse(row.data) as ExternalIntent["data"],
        })),
    );
  }

  unresolvedForUpdate() {
    const intents = this.#externalIntents();
    const visible = intents.slice(0, 10).map(({ id, taskId, data }) => {
      const task = this.#o.store.getTask(taskId)?.ref ?? taskId;
      return `Task ${task} の ${updateOperationLabels[data.step]}（${this.#updateWaits.get(id) ?? "照合待ち"}）`;
    });
    if (intents.length > visible.length)
      visible.push(`ほか ${intents.length - visible.length} 件の公開操作`);
    return visible;
  }

  async #observeIntent({ at, data, taskId }: ExternalIntent) {
    const { provider, clock } = this.#o;
    const { destination, step, head, base, number, content, reason } = data;
    const aged = (clock ?? Date.now)() - Date.parse(at) >= reconcileDeadlineMs;
    if (
      (await provider.repository(destination.remote)) !== destination.repository
    )
      return "公開先のリポジトリが変わっています";
    if (step === "push" || step === "delete-branch") {
      const remoteHead = await provider.remoteHead(destination);
      const reflected =
        step === "push" ? remoteHead === head : remoteHead === null;
      return reflected || aged
        ? { remoteHead, reflected }
        : "リモートブランチへの反映を確認できません";
    }
    const found =
      number ??
      (await provider.findPullRequest(destination, head, 0, taskLookup))
        ?.number;
    if (!found)
      return aged && step === "create-pr"
        ? { state: "absent" }
        : "対象の PR を確認できません";
    const pr = await provider.readPullRequest(
      destination,
      found,
      detailOptions,
    );
    if (pr.baseChanged) return "PR のマージ先が変わっています";
    if (step === "merge") {
      if (pr.state !== "open") {
        if (pr.state === "merged" && !pr.mergeCommit)
          return "マージコミットを確認できません";
        const main = pr.mergeCommit
          ? await provider.remoteHead({
              ...destination,
              branch: destination.base,
            })
          : null;
        if (
          pr.mergeCommit &&
          (!main ||
            (main !== pr.mergeCommit &&
              (await provider.containsCommit?.(
                destination,
                pr.mergeCommit,
                main,
              )) !== true))
        )
          return "マージコミットが公開先の基点にあることを確認できません";
        return {
          state: pr.state,
          remoteHead: pr.head,
          mergeCommit: pr.mergeCommit ?? null,
          mergeBase: pr.mergeBase ?? null,
          mergeMethod: pr.mergeMethod ?? null,
          main,
        };
      }
      if (
        pr.remoteMergeQueue ||
        pr.remoteMergeQueueUnknown ||
        pr.autoMerge !== "off"
      )
        return "マージキューまたは自動マージの終了を確認できません";
      const main = await provider.remoteHead({
        ...destination,
        branch: destination.base,
      });
      const accepted = this.#o.store.workflowRead(
        (db) =>
          v2UnresolvedMergeIntents(db, taskId).find(
            (intent) => intent.operationId === data.operationId,
          )?.acceptedAt,
      );
      if (!accepted && main && (pr.head !== head || main === base || aged))
        return { state: pr.state, remoteHead: pr.head, main };
      return main
        ? "マージ結果を確認できません"
        : "公開先の基点を確認できません";
    }
    if (step === "comment-pr") {
      const body =
        reason === "withdrawal-cancelled"
          ? withdrawalCancelledComment
          : reason && withdrawalComments[reason];
      if (!body) return "照合するコメントを特定できません";
      const existing = await provider.findPullRequestComment?.(
        destination,
        found,
        body,
      );
      if (existing === true || (existing === false && aged))
        return { number: found, commentPresent: existing };
      return existing === undefined
        ? "コメントを読み取れません"
        : "コメントへの反映を確認できません";
    }
    const reflected =
      step === "close-pr"
        ? pr.state === "closed"
        : pr.head === head && !!content && pr.contentDigest === content;
    if (reflected || aged)
      return { number: found, state: pr.state, remoteHead: pr.head, reflected };
    return "PR への反映を確認できません";
  }

  async #reconcileForUpdate() {
    const { directory, store, canStart } = this.#o;
    const intents = this.#externalIntents();
    const active = new Set(intents.map(({ id }) => id));
    for (const id of this.#updateWaits.keys())
      if (!active.has(id)) this.#updateWaits.delete(id);
    if (!intents.length) return;
    const release = lockPublisher(directory);
    try {
      for (const intent of intents) {
        if (canStart?.() !== false || store.hostCheckJob()) break;
        let evidence;
        try {
          evidence = await this.#observeIntent(intent);
        } catch {
          // Keep the intent pending. Display a fixed reason without exposing
          // subprocess diagnostics or repository configuration.
          evidence = "公開先の状態を読み取れません";
        }
        if (typeof evidence === "string") {
          this.#updateWaits.set(intent.id, evidence);
        } else {
          try {
            store.workflowWrite((_db, audit) =>
              audit.append(
                "workplace.publish-reconciled",
                "task",
                intent.taskId,
                {
                  intent: intent.id,
                  operationId: intent.data.operationId,
                  step: intent.data.step,
                  ...evidence,
                },
              ),
            );
            this.#updateWaits.delete(intent.id);
          } catch (error) {
            this.#o.updateAuditFailed?.();
            throw error;
          }
        }
      }
    } finally {
      release();
    }
  }

  async #cycle() {
    const { store, directory, canStart } = this.#o;
    if (store.hostCheckJob()) return;
    if (canStart?.() === false) return this.#reconcileForUpdate();
    store.auditInvalidV2TaskStages();
    store.recoverV2GoalDiscards();
    const hasActiveStates = this.#hasActiveStates();
    if (
      !hasActiveStates &&
      (!this.#config.enabled || !this.#pendingBranchCleanup(1).length)
    )
      return;
    let release: () => void;
    try {
      release = lockPublisher(directory);
    } catch (error) {
      if (
        !hasActiveStates &&
        error instanceof PublishError &&
        error.code === "publish-busy"
      )
        return;
      throw error;
    }
    try {
      const states = this.#activeStates();
      const cycle: MergeCycle = { sent: new Set(), enforcement: new Map() };
      for (const { state, busy } of states) {
        if (canStart?.() === false) break;
        const now = (this.#o.clock ?? Date.now)();
        const previous = this.#wait.get(state.taskId);
        const wait =
          previous?.revision === state.revision ? previous : undefined;
        if (wait && now < wait.next) continue;
        try {
          await this.#process(state, busy, wait?.mismatch === true, cycle);
          this.#wait.delete(state.taskId);
        } catch (error) {
          if (
            error instanceof ChangedTask ||
            (error instanceof OrchestratorStoreError &&
              error.code === "goal-discarding")
          )
            continue;
          if (
            error instanceof PublishError &&
            waitingFailures.has(error.code)
          ) {
            const mergePending = error.code === "publish-merge-pending";
            const mergeCommandFailed = error.code.startsWith("publish-merge-");
            const unresolved = this.#firstUnresolved(state);
            const accepted = !unresolved && this.#acceptedMergeTime(state);
            const first = unresolved?.at ?? (accepted || (wait?.first ?? now));
            if (
              !mergePending &&
              !mergeCommandFailed &&
              now - first >= reconcileDeadlineMs &&
              !(error instanceof RemoteHeadMismatch)
            ) {
              this.#hold(
                state,
                state.holdReason === "withdraw-pending"
                  ? "withdraw-unconfirmed"
                  : unresolved?.step === "merge" || accepted
                    ? "merge-unconfirmed"
                    : "publish-unconfirmed",
              );
              this.#wait.delete(state.taskId);
            } else {
              const delay = Math.min((wait?.delay ?? pollMs / 2) * 2, 60_000);
              this.#wait.set(state.taskId, {
                revision: state.revision,
                first,
                next: now + delay,
                delay,
                mismatch:
                  wait?.mismatch === true ||
                  error instanceof RemoteHeadMismatch,
              });
            }
          } else if (
            error instanceof PublishError ||
            error instanceof GitIntegrationError
          ) {
            this.#hold(
              state,
              error instanceof PublishError
                ? error.code
                : "publish-export-failed",
            );
          } else {
            this.#o.onError?.(error);
            if (!this.#o.onError) throw error;
          }
        }
      }
      if (
        this.#config.enabled &&
        !store.hostCheckJob() &&
        canStart?.() !== false
      )
        await this.#cleanupWithdrawnBranches();
    } finally {
      release();
    }
  }

  #pendingBranchCleanup(limit = -1) {
    const { store, clock } = this.#o;
    return store.workflowRead((db) =>
      db
        .query<{
          id: string;
          destination: string;
          remoteHead: string;
          delay: number | null;
        }>(
          `SELECT s.task_id AS id, json_extract(c.data, '$.destination') AS destination,
                json_extract(c.data, '$.remoteHead') AS remoteHead,
                json_extract(f.data, '$.retryDelayMs') AS delay
         FROM events c INDEXED BY events_task_publish_close_results_v1
         CROSS JOIN task_stages s ON s.task_id = c.subject_id
         LEFT JOIN events f ON f.rowid = (
           SELECT rowid FROM events INDEXED BY events_task_publish_branch_outcomes_v1
           WHERE subject_id = s.task_id
             AND kind IN ('task.publish-authorized','task.publish-result','task.publish-failed')
             AND kind = 'task.publish-failed'
             AND json_extract(data, '$.step') = 'delete-branch'
           ORDER BY rowid DESC LIMIT 1
         )
         WHERE c.kind = 'task.publish-result'
           AND json_extract(c.data, '$.step') = 'close-pr'
           AND json_extract(c.data, '$.state') = 'closed'
           AND s.stage = 'withdrawn' AND s.pr_number = json_extract(c.data, '$.number')
           AND json_extract(c.data, '$.closedBy') = 'host'
           -- The closed result must confirm the same authorized operation.
           AND EXISTS (
             SELECT 1 FROM events a WHERE a.subject_id = s.task_id
               AND a.kind = 'task.publish-authorized'
               AND json_extract(a.data, '$.step') = 'close-pr'
               AND json_type(a.data, '$.wasOpen') = 'true'
               AND json_extract(a.data, '$.operationId') = json_extract(c.data, '$.operationId')
               AND a.rowid < c.rowid
           )
           AND NOT EXISTS (
             SELECT 1 FROM events INDEXED BY events_task_publish_branch_outcomes_v1
             WHERE subject_id = s.task_id
               AND kind IN ('task.publish-authorized','task.publish-result','task.publish-failed')
               AND kind = 'task.publish-result'
               AND json_extract(data, '$.step') = 'delete-branch'
           )
           AND NOT EXISTS (
             SELECT 1 FROM executions WHERE task_id = s.task_id
               AND status IN ('queued','running')
               AND (mode <> 'advisory-check' OR ${v2GoalDiscardAuthorized("s.goal_id")})
           )
           AND (f.rowid IS NULL OR
                json_extract(f.data, '$.failedAt') + json_extract(f.data, '$.retryDelayMs') <= ?)
         LIMIT ?`,
        )
        .all((clock ?? Date.now)(), limit),
    );
  }

  async #cleanupWithdrawnBranches() {
    const { store } = this.#o;
    // The publisher lock keeps the remote checks, audit and delete serialized
    // with other publishers using this directory.
    for (const {
      id,
      destination,
      remoteHead,
      delay,
    } of this.#pendingBranchCleanup()) {
      if (store.hostCheckJob() || this.#o.canStart?.() === false) return;
      try {
        const state = store.v2Task(id);
        if (state?.stage === "withdrawn")
          await this.#deleteWithdrawnBranch(
            state,
            JSON.parse(destination) as PublishDestination,
            remoteHead,
            delay,
          );
      } catch (error) {
        if (!(error instanceof ChangedTask)) this.#o.onError?.(error);
      }
    }
  }

  async #deleteWithdrawnBranch(
    state: V2Task,
    destination: PublishDestination,
    remoteHead: string,
    previousDelay: number | null,
  ) {
    const { store, provider, clock } = this.#o;
    const task = store.getTask(state.taskId)!;
    const branch = `ab/${task.ref.toLowerCase()}-${state.taskId.slice(0, 8)}`;
    const operation = this.#operation(state, destination, "delete-branch", {
      number: state.prNumber,
      head: remoteHead,
    });
    if (operation.finished()) return;
    const exhausted = {
      result: "skipped",
      code: "publish-branch-delete-retries-exhausted",
    };
    const failures = operation.failedAttempts();
    if (failures >= maxBranchDeleteFailures) {
      operation.result(exhausted);
      return;
    }
    // The close can be reconciled from a push intent alone. Deletion requires
    // a confirmed push to the same published destination and at the same head.
    if (
      !remoteHead ||
      destination.branch !== branch ||
      destination.base === branch ||
      this.#lastPush(state, destination) !== remoteHead
    ) {
      operation.result({
        result: "skipped",
        code: "publish-branch-ownership-unconfirmed",
      });
      return;
    }
    let outcome: { result: "deleted" | "absent" | "skipped"; code?: string };
    try {
      store.assertGoalScheduling(state.goalId, "withdraw");
      const { remote, base } = this.#config;
      if (
        destination.remote !== remote ||
        destination.base !== base ||
        destination.repository !== (await provider.repository(remote))
      )
        throw new PublishError("publish-destination-changed");
      const pr = await provider.readPullRequest(destination, state.prNumber!);
      if (pr.state !== "closed") {
        outcome = { result: "skipped", code: "publish-pr-not-closed" };
      } else if (typeof provider.findOpenBranchPullRequest !== "function") {
        outcome = {
          result: "skipped",
          code: "publish-branch-in-use-unchecked",
        };
      } else if (
        (await provider.findOpenBranchPullRequest(destination))?.state ===
        "open"
      ) {
        outcome = { result: "skipped", code: "publish-branch-in-use" };
      } else {
        operation.authorize();
        outcome = {
          result: await provider.deleteBranch(destination, remoteHead),
        };
      }
    } catch (error) {
      if (error instanceof ChangedTask) return;
      const code =
        error instanceof PublishError || error instanceof OrchestratorStoreError
          ? error.code
          : "publish-branch-delete-failed";
      if (code === "integration-uncertain") return;
      if (
        code === "publish-remote-head-changed" ||
        code === "publish-branch-delete-rejected" ||
        code === "publish-destination-changed"
      ) {
        outcome = { result: "skipped", code };
      } else {
        operation.failed({
          code,
          failedAt: (clock ?? Date.now)(),
          retryDelayMs: Math.min((previousDelay ?? pollMs / 2) * 2, 60_000),
        });
        // Keep the failure count durable even if writing the terminal result fails.
        if (failures + 1 >= maxBranchDeleteFailures)
          operation.result(exhausted);
        return;
      }
    }
    operation.result(outcome);
  }

  #write<T>(
    state: V2Task,
    write: (audit: WorkflowAudit, db: Connection) => T,
  ): T {
    const { store } = this.#o;
    const rejected = Symbol();
    const result = store.workflowWrite((db, audit) => {
      const current = v2Task(db, state.taskId);
      if (current?.revision !== state.revision) throw new ChangedTask();
      if (!validateStoredV2TaskStage(db, audit, current)) return rejected;
      if (
        store.hostCheckJob() ||
        (state.stage !== "withdrawn" &&
          state.holdReason !== "withdraw-pending" &&
          !store.v2GoalDiscardRequested(state.goalId) &&
          goalNoteBoundaryHold(db, state.goalId))
      )
        throw new ChangedTask();
      return write(audit, db);
    });
    if (result === rejected) throw new ChangedTask();
    return result;
  }

  #transition(
    state: V2Task,
    change: V2TaskChange | ((audit: WorkflowAudit) => V2TaskChange),
    before?: (audit: WorkflowAudit) => void,
  ) {
    const { store } = this.#o;
    const changed = store.workflowWrite((db, audit) => {
      const current = v2Task(db, state.taskId);
      if (
        current?.revision !== state.revision ||
        !validateStoredV2TaskStage(db, audit, current)
      )
        return null;
      if (store.hostCheckJob()) return null;
      before?.(audit);
      const resolved = typeof change === "function" ? change(audit) : change;
      return transitionV2Task(
        db,
        audit,
        state.taskId,
        state.revision,
        resolved,
      );
    });
    if (changed) this.#o.wakeConductor?.();
    return changed;
  }

  #hold(state: V2Task, reason: string) {
    if (state.holdReason === "merged-unbound" || state.holdReason === reason)
      return;
    this.#transition(state, { stage: state.stage, reason, holdReason: reason });
  }

  #headMismatch(state: V2Task, repeated: boolean) {
    if (!repeated) throw new RemoteHeadMismatch();
    this.#hold(state, "remote-head-mismatch");
  }

  #firstUnresolved(state: V2Task) {
    const merge = this.#mergeIntents(state).find(
      (intent) => !intent.acceptedAt,
    );
    if (merge) return { at: Date.parse(merge.at), step: "merge" as const };
    const row = this.#o.store.workflowRead((db) =>
      db
        .query<{ at: string; step: Operation }>(
          `SELECT a.at, json_extract(a.data, '$.step') AS step FROM events a
         WHERE a.subject_id = ? AND a.kind = 'task.publish-authorized'
           AND json_extract(a.data, '$.revision') = ?
           AND json_extract(a.data, '$.step') IN ('push', 'create-pr', 'update-pr', 'close-pr')
           AND NOT EXISTS (SELECT 1 FROM events r WHERE r.subject_id = a.subject_id
             AND r.kind = 'task.publish-result' AND r.rowid > a.rowid
             AND json_extract(r.data, '$.operationId') = json_extract(a.data, '$.operationId'))
         ORDER BY a.rowid LIMIT 1`,
        )
        .get(state.taskId, state.revision),
    );
    return row ? { at: Date.parse(row.at), step: row.step } : undefined;
  }

  #mergeIntents(state: V2Task, number = state.prNumber) {
    return this.#o.store.workflowRead((db) =>
      v2UnresolvedMergeIntents(db, state.taskId).filter(
        (intent) => intent.number === number,
      ),
    );
  }

  #lastHumanResume(state: V2Task) {
    const resumed = this.#o.store.workflowRead(
      (db) =>
        db
          .query<{ at: string }>(
            `SELECT at FROM events WHERE subject_id = ? AND kind = 'task.operator-action'
       AND json_extract(data, '$.action') = 'resume'
       AND json_extract(data, '$.answerer.kind') = 'human'
       AND json_extract(data, '$.origin') IN ('cli', 'operator-ui')
       ORDER BY rowid DESC LIMIT 1`,
          )
          .get(state.taskId)?.at,
    );
    return resumed ? Date.parse(resumed) : 0;
  }

  /**
   * A merge intent without a result has an unknown outcome: the request may
   * have reached GitHub. A terminal PR observation settles it elsewhere. An
   * open PR settles it as not merged when the read shows the intent's head on
   * the intent's base, shows a different head (a merge guarded by the
   * expected head cannot leave the PR open on another head), or still shows
   * the intent's head at least the reconcile deadline after the intent, which
   * is far beyond GitHub's read lag. Until then the Task neither rebases nor
   * sends again, and the intent keeps fencing its base for siblings. A resume
   * never settles an intent by itself.
   */
  async #settleUnknownMerges(
    state: V2Task,
    destination: PublishDestination,
    pr: PublishPullRequest,
    canAct: boolean,
  ) {
    const unknown = this.#mergeIntents(state, pr.number).filter(
      (intent) => !intent.acceptedAt,
    );
    if (!unknown.length) return false;
    const { provider, store, clock } = this.#o;
    const main = await provider.remoteHead({
      ...destination,
      branch: destination.base,
    });
    if (!main) throw new PublishError("publish-poll-failed");
    const now = (clock ?? Date.now)();
    const settlement = (intent: (typeof unknown)[number]) =>
      pr.head !== intent.head
        ? "not-merged-head-changed"
        : main === intent.base
          ? "not-merged"
          : // Without merge queue visibility, an open PR may still be queued.
            !pr.remoteMergeQueueUnknown &&
              now - Date.parse(intent.at) >= reconcileDeadlineMs
            ? "not-merged-after-deadline"
            : null;
    const settled = unknown.flatMap((intent) => {
      const reason = settlement(intent);
      return reason ? [{ intent, reason }] : [];
    });
    if (settled.length)
      store.workflowWrite((_db, audit) => {
        for (const { intent, reason } of settled)
          recordV2MergeResult(audit, state.taskId, intent, {
            state: "open",
            accepted: false,
            reason,
            remoteHead: pr.head,
            main,
            readAt: new Date(now).toISOString(),
          });
      });
    if (settled.length === unknown.length) return false;
    if (!canAct) return true;
    const since = Math.max(
      ...unknown
        .filter((intent) => !settled.some((entry) => entry.intent === intent))
        .map((intent) => Date.parse(intent.at)),
      this.#lastHumanResume(state),
    );
    if (now - since >= reconcileDeadlineMs) {
      this.#hold(state, "merge-unconfirmed");
      return true;
    }
    throw new PublishError("publish-merge-outcome-unknown");
  }

  #acceptedMergeTime(state: V2Task) {
    const accepted = this.#mergeIntents(state).find(
      (intent) => intent.acceptedAt,
    );
    if (!accepted?.acceptedAt) return undefined;
    return Math.max(
      Date.parse(accepted.acceptedAt),
      this.#lastHumanResume(state),
    );
  }

  #recordSkippedMerge(state: V2Task, reason: string) {
    if (state.stage !== "merge-queue" || state.holdReason) return;
    const { store } = this.#o;
    const versions = store.v2MergeVersions(state);
    if (store.workflowRead((db) => v2MergeAuthorization(db, state, versions)))
      this.#write(state, (audit, db) =>
        recordV2FailedMergePrecheck(db, audit, state, reason),
      );
  }

  #operation(
    state: V2Task,
    destination: PublishDestination,
    step: Operation,
    detail: object = {},
  ) {
    const data = {
      step,
      destination,
      head: state.candidateCommit,
      base: state.baseMainCommit,
      ...detail,
    };
    const operationId = createHash("sha256")
      .update(JSON.stringify([state.taskId, data]))
      .digest("hex");
    const attempts = (authorizationId: string) =>
      this.#o.store.workflowRead(
        (db) =>
          db
            .query<{ count: number }>(
              `SELECT count(*) AS count FROM events WHERE subject_id = ?
           AND kind = 'task.publish-authorized' AND json_extract(data, '$.operationId') = ?
           AND json_type(data, '$.localOnly') IS NOT 'true'
           AND (instr(?3, ':') = 0 OR json_extract(data, '$.authorizationId') = ?3)
           AND rowid > coalesce((SELECT max(rowid) FROM events WHERE subject_id = ?1 AND
             (id = ?3 OR (kind = 'task.operator-action' AND json_extract(data, '$.action') = 'resume'
               AND json_extract(data, '$.origin') IN ('cli', 'operator-ui')))), 0)`,
            )
            .get(state.taskId, operationId, authorizationId)!.count,
      );
    const known = (kind: string, currentAttempt = false) =>
      this.#o.store.workflowRead(
        (db) =>
          !!db
            .query(
              `SELECT 1 FROM events WHERE subject_id = ? AND kind = ?
         AND json_extract(data, '$.operationId') = ?
         AND (? = 0 OR (json_extract(data, '$.journalAttempt') = ?
           AND json_extract(data, '$.checkVersion') IS ?)) LIMIT 1`,
            )
            .get(
              state.taskId,
              kind,
              operationId,
              Number(currentAttempt),
              state.journalAttempt,
              state.checkDigest,
            ),
      );
    const authorize = (audit: WorkflowAudit, evidence: object = {}) =>
      audit.append("task.publish-authorized", "task", state.taskId, {
        operationId,
        ...data,
        ...evidence,
        revision: state.revision,
        journalAttempt: state.journalAttempt,
        checkVersion: state.checkDigest,
      });
    const outcome = (
      kind: "task.publish-result" | "task.publish-failed",
      evidence: object,
      audit?: WorkflowAudit,
    ) => {
      const append = (target: WorkflowAudit) =>
        target.append(kind, "task", state.taskId, {
          operationId,
          ...data,
          ...evidence,
        });
      if (audit) append(audit);
      // Cleanup outcomes only record what happened to an immutable Task.
      // A host check starting after authorization must not block that record.
      else if (step === "delete-branch")
        this.#o.store.workflowWrite((_db, audit) => append(audit));
      else this.#write(state, append);
    };
    return {
      attempts,
      failedAttempts: () =>
        this.#o.store.workflowRead(
          (db) =>
            db
              .query<{ count: number }>(
                `SELECT count(*) AS count FROM events WHERE subject_id = ?
             AND kind = 'task.publish-failed' AND json_extract(data, '$.operationId') = ?`,
              )
              .get(state.taskId, operationId)!.count,
        ),
      intended: () => known("task.publish-authorized"),
      intendedForAttempt: () => known("task.publish-authorized", true),
      finished: () => known("task.publish-result"),
      authorize: (evidence?: { wasOpen: true; reason?: "goal-discard" }) =>
        this.#write(state, (audit, db) => {
          if (this.#o.canStart?.() === false) throw new ChangedTask();
          const { store } = this.#o;
          if (step === "delete-branch") {
            if (
              db
                .query(
                  `SELECT 1 FROM executions WHERE task_id = ?
                AND status IN ('queued','running')
                AND (mode <> 'advisory-check' OR ${v2GoalDiscardAuthorized("?2")}) LIMIT 1`,
                )
                .get(state.taskId, state.goalId)
            )
              throw new ChangedTask();
            store.assertGoalScheduling(state.goalId, "withdraw");
          }
          if (
            state.stage === "ai-review" &&
            (step === "export" ||
              step === "push" ||
              step === "update-pr" ||
              step === "create-pr") &&
            (!store.v2CarriedReviewPending(db, state) ||
              !store.v2CarryApproval(db, state, store.v2MergeVersions(state)))
          )
            throw new ChangedTask();
          authorize(audit, evidence);
        }),
      recordObservation: authorize,
      result: (evidence: object, audit?: WorkflowAudit) =>
        outcome("task.publish-result", evidence, audit),
      failed: (evidence: object) => outcome("task.publish-failed", evidence),
    };
  }

  #lastPush(state: V2Task, destination?: PublishDestination) {
    const last = this.#o.store.workflowRead((db) =>
      db
        .query<{ head: string; destination: string | null }>(
          `SELECT json_extract(data, '$.head') AS head,
                    json_extract(data, '$.destination') AS destination FROM events
       WHERE subject_id = ? AND kind = 'task.publish-result' AND json_extract(data, '$.step') = 'push'
       ORDER BY rowid DESC LIMIT 1`,
        )
        .get(state.taskId),
    );
    if (!last) return null;
    if (destination) {
      if (!last.destination) return null;
      let pushed: PublishDestination | null;
      try {
        pushed = JSON.parse(last.destination) as PublishDestination | null;
      } catch {
        return null;
      }
      if (
        !pushed ||
        pushed.remote !== destination.remote ||
        pushed.repository !== destination.repository ||
        pushed.base !== destination.base ||
        pushed.branch !== destination.branch
      )
        return null;
    }
    return last.head;
  }

  #wasPushed(state: V2Task, head: string) {
    return this.#o.store.workflowRead(
      (db) =>
        !!db
          .query(
            `SELECT 1 FROM events WHERE subject_id = ? AND kind = 'task.publish-result'
       AND json_extract(data, '$.step') = 'push' AND json_extract(data, '$.head') = ?`,
          )
          .get(state.taskId, head),
    );
  }

  #boundDestination(state: V2Task) {
    const result = this.#o.store.workflowRead((db) =>
      db
        .query<{ value: string }>(
          `SELECT json_extract(data, '$.destination') AS value FROM events
       WHERE subject_id = ? AND kind = 'task.publish-authorized'
         AND json_type(data, '$.localOnly') IS NOT 'true'
       ORDER BY rowid LIMIT 1`,
        )
        .get(state.taskId),
    );
    return result ? (JSON.parse(result.value) as PublishDestination) : null;
  }

  #restartInvalidChecks(state: V2Task) {
    try {
      this.#o.store.v2PinnedCheckConfiguration(state);
      return false;
    } catch (error) {
      if (error instanceof CandidateCheckDeclarationError)
        this.#transition(state, restartV2CheckChange(state));
      else if (error instanceof BaseCheckConfigurationError)
        this.#hold(state, "check-config-invalid");
      else throw error;
      return true;
    }
  }

  async #process(
    current: V2Task,
    busy: boolean,
    repeatedMismatch: boolean,
    cycle: MergeCycle,
  ) {
    const { provider, store } = this.#o;
    // Keep the old execution fenced while the correction is pending, and
    // preserve a boundary hold until the operator acts.
    if (
      current.holdReason === "merged-unbound" ||
      current.holdReason === "planner-overturn-pending" ||
      (current.holdReason &&
        store.workflowRead((db) => v2PlannerOverturnBoundaryHeld(db, current)))
    )
      return;
    let state = current;
    const task = store.getTask(state.taskId)!;
    const discarding = store.v2GoalDiscardRequested(state.goalId);
    const settlingMerge = discarding && this.#mergeIntents(state).length > 0;
    const withdrawing =
      state.holdReason === "withdraw-pending" && !settlingMerge;
    if (discarding && (busy || (!withdrawing && !settlingMerge))) return;
    if (!busy && state.holdReason === "pr-content-changed") {
      this.#transition(state, {
        stage: state.stage,
        holdReason: null,
        reason: "pr-content-recheck",
      });
      return;
    }
    const alreadyApplied =
      withdrawing && !discarding
        ? store.workflowRead((db) => v2AlreadyApplied(db, state.taskId))
        : null;
    const carryPending = store.workflowRead((db) =>
      store.v2CarriedReviewPending(db, state),
    );
    const publishing =
      !discarding &&
      !state.holdReason &&
      (state.stage === "human-review" ||
        state.stage === "merge-queue" ||
        carryPending);
    const canAct = !busy && (withdrawing || publishing);
    if (!state.prNumber && !canAct) return;

    const bound = this.#boundDestination(state);
    if (withdrawing && !alreadyApplied && !bound && !state.prNumber) {
      store.assertGoalScheduling(state.goalId, "withdraw");
      this.#transition(state, {
        stage: "withdrawn",
        holdReason: null,
        reason: discarding ? "goal-discard" : "operator-withdraw",
      });
      return;
    }
    if (!this.#config.enabled) throw new PublishError("publish-disabled");
    const unpublished = publishing && !state.prNumber && !bound;
    if (canAct && unpublished) {
      store.assertGoalScheduling(state.goalId);
      if (this.#restartInvalidChecks(state)) return;
    }
    const { remote, base } = this.#config;
    const branch = `ab/${task.ref.toLowerCase()}-${state.taskId.slice(0, 8)}`;
    const repository = await provider.repository(remote);
    const destination = { remote, repository, base, branch };
    if (
      base === branch ||
      (bound &&
        (bound.remote !== remote ||
          bound.repository !== repository ||
          bound.base !== base ||
          bound.branch !== branch))
    )
      throw new PublishError("publish-destination-changed");

    if (withdrawing && canAct) {
      store.assertGoalScheduling(state.goalId, "withdraw");
      await this.#withdraw(
        task,
        state,
        destination,
        repeatedMismatch,
        alreadyApplied,
      );
      return;
    }
    const found =
      state.prNumber !== null
        ? { number: state.prNumber }
        : state.candidateCommit &&
          (await provider.findPullRequest(
            destination,
            state.candidateCommit,
            0,
            taskLookup,
          ));
    let pr = found
      ? await provider.readPullRequest(destination, found.number, detailOptions)
      : null;
    const observed = pr;
    if (
      observed?.state === "closed" &&
      observed.number === state.prNumber &&
      !discarding &&
      store.workflowRead(
        (db) =>
          plannerOverturnsSincePublish(
            db,
            state.taskId,
            observed.number,
            observed.head,
            { requireMatchingHead: true },
          ).length > 0,
      )
    ) {
      if (!canAct) return;
      // Keep polling the old PR until the replacement is bound. A crash after
      // opening the replacement is reconciled as a create on the next cycle.
      state = { ...state, prNumber: null };
      const replacement = await provider.findPullRequest(
        destination,
        state.candidateCommit ?? undefined,
        0,
        taskLookup,
      );
      pr = replacement
        ? await provider.readPullRequest(
            destination,
            replacement.number,
            detailOptions,
          )
        : null;
      if (pr?.number === observed.number) {
        if (pr.state === "closed") pr = null;
        else state = current;
      }
    }
    if (pr && pr.state !== "open") {
      await this.#observeTerminal(task, state, destination, pr);
      return;
    }
    if (pr?.baseChanged) {
      this.#recordSkippedMerge(state, "pr-retargeted");
      throw new PublishError("pr-retargeted");
    }
    if (pr?.remoteMergeQueue) {
      if (settlingMerge) return;
      this.#recordSkippedMerge(state, "remote-merge-queue");
      this.#hold(state, "remote-merge-queue");
      return;
    }
    if (pr?.autoMerge && pr.autoMerge !== "off") {
      this.#recordSkippedMerge(state, "auto-merge-enabled");
      this.#hold(state, "auto-merge-enabled");
      return;
    }
    if (
      pr &&
      (await this.#settleUnknownMerges(
        state,
        destination,
        pr,
        canAct || settlingMerge,
      ))
    )
      return;
    const acceptedAt =
      canAct || settlingMerge ? this.#acceptedMergeTime(state) : undefined;
    if (acceptedAt !== undefined) {
      if ((this.#o.clock ?? Date.now)() - acceptedAt >= reconcileDeadlineMs)
        this.#hold(state, "merge-unconfirmed");
      else throw new PublishError("publish-merge-failed");
      return;
    }
    if (settlingMerge) {
      if (pr) {
        store.recoverV2GoalDiscards();
        this.wake();
      }
      return;
    }
    if (
      canAct &&
      (state.stage === "merge-queue" || state.stage === "human-review") &&
      store.workflowRead(
        (db) =>
          v2UnverifiedHumanApprovalCarry(db, state.taskId) ||
          (state.stage === "merge-queue" &&
            pr?.state === "open" &&
            store.v2RuleRevisionChanged(db, state)),
      )
    ) {
      if (store.restartV2MergeApproval(state)) this.#o.wakeConductor?.();
      return;
    }
    if (canAct && carryPending) {
      const versions = store.v2MergeVersions(state);
      if (versions.inputsUnavailable) return;
      if (
        !store.workflowRead((db) => store.v2CarryApproval(db, state, versions))
      ) {
        this.#transition(state, {
          stage: "ai-review",
          reason: "carry-review-unavailable",
        });
        return;
      }
    }
    const remoteHead = await provider.remoteHead(destination);
    if (pr && remoteHead !== pr.head) {
      this.#recordSkippedMerge(state, "remote-head-mismatch");
      this.#headMismatch(state, repeatedMismatch);
      return;
    }
    if (remoteHead && !this.#wasPushed(state, remoteHead)) {
      const push = this.#operation(state, destination, "push");
      if (remoteHead !== state.candidateCommit || !push.intended()) {
        this.#recordSkippedMerge(state, "foreign-head");
        this.#hold(state, "foreign-head");
        return;
      }
      if (canAct && !push.finished()) push.result({ remoteHead });
    }
    if (!canAct) return;
    store.assertGoalScheduling(state.goalId);
    if (
      !unpublished &&
      state.stage !== "merge-queue" &&
      this.#restartInvalidChecks(state)
    )
      return;
    if (
      !state.branch ||
      state.branch !== taskBranch(state.taskId) ||
      !state.baseMainCommit ||
      !state.candidateCommit ||
      !state.candidateDigest
    )
      throw new PublishError("publish-stale-head");
    const candidate = {
      ...state,
      branch: state.branch,
      baseMainCommit: state.baseMainCommit,
      candidateCommit: state.candidateCommit,
      candidateDigest: state.candidateDigest,
    };
    const main = await provider.remoteHead({ ...destination, branch: base });
    if (!main) throw new PublishError("publish-poll-failed");
    const currentBase = main === state.baseMainCommit;
    if (currentBase && candidate.candidateDigest === emptyDiffDigest) {
      await this.#rebase(candidate, destination, main);
      return;
    }
    if (state.stage === "merge-queue") {
      if (!pr || pr.head !== state.candidateCommit) {
        this.#recordSkippedMerge(state, "publish-not-ready");
        throw new PublishError("publish-not-ready");
      }
      await this.#mergeQueue(task, candidate, destination, pr, main, cycle);
      return;
    }
    if (currentBase && pr?.head === candidate.candidateCommit) {
      const published = this.#published(candidate);
      const reviewedEdit = this.#hasReviewedPrEdit(candidate, pr);
      if (published || reviewedEdit) {
        const expected = await this.#prText(task, candidate);
        const match = this.#prContentMatch(candidate, pr, expected.digest);
        if (
          reviewedEdit &&
          (match.kind === "expected" || match.kind === "host-published")
        ) {
          this.#reassessRestoredPr(candidate, pr, expected.digest);
          return;
        }
        if (
          published &&
          (match.kind === "expected" || match.kind === "reviewed")
        ) {
          await this.#evaluateReviewTier(task, candidate, destination);
          return;
        }
      }
    }
    if (
      await this.#reconcilePublish(
        task,
        candidate,
        destination,
        pr,
        remoteHead,
        currentBase,
      )
    )
      return;
    if (!currentBase) {
      await this.#rebase(candidate, destination, main);
      return;
    }
    await this.#publish(
      task,
      candidate,
      destination,
      pr,
      remoteHead,
      repeatedMismatch,
    );
  }

  #sameTierInputs(
    a: ReturnType<OrchestratorStore["v2MergeVersions"]>,
    b: ReturnType<OrchestratorStore["v2MergeVersions"]>,
  ) {
    return (
      a.inputsUnavailable === b.inputsUnavailable &&
      a.humanPathPolicyUnavailable === b.humanPathPolicyUnavailable &&
      a.pinnedChecks?.configVersion === b.pinnedChecks?.configVersion &&
      a.reviewRulesVersion === b.reviewRulesVersion &&
      a.goalAutoMerge.revision === b.goalAutoMerge.revision &&
      a.checkVersion === b.checkVersion &&
      a.verificationVersion === b.verificationVersion
    );
  }

  #tierEvidence(
    db: Connection,
    state: Candidate,
    evaluation: {
      versions: ReturnType<OrchestratorStore["v2MergeVersions"]>;
      tier: ReviewTier;
    },
  ) {
    const { versions, tier } = evaluation;
    return {
      ...v2MergeTuple(state, versions.reviewRulesVersion),
      ...tier,
      goalAutoMergeRevision: versions.goalAutoMerge.revision,
      checksCurrent: v2ChecksCurrent(db, state, versions),
      checkConfigVersion: versions.pinnedChecks?.configVersion ?? null,
    };
  }

  async #reviewTier(state: Candidate) {
    const { store, git } = this.#o;
    const versions = store.v2MergeVersions(state);
    const { pending, source, humanRebase, carryRejected, reviewRun, saved } =
      store.workflowRead((db) => {
        const pending = store.v2CarriedReviewPending(db, state);
        return {
          pending,
          source: pending ? store.v2CarryApproval(db, state, versions) : null,
          humanRebase: v2RebaseRequiresHumanReview(db, state),
          carryRejected: v2CarrySourceRequiresHumanReview(db, state),
          reviewRun: store.v2ReviewRun(db, state),
          saved: v2ReviewTierEvidence(db, state, versions),
        };
      });
    const run = pending ? source?.data.aiReviewRunId : reviewRun;
    const previous = saved?.review;
    const malformedReasons = saved?.malformed ?? false;
    const malformedReasonsMarked = saved?.marked ?? false;
    const previousReasons = previous?.reasons ?? [];
    const reasonsInvalid =
      malformedReasons || previousReasons.includes(reviewTierReasonsInvalid);
    if (
      malformedReasons &&
      !this.#reportedMalformedReviewReasons.has(state.taskId)
    ) {
      this.#reportedMalformedReviewReasons.add(state.taskId);
      this.#o.onError?.(new InvalidReviewTierReasons(state.taskId));
    }
    if (
      previous?.tier === "human" &&
      !previousReasons.includes("diff-unavailable") &&
      !pending &&
      !malformedReasons
    )
      return {
        versions,
        pending,
        source,
        humanRebase,
        carryRejected,
        run,
        repository: undefined,
        tier: previous,
        malformedReasons,
        malformedReasonsMarked,
        reasonsInvalid,
        previous,
      };
    const repository = await git.repository(state).catch(() => undefined);
    const tier = await store.evaluateV2ReviewTier(
      state,
      repository,
      versions,
      run,
    );
    try {
      await screen(this.#scan, ...tier.paths, ...tier.outsidePredictedPaths);
    } catch {
      tier.paths = [];
      tier.outsidePredictedPaths = [];
    }
    const reasons: ReviewTierReason[] = reasonsInvalid
      ? [...tier.reasons, reviewTierReasonsInvalid]
      : tier.reasons;
    return {
      versions,
      pending,
      source,
      humanRebase,
      carryRejected,
      run,
      repository,
      tier: reasonsInvalid
        ? { ...tier, tier: "human" as const, reasons }
        : tier,
      malformedReasons,
      malformedReasonsMarked,
      reasonsInvalid,
      previous,
    };
  }

  async #evaluateReviewTier(
    task: Task,
    state: Candidate,
    destination: PublishDestination,
  ) {
    const { store, provider } = this.#o;
    const evaluation = await this.#reviewTier(state);
    const {
      versions,
      pending,
      source,
      humanRebase,
      carryRejected,
      run,
      repository,
      previous,
    } = evaluation;
    const tier =
      humanRebase || carryRejected
        ? this.#forceHumanReviewTier(evaluation.tier, carryRejected)
        : evaluation.tier;
    if (tier === previous) return;
    // Merge-queue identity includes whitespace, raw paths, and modes.
    const patchId =
      tier.tier === "ai" && repository
        ? await mergeQueuePatchId(
            repository,
            state.baseMainCommit,
            state.candidateCommit,
          ).catch(() => null)
        : null;
    if (pending && patchId && patchId === source?.data.patchId) {
      const freshMain = await provider.remoteHead({
        ...destination,
        branch: destination.base,
      });
      if (!freshMain) throw new PublishError("publish-poll-failed");
      if (freshMain !== state.baseMainCommit) {
        await this.#rebase(state, destination, freshMain);
        return;
      }
    }
    const changed = this.#write(state, (audit, db) => {
      const current = store.v2MergeVersions(state);
      if (
        store.getGoal(state.goalId)?.status !== "active" ||
        !v2PublishReady(db, state) ||
        !this.#sameTierInputs(versions, current)
      )
        return null;
      const currentSource = pending
        ? store.v2CarryApproval(db, state, current)
        : null;
      const tuple = v2MergeTuple(state, versions.reviewRulesVersion);
      const evidence = this.#tierEvidence(db, state, { ...evaluation, tier });
      if (evaluation.malformedReasons)
        this.#recordMalformedReviewTier(
          db,
          audit,
          state.taskId,
          evidence,
          evaluation.malformedReasonsMarked,
        );
      if (
        pending &&
        (tier.tier !== "ai" ||
          !source ||
          currentSource?.id !== source.id ||
          patchId !== source.data.patchId)
      )
        return transitionV2Task(db, audit, state.taskId, state.revision, {
          stage: "ai-review",
          reason: "carry-review-unavailable",
        });
      if (tier.tier === "ai" && (!run || !v2ChecksCurrent(db, state, current)))
        return null;
      if (evaluation.malformedReasons)
        return transitionV2Task(db, audit, state.taskId, state.revision, {
          stage: "human-review",
          reason: reviewTierReasonsInvalid,
        });
      if (!previous || contentDigest(tier) !== contentDigest(previous))
        audit.append("task.review-tier", "task", state.taskId, evidence);
      if (tier.tier !== "ai" || !run) return null;
      if (currentSource) {
        audit.append("task.approval-carried", "task", state.taskId, {
          fromApprovalId: currentSource.id,
          patchId: state.patchId,
          fromBase: currentSource.data.base,
          toBase: state.baseMainCommit,
          fromHead: currentSource.data.head,
          toHead: state.candidateCommit,
        });
      }
      audit.append("task.rule-approval", "task", state.taskId, {
        ...tuple,
        answerer: { kind: "rule", rule: "ai-tier" },
        goalAutoMergeRevision: versions.goalAutoMerge.revision,
        tierEvidenceDigest: contentDigest(evidence),
        aiReviewRunId: run,
        patchId,
        sampleRate: current.tierRule.sampleRate,
        ...(currentSource && { carriedFrom: currentSource.id }),
      });
      const decision = decide(
        state,
        { type: "rule-approve" },
        task.content.budgets,
      );
      return transitionV2Task(db, audit, state.taskId, state.revision, {
        stage: decision.stage,
        reason: decision.reason,
      });
    });
    if (changed) this.#o.wakeConductor?.();
  }

  #recordMalformedReviewTier(
    db: Connection,
    audit: WorkflowAudit,
    taskId: string,
    evidence: Record<string, unknown>,
    preserveMarker = false,
  ) {
    const malformedAuditExists = db
      .query(
        "SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ? AND kind = 'task.review-tier' AND json_type(data, '$.malformedReasons') = 'true' LIMIT 1",
      )
      .get(taskId);
    audit.append(
      "task.review-tier",
      "task",
      taskId,
      malformedAuditExists && !preserveMarker
        ? evidence
        : { ...evidence, malformedReasons: true },
    );
  }

  #published(state: Candidate) {
    return this.#o.store.workflowRead((db) => v2PublishReady(db, state));
  }

  #forceHumanReviewTier(tier: ReviewTier, carryRejected: boolean): ReviewTier {
    const reason: ReviewTier["reasons"][number] = carryRejected
      ? carrySourceUnverified
      : "human-approval-not-carried";
    const savedReasons = tier.reasons;
    const reasons = carryRejected
      ? savedReasons.filter((reason) => reason !== "human-approval-not-carried")
      : savedReasons;
    const recorded = reasons.includes(reason);
    if (
      recorded &&
      tier.tier === "human" &&
      reasons.length === savedReasons.length
    )
      return tier;
    return {
      ...tier,
      tier: "human",
      reasons: recorded ? reasons : [...reasons, reason],
    };
  }

  #carryHumanApproval(
    db: Connection,
    audit: WorkflowAudit,
    state: Candidate,
    evaluation: {
      versions: ReturnType<OrchestratorStore["v2MergeVersions"]>;
      tier: Pick<ReviewTier, "reasons">;
      run: string | undefined;
    },
    patchId: string,
  ) {
    const { versions, tier, run } = evaluation;
    const source = v2RebaseApprovalSource(db, state);
    if (
      source?.kind !== "human" ||
      source.data.patchId !== patchId ||
      source.data.checkVersion !== state.checkDigest ||
      source.data.reviewRulesVersion !== versions.reviewRulesVersion ||
      !v2ChecksCurrent(db, state, versions) ||
      !run ||
      tier.reasons.includes("diff-unavailable")
    )
      return false;
    const approvedReasons = source.data.humanReasons;
    if (
      tier.reasons.some(
        (reason) =>
          reason !== "goal-auto-merge-off" &&
          reason !== "project-human-only" &&
          !approvedReasons.some((approved) => approved === reason),
      )
    )
      return false;

    const tuple = v2MergeTuple(state, versions.reviewRulesVersion);
    const authorization = v2HumanMergeAuthorization(db, state.taskId, source);
    audit.append("task.approval-carried", "task", state.taskId, {
      fromApprovalId: source.id,
      kind: "human",
      patchId,
      fromBase: source.data.base,
      toBase: tuple.base,
      fromHead: source.data.head,
      toHead: tuple.head,
    });
    const approvalId = audit.append(
      "task.operator-action",
      "task",
      state.taskId,
      {
        ...tuple,
        action: "approve",
        answerer: {
          ...storedObject(source.data.answerer),
          kind: "human",
          carried: true,
        },
        origin: source.data.origin,
        revision: state.revision,
        patchId,
        aiReviewRunId: run,
        humanReasons: approvedReasons,
        carriedFrom: source.id,
      },
    );
    if (authorization) {
      audit.append("task.merge-authorized", "task", state.taskId, {
        answerer: { kind: "human" },
        origin: authorization.origin,
        method: authorization.method,
        reviewDigest: authorization.reviewDigest,
        tuple,
        approvalId,
        carriedFrom: authorization.id,
      });
    }
    return true;
  }

  async #recordPr(
    state: Candidate,
    pr: PublishPullRequest,
    ready: boolean,
    destination: PublishDestination,
    record?: (audit: WorkflowAudit) => void,
  ) {
    const { store } = this.#o;
    const candidate = { ...state, prNumber: pr.number };
    const evaluation = ready ? await this.#reviewTier(candidate) : null;
    const patchId =
      state.stage === "human-review" && evaluation?.repository
        ? await mergeQueuePatchId(
            evaluation.repository,
            state.baseMainCommit,
            state.candidateCommit,
          ).catch(() => null)
        : null;
    if (evaluation?.humanRebase) {
      const main = await this.#o.provider.remoteHead({
        ...destination,
        branch: destination.base,
      });
      if (!main) throw new PublishError("publish-poll-failed");
      if (main !== state.baseMainCommit) return;
    }
    this.#transition(state, (audit) =>
      store.workflowRead((db) => {
        let carried = false;
        if (evaluation) {
          const current = store.v2MergeVersions(candidate);
          if (!this.#sameTierInputs(evaluation.versions, current))
            throw new ChangedTask();
          if (
            patchId &&
            evaluation.humanRebase &&
            !evaluation.carryRejected &&
            !evaluation.reasonsInvalid &&
            store.getGoal(state.goalId)?.status === "active" &&
            !goalNoteBoundaryHold(db, state.goalId)
          ) {
            carried = this.#carryHumanApproval(
              db,
              audit,
              candidate,
              evaluation,
              patchId,
            );
          }
          if (!carried && (evaluation.humanRebase || evaluation.carryRejected))
            evaluation.tier = this.#forceHumanReviewTier(
              evaluation.tier,
              evaluation.carryRejected,
            );
          if (evaluation.malformedReasons) {
            this.#recordMalformedReviewTier(
              db,
              audit,
              state.taskId,
              this.#tierEvidence(db, candidate, evaluation),
              evaluation.malformedReasonsMarked,
            );
          } else if (
            evaluation.tier.tier !== "ai" ||
            v2ChecksCurrent(db, candidate, current)
          ) {
            const previous = v2ReviewTierEvidence(
              db,
              candidate,
              current,
            )?.review;
            if (
              !previous ||
              (!carried &&
                (evaluation.humanRebase || evaluation.carryRejected) &&
                this.#forceHumanReviewTier(
                  previous,
                  evaluation.carryRejected,
                ) !== previous)
            )
              audit.append(
                "task.review-tier",
                "task",
                state.taskId,
                this.#tierEvidence(db, candidate, evaluation),
              );
          }
        }
        record?.(audit);
        if (ready)
          audit.append("task.publish-ready", "task", state.taskId, {
            awaitingHuman:
              state.stage === "human-review" &&
              !carried &&
              evaluation?.tier.tier !== "ai",
            number: pr.number,
            head: pr.head,
            base: state.baseMainCommit,
            journalAttempt: state.journalAttempt,
            checkVersion: state.checkDigest,
            prContentDigest: pr.contentDigest,
            ...(patchId && { patchId }),
          });
        return {
          stage: carried ? "merge-queue" : state.stage,
          reason:
            state.stage === "human-review" && evaluation?.malformedReasons
              ? reviewTierReasonsInvalid
              : carried
                ? "human-approval-carried"
                : ready
                  ? "pr-opened"
                  : "pr-reconciled",
          prNumber: pr.number,
        };
      }),
    );
  }

  async #reconcilePublish(
    task: Task,
    state: Candidate,
    destination: PublishDestination,
    pr: PublishPullRequest | null,
    remoteHead: string | null,
    currentBase: boolean,
  ) {
    const head = state.candidateCommit;
    const push = this.#operation(state, destination, "push");
    if (remoteHead === head && push.intended() && !push.finished())
      push.result({ remoteHead: head });
    if (!pr) return false;
    const creating = state.prNumber === null;
    const op = this.#operation(
      state,
      destination,
      creating ? "create-pr" : "update-pr",
      {
        ...(creating ? {} : { number: pr.number }),
        content: pr.contentDigest,
      },
    );
    if (
      creating &&
      currentBase &&
      pr.head === head &&
      remoteHead === head &&
      pr.contentDigest &&
      !op.intended()
    ) {
      const expected = await this.#prText(task, state);
      const create = this.#operation(state, destination, "create-pr", {
        content: expected.digest,
      });
      if (create.intended()) {
        await this.#reassessObservedPr(
          state,
          pr,
          expected.digest,
          undefined,
          (audit) =>
            create.result(
              { number: pr.number, state: pr.state, remoteHead },
              audit,
            ),
        );
        return true;
      }
    }
    if (pr.head !== head || !pr.contentDigest || !op.intended()) {
      if (creating) this.#hold(state, "publish-not-ready");
      return creating;
    }
    if (remoteHead !== head) {
      this.#hold(state, "publish-remote-head-changed");
      return true;
    }
    const evidence = { number: pr.number, state: pr.state, remoteHead: head };
    const ready = currentBase && op.intendedForAttempt();
    if (!creating && (!ready || this.#published(state))) {
      if (!op.finished()) op.result(evidence);
      return false;
    }
    await this.#recordPr(state, pr, ready, destination, (audit) => {
      if (!op.finished()) op.result(evidence, audit);
    });
    return true;
  }

  #approval(state: V2Task, merged?: PublishPullRequest) {
    const { store } = this.#o;
    const versions = store.v2MergeVersions(state);
    return store.workflowRead((db) => {
      const current = v2MergeApproval(db, state, versions);
      if (current || merged?.state !== "merged") return current;
      const latest = v2LatestReviewDecision(db, state.taskId);
      if (latest?.kind !== "rule") return null;
      const intents = v2UnresolvedMergeIntents(db, state.taskId);
      const intent = intents.find(
        (entry) =>
          entry.number === merged.number &&
          entry.head === merged.head &&
          entry.base === (merged.mergeBase ?? state.baseMainCommit) &&
          (entry.method === merged.mergeMethod ||
            (!merged.mergeCommit && merged.mergeMethod === undefined)) &&
          entry.approvalId === latest.id &&
          entry.goalAutoMergeRevision === latest.data.goalAutoMergeRevision,
      );
      // A switch change can void a queued approval only while the PR is open.
      // An outstanding host request still needs to match its recorded intent.
      if (!intent && (intents.length || latest.ready !== 1)) return null;
      return v2MergeApproval(db, state, versions, latest.id);
    });
  }

  #waitForMerge(
    state: V2Task,
    reason: string,
    waitingFor: "merge-fence" | "remote-checks" = "remote-checks",
  ) {
    const { store, clock, recoveryDeadlineMs } = this.#o;
    const now = (clock ?? Date.now)();
    const { wait, active } = store.workflowRead((db) => ({
      wait: v2MergeWait(db, state, false),
      active: v2MergeWait(db, state),
    }));
    const deadline = wait
      ? Date.parse(wait.deadline)
      : now + (recoveryDeadlineMs ?? DEFAULT_RECOVERY_DEADLINE_MS);
    this.#write(state, (audit, db) => {
      recordV2FailedMergePrecheck(db, audit, state, reason);
      if (active?.reason !== waitingFor && now < deadline)
        audit.append("task.merge-wait", "task", state.taskId, {
          revision: state.revision,
          reason: waitingFor,
          deadline: new Date(deadline).toISOString(),
        });
    });
    if (now >= deadline) {
      this.#hold(state, "merge-blocked");
      return;
    }
    throw new PublishError("publish-merge-pending");
  }

  #prContentMatch(
    state: Candidate,
    pr: PublishPullRequest,
    expected: string,
  ): PrContentMatch {
    const { contentDigest, head, number } = pr;
    if (!contentDigest) throw new PublishError("publish-pr-failed");
    return this.#o.store.workflowRead((db) => {
      const reviewed = reviewedObservedPrText(db, state, pr, contentDigest);
      if (contentDigest === expected) {
        return reviewed?.current
          ? { kind: "reviewed", text: reviewed }
          : { kind: "expected" };
      }
      const published = lastPublishedPrContent(db, state.taskId, number, head);
      if (contentDigest === published?.digest)
        return { kind: "host-published" };
      if (reviewed)
        return {
          kind: reviewed.current ? "reviewed" : "prior-review",
          text: reviewed,
        };
      // Before the first write on this head, GitHub can still show text
      // left behind when the host pushed the new candidate.
      if (
        !published &&
        wasPrContentOnOlderHead(db, state.taskId, pr, contentDigest)
      )
        return { kind: "host-published" };
      return { kind: "operator-edit" };
    });
  }

  async #screenObservedPr({
    title,
    body,
    contentDigest,
  }: Pick<
    PublishPullRequest,
    "title" | "body" | "contentDigest"
  >): Promise<ObservedPrText> {
    if (title === undefined || body === undefined)
      throw new PublishError("publish-pr-failed");
    await screen(
      this.#scan,
      title,
      body,
      stripVTControlCharacters(stripDefaultIgnorable(title)),
      stripVTControlCharacters(stripDefaultIgnorable(body)),
    );
    if (
      title.length > TASK_PR_BODY_LIMIT ||
      body.length > TASK_PR_BODY_LIMIT ||
      title.includes("\0") ||
      body.includes("\0") ||
      pullRequestContentDigest(title, body) !== contentDigest
    )
      throw new PublishError("publish-pr-failed");
    return { title, body, digest: contentDigest };
  }

  #hasReviewedPrEdit(state: Candidate, pr: PublishPullRequest) {
    return this.#o.store.workflowRead((db) => {
      const observed = latestObservedPrText(db, state);
      return (
        observed &&
        reviewedObservedPrText(db, state, pr, observed.digest)?.current
      );
    });
  }

  #reassessRestoredPr(
    state: Candidate,
    pr: PublishPullRequest,
    expected: string,
  ) {
    const changed = this.#write(state, (audit, db) => {
      this.#recordRestoredPr(audit, state, pr);
      return this.#recordPrReassessment(
        db,
        audit,
        state,
        pr,
        "pr-description-unreviewed",
        "prDescription",
        {
          expectedPrContentDigest: expected,
          observedPrContentDigest: pr.contentDigest,
        },
      );
    });
    if (changed) this.#o.wakeConductor?.();
  }

  #recordRestoredPr(
    audit: WorkflowAudit,
    state: Candidate,
    pr: PublishPullRequest,
  ) {
    audit.append("task.pr-content-restored", "task", state.taskId, {
      number: pr.number,
      head: pr.head,
      digest: pr.contentDigest,
    });
  }

  #recordPrReassessment(
    db: Connection,
    audit: WorkflowAudit,
    state: Candidate,
    pr: PublishPullRequest,
    reason: string,
    changed: "prContent" | "prDescription",
    evidence: Record<string, unknown>,
    observed?: ObservedPrText,
  ) {
    if (observed)
      audit.append("task.pr-content-observed", "task", state.taskId, {
        number: pr.number,
        head: pr.head,
        ...observed,
      });
    audit.append("task.merge-precheck", "task", state.taskId, {
      revision: state.revision,
      number: pr.number,
      remoteHead: pr.head,
      matched: false,
      reason,
      ...evidence,
    });
    audit.append("task.approval-invalidated", "task", state.taskId, {
      changed: [changed],
      tuple: v2MergeTuple(
        state,
        this.#o.store.v2ReviewRulesVersion(state.goalId),
      ),
    });
    return transitionV2Task(db, audit, state.taskId, state.revision, {
      stage: "ai-review",
      prNumber: pr.number,
      journalAttempt: state.journalAttempt + 1,
      reason,
    });
  }

  async #reassessObservedPr(
    state: Candidate,
    pr: PublishPullRequest,
    expected: string,
    evidence?: Record<string, unknown>,
    record?: (audit: WorkflowAudit) => void,
  ) {
    const observed = await this.#screenObservedPr(pr);
    const changed = this.#write(state, (audit, db) => {
      record?.(audit);
      return this.#recordPrReassessment(
        db,
        audit,
        state,
        pr,
        "pr-content-changed",
        "prContent",
        {
          expectedPrContentDigest: expected,
          observedPrContentDigest: observed.digest,
          ...evidence,
        },
        observed,
      );
    });
    if (changed) this.#o.wakeConductor?.();
  }

  async #mergeQueue(
    task: Task,
    state: Candidate,
    destination: PublishDestination,
    pr: PublishPullRequest,
    main: string,
    cycle: MergeCycle,
  ) {
    const { store, provider } = this.#o;
    const versions = store.v2MergeVersions(state);
    const { approval, authorization } = store.workflowRead((db) => {
      const approval = v2MergeApproval(db, state, versions);
      return {
        approval,
        authorization: v2MergeAuthorization(db, state, versions, approval),
      };
    });
    if (
      !approval &&
      store.workflowRead((db) =>
        store.v2RuleRevisionChanged(db, state, versions.goalAutoMerge.revision),
      )
    ) {
      if (store.restartV2MergeApproval(state)) this.#o.wakeConductor?.();
      return;
    }
    const fenced = store.workflowRead((db) =>
      v2BaseFenced(
        db,
        destination,
        main,
        main === state.baseMainCommit ? state.taskId : undefined,
      ),
    );
    if (main !== state.baseMainCommit) {
      if (fenced) {
        if (authorization)
          this.#waitForMerge(state, "merge-fence", "merge-fence");
      } else {
        if (authorization) this.#recordSkippedMerge(state, "base-moved");
        await this.#rebase(state, destination, main);
      }
      return;
    }
    if (!approval) {
      if (store.restartV2MergeApproval(state)) this.#o.wakeConductor?.();
      return;
    }
    if (pr.baseHead !== main) {
      if (authorization) this.#waitForMerge(state, "pr-base-mismatch");
      return;
    }
    if (!approval.ready) {
      this.#write(state, (audit, db) => {
        const current = v2MergeAuthorization(
          db,
          state,
          { ...versions, goalAutoMerge: store.goalAutoMerge(state.goalId) },
          approval,
        );
        audit.append("task.merge-ready", "task", state.taskId, {
          awaitingHuman:
            !current || v2RejectedMergeMethod(db, state.taskId, current.id),
          approvalId: approval.id,
          number: pr.number,
          head: pr.head,
          base: main,
        });
      });
    }
    const expected = await this.#prText(task, state);
    const initialMatch = this.#prContentMatch(state, pr, expected.digest);
    if (
      initialMatch.kind === "operator-edit" ||
      initialMatch.kind === "prior-review"
    ) {
      const { digest: reviewed, humanApproved } = await reviewedPrDescription(
        store,
        this.#o.directory,
        state,
        approval,
      );
      await this.#reassessObservedPr(state, pr, expected.digest, {
        approvalId: approval.id,
        ...(authorization && {
          authorizationId: authorization.id,
          trigger: authorization.trigger,
        }),
        prDescriptionEvidence: prDescriptionEvidence(reviewed, humanApproved),
        expectedPrDescriptionDigest: expected.descriptionDigest,
        reviewedPrDescriptionDigest: reviewed ?? null,
      });
      return;
    }
    if (!authorization) return;
    if (
      store.workflowRead((db) =>
        v2RejectedMergeMethod(db, state.taskId, authorization.id),
      )
    )
      return;
    const key = JSON.stringify([
      destination.repository.toLowerCase(),
      destination.base,
    ]);
    if (fenced) {
      this.#waitForMerge(state, "merge-fence", "merge-fence");
      return;
    }
    if (cycle.sent.has(key)) {
      this.#recordSkippedMerge(state, "destination-sent-this-cycle");
      return;
    }

    const method = authorization.method;
    const op = this.#operation(state, destination, "merge", {
      number: pr.number,
      method,
    });
    if (op.attempts(authorization.id) >= 3) {
      this.#recordSkippedMerge(state, "merge-rejected");
      this.#hold(state, "merge-rejected");
      return;
    }
    if (pr.mergeable === "blocked" && pr.checks === "failed") {
      this.#recordSkippedMerge(state, "remote-checks-failed");
      this.#hold(state, "remote-checks-failed");
      return;
    }
    if (pr.mergeable !== "clean" || pr.checks === "pending") {
      this.#waitForMerge(state, "publish-merge-pending");
      return;
    }

    let remoteEnforcement = cycle.enforcement.get(key);
    if (!remoteEnforcement) {
      remoteEnforcement =
        (await provider
          .baseEnforcement?.(destination)
          .catch(() => "unknown" as const)) ?? "unknown";
      cycle.enforcement.set(key, remoteEnforcement);
      if (provider.baseEnforcement) {
        const freshMain = await provider.remoteHead({
          ...destination,
          branch: destination.base,
        });
        if (!freshMain) throw new PublishError("publish-poll-failed");
        if (freshMain !== main) {
          const stale = store.workflowRead((db) =>
            v2BaseFenced(db, destination, freshMain),
          );
          if (stale) this.#waitForMerge(state, "merge-fence", "merge-fence");
          else {
            this.#recordSkippedMerge(state, "base-moved");
            await this.#rebase(state, destination, freshMain);
          }
          return;
        }
      }
    }
    if (authorization.trigger !== "human" && remoteEnforcement !== "strict") {
      this.#write(state, (audit, db) => {
        const previous = v2MergePrecheck(db, state.taskId, {
          revision: state.revision,
          authorizationId: authorization.id,
        });
        if (
          previous?.reason === "remote-enforcement-unverified" &&
          previous.remoteEnforcement === remoteEnforcement
        )
          return;
        audit.append("task.merge-precheck", "task", state.taskId, {
          revision: state.revision,
          authorizationId: authorization.id,
          trigger: authorization.trigger,
          ...("goalAutoMergeRevision" in authorization && {
            goalAutoMergeRevision: authorization.goalAutoMergeRevision,
          }),
          remoteEnforcement,
          matched: false,
          reason: "remote-enforcement-unverified",
        });
      });
      return;
    }
    const {
      digest: reviewed,
      humanApproved,
      reviewedObservedContent,
      invalidRunReference,
    } = await reviewedPrDescription(store, this.#o.directory, state, approval);
    // Read the text again after preparing the local evidence and checking GitHub's
    // enforcement. The merge API can only enforce the head on its side.
    const observed = await provider.readPullRequest(
      destination,
      pr.number,
      detailOptions,
    );
    if (
      observed.number !== pr.number ||
      observed.state !== "open" ||
      observed.head !== state.candidateCommit ||
      observed.baseHead !== main ||
      observed.baseChanged ||
      observed.autoMerge !== pr.autoMerge ||
      observed.remoteMergeQueue ||
      observed.mergeable !== pr.mergeable ||
      observed.checks !== pr.checks
    ) {
      this.#recordSkippedMerge(state, "pr-changed-during-precheck");
      return;
    }
    pr = observed;
    const match = this.#prContentMatch(state, pr, expected.digest);
    const observedText =
      match.kind === "operator-edit" ||
      match.kind === "prior-review" ||
      (invalidRunReference &&
        match.kind === "reviewed" &&
        pr.contentDigest !== expected.digest)
        ? await this.#screenObservedPr(pr)
        : undefined;
    // A pass on the observed text attests only to that text. If the PR was
    // restored, restart review with the host preview instead of the old edit.
    const restoredHostText =
      reviewedObservedContent &&
      (match.kind === "expected" || match.kind === "host-published");
    const descriptionUnreviewed =
      invalidRunReference ||
      (match.kind !== "reviewed" &&
        (restoredHostText ||
          (reviewed !== undefined && reviewed !== expected.descriptionDigest)));
    const mergeText = match.kind === "reviewed" ? match.text : expected;
    if (match.kind === "reviewed")
      await this.#screenObservedPr({
        ...mergeText,
        contentDigest: mergeText.digest,
      });
    const prUrl = githubPullRequestUrl(destination.repository, pr.number);
    const owner =
      prUrl?.toLowerCase() === pr.url.toLowerCase()
        ? pr.url.split("/")[3]
        : undefined;
    const mergeMessage =
      method === "squash"
        ? {
            subject: `${mergeText.title} (#${pr.number})`,
            body: mergeText.body,
          }
        : {
            ...(owner && {
              subject: `Merge pull request #${pr.number} from ${owner}/${destination.branch}`,
            }),
            body: mergeText.body
              ? `${mergeText.title}\n\n${mergeText.body}`
              : mergeText.title,
          };
    const prEvidence = {
      observedPrContentDigest: pr.contentDigest ?? null,
      expectedPrContentDigest: expected.digest,
      expectedPrDescriptionDigest: expected.descriptionDigest,
      reviewedPrDescriptionDigest: reviewed ?? null,
      prDescriptionEvidence:
        match.kind === "reviewed" && !invalidRunReference
          ? "reviewed-content"
          : prDescriptionEvidence(reviewed, humanApproved),
    };
    let authorized: boolean | "fenced" | "reassess";
    try {
      authorized = this.#write(state, (audit, db) => {
        if (this.#o.canStart?.() === false) throw new ChangedTask();
        const currentVersions = store.v2MergeVersions(state);
        const currentApproval = v2MergeApproval(db, state, currentVersions);
        const currentAuthorization = v2MergeAuthorization(
          db,
          state,
          currentVersions,
          currentApproval,
        );
        if (
          !mergeAuthorizationCurrent(
            store.getGoal(state.goalId)?.status === "active",
            currentApproval?.ready === 1,
            approval.id,
            currentApproval?.id,
            authorization.id,
            currentAuthorization?.id,
          )
        ) {
          recordV2FailedMergePrecheck(
            db,
            audit,
            state,
            currentVersions.inputsUnavailable
              ? "approval-inputs-unavailable"
              : "approval-or-authorization-changed",
          );
          return false;
        }
        if (v2BaseFenced(db, destination, main, state.taskId)) return "fenced";
        store.assertGoalScheduling(state.goalId);
        if (
          observedText ||
          descriptionUnreviewed ||
          match.kind === "host-published"
        ) {
          if (restoredHostText) this.#recordRestoredPr(audit, state, pr);
          const reason = observedText
            ? "pr-content-changed"
            : descriptionUnreviewed
              ? "pr-description-unreviewed"
              : "pr-rendering-changed";
          const changed = this.#recordPrReassessment(
            db,
            audit,
            state,
            pr,
            reason,
            descriptionUnreviewed && !observedText
              ? "prDescription"
              : "prContent",
            {
              authorizationId: authorization.id,
              approvalId: approval.id,
              trigger: authorization.trigger,
              ...prEvidence,
            },
            observedText,
          );
          return changed ? "reassess" : false;
        }
        audit.append("task.merge-precheck", "task", state.taskId, {
          revision: state.revision,
          number: pr.number,
          remoteHead: pr.head,
          prBaseHead: pr.baseHead ?? null,
          main,
          tuple: v2MergeTuple(state, currentVersions.reviewRulesVersion),
          approvalId: approval.id,
          authorizationId: authorization.id,
          approvalKind: approval.kind,
          trigger: authorization.trigger,
          ...("goalAutoMergeRevision" in authorization && {
            goalAutoMergeRevision: authorization.goalAutoMergeRevision,
          }),
          method,
          remoteEnforcement,
          mergeable: pr.mergeable,
          // Older gh releases cannot report merge queue membership.
          remoteMergeQueue: pr.remoteMergeQueueUnknown ? "unknown" : "absent",
          fenceChecked: true,
          ...prEvidence,
          prContentMatch: match.kind,
          mergeMessagePinned: true,
          mergeSubjectPinned: mergeMessage.subject !== undefined,
          matched: true,
        });
        op.recordObservation(audit, {
          authorizationId: authorization.id,
          approvalId: approval.id,
          ...(approval.kind === "rule"
            ? { goalAutoMergeRevision: approval.data.goalAutoMergeRevision }
            : "goalAutoMergeRevision" in authorization
              ? { goalAutoMergeRevision: authorization.goalAutoMergeRevision }
              : {}),
        });
        return true;
      });
    } catch (error) {
      if (!(error instanceof ChangedTask)) throw error;
      store.workflowWrite((db, audit) =>
        recordV2FailedMergePrecheck(
          db,
          audit,
          state,
          "task-or-host-state-changed",
        ),
      );
      return;
    }
    if (authorized === "fenced")
      this.#waitForMerge(state, "merge-fence", "merge-fence");
    if (authorized === "reassess") this.#o.wakeConductor?.();
    if (authorized !== true) return;

    cycle.sent.add(key);
    try {
      await provider.mergePullRequest(
        destination,
        pr.number,
        method,
        pr.head,
        mergeMessage,
      );
    } catch (error) {
      if (!(error instanceof PublishError)) throw error;
      if (error.code === "publish-merge-method-not-allowed") {
        this.#transition(
          state,
          {
            stage: state.stage,
            reason: "merge-method-not-allowed",
            holdReason: "merge-method-not-allowed",
          },
          (audit) =>
            op.result(
              {
                state: "open",
                accepted: false,
                reason: error.code,
                authorizationId: authorization.id,
              },
              audit,
            ),
        );
        return;
      }
      if (error.code === "publish-merge-blocked") {
        op.result({ state: "open", accepted: false, reason: error.code });
        this.#waitForMerge(state, error.code);
        return;
      }
      if (
        error.code === "publish-merge-head-changed" ||
        error.code === "publish-merge-base-moved"
      )
        op.result({ state: "open", accepted: false, reason: error.code });
      throw error;
    }
    // Persist GitHub's acceptance before another remote read. An operator
    // may have advanced the Task while the command was running.
    store.workflowWrite((_db, audit) => {
      op.result({ state: "accepted", accepted: true }, audit);
    });
    const fresh = await provider.readPullRequest(
      destination,
      pr.number,
      detailOptions,
    );
    if (fresh.state !== "open") {
      await this.#observeTerminal(task, state, destination, fresh);
      return;
    }
    if (fresh.remoteMergeQueue) this.#hold(state, "remote-merge-queue");
    else throw new PublishError("publish-merge-failed");
  }

  async #observeTerminal(
    task: Task,
    state: V2Task,
    destination: PublishDestination,
    pr: PublishPullRequest,
    allowAcceptance = true,
  ) {
    const intents = this.#mergeIntents(state, pr.number);
    if (pr.state === "closed") {
      const discarding = this.#o.store.v2GoalDiscardRequested(state.goalId);
      const closedIntents = intents.filter(
        ({ acceptedAt }) => discarding || acceptedAt,
      );
      const record = (audit: WorkflowAudit) => {
        for (const intent of closedIntents)
          recordV2MergeResult(audit, state.taskId, intent, {
            state: "closed",
            remoteHead: pr.head,
          });
      };
      if (state.holdReason !== "pr-closed")
        this.#transition(
          state,
          {
            stage: state.stage,
            reason: "pr-closed",
            holdReason: "pr-closed",
            prNumber: pr.number,
          },
          record,
        );
      else if (discarding && closedIntents.length) this.#write(state, record);
      return;
    }
    const { provider, clock } = this.#o;
    if (!pr.mergeCommit) {
      const now = (clock ?? Date.now)();
      const deadline = this.#write(state, (audit, db) => {
        const pending = v2MergeCommitPending(db, state.taskId, pr.number);
        if (pending) return pending.deadline;
        const deadline = now + reconcileDeadlineMs;
        audit.append("task.merge-commit-pending", "task", state.taskId, {
          number: pr.number,
          prUrl: pr.url,
          head: pr.head,
          deadline,
        });
        return deadline;
      });
      if (now < deadline) return;
    }
    const main = pr.mergeCommit
      ? await provider.remoteHead({ ...destination, branch: destination.base })
      : null;
    const onMain =
      !this.#unboundMergeReason(state, pr, allowAcceptance) &&
      !!main &&
      !!pr.mergeCommit &&
      (pr.mergeCommit === main ||
        (await provider.containsCommit?.(destination, pr.mergeCommit, main)) ===
          true);
    const operation = this.#operation(state, destination, "observe-merge", {
      number: pr.number,
    });
    this.#transition(state, (audit) => {
      // Recheck approval inside the same transaction that advances the Task.
      const detail =
        this.#unboundMergeReason(state, pr, allowAcceptance) ??
        (onMain ? null : "merge-not-on-main");
      const result =
        detail === null
          ? decide(state, { type: "pr-merged" }, task.content.budgets)
          : null;
      operation.recordObservation(audit);
      const evidence = {
        number: pr.number,
        head: pr.head,
        remoteHead: pr.head,
        state: pr.state,
        main,
        mergedAt: pr.mergedAt ?? null,
        mergeBase: pr.mergeBase ?? null,
        mergeCommit: pr.mergeCommit ?? null,
        mergeMethod: pr.mergeMethod ?? null,
        detail,
        ...(!result && { heldRevision: state.revision + 1 }),
      };
      operation.result(evidence, audit);
      const approval =
        (result || detail === "merge-commit-unavailable") &&
        this.#approval(state, pr);
      if (approval && approval.kind === "rule") {
        const rate =
          approval.data.sampleRate === undefined ? 0 : approval.data.sampleRate;
        const rateInvalid =
          typeof rate !== "number" || !(rate >= 0 && rate <= 1);
        const sampled =
          rateInvalid ||
          (!!pr.mergeCommit &&
            createHash("sha256")
              .update(state.taskId + pr.mergeCommit)
              .digest()[0]! /
              256 <
              rate);
        audit.append("task.auto-merge-sampled", "task", state.taskId, {
          sampled,
          ...(rateInvalid ? { rateInvalid: true } : { rate }),
          number: pr.number,
          prUrl: pr.url,
          mergeCommit: pr.mergeCommit ?? null,
        });
      }
      for (const intent of intents)
        recordV2MergeResult(audit, state.taskId, intent, {
          ...evidence,
          intentMatched:
            intent.head === pr.head &&
            intent.base === pr.mergeBase &&
            intent.method === pr.mergeMethod,
        });
      return {
        stage: result?.stage ?? state.stage,
        reason: result ? "pr-merged" : "merged-unbound",
        holdReason: result ? null : "merged-unbound",
        prNumber: pr.number,
      };
    });
  }

  #unboundMergeReason(
    state: V2Task,
    pr: PublishPullRequest,
    allowAcceptance: boolean,
  ) {
    if (pr.baseChanged) return "pr-retargeted";
    if (
      (pr.mergeCommit || pr.mergeMethod !== undefined) &&
      pr.mergeMethod !== "merge" &&
      pr.mergeMethod !== "squash"
    )
      return "unsupported-merge-method";
    if (
      (pr.mergeCommit || pr.mergeBase !== undefined) &&
      pr.mergeBase !== state.baseMainCommit
    )
      return pr.mergeMethod === "squash"
        ? "merge-base-mismatch-or-rebase-merge"
        : "merge-base-mismatch";
    if (pr.autoMerge !== "off") return "auto-merge-enabled";
    if (!this.#wasPushed(state, pr.head)) return "foreign-head";
    if (
      !allowAcceptance ||
      state.holdReason ||
      state.prNumber !== pr.number ||
      pr.head !== state.candidateCommit ||
      this.#approval(state, pr)?.ready !== 1
    )
      return "approval-not-bound";
    return pr.mergeCommit ? null : "merge-commit-unavailable";
  }

  async #confirmPublishedPr(
    task: Task,
    state: Candidate,
    destination: PublishDestination,
    pr: PublishPullRequest,
    repeatedMismatch: boolean,
  ) {
    if (pr.state !== "open") {
      await this.#observeTerminal(task, state, destination, pr);
      return false;
    }
    if (pr.autoMerge !== "off") {
      this.#hold(state, "auto-merge-enabled");
      return false;
    }
    const remoteHead = await this.#o.provider.remoteHead(destination);
    if (pr.head !== remoteHead) {
      this.#headMismatch(state, repeatedMismatch);
      return false;
    }
    if (!this.#wasPushed(state, pr.head)) {
      this.#hold(state, "foreign-head");
      return false;
    }
    if (pr.head !== state.candidateCommit)
      throw new PublishError("publish-remote-head-changed");
    return true;
  }

  async #publish(
    task: Task,
    state: Candidate,
    destination: PublishDestination,
    pr: PublishPullRequest | null,
    remoteHead: string | null,
    repeatedMismatch: boolean,
  ) {
    const { provider, git } = this.#o;
    const head = state.candidateCommit;
    const push = this.#operation(state, destination, "push");
    const previous = this.#lastPush(state);
    if (remoteHead !== previous) {
      this.#hold(state, "publish-remote-head-changed");
      return;
    }
    const { title, body, digest: content } = await this.#prText(task, state);
    const create = this.#operation(state, destination, "create-pr", {
      content,
    });
    if (remoteHead !== head) {
      const exportOp = this.#operation(state, destination, "export");
      const priorExports = this.#o.store.workflowRead((db) =>
        db
          .query<{ head: string }>(
            `SELECT DISTINCT json_extract(data, '$.head') AS head FROM events
         WHERE subject_id = ? AND kind = 'task.publish-authorized'
           AND json_extract(data, '$.step') = 'export'`,
          )
          .all(state.taskId)
          .map(({ head }) => head),
      );
      await git.export(state, priorExports, exportOp.authorize);
      if (
        (await provider.remoteHead({
          ...destination,
          branch: destination.base,
        })) !== state.baseMainCommit
      )
        return;
      push.authorize();
      await provider.push(destination, head, remoteHead, { taskLease: true });
      if ((await provider.remoteHead(destination)) !== head)
        throw new PublishError("publish-push-failed");
    }
    if (!push.finished()) push.result({ remoteHead: head });
    if (!pr) {
      if (
        (await provider.remoteHead({
          ...destination,
          branch: destination.base,
        })) !== state.baseMainCommit
      )
        return;
      create.authorize();
      await provider.openPullRequest(destination, title, body);
      const found = await provider.findPullRequest(
        destination,
        head,
        0,
        taskLookup,
      );
      if (!found) throw new PublishError("publish-pr-failed");
      pr = await provider.readPullRequest(
        destination,
        found.number,
        detailOptions,
      );
    } else if (pr.contentDigest !== content && state.prNumber !== null) {
      const update = this.#operation(state, destination, "update-pr", {
        number: pr.number,
        content,
      });
      // Observe the branch update at GitHub before changing PR metadata.
      pr = await provider.readPullRequest(
        destination,
        pr.number,
        detailOptions,
      );
      if (
        !(await this.#confirmPublishedPr(
          task,
          state,
          destination,
          pr,
          repeatedMismatch,
        ))
      )
        return;
      const match = this.#prContentMatch(state, pr, content);
      if (
        (match.kind === "expected" || match.kind === "host-published") &&
        this.#hasReviewedPrEdit(state, pr)
      ) {
        this.#reassessRestoredPr(state, pr, content);
        return;
      }
      if (match.kind === "reviewed" || match.kind === "expected") {
        await this.#recordPr(state, pr, true, destination);
        return;
      }
      if (match.kind === "operator-edit" || match.kind === "prior-review") {
        await this.#reassessObservedPr(state, pr, content);
        return;
      }
      if (!provider.updatePullRequest)
        throw new PublishError("publish-destination-changed");
      update.authorize();
      await provider.updatePullRequest(destination, pr.number, title, body);
      pr = await provider.readPullRequest(
        destination,
        pr.number,
        detailOptions,
      );
      if (
        !(await this.#confirmPublishedPr(
          task,
          state,
          destination,
          pr,
          repeatedMismatch,
        ))
      )
        return;
      if (pr.contentDigest !== content)
        throw new PublishError("publish-pr-failed");
      const evidence = {
        number: pr.number,
        state: pr.state,
        remoteHead: pr.head,
      };
      await this.#recordPr(state, pr, true, destination, (audit) =>
        update.result(evidence, audit),
      );
      return;
    }
    if (
      !(await this.#confirmPublishedPr(
        task,
        state,
        destination,
        pr,
        repeatedMismatch,
      ))
    )
      return;
    const { number } = pr;
    if (pr.contentDigest !== content)
      throw new PublishError("publish-pr-failed");
    await this.#recordPr(
      state,
      pr,
      true,
      destination,
      state.prNumber === null
        ? (audit) =>
            create.result({ number, state: "open", remoteHead: head }, audit)
        : undefined,
    );
  }

  async #prText(task: Task, state: Candidate) {
    const commitMessage = await this.#o.git.screen(state, this.#scan);
    const { check, plannerAnswers } = this.#o.store.workflowRead((db) => ({
      check: v2TaskPullRequestCheck(db, state),
      plannerAnswers: plannerQuestionAnswers(db, task.id),
    }));
    if (!check) throw new PublishError("publish-not-ready");
    const {
      title: taskTitle,
      description: taskDescription,
      acceptance,
    } = task.content;
    await screen(this.#scan, commitMessage);
    const rendered = renderTaskPullRequest({
      taskRef: task.ref,
      taskTitle,
      taskDescription,
      acceptance,
      candidateCommit: state.candidateCommit,
      checkDigest: state.checkDigest,
      check,
      commitMessage,
      plannerAnswers,
      commits: this.#o.commits,
    });
    await screen(
      this.#scan,
      commitMessage.split("\n", 1)[0]!,
      rendered.title,
      taskTitle,
      taskDescription,
      ...acceptance,
      check.result ?? "",
      rendered.description,
      rendered.body,
    );
    return rendered;
  }

  async #rebase(
    state: Candidate,
    destination: PublishDestination,
    main: string,
  ) {
    const { provider, git, store } = this.#o;
    const budget = this.#o.recoveryBudget ?? DEFAULT_TASK_RECOVERY_BUDGET;
    const mergeQueue = state.stage === "merge-queue";
    const rerunCause = {
      stage: state.stage,
      target: `${state.baseMainCommit}→${main}`,
    };
    const exhausted =
      mergeQueue &&
      state.candidateDigest !== emptyDiffDigest &&
      this.#write(state, (_audit, db) => {
        const snapshot =
          v2RecoverySnapshot(db, state.taskId) ?? EMPTY_RECOVERY_SNAPSHOT;
        return !!assessRecoveryBudget(budget, snapshot).exhaustion;
      });
    let localResult: AlreadyAppliedResult | undefined;
    if (exhausted) {
      try {
        localResult = await git.probeAlreadyApplied?.(state, main);
      } catch {
        // A missing object or inconclusive local probe leaves the budget hold in force.
      }
    }
    if (exhausted && !localResult) {
      this.#write(state, (audit, db) => {
        recordV2RecoveryAttempt(db, audit, state.taskId, budget, {
          kind: "clean-rebase-rerun",
          cause: { ...rerunCause, evidence: state.candidateDigest },
        });
        transitionV2Task(db, audit, state.taskId, state.revision, {
          stage: state.stage,
          reason: "task-budget",
          holdReason: "task-budget",
        });
      });
      this.#o.wakeConductor?.();
      return;
    }
    const rebase = this.#operation(state, destination, "rebase", {
      onto: main,
      ...(localResult && { localOnly: true }),
    });
    let prepared: Rebase;
    if (localResult) {
      prepared = localResult;
    } else {
      const refresh = this.#operation(state, destination, "refresh-base", {
        onto: main,
      });
      const repository = await git.repository(state);
      await provider.ensureReviewBase(
        { ...destination, branch: destination.base },
        repository,
        main,
        () => refresh.authorize(),
      );
      prepared = await git.rebase(state, main, rebase.authorize);
    }
    const result = prepared;
    if (result.result === "empty" || result.result === "already-applied") {
      this.#write(state, (audit, db) => {
        if (localResult) rebase.recordObservation(audit);
        audit.append("task.already-applied", "task", state.taskId, {
          result: result.result,
          base: state.baseMainCommit,
          onto: main,
          headBefore: state.candidateCommit,
          patchIdBefore:
            result.result === "already-applied" ? result.patchIdBefore : null,
          answerer: alreadyAppliedAnswerer,
        });
        rebase.result({ base: main, head: null, result: result.result }, audit);
        const changed = transitionV2Task(
          db,
          audit,
          state.taskId,
          state.revision,
          {
            stage: state.stage,
            reason: result.result,
            holdReason: "withdraw-pending",
          },
        );
        if (!changed) throw new ChangedTask();
      });
      this.#o.wakeConductor?.();
      this.wake();
      return;
    }
    const clean = result.result === "clean";
    if (!clean) await screen(this.#scan, ...result.files);
    if (clean && (!result.digest || main === state.baseMainCommit))
      throw new PublishError("publish-stale-head");
    const changed = this.#write(state, (audit, db) => {
      const rerun = clean && mergeQueue;
      const reruns = rerun ? v2CleanRebaseReruns(db, state.taskId) + 1 : 0;
      if (rerun) {
        const recovery = recordV2RecoveryAttempt(
          db,
          audit,
          state.taskId,
          budget,
          {
            kind: "clean-rebase-rerun",
            cause: {
              ...rerunCause,
              evidence: result.patchIdAfter,
            },
          },
        );
        if (!recovery.ok) {
          rebase.result(
            { base: main, head: result.rebasedCommit, rerun: "task-budget" },
            audit,
          );
          return transitionV2Task(db, audit, state.taskId, state.revision, {
            stage: state.stage,
            reason: "task-budget",
            holdReason: "task-budget",
          });
        }
        if (reruns === cleanRebasePriorityThreshold)
          audit.append("task.merge-queue-notice", "task", state.taskId, {
            consecutiveReruns: reruns,
            number: state.prNumber,
            ...(state.prNumber && {
              prUrl: githubPullRequestUrl(
                destination.repository,
                state.prNumber,
              ),
            }),
          });
      }
      const collisions = state.collisions + Number(!clean);
      if (!clean) {
        recordCollision(db, audit, {
          taskId: state.taskId,
          baseMainCommit: state.baseMainCommit,
          ontoMainCommit: main,
          candidateCommit: state.candidateCommit,
          files: result.files,
        });
        if (collisions >= collisionLimit) {
          rebase.result(
            { base: main, head: null, result: result.result },
            audit,
          );
          return transitionV2Task(db, audit, state.taskId, state.revision, {
            stage: state.stage,
            reason: "collision-limit",
            holdReason: "collision-limit",
            collisions,
          });
        }
      }
      const head = clean ? result.rebasedCommit : null;
      const approval =
        clean && state.stage === "merge-queue"
          ? v2MergeApproval(db, state, store.v2MergeVersions(state))
          : null;
      // Remember the human review path even when the old approval has gone
      // stale or main moves again before the new approval can be bound.
      const humanApproval = clean && v2RebaseMustKeepHumanReview(db, state);
      const carryApprovalId =
        clean &&
        (approval?.kind === "human" ||
          (approval?.kind === "rule" &&
            approval.data.patchId === result.patchIdAfter &&
            approval.data.patchId === result.patchIdBefore))
          ? approval.id
          : undefined;
      audit.append("task.base-updated", "task", state.taskId, {
        stage: state.stage,
        previousBase: state.baseMainCommit,
        base: main,
        head,
        ...(mergeQueue && { consecutiveReruns: reruns }),
        ...((carryApprovalId || humanApproval) && {
          journalAttempt: state.journalAttempt + 1,
        }),
        ...(carryApprovalId && { carryApprovalId }),
        ...(humanApproval && { humanApproval }),
      });
      rebase.result({ base: main, head }, audit);
      return transitionV2Task(db, audit, state.taskId, state.revision, {
        stage: clean ? "check" : "implement",
        reason: clean ? "clean-rebase" : "rebase-collision",
        holdReason: null,
        baseMainCommit: main,
        candidateCommit: head,
        candidateDigest: clean ? result.digest! : null,
        patchId: clean ? result.patchIdAfter : null,
        journalAttempt: state.journalAttempt + 1,
        collisions,
      });
    });
    if (changed) this.#o.wakeConductor?.();
  }

  async #alreadyAppliedStillCurrent(
    state: V2Task,
    destination: PublishDestination,
    onto: string,
    previousComment?: { number: number; body: string; equivalentBody?: string },
  ) {
    const { provider, store } = this.#o;
    const main = await provider.remoteHead({
      ...destination,
      branch: destination.base,
    });
    if (store.v2GoalDiscardRequested(state.goalId)) {
      this.wake();
      return false;
    }
    if (!main) throw new PublishError("publish-poll-failed");
    if (main === onto) return true;
    const correction =
      previousComment &&
      this.#operation(state, destination, "comment-pr", {
        number: previousComment.number,
        reason: "withdrawal-cancelled",
        onto,
        main,
      });
    let commentOutcome: PullRequestCommentOutcome | undefined;
    if (correction && previousComment) {
      correction.authorize();
      commentOutcome = await provider.ensurePullRequestComment!(
        destination,
        previousComment.number,
        withdrawalCancelledComment,
        {
          supersedes: [
            previousComment.body,
            ...(previousComment.equivalentBody
              ? [previousComment.equivalentBody]
              : []),
          ],
          onlyIfPresent: true,
        },
      );
    }
    this.#write(state, (audit, db) => {
      if (store.v2GoalDiscardRequested(state.goalId)) return;
      if (correction && commentOutcome)
        correction.result(
          {
            state: "reconciled",
            comment: commentOutcome.outcome,
            author: commentOutcome.author,
          },
          audit,
        );
      audit.append("task.already-applied-invalidated", "task", state.taskId, {
        previousOnto: onto,
        main,
      });
      transitionV2Task(db, audit, state.taskId, state.revision, {
        stage: state.stage,
        holdReason: null,
        reason: "base-moved",
      });
    });
    this.wake();
    return false;
  }

  async #withdraw(
    task: Task,
    state: V2Task,
    destination: PublishDestination,
    repeatedMismatch: boolean,
    alreadyApplied: V2AlreadyApplied | null,
  ) {
    const { provider, store } = this.#o;
    const discardRequested = () => store.v2GoalDiscardRequested(state.goalId);
    const withdrawalReason = () =>
      discardRequested()
        ? "goal-discard"
        : (alreadyApplied?.result ?? "operator-withdraw");
    const prior = store.workflowRead((db) =>
      db
        .query<{ head: string; content: string }>(
          `SELECT json_extract(data, '$.head') AS head, json_extract(data, '$.content') AS content
       FROM events WHERE subject_id = ?
       AND kind = 'task.publish-authorized' AND json_extract(data, '$.step') = 'create-pr'
       ORDER BY rowid DESC LIMIT 1`,
        )
        .get(state.taskId),
    );
    const found = state.prNumber
      ? { number: state.prNumber }
      : prior
        ? await provider.findPullRequest(destination, prior.head, 0, taskLookup)
        : null;
    if (!found) {
      if (
        alreadyApplied &&
        !(await this.#alreadyAppliedStillCurrent(
          state,
          destination,
          alreadyApplied.onto,
        ))
      )
        return;
      this.#transition(state, {
        stage: "withdrawn",
        reason: withdrawalReason(),
        holdReason: null,
      });
      return;
    }
    let pr = await provider.readPullRequest(
      destination,
      found.number,
      detailOptions,
    );
    const head = pr.head;
    const latestIntent = store.workflowRead((db) =>
      db
        .query<{ head: string }>(
          `SELECT json_extract(data, '$.head') AS head FROM events WHERE subject_id = ?
       AND kind = 'task.publish-authorized' AND json_extract(data, '$.step') = 'push'
       ORDER BY rowid DESC LIMIT 1`,
        )
        .get(state.taskId),
    );
    const trusted = state.prNumber
      ? head === latestIntent?.head || head === this.#lastPush(state)
      : head === prior?.head &&
        !!prior.content &&
        pr.contentDigest === prior.content;
    if (pr.state === "merged") {
      await this.#observeTerminal(task, state, destination, pr, false);
      return;
    }
    if (
      pr.state === "open" &&
      (await provider.remoteHead(destination)) !== head
    ) {
      this.#headMismatch(state, repeatedMismatch);
      return;
    }
    if (!trusted) {
      this.#hold(state, "foreign-head");
      return;
    }
    const ruleCloseAllowed = (pr: PublishPullRequest) => {
      if (pr.baseChanged) throw new PublishError("pr-retargeted");
      if (
        pr.state === "open" &&
        (pr.remoteMergeQueue || (pr.autoMerge && pr.autoMerge !== "off"))
      ) {
        this.#hold(
          state,
          pr.remoteMergeQueue ? "remote-merge-queue" : "auto-merge-enabled",
        );
        return false;
      }
      return true;
    };
    if (alreadyApplied && !ruleCloseAllowed(pr)) return;
    if (alreadyApplied && !provider.ensurePullRequestComment)
      throw new PublishError("publish-comment-unsupported");
    const { number } = pr;
    const close = this.#operation(state, destination, "close-pr", {
      number,
      remoteHead: pr.head,
      ...(alreadyApplied && {
        reason: "already-applied",
        onto: alreadyApplied.onto,
      }),
    });
    const comment = alreadyApplied && {
      number,
      body: withdrawalComments[alreadyApplied.result],
      ...(alreadyApplied.legacy &&
        alreadyApplied.result === "empty" && {
          equivalentBody: withdrawalComments["already-applied"],
        }),
    };
    const post =
      alreadyApplied &&
      this.#operation(state, destination, "comment-pr", {
        number,
        kind: "withdrawal",
        reason: alreadyApplied.result,
        onto: alreadyApplied.onto,
        decisionId: alreadyApplied.id,
      });
    const closeIntended = alreadyApplied && close.intended();
    if (
      alreadyApplied &&
      (pr.state === "open" || !closeIntended) &&
      !(await this.#alreadyAppliedStillCurrent(
        state,
        destination,
        alreadyApplied.onto,
        comment && (closeIntended || post?.intended()) ? comment : undefined,
      ))
    )
      return;
    const wasOpen = pr.state === "open";
    if (alreadyApplied && comment && post && !post.finished()) {
      post.authorize();
      const { outcome, author } = await provider.ensurePullRequestComment!(
        destination,
        number,
        comment.body,
        {
          supersedes: [withdrawalCancelledComment],
          ...(comment.equivalentBody && {
            equivalentBody: comment.equivalentBody,
          }),
        },
      );
      post.result({ state: "reconciled", comment: outcome, author });
      pr = await provider.readPullRequest(destination, number, detailOptions);
      if (pr.state !== "merged" && !ruleCloseAllowed(pr)) return;
      if (pr.state === "open" && pr.head !== head) {
        this.#hold(state, "foreign-head");
        return;
      }
      if (
        pr.state === "open" &&
        !(await this.#alreadyAppliedStillCurrent(
          state,
          destination,
          alreadyApplied.onto,
          comment,
        ))
      )
        return;
    }
    let closedByHost = false;
    if (wasOpen && pr.state === "open") {
      close.authorize({
        wasOpen: true,
        ...(discardRequested() && { reason: "goal-discard" }),
      });
      await provider.closePullRequest(destination, number);
      closedByHost = true;
      pr = await provider.readPullRequest(destination, number, detailOptions);
    }
    if (pr.state === "merged") {
      await this.#observeTerminal(task, state, destination, pr, false);
      return;
    }
    if (pr.head !== head) {
      this.#hold(state, "foreign-head");
      return;
    }
    if (pr.state !== "closed")
      throw new PublishError("publish-close-unconfirmed");
    const reason = withdrawalReason();
    this.#transition(
      state,
      {
        stage: "withdrawn",
        reason,
        holdReason: null,
        prNumber: number,
      },
      (audit) => {
        const evidence = {
          number,
          state: pr.state,
          remoteHead: pr.head,
          ...(alreadyApplied && { prUrl: pr.url }),
          ...(reason === "goal-discard" && { reason }),
        };
        // A later observation alone cannot tell who closed the PR.
        close.result(
          { ...evidence, ...(closedByHost && { closedBy: "host" }) },
          audit,
        );
        for (const intent of this.#mergeIntents(state, pr.number).filter(
          ({ acceptedAt }) => acceptedAt,
        ))
          recordV2MergeResult(audit, state.taskId, intent, evidence);
      },
    );
  }
}
