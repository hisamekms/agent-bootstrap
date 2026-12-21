import type { InboxReminderObservation } from "../../local-orchestrator/operator-api.ts";
import {
  aiPending,
  isPendingDecision,
} from "../../local-orchestrator/operator-attention.ts";
import type { operatorInbox } from "../../local-orchestrator/operator-read.ts";
import type { DeviceRegistry } from "./devices.ts";
import {
  pushPayload,
  type NotificationKind,
  type PushKind,
} from "./payload.ts";
import { sendPush, type PushFetch, type PushResult } from "./send.ts";
import type { VapidKeys } from "./vapid.ts";

const kinds = ["decision", "failure", "completion"] as const;
const baselineTolerance = 60_000;
const testInterval = 30_000;
type OperatorInboxItem = ReturnType<typeof operatorInbox>[number];
type Subscription = ReturnType<DeviceRegistry["subscriptions"]>[number];
type Delivery = {
  pending: Map<string, { count: number; due: number; reminders: Set<string> }>;
  lastSend: Map<string, number>;
  inFlightReminders: Map<string, readonly string[]>;
  wake?: { at: number; cancel(): void };
};

export function classify(
  item: OperatorInboxItem,
): NotificationKind | undefined {
  if (
    item.kind === "auth-renewal" ||
    (item.kind === "workplace-update" && item.id.endsWith(":unknown"))
  )
    return;
  if (item.kind === "task-failed" && item.state !== "resolved")
    return "failure";
  if (item.kind === "goal-completed") return "completion";
  if (isPendingDecision(item) && !aiPending(item)) return "decision";
}

function timer(callback: () => void, delay: number) {
  const handle = setTimeout(callback, delay);
  handle.unref();
  return () => clearTimeout(handle);
}

export type PushNotifier = ReturnType<typeof createPushNotifier>;

export function createPushNotifier({
  registry,
  keys,
  subject,
  fetch,
  now = Date.now,
  debounceMs = 10_000,
  minIntervalMs = 120_000,
  setTimer = timer,
  stopping = () => false,
  readBadgeCount,
}: {
  registry: Pick<
    DeviceRegistry,
    | "subscriptions"
    | "hasSubscriptions"
    | "removeSubscription"
    | "claimAuthNotice"
  >;
  keys: VapidKeys;
  subject: string;
  fetch: PushFetch;
  now?: () => number;
  debounceMs?: number;
  minIntervalMs?: number;
  setTimer?: (callback: () => void, delay: number) => () => void;
  stopping?: () => boolean;
  readBadgeCount?: () => number;
}) {
  const seen = new Set<string>();
  const testing = new Set<string>();
  const lastTest = new Map<string, number>();
  const deliveries = kinds.map<{ kind: NotificationKind; state: Delivery }>(
    (kind) => ({
      kind,
      state: {
        pending: new Map(),
        lastSend: new Map(),
        inFlightReminders: new Map(),
      },
    }),
  );
  let baselineAt: number | undefined;
  let subscriptionCheck: { active: boolean; until: number } | undefined;
  let closed = false;
  let decisions = 0;
  let reminderObservation: InboxReminderObservation | undefined;

  function resetBaseline() {
    baselineAt = undefined;
    seen.clear();
    reminderObservation = undefined;
    for (const { state } of deliveries) {
      state.wake?.cancel();
      delete state.wake;
      state.pending.clear();
    }
  }

  async function send(
    subscription: Subscription,
    kind: PushKind,
    count: number,
    oldestHours?: number,
  ): Promise<PushResult> {
    try {
      if (closed || stopping()) return "failed";
      let badgeCount: number | undefined;
      try {
        badgeCount = oldestHours === undefined ? readBadgeCount?.() : count;
      } catch {
        // A failed count read must not suppress an existing notification.
      }
      const result = await sendPush({
        subscription,
        payload: pushPayload(kind, count, badgeCount, oldestHours),
        keys,
        subject,
        fetch,
        now: now(),
      });
      if (result === "gone" && !closed && !stopping())
        registry.removeSubscription(subscription.id, "gone", subscription);
      return result;
    } catch {
      return "failed";
    }
  }

  function currentDecisions() {
    const ids = new Set<string>();
    let count = 0;
    for (const item of reminderObservation?.readCurrentInbox() ?? []) {
      if (classify(item) !== "decision") continue;
      count++;
      if (item.reminder) ids.add(item.reminder.id);
    }
    return { count, ids };
  }

  function schedule(kind: NotificationKind, state: Delivery) {
    let due = Infinity;
    for (const pending of state.pending.values())
      due = Math.min(due, pending.due);
    if (state.wake?.at === due) return;
    state.wake?.cancel();
    delete state.wake;
    if (!Number.isFinite(due)) return;
    state.wake = {
      at: due,
      cancel: setTimer(
        () => {
          delete state.wake;
          try {
            if (closed || stopping()) return;
            const at = now();
            const enabled = new Map(
              registry
                .subscriptions()
                .filter(({ settings }) => settings[kind])
                .map((subscription) => [subscription.id, subscription]),
            );
            let live: ReturnType<typeof currentDecisions> | undefined;
            for (const [id, pending] of state.pending) {
              const subscription = enabled.get(id);
              if (!subscription) {
                state.pending.delete(id);
                continue;
              }
              if (pending.due > at) continue;
              if (state.inFlightReminders.has(id)) {
                pending.due = at + Math.max(1, debounceMs);
                continue;
              }
              let count = kind === "decision" ? decisions : pending.count;
              let liveReminders: string[] = [];
              if (pending.reminders.size) {
                try {
                  // The last poll may have omitted a still-open wait beyond the inbox limit.
                  const { count: liveCount, ids } = (live ??=
                    currentDecisions());
                  liveReminders = [...pending.reminders].filter((id) =>
                    ids.has(id),
                  );
                  if (liveReminders.length) count = liveCount;
                  else if (!pending.count) count = 0;
                } catch {
                  pending.due = at + Math.max(1, debounceMs);
                  continue;
                }
              }
              state.pending.delete(id);
              if (count > 0) {
                state.lastSend.set(id, at);
                const observation = reminderObservation;
                if (liveReminders.length)
                  state.inFlightReminders.set(id, liveReminders);
                void send(subscription, kind, count)
                  .then((result) => {
                    if (result === "sent" && liveReminders.length)
                      observation?.markDelivered?.(liveReminders);
                    if (result === "failed" && !closed)
                      console.warn("Web Push delivery failed");
                  })
                  .catch(() => {})
                  .finally(() => state.inFlightReminders.delete(id));
              }
            }
            schedule(kind, state);
          } catch {
            state.pending.clear();
          }
        },
        Math.max(0, due - now()),
      ),
    };
  }

  return {
    active(): boolean {
      if (closed || stopping()) return false;
      const at = now();
      if (!subscriptionCheck || at >= subscriptionCheck.until) {
        const active = registry.hasSubscriptions();
        subscriptionCheck = { active, until: at + 5_000 };
        if (!active) resetBaseline();
      }
      return subscriptionCheck.active;
    },
    observe(
      items: readonly OperatorInboxItem[],
      reminders?: InboxReminderObservation,
    ) {
      if (closed || stopping()) return;
      try {
        const subscriptions = registry.subscriptions();
        if (!subscriptions.length) {
          subscriptionCheck = { active: false, until: now() + 5_000 };
          resetBaseline();
          return;
        }
        const at = now();
        const cutoff =
          baselineAt === undefined ? undefined : baselineAt - baselineTolerance;
        baselineAt ??= at;
        const counts = { decision: 0, failure: 0, completion: 0 };
        const newReminders = new Set<string>();
        decisions = 0;
        for (const item of items) {
          const kind = classify(item);
          if (!kind) continue;
          if (kind === "decision") decisions++;
          if (
            kind === "decision" &&
            item.reminder &&
            reminders?.ids.has(item.reminder.id)
          )
            newReminders.add(item.reminder.id);
          if (
            cutoff !== undefined &&
            !seen.has(item.id) &&
            (item.at === null
              ? item.kind === "secret-test-required" ||
                item.kind === "workplace-update"
              : Date.parse(item.at) >= cutoff)
          )
            counts[kind]++;
          seen.add(item.id);
        }
        if (newReminders.size) reminderObservation = reminders;
        for (const { kind, state } of deliveries) {
          for (const [id, sentAt] of state.lastSend)
            if (at - sentAt >= minIntervalMs) state.lastSend.delete(id);
          const enabled = new Set(
            subscriptions
              .filter(({ settings }) => settings[kind])
              .map(({ id }) => id),
          );
          for (const id of state.pending.keys())
            if (!enabled.has(id)) state.pending.delete(id);
          const count = counts[kind];
          const fresh = kind === "decision" ? [...newReminders] : [];
          if (count || fresh.length) {
            for (const id of enabled) {
              const inFlight = state.inFlightReminders.get(id);
              const unqueued = inFlight
                ? fresh.filter((reminder) => !inFlight.includes(reminder))
                : fresh;
              if (!count && !unqueued.length) continue;
              const pending = state.pending.get(id);
              if (pending) {
                pending.count = Math.min(999, pending.count + count);
                for (const reminder of unqueued)
                  pending.reminders.add(reminder);
              } else
                state.pending.set(id, {
                  count: Math.min(999, count),
                  reminders: new Set(unqueued),
                  due: Math.max(
                    at + debounceMs,
                    (state.lastSend.get(id) ?? -Infinity) + minIntervalMs,
                  ),
                });
            }
          }
          schedule(kind, state);
        }
      } catch {
        // A journal or timer failure must not interrupt inbox polling.
      }
    },
    sendDigest({ count, oldestHours }: { count: number; oldestHours: number }) {
      if (!count || closed || stopping()) return;
      for (const subscription of registry.subscriptions()) {
        if (subscription.settings.decision)
          void send(subscription, "decision", count, oldestHours).then(
            (result) => {
              if (result === "failed" && !closed)
                console.warn("Web Push delivery failed");
            },
          );
      }
    },
    observeAuthNotices(items: readonly OperatorInboxItem[]) {
      if (!items.length || closed || stopping()) return;
      try {
        for (const subscription of registry.subscriptions()) {
          for (const item of items) {
            if (item.kind !== "auth-renewal" || item.state === "resolved")
              continue;
            // Claim before sending: an ambiguous result must not lead to a
            // second push after a crash or restart.
            if (registry.claimAuthNotice(subscription.id, item.id))
              void send(subscription, "auth-renewal", 1).then((result) => {
                if (result === "failed" && !closed)
                  console.warn("Web Push delivery failed");
              });
          }
        }
      } catch {
        // A journal failure must not interrupt Workplace or send unclaimed pushes.
      }
    },
    async sendTest(deviceId: string): Promise<PushResult | "rate-limited"> {
      if (closed || stopping()) return "failed";
      const at = now();
      for (const [id, testedAt] of lastTest)
        if (at - testedAt >= testInterval) lastTest.delete(id);
      if (lastTest.has(deviceId) || testing.has(deviceId))
        return "rate-limited";
      lastTest.set(deviceId, at);
      testing.add(deviceId);
      try {
        const subscription = registry
          .subscriptions()
          .find(({ id }) => id === deviceId);
        return subscription ? await send(subscription, "test", 1) : "failed";
      } catch {
        return "failed";
      } finally {
        testing.delete(deviceId);
      }
    },
    close() {
      closed = true;
      resetBaseline();
      for (const { state } of deliveries) {
        state.lastSend.clear();
      }
      lastTest.clear();
    },
  };
}
