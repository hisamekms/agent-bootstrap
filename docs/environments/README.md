# Task environments

Use a registered Git target and the pinned Bun profile prepared by
`agent-bootstrap setup`. The environment comes from the target's local
`main` commit. Commit dependency changes to local `main` before building
again.

```sh
agent-bootstrap environment build --target /path/to/project --allow-network
agent-bootstrap environment status --target /path/to/project --json
agent-bootstrap doctor --target /path/to/project
```

You are responsible for the packages and tools your target declares, including
install scripts. Agent-bootstrap isolates the Provisioner from host credentials,
other targets, host paths and the audit record. The first build prints this
responsibility notice for the target.

The Provisioner uses the npm registry on HTTPS. If your dependencies require
another destination, use `agent-bootstrap config edit` for all targets or
`agent-bootstrap config edit --project <name>` for one target. Add an
`environment` section to your private configuration, for example
`"environment": { "allow": ["registry.example.org:443"] }`. The two lists are
combined. Project declarations and approved permissions cannot grant Provisioner
egress. The gateway records connections in the target's private audit.

A committed `bun.lock` makes the build use Bun's frozen install. Without it,
the Provisioner resolves dependencies and reports `env-lock-missing`. The
generated lock stays out of the target checkout. The key covers the pinned
Bun image, the adapter recipe, `bun.lock`, the root `package.json`, and
workspace manifests matched by paths or globs such as `packages/*`.

Status shows the key, committed lock presence, and bytes. A current environment
matches the key. A stale environment has a cached build for a previous key, and
its size is the size of the most recent entry. A missing environment has no
cached build and shows zero bytes. Doctor reports a missing environment as
an optional check. Without a target flag, doctor also lists environments for
other registered projects.

Settings > Workplace shows the same status with a shortened key. For a stale
or missing environment, select 「環境を作る」 and review the destinations the
Provisioner VM can reach. Workplace and the CLI share the first-build
responsibility notice for each target. If local `main` or the permitted
destinations change before the build starts, review the updated confirmation.
The 「いま」 pill's label includes 「環境を準備中」 during the build.
Settings > Workplace shows the result, including any failure code or gateway
stop reason. Workplace, CLI builds, and automatic Task builds share one
build slot per target. A Task waits up to five minutes
for the slot, then fails with `env-build-failed` if it is still occupied.
The local runner works on one job at a time, so other Tasks, approvals and
Planner runs wait behind a Task that is waiting for or running a build.

Cached archives contain the declared `node_modules` paths. Output links can
resolve within those paths or directly to a declared workspace package
directory. Archives are limited to 256 MiB.

## Use environments in Tasks

Set `"environment": { "enabled": true }` using
`agent-bootstrap config edit --project <name>` for one target or
`agent-bootstrap config edit` for all targets. A target's private
`local.json` can override the user setting with `"enabled": false`. The
default is off. Enabling delivery uses the local cache and never reaches the
network. After committing dependency changes to local `main`, run
`agent-bootstrap environment build --target <dir> --allow-network`. Tasks
that use the stored environment show a cache hit (「キャッシュ」) in Task
detail.

Use the target's Bun toolchain profile for Executor and Verification Bun
work. It follows a Bun-family `verification.profile` and defaults to `bun`.
The Executor uses the Task base's environment on every attempt unless the
Task declares a dependency update. Revisions start from the previous
candidate's tree.
Verification uses the pinned candidate's environment, even when the
candidate changes key files. When declarations and the lock disagree, the host can resolve dependencies
and write back the lock before Verification. Verification requests a revision
if resolution fails or generated dependency directories collide with the
candidate tree.

Set `environment.autoBuild` to `true` in private configuration to authorize
the credential-free Provisioner to use package network for cache misses and lock resolution
before Executor or Verification starts. This setting defaults to off and
has an effect only when delivery is enabled. The gateway uses the adapter's
defaults and your private `environment.allow`, and records connections in
audit. Without automatic builds, a missing key fails the Task with
`env-missing` before the corresponding VM starts. A candidate that changes
dependency declarations and needs a new environment requires automatic
builds, since `environment build` uses the committed local `main`.
The Executor retains its model egress policy and Verification stays offline.
The Task VM unpacks the packages into `/workspace` and adds their
`.bin` directories to `PATH`. Writes under the output roots declared by
the base or by the collected workspace are excluded from candidate
changes. Task detail shows each environment key and cache hit.

A Bun Executor Task can declare an update in its content:

```json
{
  "environment": {
    "update": {
      "adapter": "bun",
      "packages": ["@scope/package"],
      "allowMajor": false
    }
  }
}
```

Include the affected manifests and `bun.lock` in the Task's allowed
paths. Use `"all"` for updates within existing ranges. Set `allowMajor`
to `true` only with named packages to update them to their latest
versions. With `environment.autoBuild` enabled, the Provisioner applies
the update before the first Executor attempt. Task detail shows the
declared update and the package diff.

```sh
agent-bootstrap environment prune --target /path/to/project --keep 3
agent-bootstrap environment prune --target /path/to/project --max-age-days 30
```

When a build fails, the CLI prints the path of the Provisioner's guest
output log and its last lines, and Task detail in Workplace shows the last
60 lines with the path. The host screens the output for credentials before
writing it and keeps logs for 30 days in the private project state
directory. Set `"diagnostics": { "guestOutput": "tail" }` or `"off"` in the
target's private `local.json` to keep less. See
[Guest command output](../trust-model.md#guest-command-output).

Prune defaults to keeping the three newest entries per adapter. With both flags it removes
entries beyond either limit. Held entries are retained. Cache entries and build
events live in the per-target directory under
`${XDG_STATE_HOME:-~/.local/state}/agent-bootstrap/environments/`.

## Mise tools and pinned archives

Add `environment.mise` or `environment.artifacts` to the target's private
configuration with `agent-bootstrap config edit --project <name>`. A
project-local setting replaces the corresponding user-wide list. The target
repository cannot grant either setting.

The mise adapter currently supports Java. It reads the root `mise.toml` from
the pinned commit and accepts a single version string for each privately
selected tool. It reports skipped declarations, including `microsandbox` in
wadachi. The private `environment.mise.javaVendors` allowlist defaults to
`["temurin"]`, which requires a `temurin-` prefix on the selected release.
Use a full version such as `temurin-27.0.1.1+4`. A floating declaration such
as `latest` or `temurin-27` requires a committed `mise.lock` that resolves
it to a full version from an allowed vendor. If the lock supplies a
`platforms.linux-arm64.checksum`, the build compares it to the archive mise
downloaded before publishing the layer. With no lock, as in wadachi, the
first build trusts mise-java metadata over TLS. The cache manifest then
pins the resulting layer archive and exact Java version. The declarations,
lock, vendor allowlist, release pin, profile image digest, recipe version and
SHA-256 of the build argv, including its script and flags, enter the cache key.

Mise runs inside the Provisioner with `--no-config --no-env --no-hooks` and
explicit tool arguments. Its default HTTPS hosts for Java are
`mise-java.jdx.dev`, `github.com` and `release-assets.githubusercontent.com`.
The Java version is pinned, so the build sets `MISE_USE_VERSIONS_HOST=false`
and leaves `mise-versions.jdx.dev` denied by default.
The private `environment.allow` list can add hosts. The Provisioner receives
the pinned mise release and the selected tool arguments. Task VMs get the
installed Java directory under `/opt/agent-bootstrap-tools`. Java's `bin`
directory goes on `PATH` before `/usr/bin`. Local and system directories
precede workspace paths.

The build requires `mise where` to return an absolute path before passing it
to BusyBox `realpath` without `--`. It checks the resolved path against the
expected Java install directory.

The DNS gateway probes the other address family when the host resolver
reports `ENOTFOUND` for an allowlisted A or AAAA lookup. It returns
`NOERROR` with zero answers if the probe finds addresses, reports
`ENODATA`, or reaches the same per-lookup deadline. An empty probe result
or any other resolver error yields `NXDOMAIN`. The probe's addresses
never appear in the reply to the original query.

### Stage mise

The Bun profile is Alpine on Linux arm64. Stage the upstream **mise v2026.10.24
Linux arm64 musl tar.gz** release at the following path, relative to the
agent-bootstrap checkout that runs the build.

```text
.local/mise/2026.10.24/mise-v2026.10.24-linux-arm64-musl.tar.gz
```

Download the archive and the upstream checksum list over HTTPS. Compare
the upstream entry with the built-in pin before staging the verified archive
from the agent-bootstrap checkout.

```sh
(
  set -eu
  release=https://github.com/jdx/mise/releases/download/v2026.10.24
  archive=mise-v2026.10.24-linux-arm64-musl.tar.gz
  pin=c1391f191cce6019ead500b6b22eb50f73bb0ba48f64619cc66bb27ff42840d0
  stage="$PWD/.local/mise/2026.10.24"
  downloads=$(mktemp -d)
  trap 'rm -rf -- "$downloads"' EXIT
  cd "$downloads"
  curl --fail --location --proto '=https' --proto-redir '=https' --remote-name "$release/$archive"
  curl --fail --location --proto '=https' --proto-redir '=https' --remote-name "$release/SHASUMS256.txt"
  test "$(awk -v file="$archive" '$2 == file || $2 == "*" file {print $1}' SHASUMS256.txt)" = "$pin"
  printf '%s  %s\n' "$pin" "$archive" | shasum -a 256 -c -
  mkdir -p "$stage"
  install -m 0600 "$archive" "$stage/$archive"
)
```

The host checks the staged file against the built-in pin before starting the
mise Provisioner. The guest checks the pin again before extracting
`mise/bin/mise`. If private configuration includes
`environment.mise.releaseSha256`, it must equal the built-in pin. A current
cache entry can be used without the staged release.

### Configure wadachi

Set the following private configuration.

```json
{
  "version": 1,
  "environment": {
    "enabled": true,
    "mise": {
      "tools": ["java"]
    },
    "artifacts": [
      {
        "name": "apalache",
        "url": "https://github.com/apalache-mc/apalache/releases/download/v0.62.4/apalache.tgz",
        "sha256": "8ac8488422c30d552735bae11b92a2d014d8e02e8608702acc08f9a2d8a9abb2",
        "unpack": "tgz",
        "dest": "$HOME/.quint/apalache-dist-0.62.4",
        "verify": [
          {
            "path": "apalache/lib/apalache.jar",
            "sha256": "e5223915507b65cc5f1638bd037ede60f8a4fc1644aff46355779f9b05df9262"
          }
        ],
        "redirectHosts": ["release-assets.githubusercontent.com"]
      }
    ]
  }
}
```

Each artifact gets its own credential-free Provisioner and HTTPS egress to
its URL host on port 443. A release service that redirects to another host
needs an explicit private `redirectHosts` entry, as GitHub does above. The
artifact gateway does not inherit `environment.allow`. The build verifies
the downloaded bytes before reading the gzip tar, validates its paths and
links, then verifies the pinned inner regular files. The resulting tar is
named by its SHA-256 and recorded in its cache manifest. The input and output
are each capped at 512 MiB for supplemental layers, with a 1 GiB combined
delivery cap.

Each destination starts with literal `$HOME/` and is relative to `/root` or
`/home/verify` in the guest. Claude Executors receive artifacts in their
dedicated launcher HOME. Secret-file Claude masks its private CLI home
from commands, so it stages the same layout at
`/opt/agent-bootstrap-artifact-home`. The shell's default `$HOME/.quint`
lookup misses these artifacts. Set HOME for the consuming command, for example
`HOME=/opt/agent-bootstrap-artifact-home bun run bmc:quint:run`.
Task delivery rejects overlapping destinations,
symlinked destination ancestors and existing destination directories.
For Quint, keep `QUINT_HOME` unset or set it to `$HOME/.quint`.

The per-target cache manifests lock the archive SHA-256 and, for mise, the
resolved Java version. Status and doctor show each layer independently.
`environment prune --keep <count>` retains that many recent entries per
adapter, including per named artifact. Pruning a layer removes its cache
manifest with the archive.

In wadachi, make `bmc:quint` call `bun run bmc:quint:run` directly so Java
comes from `PATH`. Developers who use mise locally can activate Java in
their shell or wrap the command externally with `mise exec java --`.

With the private configuration, staged release, and pinned Bun profile ready,
run the live spike from the agent-bootstrap checkout. It builds the layers
through the Provisioner and runs the Quint check in an offline Verification VM.
For Verification, the spike initializes a private bare Git repository and
fetches the pinned commit locally from the target checkout.

```sh
bun spike/environments/wadachi.ts /path/to/wadachi --allow-network
```

The 2026-11-29 live run on wadachi built a 594 MB layer with Java
`temurin-27.0.1.1+4` and Apalache `0.62.4`. It ran `java` and the Apalache
server in a Bun VM. The `bmc:quint` check then ended with `Connection dropped`
in the VM. JVM memory pressure under the 2 GiB profile is the likely cause and
remains a target tuning issue.
