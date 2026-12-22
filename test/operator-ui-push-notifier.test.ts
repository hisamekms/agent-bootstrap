import assert from "node:assert/strict";
import { createECDH } from "node:crypto";
import { test } from "node:test";
import {
  countHumanWaits,
  createHumanWaitDigestPoll,
  inboxLimit,
  pendingHumanWaitReminders,
  readHumanWaitSummary,
  remindHumanWaits,
  type InboxItem,
} from "../src/local-orchestrator/inbox.ts";
import { observeOperatorInbox } from "../src/local-orchestrator/operator-api.ts";
import { projectOperatorInbox } from "../src/local-orchestrator/operator-read.ts";
import { authRenewalNotices } from "../src/local-orchestrator/auth-notices.ts";
import { createDeviceRegistry } from "../src/operator-ui/push/devices.ts";
import { decryptPushPayload } from "../src/operator-ui/push/encrypt.ts";
import { createPushNotifier } from "../src/operator-ui/push/notifier.ts";
import { loadOrCreateVapidKeys } from "../src/operator-ui/push/vapid.ts";
import {
  openTestStore,
  orchestratorFixture,
} from "./local-orchestrator-fixture.ts";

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
  at: string | null = new Date().toISOString(),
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
    at,
  };
}

function fakeClock(at = Date.now()) {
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

test("auth renewal sends once per stage per device across a database reopen", async () => {
  using fixture = orchestratorFixture("push-auth-");
  let at = new Date(2026, 11, 5).getTime();
  const now = () => at;
  const registry = createDeviceRegistry({ store: fixture.store, now });
  const ua = createECDH("prime256v1");
  const p256dh = ua.generateKeys().toString("base64url");
  const authSecret = Buffer.alloc(16, 65);
  for (const name of ["phone", "tablet"]) {
    const device = registry.redeem(registry.issuePairingCode().code, name);
    assert.ok(device.ok);
    assert.ok(
      registry.setSubscription(device.id, {
        endpoint: `https://fcm.googleapis.com/${name}`,
        p256dh,
        auth: authSecret.toString("base64url"),
      }),
    );
  }
  const config = {
    authNotices: { secretEnv: { FIXTURE_KEY: "2026-12-20" } },
    secretEnv: {
      FIXTURE_KEY: { secret: "fixture", actors: ["Executor" as const] },
    },
  };
  const targets: string[] = [];
  function notifier(devices: typeof registry) {
    return createPushNotifier({
      registry: devices,
      keys: loadOrCreateVapidKeys(fixture.root),
      subject: "https://workplace.example.ts.net",
      now,
      async fetch(endpoint, { body }) {
        assert.ok(body instanceof Uint8Array);
        const plaintext = decryptPushPayload({
          body: Buffer.from(body),
          uaPrivate: ua.getPrivateKey(),
          authSecret,
        });
        assert.deepEqual(JSON.parse(plaintext.toString()), {
          v: 1,
          k: "auth-renewal",
          n: 1,
          t: "decisions",
        });
        targets.push(endpoint.pathname);
        return new Response(null, { status: 201 });
      },
    });
  }
  const original = notifier(registry);
  const observeTwice = (push: typeof original, day: number) => {
    at = new Date(2026, 11, day).getTime();
    const items = authRenewalNotices(
      config,
      "fixture-project",
      undefined,
      now(),
    );
    push.observe(items);
    push.observeAuthNotices(items);
    push.observeAuthNotices(items);
  };
  observeTwice(original, 5);
  assert.equal(targets.length, 0);
  observeTwice(original, 6);
  assert.deepEqual(targets.splice(0).sort(), ["/phone", "/tablet"]);
  original.close();
  fixture.store.close();
  using reopened = openTestStore(fixture.filename);
  const replacement = notifier(
    createDeviceRegistry({ store: reopened.store, now }),
  );
  try {
    observeTwice(replacement, 7);
    assert.equal(targets.length, 0);
    for (const day of [17, 20]) {
      observeTwice(replacement, day);
      assert.deepEqual(targets.splice(0).sort(), ["/phone", "/tablet"]);
    }
    observeTwice(replacement, 21);
    assert.equal(targets.length, 0);
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    replacement.close();
  }
});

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
      [{ v: 1, k: "failure", n: 1, t: "problems" }],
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

test("manual test pushes are limited to one in-flight delivery and one attempt per 30 seconds per device", async () => {
  using fixture = orchestratorFixture("push-manual-");
  const clock = fakeClock();
  const registry = createDeviceRegistry({
    store: fixture.store,
    now: clock.now,
  });
  const device = registry.redeem(registry.issuePairingCode().code, "Phone");
  assert.ok(device.ok);
  assert.ok(
    registry.setSubscription(device.id, {
      endpoint: "https://web.push.apple.com/test",
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: Buffer.alloc(16, 2).toString("base64url"),
    }),
  );
  let response = Promise.withResolvers<Response>();
  let stopping = false;
  let sends = 0;
  const notifier = createPushNotifier({
    registry,
    keys: loadOrCreateVapidKeys(fixture.root),
    subject: "https://workplace.example.ts.net",
    now: clock.now,
    stopping: () => stopping,
    fetch() {
      sends++;
      return response.promise;
    },
  });
  try {
    const pending = notifier.sendTest(device.id);
    assert.equal(await notifier.sendTest(device.id), "rate-limited");
    assert.equal(sends, 1);
    response.resolve(new Response(null, { status: 201 }));
    assert.equal(await pending, "sent");
    await clock.advance(29_999);
    assert.equal(await notifier.sendTest(device.id), "rate-limited");
    await clock.advance(1);
    assert.equal(await notifier.sendTest(device.id), "sent");
    assert.equal(sends, 2);

    await clock.advance(30_000);
    response = Promise.withResolvers<Response>();
    const stoppingDelivery = notifier.sendTest(device.id);
    stopping = true;
    response.resolve(new Response(null, { status: 410 }));
    assert.equal(await stoppingDelivery, "gone");
    assert.equal(registry.hasSubscriptions(), true);
  } finally {
    notifier.close();
  }
});

test("notifier sends one decision push when an AI approval is exhausted", async () => {
  using fixture = orchestratorFixture("push-approval-exhausted-");
  const clock = fakeClock();
  const registry = createDeviceRegistry({
    store: fixture.store,
    now: clock.now,
  });
  const device = registry.redeem(registry.issuePairingCode().code);
  assert.ok(device.ok);
  assert.ok(
    registry.setSubscription(device.id, {
      endpoint: "https://web.push.apple.com/test",
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: Buffer.alloc(16, 2).toString("base64url"),
    }),
  );
  const topics: string[] = [];
  const notifier = createPushNotifier({
    registry,
    keys: loadOrCreateVapidKeys(fixture.root),
    subject: "https://workplace.example.ts.net",
    fetch: async (_endpoint, init) => {
      topics.push(new Headers(init.headers).get("Topic")!);
      return new Response(null, { status: 201 });
    },
    ...clock,
    debounceMs: 10,
    minIntervalMs: 20,
  });
  try {
    const pending = {
      ...item("approval", "integration"),
      answer: {
        id: "proposal",
        kind: "integration" as const,
        digest: "digest",
        title: null,
        agentGates: [],
        takeover: true as const,
        approve: false,
        reject: false,
      },
    };
    notifier.observe([pending]);
    await clock.advance(10);
    assert.deepEqual(topics, []);

    const exhausted = {
      ...pending,
      answer: {
        ...pending.answer,
        agentFailed: { code: "contract-violation" },
      },
    };
    notifier.observe([exhausted]);
    await clock.advance(10);
    assert.deepEqual(topics, ["decision"]);

    notifier.observe([exhausted]);
    await clock.advance(30);
    assert.deepEqual(topics, ["decision"]);
  } finally {
    notifier.close();
  }
});

test("notifier ignores old items sliding into the window and re-baselines after inactivity", async () => {
  using fixture = orchestratorFixture("push-baseline-");
  const clock = fakeClock();
  const at = clock.now();
  const registry = createDeviceRegistry({
    store: fixture.store,
    now: clock.now,
  });
  const device = registry.redeem(registry.issuePairingCode().code);
  assert.ok(device.ok);
  const subscription = {
    endpoint: "https://web.push.apple.com/test",
    p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
    auth: Buffer.alloc(16, 2).toString("base64url"),
  };
  const topics: string[] = [];
  const notifier = createPushNotifier({
    registry,
    keys: loadOrCreateVapidKeys(fixture.root),
    subject: "https://workplace.example.ts.net",
    fetch: async (_endpoint, init) => {
      topics.push(new Headers(init.headers).get("Topic")!);
      return new Response(null, { status: 201 });
    },
    ...clock,
    debounceMs: 10,
  });
  try {
    assert.equal(notifier.active(), false);
    assert.ok(registry.setSubscription(device.id, subscription));
    assert.equal(notifier.active(), false);
    await clock.advance(5_000);
    assert.equal(notifier.active(), true);
    const existingSecret = item(
      "existing-secret",
      "secret-test-required",
      "open",
      null,
    );
    notifier.observe([existingSecret]);
    const oldFailure = item(
      "old",
      "task-failed",
      "open",
      new Date(at - 60_000).toISOString(),
    );
    notifier.observe([
      oldFailure,
      item("resolved-failure", "task-failed", "resolved"),
    ]);
    notifier.observe([existingSecret, oldFailure]);
    await clock.advance(10);
    assert.deepEqual(topics, []);
    notifier.observe([
      existingSecret,
      item("new-secret", "secret-test-required", "open", null),
    ]);
    await clock.advance(10);
    assert.deepEqual(topics, ["decision"]);

    registry.removeSubscription(device.id, "operator");
    await clock.advance(5_000);
    assert.equal(notifier.active(), false);
    const whileInactive = item("inactive", "goal-completed");
    assert.ok(registry.setSubscription(device.id, subscription));
    await clock.advance(5_000);
    assert.equal(notifier.active(), true);
    notifier.observe([whileInactive]);
    await clock.advance(10);
    assert.deepEqual(topics, ["decision"]);
    notifier.observe([
      whileInactive,
      item("after-reactivation", "goal-completed"),
    ]);
    await clock.advance(10);
    assert.deepEqual(topics, ["decision", "completion"]);

    const held = {
      ...item(
        "held",
        "task-v2-held",
        "seen",
        new Date(at - 12 * 3_600_000).toISOString(),
      ),
      reminder: {
        id: "receipt",
        at: new Date(clock.now()).toISOString(),
        waitedMs: 12 * 3_600_000,
        text: markers[0]!,
      },
    };
    await clock.advance(120_000);
    notifier.observe([held], {
      ids: new Set([held.reminder.id]),
      readCurrentInbox: () => [held],
    });
    await clock.advance(10);
    assert.deepEqual(topics, ["decision", "completion", "decision"]);

    await clock.advance(120_000);
    notifier.observe([held]);
    await clock.advance(10);
    assert.deepEqual(topics, ["decision", "completion", "decision"]);

    const anotherHold = {
      ...held,
      id: "another-hold",
      reminder: { ...held.reminder, id: "another-receipt" },
    };
    let current: InboxItem[] = [held, anotherHold];
    notifier.observe(current, {
      ids: new Set([anotherHold.reminder.id]),
      readCurrentInbox: () => current,
    });
    current = [held, { ...anotherHold, state: "resolved" }];
    notifier.observe(current);
    await clock.advance(10);
    assert.deepEqual(topics, ["decision", "completion", "decision"]);
  } finally {
    notifier.close();
  }
});

test("the Operator API observer delivers off-page reminders once and skips answered waits", async () => {
  using fixture = orchestratorFixture("push-off-page-reminder-");
  const { store } = fixture;
  const source = { store, target: fixture.root };
  const clock = fakeClock();
  const hour = 3_600_000;
  const registry = createDeviceRegistry({ store, now: clock.now });
  const device = registry.redeem(registry.issuePairingCode().code);
  assert.ok(device.ok);
  assert.ok(
    registry.setSubscription(device.id, {
      endpoint: "https://web.push.apple.com/test",
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: Buffer.alloc(16, 2).toString("base64url"),
    }),
  );
  const content = {
    title: "Goal",
    description: "",
    acceptance: ["Pass"],
    scope: {
      paths: ["src/"],
      profiles: ["base"],
      actors: ["Executor"],
      maxTasks: 4,
      budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
    },
  };
  const propose = () => store.proposeGoal(content, { kind: "operator" });
  const old = propose();
  const later = propose();
  store.workflowWrite((db) => {
    const backdate = db.query(
      "UPDATE proposals SET created_at = ? WHERE id = ?",
    );
    backdate.run(new Date(clock.now() - 13 * hour).toISOString(), old.id);
    backdate.run(new Date(clock.now() - 11 * hour).toISOString(), later.id);
  });
  for (let i = 0; i < inboxLimit; i++) propose();

  const topics: string[] = [];
  const notifier = createPushNotifier({
    registry,
    keys: loadOrCreateVapidKeys(fixture.root),
    subject: "https://workplace.example.ts.net",
    fetch: async (_endpoint, init) => {
      topics.push(new Headers(init.headers).get("Topic")!);
      return new Response(null, { status: 201 });
    },
    ...clock,
  });
  function poll(reminders = new Set<string>()) {
    const items = projectOperatorInbox(source, {
      includeResolved: true,
      now: clock.now(),
    });
    assert.equal(items.length, inboxLimit);
    assert.ok(
      items.every(
        ({ subject }) =>
          subject.proposalId !== old.id && subject.proposalId !== later.id,
      ),
    );
    observeOperatorInbox(source, notifier.observe, items, reminders);
  }
  try {
    poll();
    const first = remindHumanWaits(source, [12 * hour], clock.now);
    assert.equal(first.size, 1);
    poll(first);
    await clock.advance(1_000);
    poll();
    await clock.advance(9_000);
    assert.deepEqual(topics, ["decision"]);

    await clock.advance(hour);
    const second = remindHumanWaits(source, [12 * hour], clock.now);
    assert.equal(second.size, 1);
    poll(second);
    await clock.advance(1_000);
    poll();
    store.decide(later.id, {
      digest: later.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    await clock.advance(9_000);
    assert.deepEqual(topics, ["decision"]);
    assert.equal(remindHumanWaits(source, [12 * hour], clock.now).size, 0);
  } finally {
    notifier.close();
  }
});

test("an audited reminder survives zero subscriptions and a restart during debounce", async () => {
  using fixture = orchestratorFixture("push-reminder-retry-");
  const clock = fakeClock();
  const source = { store: fixture.store, target: fixture.root };
  const registry = createDeviceRegistry({
    store: source.store,
    now: clock.now,
  });
  source.store.proposeGoal(
    {
      title: "Goal",
      description: "",
      acceptance: ["Pass"],
      scope: {
        paths: ["src/"],
        profiles: ["base"],
        actors: ["Executor"],
        maxTasks: 1,
        budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
      },
    },
    { kind: "operator" },
  );
  await clock.advance(3_600_000 + 1_000);
  assert.equal(registry.hasSubscriptions(), false);
  const issued = remindHumanWaits(source, undefined, clock.now);
  assert.equal(issued.size, 1);
  assert.deepEqual(pendingHumanWaitReminders(source), issued);

  const device = registry.redeem(registry.issuePairingCode().code);
  assert.ok(device.ok);
  assert.ok(
    registry.setSubscription(device.id, {
      endpoint: "https://web.push.apple.com/test",
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
      auth: Buffer.alloc(16, 2).toString("base64url"),
    }),
  );
  let sends = 0;
  let failTimerRead = false;
  const createNotifier = (devices: typeof registry) =>
    createPushNotifier({
      registry: {
        ...devices,
        subscriptions() {
          if (failTimerRead)
            throw new Error("device journal temporarily unavailable");
          return devices.subscriptions();
        },
      },
      keys: loadOrCreateVapidKeys(fixture.root),
      subject: "https://workplace.example.ts.net",
      ...clock,
      debounceMs: 10,
      minIntervalMs: 20,
      fetch: async () => {
        sends++;
        return new Response(null, { status: 201 });
      },
    });
  const observe = (
    current: typeof source,
    notifier: ReturnType<typeof createNotifier>,
  ) =>
    observeOperatorInbox(
      current,
      notifier.observe,
      projectOperatorInbox(current),
      pendingHumanWaitReminders(current),
    );

  const original = createNotifier(registry);
  observe(source, original);
  original.close();
  await clock.advance(10);
  assert.equal(sends, 0);

  using reopened = openTestStore(fixture.filename);
  const reloaded = { ...source, store: reopened.store };
  const notifier = createNotifier(
    createDeviceRegistry({ store: reloaded.store, now: clock.now }),
  );
  try {
    assert.deepEqual(pendingHumanWaitReminders(reloaded), issued);
    observe(reloaded, notifier);
    failTimerRead = true;
    await clock.advance(10);
    assert.equal(sends, 0);
    assert.deepEqual(pendingHumanWaitReminders(reloaded), issued);
    failTimerRead = false;
    observe(reloaded, notifier);
    await clock.advance(10);
    assert.equal(sends, 1);
    assert.equal(pendingHumanWaitReminders(reloaded).size, 0);
    observe(reloaded, notifier);
    await clock.advance(30);
    assert.equal(sends, 1);
  } finally {
    notifier.close();
  }
});

test("the local-time digest sends one decision push per opted-in device and slot", async () => {
  using fixture = orchestratorFixture("push-digest-");
  const clock = fakeClock(new Date(2026, 11, 21, 8, 14).getTime());
  const { now } = clock;
  const advanceTo = (hours: number, minutes: number) =>
    clock.advance(new Date(2026, 11, 21, hours, minutes).getTime() - now());
  const registry = createDeviceRegistry({ store: fixture.store, now });
  const ua = createECDH("prime256v1");
  const p256dh = ua.generateKeys().toString("base64url");
  const authSecret = Buffer.alloc(16, 65);
  for (const name of ["phone", "tablet"]) {
    const device = registry.redeem(registry.issuePairingCode().code, name);
    assert.ok(device.ok);
    assert.ok(
      registry.setSubscription(device.id, {
        endpoint: `https://fcm.googleapis.com/${name}`,
        p256dh,
        auth: authSecret.toString("base64url"),
      }),
    );
    if (name === "tablet")
      assert.ok(
        registry.setSettings(device.id, {
          decision: false,
          failure: true,
          completion: true,
        }),
      );
  }

  const deliveries: unknown[] = [];
  const source = { store: fixture.store, target: fixture.root };
  let failDigestRead = false;
  const notifier = createPushNotifier({
    registry,
    keys: loadOrCreateVapidKeys(fixture.root),
    subject: "https://workplace.example.ts.net",
    ...clock,
    readBadgeCount: () => countHumanWaits(source),
    readDigestSummary(at) {
      if (failDigestRead) throw new Error("inbox unavailable");
      return readHumanWaitSummary(source, at);
    },
    async fetch(endpoint, { body, headers }) {
      assert.ok(body instanceof Uint8Array);
      deliveries.push([
        endpoint.pathname,
        new Headers(headers).get("Topic"),
        new Headers(headers).get("TTL"),
        JSON.parse(
          decryptPushPayload({
            body: Buffer.from(body),
            uaPrivate: ua.getPrivateKey(),
            authSecret,
          }).toString(),
        ),
      ]);
      return new Response(null, { status: 201 });
    },
  });
  const times = () => ["08:15", "20:30"];
  const poll = createHumanWaitDigestPoll(source, times, now);
  const notify = (check = poll) => {
    const digest = check();
    if (digest) notifier.sendDigest(digest);
  };
  const proposeGoalAt = (hours: number) => {
    const proposal = fixture.store.proposeGoal(
      {
        title: markers[0]!,
        description: "",
        acceptance: ["Pass"],
        scope: {
          paths: ["src/"],
          profiles: ["base"],
          actors: ["Executor"],
          maxTasks: 4,
          budgets: { maxExecutionMs: 1000, maxRetries: 1, maxTokens: 500 },
        },
      },
      { kind: "operator" },
    );
    fixture.store.workflowWrite((db) => {
      db.query("UPDATE proposals SET created_at = ? WHERE id = ?").run(
        new Date(2026, 11, 21, hours).toISOString(),
        proposal.id,
      );
    });
    return proposal;
  };
  const approve = ({ id, digest }: ReturnType<typeof proposeGoalAt>) =>
    fixture.store.decide(id, {
      digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
  const queueDigest = () =>
    notifier.sendDigest({
      ...readHumanWaitSummary(source, now()),
      expiresAt: now() + 3_600_000,
    });
  try {
    await advanceTo(8, 15);
    notify();
    assert.deepEqual(deliveries, []);
    const proposal = proposeGoalAt(17);
    assert.equal(countHumanWaits(source), 1);
    await advanceTo(20, 29);
    notify();
    assert.deepEqual(deliveries, []);
    await advanceTo(21, 0);
    notify(createHumanWaitDigestPoll(source, () => [], now));
    assert.deepEqual(deliveries, []);
    const reminders = remindHumanWaits(source, undefined, now);
    assert.equal(reminders.size, 1);
    observeOperatorInbox(
      source,
      notifier.observe,
      projectOperatorInbox(source),
      reminders,
    );
    notify();
    await clock.advance(20_000);
    notify();
    using reopened = openTestStore(fixture.filename);
    notify(
      createHumanWaitDigestPoll(
        { ...source, store: reopened.store },
        times,
        now,
      ),
    );
    assert.deepEqual(deliveries, [
      [
        "/phone",
        "decision-digest",
        "40500",
        { v: 1, k: "decision", n: 1, t: "decisions", b: 1, h: 4 },
      ],
    ]);
    await clock.advance(99_999);
    assert.equal(deliveries.length, 1);
    await clock.advance(1);
    assert.deepEqual(deliveries[1], [
      "/phone",
      "decision",
      "3600",
      { v: 1, k: "decision", n: 1, t: "decisions", b: 1 },
    ]);
    assert.equal(reminders.size, 0);

    // The same interval applies when a decision push precedes a digest.
    const newer = proposeGoalAt(20);
    assert.deepEqual(readHumanWaitSummary(source, now()), {
      count: 2,
      oldestHours: 4,
    });
    queueDigest();
    approve(proposal);
    await clock.advance(119_999);
    assert.equal(deliveries.length, 2);
    await clock.advance(1);
    assert.deepEqual(deliveries[2], [
      "/phone",
      "decision-digest",
      "3480",
      { v: 1, k: "decision", n: 1, t: "decisions", b: 1, h: 1 },
    ]);

    // Fall back to the queued snapshot only when the inbox read fails.
    notifier.sendDigest({ count: 1, expiresAt: now() + 3_600_000 });
    failDigestRead = true;
    await clock.advance(120_000);
    failDigestRead = false;
    assert.deepEqual(deliveries[3], [
      "/phone",
      "decision-digest",
      "3480",
      { v: 1, k: "decision", n: 1, t: "decisions", b: 1, d: true },
    ]);

    queueDigest();
    approve(newer);
    await clock.advance(120_000);
    assert.equal(deliveries.length, 4);
    // A non-decision push also carries the current badge count, including zero.
    assert.equal(countHumanWaits(source), 0);
    const phone = registry
      .subscriptions()
      .find(({ endpoint }) => endpoint.endsWith("/phone"));
    assert.ok(phone);
    assert.equal(await notifier.sendTest(phone.id), "sent");
    assert.deepEqual(deliveries.slice(4), [
      ["/phone", "test", "3600", { v: 1, k: "test", n: 1, t: "goals", b: 0 }],
    ]);
    const plannerAnswers = [
      { basis: "repo-doc", answered: 0, overturned: 1, askHuman: true },
    ] as const;
    notifier.sendDigest({ count: 1, expiresAt: now() + 3_600_000 });
    notifier.sendDigest({
      count: 0,
      plannerAnswers,
      expiresAt: now() + 3_600_000,
    });
    await clock.advance(120_000);
    assert.deepEqual(deliveries.slice(5), [
      [
        "/phone",
        "decision-digest",
        "3600",
        { v: 1, k: "decision", n: 1, t: "decisions", b: 1, d: true },
      ],
      [
        "/phone",
        "decision-digest",
        "3480",
        {
          v: 1,
          k: "decision",
          n: 1,
          t: "decisions",
          b: 0,
          d: true,
          p: plannerAnswers,
        },
      ],
    ]);
  } finally {
    notifier.close();
  }
});
