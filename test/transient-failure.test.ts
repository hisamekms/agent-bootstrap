import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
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
      ] as const
    ).map((failureClass) => ({ failureClass })),
  ])
    assert.deepEqual(
      classify([dns], { ...failed, ...mutation }),
      expected,
      JSON.stringify(mutation),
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
    {
      ...finished,
      result: "timeout" as const,
      endReason: "idle-timeout" as const,
    },
    {
      ...finished,
      result: "connected" as const,
      endReason: "idle-timeout" as const,
    },
  ]) {
    assert.deepEqual(classify([decided, outcome]), {
      kind: "network-transient",
      evidence: {
        servfail: 0,
        connectFailed: outcome.endReason === "idle-timeout" ? 0 : 1,
        idleTimeouts: outcome.endReason === "idle-timeout" ? 1 : 0,
        window: { fromMs: end - 30_000, toMs: end },
      },
    });
  }
  for (const events of [
    [finished],
    [{ ...decided, channel: "egress" as const }, finished],
    [
      {
        ...decided,
        decision: "deny" as const,
        reasonCode: "not-allowlisted" as const,
      },
      finished,
    ],
    [decided, { ...finished, sandboxId: `bootstrap-${randomUUID()}` }],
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

test("missing, closed, and over-limit audits supply no retry evidence", (t) => {
  assert.equal(
    readTransientNetworkEvidence(undefined, invocationId, false),
    undefined,
  );
  const audit = new SqliteAudit(auditFixture(t));
  try {
    for (let i = 0; i < 1024; i++)
      audit.appendDnsQuery({ ...dnsInput, queryId: randomUUID() });
    assert.equal(
      readTransientNetworkEvidence(audit, invocationId, false)?.events.length,
      1024,
    );
    audit.appendDnsQuery(dnsInput);
    assert.equal(
      readTransientNetworkEvidence(audit, invocationId, false),
      undefined,
    );
  } finally {
    audit.close();
  }
  assert.equal(
    readTransientNetworkEvidence(audit, invocationId, false),
    undefined,
  );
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
