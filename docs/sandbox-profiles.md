# Sandbox profiles

The `base`, `db`, `browser`, `concierge`, `bun`, and `bun-glibc` images are
configured.

Some tasks need a database or a browser in the VM, and most do not. A
**sandbox profile** names one VM environment: a digest-pinned image plus
resource limits. Profiles change what is inside a VM. They do not change the
runtime adapter, which still creates every VM, or the credential binding,
which stays per adapter. Each VM still lives for one invocation.

## Profiles

| Profile     | Image contents                             | Intended use                                 |
| ----------- | ------------------------------------------ | -------------------------------------------- |
| `base`      | Alpine 3.23 with the Verification account  | Default for existing trusted-host roles      |
| `db`        | `base` plus SQLite and PostgreSQL          | Database tests and migrations                |
| `browser`   | `db` plus headless Chromium and Playwright | End-to-end tests                             |
| `concierge` | `base` plus socat and Git                  | Concierge MCP stdio relay and local history  |
| `bun`       | Alpine 3.23 with Bun 1.4.5, Git and bash   | Bun/TypeScript development and verification  |
| `bun-glibc` | Debian 13 with Bun 1.4.5, Git and bash     | Bun workloads with native glibc dependencies |

Images are built ahead of time and pinned by digest, because a VM has no
package network. The Concierge runs with networking disabled. It uses socat
to relay MCP stdio over the host-provided vsock connection and Git to read
history from the read-only repository snapshot. The front PoC's vsock check
uses `concierge` when it is locked and falls back to `base` otherwise. The
check records the selected profile in its evidence.

Tree-mode Reviewers use the `base` profile with a staged candidate checkout
under `/workspace`. The checkout is read-only by instruction. The host collects
the review JSON and never collects changes to that checkout. The v2 Planner
uses the `base` profile to read a screened checkout of the pinned main commit
under `/workspace` without Git history. The host excludes root `.local` paths
case-insensitively. It withholds files that match the credential screen or
cannot be fully scanned and audits their path digests. If checkout
preparation falls back, the Planner reads the README and file index under
`/review/repo/`.

## Private resource overrides

Run `agent-bootstrap config edit` for user defaults or
`agent-bootstrap config edit --project <name>` for a registered project's
private `local.json`. Add `profileResources` to the configuration:

```json
{
  "version": 1,
  "profileResources": {
    "bun-glibc": { "memoryMiB": 4096, "cpus": 4 }
  }
}
```

Set either field for any profile listed above. Each field takes its value
from the project override, the user override, or the runtime default, in
that order. Runtime defaults come from the lock, with `base` inheriting the
Microsandbox defaults. Memory must be an integer from 256 to 8192 MiB and
at most half of the host's physical memory. CPUs must be an integer from 1
to 8 and at most the number of CPUs available to the host process.
Repository declarations and their approved copies reject `profileResources`.
Use `profiles` to select profiles by role.

The limits apply to product VMs, including Provisioner VMs. The operator
sandbox shell uses user settings by default. Pass `--target <path>` to
include the project's settings. Its JSON plan reports the configured
limits for the selected profile.

Image builds and image smoke tests use recipe limits. Image digests,
recipe digests, the profile lock, environment cache keys, and
`sandbox.create` audit fields stay the same.

## VM job admission

The user-wide pool defaults to one VM job. Shared admission uses the
selected profile's effective memory and CPU limits, including overrides.
A shared profile must declare every capped resource and fit within the
configured budget by itself. Image builds and smoke tests use the selected
recipe's limits. The exclusive lease covers the whole profile build,
including image tags and the profile lock update.

With `vmJobs.slots` greater than 1, Concierge boot, the audited Concierge
volume shell, and Conductor AI runs share the pool. Planner, Reviewer, and
Investigator use `base`. Executor uses its Task profile. Concierge boot
uses `concierge` and returns the lease when the VM is ready for terminal
attachment. The persistent Concierge VM and existing Researcher pool sit
outside the scheduled job budget. At one slot, Conductor AI and Concierge
boot still use exclusive admission.

Host checks, recovery leases, sandbox shells, secret tests, environment
builds, and profile builds take exclusive leases. Check keeps an exclusive
lease across Verification VMs and any provisioning they need. With multiple
slots, Executor checks the environment cache before acquiring its VM lease.
A cache miss or dependency update runs the Provisioner under an exclusive
lease and returns it before starting Executor under a shared lease. Executor
records the candidate and returns the shared lease before post-run resolution
can request an exclusive one. The host checks the Task revision, Goal state,
phase configuration, and journal after admission and writes authorization
before launch. Provisioning compares environment, profile, and Verification
settings. If the Goal note, project instructions, or output language changes
before Executor starts, it prepares a fresh turn with the updated prompt
without counting an interruption. A restart while waiting for post-run
provisioning reuses the saved candidate. If the interruption limit is reached
while waiting, the operator can resume resolution from the held candidate.
Recovery also holds the candidate if an authorized resolution has an unknown
outcome. The operator confirms that the old Provisioner has stopped, then
resumes resolution from that candidate. If the Provisioner or Verification
settings change before resolution can start, the host preserves the candidate
so the operator can review the settings and resume resolution. A mismatch
with pinned Verification settings keeps the candidate on hold until the
settings match again. Legacy ActorRunner work remains exclusive. An exclusive
job waits for all held slots, including retired slots, to drain before it runs.
The launcher reports whether a start is waiting on a host check, an
exclusive turn, an available slot, or a capped resource. A shared profile
with a missing or oversized resource reports the affected budget setting.

VM creates under one `MSB_HOME` atomically reserve a name and carry a
create-specific cleanup label. Use a directory owned by the launching user
with no group or other write permissions; VM jobs refuse anything else.
Mode 0700 is recommended. When other users can read or list the home,
doctor reports `msb-home-privacy` with a `chmod 700` fix but VM jobs still
run. agent-bootstrap does not verify the permissions Microsandbox sets on
files it writes inside the home. Private adapter, builder and
Provisioner staging is per create or build. A stopped create releases its
reservation once the backend listing confirms absence after exact-label
cleanup. Cleanup retains the reservation when the create could still be in
flight or when absence cannot be confirmed.

Researcher recovery checks owner records and uses the exact create label.
It can resolve an uncertain create after its owner has stopped and the
maximum backend Researcher lifetime has elapsed, provided the VM is absent
after cleanup. With no owner record it fences the name first, then can
remove an older launcher's VM by its legacy Researcher label. A standby
create that loses this race retries with a fresh name. The launcher sweeps
abandoned reservation staging directories after five minutes when it can
rule out an active writer.

If recovery lacks enough evidence, stop all launchers and confirm backend
work has stopped and the VMs in question are absent. Then remove the
corresponding `.agent-bootstrap-create-*` files under that `MSB_HOME`
manually. Older launchers may have left reservation directories under
those names.

An exclusive waiter keeps its priority while it refreshes its turn at least
once every 10 seconds. A busy scheduling poll refreshes a pending turn every
3 seconds when admission is available. One-shot callers such as sandbox
shell, secret test, environment or image build, and volume shell do not
queue. A continuously polling exclusive waiter goes first.

Gateway instances, ephemeral loopback ports, DNS pins, audit binding and
correlation IDs, child-process credential placeholders, and one-shot
secret-file sockets already have per-invocation or per-delivery ownership.
Named mounts retain their own directory leases, including the exclusive
writer lease for a volume shell. Debug mounts stay on the exclusive shell
path. The audit database uses independent SQLite connections with durable
writes before authorization. Target JSONL telemetry has one writer. A
dropped observer or telemetry event does not replace a required audit
record.

`vmJobs.slots > 1` is experimental. The real-VM acceptance check is pending.
After independent security review and merge, use a dedicated test target
and private `MSB_HOME` on the same host for the following check.

1. Stop older launchers. Configure `vmJobs.slots` to 2 in the test user's
   settings. If setting CPU and memory caps, declare both effective limits
   on the Executor and Concierge profiles and leave room for their sum.
2. Start Workplace with Concierge idle. Start a bounded Bun Executor Task
   with `environment.autoBuild` enabled and a cached environment. While its
   VM is running, submit a draft to wake Concierge. Confirm that the terminal
   becomes ready and receives the draft. In the backend inventory and host
   audit, confirm that both VMs were present concurrently under the same
   `MSB_HOME`, with distinct names, create labels, and invocation IDs.
3. Use explicitly authorized test destinations and separate test
   credentials for each role. With each VM, exercise an allowed request and
   a denial at the gateway. Check that each decision and create, execution,
   and teardown record joins to that VM's binding and invocation. Verify
   each invocation has its own gateway and credential placeholder or
   one-shot delivery channel. Confirm the authorized endpoint receives
   only the credential assigned to that invocation, without recording the
   value in audit or telemetry.
4. Stop Concierge and finish or cancel Executor so both teardown paths can
   run. Confirm both VMs and their create reservations are gone from the
   shared `MSB_HOME`. Compare teardown evidence with the original bindings
   and confirm the job leases are free.
5. With `environment.autoBuild` still enabled, repeat with a missing cache
   entry. Confirm that the Provisioner finishes under an exclusive lease
   before Executor takes a shared lease. Repeat with a Task whose candidate
   needs a dependency build. Keep a second Executor in another test target
   active under the same `MSB_HOME` when the first Executor finishes.
   Confirm that the candidate is saved and the Provisioner starts only
   when the second Executor releases its lease. Repeat the cached case
   with `environment.autoBuild` disabled to confirm it also admits both
   VMs. Restore the test settings after teardown.

See [ADR 0006 D16](local-orchestrator/adr-0006-five-stage-workflow.md#d16-vm-の枠を複数にする).

## Contracts

### `src/sandbox-profiles.ts` (new)

```ts
export const PROFILE_NAMES = [
  "base",
  "db",
  "browser",
  "concierge",
  "bun",
  "bun-glibc",
] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];
export interface SandboxProfile {
  readonly image: string; // name@sha256:<64 hex>
  readonly memoryMiB?: number; // integer 256..8192; default: backend default
  readonly cpus?: number; // integer 1..8; default: backend default
}
export type ProfileRole =
  | "Coordinator"
  | "Planner"
  | "Worker"
  | "Reviewer"
  | "Verification"
  | "Concierge"
  | "Provisioner";
/** Which profiles each role may request. */
export const ROLE_PROFILES: Readonly<
  Record<ProfileRole, readonly ProfileName[]>
>;
//   Coordinator, Planner, Reviewer: ["base"]
//   Worker, Verification: ["base", "db", "browser", "bun", "bun-glibc"]
//   Provisioner: ["bun", "bun-glibc"]
//   Concierge: ["concierge"]
export class ProfileCatalog {
  constructor(profiles: Partial<Record<ProfileName, SandboxProfile>>); // must include base; validates; deep-copies and freezes
  has(name: string): name is ProfileName;
  get(name: ProfileName): SandboxProfile; // throws if unconfigured
  /** The 64-hex image digest of a configured profile, for audit. */
  imageDigest(name: ProfileName): string;
}
```

Invalid input throws `SandboxRuntimeError("invalid-input")`.

### `SandboxSpec.profile`

`SandboxSpec` gains `readonly profile?: ProfileName`. When it is absent, the
profile is `base`. It is not part of the provider binding, so routing is
unchanged.

### Microsandbox adapter

`MicrosandboxConfig` replaces `image` with `profiles: ProfileCatalog`.
`create` resolves `spec.profile ?? "base"`, refuses an unconfigured profile
with `invalid-input` before any backend call, and passes the profile's image,
plus `--memory <n>M` and `--cpus <n>` when they are set. The host passes
the image digest it recorded in the audit as `SandboxSpec.imageDigest`. The
adapter refuses the spec if its own catalog resolves a different image, so
the audit cannot name one image while another boots.

### Verification guest user

Verification runs suites as the guest account `verify` with UID and GID 1000
and home `/home/verify`. The account is built into `base`, `db`, `browser`
`bun`, and `bun-glibc`. This is the default and requires no Verification setting.

Microsandbox 0.7.16 supports `exec --user verify` for direct commands.
The configured Verification wrapper uses the same user via `su` so the
root wrapper can relay suite output from a pipe to a private log. Both
execution paths attach stdin to `/dev/null` and explicitly close inherited
file descriptors 3–63 before running the suite. The root-owned output
directory has mode 0700. The wrapper writes the verdict from the suite's
exit status and allows up to two seconds to drain diagnostics after the
suite exits. Guest setup uses `chown -hR` under `/workspace` after validating
the tree and unpacking any provisioned environment. The suite files in
`/review` remain on a read-only mount.

The runner sets Linux `no_new_privs` with `setpriv` on Debian and on Alpine
when the BusyBox applet is available. Alpine builds without the applet
still run as `verify` and lack this additional kernel restriction.

For a suite that needs guest root, set `"user": "root"` in the project's
`verification` object in private `local.json`, alongside `profile` and
`argv`. Only that layer accepts `verification.user`. This opt-in gives
the candidate the suite's root privileges, including access to the private
guest diagnostics. Remove `user` to return to the default.

After rebuilding and locking the profiles, run the offline permissions smoke
with the same Microsandbox home that holds the rebuilt images.

```sh
MSB_HOME=/absolute/msb-home bun run spike/images/verification-non-root-smoke.ts /absolute/msb-0.7.16/msb
```

### Trusted host

- `TrustedHost` takes the `ProfileCatalog` as a third constructor argument.
- It checks `ROLE_PROFILES[role]` and that the catalog has the profile
  _before_ `invocation.started`. A refused profile throws and writes nothing
  privileged, the same as other invalid plans.
- New entry point `runVerification(plan: ReviewerPlan & { sandbox: { profile? } }, id?)`.
  It runs read-only, as the Reviewer does today, under the new audit role
  `Verification`, and accepts no `provider`, `tools` or `hostTcpPort`.
  Verification never gets credentialed egress.
- On every `sandbox.create`, the `operation.requested` event records
  `profile` and `image` (the 64-hex digest).

### Audit schema v4

- Role CHECK adds `'Verification'`.
- New nullable columns:
  - `profile TEXT CHECK (profile IS NULL OR profile IN ('base','db','browser'))`
  - `image TEXT CHECK (image IS NULL OR (length(image) = 64 AND image NOT GLOB '*[^0-9a-f]*'))`
- `AuditInput` gains optional `profile` and `image`. Both are allowed only on
  an `operation.requested` event for `sandbox.create`, and only together.
- New databases use v10. Opening a v4 through v9 database for writing
  upgrades it to v10 and preserves its rows and sequence watermark.
  v7 added `bun` to the profile CHECK. v10 adds `bun-glibc`.
- Versions 1–3 still open and read, but writing `profile`, `image` or role
  `Verification` to them fails closed with `invalid-event` or
  `append-failed`. This is the same pattern v3 used for `provider.egress`.
  An old trace therefore never silently loses profile evidence. Events
  without these fields still append to old databases. But the trusted host
  records `profile` and `image` on every `sandbox.create`, so a v1–v3
  database can no longer run any invocation: it stops before a VM is created.
  Use a new audit database for new runs. Old ones remain readable.
- Reads return `profile` and `image` when they are present.

### Reviewed integration

- `Plan.verification` becomes
  `{ command: SandboxCommand; profile?: ProfileName; suite?: readonly SandboxFile[] }`.
  - The suite holds host-pinned test files: at most 32 files, 256 KiB each and
    512 KiB in total. These limits are checked when the integration flow is
    built.
  - Verification runs through `host.runVerification` with
    `readOnlyFiles` = `candidate.diff`, `candidate.source` and the suite under
    `suite/<path>`.
  - The Worker also receives the same suite read-only under
    `/review/suite/`, so it can run the tests while it develops.
  - The Worker is given the verification profile unless
    `workerSandbox.profile` says otherwise.
- The candidate is a single host-collected file and the suite is host-owned,
  so the Worker cannot weaken the tests that verification runs.
- The integration target digest also covers the profile name and the SHA-256
  of each suite file (path and bytes). Changing the verifier invalidates
  earlier approvals.
- Verification output may be exactly `{"review":"pass"|"revise"}`, or that
  object plus a `tests` summary
  `{"passed": int, "failed": int, "failures": string[]}`, in at most 4096
  bytes:
  - the counts are integers from 0 to 100000;
  - there are at most 20 failures;
  - each failure is at most 200 bytes, printable ASCII only.

  Any other shape is a concern, as is `pass` with failing tests. The
  journal's `verification.finished` event records the counts when they are
  present.

- **A Verification pass is self-reported.** Candidate code shares the
  suite's `verify` identity by default and can force exit status zero. A
  pass therefore provides no proof that the tests ran or passed. Direct
  commands also report their own verdict and counts. Reviewer and human
  approval gate integration. The remaining hardening is a host-pinned
  runner that reports through a channel the candidate cannot write.

### Claude Code Worker shell

`claudeCodeCommand` takes an optional `shell: true`, allowed only for the
Worker role. With it, the pinned tool set adds `Bash`. Without it, the tool
set is unchanged. Consequence: a shell in the VM can make arbitrary requests
to the bound provider host with the substituted credential. The Codex Worker
has the same property today. The value itself never enters the guest. This
needs a security review.

## Building profile images

Each profile is a set of **features**, and composition happens when the image
is built. A request still names one profile.

| Profile     | Base           | Features                                             |
| ----------- | -------------- | ---------------------------------------------------- |
| `db`        | Alpine 3.23    | `sqlite`, `postgres`, `git`                          |
| `browser`   | Debian 13 slim | `sqlite`, `postgres`, `chromium`, `git`              |
| `concierge` | Alpine 3.23    | `vsock-relay`, `zstd`, `git`                         |
| `bun`       | Alpine 3.23    | `bun`, `zstd`, `git`, `bash`                         |
| `bun-glibc` | Debian 13 slim | `bun`, `zstd`, `git`, `bash`, Verification utilities |

The `base` profile builds from the pinned upstream Alpine image and adds the
`verification-user` feature. The `db`, `browser`, `bun`, and `bun-glibc` recipes also
include this feature. The lock holds the built base profile under
`profiles.base` and keeps the upstream Alpine reference under `base` for
builds. Use `IMAGE_REBUILD_ALL=1` for a coordinated recipe change affecting
multiple locked profiles.

A feature recipe lists pinned packages (file name and SHA-256) and an
optional setup script. The `browser` profile has Debian variants of the
`sqlite` and `postgres` recipes, because Playwright does not support Alpine.
The `vsock-relay` feature pins socat and its OpenSSL and readline
dependencies. The `concierge` image smoke test runs `socat -V` and
`git --version` in a VM with networking disabled.

The `bun` profile gives Executors and Verification 2048 MiB and 2 CPUs
for commands such as `bun test`. Stage the official aarch64 musl ZIP at
`.local/bun/1.4.5/bun-linux-aarch64-musl.zip` and build
`bun` with `spike/images/build-profile.ts`. The host checks the ZIP hash.
The build VM checks the extracted binary hash before making it executable
and adding the `bunx` symlink. The smoke test checks Bun 1.4.5, Git and bash. The `bash` feature pins
Alpine's signed bash and readline packages, because target suites and guest
scripts often assume `/bin/bash`.

### `bun-glibc`

Use `bun-glibc` for native Linux aarch64 dependencies that require glibc,
such as the `libz3` bundled with Apalache. It uses Debian trixie with
2048 MiB and 2 CPUs. Choose it with `verification.profile` in the private
project configuration. With environment delivery enabled, Java from the
mise layer and Apalache from the artifacts layer are available to the suite.
The mise release is the static musl build in both Bun images. It selects the
Java build when it runs, so the Debian image receives a glibc JDK.

The Provisioner uses the consuming profile's image. Cache keys for Bun
dependencies, mise tools, and artifacts keep Alpine and Debian builds
separate. Each target has one Bun toolchain profile. The host reads
`verification.profile` first and uses `checks.profile` when that field is
absent. If both are set in the host configuration, they must name the same
profile. The host validates a project's Check declaration when it loads
the approved layer. An unset or non-Bun
profile selects the default toolchain, `bun`.
When a Goal omits `scope.profiles`, the list starts with the selected toolchain
profile, followed by `base`, `db`, and `browser`. v2 Planner Tasks use the
first profile in the Goal scope.
Executor and Verification use the selected profile for Bun-family work.
`environment build`, `environment status`, and doctor use that same profile.
The orchestrator rejects Goal scopes and Tasks that name the other Bun profile
with `toolchain-profile`.

Bun 1.4.5 for glibc comes from the official aarch64 ZIP, staged at
`.local/bun/1.4.5/bun-linux-aarch64.zip`. `BUN_GLIBC_ARCHIVE_SHA256` pins
the ZIP (it matches the release's `SHASUMS256.txt`) and
`BUN_GLIBC_BINARY_SHA256` pins `bun-linux-aarch64/bun`. Update both with
`BUN_VERSION`. The host checks the ZIP hash before staging it in
`/tmp/pkgs`. The Debian build installs `unzip` through apt and checks the
binary hash before installing Bun. The image smoke runs Bun as the `verify`
user with `setpriv`, checks bash and Git, and checks `ldd --version` for
glibc. The builder adds the lock entry after the smoke passes.

Evidence (2026-11-29): `spike/environments/wadachi.ts` ran wadachi's
`bun verify` and then `bmc:quint:run` (Apalache 0.62.4,
`JVM_ARGS=-Xmx768m`) in `bun-glibc` with no network, using the cached
environment. Both passed. On Alpine the same Apalache crashed with SIGSEGV
in `libz3`.

### Build steps (Alpine)

1. **Check the packages.** The host verifies each package file against its
   pinned SHA-256. Packages are fetched once from `dl-cdn.alpinelinux.org`
   into `.local/alpine/v3.23/main/aarch64/`. Fetching needs operator approval.
2. **Install in a build VM.** A build VM with no network starts from the
   pinned base image, with the package files copied in. It runs
   `apk add --no-network` without `--allow-untrusted`, so apk checks each
   package signature against the Alpine keys in the base image. Then it runs
   each feature's setup script.
3. **Export the root filesystem.** The build VM writes the root filesystem as
   a tar, excluding `/proc`, `/sys`, `/dev` and `/tmp` contents, and the host
   copies it out with `msb copy`.
4. **Normalize the layer.** The host rewrites the tar deterministically:
   entries sorted by path, mtime 0, and ownership and mode kept. Builds of the
   same inputs then tend to give the same digest. This is best effort. The db
   build normalizes the PostgreSQL account date to the day recorded in the
   checked-in image.
5. **Assemble the image.** The host builds an OCI image layout:
   - one squashed layer;
   - a config derived from the base config (env, cmd and working directory),
     with `created` fixed at the epoch;
   - the manifest.

   The image digest is the manifest digest.

6. **Load the image.** `msb load -t localhost/agent-bootstrap/<profile>@sha256:<digest>`,
   then `msb image inspect` must report that digest.
7. **Record the result.** `images/profiles.lock.json` records the reference,
   the memory and CPU limits, and the inputs (base reference, package
   digests, recipe digest). The lock file is what a `ProfileCatalog` is built
   from. Rebuilding is a deliberate lock update.

### Debian build (`browser` and `bun-glibc`)

A recipe has a base kind. `alpine` is the flow above. `debian-snapshot`
installs with apt from a fixed `snapshot.debian.org` timestamp
(`20261129T000000Z`). Features list apt package names and may also include
pinned host files. The recipe digest covers the base reference, the timestamp,
the three `InRelease` SHA-256 pins, the sorted apt names, any staged file
hashes, the setup scripts, and the limits.

1. **Build VM.** Started from the pinned
   `debian@sha256:65d15c0a…` with `--no-net`, `allow@dns`,
   `allow@snapshot.debian.org:tcp:80`, 2048 MiB and 2 CPUs. DNS queries are
   unscoped. TCP egress is limited to the snapshot host on port 80.
2. **Sources.** The script removes the stock `debian.sources`, writes a
   deb822 `snapshot.sources` (`debian` suites `trixie trixie-updates` and
   `debian-security` suite `trixie-security`, both at the timestamp) with
   `Signed-By` set to the Debian archive keyring in the base image, and sets
   `Acquire::Check-Valid-Until "false"`, since snapshot Release files have
   expired. Signatures are still checked: never `[trusted=yes]` or
   `--allow-unauthenticated`.
3. **Install.** After `apt-get update`, `sha256sum -c` verifies the three pinned
   `InRelease` files to prevent replay of older signed snapshots. A missing
   file, a hash mismatch, or extra release metadata in the apt lists directory
   stops the build. The script then runs `apt-get install` with
   `--no-install-recommends` for the feature packages plus `ca-certificates`.
   The browser setup scripts add the Debian `agent-bootstrap-postgres` helper
   (binaries in `/usr/lib/postgresql/17/bin`; the
   random cluster the package creates is dropped), and
   `agent-bootstrap-chromium` (`chromium --headless --no-sandbox
--disable-gpu`) with `/etc/profile.d/agent-bootstrap-browser.sh` setting
   `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` and `CHROMIUM_PATH=/usr/bin/chromium`.
   Callers pass `executablePath` to Playwright.
4. **Cleanup for determinism.** `apt-get clean`; apt lists, caches, logs and
   `*-old` files removed; empty `/etc/machine-id`, fixed hostname and hosts,
   empty `resolv.conf`; shadow last-change dates emptied (aging off; 0 would force a password change and break `su`); snakeoil TLS key removed.
   The snapshot sources stay, to document the origin (task VMs have no
   network).
5. **Package list.** `dpkg-query` writes `name=version` lines to
   `/etc/agent-bootstrap-packages.txt`. The builder copies it out and stores
   it, sorted, in the lock entry as `packages` (strictly validated; allowed
   only for Debian profiles).
6. **Export.** GNU tar with `--format=gnu --numeric-owner`; the host
   normalizer handles GNU long names. The builder's size cap is 4 GiB (the
   root filesystem is about 1 GiB) and `normalizeLayer` holds the whole
   archive in memory; acceptable for now.
7. **Smoke test** (no network). For `browser`, it checks SQLite and PostgreSQL
   as for `db`, headless Chromium dumping a `data:` page, and Git.
   For `bun-glibc`, it checks the tools and user described above.

### Image digest check at run time

Microsandbox does not verify a digest-form local tag. Loading an image with
`-t name@sha256:<anything>` succeeds, and that reference then boots it
(observed with 0.7.16 on 2026-11-22). So before every `msb create` the adapter
runs `msb image inspect --format json <reference>`, and refuses with
`invalid-input` unless the reported `digest` equals the digest in the
reference. This also covers registry images, where the reported digest is the
reference digest.

### PostgreSQL in the `db` image

The `postgres` setup installs `/usr/local/bin/agent-bootstrap-postgres`. It
does the following:

- creates a fresh data directory with `initdb` (trust authentication, local
  only);
- starts the server on `127.0.0.1:5432` and puts the socket in the temporary
  directory for unprivileged callers, or in `/run/postgresql` when started as root.
- waits until the server accepts connections;
- prints `postgresql://postgres@127.0.0.1:5432/postgres`.

Verification and Worker commands call it when they need a database. The data
is discarded with the VM.

## Evidence

On 2026-11-22, `bun verify` passed 114 tests. Two M5 fixture runs in real
VMs completed with outcome `done`: `all=codex` and
`Coordinator=claude,Worker=claude,Reviewer=codex`. The audit database was
v4, and every `sandbox.create` request recorded profile `base` with the
pinned Alpine image digest. Verification was recorded under its own role,
`Verification`, with no `provider.egress` grant.

On 2026-11-22 the `db` image was built from the pinned packages. Two
consecutive builds gave the same digest, `45116dcf…` (after the review fixes). Two causes
of differing digests were fixed first:

- the backend writes the build VM's name into `/etc/hosts` and
  `/etc/hostname`, and apk logs install times;
- busybox tar picks which member of a hardlink group (tzdata) is the file by
  traversal order. The normalized layer now makes the smallest path the
  file.

The builder also excludes the backend's runtime directories, `/.msb` and
`/run/microsandbox`, and writes an empty `/etc/resolv.conf`. That file had
held the backend's internal DNS addresses.

The run-time digest check was confirmed against the real backend. An image
loaded under a wrong `@sha256:ffff…` tag is still reported by
`msb image inspect` with its true digest, so the check compares real
digests.

`spike/images/db-verification-smoke.ts` then ran in real VMs:

- **Valid schema change:** the host-pinned suite applied the candidate to
  PostgreSQL 18.7 and SQLite 3.53.4 and round-tripped a row in both, with 4
  passed and 0 failed. The change was integrated.
- **Broken schema:** verification answered `revise` with 4 failed, and
  integration was denied.
- **Audit:** in both runs, Worker and Verification recorded profile `db` with
  the locked image digest, and the Reviewer recorded `base`.

On 2026-11-23 the `browser` image (Debian 13 slim, about 979 MiB) was built
twice with the same digest, `4ad2da06…`. Its packages came from the
snapshot.debian.org archive at a fixed timestamp, and the build VM could
reach only DNS and snapshot.debian.org. The lock records 292 packages. The
smoke test passed in a VM with no network: SQLite, PostgreSQL 17, headless
Chromium 156 and git. Three causes of differing digests or a broken image
were fixed first:

- **Shadow change dates.** Zeroing them meant "change the password now",
  so `su postgres` failed. They are emptied instead, which turns password
  aging off.
- **fontconfig caches.** They embed build-time data, so they are removed;
  fontconfig regenerates them on demand.
- **D-Bus machine ID.** It is random per install, so it is emptied.

On 2026-11-25 a locked rebuild no longer matched `4ad2da06…`. Two builds
that day agreed with each other, and so did a build with the 2026-11-23
build script, so the difference came from the build date. `useradd`
leaves a `/etc/shadow-` backup that still held the install day for two
accounts; only `/etc/shadow` was normalized. Both files are now
normalized, and the lock records `bb85b946…`. The same rebuild showed that
the smoke test had stopped working after builds moved to the audited
gateway: Chromium's startup lookups exceeded the gateway's attempt burst
and quarantined it. Smoke tests now run with no network, as task VMs do,
and record egress mode `none`.

Toolchains, language packages, the preparer VM and dependency changes are
planned in `docs/repository-environments.md`.

## Not in this step

- The `db` and `browser` image builds, the PostgreSQL start script, and glibc
  builds of the CLIs. They need network approval.
- Multi-file candidates. The integration flow still collects one file.
