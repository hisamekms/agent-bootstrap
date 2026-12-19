# ADR 0001: Configuration layers and project approval

- Status: proposed
- Date: 2026-11-24

## Context

agent-bootstrap reads two configuration files today:

- **User config.** `${XDG_CONFIG_HOME:-~/.config}/agent-bootstrap/config.json`.
- **Target config.** `config.json` in the target's state directory,
  `.local/local-orchestrator/targets/<slug>/` inside the agent-bootstrap
  checkout. The default target uses `.local/local-orchestrator/` directly.

This layout has five problems:

- A project cannot share settings through its own repository, such as its
  verification command.
- The target directory mixes configuration with state: the audit
  database, `state.db` and observability data.
- The slug comes from the worktree's real path. Every worktree of one
  repository gets its own settings. Moving the repository silently
  orphans them.
- Target values override user values key by key. Nothing shows where an
  effective value came from.
- Most validation errors print `Invalid Claude configuration.` without
  the key, the reason or a fix.

Repository content is untrusted. Agents produce it. Settings that decide
what a VM can see or reach must never come from a file inside the
repository, whatever checks surround that file.

## Decisions

### C1. Trust follows the writer

| File                 | Location                                                             | Written by                    | Effective                 |
| -------------------- | -------------------------------------------------------------------- | ----------------------------- | ------------------------- |
| User config          | `${XDG_CONFIG_HOME:-~/.config}/agent-bootstrap/config.json`          | Operator                      | Yes                       |
| Project declaration  | `<repo>/.agent-bootstrap/project.json`, committed                    | The project. It is untrusted. | No. It is only a request. |
| Approved permissions | `…/agent-bootstrap/projects/<name>/approved.json`                    | CLI, on operator approval     | Yes                       |
| Local permissions    | `…/agent-bootstrap/projects/<name>/local.json`                       | Operator                      | Yes                       |
| Project state        | `${XDG_STATE_HOME:-~/.local/state}/agent-bootstrap/projects/<name>/` | Host                          | Not configuration         |

A declaration never takes effect by itself. The operator imports it into
approved permissions with the CLI. Changes that agents make to the
repository can therefore only cause a drift warning (C4).

#### VM job slots

Set `vmJobs` only in the user config. The settings apply across all targets
using the same user state directory. For example:

```json
{
  "version": 1,
  "vmJobs": { "slots": 2, "memoryMiB": 4096, "cpus": 4 }
}
```

`slots` accepts 1 through 8 and defaults to 1. Slot 0 keeps the existing
`vm-job.sqlite` path. Optional positive integer `memoryMiB` and `cpus` cap
the sum of the selected profile resources for jobs sharing the pool. A
shared job must declare every capped resource and fit within the budget by
itself. With no caps, the slot count alone limits admission. Doctor reports
the configured count and all slot states, including free and held retired
slots. A launcher exit frees its slot and budget. Doctor warns when slot 0
is held without a current launcher lease. Stop older launchers before
enabling multiple slots, because they only coordinate through slot 0.
An unsafe lock file stops admission with its path and the fix. The file
must be regular, owned by the user, and have mode 0600 and one link.

A VM job is exclusive unless its caller asks for a shared slot. An exclusive
job holds every slot, runs alone and is not checked against the budget.
Exclusive acquisition therefore creates `vm-job-1.sqlite` through
`vm-job-7.sqlite` and `vm-job-admission.sqlite` even with one configured
slot. Only the audited volume shell shares the pool today, weighted by its
Concierge profile. Host checks and Concierge boot use a FIFO exclusive
turn, which blocks later shared starts while held jobs finish. ActorRunner
and Conductor also reserve an exclusive turn when their schedulers poll
for a slot. Standalone commands
(sandbox shell, environment builds, the secret test and profile builds)
also stay exclusive. Host-check recovery can reserve the pool despite a durable
host-check block, which otherwise prevents admission across all targets
until cleared.

The budget covers jobs holding leases. Concierge releases its boot lease
when the terminal is ready, and research uses its existing pool. Those VMs
can remain live outside this budget. The D11 rule still requires releasing
the lease before waiting once Executor question and resume support lands.

For per-VM ownership and the parts of the host that still run exclusively,
see [Sandbox profiles](../sandbox-profiles.md#vm-job-admission). A shared
start waits up to 1.5 seconds for another launcher's admission probe.
Multiple slots are experimental until the concurrent real-VM check passes.

### C2. Projects are registered by name

`agent-bootstrap project add <path> [--name <name>]` registers a project.

- **Name.** It defaults to the repository directory name, normalised to
  `^[a-z][a-z0-9-]{0,47}$`. An existing name is an error.
- **Identity.** It is the real path of `git rev-parse --git-common-dir`.
  All worktrees of a repository share it. `projects/<name>/project.json`
  records the identity and a randomly generated project ID.
- **Lookup.** `--target <path>` resolves the common directory and finds the
  project that records it. A target that is not registered is an error
  with `next: agent-bootstrap project add <path>`. The CLI never registers
  a project implicitly.
- **Moving.** If the recorded directory no longer exists, `doctor` reports
  the project as missing. `project move <name> <path>` updates the
  identity after checking that the new path is a Git repository. The
  project ID and its Concierge volume name stay the same.
- **Other commands.** `project list`, `project show <name>` and
  `project remove <name>` exist. Removal keeps the state directory, and
  the operator deletes it by hand.
- **Remote URLs** are not used. A repository may have none, and two
  clones of one remote can serve different purposes.

The agent-bootstrap checkout is registered like any other project.

### C3. Project declaration

The declaration is read from Git objects, never from the working tree,
with plumbing commands only:

1. Find the exact `refs/heads/main` with `git for-each-ref`. Require a
   direct commit reference and use its object ID.
2. Check with `git ls-tree` that `.agent-bootstrap` is a tree and that
   `project.json` is a blob with mode `100644`. A symlink or a submodule
   is rejected.
3. Check the blob size with `git cat-file -s` and reject a blob over
   64 KiB.
4. Read the blob with `git cat-file blob <oid>`, without textconv.
5. Parse it as JSON, with a depth of at most 8 and at most 64 entries in
   each list. Validate it fully against the schema before anything is
   shown or used.

Version 1 allows only these keys:

- `verification`: `profile`, `argv`, and optional integer `timeoutMs`
  from 1 to 3,600,000, with a default of 900,000 milliseconds.
- `commits`: the target's commit convention. Use `convention: "conventional"`,
  `types` and `maxSubjectLength`, with optional `scopes` and
  `subjectLanguage`. The approved declaration shares repository policy
  and grants no host capabilities. A private `local.json` can replace the
  entire object. The user config cannot set it.
- `language`: optional `output` of `"ja"` (Japanese) or `"en"` (English).
- `profiles`: sandbox profiles. They must stay within each role's
  allowlist in `src/sandbox-profiles.ts`. A declaration cannot widen that
  allowlist.
- `egress`: added destinations for Concierge, Planner, Researcher,
  Executor and Reviewer. `shell`, Verification and Coordinator cannot
  appear (C8).

The declaration cannot contain volume definitions, mounts, secret sources
(`secrets`), actor secret grants (`secretEnv`), `microsandbox`, `actors`,
`codex`, `hostChecks`, `review.humanPaths`, `review.autoMerge`, or
`authNotices`.

### C4. Approval and drift

`agent-bootstrap project approve <name>` does the following:

1. Reads and validates the declaration at local `main` (C3) and checks
   the proposed effective configuration against operator grants.
2. Shows the changed configuration keys and egress destination counts.
   Configuration values stay out of the preview. Egress added for an
   actor that has a mount is highlighted. The operator can inspect the
   declaration at the displayed local commit before confirming.
3. Reads the confirmation from `/dev/tty`. The operator types the
   project name. The command fails when stdin or stdout is not a
   terminal. There is no `--yes`.
4. Rechecks the operator grants and writes `approved.json`. It contains
   the validated value parsed from the blob that was read, together with
   the commit and blob object IDs. The command never reads the
   declaration again after confirmation.

The drift check compares the blob object ID at local `main` with the
approved blob object ID.

Approval is all or nothing. To allow part of a request, edit the
declaration, or leave it unapproved and add the needed entries to
`local.json`.

On each `doctor` and each launch, the CLI compares the declaration at
local `main` with the approved digest. When they differ, it prints a
warning. Approved permissions stay in effect unchanged, in both
directions: added requests are not granted, and removed requests stay
granted until approval. The warning lists added and removed entries,
without values that could be private:

```
Warning: .agent-bootstrap/project.json at main (a1b2c3d) differs from the approved copy (from 9f8e7d6).
Added requests: egress.Executor (1 destination). Not granted until approved.
Removed requests: egress.Reviewer (1 destination). Still granted until approved.
next: Review the change, then run agent-bootstrap project approve dagq-lite.
```

Re-approval replaces only `approved.json`. It never touches `local.json`.

### C5. Local permissions

`local.json` takes every key the user config takes except `microsandbox`, `repositories`,
volume definitions, and secret source definitions. `local.json` can refer to
volumes and secret sources defined in the user config. `agent-bootstrap
config edit [--project <name>]` opens the right file in `$EDITOR`.

`authNotices` は対象の private `local.json` 専用です。各項目は省略できます。

- `authNotices.codexAfterDays` は正の整数です。Codex の認可を保存してから
  指定の日数が経つと知らせます。
- `authNotices.secretEnv` は、既存の `secretEnv` の変数名から有効期限への
  対応です。期限は実在する日付を `YYYY-MM-DD` で書きます。たとえば
  `secretEnv` に `SERVICE_API_KEY` を登録済みなら、
  `"secretEnv": { "SERVICE_API_KEY": "2027-12-19" }` を `authNotices` に書きます。
  `ANTHROPIC_API_KEY` はアダプターが予約しているため `secretEnv` に登録できず、
  この通知の対象外です。期限を指定した変数が `secretEnv` にない場合、
  `agent-bootstrap doctor` にその変数名と通知が出ない理由が表示されます。

表示と更新手順は [認証の更新を知らせる](../local-orchestrator/running.md#認証の更新を知らせる)
を参照してください。

`hostChecks` is an ordered list allowed only in private `local.json`.
The user layer and project declaration both reject it. Doctor reports
declaration prerequisites. The approval gate and execution are pending.
[Host checks ADR](../host-checks/adr-0001-host-checks.md)

`review.humanPaths` accepts up to 64 repository-relative patterns for
changes that require a direct human decision in Workplace. It is allowed
only in the target's private `local.json`. A matching v1 Goal PR requires a
Workplace merge confirmation. A matching v2 Task requires human review.
[Require human review for sensitive paths](../local-orchestrator/running.md#require-human-review-for-sensitive-paths)

`review.autoMerge` is allowed only in the target's private `local.json`.
Its Workflow v2 mode defaults to `human-only`. Set mode to `ai-tier` to
allow rule approval for eligible Task PRs whose Goal has auto-merge on.
`maxChangedFiles` accepts integers from 1 to 1000, `maxChangedLines`
accepts integers from 1 to 100000, and omitted limits are unlimited.
`sampleRate` accepts numbers from 0 to 1 and defaults to 0. The host
requires verified strict remote base enforcement for automatic merges.
[Configure v2 review tiers and auto-merge](../local-orchestrator/running.md#configure-v2-review-tiers-and-auto-merge)

`concierge.actions` lists the groups of operator actions the Concierge may
take (`recovery`, `planning`, `answers`). It is allowed only in the target's
private `local.json`. The user layer applies to every project and the project
declaration comes from the repository, so both reject it.
[ADR 0004](../local-orchestrator/adr-0004-concierge-actions.md)

`pacing` is allowed only in the target's private `local.json`. For Workflow v2,
`goalConcurrency` is the limit applied to each Goal (1–8, default 1).
`maxWaitMs` bounds a Task's pacing wait (0–86,400,000 ms, default 3,600,000).
[Set Task pacing](../local-orchestrator/running.md#set-task-pacing-in-workflow-v2)

`diagnostics.guestOutput` chooses how much Provisioner guest command
output the host keeps for debugging: `full` (default), `tail` or `off`.
It is allowed only in the target's private `local.json`.
[Guest command output](../trust-model.md#guest-command-output)

The user config and private `local.json` can set `actors.Executor` to
`codex` or `claude`. It defaults to `claude`. The other local actors use
Claude. The same two files accept `codex` with a `model` ID that passes
the Codex adapter's validation and `auth` set to `siwc`. Grant data lives
on the host under the user's state directory and in Keychain. See
[Run the Executor on Codex](../local-orchestrator/running.md#run-the-executor-on-codex).

The user config accepts `"microsandbox": { "home": "/absolute/path" }`.
This trusted directory holds images, volumes and VM state for the whole
machine. The CLI uses a nonempty `MSB_HOME` first, then the configured home,
then `$HOME/.msb`. Create the chosen directory before use and keep its
real path at most 40 bytes. Doctor reports the selected source.

Set `"repositories": { "root": "/absolute/path" }` in the user config
with `agent-bootstrap config edit`. The directory must exist. The default
is the user's home directory. Target resolution and project add and move
accept the root itself and Git worktrees below its real path. They reject
targets whose resolved paths are outside the root, including symlinks
that point outside it.
Workplace shows the repository path relative to this directory, with
`.` for a repository at the root.

**Upgrade note.** Projects and the default checkout outside your home
directory now require `repositories.root`. Set it in your user
configuration to a directory that contains those worktrees.

The user config defines Keychain sources by name.

```json
{
  "version": 1,
  "secrets": {
    "tool": { "keychainService": "agent-bootstrap.tool" }
  }
}
```

The operator grants a source to actors in the user config or in a project's
`local.json`.

```json
{
  "version": 1,
  "claude": { "auth": "external" },
  "secretEnv": {
    "TOOL_TOKEN": { "secret": "tool", "actors": ["Executor"] }
  }
}
```

The variable name must be a safe credential variable. The adapter reserves
`ANTHROPIC_API_KEY` for header substitution. Planner, Executor and Reviewer
can each receive one variable per run on the Claude adapter with the base
Alpine profile. Each grant requires effective `claude.auth` of `external`.
Keep the secret value in Keychain.

### C6. Merging

- **Lists** of grants, such as egress destinations and mounts, are the
  union of the user config, approved permissions and local permissions.
- **Single values** follow this order: local, then approved, then user.
  Version 1 has these single values: `claude.auth`, `claude.model` and
  `verification`. For `actors.Executor` and the whole `codex` object,
  local takes precedence over user and both keys are forbidden in
  project declarations and approved permissions.
- **Commit convention** uses the whole object from `local.json` when
  present, otherwise the whole object from the approved declaration.
- **Named entries**, such as mounts and `secretEnv` grants, are never
  merged. The same name in two layers is an error.
- **Negation.** No layer can remove a grant from a lower layer in
  version 1.

`doctor --target <path>` prints effective configuration keys and their
layer sources.

### C7. Validation and messages

Every file has `"version": 1`, and an unknown key is an error. A
relative `XDG_CONFIG_HOME` or `XDG_STATE_HOME` is ignored, as the XDG
specification requires. Every ancestor of a configuration or state
directory is checked the way private directories are checked today. Every
file and directory must be owned by the current user, and it must not be
a link. Files have mode `0600` and directories `0700`. The project
declaration is exempt from these file checks, because it is read from a
Git object.

Each error names three things: the key path, the reason in one
sentence, and a `next:` action. Configuration errors use key paths and fixed
vocabulary, such as actor names. The Microsandbox home check can show the
directory to create in its `mkdir -p` action.

```
Invalid local configuration: egress.Verification is not allowed.
Verification runs tests against unreviewed changes and always stays offline.
next: Remove "Verification" from "egress" in ~/.config/agent-bootstrap/projects/dagq-lite/local.json, then run agent-bootstrap doctor.
```

`doctor --json` reports each such error as a check with `status`
`wrong`, a `detail`, a `fix` and `needsHuman: true`.
Errors for `actors` and `codex` include `code: "config-invalid"` and the
offending `key`. Doctor reports the chosen harnesses and whether a Sign in
with ChatGPT grant is present. The probe does not request the Keychain
password or contact the provider.

Configuration is read once, at launch. Approval and edits take effect
at the next launch.

### C8. Invariants in code

Some rules hold whatever any layer says:

- Verification never receives added egress.
- The mount rules in the volumes ADR also apply.
- An actor with a secret grant cannot receive a mount or added egress.

These protect agent-bootstrap's own guarantees, such as offline
verification. They do not encode any one deployment's choices.

### C9. Migration

The change replaces the current layout immediately. There is no
compatibility period. `agent-bootstrap migrate` runs once. It does the
following:

1. Registers each existing target directory as a project, including the
   default target. The project is named after its repository.
2. Moves state into the XDG state directory.
3. Moves each target `config.json` into `local.json`.
4. Lists the legacy Concierge volume names for operator review and cleanup.
   New Concierge volume names incorporate the project name and its stored
   random ID.

Migration refuses to run while a lease or a run is active. It writes new
files atomically and removes old locations last, so it can be rerun
after a crash.

Old locations then produce an error with `next: agent-bootstrap migrate`.

## Consequences

- A project can share its needs, and the operator still decides what
  takes effect. Agents cannot escalate through repository files.
- Settings are found by project name rather than by path hash, and every
  worktree uses the same ones.
- Update the README, getting-started, the agent guide, CLI help and the
  trust model.
