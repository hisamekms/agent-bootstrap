# Trust boundaries

## Design principle: stop, allow, record

1. **Stop what is truly dangerous.** Limit hard stops to actions that are
   irreversible or break a trust boundary:
   - leaking secrets or credentials;
   - crossing a VM boundary (touching the host, unapproved network access,
     private networks or cloud metadata);
   - irreversible external effects (protected-branch integration,
     publication, remote deletion);
   - an agent widening its own authority (loosening approval policy from a
     lower layer, or acting for a human-only gate);
   - a privileged side effect without durable audit.
2. **Allow everything else.** Do not ask a human; record it.
3. **Allow the gray zone and record it.** Record the reason and a category,
   and collect these records in Workplace as rule candidates. A human then
   turns a candidate into a rule: stop, allow, or ask.

Fail closed when the audit write fails. Allowing an action relies on its
record. Review existing human gates that fall outside the hard stops one at
a time, each through an ADR or a pull request.

**Temporary exception: Concierge actions.** The operator can delegate some
human-only Task actions to the Concierge by setting `concierge.actions` in
the target's private `local.json`
([ADR 0004](local-orchestrator/adr-0004-concierge-actions.md)). The human
widens the authority, never an agent: the user layer, the approved project
declaration and the Concierge cannot set it, and the Concierge VM does not
mount the configuration directory. With `recovery` on, the Concierge can
retry a failed Task within its limit, withdraw a failed Task while other
Tasks in its Goal remain, and confirm its own replacement draft unless it
keeps a looser policy. The host also wakes
the Concierge after a Task failure, so a loop without a human (failure,
signal, recovery) can run. Each action is recorded with its reason before
the side effect and listed in Workplace, and the operator can stop all of
them at once. Retry notes, retries beyond the limit, withdrawals that end a
Goal, Tasks whose failure Workplace asks the operator to investigate,
replacements touching human-review or caution paths, host checks,
secrets, credential-leak stops, settings, publication and merging stay with
the operator.

The human authorizes integration through the trusted host. The host owns
authoritative task and invocation state, workspaces, approvals, audit events,
and artifact storage. These stores must live outside writable sandbox storage.
The host derives role and invocation identity from the authenticated sandbox
session, validates inputs and artifact grants, and applies capability checks
before calling any privileged implementation.

| Role        | Repository access                                                                                                                                                  | Other capabilities                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| Coordinator | None                                                                                                                                                               | Delegate, inspect task and invocation status, ask a human, submit integration requests |
| Planner     | Read-only tracked files at pinned main without Git history, or README and file index. Both use the same credential screen and audit withheld files by path digest. | Writable scratch and plan evidence                                                     |
| Worker      | One writable isolated workspace                                                                                                                                    | Local tests and a local commit or receipt                                              |
| Reviewer    | Read-only pinned diff, snapshot, or candidate checkout                                                                                                             | Writable scratch and structured review evidence                                        |

Each role runs in a separate sandbox. Direct Git integration belongs to
the host. Claude guest access depends on the configured authentication mode. Worker cannot push. The host binds explicit
human approval to the request and pinned candidate and base. Before integrating,
it rechecks the expected base, review evidence, and verification results.

**v2 Task PR merges.** The trusted host can merge an approved Task PR
on explicit operator authorization, on the operator's Goal auto-merge setting
after human approval, or under a tier rule the operator enabled in private
`local.json`. Concierge lacks the capability to merge or change the Goal
switch. The operator socket represents the operator, so the trusted host
keeps it outside the guest and relies on the existing operator-channel
authentication and isolation. Before sending, the host checks the PR head
and base, the approval's Check and review-rule versions, applicable Goal
revision, and the destination's outstanding merge intents. The precheck and
intent commit in one transaction. Automatic merges also require verified
strict GitHub base enforcement. Explicit human authorizations on the
current tuple record the enforcement status and can proceed with unknown
or absent enforcement. The
host reconciles outstanding merge intents after restart before sending again.
Changes to `.github/**` (including workflows, CODEOWNERS, Dependabot and
actions), `CODEOWNERS` at the repository root or under `docs/`, and
`.gitmodules`, `.gitattributes`, `AGENTS.md`, `AGENTS.override.md`,
`CLAUDE.md`, `GEMINI.md`, `.claude/**`, and `.codex/**` at any depth
always require human review. The host checks both paths of a rename.

A clean rebase can carry a rule approval when Check passes again, the patch
identity and Check and review-rule versions match, the Goal setting revision
is unchanged and on, the candidate still qualifies for the AI tier, and no
newer human decision exists. The host records the carry-over and binds a
fresh rule approval to the new base and head. A human approves the patch
bound to the reviewed base and head. After a clean rebase with the identical
patch, the host reruns Check and AI review. It binds the approval and any
explicit human merge authorization to the new base and head only if both
pass, the Check and review-rule versions match, the tier adds no reason for
human review apart from the Goal switch or project mode, and no newer decision
supersedes the approval. The carried
approval records its source. A carried merge authorization uses the
`carried-human` trigger and requires verified strict GitHub base enforcement.
With absent or unverified enforcement, the host waits for authorization
on the current tuple and reports `remote-enforcement-unverified`.

In tree mode, the task Reviewer and integration approval Reviewer receive
the full candidate checkout at `/workspace` with Git history and, when
available, the base tree at `/workspace-base` without Git history. Review
instructions require read-only use, and the host collects only the review
response. A Reviewer running on a different provider or harness from the
Executor can disclose the repository contents and history to that Reviewer's
provider as well.

**Host check.** A host check executes untrusted candidate code outside every
VM, with the host user's access to files, network, and Keychain. An undelegated operator approval pins the candidate and
check inputs. Private declarations can opt in to carrying that approval over
within the same Task attempt and base when every required check still has
matching inputs. Workflow v2 also checks the trusted stage history for a
clean rebase and compares the newly computed subject digest with the digest
bound to the operator's approval. With carry-over enabled, each clean rebase
can reuse the approval without asking the operator again when the subject
digest and review-rule version still match. The host records that comparison
before running with the carried approval. The operator Unix socket and the
dev-bridge count as the operator UI. Any process
running as the user can impersonate them, so an agent running on the host
can submit an approval that looks human. With an allowed remote origin, tailnet
devices holding the full bridge URL are part of the operator UI, and any
device that can reach it can hold its unauthenticated connection slots.
The target store records host-check start, finish, and any approval carry-over. [Host checks ADR](host-checks/adr-0001-host-checks.md)

**Task scope and retirement.** Any process running under the operator UID
can reach the operator Unix socket, including host-side agent sessions such
as Claude Code or Codex and code run by an approved host check. Devices
holding the full dev-bridge URL can reach the dev bridge. Workplace uses
this same operator channel for direct human answers on human-review paths
and for Task supersession and withdrawal. Processes with that
access can impersonate the operator. A human presence check such as Touch ID
is deferred.

**v2 Check grading inputs.** Verification-VM gates must declare a nonempty
`inputs` list covering their launcher scripts and test selection. CheckApproval
detects changes to declared paths. Undeclared callees, including scripts, tests,
and symlink targets, use the candidate's version, and changes to them go
undetected by CheckApproval. Declare the target paths of symlinks used to grade
the candidate.

| Threat                                         | Intended control and evidence                                                                                                                                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hostile repository instructions                | Disable harness instruction autoloading for every role. Treat file content as data. Capability checks and sandbox permissions still apply.                                                                    |
| Malicious tool output or fabricated references | Treat tool output as data. Validate schemas, scope references to the task and invocation, and verify host-computed artifact digests.                                                                          |
| Secret leakage                                 | Keep API keys in Keychain and out of guest inheritance, output, and audit records. Restrict persistent configuration mounts and gateway policy to the configured Claude actor groups.                         |
| Host or cross-workspace access                 | Restrict mounts, writable roots, and network. Test negative access using disposable canaries, including the Coordinator. A sandbox or host compromise remains a residual risk.                                |
| Unauthorized or stale integration              | Restrict effects to the host, independently authenticate human approval, and bind it to the exact reviewed candidate and expected Git base. Reject stale inputs.                                              |
| Audit loss or repeated effects after failure   | Durably record attempts, denials, authorizations, and outcomes. Require committed prerequisite events before effects. Reconcile incomplete operations and scope idempotency keys to the caller and operation. |

The audit design calls for append-only events and trace inspection. Events carry
actor, correlation, task, run and invocation identifiers where applicable, and
artifact references. Persist large artifacts separately under controlled
access and redact secrets before persistence. Process output by itself
provides partial observation.

The Concierge runs in an interactive VM with a read-only repository snapshot
and a named session volume. The snapshot holds only tracked files
materialized from Git objects, never the live checkout, so untracked and
ignored files, uncommitted edits and `.local` stay out. The host can add
newer base commits beside the old ones under the same mount and moves the
`current` symlink by an atomic rename. It writes the mount root only from
the host and validates each commit ID before using it as a path. With
publish enabled, the host fetches the base into its private repository
through the publish Git path, after recording an audit event, and never
updates the checkout. The mount can also show in-progress `.commits/.tmp-*`
trees and `.current-*` links; they hold only tracked content of base
commits. Mounted content is not credential-screened, as before; with
publish it can include remote commits the operator has not pulled. Tree
`.gitattributes` cannot alter the materialized files. It reaches the Host API through a dedicated
Unix socket exposed over vsock. The Host API binds actions to the session
and reserves approval for the operator.

The Concierge can carry untrusted text across sessions through `handoff`
and `pinned` memory and use it in drafts. Those drafts still go through
human approval. The host screens memory again before delivery and withholds
matching content. Text and tag searches exclude withheld entries, and search
truncation counts only clean entries. Startup and metadata-only searches can
include a recovery marker with a screened key and its version. If the key
fails screening, the host reports only an unnamed count. The host screens the
complete startup and search payloads and requires durable audit evidence before
delivering startup memory or Concierge read results. Memory audit events contain SHA-256 digests of
entries, which can confirm guesses about very short bodies. This risk is
accepted. [Concierge memory operations](local-orchestrator/running.md#concierge-の記憶と引き継ぎ)

In default API-key mode, Microsandbox substitutes the API key into
`x-api-key` at `api.anthropic.com:443`. The guest can read the placeholder.
Concierge can also reach `platform.claude.com:443` with plain HTTPS.
Authorization-header substitution is confined to operator-configured
gateway hosts outside Anthropic domains.

In external mode, the audited gateway relays plain HTTPS and the host
supplies no API key. Added egress is granted per actor through effective
configuration. Verification stays offline.

Encrypted volumes attach while leased. The host checks directory
identity and permissions at launch and audits mount names, modes and
guest paths. Readers can share a directory. A project-scoped writer or
the operator shell takes an exclusive lease. An unconfirmed VM removal
quarantines its leases. The only adapter that can currently receive
declared mounts is Claude. A mounted actor loses shell tools, and its
file tools are limited to working paths with every mount denied.
Verification receives no mounts. The v2 Investigator uses a fresh base-profile
VM with bounded, screened read-only evidence files. It has no project mounts,
WorkSession, or Researcher access. The trusted host applies the Planner's
read-only Claude tool policy and looks up added egress under
`egress.Investigator`. An explicit Investigator secret-file grant requires
external authentication and a current shared one-shot containment self-test
pass. The host audits delivery, screens the evidence and output, and limits
secret-file egress to the pinned provider destination.

The gateway relays TCP without terminating TLS and audits DNS and
connection decisions. Host-generated managed settings are mounted
read-only in the Claude VMs. They constrain hooks, MCP and permissions.
The VM and trusted host enforce isolation, network access, and approval.

The adapter checks each component of the socket and snapshot paths from the
root using `lstat`, and repeats the checks immediately before launching VM
creation. Ancestors must be real directories owned by the host uid or root
without group or other write bits. Root-owned sticky directories with mode
`1777`, such as `/private/tmp` (or a real `/tmp`), may be ancestors. On macOS,
use `/private/tmp` directly because `/tmp` is a symlink. The snapshot directory
itself must belong to the host uid and have mode `0700`. The remaining race
between the final check and backend use requires a same-uid attacker
(assuming trusted root). That attacker can already read the host user's data
and is outside this threat model.

The operator's terminal is a trust boundary. The guest controls the bytes
sent to the terminal, including through a prompt-injected Concierge. OSC 52
can write to the clipboard, OSC 8 can display deceptive links, and title
escapes can alter the window title. Terminal report queries can return
emulator or session information to the guest over terminal input. Disable
OSC 52 clipboard access in the terminal emulator before attaching.

## Harness instruction files

Claude Code and Codex run with repository and user instruction autoloading
disabled for every role. Claude Code sets `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`
and `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, and passes `--setting-sources ''`.
The host's managed settings also set `autoMemoryEnabled: false` and put the
built-in AGENTS.md plugin in `managed-only` mode. The Concierge also passes
`--disable-slash-commands`.

Codex sets `project_doc_max_bytes=0` and starts with an empty per-run
`CODEX_HOME`. Planner, Reviewer, and Coordinator also start with an empty
`HOME`. Worker keeps `HOME` for its tools, so only the skills catalog switch
keeps its `~/.agents/skills` out of the prompt. The launch disables the skills
catalog, bundled skills, hooks, plugins, and memories. Codex `exec` also passes
`--ignore-user-config --ignore-rules`. With an empty `CODEX_HOME` the project
is untrusted, so its `.codex/` configuration is not read. The prelude fails if
the image carries system Codex configuration under `/etc/codex`.

The switches are version-specific. Rerun `test/harness-instruction-canary.test.ts`
when either harness pin changes. Set `AGENT_BOOTSTRAP_CANARY_CLAUDE` or
`AGENT_BOOTSTRAP_CANARY_CODEX` to the respective host binary to enable its
loopback fixture test. The Claude test requires the pinned version. The Codex
test runs the host build, which can differ from the guest pin.

The Concierge keeps a persistent `HOME` and session history, so prior session
content can carry forward even with instruction loading and auto memory
disabled. The system prompt still carries Git status and branch names.

For Planner, Worker and both Reviewer runs, the trusted host explicitly
reads the root and role instruction blobs from the pinned Goal base or the
committed planning source. The guest reads the read-only host inputs and
passes layers 1–4 in Claude's appended system prompt or Codex's
`developer_instructions` override. Task fields and notes remain in the user
message. The Concierge gets startup layers, commit and digest in its
appended system prompt. On continuation, prior-process replacements are
void. `get_inbox` reports the current commit and digest. The read-only
`get_instruction_layers` supplies matching text for a new digest or to
recover it after compaction. If layer resolution fails, the inbox still
reports its items and a recovery hint.

Layer 1 contains product invariants and host-authored role rules. Layer 2
is human project policy, fenced by the host and subject to its invariants
and enforcement. Only the human operator channel can write it. Each
credential-screened edit appends a version to the target's `state.db`
atomically with a metadata audit. Workplace checks the assembled and
Codex argument sizes against the current base for every role, warns when
it cannot read the base, and blocks saves during a host-check job. Runs use
the latest version at assembly time. Workplace can edit judgement policy in `state.db`. Private
`local.json` remains terminal-only for host execution and grants.

The host quotes repository layers 3 and 4 as untrusted data with fresh nonce-bearing
fences. Agents follow those rules within the upper layers, and lower layers
can only add constraints. The host enforces settings independently.
Candidate and worktree edits have no effect on a pinned run. The root and
role files require human review by default. Audit evidence includes the base
and digests. The host screens all delivered layer text, using its built-in
credential scanner when no scanner is configured. It requires durable
instruction-layer audit evidence before actor launch or Concierge text
delivery.

## v2 Executor WorkSession

The host binds a bounded transcript to the Task's Executor using an
private snapshot keyed by the owner and bound to the delivery mode and
secret-file variable. It screens the transcript on
capture and restore and audits each decision before saving or launching.
Revision feedback is bound to the checked or reviewed candidate and
screened before persistence and delivery. For secret-file Executors, the
guest transcript lives in memory-backed storage. The host checks the current
delivery value on capture and restore. The WorkSession screen checks raw bytes and their 16-byte windows,
standard and URL-safe base64 at all three byte alignments (including after
removing whitespace and JSON `\n` and `\r` escapes), case-insensitive hex,
and percent-encoded bytes with or without form-style `+` for spaces.
It also checks the UTF-8 value, 16-byte windows, base64, and hex after up to
two passes of JSON unescaping. These in-memory comparisons are best effort
against adversarial encodings.
A match or an incomplete secret-file transcript screen holds the Task as
`credential-leak`. Other incomplete screens hold it as `scan-incomplete`.
Research receives a new endpoint each invocation, independent of the
transcript.
An Operator resume from either implement-stage hold authorizes discarding
the stored conversation before a fresh launch. An interim Git checkpoint
stays under the private repository's checkpoint refs. The bounded progress note resumes only
with the same Task and is delivered as untrusted data.

## Task Reviewer answer correction

When a Task Reviewer returns an invalid answer, the host records the reason
code, received byte count, and any readable `pass` or `revise` verdict in
the audit and journal. It may request one
correction for the same candidate by restoring the original conversation in
another Reviewer VM with read-only candidate access. The host validates and
screens the transcript using the existing WorkSession checks and holds it in
memory for the correction. Claude Code's `error_max_structured_output_retries`
is an invalid answer eligible for correction when there is no integer
`api_error_status`. A missing field or `null` indicates no API status.
This is the only subtype eligible for transcript capture after a
nonzero exit. With an API error status or another `is_error` result, the
review ends without launching a correction VM. When structured output retries
are exhausted, the first verdict is unreadable and a corrected `pass` is
accepted as `accepted-unknown-verdict`, whose count is monitored in
Workplace's Improvements view until a human acknowledges it. A correction to `pass` is
rejected if the first answer says `revise`, gives an unrecognized verdict
or expresses `revise` in an unexpected shape, or weakens a criterion finding.
In parsed JSON, the host checks `review` and `verdict` keys at every depth
after removing control and invisible formatting characters, trimming
whitespace, and ignoring case. Values other than `pass` prevent correction to `pass`. A
`revise` string anywhere in the JSON values also prevents correction to
`pass`, with case and surrounding whitespace ignored.
An unrecognized criterion outcome is treated as `unmet`. A malformed
criteria field or entry without an identifiable finding also blocks a
correction to `pass`. For clipped JSON the host can
recover `revise` as the first field. A correction to `pass` with no
readable original verdict is recorded as `accepted-unknown-verdict` and
counted in Workplace's Improvements view for human review.
These records contain only metadata about the answers. Workplace displays
the unseen count and up to 50 validated Task references. A human can
acknowledge through the last review event in the displayed snapshot using
Workplace's authenticated bridge or the Operator socket. The host audits the
acknowledgment time, event ID, and original event time. The acknowledgment
excludes that event and earlier ones in journal order. Concierge lacks this
operation. Secret-file runs use a
separate one-shot delivery in each VM, with the Reviewer's config and transcript
in tmpfs when a session is enabled. Reviewers with mounts, runs without time remaining, and runs without
a restorable transcript record that correction was unavailable. Codex requires
the WorkSession opt-in. The Investigator receives the answer metadata and
correction outcome. The existing operator review findings preserve the
original answer and notes if the correction execution fails and screen
answers for credentials before showing them.

Only the Worker runs an in-VM probe in the shared secret-file self-test.
The containment fingerprint includes the Reviewer start and resume scripts.
The shared self-test has yet to verify the Reviewer in a real VM. The Worker
probe depends on Bash and a writable worktree, so verifying start and resume
for the read-only Reviewer requires a separate observation path and one-shot
delivery for each invocation.

## Runtime observability

The SQLite database is the authoritative audit store. Its current audit
schema is v13. In required mode the trusted host records the sandbox binding
and create-channel digest before creation,
and records the interactive host channels in the create request's event detail. The
host gateway records TCP and DNS decisions before the corresponding outbound
connect or policy reply. Audit failure stops normal execution and triggers
emergency teardown. JSONL and OTLP files are analysis copies with no tamper
resistance against the host user or administrator. Treat the audit database
and its export as sensitive because they hold host paths and raw
guest-controlled DNS names.
Telemetry is best effort and leaves the audit unchanged.

If the host resolver returns `NOTFOUND` for an allowlisted name, the gateway
may make one additional host-originated lookup for the other address family
of the same name. The gateway writes one audit row for the client query and
records the final DNS response code in `response_code`.

The Microsandbox 0.7.16 netstack and `--proxy` are part of the trusted
computing base. Blocks enforced before the gateway have no per-attempt audit
record. Gateway records cover connections and DNS, with no inspection of
requests inside permitted connections. An allowed destination can receive
exfiltrated data. See the [v0.1 guarantees](observability/guarantees.md) for
scope, evidence and operational limits.

## Guest command output

The Provisioner keeps the stdout and stderr of each guest command it runs
(setup, the package command, and the archive, lock and declaration
captures) so that a failed environment build can be debugged. The output
comes from package managers and install scripts, so the host treats it as
untrusted and possibly sensitive:

- Before writing anything, the host screens each whole stream, then cuts
  it to size, so a credential whose context spans lines is seen whole. Only
  a stream larger than 8 MiB is cut before screening. The host replaces each
  match with ［伏せ字］ and checks the masked text again. If screening fails,
  finds more than 32 matches, or takes longer than 30 seconds for a stream
  (two minutes for the whole log), the host stops the scanner and keeps
  nothing from that stream, and notes that it withheld it.
- The host escapes terminal control characters, so viewing the file cannot
  drive a terminal. A carriage return counts as a line break. Each line from
  the VM starts with `| `, so guest text cannot pose as a host line such as a
  step header. Binary captures go to their files as before; the log keeps
  only their stderr, step name and exit code.
- Logs live in the private project state directory
  (`…/agent-bootstrap/projects/<name>/guest-output/`, directory 0700, files
  0600). They never enter the repository or a VM. A log keeps about 4 MiB;
  longer output keeps its head and tail with a marker. The host removes logs
  older than 30 days at Workplace startup and whenever a build finishes,
  including with the setting off. It prunes and reads only a real private
  directory and a private, unlinked regular file.
- The private setting `diagnostics.guestOutput` in `local.json` selects
  `full` (the default), `tail` (the last 64 KiB of each stream) or `off`.
- The environment audit records only the log ID, size, SHA-256, the number
  of masked spans and the number of withheld streams. Workplace shows the
  last 60 lines of a failed Task's log, screened again, and the file path.
- `get_task_failure` gives Concierge at most the last 200 lines and 8 KiB,
  screened again, without the path. The tail is fenced by two lines with a
  random boundary that changes on every call, and marked as untrusted data.
  The `host-api.call` audit event records the log ID, the log's SHA-256 and
  the SHA-256 and size of the tail handed over.

What the scanner covers: the built-in check (Anthropic keys, bearer
tokens and the Claude login-state fields), the private `leakPatterns`, and
for this log also GitHub and npm tokens, `_auth` and `_authToken` settings,
user and password in URLs, AWS access key IDs and Slack tokens. A PEM
private key spans lines and cannot be masked, so a stream that contains one
is withheld. Other private data printed by an install script, such as
tokens of other services or personal data, can stay in the log, so treat
the log files like the audit database.

## Baseline evidence

M0 exercises the TypeScript contracts using fake ports and fixtures. Actual
isolation, authorization, audit durability, restart behavior, and approval
provenance require tests against the later runtimes.

## Project configuration

The host reads private user, approved, and local project settings from
the XDG configuration directory. The project registry binds a name to a
Git common directory, shared by its worktrees. Project state lives under
the XDG state directory.

A declaration at local `main` is a request from untrusted repository
content. Approval reviews a bounded Git blob and records the pinned
commit and blob IDs with its validated contents in the private approved
file. A later commit can trigger a drift warning. The approved snapshot
continues to supply its grants until the operator approves again.
Verification stays offline. Declarations can only select profiles within
the host allowlists and can request egress only for eligible actors.
