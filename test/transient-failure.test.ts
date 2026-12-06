import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SqliteAudit, type NetworkEvent } from "../src/audit.ts";
import {
  classifyTransientFailure,
  nextRetry,
  pauseForNetwork,
  probeNetworkPause,
  readTransientNetworkEvidence,
  type StageFailure,
} from "../src/transient-failure.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string) => {
    query(sql: string): { run(...bindings: string[]): unknown };
    close(): void;
  };
};

const end = Date.parse("2026-12-06T12:00:00.000Z");
const at = (ms: number) => new Date(ms).toISOString();
const invocationId = randomUUID();
const sandboxId = `bootstrap-${randomUUID()}`;
const identity = { invocationId, sandboxId };
const policyId = "a".repeat(64);
const failed = { outcome: "failed", timedOut: false };
const dnsInput = {
  ...identity,
  queryId: randomUUID(),
  decision: "allow",
  reasonCode: "allowlisted-host",
  qname: "provider.example",
  qtype: 1,
  policyId,
  protocol: "udp",
  responseCode: "SERVFAIL",
  answerIps: [],
} as const;
const dns = {
  ...dnsInput,
  phase: "dns",
  sequence: 1,
  recordedAt: at(end),
} as const satisfies NetworkEvent;

function classify(
  events: readonly NetworkEvent[],
  failure: StageFailure = failed,
) {
  return classifyTransientFailure(
    failure,
    { invocationId, gatewayQuarantined: false, events },
    end,
  );
}

test("classifies an allowed DNS SERVFAIL in the end window using only host evidence", () => {
  assert.deepEqual(classify([dns]), {
    kind: "network-transient",
    evidence: {
      servfail: 1,
      connectFailed: 0,
      idleTimeouts: 0,
      window: { fromMs: end - 30_000, toMs: end },
    },
  });
  const stderrOnly = { ...failed, stderr: "EAI_AGAIN provider.example" };
  const noMatch = { kind: "not-transient", reason: "no-network-failure" };
  assert.deepEqual(classify([], stderrOnly), noMatch);
  assert.deepEqual(
    classify([{ ...dns, decision: "deny", reasonCode: "dns-not-allowlisted" }]),
    noMatch,
  );
  assert.deepEqual(classify([{ ...dns, responseCode: "NXDOMAIN" }]), noMatch);
  assert.deepEqual(classify([{ ...dns, reasonCode: "public-https" }]), noMatch);
  assert.equal(
    classify([{ ...dns, reasonCode: "host-service" }]).kind,
    "network-transient",
  );
  assert.deepEqual(
    classify([{ ...dns, recordedAt: at(end - 30_001) }]),
    noMatch,
  );
  assert.deepEqual(classify([{ ...dns, recordedAt: at(end + 1) }]), noMatch);
});

test("excludes non-failures, coded failures, timeouts, and terminal failure classes", () => {
  const expected = { kind: "not-transient", reason: "ineligible-failure" };
  for (const mutation of [
    { outcome: "ok" },
    { outcome: "denied" },
    { outcome: "cancelled" },
    { runCode: "host-error" },
    { runCode: 0 },
    { timedOut: true },
    ...(
      [
        "auth",
        "usage-limit",
        "prompt-too-long",
        "max-turns",
        "credential-leak",
        "path-violation",
        "timeout",
        "overloaded",
        "rate-limited",
      ] as const
    ).map((failureClass) => ({ failureClass })),
  ])
    assert.deepEqual(
      classify([dns], { ...failed, ...mutation }),
      expected,
      JSON.stringify(mutation),
    );
  for (const failureClass of [undefined, "unknown", "exit-nonzero"] as const)
    assert.equal(
      classify([dns], { ...failed, failureClass }).kind,
      "network-transient",
    );
});

const decided = {
  ...identity,
  connectionId: randomUUID(),
  phase: "decided",
  protocol: "tcp",
  channel: "provider-egress",
  decision: "allow",
  reasonCode: "allowlisted-host",
  policyId,
  destinationIp: "1.2.3.4",
  destinationPort: 443,
  hostname: "provider.example",
  sequence: 2,
  recordedAt: at(end - 40_000),
} as const satisfies NetworkEvent;

const finished = {
  ...identity,
  connectionId: decided.connectionId,
  phase: "finished",
  protocol: "tcp",
  result: "connect-failed",
  endReason: "error",
  bytesSent: 0,
  bytesReceived: 0,
  durationMs: 40_000,
  sequence: 3,
  recordedAt: at(end - 2_000),
} as const satisfies NetworkEvent;

test("correlates provider failures with the earlier allow decision in the same sandbox", () => {
  for (const outcome of [
    finished,
    { ...finished, result: "timeout" as const },
  ]) {
    assert.deepEqual(classify([decided, outcome]), {
      kind: "network-transient",
      evidence: {
        servfail: 0,
        connectFailed: 1,
        idleTimeouts: 0,
        window: { fromMs: end - 30_000, toMs: end },
      },
    });
  }
  for (const events of [
    [{ ...decided, channel: "egress" as const }, finished],
    [
      {
        ...decided,
        decision: "deny" as const,
        reasonCode: "not-allowlisted" as const,
      },
      finished,
    ],
    [decided, { ...finished, recordedAt: at(end - 30_001) }],
    [decided, { ...finished, result: "refused" as const }],
    [
      decided,
      {
        ...finished,
        result: "connected" as const,
        endReason: "upstream-closed" as const,
      },
    ],
  ])
    assert.deepEqual(classify(events), {
      kind: "not-transient",
      reason: "no-network-failure",
    });
});

test("idle timeouts alone do not establish a transient network failure", () => {
  for (const result of ["connected", "timeout"] as const) {
    const idle = { ...finished, result, endReason: "idle-timeout" } as const;
    assert.deepEqual(classify([decided, idle]), {
      kind: "not-transient",
      reason: "no-network-failure",
    });
    assert.deepEqual(classify([dns, decided, idle]), {
      kind: "network-transient",
      evidence: {
        servfail: 1,
        connectFailed: 0,
        idleTimeouts: 1,
        window: { fromMs: end - 30_000, toMs: end },
      },
    });
  }
});

test("quarantine, mismatched invocation, and unreadable evidence fail closed", () => {
  const quarantined = { kind: "not-transient", reason: "gateway-quarantined" };
  assert.deepEqual(
    classifyTransientFailure(
      failed,
      { invocationId, gatewayQuarantined: true, events: [dns] },
      end,
    ),
    quarantined,
  );
  assert.deepEqual(
    classify([dns, { ...finished, endReason: "audit-failure" }]),
    quarantined,
  );
  const unreadable = { kind: "not-transient", reason: "audit-unreadable" };
  assert.deepEqual(classify([dns, finished]), unreadable);
  assert.deepEqual(
    classify([
      dns,
      decided,
      { ...finished, sandboxId: `bootstrap-${randomUUID()}` },
    ]),
    unreadable,
  );
  assert.deepEqual(
    classifyTransientFailure(failed, undefined, end),
    unreadable,
  );
  assert.deepEqual(
    classifyTransientFailure(
      failed,
      { invocationId, gatewayQuarantined: undefined, events: [dns] },
      end,
    ),
    unreadable,
  );
  assert.deepEqual(
    classify([{ ...dns, invocationId: randomUUID() }]),
    unreadable,
  );
  assert.deepEqual(classify([{ ...dns, recordedAt: "invalid" }]), unreadable);
});

function auditFixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "transient-audit-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "audit.sqlite");
}

test("reads one invocation from a real read-only audit database", (t) => {
  const filename = auditFixture(t);
  const writer = new SqliteAudit(filename);
  t.after(() => writer.close());
  writer.appendDnsQuery(dnsInput);
  writer.appendDnsQuery({ ...dnsInput, invocationId: randomUUID() });
  const audit = new SqliteAudit(filename, { readonly: true });
  try {
    const evidence = readTransientNetworkEvidence(audit, invocationId, false);
    assert.equal(evidence?.events.length, 1);
    assert.equal(
      classifyTransientFailure(failed, evidence, Date.now()).kind,
      "network-transient",
    );
    assert.deepEqual(
      readTransientNetworkEvidence(audit, randomUUID(), false)?.events,
      [],
    );
  } finally {
    audit.close();
  }
});

test("missing and closed audits supply no retry evidence", (t) => {
  assert.equal(
    readTransientNetworkEvidence(undefined, invocationId, false),
    undefined,
  );
  const audit = new SqliteAudit(auditFixture(t));
  audit.close();
  assert.equal(
    readTransientNetworkEvidence(audit, invocationId, false),
    undefined,
  );
});

test("reads failures in a bounded audit tail and retrieves an older decision", (t) => {
  const audit = new SqliteAudit(auditFixture(t));
  t.after(() => audit.close());
  const {
    sequence: _sequence,
    recordedAt: _recordedAt,
    phase: _phase,
    protocol: _protocol,
    ...grant
  } = decided;
  const {
    sequence: _finishSequence,
    recordedAt: _finishAt,
    phase: _finishPhase,
    protocol: _finishProtocol,
    ...outcome
  } = finished;
  const noFailure = { ...dnsInput, responseCode: "NOERROR" } as const;
  try {
    t.mock.timers.enable({ apis: ["Date"], now: end - 40_000 });
    audit.appendNetwork(grant);
    for (let i = 0; i < 1024; i++)
      audit.appendDnsQuery({ ...noFailure, queryId: randomUUID() });
    t.mock.timers.setTime(end - 2_000);
    audit.appendNetworkFinished(outcome);
    const evidence = readTransientNetworkEvidence(audit, invocationId, false);
    assert.equal(evidence?.events.length, 1025);
    assert.deepEqual(classifyTransientFailure(failed, evidence, end), {
      kind: "network-transient",
      evidence: {
        servfail: 0,
        connectFailed: 1,
        idleTimeouts: 0,
        window: { fromMs: end - 30_000, toMs: end },
      },
    });
    assert.deepEqual(classifyTransientFailure(failed, evidence, end - 10_000), {
      kind: "not-transient",
      reason: "audit-unreadable",
    });

    const quarantinedId = randomUUID();
    t.mock.timers.setTime(end - 40_000);
    audit.appendNetwork({ ...grant, invocationId: quarantinedId });
    for (let i = 0; i < 1024; i++)
      audit.appendDnsQuery({
        ...noFailure,
        invocationId: quarantinedId,
        queryId: randomUUID(),
      });
    t.mock.timers.setTime(end - 2_000);
    audit.appendNetworkFinished({
      ...outcome,
      invocationId: quarantinedId,
      endReason: "audit-failure",
    });
    assert.deepEqual(
      classifyTransientFailure(
        failed,
        readTransientNetworkEvidence(audit, quarantinedId, false),
        end,
      ),
      { kind: "not-transient", reason: "gateway-quarantined" },
    );
  } finally {
    t.mock.timers.reset();
  }
});

test("an orphan finish in the audit window invalidates even good DNS evidence", (t) => {
  const filename = auditFixture(t);
  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  const raw = new Database(filename);
  try {
    raw
      .query(
        `INSERT INTO network_events (
      recorded_at, invocation_id, sandbox_id, flow_id, phase, protocol,
      result, end_reason, bytes_sent, bytes_received, duration_ms
    ) VALUES (?, ?, ?, ?, 'finished', 'tcp', 'connect-failed', 'error', 0, 0, 0)`,
      )
      .run(at(end), invocationId, sandboxId, randomUUID());
    t.mock.timers.enable({ apis: ["Date"], now: end });
    audit.appendDnsQuery(dnsInput);
    const evidence = readTransientNetworkEvidence(audit, invocationId, false);
    assert.equal(evidence?.events.length, 2);
    assert.deepEqual(classifyTransientFailure(failed, evidence, end), {
      kind: "not-transient",
      reason: "audit-unreadable",
    });
  } finally {
    raw.close();
    t.mock.timers.reset();
  }
});

test("retry policy schedules two waits and caps cumulative waiting across stages", () => {
  assert.deepEqual(nextRetry({ stageRetries: 0, totalWaitMs: 0 }, 100), {
    waitMs: 30_000,
    retryAt: 30_100,
  });
  assert.deepEqual(nextRetry({ stageRetries: 1, totalWaitMs: 480_000 }, 100), {
    waitMs: 120_000,
    retryAt: 120_100,
  });
  assert.equal(nextRetry({ stageRetries: 1, totalWaitMs: 480_001 }, 100), null);
  assert.equal(nextRetry({ stageRetries: 2, totalWaitMs: 150_000 }, 100), null);
});

test("the host pause waits for a successful probe and doubles failed probe delays up to ten minutes", async () => {
  let state = pauseForNetwork(0);
  assert.deepEqual(state, { waitMs: 15_000, probeAt: 15_000 });
  assert.equal(
    await probeNetworkPause(state, 14_999, () =>
      assert.fail("probe too early"),
    ),
    state,
  );
  for (const waitMs of [
    30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000,
  ]) {
    const now: number = state.probeAt;
    const next = await probeNetworkPause(state, now, () => false);
    assert.deepEqual(next, { waitMs, probeAt: now + waitMs });
    assert.ok(next);
    state = next;
  }
  assert.deepEqual(
    await probeNetworkPause(state, state.probeAt, () => {
      throw new Error("DNS unavailable");
    }),
    pauseForNetwork(state.probeAt, state),
  );
  assert.equal(
    await probeNetworkPause(state, state.probeAt, async () => true),
    null,
  );
});

test("network pause helpers reject non-finite timestamps before probing", async () => {
  for (const now of [NaN, Infinity, -Infinity]) {
    assert.throws(() => pauseForNetwork(now), RangeError);
    await assert.rejects(
      probeNetworkPause(pauseForNetwork(0), now, () =>
        assert.fail("invalid time must not reach the probe"),
      ),
      RangeError,
    );
  }
});
