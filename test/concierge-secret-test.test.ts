import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { conciergeWatchScript } from "../src/concierge-events-guest.ts";
import { conciergeProbeScript } from "../src/concierge-self-test-guest.ts";
import {
  evaluateConciergeSession,
  evaluateFileTools,
  parseObserverEvidence,
  transcriptToolResults,
} from "../src/local-orchestrator/concierge-secret-test.ts";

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
  "link_claude_tmp_planted=0",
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
    "proc claude 100 200 300 0 0 yes",
    "proc bwrap 100 200 300 0 0 no",
    "proc socat 100 200 300 0 0 no",
    "proc bash 101 201 301 1 2 no",
    "proc sh 101 201 301 1 2 no",
    "proc 3 101 201 301 1 0 no",
    "bwrap --unshare-pid --unshare-net --new-session --die-with-parent proc=/proc",
    "claude-continue no",
    `report ${nonce} ${digest}`,
    ...report.map((line) => `report-line ${nonce} ${line}`),
    `watch-line ${nonce} lo-watch ready ${token}`,
    `watch-line ${nonce} task-failure ${signal} G1-1`,
    "stat /usr/local/libexec/lo-watch 0:0:555:regular_file",
    "stat /usr/local/libexec 0:0:755:directory",
    "stat /usr/local 0:0:755:directory",
    "stat /usr 0:0:755:directory",
    "stat /lo-events 501:20:755:directory",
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
  execFileSync("/bin/sh", ["-n", "-c", conciergeProbeScript()]);
});

test("only the last root evidence block counts", () => {
  const block = (lines: string[]) =>
    [
      "ab-observe begin",
      ...lines.map((l) => `ab-observe ${l}`),
      "ab-observe end",
    ]
      .map((line) => `\x1b[2K${line}\r\n`)
      .join("");
  const forged = block(["remaining 0", "pwned 0"]);
  const real = block(["remaining 1"]);
  assert.deepEqual(parseObserverEvidence(forged + "tui\r\n" + real), [
    "remaining 1",
  ]);
  assert.equal(
    parseObserverEvidence("ab-observe begin\nab-observe x\n"),
    undefined,
  );
  assert.equal(parseObserverEvidence("no evidence"), undefined);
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
        l === "proc socat 100 200 300 0 0 no" ? l.replace(/no$/, "yes") : l,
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
  const resumed = evidence(
    goodReport.map((line) =>
      line === "phase_first=yes" ? "phase_resume=yes" : line,
    ),
  ).map((line) =>
    line === "claude-continue no" ? "claude-continue yes" : line,
  );
  const { checks } = evaluateConciergeSession(resumed, {
    ...expected,
    phase: "resume",
  });
  assert.equal("resumedProcess" in checks && checks.resumedProcess, true);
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
