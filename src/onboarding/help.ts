import { configureClaude, provisionKeychain } from "./prerequisites.ts";

export const exitCodes = {
  0: "Success",
  1: "Command failed or was refused",
  2: "Invalid command or arguments",
  3: "Required prerequisites are missing",
} as const;

const humanRepo =
  "The operator updates local main. In opted-in projects the trusted host publishes Task PRs.";
const humanGate =
  "The operator answers human-policy gates unless they explicitly delegate a terminal answer.";
const exampleTarget = "/path/to/project";
const target = `agent-bootstrap --target ${exampleTarget}`;
const launch = `agent-bootstrap concierge --target ${exampleTarget}`;

interface Topic {
  purpose: string;
  prerequisites: string;
  commands: string[];
  output: string;
  next: string;
  human: string;
}

export const helpTopics = {
  start: {
    purpose:
      "Install the linked command and check this machine and a project checkout.",
    prerequisites:
      "An agent-bootstrap checkout, macOS arm64, Bun 1.4.5, and a local SHA-1 Git target with local main.",
    commands: [
      "bun install --frozen-lockfile --ignore-scripts && bun link",
      "agent-bootstrap doctor --json",
      `agent-bootstrap doctor --target ${exampleTarget}`,
    ],
    output:
      "Doctor reports ok, missing, wrong, or skipped for each check and prints one next action. DuckDB, db and browser assets, and target verification are optional.",
    next: "Run agent-bootstrap help setup, then repeat doctor after setup.",
    human: humanRepo,
  },
  setup: {
    purpose:
      "Stage SHA-256-pinned guest artifacts and build the locked images. Prepare the dedicated encrypted Concierge volume for targets that grant Concierge a secret file. Pass --profiles to include db, browser, and bun-glibc.",
    prerequisites:
      "Before setup --target <path> starts preparing a dedicated Concierge volume, update that target's Workplace to a version including PR #333. Once preparation starts, even if it fails, the target cannot run a version predating #333. Use doctor to prepare Bun, mise, Microsandbox 0.7.16, checkout dependencies, and a Microsandbox home. The home must be owned by the current user, have no group or other write permissions, and have an absolute real path of at most 40 bytes. The default is $HOME/.msb. Override it with microsandbox.home in the user config or with MSB_HOME, which takes precedence.",
    commands: [
      'mkdir -m 700 -p "$HOME/.msb"',
      "mise --no-config --no-env --no-hooks install microsandbox@0.7.16",
      "agent-bootstrap setup --json",
      "agent-bootstrap setup --target <path>",
      "agent-bootstrap setup --allow-network",
      "agent-bootstrap setup --allow-network --profiles",
      ...configureClaude,
      provisionKeychain,
    ],
    output:
      "With --target, setup prepares a dedicated Concierge volume on macOS only if the target's effective configuration grants Concierge a secret file via secretEnv. It adds a user volume definition and a private read-write mount for Concierge alone, creates the AES-256 APFS image, and stores its passphrase in Keychain. A noninteractive run without --yes prints the plan. With --allow-network, setup downloads missing pinned inputs and builds missing images sequentially. Additional secret-file packages are included when the effective configuration grants a secret. Build VMs use an audited gateway limited to recipe destinations. The browser build uses a pinned Debian base and signed, hash-pinned snapshot metadata. Setup lists the build audit database and allowlist for each profile. A digest mismatch stops setup before the image is published under its locked reference.",
    next: "API-key mode is the default. Enter the API key at the Keychain prompt, then run agent-bootstrap doctor.",
    human:
      "Authorize Concierge volume preparation and, when requested, network access and VM builds. Agents may pass --yes only with explicit authorization. Provision the Claude API key from the operator terminal if needed.",
  },
  environment: {
    purpose: "Build, inspect or prune a registered target's Bun environment.",
    prerequisites:
      "Register the target and prepare the pinned Bun profile with setup.",
    commands: [
      `agent-bootstrap environment build --target ${exampleTarget} --allow-network`,
      `agent-bootstrap environment status --target ${exampleTarget} --json`,
      `agent-bootstrap environment prune --target ${exampleTarget} --keep 3`,
    ],
    output:
      "Status reports the key, state, committed lock presence and bytes. Prune accepts --keep and --max-age-days. A failed build prints its code; when the egress gateway stopped every flow it also prints the reason (rate-limited, network-row-limit, audit-failure or listener-error).",
    next: "Use environment status to check the committed target.",
    human:
      "Authorize registry access before building. Review the target's dependencies and install scripts.",
  },
  concierge: {
    purpose:
      "Open or resume the interactive Concierge that drafts plans and runs the local actor queue.",
    prerequisites:
      "Passing launch prerequisites, an operator TTY, and OSC 52 clipboard access disabled.",
    commands: [launch, `${launch} --continue`, `${launch} --mode default`],
    output:
      "The launcher prints its session ID and audit database path and opens Claude Code. In JSON mode the interactive stream uses stderr and stdout receives a final status object.",
    next: "Describe the desired Goal in the Concierge and inspect proposals from a second host terminal.",
    human: `The operator starts the session and reviews provider access and costs. ${humanRepo}`,
  },
  workplace: {
    purpose:
      "Start the Concierge and the target's operator API for a separate client.",
    prerequisites:
      "A registered target and passing Concierge launch prerequisites.",
    commands: [
      `${target} workplace`,
      `agent-bootstrap workplace --target ${exampleTarget} --dev-bridge`,
    ],
    output:
      "The launcher prints the session ID and audit database path. With --dev-bridge it also prints a private loopback URL. With --dev-bridge-allow-origin it prints the remote URL as well.",
    next: "Open the printed URL when using the development bridge. Answer eligible gates in the host panel or use the operator CLI. Use 任せ方 to manage delegation.",
    human:
      "Keep the URL private. End the session from Workplace or send SIGINT, SIGTERM, or SIGHUP to the Workplace process and wait for cleanup.",
  },
  goals: {
    purpose:
      "Use the Concierge to draft Goals and Tasks, then inspect their progress through the operator CLI.",
    prerequisites:
      "An active Concierge session and the same target in both terminals.",
    commands: [
      `${target} status --json`,
      `${target} proposals --status pending --json`,
      `${target} show "$proposal_id" --json`,
      `${target} show "$goal_id" --json`,
      `${target} show "$task_id" --json`,
    ],
    output:
      "Ask the Concierge to request goal-design from the Planner and present the Goal proposal. Once registered, ask the Concierge to request task planning for that Goal and draft Tasks with acceptance criteria, scoped paths, and dependencies. Eligible Tasks run in the actor queue and a passing review creates an integration proposal.",
    next: "Use agent-bootstrap help approve to review gate decisions. Check status again after the runner consumes them.",
    human: humanGate,
  },
  inbox: {
    purpose: "Inspect operator actions and recent progress from local state.",
    prerequisites: "A registered target.",
    commands: [
      `${target} inbox`,
      `${target} inbox --all --json`,
      `${target} watch`,
    ],
    output:
      "Inbox prints current items with their state and next command. Add --all to include resolved items. Watch prints new and changed items every two seconds. Press Ctrl-C to exit.",
    next: "Use the command shown with each item to inspect it or take action.",
    human: humanGate,
  },
  watch: {
    purpose: "Follow new and changed inbox items in a terminal or a script.",
    prerequisites: "A registered target.",
    commands: [`${target} watch`],
    output: "One line per new or changed item. Press Ctrl-C to exit.",
    next: "Use inbox --all to review recent resolved items.",
    human: humanGate,
  },
  approve: {
    purpose: "Review a current Goal proposal and record a digest-bound answer.",
    prerequisites:
      "A proposal ID from status or proposals and a host TTY for decisions.",
    commands: [
      `${target} policy show --json`,
      `${target} show "$proposal_id" --json`,
      `${target} approve "$proposal_id"`,
      `${target} reject "$proposal_id"`,
      `${target} approve "$proposal_id" --on-behalf --delegate-session "$session_id" --authorization "$authorization"`,
      `${target} set-auto-merge "$goal_id" off`,
    ],
    output:
      "Review the proposal and its digest and policy, then type the confirmation phrase.",
    next: "Check the Goal and Task stages in Workplace. Follow the Task PR links to review or merge eligible changes.",
    human: `${humanGate} ${humanRepo}`,
  },
  audit: {
    purpose:
      "Follow proposal decisions, actor executions, and network denials.",
    prerequisites:
      "A prior or active run for this target and DuckDB 1.5.6 for denial summaries.",
    commands: [
      `${target} events --subject "$task_id" --limit 50 --json`,
      `${target} show-execution "$execution_id" --json`,
      `${target} denials --limit 20 --json`,
      "agent-bootstrap --all-targets denials --since 2026-11-23 --limit 20",
    ],
    output:
      "Events and executions provide IDs and outcomes, and denials provide grouped reasons plus requested detail rows. The launcher records trusted-host evidence in audit.sqlite.",
    next: "Join execution IDs to audit invocation IDs. Inspect the integration journal for an uncertain private Git update.",
    human:
      "Get operator authorization before sharing audit, telemetry, or model output.",
  },
  performance: {
    purpose:
      "Export trace, audit, and orchestrator data and query latency, outcomes, usage, and cost.",
    prerequisites:
      "Locally recorded runs. The export works without DuckDB, while report queries use mise's DuckDB 1.5.6. To install it, run mise --no-config --no-env --no-hooks install duckdb@1.5.6.",
    commands: [
      `${target} analyze --json`,
      "agent-bootstrap --all-targets analyze --out ./private-analysis",
      "agent-bootstrap --all-targets analyze --out ./private-analysis --sql ./report.sql",
    ],
    output:
      "The CLI creates a private export and prints input issues, actor_summary, goal_summary, gate_latency, and a manual DuckDB command for load.sql.",
    next: "Inspect input_issues and sample counts before comparing latency or cost across actors or targets.",
    human: "Use SQL and export destinations authorized by the operator.",
  },
  targets: {
    purpose:
      "Select a repository and configure a pinned candidate verification command.",
    prerequisites:
      "A registered SHA-1 Git worktree root with local main and a locked, installed verification profile.",
    commands: [
      `agent-bootstrap project add ${exampleTarget}`,
      `agent-bootstrap doctor --target ${exampleTarget}`,
      `${target} verification set --profile bun -- bun test`,
      `${target} verification show --json`,
      `${target} verification clear`,
    ],
    output:
      "Verification show returns the effective command or null. Set and clear edit the local layer after confirmation. Use `--timeout-ms` before the delimiter to set a positive integer up to 3,600,000 milliseconds. The default is 900,000 milliseconds, and the Task's `maxExecutionMs` can lower it.",
    next: "Launch with the same target and configure verification or Checks before running Tasks.",
    human: `The operator confirms verification changes from a host TTY. ${humanRepo}`,
  },
  configuration: {
    purpose:
      "Register projects, review repository requests, and edit operator settings.",
    prerequisites:
      "A Git worktree root and an operator terminal for project approval.",
    commands: [
      `agent-bootstrap project add ${exampleTarget} --name dagq-lite`,
      "agent-bootstrap project list",
      "agent-bootstrap project show dagq-lite",
      "agent-bootstrap project approve dagq-lite",
      "agent-bootstrap config edit --project dagq-lite",
      `agent-bootstrap doctor --target ${exampleTarget}`,
      `agent-bootstrap project move dagq-lite ${exampleTarget}`,
      "agent-bootstrap project remove dagq-lite",
      "agent-bootstrap migrate",
    ],
    output:
      "Doctor shows effective configuration keys and their layer sources and reports declaration drift. Local settings take precedence for single values, followed by approved and user settings. Lists of grants are combined. Concierge chooses its Claude model from LO_CLAUDE_MODEL, then the effective claude.model setting, then the launcher default. Removal preserves state.",
    next: "Use config edit for private user settings or config edit --project <name> for private target settings. Set research.concurrency (integer ≥1, default 1), research.queue (integer ≥0, default four times concurrency), and research.standby (integer 0 to concurrency, default 1, reserved for standby VMs) in these private layers. For legacy external targets, pass the original worktree paths to migrate.",
    human:
      "Review the declaration at local main and the approval summary, then type the project name to accept the declaration.",
  },
  troubleshoot: {
    purpose:
      "Diagnose missing prerequisites, interrupted sessions, and failed Tasks.",
    prerequisites:
      "Use the same target and database as the launcher. Stop the launcher before reconciling.",
    commands: [
      `agent-bootstrap doctor --target ${exampleTarget}`,
      "agent-bootstrap doctor --workflow-v1",
      `${target} reconcile`,
      `${target} show-execution "$execution_id" --json`,
      `${launch} --continue --mode default`,
      "agent-bootstrap sandbox shell --json",
      "agent-bootstrap sandbox shell --profile base --run",
    ],
    output:
      "Reconcile previews unfinished records before confirmation. Resume eligible v2 Tasks with task-resume. For path-violation, inspect the rejected paths with show or show-execution. For unsafe-input-symlink, use relative links inside the repository and retry with the corrected commit. For env-missing, use show or show-execution for guidance on building the environment. For secret-test-required, run the self-test command printed by doctor or the launcher. Launcher codes identify configuration, volume, runtime home or version, audit store, Git integration, state store, and gateway startup failures. Follow the displayed next action and keep the audit database for diagnosis.",
    next: "Inspect the current stage with show. Resolve uncertain old operations using the pre-cutover version and its audit.",
    human: "The operator confirms reconciliation and retries from a host TTY.",
  },
  safety: {
    purpose:
      "Keep host credentials, repository integration, and human approvals inside their intended trust boundaries.",
    prerequisites:
      "An operator who controls Keychain, target selection, terminal settings, and gate policy.",
    commands: [
      `${target} policy show --json`,
      `${target} proposals --status pending --json`,
      "agent-bootstrap setup --json",
      "agent-bootstrap sandbox shell --allow example.com:443 --json",
    ],
    output:
      "Policy reports gate defaults, ordered rules, and Goal and Task overrides. Proposals carry the effective policy and human-answer requirement. Product VMs are offline or use the audited gateway. The operator sandbox shell uses only explicitly allowed DNS names on ports 80 and 443. It runs for up to five minutes and has no provider credentials or actor configuration.",
    next: "Review the proposed paths, verification result, digest, and policy before answering each gate.",
    human: `${humanRepo} ${humanGate} Keep API keys in Keychain. Review mount and egress grants separately.`,
  },
  volume: {
    purpose:
      "Manage encrypted volumes and open an audited operator shell for a declared mount.",
    prerequisites:
      "Before setup --target <path> starts preparing the dedicated Concierge volume, update the target Workplace to a version including PR #333. Once preparation starts, even if it fails, the target cannot run a version predating #333. Use setup only for a target with a Concierge secret-file grant. Define other volumes in the user config. The shell requires an operator terminal.",
    commands: [
      "agent-bootstrap volume init <name>",
      "agent-bootstrap volume status <name>",
      "agent-bootstrap volume shell <mount> [--target <path>]",
    ],
    output:
      "Status reports attachment, active leases, stale state and any Concierge quarantine. The shell takes an exclusive directory lease and mounts the directory read-write.",
    next: "For stale state, run doctor. Confirm no VM is running before using volume detach <name> --force.",
    human:
      "Declare read-write mounts in a project's local.json for one actor and a dedicated directory.",
  },
  secrets: {
    purpose: "Check VM containment for a variable granted through secretEnv.",
    prerequisites:
      "Define the Keychain source under secrets in the user config. Grant the variable through secretEnv and select external authentication. Prepare the pinned guest image and CLI.",
    commands: [
      'agent-bootstrap secrets test "$variable"',
      `agent-bootstrap secrets test "$variable" --target ${exampleTarget} --json`,
    ],
    output:
      "For Planner, Investigator, Executor, Reviewer and Researcher grants, the self-test runs a disposable Worker. It reports check results and counts. A pass applies to the granted variable, pinned CLI version and current containment configuration. A Concierge grant requires one dedicated read-write mount in local.json, with no env or additional mounts. Remove old login state while stopped or prepare an empty dedicated volume. For a Concierge grant, the self-test launches the interactive Concierge twice on a throwaway history directory, the second time with --continue, and records the Concierge pass only from root-side and host-side evidence.",
    next: "Set $variable to the granted variable name. Use --target for a project-local grant. Repeat the test when doctor reports that a current pass is required.",
    human:
      "Provision the configured Keychain entry and authorize model API access before running the test.",
  },
} satisfies Record<string, Topic>;

export const operatorOutputs = {
  status: {
    usage: "status",
    json: "{ counts, pending, recentExecutions, recentTasks }",
    next: "Inspect pending proposals with show <proposalId>.",
  },
  inbox: {
    usage: "inbox [--all] [--json]",
    json: "Array of inbox items with subject IDs, state and the next command.",
    next: "Use watch to follow new and changed items.",
  },
  watch: {
    usage: "watch",
    json: "Streams human-readable inbox lines until Ctrl-C.",
    next: "Use inbox to inspect the current items.",
  },
  proposals: {
    usage: "proposals [--status <pending|approved|rejected|registered>]",
    json: "Array of proposals with effective policy.",
    next: "Review a proposal with show <proposalId>.",
  },
  show: {
    usage: "show <proposalId|goalId|taskId>",
    json: "One proposal, Goal, or Task object.",
    next: "Review agent-bootstrap help approve for gate decisions.",
  },
  approve: {
    usage:
      "approve <proposalId> [--on-behalf --delegate-session <id> --authorization <text>]",
    json: "{ preview, result } with proposal preview and recorded decision.",
    next: "Check status while the Concierge processes the decision.",
  },
  reject: {
    usage:
      "reject <proposalId> [--on-behalf --delegate-session <id> --authorization <text>]",
    json: "{ preview, result } with proposal preview and recorded decision.",
    next: "Check status and revise the plan if needed.",
  },
  policy: {
    usage:
      "policy show | policy set <gate> <human|agent> | policy rules set --file <json> | policy goal <goalId> <task-registration|integration> <inherit|human|agent>",
    json: "Gate defaults, ordered rules with recent hits, and Goal and Task overrides for show.",
    next: "Check the effective answerer and its source on individual proposals.",
  },
  events: {
    usage: "events [--subject <id>] [--limit <1-1000>]",
    json: "Array of event records. If a Task has any corrupt repair record, automatic repair is skipped and the Task is handed to a person, including when its latest repair record is corrupt. The corrupt record may be older than the displayed rows; raise `--limit` if none appears. A `task.repair-state` row for a Task that fails automatic repair validation includes `corrupt: true` and its event `id`. If a Task's `task.repair-state` row cannot be parsed as JSON, its `data`, `sessionId`, and `executionId` are omitted. If any other row cannot be parsed as JSON, the command fails with exit code 1.",
    next: "Inspect a related execution with show-execution <executionId>.",
  },
  "show-execution": {
    usage: "show-execution <executionId>",
    json: "One execution record with available outcome and usage.",
    next: "Use agent-bootstrap help troubleshoot for a failed execution.",
  },
  "task-review": {
    usage:
      "task-review <taskId> <approve|rebuild|withdraw|accept-merged|close-as-withdrawn|approve-checks|reject-checks> | task-review <taskId> revise --note-file <path> | task-review <taskId> approve --merge <squash|merge>",
    json: "Task review preview followed by a separate result object after confirmation.",
    next: "Use show <taskId> to inspect the current Task stage.",
  },
  "task-merge": {
    usage: "task-merge <taskId> <squash|merge>",
    json: "Task merge review evidence followed by the authorization result after confirmation.",
    next: "Use show <taskId> to check the host merge.",
  },
  "task-resume": {
    usage: "task-resume <taskId>",
    json: "Held Task preview followed by a separate resume result object after confirmation.",
    next: "Use show <taskId> to inspect the current Task stage.",
  },
  reconcile: {
    usage: "reconcile",
    json: "{ reconciled } with sessions, executions, and tasks.",
    next: "Use status to inspect any pending proposals.",
  },
  "discard-goal": {
    usage: "discard-goal <goalId>",
    json: "Active v2 Goal ref and Task count before confirmation, followed by the discard authorization.",
    next: "Watch the Goal until its Task withdrawals complete.",
  },
  verification: {
    usage:
      "verification show | verification clear | verification set --profile <name> [--timeout-ms <1..3600000>] -- <argv...>",
    json: "{ profile, argv, timeoutMs? } or null for show. { target, current, verification } for set or clear.",
    next: "Run doctor --target <path> and use the same target for Concierge.",
  },
  "set-auto-merge": {
    usage: "set-auto-merge <goalId> <off|squash|merge>",
    json: "{ autoMerge, autoMergeSource }",
    next: "The running host applies the setting to eligible Task PRs under the Goal.",
  },
  analyze: {
    usage: "analyze [--audit <file>] [--out <dir>] [--sql <file>]",
    json: "{ report } with human-readable tables, export path, and manual DuckDB command.",
    next: "Inspect input_issues and query the generated load.sql.",
  },
  denials: {
    usage: "denials [--since <iso>] [--limit <1-1000>]",
    json: "{ report } with human-readable summary and export details.",
    next: "Inspect the denial reason codes for the affected execution.",
  },
} as const;

export const onboardingOutputs = {
  help: {
    usage: "help [topic] [--json] | help --agent",
    json: "{ topics, commands, exitCodes }",
  },
  doctor: {
    usage:
      "doctor [--target <path>] [--claude-auth <api-key|external>] [--json] | doctor --workflow-v1 [--json]",
    json: "Array of checks with layer sources, actor harnesses, and Sign in with ChatGPT grant presence. Exit 3 also returns the array. The next action goes to stderr. With --workflow-v1, an array of registered projects with read-only history counts, local evidence to reconcile, and a read status.",
  },
  codex: {
    usage: "codex authorize | codex forget [--json]",
    json: "Grant management on the macOS host. Authorize requires a TTY and browser consent. JSON success is { status }.",
  },
  setup: {
    usage:
      "setup [--target <path>] [--allow-network] [--yes] [--profiles] [--json]",
    json: "{ mode, artifacts, images, keychain, next }, conciergeVolume for an explicit target with a Concierge secret-file grant, and result when applied. Artifact paths are relative to the bootstrap checkout.",
  },
  environment: {
    usage:
      "environment build --target <path> --allow-network | environment status --target <path> [--json] | environment prune --target <path> [--keep <count>] [--max-age-days <days>]",
    json: "Build reports key, cacheHit, size and any warning. Status reports key, state, hasLock and size. Prune reports removed keys.",
  },
  concierge: {
    usage:
      "concierge [--target <path>] [--claude-auth <api-key|external>] [--continue] [--mode <m>] [--json]",
    json: "{ status, next } after an interactive TTY session. Transcript goes to stderr.",
  },
  workplace: {
    usage:
      "workplace --target <path> [--claude-auth <api-key|external>] [--continue] [--mode <m>] [--dev-bridge [--dev-bridge-host-checks] [--dev-bridge-port <n>] [--dev-bridge-allow-origin <https-origin>]]",
    json: "Text output includes the loopback URL with --dev-bridge and a second, remote URL with --dev-bridge-allow-origin.",
  },
  sandbox: {
    usage:
      "sandbox shell [--target <path>] [--profile <name>] [--allow <host:port>]... [--mount-dir <host>:<guest>[:ro]]... [--json | --run]",
    json: "A plan with the pinned image, configured resources, egress allowlist, requested mounts, lifetime and audit path. Use --run from an operator TTY to start the VM.",
  },
  project: {
    usage:
      "project add <path> [--name <name>] | project list | project show <name> | project move <name> <path> | project remove <name> | project approve <name>",
    json: "Project record, list of records, or a confirmation object.",
  },
  config: {
    usage: "config edit [--project <name>]",
    json: "{ edited: true } after the editor exits and file validation succeeds.",
  },
  migrate: {
    usage: "migrate [<original-target-path>...]",
    json: "{ projects, orphanedVolumes, volumeMigration? } with project names, legacy Concierge volume names and any mount migration guidance.",
  },
  volume: {
    usage:
      "volume <init|attach|detach|status> <name> [--force for detach] | volume shell <mount> [--target <path>]",
    json: "{ mounted, active, stale, quarantine? } for status or { status } after a completed action.",
  },
  secrets: {
    usage: "secrets test <variable> [--target <path>] [--json]",
    json: "{ pass, checks, counts, models?, reason?, message?, concierge? }. models records the configured model, the models that answered and any API fallback; stderr shows it on one line. A Worker report after a passing Concierge run carries the Concierge models in concierge. Exit 1 can also return the failed check report. reason probe-refused means every model refused the probe prompt and the host-side checks found no containment failure; it still does not pass.",
  },
} as const;

export const workplaceUpdateHelp = {
  usage:
    "workplace update --target <path> --candidate <checkout> [--check] | workplace update --target <path> --cancel",
  json: "Operator terminal only. Pause new jobs and update Workplace after running work finishes. --check previews and --cancel reopens admission.",
};

export type HelpTopic = keyof typeof helpTopics;

export function renderHelpTopic(topic: HelpTopic): string {
  const { purpose, prerequisites, commands, output, next, human } =
    helpTopics[topic];
  const hardBreak = commands.length ? "  " : "\n";
  return [
    `## ${topic}`,
    "",
    purpose,
    "",
    `**Prerequisites**${hardBreak}`,
    prerequisites,
    "",
    ...(commands.length ? ["```sh", ...commands, "```", ""] : []),
    `**Expected output**${hardBreak}`,
    output,
    "",
    `**Next action**${hardBreak}`,
    next,
    "",
    `**Human involvement**${hardBreak}`,
    human,
    "",
  ].join("\n");
}

export function renderAgentGuide(): string {
  return [
    "# agent-bootstrap operator manual",
    "",
    "Run these commands on the operator host. Paste this manual into the agent's context when it will drive the workflow.",
    "",
    "Use a leading `--target <path>` for operator commands. Use `--all-targets` for analyze or denials. Put `--target <path>` after doctor, setup, an environment subcommand, concierge, sandbox shell, volume shell, or secrets test. Custom databases use leading `--db <file>` where supported. Put `--json` before the verification command's `--` delimiter.",
    "",
    "Replace shell variables such as `$task_id` with full IDs from status and use the same target throughout.",
    "",
    "Machine-readable errors use `{ error, next }`. Environment and Sign in with ChatGPT errors include `code` and actor configuration errors include `code` and `key`. Completed doctor and secrets test runs report check results. Other next hints may appear on stderr.",
    "",
    ...Object.entries(exitCodes).map(
      ([code, label]) => `- \`${code}\` ${label}.`,
    ),
    "",
    ...Object.keys(helpTopics).map((topic) =>
      renderHelpTopic(topic as HelpTopic),
    ),
    "## Workflow v1 history",
    "",
    "Use `show G12`, `show G12-3` or `events --subject G12-3` to read saved records by short ref. Retired Task commands and commands that published, merged, closed, exported, completed, or changed the base of a v1 Goal exit with status 1 and report `workflow-v1-removed`. Use `doctor --workflow-v1` to inspect past Goal PRs and unresolved operations. In Workplace, use a current v2 Task’s available actions to resume, request a revision, or withdraw. To continue work from a v1 Goal, draft a new v2 Goal with the original short ref and the work already integrated.",
    "",
    "## Command reference",
    "",
    ...Object.values({ ...onboardingOutputs, ...operatorOutputs }).map(
      ({ usage, json }) => `- \`agent-bootstrap ${usage}\` → ${json}`,
    ),
    "",
  ].join("\n");
}
