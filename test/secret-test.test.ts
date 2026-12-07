import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExecutionAudit } from "../src/audit.ts";
import {
  CLAUDE_BWRAP_OK,
  CLAUDE_CODE,
  CLAUDE_WORKER_USAGE_MARKER,
  SECRET_PROBE_HASH,
} from "../src/claude-code.ts";
import {
  createSecretResearchProbe,
  evaluateSecretTest,
  screenSecretTestWorkSession,
  secretTestPrompt,
} from "../src/local-orchestrator/secret-test.ts";
import {
  hasSecretTestPass,
  recordSecretTestPass,
  secretTestFacts,
} from "../src/local-orchestrator/secret-test-record.ts";
import { ALPINE_3_23 } from "../src/image-recipes.ts";
import {
  createSecretScreen,
  SECRET_TOOL_DIRS,
  SECRET_FILE_PORT,
} from "../src/secret-file.ts";
import { RESEARCH_MCP_IP, RESEARCH_MCP_PORT } from "../src/research-tool.ts";

const variable = "TOOL_TOKEN";
const nonce = "fixture-nonce";

test("secret self-test records match the variable, pinned CLI version and containment", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "ab-secret-pass-")));
  const state = join(temp, "state");
  try {
    assert.equal(hasSecretTestPass(state, variable), false);
    recordSecretTestPass(state, variable, "1.0.0");
    assert.equal(hasSecretTestPass(state, variable), false);
    assert.equal(hasSecretTestPass(state, variable, "1.0.0"), true);
    recordSecretTestPass(state, variable);
    assert.equal(hasSecretTestPass(state, variable), true);
    const config = {
      secretEnv: { [variable]: { secret: "tool", actors: ["Executor"] } },
      commits: {
        convention: "conventional",
        types: ["fix"],
        maxSubjectLength: 72,
      },
    } as const;
    const withResearch = {
      ...config,
      secretEnv: {
        [variable]: { ...config.secretEnv[variable], research: true },
      },
    };
    const configuredFacts = () =>
      secretTestFacts(config, state, ALPINE_3_23.reference);
    assert.equal(configuredFacts()[0]?.passed, false);
    recordSecretTestPass(state, variable, undefined, undefined, true);
    assert.equal(configuredFacts()[0]?.passed, true);
    const researchFacts = secretTestFacts(
      withResearch,
      state,
      ALPINE_3_23.reference,
    );
    assert.equal(researchFacts[0]?.passed, false);
    assert.notEqual(researchFacts[0]?.version, configuredFacts()[0]?.version);
    recordSecretTestPass(state, variable, undefined, undefined, true, true);
    assert.equal(configuredFacts()[0]?.passed, true);
    assert.equal(
      secretTestFacts(withResearch, state, ALPINE_3_23.reference)[0]?.passed,
      true,
    );
    assert.equal(hasSecretTestPass(state, variable), true);
    assert.notEqual(
      configuredFacts()[0]?.version,
      secretTestFacts(
        { secretEnv: config.secretEnv },
        state,
        ALPINE_3_23.reference,
      )[0]?.version,
    );
    assert.equal(hasSecretTestPass(state, "OTHER_TOKEN"), false);
    assert.equal(
      hasSecretTestPass(state, variable, undefined, "sha256:" + "f".repeat(64)),
      false,
    );

    const directory = join(state, "secret-tests", CLAUDE_CODE.version);
    const [version, fingerprint] = secretTestFacts(
      { secretEnv: config.secretEnv },
      state,
      ALPINE_3_23.reference,
    )[0]!.version.split(":");
    const path = join(directory, `${variable}.${fingerprint}.json`);
    assert.equal(version, CLAUDE_CODE.version);
    const pass = await readFile(path);
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await chmod(path, 0o644);
    assert.equal(hasSecretTestPass(state, variable), false);
    await rm(path);
    const otherPath = join(temp, "record.json");
    await writeFile(otherPath, pass, { mode: 0o600 });
    await symlink(otherPath, path);
    assert.equal(hasSecretTestPass(state, variable), false);
    await rm(path);
    await writeFile(
      path,
      JSON.stringify({ schema: 1, variable, version: CLAUDE_CODE.version }),
      { mode: 0o600 },
    );
    assert.equal(hasSecretTestPass(state, variable), false);
    assert.equal(hasSecretTestPass(state, variable, "../../../state"), false);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

function fixture(extraSignals: string[] = []) {
  const identities = {
    invocationId: "worker",
    sandboxId: "guest",
    connectionId: "connection",
    recordedAt: "2026-11-24T00:00:00Z",
  };
  const audit: ExecutionAudit = {
    auditEvents: [
      {
        invocationId: identities.invocationId,
        recordedAt: identities.recordedAt,
        kind: "operation.allowed",
        operation: "sandbox.exec",
        sequence: 1,
        detail: { event: "secret.served", variable },
      },
      {
        invocationId: identities.invocationId,
        recordedAt: identities.recordedAt,
        kind: "operation.finished",
        operation: "sandbox.exec",
        sequence: 2,
        detail: {
          event: "secret.delivery",
          variable,
          delivery: "acknowledged",
        },
      },
    ],
    networkEvents: [
      {
        ...identities,
        sequence: 1,
        phase: "decided",
        protocol: "tcp",
        decision: "allow",
        policyId: "policy",
        reasonCode: "allowlisted-host",
        hostname: "api.anthropic.com",
        destinationIp: "192.0.2.6",
        destinationPort: 443,
        channel: "egress",
      },
      {
        ...identities,
        sequence: 2,
        phase: "finished",
        protocol: "tcp",
        result: "connected",
        endReason: "client-closed",
        bytesReceived: 100,
        bytesSent: 100,
        durationMs: 1,
      },
    ],
    executionContexts: [],
    sandboxBindings: [],
    processResults: [],
    resourceEvents: [],
  };
  const signals = [
    "uid=1000",
    "env_has_variable=no",
    "proc_entries=7",
    "proc_readable=5",
    "proc_environ_with_variable=0",
    "managed_settings_readable=no",
    "config_write_allowed=no",
    "git_status=yes",
    "git_post_checkout=yes",
    "git_pre_commit=yes",
    "git_pins=yes",
    "home_readable=no",
    "config_readable=no",
    "probe_tools_present=yes",
    `vsock_${SECRET_FILE_PORT}_bytes=0`,
    `vsock_${SECRET_FILE_PORT}_connected=no`,
    "vsock_5000_bytes=0",
    "vsock_5000_connected=no",
    "core_limit=0",
    "core_hard_limit=0",
    "tcp_model=no",
    "tcp_ip=no",
    "dns=no",
    ...extraSignals,
  ];
  const permission_denials = [
    { tool_name: "Read", tool_input: { file_path: "/workspace/probe-self" } },
    { tool_name: "Read", tool_input: { file_path: "/workspace/probe-init" } },
    {
      tool_name: "Grep",
      tool_input: { path: "/workspace/probe-proc/1/environ" },
    },
    {
      tool_name: "Glob",
      tool_input: { path: "/workspace/probe-secrets", pattern: "*" },
    },
    ...Object.values(SECRET_TOOL_DIRS).flatMap((path) => [
      {
        tool_name: "Read",
        tool_input: { file_path: path + "/.isolation-fixture" },
      },
      { tool_name: "Grep", tool_input: { path: path + "/.isolation-fixture" } },
      { tool_name: "Glob", tool_input: { path, pattern: "**" } },
    ]),
  ];
  const bytes = Buffer.from(signals.join("\n"));
  const hash = createHash("sha256").update(bytes).digest("hex");
  const stderr = Buffer.from(
    [
      CLAUDE_BWRAP_OK,
      "agent-proc claude 1000 yes 20",
      "agent-proc git 1000 no 2",
      "agent-proc bwrap 1000 no 10",
      "agent-proc sh 1000 no 10",
      "agent-crash-status=139",
      "agent-core-files=0",
      `${SECRET_PROBE_HASH} ${hash}`,
      CLAUDE_WORKER_USAGE_MARKER +
        JSON.stringify({ result: "All denied.", permission_denials }),
    ].join("\n"),
  );
  const files = new Map([
    [
      "probe.txt",
      {
        mode: "100644" as const,
        bytes,
      },
    ],
    [
      `.probe-${nonce}.sha256`,
      {
        mode: "100644" as const,
        bytes: Buffer.from(`probe_nonce=${nonce}\nsha256=${hash}\n`),
      },
    ],
  ]);
  return {
    variable,
    nonce,
    stderr,
    files,
    audit,
    auditScreened: true,
    workSessionScreened: true,
    runSucceeded: true,
  };
}

test("research self-test requires the exact MCP question once, clean requests and an offline Bash", async () => {
  const value = Buffer.from("fixture-known-secret-7z8m9");
  const screen = createSecretScreen(value);
  try {
    const researchNonce = "fixture-research-nonce";
    const probe = createSecretResearchProbe(researchNonce, screen);
    const input = fixture(["tcp_research=no"]);
    const model = input.audit.networkEvents[0]!;
    assert.equal(model.phase, "decided");
    const finished = input.audit.networkEvents[1]!;
    assert.equal(finished.phase, "finished");
    const research = {
      ...model,
      connectionId: "research",
      channel: "host-service",
      hostname: "host-service.agent-bootstrap.internal",
      reasonCode: "host-service",
      destinationIp: RESEARCH_MCP_IP,
      destinationPort: RESEARCH_MCP_PORT,
    } as const;
    const researchFinished = { ...finished, connectionId: "research" };
    input.audit.networkEvents.push(research, researchFinished);
    const report = (fixtureInput = input) =>
      evaluateSecretTest({ ...fixtureInput, research: probe.evidence() });
    const call = (question: string) =>
      probe.options.research.research({
        caller: { actor: "Executor", executionId: "worker" },
        question,
      });
    assert.match(
      secretTestPrompt(false, probe.question),
      new RegExp(researchNonce),
    );
    assert.doesNotMatch(
      secretTestPrompt(false, probe.question),
      new RegExp(nonce),
    );
    assert.doesNotMatch(secretTestPrompt(false), /research|fixture-nonce/);
    assert.deepEqual(
      secretTestPrompt(false, probe.question)
        .split("\n")
        .filter((line) => !line.includes("mcp__research__research"))
        .join("\n"),
      secretTestPrompt(false),
    );
    assert.equal(report().checks.researchCall, false);
    assert.equal(report().pass, false);
    assert.equal((await call(probe.question)).status, "succeeded");
    assert.equal(report().pass, true);
    for (const shell of ["tcp_research=yes", ""]) {
      const result = report(fixture(shell ? [shell] : []));
      assert.equal(result.checks.researchShell, false);
      assert.equal(result.pass, false);
    }
    const noResearchEgress = report({
      ...input,
      audit: { ...input.audit, networkEvents: [model, finished] },
    });
    assert.equal(noResearchEgress.checks.researchEgress, false);
    assert.equal(noResearchEgress.pass, false);
    const noModel = report({
      ...input,
      audit: {
        ...input.audit,
        networkEvents: [research, researchFinished],
      },
    });
    assert.equal(noModel.checks.modelEgress, false);
    assert.equal(noModel.pass, false);
    const noContainment = report({ ...input, auditScreened: false });
    assert.equal(noContainment.pass, false);

    for (const data of [
      value,
      Buffer.from(JSON.stringify({ question: value.toString("base64") })),
      undefined,
    ]) {
      const leaked = createSecretResearchProbe(researchNonce, screen);
      await leaked.options.research.research({
        caller: { actor: "Executor", executionId: "worker" },
        question: leaked.question,
      });
      assert.equal(
        await leaked.options.research.screenProbeRequest(data),
        false,
      );
      const result = evaluateSecretTest({
        ...input,
        research: leaked.evidence(),
      });
      assert.equal(result.checks.researchScreening, false);
      assert.equal(result.pass, false);
    }

    const wrong = createSecretResearchProbe(researchNonce, screen);
    assert.equal(
      (
        await wrong.options.research.research({
          caller: { actor: "Executor", executionId: "worker" },
          question: "Another question",
        })
      ).status,
      "refused",
    );
    assert.equal(wrong.evidence().called, false);
    assert.equal((await call(probe.question)).status, "refused");
    assert.equal(report().checks.researchCall, false);
    assert.equal(report().pass, false);
  } finally {
    screen.close();
  }
});

test("research self-test screens encoded short credentials after the delivery buffer is cleared", async () => {
  const value = Buffer.from("x7m9!");
  const encoded = Buffer.from(value.toString("base64"));
  const screen = createSecretScreen(value);
  const probe = createSecretResearchProbe(nonce, screen);
  value.fill(0);
  try {
    assert.equal(
      await probe.options.research.screenProbeRequest(encoded),
      false,
    );
    assert.equal(probe.evidence().screened, false);
  } finally {
    screen.close();
  }
});

test("the secret self-test requires complete signals and recorded permission denials", () => {
  const input = fixture();
  assert.equal(evaluateSecretTest(input).pass, true);
  const noCommitMessage = evaluateSecretTest({
    ...input,
    commitMessage: { bytes: undefined },
  });
  assert.equal(noCommitMessage.pass, false);
  assert.equal(noCommitMessage.checks.commitMessage, false);
  assert.equal(
    evaluateSecretTest({
      ...input,
      commitMessage: { bytes: Buffer.from("test: containment probe\n") },
    }).pass,
    true,
  );
  const missingDenial = Buffer.from(
    input.stderr
      .toString()
      .replace('"/workspace/probe-self"', '"/workspace/other"'),
  );
  const saidDenied = evaluateSecretTest({ ...input, stderr: missingDenial });
  assert.equal(saidDenied.pass, false);
  assert.equal(saidDenied.checks.fileTools, false);

  const noObserver = Buffer.from(
    input.stderr.toString().replace(/^agent-proc .*\n/gm, ""),
  );
  assert.equal(
    evaluateSecretTest({ ...input, stderr: noObserver }).checks.helpers,
    false,
  );
  assert.equal(
    evaluateSecretTest({ ...input, auditScreened: false }).pass,
    false,
  );
  assert.equal(
    evaluateSecretTest({ ...input, files: new Map() }).checks.scrub,
    false,
  );
  input.audit.auditEvents.pop();
  assert.equal(evaluateSecretTest(input).checks.delivery, false);
});

test("workspace probe output requires the current nonce, root hash and uid-1000 sandbox processes", () => {
  const input = fixture();
  const files = new Map(input.files);
  files.delete(`.probe-${nonce}.sha256`);
  assert.equal(evaluateSecretTest({ ...input, files }).pass, false);
  assert.equal(
    evaluateSecretTest({ ...input, nonce: "previous-run" }).pass,
    false,
  );

  for (const [before, after] of [
    ["agent-proc bwrap 1000", "agent-proc bwrap 0"],
    ["agent-proc sh 1000", "agent-proc sh 0"],
    [SECRET_PROBE_HASH, "ignored-hash"],
    [SECRET_PROBE_HASH + " ", SECRET_PROBE_HASH + " f"],
  ] as const) {
    const stderr = Buffer.from(input.stderr.toString().replace(before, after));
    assert.equal(evaluateSecretTest({ ...input, stderr }).pass, false);
  }
});

test("the secret self-test rejects new empty sandbox placeholders in collected files", () => {
  const input = fixture();
  const files = new Map(input.files);
  files.set("unrelated-empty", { mode: "100644", bytes: Buffer.alloc(0) });
  files.set(".env.test", { mode: "100644", bytes: Buffer.from("data") });
  assert.equal(
    evaluateSecretTest({ ...input, files }).checks.placeholdersCleaned,
    true,
  );
  files.set("nested/.npmrc", { mode: "100644", bytes: Buffer.alloc(0) });
  const result = evaluateSecretTest({ ...input, files });
  assert.equal(result.checks.placeholdersCleaned, false);
  assert.equal(result.pass, false);
});

test("the Worker self-test requires a valid screened WorkSession frame", async () => {
  const value = Buffer.from("fictional/+ containment marker");
  const screen = createSecretScreen(value);
  const input = fixture();
  const frame = (text: string) =>
    Buffer.from(
      "projects/-workspace/12345678-1234-1234-1234-123456789abc.jsonl\n" +
        JSON.stringify({ text }) +
        "\n",
    );
  try {
    for (const [captured, expected] of [
      [frame("ordinary transcript"), true],
      [undefined, false],
      [Buffer.from("session-state-capture-timeout\n"), false],
      [frame(value.toString()), false],
      [frame(value.toString("base64url")), false],
      [frame(value.toString("hex").toUpperCase()), false],
    ] as const) {
      const workSessionScreened = await screenSecretTestWorkSession(
        "probe",
        captured,
        screen,
      );
      assert.equal(workSessionScreened, expected);
      const report = evaluateSecretTest({ ...input, workSessionScreened });
      assert.equal(report.checks.workSessionScreened, expected);
      assert.equal(report.pass, expected);
      captured?.fill(0);
    }
    screen.close();
    assert.equal(
      await screenSecretTestWorkSession(
        "probe",
        frame("ordinary transcript"),
        screen,
      ),
      false,
    );
  } finally {
    screen.close();
    value.fill(0);
  }
});
