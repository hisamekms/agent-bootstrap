import { pullRequestContentDigest } from "./pr-content.ts";
import { containsCredentialToken } from "../outbound-screen.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  validCommitSubject,
  type CommitConvention,
} from "../commit-convention.ts";
import { ConfigError } from "../config/messages.ts";
import { GitIntegrationError } from "../git-integration.ts";
import { decide } from "../local-orchestrator/conductor.ts";
import {
  builtInCredentialScanner,
  type CredentialScanner,
} from "../local-orchestrator/credential-scan.ts";
import {
  prepareMergeQueueCandidate,
  type MergeQueueResult,
} from "../local-orchestrator/merge-queue.ts";
import { gitCommit } from "../local-orchestrator/model.ts";
import {
  OrchestratorStoreError,
  type OrchestratorStore,
} from "../local-orchestrator/store.ts";
import {
  gitCommandHistory,
  localGit,
  pinnedDiff,
  taskBranch,
} from "../local-orchestrator/tasks.ts";
import {
  recordCollision,
  transitionV2Task,
  v2Task,
  v2MergeApproval,
  type V2Task,
  type V2TaskChange,
  type WorkflowAudit,
} from "../local-orchestrator/workflow-store.ts";
import { lockPublisher } from "./goals.ts";
import {
  PublishError,
  publishDefaults,
  type PublishConfig,
  type PublishDestination,
  type PublishProvider,
  type PublishPullRequest,
} from "./port.ts";

const pollMs = 15_000;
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
type Operation =
  | "export"
  | "push"
  | "create-pr"
  | "update-pr"
  | "observe-merge"
  | "close-pr"
  | "refresh-base"
  | "rebase";
type Rebase = MergeQueueResult & { digest?: string };

export interface TaskPublishGit {
  screen(state: Candidate, scan: CredentialScanner): Promise<string>;
  export(
    state: Candidate,
    previous: readonly string[],
    authorize: () => void,
  ): Promise<void>;
  repository(state: Candidate): Promise<string>;
  rebase(
    state: Candidate,
    onto: string,
    authorize: () => void,
  ): Promise<Rebase>;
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
      let subject = "";
      for (const commit of stdout.trim().split("\n").map(gitCommit)) {
        const message = await git.candidateMessage(commit);
        await screen(scan, message, await git.diff(previous, commit));
        subject = new TextDecoder("utf-8", { fatal: true })
          .decode(message)
          .split("\n", 1)[0]!;
        previous = commit;
      }
      if (previous !== head) throw new PublishError("publish-stale-head");
      return subject;
    },
    async export(state, previous, authorize) {
      const preview = await localGit(directory, state.branch).previewGoalExport(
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
    async rebase(state, onto, authorize) {
      const { branch, baseMainCommit: base, candidateCommit: head } = state;
      const git = localGit(directory, branch);
      const message = new TextDecoder("utf-8", { fatal: true }).decode(
        await git.candidateMessage(head),
      );
      authorize();
      const result = await prepareMergeQueueCandidate({
        repository: join(directory, "repository.git"),
        stagingRoot: join(directory, "worktrees"),
        baseMain: base,
        ontoMain: onto,
        candidate: head,
        commitMessage: message,
      });
      if (result.result !== "clean") return result;
      const diff = await git.diff(onto, result.rebasedCommit);
      await git.pinTaskCandidate(state.taskId, base, result.rebasedCommit);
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
) {
  if (!v2) return;
  if (!verification)
    throw new ConfigError(
      "verification",
      "Workflow v2 requires verification.",
      "Configure a verification suite.",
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
  wakeConductor?: () => void;
  onError?: (error: unknown) => void;
}

class ChangedTask extends OrchestratorStoreError {
  constructor() {
    super("invalid-transition");
  }
}

const waitingFailures = new Set([
  "publish-poll-failed",
  "publish-pr-failed",
  "publish-push-failed",
  "publish-close-failed",
  "publish-close-unconfirmed",
  "publish-busy",
]);
const defaultCommits = {
  convention: "conventional",
  types: [
    "feat",
    "fix",
    "docs",
    "refactor",
    "test",
    "chore",
    "build",
    "ci",
    "perf",
    "style",
    "revert",
  ],
  maxSubjectLength: 72,
} satisfies CommitConvention;

function display(text: string) {
  return text
    .replace(/@/g, "＠")
    .replace(/#/g, "＃")
    .replace(/[<>]/g, (c) => (c === "<" ? "＜" : "＞"))
    .replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === "\n" ? c : " "));
}

export class TaskPublisher {
  readonly #o: TaskPublisherOptions;
  readonly #config: PublishConfig;
  readonly #scan: CredentialScanner;
  #pending: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #running = false;
  #abortCleanup: (() => void) | undefined;
  readonly #wait = new Map<
    string,
    { revision: number; first: number; next: number; delay: number }
  >();

  constructor(options: TaskPublisherOptions) {
    this.#o = options;
    this.#config = { ...publishDefaults, ...options.config };
    this.#scan = options.scan ?? builtInCredentialScanner;
  }

  start(signal?: AbortSignal) {
    if (this.#running || signal?.aborted) return;
    this.#running = true;
    const stop = () => {
      void this.stop();
    };
    signal?.addEventListener("abort", stop, { once: true });
    this.#abortCleanup = () => signal?.removeEventListener("abort", stop);
    this.wake();
  }

  wake() {
    if (!this.#running || this.#pending) return;
    clearTimeout(this.#timer);
    void this.tick()
      .catch(this.#o.onError ?? (() => {}))
      .finally(() => {
        if (this.#running) this.#timer = setTimeout(() => this.wake(), pollMs);
      });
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
    });
    return this.#pending;
  }

  async #cycle() {
    const { store, directory } = this.#o;
    if (!store.hasV2Work() || store.hostCheckJob()) return;
    const release = lockPublisher(directory);
    try {
      const states = store.workflowRead((db) =>
        db
          .query<{ id: string }>(
            `SELECT s.task_id AS id FROM task_stages s JOIN goals g ON g.id = s.goal_id
           WHERE g.status = 'active' AND
            ((s.stage IN ('human-review','merge-queue') AND s.hold_reason IS NULL)
             OR s.hold_reason = 'withdraw-pending')
           AND NOT EXISTS (SELECT 1 FROM executions e WHERE e.task_id = s.task_id
             AND e.status IN ('queued','running')) ORDER BY s.rowid`,
          )
          .all()
          .map(({ id }) => v2Task(db, id)!),
      );
      for (const state of states) {
        const now = (this.#o.clock ?? Date.now)();
        const previous = this.#wait.get(state.taskId);
        const wait =
          previous?.revision === state.revision ? previous : undefined;
        if (wait && now < wait.next) continue;
        try {
          store.assertGoalScheduling(state.goalId);
          await this.#process(state);
          this.#wait.delete(state.taskId);
        } catch (error) {
          if (error instanceof ChangedTask) continue;
          if (
            error instanceof PublishError &&
            waitingFailures.has(error.code)
          ) {
            const first = wait?.first ?? this.#firstUnresolved(state) ?? now;
            if (now - first >= reconcileDeadlineMs) {
              this.#hold(
                state,
                state.holdReason === "withdraw-pending"
                  ? "withdraw-unconfirmed"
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
      // A pending proposal may have been rejected since the last Task ended.
      for (const { id } of store.workflowRead((db) =>
        db
          .query<{ id: string }>(
            `SELECT DISTINCT g.id FROM goals g JOIN task_stages s ON s.goal_id = g.id
         WHERE g.status = 'active' AND s.stage = 'done'
          AND NOT EXISTS (SELECT 1 FROM task_stages t WHERE t.goal_id = g.id AND t.stage NOT IN ('done','withdrawn'))
          AND NOT EXISTS (SELECT 1 FROM proposals p WHERE p.kind = 'task' AND p.status = 'pending'
            AND json_extract(p.content_json, '$.goalId') = g.id)`,
          )
          .all(),
      ))
        store.completeV2Goal(id);
    } finally {
      release();
    }
  }

  #write<T>(state: V2Task, write: (audit: WorkflowAudit) => T): T {
    const { store } = this.#o;
    return store.workflowWrite((db, audit) => {
      if (v2Task(db, state.taskId)?.revision !== state.revision)
        throw new ChangedTask();
      if (store.hostCheckJob()) throw new ChangedTask();
      return write(audit);
    });
  }

  #transition(
    state: V2Task,
    change: V2TaskChange,
    before?: (audit: WorkflowAudit) => void,
  ) {
    const { store } = this.#o;
    const changed = store.workflowWrite((db, audit) => {
      if (v2Task(db, state.taskId)?.revision !== state.revision) return null;
      if (store.hostCheckJob()) return null;
      before?.(audit);
      return transitionV2Task(db, audit, state.taskId, state.revision, change);
    });
    if (changed) this.#o.wakeConductor?.();
    return changed;
  }

  #hold(state: V2Task, reason: string) {
    this.#transition(state, { stage: state.stage, reason, holdReason: reason });
  }

  #firstUnresolved(state: V2Task) {
    const row = this.#o.store.workflowRead((db) =>
      db
        .query<{ at: string }>(
          `SELECT min(a.at) AS at FROM events a
       WHERE a.subject_id = ? AND a.kind = 'task.publish-authorized'
        AND json_extract(a.data, '$.revision') = ?
        AND json_extract(a.data, '$.step') IN ('push', 'create-pr', 'update-pr', 'close-pr', 'observe-merge')
        AND NOT EXISTS (SELECT 1 FROM events r WHERE r.subject_id = a.subject_id
          AND r.kind = 'task.publish-result' AND
          json_extract(r.data, '$.operationId') = json_extract(a.data, '$.operationId'))`,
        )
        .get(state.taskId, state.revision),
    );
    return row?.at ? Date.parse(row.at) : undefined;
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
    const known = (kind: string) =>
      this.#o.store.workflowRead(
        (db) =>
          !!db
            .query(
              `SELECT 1 FROM events WHERE subject_id = ? AND kind = ?
         AND json_extract(data, '$.operationId') = ? LIMIT 1`,
            )
            .get(state.taskId, kind, operationId),
      );
    return {
      intended: () => known("task.publish-authorized"),
      finished: () => known("task.publish-result"),
      authorize: () =>
        this.#write(state, (audit) => {
          audit.append("task.publish-authorized", "task", state.taskId, {
            operationId,
            ...data,
            revision: state.revision,
          });
        }),
      result: (evidence: object, audit?: WorkflowAudit) => {
        const append = (target: WorkflowAudit) =>
          target.append("task.publish-result", "task", state.taskId, {
            operationId,
            ...data,
            ...evidence,
          });
        if (audit) append(audit);
        else this.#write(state, append);
      },
    };
  }

  #lastPush(state: V2Task) {
    return this.#o.store.workflowRead(
      (db) =>
        db
          .query<{ head: string }>(
            `SELECT json_extract(data, '$.head') AS head FROM events
       WHERE subject_id = ? AND kind = 'task.publish-result' AND json_extract(data, '$.step') = 'push'
       ORDER BY rowid DESC LIMIT 1`,
          )
          .get(state.taskId)?.head ?? null,
    );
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
       ORDER BY rowid LIMIT 1`,
        )
        .get(state.taskId),
    );
    return result ? (JSON.parse(result.value) as PublishDestination) : null;
  }

  async #process(state: V2Task) {
    const { provider, store } = this.#o;
    const task = store.getTask(state.taskId)!;
    const withdrawing = state.holdReason === "withdraw-pending";
    const bound = this.#boundDestination(state);
    if (withdrawing && !bound && !state.prNumber) {
      this.#transition(state, {
        stage: "withdrawn",
        holdReason: null,
        reason: "operator-withdraw",
      });
      return;
    }
    if (!this.#config.enabled) throw new PublishError("publish-disabled");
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
    if (withdrawing) {
      await this.#withdraw(state, destination);
      return;
    }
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
    let pr: PublishPullRequest | null;
    try {
      const found =
        state.prNumber === null
          ? await provider.findPullRequest(
              destination,
              candidate.candidateCommit,
              0,
              taskLookup,
            )
          : { number: state.prNumber };
      pr = found
        ? await provider.readPullRequest(
            destination,
            found.number,
            detailOptions,
          )
        : null;
    } catch (error) {
      if (
        error instanceof PublishError &&
        error.code === "publish-destination-changed"
      ) {
        this.#hold(state, "pr-closed");
        return;
      }
      throw error;
    }
    const main = await provider.remoteHead({ ...destination, branch: base });
    if (!main) throw new PublishError("publish-poll-failed");
    if (pr && (state.stage === "merge-queue" || pr.state !== "open")) {
      if (
        pr.state === "open" &&
        pr.head === candidate.candidateCommit &&
        (await provider.remoteHead(destination)) !== candidate.candidateCommit
      ) {
        this.#hold(state, "pr-closed");
        return;
      }
      await this.#observe(task, candidate, destination, pr, main);
      if (
        state.stage === "merge-queue" &&
        pr.state === "open" &&
        pr.head === state.candidateCommit &&
        pr.autoMerge === "off" &&
        main !== state.baseMainCommit
      )
        await this.#rebase(candidate, destination, main);
      return;
    }
    if (state.stage === "merge-queue") {
      this.#hold(state, "pr-closed");
      return;
    }
    if (
      pr &&
      (pr.autoMerge !== "off" ||
        (pr.head !== candidate.candidateCommit &&
          !this.#wasPushed(state, pr.head)))
    ) {
      this.#hold(state, "pr-closed");
      return;
    }
    const remoteHead = await provider.remoteHead(destination);
    const currentBase = main === state.baseMainCommit;
    if (
      this.#reconcilePublish(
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
    await this.#publish(task, candidate, destination, pr, remoteHead);
  }

  #published(state: Candidate) {
    return this.#o.store.workflowRead(
      (db) =>
        !!db
          .query(
            `SELECT 1 FROM events WHERE subject_id = ? AND kind = 'task.publish-ready'
       AND json_extract(data, '$.head') = ? AND json_extract(data, '$.base') = ?
       AND json_extract(data, '$.number') = ?`,
          )
          .get(
            state.taskId,
            state.candidateCommit,
            state.baseMainCommit,
            state.prNumber,
          ),
    );
  }

  #recordPr(
    state: Candidate,
    pr: PublishPullRequest,
    ready: boolean,
    record?: (audit: WorkflowAudit) => void,
  ) {
    this.#transition(
      state,
      {
        stage: state.stage,
        reason: ready ? "pr-opened" : "pr-reconciled",
        prNumber: pr.number,
      },
      (audit) => {
        record?.(audit);
        if (ready)
          audit.append("task.publish-ready", "task", state.taskId, {
            number: pr.number,
            head: pr.head,
            base: state.baseMainCommit,
          });
      },
    );
  }

  #reconcilePublish(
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
    if (pr.head !== head || !pr.contentDigest || !op.intended()) {
      if (creating) this.#hold(state, "pr-closed");
      return creating;
    }
    if (remoteHead !== head) {
      this.#hold(state, "publish-remote-head-changed");
      return true;
    }
    const evidence = { number: pr.number, state: pr.state, remoteHead: head };
    if (!currentBase && !creating) {
      if (!op.finished()) op.result(evidence);
      return false;
    }
    if (this.#published(state)) return false;
    this.#recordPr(state, pr, currentBase, (audit) => {
      if (!op.finished()) op.result(evidence, audit);
    });
    return true;
  }

  async #observe(
    task: Task,
    state: Candidate,
    destination: PublishDestination,
    pr: PublishPullRequest,
    main: string,
  ) {
    const approval = this.#o.store.workflowRead((db) =>
      v2MergeApproval(db, state),
    );
    if (
      pr.state === "open" &&
      pr.head === state.candidateCommit &&
      pr.autoMerge === "off"
    ) {
      if (approval && !approval.ready && main === state.baseMainCommit) {
        // A fresh observation of an open PR after the durable human decision
        // establishes approval-before-merge without comparing clocks.
        this.#write(state, (audit) => {
          audit.append("task.merge-ready", "task", state.taskId, {
            approvalId: approval.id,
            number: pr.number,
            head: pr.head,
            base: main,
          });
        });
      }
      return;
    }
    // GitHub advances the base ref as part of a merge. The merge's first
    // parent proves which main was current when it integrated the PR.
    const merged =
      approval?.ready === 1 &&
      pr.state === "merged" &&
      state.prNumber === pr.number &&
      pr.head === state.candidateCommit &&
      pr.mergeBase === state.baseMainCommit &&
      !!pr.mergeCommit &&
      (pr.mergeCommit === main ||
        (await this.#o.provider.containsCommit?.(
          destination,
          pr.mergeCommit,
          main,
        )) === true);
    const operation = this.#operation(state, destination, "observe-merge", {
      number: pr.number,
    });
    operation.authorize();
    const result = merged
      ? decide(state, { type: "pr-merged" }, task.content.budgets)
      : null;
    this.#transition(
      state,
      {
        stage: result?.stage ?? state.stage,
        reason: merged ? "pr-merged" : "pr-closed",
        holdReason: merged ? null : "pr-closed",
      },
      (audit) =>
        operation.result(
          {
            number: pr.number,
            remoteHead: pr.head,
            state: pr.state,
            main,
            mergedAt: pr.mergedAt ?? null,
            mergeBase: pr.mergeBase ?? null,
            mergeCommit: pr.mergeCommit ?? null,
          },
          audit,
        ),
    );
  }

  async #publish(
    task: Task,
    state: Candidate,
    destination: PublishDestination,
    pr: PublishPullRequest | null,
    remoteHead: string | null,
  ) {
    const { provider, git } = this.#o;
    const head = state.candidateCommit;
    const push = this.#operation(state, destination, "push");
    const previous = this.#lastPush(state);
    if (remoteHead !== previous) {
      this.#hold(state, "publish-remote-head-changed");
      return;
    }
    if (pr?.head === head && remoteHead === head && this.#published(state))
      return;
    const { title, body } = await this.#prText(task, state);
    const content = pullRequestContentDigest(title, body);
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
      if (pr.state !== "open" || !provider.updatePullRequest)
        throw new PublishError("publish-destination-changed");
      // Observe the branch update at GitHub before changing PR metadata.
      pr = await provider.readPullRequest(
        destination,
        pr.number,
        detailOptions,
      );
      if (
        pr.state === "open" &&
        pr.head !== head &&
        this.#wasPushed(state, pr.head)
      )
        throw new PublishError("publish-pr-failed");
      if (pr.state !== "open" || pr.head !== head || pr.autoMerge !== "off") {
        this.#hold(state, "pr-closed");
        return;
      }
      if (pr.contentDigest !== content) {
        update.authorize();
        await provider.updatePullRequest(destination, pr.number, title, body);
        pr = await provider.readPullRequest(
          destination,
          pr.number,
          detailOptions,
        );
      }
      if (pr.state !== "open" || pr.head !== head || pr.autoMerge !== "off") {
        this.#hold(state, "pr-closed");
        return;
      }
      if (pr.contentDigest !== content)
        throw new PublishError("publish-pr-failed");
      update.result({
        number: pr.number,
        state: pr.state,
        remoteHead: pr.head,
      });
    }
    if (pr.state !== "open" || pr.head !== head || pr.autoMerge !== "off") {
      this.#hold(state, "pr-closed");
      return;
    }
    if (pr.contentDigest !== content)
      throw new PublishError("publish-pr-failed");
    const { number } = pr;
    this.#recordPr(
      state,
      pr,
      true,
      state.prNumber === null
        ? (audit) =>
            create.result({ number, state: "open", remoteHead: head }, audit)
        : undefined,
    );
  }

  async #prText(task: Task, state: Candidate) {
    const subject = await this.#o.git.screen(state, this.#scan);
    const check = this.#o.store.workflowRead((db) =>
      db
        .query<{ status: string; result: string | null }>(
          `SELECT status, result_json AS result FROM check_runs WHERE task_id = ? AND commit_oid = ?
       AND check_name = 'verification' AND status = 'passed' ORDER BY rowid DESC LIMIT 1`,
        )
        .get(task.id, state.candidateCommit),
    );
    if (!check) throw new PublishError("publish-not-ready");
    const { title: taskTitle, description, acceptance } = task.content;
    let title = display(subject);
    if (!validCommitSubject(title, this.#o.commits ?? defaultCommits)) {
      if (this.#o.commits) throw new PublishError("publish-invalid-title");
      const summary = display(taskTitle).replace(/\s+/gu, " ").trim();
      title = `chore: ${Array.from(summary).slice(0, 65).join("").trimEnd() || task.ref}`;
    }
    const body = [
      `## Task ${task.ref}\n\n${display(taskTitle)}\n\n${display(description)}`,
      `## Acceptance criteria\n\n${acceptance.map((line) => `- ${display(line)}`).join("\n")}`,
      `## Verification\n\n${check.status} at \`${state.candidateCommit}\`\n\n${display(check.result ?? "")}`,
    ].join("\n\n");
    await screen(
      this.#scan,
      subject,
      title,
      taskTitle,
      description,
      ...acceptance,
      check.result ?? "",
      body,
    );
    return { title, body };
  }

  async #rebase(
    state: Candidate,
    destination: PublishDestination,
    main: string,
  ) {
    const { provider, git, store } = this.#o;
    const refresh = this.#operation(state, destination, "refresh-base", {
      onto: main,
    });
    const repository = await git.repository(state);
    await provider.ensureReviewBase(
      { ...destination, branch: destination.base },
      repository,
      main,
      refresh.authorize,
    );
    const rebase = this.#operation(state, destination, "rebase", {
      onto: main,
    });
    const result = await git.rebase(state, main, rebase.authorize);
    if (result.result === "empty" || result.result === "already-applied") {
      this.#hold(state, "rebase-empty");
      return;
    }
    const clean = result.result === "clean";
    if (!clean) await screen(this.#scan, ...result.files);
    if (clean && !result.digest) throw new PublishError("publish-stale-head");
    const changed = store.workflowWrite((db, audit) => {
      if (
        v2Task(db, state.taskId)?.revision !== state.revision ||
        store.hostCheckJob()
      )
        return null;
      const reruns =
        db
          .query<{ count: number }>(
            `SELECT count(*) AS count FROM events WHERE subject_id = ?1 AND kind = 'task.base-updated'
         AND json_extract(data, '$.head') IS NOT NULL AND rowid > coalesce((
           SELECT max(rowid) FROM events WHERE subject_id = ?1 AND kind = 'task.stage-changed'
             AND json_extract(data, '$.to') = 'implement'), 0)`,
          )
          .get(state.taskId)!.count + 1;
      if (!clean)
        recordCollision(db, audit, {
          taskId: state.taskId,
          baseMainCommit: state.baseMainCommit,
          ontoMainCommit: main,
          candidateCommit: state.candidateCommit,
          files: result.files,
        });
      const head = clean ? result.rebasedCommit : null;
      audit.append("task.base-updated", "task", state.taskId, {
        previousBase: state.baseMainCommit,
        base: main,
        head,
        consecutiveReruns: clean ? reruns : 0,
      });
      rebase.result({ base: main, head }, audit);
      return transitionV2Task(db, audit, state.taskId, state.revision, {
        stage: clean ? "check" : "implement",
        reason: clean ? "clean-rebase" : "rebase-collision",
        holdReason: clean && reruns >= 3 ? "clean-rebase-limit" : null,
        baseMainCommit: main,
        candidateCommit: head,
        candidateDigest: clean ? result.digest! : null,
        patchId: clean ? result.patchIdAfter : null,
        journalAttempt: state.journalAttempt + 1,
        collisions: state.collisions + Number(!clean),
      });
    });
    if (changed) this.#o.wakeConductor?.();
  }

  async #withdraw(state: V2Task, destination: PublishDestination) {
    const { provider, store } = this.#o;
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
      this.#transition(state, {
        stage: "withdrawn",
        reason: "operator-withdraw",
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
    if (pr.state === "merged" || !trusted) {
      this.#hold(state, "pr-closed");
      return;
    }
    const { number } = pr;
    const close = this.#operation(state, destination, "close-pr", {
      number,
      remoteHead: pr.head,
    });
    if (pr.state === "open") {
      if ((await provider.remoteHead(destination)) !== head) {
        this.#hold(state, "pr-closed");
        return;
      }
      close.authorize();
      await provider.closePullRequest(destination, number);
      pr = await provider.readPullRequest(destination, number, detailOptions);
    }
    if (pr.state === "merged" || pr.head !== head) {
      this.#hold(state, "pr-closed");
      return;
    }
    if (pr.state !== "closed")
      throw new PublishError("publish-close-unconfirmed");
    this.#transition(
      state,
      {
        stage: "withdrawn",
        reason: "operator-withdraw",
        holdReason: null,
        prNumber: number,
      },
      (audit) =>
        close.result({ number, state: pr.state, remoteHead: pr.head }, audit),
    );
  }
}
