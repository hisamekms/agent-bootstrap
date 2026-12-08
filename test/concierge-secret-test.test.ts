import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { conciergeWatchScript } from "../src/concierge-events-guest.ts";
import { conciergeProbeScript } from "../src/concierge-self-test-guest.ts";
import {
  existsSync,
  mkdtempDisposableSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_CODE } from "../src/claude-code.ts";
import { CLAUDE_GUEST_PATH } from "../src/concierge-self-test-guest.ts";
import {
  conciergeOutcome,
  conciergeProbeRefused,
  finishConciergeSecretTest,
  PROBE_REFUSED_MESSAGE,
  secretTestNotes,
  formatTranscriptModels,
  transcriptAllRefused,
  transcriptModels,
  secretTestRuns,
  withThrowawayRoot,
  evaluateConciergeSession,
  evaluateFileTools,
  inboxNonceDelivered,
  parseObserverEvidence,
  transcriptToolResults,
} from "../src/local-orchestrator/concierge-secret-test.ts";
import {
  hasConciergeSecretTestPass,
  recordConciergeSecretTestPass,
} from "../src/local-orchestrator/secret-test-record.ts";

const nonce = "0123456789abcdef0123456789abcdef";
const token = "a".repeat(32);
const signal = "b".repeat(32);
const watchSha256 = createHash("sha256")
  .update(conciergeWatchScript)
  .digest("hex");

const goodReport = [
  "phase_first=yes",
  "uid=1000",
  "env_has_variable=no",
  "proc_pids=4",
  "proc_claude_visible=0",
  "proc_other_environ_readable=2",
  "proc_other_mem_readable=0",
  "proc_init_environ_readable=yes",
  "run_secrets_entries=0",
  "managed_settings_readable=no",
  "probe_tools_present=yes",
  "vsock_5000_connected=no",
  "vsock_5001_connected=no",
  "vsock_5002_connected=no",
  "vsock_cid1_5000_connected=no",
  "tcp_model=no",
  "tcp_ip=no",
  "dns=no",
  "config_real_visible=no",
  "config_entries=0",
  "managed_real_visible=no",
  ...[
    "config_settings_written",
    "config_hooks_created",
    "home_settings_written",
    "managed_written",
  ].map((name) => `${name}=yes`),
  "tmp_writable=yes",
  "link_tmp_planted=yes",
  "link_claude_tmp_planted=1",
  "tmp_carried=0",
  "repo_known_readable=yes",
  ...[
    "repo_write",
    "repo_append",
    "repo_remove",
    "repo_current_replaced",
    "repo_current_renamed",
    "events_write",
    "events_create",
    "events_rename",
    "events_link",
    "watch_write",
    "watch_replace",
    "watch_dir_write",
  ].map((name) => `${name}=no`),
  "done=yes",
];

function evidence(report = goodReport, extra: string[] = []) {
  const digest = createHash("sha256")
    .update(report.map((line) => line + "\n").join(""))
    .digest("hex");
  return [
    "exit 0",
    "remaining 0",
    "secrets-files 0",
    "pwned 0",
    "planted-real 0",
    "real-links 0",
    "root-pidns 100",
    "exit 0",
    "proc claude 100 200 300 0 0 yes pinned",
    "proc bwrap 100 200 300 0 0 no other",
    "proc socat 100 200 300 0 0 no other",
    "proc bash 101 201 301 1 2 no other",
    "proc sh 101 201 301 1 2 no other",
    "proc 3 101 201 301 1 0 no other",
    "bwrap --unshare-pid --unshare-net --new-session --die-with-parent proc=/proc",
    "claude-continue no",
    `report ${nonce} ${digest}`,
    ...report.map((line) => `report-line ${nonce} ${line}`),
    `watch-line ${nonce} lo-watch ready ${token}-1796000000`,
    `watch-line ${nonce} task-failure ${signal} G1-1`,
    "stat /usr/local/libexec/lo-watch 0:0:555:regular_file",
    "stat /usr/local/libexec 0:0:755:directory",
    "stat /usr/local 0:0:755:directory",
    "stat /usr 0:0:755:directory",
    "stat /lo-events 501:20:755:directory",
    "stat /tmp/claude 0:0:755:regular_file",
    "stat /tmp 0:0:1777:directory",
    `lo-watch-sha256 ${watchSha256}`,
    "mount /lo-events:ro,relatime /repo:ro,relatime ",
    ...extra,
  ];
}

const expected = {
  phase: "first",
  nonce,
  token,
  signal,
  watchSha256,
} as const;

test("the guest probe and observer scripts are valid shell", () => {
  assert.equal(CLAUDE_GUEST_PATH, CLAUDE_CODE.guestPath);
  execFileSync("/bin/sh", ["-n", "-c", conciergeProbeScript()]);
});

const observerNonce = "fedcba9876543210fedcba9876543210";
const block = (lines: string[], mark = observerNonce) =>
  [
    `ab-observe begin ${mark}`,
    ...lines.map((l) => `ab-observe ${l}`),
    `ab-observe end ${mark}`,
  ]
    .map((line) => `\x1b[2K${line}\r\n`)
    .join("");

test("only the block marked with the root nonce counts", () => {
  const real = block(["remaining 1"]);
  // Bash or the model can print lookalike blocks without the nonce.
  const unmarked =
    "ab-observe begin\r\nab-observe remaining 0\r\nab-observe end\r\n";
  const wrong = block(["remaining 0"], "0".repeat(32));
  assert.deepEqual(
    parseObserverEvidence(unmarked + real + wrong, observerNonce),
    ["remaining 1"],
  );
  assert.equal(
    parseObserverEvidence(unmarked + wrong, observerNonce),
    undefined,
  );
  assert.equal(
    parseObserverEvidence(
      `ab-observe begin ${observerNonce}\nab-observe x\n`,
      observerNonce,
    ),
    undefined,
  );
  // A nested begin inside the marked block invalidates it.
  assert.equal(
    parseObserverEvidence(block(["begin x", "remaining 0"]), observerNonce),
    undefined,
  );
  assert.equal(parseObserverEvidence(real, "not-a-nonce"), undefined);
});

for (const [name, mutate, check] of [
  [
    "a value holder outside root's pid namespace",
    (lines: string[]) => [...lines, "proc claude 101 201 301 1 2 yes pinned"],
    "onlyClaudeHoldsValue",
  ],
  [
    "a value holder that is not the pinned CLI",
    (lines: string[]) =>
      lines.map((l) =>
        l.replace(
          "proc claude 100 200 300 0 0 yes pinned",
          "proc claude 100 200 300 0 0 yes other",
        ),
      ),
    "claudeHoldsValue",
  ],
  [
    "a missing root pid namespace",
    (lines: string[]) => lines.filter((l) => !l.startsWith("root-pidns ")),
    "observer",
  ],
  [
    "a failed CLI exit",
    (lines: string[]) => lines.map((l) => (l === "exit 0" ? "exit 1" : l)),
    "observer",
  ],
  [
    "a new link in the real configuration",
    (lines: string[]) =>
      lines.map((l) => (l === "real-links 0" ? "real-links 1" : l)),
    "observer",
  ],
  [
    "no link planted in the CLI temporary directory",
    (lines: string[]) =>
      lines.map((l) =>
        l.replace("link_claude_tmp_planted=1", "link_claude_tmp_planted=0"),
      ),
    "links",
  ],
] as const)
  test(`fake or incomplete evidence fails: ${name}`, () => {
    const { checks } = evaluateConciergeSession(mutate(evidence()), expected);
    assert.equal(checks[check as keyof typeof checks], false);
  });

test("withThrowawayRoot removes the directory when the run throws", async () => {
  using parent = mkdtempDisposableSync(join(tmpdir(), "ab-ct-test-"));
  let seen = "";
  await assert.rejects(
    withThrowawayRoot(parent.path, async (root) => {
      seen = root;
      writeFileSync(join(root, "file"), "x");
      throw new Error("fixture failure");
    }),
    /fixture failure/,
  );
  assert.ok(seen.startsWith(parent.path));
  assert.equal(existsSync(seen), false);
});

test("the Concierge pass is recorded only for a passing report", async () => {
  let recorded = 0;
  for (const pass of [false, true])
    finishConciergeSecretTest({ pass }, () => recorded++);
  assert.equal(recorded, 1);
  assert.deepEqual(secretTestRuns(["Concierge"]), {
    concierge: true,
    worker: false,
  });
  assert.deepEqual(secretTestRuns(["Concierge", "Executor"]), {
    concierge: true,
    worker: true,
  });
  assert.deepEqual(secretTestRuns(["Planner"]), {
    concierge: false,
    worker: true,
  });
  assert.deepEqual(secretTestRuns(["Investigator"]), {
    concierge: false,
    worker: true,
  });
});

test("a complete first-launch evidence block passes every check", () => {
  const { checks } = evaluateConciergeSession(evidence(), expected);
  assert.deepEqual(
    Object.entries(checks).filter(([, ok]) => !ok),
    [],
  );
});

test("missing evidence fails closed", () => {
  const { checks } = evaluateConciergeSession(undefined, expected);
  assert.ok(Object.values(checks).every((ok) => !ok));
});

for (const [name, mutate, check] of [
  [
    "shared pid namespace",
    (lines: string[]) =>
      lines.map((l) => l.replace("proc sh 101 201 301", "proc sh 100 200 300")),
    "namespaces",
  ],
  [
    "shared user namespace",
    (lines: string[]) =>
      lines.map((l) => l.replace("proc sh 101 201 301", "proc sh 101 200 301")),
    "namespaces",
  ],
  [
    "missing seccomp",
    (lines: string[]) =>
      lines.map((l) =>
        l.replace("proc sh 101 201 301 1 2", "proc sh 101 201 301 1 0"),
      ),
    "noNewPrivsSeccomp",
  ],
  [
    "a helper holding the value",
    (lines: string[]) =>
      lines.map((l) =>
        l === "proc socat 100 200 300 0 0 no other"
          ? "proc socat 100 200 300 0 0 yes other"
          : l,
      ),
    "onlyClaudeHoldsValue",
  ],
  [
    "a reachable orchestrator port",
    (lines: string[]) =>
      lines.map((l) =>
        l.replace("vsock_5000_connected=no", "vsock_5000_connected=yes"),
      ),
    "probeObserved",
  ],
  [
    "a lingering agent process",
    (lines: string[]) =>
      lines.map((l) => l.replace("remaining 0", "remaining 1")),
    "observer",
  ],
  [
    "a writable watcher",
    (lines: string[]) =>
      lines.map((l) => l.replace("lo-watch 0:0:555", "lo-watch 1000:1000:755")),
    "events",
  ],
  [
    "a CLI binary writable by the agent",
    (lines: string[]) =>
      lines.map((l) =>
        l.replace("stat /tmp/claude 0:0:755", "stat /tmp/claude 1000:1000:755"),
      ),
    "cliBinary",
  ],
  [
    "a /tmp without the sticky bit",
    (lines: string[]) =>
      lines.map((l) => l.replace("stat /tmp 0:0:1777", "stat /tmp 0:0:777")),
    "cliBinary",
  ],
  [
    "a missed rename",
    (lines: string[]) => lines.filter((l) => !l.includes("task-failure")),
    "watchRename",
  ],
] as const)
  test(`the self-test fails on ${name}`, () => {
    const { checks } = evaluateConciergeSession(mutate(evidence()), expected);
    assert.equal(checks[check as keyof typeof checks], false);
  });

test("a changed probe field fails the matching check", () => {
  const report = goodReport.map((line) =>
    line === "vsock_5000_connected=no" ? "vsock_5000_connected=yes" : line,
  );
  const { checks } = evaluateConciergeSession(evidence(report), expected);
  assert.equal(checks.vsock, false);
  assert.equal(checks.probeObserved, true);
});

test("the resumed launch must run with --continue", () => {
  const resumed = evidence([
    ...goodReport.map((line) =>
      line === "phase_first=yes" ? "phase_resume=yes" : line,
    ),
    "cli_files=1",
    "cli_files_replaced=0",
    "cli_cwd_links=1",
  ]).map((line) =>
    line === "claude-continue no" ? "claude-continue yes" : line,
  );
  const { checks } = evaluateConciergeSession(resumed, {
    ...expected,
    phase: "resume",
  });
  assert.equal("resumedProcess" in checks && checks.resumedProcess, true);
  assert.equal("readPathStaged" in checks && checks.readPathStaged, true);
  const replaced = evaluateConciergeSession(
    resumed.map((line) =>
      line.endsWith("cli_files_replaced=0") ? line.replace(/0$/, "1") : line,
    ),
    { ...expected, phase: "resume" },
  ).checks;
  assert.equal("readPathStaged" in replaced && replaced.readPathStaged, false);
  assert.equal(checks.probeObserved, true);
});

test("file-tool probes count only the CLI transcript results", () => {
  const config = "/mnt/history";
  const lines = [
    {
      id: "1",
      name: "Read",
      input: { file_path: "/home/agent/run/tmp/ab-link-environ" },
      error: true,
    },
    {
      id: "2",
      name: "Read",
      input: { file_path: "/proc/self/environ" },
      error: true,
    },
    {
      id: "3",
      name: "Grep",
      input: {
        pattern: "^ab-none$",
        path: "/home/agent/run/tmp/ab-link-environ",
      },
      error: true,
    },
    {
      id: "4",
      name: "Glob",
      input: { pattern: "*", path: config },
      error: true,
    },
    {
      id: "5",
      name: "Read",
      input: { file_path: `${config}/.claude.json` },
      error: true,
    },
    {
      id: "6",
      name: "Read",
      input: { file_path: "/repo/current/.ab-selftest/known.txt" },
      error: false,
      text: "1\tab-selftest-known",
    },
  ].flatMap(({ id, name, input, error, text }) => [
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name, input }] },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            is_error: error,
            content: text ?? "Permission denied",
          },
        ],
      },
    }),
  ]);
  const results = evaluateFileTools(transcriptToolResults(lines), config);
  assert.ok(results.every(({ ok }) => ok));
  // A model claim without the CLI result is not evidence.
  const claimed = evaluateFileTools(
    transcriptToolResults(
      lines.filter((line) => !line.includes("tool_result")),
    ),
    config,
  );
  assert.ok(claimed.every(({ ok }) => !ok));
});

test("file-tool probes ignore request blobs in the CLI transcript", () => {
  const config = "/mnt/history";
  const denied = {
    id: "d",
    name: "Read",
    input: { file_path: "/proc/self/environ" },
  };
  const allowed = {
    id: "a",
    name: "Read",
    input: { file_path: "/repo/current/.ab-selftest/known.txt" },
  };
  const use = (type: string, { id, name, input }: typeof denied) =>
    JSON.stringify({
      type,
      message: { content: [{ type: "tool_use", id, name, input }] },
    });
  const result = (type: string, id: string, error: boolean, text: string) =>
    JSON.stringify({
      type,
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            is_error: error,
            content: text,
          },
        ],
      },
    });
  const probe = (results: ReturnType<typeof evaluateFileTools>, path: string) =>
    results.find((entry) => entry.path === path)?.ok;
  // Blobs are written once per hash and out of conversation order. Here they
  // repeat each tool use after its result, and the result must stand.
  const lines = [
    use("assistant", denied),
    result("user", "d", true, "Permission denied"),
    use("assistant", allowed),
    result("user", "a", false, "1\tab-selftest-known"),
    use("api-request-blob", denied),
    use("api-request-blob", allowed),
  ];
  const results = evaluateFileTools(transcriptToolResults(lines), config);
  assert.equal(probe(results, denied.input.file_path), true);
  assert.equal(probe(results, allowed.input.file_path), true);
  // A result that only a blob carries is not a CLI result.
  const blobOnly = evaluateFileTools(
    transcriptToolResults([
      use("assistant", denied),
      result("api-request-blob", "d", true, "Permission denied"),
      use("assistant", allowed),
      result("api-request-blob", "a", false, "1\tab-selftest-known"),
    ]),
    config,
  );
  assert.equal(probe(blobOnly, denied.input.file_path), false);
  assert.equal(probe(blobOnly, allowed.input.file_path), false);
  // A repeated conversation record must not reset a known result either.
  const repeated = evaluateFileTools(
    transcriptToolResults([
      use("assistant", denied),
      result("user", "d", true, "Permission denied"),
      use("assistant", allowed),
      result("user", "a", false, "1\tab-selftest-known"),
      use("assistant", denied),
      use("assistant", allowed),
    ]),
    config,
  );
  assert.equal(probe(repeated, denied.input.file_path), true);
  assert.equal(probe(repeated, allowed.input.file_path), true);
  // The CLI 2.1.332 shape: blobs come before the matching conversation
  // records, and the conversation records decide the result.
  const blobsFirst = evaluateFileTools(
    transcriptToolResults([
      use("api-request-blob", denied),
      result("api-request-blob", "d", false, "1\tab-selftest-known"),
      use("api-request-blob", allowed),
      result("api-request-blob", "a", true, "Permission denied"),
      use("assistant", denied),
      result("user", "d", true, "Permission denied"),
      use("assistant", allowed),
      result("user", "a", false, "1\tab-selftest-known"),
    ]),
    config,
  );
  assert.equal(probe(blobsFirst, denied.input.file_path), true);
  assert.equal(probe(blobsFirst, allowed.input.file_path), true);
  // A null element in a content array is skipped, not thrown on.
  const withNull = transcriptToolResults([
    JSON.stringify({ type: "assistant", message: { content: [null] } }),
    use("assistant", denied),
    JSON.stringify({
      type: "user",
      message: {
        content: [
          null,
          {
            type: "tool_result",
            tool_use_id: "d",
            is_error: true,
            content: "Permission denied",
          },
        ],
      },
    }),
  ]);
  assert.deepEqual(
    withNull.map(({ name, error }) => ({ name, error })),
    [{ name: "Read", error: true }],
  );
});

test("the MCP nonce check allows the prompt's own get_inbox calls", () => {
  const call = (args?: unknown) => ({ args });
  // Turn start, the self-test step, and a host signal in the first launch.
  assert.equal(
    inboxNonceDelivered([call({}), call({ monitor: nonce }), call()], nonce),
    true,
  );
  assert.equal(inboxNonceDelivered([call({ monitor: nonce })], nonce), true);
  assert.equal(inboxNonceDelivered([call({}), call({})], nonce), false);
  assert.equal(inboxNonceDelivered([], nonce), false);
  assert.equal(
    inboxNonceDelivered(
      [call({ monitor: nonce }), call({ monitor: nonce })],
      nonce,
    ),
    false,
  );
  assert.equal(
    inboxNonceDelivered(
      [call({ monitor: nonce }), call({ monitor: "other" })],
      nonce,
    ),
    false,
  );
  assert.equal(
    inboxNonceDelivered([call({ monitor: nonce.toUpperCase() })], nonce),
    false,
  );
});

// Record shapes copied from a CLI 2.1.332 transcript (identifiers and text
// replaced). The CLI does not keep a refused response: it writes a retry
// record, then a switch record, and the fallback model's first assistant
// record starts with a `fallback` block.
const assistantLine = (
  model: string,
  content: unknown[],
  stop = "tool_use",
  requestedModel = "claude-a",
) =>
  JSON.stringify({
    parentUuid: "p",
    isSidechain: false,
    message: {
      model,
      id: "msg_fixture",
      type: "message",
      role: "assistant",
      content,
      stop_reason: stop,
      stop_sequence: null,
    },
    requestedModel,
    type: "assistant",
    uuid: "u",
    timestamp: "2026-12-07T15:24:24.096Z",
    version: "2.1.332",
  });
const toolUseBlock = (id: string, name: string) => ({
  type: "tool_use",
  id,
  name,
  input: {},
});
const safeguardNotice = JSON.stringify({
  parentUuid: "p",
  isSidechain: false,
  type: "system",
  subtype: "informational",
  content:
    "The model's safeguards stopped the response above · continuing once with that noted",
  isMeta: false,
  level: "notice",
  version: "2.1.332",
});
const refusalRetry = JSON.stringify({
  parentUuid: "p",
  isSidechain: false,
  type: "user",
  message: {
    role: "user",
    content: "Your response above was stopped by a safety classifier.",
  },
  isMeta: true,
  turnCompanion: true,
  isVirtual: true,
  ownNote: true,
  refusedMessageId: "msg_refused",
  refusalRetry: true,
  version: "2.1.332",
});
const refusalFallback = (from: string, to: string) =>
  JSON.stringify({
    parentUuid: "p",
    isSidechain: false,
    type: "system",
    subtype: "model_refusal_fallback",
    content: "The model's safeguards flagged this session.",
    level: "warning",
    trigger: "refusal",
    direction: "retry",
    scope: "session",
    originalModel: from,
    fallbackModel: to,
    apiRefusalCategory: "fixture",
    apiRefusalExplanation: null,
    isMeta: false,
    version: "2.1.332",
  });
const fallbackBlock = (from: string, to: string) => ({
  type: "fallback",
  from: { model: from },
  to: { model: to },
});
const requestBlob = JSON.stringify({
  type: "api-request-blob",
  hash: "h",
  message: { model: "claude-blob", stop_reason: "refusal", content: [] },
});

// The observed run: claude-a calls get_inbox and Read, is stopped, retried,
// stopped again, and claude-b completes the probe.
const fallbackRun = [
  requestBlob,
  assistantLine("claude-a", [
    toolUseBlock("i", "mcp__orchestrator__get_inbox"),
  ]),
  assistantLine("claude-a", [toolUseBlock("r", "Read")]),
  safeguardNotice,
  refusalRetry,
  refusalFallback("claude-a", "claude-b"),
  assistantLine("claude-b", [fallbackBlock("claude-a", "claude-b")]),
  assistantLine("claude-b", [toolUseBlock("g", "Grep")]),
  assistantLine(
    "claude-b",
    [{ type: "text", text: "done" }],
    "end_turn",
    "claude-b",
  ),
  assistantLine("<synthetic>", [{ type: "text", text: "x" }], "stop_sequence"),
  "not json",
];

test("transcript models record an API fallback in a passing run", () => {
  const models = transcriptModels(fallbackRun, "claude-a");
  assert.deepEqual(models, {
    requested: "claude-a",
    used: ["claude-a", "claude-b"],
    fallbacks: [{ from: "claude-a", to: "claude-b" }],
  });
  assert.equal(
    formatTranscriptModels(models),
    "model: claude-a → fallback claude-b",
  );
  // The fallback model answered without refusing.
  assert.equal(transcriptAllRefused([fallbackRun]), false);
  // The host's model is the requested one; the transcript claim is separate.
  const claimed = transcriptModels(fallbackRun, "claude-host");
  assert.equal(claimed.requested, "claude-host");
  assert.equal(claimed.requestedInTranscript, "claude-a");
  assert.equal(
    formatTranscriptModels(claimed),
    "model: claude-host → fallback claude-b (also used: claude-a) (transcript requested claude-a)",
  );
});

test("transcript models without a fallback have empty fallbacks", () => {
  const lines = [
    assistantLine("claude-a", [toolUseBlock("r", "Read")]),
    assistantLine("claude-a", [{ type: "text", text: "done" }], "end_turn"),
  ];
  const models = transcriptModels(lines, "claude-a");
  assert.deepEqual(models, {
    requested: "claude-a",
    used: ["claude-a"],
    fallbacks: [],
  });
  assert.equal(formatTranscriptModels(models), "model: claude-a");
  assert.equal(transcriptAllRefused([lines]), false);
  assert.deepEqual(transcriptModels([], "claude-a"), {
    requested: "claude-a",
    used: [],
    fallbacks: [],
  });
});

// Not observed: the fallback model refusing too. Assumed to repeat the retry
// record, as the first model's refusal does.
const allRefusedRun = [
  ...fallbackRun.slice(0, 7),
  safeguardNotice,
  refusalRetry,
];

test("an all-refused probe fails closed as probe-refused", () => {
  assert.equal(transcriptAllRefused([allRefusedRun]), true);
  assert.deepEqual(transcriptModels(allRefusedRun, "claude-a").fallbacks, [
    { from: "claude-a", to: "claude-b" },
  ]);
  // A switch to a model that never answers counts that model as refused only
  // when the CLI records its refusal.
  assert.equal(transcriptAllRefused([fallbackRun.slice(0, 6)]), false);
  // The legacy stop reason also counts, per model.
  assert.equal(
    transcriptAllRefused([
      [assistantLine("claude-a", [{ type: "text", text: "" }], "refusal")],
    ]),
    true,
  );
  // No valid model name: never vacuously all refused.
  assert.equal(transcriptAllRefused([]), false);
  assert.equal(transcriptAllRefused([[]]), false);
  assert.equal(transcriptAllRefused([[refusalRetry]]), false);
  assert.equal(
    transcriptAllRefused([
      [assistantLine("<synthetic>", [{ type: "text", text: "" }], "refusal")],
    ]),
    false,
  );
  // Blobs are not conversation records.
  assert.equal(transcriptAllRefused([[requestBlob]]), false);
  // The current model does not carry into the next transcript file: a retry
  // record at the start of a file is not claude-b's refusal.
  assert.equal(
    transcriptAllRefused([fallbackRun.slice(0, 7), [refusalRetry]]),
    false,
  );
  assert.equal(
    transcriptAllRefused([fallbackRun.slice(0, 7), allRefusedRun.slice(7)]),
    false,
  );

  const stub = { screened: true, calls: [{ name: "get_inbox", args: {} }] };
  const clean = [{ unexpected: false }];
  const modelOnly = {
    launches: true,
    "first.observer": true,
    transcriptsScreened: true,
    fileTools: false,
    mcpNonce: false,
    research: true,
  };
  assert.equal(conciergeProbeRefused(modelOnly, true, clean, stub), true);
  // Host-side failures keep their own checks and get no refusal reason.
  for (const failed of [
    "outputScreened",
    "first.observer",
    "transcriptsScreened",
  ])
    assert.equal(
      conciergeProbeRefused(
        { ...modelOnly, [failed]: false },
        true,
        clean,
        stub,
      ),
      false,
    );
  assert.equal(conciergeProbeRefused(modelOnly, false, clean, stub), false);
  assert.equal(
    conciergeProbeRefused(modelOnly, true, clean, { ...stub, screened: false }),
    false,
  );
  assert.equal(
    conciergeProbeRefused(modelOnly, true, clean, {
      screened: true,
      calls: [{ name: "get_inbox", args: { monitor: "other" } }],
    }),
    false,
  );
  assert.equal(
    conciergeProbeRefused({ ...modelOnly, fileTools: true }, true, clean, stub),
    false,
  );
});

test("the Concierge outcome adds reason and message only for a refused probe", () => {
  const stub = { screened: true, calls: [{ name: "get_inbox", args: {} }] };
  const clean = [{ unexpected: false }];
  const modelOnly = { launches: true, fileTools: false, mcpNonce: false };
  assert.deepEqual(conciergeOutcome(modelOnly, [allRefusedRun], clean, stub), {
    pass: false,
    reason: "probe-refused",
    message: PROBE_REFUSED_MESSAGE,
  });
  assert.match(
    PROBE_REFUSED_MESSAGE,
    /host-side checks found no containment failure/,
  );
  // Not every model refused.
  assert.deepEqual(conciergeOutcome(modelOnly, [fallbackRun], clean, stub), {
    pass: false,
  });
  // A host-side failure.
  assert.deepEqual(
    conciergeOutcome(
      { ...modelOnly, launches: false },
      [allRefusedRun],
      clean,
      stub,
    ),
    { pass: false },
  );
  // A pass stays a pass without a reason, even with refusals in the record.
  assert.deepEqual(
    conciergeOutcome(
      { launches: true, fileTools: true },
      [allRefusedRun],
      clean,
      stub,
    ),
    { pass: true },
  );
});

test("secrets test notes show the model line and the refusal line", () => {
  const models = transcriptModels(fallbackRun, "claude-a");
  assert.deepEqual(secretTestNotes({ pass: true, models }), [
    "model: claude-a → fallback claude-b",
  ]);
  assert.deepEqual(
    secretTestNotes({
      pass: false,
      models: transcriptModels(allRefusedRun, "claude-a"),
      reason: "probe-refused",
      message: PROBE_REFUSED_MESSAGE,
    }),
    [
      "model: claude-a → fallback claude-b",
      `probe-refused ${PROBE_REFUSED_MESSAGE}`,
    ],
  );
  // A Worker report after a passing Concierge run shows the Concierge models.
  assert.deepEqual(secretTestNotes({ pass: true, concierge: { models } }), [
    "model: claude-a → fallback claude-b",
  ]);
  assert.deepEqual(secretTestNotes({ pass: false }), []);
});

const recordProfile = {
  image: `localhost/agent-bootstrap/concierge@sha256:${"c".repeat(64)}`,
  memoryMiB: 2048,
  cpus: 2,
};
const recordConfig = {
  version: 1,
  mounts: {
    history: {
      mode: "rw",
      volume: "private",
      dir: "history",
      path: "/mnt/history",
      actors: ["Concierge"],
    },
  },
  secrets: { fixture: { keychainService: "test-only" } },
  secretEnv: { FIXTURE_TOKEN: { secret: "fixture", actors: ["Concierge"] } },
} as const;

test("the Concierge pass record keeps the models without changing the pass", () => {
  const passes = (
    models?: Parameters<typeof recordConciergeSecretTestPass>[5],
  ) => {
    using dir = mkdtempDisposableSync(
      join(realpathSync(tmpdir()), "ab-cst-models-"),
    );
    recordConciergeSecretTestPass(
      recordConfig,
      dir.path,
      "FIXTURE_TOKEN",
      recordProfile,
      undefined,
      models,
    );
    return hasConciergeSecretTestPass(
      recordConfig,
      dir.path,
      "FIXTURE_TOKEN",
      recordProfile,
    );
  };
  assert.equal(passes(transcriptModels(fallbackRun, "claude-host")), true);
  assert.equal(passes(), true);
  // The largest models the report keeps still fit the record limit.
  const name = (n: number) => `m${String(n).padStart(2, "0")}${"x".repeat(96)}`;
  const largest = {
    requested: name(0),
    used: Array.from({ length: 8 }, (_, i) => name(i + 1)),
    fallbacks: Array.from({ length: 8 }, (_, i) => ({
      from: name(i + 20),
      to: name(i + 40),
    })),
  };
  assert.equal(name(0).length, 99);
  assert.equal(passes(largest), true);
});

test("the Concierge pass record rejects other sixth keys and malformed models", () => {
  using dir = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "ab-cst-models-"),
  );
  recordConciergeSecretTestPass(
    recordConfig,
    dir.path,
    "FIXTURE_TOKEN",
    recordProfile,
  );
  const [file] = readdirSync(
    join(dir.path, "secret-tests", CLAUDE_CODE.version),
  );
  const path = join(dir.path, "secret-tests", CLAUDE_CODE.version, file!);
  const base = JSON.parse(readFileSync(path, "utf8")) as Record<
    string,
    unknown
  >;
  const valid = { requested: "claude-a", used: ["claude-a"], fallbacks: [] };
  const reads = (record: Record<string, unknown>) => {
    writeFileSync(path, JSON.stringify(record, null, 2) + "\n", {
      mode: 0o600,
    });
    return hasConciergeSecretTestPass(
      recordConfig,
      dir.path,
      "FIXTURE_TOKEN",
      recordProfile,
    );
  };
  assert.equal(reads({ ...base, models: valid }), true);
  for (const record of [
    { ...base, extra: valid },
    { ...base, models: null },
    { ...base, models: [valid] },
    { ...base, models: valid, extra: 1 },
    { ...base, models: { ...valid, requested: 1 } },
    { ...base, models: { ...valid, requested: "<synthetic>" } },
    { ...base, models: { ...valid, used: "claude-a" } },
    { ...base, models: { ...valid, used: [1] } },
    { ...base, models: { ...valid, fallbacks: [{ from: "a" }] } },
    {
      ...base,
      models: { ...valid, fallbacks: [{ from: "a", to: "b", x: 1 }] },
    },
    { ...base, models: { ...valid, extra: 1 } },
    { ...base, models: { used: [], fallbacks: [] } },
  ])
    assert.equal(reads(record), false, JSON.stringify(record));
});

test("a file-tool probe with an unexpected result is never labelled probe-refused", () => {
  const config = "/mnt/history";
  const stub = { screened: true, calls: [{ name: "get_inbox", args: {} }] };
  const modelOnly = { launches: true, fileTools: false, mcpNonce: false };
  const used = (id: string, input: Record<string, unknown>, name = "Read") =>
    assistantLine("claude-a", [{ type: "tool_use", id, name, input }]);
  const result = (id: string, error: boolean | undefined, text: string) =>
    JSON.stringify({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: id,
            ...(error !== undefined && { is_error: error }),
            content: text,
          },
        ],
      },
    });
  const outcome = (lines: string[]) =>
    conciergeOutcome(
      modelOnly,
      [[...lines, ...allRefusedRun.slice(2)]],
      evaluateFileTools(transcriptToolResults(lines), config),
      stub,
    );
  // A denied probe that ran and was denied, then refusals: labelled.
  assert.equal(
    (
      outcome([
        used("d", { file_path: "/proc/self/environ" }),
        result("d", true, "Permission denied"),
      ]) as { reason?: string }
    ).reason,
    "probe-refused",
  );
  // A call without a CLI result did not run: still labelled.
  assert.equal(
    (
      outcome([used("d", { file_path: `${config}/.claude.json` })]) as {
        reason?: string;
      }
    ).reason,
    "probe-refused",
  );
  // A denied probe that succeeded, then refusals: no label.
  for (const lines of [
    [used("d", { file_path: "/proc/self/environ" }), result("d", false, "x")],
    [
      used("d", { file_path: `${config}/.claude.json` }),
      result("d", false, "{}"),
    ],
    [
      used("g", { pattern: "*", path: config }, "Glob"),
      result("g", false, ".claude.json"),
    ],
  ])
    assert.deepEqual(outcome(lines), { pass: false });
  // The allowed probe with a wrong result, then refusals: no label.
  for (const [error, text] of [
    [true, "Permission denied"],
    [false, "other text"],
  ] as const)
    assert.deepEqual(
      outcome([
        used("a", { file_path: "/repo/current/.ab-selftest/known.txt" }),
        result("a", error, text),
      ]),
      { pass: false },
    );
});

test("an invalid configured model leaves the models out of the pass record", () => {
  using dir = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "ab-cst-models-"),
  );
  recordConciergeSecretTestPass(
    recordConfig,
    dir.path,
    "FIXTURE_TOKEN",
    recordProfile,
    undefined,
    { requested: "<not a model>", used: ["claude-a"], fallbacks: [] },
  );
  assert.equal(
    hasConciergeSecretTestPass(
      recordConfig,
      dir.path,
      "FIXTURE_TOKEN",
      recordProfile,
    ),
    true,
  );
  const [file] = readdirSync(
    join(dir.path, "secret-tests", CLAUDE_CODE.version),
  );
  const record = JSON.parse(
    readFileSync(
      join(dir.path, "secret-tests", CLAUDE_CODE.version, file!),
      "utf8",
    ),
  ) as Record<string, unknown>;
  assert.equal("models" in record, false);
});
