# Local orchestrator

Status: proposed (2026-11-23). See [ADR 0001](adr-0001-local-orchestrator.md).

Stage 1 evidence is recorded in the [Concierge PoC](front-poc.md) and the
[Concierge live runs](stage1-live.md).
The [Stage 2–3 live runs](stage23-live.md) cover Task decomposition,
execution, review, integration, and branch export.

| Stage | Content                                                                                                         |
| ----- | --------------------------------------------------------------------------------------------------------------- |
| 1     | Concierge (VM, vsock, read-only mount, session continuation), Planner, approval CLI, Goal and Task registration |
| 2     | Executor and Reviewer on the existing Worker and Reviewer paths, plus the distributed tests in D8               |
| 3     | Integration and the full end-to-end cycle. Start dagq-lite development on it.                                   |
| 4     | Researcher with public-internet policy, and replanning                                                          |

- Start an audited Concierge session in a VM with a read-only, host-refreshed base snapshot at `/repo/current` and Host API access over vsock, and resume it with `--continue`.
- From the Concierge, draft Goal and Task proposals for human review. The Planner starts automatically once the Goal is approved and its Goal dependencies are satisfied. Planner Tasks follow scope and delegation rules.
- Approve or reject eligible proposals from the workplace panel. With the operator CLI, confirm by typing the first 12 hex digits of the digest and list recorded audit events with `events`.

## Workflow v2 Task pull requests

- [ADR 0007: 保留を人の手前で引き取る当番を置く（draft）](adr-0007-on-call-tier.md)
- [ADR 0008: 修正を Workplace に早く入れる（draft）](adr-0008-faster-workplace-deploy.md)

Enable v2 in the target's private `local.json` with `"workflow": "v2"`
and `"publish": { "enabled": true }`. Configure a verification suite before
starting Workplace. A Goal keeps the workflow it received at registration.

Workplace publishes one PR per Task after verification and AI review. The
operator can use `task-review <task> approve`, `task-review <task> revise --note-file <path>`,
or `task-review <task> withdraw` in a terminal. `task-resume <task>` retries a
held Task. Workplace clients can use `task.review` with the Task revision from
`task.get`. The review inbox item appears when the PR is ready for review.
Choose **承認してマージ** in Workplace or run
`task-review <task> approve --merge squash` to approve the candidate and
authorize the host to merge it. With **承認のみ** or an existing approval,
wait for `workflow.wait.waitingFor: "human-merge"`, then use
`task-merge <task> squash`, call `task.merge` with the current revision and
`reviewDigest` from `task.get`, or merge the linked PR on GitHub. API clients
also include that digest when approving with a merge method. Both paths
support squash and merge commits. An explicitly authorized Task displays
`host-merge`. An automatically authorized Task displays `merge-queue`. The
Task displays `remote-checks` or `merge-fence` with a deadline
while waiting for GitHub's merge conditions or another merge on the same base. Existing approvals remain valid
when their evidence matches, and still require a separate merge authorization
for the host path when the Goal switch is off.

A v2 Goal starts with auto-merge off. Use the Goal's delivery settings in
Workplace or `agent-bootstrap set-auto-merge <goal> squash` in a terminal to
turn it on. The default `review.autoMerge.mode` of `human-only` keeps review
with the operator, even when the host merges automatically after approval.
Set `"review": { "autoMerge": { "mode": "ai-tier" } }` in the target's private
`local.json` to allow rule approval for eligible Tasks when the Goal switch
is on. Automatic merges require verified strict protection on the base.
Sampling for rule-approved merges defaults to 0.
[Rules, settings, and upgrade behavior](running.md#configure-v2-review-tiers-and-auto-merge)

The host rechecks the approved head and base before each send. GitHub enforces
the expected head and can enforce that the branch stays current with main
through **Require branches to be up to date before merging**. The host
records whether it could verify that server-side base enforcement. A merge
performed directly on GitHub still needs to use the reviewed head and current
base for Workplace to recognize it.

If the base moves, Workplace repeats Check on the rebased candidate. A
clean rebase can carry a rule approval when the patch ID, Check and review
versions, Goal setting revision, and AI tier still match. A human approval can carry after Check and AI review pass
and the approval still satisfies the carry-over rules. A clean-rebase
rerun spends one Task recovery attempt. The third consecutive rerun
notifies the operator and gives the Task merge-queue priority. An exhausted
budget holds as `task-budget`. The host records the conflicting paths for each
collision. Workplace shows a `collision-limit` hold at three cumulative
collisions on the same Task, including collisions during human review.
The first two collisions return the Task to implementation. At the hold,
choose **main に合わせて作り直す** or run `task-review <task> rebuild` to
start the Executor from the latest main and keep the collision count. The new
candidate goes through human review again, including in `ai-tier` mode.
For a hold during human review or in the merge queue, **再開**
(`task-resume <task>`) retries rebase once with the current candidate.
Another collision returns the Task to the same hold. If Investigator applies
the hold to a failure during implementation, Check, or AI review, **再開**
retries the stage that stopped. If the rebuild is still waiting to pin its
base, **再開** retries obtaining the latest main first.

Workplace watches an existing PR even while its Task is back in
implementation or verification. A closed PR, an untrusted head, or armed
auto-merge puts the Task on hold. If Git and GitHub disagree
about an open PR's head, Workplace retries before holding the Task.

If the diff is empty or already on main, Workplace records the result,
withdraws the Task, and closes its PR with a comment and an informational
inbox link. The Goal continues through normal planning and completion
evaluation. Resume a legacy `rebase-empty` or `clean-rebase-limit` hold to
use the current behavior.

Changes to the Check configuration, grading inputs, or review rules
invalidate approval. The host records the change and returns the Task to
Check or AI review as appropriate. Resume a legacy `approval-stale` hold to
refresh its evidence and reviews.

A merge that Workplace cannot bind to the approval goes on hold as
`merged-unbound`. After checking the recorded merge evidence, use
`task-review <task> accept-merged` to complete the Task or
`task-review <task> close-as-withdrawn` to withdraw it. A normal withdrawal
waits for Workplace to confirm that the PR is closed.

Workplace checks remote state before retrying interrupted publish operations.
An unresolved merge, publish, or close operation goes on hold after ten
minutes of failed reconciliation. The operator can resume it after investigating.
Goals with a pending Task proposal or only withdrawn Tasks appear in operator
attention.

A Concierge session with a pending drain closes when its runner finishes.
After a crash, Workplace can recover a scheduler session whose recorded owner
has exited and whose VM reservations and volume leases are clear. When
Workplace needs an operator confirmation, confirm the old launcher stopped
and run `agent-bootstrap reconcile` with the same target. See
[Recover after a crash](running.md#recover-after-a-crash) for the procedure
when resources remain.
