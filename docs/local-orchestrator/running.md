# Run the local Concierge

From the agent-bootstrap checkout, use `bun run src/local-orchestrator/cli.ts`
with the same operator arguments as an alternative to the linked command.
To launch Concierge directly, use `bun run spike/local-orchestrator/concierge.ts --run`.

Use a macOS operator terminal with OSC 52 clipboard access disabled. Guest
output reaches that terminal directly. See the [terminal trust boundary](../trust-model.md)
for details.

## Prepare the host

- Install Bun and the mise-pinned Microsandbox 0.7.16 tool. Create
  `$HOME/.msb` or use an existing directory via the user config's
  `microsandbox.home` or the `MSB_HOME` override. The real path must be at
  most 40 bytes and the directory must be owned by the launching user
  with no group or other write permission (`chmod go-w`). Mode `0700` is
  recommended; doctor warns (`msb-home-privacy`) when other users can read
  it.
  Preload the digest-pinned Concierge image from
  `images/profiles.lock.json` and the pinned Alpine base image in that
  Microsandbox home. The base image serves Planner runs.
- Stage the pinned Alpine arm64 Claude CLI at
  `.local/claude-code/2.1.332/linux-arm64-musl/claude` in this checkout,
  or set `LO_CLAUDE_BINARY` to its absolute path. Stage the pinned Alpine
  packages under `.local/alpine/v3.23/main/aarch64/`. The filenames and
  checksums are in `src/claude-code.ts`.
- For default API-key mode, provision the API key in Keychain and configure
  its service name in the [private config file](../claude-code-auth.md#setup).
  `LO_CLAUDE_MODEL` defaults to `claude-opus-5-5`.

## Run the Executor on Codex

Concierge, Planner and Reviewer use Claude. Select Codex for the Executor
in the user configuration with `agent-bootstrap config edit` or in the
target's private `local.json` with `agent-bootstrap config edit --project
<name>`. Merge these keys into the existing version 1 file.

```json
{
  "version": 1,
  "actors": { "Executor": "codex" },
  "codex": { "model": "gpt-6.2-sol", "auth": "siwc", "workSession": true }
}
```

Choose a model in the pinned CLI's embedded catalog. Remove Executor from
any `mounts` or `secretEnv` grant. The Executor uses the profile selected
for the Task.

From the agent-bootstrap checkout, use the same registered target for each
target-aware command. Review the setup plan before authorizing downloads
and any required image builds.

```sh
target=/absolute/path/to/registered-project
agent-bootstrap setup --target "$target" --json
agent-bootstrap setup --target "$target" --allow-network
agent-bootstrap codex authorize
agent-bootstrap doctor --target "$target"
```

Setup verifies the release archive and stages the verified executable
under `.local/codex/`. On a macOS terminal, `codex authorize` opens the
browser for approval with an eligible ChatGPT account and workspace.
The host saves the grant in Keychain. Doctor checks the binary, catalog and
grant presence. Presence alone says nothing about the next refresh.

Before each Executor VM starts, the host exchanges the saved grant for
one access token. The guest sees a placeholder in
`AGENT_BOOTSTRAP_SUBSCRIPTION_TOKEN`. Microsandbox receives the value in
its host create process and substitutes it into the authorization header
for `api.openai.com:443`. The guest uses the derived catalog with
`tool_search` disabled. A run has no mid-run refresh and the Codex provider
has request and stream retries disabled.

| Code                            | Action                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `config-invalid`                | Follow `next:` to supply a model, remove a conflicting grant, stage the pinned binary, or choose a model in the verified catalog. |
| `siwc-missing`, `siwc-rejected` | Run `agent-bootstrap codex authorize` and retry the failed Task. The Executor VM did not start.                                   |
| `siwc-unavailable`              | Check Keychain and connectivity, then retry the Task. The Executor VM did not start.                                              |
| `codex-auth`                    | The Executor reported that the provider rejected the credential. Inspect the execution.                                           |

### Operator live check

1. Complete the setup, authorization and doctor steps above for a
   disposable registered target. Start `agent-bootstrap workplace --target
"$target" --dev-bridge` and open its private loopback URL.
2. Ask Concierge for a Goal with one small documentation edit using the
   base Task profile. Approve the Goal and Task registrations as prompted.
   Wait for the Executor and Reviewer, then inspect Task detail. Confirm
   **Executor（Codex）** and the configured model appear on the Executor
   run and review the candidate before deciding whether to integrate it.
3. Inspect the same Task with `agent-bootstrap --target "$target" show
<task-ref>`, then run `agent-bootstrap --target "$target" show-execution
<execution-id>` for the Executor. In the host audit database printed at
   launch, check the same invocation for `siwc-refresh` with status
   `started` and `ok` before successful sandbox creation and scoped
   provider egress to `api.openai.com:443`. The guest command checks the
   exact placeholder before calling Codex, so a completed turn exercises
   that check without displaying the environment value.
4. Open ChatGPT Settings → Usage → App limits → Manage limits for
   `agent-bootstrap` in the account that authorized the grant. Look for
   current-period usage attributable to the run. The earlier PoC observed
   the app listing. Usage attribution in this flow remains unverified.
5. When finished testing, `agent-bootstrap codex forget` requests
   revocation and removes the saved Keychain item. If revocation cannot be
   confirmed, disconnect Agent Bootstrap in ChatGPT settings. With the
   configured Executor still selected, a new test Task should fail with
   `siwc-missing` before VM creation. Authorize again if you want to resume.

Gate B remains unverified, including broader DNS, IPv6, LAN and metadata
denial, redirect and alternate-origin behavior, all credential surfaces,
and live refresh races. [Sign in with ChatGPT evidence record](../codex-subscription-credential-poc.md#gate-a-and-gate-b-status)

## Start or resume

The Concierge reads the target's base through a read-only mount at
`/repo`. The host materializes each base commit from Git objects into
`/repo/.commits/<commit>/` (tracked files only, `.local` excluded, unsafe
symlinks rejected) and points the relative symlink `/repo/current` at it.
The Concierge works from `/repo` and reads files through `/repo/current`.
`readlink /repo/current` shows the commit it sees.

The host refreshes the base without a restart. With `publish.enabled`, the
base is `publish.base` on `publish.remote` (default `main` on `origin`).
The host reads the remote head with `git ls-remote` and fetches the commit
into the private `repository.git` through the same host Git path that
publish uses, then pins it as `refs/ab/concierge-base`. It records
`session.base-authorized` before each fetch or pin and does not proceed if
that audit write fails. The `ls-remote` read itself is not audited. The
host never changes your checkout, branches or remote-tracking refs.
Without publish, the base is local `main`, as before. The host checks
every 60 seconds, and again before Goal design and Goal approval when the
last check is older than 10 seconds. It skips the remote check while a
host check job runs.

A moved base is materialized next to the old one and swapped in by an
atomic rename of `current`. A guest lookup of `current` can fail for up to
a second during the swap; read the file again. The host then records
`session.snapshot` with the new commit and its source (`local-main` or
`remote`). If a check fails, the Concierge keeps the last good commit and
the host records `session.base-refresh-failed` with a fixed code. A commit
that failed to materialize is retried after 10 minutes. Trees over 1 GiB
of file data or 200,000 entries are refused with `snapshot-too-large`. At
start, a failed or skipped remote check falls back to local `main`, and
the host keeps following local `main` until a remote check succeeds. Goals
drafted meanwhile use local commits; `session.snapshot` shows the source. Each
check removes trees retired for more than 15 minutes unless a pending Goal
proposal uses them. The best-effort cap defaults to 4 GiB and counts the
logical size of regular files. Over the cap, the host keeps the current tree
and guarantees the 15-minute grace period only for the most recently retired
tree. It removes other trees oldest first, starting with those without pending
proposals. It keeps pending trees if the always-kept trees alone exceed the cap.
The host writes `session.base-tree-removed` before it starts removing a tree.
If removal fails, a later check may record it again. Deletion runs in the
background. Previous-session directories are swept after 15 minutes and other
leftover snapshot directories after 24 hours.

Each Goal proposal records the commit the Concierge saw when it drafted
the proposal (`snapshotCommit` in `goal.proposed`). Approval uses that
commit as the planning commit, so a base that moves after drafting does
not change the Goal. `goal.registered` records it as `planningCommit` and
`conciergeCommit`, and records the base read at approval as
`baseAtApproval`. A difference means the base moved after drafting.
To plan on a newer base, draft a new Goal from the current snapshot.
A proposal without a recorded commit uses the base read at approval, and
approval stops and leaves the proposal pending if that read fails. The
operator CLI in another process reads the active Concierge session's
current commit, or local `main` when no session is active. A session
left active by a crashed launcher counts as active until it is reconciled.
After the Concierge stops, Workplace approvals use local `main`.

Register the bootstrap checkout once. From the repository root, preview
the launch with the direct launcher command. The linked command starts an
audited session with egress to
`api.anthropic.com:443` and `platform.claude.com:443`. The platform host
supports Claude Code's startup connectivity check. The gateway relays its
traffic without API key substitution. This is the default API-key policy.
Repository context and conversation content can reach the provider.

```sh
agent-bootstrap project add .
bun run spike/local-orchestrator/concierge.ts
agent-bootstrap concierge
```

Run one Concierge per target. Without a secret-file grant, launchers for
the same target in the same agent-bootstrap checkout share the named session
volume. The Concierge uses it for its guest home and its default configuration
directory.
A declared mount can replace that directory through the adapter's
environment allowlist. The launcher prints its session ID and audit database
path. Exit Claude Code to end the session and remove temporary files. If
the launcher process is terminated abruptly, its session record and
temporary files can remain until host-side cleanup, and the backend
lifetime still applies. To continue the latest conversation, use the same
target and `MSB_HOME` from the same agent-bootstrap checkout.

```sh
agent-bootstrap concierge --continue
```

Starting with a Concierge secret grant requires a current Concierge-specific
self-test pass for the variable, pinned CLI and containment configuration.
`agent-bootstrap doctor --target <path>` reports the pass state.

To prepare for the migration, stop the Concierge. Remove old Claude login
state from the encrypted volume and review the history and settings you want
to keep. If the old volume was shared or you cannot identify what is safe
to retain, start with a new empty dedicated volume. Move only reviewed
history and settings if you choose to retain them. The host does not remove
files automatically.

Keep `claude.auth` set to `external` and add `Concierge` to the actors of the
credential's `secretEnv.<VAR>` grant in private configuration. Then run setup
for the registered target from an operator terminal.

```sh
agent-bootstrap setup --target <path>
```

Before running `setup --target` to prepare the Concierge volume, update the
target Workplace to a version that includes PR #333. Once preparation starts,
even if it fails, that target cannot run a version predating #333; rolling it
back is not supported.

Setup prepares a volume only when the target's effective `secretEnv`
grants Concierge a secret file. It adds the encrypted volume to the user
config and a read-write mount in the target's private `local.json` for
Concierge alone. The mount has no `env` field. The host creates the AES-256
APFS image and stores its
passphrase in Keychain. Use `--yes` to apply the displayed plan without a
terminal when the operator has authorized the change. `--allow-network` is
only needed to download artifacts and build guest images. Running setup again
keeps a complete dedicated volume as configured. If setup reports conflicting
mounts or an incomplete volume it cannot recover, follow its `next:` guidance.

Run `agent-bootstrap secrets test <VAR> --target <path>` and confirm the
Concierge pass before starting. The self-test uses the same interactive
launcher, managed settings and mount layout with a throwaway history
directory instead of the volume. It launches twice, the second time with
`--continue`. The host types the containment probe as a `!` command so that
it runs in the CLI's Bash sandbox without the model, then asks the model to
try the file tools and the orchestrator stub. A root observer in the guest
reports namespaces, `NoNewPrivs`, seccomp and which processes hold the value
after the CLI exits. The pass is written only when this root-side and
host-side evidence passes; model answers never count. Use `--continue` for the same target if you
kept the history. The first secret-file start may have no history for
`/repo` in the dedicated mount. When `--continue` finds no conversation
file with content under `projects/-repo`, the launcher prints a notice and
starts a new conversation. The host will scan the entire dedicated volume under an
exclusive lease and refuse incomplete scans. Files are screened in overlapping
chunks of up to 64 KiB, each with deterministic decode and operation budgets.
The overlap covers the delivered credentials and their directly indexed
encodings and keeps at least 4 KiB of context for token patterns. Patterns
that depend on more context, such as arbitrary operator regexes or tokens spread
out by normalization, can cross beyond that window. Configured regexes still
run in a worker with its own timeout. The scanner checks all four base64
alignments of long runs and limits those runs to one decode. The host screens
relative symlink targets as text. Within the directory mounted in the guest,
parent traversal can reach only the link's own ancestors in that directory.

After a clean pre-start scan, the host marks the pinned CLI's first-run
onboarding as done in the dedicated directory (`hasCompletedOnboarding` in
`.claude.json`). Onboarding checks `platform.claude.com`, which secret-file
egress does not allow, so a fresh volume would otherwise exit at startup. The
host only creates the file or adds that flag to a regular JSON object; it
leaves links and unparsable files alone. The workspace trust prompt for
`/repo` still appears once for the operator, and the CLI keeps the answer in
the volume. Its default choice is "No, exit", so move to "Yes, I trust this
folder" before pressing Enter.

At the volume root, the scan skips the root-owned directories that macOS
creates on an attached image (`.fseventsd`, `.Spotlight-V100` and `.Trashes`).
Guests mount only a directory below the root and write as the host user, so
they cannot create or reach these. Their contents are not scanned. `.Trashes`
is root-owned, but `.Trashes/<uid>` belongs to the user, so a host-side move to
the trash lands there, outside guest reach. The same names owned by the user,
files and links are still scanned.

Each scan has a 2 GiB total budget for file data, relative paths and symlink
targets, a 200,000-entry limit and a 30-minute overall deadline. The private
volume lock database records scan starts, results and quarantine reasons.
Operator-managed configuration can stay if it is not replaced, rewritten or
removed during the lease. The fingerprint covers the device, inode, size,
modification time and entry type. Guest setup may correct ownership and
permissions, which the post-scan does not treat as a change. Any other new or
changed configuration entry quarantines the volume as `planted-config`.
The pinned CLI's server-fetched caches at the configuration root
(`policy-limits.json` and its signature and stamps, the `remote-settings.json`
signature and sync stamp, and a `remote-settings.json` that is exactly `{}`)
may change. Remote managed settings with content stay watched, so an
organization that has them gets `planted-config` at every launch. A signature
file in the exact form the CLI writes is screened with the JWS separators split
onto separate lines; see `docs/secrets/adr-0001-secret-files.md`.
Result rows include entries examined, bytes
screened (counting overlapping file data once) and scan duration in milliseconds.
Post-scan result rows also record the finish mode as `unarmed` or `delivered`.
A failed start before any credential delivery channel was armed can clear the
pending quarantine with a full pattern-only scan after confirming shutdown.

For a quarantined volume, confirm the VM is stopped and check the reason with
`agent-bootstrap volume status <name>` or `agent-bootstrap doctor`. If the
attachment has a stale lease, `agent-bootstrap volume detach <name> --force`
releases the stale lease and preserves quarantine. The CLI has no quarantine
reset. Preserve the encrypted image and inspect a copy in a private host-only
location with trusted disk-image tooling. Configure a new empty dedicated volume
to resume and move only reviewed history or settings into it.
See [Secret files ADR, S11](../secrets/adr-0001-secret-files.md#s11-concierge-を秘密ファイル方式で動かす).

The default Claude Code permission mode is `auto`. If Claude Code reports
that it cannot start in that mode, rerun with `--mode default`. The launcher
also accepts `--mode acceptEdits` and `--mode plan`.

## Start the operator workplace

```sh
agent-bootstrap workplace --target /path/to/project --dev-bridge
```

The workplace starts an audited Concierge in a host-managed terminal and
serves the operator API on the target's private Unix socket. It accepts
`--continue`, `--mode`, and `--claude-auth` and shares the same session
slot as the TTY launcher. For integration and host-check proposals,
`proposal.get` reads the approval details. The read-only methods
`proposal.files`, `proposal.fileDiff`, and `proposal.fileContent` read
the pinned file list, one file's diff, and its candidate content.

With `--dev-bridge`, open the private loopback URL printed at startup.
Keep the URL private. Workplace opens on the home screen. Use the round
**Concierge を開く** button at the bottom right to open the terminal. It
opens full screen at 840px or less and in a floating window on wider screens.
In full screen, **閉じる** takes focus when the window opens. Tap the terminal
to type. In the floating window, the terminal takes focus as it opens.
Use **閉じる** or press `Esc` while focus is in the window header to close
the window. Focus returns to **Concierge を開く** only if it was inside the
window when it closed. The terminal contents and session stay available.
Reloading starts with the window closed. A dot on the button means a Concierge
response started and finished while the window was closed.

The Workplace tab keeps the link token in `sessionStorage` until the tab
closes or Workplace restarts. Reloading the tab uses the stored token to
reconnect. Workplace removes the token from the URL, keeps it out of history
state and paths, and clears it when the host rejects it. Screens have URL
paths such as `/goals/G20` and `/tasks/G20-2`. Opening one starts at that
screen after connecting.

The home screen shows **あなたの判断**, **動いている Goal**, and **問題**.
Open **最近の動き** from **⋯** to see individual Task stages and changes
since your last visit. **すべての Goal** shows each Goal's status and
progress, with search and **実行中**, **待ち**, and **完了** filters.
Publishing again, retrying a Task, completing a merged Goal, and cancelling
a closed-PR Goal use the same confirmations as elsewhere in Workplace.
In Goal detail, use **← ホーム** or **← すべての Goal** to return to the screen
you opened it from. Goal details opened directly return to the home screen.
Use the **Goal** selector to switch directly to another Goal.
**いま注意が必要なこと** shows current failures and decisions with their
available actions. **Task の流れ**
shows the Tasks in order. Select a row to open Task detail. The tabs below
the flow provide Goal operations, delegation settings, history, and scope.
When the Goal is ready to export, **ブランチを書き出す** opens a
confirmation for the local branch in the launch target. A copyable
CLI command is available below the action. Goal and Task
refs can be used in the CLI. Within a Goal detail, `#m` is shorthand for
the Task with that number in the Goal.

On a closed decision card, **承認** opens a one-line confirmation. Open
**詳細** to read the evidence and use **承認** directly. **承認して統合**
records approval for the runner to integrate the candidate. Select two
to twenty proposals to approve them together. If a proposal changes,
the card reopens with the refreshed details. Withheld fields block
approval from Workplace. If a delegated decision is still pending,
**自分で答える** opens the evidence and asks you to confirm that you are
answering in place of the AI. Use the TTY CLI with the same target for
on-behalf answers.

For integration approval, open **ファイルと差分** below the evidence. The
file list puts paths marked **範囲外** or **要確認** first. Select a file
to read its unified diff, or open **ファイル全体** for the candidate file
with changed lines highlighted. The viewer flags mode changes, executable
additions, symlinks, and CRLF line endings. For binary files, it shows byte
sizes and the pinned diff rendered as text. The viewer reports omitted files
and truncated, masked, or withheld content. Approval covers the entire pinned
change, including files the UI cannot display. Review truncated or unviewable
content on GitHub if a matching pull request is available, or run
`git diff <base> <candidate>` with the commits shown in the viewer header.

Approving a Goal automatically schedules the Planner to decompose it into
Tasks. The Goal card tracks planning until the next decision arrives. A
pending or queued decomposition resumes on the next launcher start. A
full queue leaves the intent pending until capacity returns. An active
host-check job pauses Planner admission and queued runs until it finishes
or the operator clears the host-check block. If admission
fails or the Planner run fails or times out, open the Goal overview and
choose **Task 分割を再試行** (retry Task decomposition). For an interrupted
run, reconcile the previous launcher first. Retry starts a new execution
and is available while the Goal is active and has neither registered Tasks
nor a successful decomposition.
Open the home screen's **問題** strip to find **やり直す** when a failed
Task can be retried.
Confirming resets the Task's budget window and queues the same work.
**Goal を取り消す** requires a separate confirmation bound to the branch
head. If the Goal changes, review the updated Goal before confirming again.
**Concierge に相談** hands off a draft and opens the terminal when the draft
is ready for input.

`F6` moves focus between the work area and the Concierge terminal, or its
button when the window is closed. In the full-screen terminal, `F6` closes
the window and returns focus to the button.
The Concierge terminal passes `Esc` to the session. In the work area,
menus, confirmations and decision evidence handle `Esc` when applicable.
An open Workplace shutdown confirmation handles `Esc` before the
Concierge window header does.
Open **Settings > Workplace** for environment status, including the key, lock
and size. The **環境** section displays **環境を準備中** during a build.
For a missing or stale environment, **環境を作る** previews the network
destinations and builds in the background after confirmation.

Closing the browser leaves the session running. Choose **Workplace を終える**
in **Settings > Workplace** to end it. The confirmation shows the number of
running Tasks when any are active. The page reports when the session has ended.
Ctrl-C (SIGINT), SIGTERM, and SIGHUP request the same cleanup and return
exit statuses 130, 143, and 129 respectively. The launcher stops the
Concierge VM, releases its volume leases, closes its session, and flushes
audit before exiting. Repeated signals leave cleanup running. If cleanup
exceeds eight minutes or the launcher is killed, run `agent-bootstrap doctor`
and follow its recovery instructions. The launcher also requests cleanup
when its parent command exits and closes the lifeline.

### Workplace の版を入れ替える

ホームの「あなたの判断」に「Workplace の更新」のカードが出る。幅が 840px 以下で
カードが見当たらないときは「残り N 件を見る」を開く。更新の有無は稼働時のコミットと
手元の `main` を比較して調べる。
候補パスは自動で埋めない。開発用の worktree を検索せず、通知には `CHECKOUT` を表示する。
端末で確認した候補の合格状況は、コミット・設定・起動条件を結び付けた非公開の確認記録と、
手元の `secrets test` の合格記録から表示する。手元の `origin/main` に候補コミットが含まれると
確認できない場合は警告する。通知やこの照合では Git の取得や候補コードの実行を行わない。

1. 起動中の checkout はそのままにし、使うコミットを別の checkout に detached HEAD
   で用意する。追跡ファイルへの編集や未追跡ファイルを残さず、その checkout の
   `bun.lock` の依存と固定された実行資材を用意する。
2. Operator の端末で確認する。確認だけの操作では、永続 DB の移行、合格の記録、
   Workplace の停止は行わない。

   ```sh
   agent-bootstrap workplace update --target /path/to/project --candidate /path/to/ab-release --check
   ```

3. 同じ対象と候補で `--check` を外して実行する。元の `--continue`、`--mode`、
   `--claude-auth`、開発ブリッジの指定を引き継ぐ。PATH、XDG の設定・状態の場所、
   `GH_CONFIG_DIR`、Microsandbox・Claude の起動用環境変数が元の端末と違う場合は、
   停止前に変数名だけを表示する。起動前の照合と必要な移行確認のあと、稼働中の Workplace が新しい仕事の
   受付を閉じる。Task の段階、Planner、Investigator、Researcher、環境構築、ホスト検査、
   Concierge の起動、公開処理を待たせる。保留、未着手の Task、人の回答と承認は残る。
   実行中の仕事は結果の記録と、そのための基点の再照合まで続ける。枠待ちと新規の調査には
   入れ替え中と分かる応答を返し、呼び出し元の仕事を待たせない。
   実行中の仕事が終わり、使用中の VM 枠が空き、結果未確定の公開操作を照合できるまで待つ。
   照合できない間は Task の番号、操作、待っている理由を表示する。
   必要な `secrets test` は Operator が端末で確認して実行する。その後に候補と設定、合格、
   DB と Workplace の状態を照合して停止する。
4. DB の移行がある場合や互換性が不明な場合は、停止前に確認が出る。コマンド実行中は
   同じ対象の DB に書き込む別の操作を終えておく。確認後、旧版の後始末を確かめて
   から、永続 DB の WAL を含むバックアップを対象の `workplace-updates` 配下に
   保存する。移行後に同じ DB を旧版でそのまま使うことはできない。復旧は
   [ADR 0008 の手順](adr-0008-faster-workplace-deploy.md#永続-db-と起動失敗からの復旧)
   に従い、Task の journal や外部処理と照合して人が判断する。
5. 起動に成功すると、新しいブリッジの URL と、再開できる保留 Task の
   `task-resume` コマンドと停止理由・時刻が出る。修理案が検査を通過した場合は、
   イベント ID に続けて件名を「」で囲んで表示する。伏せた場合の表示は
   「修理案あり（伏せた）」の一行だけで、イベント ID と件名は省く。
   診断後に保留が差し替わった場合は、記録に残る元の停止理由と時刻も出る。
   「再開可能」は再開操作を受け付けるという意味で、停止原因が解消したことは保証しない。
   修理案のイベント ID が表示された場合は、`repair-drafts` の出力でその
   `id` を探して本文を確認できる。
   再開する Task は人が選ぶ。再開と起動失敗後の
   診断には、表示された候補 checkout の CLI を使う。通常の `agent-bootstrap`
   コマンドを使い続ける場合は、候補 checkout で `bun link` を実行してリンク先を
   切り替える。更新を実行した端末が新しいランチャーを保持し、端末を閉じると
   通常の起動と同じ終了処理を始める。

受付停止の期限は 30 分。ホームの「あなたの判断」にある「Workplace の更新」のカードと、
更新を実行した端末に、期限、待っている仕事、取り消し方が出る。
更新を実行した端末で Ctrl+C を押すか、別の Operator の端末から取り消せる。

```sh
agent-bootstrap workplace update --target /path/to/project --cancel
```

期限切れ、取り消し、照合や必要な検査の失敗、更新 CLI の終了では、停止の前なら受付を再開する。
再起動時も前のプロセスの受付停止を引き継がない。閉じた記録と再開理由は対象の `workplace-updates` に残る。
受付停止の前提監査が書けない場合は閉じず、閉じた後の入れ替え監査に失敗した場合は受付を開き、
Workplace と端末に表示する。
開始の製品入口は Operator の端末 CLI に限る。同じ UID のホスト上のエージェントは
Operator 用ソケット経由で人と区別できず、Touch ID などの人の存在確認は先送りする。

停止前にエラーが出た場合は、表示された段階を解消してから更新をやり直す。停止後に
エラーが出た場合は、表示された `doctor` と復旧手順に従う。旧ランチャーが所有する
VM と volume のリースが解放されたことを確認してから、新しい版を手動で起動する。

バックアップを完了できなかった場合は、保存が済むまで候補版を起動しない。旧ランチャー
の終了と、表示された DB へのほかの書き込みが終わったことを確認する。共有 DB が一覧に
含まれる場合は VM 枠を使う仕事の終了も待つ。新しい非公開ディレクトリを用意し、
一覧のうち存在する各 DB を SQLite の `.backup` で保存する。途中まで作られたバックアップ
から再開せず、すべての DB を同じ切替前の時点で保存する。`.backup` は WAL にある確定済みの
変更も含める。`state.db` と `audit.sqlite` の保存先は WAL モードにしておく。パスを実際の
表示に合わせ、各ファイルが保存されてから元の起動引数で候補版を起動する。

```sh
mkdir -m 700 /path/to/private-backup
sqlite3 -readonly /path/to/state.db ".backup '/path/to/private-backup/state.db'"
sqlite3 /path/to/private-backup/state.db 'PRAGMA journal_mode=WAL;'
```

起動確認の後に結果の監査だけが失敗した場合は、確認済みの Workplace が稼働を続ける。
別の対象の Concierge や手動で接続した volume は後始末の対象外となる。旧版へ自動で戻す処理はない。
入れ替えの開始・停止・後始末・結果の監査は対象の `workplace-updates` で確認できる。
受付停止に未対応の案 A の版では、動作中の仕事があれば更新を中断する。更新自体に未対応の版は、通常の終了・起動手順で対応版へ移る。

#### 診断・配備・再開の時刻を確認する

修理案 ID が入れ替え時に表示された場合は、その ID と入れ替えの監査 ID を使って
以下の手順で時刻を確認できる。入れ替えが複数ある場合は、
対応する修理を含む版を配備したと確認できる監査 ID を選ぶ。
対象の `state.db` を読み取り専用で開き、SQL 中の結果ファイルのパスと修理案 ID を置き換える。
`task.operator-action` の再開時のリビジョンを、修理案の保留または同じ実行 ID を引き継いだ
`repeat-hold` の保留と照合する。修理案の実行 ID に対応する最初の診断を記録順で選び、
そのリビジョンから診断元の保留にたどる。`ready` の結果監査の時刻を配備完了とする。
配備時点で記録済みの保留に対する配備後最初の再開を使い、診断から配備までと
配備から再開までを秒で表示する。

```sh
sqlite3 -readonly -header -column /path/to/project-state/state.db <<'SQL'
WITH deployment AS (
  SELECT CAST(readfile('/path/to/project-state/workplace-updates/UPDATE-ID.result.json')
              AS TEXT) AS data
), draft AS (
  SELECT * FROM events
  WHERE id = 'REPAIR-DRAFT-ID' AND subject_kind = 'task' AND kind = 'task.repair-state'
    AND json_extract(data, '$.status') = 'failed'
    AND json_type(data, '$.draft') = 'object'
), diagnoses AS (
  SELECT e.rowid AS position, e.at, json_extract(e.data, '$.revision') AS revision,
         json_extract(e.data, '$.decision.reason') AS reason
  FROM draft JOIN events e ON e.subject_kind = 'task'
    AND e.subject_id = draft.subject_id AND e.kind = 'task.investigator-finished'
    AND json_extract(e.data, '$.executionId') = json_extract(draft.data, '$.executionId')
), diagnosis AS (
  SELECT at, revision FROM diagnoses ORDER BY position LIMIT 1
)
SELECT original.at AS held_at, diagnosis.at AS diagnosed_at,
       json_extract(deployment.data, '$.at') AS deployed_at, resume.at AS resumed_at,
       ROUND((julianday(json_extract(deployment.data, '$.at'))
              - julianday(diagnosis.at)) * 86400, 3) AS diagnosis_to_deploy_s,
       ROUND((julianday(resume.at)
              - julianday(json_extract(deployment.data, '$.at'))) * 86400, 3)
         AS deploy_to_resume_s
FROM draft CROSS JOIN deployment CROSS JOIN diagnosis
JOIN events original ON original.subject_kind = 'task'
  AND original.subject_id = draft.subject_id AND original.kind = 'task.stage-changed'
  AND json_extract(original.data, '$.revision') = diagnosis.revision
  AND json_extract(original.data, '$.hold') IS NOT NULL
JOIN events resume ON resume.subject_kind = 'task'
  AND resume.subject_id = draft.subject_id AND resume.kind = 'task.operator-action'
  AND json_extract(resume.data, '$.action') = 'resume'
  AND (
    json_extract(resume.data, '$.revision') = json_extract(draft.data, '$.revision')
    OR EXISTS (
      SELECT 1 FROM diagnoses repeated
      WHERE repeated.reason = 'repeat-hold'
        AND repeated.revision + 1 = json_extract(resume.data, '$.revision')
        AND repeated.at <= json_extract(deployment.data, '$.at')
    )
  )
WHERE json_extract(deployment.data, '$.phase') = 'result'
  AND json_extract(deployment.data, '$.outcome') = 'ready'
  AND draft.at <= json_extract(deployment.data, '$.at')
  AND diagnosis.at <= json_extract(deployment.data, '$.at')
  AND json_extract(deployment.data, '$.at') <= resume.at
ORDER BY resume.rowid LIMIT 1;
SQL
```

結果が空なら、選んだ入れ替えで計測に必要な記録がそろっているか確かめる。
再開時の保留を修理案に結び付けられない場合や結果監査を書けなかった場合も、計測結果は出ない。

### Open the Workplace from your phone over Tailscale

On the Mac, replace `<port>`, `<host>`, and `<tailnet>` with your values.
Pick a fixed port from 1024 to 65535. Use the Mac's own `ts.net` name, in
lowercase.

1. Start Tailscale Serve with `tailscale serve --bg --https=443 http://127.0.0.1:<port>`.
2. Start Workplace with `agent-bootstrap workplace --target /path/to/project --dev-bridge --dev-bridge-port <port> --dev-bridge-allow-origin https://<host>.<tailnet>.ts.net`.
3. Open the second URL printed at startup on your phone.

If the port is in use, Workplace stops with `dev-bridge-port-in-use`.
Without `--dev-bridge-port` the port is random, so point Tailscale Serve
at the port in the printed loopback URL.

Read these before you use it:

- Never use Tailscale Funnel for this. Funnel publishes the service to the
  internet. `tailscale serve` keeps it inside your tailnet.
- Any tailnet device holding the URL is a full human operator, including
  host-check approval when `--dev-bridge-host-checks` is enabled. If others
  share the tailnet, or you share the Mac with other tailnets, restrict
  access to the Mac with tailnet ACLs.
- The token in the URL fragment is the credential. Do not share it. Move the
  URL to the phone by a direct channel rather than a synced clipboard, notes,
  or messages, and delete any copy afterwards.
- Do not serve anything else on the same `<host>.<tailnet>.ts.net` host name.
  Browsers send the device cookie to every HTTPS port and path on that host.
- `--bg` keeps serving after Workplace exits and across restarts. Stop it with
  `tailscale serve --https=443 off`.

The bridge still binds only to `127.0.0.1`. The origin flag allows the remote
`Host` and WebSocket `Origin` headers. The bridge checks each header
independently. Any device that reaches the bridge can use up its
connection slots for clients that have not sent the token yet. Use ACLs to
limit which devices can reach it.

#### Install the iPhone Home Screen app

The app requires iOS 16.4 or later for notifications. Pairing is available
only when Workplace runs with `--dev-bridge-allow-origin`.

1. Open Workplace using the private token URL. Only token sessions can issue
   pairing codes.
   In **設定 → 通知**, choose **コードを発行**. The code works once and
   expires after five minutes.
2. On the iPhone, open `https://<host>.<tailnet>.ts.net/` in Safari.
   Choose **共有 → ホーム画面に追加**.
3. Open Workplace from the Home Screen and enter the code and a device
   name. The app has its own cookie storage, separate from Safari.
4. In the app, open **設定 → 通知**, tap **通知を許可**, and accept the
   iOS prompt. Tap **テスト通知を送る** to check delivery.

The device credential expires 90 days after pairing or after 30 days of
inactivity. Only opening the app counts as use; receiving notifications does
not, so open the app at least once a month to keep notifications coming.
You can revoke it in **設定 → 通知**. Ten failed code entries within 15
minutes lock pairing until the window passes or a token session issues a new
code. The app reconnects
automatically after Workplace restarts, using the same credential. Workplace
audits device WebSocket sessions with `operator.device-session-opened` and
`operator.device-session-closed`. Close records are best effort and are
skipped during shutdown.

On each device, **設定 → 通知** has separate toggles for decisions awaiting
your answer (**判断待ち**), Task failures (**Task の失敗**), and Goal
completions (**Goal の完了**). Workplace groups new items and decision
reminders for 10 seconds and sends at most one of these notifications per
device and kind every two minutes. New-item notifications cover events
observed while Workplace is running. The two-minute limit also applies
between a decision digest and other decision notifications.

The Mac sends an encrypted payload to the push service in the subscription
(Apple's `web.push.apple.com` on iOS). The payload includes the notification
kind, count, view, and schema version. It also includes the total number of
pending human decisions for the app badge (`b`) when the count is available.
Scheduled digests include the age of the oldest dated wait in whole hours
(`h`), or a digest marker (`d`) when no item has a timestamp.
The request also includes the VAPID public key and the allowed origin as
the VAPID `sub` claim. The VAPID keys are stored in `operator/push/vapid.json`
in the project state directory with mode `0600`.

Workplace の更新のあとは、Service Worker を更新するため、各端末で一度アプリを開いてください。

### 判断待ちの再通知・バッジ・まとめ

Workplace は、受付箱に出た人の判断待ちが 1 時間、4 時間、12 時間続いた時点で
再通知します。Executor の質問、ホスト検査や CheckApproval、レビューやマージの
承認、範囲の確認、Goal の保留などが対象です。受付箱のカードに Goal や Task の
参照と題名、保留の種類、最後に再通知した時点の待ち時間を表示します。

Task は最後の人の操作のあと、最初に人の判断待ちに入った時刻から数えます。
rebase と検査・AI レビューを経て承認待ちに戻っても、その起点を引き継ぎます。
利用上限の回復待ちや AI が引き取っている判断は対象外です。AI の承認が失敗して
判断が人に戻ると、その時刻から数えます。

Workplace は約 1 分ごとに確認し、期限に達した段階を `thresholdMs` とともに
`inbox.human-wait-reminded` として記録します。停止中に複数の段階を過ぎた場合は、
到達済みの最新の段階だけを記録します。段階情報のない旧版の領収は最終段階として扱います。
Push サービスが受理したら `inbox.human-wait-delivered` を記録します。
判断が残っている間は、購読の復帰や再起動後にも未配送の最新段階を送信します。

対応する端末では、Workplace のアプリアイコンに判断待ちの件数を表示します。
プッシュの受信時と Workplace の画面更新時に件数を合わせ、0 件で消えます。
アプリを閉じている間は、次のプッシュを受け取るまで、前回の件数が表示されます。

ホストの現地時刻で毎日 09:00 と 21:00 に、判断待ちがあれば
「判断待ち N 件（いちばん古いもの X 時間）」を端末ごとに 1 通送ります。
時間は切り捨てて表示します。日時のない項目だけの場合は、括弧内の待ち時間を省きます。
前回のまとめ以降に Planner の回答や人による覆しがあれば、根拠の分類ごとに回答件数、
覆された件数、今の任せ方を表示します。初回は直前の予定時刻を起点に集計します。
Planner の件数だけでもまとめを送ります。覆された分類がある場合は、通知の
「任せ方を開く」または通知本体から任せ方の設定を開けます。それ以外の通知はホームを開きます。
スリープからの復帰や再起動後も、最新の予定時刻から 3 時間以内で未送信なら送ります。
まとめは予定枠ごとに `inbox.human-wait-digest` を送信前に記録し、再起動後の二重送信を防ぎます。
プッシュサービスでのまとめの保管期限は次の予定時刻までです（既定の送信間隔は 12 時間）。
再通知とまとめは、登録済み端末の **判断待ち** の設定に従い、夜間も送信します。

設定を変えるには、対象プロジェクトの非公開の `local.json` に次の項目を指定します。
再通知の段階はミリ秒で、値の小さい順に 3 つ指定します。まとめの時刻は
24 時間表記で最大 8 件指定し、`[]` で停止できます。稼働中に設定の読み取りに失敗すると、警告を出して
既定の間隔と時刻で続けます。

```json
{
  "version": 1,
  "humanWaitReminderStagesMs": [7200000, 21600000, 43200000],
  "humanWaitDigestTimes": ["08:30", "20:30"]
}
```

旧設定の `humanWaitReminderMs` に正の値がある場合は、その値を最後の段階とし、
最初の 2 段階を待ち時間に合わせて早めます。3 ミリ秒未満の値は、
段階を 3 つ設けるため 3 ミリ秒に切り上げます。新しい設定を指定すると優先されます。

### 認証の更新を知らせる

`agent-bootstrap config edit --project <name>` で対象の private `local.json` を
開き、必要な項目を追加します。下の例の `SERVICE_API_KEY` は、実際に
`secretEnv` で渡している API キーの変数名に置き換えてください。
`ANTHROPIC_API_KEY` はアダプターが予約しているため `secretEnv` に登録できず、
この通知の対象外です。

```json
{
  "authNotices": {
    "codexAfterDays": 30,
    "secretEnv": { "SERVICE_API_KEY": "2027-12-19" }
  }
}
```

Codex は認可を保存してからの経過日数で知らせます。更新時期の目安で、正確な
期限は分かりません。保存時刻の記録がない認可は経過日数が不明です。保存し直す
ときは `agent-bootstrap codex forget` に続けて
`agent-bootstrap codex authorize` を実行します。

API キーはホストの暦で期限の 14 日前・3 日前・当日以降に知らせます。
キーを更新したら設定の期限も書き換えてください。項目はどちらも省略できます。
`agent-bootstrap doctor` で Codex の経過日数と設定した期限を確認できます。
期限を指定した変数が `secretEnv` にない場合も、そこで確認できます。

Workplace の「あなたが答える」に対象と更新の手順が出ます。Push を登録した端末
には、その時点の段階を端末ごとに一度送信します。Workplace が止まっていた間の
段階はまとめて送らず、起動時点の段階を送ります。送信を試みた段階は再起動しても
再送しません。Push には更新の知らせだけが出ます。認証状態や Task の進行は
この設定で変わりません。

## Choose what the Reviewer can decide

**任せ方** controls the defaults for **Goal の登録**, **Task の登録**, and
**統合**. All three start at **人** and the rule list starts empty.
Choose **AI** to let the Reviewer answer eligible gates. The panel asks
for confirmation before changes that can widen delegation. Each Goal
can override Task registration and integration. Each Task can override
its own integration. **全体に従う** and **ルールに従う** defer to the next
applicable setting.

The host checks invariants first, then the Task override, the Goal
override, the first enabled rule that matches, and the project default.
An explicitly set project default supersedes any policy in model-written
content for that gate. Gates with untouched defaults retain their legacy
inheritance from approved model content. Existing in-scope Task
auto-registration applies until the operator configures the Task-registration
default, enables a Task-registration rule, or overrides registration on the
Goal. Other Task constraints still apply.

When the host delegates a gate, the approval Reviewer sees the gate's
effective policy and its source in `proposal.json`, along with any
restriction on allowed decisions. Goal and Task inputs omit the
model-written policy fields. When a Goal or Task proposal asks to
delegate more gates to AI, `proposal.json` lists them in
`requestedLoosening`. These gates are requested, not effective. The
Reviewer may reject an unjustified request, but only a human can approve
it. The effective policy is informational. The Reviewer evaluates the
proposal's acceptance criteria, scope, risks and test evidence. The host
determines who can answer. Codex inlines the complete approval inputs up
to 64 KiB total. With larger inputs the approval run fails without a
Reviewer verdict and the proposal stays pending for a human.

Integration requires passing verification and review for a Reviewer answer.
Changes to symbolic links and Concierge proposals require an operator
answer. Pending integration proposals from older databases also need an
operator answer when they lack the host's symlink check record. A model's request to widen delegation requires operator approval.
The Reviewer may still reject it when the gate allows delegated rejection.
Discarding a v2 Goal and changing its Task PR auto-merge setting are operator actions.

The **ルール** list is evaluated from top to bottom. Rules for Task
registration can check planned paths and the proposed maximum token
budget. Integration rules check the pinned candidate's changed paths and
Git diff counts. Changed lines are additions plus deletions. Binary
changes have an unknown line count, so they cannot match a line limit.
A missing count never matches a rule that requires it. A Planner's
category can narrow a rule that also checks a path, budget, or diff count.
The Task detail labels the category as the Planner's claim.

Use repository-relative patterns such as `docs/**` and `README.*`.
`*` matches within a path component and `**` is a whole component
that can span directories. To allow a planned directory and everything
in it, use a pattern such as `docs/**`. An exclusion also checks
descendants covered by a planned directory. Each rule shows how many gate
decisions it determined in the last seven days. **判断待ち** shows recent
Reviewer answers with the recorded policy source and the Reviewer's reason
as model text.

The TTY CLI uses the same target settings:

```sh
agent-bootstrap policy show
agent-bootstrap policy set integration human
agent-bootstrap policy goal <goalId> task-registration human
agent-bootstrap policy task <taskId> rule
agent-bootstrap policy rules set --file rules.json
```

For `policy rules set`, supply the entire ordered JSON array, with unique
IDs and consecutive zero-based `order` values. Pass an empty array to
clear the rules. For example:

```json
[
  {
    "id": "small-docs",
    "name": "Small documentation integrations",
    "gate": "integration",
    "action": "agent",
    "enabled": true,
    "order": 0,
    "conditions": {
      "pathsWithin": ["docs/**"],
      "pathsExclude": ["docs/private/**"],
      "maxChangedLines": 80,
      "maxChangedFiles": 4,
      "categories": ["docs"]
    }
  }
]
```

The target's events record the before and after values with origin `cli`
or `operator-ui`. A recorded decision keeps its original source when
settings change. The panel rejects an edit to a rule list or an override
that another operation changed after it was displayed.

## Work on another repository

Run the launcher and operator CLI from agent-bootstrap. Use the same
leading `--target` for operator commands to select the target's state.
The target must be a registered local SHA-1 Git worktree root with a
local `main` commit. Relative paths resolve from the operator's current
working directory. Without publish, the launcher uses the target's local
`main` regardless of the checked-out branch. With publish, it uses the
publish base as described in [Start or resume](#start-or-resume). For Task planning, Planner context comes from the
Goal's pinned commit and includes the target's `AGENTS.md`, `README.md`,
and tracked file listing.
The harnesses do not auto-load the target's `AGENTS.md` or `CLAUDE.md`.
Planner receives `AGENTS.md` as data in its task context.
For agent-bootstrap, Planner context also includes its local-orchestrator
docs.

```sh
target="$HOME/ghq/github.com/hisamekms/dagq-lite"
agent-bootstrap project add "$target"
agent-bootstrap concierge --target "$target"
agent-bootstrap --target "$target" status
```

Each project uses `${XDG_STATE_HOME:-~/.local/state}/agent-bootstrap/projects/<name>/`
for `state.db`, `audit.sqlite`, Git integration and observability data.
Its conversation volume is `lo-concierge-<name>`. Register the bootstrap
checkout with `agent-bootstrap project add .` to use it as the default target.

### Configure verification for the target

Preload the pinned Bun profile image and include it in the agent-bootstrap
profile lock. Configure the command before starting the launcher.

```sh
agent-bootstrap --target "$target" verification set --profile bun -- bun test
agent-bootstrap --target "$target" verification set --profile bun --timeout-ms 1800000 -- bun run verify:full
agent-bootstrap --target "$target" verification show
agent-bootstrap --target "$target" verification clear
```

`set` and `clear` require a host terminal and the exact confirmation phrase
shown in the prompt. The CLI records changes in the target's state database
and stores the verification configuration in its private `local.json`. Clearing the local value reveals any approved
or user verification command.
The optional `claude` section shares that file. `show` prints
`null` when verification is unset. The launcher reads single-command
configuration at startup. Keep it in place until existing integration
proposals are resolved, so integration can recheck each candidate with the
same command.

The credential-free Verification sandbox runs the fixed argv in the pinned
candidate workspace. Set `verification.timeoutMs` in `local.json` or use
`--timeout-ms` to set an integer from 1 to 3,600,000 milliseconds. The default
is 900,000 milliseconds. Verification uses the smaller of this timeout and
the Task's `maxExecutionMs`. Set both budgets high enough for the suite.
The Task's `maxExecutionMs`, from 1 to 3,600,000 milliseconds, also limits
each Executor command and each Task review command. The limit applies to each
command, not to the whole Task, so every revision and review gets its own
limit. The VM lifetime is the larger of 20 minutes and the command limit
plus time for sandbox setup and collection. Executor gets a 60-second
margin and Task review gets a five-minute margin. Setup that takes longer
than this margin shortens the command. When the command reaches the limit,
the host stops the VM and records the run as `timed-out`.
A nonzero exit uses the Task's revision budget. When available, the last
16 KiB of combined output is screened for credentials and saved in the
Executor's private revision notes. Task detail shows the latest screened
failure output. The journal records the raw tail's
SHA-256 digest alongside the verification result.
The VM keeps the command's full output in a file under `/tmp` until the
command exits, so a very noisy suite uses VM disk or memory for it.
A passing command allows review to proceed and the resulting
proposal records `verified: true`. Verification runs again at integration.
Without a suite, a human must answer the integration gate.

Use `agent-bootstrap config edit --project <name>` to declare an ordered suite
in the target's private `local.json`:

```json
{
  "version": 1,
  "verification": {
    "profile": "bun-glibc",
    "timeoutMs": 1800000,
    "steps": [
      { "name": "verify", "argv": ["bun", "run", "verify"] },
      {
        "name": "quint-full",
        "argv": ["bun", "run", "verify:quint"],
        "triggers": ["spec/quint/", "packages/core/model/"],
        "timeoutMs": 900000
      }
    ]
  }
}
```

Choose either `argv` or `steps`. Declare 1–16 steps with unique names and leave
`triggers` absent on at least one step so it always runs. Only the private
`local.json` may declare triggers. **End directory triggers with `/`.** A path
without the slash matches only that exact path. Matching uses case-insensitive
NFC normalization against changed paths, including both sides of a rename.
Like host checks, triggers do not follow symlink targets. A symlink change
requires every step, as do the shared host-check baseline changes such as
package and toolchain files, mode changes, and file type changes. Verification
runs every step if the pinned diff is unavailable.
A skipped step is only as safe as its triggers. List every input the step
reads, including imports and scripts outside the checked directory.

Selected steps run in declaration order in one VM until the first failure or
timeout. Later steps see the work tree, `/tmp` and home directory left by
earlier steps. Candidate code in an earlier step can therefore change what a
later step checks. The supervisor cleans up remaining verifier processes
before proceeding. With `user: "root"`,
only one step is allowed because a root step can forge later step results.

Each step uses the remaining suite budget, capped by its own `timeoutMs` when
set. A step that reaches its limit inside the VM is recorded as `timed-out`
and the run is a concern, as with a single command, not a revision. A failed
step uses the Task's revision budget. If the host deadline fires, the run is
also a concern. Task detail preserves
complete reported rows, marks the first unfinished selected step timed out
with unknown duration and exit code, and shows the screened tail when available.
Without a usable verdict stream, selected steps remain `not-run`.

The approval pins the declarations, profile, overall timeout and selection,
including a digest of all matching paths. A change to any of them for the same
base and candidate lapses the approval and requeues the Task within its retry
limit. Removing the steps configuration also lapses such an approval.
If a previously available selection diff temporarily cannot be read, the
approved integration is deferred for another attempt. A moved base follows
the normal stale-base handling.

### Declare host checks for the target

Set `hostChecks` only in the target's private `local.json`. Open it with
`agent-bootstrap config edit --project <name>`.

```json
{
  "version": 1,
  "hostChecks": [
    {
      "name": "runtime",
      "argv": ["/opt/homebrew/bin/bun", "run", "test:runtime"],
      "timeoutMs": 1800000,
      "env": { "MSB_HOME": "/private/tmp/target-msb" },
      "keychain": [{ "service": "target-runner-key", "env": "RUNNER_KEY" }],
      "triggers": ["packages/runtime/", "test/runtime.ts"],
      "approvalCarryOver": true,
      "vmCount": 1
    }
  ]
}
```

Declare up to eight checks with unique names of 1 to 32 lowercase letters,
digits, or hyphens. Each needs an absolute executable path as the first of
up to 32 nonempty arguments and a timeout from 1,000 to 7,200,000 milliseconds.
Use `env` for up to 32 literal, non-secret values and `keychain` for up to
eight item names and their destination variables. Variable names use
`[A-Z_][A-Z0-9_]*` and must be distinct across both fields. The host reserves
`PATH`, `HOME`, and `TMPDIR`. Declare `MSB_HOME` in literal `env`.

List 1 to 64 repository-relative triggers. A trailing slash matches a directory
prefix. Without a trailing slash, a trigger matches only that exact path.
Omit `triggers` to require the check for every candidate. An empty list is
invalid. `vmCount` defaults to zero and accepts integers up to four. A positive
count requires absolute paths for both the check's `env.MSB_HOME` and
agent-bootstrap's effective Microsandbox home. The two homes must be distinct,
and neither may contain the other.

`agent-bootstrap doctor --target <path>` reports whether the executable and
declared Microsandbox home are available, along with trigger and VM counts
and Keychain item names. Matching Tasks run the checks in declaration order
after approval. An approved host check reserves an exclusive turn in the
user-wide VM job pool. Jobs holding leases can finish while the check waits.
Later starts wait behind the reserved turn while its owner refreshes it at
least once every 10 seconds. Busy scheduling polls refresh a pending turn
every 3 seconds when admission is available. An idle turn stops blocking
admission. A cancelled waiter or an exited launcher releases its turn.
One-shot callers such as sandbox shell, secret test, environment or image
build, and volume shell do not queue, so a continuously polling exclusive
waiter goes first.
Recovery can still claim an exclusive lease to reconcile a durable
host-check block.

スケジューラーが 1 回の処理で起動済みの作業の完了を待つ間は、キューに入った独占待ちの順番も更新する。
heartbeat の更新は最後の枠の要求から 60 秒で止まり、順番は約 70 秒で失効する。
同じプロセス内では独占枠を待ち続け、次の poll で順番が再び有効になる。

Doctor lists configured slots and held retired slots individually and
summarizes free slots above the configured count as not configured. It
warns when slot 0 is held without a current launcher lease. Stop older
launchers before enabling more than one slot.
With `vmJobs.slots` greater than 1, Conductor's Planner, Executor, Reviewer,
and Investigator runs can share the pool with Concierge boot and the
audited volume shell. Admission uses the effective profile limits against
any configured `vmJobs.memoryMiB` and `vmJobs.cpus` budgets. A job whose
profile omits a capped resource or exceeds a cap reports the affected
setting. Concierge returns its boot lease when the VM is ready for terminal
attachment. Its resident VM and the Researcher pool are outside this budget.
At one slot, the default, Conductor work and Concierge boot are exclusive.

Check (including Verification VMs), host checks, recovery leases, and legacy
ActorRunner work remain exclusive. With multiple slots, an Executor checks
the environment cache first. Any prerequisite Provisioner runs exclusively
and returns its lease before Executor starts under a shared lease. After
Executor saves its candidate and returns its lease, dependency resolution
requests an exclusive lease only when it needs a Provisioner. A Goal note
update leaves dependency resolution runnable. If the note, project
instructions, or output language changes before Executor starts, Conductor
prepares a new turn with the updated input without counting an interruption.
The `sandbox shell`, `environment build`, `secrets test`,
and `build-profile` commands also take an exclusive lease. Direct developer
smoke scripts follow the repository's one-VM rule.

### Conductor の VM 枠待ちを調べる

対象の `state.db` を読み取り専用で開き、`TASK_ID` を置き換える。Goal の Planner を
調べる場合は `subject_kind` を `goal` にして Goal ID を指定する。
同じ待ちは `wait_id` でたどれる。`vm-slot-waiting` はその待ちで初めて現れた理由、
`vm-slot-overtaken` は追い越した実行、`vm-slot-acquired` は起動前の枠の割り当てを示す。
`vm-slot-wait-ended` の `outcome` は取消・drain・停止などで待ちを抜けた理由を示す。
枠が不要になり Conductor の実行が成功した場合は `succeeded` を記録する。

```sql
SELECT at, kind,
       json_extract(data, '$.executionId') AS execution_id,
       json_extract(data, '$.phase') AS phase,
       json_extract(data, '$.waitId') AS wait_id,
       json_extract(data, '$.reason') AS wait_reason,
       json_extract(data, '$.waitedMs') AS waited_ms,
       json_extract(data, '$.overtakes') AS overtakes,
       json_extract(data, '$.overtakenBy') AS overtaken_by,
       json_extract(data, '$.snapshot') AS pool,
       json_extract(data, '$.outcome') AS outcome
FROM events
WHERE subject_kind = 'task' AND subject_id = 'TASK_ID'
  AND kind IN ('conductor.vm-slot-waiting', 'conductor.vm-slot-overtaken',
               'conductor.vm-slot-acquired', 'conductor.vm-slot-wait-ended')
ORDER BY rowid;
```

`exclusive-queue` は独占列、`exclusive-drain` は独占の要求が共有ジョブの終了を待っている状態、
`exclusive-running` は実行中の独占ジョブの終了待ちを示す。
`cpu-budget` と `memory-budget` は資源不足、`slot-limit` は枠数の上限を示す。
`pool` には枠の種類、要求を加える前に使用中だった枠数と上限、CPU とメモリの予算・
使用量・要求量が入る。独占ジョブは 1 件として数え、記録されている資源量を使用量に出す。
共有ジョブの件数には、設定の枠数を減らした後も実行中のジョブを含む。未設定の予算や、
ジョブの重みが分からない場合などの取得できない値は `null` になる。再起動で閉じた待ちは
`runtime-restarted` として記録され、待ち時間は最後に監査で観測した値を使う。

Multiple slots are experimental until at least two real VMs have been
created and removed concurrently under the same `MSB_HOME`, with separate
egress, audit correlation, and credential delivery verified. Follow the
real-VM acceptance procedure in [Sandbox profiles](../sandbox-profiles.md#vm-job-admission).

Each check receives a fresh export of the pinned
commit, a fresh home and temporary directory, and the cached environment
from Verification when one was pinned. Cached artifact layers go into the fresh
home. The approval also pins mise tool layers. Those Linux tools are used in
the VM, and the host check uses its fixed host PATH.

In Workplace, select **ホスト検査の詳細を開く** from the Goal list or
**ホスト検査の詳細** from **判断待ち** or the Task detail. Review the
exposure statement, pinned diff, required commands, and matched paths. Tick
the exposure acknowledgement and, when shown, the path acknowledgement. Choose **承認** to run the checks and answer the
integration gate separately, or **承認して、通ったら統合** to integrate
after every check passes. A match in the human-review paths requires a
separate integration answer. Use **ダイジェストをコピー** to copy the full
approval digest. **却下** fails the Task.

Set `approvalCarryOver` to `true` on each check whose approval may carry
over. The default is off. Every required check must match the latest
eligible direct human approval for the same Task, expected base, and
Task attempt. An Executor revision stays in the same attempt. An operator
retry or host requeue recorded as `task.retried` starts a new one. An
interrupted, tampered, host-fault, or cleared run disqualifies its source
approval, including when the run used carry-over.

The host compares trigger and baseline path contents and modes in the
pinned commit, including executable and non-regular entries throughout
the tree. The check declaration, the real path and SHA-256 of `argv[0]`,
the ordered Keychain service names, the dependency environment archive
digest, and the sorted, unique protected paths must also match. The same
checks must be required in the same order.

With carry-over, the trigger list becomes a code-execution boundary.
When the other approval inputs match, a revision that changes only
ordinary files outside the triggers and baseline runs on the host with
the declared Keychain values without a human seeing the changes. Cover
all code the check executes with
triggers, or omit triggers to require an identical tree. When all
required checks opt in, the approval screen explains this behavior
before approval. When another answer is needed,
**前回の承認から変わった入力** shows the available changes for each check.
A changed path that the UI cannot represent (for example one with a
backslash or a control character) anywhere in the diff also forces a
human answer.

The `host-check.carried-over` event and Task detail show the original
approval and the bounded list of files changed since its candidate.
Before each check, the host rechecks the current pin and confirms that
the same source proposal and approval are still eligible. The tamper
snapshot includes the running Task's carry-over records. Integration
goes through its own gate.

To approve a v1 host-check proposal through the loopback dev-bridge, launch
Workplace with both `--dev-bridge` and `--dev-bridge-host-checks`. With only
`--dev-bridge`, the detail view shows how to restart Workplace with host-check
approval enabled, and the bridge returns `bridge-host-checks-disabled` on
approval requests. Rejection remains available.

Open **ファイルと差分** to review the pinned changes. The list puts files
marked **範囲外** or **要確認** first. Select a file for its unified diff,
or open **ファイル全体** to read the candidate with changed lines highlighted.
Workplace flags mode changes, executable additions, symlinks, and CRLF line
endings. Binary previews show byte sizes and the pinned diff rendered as text.
Approval covers the entire pinned change, including omitted files and content
the UI cannot display. When prompted, use `git diff <base> <candidate>` with
the displayed commits. If the protected path list was truncated,
approve integration separately after the checks pass.

Task detail shows the masked output tail and per-check result. The target's
state database records before and after audit events. A non-zero exit,
termination by a signal during the check, or timeout sends the masked tail
to the Executor as revision notes if the shared Verification and revision
budget has attempts left. The result and audit record include the signal,
and the revision notes identify a signal-terminated check. A tamper finding
records the run as `tampered`, and doctor and Task detail report the block.
The runner pauses all Tasks, revisions, integrations, and agent or delegated
answers for the target. The shared slot refuses new VM jobs until an operator
clears the block. Inspect and repair any changes to configuration, policies,
or approval records before clearing it. Task PR publication and merge
processing pause while the host Check block is in effect.

Host faults such as missing cached archives, Keychain errors, or cleanup
errors block the target and shared slot. Task detail and doctor show the
fault kind. Clearing a host fault reopens approval for the reviewed candidate
without spending an Executor attempt. The approval inputs are revalidated
before the check runs.

Tasks already failed with `host-check-cleanup-failed` in a v11 database
stay failed after upgrading to v12.

After an interruption, doctor reports the check, proposal ID and declared
`MSB_HOME`. Inspect that home and clean up any leftover VMs before clearing
the block. To clear a host-check block, open the affected Task in Workplace,
choose **ホストチェックのブロックを解除** in the warning banner, then choose
the same button again in the confirmation. The action calls the operator
API method `hostCheck.clearInterrupted` with the proposal ID as `id` and
`clear-interrupted-host-check <id>` as `confirm`. If the launcher
also left an active session, use the existing `reconcile` workflow. After
an interruption or tamper finding, retry the failed Task to submit a fresh
candidate for approval.
[Host checks ADR](../host-checks/adr-0001-host-checks.md)

### Run with secret files

Before collecting output for a [secret-file run](../agent-guide.md#secrets),
the Worker launcher removes newly created empty sandbox placeholders and
preserves pre-existing paths.

## Troubleshooting

### Claude Code cannot reach platform.claude.com

If interactive Claude Code exits at startup with "Unable to connect to
Anthropic services / Failed to connect to platform.claude.com: ENOTFOUND",
check the network audit. A denied DNS lookup for `platform.claude.com` with
reason `dns-not-allowlisted` means the checkout predates commit `41ea517`.
That commit allows `platform.claude.com:443` for the Concierge only, without
credential substitution. Update to a checkout that includes it, then rerun
the launcher.

```sh
agent-bootstrap concierge
```

### MCP tool calls return invalid-arguments

If a Concierge MCP tool call such as `status` returns `invalid-arguments`,
the Host API rejected MCP `_meta` in `tools/call` params. Commit `d45c1f8`
fixed this. Update to a checkout that includes the fix and restart the
launcher. To continue the conversation, use the same checkout and
`MSB_HOME`.

```sh
agent-bootstrap concierge --continue
```

## Recover after a crash

Workplace automatically recovers a scheduler session when its journal has
a matching `MSB_HOME` digest and an owner PID, that process has exited,
and the ownership checks find no remaining VM reservations or volume leases.
It records unfinished Conductor work as interrupted before resuming Tasks.
Started Investigator runs and Planner answers to Executor questions go to
the operator. The Publisher checks the remote state of unfinished operations
before attempting them again.

If Workplace reports `session-busy` after a crash, confirm that the old
launcher has stopped. Run the operator CLI with the same target and database
as Workplace. This also covers cases where the system has reused the PID.
If an older record lacks the digest or PID, follow the recovery steps below.

```sh
agent-bootstrap reconcile
```

The command displays the active sessions, queued or running executions,
and running Tasks. Type `reconcile <count>` with the combined count shown
in the prompt. The transaction ends the sessions and marks unfinished executions and ordinary running Tasks
failed with code `interrupted`. The CLI prints the affected
records. Reconciliation performs no replay and leaves pending proposals
available for operator review. If the preview changes before confirmation,
run the command again to see the current records. For a scheduler session
ended by this command, Workplace accepts the recorded confirmation that the
old launcher stopped and still checks for its resources before recording the
unfinished work as interrupted.
Workplace compares the `MSB_HOME` digest recorded at scheduler startup before
checking ownership. A digest mismatch stops automatic recovery. Start
Workplace with the original `MSB_HOME` in that case.

未完了の旧記録に `MSB_HOME` のダイジェストまたは PID がない場合は、
旧 launcher と VM の停止、および予約とリースの解放を確認する。
その記録を復旧できる更新前の版（#334 の `3c09c65` 以降、#341 の `76370c7` より前）を使う。
この範囲の版はダイジェストの照合をせず、PID のない未完了の実行も中断として記録する。
元の `MSB_HOME`、同じ target とデータベースを指定する。
旧セッションが active のままなら、その版の `agent-bootstrap --target <path> reconcile` を
実行し、表示された件数で確認する。続けてその版の Workplace を起動し、未完了の
Conductor 実行の復旧を済ませる。現行版の `reconcile` でセッションを閉じた場合も、
Conductor 実行の復旧は更新前の版で行う。更新前の版の Workplace を正常に停止してから新版を起動する。
強制終了するとダイジェストのない active セッションが残り、新版の起動が再び止まる。

If startup reports `conductor-previous-resources-active`, check the VM names,
reservation paths and volume names shown with the error. Use the same
`MSB_HOME` as the old launcher. Stop all launchers and confirm that backend
work has stopped and the listed VMs are absent, using the host's Microsandbox
management procedure if cleanup is needed. Remove only the corresponding
`.agent-bootstrap-create-*` files after confirming absence. See
[Sandbox profiles](../sandbox-profiles.md) for reservation recovery. Check any
listed volume with `agent-bootstrap volume status <name>`. After confirming
that its VMs and other users, including volume shells, have stopped, clear a
stale lease with `agent-bootstrap volume detach <name> --force`. Run
`reconcile` if the old session remains, then start Workplace again. If the
ownership check could not be read, check access to the original `MSB_HOME`
and volume lease records before retrying.

For an interrupted or uncertain integration, reconciliation also checks the
private Goal branch and integration journal. It records success when the ref
is at the authorized candidate, or fails the Task with
`integration-interrupted` when the ref is still at the approved base. If the
ref points elsewhere, inspect it and its journal before continuing. With a
custom `--db`, pass `--target <path>` before `reconcile` so it can locate the
target's private repository.

### Resume a v2 Executor Task

After a gate fails, the Conductor returns its results for that candidate
in one feedback bundle. AI review waits for the gates to pass. When the
AI Reviewer requests changes, the bundle combines their findings and
any advisory Check results available for the reviewed candidate at that
point. The bundle lists unfinished advisory Checks by name with a `pending`
status. A Task holds for the
operator at `min(budgets.maxRetries, MAX_REVISIONS)` round trips. Rebase
collisions accumulate on the same Task, including during human review.
The first two return the Task to implementation. At three cumulative
collisions on the same Task, Workplace shows a `collision-limit` hold in
the inbox and the Executor stays idle. In the Task details,
**main に合わせて作り直す** (`task-review <task> rebuild`) starts a fresh
Executor session from the latest main, keeps the collision count, and
sends the new candidate through Check, AI review, and human review.
For a hold during human review or in the merge queue, **再開**
(`task-resume <task>`) tries rebase once with the current candidate.
If it collides again, the Task returns to the same hold. If Investigator
applies the hold to a failure during implementation, Check, or AI review,
**再開** retries the stage that stopped. When the rebuild is waiting to pin
its base, **再開** first retries obtaining the latest main.

v2 では、Task の受け入れ条件に `criterion-2: …` のように書かれた ID を、
AI レビューに渡した Goal ノートの条件 ID と照合して、その Task の担当条件を決めます。
照合では英字の大小や全角・半角、ハイフンの表記ゆれを吸収し、Goal ノートの ID を記録します。
Reviewer が `pass` を返しても、担当条件を一つでも `unmet` と評価していれば、
ホストは判定を `revise` に変え、条件 ID と根拠をフィードバックの先頭に付けて
Executor に差し戻します。Workplace の Task 詳細の「記録」には差し戻しの理由が表示されます。
この差し戻しも通常の修正と同様に往復を 1 回消費し、
`min(budgets.maxRetries, MAX_REVISIONS)` に達すると既存の上限で保留します。
`unclear` や担当外の条件の `unmet` は監査に記録し、判定は変えません。

The host keeps one private WorkSession snapshot per Task under
`work-sessions/` in the project state directory. Claude Code resumes by
default in v2, including for eligible Executors using secret-file delivery.
Codex resumes when `codex.workSession` is `true` in the user configuration or
the target's private `local.json`. The setting defaults to `false`, and the
repository declaration and approved layer reject it.

Research MCP works during fresh and resumed runs. Each invocation receives a
new endpoint and route token through a separate guest input. The endpoint
closes at the end of the run. If a captured transcript contains the route
token, the host discards that capture and records `research-route-token`.
The host omits WorkSession restore and capture when the selected Research
command lacks the session arguments.

Executor mounts, operator debug mounts, interactive runs, Verification,
Researcher runs, and commands with separate stdin use fresh conversations.
The Worker secret self-test starts a disposable fresh session and checks its
capture. The audit records why missing, invalid, oversized, owner-mismatched,
or delivery-mode-mismatched snapshots start fresh. The host binds snapshots
to plain delivery or to the exact secret-file variable name. Snapshots
created before that metadata was recorded start fresh.

Missing, invalid, oversized, or timed-out captures leave the last good
snapshot available. The next run starts fresh if no usable snapshot exists.
The capture audit records the accepted transcript's size in bytes.

The Executor receives the Task fields and any pending feedback. A resumed
conversation that already received the round's feedback continues without a
repeat. A fresh conversation after a checkpoint receives the bundle labeled
“Same feedback as before.”

A credential match holds the Task as `credential-leak`. With secret-file
delivery, the host also compares the transcript against that invocation's
exact delivered value in memory, on capture and before restore. A match or
an incomplete secret-file transcript screen holds the Task as
`credential-leak`. Other incomplete screens hold it as `scan-incomplete`.
After addressing the screening problem, the
Operator can resume an `implement` hold. Before the next Executor launch, the
host discards the stored snapshot, including its screen-blocked marker,
and audits the reset and the Operator's decision. The Executor starts a
fresh conversation and any pending feedback is screened before delivery.

For a long Task, the Executor can end a turn with
`.agent-bootstrap-progress.json` in the workspace. It contains three
strings, `verified`, `remaining`, and `next`, within 2 KiB. The host saves
a private Git checkpoint under `refs/agent-bootstrap/checkpoints/` and stores
the screened note with the Task. A malformed or oversized note is discarded.
If appending the framed note would exceed the Task fields limit, the host
records `task.progress-dropped` and sends the Task fields alone.

The next Executor turn starts from that round's checkpoint, including after
crash recovery, and retains the journal's Executor base and environment.
Within a round, the checkpoint contains the Executor's latest changes on
top of the candidate that received feedback. A candidate rejection that
starts a new round closes the old round's checkpoints. Checks, AI review,
and publishing use the final pinned candidate.

After eight checkpoints in an implementation round, the Task holds with
`checkpoint-limit`. The Operator can resume to let the Executor finish the
round from the last checkpoint. Further checkpoint requests hold again.
A restart that discovers a saved checkpoint counts toward `interrupted-limit`. The host holds with `journal-attempt-limit`
when another journal would exceed the Task's available attempts.

Terminal Tasks currently retain their private snapshots, checkpoint rows,
and refs. Automatic cleanup requires coordinating the state directory,
SQLite, and the private Git repository so recovery can finish cleanup
safely after a partial failure.

## Answer an Executor question in Workflow v2

An Executor with WorkSession enabled can pause at a private checkpoint and
ask a structured question. Workplace releases its VM slot and uses the
Goal's read-only Planner for one routine answer, within the Task's recovery
budget. The question turn has no Researcher endpoint. If the Planner has a writable mount, Workplace hands the question
to the Operator. A repeat with new evidence can use another attempt. Specification
decisions, large scope changes, approval, host checks, secrets and repeated
questions with the same evidence go to the Operator. Planner failures, an
invalid Planner answer, an interrupted Planner turn and an incomplete
question or answer screen also go to the Operator. Credential hits hold the
Task as `credential-leak`.

新しい質問は、詳しい根拠（`evidence`）と本文（`text`）に加えて
`card` を持ちます。形式違反があると、ホストは作業をチェックポイントに
保存し、欄と規則を記録して Executor に 1 回差し戻します。
再提出も違反したときは、利用できる本文と根拠を Operator に渡します。

In the Workplace inbox, choose **Task <ref> を開く** on the
**Executor の質問** card. Enter the answer in Task detail, or run
`task-answer <taskId>` in an operator TTY. The question view shows the wait
target, when it began, the last progress point and the next automatic
event. An answer is recorded with its provenance and delivered as Goal note
data to the same Executor WorkSession. Use the dedicated approval and
host-check controls for those grants. Keep credentials out of the answer.
Answering during a `task-budget` hold resumes the Executor with its current
recovery budget usage. The separate Resume action resets that usage.
Projects whose Executor configuration disables WorkSession cannot use
Executor questions.

## Merge a v2 Task PR

A v2 Task PR starts with **Description** when the candidate commit has a message
body. The host removes its `Agent-Bootstrap-*` trailers and retains the commit
message truncation marker if present. GitHub shows the description as a
plain-text block with Markdown rendering disabled. The Task, acceptance
criteria, and verification sections follow. The description budget is the
smaller of 16,000 UTF-16 code units and the space remaining within the
60,000-unit body limit after reserving the host sections and the description
wrapper. The host puts `[PR description truncated]` inside the block when
shortening the text and omits the block if there is too little room for the
marker and one code unit. If the host sections alone exceed the body limit,
the host uses `[PR body truncated]`. The existing 3,584 UTF-8 byte budget for
the Executor commit message still applies.

Check が通ると、ホストは資格情報を検査済みのタイトルと本文を
`/review/pr.json` にまとめます。タイトルと本文全体の `prContentDigest` と、
タイトルと公開用の説明欄の `prDescriptionDigest` を、Reviewer に渡す前に
統合ジャーナルの `review.authorized` に記録します。レビュー結果の
`review.submitted` にも同じ値が残ります。

PR の説明に必要な記述があるかは、Reviewer が `/review/pr.json` の公開用本文で確認します。
担当する Goal 条件の記述が不足していて `unmet` と報告された場合は、ホストが
通常の修正フローに戻します。条件ごとの ID、判定、担当の有無、資格情報を検査済みの
根拠は UTF-8 で 300 バイトまで（日本語で約 100 文字）を採用し、統合ジャーナルの
`review.submitted.criteriaDigest` が指す
同じディレクトリの `note-<digest>` に記録します。同じ ID が複数あれば最初の評価を採用し、
`unmet` があればその評価を優先します。Goal ノートに存在しない形式上有効な
ID も担当外の所見として記録します。ホストが判定を変えた場合は、同じイベントに
`override: "criterion-unmet"` と該当する `unmetCriterionIds` が残ります。

Workplace adds a review item to the inbox when the Task's PR is ready. Open
the PR and review the changes. To approve the revision and authorize the host
to merge it, choose **承認してマージ** in Workplace or run
`agent-bootstrap task-review <ref> approve --merge squash`. Use `merge` in
place of `squash` to request a merge commit. API clients send `task.review`
with `action: "approve"`, the chosen `merge` method, and the `reviewDigest`
from `task.get`.

Use **承認のみ** or `agent-bootstrap task-review <ref> approve` to approve
with a separate merge decision when Goal auto-merge is off. Wait for `human-merge` and use
`agent-bootstrap task-merge <ref> squash` or `task.merge` with the current
revision, chosen method, and `reviewDigest` from `task.get`. Workplace and
the CLI display the matched human-review and protected paths before confirmation. The same inbox item links to
GitHub if you prefer to merge directly there. Keep the reviewed head
unchanged and confirm the base is current before merging on GitHub. To
request changes from the review stage, use
`agent-bootstrap task-review <ref> revise --note-file <path>`.

ホストがマージする直前に、人間の承認、自動承認、リベース後に引き継いだ
承認のいずれでも、現在の公開用テキストを照合します。タイトルと説明欄が
AI Reviewer の確認した `prDescriptionDigest` と一致しなければ、
`pr-description-unreviewed` を記録し、新しいレビュー試行に戻します。
承認を引き継ぐ場合は、承認の根拠となったレビューを参照します。
旧形式のパスにダイジェストがない場合は `prDescriptionEvidence: "legacy"`、
AI のパスなしで人間が公開済みの PR を承認した場合は
`prDescriptionEvidence: "human-approved"` をマージ前の監査に記録します。

同じ候補コミットのまま GitHub でタイトルや本文が編集された場合、ホストは
認証情報が含まれていないことを確認し、観測したテキストとダイジェストを
`task.pr-content-observed` に保存します。承認を取り消し、
`pr-content-changed` を記録して、新しい AI レビュー試行に戻します。
Reviewer は `/review/pr.json` で GitHub 上のテキストを確認します。
パスしたテキストが GitHub に残っていれば、その内容を保持して承認・マージを
進めます。ホストが公開したテキストに戻った場合は、人間の承認に進む前に
ホストの公開用テキストで AI レビューをやり直します。編集に認証情報が
検出された場合は、Task を `publish-screen-blocked` で保留します。
Workplace に保留理由を表示し、テキストは保存しません。
編集が繰り返された場合は作業履歴の試行上限を適用します。

GitHub のテキストがホストの前回公開時のままなら、ホスト側のレンダリング変更
として扱います。公開内容を更新し、必要に応じて AI レビューをやり直します。
修正やリベースで候補コミットが変わった場合、新しい候補の初回公開時に、
同じ PR の以前の候補で公開または観測したテキストを、新しい候補から生成した
ホストのテキストに置き換えます。
以前の編集に対する判定がパスでも差し戻しでも、この扱いは同じです。
本文のダイジェストは改行を LF にそろえ、末尾の空白を除いて計算します。
ホストが PR を作成・更新した直後の照合でダイジェストが一致しない場合は、
その処理を `publish-pr-failed` として扱います。

squash マージでは、照合したタイトルに `(#番号)` を付けた件名と、
照合した PR 本文を指定します。merge コミットでは、件名に
`Merge pull request #番号 from オーナー/ブランチ` を使い、照合した PR
タイトルを本文の先頭行に置いてから PR 本文を続けます。件名を組み立てる
ための情報がなければ、本文だけを指定します。空の本文は改行 1 文字で
渡します。マージ直前に GitHub 上で PR が編集されても、ホストが照合した
テキストをコミットに使います。本文と件名の指定の有無はマージ前の監査の
`mergeMessagePinned` と `mergeSubjectPinned` に記録します。

If main moves, the host rebases the candidate and repeats Check. For a
human-approved Task, it also repeats AI review and can carry the human
approval to an identical patch under the conditions below. A change to
Check or review evidence also invalidates approval
and restarts the relevant stage. A host-authorized Task shows `host-merge`
or `remote-checks` with a deadline while GitHub blocks it. A sibling awaiting
the outcome of another merge on the same base shows `merge-fence` with a
deadline. After investigating a merge hold, use `task-resume <ref>` for a
fresh retry window. If GitHub refuses the merge method, resume and authorize
the other method. An accepted request can still complete on GitHub after
`merge-unconfirmed`, so it continues to fence that base until the host
observes the merge or the PR closes. A request whose outcome is unknown,
such as one that failed without a recognized reason, also keeps the fence.
The Task neither rebases nor sends again until GitHub shows the PR merged
or closed, or a fresh read shows the PR still open and proves that the
request did not merge: the PR is at the same head while main still equals
the base, the PR is at a different head (GitHub only merges the expected
head), or the PR is still open at the same head ten minutes after the
request. Closing or merging the PR also clears an unknown outcome. After
`merge-unconfirmed`, check the PR on GitHub. If it merged, resume to record
completion. To stop the merge, withdraw the Task or close the PR.

When GitHub reports a merged PR before supplying its merge commit, the host
polls for up to ten minutes from the first such read. If the commit is still
missing at the deadline, the Task is held as `merged-unbound`.
After verifying the merge, Workplace marks the Task `done`. The Goal stays
active while the Planner replans after the batch is terminal.

## Configure v2 review tiers and auto-merge

Set the Goal switch under its delivery settings in Workplace or run
`agent-bootstrap set-auto-merge <goal> <off|squash|merge>` in a terminal and
type the displayed confirmation. v2 Goals start at `off`. The setting applies
to Task PRs in that Goal. Update the project's tier rule through
`agent-bootstrap config edit --project <name>` in the target's private
`local.json`.

The [D7 revision](adr-0006-five-stage-workflow.md#d7-人のレビューはリスクの階層で分ける)
specifies a private `review.autoMerge.goalDefault` for new v2 Goals.
Until that revision is implemented, use the per-Goal setting above.

```json
{
  "version": 1,
  "review": {
    "autoMerge": {
      "mode": "ai-tier",
      "maxChangedFiles": 10,
      "maxChangedLines": 300,
      "sampleRate": 0
    }
  }
}
```

| Project mode | Goal switch | Task tier | Approval                            | Merge authorization      |
| ------------ | ----------- | --------- | ----------------------------------- | ------------------------ |
| `human-only` | Off         | Human     | Operator                            | Explicit operator action |
| `human-only` | On          | Human     | Operator                            | Goal switch              |
| `ai-tier`    | Off         | Human     | Operator                            | Explicit operator action |
| `ai-tier`    | On          | Human     | Operator                            | Goal switch              |
| `ai-tier`    | On          | AI        | Rule after Check and AI review pass | Rule                     |

`human-only` is the project default. With `ai-tier` and the Goal switch on,
human review is still required for human-review paths, Check protected paths
and grading inputs, a CheckApproval in the current attempt, a diff the host
cannot read, a diff exceeding either configured limit, or a Task that has
had a rebase collision. The host counts additions plus deletions from Git.
Omitted limits are unlimited. A line
limit routes binary changes to human review because their line count is
unavailable. Changes outside the predicted footprint are recorded.
Workplace shows the tier and the reasons on the Task.
The `repository-control-paths` reason always requires human review for
`.github/**` (including workflows, CODEOWNERS, Dependabot and actions),
`CODEOWNERS` at the repository root or under `docs/`, and `.gitmodules`,
`.gitattributes`, `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`,
`GEMINI.md`, `.claude/**`, `.codex/**`, `.cursorrules`, `.cursor/**`, and
`.gemini/**` at any depth.
Both sides of a rename are checked. Other reasons
include `ai-review-unavailable` for missing AI review evidence,
`check-evidence-unavailable` for missing evidence under the current Check
configuration, `rule-approval-void` for a voided rule approval,
`rebase-collision` when the Task has had a rebase collision, and
`human-approval-not-carried` if a human-approved Task needs another review
after rebasing even though it qualifies for the AI tier. The
`carry-source-unverified` reason means that the host cannot verify the source
of a carried human approval and requires a new human review. The
`review-tier-reasons-invalid` reason means that the host found a malformed
saved review-tier record and requires a human review.

Automatic merges require GitHub's **Require branches to be up to date before
merging** rule. With base enforcement absent or unverified, the host reports
`remote-enforcement-unverified` and waits for merge authorization. An
explicit operator authorization can proceed, and the host records the
enforcement status. The host records sampling for every observed rule-approved
merge. `sampleRate` accepts 0 to 1 and defaults to 0. If a saved
`sampleRate` is invalid, the host always samples the merge and records
`sampled: true` and `rateInvalid: true` in `task.auto-merge-sampled`.
Sampled merges appear as informational inbox items with a PR link.
Strict detection does not account for ruleset bypass actors or classic
branch protection with `enforce_admins: false`. Admin or bypass tokens
weaken the guarantee.

After an operator sets the Goal switch, if the host finds the queued
rule-approved Task's PR still open, it voids the rule approval and returns the
Task to human review. Setting the same method again also voids the
approval. An explicit `task.merge` can still be voided by a switch change
while its underlying rule approval is queued. A
human approval stays valid across a switch change. After a clean rebase
the host always reruns Check on the new head. It issues a fresh rule
approval without rerunning AI or human review when the patch ID, Check
version, review-rule version, and Goal switch revision match, the switch
is still on, the Task still qualifies for the AI tier, and no newer human
decision exists. Carry-over records both bases and heads and links the
new approval to the prior one. The host verifies that link against the
original approval and the rebase record. If it cannot verify the link, the
AI review evidence must match the current base, head, and journal attempt.
Rule carry-over requires configured Checks. Legacy verification reports
`diff-unavailable` when evaluating the AI tier.

When a person approves a patch, the host records its patch ID and the
reasons for human review. After a clean rebase, it reruns Check and AI
review on the new head. If both pass, the patch ID and Check and review-rule
versions match, the new tier adds no human-review reason apart from the Goal
switch or project mode, and the approval is still the latest decision, the
host records the carry-over and binds the human approval to the new base
and head. If both pass and the approval
cannot carry, a human reviews the rebased PR. A failed Check or AI review
follows the usual workflow. The Task record shows which approval was carried.
An explicit human merge authorization carries with the approval and is
recorded as `carried-human` in the merge precheck. The host requires verified
strict remote enforcement for this trigger. If enforcement is absent or
unverified, the Task waits for `task.merge` with
`remote-enforcement-unverified`. An operator who authorizes the current
tuple can proceed with any enforcement status.
The host verifies each link in the chain of carried human approvals against
its source approval and rebase record. It also verifies any carried merge
authorization. If any link cannot be verified, the host records
`task.approval-invalidated` with reason `carry-source-unverified` and waits
for fresh human approval. Goal auto-merge can use a carried human approval
only after the host verifies the entire chain.
A carried approval by itself waits for `task.merge` when Goal auto-merge
is off. When it is on, the Goal switch authorizes the merge as for any
valid approval, and verified strict remote enforcement is still required.
An older approval without recorded patch or tier evidence goes through
human review again.
When saved review-tier evidence is malformed, the host records a normalized
`task.review-tier` event. The host validates the latest record's binding before
looking up the current review tuple, then checks the matching record's tier,
reason codes, path lists, and counts. An invalid binding or payload could
previously allow an automatic merge. The Task now enters or stays in human
review until an operator approves it. Workplace displays a normalized human
tier with the `review-tier-reasons-invalid` reason.

The host adds `malformedReasons: true` to the first normalized event per Task
and reports the Task ID and `review-tier-reasons-invalid`. If the malformed
record already has this marker, each repair carries it forward. The normalized
event omits the malformed value and its shape. The host keeps the reason when it
reevaluates the same tier inputs, including after diff access recovers. The
review tuple consists of the head, base, journal attempt, review-rules version,
Goal auto-merge setting revision, Check configuration version, Check version,
and whether Checks are current. When any tuple item changes, the host
reevaluates the new inputs on their own.

保存済みのレビュー階層の記録が壊れている場合、ホストは正規化した
`task.review-tier` を記録します。現在の組に対応する記録を探す前に最新の記録の
照合項目の型を確かめ、一致した記録の階層、理由コード、パスの一覧、件数も検証します。
従来は照合項目や記録の内容が壊れていても自動マージされる場合がありました。
今後は人が承認するまでレビュー待ちになり、Workplace には
`review-tier-reasons-invalid` が付いた人の階層を表示します。

Task ごとに最初の正規化記録に `malformedReasons: true` を付け、通知には
Task ID と `review-tier-reasons-invalid` を出します。壊れた記録の側にこの印が
あれば、修復のたびに引き継ぎます。正規化記録には壊れた値や
壊れ方を残しません。差分が再び読める場合も、同じ組の階層を再評価するときは
理由を引き継ぎます。組には head、base、試行番号、レビュー規則の版、Goal の
自動マージ設定の revision、検査設定の版、検査の版、検査が最新かどうかが
含まれます。どれかの項目が変わったら、新しい組の入力で評価し直します。

引き継がれた人の承認は、rebase の記録を順にたどって元の人の承認を
確認できたときに有効です。マージの許可も引き継いでいる場合は、元の許可を
照合します。出所を確認できない場合、ホストは承認 ID と
`carry-source-unverified` を `task.approval-invalidated` に記録し、
Goal の自動マージが有効でも、受付箱に再承認待ちとして表示します。
main の更新で clean rebase が繰り返されたり、修正依頼で候補が変わったり
しても、改めて人が承認するまで、公開する組ごとにレビューの階層を
「人」にします。Task 詳細の待機理由と階層の理由は
`carry-source-unverified` です。`human-approval-not-carried` は、
rebase 後にそれまでの人の承認を引き継げなかった場合の理由です。
現在の PR を確認して改めて `approve` してください。承認後に明示的に
マージを許可するには `task.merge` を使います。続けない場合は
`withdraw` で取り下げられます。

`answerer.carried` または `carriedFrom` が記録された人の承認は、
引き継ぎとして検査します。`answerer.carried` の値は `true` のみ有効で、
`"true"`、`1`、`{}`、`false`、`null` などの値は無効化して監査に記録します。
デプロイ直後は、旧版が記録した進行中の引き継ぎ承認が受付箱に再承認待ちとして
出ることがあります。

When a clean rebase from the merge queue requires another Check run, the host
charges one `clean-rebase-rerun` attempt to the Task recovery budget. Time
spent running Check and AI review for that rerun also uses the budget. Before a
potential rerun with an exhausted budget, the host probes using local Git
objects. If the probe confirms that the candidate is empty or already applied,
the host withdraws it without refreshing the remote base. Otherwise the Task
holds as `task-budget`. Clean rebases from human review
use the normal Check and AI review path outside this rerun budget and streak.
The third consecutive merge-queue rerun adds an informational inbox item
with the PR link when available. Tasks with at least three consecutive
reruns take priority when they return to the merge queue.
Within each group the queue stays FIFO, and the host sends at most one
merge per destination per cycle. A return to implementation or an operator
resume starts a new streak. GitHub polling and merge waits do not spend
recovery attempts.

When the candidate has no diff against its main base or rebase shows that its
change is already on main, the host records `task.already-applied` with
`result: "empty"` or `result: "already-applied"` and withdraws the Task by rule.
This applies to Planner-created and human-created Tasks. The inbox and PR
comment identify the reason and the inbox links to the PR when one exists.
The host checks main before closing an open PR. If main moves and cancels a
withdrawal after the host commented, the host posts one correction. A
provider without PR comment support holds as `publish-comment-unsupported`
before the host authorizes a PR close. GitHub matches withdrawal and correction
comments by body and the authenticated `gh` user's login. Use a user token.
GitHub App installation tokens and bot identities fail closed with
`publish-close-failed`.

After the host closes a withdrawn Task's PR, it deletes the Task's `ab/`
head branch under a lease against the last confirmed push. The PR must still
be closed, and the branch must have no open PRs. PRs a human closed keep their
branches. Cleanup backs off, stops after ten transient failures, and never
holds the Task. Cleanup needs audit evidence that the host itself closed the
PR. Withdrawals recorded before this cleanup existed lack that evidence and
keep their branches.

The Planner sees the withdrawal reason in the Task list. If a human lands
the change directly on main and this was the Goal's only Task, the Planner
still gets a completion turn. A withdrawal alone supplies no completion
evidence. When a completion proposal lacks verified evidence, the Goal
shows `completion-evidence-invalid`. An Operator who verifies the change on
main can add a human decision to the Goal note citing the relevant criterion
ID, for example `criterion-1`. The note edit opens a new planning turn and
the Planner can cite that decision as completion evidence. Operators can
still resume legacy `rebase-empty` and `clean-rebase-limit` holds.

When GitHub reports a merge before returning its commit, `task.get` shows
`merge-commit-pending` and the reconciliation deadline. The host polls for
up to ten minutes, then holds as `merged-unbound` if the commit is still
unavailable.

When upgrading from before PR 7b, v2 Goal switches start at `off` until an
operator sets them. The repository-control rules version changes again in
PR 7c for the Cursor and Gemini paths. Queued approvals under the previous
version invalidate once and restart from Check.
An approval from before explicit merge
authorization requires `task-merge` once the candidate is approved again
and the Goal switch is off.
An unresolved 7a merge intent or a PR merged in GitHub across the upgrade
can appear as `merged-unbound`. Follow the inbox link to Task detail and
confirm the merge in GitHub before choosing **マージを受け入れる** or using
`accept-merged`. This records the Task as complete at the observed PR head.

## Set Task pacing in Workflow v2

In the target's private `local.json`, set `pacing.goalConcurrency` to 1–8
(default 1) to limit how many Tasks each Goal can have in progress. The Planner
proposes a batch when the Goal is idle and plans again once that batch is
terminal. Tasks each open a PR to main and acquire a VM job lease for each
stage that needs a VM. Lowering `goalConcurrency` never stops started Tasks. An
older binary uses a limit of 1 in registration order, so a later started
Task in a batch pauses until earlier Tasks finish or the binary is
upgraded.

Sibling PRs in a batch are checked against their own base. The host sends
one merge request per base branch per cycle and waits for a fresh main after
a sibling merge. Automatic host merges require verified strict base
enforcement. GitHub's **Require branches to be up to date before merging**
setting also protects direct GitHub merges when main advances in the same
cycle. Task and recovery budgets are spent per Task, so total Goal spend
can grow with `goalConcurrency`.

プロジェクト全体で起動準備中・実行中の仕事を制限するには、そのプロジェクトの
private `local.json` に `pacing.projectConcurrency` を 1〜8 で設定する。
実効上限はこの値とユーザー設定の `vmJobs.slots` の小さい方で、省略時は VM 枠数を使う。
VM を使わない仕事も上限に数え、枠待ちと人待ちは除く。共有 VM はホスト全体の枠数と
CPU・メモリの予算を使う。Check、ホスト検査、依存ビルドは独占枠を待つ。

Set `pacing.maxWaitMs` to 0–86,400,000 ms (default 3,600,000) to cap a Task's
wait for an already-started Task. Set it to 0 to start immediately and record
a timeout. The recorded wait counts from the first pacing wait, or from the
plan pin when the Task did not wait, until Executor acquires its first VM slot.

## Read an Investigator diagnosis in Workflow v2

On a diagnosable hold, the Conductor starts a read-only Investigator when a
VM slot becomes available. Task details show when diagnosis is running and,
when available, the classification, evidence, recommendation, and
Conductor's routing decision. The Investigator receives screened excerpts
from the Task trace, CheckRuns, guest output, and the Executor's Goal note slice.

The Conductor can return feedback to the Executor's WorkSession, retry the
stage once within budget, or ask the Goal's Planner for an in-scope replacement.
A human-registered Task and a withdrawal that would end its Goal stay with
the Operator. Replanning can replace at most two consecutive Tasks per Goal.
A merge resets the count. The Conductor hands off a replacement when its
diagnosis has the same classification, stage, and target as the original Task.
A later hold on the same Task goes to the Operator when its stage, target, and
evidence all match.

When a round-trip, Collision, or replan limit requires an Operator, Workplace
shows the hold and guidance immediately. A diagnosis can appear later when a
VM is available and the Task has recovery budget left. Task detail shows the
diagnosis while the diagnosed hold is current. Auth failures, usage
limits, credential hits, and path violations skip diagnosis.

The Investigator runs in a fresh base-profile VM with the Planner's read-only
Claude tool policy, no project mounts, no WorkSession, and no Researcher access.
With external authentication, add `Investigator` to `secretEnv.<VAR>.actors` in
private configuration to deliver that variable by secret file. Rerun
`agent-bootstrap secrets test <VAR> --target <path>` after updating the grant.
Without an Investigator grant, external authentication leaves the Investigator
disabled and preserves the original Task hold. `agent-bootstrap doctor`
reports the missing grant for Workflow v2.
The Investigator requires the same current containment pass as the Planner.
A matching pass for the same variable, pinned CLI, and containment
configuration covers both actors.

Secret-file launches use only the built-in provider egress to
`api.anthropic.com:443`. For an API-key launch, put any required additional
HTTPS destinations under `egress.Investigator`.
Investigator receives added egress only from its own actor key.

## Diagnose and retry a failed Task

Workflow v2 retries a stage when the trusted host's `network_events` show
a transient failure for that invocation. It retries up to twice per stage
run, after 30 and 120 seconds, with at most 10 minutes of retry backoff per
Task. Verification infrastructure failures can also retry Check twice per
stage run. Those retries use the stage limit and Task recovery budget.
`budgets.maxRetries` no longer applies to verification infrastructure
failures. A Check marked flaky can rerun once after a test failure. The
host records the charge before authorizing recovery work.

A Task defaults to 24 automatic recovery attempts and six hours of active
recovery work. Only time spent on recovery attempts, including retried runs
and re-executed stages, counts toward that budget. Auto-resume waits, human
holds, and normal Executor work are excluded. When the Operator resumes a
`task-budget` or `stage-retry-limit` hold, the Task and stage counters reset.
The `task.recovery-budget-reset` event retains the previous usage. To
override the defaults, add `recovery` to the target's private `local.json`
and restart Workplace.

```json
{
  "version": 1,
  "recovery": {
    "maxAttempts": 24,
    "maxElapsedMs": 21600000,
    "deadlineMs": 1800000
  }
}
```

Workplace shows when a wait started, what will resume it, and its deadline.
Waiting releases the VM slot. Workplace uses the stall monitor's audited
`host-network` detection and clearance events for host outages. During an
outage, the Conductor runs one scheduled transient stage retry at a time
to check recovery. After the two regular retry opportunities, it waits
1 minute, then 2, then 4, doubling up to 10 minutes between runs. The
Conductor audits each start and result. Network failures leave the retry
pending. Boundary failures retain their existing stops. Both use no round
trips. A failed Check or a Reviewer revision request counts as a normal
round trip and holds the Task at `round-trip-limit` when it reaches the limit.
A Reviewer concern holds the Task for the ordinary review recovery flow
without using a round trip.

A completed Executor or Reviewer call can confirm connectivity, including a
Reviewer concern with a completed provider response. Offline Verification
can advance the Task while the outage remains active. A non-network failure
with no evidence of renewed connectivity ends the outage wait early and
records `probe-stage-failed` with the underlying reason. The Conductor
then handles the stage failure under the ordinary rules. It records
unexpected exceptions with their reason codes and fences discarded attempts
before reusing a journal. The probe result, outage decision, and resulting
Task transition share a transaction. Executors waiting for a VM release
their reservations during the outage. If the retry candidates are withdrawn,
the stall monitor reevaluates the available Task evidence.

`recovery.deadlineMs` applies to waits for host outages, provider usage
resets, and transient stage retries. The default is 30 minutes and the
maximum is 24 hours. A Task resumes automatically after a usage-limit
failure only when the failed execution records a verified reset time after
the start of the wait and before its deadline. The Codex evidence in this
repository identifies the usage-limit category and provides no reset-time
format. The Claude Code fixture says `resets at 7pm` without a date or time
zone. Both CLI adapters leave the reset time unrecorded and these failures
go to the Operator.
An expired wait becomes a `recovery-deadline-passed` hold. The Operator
can use the resume action in Workplace to cancel a wait before its
deadline. During a host network outage, that action preserves a scheduled
transient stage retry and its deadline so it can still run as a probe.
Budget holds also have a resume action. Review `task.recovery-attempt`,
`task.recovery-duration`, and `task.recovery-exhausted` for measured usage.
Invalid private recovery settings pause the Conductor and report a
configuration error. Correct the settings and restart Workplace to resume.

In Workplace, open the Task and expand **Task の詳細** to see recent
execution result codes, guidance for known failures, and the environment
key and cache/build status when available. Use **やり直す** in **問題**
to confirm a retry. For `env-missing`, check the environment in
**Settings > Workplace** and build it before retrying.

When an actor process fails, the Task and **問題** show the actor and a
diagnostic label such as **利用上限**, **混雑**, or **時間切れ**. A
Reviewer or Verification execution failure has its own label. Expand
**実行エラーの出力** to see up to 2 KiB of diagnostic text when it passes
credential screening. Concierge receives the diagnostic class and any
screened CLI subtype through `get_task_failure`.

When the Provisioner fails while preparing a Task's environment, expand
**VM のコマンドの出力** in the failure card. It shows the last 60 lines of
the guest command output after credential screening, and the path of the
full log on the host with a copy button. Concierge gets the last 8 KiB
through `get_task_failure`, marked as untrusted data. See
[Guest command output](../trust-model.md#guest-command-output).

Use **次の試行への指示（任意）** to attach an instruction to the retry. The
instruction can contain up to 2,000 Unicode characters, including tab and
newline. The host rejects blank instructions, other control characters
(including carriage returns), and invisible format, separator and private-use
characters such as bidi overrides, zero-width characters (including the
joiners used in emoji sequences) and variation selectors. Only the
Workplace accepts an instruction; the CLI retries without one. The host also
rejects the instruction if credential screening detects a possible secret or
cannot complete. If screening finds a possible secret, remove it and submit
again.

The host provides the instruction as the read-only file
`/review/operator-instruction.txt` to the Executor and Reviewer for that
attempt, including revision rounds, and to the agent Reviewer that evaluates
its integration proposal. The approval Reviewer may use the instruction as
evidence of the operator's decision and still judges the candidate within the
Task's scope, acceptance criteria, and policy. A later retry carries an
instruction only if the operator supplies one for that retry. Host requeues,
such as after a lock conflict, appear as 指示なし in the Task's retry history.
The history shows each saved instruction and displays tabs as four spaces.
The retry audit event records only the instruction's SHA-256 digest and
character count.
The attempt journal, approval execution result, and agent's
`proposal.decided` event record the SHA-256 digest of the delivered file.
The file frames the instruction, so its digest differs from the retry audit
event's digest. The host refuses an agent decision if the supplied digest
does not match the file for the proposal's attempt. The delivered file counts
toward the approval Reviewer's input limit, so a large candidate diff with an
instruction can end the approval as oversized; decide such a proposal
yourself.

The host uses the attempt in effect when the proposal was created, so a later
retry cannot replace the instruction. Approval requires the latest pending
proposal when it starts and when its decision is recorded. A human takeover
cancels a queued approval or supersedes a running one.

Executor failure reason labels rely in part on guest-controlled signals,
including exit statuses and result envelopes. The labels are advisory only.
The host never uses them to authorize an action. Task detail and
`show <taskId>` may include a screened final Executor report, limited to
the last 8 KiB after credential masking and display-control removal.
The model writes that report, so treat it as a hint that may be wrong.

A Claude result marked `is_error` produces `executor-failed` before
candidate creation, even if the process exits successfully and the
Executor changed files. When a Codex Executor times out, killing the guest
prevents the shell's EXIT trap from forwarding the Codex final-message
file. The failure reason is `executor-timeout` and the report is absent.
For `path-violation`, the host withholds the rejected paths when their
note cannot be saved or screened.

Use the Reviewer execution ID from the Concierge status or operator
events to inspect a failed review or invalid agent approval verdict.
When available, the execution result contains a bounded `rawAnswer`.
The CLI escapes terminal control characters in that model text.
For a Task stopped by `review-concern`, Workplace detail reads show the
latest Reviewer's findings after credential screening and terminal escaping.
The Problems view also shows them through `problem.list`.
Findings may be masked or withheld. The Workplace can copy clean findings
into an editable retry instruction, which is validated and screened when sent.

```sh
agent-bootstrap show-execution <executionId>
agent-bootstrap retry-task <taskId>
```

For a failed Task, type the confirmation shown at the host terminal prompt.
The prompt displays the canonical short ref if you invoked the command with one. The scheduler can pick up the registered Task during an
active Concierge session or the next launch. The normal retry limit is
six per Task. Each retry starts a fresh token budget window.
Use `show <taskId>` to see the current budgeted usage and the total
across all attempts. Use the same `--db` as the launcher if you supplied
a custom path.

### Retry beyond the limit

After six normal retries, a failed Task offers **上限を超えて再試行**
in Workplace. The confirmation shows the Task title, the normal retry limit,
the retries used, and the overrides remaining. It states that the override
is recorded in the audit. Each confirmation grants exactly one more attempt,
and the same optional instruction rules apply. A Task can receive up to six
overrides, for a maximum of twelve retries (thirteen attempts).

The `task.retried` audit event records `retries`, `origin.channel` set to
`operator-ui`, `budgetReset: true`, `beyondLimit: true`, the normal `limit`,
the number of `overrides` including this one, and `overrideLimit`. When an
instruction is present, the event also records `note.sha256` and `note.length`.
The request carries the confirmation token
`retry-beyond-limit <taskId> <expectedRetries>`, which the host checks.

The CLI `retry-task` command stops at the normal limit. The Concierge Host API
and MCP have no retry method. The host never requeues a Task automatically
once it reaches the normal retry limit.

### Scope growth

In v2, Task paths describe the expected edits. The Executor makes all
changes needed for the acceptance criteria in the same Task and explains
changes outside the plan in the commit message. The host records grants by
candidate, shows changes outside the Task plan in Task detail and to the
Reviewer, and requires human approval before merging changes to human-review
or protected paths. v2 still reads the scope-growth settings and applies the
existing Task registration rules. The v2 Executor continues editing when
scope growth is off or a path calls for human review before merge.
See [ADR 0002](adr-0002-task-scope-growth.md#改訂-2026-12-11v2).

In the legacy workflow, the following scope-growth settings govern Worker edits.

The host can grant a Worker candidate paths outside the Task plan. The
Goal scope states the intended work. Workplace shows the granted paths and
gray categories in Task detail and the integration diff. Grants outside the
Goal scope record `goal-scope-outside`. The host rechecks current rules before
integration. The Reviewer sees changes outside the Goal scope. The PR
description shows the list from the diff at PR creation when available.

Use `policy scope-growth off` in the operator CLI to disable scope growth for
the project, or add `--goal <goal-id>` to disable it for one Goal. Use
`policy scope-growth on` to clear the switch at that level.
Per-Task human integration overrides, path-based human rules, and protected
or human-review paths block grants.
Operators can mark a uniform task-registration default or Goal policy with
`--binds-scope-growth true`, or set `bindsScopeGrowth` on a delegation rule.
A fresh database starts with no marks. A uniform setting that resolves to
`human` allows scope growth and records `policy.gray-allowed` until an operator
marks it, at which point it blocks the grant. Settings that resolve to `agent`
allow scope growth regardless of the mark. The upgrade from a database without
scope-growth settings marks existing uniform human gates, including disabled
human rules without path conditions.
Other gray changes, such as deleting a file or changing an environment key
file, also record `policy.gray-allowed` with the grant.

For environment key files granted in the gray zone, the host-check detail
and CLI `show <proposal-id>` list the affected paths, the `package.json`
`scripts` diff, and lockfile changes. A grant recorded after a candidate's
host-check approval prevents carrying that approval to a later candidate.

### Replace a Task with a wider scope or withdraw it

In Workplace, use **範囲を足して置き換える** when a Task needs additional
files or revised instructions. Edit its description and acceptance criteria,
then preview the replacement. Add exact repository-relative file paths, one
per line. Directories and paths containing `.git` are disallowed. The
replacement may include up to eight files outside the Goal scope, counting
any inherited files outside that scope. The Goal scope stays the same, and
the replacement Task starts with a fresh retry count of zero. Review the
changes in the preview, then choose **置き換えを確定**. The button sends the
preview's phrase,
`supersede-task <ref> <first 12 hex characters of the replacement digest>`,
with its revision. If the Task changed after the preview, the host rejects
the request. Workplace then shows the error and lets you preview again.

For a failed Task, use **Concierge に相談** to put a request in the Concierge
input. Send it when ready. Concierge uses `get_task_failure` to read the
failure and any screened Worker note, then uses `draft_supersede` to save a
replacement draft. Choose **Concierge の案を開く** to review the prefilled form
and preview.
The draft never changes the Task. Only the operator can confirm its
replacement in Workplace. The host drops the draft when the Task changes
state, including when it is superseded or withdrawn.

A legacy Worker that needs a file outside the Task plan covered by a human-review or
protected path rule can write
`{"outcome":"needs-scope","paths":["exact/file"],"reason":"..."}` to
`/tmp/agent-bootstrap/needs-scope.json` instead of editing that file, and stop.
The host reads this request only when the Worker exits normally with no
changes. If the Worker also changed any path, the host ignores the request and
the normal flow (for example `path-violation`) applies.

- The file holds at most 4,096 bytes of UTF-8 JSON with exactly these three
  keys.
- `paths` lists 1 to 8 exact repository files. The host rejects directories
  (with or without a trailing `/`), `.git`, `:`, control characters, case-folded
  duplicates, invalid scope paths and paths that contain credentials. It drops
  paths that the Task already allows and paths without a matching human-review
  or protected path rule.
- `reason` is at most 500 characters. The host masks credentials in it and keeps
  it only in the attempt journal.
- An invalid request is dropped and recorded as invalid in the journal. The
  failure then stays `no-changes`.

A valid request fails the Task with `needs-scope` and records a
`task.scope-requested` event with the paths, the SHA-256 and byte length of
the reason, and the paths that match human-review patterns. The request is
evidence only. It grants no scope, creates no proposal or draft, and does not
change retries. Workplace offers it as an unconfirmed suggestion that opens the
normal replacement form, and `get_task_failure` returns it to Concierge. When
the operator confirms a replacement, `task.superseded` records `source`:
`operator` (default), `concierge-draft` (the current draft) or `worker-signal`
(the current request). The source records where the form started, not who
wrote each path, and the host refuses a source without its current draft or
request.

In secret-file mode the host screens the request for delivered secrets even
when it will ignore it, and a match fails the collection as for any other
output. Claude Executors may write only that one extra file. This changes the
secret-file containment fingerprint, so run
`agent-bootstrap secrets test <variable> --target <path>` again after
upgrading.

The preview warns when the description or acceptance criteria appear to
exclude an added file. Each warning links to the relevant line in the editor,
and you can still confirm the replacement while warnings are visible.

Integration follows the existing approval policy. Use Workplace when the
proposal includes paths configured for human review. Other changes outside the
Goal scope are shown as gray in the diff and PR description.

Use **この Task を取り下げる** when the Task is no longer needed. The
preview lists dependent Tasks and pending Task proposals. Resolve them before
withdrawing. Then choose **取り下げを確定**, which sends the preview's
phrase, `withdraw-task <ref> <retries>`, with its revision. If the Task
changed after the preview, Workplace shows the error and offers
**もう一度確認する**. A Goal's Tasks are complete when every Task has succeeded, been
withdrawn or been superseded, and at least one Task has succeeded.

Both actions are available for failed Tasks in **問題** and for failed or
registered Tasks in Task detail, while the Goal is active and has no open
or merged PR.

Researcher is unavailable as a Task actor. New Goal scopes and Task proposals that name
Researcher fail with `actor-unavailable`, and the same check applies when
approving a pending proposal. Reject any such pending proposal and draft a
replacement using supported actors.

A registered Researcher Task appears in **問題** and in Task detail as
**Researcher は未対応（取り下げるか置き換えてください）**. Withdraw it if it has
no dependents. To remove it along with its dependents, withdraw the dependent
Tasks and reject the pending dependent proposals first. To keep the
dependents, choose **範囲を足して置き換える**, enter the exact file paths the
Executor needs, and confirm the replacement. The replacement uses the `base`
profile. The dependent Tasks can proceed
after the replacement succeeds.

### Let the Concierge recover failed Tasks

This is a temporary delegation under
[ADR 0004](adr-0004-concierge-actions.md). It is off by default. To turn it
on, add the `recovery` group to the target's private `local.json`:

```json
{ "version": 1, "concierge": { "actions": ["recovery"] } }
```

The user configuration and the approved project declaration reject
`concierge.actions`. The host reads the value when each Concierge session
starts, including after a Workplace recycle, and records each change as
`concierge.actions-enabled` or `concierge.actions-disabled`. The `planning`
and `answers` groups are accepted but have no tools yet.

While `recovery` is on, the Concierge gets four more tools:

- `retry_task` retries a failed Task within its retry limit. It cannot add a
  retry note or retry beyond the limit.
- `preview_withdraw_task` and `withdraw_task` withdraw a failed Task with the
  preview's phrase and revision, only while other Tasks in the Goal remain.
  A withdrawal that would end the Goal stays with you.
- `confirm_supersede` confirms the Concierge's own current
  `draft_supersede` draft by its digest. The host refuses a draft that adds
  or keeps human-review paths, adds `.github/`, `.gitmodules` or
  `.gitattributes`, keeps a policy looser than the current Goal or project
  policy, or whose text appears to exclude an added file. The approval is
  recorded as a delegated answer with agent `concierge`.

The Concierge leaves a Task alone, with no retry, replacement or withdrawal,
when Workplace asks you to investigate its failure (for example
`credential-leak`, `config-tampered`, `volume-quarantined` or an unknown
code) or when it failed with `secret-test-required`,
`host-check-verification-required`, `host-check-tampered` or
`host-check-fault`.

Each call carries a reason of up to 500 characters and a `basis`
(`operator-request` or `own-judgement`, the Concierge's own claim). Before
the side effect, the host screens the reason for credentials and records
`concierge.action-authorized`. If that write fails, nothing happens. The
store then accepts the authorization once, for the same session, action and
Task, and only while the same grant is still on.

When a Task fails and the Concierge runs in `auto` mode, the host wakes it
with `[agent-bootstrap host task-failure signal <id>]` in the Concierge
terminal. One signal covers every failure since the previous one. The host
sends it only when the operator has not typed for two minutes, the input box
is empty and the Concierge is quiet, and never in the handoff window before a
recycle. `get_inbox` then reports `taskFailures` with the same `signalId` and
the failed Tasks, once per signal. The Concierge acts only on a matching ID
and tells you what it did.

While a signal is due but held back, the host records each reason once per
session and due signal in `concierge.signal-blocked` with `reason:
"task-failure"`: `operator-active`, `output-active`, `concierge-executing`,
a terminal block such as `pending-draft`, or `signal-failed` when the host
could not prepare the signal (it then waits five minutes). The Workplace
panel shows **Concierge に失敗の知らせを届けられていません** with the reasons.
After five minutes it also says so in the Concierge terminal pane, so you can
send or clear the draft or tell the Concierge yourself. The message clears
when the signal is sent, no failure is due, or a new session starts.

In Workplace, open **任せ方** and find **Concierge に任せる操作**. It shows
whether the actions are on, lists **Concierge がしたこと** with each action's
time, Task, result, reason and basis, and offers **Concierge の操作を止める**.
The button turns every Concierge action off at once and records
`concierge.actions-disabled` with the inode, size and change time of
`local.json`. It stays usable when the panel cannot load. Automatic lifetime
recycles never lift the stop. To turn the same value on again, rewrite
`local.json` after the stop (for example, save it in an editor), then restart
the Concierge from Workplace or start the Workplace again. The host lifts the
stop only when the file differs from the recorded one and its change time lies
between the stop and now. Removing `concierge.actions` or changing its groups
also takes effect at the next start. Workplace has no resume button, because any process on the host can
reach the operator socket and only `local.json` may widen the Concierge's
authority.

## Use short Goal and Task refs

Each target repository has its own Goal sequence. Approving a Goal assigns a
ref such as `G12`. Registering a Task assigns the next ref within its Goal,
such as `G12-3`. Refs stay with cancelled rows. UUIDs remain valid wherever
the CLI takes a Goal or Task ID, and short refs are case-insensitive.

```sh
agent-bootstrap show g12
agent-bootstrap show G12-3
agent-bootstrap events --subject g12-3
agent-bootstrap discard-goal G12
```

See the [operator activity API](../operator-ui/activity-api.md) for the
Workplace protocol. Proposal and execution IDs still identify their own
records. The Concierge
`get_goal` and `request_planner` Goal argument, `draft_task` Goal and Task
dependency arguments, and `get_task_failure` and `draft_supersede` Task
arguments also take short refs.

The Concierge Host API pages `list_goals`, `list_proposals`, and the Tasks in
`get_goal` in insertion order. `limit` accepts 1–200 items and defaults to 50.
When a list reports `truncated: true` or `get_goal` reports
`tasksPage.truncated: true`, pass the corresponding `nextCursor` as `cursor`
with the same Goal or proposal filter. Omit `cursor` to start again after an
`invalid-arguments` error for an unknown or stale cursor. A filtered proposal
list resumes at the same position even if the cursor proposal changes status.
Task continuation pages repeat the Goal ID, ref, and status and mark the full
header as omitted.

Pages target 64 KiB of serialized UTF-8 JSON. If an item cannot fit on its own,
the page includes its ID and an `omitted.reason` of `response-budget`. Use
`get_goal`, `get_proposal`, or `get_task_failure` for details.

An oversized Goal header marks individual fields with an `omitted.reason` of
`response-budget`, their serialized byte count, and a `cursor`. Call `get_goal`
with the same Goal and the field cursor, such as `field:description` or
`field:acceptance:0`. A text-field reply contains the Goal ID, ref, field name,
and text. A single field can exceed 64 KiB. If JSON escaping takes it over
100,000 bytes, concatenate the text from successive pages by following
`nextCursor` until `truncated` is false. Oversized scope paths and pending
integrations can also have field cursors. For an integration budget stub, use
`get_proposal` with its ID. Follow `tasksPage.nextCursor` independently for the
Tasks.

The Host API checks the final serialized tool result after any applicable
reply scan and Task failure evidence withholding. Results over 100,000 bytes
return an audited `response-too-large` error with a `next` hint.
`get_inbox` reserves space for lifecycle fields within 64 KiB. When the
reply exceeds that limit, the host replaces Planner question text with an
`unavailable` marker and `reason: "response-budget"` before shortening the
ordered item list. A shortened list includes `itemsTruncated` and `itemsOmitted`.
A shortened Task failure notice includes `tasksOmitted`. The configured scanner
checks the assembled inbox and withholds credential-bearing sections. The host
records Task failure delivery after the notice passes these checks. Successful
research reports use the 100,000-byte limit on their plain text. Instruction
layers use their existing layer-specific error.

## Order Goals

Add `"dependsOn": ["G17", "G18"]` to a Goal proposal to run its work
after those Goals. Use one to eight distinct registered Goal refs or IDs
from the same target. The approved proposal stores the resolved IDs.

Approval registers the Goal and reserves automatic Task decomposition.
Both Task planning and execution wait until the dependencies are done or
released. While a dependency is active, the panel lists the waiting Goal
under **止まっている** with **待機中（G17 の完了待ち）**. The host
rejects new Task proposals and Task approvals while the
Goal is waiting. Any older pending Task proposal stays pending until the
Goal can proceed.

Done means the host recorded the dependency's Goal completion. When the wait ends,
the host checks and pins the live base before queueing automatic
decomposition or claiming a Task. It uses the remote base branch when
publishing is enabled and local `main` otherwise. If the live base is
temporarily unavailable, the host retries automatically. Decomposition
stays queued and Tasks stay registered without a failed attempt.

In Goal detail, choose **依存を外す** on any unfinished dependency and
confirm to plan and run without waiting for that Goal. Without publishing,
a dependency never reaches done, so **依存を外す** is the only way to
proceed. Releasing one dependency leaves the other dependencies in effect.
If a dependency is cancelled, the inbox asks for a decision. Goal detail
offers **依存を外す** for that dependency and, when available,
**この Goal を取り消す** to cancel the dependent Goal. If the dependency
is cancelled before the dependent Goal is approved, the registration card
shows the cancellation and blocks approval.

Goal and Task registration cards flag overlapping paths with other active
Goals. The warning uses registered and pending Task paths when available,
or the other Goal's scope when those Tasks have no paths. It skips Goals
already ordered by dependencies. The warning is best-effort. It checks at
most 64 paths per other Goal and lists at most 16 Goals. Use it when deciding
whether to add `dependsOn` to a Goal proposal. The warning is a live read, is
absent from the audit log, and leaves the approval decision available.

## Discard an active Goal

### Workflow v2

In Workplace, open any active v2 Goal and select **Goal を取り消す**.
Review the Task count and type the displayed Goal ref, for example `G14`.
From a host terminal, `agent-bootstrap discard-goal <goalId>` prompts for the
same ref. The Operator socket accepts `goal.discard` with `{id, confirm}`, where
`confirm` is the Goal ref. Discard is reserved for the human operator.
Workflow v2 uses individual Task branches.

The host records authorization before changing workflow state. It cancels
queued executions, lapses pending Task proposals, and requests withdrawal of
each unfinished Task. The publisher closes open Task PRs and cleans up
eligible branches using its existing lease checks. Completed Tasks keep their
status. The publisher observes the outcome of already-authorized merges
before withdrawing those Tasks. A Task held as `merged-unbound` still needs
the operator to accept the merge or close the Task as withdrawn. Running
executions can finish, and the host ignores their results for workflow
advancement.

The Goal shows **取り消し中** (`discarding`) while withdrawals, executions, or
Checks remain. The publisher waits for a Task's running Checks to finish before
withdrawing it. The host stops scheduling work and merges for this Goal and
continues withdrawal processing after a restart. With the launcher stopped,
`reconcile` records any running Checks of a discarding Goal as interrupted.
The Goal links to a held Task when withdrawal needs the operator. When all
Tasks are terminal and all executions and Checks have ended, the Goal becomes
`cancelled`. A Goal with only pending proposals is cancelled immediately.

### Workflow v1 の履歴

旧 Goal は保存時のステータスとともに「v1 の履歴」として表示する。
`agent-bootstrap show <goalId>` と `agent-bootstrap events --subject <goalId>`
で旧 Goal と PR の記録を、`agent-bootstrap doctor --workflow-v1` で未解決の旧操作を
確認する。判定と切替時の設定は
[廃止計画](workflow-v1-removal-plan.md#切替前の診断と照合)を参照する。

旧 Goal の公開・マージ・閉鎖・完了・export・基点変更・破棄は
`workflow-v1-removed` を返す。残作業を進めるときは、元の Goal の短い参照と
取り込み済みの変更を添えて、新しい v2 Goal を起こす。

## Review proposals

Use another host terminal for approval. The Concierge can draft proposals
and request Planner executions through its MCP tools.

```sh
agent-bootstrap status
agent-bootstrap proposals --status pending
agent-bootstrap show <proposalId>
agent-bootstrap approve <proposalId>
```

With a custom `--db <path>`, also supply `--target <path>` when
approving a Goal or Bun Task, or when showing, approving or rejecting an
integration proposal. Use the same target path the launcher used so the
CLI can read local `main`, select the Bun toolchain and find pinned
integration candidates.

Treat the target state, audit, observability files, and persistent Claude
conversation volume as sensitive.

### Require human review for sensitive paths

Set `review.humanPaths` in the target's private `local.json` with
`agent-bootstrap config edit --project <name>`. The user layer and
project declaration reject this key. Use it for files such as workflows
and package scripts when GitHub required checks run code from the PR.

```json
{
  "version": 1,
  "review": {
    "humanPaths": [
      ".github/**",
      "package.json",
      "bun.lock",
      "bunfig.toml",
      ".npmrc",
      "mise.toml",
      "scripts/**",
      "commitlint.config.*",
      "spec/forbidden-names.sha256",
      "spec/artifacts/**"
    ]
  }
}
```

Use up to 64 distinct repository-relative patterns, each at most 160
characters. Paths are compared in Unicode NFC and folded case. A bare
literal matches that path and any descendants. A trailing slash matches
descendants of a matching directory. `*` matches within one path
segment, and `**` occupies a whole segment and matches zero or more
segments. The host compares the Goal base with the candidate commit,
including the source and destination of renames and changes to modes and
symlinks. Root `AGENTS.md`, `.agent-bootstrap/project.json`, files under `.agent-bootstrap/actors/`, and
changes to the exact entries `.agent-bootstrap` or `.agent-bootstrap/actors`
always require human review. The private list adds to these defaults.

When a candidate matches, Workplace shows **人の確認が必要なパス**. A person
answers the integration gate in Workplace and confirms the listed
protected paths before integrating. This requirement takes precedence
over delegation rules and Goal and Task overrides. The journal records
the paths and the reason `human-review-paths`. The host checks the
current private policy again before advancing the Goal branch.

### Project and per-actor instructions

Put shared rules in the repository-root `AGENTS.md`. Put actor-specific
rules in `.agent-bootstrap/actors/` using `planner.md`, `executor.md`,
`reviewer.md`, or `concierge.md`.
Both Task and approval reviews use the Reviewer's file.

The host reads committed Git objects. Task runs and their retries use the
Goal base, the version pinned from merged local `main`. The Planner and
approval Reviewer use the pinned base or planning commit when available.
For a new Goal or a Goal with neither a branch nor a pin, they use local
`main`. The Planner can fall back to the session's committed snapshot. A
legacy Goal branch without a pin uses the base recorded by its first
integration. If the pinned base is unavailable, draft a new Goal from the current snapshot. Candidate changes affect future runs after they merge
and the pinned base includes them. The Concierge uses its live base,
including remote commits held in the private `repository.git`.

Upper layers win. Product invariants and host-authored role instructions
rank first. Project instructions from the human operator are layer 2,
followed by root `AGENTS.md` and the actor's file. Layers 3 and 4 are
untrusted, committed repository content that agents can propose changes
to. The host fences all layers with a fresh nonce and identifies layer 2
as operator policy, bounded by layer 1 and host enforcement. Task data and
accompanying notes are layer 5.

Edit project instructions in Workplace under the project delegation
settings. Each save appends a version to the target's `state.db` and
records the previous and new digests in the same transaction. Clearing the
editor saves an empty version and removes layer 2 from the prompt.
Every actor run reads the latest version at assembly time, including
retries. The Goal base pins only layers 3 and 4. Edits require the version
shown in the editor. If a concurrent save wins, Workplace keeps your draft
and shows the new version and update time. **再読み込み** replaces the draft
with the latest saved text and uses that version for future edits.
If credential screening withholds stored text, Workplace still shows its
version and allows you to replace or clear it. An active host-check job
blocks saves.

The limits are 32 KiB per source and 48 KiB for the assembled document,
including framing. Workplace checks the proposed text against the active
Concierge snapshot or, when there is none, the target's local `main`. It
checks all four roles against the assembled and Codex argument limits
before saving and rejects text only when the repository layers fit
without it and fail with it. If the base or an instruction file cannot be
read, or the repository layers already fail on their own, Workplace saves
with a warning that the combined size could not be checked, so you can
always shrink or clear the text.
Older pinned Goal bases are checked again at run time. Project
instructions allow UTF-8 text with tabs and LF line endings. The host
rejects CR and other control characters. In repository
layers, direct symlinks, other non-regular entries, invalid UTF-8, and NUL
bytes fail before the actor starts. Git treats paths under a symlinked
parent as absent. Missing files are absent, and empty files are present.
Error codes are `instruction-layer-too-large`, `instruction-layer-invalid`,
and `instruction-layer-unreadable`. For project settings errors, check
Project instructions in Workplace and the target's `state.db`. For
repository errors, fix the file on `main` through human review. A pinned
Goal needs a new base containing the fix before retrying.

The execution event log and Task integration journal record the base,
assembled SHA-256 digest and each layer's presence, path where applicable,
byte count and digest before launch. They include the settings version
even for a cleared version. The execution result includes the latest
invocation's record. The Claude guest reads the host's read-only
`/review/instruction-layers.txt` and passes it as `--append-system-prompt`.
For Codex the host also writes `/review/instruction-layers.toml` with a single
TOML basic string literal. The guest passes the literal as
`-c developer_instructions=<literal>`. The full argument, including its
prefix and trailing NUL, must fit Linux's 128 KiB per-argument limit.
Layer 5 stays in the user message.

The Concierge system prompt records the startup layers, commit and digest.
Those layers are authoritative on `--continue` until the new process sees
a different digest in `get_inbox`. Replacements from earlier processes in
the transcript are void. Each `get_inbox` returns inbox items and the
current layer commit and digest. The Concierge calls the read-only
`get_instruction_layers` for the matching text whenever the digest changes
or it loses the text during compaction. The host screens the text and
records `session.instruction-layers` before startup and each text delivery.
If the audit fails, startup stops or the text tool returns
`audit-unavailable`.

Inbox reads use the last resolved base immediately while a remote refresh
runs. If the layers cannot be assembled or the host has no
consistent base, the inbox still returns its items and an
`instructionLayers` error and recovery hint. The Concierge keeps the
layers it holds for the current process and tells the operator. Invalid
repository layers can prevent a live-base move and cause the host to back
off before retrying the commit.

The Concierge starts Claude Code with `MAX_MCP_OUTPUT_TOKENS=100000`.
A token is at least one byte, so a result of at most 100,000 UTF-8 bytes
is never truncated. `get_instruction_layers` refuses a larger result with
`instruction-layer-too-large` instead of delivering text the Concierge
might not see; ordinary 48 KiB layers with JSON escaping of newlines fit.
Text and the inbox summary are returned separately, so their sizes do not
add in one result. The limit also bounds what other orchestrator tools can
place in the Concierge's context.

### Public web research

Concierge, Planner, Executor (Worker), and Reviewer can use `research` for
public facts, documentation, and APIs. Keep repository secrets and private
code out of questions. Planner, Executor, and Reviewer use a host service
scoped to their invocation with Claude Code or Codex. Secret-file runs
omit the tool and host service by default. To opt in for a grant, set
`secretEnv.<VAR>.research` to `true` in the private user or local
configuration and run `agent-bootstrap secrets test <VAR>` for that
configuration. Omit the setting or set it to `false` to disable the tool.
Each setting requires a matching pass. With research enabled, the self-test
checks the real MCP wiring against a local stub, screens the HTTP request,
and verifies that Bash cannot connect to the endpoint and that the model's
file tools and Bash cannot read the granted value through the tested paths.
The host screens research questions for literal and supported encodings of
known secrets and for token patterns. A model with access to a secret could
still deliberately disguise or split it to evade screening. The operator
accepts that residual risk when opting in.
The host screens and records the question before assigning a disposable
Researcher VM. The question is up to 8 KiB of UTF-8. The host sends it as
JSON to the model command over standard input.
Queries may be sent to the model provider and third-party
search or fetch destinations. The host records the report and its sources
against the caller execution or Concierge session and returns them as untrusted
data. The host omits questions refused by credential screening or a full
queue from the record. Each execution or session can make 32 calls and
have one outstanding call at a time. The Researcher command can run for up
to 15 minutes in a VM with a 20-minute lifetime, subject to the caller's
remaining time. The Research MCP tool timeout is 21 minutes. The report can
contain up to 64 KiB of Markdown and 64 HTTPS sources. Each Researcher VM
can query up to 1024 distinct public DNS names.

Headless Planner and Reviewer runs default to a 15-minute command timeout
(with a 20-minute VM lifetime for planning, decomposition and approval).
The Claude role harness and Researcher default to 50 turns.

All callers in the host process share a Researcher pool. Actor calls stay
under their caller's VM job. Concierge research uses the pool without
waiting for the global VM-job slot. When the pool is busy, accepted calls
wait in arrival order with status `requested`. A full queue returns
`research-limit`. Waiting ends when the caller has less than 45 seconds
left (30 seconds for research and 15 seconds for the caller), returning
`research-caller-time` without starting a VM. Cancelling a caller removes
its waiting call. The host commits the measured `queueWaitMs` in the
`research.started` audit event before dispatching Researcher.

Workplace keeps prepared Researcher VMs while a Goal has queued or running
work, such as decomposition, a Task attempt, verification, or review.
An active Goal waiting for a human does not keep VMs warm. Preparing a
standby sets up the guest without starting the model or acquiring the global
VM-job slot. A call uses the oldest ready standby or prepares a fresh VM if
none can be used. In secret-file mode, the host holds the credential in memory
while the VM waits and arms the delivery channel at dispatch. Each dispatch is
audited and its VM is destroyed after the call, whether it succeeds or fails.
Workplace replenishes the pool after research finishes. A standby expires when
its VM deadline can no longer accommodate a full research run. Workplace also
destroys idle standbys when the work ends or Workplace shuts down.
After a failed standby preparation, the next attempt waits 30 seconds.
Consecutive failures double that delay up to 15 minutes. A successful standby
or cold preparation, or a return to Goal work after a pause, resets the delay.
Calls can still prepare a fresh VM during this wait, within the caller's deadline.
Each standby uses the Researcher profile's VM memory in addition to any
dispatched Researcher and other running VMs.
After session reconciliation following a crash, the next launch uses the
target's audit to remove leftover Researcher VMs.

Use `agent-bootstrap config edit` for private user settings or add
`--project <name>` for the target's private `local.json`.

- `research.concurrency` is the number of concurrent Researchers. It accepts
  integers of 1 or more and defaults to 1.
- `research.queue` is the number of calls that may wait. It accepts integers
  of 0 or more and defaults to four times the effective concurrency.
- `research.standby` is the number of prepared VMs to keep. It accepts
  integers from 0 through the effective concurrency and defaults to 1.
  Set it to 0 to prepare a fresh VM for every call.

In API-key mode, Researcher uses the host's configured provider API key.
In external mode, explicitly grant a Claude credential variable to
`Researcher` in the target's `secretEnv` and run its secret self-test.
Rerun `agent-bootstrap secrets test <VAR>` after updating to the launcher
that delivers questions over standard input.
A prompt-injected page can cause Researcher to exfiltrate a granted credential
over public HTTPS, so use a dedicated value you can revoke.
The screening record counts values the host could not read without a new
prompt. A credential acquired only at launch is checked before public
disclosure, after the initial screening record has been written.

### Concierge の記憶と引き継ぎ

Concierge と人は target の `state.db`（スキーマ 20）に判断、好み、背景、手順を保存できる。
Concierge は必要に応じて `memory_search` で探し、`memory_get` で本文を読む。
検索では本文全体を返さず、要約、タグ、作成者、更新日時、版、該当箇所の短い抜粋を返す。
本文の抜粋は最大 80 コードポイント、かつ本文の半分以下。本文が 16 コードポイント
未満なら抜粋しない。原文と正規化後のコードポイント数が等しく、各コードポイントも
正規化後に 1 個のままなら原文から切り出す。それ以外は正規化後の表記を使う。
抜粋の先頭に単独の結合文字を置かない。
本文、要約、キーを NFC と小文字化（`toLowerCase`）でそろえる。空白区切りの語は
すべて照合し、二重引用符で囲んだ語句はひとまとまりにする。3 文字以上の語句は
ホストが引用して FTS5 の trigram に渡し、1〜2 文字はエスケープした LIKE で照合する。
全文検索語は最大 512 UTF-16 コード単位、検索条件のタグは各集合 50 個まで。
検索語があるときは関連度順、それ以外は更新順が既定。Concierge の関連度順は
各エントリ内で検索語に一致した文字数で決める。Workplace では trigram のスコアと短い語の
一致数を使う。更新日時の範囲は ISO 形式の日時で指定し、両端を含まない。
表示件数は既定 20、最大 50。Workplace の「設定」→「記憶」では同じ条件で検索し、
追加・編集・削除できる。未読の Concierge 版は「新着」と表示し、本文を開くとその版が既読になる。
最新版を人が書いた記憶を Concierge が削除すると、「Concierge が削除」に
未読のキー、削除の版、日時を最大 10 件表示する。人が個別に既読にできる。
専用 CLI コマンドは設けていない。

保存できる現行エントリは 500 件。キーは小文字英数字と `._/-` で 128 文字まで。
`decision/`、`preference/`、`context/`、`howto/` は任意の接頭辞。要約は空でない
1 行で 160 文字まで。タグは小文字英数字と `_-` で 1 個 32 文字、8 個まで。本文は
UTF-8 で 4096 バイトまで。キー、タグ、要約では Unicode の書式制御文字を拒否し、
本文では双方向テキスト制御文字を拒否する。本文では改行、タブ、ゼロ幅接合子を使える。
一覧は制御文字をエスケープし、項目の表示方向を周囲から分離する。旧版の記憶を
編集するときは、現在禁止されている要約や本文の制御文字をエスケープして表示する。
認証情報に一致すると
`credential-leak`、件数上限に達すると `memory-capacity` を返す。新規保存は
`expectedVersion` を省略するか 0 を指定する。編集・削除には現行の版が必要で、
競合すると `memory-stale` を返す。削除や同じキーでの再登録も履歴に版を追加する。
保存と削除の履歴は、本文や要約を含まない監査と同じトランザクションで確定する。
Concierge の保存と削除は合わせて 1 セッションにつき成功 200 回までで、以降は
`memory-rate-limited` を返す。版履歴はキーごとに追記し続ける。

起動時は `handoff` の本文、更新日時、版と、`pinned` のキー、要約、更新日時を
信頼しないデータとして渡す。全体を 32 KiB に抑え、収まる範囲で新しい pinned 項目から載せる。
残りは `pinned` タグで検索できる。会話がリセットされたり要約されたりした後は、
必要に応じて `memory_get` で現行の `handoff` を読み直す。再検査で認証情報の
可能性が見つかった項目は、起動時データの `withheld` や検索語・タグで絞り込まない
`memory_search` の結果に、再検査を通過したキーと版、理由
`credential-screening` を載せる。キーも検査に通らなければ `withheldUnnamed` に
件数だけを加える。該当する `handoff` は `null` になり、該当する `memory_get` は
要求されたキー、版、理由と `memory-withheld` を返す。Concierge に渡す本文、
要約、抜粋の書式制御文字は `\u{...}` 形式でエスケープする。抜粋の長さは
エスケープ前のコードポイントで数える。
Workplace の検索には表示を保留した項目のキー、版、作成者、更新日時が出るので、
その版を指定して削除できる。
Concierge が検索語やタグを条件に指定した場合、保留した項目は結果から除く。
Concierge 検索の `truncated` は再検査を通過した項目だけで判定する。

起動時の配送と Concierge の `memory_get`、`memory_search` は監査が前提になる。
起動時の監査には保留した項目を含め、検索の監査にはクエリの SHA-256、結果件数、
打ち切りの有無、返したキーと版の組を記録する。どちらも該当する場合は
`withheldUnnamed` を記録する。起動データと検索結果は配送前に全体を再検査し、
最終データが検査に通らなければ `credential-leak` で中断する。
監査に失敗すると起動を中断し、
取得や検索は結果を返さず `audit-unavailable` になる。人の取得と検索は監査しない。
監査にはエントリの SHA-256 が含まれるため、ごく短い本文の推測が当たっているか
確認できる場合がある。このリスクは受容する。
記憶はシステム指示を変更できない。委任された actor には記憶の道具、マウント、
起動データを渡さない。Concierge は `handoff` や `pinned` を使ってセッションを
またいでテキストを持ち越し、提案の下書きにも使える。下書きから操作を進めるには
通常どおり人の承認が必要になる。

寿命は Concierge のサンドボックスを起動する直前から数える。残りが 15 分または
全体の 10% の短い方に達すると、`get_inbox` にホストの `handoffDue` が出て、
Workplace にも通知が出る。Workplace の終了確認を開くと、`get_inbox` に
5 分間の終了用の通知が出る。引き継ぎ情報の取得に失敗したときは
`get_inbox` の `memory` に `error` と `next` が出る。
寿命の通知と終了確認には「Concierge に handoff の更新を頼む」ボタンがある。
人がボタンを押すと、ホストは記憶の内容を含まない定型文を端末に下書きし、
人が Enter で送信する。

Workplace は Concierge の VM を寿命の前に入れ替える。新しいセッションでは
`/state` の会話を継続し、最新の記憶を読み込む。ブラウザーの接続先や端末の入力権は
引き継がれる。入れ替え中に Workplace から送った下書きは、次の端末が準備できたら
順に一度ずつ入力欄に入る。入れ替え中は端末に直接入力できない。Workplace パネルには
直近の入れ替えの時刻と結果が残る。

寿命の通知が出てから、auto モードで端末への入力が 2 分以上なく、出力が 30 秒以上なく、
未送信の下書きやその Concierge が依頼した実行中の actor がいないときに、ホストが
引き継ぎを自動で依頼する。ホストは仮想端末画面で罫線に囲まれた空の入力欄とカーソルを
確認し、英小文字だけの ID を監査に記録してから定型文を貼り付ける。対話メニューの
文言は入力欄の下と、貼り付け後に出力された文言や再描画された行で確認する。
入力欄の上は上端の罫線から直前の 8 行に限り、行頭に `❯ 1.` などの選択カーソルと
番号が並ぶ選択肢の行を確認する。貼り付けから 5 秒以内に、仮想端末画面の入力欄に表示された
文字列が空白を除いて定型文全体と一致し、末尾の反転カーソルを確認でき、最後の端末出力から
500 ミリ秒以上が経過していれば、対話メニューの表示や人の入力がないことを確認して、
送信を監査に記録してから Enter を送る。

貼り付けを見送った理由は、セッションごとに理由コードにつき一度だけ
`concierge.signal-blocked` への記録を試みる。Workplace パネルの
「自動引き継ぎ通知を見送った理由」に理由コードが表示され、送信が成功するか新しい
セッションが始まると表示が消える。画面を信頼できない場合は `screen-untrusted` を使い、
画面の理由コード（`unsupported-control`、`embedded-control`、`scroll-region`、
`insert-mode`、`screen-limit`）を監査に記録し、パネルにも表示する。

検証を中断した場合は、貼り付けた定型文だけが入力行にあり、カーソルが末尾にあると
確認できた場合にだけ定型文を消す。期限までにエコーと出力の静止を確認できない場合や
対話メニューや人の入力で中断した場合は、中断を記録し、そのセッションでの自動入力を
打ち切り、寿命の残り 3 分まで待つ。監査を書き込めない場合は Enter を送らず入れ替えを試みる。
未送信の下書きは Ctrl-C か、貼り付け外の Enter に続く
端末出力で送信を確認したときに解除する。Ctrl-U や Backspace の後も下書きありとして扱う。
auto 以外のモードでは `get_inbox` に
引き継ぎ予定を出す。Workplace の終了用の通知が優先され、その間は自動送信しない。

Concierge は `get_inbox` の `memory.handoffDue.signalId` と照合し、引き継ぎを
更新する。ホストは同じセッションによる引き継ぎの更新を確認し、その後に出力が
30 秒間途切れるまで最大 3 分待つ。送信の待機後は実行中の作業が終わるのを待つ。
VM の寿命が残り 3 分になれば停止を始める。入れ替え時は、古い ActorRunner の終了を
待ってから次の Concierge を起動する。この待機に時間制限はなく、待機中は Concierge を
利用できず、Workplace パネルにタスクの終了待ちと表示される。待機を切り上げるには
Workplace を停止する。その場合は ActorRunner の待機を最大 6 分（360 秒）とする。
バックエンドで寿命切れになった場合も、10 分以上動いたセッションは入れ替える。

Claude Code を `/exit` などで正常に終了すると、Workplace は動作を続け、
Concierge だけが停止する。「Concierge を再開」を押すと、待ち時間なしで会話を継続できる。

Concierge の起動や停止に失敗したときや、VM が途中で異常終了したときは、
Workplace で引き続き確認や操作ができる。画面に理由と「Concierge を再開」が
表示される。再開できるまでの待ち時間は最初は 30 秒で、失敗が続くと 2 倍ずつ、
最大 15 分まで延びる。10 分以上動いたセッションが終了すると、正常終了も含めて
待ち時間の設定は 30 秒に戻る。
会話を継続する起動で端末が準備できてから 10 分未満で非ゼロ終了した場合、次回の
手動の再開は新しい会話で開始し、引き継ぎメモリを読み込む。
古い VM の削除に失敗した場合、再開では削除を確認してから新しい VM を起動する。
セッション終了の記録や API、スナップショット、ソケットの後処理で例外が発生した場合も、
予定された入れ替えを中断して Concierge を停止状態にする。

`concierge-cleanup-required` が表示された場合は次の手順で復旧する。

1. Workplace を停止する。
2. ホスト監査で対象の Concierge の呼び出しに紐づくサンドボックス ID を確認する。
   起動時と同じ `MSB_HOME` で対応する残存 VM をホストの Microsandbox 管理手順で
   確認・削除する。Concierge の状態ボリューム
   `lo-concierge-<name の先頭 40 文字>-<project ID>` は保持する。
   この状態ボリューム専用の agent-bootstrap 修復コマンドはない。
3. 暗号化マウントを使っている場合は project の mount 設定の `volume` 名を確認し、
   `agent-bootstrap volume status <name>` と `agent-bootstrap doctor` でリースの
   stale 状態を確認する。残存 VM や他の実行、ボリュームシェルが終了したことを
   ホストで確認してから、`agent-bootstrap volume detach <name> --force` で
   stale なリースを解除する。
4. Workplace を起動する。

Claude Code を正常終了した場合は Workplace も終了する。Workplace は人が終了を
確認したときと、OS の終了シグナルを受けたときにも停止する。

Workplace の起動時と以後 10 分ごとに、起動時の agent-bootstrap のコミットに
含まれないローカルの `main` があるか確認する。更新があれば Workplace パネルに
再起動が必要と表示する。確認にはローカルの Git 情報を使う。各 Concierge セッションの
終了時と Workplace の終了時に監査をエクスポートする。セッション終了時のエクスポートに
失敗した場合は未エクスポートとして記録し、Workplace は稼働を続ける。

### Private execution settings and Workplace policy

The target's private `local.json` stays terminal-only. It controls what
the host executes and grants, including `hostChecks`, `secretEnv`, auth,
mounts, egress, environment, verification argv and triggers, and
`publish.remote`. A browser session cannot change host execution, which
secrets or network it grants, or where it publishes. Set the Concierge VM
lifetime in this file with `"concierge": { "lifetimeMinutes": 480 }`.
It accepts an integer from 60 to 720 and defaults to 480 minutes. The host
reads it at the start of each Concierge session. A change takes effect the
next time a session starts, including after a Workplace recycle.

In Workflow v2, Workplace runs the Conductor while Concierge is idle.
Typing into the Concierge terminal or sending it a draft starts the
Concierge VM. After 10 minutes with no input or output, Workplace stops
the VM. The next input resumes the previous conversation, including after
a Workplace restart. Choose 「新しい会話」 to start fresh. It stops an
active turn and discards queued drafts with reason `new-session`. Workplace
records `concierge.new-session` without conversation or draft content.
Terminal size changes made while idle are applied at the next start.

端末が準備されるまで、Workplace は送った下書きをホストの待ち行列に保持する。
Concierge の画面では「VM 枠の空き待ち」「起動中」「入れ替え中」と下書きの件数を表示し、
枠待ちの間は現在の対象で実行中の役割（例：Worker）も表示する。「詳しく」で下書きの
内容を確認できる。同じ Workplace を再読み込みしても待ち行列が見える。
端末が準備されると下書きを送った順に一度ずつ入力欄に入れる。起動に失敗した場合や、
送信から 15 分を過ぎた下書きは、理由を表示して待ち行列から取り除く。
修理の期限までに端末が準備できなければ、修理を終了し、待っている下書きを引き継いで
通常の起動に切り替える。

Set `concierge.idleMinutes` to an integer from 1 to 120 in private
`local.json` and restart Workplace to change the timeout. Automatic
failure signals and Concierge recovery actions remain available in v1.

The v2 Concierge only talks with the Operator (ADR 0006 D10). Its system
prompt helps the Operator write Goals, explains Goal and Task state, and
directs the Operator to Workplace for Executor questions, CheckApproval,
holds, reviews, merges and publishing. It leaves out the v1 guidance for
Task decomposition, Task drafts, replacements, recovery actions, failure
signals and Monitor. Workflow v2 ignores `concierge.actions`: the startup
notice says so, and a grant recorded by an earlier v1 session does not
list or allow the recovery tools. For a v2 Goal, `get_goal` always includes
`progress` and adds a `v2` field to each Task with its stage, hold reason,
wait (what it waits for, since when, and the next automatic event), and
Executor question status. A Task awaiting explicit merge authorization shows
`human-merge` or `merge-authorization`, includes the PR number and link when
available, and has a null `nextAutomatic`. A Task queued for automatic merge
shows `merge-queue` with `host-merge` as the next event. An explicitly authorized
Task shows `host-merge`. Both can wait for `remote-checks`. While the host
verifies readiness, the next event is `merge-queue-check`. The Concierge uses the
host's wait fields and directs the Operator to Workplace for question,
answer, or escalation text. `get_inbox` can surface `task-v2-review` and
`task-v2-merge` with the PR number, link when available, and operator guidance.
The tool list omits `draft_task`, `draft_supersede` and `wait_execution` in
Workflow v2.

The on-demand Concierge that Workplace starts in Workflow v2 has no
`request_planner` tool, so it drafts a Goal with
`draft_goal` directly. The tool's input schema lists every required field
and limit: `title`, `description`, `acceptance` (1 to 32 items) and
`scope` with `paths` (1 to 64), `actors`, `maxTasks` (1 to 1000) and
`budgets` (`maxExecutionMs`, `maxRetries`, `maxTokens`). The host still
validates the draft. A rejected draft returns `invalid-arguments` with a
fixed message that names the field and its constraint, such as
`content.scope.maxTasks is required and must be an integer from 1 to 1000`.
The message never repeats the submitted text. `draft_task` reports its
fields the same way. The Operator approves every Concierge Goal draft.

Set `concierge.baseTreesMaxBytes` in user configuration or the target's
private `local.json` to an integer from 0 to 1 TiB in bytes. The target's
setting takes precedence. For example, a cap of 2 GiB is
`{ "version": 1, "concierge": { "baseTreesMaxBytes": 2147483648 } }`.

The target's `state.db` holds Workplace-editable judgement policy, including
delegation defaults, delegation rules and project instructions. The operator
can adjust how agents make decisions within host-enforced limits. The host
audits these edits and keeps the project instruction versions append-only.

### Choose the language for AI-written text

Set `"language": { "output": "ja" }` for Japanese or use `"en"` for
English. File settings take precedence in this order, from highest to lowest:
private `local.json`, approved `.agent-bootstrap/project.json`, and user
`config.json`. A layer without `output` keeps the value from a lower layer.
File changes take effect after restarting Workplace.

In Workplace, open **任せ方 → AI が書く文の言語** to set a project override
that takes precedence over every file setting and applies to the next run.
Choose **設定ファイルどおり** to clear the override and use the file setting.
The host records each change as a `project.output-language-set` event, and
records the language and its source with the instruction layers of each
Planner, Executor and Reviewer run and each Concierge start. A Concierge
keeps its startup language when its instruction layers are replaced during
the session, so only the startup event records it.

The language setting applies to the following text.

- Planner Goal and Task text, including titles, descriptions, acceptance
  criteria and plans.
- Reviewer revision notes and approval reasons.
- Executor notes and scope request reasons.
- Concierge replies and the titles, descriptions and acceptance criteria of
  Goal, Task and supersede drafts.
- Fixed text in the Goal pull request body template. The default template is
  Japanese.

The Concierge picks up a Workplace change the next time it starts or
restarts. The next Planner run, Task run, agent approval or Goal pull request creation
uses the new setting. When no language is set, actors use their usual prompts.
A set language adds one sentence of about 200 bytes to each actor prompt, so
a Task whose prompt was close to the 8 KiB argument limit can fail with
`prompt-too-large`.

Commit messages follow the commit rules, with subjects using
`commits.subjectLanguage`. The setting does not change machine-readable
content such as JSON keys, enum values, identifiers, paths, commands and code.
Audit records and Researcher reports are also outside its scope.

### Require a commit convention

Set `commits` in the target's `.agent-bootstrap/project.json` on local
`main` and run `agent-bootstrap project approve <name>` to apply it. The
repository declaration lets the team share the rule. A private
`local.json` can replace the entire `commits` object for one project.

```json
{
  "version": 1,
  "commits": {
    "convention": "conventional",
    "types": ["feat", "fix", "docs", "test", "refactor", "chore"],
    "scopes": ["core", "ui"],
    "subjectLanguage": "ja",
    "maxSubjectLength": 72
  }
}
```

The required `types` and optional `scopes` each accept 1 to 32 distinct
identifiers of up to 32 characters. Types start with a lowercase ASCII
letter and may also contain digits and hyphens. Scopes use segments of
lowercase ASCII letters and digits separated by single dots, underscores,
slashes or hyphens. With `scopes` set, the first line must be
`type(scope): subject` with a listed scope. Otherwise a scope is optional.
An optional `!` before the colon marks a breaking change. The required
`maxSubjectLength` is an integer from 1 to 72 and counts Unicode code points
in the entire first line, including the prefix. `subjectLanguage` is optional
single-line guidance of up to 64 Unicode code points for the Executor.

The Executor must write the message to `/tmp/agent-bootstrap/commit-message`.
When the Executor produces changes, the host checks the sanitised subject and
asks for a revision if the file is missing or the subject fails validation.
This uses the Task's existing revision budget. The host adds the
`Agent-Bootstrap-Worker-Run` trailer to accepted Worker messages. With no
`commits` setting, the message remains optional and the host still reads it.
For a v2 Task, put any PR text required by the Goal or Task in the commit
message body after the subject. To revise only the PR description, update the
message file and leave the candidate's source files as they were. The host
creates a new candidate commit and runs Check and AI review on it again.
If the Executor uses a secret-file grant, run
`agent-bootstrap secrets test <variable> --target <path>` after enabling the
convention. The self-test records a pass for the Executor policy that
allows writing the message file.

## Publish Task PRs to GitHub

Enable `publish.enabled` in the project's private `local.json` with
`agent-bootstrap config edit --project <name>`. The remote and base
default to `origin` and `main`. Use an existing GitHub remote with Git
push authentication configured in the launch checkout and an existing
host `gh` login.

For each eligible Task, the host screens the candidate and PR text and
records authorization before exporting the Task branch locally, pushing,
or opening its PR. Follow [Merge a v2 Task PR](#merge-a-v2-task-pr)
for review, merge authorization, and the Goal's auto-merge setting.

Earlier Goal PRs remain readable through `show <goalId>`, the Goal's
`events --subject <goalId>`, and `doctor --workflow-v1`. The saved Goal
publication audit is in `goal_publish_audit` in the target state database.

## Analyze runs

Use `analyze` with the default checkout, the same `--target` argument as the
launcher, or `--all-targets` to compare projects. See [DuckDB analysis](analysis.md)
for the private export layout, view definitions and query examples.

## Bun packages in Task VMs

Use `agent-bootstrap config edit --project <name>` to add
`"environment": { "enabled": true }` to the target's private `local.json`.
The same setting in user configuration applies to all targets unless a target
overrides it. Environment delivery defaults to off. It uses the local cache
and never reaches the network. After committing dependency changes to local
`main`, run `agent-bootstrap environment build --target <dir> --allow-network`.
Tasks using the stored environment show a cache hit (「キャッシュ」) in Task
detail.

The target uses one Bun toolchain profile for Executor and Verification.
The toolchain comes from `verification.profile`, or from `checks.profile`
when no Verification profile is set. The host configuration requires the
profiles to match when both are set. A project's Check declaration is checked
when loaded as the approved layer. Use `bun-glibc` for native glibc
dependencies. An unset or non-Bun profile defaults the Bun toolchain to `bun`.
When a Goal omits `scope.profiles`, the list starts with the target's Bun
toolchain profile, followed by `base`, `db`, and `browser`. v2 Planner Tasks
use the first profile in the Goal scope.
Environment build, status, and doctor use the target's toolchain profile.
A Goal or Task that names the other Bun profile is rejected with
`toolchain-profile`. After changing the target toolchain, Goals registered
earlier still list the old Bun profile in their scope. Their Bun Tasks then
fall outside the scope and wait for a human. Re-draft such a Goal, or approve
the scope loosening for its Tasks.
Executor gets the packages for the Task base, and Verification gets the
packages for the pinned candidate. Both can run commands such as `bun test` with workspace imports
and tools from `node_modules/.bin`. Packages are excluded from candidate
changes. The recent executions in Task detail show the keys and cache hits.

With delivery enabled, set `environment.autoBuild` to `true` in private
configuration to authorize package network for the credential-free
Provisioner on cache misses before Executor or Verification starts. By
default, a missing key fails the Task with `env-missing` before the
corresponding VM starts. Verification remains offline. See the
[Bun environment guide](../environments/README.md) for allowed destinations
and cache management.

### v2 Goal notes and completion

Approving a v2 Goal creates its first Goal note from the approved purpose and
acceptance criteria. The read-only Planner starts from current main and the
Goal note. Planner WorkSessions use the same enablement setting as Executor
WorkSessions. When enabled, missing, invalid or oversized session state starts
a fresh session and the host records the reason. Codex `exec resume` has no
`--output-schema` option. The host applies the strict Planner answer parser
to resumed answers.

A credential match in a Planner answer or session holds the Goal immediately
as `credential-leak`. After an incomplete Planner scan, the second attempt
waits at least 30 seconds and the third waits at least 60 seconds after the
second failure. Three consecutive incomplete scans hold the Goal as
`scan-incomplete`. The count comes from the Goal audit and survives restarts.
A successful Planner turn resets it. A repository context file with a
credential match is omitted and the host audits the omission.

Workplace shows the boundary hold and its reason. To clear it, use the Goal
detail in Workplace or run `bun lo goal-clear-boundary-hold <goalId>`. The
host audits the action, resets the count and discards the Planner snapshot
before reopening planning.

Executor and Reviewer Goal-note screens share a count per Task. Three
consecutive incomplete delivery screens hold that Task as `scan-incomplete`.
A successful delivery or an operator resume resets the count. Resume the
Task with `bun lo task-resume <taskId>`. A credential match during delivery
still holds the Goal immediately as `credential-leak`.

When a Task merges or is withdrawn, its latest saved Executor progress note
becomes an untrusted handoff. The Planner can select the handoff for the next
Task. Workplace shows the note, including each record's author, trust level
and source. On an active Goal, the human operator can edit the purpose and
acceptance criteria or record a decision. Editing a criterion's text gives it
a new ID, so older human decisions linked to the old ID no longer count as
evidence for it. Unchanged criterion text keeps its ID. A successful edit
creates a new planning event when the Goal is ready to plan. A refused edit
leaves the note version and Goal hold state as they were. When rationale,
handoffs, or settled review findings reach their limits, the host archives
the oldest non-human entries with their provenance. The Planner sees the
archive count and digest.

The first Goal note is seeded for v2 Goals when a schema-26 store migrates to
schema 27. Binaries that support schema 26 cannot open a schema-27 store.

The Planner may propose the next Task or report completion. A completion reply
provides a reference for every criterion. The Conductor checks for unfinished
Tasks and pending Task proposals, verifies that each reference belongs to the
Goal, and verifies that the observed merge commit is in current main. A
passing CheckRun must belong to a done Task and match the head of that Task's
observed merged PR. This also works for squash merges. A human decision can
serve as evidence for current criterion IDs explicitly named in its text,
such as `criterion-1`. Workplace shows the criteria attached to a structured
Planner ask. When a decision names no current criterion IDs and includes a
reference matching the open structured ask, the host records the ask reference
and digest with the inherited current criterion IDs. Workplace shows the
evidence and main commit after completion.

The host re-asks once when a reply is stale, invalid, or has insufficient
evidence. If the second answer fails, Workplace shows the reason for the
Operator. Specification and scope decisions requested by the Planner appear
as `needs-human`. Planner は `ask.card` と、選択肢の詳しい説明、推奨理由、
固定した受け入れ条件の ID を返します。Planner と Executor の `card` は
共通で、1 行 30 字以内の問い、結果を付けた選択肢 3 件以内、決め手 3 行以内を
持ちます。推奨があれば選択肢のラベルで示します。`scope-add` には追加する
パスを列挙します。Planner のカードと詳しい説明では、2〜3 件の選択肢の
ラベルと、推奨がある場合はそのラベルをそろえます。
Workplace labels the recommendation “Planner のおすすめ”
and presents it as advice for the human decision.
ホストは形式違反の欄と規則を記録し、既存の再試行で Planner に差し戻します。
再提出も違反したときは自由記述と、検査を通った従来の選択肢を表示します。
保存済みの `card` がない問いも従来どおり読めます。
Labels and criterion IDs must be single-line, and no part may contain
format or bidi control characters. The
`goal.planner-settled` event records a SHA-256 digest of the stored ask. The
Claude CLI receives nullable fields as optional properties. Codex receives
them as required properties that accept `null`. Workplace screens both parts for credentials and
withholds the entire ask if either part fails screening. Available asks
appear in the held inbox row and in Goal detail next to the decision editor.
The Concierge's `get_inbox` keeps the held row until the decision is
recorded and attaches the question, options and recommendation after the
credential screening, within a fixed byte budget. A detected credential
returns `withheld: true`. A failed or incomplete check returns
`unavailable: true` with `reason: "scan-incomplete"`. The Concierge cannot
answer the ask. The 問題 tab shows v2 holds as 保留, not as failures.
Workplace prefills an empty editor with a `criterion-N: ` line for each
included criterion ID. The option buttons only fill draft text. Text that
the operator inserts from an option and submits is recorded as the human
decision. A draft belongs to one Planner ask, and a new ask replaces it with
the new prefill. Submission stays disabled while the draft holds only
criterion labels.
Recording a human decision in the Goal note resumes planning.
Goals closed by older versions retain their historical status.

### v2 Checks and CheckApproval

Before AI review, v2 runs the `before-ai-review` gates on the pinned
candidate. The host reads Check definitions from the Task's base declaration
and private `local.json`. Projects without configured Checks use legacy
verification. A project with configured Checks and no gate at this point
holds at `no-gates`.
Each point with a triggered Verification-VM gate must also have a
trigger-free Verification-VM gate. Verification-VM Checks match `triggers`
against the candidate diff from the pinned base. A VM Check runs if any of its
grading inputs changed. A VM Check outside its triggers and grading inputs is
recorded as `skipped` with `no-trigger`. If the diff is unavailable, triggers
skip no Checks. Host gates still require pinned inputs and approval.

A Task passes Check only after at least one gate ran and all executed gates
passed. If the only gates are host gates and triggers skip all of them,
the Task holds at `gates-skipped`. A retry on the same candidate gives the
same result; change the Check configuration or withdraw the Task.
A configuration that sets `triggers` on every Verification-VM gate at a point
no longer loads; add a trigger-free gate or remove the triggers.

For `checks.definitions`, use `mode: "advisory"` with
`where: "verification-vm"` and `when: ["before-ai-review"]` to collect feedback
outside the Task stages. Once the gates pass, the scheduler records the
pending checks and proceeds to AI review. It probes for an idle VM slot
after considering foreground work, without entering the VM wait queue.
If foreground work needs the slot, the scheduler cancels the advisory
command and retries it when the slot is idle. Cleanup finishes before the
lease is released. Pending checks survive a restart. If the candidate
changes, only the current candidate is eligible. A completed CheckRun can
be reused for the same Task, Git tree, profile and check definition.
Advisory failures appear in the Workplace inbox and Task timeline, with the
result stored in the CheckRun. Ordinary failures leave the Task stage and
retry budget alone. A credential match or incomplete credential scan sends
the current candidate back to Check on a hard stop. The existing Check
hold prevents resuming that candidate. If an advisory Check reports
`credential-leak` or `scan-incomplete` when the Task is `done` or
`withdrawn`, held at `withdraw-pending` or `merged-unbound`, or its Goal is
being discarded, the notice stays in the Workplace inbox as an `action`
even after the seven-day display window. Selecting 「確認済みにする」 records
`check.advisory-notice-acknowledged` in the Task audit and returns the notice
to `info` after the write succeeds. Automatic and legacy seen markers leave
the notice open. Notices older than seven days drop out of the inbox once
they become `info`.

A change to Check definitions or declared grading inputs holds the Task at
`check-approval-required`. The Workplace Task detail and the operator CLI show
the definitions before and after the change, the grading-input paths, and the
full patch when it fits the display limit. Patches over 32 KiB are omitted from
the approval display and approved by digest. If the combined evidence exceeds
256 KiB, the host drops the patch first, then the changed paths, then the
definition diff if it still exceeds the limit. The approval audit records
`inputPatchDisplayed: false` only when the patch or some changed paths were
omitted (`inputPatchOmitted` or `inputsOmitted`). An empty patch and a
definition-only change do not set this field. The request keeps the binding and digests of
omitted paths and definitions. If the definition diff is omitted, the
approval audit records `definitionDiffDisplayed: false`. The CLI and Workplace
show Git commands for reviewing omissions against the pinned base and head.
Run them in `repository.git` in the target state directory.
A terminal on stdin and stdout is required for these CLI actions.

```sh
agent-bootstrap task-review <taskId> approve-checks
agent-bootstrap task-review <taskId> reject-checks
```

Approval binds the base, candidate head, effective Check and grading-input
digest, and review-rule version. Rejection returns the candidate to
implementation and spends one round trip. When stored approval evidence
cannot be read, the store rejects `approve-checks`. The CLI and Workplace
identify the unreadable evidence and retain readable details such as the
base, candidate head, and remaining diffs. Workplace hides the approval
button and still offers rejection. The Task audit
(`task.hold-command-rejected`) records `reason: "evidence-unreadable"` even
if the binding is also unreadable. If the evidence is readable but the stored
binding cannot be read, including its configuration version, base, or head,
the audit records `reason: "binding-unreadable"`.
If the displayed binding or Check configuration has gone stale, the audit
records `reason: "stale-display"`. Only for these `approve-checks` refusals,
the CLI appends the reason: `invalid-transition: <reason>`.
The Workplace inbox uses the recorded reason in the hold title. The title
「検査の承認証拠を読めません」 appears after an approval attempt is rejected
for unreadable evidence.

Use `task-resume <taskId>` to reevaluate the pinned candidate and regenerate
the approval evidence, `task-review <taskId> reject-checks` to return to
implementation, or `task-review <taskId> withdraw` to withdraw the Task.
The host refuses to resume a `check-approval-required` hold outside the
Check stage. Resuming stale publish approval returns to Check when grading
evidence or the review rules changed. A change to the review rules before AI review also reruns the
gates. If the candidate still requires CheckApproval, the operator approves
the new binding before the gates run.

The publisher records an invalidated approval and restarts the relevant
stage when a v2 Task is already in the merge queue. Resume a legacy
`approval-stale` hold to refresh its evidence and review.

Workflow v2 requires every verification-VM gate to declare a nonempty `inputs` list, including
its launcher scripts and test selection. Undeclared callees, including
scripts, tests, and symlink targets, use the candidate's version. Changes to
those callees go undetected by CheckApproval.
Invalid candidate declarations return to implementation. If the diagnostic
triggers credential screening or cannot be scanned, the Worker receives a
generic diagnostic, and the host audits the redaction.

After CheckApproval, the host compares the candidate with the Task's pinned
base and evaluates the triggers in the private host-check declarations. See
[Declare host checks for the target](#declare-host-checks-for-the-target).
When a host gate is required and the Check profile uses a cached environment,
the host includes its archive digest in the approval request. If the archive
is missing and `environment.autoBuild` is enabled, the host builds the
candidate's environment after any required CheckApproval and before creating
the host-check request. Once the request is ready, the Task waits at
`host-check-required` and releases the job slot before any VM gate runs.

If `environment.autoBuild` is disabled and the required archive is missing,
the Task holds at `host-check-env-missing`. Enable `environment.autoBuild`
in the private settings and resume the Task. If local `main` has the same
environment key as the candidate, you can instead run
`agent-bootstrap environment build --target <dir> --allow-network` before
resuming.

Only a human can answer in the Workplace Task detail. Review the pinned
checks, the host exposure and the digest, then acknowledge the exposure to
approve or reject. The loopback bridge requires both `--dev-bridge` and
`--dev-bridge-host-checks`. If the request becomes stale, resume the Task to
refresh the request. Rejection returns the candidate to implementation and
spends one round trip.

After approval, the conductor takes an exclusive job slot. It runs the
verification-VM gates offline and, when those pass, runs the required host
gates in private declaration order. Approval covers one batch for that pin.
If approval inputs drift before or during the batch, the Task asks for fresh
approval and reruns the VM gates on the next Check pass. If a VM gate
delivers an archive that disagrees with the host approval and refreshing
the inputs produces the same pin, the Task holds at
`host-check-inputs-unavailable`. Check the cached environment before resuming
the Task. Skipped VM gates and gates without an archive supply no digest to
compare.
While the host batch is running, operator writes that could change
approval authority return `host-check-blocked`. This includes policy and
delegation changes, Goal auto-merge, approval and answer actions, and
project instruction updates.
Eligible checks that opt into `approvalCarryOver` can reuse a direct human
approval on a revised candidate in the same Task attempt and on the same
base. In v2 the host can also carry it across a clean rebase when the
approved inputs still match. When a rebase changes the approved inputs,
Workplace shows the reason, the changed input paths and the diff from the
approved candidate. A host gate outside the triggers is skipped with `no-trigger`.
In both v1 and v2 configurations, host advisory Checks are skipped with
`host-check-advisory` and host Check definitions reject `flaky: "retry-once"`.

When all required gates pass, the Task proceeds to AI review. A nonzero exit,
signal or timeout returns screened feedback to implementation. A host setup
fault, a tamper detection or an interruption holds at `host-check-fault`,
`host-check-tampered` or `host-check-interrupted` and blocks other jobs.
The Workplace scheduler remains available after a recorded interruption.
Inspect the host, clear the block in the Workplace warning banner, then
resume the Task and approve the new request. A crash after launch requires
the same clearance and fresh approval.

Infrastructure retries count every `check-retry` transition across the Task
against `budgets.maxRetries`, up to the system revision limit.
A v2 Task held at `workflow-v1-configured` retains its recorded hold. Find its
reference with `agent-bootstrap doctor --workflow-v1` and use the usual Task
recovery flow to resume it with current settings, approvals, and candidate
checks.
