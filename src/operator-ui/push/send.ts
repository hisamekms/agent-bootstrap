import type { PushSubscription } from "./devices.ts";
import { encryptPushPayload } from "./encrypt.ts";
import { checkPushEndpoint } from "./endpoint.ts";
import { pushPayload, pushTopic, type PushPayload } from "./payload.ts";
import {
  decodeBase64Url,
  vapidAuthorization,
  type VapidKeys,
} from "./vapid.ts";

export type PushFetch = (input: URL, init: RequestInit) => Promise<Response>;
export type PushResult = "sent" | "gone" | "failed";

const delivery = {
  decision: { ttl: 3600, urgency: "high" },
  failure: { ttl: 3600, urgency: "normal" },
  completion: { ttl: 600, urgency: "low" },
  "auth-renewal": { ttl: 3600, urgency: "normal" },
  test: { ttl: 3600, urgency: "high" },
} as const;

export async function sendPush({
  subscription,
  payload,
  keys,
  subject,
  fetch,
  now,
  ttl,
  urgency,
}: {
  subscription: PushSubscription;
  payload: PushPayload;
  keys: VapidKeys;
  subject: string;
  fetch: PushFetch;
  now: number;
  ttl?: number;
  urgency?: "very-low" | "low" | "normal" | "high";
}): Promise<PushResult> {
  try {
    const endpoint = checkPushEndpoint(subscription.endpoint);
    if (!Object.hasOwn(delivery, payload.k)) return "failed";
    const defaults = delivery[payload.k];
    const body = encryptPushPayload({
      plaintext: Buffer.from(
        JSON.stringify(
          pushPayload(
            payload.k,
            payload.n,
            payload.b,
            payload.h,
            payload.d,
            payload.p,
          ),
        ),
      ),
      uaPublic: decodeBase64Url(subscription.p256dh, 65),
      authSecret: decodeBase64Url(subscription.auth, 16),
    });
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: vapidAuthorization({ endpoint, keys, subject, now }),
        TTL: String(ttl ?? defaults.ttl),
        Urgency: urgency ?? defaults.urgency,
        ...(payload.k === "auth-renewal"
          ? {}
          : {
              Topic:
                payload.d || payload.h !== undefined
                  ? "decision-digest"
                  : pushTopic(payload.k),
            }),
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
      },
      body: Uint8Array.from(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404 || response.status === 410) return "gone";
    return response.ok ? "sent" : "failed";
  } catch {
    return "failed";
  }
}
