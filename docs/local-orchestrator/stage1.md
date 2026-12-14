# Stage 1 local orchestrator state

The host opens a private SQLite file in a host-controlled directory. New files
use mode `0600`. Connections use WAL, full synchronization, foreign keys and
a one-second busy timeout. [ADR 0001](adr-0001-local-orchestrator.md) defines
the actors, approval boundaries and scope of the local orchestrator.

- `project_policy` starts with all gates set to `human`. Operator updates
  merge the supplied gates into the stored defaults.
- `proposals` stores validated content, origin, digest and decision state.
  `goals` and `tasks` store registered content and reference their proposal.
  `approvals` records one decision per pending proposal, including the
  digest, gate, effective policy and source, answerer and timestamp.
- `executions` records the caller, context, state and optional result.
  Queued executions can start or be cancelled. Running executions can
  succeed, fail, time out or be cancelled. `actor_sessions` records runtime
  bindings and the transition from active to ended.
- `events` records state changes in the same immediate transaction as the
  relational writes. Triggers reject updates, deletions and replacements.
  An unsuccessful event insert rolls back the entire operation. Event data
  is limited to 4 KiB of structured metadata. Proposal text, model output and
  execution results stay in their state tables. Event reads return the newest
  matching records first.
- `goal_dependency_releases` records operator releases. The release row and
  its `goal.dependency-released` event commit together.

Goals start as pending proposals. Canonical JSON sorts object keys and
preserves array order so a SHA-256 digest covers both the text and the
structured scope. Decisions check that digest and resolve policy against
the defaults and applicable layers in the same transaction. Pending tasks
use the inherited registration gate. A task request for human registration
also makes agent answers ineligible. Approving any requested loosening
requires a human, even when it targets a different gate and the inherited
registration policy is `agent`. The registered Goal or Task supplies its
policy overrides to subsequent operations.

Goal content may include `dependsOn` with one to eight distinct registered
Goal refs or IDs in the same target. Goal refs are case-insensitive. The
store resolves them to IDs before hashing, preserves their order, and
rejects missing or cancelled dependencies and duplicate resolved IDs.
Omit the field for an independent Goal.

An agent answer must reference a running Reviewer execution in `approval`
mode with origin `{ kind: "host" }`. Actors cannot request approval-mode
executions. For a task proposal, the execution must be correlated to the
proposal's goal. A registered task ID on the execution supplies that task's
goal. The proposal producer and agent answers to Concierge-origin proposals
are ineligible.

A Planner Task can auto-register when it fits the approved scope, has
same-Goal dependencies, requests no loosening and has no explicit
delegation gate. A gate decision can approve an
exception to the path, actor or profile grant. The host still checks the
active goal, task count, dependency membership and each budget at
registration. Executor tasks must name at least one repository path.
Researcher tasks have an empty path list and receive no repository.
A trailing slash grants descendants of a path. Other paths match exactly.
When the Planner or Concierge drafts a Goal or Task, the host rejects with
`directory-path` if a path without a trailing slash names a directory in
the selected commit. Goal drafts use current main or the Planner's session
snapshot. Task drafts use the Goal integration head if a Task was already
integrated, then the commit the Planner reads (Goal base commit, Goal branch
head, planning commit, current main, session snapshot); Concierge drafts use
the integration head, base commit, planning commit, then current main. Paths
absent from that commit are allowed
for new files. If the commit or tree cannot be read, the host skips this
intake check. Exact matching and the integration check for `path-violation`
still apply.

When omitted, a new Goal's `scope.profiles` starts with the target's Bun
toolchain profile, followed by `base`, `db`, and `browser`. v2 Planner Tasks
use the first profile in the Goal scope. The host reads `verification.profile`
first and uses `checks.profile` when that field is absent. If both are set in
the host configuration, they must name the same profile. The host validates
a project's Check declaration when it loads the approved layer. An unset or non-Bun
profile defaults the toolchain to `bun`. The host rejects
Goal and Task proposals or approvals using the other Bun-family profile
with `toolchain-profile`. Stored records retain their declared profiles.
An already registered Executor Task with a mismatched profile fails at start
with the same code.

The limits are 1,000 registered tasks per goal, 1–3,600,000 ms per
execution, 0–10 retries per task and 1–10,000,000 model tokens. Accepted
descriptions and individual acceptance entries are at most 20,000 UTF-16
code units. A Goal's description, acceptance entries, and JSON-encoded
`scope.paths` together can use up to 512 KiB of UTF-8. The encoded paths
can use up to 240 KiB so they fit in `goal.json` alongside its metadata.
The host validates these limits when drafting or approving a Goal.
Execution results must be JSON and fit within 256 KiB of UTF-8.

The store takes caller and answerer identities from trusted host code. The
Host API and operator CLI own caller authentication and role permissions.
The host supplies the execution ID when it submits an agent's answer.
Scheduling and budget consumption will use the stored execution and task
records.

## Host API

The host binds one Unix socket per Concierge session. Use a new absolute
path shorter than 100 UTF-8 bytes under a host-owned directory with mode
`0700`. The socket uses mode `0600` and accepts one client at a time. In
the Concierge VM, the stdio MCP command is
`socat STDIO VSOCK-CONNECT:2:<port>`. Microsandbox maps the socket to that
port with `--vsock <hostSocket>:<port>`.

The server accepts MCP versions `2024-11-05`, `2025-03-26`,
`2025-06-18` and `2025-11-25`. It offers `2025-11-25` for an
unrecognized version. Messages are one UTF-8 JSON-RPC object per line. The
default line limit is 1 MiB, configurable up to 4 MiB. The server closes on
an oversized line or after three parse or invalid-request errors.

The socket identifies the Concierge session. The host checks that the
session is active on each request. The tools read state, draft goal and
task proposals, and queue Planner executions. Approving a Goal records a
decomposition intent in the same transaction as Goal registration. The host
enqueues one Planner execution from the approved Goal content when its
dependencies are satisfied and resumes pending or queued work on the
next launcher start. Schema v13 adds the
intent table without scheduling previously approved Goals. Concierge can find the
execution ID in `list_goals` or `get_goal`, then call `wait_execution`. For
manual `request_planner` calls, use the returned execution ID. A
`task-decomposition` request for a Goal with a pending, queued, or running
automatic decomposition returns the host execution ID once the Goal's
dependencies are satisfied. Concierge can use that ID with `wait_execution`
even before admission. Task planning requests and Task proposals for a
waiting Goal return `goal-waiting`. Existing Task proposals stay pending
until the Goal is ready. Goal registration approval checks again that all
declared dependencies exist and are not cancelled. The optional
`timeoutSeconds` is an integer from 1 to 60 and defaults to 30. The tool
checks the store about every 500 ms and returns the `get_execution` shape
(`id`, `status`, `result`) as soon as it observes `succeeded`, `failed`,
`timed-out`, or `cancelled`. If the call reaches its deadline while the
execution is still queued or running, the response adds `waiting: true`.
The wait stops early on session end, client disconnect, or server shutdown
and uses the current execution state for the outcome. Ordinary requests can
be pipelined during a wait. Each connection permits one pending wait and
rejects a second with `wait-in-progress`. Responses can arrive out of order.

The `status` tool counts all rows
by status and returns up to 20 of the newest pending proposals and 20 of
the newest executions. The operator approves proposals through the host
CLI or panel. Direct Concierge proposals always require a human decision.
Planner Task proposals follow the Goal's scope and delegation rules.

The store records accepted connections and disconnections against the
session ID. For each admitted tool call, it commits a `host-api.authorized`
event before reading tool data, drafting a proposal or calling the
execution requester. Each call produces one `host-api.call` outcome
event when the audit store is available, including denials and tool
errors. A host-generated call ID joins authorization to outcome.
The records include the session, known tool name, duration and fixed
outcome code as applicable. Outcome events for successful execution
requests, lookups, and waits also carry the execution ID. Arguments and
tool output stay out of these records.

A failed authorization audit stops the call. A draft commits with its
own store event, and the execution requester owns the transaction for
queueing. The API records the final outcome before replying. If that
write fails, the caller receives `audit-unavailable`. Any proposal or
execution already committed stays in the store.

## Operator CLI

Run `bun run src/local-orchestrator/cli.ts [--db <path>] <command>` on the
trusted host. The default database is
`<repo root>/.local/local-orchestrator/state.db`. The CLI creates its state
directory with mode `0700`. The `.local/` directory is never part of actor
workspaces or the Concierge's read-only snapshot. Keep any custom database
in a host-controlled directory outside those workspaces and snapshots.

- `status` reports Goal, Task and proposal counts and summarizes pending gates.
- `proposals [--status <pending|approved|rejected|registered>]` and
  `show <proposalId>` display content, the full digest, origin, current gate
  policy and its source, and requested policy loosenings. Under an agent
  policy, the display flags when a loosening requires human approval or a
  Task's policy request requires a human answer. Auto-registered Tasks have
  no gate. Displayed text uses JSON escaping and long fields end with an
  ellipsis.
- `approve <proposalId>` and `reject <proposalId>` require a terminal on both
  stdin and stdout. Review the displayed proposal and type the command
  followed by the first 12 hex digits of its digest to confirm, for example
  `approve 0123456789ab`. The store records a human answer bound to the full
  displayed digest. A changed digest requires a fresh review.
- `policy show` displays project defaults. `policy set <gate> <human|agent>`
  requires a terminal on both stdin and stdout and the exact confirmation
  `set <gate> <value>`. Setting a gate to `agent` displays a warning.
- `events [--subject <id>] [--limit <n>]` lists recent audit events, newest
  first. The limit defaults to 50 and accepts values from 1 to 1,000.
- `repair-drafts [--since <イベント ID または UTC の ISO 8601 時刻>] [--limit <n>]`
  は `events` と同じ対象の監査を読み、下書き付きの失敗イベントを記録順に
  JSON 配列で返す。検査を通った下書きは `id`、`at`、`goalId`、`taskId`、`draft`、
  `reason` を含む。`--since` の位置または時刻より後の下書きを最大
  `n` 件返す（1〜1,000、既定 50）。続きは最後に受け取った `id` を
  `--since` に渡す。同じ Task の下書きもイベントごとに返すため、窓口側では
  イベント ID で重複を判定する。下書きの本文は信頼できないデータとして扱い、
  1 件ずつ資格情報を検査する。先に `id`、`at`、`goalId`、`taskId` を検査し、
  一致した行は `{"withheld": "credential-leak"}`、検査が完了しなかった行は
  `{"withheld": "scan-incomplete"}` として、元の行の値をすべて伏せる。
  これらの項目が検査を通り、本文で一致した場合や本文の検査が完了しなかった場合は、
  検査済みの 4 項目とそれぞれの `withheld` だけを返す。この `id` も `--since` に渡せる。
  `scan-incomplete` は評価の時間切れなど一時的な原因でも発生する。原因が解消したら、
  読み直す行の直前にある行の `id` を `--since` に渡し、`--limit 1` を指定する。
  `--since` のイベント ID はその行を含まず、それより後の rowid 順で読むため、
  直前の `id` をカーソルにすると対象の行だけを読み直せる。
  壊れた下書きは、項目の検査が通れば `id` と `"withheld": "invalid-draft"` だけを返す。
  伏せた行も `--limit` の件数に含め、同じページの後続の行も返す。
  `id` のない印がページ末尾に残る場合は、同じ `--since` で `--limit` を増やして
  後続の `id` を取得できる。人が問題の行を飛ばすと判断した場合は、信頼できる監査記録で
  時刻を確認し、`--since 2026-12-13T01:00:00.123Z` のように UTC 時刻を指定する。
  時刻を指定すると、同じ時刻の下書きも含めてその時刻以前の行を飛ばす。
  資格情報の検査に使う設定を読み込めなかった場合は、終了コード 1 で標準出力を空にし、
  標準エラーに `scan-incomplete` を出す。
  制御文字は JSON 出力でエスケープする。
  データベースは読み取り専用で開き、監査や状態を更新せず、検査の証拠ファイルも
  作らない。WAL が残っている場合、SQLite が空の `-wal`・`-shm` を
  作り直すことがある。Task の登録は窓口を経由する。

The CLI exits with 0 on success, 1 on refusal or failure, and 2 on usage errors.

## Runner

One host-owned `ActorRunner` shares a FIFO queue between Planner runs and
Reviewer approvals, with eight waiting jobs by default. Production uses
`claudeRoleHarness` with the configured API key boundary. Concurrent calls to
`drain()` share the same worker. Execution records are durable. The queue,
Planner briefs and queued proposal references live in memory, so this runner
cannot resume queued work after a host restart.

The Planner reads `/review/request.json` and host-selected read-only files
under `/review/repo/`. The runner applies Microsandbox's count, per-file and
aggregate byte limits to the complete file set. The first Planner attempt and
each approval use the stored execution ID as the host invocation ID. A
Planner can retry a non-timeout actor failure or invalid answer once inside
the same stored execution. The trusted host audit allows one context per
invocation ID, so the retry uses a fresh ID with `retryOfExecutionId` set to
the original execution ID. Forward that context when wiring `runPlanner`.
The runner checks the returned invocation ID before acting on a response.
Timeouts are terminal. Successful Planner results record the attempt count
and total reported token usage when available.

The runner validates the entire Planner answer before submitting proposals.
Task references such as `#0` resolve to the earlier entry's registered task
ID, or to its proposal ID if it is pending. A dependent proposal with a
pending dependency also stays pending. Approval creates a separate task ID,
so the dependent proposal must be resubmitted with that registered ID.
Each proposal is a separate store transaction. A later write failure leaves
earlier audited proposals recorded. If the store cannot persist a terminal
status, `drain()` rejects and stops processing. The stored execution can
remain running until the host recovers the state.

An approval starts only for a pending proposal with an effective agent
policy and, for a Task registration, a Goal that can proceed. The runner uses the store's public policy query and accounts for
pending content that tightens the registration gate to human. The Reviewer
gets the digest-bound proposal in `proposal.json` and, for a task, the
registered Goal content in `goal.json`. The store checks the digest, policy
and approval eligibility while the Reviewer execution is running. A store
refusal or invalid verdict ends the execution without a decision by the
runner. Approval runs have one attempt.

## Interactive sandboxes

`TrustedHost.runConcierge` requires writable audit schema v9 and required audit mode.
It binds the `concierge` profile to the audited gateway. The provider binding
for `api.anthropic.com:443` uses credential substitution. Concierge alone can
also resolve and connect to `platform.claude.com:443` without credential
substitution. The gateway relays TCP without terminating TLS and audits
DNS and TCP decisions for both destinations.

The Claude Code network docs describe a startup connectivity check against
both hosts. On 2026-11-23, interactive Claude Code v2.1.330 exited with
`Failed to connect to platform.claude.com: ENOTFOUND`. The audit showed
provider egress allowed for the API and `dns-not-allowlisted` for the
platform host. Headless (`-p`) runs did not contact the platform host.

The host prepares a dedicated Unix socket with
mode `0600` in a protected directory. The guest connects through vsock CID 2.
The adapter mounts the trusted snapshot read-only at `/repo` and the named
`lo-*` volume at `/state`. `TrustedHost.prepareConciergeVolume` and
`TrustedHost.removeConciergeVolume` manage volumes separately so session
state can survive VM replacement. Since v6, the audit records requested, allowed and
finished events for `volume.create` and `volume.remove` with the volume name.
A successful create records whether it reused an existing volume.

The create binding retains the `netRuleDigest` field and hashes the JSON
array of network arguments followed by the vsock, named volume and snapshot
mount arguments in CLI order. The interactive `sandbox.create` request's v6
event detail also records the socket path, vsock port, snapshot directory and
volume name. JSONL exports these as event attributes. The digest input for
non-interactive VMs still consists of the network arguments alone. The v5-to-v6 migration
preserves existing audit events, their sequence numbers and the append-only
triggers.

The adapter inherits terminal I/O for one `msb exec -t` at a time and kills
the client at the VM deadline. The host caps the requested lifetime at
12 hours and starts teardown at its deadline even if the adapter's attach
does not settle. Guest environment overrides are passed as literal arguments to
`/usr/bin/env` because this implementation uses the guest command interface
for environment setup. The allowlist is `TERM`, `COLORTERM`, `LANG`, `LC_ALL`,
`COLUMNS`, `LINES` and names matching `^LO_[A-Z0-9_]{1,40}$`. Values may contain
up to 1024 bytes and must be free of NUL, LF and CR. The host records each
attach authorization and exit status and retains the worst attach outcome
for the invocation, in descending order `timed-out`, `failed`, `ok`. If a
mandatory audit write fails, the host stops normal execution, closes egress
and attempts emergency VM teardown.

Fake CLI tests cover argument construction, channel validation, digest
compatibility and attach deadlines. The prior PoC exercised vsock, mounts
and initial TTY behavior individually. The
[Stage 1 live runs](stage1-live.md) exercised the combined gateway and
interactive session path, including the launcher environment wrapper,
auto mode, vsock Host API calls, session continuation and Planner dispatch.
Live TTY resize and credential rotation remain unverified.

Follow-up work

- Add a host PTY relay that filters OSC 52, OSC 8, title escapes, DCS and
  terminal report queries before sending output to the operator's terminal.
- Close the pre-existing provider egress gap in the gateway or backend.
  The backend substitutes the operator credential for the placeholder and
  passes guest-supplied non-placeholder credential headers through unchanged.
  A guest could supply its own Anthropic credential and exfiltrate data to
  another account.

## Concierge launcher

The [operator launcher](running.md) starts an audited Concierge session and
uses the host invocation UUID as the session's runtime ID. The host exports
the pinned local `main` tree to a private, disposable directory under
`.local/local-orchestrator/snapshots/`. The VM mounts it read-only at
`/repo`. The export excludes `.local/` and contains only committed paths
selected by Git's archive rules. A repository-path hash names the persistent
volume mounted at `/state`. The host audits new volumes and reuse. Pass
`--continue` to resume the latest Claude Code conversation in that volume.

The launcher opens a private Unix socket under `/private/tmp` for the
session's Host API. Inside the VM, Claude Code reaches it via `socat` over
vsock CID 2, port 5000. The launcher verifies the staged CLI and package
checksums, installs the packages offline and checks the backend credential
placeholder before starting Claude Code. It defaults to `auto` permission
mode. Managed settings deny Bash and WebFetch and allow the orchestrator
MCP tools. These settings are auxiliary. The VM and trusted host enforce
isolation, egress policy, and approval authority.

Each accepted Planner request triggers the serial actor runner. Its
provisional repository context for new Goals comes from the same
snapshot. Existing Goals use their pinned commit as described in
[Stage 2](stage2.md). The host assembles `AGENTS.md` into the instruction
layer and includes tracked `README.md` and `docs/local-orchestrator/*.md`
when they fit. The tracked-path index is split at line boundaries into
`files.txt`, `files-2.txt`, and successive chunks as needed. The index uses
at most 512 KiB to leave space for documentation. If paths are omitted,
the final chunk ends with `... truncated: N more paths`.
`context-manifest.json` lists the index chunks and their path counts,
the included context files, and the reasons for omitting README or docs
candidates. Context selection reserves space for `request.json` and the
instruction layers within the adapter's 64-file, 256 KiB per-file and
1 MiB aggregate limits. When a request needs separate Goal and Task files,
`goal.json` references the raw UTF-8 description and each acceptance entry.
`request.json` lists context files removed to make room and the number of
omitted paths for each shortened Task summary. If an older approved Goal
still exceeds the Planner budget, discard it and ask Concierge to propose
a shorter Goal or split it into multiple Goals.

The launcher ends the session, closes the Host API, cancels queued Planner
jobs and gives an in-flight Planner invocation up to 21 minutes to
finish cleanup. It then removes the snapshot and socket directory. The
volume and host records persist. The library defaults to eight hours and
accepts a lifetime of up to twelve hours.
