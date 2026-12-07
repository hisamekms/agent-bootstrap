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

Enable v2 in the target's private `local.json` with `"workflow": "v2"`
and `"publish": { "enabled": true }`. Configure a verification suite before
starting Workplace. A Goal keeps the workflow it received at registration.

Workplace publishes one PR per Task after verification and AI review. The
operator can use `task-review <task> approve`, `task-review <task> revise --note-file <path>`,
or `task-review <task> withdraw` in a terminal. `task-resume <task>` retries a
held Task. Workplace clients can use `task.review` with the Task revision from
`task.get`. The review inbox item appears when the PR is ready for review.
The operator must merge on GitHub. Wait for the merge inbox item or
`workflow.mergeReady` in `show <task>` or `task.get` before merging. Task
detail reports `workflow.wait.waitingFor: "human-merge"` and links to the PR
when its URL is available. That wait records that Workplace saw the matching
PR open on the current base after operator approval.
Allow squash merges and/or merge commits in the target GitHub repository.
Rebase merges can leave a Task on hold because Workplace cannot bind them to
the approved base and head. We recommend enabling GitHub branch protection's
“Require branches to be up to date before merging” setting.

If the base moves, Workplace restarts verification and both reviews on the
rebased candidate. The third consecutive clean rebase waits for the operator
before verification. A collision returns the Task to implementation and
records the conflicting paths. Workplace watches an existing PR even while
its Task is back in implementation or verification. A closed PR, an untrusted
head, or armed auto-merge puts the Task on hold. If Git and GitHub disagree
about an open PR's head, Workplace retries before holding the Task.

Changes to the Check configuration or review rules invalidate approval.
Resume an open PR held as `approval-stale` to get a new human approval after
a review-rule change. A Check configuration change restarts implementation so
the candidate passes scope assessment, verification, and both reviews under
the new configuration.

A merge that Workplace cannot bind to the approval goes on hold as
`merged-unbound`. After checking the recorded merge evidence, use
`task-review <task> accept-merged` to complete the Task or
`task-review <task> close-as-withdrawn` to withdraw it. A normal withdrawal
waits for Workplace to confirm that the PR is closed.

Workplace checks remote state before retrying interrupted publish operations.
An unresolved publish or close operation goes on hold after ten minutes of
failed reconciliation. The operator can resume it after investigating.
Goals with a pending Task proposal or only withdrawn Tasks appear in operator
attention.

A Concierge session with a pending drain closes when its runner finishes.
If the launcher exits before it can write the closing record, run the operator
CLI's `reconcile` command after verifying that the old launcher is stopped.
