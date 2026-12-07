import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  AuditStoreError,
  SqliteAudit,
  auditSchemaSql,
  type AuditInput,
  type AuditSequenceWatermark,
  type DnsQueryInput,
  type NetworkFinishedInput,
  type NetworkInput,
  type SandboxBindingInput,
} from "../src/audit.ts";

import { exportAuditChecked } from "../src/audit-export.ts";

interface Db {
  exec(sql: string): unknown;
  query(sql: string): {
    get(...bindings: (string | number)[]): Record<string, unknown> | null;
    run(...bindings: (string | number)[]): unknown;
  };
  close(): void;
}
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (filename: string, options: { create: boolean }) => Db;
};

const digest = "a".repeat(64);
const traceparent = "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01";
const invocationId = randomUUID();
const sandboxId = `bootstrap-${randomUUID()}`;

function fixture(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "bootstrap-audit-v5-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "audit.sqlite");
}

function legacy(
  filename: string,
  version: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12,
): void {
  const db = new Database(filename, { create: true });
  try {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("BEGIN IMMEDIATE");
    for (const sql of auditSchemaSql(version)) db.exec(sql);
    db.exec(
      `PRAGMA application_id=${0x41424731}; PRAGMA user_version=${version}; COMMIT`,
    );
  } finally {
    db.close();
  }
}

function withDb<T>(filename: string, work: (db: Db) => T): T {
  const db = new Database(filename, { create: false });
  try {
    return work(db);
  } finally {
    db.close();
  }
}

function errorCode(code: string) {
  return (error: unknown) =>
    error instanceof AuditStoreError && error.code === code;
}

const started = { invocationId, kind: "invocation.started" } as const;
const context = {
  executionId: invocationId,
  sessionId: randomUUID(),
  retryOfExecutionId: randomUUID(),
  correlationId: randomUUID(),
  traceContext: { traceparent, tracestate: "solver=sampled" },
  attributes: { suite: "local", ratio: 0.5, sampled: true },
};
const binding: SandboxBindingInput = {
  invocationId,
  sandboxId,
  runtimeKind: "microsandbox",
  egressMode: "gateway",
  netRuleDigest: digest,
  gatewayPolicyId: digest,
  gatewayPolicyDigest: digest,
};
const processResult = {
  invocationId,
  operation: "sandbox.exec",
  exitCode: 17,
  signal: null,
  guestReported: true,
} as const;
const network = {
  invocationId,
  sandboxId,
  connectionId: randomUUID(),
  channel: "provider-egress",
  destinationIp: "2001:db8::1",
  destinationPort: 443,
  hostname: "provider.example",
  decision: "allow",
  reasonCode: "allowlisted-host",
  policyId: digest,
} as const satisfies NetworkInput;
const finished = {
  invocationId,
  sandboxId,
  connectionId: network.connectionId,
  result: "connected",
  endReason: "upstream-closed",
  bytesSent: Number.MAX_SAFE_INTEGER,
  bytesReceived: 42,
  durationMs: 12.5,
} as const satisfies NetworkFinishedInput;
const resource = { invocationId, sandboxId, kind: "timed-out" } as const;
const dns = {
  invocationId,
  sandboxId,
  queryId: randomUUID(),
  qname: "provider.example",
  qtype: 28,
  protocol: "udp",
  decision: "allow",
  reasonCode: "allowlisted-host",
  policyId: digest,
  answerIps: ["2001:db8::1"],
  responseCode: "NOERROR",
} as const satisfies DnsQueryInput;
const claim = {
  taskId: randomUUID(),
  requestKind: "integration",
  keyDigest: digest,
  fingerprint: digest,
} as const;

function v5Appends(audit: SqliteAudit): (() => void)[] {
  return [
    () => audit.appendExecutionContext(context),
    () => audit.appendSandboxBinding(binding),
    () => audit.appendProcessResult(processResult),
    () => audit.appendNetwork(network),
    () => audit.appendNetworkFinished(finished),
    () => audit.appendDnsQuery(dns),
    () => audit.appendResourceEvent(resource),
  ];
}

test("fresh v12 stores and reopens every kind of evidence", async (t) => {
  const filename = fixture(t);
  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  assert.equal(audit.schemaVersion, 13);
  assert.equal(audit.isV5Writable, true);
  audit.append(started);
  audit.claimRequest(claim);
  for (const append of v5Appends(audit)) append();
  const failedCreate = {
    invocationId,
    kind: "operation.finished",
    operation: "sandbox.create",
    outcome: "failed",
    detail: { code: "invalid-input" },
  } as const;
  for (const detail of [
    { code: "bad code" },
    { code: "x".repeat(49) },
    { code: "invalid-input", extra: true },
  ])
    assert.throws(
      () => audit.append({ ...failedCreate, detail }),
      errorCode("invalid-event"),
    );
  audit.append(failedCreate);
  audit.close();

  withDb(filename, (db) => {
    assert.equal(db.query("PRAGMA user_version").get()?.user_version, 13);
    assert.equal(
      db
        .query("SELECT response_code FROM network_events WHERE phase = 'dns'")
        .get()?.response_code,
      dns.responseCode,
    );
    assert.equal(db.query("PRAGMA journal_mode").get()?.journal_mode, "wal");
    assert.equal(db.query("PRAGMA quick_check").get()?.quick_check, "ok");
  });
  // Both constructors also assert WAL and synchronous=FULL on their own connection.
  const reader = new SqliteAudit(filename, { readonly: true });
  t.after(() => reader.close());
  assert.equal(reader.isV5Writable, false);
  assert.throws(() => reader.appendDnsQuery(dns), errorCode("read-only"));

  const execution = reader.readExecution(invocationId);
  assert.deepEqual(execution.auditEvents, reader.read(invocationId));
  const data = <T extends { sequence: number; recordedAt: string }>(
    rows: T[],
  ) =>
    rows.map(({ sequence, recordedAt, ...fields }) => {
      assert.ok(sequence > 0);
      assert.equal(new Date(recordedAt).toISOString(), recordedAt);
      return fields;
    });
  assert.deepEqual(data(execution.auditEvents).at(-1), failedCreate);
  const projected: {
    action: string;
    phase: string;
    result: string;
    attributes: { code?: string };
  }[] = [];
  await exportAuditChecked(
    filename,
    join(realpathSync(dirname(filename)), "observability"),
    async (batch) => {
      projected.push(...batch.split("\n").map((line) => JSON.parse(line)));
    },
  );
  assert.ok(
    projected.some(
      ({ action, phase, result, attributes }) =>
        action === "sandbox.create" &&
        phase === "outcome" &&
        result === "failed" &&
        attributes.code === "invalid-input",
    ),
  );
  assert.deepEqual(data(execution.executionContexts), [
    { ...context, traceContext: { traceparent } },
  ]);
  assert.deepEqual(data(execution.sandboxBindings), [binding]);
  assert.deepEqual(data(execution.processResults), [processResult]);
  assert.deepEqual(data(execution.resourceEvents), [resource]);
  const {
    decision: _decision,
    policyId: _policy,
    reasonCode: _reason,
    ...requested
  } = network;
  assert.deepEqual(data(execution.networkEvents), [
    { ...requested, phase: "requested", protocol: "tcp" },
    { ...network, phase: "decided", protocol: "tcp" },
    { ...finished, phase: "finished", protocol: "tcp" },
    { ...dns, phase: "dns" },
  ]);
  assert.equal(
    execution.networkEvents[1]?.sequence,
    execution.networkEvents[0]!.sequence + 1,
  );
  assert.equal(
    execution.networkEvents[1]?.recordedAt,
    execution.networkEvents[0]?.recordedAt,
  );
  assert.deepEqual(reader.incompleteNetwork(invocationId), []);
  assert.ok(
    Object.values(reader.readExecution(randomUUID())).every(
      (rows) => rows.length === 0,
    ),
  );
});

test("v8 DNS rows keep their history when v9 starts recording response codes", (t) => {
  const filename = fixture(t);
  legacy(filename, 8);
  withDb(filename, (db) => {
    db.query(
      `
      INSERT INTO network_events
        (recorded_at, invocation_id, sandbox_id, flow_id, phase, protocol,
          hostname, decision, policy_id, reason_code, qtype, answer_ips)
      VALUES (?, ?, ?, ?, 'dns', 'udp', ?, 'allow', ?, 'allowlisted-host', 28, '[]')
    `,
    ).run(
      new Date().toISOString(),
      invocationId,
      sandboxId,
      dns.queryId,
      dns.qname,
      digest,
    );
  });
  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  audit.appendDnsQuery({
    ...dns,
    queryId: randomUUID(),
    answerIps: [],
    responseCode: "NOERROR",
  });
  audit.close();
  const reader = new SqliteAudit(filename, { readonly: true });
  t.after(() => reader.close());
  assert.deepEqual(
    reader
      .readExecution(invocationId)
      .networkEvents.map((row) =>
        row.phase === "dns" ? [row.answerIps, row.responseCode] : row.phase,
      ),
    [
      [[], undefined],
      [[], "NOERROR"],
    ],
  );
});

test("export watermarks resume independently for each execution table", (t) => {
  const audit = new SqliteAudit(fixture(t));
  t.after(() => audit.close());
  audit.append(started);
  audit.appendNetwork(network);
  audit.appendExecutionContext(context);
  audit.claimRequest(claim);
  const records = audit.readSince({});
  assert.deepEqual(
    records.map(({ table, sequence }) => [table, sequence]),
    [
      ["audit_events", 1],
      ["execution_contexts", 1],
      ["network_events", 1],
      ["network_events", 2],
    ],
  );
  const watermark: AuditSequenceWatermark = {
    audit_events: 1,
    execution_contexts: 1,
    network_events: 2,
  };
  assert.deepEqual(audit.readSince(watermark), []);
  audit.appendNetworkFinished(finished);
  audit.appendDnsQuery(dns);
  audit.appendResourceEvent(resource);
  assert.deepEqual(
    audit.readSince(watermark).map(({ table, sequence }) => [table, sequence]),
    [
      ["network_events", 3],
      ["network_events", 4],
      ["resource_events", 1],
    ],
  );
  for (const value of [-1, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1])
    assert.throws(
      () => audit.readSince({ network_events: value }),
      errorCode("invalid-event"),
    );
});

test("read-only v4 is preserved and write-open upgrades without changing existing rows", (t) => {
  const filename = fixture(t);
  legacy(filename, 4);
  withDb(filename, (db) => {
    db.query(
      "INSERT INTO audit_events (recorded_at, invocation_id, kind, operation, role, profile, image) VALUES (?, ?, 'operation.requested', 'sandbox.create', 'Verification', 'base', ?)",
    ).run(new Date().toISOString(), invocationId, digest);
    db.query(
      "INSERT INTO request_claims (recorded_at, id, task_id, request_kind, key_digest, fingerprint) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      new Date().toISOString(),
      randomUUID(),
      claim.taskId,
      claim.requestKind,
      claim.keyDigest,
      claim.fingerprint,
    );
  });
  const reader = new SqliteAudit(filename, { readonly: true });
  const expected = reader.readExecution(invocationId);
  assert.equal(reader.schemaVersion, 4);
  assert.equal(reader.readSince({}).length, 1);
  reader.close();
  assert.equal(
    withDb(
      filename,
      (db) => db.query("PRAGMA user_version").get()?.user_version,
    ),
    4,
  );

  const writer = new SqliteAudit(filename);
  t.after(() => writer.close());
  assert.equal(writer.schemaVersion, 13);
  assert.deepEqual(writer.readExecution(invocationId), expected);
  assert.equal(writer.claimRequest(claim).replayed, true);
  writer.appendExecutionContext(context);
  assert.equal(writer.readExecution(invocationId).executionContexts.length, 1);
  assert.deepEqual(
    auditSchemaSql(5).slice(0, auditSchemaSql(4).length),
    auditSchemaSql(4),
  );
});

test("v1 through v3 refuse every v5 append while accepting legacy evidence", (t) => {
  for (const version of [1, 2, 3] as const) {
    const filename = fixture(t);
    legacy(filename, version);
    const audit = new SqliteAudit(filename);
    t.after(() => audit.close());
    assert.equal(audit.schemaVersion, Math.max(2, version));
    assert.equal(audit.isV5Writable, false);
    for (const append of v5Appends(audit))
      assert.throws(append, errorCode("invalid-event"));
    audit.append(started);
    assert.equal(audit.readExecution(invocationId).auditEvents.length, 1);
    assert.deepEqual(audit.incompleteNetwork(invocationId), []);
  }
});

test("every audit table blocks updates and deletes", (t) => {
  const filename = fixture(t);
  const audit = new SqliteAudit(filename);
  audit.append(started);
  audit.claimRequest(claim);
  for (const append of v5Appends(audit)) append();
  audit.close();
  withDb(filename, (db) => {
    for (const table of [
      "audit_events",
      "request_claims",
      "execution_contexts",
      "sandbox_bindings",
      "process_results",
      "network_events",
      "resource_events",
    ]) {
      assert.throws(
        () => db.exec(`UPDATE ${table} SET recorded_at = 'x'`),
        /append-only/,
      );
      assert.throws(() => db.exec(`DELETE FROM ${table}`), /append-only/);
    }
  });
});

test("exact-schema validation refuses a replaced runtime audit trigger", (t) => {
  const filename = fixture(t);
  new SqliteAudit(filename).close();
  withDb(filename, (db) => {
    db.exec("DROP TRIGGER network_events_no_update");
    db.exec(
      "CREATE TRIGGER network_events_no_update BEFORE UPDATE ON network_events BEGIN SELECT 1; END",
    );
  });
  for (const readonly of [true, false])
    assert.throws(
      () => new SqliteAudit(filename, { readonly }),
      errorCode("open-failed"),
    );
});

test("quick_check rejects persisted CHECK violations", (t) => {
  const filename = fixture(t);
  new SqliteAudit(filename).close();
  withDb(filename, (db) => {
    db.exec("PRAGMA ignore_check_constraints=ON");
    db.query(
      "INSERT INTO resource_events (recorded_at, invocation_id, kind) VALUES (?, ?, 'forged')",
    ).run(new Date().toISOString(), invocationId);
    db.exec("PRAGMA ignore_check_constraints=OFF");
    assert.notEqual(db.query("PRAGMA quick_check").get()?.quick_check, "ok");
  });
  assert.throws(() => new SqliteAudit(filename), errorCode("open-failed"));
});

test("open rejects rows that satisfy SQLite checks but violate v5 validation", (t) => {
  for (const [sql, params] of [
    [
      "INSERT INTO execution_contexts (recorded_at, invocation_id, attributes) VALUES (?, ?, ?)",
      [JSON.stringify({ password: "synthetic" })],
    ],
    [
      "INSERT INTO network_events (recorded_at, invocation_id, sandbox_id, flow_id, phase, protocol) VALUES (?, ?, ?, ?, 'requested', 'tcp')",
      [sandboxId, randomUUID()],
    ],
  ] as const) {
    const filename = fixture(t);
    new SqliteAudit(filename).close();
    withDb(filename, (db) => {
      db.query(sql).run(new Date().toISOString(), invocationId, ...params);
      assert.equal(db.query("PRAGMA quick_check").get()?.quick_check, "ok");
    });
    assert.throws(
      () => new SqliteAudit(filename, { readonly: true }),
      errorCode("open-failed"),
    );
  }
});

test("network and context inputs reject unbounded or sensitive fields", (t) => {
  const audit = new SqliteAudit(fixture(t));
  t.after(() => audit.close());
  for (const attributes of [
    { api_key: "synthetic" },
    { label: "Bearer sample-credential" },
    { label: digest },
    { label: "/private/location" },
  ])
    assert.throws(
      () => audit.appendExecutionContext({ ...context, attributes }),
      errorCode("invalid-event"),
    );

  for (const change of [
    { destinationIp: "::ffff:192.0.2.1" },
    { destinationIp: "64:ff9b::c000:201" },
    { destinationIp: "2001:0db8::1" },
    { destinationIp: "192.000.2.1" },
    { destinationPort: 0 },
    { destinationPort: 65536 },
    { hostname: "a".repeat(254) },
    { hostname: "example.com/secret" },
    { hostname: "example.com\n" },
    { reasonCode: "unexpected" },
    { headers: { authorization: "synthetic" } },
  ])
    assert.throws(
      () => audit.appendNetwork({ ...network, ...change } as NetworkInput),
      errorCode("invalid-event"),
    );

  audit.appendNetwork(network);
  for (const change of [
    { endReason: "untrusted" },
    { bytesSent: Number.MAX_SAFE_INTEGER + 1 },
    { bytesReceived: -1 },
    { durationMs: Infinity },
  ])
    assert.throws(
      () =>
        audit.appendNetworkFinished({
          ...finished,
          ...change,
        } as NetworkFinishedInput),
      errorCode("invalid-event"),
    );

  assert.throws(
    () =>
      audit.appendDnsQuery({
        ...dns,
        decision: "deny",
        reasonCode: "dns-not-allowlisted",
      }),
    errorCode("invalid-event"),
  );
  audit.appendNetworkFinished(finished);
  audit.appendExecutionContext(context);
  assert.equal(audit.isV5Writable, true);
});

test("a statement failure rolls back the whole network pair and quarantines all writes", (t) => {
  const filename = fixture(t);
  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  let notifications = 0;
  audit.onV5Unwritable(() => {
    throw new Error("fixture subscriber");
  });
  audit.onV5Unwritable(() => {
    assert.equal(audit.isV5Writable, false);
    notifications++;
  });
  const unsubscribe = audit.onV5Unwritable(() => {
    notifications += 100;
  });
  unsubscribe();
  withDb(filename, (db) =>
    db.exec(
      "CREATE TRIGGER fail_decision BEFORE INSERT ON network_events WHEN NEW.phase = 'decided' BEGIN SELECT RAISE(ABORT, 'fixture'); END",
    ),
  );
  assert.throws(() => audit.appendNetwork(network), errorCode("append-failed"));
  withDb(filename, (db) => db.exec("DROP TRIGGER fail_decision"));
  assert.deepEqual(audit.readExecution(invocationId).networkEvents, []);
  for (const append of [
    ...v5Appends(audit),
    () => audit.append(started),
    () => audit.claimRequest(claim),
  ])
    assert.throws(append, errorCode("append-failed"));
  assert.equal(audit.isV5Writable, false);
  audit.close();
  assert.equal(notifications, 1);
  audit.onV5Unwritable(() => notifications++);
  assert.equal(notifications, 2);
});

test("a draft v5 layout without the capacity reason is refused, never rebuilt", (t) => {
  const filename = fixture(t);
  new Database(filename, { create: true }).close();
  withDb(filename, (db) => {
    db.exec("PRAGMA journal_mode=WAL");
    for (const sql of auditSchemaSql(5))
      db.exec(sql.replace(",'capacity'", ""));
    db.exec(`PRAGMA application_id=${0x41424731}; PRAGMA user_version=5`);
  });
  // Append-only tables are never rewritten in place: the exact schema check
  // refuses the draft layout for both readers and writers.
  assert.throws(() => new SqliteAudit(filename, { readonly: true }));
  assert.throws(() => new SqliteAudit(filename));
  withDb(filename, (db) => {
    const trigger = db
      .query("SELECT name FROM sqlite_schema WHERE name = ?")
      .get("network_events_no_update");
    const copy = db
      .query("SELECT name FROM sqlite_schema WHERE name = ?")
      .get("original_network_events");
    assert.ok(trigger);
    assert.equal(copy, null);
  });
});

test("closing a writable store notifies its subscribers once", (t) => {
  const audit = new SqliteAudit(fixture(t));
  let notifications = 0;
  audit.onV5Unwritable(() => {
    assert.equal(audit.isV5Writable, false);
    notifications++;
  });
  audit.close();
  audit.close();
  assert.equal(notifications, 1);
});

test("denials remain distinct from missing allowed outcomes and cannot be finished", (t) => {
  const audit = new SqliteAudit(fixture(t));
  t.after(() => audit.close());
  const deniedId = randomUUID();
  audit.appendNetwork({
    invocationId,
    sandboxId,
    connectionId: deniedId,
    decision: "deny",
    reasonCode: "auth-failed",
    policyId: digest,
  });
  audit.appendNetwork(network);
  assert.deepEqual(
    audit
      .incompleteNetwork(invocationId)
      .map(({ connectionId }) => connectionId),
    [network.connectionId],
  );
  assert.throws(
    () => audit.appendNetworkFinished({ ...finished, connectionId: deniedId }),
    errorCode("append-failed"),
  );
  assert.equal(audit.isV5Writable, false);
});

test("a killed writer leaves a durable decision and a derived unknown outcome", async (t) => {
  const filename = fixture(t);
  const auditModule = new URL("../src/audit.ts", import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      "-e",
      `import { SqliteAudit } from ${JSON.stringify(auditModule)};
     const audit = new SqliteAudit(process.argv[1]);
     audit.appendNetwork(${JSON.stringify(network)});
     process.stdout.write("committed\\n");
     setInterval(() => {}, 1000);`,
      filename,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  t.after(() => {
    child.kill("SIGKILL");
  });
  const exited = once(child, "exit");
  let output = "";
  for await (const chunk of child.stdout) {
    output += String(chunk);
    if (output.includes("\n")) {
      child.kill("SIGKILL");
      break;
    }
  }
  assert.equal(output, "committed\n");
  const [code, signal] = await exited;
  assert.equal(code, null);
  assert.equal(signal, "SIGKILL");
  const reopened = new SqliteAudit(filename, { readonly: true });
  t.after(() => reopened.close());
  assert.deepEqual(
    reopened
      .readExecution(invocationId)
      .networkEvents.map(({ phase }) => phase),
    ["requested", "decided"],
  );
  assert.deepEqual(
    reopened
      .incompleteNetwork(invocationId)
      .map(({ connectionId, outcome }) => [connectionId, outcome]),
    [[network.connectionId, "unknown"]],
  );
});

test("v5 upgrade preserves existing history, the sequence watermark and append-only triggers", (t) => {
  const filename = fixture(t);
  legacy(filename, 5);
  withDb(filename, (db) => {
    db.query(
      "INSERT INTO audit_events (sequence, recorded_at, invocation_id, kind, role) VALUES (7, ?, ?, 'invocation.started', 'Worker')",
    ).run(new Date().toISOString(), invocationId);
    db.query(
      "INSERT INTO resource_events (recorded_at, invocation_id, kind) VALUES (?, ?, 'timed-out')",
    ).run(new Date().toISOString(), invocationId);
    db.exec("UPDATE sqlite_sequence SET seq = 30 WHERE name = 'audit_events'");
  });
  const reader = new SqliteAudit(filename, { readonly: true });
  assert.equal(reader.schemaVersion, 5);
  assert.equal(reader.isV5Writable, false);
  const oldRows = reader.readSince({});
  assert.equal(oldRows.length, 2);
  reader.close();

  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  assert.equal(audit.schemaVersion, 13);
  assert.deepEqual(audit.readSince({}), oldRows);
  audit.append({
    invocationId,
    kind: "operation.requested",
    operation: "sandbox.create",
    role: "Concierge",
    profile: "concierge",
    image: digest,
    detail: {
      socketPath: "/fixture/api.sock",
      vsockPort: 5000,
      snapshotDir: "/fixture/repo",
      volumeName: "lo-session",
    },
  });
  audit.append({ ...started, role: "Reviewer" });
  const [, concierge, reviewer] = audit.read(invocationId);
  assert.equal(concierge?.sequence, 31);
  assert.equal(concierge?.role, "Concierge");
  assert.equal(concierge?.profile, "concierge");
  assert.equal(reviewer?.role, "Reviewer");
  withDb(filename, (db) => {
    assert.throws(
      () => db.exec("UPDATE audit_events SET role = 'Worker'"),
      /append-only/,
    );
    assert.throws(() => db.exec("DELETE FROM audit_events"), /append-only/);
    assert.throws(() => db.exec("DELETE FROM resource_events"), /append-only/);
  });
  audit.close();
  const reopened = new SqliteAudit(filename, { readonly: true });
  t.after(() => reopened.close());
  assert.deepEqual(reopened.read(invocationId)[1], concierge);
});

test("v6 upgrade preserves Concierge detail and accepts Bun profile evidence", (t) => {
  const filename = fixture(t);
  legacy(filename, 6);
  const detail = {
    socketPath: "/fixture/api.sock",
    vsockPort: 5000,
    snapshotDir: "/fixture/repo",
    volumeName: "lo-session",
  };
  withDb(filename, (db) => {
    db.query(
      `INSERT INTO audit_events
        (sequence, recorded_at, invocation_id, kind, operation, role, profile, image, detail)
        VALUES (7, ?, ?, 'operation.requested', 'sandbox.create', 'Concierge', 'concierge', ?, ?)`,
    ).run(
      new Date().toISOString(),
      invocationId,
      digest,
      JSON.stringify(detail),
    );
    db.exec("UPDATE sqlite_sequence SET seq = 30 WHERE name = 'audit_events'");
  });
  const reader = new SqliteAudit(filename, { readonly: true });
  assert.equal(reader.schemaVersion, 6);
  const [concierge] = reader.read(invocationId);
  assert.deepEqual(concierge?.detail, detail);
  reader.close();

  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  assert.equal(audit.schemaVersion, 13);
  audit.append({
    invocationId,
    kind: "operation.requested",
    operation: "sandbox.create",
    role: "Verification",
    profile: "bun",
    image: digest,
  });
  const [migrated, bun] = audit.read(invocationId);
  assert.deepEqual(migrated, concierge);
  assert.equal(bun?.profile, "bun");
  assert.equal(bun?.sequence, 31);
});

test("audit v7 migration preserves evidence and adds Provisioner events", (t) => {
  const filename = fixture(t);
  legacy(filename, 7);
  withDb(filename, (old) => {
    old
      .query(
        "INSERT INTO audit_events (recorded_at, invocation_id, role, kind) VALUES (?, ?, 'Verification', 'invocation.started')",
      )
      .run(new Date().toISOString(), invocationId);
  });
  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  assert.equal(audit.schemaVersion, 13);
  audit.append({
    invocationId,
    role: "Provisioner",
    kind: "environment.started",
    detail: {
      key: digest,
      operation: "build",
      durationMs: 0,
      size: 0,
      cacheHit: false,
      destinationsReached: [],
      packageDiff: { added: [], removed: [], changed: [] },
    },
  });
  assert.deepEqual(
    audit.read(invocationId).map(({ role, kind }) => [role, kind]),
    [
      ["Verification", "invocation.started"],
      ["Provisioner", "environment.started"],
    ],
  );
});

test("v9 upgrade preserves the audit sequence and accepts bun-glibc", (t) => {
  const filename = fixture(t);
  legacy(filename, 9);
  withDb(filename, (db) => {
    db.query(
      "INSERT INTO audit_events (sequence, recorded_at, invocation_id, role, kind) VALUES (25, ?, ?, 'Provisioner', 'invocation.started')",
    ).run(new Date().toISOString(), invocationId);
    db.exec("UPDATE sqlite_sequence SET seq = 30 WHERE name = 'audit_events'");
  });
  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  assert.equal(audit.schemaVersion, 13);
  audit.append({
    invocationId,
    kind: "operation.requested",
    operation: "sandbox.create",
    role: "Provisioner",
    profile: "bun-glibc",
    image: digest,
  });
  const [start, create] = audit.read(invocationId);
  assert.equal(start?.sequence, 25);
  assert.equal(create?.sequence, 31);
  assert.equal(create?.profile, "bun-glibc");
});

test("v10 upgrade preserves the audit sequence and accepts Researcher disclosures", (t) => {
  const filename = fixture(t);
  legacy(filename, 10);
  withDb(filename, (db) => {
    db.query(
      "INSERT INTO audit_events (sequence, recorded_at, invocation_id, role, kind) VALUES (25, ?, ?, 'Reviewer', 'invocation.started')",
    ).run(new Date().toISOString(), invocationId);
    db.exec("UPDATE sqlite_sequence SET seq = 30 WHERE name = 'audit_events'");
  });
  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  const detail = {
    category: "research-disclosure",
    questionDigest: digest,
    questionBytes: 128,
    callerExecutionId: randomUUID(),
  } as const;
  audit.append({
    invocationId,
    role: "Researcher",
    kind: "policy.gray-allowed",
    detail,
  });
  const [start, disclosure] = audit.read(invocationId);
  assert.equal(start?.sequence, 25);
  assert.equal(disclosure?.sequence, 31);
  assert.equal(disclosure?.role, "Researcher");
  assert.deepEqual(disclosure?.detail, detail);
});

test("v11 rejects the unused Researcher disclosure shape on read and write", (t) => {
  const filename = fixture(t);
  const legacyDetail = {
    category: "research-disclosure",
    requestDigest: digest,
  };
  const audit = new SqliteAudit(filename);
  t.after(() => audit.close());
  const append = (detail: unknown) =>
    audit.append({
      invocationId,
      role: "Researcher",
      kind: "policy.gray-allowed",
      detail,
    } as AuditInput);
  assert.throws(() => append(legacyDetail), /invalid-event/);
  const detail = {
    category: "research-disclosure",
    questionDigest: digest,
    questionBytes: 8192,
    callerExecutionId: randomUUID(),
  };
  assert.throws(
    () => append({ ...detail, questionBytes: 8193 }),
    /invalid-event/,
  );
  assert.throws(
    () => append({ ...detail, callerExecutionId: "invalid" }),
    /invalid-event/,
  );
  assert.throws(
    () => append({ ...detail, question: "private" }),
    /invalid-event/,
  );
  append(detail);
  assert.deepEqual(audit.read(invocationId)[0]?.detail, detail);
  withDb(filename, (db) => {
    db.query(
      "INSERT INTO audit_events (recorded_at, invocation_id, role, kind, detail) VALUES (?, ?, 'Researcher', 'policy.gray-allowed', ?)",
    ).run(new Date().toISOString(), invocationId, JSON.stringify(legacyDetail));
  });
  assert.throws(() => audit.read(invocationId), /read-failed/);
  assert.throws(() => new SqliteAudit(filename), /open-failed/);
});

test("v11 network migration preserves rows, sequence and append-only checks", (t) => {
  const filename = fixture(t);
  legacy(filename, 11);
  withDb(filename, (db) => {
    db.query(
      `
      INSERT INTO network_events
        (sequence, recorded_at, invocation_id, sandbox_id, flow_id, phase, protocol,
          hostname, decision, policy_id, reason_code, qtype, answer_ips, response_code)
      VALUES (25, ?, ?, ?, ?, 'dns', 'udp', ?, 'allow', ?, 'allowlisted-host', 28, '[]', 'NOERROR')
    `,
    ).run(
      new Date().toISOString(),
      invocationId,
      sandboxId,
      dns.queryId,
      dns.qname,
      digest,
    );
    db.exec(
      "UPDATE sqlite_sequence SET seq = 30 WHERE name = 'network_events'",
    );
  });

  const legacyReader = new SqliteAudit(filename, { readonly: true });
  assert.equal(legacyReader.schemaVersion, 11);
  const original = legacyReader.readExecution(invocationId).networkEvents;
  legacyReader.close();

  const writer = new SqliteAudit(filename);
  t.after(() => writer.close());
  assert.equal(writer.schemaVersion, 13);
  assert.deepEqual(writer.readExecution(invocationId).networkEvents, original);
  writer.appendDnsQuery({
    ...dns,
    queryId: randomUUID(),
    reasonCode: "public-https",
  });
  writer.appendNetwork({
    ...network,
    channel: "egress",
    reasonCode: "public-https",
  });
  writer.close();
  withDb(filename, (db) => {
    assert.throws(
      () => db.exec("UPDATE network_events SET hostname = NULL"),
      /append-only/,
    );
    assert.throws(() => db.exec("DELETE FROM network_events"), /append-only/);
  });
  const reader = new SqliteAudit(filename, { readonly: true });
  t.after(() => reader.close());
  assert.deepEqual(
    reader
      .readExecution(invocationId)
      .networkEvents.map((row) => [
        row.sequence,
        row.phase,
        "reasonCode" in row ? row.reasonCode : undefined,
      ]),
    [
      [25, "dns", "allowlisted-host"],
      [31, "dns", "public-https"],
      [32, "requested", undefined],
      [33, "decided", "public-https"],
    ],
  );
});

for (const version of [11, 12] as const)
  test(`v${version} audit migration preserves history and permits the Investigator role`, (t) => {
    const filename = fixture(t);
    legacy(filename, version);
    withDb(filename, (db) => {
      db.query(
        `INSERT INTO audit_events (sequence, recorded_at, invocation_id, kind, role)
       VALUES (25, ?, ?, 'invocation.started', 'Planner')`,
      ).run(new Date().toISOString(), invocationId);
      db.exec(
        "UPDATE sqlite_sequence SET seq = 30 WHERE name = 'audit_events'",
      );
    });
    const reader = new SqliteAudit(filename, { readonly: true });
    assert.equal(reader.schemaVersion, version);
    const priorEvents = reader.read(invocationId);
    reader.close();

    const writer = new SqliteAudit(filename);
    t.after(() => writer.close());
    assert.equal(writer.schemaVersion, 13);
    assert.deepEqual(writer.read(invocationId), priorEvents);
    const id = randomUUID();
    writer.append({
      invocationId: id,
      kind: "invocation.started",
      role: "Investigator",
    });
    const event = writer.read(id)[0];
    assert.equal(event?.role, "Investigator");
    assert.equal(event?.sequence, 31);
    withDb(filename, (db) => {
      assert.throws(() => db.exec("DELETE FROM audit_events"), /append-only/);
      assert.throws(
        () => db.exec("UPDATE audit_events SET role = 'Reviewer'"),
        /append-only/,
      );
    });
  });
