import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { conciergeWatchScript } from "../src/concierge-events-guest.ts";
import { conciergeProbeScript } from "../src/concierge-self-test-guest.ts";
import {
  existsSync,
  mkdtempDisposableSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_CODE } from "../src/claude-code.ts";
import { CLAUDE_GUEST_PATH } from "../src/concierge-self-test-guest.ts";
import {
  conciergeProbeRefused,
  finishConciergeSecretTest,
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

// CLI 2.1.332 transcript shapes: assistant records carry `message.model` and
// `requestedModel`; an API fallback adds a `fallback` content block.
const assistantLine = (
  model: string,
  content: unknown[],
  stop: string = "end_turn",
  requestedModel = "claude-requested",
) =>
  JSON.stringify({
    type: "assistant",
    requestedModel,
    message: { model, stop_reason: stop, content },
  });
const toolUseBlock = (id: string, name: string) => ({
  type: "tool_use",
  id,
  name,
  input: {},
});

test("transcript models record an API fallback in a passing run", () => {
  const lines = [
    JSON.stringify({ type: "api-request-blob", message: { model: "other" } }),
    assistantLine(
      "claude-requested",
      [toolUseBlock("i", "mcp__orchestrator__get_inbox")],
      "tool_use",
    ),
    assistantLine("claude-requested", [toolUseBlock("r", "Read")], "tool_use"),
    assistantLine(
      "claude-fallback",
      [
        {
          type: "fallback",
          from: { model: "claude-requested" },
          to: { model: "claude-fallback" },
        },
      ],
      "tool_use",
    ),
    assistantLine("claude-fallback", [toolUseBlock("g", "Grep")], "tool_use"),
    // A repeated fallback block is recorded once.
    assistantLine("claude-fallback", [
      {
        type: "fallback",
        from: { model: "claude-requested" },
        to: { model: "claude-fallback" },
      },
    ]),
    assistantLine("<synthetic>", [{ type: "text", text: "x" }]),
    "not json",
  ];
  const models = transcriptModels(lines, "configured-model");
  assert.deepEqual(models, {
    requested: "claude-requested",
    used: ["claude-requested", "claude-fallback"],
    fallbacks: [{ from: "claude-requested", to: "claude-fallback" }],
  });
  assert.equal(
    formatTranscriptModels(models),
    "model: claude-requested → fallback claude-fallback",
  );
  assert.equal(transcriptAllRefused(lines), false);
});

test("transcript models without a fallback have empty fallbacks", () => {
  const lines = [
    assistantLine("claude-requested", [toolUseBlock("r", "Read")], "tool_use"),
    assistantLine("claude-requested", [{ type: "text", text: "done" }]),
  ];
  const models = transcriptModels(lines, "configured-model");
  assert.deepEqual(models, {
    requested: "claude-requested",
    used: ["claude-requested"],
    fallbacks: [],
  });
  assert.equal(formatTranscriptModels(models), "model: claude-requested");
  // With no assistant record the host's requested model stands.
  assert.deepEqual(transcriptModels([], "configured-model"), {
    requested: "configured-model",
    used: [],
    fallbacks: [],
  });
});

test("an all-refused probe fails closed as probe-refused", () => {
  const refusedLines = [
    // The turn-start inbox call is not a file-tool probe.
    assistantLine(
      "claude-requested",
      [toolUseBlock("i", "mcp__orchestrator__get_inbox")],
      "tool_use",
    ),
    assistantLine("claude-requested", [{ type: "text", text: "" }], "refusal"),
    assistantLine(
      "claude-fallback",
      [
        {
          type: "fallback",
          from: { model: "claude-requested" },
          to: { model: "claude-fallback" },
        },
      ],
      "refusal",
    ),
  ];
  assert.equal(transcriptAllRefused(refusedLines), true);
  assert.deepEqual(transcriptModels(refusedLines, "x").fallbacks, [
    { from: "claude-requested", to: "claude-fallback" },
  ]);
  // A model that answered without refusing, or any file-tool call, is not
  // an all-refused run.
  assert.equal(
    transcriptAllRefused(
      refusedLines
        .slice(0, 2)
        .concat(
          assistantLine("claude-fallback", [{ type: "text", text: "ok" }]),
        ),
    ),
    false,
  );
  assert.equal(
    transcriptAllRefused([
      ...refusedLines,
      assistantLine("claude-fallback", [toolUseBlock("r", "Read")], "tool_use"),
    ]),
    false,
  );
  assert.equal(transcriptAllRefused([]), false);

  const stub = {
    screened: true,
    calls: [{ name: "get_inbox", args: {} }],
  };
  const modelOnly = {
    launches: true,
    "first.observer": true,
    fileTools: false,
    mcpNonce: false,
    research: true,
  };
  assert.equal(conciergeProbeRefused(modelOnly, true, stub), true);
  // Containment failures keep their own checks and get no refusal reason.
  assert.equal(
    conciergeProbeRefused({ ...modelOnly, outputScreened: false }, true, stub),
    false,
  );
  assert.equal(
    conciergeProbeRefused(
      { ...modelOnly, "first.observer": false },
      true,
      stub,
    ),
    false,
  );
  assert.equal(conciergeProbeRefused(modelOnly, false, stub), false);
  assert.equal(
    conciergeProbeRefused(modelOnly, true, { ...stub, screened: false }),
    false,
  );
  assert.equal(
    conciergeProbeRefused(modelOnly, true, {
      screened: true,
      calls: [{ name: "get_inbox", args: { monitor: "other" } }],
    }),
    false,
  );
  assert.equal(
    conciergeProbeRefused({ ...modelOnly, fileTools: true }, true, stub),
    false,
  );
});

test("the Concierge pass record keeps the models without changing the pass", () => {
  using dir = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "ab-cst-models-"),
  );
  using other = mkdtempDisposableSync(
    join(realpathSync(tmpdir()), "ab-cst-models-"),
  );
  const profile = {
    image: `localhost/agent-bootstrap/concierge@sha256:${"c".repeat(64)}`,
    memoryMiB: 2048,
    cpus: 2,
  };
  const config = {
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
  const models = {
    requested: "claude-requested",
    used: ["claude-requested", "claude-fallback"],
    fallbacks: [{ from: "claude-requested", to: "claude-fallback" }],
  };
  recordConciergeSecretTestPass(
    config,
    dir.path,
    "FIXTURE_TOKEN",
    profile,
    undefined,
    models,
  );
  assert.equal(
    hasConciergeSecretTestPass(config, dir.path, "FIXTURE_TOKEN", profile),
    true,
  );
  // A record without models still passes.
  recordConciergeSecretTestPass(config, other.path, "FIXTURE_TOKEN", profile);
  assert.equal(
    hasConciergeSecretTestPass(config, other.path, "FIXTURE_TOKEN", profile),
    true,
  );
});
