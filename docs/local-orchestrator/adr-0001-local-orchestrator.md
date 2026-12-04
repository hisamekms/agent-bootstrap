# ADR 0001: Local orchestrator

- Status: proposed
- Date: 2026-11-23

## Context

dagq-lite will be a distributed product with a control plane and nodes. The
operator needs a provisional development environment that runs a five-actor
cycle in Microsandbox VMs on one machine. The operator will use it to develop
dagq-lite.

The local orchestrator is a separate layer on agent-bootstrap. Its planned
path is `src/local-orchestrator/`. It reuses the VM runtime, egress gateway
and network audit, SQLite audit, credential boundary, integration and
verification. Those components remain owned by agent-bootstrap.

## Decisions

### D1. Run on one machine

Use one host process and SQLite. Store current state in relational tables
and write a separate append-only audit trail. There is no distribution,
message broker, workflow engine or event sourcing.

The control-plane and node split belongs to dagq-lite. Keeping the local
layer small makes it easier to build and replace. Retire it when dagq-lite
can develop itself.

### D2. Use five actor kinds

Initially, all five actors run Claude Code in Microsandbox VMs. An actor
kind defines a responsibility. Each execution is a distinct instance with
its own identity.

| Actor      | Lifetime                 | Responsibility                                 |
| ---------- | ------------------------ | ---------------------------------------------- |
| Concierge  | Long-lived interactive   | The only conversational window with the human  |
| Planner    | Single-shot              | Goal design, task decomposition and replanning |
| Researcher | Single-shot, later stage | Web research                                   |
| Executor   | Per task                 | Code changes and tests                         |
| Reviewer   | Single-shot              | Evaluate the work without modifying it         |

Each actor runs in its own VM with its own mounts, network policy, time
limit and Host API scope. This keeps conversation, planning, research,
writing and review permissions separate.

### D3. The host schedules and routes

The local orchestrator has no Coordinator. The deterministic host
schedules and routes work. The Planner plans and replans. The Concierge
talks to the human.

In a similar system, the consulting role accumulated too many duties.
Deterministic routing makes workflow decisions auditable.

[AGENTS.md](../../AGENTS.md) and the [trust model](../trust-model.md)
describe the existing model Coordinator as deciding the workflow. The
agent-bootstrap M-series keeps its four-role flow of Coordinator,
Planner, Worker and Reviewer. The local orchestrator uses its own five
actors and maps the existing Worker path to Executor.

### D4. Route execution requests through the Host API

Actors never start other actors. All requests pass through the Host API,
where the host checks authorization and applies scheduling rules.

Use one execution model and one execution ID per run. A caller can wait
for a short result or fetch the result of an asynchronous job later.
Both paths use the same authorization, status and audit records.

### D5. Bind approvals to host state

- **Goals.** The Concierge and Planner can only create Goal Proposals.
  The `goal-registration` gate applies before the host registers a Goal.
  The content digest includes the structured scope.
- **Tasks.** The Planner creates Task Proposals. The host auto-registers a
  task only if it mechanically fits the approved Goal's structured scope.
  Examples include allowed repository paths, sandbox profiles and actors,
  a maximum task count, and time, retry and cost budgets. The host never
  interprets natural language to determine scope. Proposals outside scope
  go through the `task-registration` gate. In-scope auto-registration
  has no gate.
- **Integration.** The `integration` gate applies to changes entering
  the Goal's work branch. Only the human PR can bring those changes into
  `main`. Reuse the reviewed integration design. See
  [repository environments](../repository-environments.md).

Each gate has an approval policy of `human` or `agent`. The host resolves
the effective policy using Task override > Goal override > Goal-creation
request > project default.
Project defaults start at `human` for all gates. Only the operator CLI
can change them. Store them in host-side project configuration outside
both actor-writable workspaces and the repository that actors change.

Any source can tighten a policy from `agent` to `human`. A request or
override that loosens a policy from `human` to `agent` is part of the
content to approve. The host applies the loosening only after that content
is approved under the prior `human` policy. A request relayed by the
Concierge cannot loosen a policy on its own because the host cannot
distinguish the operator's words from the Concierge's. With a `human`
default, a Goal proposal requesting `integration: agent` needs human
Goal approval. After that approval, the Goal's integrations may be
agent-approved. A Task Proposal that loosens any policy never
auto-registers, even when it fits the scope. It goes through the
`task-registration` gate under the prior policy.

For a `human` gate, the host authenticates the operator through a separate
CLI path outside the guest and the actor API. An agent answer cannot
satisfy a gate whose effective policy is `human`. For an `agent` gate,
the host starts a dedicated Reviewer execution in `approval` mode. The
Concierge and the actor that produced the proposal or candidate are
ineligible to answer. The approval execution receives only the
digest-bound content and returns a structured verdict. The host binds
each approval to the content digest. Any content change requires
re-approval.

The operator may explicitly authorize a Claude Code session in conversation
to answer a human gate on their behalf. The host CLI records this as a
delegated human answer and still requires a terminal and the same typed
digest confirmation. The approval stores the session identifier and the
operator-provided authorization reference. The decision event marks the
delegation and identifies the agent and session.
[ADR 0004](adr-0004-concierge-actions.md) adds a host-written delegate,
`concierge`, for a Concierge replacement the operator delegated in private
`local.json`. Callers cannot submit it.

The host authorizes registration and integration. It checks scope fit,
time and retry limits, and required verification results regardless of the answerer.
For integration, it checks the pinned candidate and rejects stale bases.
The host enforces approved grants and time and retry limits during execution and checks
collected paths before integration.

For every gate answer, the host records the gate, effective policy and
its source (`default`, `request`, `goal` or `task`), answerer kind
(`human` or `agent`), approval execution ID and model for agent answers,
content digest and decision. This fulfils the
[dagq-lite follow-up](../observability/guarantees.md#dagq-lite-follow-ups)
to record who answered each gate.

### D6. Run the Concierge as the front UI

- Run Claude Code interactively with `msb exec -t`. Use a session-enabled
  invocation with the existing credential boundary.
- Mount a read-only repository snapshot taken from the checkout.
  Keep API-key mode session state on a named volume for continuation.
  Config-dir mode uses persistent Claude Code configuration directories per
  actor group, kept on an encrypted volume and signed in with the CLI’s
  own `/login`. The named volume keeps the Concierge guest home.
- Expose a dedicated per-VM host Unix socket with `msb create --vsock`.
  Use `socat` in the `concierge` profile as the guest relay to the Host
  API over vsock (CID 2). The host uses the socket identity as the client
  identity. The Host API needs no network egress.
- Enforce egress through the audited host gateway. Config-dir mode uses
  plain HTTPS to the API host and the configured hosts. See the
  [authentication reference](../claude-code-auth.md).
- Allow the Concierge to read, draft proposals, request actor executions
  and fetch results through the Host API. It can never approve, except
  for the actions the operator delegates in private `local.json` under
  [ADR 0004](adr-0004-concierge-actions.md).

Claude Code conversation history carries no authority for approval state
or permissions. Its allowedTools, hooks, MCP and managed settings are
auxiliary controls. The VM and host enforcement define the boundary.

The terminal and named volume let one conversation span multiple jobs.
The operator accepts that content can be sent to the model provider.

### D7. Give research its own egress policy

Run each Researcher in a disposable VM with no repository or secrets
mounted. Add a public HTTPS policy to the host gateway. The gateway
checks the resolved IP it will connect to and denies host addresses,
private networks, link-local addresses and cloud metadata. Research
results include sources.

This gives research access to public sources while keeping repository
files out of the research VM. The request text can still disclose Goal
content to third parties. [ADR 0003](adr-0003-researcher.md) records it
as gray instead of asking a human.

### D8. Test distributed behavior inside the Executor VM

- Run a control plane and several nodes as processes on VM loopback.
  Size CPU and memory through [sandbox profiles](../sandbox-profiles.md).
  This needs no new egress rules.
- Assume Microsandbox cannot run nested VMs. This is unverified. Test
  node code that starts VMs against a fake runtime inside the Executor.
  After approval, run real-VM integration tests through the trusted host
  verification runner, with one VM job at a time.
- Start with an in-process fake transport for disconnects, delays and
  duplicate delivery.

This covers coordination and failure behavior during ordinary development.
Real-VM verification supplies runtime evidence at the host boundary.

### D9. Bound retries and replanning

The host detects abnormal exits, timeouts, failures, contract violations
and review rejections. It retries routine failures within limits and
triggers Planner replanning when needed once that stage is available.

The host caps retries and time. When a cap is hit, it stops and reports
through the Concierge.

Operator decision (2026-11-23). Token budgets remain advisory until enough
real usage data is available to revisit enforcement. The host records raw
usage, budgeted tokens and the reference limit for each execution and Task
retry window. It records when usage is unavailable and audits the first
known crossing of the reference limit in each window.

The host also caps concurrent VMs. The long-lived Concierge VM runs
alongside actor VMs, so the initial cap is the Concierge plus one actor
VM. Actor executions queue behind that limit. This is a product limit.
The development rule in [AGENTS.md](../../AGENTS.md), one smoke test or
image build at a time, still applies to development work. Raise the cap
only with resource evidence from the PoC and Stage 2.

### D10. Reuse the host audit

Reuse the existing SQLite audit and network audit. Commit prerequisite
audit records before privileged side effects. If a required write fails,
fail closed.

Add events for:

- VM lifecycle and executions;
- Host API calls and authorization results;
- secret injection, rotation and revocation, with no secret values;
- proposals, approvals and Goal and Task registration.

Correlate records by `sessionId`, `executionId` and `runtimeId` where
applicable. Keep the audit outside VMs, beyond actor write access. This
lets the operator trace a host decision from the conversation through
execution and registration.

### D11. Support API-key and external modes

In `api-key` mode, guests receive a placeholder. The host substitutes
the Keychain API key into `x-api-key` for `api.anthropic.com`.
In `external` mode, the host supplies no credential or substitution.
Both modes support declared mounts on encrypted volumes.
See [Claude Code authentication](../claude-code-auth.md).

Use the same token accounting across actors. Future enforcement would
need usage data early enough to stop work at the cap, including during
interactive sessions. See D9 for the current advisory policy.

### D12. Stage the work

| Stage | Content                                                                                                         |
| ----- | --------------------------------------------------------------------------------------------------------------- |
| 1     | Concierge (VM, vsock, read-only mount, session continuation), Planner, approval CLI, Goal and Task registration |
| 2     | Executor and Reviewer on the existing Worker and Reviewer paths, through the integration approval gate          |
| 3     | [Implemented](stage3.md). Approved Task integration and local branch export. Live end-to-end evidence pending.  |
| 4     | Researcher with public-internet policy, and replanning                                                          |

The Stage 1 PoC covered:

- `msb create --vsock`;
- read-only repository mounts;
- `msb exec -t` TTY behavior;
- named-volume persistence across VM recreation;
- `msb exec -d` and `msb attach`;
- `msb modify --secret` on a running VM.

See the [Concierge PoC evidence](front-poc.md). Live terminal resize and
credential rotation at egress remain unverified. Recheck live resize
with Claude Code in Stage 1. On credential expiry, recreate the VM and
reuse the named volume to continue the session.

The stages put the conversation and approval path first. The full
development cycle can start dogfooding before research and replanning
are added.

### D13. Goal work branches

When the first Task under a Goal starts, the host creates a local work
branch named `lo/goal-<first 8 hex of goalId>` from the current local
`main` commit. The host stores the branch in its private bare integration
repository and uses it as the base for Tasks under that Goal. Each Task
pins its candidate independently.

Stage 2 runs Executor, optional host-configured verification, and Reviewer.
The host submits a digest-bound integration proposal after a passing
review. Stage 3 consumes approved proposals, checks the pin and current base, and
integrates into the Goal's work branch. Dependencies wait for successful
integration. The operator can export a local branch. See [Stage 3](stage3.md).

Amended 2026-11-28: The trusted host may publish a finished Goal so the
operator can complete the handoff from Workplace without a terminal.
Private project configuration opts in. The host screens the local export
and PR text, pushes the exact Goal commit with fast-forward-only semantics,
and uses the host's existing GitHub CLI login to open a PR. It records
durable authorization before each outward step. GitHub access stays on the
host. Repository creation, branch protection and merging when auto-merge
is off remain human responsibilities. The operator controls each Goal's
auto-merge setting.

Amended 2026-12-01: The trusted host may close a Goal's PR, delete the
Goal's own `ab/` branch with a lease, and discard the Goal after one human
confirmation bound to the PR number and head. The host journals
each stage and records authorization before the corresponding side effect.
Pending stages resume after restart and verify the PR state before acting.
Recovery checks the result of a close without sending another close command.

## Addendum (2026-12-01): live base for the Concierge

D6 mounted a read-only snapshot of local `main` taken once at Concierge
start. Publish merges PRs on GitHub, so local `main` fell behind
`origin/main` and Workplace needed a restart to see a moved base.

- Keep materializing tracked files from Git objects. Do not mount the live
  checkout: it would expose untracked and ignored files such as `.env`,
  `.local` and `node_modules`, uncommitted edits and an unpinned commit.
- Mount a parent directory at `/repo`. It holds `.commits/<commit>/` trees
  and a relative `current` symlink that the host swaps by an atomic rename.
  The Concierge keeps `/repo` as its working directory, because a working
  directory inside `current` would stay on a pruned commit.
- With publish enabled, the base is the publish base on the publish remote.
  The host reads its head with `ls-remote` and fetches it into the private
  `repository.git` through the publish adapter's host Git path, after an
  audit event. Otherwise the base is local `main`. The host polls every
  60 seconds and checks again before Goal design and approval. A failed
  check keeps the last good commit and records an event.
- Record each refresh as `session.snapshot`. Goal proposals record the
  commit the Concierge saw, and approval uses it as the planning commit.
  Registration also records the base read at approval, so a moved base is
  visible in the audit.
- Old commit directories are pruned 15 minutes after they are swapped
  out unless a pending Goal proposal from the session references them.

A real-VM probe with pinned Microsandbox 0.7.16 confirmed that a read-only
`--mount-dir` shows new directories, a renamed `current` symlink and a
removed directory inside a running VM within about one second. During the
swap a guest lookup of `current` briefly failed with `ENOENT`. See
[milestones](../milestones.md#concierge-live-mount-real-vm-probe).

## Addendum (2026-12-01): instruction layers in the system prompt

Deliver layers 1–4 through Claude Code's appended system prompt or Codex's
developer instructions so the harness gives the host's instruction framing
priority over Task input. Repository layers remain untrusted, fenced Git
content to follow only within the upper layers. Layer 5 stays in the user
message because Task fields, review notes and operator input apply to the
current work within those rules.

Claude reads the host's read-only text file. Codex receives a separate
read-only file with the host-encoded TOML literal for its
`-c developer_instructions=<literal>` override. The host bounds that argument
with its prefix and terminating NUL.

Layer 2 holds human project policy in the target's `state.db`. The human
operator socket screens text and checks the expected version before
appending a new version. It checks the assembled and Codex argument limits
for every role at the active Concierge snapshot or local `main`. An
unreadable base, or repository layers that already fail without layer 2,
allows a save with a warning, so the operator can always shrink or clear it. An active host check blocks
the write. The edit and metadata-only audit commit together, and a failed
audit rolls back the edit. An empty version clears the layer. Workplace
keeps a stale draft until the operator reloads or rebases it onto the
latest version. Screened stored text is
withheld while its version remains editable.
The Concierge MCP API has no settings mutation. Layer 2 ranks above the
repository files that actors can propose edits to, and below product
invariants and host-authored role rules. Host enforcement is independent
of the text. Each run uses the latest settings at assembly time. The Goal
base pins only the repository files. Run evidence includes the settings
version alongside the layer digests.

The Concierge system prompt includes the startup layers, commit and digest.
These remain authoritative on `--continue` until the latest `get_inbox`
from the current process indicates a different digest. Prior-process
replacements are void. Inbox results carry layer metadata and preserve
items if assembly fails. The host uses the last resolved base during refresh.
The read-only `get_instruction_layers` returns matching text for digest
changes and recovery after compaction. Credential screening and durable
audit precede each text delivery. Invalid repository layers prevent a
commit from becoming the live base. The Concierge sets
`MAX_MCP_OUTPUT_TOKENS=100000`. `get_instruction_layers` refuses a result
over 100,000 bytes, so the CLI never truncates audited layer text. Inbox
items travel in a separate result.

Private `local.json` controls host commands, secrets, network, mounts,
environment, verification and publish destinations through terminal-only
configuration. Workplace can edit judgement policy in `state.db`,
including delegation and project instructions, within those host limits.

## 追記（2026-12-01） Concierge のセッション間の記憶

記憶は target の `state.db` に持たせ、Concierge 専用の MCP と人の operator API で
扱う。本文、要約、起動時の `handoff` と `pinned` は信頼しないデータとする。
委任された actor には MCP、DB のマウント、記憶のプロンプトを渡さない。
書き込みは追記専用の版と監査を同時に確定し、監査が失敗すればロールバックする。
Concierge の本文取得、検索、起動時の配送も監査を前提にする。検索監査はクエリの
SHA-256、件数、打ち切りの有無、返したキーと版を残す。監査にはエントリの
SHA-256 を含むため、ごく短い本文について推測を確認できる場合がある。このリスクは
受容する。日本語を含む部分一致には FTS5 の trigram を採用し、短い語は
正規化済みの列にエスケープした LIKE を使う。本文の抜粋は 80 コードポイントと
本文の半分の短い方を上限とし、16 コードポイント未満の本文は抜粋しない。
キー、タグ、要約の書式制御文字と本文の双方向テキスト制御文字を拒否する。

認証情報の再検査で保留した記憶は、起動時と内容による絞り込みがない Concierge
検索で、キーの再検査を通過した場合にキー、版、理由を示す。キーが再検査に
通らない場合は件数を示す。検索語やタグを条件とする Concierge 検索は、再検査を
通過した項目だけを対象にする。人は Workplace で保留の版を確認して削除できる。
人が最後に書いた版を Concierge が削除した場合は未読の削除として人に示す。Concierge の書き込みは
セッションにつき 200 回に制限する。キーごとの履歴には削除も含めて追記する。

Concierge は予約キー `handoff` と `pinned` を通じてセッションをまたいでテキストを
持ち越し、下書きに使える。操作には通常どおり人の承認が必要になる。
サンドボックスの起動直前から寿命を数え、終了が近づいたときと Workplace の終了確認時は
`get_inbox` と Workplace で更新を促す。人がボタンを押すとホストが定型文を下書きし、
人が Enter で送信する。ホストが自動で端末に入力したり送信したりすることはない。

## Consequences

- The host owns scheduling, scope checks and lifecycle state for local work.
  The model roles operate within grants issued by the host.
- The operator answers human decisions through the host CLI or the
  [operator panel](../operator-ui/decisions-design.md#q1-the-panel-answers-gates).
  Opting into `agent` approval can speed up autonomous development loops.
  A compromised or mistaken approval execution can approve bad work.
  Mechanical checks, digest binding, time and retry limits, and the audit bound that risk.
- The Concierge design depends on the Stage 1 prerequisites. Research
  egress and replanning arrive in Stage 4.
- Keep the layer small enough to retire when dagq-lite can develop itself.

## Open questions

- **Research request text.** Resolved by
  [ADR 0003](adr-0003-researcher.md): audit-only, recorded as gray.
- **Goal scope schema.** Define the field types, path matching and how to
  account for task counts and budgets.
- **Approver model.** Decide whether the agent approver should use a
  different model or provider from the producing actor.

## Follow-ups

- Update the role text in [AGENTS.md](../../AGENTS.md) once Stage 1 lands
  to distinguish the M-series roles from the local orchestrator actors.

## 追記（2026-12-01） Concierge VM の入れ替え

Workplace と Concierge VM の寿命を分ける。Workplace は operator API、Web UI、
端末の接続と入力権を維持する。ホストは寿命前に古いセッションを監査付きで閉じ、
同じ `/state` から会話を継続する新しいセッションを起動する。新しいセッションは
起動時に最新の記憶と、対象の非公開 `local.json` にある VM の寿命を読み込む。
古い ActorRunner の終了を時間制限なしで待ってから次のセッションを起動する。
待機中は Concierge を利用できず、Workplace の状態にタスクの終了待ちを表示する。
Workplace を停止すると ActorRunner の待機は最大 360 秒になる。入れ替えの監査や
セッション終了時の後処理に失敗したときは、予定されたキャンセルの後でも Concierge を
停止状態にし、Workplace の人の操作を残す。再試行は人が行い、連続する失敗に応じて
間隔を延ばす。会話を継続する起動で端末準備後 10 分未満に非ゼロ終了した場合は、
次の手動再試行で会話を新しく始め、起動時に引き継ぎメモリを読む。

ホストは auto モードで端末に未送信の下書きがなく、入力と出力が静かで当該セッションの
actor 実行がないときに限り、PTY を使って引き継ぎを依頼する。英小文字 `a` から `p` の
32 文字で構成するランダムな `signalId` を監査に記録してから、定型文を貼り付ける。
画面を信頼でき、最下部の罫線で囲まれた空の入力欄にカーソルがあり、対話メニューの
目印がないときに貼り付ける。対話メニューの文言は入力欄の下と、貼り付け後の出力や
再描画された行で確認する。上端の罫線から直前の 8 行では、行頭に選択カーソルと番号が
並ぶ選択肢の行を確認する。5 秒以内に仮想端末画面の入力欄で定型文全体と末尾の反転
カーソルを確認し、最後の端末出力から 500 ミリ秒以上が経過し、対話メニューの表示や
人の入力がなければ、`concierge.signal-submitted` を記録してから Enter を送る。
貼り付けを見送った理由は
セッションごとに理由コードにつき一度だけ `concierge.signal-blocked` への記録を試みる。
以降も条件を確認し、条件が整えば同じセッションで貼り付ける。検証を中断した場合は理由付きで
`concierge.signal-aborted` を記録し、そのセッションでの自動通知を無効にする。
画面を信頼できない場合は `screen-untrusted` と画面の理由コードを使う。
中断の記録が成功し、貼り付けた定型文だけが入力欄にあり、カーソルが末尾にあると
確認できた場合に限り、定型文を消す。消去を検証できない場合は定型文が入力欄に残ることがある。
中断した時点で有効な `signalId` との一致が失われるため、残った定型文は引き継ぎ通知として機能しない。
Ctrl-U や Backspace は下書きの有無を変えない。Ctrl-C または端末出力で確認した
送信で下書きありの状態を解除する。貼り付けや送信の監査に失敗した場合は
入れ替えを試みる。中断の記録に失敗した場合は消去せず、締め切りまで待つ。
Enter の送信と新規 VM の起動には、それぞれ監査の
事前記録が必要になる。Workplace の終了通知を優先し、終了通知が有効な間と人の
書き込み受付を停止した後は自動送信しない。状態には auto モードで自動送信が
有効かどうかと直近の通知結果、当該セッションで貼り付けを見送った理由を含める。
期限までに入力の表示と出力の静止を確認できなかった場合は `aborted:echo-unverified` と表示する。
auto 以外のモードでは `get_inbox` で引き継ぎ予定を示し、寿命前の締め切りで入れ替える。

Concierge は通知を受け取ると `get_inbox` を呼び、`memory.handoffDue.signalId` の一致を
確認する。人が表示済みの ID を再入力すると、その通知が有効な間は同じ引き継ぎを促せる。
この通知は人の承認として扱わない。送信後は、同じセッションの引き継ぎの更新と、その後の
30 秒間の出力の静止を最大 3 分待つ。続いて全実行が終了するのを寿命の残り 3 分まで待つ。

削除に失敗したサンドボックスはホストが追跡し、削除を確認して隔離されたマウントの
リースを解放するまで、新しい起動を拒否する。削除用のハンドルがない場合は、Workplace の
停止とホスト上での確認・削除が必要になる。既知の制約として、削除待ちの情報はプロセス内に
保持し、Workplace の再起動をまたいで保存しない。拒否した起動の監査は新しい呼び出し ID
に記録する。各セッション終了時に監査をエクスポートし、結果を記録する。Workplace
終了時にも最終エクスポートを行う。
