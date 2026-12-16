# Activity, refs, and operator actions

Goal and Task responses include `ref` such as `G12` or `G12-3`. The
operator's Goal and Task lookups and mutations accept a UUID or a
case-insensitive ref. Returned refs use uppercase. Inbox subjects, problems,
and decision history expose the matching `goalRef` and `taskRef` where
available. The `ref` on a Task proposal identifies its parent Goal. On
an integration proposal it identifies the Task. A Goal proposal acquires a
ref on approval.

## Activity

Send `activity.get` with empty params. A response can look like this.

```json
{
  "running": [
    {
      "id": "f47b61f7-0bd6-4d23-a739-d14e0772784a",
      "status": "running",
      "actor": "Executor",
      "mode": "task",
      "goalId": "9b80ddc3-9ac4-44f1-a8f0-007f86925f33",
      "goalRef": "G12",
      "goalTitle": "Prepare release notes",
      "taskId": "f59767ea-c19b-405b-8b1a-6b237eb114cd",
      "taskRef": "G12-3",
      "taskTitle": "Review the changelog",
      "startedAt": "2026-11-26T04:00:00.000Z",
      "slow": null
    }
  ],
  "queued": [],
  "queuedCount": 0,
  "yourTurn": 1
}
```

`running` includes every running execution. Each row can have null Goal
and Task fields when the execution has no corresponding subject.
`queued` lists queued executions in creation order, followed by registered
Tasks in active Goals in registration order. A Task with a queued or
running execution appears only as that execution. Dependency and runtime
availability still affect when a registered Task can start. Waiting rows
have a null `startedAt`. Their `status` is `queued` or `registered`, and
their `id` identifies the corresponding execution or Task.

Each running row has `slow: null` or `slow: { elapsedMs, typicalMs, reason }`.
Elapsed time starts at the recorded execution start. Task summaries and
details expose the same field. When a Task has several running
executions, the first slow one by start time is shown, else the latest. Goal summaries
and details add `executionId`, `taskId`, and `taskRef` to the first slow
execution by start time. Task fields can be null. `slowCount` counts all
slow running executions on the Goal.

The baseline reads the 20 newest successful executions from the same
target store, actor, and mode, by execution row ID. Samples count only
with valid timestamps, a non-negative duration, and a finish time within
the last 30 days. At least five counted samples are required. `typicalMs` is the
median duration, rounded to the nearest millisecond. A partial index on
successful executions by actor and mode bounds this lookup to 20 rows.
The store creates it when it opens, without a schema version change.

`longer-than-usual` applies when elapsed time exceeds both twice the
median and the median plus ten minutes. `near-timeout` applies when
elapsed time exceeds 80% of a known timeout. The earlier threshold wins,
with ties reported as `longer-than-usual`. `typicalMs` is null when a
near-timeout caution has fewer than five valid samples.

Executor Task runs and Reviewer Task reviews use the lower of the
stored Task execution budget and the 3,600,000 ms Task command ceiling.
That limit
bounds the actor command only, so its clock starts at the later of the
execution start and the execution's latest `environment.finished` event.
No near-timeout applies while the latest environment event is
`environment.started`. Sandbox start and workspace copy after the
environment step still count toward the command clock. A layered build
records events per layer, so between layers the clock can start early
for a moment and a near-timeout caution can appear early. Planner and
approval Reviewer limits depend on runner configuration. Verification
limits depend on the configured verification command. The store cannot
reliably recover those limits.

Caution is informational and triggers no automatic action. It leaves
`turn`, `nextAction`, and `yourTurn` unchanged. While the Workplace is
visible, the panel refreshes activity and the current view every five
seconds. A caution can appear as time passes without an
`activity.changed` notification.

`yourTurn` counts each Goal in the Workplace **あなたの番** group once,
plus each pending human decision or check on the default `inbox.list` page
whose Goal is absent from that group. This includes items with no Goal and
items whose Goal falls outside the Goal list limit. A decision on a Goal in
**あなたの番** is included in that Goal's count. Decisions awaiting an AI
answer are excluded. Each grouped problem from `problem.list` with no Goal
also counts once. Pending, queued, and running automatic decomposition
belong to **AI の番**. Retryable decomposition contributes one Goal to
**あなたの番**, and so does a Goal with `empty-decomposition`. Marking an
item seen keeps it in the count.

Send `activity.subscribe` with empty params before the first
`activity.get`. The host acknowledges with `{"subscribed":true}` and
sends `{"method":"activity.changed","params":{}}` when it sees a newer
activity-relevant audit event, a change in the pending self-test count, or
visible inbox history expiring at the one-week cutoff. Relevant events
include execution queue, start, and finish events, decomposition block and
retry events, and Goal or Task registration and status changes. Fetch
`activity.get` again on notification and resubscribe after reconnecting.
Several transitions can share one notification. The inbox watcher still sends
its item-level changes.

## Goal turn

Goal summaries and details include a structured `turn` object such as
`{"owner":"human","reason":{"kind":"approvals","count":2}}`. Evaluate
the following rules from top to bottom. The `decomposition` field reports
`executionId`, `status`, `blockedReason`, and `retryable` for automatic
decomposition. Legacy Goals without an intent have `decomposition: null`.

| Owner     | Reason                                                                 | Condition                                                                                                                      |
| --------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `human`   | `retry-decomposition`                                                  | The Goal has retryable automatic decomposition after an enqueue failure, failed run, timeout, or interrupted run.              |
| `human`   | `approvals` with `count`                                               | An unresolved proposal for the Goal accepts an operator answer.                                                                |
| `stopped` | `cancelled` or `failed` with `taskRef` and `code`                      | The Goal is cancelled or a Task has failed. The first failed Task in registration order supplies the reason.                   |
| `ai`      | `decomposing`                                                          | Automatic decomposition is pending on an empty Goal or its Planner execution is queued or running.                             |
| `ai`      | `planning`, `running` with `actor` and nullable `taskRef`, or `queued` | First running execution, then a running Task between executions, then queued work or a Task awaiting integration.              |
| `ai`      | `queued`                                                               | An active Goal has no Tasks and a pending Task-registration proposal that only an AI answerer may answer.                      |
| `human`   | `empty-decomposition`                                                  | An active Goal has no Tasks, a successful Planner execution, and no pending Task-registration proposals.                       |
| `idle`    | `not-planned`                                                          | An active Goal has no decomposition intent, no Tasks, and no queued, running, or successful Planner execution.                 |
| `done`    | `exportable` or `completed`                                            | The Goal is complete or all its registered Tasks have succeeded. A recorded base or integrated head makes the Goal exportable. |
| `idle`    | `idle`                                                                 | The Goal has no current work or earlier condition.                                                                             |

Even while other Tasks run, a failed Task makes the Goal turn `stopped`
when no approval takes precedence. A human must act on the failure.
`turn` is derived from store state and does not write a Goal status.

The Workplace Goal list groups Goals by `nextAction` when present.
The field identifies the operator action or outside wait and carries any
proposal, Task, and action eligibility needed by the panel. The panel keeps
cancelled Goals in the completed group and displays `lastTask`, selected by
the latest Task status event. `decomposing` places the Goal in **AI の番**
with “Task に分けています”. `retry-decomposition` places it in **あなたの番**
with “Task 分割を再試行”. `empty-decomposition` places it in **あなたの番**
with a “Concierge に Task 分割を頼む” draft button, because the Planner
finished without leaving a Task, for example after every proposed Task was
rejected. This also covers legacy planned Goals. It reverses the earlier rule
that automatic decomposition gives the operator a turn only when retry is
available. The Concierge planning draft is available for legacy Goals with
`not-planned`. Concierge continues to use `turn.owner`.

Goal detail includes `hostCheckBlock` when a blocked host check belongs to
that Goal, with the affected Task ID, ref, and status. A registered Task
summary includes `waitingFor` when prerequisites remain. Entries contain
Task refs or `null` when a ref is unavailable.

Task detail includes `hostCheckCarryOvers` when the journal has
`host-check.carried-over` events for the Task. Each entry identifies the
new proposal, the source proposal and human approval, and the original
approval time and answerer. `changedPaths` lists files changed since the
source candidate, including paths outside the check's triggers. The list
is sorted and bounded, with `truncated: true` when paths are omitted.
Task detail also limits the combined path payload for the operator
transport.
A carried-over run's `host-check.started` event also includes
`carriedOverFrom` with the source proposal ID.

For a carried-over host-check proposal, `proposal.get` includes
`carriedOver` with `sourceProposalId`, `sourceApprovalId`, `approvedAt`,
and `approver`.

`activity.get` includes `queuedAt` when an execution's enqueue time or a
Task's registration or retry time is available. Registered Task rows also
include `waitingFor` when prerequisites remain. The 「いま」 popover uses
these fields to show queue age and unmet dependencies.

## Workflow v2 read models

For a v2 Goal, `goal.get` Task summaries, `task.list`, and `task.get`
include `workflowVersion: "v2"` from the persisted Goal stamp, even when the
Task has no stage record. `problem.list` uses the same stamp for Goal and
Task problems. When a stage record is available, Task summaries and details
include the current `workflowStage`. The display `status` is `running` in
`plan`, `implement`, `check`, and `ai-review`, `awaiting-integration` in
`human-review` and `merge-queue`, `succeeded` in `done`, and `cancelled` in
`withdrawn`. The display `stage` uses the corresponding operator stages.
In Task summaries and detail, `workflowHoldReason` is null until a hold is set.
Workplace shows a held Task as the operator's turn. An active Goal with held
Tasks has a human-owned turn with reason `task-held` and the held Task count.
Goal progress counts unheld Tasks in the first four stages under `running`
and unheld Tasks in `human-review` and `merge-queue` under `awaitingIntegration`.
While an active v2 Goal is between batches and the Planner is due to
replan, its turn is AI-owned with reason `planning`. Goal publishing in
`goal.list` and `goal.get` reports `publish.taskPullRequests: true` and
`publish.autoMerge: "off"` for v2.

For v2 subjects, `task.get`, `problem.list`, and failed `nextAction.task`
entries omit the legacy retry, withdrawal, and replacement eligibility and
replacement draft fields. Use the v2 Task review actions for the current
revision. The v1 records remain readable as history. A legacy Goal retains its saved status
and reports `turn.reason.kind: "v1-history"`（v1 の履歴）. Its Tasks
and proposals are excluded from current activity and decision counts.

In `task.get`, v2 executions with code `needs-scope` or `no-changes` omit
the per-execution `next` string. `goal.get` returns `decomposition: null`
for v2, with no v1 decomposition details. On a v2 Goal with
`nextAction.kind: "dependency-cancelled"`, `nextAction` omits `discard`,
and the Goal omits `discardWithoutPr`. Use the v2 Goal and dependency
actions for that state.

`inbox.list` omits legacy `integration`, `pr-merge`, and `pr-auto-merge`
items for v2 Goals. The [workflow v1 diagnostic][v1-diagnostic] shows any
legacy records still stored under a v2 Goal.

`problem.list` includes one `legacy-records-on-v2` row per v2 Goal with a
legacy integration proposal, Goal publishing record, or Goal auto-merge
setting. The row carries the Goal ref and the fixed text
「v2 の Goal に旧い提案・PR の記録が残っている」. Workplace displays it in
the problem list without actions. It contributes only to the count of
records in that list. For a `done` or `cancelled` Goal, the row is omitted
when every recorded Goal PR is closed or merged, including when there are
no recorded PRs. The diagnosis still lists the stored evidence. A malformed
legacy record is skipped. The host logs 「形の合わない旧記録を N 件省略しました。」
with the count. If the legacy projection fails, the host logs
「v2 の Goal の旧記録を読み取れませんでした。」 and returns the ordinary problem rows.

[v1-diagnostic]: ../local-orchestrator/workflow-v1-removal-plan.md#切替前の診断と照合

In `task.get`, a merge-ready v2 Task reports `workflow.wait.waitingFor:
"human-merge"` with `nextAutomatic: null`, the `prNumber`, and `prUrl`
when available. While the host is still verifying approval and the current
base, the wait stays `merge-queue` with `nextAutomatic: "merge-queue-check"`.
A diagnosis appears in `workflow.diagnosis` while the hold it describes is current.

`inbox.list` includes `task-v2-review` when a Task's PR is ready for review
and `task-v2-merge` when the operator can merge it on GitHub. Both are action
items and can include a PR link. Each item is bound to the Task revision
and leaves the open inbox when the Task moves on or is held. The merge item
uses the host's recorded approval and merge-ready observation for that revision.

## Reviewer findings

For a `review-concern` failure, `goal.get` includes `reviewFindings` on
`nextAction.task` when `nextAction.kind` is `failed`. `task.get` includes it
on `failure`. `problem.list` includes it on unresolved `task-failed` items
whose `expectedRetries` matches the current Task attempt. Other failure
codes, resolved or stale problem items, and `goal.list` omit the field.

The value is `{ text: string, masked: boolean }`, `{ withheld: true }`, or
`null`. The latest execution for the Task must be a Reviewer execution with
the matching failure code and a stored answer. If there is no answer to
display, the value is `null`. For a JSON object with a non-empty string
`notes` field, including an object inside one Markdown code fence, the host
shows the notes. Otherwise it uses the answer as written. The host
normalizes and screens the findings, escapes terminal controls, and screens
the escaped text before returning it. It also screens the raw answer.
`masked: true` indicates that credential-like spans were replaced with
［伏せ字］. The host withholds otherwise clean findings if they exceed 16 KiB
after escaping, or a credential-like token is cut at the 4096-byte capture
limit. A match found only in the raw answer withholds the findings unless
masking the raw answer gives the same masked text; a match in a JSON
envelope always withholds. If the whole-response scan fails, the host
replaces findings text with `{ withheld: true }` and scans the response
again before sending it; `problem.list` rechecks with the configured scanner
only. These reads never return the stored `rawAnswer`
field. When no custom scanner is configured, `problem.list` uses the
built-in scanner only if the reply carries findings text.

## Operator actions

Each request uses the existing operator socket and bridge permissions.

The host still checks every confirmation phrase. Workplace does not ask
the operator to type it. After the preview, a single confirm button sends
the phrase and any `revision` exactly as the preview defined them. A
changed state still fails with `confirmation-mismatch` or a stale error,
and Workplace asks the operator to preview again. The CLI keeps its typed
TTY confirmations.

| Method                    | Example params                                                      | Success result                                                    |
| ------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `goal.retryDecomposition` | `{"id":"g12"}`                                                      | `{"id":"<uuid>"}`                                                 |
| `task.retry`              | `{"id":"g12-3","expectedRetries":1}`                                | `{"id":"<uuid>","ref":"G12-3","status":"registered","retries":2}` |
| `goal.discard`            | `{"id":"g12","confirm":"G12","expectedHead":null,"withoutPr":true}` | `{"id":"<uuid>","ref":"G12","status":"cancelled"}`                |
| `goal.closePrAndDiscard`  | `{"id":"g12","confirm":"<prActions.closeAndDiscard>"}`              | `{"id":"<uuid>","ref":"G12","status":"cancelled"}`                |
| `concierge.draft`         | `{"text":"Review the failed check"}`                                | `{"characters":23}`                                               |
| `concierge.newSession`    | `{}`                                                                | `{}`                                                              |

Decomposition retry requires an active Goal whose `decomposition.retryable`
is true. It resets the decomposition intent for the scheduler and requests
another automatic attempt.

`goal.closePr` closes an open PR and keeps its branch.
`goal.closePrAndDiscard` is available on the human operator socket and web
bridge. Pass the `prActions.closeAndDiscard` token from the Goal detail. It binds
the confirmation to the PR number and full head SHA. The host verifies and
closes the PR, deletes the Goal's remote branch with a lease, then discards the
Goal. If an error leaves the authorized operation pending, the action
returns `{"id":"<uuid>","ref":"G12","status":"closing","stage":"close-pr"}`.
The stage is `close-pr`, `delete-branch`, or `discard`. The host retries
from the recorded stage. Errors before authorization or after an abort
are returned as errors. For example, an unreadable PR before authorization
returns `goal-pr-state-unavailable`, and a PR still open after a successful
close command returns `publish-close-unconfirmed`.

Task retry requires a failed Task in a Goal that has not been cancelled, with
the retry count provided by the current Problem or Task detail. It records
`task.retried` with the operator channel (`cli` or `operator-ui`) and resets
the budget window in the same transaction. A changed count returns
`task-retry-changed`.

Workplace discard requires the exact uppercase Goal ref, the `head`, and
the `discardBinding` from `goal.get` when the operator previewed the action.
Send the binding as one top-level parameter, either `withoutPr: true` or
`expectedClosedPrNumber` with a positive integer. Missing or conflicting
bindings return `invalid-params`. The host returns `stale-confirmation` if
publishing has started for a no-PR binding or the recorded closed PR no
longer matches the supplied number.
Once publishing starts, Workplace offers discard only for a closed PR. The
host CLI `discard-goal` remains the path for an active Goal whose publish
started without a PR. Both that CLI path and closed-PR discard wait briefly
for the publisher lock. Retry `goal-busy` caused by lock contention. Once
the lock is held, a push marker left over from a failed or interrupted push
does not prevent CLI discard, and the remote branch is not deleted. A
closed-PR discard accepts a leftover auto-merge marker. The
`goal.discard-authorized` event records the leftover step as `pendingMutation`.
Pending PR creation and open or merged PRs return `goal-pr-open` without a
closed-PR binding. Close an open PR with `close-goal-pr <goalId>`, in
Workplace, or on GitHub before retrying. For a merged PR, let Workplace
record completion or use `complete-goal`. For pending PR creation, wait
for Workplace to reconcile it.

On confirmation with `expectedClosedPrNumber`, a running host check returns
`host-check-blocked` before any provider read. Otherwise the host reads the
PR again. A failed read returns `goal-pr-state-unavailable` and fails closed
with no override. Retry once GitHub is reachable and `gh` is authenticated.
A reopened or merged PR goes through normal PR observation, including
disarming auto-merge when review or an unexpected head requires it, and
returns `goal-pr-open`. If the provider returns a different PR number or
closed PR head, discard returns `stale-confirmation`. Workplace does not
watch for a PR reopened on GitHub after its Goal is discarded.

`problem.list` includes `goalDiscardable: true` when the stored Goal and PR
state allow a discard. `goal.get` supplies the binding only when the Goal is
eligible and its head is readable. The `head` is the current private branch
commit, or `null` if the branch is absent.
`goal.get` sets `headAvailable: true` in both cases. If the private repository
or ref cannot be read, Goal detail is still returned with `head: null` and
`headAvailable: false`. Discard returns `goal-head-unavailable` when it
cannot read the head, `goal-busy` for a busy Goal, or `stale-base` when the
expected head differs from the current head. The host writes
`goal.discard-authorized` before deleting the branch with a Git
compare-and-swap, then records the resulting cancellation. If the eligibility
recheck under the writer lock refuses the discard, the host makes a
best-effort `goal.discard-refused` audit entry with the error code and
operator origin. For a closed-PR discard, `goal.discard-authorized` includes
`observedPr` with the PR number, state, and head.

Export uses `goal.export` with `id`, `confirm`, and `expectedHead`.
When Goal detail is exportable and a preview is available, `goal.get`
includes `exportPreview` with `branch`, `from`, `to`, and a display name
for the launcher target. `from` is null when the local branch is absent.
The preview reads state without creating a ref or an audit event.
If the destination is checked out or has diverged, `goal.get` returns a
null preview and sets `exportBlockReason` to `branch-checked-out` or
`non-fast-forward`. A preview with equal `from` and `to` indicates that
the destination already points to the Goal head.

Submit the full `to` as `expectedHead` and send the same phrase as
the CLI invoked with the returned ref, for example
`export-goal-branch G12 123456789abc`. The host chooses the checkout from
the launch target. The confirmation binds the Goal head. On submission,
the host checks the current destination ref for a fast-forward and uses
that ref for the Git compare-and-swap. A changed Goal head or a stale
destination ref returns `stale-base`. A checked-out or divergent branch
returns the corresponding block reason. An export with equal `from` and
`to` returns `already-exported` without writing audit events. A cancelled Goal returns
`goal-inactive`, and a missing scanner returns `export-unavailable`.
After screening the Goal changes, the host records `goal.export-authorized`
before writing the local branch and `goal.exported` after it succeeds.
The receipt contains `id`, `ref`, `branch`, `from`, and `to`.

An eligible Goal with a newer local main has a `baseUpdatePreview` in
`goal.get`. Submit its full `from` and `to` commits to `goal.updateBase`
with the Goal `id` and a confirmation such as
`update-goal-base G12 123456789abc`. The host reuses the CLI eligibility
and ref checks. It records `goal.base-update-authorized` before applying
the update. For a Goal without a branch, `goal.get` can expose its
`planningCommit`. Updating that pin lapses pending Task-registration
proposals in the same transaction. A changed preview needs a fresh confirmation.

`environment.status` reports the target's environment and the current
Workplace build result. `environment.buildPreview` lists the destinations,
the first-use responsibility notice when applicable, and an opaque
confirmation bound to that preview. Pass the confirmation to
`environment.build`. Before starting the audited Provisioner, the host
records `environment.build-authorized` with the commit, key, allowed
host and port pairs, and whether the first-use notice was shown. The
panel refreshes status during and after the build. The operator can start the
build from Settings > Workplace.

`workplace.stopPreview` reports the running Task count and a revision
bound to the set of running Tasks. `workplace.stop` takes that revision
and the confirmation `Workplace を終える` from Settings > Workplace.
Once authorized, the launcher starts its graceful shutdown. The loopback
connection closes with an application code that tells the page the session
ended.

For the on-demand Concierge, `activity.get` includes
`concierge.nextStart` as `"resume"` or `"fresh"`. The resident Concierge
omits this field. The operator can call `concierge.newSession` to stop any
active turn, discard queued drafts with reason `new-session`, and start a
fresh conversation. The host records `concierge.new-session` before changing
the session, with no conversation or draft content. The resident Concierge
returns `concierge-new-session-unsupported`. An input owner can call
`concierge.resize` while the terminal is idle to set its size for the next start.

Draft requires input ownership and a ready or idle terminal. It strips
controls, format characters, and Unicode line separators, then takes up to
2,000 Unicode code points. An empty sanitized draft returns
`invalid-params`. The host commits `concierge.draft-authorized` with
the operator origin, sanitized character count, and SHA-256 digest of the
sanitized UTF-8 text. It then sends the sanitized text inside a
host-generated bracketed paste, without a line break or Enter.

## レビューの答え直しの確認

Workplace の「改善」にある「レビューの答え直し」には、最初の判定を読み取れず
答え直しの合格を受理した記録のうち、まだ確認されていない件数が表示されます。
Task 参照は新しい順に最大 50 件を表示し、同じ Task は一度だけ表示します。
一覧に収まらない Task の件数と、Task 参照を表示できない記録の件数も表示します。
「確認した」を押すと、表示中の集計に含まれる最後の記録までが確認済みになります。
一覧に表示されなかった分も含みます。
同じ時刻でもその後に追記された記録は残ります。確認の時刻と対象の記録は監査に残ります。

Workplace の private Operator socket（対象の状態ディレクトリの `operator/api.sock`）
から操作する場合は、まず `{"id":1,"method":"decision.humanHistory","params":{}}`
を一行で送り、応答の `result.acceptedUnknownVerdictThrough` を取得します。
確認した集計のその値を `through` に入れて
`{"id":2,"method":"decision.markReviewCorrectionsSeen","params":{"through":"<event ID>"}}`
を一行で送ります。成功時は `{"id":2,"result":{}}` が返ります。
この空の応答は、確認の印が保存されたか、すでにその記録まで確認済みであることを示します。
Operator socket は、この固定の応答を保存後のテキスト検査に通さず返します。
この操作は認証済みの Workplace bridge と Operator socket から利用でき、Concierge には公開されません。
