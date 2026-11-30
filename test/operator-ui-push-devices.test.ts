import assert from "node:assert/strict";
import { createECDH, createHash } from "node:crypto";
import { test } from "node:test";
import {
  createDeviceRegistry,
  type DeviceRegistry,
} from "../src/operator-ui/push/devices.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const minute = 60_000;
const day = 24 * 60 * minute;

function pair(registry: DeviceRegistry, name?: string) {
  const result = registry.redeem(registry.issuePairingCode().code, name);
  assert.ok(result.ok);
  return result;
}

test("pairing codes normalize aliases, are single use, and expire or are replaced", () => {
  using fixture = orchestratorFixture("push-devices-");
  let at = Date.now();
  let generation = 0;
  const registry = createDeviceRegistry({
    store: fixture.store,
    now: () => at,
    random: (size) => Buffer.alloc(size, generation++),
  });
  const first = registry.issuePairingCode();
  const second = registry.issuePairingCode();
  assert.equal(first.code, "0000-0000");
  assert.equal(second.code, "1111-1111");
  assert.equal(second.expiresAt, new Date(at + 5 * minute).toISOString());
  assert.deepEqual(registry.redeem(first.code), {
    ok: false,
    reason: "invalid",
  });
  assert.deepEqual(registry.redeem(second.code, "bad\u0085"), {
    ok: false,
    reason: "name-invalid",
  });
  assert.deepEqual(registry.redeem(second.code, "x".repeat(41)), {
    ok: false,
    reason: "name-invalid",
  });
  const result = registry.redeem("ilil- ilil ", "  My phone  ");
  assert.ok(result.ok);
  assert.deepEqual(registry.verify(result.credential), {
    id: result.id,
    name: "My phone",
  });
  assert.deepEqual(registry.redeem(second.code), {
    ok: false,
    reason: "invalid",
  });
  const next = registry.issuePairingCode().code;
  at += 5 * minute;
  assert.deepEqual(registry.redeem(next), { ok: false, reason: "expired" });
  assert.equal(registry.list().length, 1);
});

test("no-code and invalid-name requests do not consume attempts, and issuing a code resets the window", () => {
  using fixture = orchestratorFixture("push-lock-");
  const registry = createDeviceRegistry({ store: fixture.store });
  for (let i = 0; i < 12; i++)
    assert.deepEqual(registry.redeem("!"), { ok: false, reason: "invalid" });

  const { code } = registry.issuePairingCode();
  for (let i = 0; i < 12; i++)
    assert.deepEqual(registry.redeem("!", "bad\u0085"), {
      ok: false,
      reason: "name-invalid",
    });
  assert.ok(registry.redeem(code).ok);

  for (let issuance = 0; issuance < 3; issuance++) {
    const next = registry.issuePairingCode().code;
    for (let i = 0; i < 5; i++)
      assert.deepEqual(registry.redeem("!"), { ok: false, reason: "invalid" });
    assert.deepEqual(registry.redeem(next), { ok: false, reason: "invalid" });
  }
  assert.ok(pair(registry).ok);
});

test("stored credentials are hashed, touches are throttled, and expiry and revocation block authentication", () => {
  using fixture = orchestratorFixture("push-credentials-");
  let at = Date.now();
  const registry = createDeviceRegistry({
    store: fixture.store,
    now: () => at,
  });
  const phone = pair(registry, "");
  const secret = phone.credential.slice(37);
  const row = fixture.store.operatorDeviceRead((db) =>
    db
      .query<{ secret_hash: string }>(
        "SELECT * FROM operator_devices WHERE id = ?",
      )
      .get(phone.id),
  );
  assert.equal(
    row?.secret_hash,
    createHash("sha256").update(secret).digest("hex"),
  );
  assert.ok(!JSON.stringify(row).includes(secret));
  assert.deepEqual(registry.verify(phone.credential), {
    id: phone.id,
    name: "iPhone",
  });
  for (const malformed of [
    "",
    phone.id,
    phone.credential + "=",
    phone.credential + "\n",
    `${phone.id}.${Buffer.alloc(32, 91).toString("base64url")}`,
  ])
    assert.equal(registry.verify(malformed), undefined);

  registry.touch(phone.id);
  const lastUsedAt = new Date(at).toISOString();
  at += minute - 1;
  registry.touch(phone.id);
  assert.equal(registry.list()[0]?.lastUsedAt, lastUsedAt);
  at++;
  registry.touch(phone.id);
  assert.equal(registry.list()[0]?.lastUsedAt, new Date(at).toISOString());
  for (let i = 0; i < 3; i++) {
    at += 29 * day;
    assert.ok(registry.verify(phone.credential));
    registry.touch(phone.id);
  }
  at = Date.parse(phone.expiresAt) - 1;
  assert.ok(registry.verify(phone.credential));
  const newer = pair(registry);
  at++;
  assert.equal(registry.verify(phone.credential), undefined);
  assert.equal(
    registry.list().find(({ id }) => id === phone.id)?.expired,
    true,
  );
  assert.equal(Date.parse(newer.expiresAt), at - 1 + 90 * day);
  assert.ok(registry.revoke(newer.id, { by: "token" }));
  assert.equal(registry.verify(newer.credential), undefined);
  assert.deepEqual(
    registry.list().map(({ id }) => id),
    [phone.id],
  );
});

test("subscription replacement, preferences, and revocation are audited without credentials or endpoints", () => {
  using fixture = orchestratorFixture("push-subscriptions-");
  const registry = createDeviceRegistry({ store: fixture.store });
  const { code, expiresAt } = registry.issuePairingCode();
  const device = registry.redeem(code, "Test device");
  assert.ok(device.ok);
  const endpoint = "https://web.push.apple.com/private-endpoint-path";
  const p256dh = createECDH("prime256v1").generateKeys().toString("base64url");
  const auth = Buffer.alloc(16, 17).toString("base64url");
  const subscription = { endpoint, p256dh, auth };
  assert.equal(
    registry.setSubscription(device.id, { ...subscription, auth: auth + "=" }),
    false,
  );
  assert.equal(
    registry.setSubscription(device.id, {
      ...subscription,
      p256dh: Buffer.alloc(65).toString("base64url"),
    }),
    false,
  );
  assert.ok(registry.setSubscription(device.id, subscription));
  assert.ok(
    registry.setSubscription(device.id, {
      ...subscription,
      endpoint: endpoint + "/new",
    }),
  );
  registry.removeSubscription(device.id, "gone", subscription);
  assert.equal(registry.list()[0]?.subscribed, true);
  const settings = { decision: false, failure: true, completion: false };
  assert.ok(registry.setSettings(device.id, settings));
  assert.deepEqual(registry.subscriptions()[0]?.settings, settings);
  assert.ok(registry.revoke(device.id, { by: "device", actor: device.id }));
  assert.deepEqual(registry.subscriptions(), []);
  const events = fixture.store.operatorDeviceRead((db) =>
    db
      .query<{ kind: string; data: string }>(
        "SELECT kind, data FROM events WHERE subject_kind = 'operator-device' ORDER BY rowid",
      )
      .all(),
  );
  assert.deepEqual(
    events.map(({ kind, data }) => [kind, JSON.parse(data)]),
    [
      ["operator.pairing-code-issued", { expiresAt }],
      ["operator.device-paired", { name: "Test device" }],
      ["operator.push-subscribed", { host: "web.push.apple.com" }],
      ["operator.push-subscribed", { host: "web.push.apple.com" }],
      ["operator.push-settings-set", settings],
      ["operator.device-revoked", { by: "device", actor: device.id }],
      ["operator.push-unsubscribed", { reason: "revoked" }],
    ],
  );
  for (const value of [
    device.credential.slice(37),
    code,
    "private-endpoint-path",
    p256dh,
    auth,
  ])
    assert.ok(!JSON.stringify(events).includes(value));
});

test("pairing rolls back the new device and consumes the code when its audit cannot be written", () => {
  using fixture = orchestratorFixture("push-write-failure-");
  fixture.store.operatorDeviceWrite((db) =>
    db.exec(`
    CREATE TRIGGER reject_device_audit BEFORE INSERT ON events WHEN NEW.kind = 'operator.device-paired'
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
  `),
  );
  const registry = createDeviceRegistry({ store: fixture.store });
  const { code } = registry.issuePairingCode();
  assert.deepEqual(registry.redeem(code), {
    ok: false,
    reason: "write-failed",
  });
  assert.deepEqual(registry.redeem(code), { ok: false, reason: "invalid" });
  assert.deepEqual(registry.list(), []);
});

test("idle expiry uses creation until the first use and excludes inactive subscriptions", () => {
  using fixture = orchestratorFixture("push-idle-");
  let at = Date.now();
  let stopping = false;
  const registry = createDeviceRegistry({
    store: fixture.store,
    now: () => at,
    stopping: () => stopping,
  });
  const unused = pair(registry);
  const used = pair(registry);
  const subscription = {
    endpoint: "https://web.push.apple.com/test",
    p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
    auth: Buffer.alloc(16, 2).toString("base64url"),
  };
  assert.ok(registry.setSubscription(unused.id, subscription));
  assert.ok(registry.setSubscription(used.id, subscription));
  const idleAt = at + 30 * day;
  at += day;
  registry.touch(used.id);
  at = idleAt;
  assert.ok(registry.verify(unused.credential));
  at++;
  assert.equal(registry.verify(unused.credential), undefined);
  assert.equal(registry.isActive(unused.id), false);
  assert.equal(registry.setSubscription(unused.id, subscription), false);
  assert.deepEqual(
    registry.subscriptions().map(({ id }) => id),
    [used.id],
  );
  assert.equal(
    registry.list().find(({ id }) => id === unused.id)?.idleExpiresAt,
    new Date(idleAt).toISOString(),
  );
  assert.equal(
    registry.list().find(({ id }) => id === unused.id)?.expired,
    true,
  );
  stopping = true;
  registry.touch(used.id);
  registry.removeSubscription(used.id, "gone", subscription);
  assert.equal(registry.hasSubscriptions(), true);
  at += day;
  assert.equal(registry.verify(used.credential), undefined);
  assert.equal(registry.hasSubscriptions(), false);
});

test("pairing does not install a new code when its audit cannot be written", () => {
  using fixture = orchestratorFixture("push-code-audit-");
  const registry = createDeviceRegistry({
    store: fixture.store,
    random: (size) => Buffer.alloc(size, 1),
  });
  fixture.store.operatorDeviceWrite((db) =>
    db.exec(`
      CREATE TRIGGER reject_code_audit BEFORE INSERT ON events
        WHEN NEW.kind = 'operator.pairing-code-issued'
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;
    `),
  );
  assert.throws(() => registry.issuePairingCode(), { code: "write-failed" });
  assert.deepEqual(registry.redeem("1111-1111"), {
    ok: false,
    reason: "invalid",
  });
});
