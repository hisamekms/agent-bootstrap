import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { test } from "node:test";
import type { InboxItem } from "../src/local-orchestrator/inbox.ts";
import { createDeviceRegistry } from "../src/operator-ui/push/devices.ts";
import { decryptPushPayload } from "../src/operator-ui/push/encrypt.ts";
import { createPushNotifier } from "../src/operator-ui/push/notifier.ts";
import { loadOrCreateVapidKeys } from "../src/operator-ui/push/vapid.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const markers = [
  "INTERNAL_TITLE_72",
  "INTERNAL_MODEL_TEXT_73",
  "INTERNAL_REF_74",
  "INTERNAL_PATH_75",
];

function item(
  id: string,
  kind: InboxItem["kind"],
  state: InboxItem["state"] = "open",
): InboxItem {
  return {
    id: `INTERNAL_ID_${id}`,
    kind,
    state,
    weight: "action",
    subject: { ref: markers[2]! },
    title: markers[0]!,
    modelText: markers[1]!,
    next: markers[3]!,
    at: null,
  };
}

function fakeClock() {
  let at = Date.now();
  const timers = new Map<() => void, number>();
  return {
    now: () => at,
    setTimer(callback: () => void, delay: number) {
      timers.set(callback, at + delay);
      return () => {
        timers.delete(callback);
      };
    },
    async advance(ms: number) {
      const end = at + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1] - b[1])[0];
        if (!next || next[1] > end) break;
        const [callback, due] = next;
        timers.delete(callback);
        at = due;
        callback();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      at = end;
    },
  };
}

test("notifier collapses bursts and defers deliveries per device and kind without disclosing inbox text", async (t) => {
  using fixture = orchestratorFixture("push-notifier-");
  const clock = fakeClock();
  const registry = createDeviceRegistry({
    store: fixture.store,
    now: clock.now,
  });
  const ua = createECDH("prime256v1");
  const p256dh = ua.generateKeys().toString("base64url");
  const authSecret = Buffer.alloc(16, 65);
  function subscribe(name: string) {
    const result = registry.redeem(registry.issuePairingCode().code, name);
    assert.ok(result.ok);
    assert.ok(
      registry.setSubscription(result.id, {
        endpoint: `https://fcm.googleapis.com/${name}`,
        p256dh,
        auth: authSecret.toString("base64url"),
      }),
    );
    return result.id;
  }
  const primary = subscribe("primary");
  const secondary = subscribe("secondary");
  assert.ok(
    registry.setSettings(secondary, {
      decision: false,
      failure: false,
      completion: false,
    }),
  );

  const requests: Array<{ endpoint: URL; init: RequestInit }> = [];
  let responseStatus = 201;
  let rejectFetch = false;
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => warnings.push(message));
  const notifier = createPushNotifier({
    registry,
    keys: loadOrCreateVapidKeys(fixture.root),
    subject: "https://workplace.example.ts.net",
    fetch: async (endpoint, init) => {
      requests.push({ endpoint, init });
      if (rejectFetch)
        throw new Error("https://fcm.googleapis.com/private-endpoint");
      return new Response(null, { status: responseStatus });
    },
    ...clock,
    debounceMs: 10,
    minIntervalMs: 120,
  });

  function deliveries() {
    return requests.splice(0).map(({ endpoint, init }) => {
      const body = init.body;
      assert.ok(body instanceof Uint8Array);
      const plaintext = decryptPushPayload({
        body: Buffer.from(body),
        uaPrivate: ua.getPrivateKey(),
        authSecret,
      }).toString();
      const headers = new Headers(init.headers);
      const metadata = JSON.stringify([...headers]);
      for (const marker of [...markers, "INTERNAL_ID_"]) {
        assert.ok(!plaintext.includes(marker));
        assert.ok(!metadata.includes(marker));
      }
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.signal?.aborted, false);
      assert.equal(headers.get("Content-Encoding"), "aes128gcm");
      assert.equal(headers.get("Content-Type"), "application/octet-stream");
      assert.match(headers.get("Authorization") ?? "", /^vapid t=/);
      return {
        receiver: endpoint.pathname,
        data: JSON.parse(plaintext),
        topic: headers.get("Topic"),
        ttl: headers.get("TTL"),
        urgency: headers.get("Urgency"),
      };
    });
  }

  try {
    const baseline = item("baseline", "goal-registration");
    const first = item("first", "integration");
    const resolved = item("resolved", "secret-test-required", "resolved");
    notifier.observe([baseline]);
    await clock.advance(20);
    assert.deepEqual(deliveries(), []);

    notifier.observe([baseline, first, resolved]);
    await clock.advance(5);
    const second = item("second", "pr-merge");
    notifier.observe([baseline, first, second, resolved]);
    await clock.advance(4);
    assert.deepEqual(deliveries(), []);
    await clock.advance(1);
    assert.deepEqual(deliveries(), [
      {
        receiver: "/primary",
        data: { v: 1, k: "decision", n: 3, t: "decisions" },
        topic: "decision",
        ttl: "3600",
        urgency: "high",
      },
    ]);

    const failure1 = item("failure1", "task-failed");
    const failSendAt = clock.now() + 10;
    notifier.observe([
      item("third", "host-check"),
      { ...baseline, state: "resolved" },
      failure1,
    ]);
    await clock.advance(10);
    assert.deepEqual(
      deliveries().map(({ data, topic }) => [data, topic]),
      [[{ v: 1, k: "failure", n: 1, t: "problems" }, "failure"]],
    );
    const failure2 = item("failure2", "execution-over-budget");
    const failure3 = item("failure3", "task-failed");
    notifier.observe([item("third", "host-check"), failure1, failure2]);
    await clock.advance(15);
    notifier.observe([item("third", "host-check"), failure2, failure3]);
    await clock.advance(failSendAt + 119 - clock.now());
    assert.deepEqual(
      deliveries().map(({ data }) => data),
      [{ v: 1, k: "decision", n: 1, t: "decisions" }],
    );
    await clock.advance(1);
    assert.deepEqual(
      deliveries().map(({ data }) => data),
      [{ v: 1, k: "failure", n: 2, t: "problems" }],
    );

    rejectFetch = true;
    assert.doesNotThrow(() =>
      notifier.observe([item("failed-send", "goal-completed")]),
    );
    await clock.advance(10);
    assert.deepEqual(deliveries(), [
      {
        receiver: "/primary",
        data: { v: 1, k: "completion", n: 1, t: "goals" },
        topic: "completion",
        ttl: "600",
        urgency: "low",
      },
    ]);
    assert.deepEqual(warnings, ["Web Push delivery failed"]);
    assert.equal(await notifier.sendTest(primary), "failed");
    assert.deepEqual(
      deliveries().map(({ data }) => data),
      [{ v: 1, k: "test", n: 1, t: "goals" }],
    );

    rejectFetch = false;
    responseStatus = 410;
    notifier.observe([item("gone", "goal-completed")]);
    await clock.advance(120);
    assert.deepEqual(
      deliveries().map(({ data }) => data),
      [{ v: 1, k: "completion", n: 1, t: "goals" }],
    );
    assert.deepEqual(
      registry.subscriptions().map(({ id }) => id),
      [secondary],
    );
    assert.equal(
      fixture.store.operatorDeviceRead(
        (db) =>
          db
            .query<{ data: string }>(
              "SELECT data FROM events WHERE kind = 'operator.push-unsubscribed' AND subject_id = ?",
            )
            .get(primary)?.data,
      ),
      '{"reason":"gone"}',
    );
  } finally {
    notifier.close();
  }
});

test("manual test pushes are limited to one in-flight delivery per device", async () => {
  using fixture = orchestratorFixture("push-manual-");
  const registry = createDeviceRegistry({ store: fixture.store });
  const device = registry.redeem(registry.issuePairingCode().code, "Phone");
  assert.ok(device.ok);
  assert.ok(
    registry.setSubscription(device.id, {
      endpoint: "https://web.push.apple.com/test",
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: Buffer.alloc(16, 2).toString("base64url"),
    }),
  );
  const response = Promise.withResolvers<Response>();
  let sends = 0;
  const notifier = createPushNotifier({
    registry,
    keys: loadOrCreateVapidKeys(fixture.root),
    subject: "https://workplace.example.ts.net",
    fetch() {
      sends++;
      return response.promise;
    },
  });
  try {
    const pending = notifier.sendTest(device.id);
    assert.equal(await notifier.sendTest(device.id), "failed");
    assert.equal(sends, 1);
    response.resolve(new Response(null, { status: 201 }));
    assert.equal(await pending, "sent");
    assert.equal(await notifier.sendTest(device.id), "sent");
    assert.equal(sends, 2);
  } finally {
    notifier.close();
  }
});
