# ADR 0001: Task environments from the target's own declarations

- Status: proposed
- Date: 2026-11-27

## Context

A Task VM gets only the host-prepared Git tree (`prepareWorkspace` in
`src/git-integration.ts`) and the tools baked into its profile image. The
`bun` profile has Bun, Git and zstd. Nothing runs `bun install`,
`mise install` or `cargo fetch`, and Task VMs have no package network:

- Verification has no network at all.
- A Codex Executor reaches only `api.openai.com:443`.

A target such as wadachi already declares its toolchain and packages:

- `mise.toml` lists tools such as `npm:@informalsystems/quint`.
- `bun.lock` and the workspace `package.json` files list the packages.
- `node_modules/` is ignored by Git, so it never reaches a VM.

Today this works only while tests import nothing but Bun built-ins. These
break inside a VM:

- `dt check`, quint, and commitlint.
- A workspace import such as `@wadachi/core` (`workspace:*`).

A Task cannot update dependencies, because resolving needs a registry.

This ADR puts maintainability, observability and ease of change ahead of
code size. A user should keep their dependencies the usual way, by editing
the target's own files, and never edit agent-bootstrap to follow a
version.

## Decisions

### E1. Responsibility boundary

- **The user** is responsible for the safety of the packages and tools
  that the target declares: mise, Bun, Cargo and any later adapter. That
  includes install scripts and `build.rs`.
- **The product** is responsible for the blast radius. Code from a
  package must not reach host credentials, other targets, host paths
  outside its outputs, or the audit record. It stays inside the target's
  own work.

`environment build` shows this split once, on its first run for a target.
`docs/` states it as well.

One residual risk is accepted under the user's responsibility. Package
code that runs in an Executor VM, for example during tests, can send
requests through that VM's credentialed egress, such as the
`api.openai.com` substitution. The token itself stays outside the VM.

### E2. A Provisioner role builds environments

A new isolated role, `Provisioner`, runs adapter steps in its own VM.

- **No credentials.** No secret files, no header substitution, no
  Concierge volume.
- **Input.** A read-only copy of the Task's base tree. Workspaces and
  build scripts may need sources.
- **Output.** In its private working copy, the Provisioner can write
  the adapter outputs and the key files required for the operation. The
  host collects only those files.
- **Egress.** Each adapter declares default destinations. The user may
  add more in config (`environment.allow`), for example an internal
  registry or a Git host. Every connection is recorded through the
  existing egress gateway.

This is the one exception to "Task VMs have no package network". It is
limited to a role that holds nothing worth taking.

### E3. Adapters behind a port

An `EnvironmentAdapter` declares:

- the files that form its cache key, such as `mise.toml`, `mise.lock`,
  `bun.lock`, the workspace `package.json` files, `Cargo.lock` and
  `rust-toolchain.toml`;
- its default egress destinations;
- three operations:
  - `build` installs exactly what the lock says (`--frozen-lockfile`,
    `--locked`);
  - `resolve` rewrites the lock from the declarations;
  - `update` raises versions for all packages or for named ones;
- an optional `outdated` query;
- its outputs and the `PATH` entries it adds.

The first adapters are `mise` and `bun`, then `cargo`. Adding uv or apt
means adding one adapter. This mirrors the sandbox runtime port.

Install scripts run by default (E1). A missing lock is allowed, with a
warning. See E8.

### E4. Two layers

| Layer    | Contents                                     | Form                                                                                                                  |
| -------- | -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Tools    | mise tools, Rust toolchain                   | A derived image of the role's profile or a separate tools directory delivered from a tar, pinned in a per-target lock |
| Packages | `node_modules`, Cargo registry and git cache | A content-addressed archive, copied into the Task workspace (`node_modules`) or mounted read-only (`CARGO_HOME`)      |

Splitting the layers keeps rebuilds cheap, because tools change less
often than packages.

- **mise.** mise configuration and activation hooks stay disabled. The
  installed tool directories go on `PATH` directly.
- **Bun workspaces.** Workspace links are relative, so they survive the
  copy into the same layout.
- **Diffs.** Ignored paths stay out of workspace diffs, as they do
  today.

### E5. Cache key and reuse

`key = hash(profile image digest, adapter recipe version, contents of the
adapter's key files at the base commit)`

- **Reuse.** A Task reuses an environment with the same key.
- **Sources.** Source changes do not change the key.
- **Pruning.** `environment prune` removes old environments by count or
  age. It never removes one that a running Task holds.

### E6. When environments are built

| Trigger                          | Action                                                                                                                                                 |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `setup` or `environment build`   | Build explicitly. This needs `--allow-network`, as `setup` does today.                                                                                 |
| Before a Task starts             | Apply a declared update (E7), then compute the key and use or build its environment.                                                                   |
| The candidate changes a key file | Before Verification, use the candidate key. If the lock and declarations disagree, `resolve`, write the lock back (E7), and build the new environment. |

Verification always runs in the environment of the candidate it
verifies.

Automatic builds need `environment.autoBuild`. Otherwise, a missing
environment fails the Task with `env-missing`.

### E7. Updating dependencies

**Path A: on the host.** The user runs `bun update`, `mise upgrade` or
`cargo update` and commits. The next Task sees the new key. Nothing in
agent-bootstrap changes.

**Path B: a declared Task update.**

- A Bun Executor Task declares `environment.update` with adapter `bun`,
  all or named packages, and `allowMajor`. With `allowMajor: false`,
  Bun updates within the declared ranges. With `allowMajor: true`, Bun
  updates only the named packages to the latest versions.
- Before the first Executor attempt, the host runs `update` in a
  Provisioner VM. It writes the changed declarations and lock into the
  starting tree and builds the environment for that tree. The audit
  records the Provisioner as the author of the changed paths.
- The Executor runs tests and fixes code. Revisions keep the updated
  starting environment on the same base. A retry on a new base runs the update again.
- If the Executor changes a key file and the lock and declarations disagree,
  the host runs `resolve` before review, including for Tasks without a
  Verification suite. It writes back the lock and builds the environment
  for the corrected candidate.
- Task updates and automatic resolution need `environment.autoBuild`
  in private configuration. A declared update without it fails with
  `env-update-disabled` before any VM starts.
- **2026-12-05.** A declared update covers the adapter key files
  (`bun.lock` and every workspace `package.json`) for the Provisioner, even
  when the Task paths omit them. The journal records the changed key
  files outside the Task paths as `implicitPaths` on
  `environment.updated` or `environment.executor-base`. `implicitPaths`
  means covered for the Provisioner's update only: those writes are limited
  to the declared dependency version ranges. It grants the Executor
  nothing. The candidate still passes the usual scope checks, where these
  files are `environment-key` scope growth, and an Executor edit to the same
  paths is ordinary scope growth with no version-only limit. When the
  scope-growth check would deny a changed key file (scope growth off, a
  human-review path, a protected path or a human rule), the Task fails with
  `env-update-out-of-scope` before the Executor starts and lists the paths
  to add.

**Locks are derived files.**

- Integration never merges a lock as text.
- On `stale-base`, if every conflict is in an adapter lock file, the host
  applies the remaining Task changes to the new base and reruns the
  declared update. For Tasks without a declared update, it runs `resolve`.
  The resulting candidate follows the usual Verification, review and
  approval policy.
- A conflict in a declaration such as `package.json` takes the usual
  retry path. The usual path also applies when `environment.autoBuild`
  is off.

**2026-11-28.** Executors have no channel to host tools. The host
reads the declared update and runs it before starting the Executor,
so this path needs no new channel.

### E8. Observability

- **Journal.** `environment.started` and `environment.finished` record
  the key, the operation, duration, size, cache hit, the destinations
  reached, and a package diff computed from the locks.
- **Gateway stops.** When the egress gateway stops every flow of a run, the
  evidence records `gatewayStopped` (`rate-limited`, `network-row-limit`,
  `audit-failure` or `listener-error`) and the CLI prints it. The two budget
  stops count as `env-fetch-failed`. The Provisioner gateway has larger
  attempt and row budgets than a task VM, because package managers open
  many connections at once.
- **Failure codes.** `env-missing`, `env-fetch-failed`, `env-lock-mismatch`,
  `env-build-failed`, `env-update-disabled`, `env-update-out-of-scope` and
  `env-lock-missing` (a warning).
- **doctor.** It shows the environment state for each target (current,
  stale or missing), its key, and whether locks exist.
- **Task detail.** It shows the declared update, the environment key and
  the added, removed and changed package versions.
- **Workplace.** The 「いま」 pill reports active environment preparation and
  dependency resolution. Settings > Workplace shows environment status and
  build results.
- **Reviewer.** The Reviewer gets the code diff and the package-diff
  summary.
- **Guest output.** (Added later.) The Provisioner keeps the screened
  stdout and stderr of its guest commands in a private log under the
  project state directory, and `environment.finished` records the log ID,
  size, SHA-256 and the counts of masked spans and withheld streams. A
  failed Task links the log: Task detail shows its last 60 lines and path,
  `get_task_failure` returns its last 8 KiB as untrusted data, and a failed
  `environment build` prints the path and last lines. See
  [Guest command output](../trust-model.md#guest-command-output).

### E9. Requests through the Concierge

The Concierge keeps no write tools (#62) and no network. It gains two
read tools:

- `environment_status`: the current key, the packages, and whether locks
  exist.
- `environment_outdated`: this queues a Provisioner `outdated`
  execution. The Concierge reads the result with `get_execution` or
  `wait_execution`, the same way it does after `request_planner`.

The flow for a request such as 「quint と bun の依存を上げて」:

1. The Concierge checks what is outdated.
2. It drafts a Goal from a fixed template, 「依存の更新」. The template
   holds the targets, whether major versions are allowed, and how far
   code fixes may go. The approval view shows only the package table.
3. The human approves the Goal, as the target's policy requires.
4. The Concierge calls `request_planner`. The Planner drafts Tasks with
   category `deps` and the capability `environment.update`. It may split
   them by package, for example for major upgrades.
5. Task registration and integration follow the target's policy. For
   wadachi, the Reviewer answers both.

The Concierge does not use `draft_task` for this. Concierge proposals
always need an operator answer, which would make Task registration
human-only. There is one Goal per request, so each update has its own
`G<n>`. A standing maintenance Goal would never reach done.

### E10. Policy rules

- **New category.** `TASK_CATEGORIES` gains `deps`.
- **New rule condition.** A rule may match on a declared capability,
  `environment.update`.
- **Example.** Allow AI registration when the planned paths are only key
  files. Use a different rule when code paths are planned too.

## Consequences

- Targets can use mise tools, workspace packages and Rust without image
  changes in agent-bootstrap.
- Dependency upgrades become ordinary, audited Tasks.
- **New role.** A new role adds a database CHECK value, an audit role,
  and doctor and UI surfaces.
- **Provisioner network.** The Provisioner is the first product VM with
  package network. E2 keeps it credential-free, and every connection is
  recorded.
- **Disk.** Environments use disk. Pruning is the user's command, and
  doctor reports the size.

## Not decided here

- Automatically opening update Goals, as Renovate does. wadachi
  registers Goals by hand.
- Sharing environments across targets.
- An adapter for system packages (apt or apk).
- Remote caches.

## Implementation order

1. This ADR.
2. The port, the `bun` adapter, the packages layer, the journal events
   and doctor.
3. The `mise` adapter, the tools layer and the per-target lock.
4. `environment.update`, lock write-back, `resolve` on `stale-base`, and
   the Reviewer and Task-detail diff.
5. The Concierge tools, the 「依存の更新」 Goal template, the `deps`
   category and the capability rule condition.
6. The `cargo` adapter.

## Addendum: pinned artifacts

A target can name an archive and a guest destination in private
`environment.artifacts`. Each declaration supplies a name, HTTPS source URL,
archive SHA-256, unpack format, and optional inner regular-file SHA-256 pins
via the `verify` list. A private `redirectHosts` list can authorize the HTTPS
asset hosts a source redirects to. Each artifact has its own credential-free
Provisioner egress policy and inherits no extra package destinations.

The Provisioner verifies the downloaded bytes before they are interpreted
as a tar. The environment layer validates archive paths, link resolution,
entry count and decompressed size, then checks the selected files. The host
stores the canonical tar under its SHA-256 with an immutable per-key cache
manifest scoped to the target. Build identity also covers the profile,
adapter recipe, private artifact declaration and SHA-256 of the build argv,
including its script and flags. Tasks and Verification
deliver the archive from the cache with their existing network policies.

Destinations must start with literal `$HOME/`. The backend resolves it
against the Task or Verification user's guest home and installs only
at a new directory beneath that home. Secret-file Claude stages artifacts in
`/opt/agent-bootstrap-artifact-home`. Its Bash sandbox masks the private CLI
home, so a symlink within that home would also be hidden. A command that
looks for `$HOME/.quint` must set
`HOME=/opt/agent-bootstrap-artifact-home` for that invocation. Supplemental
layers live outside the repository workspace and do not enter its collected
diff.
