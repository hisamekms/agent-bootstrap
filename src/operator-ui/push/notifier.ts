import type { InboxItem } from "../../local-orchestrator/inbox.ts";
import type { DeviceRegistry } from "./devices.ts";
import {
  pushPayload,
  type NotificationKind,
  type PushKind,
} from "./payload.ts";
import { sendPush, type PushFetch, type PushResult } from "./send.ts";
import type { VapidKeys } from "./vapid.ts";

const kinds = ["decision", "failure", "completion"] as const;
type Subscription = ReturnType<DeviceRegistry["subscriptions"]>[number];
type Delivery = {
  pending: Map<string, { count: number; due: number }>;
  lastSend: Map<string, number>;
  wake?: { at: number; cancel(): void };
};

function classify({ kind, state }: InboxItem): NotificationKind | undefined {
  switch (kind) {
    case "goal-registration":
    case "task-registration":
    case "integration":
    case "host-check":
    case "pr-merge":
    case "secret-test-required":
      if (state !== "resolved") return "decision";
      break;
    case "task-failed":
    case "execution-over-budget":
      return "failure";
    case "goal-completed":
      return "completion";
  }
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
}: {
  registry: Pick<DeviceRegistry, "subscriptions" | "removeSubscription">;
  keys: VapidKeys;
  subject: string;
  fetch: PushFetch;
  now?: () => number;
  debounceMs?: number;
  minIntervalMs?: number;
  setTimer?: (callback: () => void, delay: number) => () => void;
}) {
  const seen = new Set<string>();
  const testing = new Set<string>();
  const deliveries = kinds.map<{ kind: NotificationKind; state: Delivery }>(
    (kind) => ({
      kind,
      state: { pending: new Map(), lastSend: new Map() },
    }),
  );
  let baseline = true;
  let closed = false;
  let decisions = 0;

  async function send(
    subscription: Subscription,
    kind: PushKind,
    count: number,
  ): Promise<PushResult> {
    try {
      if (closed) return "failed";
      const result = await sendPush({
        subscription,
        payload: pushPayload(kind, count),
        keys,
        subject,
        fetch,
        now: now(),
      });
      if (result === "gone" && !closed)
        registry.removeSubscription(subscription.id, "gone", subscription);
      return result;
    } catch {
      return "failed";
    }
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
          if (closed) return;
          try {
            const at = now();
            const enabled = new Map(
              registry
                .subscriptions()
                .filter(({ settings }) => settings[kind])
                .map((subscription) => [subscription.id, subscription]),
            );
            for (const [id, pending] of state.pending) {
              const subscription = enabled.get(id);
              if (!subscription) {
                state.pending.delete(id);
                continue;
              }
              if (pending.due > at) continue;
              state.pending.delete(id);
              const count = kind === "decision" ? decisions : pending.count;
              if (count > 0) {
                state.lastSend.set(id, at);
                void send(subscription, kind, count)
                  .then((result) => {
                    if (result === "failed" && !closed)
                      console.warn("Web Push delivery failed");
                  })
                  .catch(() => {});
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
    observe(items: readonly InboxItem[]) {
      if (closed) return;
      const first = baseline;
      baseline = false;
      const incoming: InboxItem[] = [];
      for (const item of items) {
        if (!seen.has(item.id) && !first) incoming.push(item);
        seen.add(item.id);
      }
      if (first) return;
      try {
        const subscriptions = registry.subscriptions();
        if (!subscriptions.length) {
          for (const { kind, state } of deliveries) {
            if (!state.pending.size) continue;
            state.pending.clear();
            schedule(kind, state);
          }
          return;
        }
        const counts = { decision: 0, failure: 0, completion: 0 };
        decisions = items.filter(
          (item) => classify(item) === "decision",
        ).length;
        for (const item of incoming) {
          const kind = classify(item);
          if (kind) counts[kind]++;
        }
        const at = now();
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
          if (count) {
            for (const id of enabled) {
              const pending = state.pending.get(id);
              if (pending) pending.count = Math.min(999, pending.count + count);
              else
                state.pending.set(id, {
                  count: Math.min(999, count),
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
    async sendTest(deviceId: string): Promise<PushResult> {
      if (closed || testing.has(deviceId)) return "failed";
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
      for (const { state } of deliveries) {
        state.wake?.cancel();
        delete state.wake;
        state.pending.clear();
        state.lastSend.clear();
      }
      seen.clear();
    },
  };
}
