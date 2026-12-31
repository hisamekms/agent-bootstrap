# Stage 2 Task execution

The Concierge launcher runs a single host-side actor queue. The host checks
for registered Executor Tasks when a Task registers, after a queued job
finishes, and on drain. While the Concierge session is active it also
checks the database once per second for operator decisions from another
process. A Task is eligible when its Goal is active, every Goal dependency
is done or released, and every Task dependency has succeeded. Planner
jobs, Executor and Reviewer runs, optional verification, and agent
approvals share one actor slot alongside the Concierge. Researcher is
unavailable. The host rejects new proposals and approvals that name it in a
Goal scope or as a Task actor. For existing Tasks, see
[Task recovery in Workplace](running.md#replace-a-task-with-a-wider-scope-or-withdraw-it).

Goals are designed and executed against the target's base: local `main`,
or the publish base on the remote when publish is enabled. The host
refreshes the Concierge's read-only snapshot while the session runs (see
[Start or resume](running.md#start-or-resume)) and records each commit in
the session row and a `session.snapshot` event.
Planner context for new Goals comes from the commit the Concierge sees. When planning
Tasks for an existing Goal, the Planner uses that Goal's pinned commit
even if the base has since advanced.

A Goal with declared dependencies defers its planning pin until the wait
ends. The host checks and pins the live base before queueing automatic
decomposition or claiming a Task. It uses the remote base branch when
publishing is enabled and local `main` otherwise. If the live base is
temporarily unavailable, or another error stops the pin, the host retries
that Goal with backoff and records a `goal.planning-pin-deferred` event
with the failure code once per backoff step. Decomposition and Tasks
remain pending without a failed attempt. If another writer pinned the Goal
first, the host uses that pin. A failed audit write still quarantines the
store writer, as for every audited write. Without publishing, a
dependency never reaches done, so releasing it (**依存を外す**) is the only
way to proceed.

The overlap warning on Goal and Task proposals is best-effort. It checks
at most 64 paths per other Goal and lists at most 16 Goals.

On the first eligible Task, the host imports the pinned commit into
`.local/local-orchestrator/repository.git`, records it as the Goal's
`baseCommit` and creates `lo/goal-<first 8 hex of goalId>`. Use
`show <goalId>` or `get_goal` to see the base. A Goal created before
commit tracking uses its existing branch if present, or the session's
snapshot when the host first plans or runs a Task for it. Once the Goal
base is imported, the Planner can read it from the private repository.
The bare repository keeps the existing Git integration adapter's strict
configuration checks and the host-pinned candidates. It uses only local objects. The per-Task
integration journal lives under `integrations/<taskId>/`. Each operator
retry uses a fresh journal in `integrations/<taskId>/retry-<number>/`.
Host staging lives under `worktrees/` alongside the database.

Repository initialization cleanup removes only old directories that still
have the private mode and owner expected for an initializer. A race can leave
a directory that Git recreated with mode `0755`, either at
`.repository-XXXXXX` or, if a concurrent cleanup had already moved it, at
`.repository-XXXXXX.removing-YYYYYY`. Cleanup deliberately
does not claim or remove those directories because their ownership cannot be
established. They are inert leftovers: they are not `repository.git`, are not
used by Git integration, and do not block creation of a fresh private staging
directory. They can be removed manually by the operator after inspection.

The Executor uses the existing Worker plan in tree mode. The Task title,
description, acceptance criteria, Task paths and Goal paths travel as the
read-only file `/review/task-fields.txt`, never as a host argument. The
guest prepends the file to the user message of the Worker and the
Reviewer, so Task data stays in layer 5. The host screens the file for
credentials before delivery. Task registration screens the Task text
first: the built-in check always runs, and a configured scanner adds its
patterns. Goal drafts keep the configured-scanner screen only. A
Planner batch with a match fails with `credential-leak` before any Task
registers, so the decomposition stays retryable. The Concierge
`draft_task` and `draft_supersede` tools return `credential-leak`, and
an operator supersede returns `scope-grant-credential`. No refusal
echoes the value. The prompt argument holds only host
instructions and the commit convention. The guest joins the file with
the other inlined inputs into one argument, which Linux bounds at 128 KiB;
a larger sum fails in the guest. Task fields over 96 KiB fail before the
run with `prompt-too-large`, as does a prompt over the 8192-character
Microsandbox argument bound. The host rejects a Task draft above 64 KiB
of title, description, acceptance and paths with `task-constraints`, and
Planner answers are bounded at 64 KiB, so new Tasks fail at drafting
rather than just before a run. The Planner contract asks for about 3000
characters of description and of acceptance criteria. Larger Tasks still
run; the `task.registered` and `task.auto-registered` events record their
sizes, with `overGuideline` when they exceed the guidance. The host compares the candidate to the pinned base
before starting verification or review. A path ending in `/` grants
descendants and other paths grant an exact match. Include the trailing `/`
when drafting a Task that names a directory. A changed symlink's
normalized target must fit the Task's paths when resolved from the link's
directory. A path rejection records `path-violation` and can start a
revision. Verification failures and Reviewer requests for changes share
the same retry budget, capped at six revisions. Every Executor Task
that reaches review uses an automatic Reviewer run. Planners may mention
review in acceptance criteria and can create Executor Tasks.

The Reviewer gets the Task fields file as data and reads the candidate diff
and message in `/review/`. Its prompt ends with the JSON answer contract
and asks for at most 1500 characters of revision notes. The host accepts
Claude result text enclosed in a single plain or JSON Markdown fence.
Prose around the verdict yields a concern. The shared byte limit for
review notes still applies. Review concerns and unparseable agent approval
verdicts retain the first 4 KiB of available raw answer text on a UTF-8
boundary in the execution result.

Host callers can provide a verification suite to `startConcierge`. The
stock launcher reads the selected target’s [verification configuration](running.md#configure-verification-for-the-target). Each Worker,
verification and Reviewer run uses its SQLite execution ID as the
TrustedHost invocation ID. SQLite records the verification suite under
actor `Reviewer` in mode `verification`. TrustedHost uses its own
credential-free Verification role. Only an immediately preceding
pre-review verification pass for the same pin allows review to proceed.
An interrupted integration stays terminal.

Token budgets are advisory as of the 2026-11-23 operator decision. The
host enforces time and retry limits and will revisit token enforcement
when enough real usage data is available. The Planner records
`maxTokens` for comparison and suggests about 60,000 budgeted tokens for
one Executor and Reviewer pair, with more for revisions and agent approval.

The host computes budgeted tokens for each Claude run as
`input + output + cache_creation + ceil(cache_read / 10)`. It records
`tokens`, the four raw usage counts and the reference `maxTokens` for
each execution. Task executions use the Task's reference. Other
goal-scoped executions use the Goal's reference, and unscoped
executions report `maxTokens: null`. Planner results retain raw counts
per reported attempt. Credential-free verification counts as zero.
Executor, verification, review and integration approval executions also
contribute to the Task's current retry window, which reports budgeted
tokens, totals for the raw counts and the Task's reference.

The opt-in worker command writes the Claude JSON result and a marker at
the end of stderr when the result fits in 64 KiB. The host parses the end of
stderr for `usage` and `is_error`. Missing, invalid or oversized usage is
recorded as `usage: "unavailable"` and execution continues according to
its outcome. Where available, known subtotals are retained. An
`overBudget` flag reports the comparison when usage is complete or the
known subtotal exceeds the reference. The host emits an advisory
`task.budget-exceeded` event on the first crossing in each retry window.

The exclusive launcher refuses to start while its database has an active
Concierge session, unfinished executions or a running Task. After the
launcher has stopped, use the terminal-only `reconcile` command to close
out the displayed records in one audited transaction. Reconciliation
ends sessions and marks unfinished executions and running Tasks
`failed` with code `interrupted`. An operator can use the terminal-only
`retry-task <taskId>` command to re-register a failed Task. The host
records each retry as `task.retried` in the same transaction and allows
up to six per Task. The scheduler applies the usual eligibility checks.
Each event records a budget reset. Only executions queued after the
latest retry event count toward the current window. The CLI
`show <taskId>` and Host API `get_goal` show both the current window and
the lifetime token total. CLI and Host API `status` show usage for recent
Tasks and executions. CLI `show-execution` shows the execution's usage
and budget comparison. Older results retain their originally recorded
counts.

Claude invocations also record the configured `maxTurns`, reported `numTurns`
and duration, including in secret-file mode. When the CLI produces no usable
result, turns are unavailable and the host records elapsed command time.
A Planner execution with two invocations retains the total turns and duration
when available. Its `maxTurns` is the limit for each invocation.

A passing review creates one `integration` proposal and atomically sets
the Task to `awaiting-integration`. The proposal binds the branch, base,
candidate, diff digest, changed paths, symlink paths and review. The
effective policy follows the [host's delegation order](running.md#choose-what-the-reviewer-can-decide).
A proposal with symlink changes requires a human answer, as does a
legacy proposal without recorded symlink evidence. The operator CLI
shows the pinned candidate's diff stat using the empty Git attribute
tree. Use `--target` to identify the launcher’s target when specifying
a custom `--db`.

For an eligible agent gate, the host gives the pinned diff to a dedicated
Reviewer in `approval` mode. The approval inputs include the host-resolved
policy and its source for the gate and omit model-written policy fields
from Goal and Task content. A failed or timed-out approval allows one
new request. An interrupted approval leaves the proposal pending for a
human. Approval keeps the Task in `awaiting-integration`. Rejection
fails it.

[Stage 3](stage3.md) consumes approved proposals and records integration
outcomes. Verification and export rules are documented there.

## Distributed development

Executors developing dagq-lite will need a sandbox profile with enough
CPU and memory to run a control plane and several nodes on VM loopback.
Stage 2 adds no profile. Assume nested VMs are unavailable and use a fake
runtime for node behavior that starts VMs.

## Verification

Local fixtures exercise the queue, real SQLite migration, real Git
candidate pinning and path checks, optional verification ordering,
the approval gate and operator CLI. These review fixes were exercised
with local fixtures. Live guest usage reporting was outside this review.
See the [Stage 2–3 live runs](stage23-live.md) for the operator run results,
including live usage reporting.
