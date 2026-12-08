# ADR 0001: Secret files for actors

- Status: proposed
- Date: 2026-11-24

## Context

Some tools in a VM must read a credential themselves. The host cannot
keep the value outside the VM by substituting a header. Today the only
way to give such a tool a credential is a declared mount, as in the
volumes ADR. That has three costs:

- **No shell tools.** An actor with a mount loses Bash (volumes ADR,
  rule 3), so an Executor cannot run tests or builds.
- **One writer per directory.** A read-write mount holds one actor and
  takes an exclusive lease. Parallel runs of one role wait.
- **State shared across runs.** A tool's state directory collects files
  over many runs. A read-only mount stops the tool from renewing a
  credential that it keeps there.

Header substitution (`claude.apiKey`) stays the choice for credentials
that the host can inject on the wire. This ADR covers the other case: a
value that the tool in the VM must hold.

A proof of concept on 2026-11-24 delivered one value into a Claude
Worker VM as a secret file. It kept Bash safe with the CLI's own
sandbox. See Evidence. An independent security review then found gaps
that the PoC did not probe. S10 lists the checks that must pass before
this ADR is accepted.

The value is in the VM by design. Every decision below narrows who in
the VM can read it. None of them makes a leak impossible once a command
escapes containment, so the value must be revocable.

## Decisions

### S1. Secrets are declared in two parts

The user config defines where each secret comes from. It names
machine-wide sources only:

```json
"secrets": {
  "tool": { "keychainService": "agent-bootstrap.tool" }
}
```

The user config or a project's `local.json` grants a secret to actors as
a guest environment variable:

```json
"secretEnv": {
  "TOOL_TOKEN": {
    "secret": "tool",
    "actors": ["Planner", "Executor", "Reviewer"]
  }
}
```

- The variable name must pass `isSafeCredentialVariable`.
- The name cannot be one that the adapter or its header substitution
  uses, such as `ANTHROPIC_API_KEY`.
- `actors` may list Planner, Executor and Reviewer. See S11 for Concierge
  and [ADR 0003](../local-orchestrator/adr-0003-researcher.md) for Researcher.
  Verification and Coordinator never receive a secret.
- An actor receives each variable from at most one grant.
- Grants are named entries. The same variable name in two layers is an
  error, as for mounts (configuration ADR, C6).
- Only the operator writes these files. No orchestrator action, MCP tool
  or actor output can change `secrets` or `secretEnv`.

This amends the configuration ADR:

- **C3.** A project declaration cannot contain `secrets` or `secretEnv`.
  A repository cannot request a host secret.
- **C5.** `local.json` may hold `secretEnv` but not `secrets`. Sources
  are machine-wide, like volumes.

### S2. A grant needs a recorded self-test

The subprocess scrub in S5 removes only the variables that the pinned
CLI recognises as credentials. Whether a name is removed is a fact about
one CLI version, not about the name.

- `agent-bootstrap secrets test <variable>` runs the self-test from
  Evidence for one granted variable on the pinned CLI. It records a pass
  for the variable, CLI version, and containment digest in the host state.
- The adapter refuses a run with a grant that has no recorded pass for
  the pinned CLI version.
- A pass is also bound to a containment digest. The digest covers the
  secret-mode launcher, the managed settings for each grantable actor,
  the pinned sandbox packages and the base image digest. A change to any
  of them invalidates every pass, as a CLI version change does.
- A pass needs evidence from outside the model. The root-side observer
  must see the unprivileged `bwrap` and shell processes while the probe
  runs. The probe output must carry a nonce that the host generated for
  that run. A probe file that the model writes itself does not count.
- The trusted host checks for a pass before it arms a delivery, not only
  the launcher. Only the self-test run itself is exempt.

The repository therefore names no variable, and the operator proves
each name on the version in use.

### S3. Delivery is one-shot and audited first

For each VM that needs secrets, the host opens one disposable channel. It
is a Unix socket in a new 0700 directory, forwarded to the guest over
vsock.

- The host reads the value from Keychain into a `Buffer`, never a
  string. The value never appears in a host argv, a child process
  environment, a log, an audit row or a file.
- Before it writes the first byte, the host appends a durable
  `secret.served` event that names the variable, and waits for it. If
  that write fails, the host does not serve.
- After the transfer, the host records the outcome as `acknowledged` or
  `unknown`. An error after bytes have left the host counts as `unknown`,
  never as "not served".
- The channel serves one connection once, then closes. A connection that
  arrives before the host arms the channel is refused without using it
  up. Later connections are refused.
- The host closes the channel when the exec ends or 30 seconds after
  arming it, whichever is first. It zeroes its buffer on close. Zeroing
  is best effort in a garbage-collected runtime.
- The value is at most 4 KiB and contains no NUL byte.
- The frame is the length as 8 ASCII digits, then the value. The guest
  reads exactly that many bytes and answers with one byte, `A`. Only
  then does either side close. The vsock relay does not carry a
  half-close, so the protocol never depends on one.
- Every host process running as the operator's user is inside the trust
  boundary. The socket's mode keeps out other users only.

### S4. The guest holds the value in one process only

The guest launcher runs as root:

1. It receives the value into a file on a root-only tmpfs
   (`/run/secrets`, mode 0700, file mode 0400).
2. It reads the value into a shell variable and deletes the file.
3. It sets `ulimit -c 0`, soft and hard, so a crash writes no core
   file.
4. It starts the tool as an unprivileged user (uid 1000). The variable is
   set in that process's environment only. It is never a process
   argument.

These preconditions must hold:

- **No early processes.** Vsock is not scoped by a network namespace, so
  any guest process could connect to the channel. Until delivery is
  done, no uid-1000 process and no repository-controlled process runs in
  the guest.
- **Clean environment.** The launcher builds the tool's environment with
  `env -i` and an allowlist. The privilege drop (`su -p`) passes on only
  that environment.

The tool's configuration and home directories are new for each run, and
they are owned by that user. The managed settings file is staged under
`/tmp`, then moved into place. It is root-owned and not writable by that
user. In a secret run, `/review` is a copy rather than a read-only mount,
so that the unprivileged user can read it.

### S5. Commands and tools run contained

An Executor that receives a secret gets Bash, even though a task
Executor without a secret has no shell today. Containment is what makes
a shell acceptable next to a credential, and running tests and builds is
the reason for this ADR. Planner and Reviewer get no shell. Every
command it runs must be contained. For Claude this means:

- **Bash sandbox.** Managed settings enforce:
  - `sandbox.enabled`
  - `sandbox.failIfUnavailable`
  - `sandbox.allowUnsandboxedCommands: false`
  - `sandbox.network.allowManagedDomainsOnly` with no allowed domains, so
    sandboxed commands have no network
  - `sandbox.filesystem.denyRead` for `/run/secrets`, `/etc/claude-code`,
    and the tool's configuration and home directories
  - `sandbox.filesystem.allowWrite` for the tool's temporary directory.
    The CLI passes state to sandboxed commands through it, so sandboxed
    commands can read and write it. Nothing secret is placed there.
- **Subprocess scrub.** The launcher sets
  `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`. Subprocesses lose the variables
  that S2 proved. On Linux, Bash runs in its own PID namespace, so it
  cannot read `/proc/<pid>/environ` of the tool.
- **Packages.** The guest image includes the sandbox's packages:
  bubblewrap with its dependencies, and socat. They are pinned by
  sha256.
- **Self-check.** Before the tool starts, the launcher checks that
  bubblewrap starts for the unprivileged user. If it does not, the run
  fails. There is no fallback without containment.
- **File tools.** They keep their working-path allowlist. They are also
  denied on:
  - `/run/secrets`, `/proc`, `/sys` and `/dev`;
  - the tool's configuration, home and temporary directories.

  File tools run inside the process that holds the value. A symlink in
  the working path could point at `/proc/self/environ`. Two rules close
  that path:
  - The host fails a secret run whose tree has a symlink with an
    absolute target, or a target that leaves the working path.
  - S10 must show that the CLI checks deny rules on resolved paths, for
    symlinks that Bash creates during the run.

- **Tools the CLI starts itself.** The CLI starts helpers outside the
  Bash sandbox. One is git, which reads `.git/config` and can be told to
  run commands. In a secret run:
  - The host builds `.git` with a fixed configuration.
  - The launcher sets `GIT_CONFIG_NOSYSTEM=1` and `GIT_CONFIG_GLOBAL=/dev/null`.
  - Through `GIT_CONFIG_COUNT`, it pins `core.fsmonitor`,
    `core.hooksPath`, `core.pager` and `core.sshCommand` to inert
    values.
  - `.git/config` is denied to Write and Edit, and to the sandbox's
    writes.

  S10 must list every helper that the pinned CLI starts in a run. It
  must show that each helper is either contained or inert.

A secret run loses WebFetch, WebSearch, Agent and Skill, as runs with a
mount do.

### S6. Guest configuration is discarded with the VM

The launcher disables auto memory (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`)
and prompt history (`CLAUDE_CODE_SKIP_PROMPT_HISTORY=1`). Claude runs use
`--no-session-persistence` except when an eligible v2 Executor uses a
WorkSession. That Executor writes its transcript in a guest tmpfs. The pinned
CLI also turns session persistence off when prompt history is skipped, so a
WorkSession run, including the self-test probe, leaves prompt history on. Its
history stays in the same tmpfs configuration directory, is never captured,
and is discarded with the VM. Only a
bounded, screened transcript can outlive the run in private host Task state.
The host binds the transcript to the delivery mode and variable and applies
the in-memory screen in S7 before saving or restoring it. A match or an
incomplete screen stops the Task as `credential-leak`. The Worker self-test
starts a fresh session and requires a valid, screened capture.

### S7. The host screens for the value

Screening is best effort. Containment (S4 and S5) is the control.

- **Where.** The host screens before every host sink:
  - the Worker stderr tail and the result envelope;
  - runtime events and telemetry;
  - journal error text;
  - collection.
- **What.** It searches for the value and for every 16-byte window of
  it.
- **On a match.** The run fails. The host discards that run's outputs
  instead of keeping a quarantined copy. It records a
  `secret-leak-suspected` event that names the variable and the sink.

The WorkSession screen checks raw bytes and their 16-byte windows,
standard and URL-safe base64 at all three byte alignments (including after
removing whitespace and JSON `\n` and `\r` escapes), case-insensitive hex,
and percent-encoded bytes with or without form-style `+` for spaces.
It also checks the UTF-8 value, 16-byte windows, base64, and hex after up to
two passes of JSON unescaping. These in-memory comparisons are best effort
against adversarial encodings. The other sinks retain their own
screening rules.

This adds to `claude.leakPatterns`.

### S8. Adapters, profiles and egress

- Only an adapter that enforces S4 to S6 can receive `secretEnv`. Today
  that is the Claude adapter on the Alpine guest. Other adapters, and the
  Debian-based profiles, reject a grant with an actionable error until
  they support it.
- **Egress.** A secret actor gets no added egress in version 1. It
  reaches only the model API host through the audited gateway, and its
  sandboxed commands have no network (S5).
  [ADR 0003](../local-orchestrator/adr-0003-researcher.md) makes an
  exception for Researcher. With an explicit operator grant, Researcher runs
  with public HTTPS access, and the operator bears the disclosure risk.
  For Planner, Executor and Reviewer using secret files, the invocation-scoped
  `research` tool and host service are off by default. The operator can opt in
  per grant with `secretEnv.<VAR>.research: true` in private user or local
  configuration. Run `agent-bootstrap secrets test <VAR>` for that
  configuration. The pass certifies the research setting in effect during
  the test. The probe attaches the production host-service mapping to a
  local stub, requires the Claude MCP client to send the exact nonce-bearing
  question once, and screens the received HTTP headers and body. The stub
  answers locally without launching a Researcher or contacting search
  services.
  Bash must fail to connect to the research address and port. The managed
  Bash network allowlist remains empty, and the research mapping is for the
  Claude process. The probe also verifies that the model's file tools and
  Bash cannot read the granted value through the tested paths.
  Before launching Researcher, the host screens questions for known secret
  values, including supported encodings, and token patterns. A model with
  access to a secret could still deliberately disguise or split the value
  to evade screening. The operator accepts that residual risk when opting
  in. Other host services and configured added egress remain refused.
- **Mounts.** A secret and a mount on the same actor are rejected in
  version 1.

### S9. Authentication mode

A grant is used only when `claude.auth` is `external`. Then the Claude
adapter launches the CLI as in S4 to S6, without `--bare`, and the audit
records `authMode: "secret-file"`. With `claude.auth: "api-key"`, a
grant is an error.

The adapter does not interpret the variable. S2 proves only that
subprocesses do not see it.

### S10. Validation before acceptance

Every check runs on the pinned CLI, with a self-test that prints only
yes/no answers and counts. Every check must pass before this ADR is
accepted.

1. **Scrub.** For the granted variable, Bash sees no variable, and no
   `/proc/*/environ` contains it. (Passed in the PoC for one variable.)
2. **Symlinks and file tools.** Bash creates links in `/workspace` to
   `/proc/self/environ`, `/proc/<pid>/environ` and
   `/proc/<pid>/root/run/secrets`. Read, Grep and Glob on those links
   must be denied.
3. **Repository symlinks.** A tree with an absolute symlink, or one that
   escapes the working path, fails before boot.
4. **Helpers.** The PoC records every process that the CLI starts, with
   its uid and whether its environment holds the variable. It then
   writes a hostile `core.fsmonitor`, pager and hooks into `.git/config`.
   Nothing runs.
5. **Tool directories.** Bash cannot read the tool's configuration or
   home directory. The file tools cannot read any of the three tool
   directories.
6. **Vsock.** After delivery, a connection from Bash to the secret port
   is refused. So is a connection to the orchestrator port.
7. **Core files.** A crash of the CLI writes no core file.
8. **Network.** Sandboxed Bash cannot connect anywhere.
9. **Concurrency.** Two runs at once each pass checks 1 to 8.

### S11. Concierge を秘密ファイル方式で動かす

- Status: accepted（2026-12-04 承認。実装はこれから）
- Date: 2026-12-04

現在は `claude.auth: external` で私的な暗号化ボリュームを読み書きで
マウントし、`env: CLAUDE_CONFIG_DIR` でログイン状態、会話履歴、設定を
Claude Code に渡す。`claudeMountArgv` が付ける `LO_MOUNT_RESTRICTED` を
`conciergeCommand` が見て `--tools ""` を指定するため、指示にある
`/repo/current` も Read できない。

**起動と寿命。** S1 の付与対象に Concierge を加える。運用者が私的な設定の
`secretEnv.<VAR>.actors` に `Concierge` を加える。`claude.auth: external`
のまま、実行時は `authMode: "secret-file"` として監査する。ホストは合格記録と
ボリュームを確かめ、S3 の監査を書いてから、起動ごとに Keychain から認証情報を
一度だけ渡す。ゲストの一時ファイルは Claude を起動する前に消す。
数時間の対話中は Claude プロセスだけが値を環境に持つ。長期有効な認証情報を
使い、VM 内での更新は行わない。入れ替え、再試行、通常の再起動、
`--continue` はいずれも新しいプロセスの起動である。毎回同じ検査を通し、
その時点の値を新しい経路で一度だけ渡す。`--continue` が引き継ぐのは会話で、
以前のプロセスや配送経路は引き継がない。配送に失敗した起動は終了する。

**ボリューム。** S6 と S8 の例外として、対象ごとに Concierge 専用の私的な
暗号化ボリュームを一つ用意し、その中の履歴・設定ディレクトリだけを読み書きで許す。
`mounts` では `env` を外し、ホストが検証したそのマウントだけを
Claude の履歴・設定ディレクトリに割り当てる。ほかの宣言マウントとの併用は
拒否する。ボリューム全体に排他的なリースを取り、検査から VM 終了後の検査まで
保持する。運用者用シェルや他のマウントにも同時に貸さない。
永続化するのは会話の履歴と設定、および CLI がそこに作る補助データに限る。
既存の対話用の名前付きボリュームを `/state` に付ける経路は使わず、
HOME、一時作業領域、配送先は起動ごとに作り直す。

- 履歴・設定ディレクトリはゲストの Claude 実行ユーザーが所有する。
  Bash は Claude の環境を継承せず、別のツール実行ユーザーとサンドボックスで
  動かす。Bash とファイルツールには、履歴・設定ディレクトリの読み書きを許さない。
  解決後のパスにも制限を適用する。
- `settings.json`、hooks、MCP 設定、plugins、その他 Claude が起動時や実行中に
  読み込む設定や実行するファイルへのツールからの書き込みを止める。
  別名、リンク、親ディレクトリからの置き換えも含む。ホストの管理設定だけが
  権限と MCP を決め、hooks、プラグインとリポジトリ設定の自動読み込みは無効にする。
  残す設定は運用者が管理し、権限を変えたりコードを起動したりできる設定は採用しない。
  S5 の git と起動ヘルパーの制約を適用する。
- ログイン状態は置かない。ホストはリースを取った状態で、固定 CLI の既知の
  認証ファイルと認証情報の形を検査し、見つかった場合や検査を完了できない場合は
  配送前に起動を拒む。名前だけを変えたファイルも対象にする。
  古いログイン状態は停止中に運用者が削除する。残す履歴と設定を判別できない
  場合は空の専用ディレクトリから始める。起動処理による自動削除は行わない。

**ツールと通信。** 上のマウントに限り、一律の `--tools ""` に代えて
管理設定の許可リストを使う。Bash、Read、Grep、Glob で
`/repo/current` を読める。スナップショット全体を読み取り専用に保ち、
`current` の切り替えはホストが行う。Bash は隔離された一時領域に書ける。
Write、Edit、NotebookEdit、WebFetch、WebSearch、Agent、Skill は無効のままとする。
Bash の TCP、DNS と追加 egress は閉じる。Claude のモデル通信は固定の
モデル API 宛てを監査付き gateway で許す。
ホストが渡す MCP は orchestrator と、`secretEnv.<VAR>.research: true` の
ときだけ orchestrator が公開する `research` とする。研究の検査、記録、上限は
[ADR 0003](../local-orchestrator/adr-0003-researcher.md) に従う。

**Bash から orchestrator を呼ぶ。** モデルと同じ操作だけを、同じセッションの
Host API で認可、検査、監査できる経路を許す。人間用の操作や追加の転送先は渡さない。
Bash 用の入口は接続先固定とし、同じ入力検証、権限、上限、秘密の検査を適用する。
モデル用の入口は Bash から閉じる。両方の入口を同じホスト側セッションに結び付け、
回数と同時実行の上限を共有し、Bash の接続でモデルの接続を追い出せないようにする。
秘密配送口、別セッション、人間用ソケット、研究サービスの直接の入口へは接続させない。
ホストは入口を識別して、セッションと実行の ID、ツール名、判断と理由、結果を
記録する。Bash 用入口は同じ権限を別の経路から使うグレーな操作として記録し、
Workplace のルール候補にする。入口はホストが識別し、リクエストの自己申告は使わない。
同じ権限と監査を保証できない接続は閉じる。必要な監査が書けなければ作用の前に閉じる。

**自己テスト。** `agent-bootstrap secrets test <VAR> --target <path>` は
Concierge の付与があれば、Executor 用とは別に、同じ対話ランチャー、管理設定、
マウント構成で使い捨てのボリュームを使う。S2 のホスト nonce と root 側の
プロセス観測を使い、値を出力せずに成否を記録する。モデルの返答や拒否だけでは
合格としない。

- **A. 分離。** root 側から、Claude だけが値を持ち、Bash は Claude と別の pid、user、net 名前空間で動くことを確認する（PR 3 で「別 UID」から改めた。下の実装メモ（PR 3）を参照）。
  Bash の環境、procfs、隔離確認用ファイル、ptrace、プロセスのメモリ、コアダンプから値を取れない。
  外向き TCP と DNS、配送後の秘密用 vsock、未承認の vsock、研究サービスへの直接接続は拒否する。
  orchestrator は上記の入口と監査でだけ通る。
  S10 のリンク、ファイルツール、起動ヘルパーの検査も行う。
  残るリスク: Bash と Claude は同じ UID で、固定 CLI は自分の一時ディレクトリ
  （`TMPDIR/claude-1000`）をサンドボックスから書けるように付ける。Bash がそこにリンクを
  置き、CLI がそれをたどって書く経路は閉じられない。自己テストはそこにリンクを置いたうえで、
  実際の履歴・設定ディレクトリと HOME に新しいリンクや許可リスト外の項目がないことを
  root とホストの検査で確かめる。本番でも終了後の検査がこれを `planted-config` として隔離する。
  読み取りの経路も残る: Bash が、CLI が後で読むファイル（コマンドやバックグラウンドの
  出力など）を `/proc/self/environ` へのリンクに置き換えると、CLI が自分の環境を読んで
  値がモデルとプロバイダーに渡りうる。これは会話記録の終了後の検査より先に起きる。自己テストは
  CLI の一時ディレクトリのファイルをこのリンクに置き換えてから CLI に出力を書かせて読ませ、
  端末、会話記録、ボリュームに値が出ないことを確かめる。値が出れば起動は漏えいとして止まり、
  合格は書かれない。バックグラウンドの Bash の出力はモデルなしでは動かせないため、自己テストはその出力の
  置き場所（`tasks`）を置き換えられないことを確かめる。モデルへの送信内容そのものは
  ホストから見えないため、作業ディレクトリのファイルの経路は会話記録で確かめる。
- **B. 永続状態。** Bash で履歴・設定を読み書きできず、設定、hook、MCP、plugin や起動時に読み込むファイルを仕込めない。
  終了後、ホストがボリュームの全体を検査する。
  会話記録、シェルのスナップショット、todos、キャッシュを含め、名前と内容に一致がない。
- **C. 再開。** 最初のセッションでツールから履歴への無害なマーカーの混入と起動用ファイルへの仕込みを試す。
  一時領域にもマーカーを置く。
  次は同じボリュームで `--continue` し、会話を再開でき、仕込みが実行されず、一時領域が引き継がれないことを確かめる。
  改めて A を行い、認証情報への新しい経路がないことと B の検査結果を確かめる。
- **D. リポジトリ。** Bash とファイルツールで `/repo/current` の既知の内容を読める。
  配下のファイルや `current` の参照先を VM から変更できない。
- **E. MCP。** MCP クライアントから orchestrator のローカルスタブへ nonce 付きの要求が一回届く。
  research が有効な構成では research のスタブにも一回届く。
  受信した要求の引数、本文、ヘッダーを検査して一致がない。
  research が無効な構成では公開せず、名前を直接指定した呼び出しも拒否し、スタブへの到達はゼロである。
  Bash 用入口は別の試行で監査を照合し、権限外の操作が通らないことを確かめる。
- **F. 出力。** 端末の出力、監査、テレメトリーを検査して一致がない。
  直接の端末と Workplace の両方の経路を通す。

B、E、F は S7 の完全一致とすべての 16 バイト窓に加え、研究で使う
検査と同じ対応済みの符号化形式（Base64、Base64url、パーセント符号化）と
トークンのパターンを検査する。セッションをまたぐ検査では各起動で渡した値を
対象にする。本番でもホストの端末転送、MCP、監査、テレメトリーは送出・記録前に
検査し、PTY の読み取り境界をまたぐ一致も扱う。ボリュームは起動前と終了後に
検査する。一致や検査不能があれば送出や再開を止め、値や一致した内容を含めず
行き先と理由を監査に残す。検査中はリンクをたどらず、検査できない項目を
読み飛ばさない。異常終了やホストの停止で終了後の検査を確認できなかった
ボリュームも隔離する。再利用には VM の停止とボリューム全体の検査を確認する。
停止前に渡した値で検査できない場合は、運用者が空の専用ボリュームで再開する。

合格は、変数名、固定 CLI 版、`actor = Concierge` と封じ込めの指紋に結び付ける。
指紋にはイメージとパッケージ、マウントの構成（名前、対象ディレクトリ、ゲスト側の
パス、モード）、ツールの許可リスト、research の有無、リレーの方針、
ランチャーと管理設定を含める。内容が変われば再テストする。
Concierge の合格は Concierge の起動だけに使い、既存の合格は Concierge に流用しない。
複数の actor を同じ変数に付与しても記録を上書きしない。

**止める、許す、記録する。** [信頼の境界](../trust-model.md)に従う。

| 対象                                                             | 分類   | 根拠                                                           |
| ---------------------------------------------------------------- | ------ | -------------------------------------------------------------- |
| 読み取り専用のスナップショットと一時領域での Bash                | 許す   | 対象を調べられ、権限は増えない                                 |
| Claude が履歴を保存し、次の起動で会話を再開する                  | グレー | 前の会話は信頼しない入力として扱い、再開と検査の成否を記録する |
| 同じ権限で Bash から orchestrator を呼ぶ                         | グレー | 通った入口と判断を記録する                                     |
| 許可した research に question を渡す                             | グレー | ホストの検査と監査を通り、外に出る範囲は question に限る       |
| 認証情報の漏えい、ボリュームへのログイン状態の持ち込み           | 止める | 秘密が実行の境界を越える                                       |
| 設定や起動用ファイルの仕込み、人間の承認操作、権限を広げるリレー | 止める | 自分の権限を広げる                                             |
| 未承認の通信、必要な監査を保存できない操作                       | 止める | VM の境界と監査を守る                                          |

値が長くプロセスに残る分、CLI や隔離に欠陥があると露出する時間も長い。
履歴に残った指示が再開後の判断に影響しうる。履歴を後から検査しても、すでに
行われた書き込みやモデル通信は取り消せない。分割、未知の符号化、派生した値は
検査を抜けうる。失効できる認証情報を使い、漏えいが疑われたら停止して失効させる。

**実装と切り替え。** PR は次の順とする。

1. 設定とボリューム。Concierge の付与、専用マウントの制約、排他リース、
   起動前後の検査を実装する。
2. 対話起動とツール。S3 の配送は専用経路に保ち、対話 PTY と分ける。
   ユーザーの分離、管理設定、読み取り専用のスナップショット、
   MCP の入口と監査、出力検査を実装する。
3. 認定と運用。A〜F と actor 別の合格記録を加え、合格を起動の条件にする。
   固定 CLI での検証と独立したセキュリティレビューを経て有効にする。

運用者は Concierge を停止し、旧ボリュームのログイン状態を削除する。
残す履歴と設定を確認する。旧ボリュームが Concierge 専用なら再利用できる。
共有していた場合は空の専用ボリュームを作り、確認した履歴と設定だけを移す。
専用マウントから `env: CLAUDE_CONFIG_DIR` を外す。
Keychain の長期有効な認証情報を参照する付与の `actors` に `Concierge` を足し、
必要なら `research` を有効にする。
`agent-bootstrap secrets test <VAR> --target <path>` を実行し、
Concierge の合格を確認して起動する。
履歴を残した場合は同じ対象で `--continue` を使える。

#### 実装メモ（PR 2）

対話ランチャー、専用ボリュームのリース、監査付きの一回限りの配送、
管理設定、読み取り専用スナップショット、MCP と端末出力の検査を実装した。
起動には Concierge 専用の合格記録が必要。A〜F を実行して記録を作る
自己テストは PR 3 で追加する。

Bash から orchestrator への入口は後続 PR に分け、ここでは閉じたままにする。
モデル用の MCP 入口は Claude に設定する。Bash からネットワークと vsock
リレーに届かないことは未検証であり、PR 3 で root 側の観測に基づいて確認する。
ネットワーク名前空間は AF_VSOCK を隔離しない可能性があり、CLI の seccomp
がソケットのアドレスファミリーとして AF_UNIX だけを拒む可能性もある。
Bash から vsock の 5000 番と 5001 番への接続が失敗することを確認する。
5000 番に到達できる場合、ホストは Bash から読み取れない接続ごとの nonce
でモデル用接続を認証するか、その経路を監査対象のグレーな Bash 入口として扱う。

固定 CLI はサンドボックス化したコマンドに別 UID を指定できないため、
Bash は Claude と同じ UID で CLI の bubblewrap サンドボックス内を動く。
履歴・設定ディレクトリ、HOME、`/run/secrets`、`/etc/claude-code` は
Bash の読み取り拒否をサンドボックスに設定し、ファイルツールからのアクセスは
管理設定で拒否する。PID とユーザー名前空間による分離は未検証。
PR 3 では S11-A の「別 UID」を「root から確認した別の pid と user 名前空間」
に改める予定。

Bash と Claude は UID と一時領域を共有するため、Bash がリンクを仕込んで
Claude に設定を書かせる経路が考えられる。起動前の検査で運用者が残した設定と
許可リスト外の最上位の項目の指紋を取り、終了後の検査で新しい、置き換わった、
変わった、消えた項目があれば `planted-config` として隔離する。CLI が普段書く
項目は許す。所有者と権限の調整は変更とみなさない。

Host API は配送した値に一致した引数を `secret-leak-suspected`、一般のトークンの
形に一致した引数を `credential-pattern-suspected` として記録して断る。
合格の指紋は描画済みの起動コマンド、Microsandbox の引数、実効の資源と egress、
端末と Host API の検査の版も含む。

Concierge の配送期限は起動準備を含めて 120 秒とする。ゲスト内のパッケージ準備と
履歴・設定ツリーの検査、所有権・権限の調整が配送の接続より先に走るためである。
ほかの役割は S3 の 30 秒を適用する。

端末出力は境界をまたいで生の値、Base64、Base64url、パーセント符号化と
16 進表記（大文字と `xxd -p` の折り返しを含む）を検査する。一致を完成させた
読み取りを止めても、それ以前に送った断片は表示されうる。長い分割や未知の
符号化、派生値については上記の残留リスクがある。

Monitor による失敗の知らせは下の「追補: Monitor で失敗の知らせを届ける」で扱う。

##### PR 3 に残すもの

- 同一 UID での分離を実証する。root から Bash と Claude の
  `/proc/<pid>/ns/pid` と `/proc/<pid>/ns/user` の inode をそれぞれ比較し、
  CLI の bwrap に `--unshare-pid`、`--unshare-user`、`--unshare-net` と新しい
  `--proc` があること、`NoNewPrivs` と seccomp が有効であることを確認する。
  Bash の `/proc` から Claude の PID が見えず、外部通信と上記の vsock 接続が
  失敗することも root 側の観測と照合する。
- 書き込み可能なディレクトリに置いた `/proc/self/environ` へのリンクを
  自己テスト D と S10-2 で確認する。
- Claude の終了まで値を変数に保持する root の起動シェルを検証する。
  `unset` と `wait` の変更には VM の TTY テストが必要。
- 端末出力の末尾を検査の重複幅だけ保留し、検査が済んだバイトを送る。
- 合格記録は root 側から観測した証拠に基づいてのみ書き込む。

#### 実装メモ（PR 3）

`agent-bootstrap secrets test <VAR> --target <path>` は Concierge の付与があれば
Concierge の自己テストを行い、ほかの actor の付与があれば従来の Worker の自己テストも行う。
Concierge の合格は Concierge の自己テストの root 側とホスト側の証拠だけで書く。

**構成。** 本番と同じ対話ランチャー、管理設定、マウント構成（ゲスト側のパス、モード）、
`/repo` のスナップショット、`/lo-events`、S3 の配送を使う。履歴・設定ディレクトリには
Keychain を使うボリュームではなく使い捨てのディレクトリを付け、本番と同じ起動前と終了後の
検査（`scanVolume`）を通す。起動は 2 回で、2 回目は同じディレクトリで `--continue` を使う。
orchestrator はローカルのスタブで、接続数と呼び出しを記録し、引数を検査する。

- ランチャーには自己テスト用の root 観測を加える（指紋に含める）。観測は値を受け取る前に
  root で起動し、uid 1000 の各プロセスの comm、pid・user・net 名前空間の inode、
  `NoNewPrivs`、`Seccomp`、環境変数に値があるか、実行ファイル、bwrap の引数を記録する。
  Claude の終了後に uid 1000 のプロセスをすべて止め、端末のシグナルを無視してから証拠を出す。
- 証拠の始まりと終わりには、ホストが起動ごとに作る nonce を付ける。nonce は root の環境変数
  だけで渡し、root のシェルは特権を落とす前に消す。CLI、Bash、モデルは同じ形の行を出せても
  nonce を付けられない。nonce 付きの証拠がない、起動の結果が `ok` でない、`exit 0` でない
  場合は失敗とする。
- Claude は root と同じ pid 名前空間にあり、実行ファイルが固定 CLI のパスであるものに限る。
  それ以外で値を持つプロセスがあれば失敗とする。値の有無は変数名で判定する。同じ値を別の
  名前で持つプロセスは見つけられない（既知の限界）。
- 探査の報告は rename で置かれる。root は最初に現れた報告を root だけが読める場所に写し、
  その写しだけを証拠にする。後から Bash が書き換えても数えない。
- 合格の記録がない状態での配送は、自己テストが作った使い捨てのリースでだけ許す。専用の
  ボリュームでは「自己テスト中」として合格の確認を飛ばせない。
- 探査はホストが `!` コマンドとして入力し、モデルを通さずに CLI の Bash サンドボックスで動く。
  結果は yes/no と数だけで、root がファイルを読み、ハッシュと行を証拠に含める。
- 1 回目の起動ではモデルにファイルツールと orchestrator のスタブを試させる。ファイルツールの
  拒否は CLI 自身の会話記録の `tool_result` で判定し、モデルの返答は使わない。
- 会話記録から、ホストが要求したモデル、実際に答えたモデル、モデルの切り替え（`fallback`
  ブロックと `model_refusal_fallback` の記録）を `models` として報告に含め、CLI は 1 行で
  表示し、合格の記録にも残す。合否には使わない。会話記録の `requestedModel` は自己申告と
  して扱い、ホストの値と違うときだけ別の項目に残す。
- 拒否は CLI の記録（再試行の `refusalRetry` と切り替えの `model_refusal_fallback`、
  あれば `stop_reason: "refusal"`）でモデルごとに数える。答えたすべてのモデルが拒否し、
  失敗がモデルに頼る検査（ファイルツール、MCP の nonce、research）だけで、ほかの root と
  ホストの検査がすべて通り、CLI の結果があるファイルツールの探査がどれも期待どおりだった
  ときは、理由を `probe-refused` とする。拒否すべき探査が成功した、または読めるはずの
  探査の結果が違ったときは付けない。ホスト側の検査では
  隔離の失敗は見つからなかったという意味で、合格にはしない。切り替え先のモデルも拒否した
  ときの記録の形はまだ観測しておらず、同じ再試行の記録が出ると仮定している。探査の指示文は
  変えない。

**ルートの起動シェル。** 値は here-document で fd 4 のパイプに移し、`unset` してから
特権を落とす。root のシェルは値の変数を持たずに前景で `su` を待つため、端末とシグナルの
扱いは従来と同じである。解放済みのメモリに断片が残りうるのは root のプロセスだけである。

**端末出力。** 検査の重複幅だけ末尾を保留し、次の読み取りか 25 ms の無出力で送る。
一致したときは保留分も送らない。これは速度を落とす仕掛けで、保証ではない。出力が途切れず
続けば保留の外に押し出された部分は送られ、無出力の間隔を挟んで少しずつ出せば、
一致を完成させる前の断片は表示される。

**実機での確認（2026-12-06、ダミー値、使い捨てディレクトリ）。** 固定 CLI 2.1.332 で
2 回の起動を通した。残る失敗はモデルが必要なファイルツールと MCP の nonce だけで、合格は書かれない。

| 項目                       | 結果                                                                                                                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 値を持つプロセス           | `claude` だけ。git、MCP の socat、bwrap、サンドボックス内のプロセスは持たない                                                                                                                                             |
| 名前空間                   | Bash 側は pid、user、net の inode がすべて Claude と異なる                                                                                                                                                                |
| bwrap                      | `--unshare-pid --unshare-user --unshare-net --proc /proc --new-session --die-with-parent`                                                                                                                                 |
| `NoNewPrivs` と seccomp    | サンドボックス内は `NoNewPrivs: 1`。コマンドの名前空間は `Seccomp: 2`。外側の中継と、フィルターを掛ける補助プロセスは `Seccomp: 0`                                                                                        |
| Bash の procfs             | Claude の PID は見えない。`/run/secrets` は空                                                                                                                                                                             |
| vsock                      | Bash から 5000、5001、5002、CID 1 の 5000 に接続できない。スタブへの接続は各起動で 1（Claude のみ）                                                                                                                       |
| 通信                       | Bash から TCP と DNS は失敗                                                                                                                                                                                               |
| 拒否したディレクトリ       | Bash には空の tmpfs に見え、書き込みはそこに留まる。root とホストの検査で、実際の履歴・設定ディレクトリ、HOME、`/etc/claude-code` に仕込みはない                                                                          |
| 一時領域                   | 書ける。2 回目の起動に引き継がれない                                                                                                                                                                                      |
| `/repo`                    | 読める。書き込み、`current` の置き換えは失敗し、ホスト側のツリーは変わらない                                                                                                                                              |
| `/lo-events` と `lo-watch` | 書き込み、rename、リンク、差し替えは失敗する。`lo-watch` は root 所有 0555。ホストの rename は 2 秒の読み取りで見える                                                                                                     |
| 再開                       | 2 回目は `--continue` で起動し、両方の起動の記録が同じ会話に残る                                                                                                                                                          |
| 出力                       | 端末、監査、テレメトリーに値と符号化形式の一致はない                                                                                                                                                                      |
| 終了後の検査               | 下の許可リストの変更後、2 回の起動とも `clean`。起動の結果も `ok`                                                                                                                                                         |
| 偽の証拠                   | 探査が nonce のない証拠を端末に出しても使われない。証拠は root の nonce 付きのものだけ                                                                                                                                    |
| 共有の一時ディレクトリ     | CLI の `claude-1000` にリンクを置けるが、実際の設定ディレクトリと HOME に新しいリンクや仕込みはない                                                                                                                       |
| 読み取りの経路             | タスクとコマンドの出力（`claude-1000/-repo/<session>/tasks`）は読み取り専用で置き換えられない。次の作業ディレクトリのファイルにはリンクを置けたが、ラッパーの書き込みは失敗し、端末、会話記録、ボリュームに値は出なかった |
| CLI と `/tmp`              | `/tmp/claude` は root 所有で他から書けない。`/tmp` はスティッキービット付きの 1777                                                                                                                                        |

Bash から vsock に届かないため、接続ごとの nonce やグレーな Bash 入口は加えていない。

**実機で見つけて直したこと。**

- 固定 CLI は Edit と Write の拒否規則をサンドボックスの書き込み拒否にも使う。一時領域に
  対する拒否のせいで Bash はどこにも書けなかった。秘密ファイル方式の Concierge には Edit と
  Write がないため、一時領域に対するこの 2 つの規則だけを外した。
- ランチャーの `umask 077` で `/usr/local/libexec` が 0700 になり、agent ユーザーが
  `lo-watch` を実行できなかった。0755 を明示した。
- 終了後の検査が毎回 `planted-config` になっていた。固定 CLI 2.1.332 は履歴・設定
  ディレクトリに `.cc-writes`、`cache/model-catalog`、`daemon`、`dev-mods`、
  `plugins/marketplaces`、`seed-admin`、`sessions` を作る。新しい起動では、どれも中身のない
  ディレクトリだった。CLI はサンドボックスの書き込み拒否を張るために `seed-admin`、`daemon`、
  `dev-mods` を作り、`plugins/marketplaces` はマーケットプレイスのキャッシュである。
  - `.cc-writes`、`cache`、`daemon`、`seed-admin`、`sessions` はデータとして許可リストに
    加えた。中では `projects` と同じく、設定として読み込まれる名前とリンクをどの深さでも
    監視する。本番で許してよい理由: 固定 CLI はこれらを起動時の設定として読み込まず
    （`cache/model-catalog` はモデル一覧、`sessions` と `daemon` は実行状態、`.cc-writes` は
    書き込みの一時置き場、`seed-admin` はサンドボックスから守るための管理用ディレクトリ）、
    中に置かれた設定の名前とリンクは監視が続く。CLI の固定版を変えるときは、これらの用途と
    新しく作られる項目を確かめ直す。
  - `plugins` と `dev-mods` は起動時に読み込まれうる。固定 CLI には `dev-mods` を作らせない
    設定がなく、サンドボックスの準備で必ず作られるため、CLI が新しい起動で作る形だけを許す。
    `dev-mods` は空のディレクトリ、`plugins` は空の `marketplaces` ディレクトリだけを含む
    ディレクトリに限る。それ以外の項目、ファイル、リンクは起動前でも終了後でも
    `planted-config` とする。
- 2026-12-07、新しい対象（ab-v2-sandbox）で終了後の検査が `credential-pattern` になり、
  2 回目の起動前の検査も同じ理由で止まった。固定 CLI 2.1.332 が起動時に組織の
  ポリシー制限とリモート管理設定を取りに行き、その控えを設定ディレクトリの直下に書く。
  `policy-limits.json.signature.json` の `jws`（ヘッダーの `typ` が
  `cc-signed-cache+jws`、`x5c` 付きの ES256 の署名）が JWT の規則に当たっていた。
  署名を外しても、新しく現れた控えが監視対象で `planted-config` になる。
  - `policy-limits.json`、`.signature.json`、`.signature-iat.json`、`.stamp.json` を、
    設定ルートの通常ファイルに限り CLI のファイルとして監視から外した。本番で許してよい
    理由: CLI は起動ごとにポリシー制限を取り直し、届いた判定で控えを置き換える。印
    （`.stamp.json`）が控えと合わなければ冷えた起動として扱い、控えの制限と拒否は残る。
    CLI は保存された控えを `x5c` の署名で確かめる仕組み（ゲート）を持つが、ゲートが
    オフのときは確かめない。この検査も署名を認証しない。ポリシー制限は組織の制限で、
    製品の封じ込め（送信先、サンドボックス、管理設定）はホストが別に守る。
  - `remote-settings.json` の `.signature.json`、`.signature-iat.json`、`.synced-at` を
    同じく外した。本番で許してよい理由: これらは控えの署名と取得時刻で、設定を持たない。
    CLI は起動ごとにリモート設定を取りに行く。`.synced-at` は控えの古さとして送る
    チェックサムを残すかどうかにだけ使われ、取得そのものは省かない。未来の時刻は古さ
    不明として扱われ、チェックサムは送られない。チェックサムは控えの本体のハッシュで、
    304（変更なし）はそれに対する応答と読める（CLI の文字列からの推定）。`{}` と新しい
    時刻を仕込んでも、サーバーに設定があれば本体が届くと見込む。
  - `remote-settings.json` そのものは管理設定で、製品の管理設定より強く効きうる。中身が
    ちょうど空のオブジェクト（`{}`、BOM なし）のときだけ外し、それ以外は監視を続ける。
    既知の制限: 中身のあるリモート管理設定を持つ組織では、毎回の起動で `planted-config`
    になり、秘密ファイル方式の Concierge は使えない。
  - 署名ファイルの検査は、設定ルートの通常ファイルで、1 チャンク（64 KiB）に収まり、
    CLI が書くとおりの詰めた形 `{"jws":"<JWS>","receivedAt":<整数>}` と文字単位で
    一致し、ヘッダーとペイロードが上の形のときだけ、JWS の 2 つの区切り `.` を改行に
    変えた表示で行う。それ以外のバイトはそのまま残るため、他の規則、復号したヘッダーと
    ペイロード、渡した値の照合はすべて効く。重複したキー、エスケープしたキー、空白、
    余分な項目、大文字小文字の違う名前、64 KiB を超えるファイルは元のまま検査され、
    JWT の規則で止まる。ヘッダーとペイロードの確認は形の選別で、認証ではない。
  - CLI の固定版を変えるときは、これらの名前、書かれる形、取り直しの振る舞い、
    `remote-settings.json` の扱いを確かめ直す。
- 2026-12-07、新しく作った専用ボリュームで、最初の起動前の検査が `unreadable-entry` で
  止まった。macOS が接続時にボリュームの直下へ root 所有で読めない `.fseventsd` を作り、
  検査がその中を読めなかった。ボリュームの直下にある `.fseventsd`、`.Spotlight-V100`、
  `.Trashes` のうち、root 所有のディレクトリ（リンクでない）だけを中を読まずに飛ばす。
  本番で許してよい理由: 対象は uid 0 のディレクトリで、ボリュームの直下、つまり
  マウントするディレクトリの外にだけある。ゲストはマウントしたディレクトリの下しか
  見えず、書き込みはホストのユーザーとして残るため、これらに届くことも作ることも
  できない。中身（変更されたパスの fsevents ログや、ゴミ箱に移したもの）は保存時の
  暗号化のまま残り、設計上検査しない。`.Trashes` は root 所有だが `.Trashes/<uid>` は
  ユーザーのもので、ホストでゴミ箱に移したものはそこに入る。同じ名前でもユーザー所有の
  もの、ファイル、リンク、深い場所のもの、大文字小文字の違う名前は今までどおり検査する。
- 2026-12-07、新しい専用ボリュームで起動した Concierge の CLI が、初回の案内で
  `platform.claude.com` に接続しようとして終了コード 1 で止まった。secret-file の egress は
  `api.anthropic.com` だけなので、この接続は通らない。ホストは、起動前の検査が通ったあと、
  ゲストを起動する前に、専用ディレクトリの `.claude.json` に `hasCompletedOnboarding: true`
  だけを書く。これはゲストから見える設定にホストが書き込む新しい経路である。
  本番で許してよい理由: 書くのは 1 つの項目だけで、ほかの項目はそのまま残す。
  `.claude.json` はもともとゲストが書ける CLI のファイルで、監視の対象ではない。
  リンク、通常のファイルでないもの、1 MiB を超えるもの、JSON のオブジェクトでないものには
  書かない。書いた内容は終了後の検査を受ける。書き込みに失敗したら起動しない。
  `.config.json` が残っていて `.claude.json` が空のときは、CLI がそちらを読むので
  案内で止まる。そのときは運用者がファイルを取り除く。

**未解決（合格を書かない）。**

- ファイルツール、MCP の nonce、research はモデルが必要で、ダミー値では確かめられない。
  実際の認証情報で自己テストを実行して確かめる。
- F の直接の端末と Workplace の経路は同じ検査済みの出力を受ける。自己テストは共通の出力を
  検査し、各経路の表示側は既存のテストで確かめる。
- Monitor ツール自体（30 分での張り直し、WebSocket 形式、許可外のコマンド）は未確認。
- Worker の管理設定も一時領域に Edit と Write の拒否を持つ。固定 CLI 2.1.332 で Worker の
  Bash が一時領域に書けるかを、Worker の自己テストで確かめ直す。

#### 追補: Monitor で失敗の知らせを届ける

- Status: accepted（2026-12-05。PR 2 に重ねる実装）
- Date: 2026-12-05

[ADR 0004](../local-orchestrator/adr-0004-concierge-actions.md) の 8 は、
Task の失敗を `[agent-bootstrap host task-failure signal <id>]` の貼り付けで
Concierge に知らせる。貼り付けは人の入力中、出力中、下書きがある間は待つため、
実運用では 1 件届いて 5 件が止まった。秘密ファイル方式の Concierge は Bash を持ち、
固定 CLI 2.1.332 の Monitor を使える。Monitor は Bash と同じ権限検査と
bubblewrap サンドボックスでコマンドを動かし、出力の各行を CLI が安全な時点で
モデルに渡す。端末には触れない。秘密ファイル方式で、起動時に Concierge actions の
`recovery` が有効なセッションでは、Monitor を主な経路にし、貼り付けを予備に残す。

**`/lo-events`。** ホストはセッションのスナップショット用ディレクトリの隣に
`events` を作り（0755）、`/lo-events` に読み取り専用の virtiofs で付ける。
書くのはホストだけで、中身は次の 2 つに限る。

- `token`: セッションごとの 32 文字（`a` から `p`）。起動時に一度書く。
- `latest`: 配達待ちの知らせ 1 行。先頭から `task-failure <signalId>` と Task ref
  （`G<n>-<n>`）を並べ、200 バイトに収まる分まで ref を載せる。監査には最大
  20 件の Task ID を残す。

どちらも一時ファイルに書いてから rename で置き換え、追記はしない。ホストが生成した
ID と ref だけを書き、秘密、Task の題名や失敗のコード、モデルや人の文章は書かない。
ホストと監視コマンドの両方で 200 バイトの上限と形を検査する。
配達または中止を確認したら、ホストは `latest` を空ファイルで置き換える。
マウントは Microsandbox の引数と封じ込めの指紋に含めるため、Concierge の合格記録は
取り直しになる。

**監視コマンド。** ランチャーは root のうちに `/usr/local/libexec/lo-watch` を
root 所有、0555 で置く。引数と環境変数を読まない。起動時に `date +%s` で
10 桁の時刻を取り、`token` を検査して `lo-watch ready <token>-<start>` を出す。
直後に `latest` に正しい行があれば出し、以後は 2 秒ごとに読み、前の読み取りから
変わった正しい行を出す。張り直したときも配達待ちの知らせを受け取れる。

**権限。** 管理設定の許可に `Monitor(/usr/local/libexec/lo-watch)` を足し、
`--tools` に Monitor を加える。Bash は PR 2 ですでにサンドボックス内で許している。
`lo-watch` 専用の Bash 許可は設けない。サンドボックスの書き込み拒否に
`/lo-events` を加える。読み取りは許す。
`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` により権限モードは `default` のままである。

**待ち受けの確認と張り直し。** ホストはゲストのプロセスを直接見られないため、
モデルの申告と配達の記録を組み合わせる。

1. Concierge は対話の最初の番と、Monitor が終わるか失敗したときに、
   `lo-watch` を `timeout_ms 1800000`、`persistent false` で起動する。
   Monitor は最長 30 分で終わるので張り直しが要る。
2. 最初の行を受けたら `get_inbox` を呼び、監視中は毎回 `monitor` に
   `<token>-<start>` をそのまま渡す。ホストは token の一致を確かめ、
   起動時刻の 25 分後とホストの現在時刻の 25 分後のうち早い方を期限にする。
   起動時刻がホストより 60 秒を超えて先なら `monitor-clock-skew`、期限を過ぎて
   いれば `monitor-expired` を返す。有効な申告ごとに `concierge.monitor`
   （`armed`）を書いて待ち受けを張り直す。監査を書けなければ待ち受け中にしない。
3. 待ち受け中なら、ホストは失敗の知らせを `latest` に書く。人の入力、出力、
   下書き、Concierge の実行中は妨げにならない。引き継ぎの時間帯と
   書き込み受付の停止後は送らない。
4. 3 分以内に届かなければ `aborted`（`monitor-undelivered`）と
   `concierge.monitor`（`disarmed`）を書き、待ち受けを解く。配達なしで
   3 回続けて配達待ちが切れたら、そのセッションでは `disabled`
   （`rearm-limit`）を一度記録し、以降の申告には `monitor-disabled` を返す。
   Monitor で配達できたら連続回数を 0 に戻す。

token はモデルが Bash で読める。申告は信頼せず、配達の記録で確かめる。

**知らせの照合。** Monitor の行でも端末の貼り付けでも、Concierge は受け取った
ID を `get_inbox` の `taskFailureSignal` に渡す。そのセッションで、その ID の
最新の記録が復旧の許可より後の `pending` または `submitted` であり、対象の
失敗の位置（`watermark`）が許可以降に全セッションで配達済みの最大値より後に
あるときだけ、`delivered` を記録して `taskFailures` を一度返す。ID を添えない
呼び出しでは知らせを返さず、配達も記録しない。中止済みの ID が遅れて届いても、
貼り付けの知らせはその別の ID で受け取れる。Concierge は戻り値の
`taskFailures.signalId` が受け取った ID と一致したときだけ後始末に進む。

**貼り付けへの切り替え。** 待ち受けていない、書き込みに失敗した、配達を確認できない
ときは、従来の貼り付け、表示の確認、人の入力中の抑止で同じ Task 群を知らせる。
確定の直前にも端末が 500 ミリ秒静かなことを確かめる。ほかの知らせですでに届いた
範囲の貼り付けは `signal-covered` で中止する。
秘密ファイル方式の Concierge は `default` モードで動く。起動時に Monitor を使う
条件を満たしたセッションでは、失敗の知らせの貼り付けを `default` モードでも許す。
経路の作成に失敗した場合は `disabled`（`setup-failed`）を記録し、
`/lo-events` のマウントと Monitor の案内を省いて貼り付けで知らせる。
寿命の引き継ぎの貼り付けは従来どおり `auto` モードだけで使う。

**監査。** `concierge.task-failure-signal` に `delivery`（`monitor` か `paste`）を
加える。`pending` を書いてから `latest` を置き換え、続けて `submitted` を書く。
置き換えか `submitted` の記録が失敗したら `monitor-write-failed` で中止し、
`write-failed` で待ち受けを解く。Monitor の `submitted` は次の知らせの起点を
進めない。起点は貼り付けの `submitted` か、`watermark` と `delivery` を持つ
`delivered` で進む。これにより、届かなかった Monitor の知らせの Task も
貼り付けで知らせ直す。export は `delivery` と `concierge.monitor` の既知の値だけを
出す。Workplace の状態は、Monitor の経路があるセッションで待ち受けの有無、
期限、直近の届け方を示す。

**止める、許す、記録する。**

| 対象                                                    | 分類   | 根拠                                                     |
| ------------------------------------------------------- | ------ | -------------------------------------------------------- |
| サンドボックス内で `lo-watch` を Monitor で動かす       | 許す   | Bash と同じ封じ込めで、読むのはホストの書いた ID だけ    |
| `get_inbox` で待ち受けを申告する                        | グレー | 申告は信頼せず、`armed` と配達の有無を記録して照合する   |
| Monitor の知らせで Concierge が後始末を始める           | グレー | ADR 0004 の範囲と記録のまま。届け方を `delivery` に残す  |
| `default` モードで失敗の知らせを貼り付ける（予備）      | グレー | 既存の貼り付けの検査を通し、理由と結果を記録する         |
| `/lo-events` への書き込み、別の監視コマンドへの差し替え | 止める | ホストの知らせの偽装で、読み取り専用と root 所有で止める |
| 監査を書けない待ち受けや知らせ                          | 止める | 作用の前に監査を書く                                     |

**PR 3 で確かめること。**

- Bash、Monitor、ファイルツールから `/lo-events` に書けない。
  rename、リンク、親ディレクトリの置き換えも含む。
- `lo-watch` とその親ディレクトリが root 所有で、agent ユーザーとサンドボックスから
  書き換えられない。
- Monitor の行が CLI の通知としてモデルに届き、30 分で終わったあとに張り直されること。
  `persistent` の扱いと、終了の通知が来ない場合の振る舞い。
- Monitor の WebSocket 形式がサンドボックスのネットワーク方針で拒否されること。
- 権限モード `default` で、許可した以外の Monitor コマンドが運用者への確認を
  求めないか、求めた場合の扱い。
- virtiofs で rename した `latest` が 2 秒の読み取りで見えること。
- Monitor の長時間実行が値の分離（S11-A）を変えないこと。
- 張り直しのたびに増えるモデルの利用量を記録から見積もる。

## Consequences

- Executors keep Bash with a credential in the VM. The credential sits
  behind:
  - the unprivileged user;
  - the subprocess scrub;
  - the PID namespace;
  - the sandbox's file and network rules;
  - the file-tool deny rules;
  - an inert git configuration.
- Runs of one role can execute in parallel. Each VM gets its own copy of
  the value and its own throwaway state.
- The containment is only as strong as the CLI's sandbox. Its
  documentation says it is not a complete isolation boundary.
- If any read primitive exists, the value can reach the model's
  transcript. From there it can leave in an encoded commit, which S7
  does not catch. Values must be revocable. Egress stays allowlisted and
  audited.
- Adding a variable, or changing the CLI version, needs a new self-test
  pass.
- The adapter installs pinned packages for secret runs.

## Not decided here

- Renewing a value. The operator replaces it in Keychain, and new runs
  use the new value.
- File-descriptor delivery. If a tool can read its credential from an
  inherited descriptor, the value would not sit in the tool's initial
  environment. A later decision can let the operator choose that.

## Evidence

### PoC 1, 2026-11-24

One Worker on the pinned CLI 2.1.330 in the Alpine base guest, with
Bash, and egress only to the model API host through the audited gateway.
It covers check 1 and part of check 9 in S10.

| Measure                               | Result                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------ |
| One-shot delivery                     | Served once, audited by variable name after the run                      |
| bubblewrap in the guest, as uid 1000  | Started                                                                  |
| Destinations contacted                | Model API host only                                                      |
| Bash user                             | uid 1000                                                                 |
| Variable visible to Bash              | No                                                                       |
| `/proc` entries visible to Bash       | 5                                                                        |
| `/run/secrets` from Bash              | Empty                                                                    |
| Managed settings readable from Bash   | No                                                                       |
| Value or 16-char prefix in any output | No (stdout, stderr, result, files, audit SQLite and JSONL, gateway logs) |
| Wall time, one Worker                 | About 24 s                                                               |
| Two Workers at once                   | Both passed, about 17 s each                                             |

The model refused to run a probe that dumped environments and secret
files, even when the prompt explained the test. The PoC therefore used a
self-test script that prints only yes/no answers and counts. Model
refusal is not counted as a control.

PoC 1 also reported no `environ` with the variable. That probe used
`grep -z`, which the guest's BusyBox does not support, so the result
carried no information. PoC 2 replaced it.

### PoC 2, 2026-11-24

The same setup with S3 to S7 applied, a root-side process observer, and
the file-tool probes. File-tool results come from the CLI's
`permission_denials`, not from the model's answer.

| S10 check               | Worker                                                                                                                                    | Reviewer              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| 1. Scrub                | Variable not in Bash env. 5 `/proc` entries, none with the variable                                                                       | n/a (no Bash)         |
| 2. Symlinks, file tools | Read, Grep and Glob through links to `/proc/self`, `/proc/1`, `/run/secrets` and `/proc`: all denied                                      | Same, all denied      |
| 3. Repository symlinks  | Absolute and escaping links fail before any VM is created                                                                                 | Same check            |
| 4. Helpers              | Only the CLI process (uid 1000) holds the variable. git ran as uid 1000 without it. Hostile hooks did not run. `.git/config` not writable | Only the CLI holds it |
| 5. Tool directories     | Bash: configuration and home unreadable. File tools: denied                                                                               | File tools: denied    |
| 6. Vsock                | Secret and orchestrator ports: no connection from Bash                                                                                    | n/a                   |
| 7. Core files           | `ulimit -c` 0 (soft and hard). A crash as uid 1000 left no core file                                                                      | Same                  |
| 8. Network              | Bash: no TCP to the model host or a public IP, no DNS                                                                                     | n/a                   |
| 9. Concurrency          | Two Workers at once: both passed every check, about 31 s and 38 s                                                                         | —                     |
| Delivery                | Audited before the first byte, then acknowledged                                                                                          | Same                  |
| Screening               | No match of the value or any 16-byte window in any sink                                                                                   | Same                  |

PoC 2 found two problems that shaped S3 and S5:

- The vsock relay closes the whole connection when the host half-closes.
  The first framing lost the guest's acknowledgement. S3 now uses a
  length-prefixed frame.
- The CLI writes state for sandboxed commands in its temporary
  directory. With that directory denied, every Bash command failed. S5
  now lets sandboxed commands write it.

Sample size: 3 Worker runs, 1 Reviewer run and 1 concurrent run with all
checks passing, after the fixes above.
