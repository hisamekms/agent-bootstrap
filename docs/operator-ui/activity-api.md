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
also counts once. Marking an item seen keeps it in the count.

Send `activity.subscribe` with empty params before the first
`activity.get`. The host acknowledges with `{"subscribed":true}` and
sends `{"method":"activity.changed","params":{}}` when it sees a newer
activity-relevant audit event, a change in the pending self-test count, or
visible inbox history expiring at the one-week cutoff. Relevant events
include execution queue, start, and finish events and Goal or Task
registration and status changes. Fetch
`activity.get` again on notification and resubscribe after reconnecting.
Several transitions can share one notification. The inbox watcher still sends
its item-level changes.

## Goal turn

Goal summaries and details include a structured `turn` object. Workplace
uses it with `nextAction` to show the current human decision, the Conductor's
progress, dependency waits, and holds.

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

The `task.get`, `problem.list`, and failed `nextAction.task`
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

| Method                 | Example params                                  | Use                                                                                   |
| ---------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| `task.review`          | `{"id":"G12-3","revision":4,"action":"resume"}` | Resume a held v2 Task. The current Task detail determines which review actions apply. |
| `goal.discard`         | `{"id":"G12","confirm":"G12"}`                  | Request discard of a v2 Goal and withdrawal of its remaining Tasks.                   |
| `concierge.draft`      | `{"text":"Review the failed check"}`            | Put a consultation in the Concierge terminal as a draft.                              |
| `concierge.newSession` | `{}`                                            | Start a new Concierge conversation.                                                   |

For a failed or held v2 Task, read its current revision and hold in `task.get`.
Use the Workplace Task controls to resume, request a revision, or withdraw
when the current state permits it. Earlier retry notes, replacement links,
and retirement records remain in Task history.

`activity.workflow` takes `{}` and returns up to 20 recent v2 activity
entries as `{kind, at, ref}`. Workplace shows these in the Workflow v2
section.

Calls to `task.retry`, `task.withdrawPreview`, `task.withdraw`,
`task.supersedePreview`, `task.supersede`, `task.setIntegrationPolicy`,
`goal.retryDecomposition`, `concierge.actions`, `concierge.stopActions`
and the retired Goal methods `goal.publish`, `goal.merge`, `goal.closePr`,
`goal.closePrAndDiscard`, `goal.completeAfterMerge`, `goal.export`, and
`goal.updateBase` return `workflow-v1-removed`
with a short message pointing to v2 Workplace actions and the CLI history
commands. The operator socket and bridge refuse these calls before parsing
their former action parameters. `goal.discard` and `goal.setAutoMerge`
accept v2 Goals and return the same refusal for a v1 Goal. The Goal PR
records remain available in history and through `doctor --workflow-v1`.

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
and the confirmation `Workplace を終える` from the header menu or Settings > Workplace.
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
