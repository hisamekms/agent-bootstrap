import {
  ECDH,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { OrchestratorStore } from "../../local-orchestrator/store.ts";
import { checkPushEndpoint } from "./endpoint.ts";
import { decodeBase64Url } from "./vapid.ts";

const minute = 60_000;
const pairingWindow = 15 * minute;
const deviceLifetime = 90 * 24 * 60 * minute;
const idleLifetime = 30 * 24 * 60 * minute;
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const active =
  "operator_devices.revoked_at IS NULL AND operator_devices.expires_at > ? " +
  "AND coalesce(operator_devices.last_used_at, operator_devices.created_at) >= ?";

export type PushSubscription = {
  endpoint: string;
  p256dh: string;
  auth: string;
};
export type PushSettings = {
  decision: boolean;
  failure: boolean;
  completion: boolean;
};

type SettingsRow = {
  notify_decision: number;
  notify_failure: number;
  notify_completion: number;
};
type DeviceRow = SettingsRow & {
  id: string;
  name: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  subscribed: number;
};

function settings(row: SettingsRow): PushSettings {
  return {
    decision: row.notify_decision === 1,
    failure: row.notify_failure === 1,
    completion: row.notify_completion === 1,
  };
}

function hash(secret: string) {
  return createHash("sha256").update(secret).digest();
}

function timestamp(milliseconds: number) {
  return new Date(milliseconds).toISOString();
}

type PairingResult =
  | { ok: true; id: string; credential: string; expiresAt: string }
  | {
      ok: false;
      reason:
        "invalid" | "name-invalid" | "expired" | "locked" | "write-failed";
    };

export type DeviceRegistry = ReturnType<typeof createDeviceRegistry>;

export function createDeviceRegistry({
  store,
  now = Date.now,
  random = randomBytes,
  stopping = () => false,
}: {
  store: OrchestratorStore;
  now?: () => number;
  random?: (length: number) => Buffer;
  stopping?: () => boolean;
}) {
  let pairing: { code: string; expires: number; failures: number } | undefined;
  let failures: number[] = [];
  const touched = new Map<string, number>();
  const revokeListeners = new Set<(id: string) => void>();

  function activeAt(at = now()): [string, string] {
    return [timestamp(at), timestamp(at - idleLifetime)];
  }

  function lookup(id: string) {
    if (!uuid.test(id)) return undefined;
    return (
      store.operatorDeviceRead((db) =>
        db
          .query<{ id: string; name: string; secret_hash: string }>(
            `SELECT id, name, secret_hash FROM operator_devices WHERE id = ? AND ${active}`,
          )
          .get(id, ...activeAt()),
      ) ?? undefined
    );
  }

  function failed(at: number, reason: "invalid" | "expired"): PairingResult {
    failures.push(at);
    if (failures.length < 10) return { ok: false, reason };
    try {
      if (!stopping())
        store.operatorDeviceWrite((_db, audit) =>
          audit("operator.pairing-locked", "pairing", {}),
        );
    } catch {
      // Keep the in-memory lock even if the journal is unavailable.
    }
    return { ok: false, reason: "locked" };
  }

  return {
    verify(credential: string): { id: string; name: string } | undefined {
      if (
        typeof credential !== "string" ||
        credential.length !== 80 ||
        credential[36] !== "."
      )
        return;
      const id = credential.slice(0, 36);
      const secret = credential.slice(37);
      try {
        decodeBase64Url(secret, 32);
      } catch {
        return;
      }
      const row = lookup(id);
      if (!row) return;
      const expected = Buffer.from(row.secret_hash, "hex");
      if (expected.length === 32 && timingSafeEqual(hash(secret), expected))
        return { id: row.id, name: row.name };
    },
    isActive(id: string): boolean {
      return lookup(id) !== undefined;
    },
    auditSession(id: string, sessionId: string, phase: "opened" | "closed") {
      store.operatorDeviceWrite((_db, audit) =>
        audit(`operator.device-session-${phase}`, id, { sessionId }),
      );
    },
    touch(id: string): void {
      if (stopping()) return;
      const at = now();
      for (const [deviceId, last] of touched)
        if (at - last >= minute) touched.delete(deviceId);
      if (touched.has(id)) return;
      store.operatorDeviceWrite((db) =>
        db
          .query(
            `UPDATE operator_devices SET last_used_at = ? WHERE id = ? AND ${active}`,
          )
          .run(timestamp(at), id, ...activeAt(at)),
      );
      touched.set(id, at);
    },
    issuePairingCode() {
      const code = Array.from(random(8), (byte) =>
        alphabet.charAt(byte & 31),
      ).join("");
      const at = now();
      const issuedAt = timestamp(at);
      const expires = at + 5 * minute;
      const expiresAt = timestamp(expires);
      store.operatorDeviceWrite((_db, audit) =>
        audit("operator.pairing-code-issued", "pairing", { expiresAt }),
      );
      pairing = { code, expires, failures: 0 };
      failures = [];
      return {
        code: `${code.slice(0, 4)}-${code.slice(4)}`,
        issuedAt,
        expiresAt,
      };
    },
    redeem(code: string, name = "iPhone"): PairingResult {
      const trimmed = name.trim() || "iPhone";
      if ([...trimmed].length > 40 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name))
        return { ok: false, reason: "name-invalid" };
      const at = now();
      if (!pairing) return { ok: false, reason: "invalid" };
      if (at >= pairing.expires) {
        pairing = undefined;
        return { ok: false, reason: "expired" };
      }
      failures = failures.filter((failure) => at - failure < pairingWindow);
      if (failures.length >= 10) return { ok: false, reason: "locked" };
      const normalized = code
        .toUpperCase()
        .replace(/[- ]/g, "")
        .replace(/O/g, "0")
        .replace(/[IL]/g, "1");
      const supplied = Buffer.from(normalized);
      if (
        supplied.length !== 8 ||
        !timingSafeEqual(supplied, Buffer.from(pairing.code))
      ) {
        if (++pairing.failures >= 5) pairing = undefined;
        return failed(at, "invalid");
      }

      pairing = undefined;
      const id = randomUUID();
      const secret = random(32).toString("base64url");
      const expiresAt = timestamp(at + deviceLifetime);
      try {
        store.operatorDeviceWrite((db, audit) => {
          db.query(
            "INSERT INTO operator_devices (id, name, secret_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
          ).run(
            id,
            trimmed,
            hash(secret).toString("hex"),
            timestamp(at),
            expiresAt,
          );
          audit("operator.device-paired", id, { name: trimmed });
        });
      } catch {
        return { ok: false, reason: "write-failed" };
      }
      return { ok: true, id, credential: `${id}.${secret}`, expiresAt };
    },
    list() {
      const at = timestamp(now());
      return store.operatorDeviceRead((db) =>
        db
          .query<DeviceRow>(
            `
          SELECT d.id, d.name, d.created_at, d.last_used_at, d.expires_at,
            d.notify_decision, d.notify_failure, d.notify_completion,
            s.device_id IS NOT NULL AS subscribed
          FROM operator_devices d LEFT JOIN operator_push_subscriptions s ON d.id = s.device_id
          WHERE d.revoked_at IS NULL ORDER BY d.created_at, d.id
        `,
          )
          .all()
          .map((row) => {
            const idleExpiresAt = timestamp(
              Date.parse(row.last_used_at ?? row.created_at) + idleLifetime,
            );
            return {
              id: row.id,
              name: row.name,
              createdAt: row.created_at,
              lastUsedAt: row.last_used_at,
              expiresAt: row.expires_at,
              revoked: false as const,
              idleExpiresAt,
              expired: row.expires_at <= at || idleExpiresAt < at,
              subscribed: row.subscribed === 1,
              settings: settings(row),
            };
          }),
      );
    },
    revoke(
      id: string,
      session: { by: "token" } | { by: "device"; actor: string },
    ): boolean {
      const revoked = store.operatorDeviceWrite((db, audit) => {
        const { changes } = db
          .query(
            "UPDATE operator_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
          )
          .run(timestamp(now()), id);
        if (!changes) return false;
        audit("operator.device-revoked", id, session);
        if (
          db
            .query(
              "DELETE FROM operator_push_subscriptions WHERE device_id = ?",
            )
            .run(id).changes
        )
          audit("operator.push-unsubscribed", id, { reason: "revoked" });
        return true;
      });
      if (revoked) {
        touched.delete(id);
        for (const listener of revokeListeners) {
          try {
            listener(id);
          } catch {
            // The revocation is already durable.
          }
        }
      }
      return revoked;
    },
    onRevoke(listener: (id: string) => void): () => void {
      revokeListeners.add(listener);
      return () => {
        revokeListeners.delete(listener);
      };
    },
    setSubscription(id: string, subscription: PushSubscription): boolean {
      let endpoint: URL;
      try {
        endpoint = checkPushEndpoint(subscription.endpoint);
        const point = decodeBase64Url(subscription.p256dh, 65);
        decodeBase64Url(subscription.auth, 16);
        if (point[0] !== 4) return false;
        ECDH.convertKey(point, "prime256v1");
      } catch {
        return false;
      }
      const at = now();
      return store.operatorDeviceWrite((db, audit) => {
        const { changes } = db
          .query(
            `
          INSERT INTO operator_push_subscriptions (device_id, endpoint, p256dh, auth, created_at)
          SELECT id, ?, ?, ?, ? FROM operator_devices WHERE id = ? AND ${active}
          ON CONFLICT(device_id) DO UPDATE SET endpoint = excluded.endpoint,
            p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at
        `,
          )
          .run(
            endpoint.href,
            subscription.p256dh,
            subscription.auth,
            timestamp(at),
            id,
            ...activeAt(at),
          );
        if (changes)
          audit("operator.push-subscribed", id, { host: endpoint.hostname });
        return changes === 1;
      });
    },
    removeSubscription(
      id: string,
      reason: "operator" | "gone" | "revoked",
      expected?: PushSubscription,
    ): void {
      if (reason === "gone" && stopping()) return;
      store.operatorDeviceWrite((db, audit) => {
        const { changes } = expected
          ? db
              .query(
                "DELETE FROM operator_push_subscriptions WHERE device_id = ? AND endpoint = ? AND p256dh = ? AND auth = ?",
              )
              .run(id, expected.endpoint, expected.p256dh, expected.auth)
          : db
              .query(
                "DELETE FROM operator_push_subscriptions WHERE device_id = ?",
              )
              .run(id);
        if (changes) audit("operator.push-unsubscribed", id, { reason });
      });
    },
    setSettings(id: string, value: PushSettings): boolean {
      const { decision, failure, completion } = value;
      if (
        typeof decision !== "boolean" ||
        typeof failure !== "boolean" ||
        typeof completion !== "boolean"
      )
        return false;
      return store.operatorDeviceWrite((db, audit) => {
        const { changes } = db
          .query(
            `
          UPDATE operator_devices SET notify_decision = ?, notify_failure = ?, notify_completion = ?
          WHERE id = ? AND revoked_at IS NULL
        `,
          )
          .run(Number(decision), Number(failure), Number(completion), id);
        if (changes)
          audit("operator.push-settings-set", id, {
            decision,
            failure,
            completion,
          });
        return changes === 1;
      });
    },
    claimAuthNotice(deviceId: string, noticeId: string): boolean {
      if (stopping() || !/^auth-renewal:[a-f0-9]{64}$/.test(noticeId))
        return false;
      const exists = store.operatorDeviceRead((db) =>
        db
          .query(
            "SELECT 1 FROM operator_auth_notice_deliveries WHERE device_id = ? AND notice_id = ?",
          )
          .get(deviceId, noticeId),
      );
      if (exists) return false;
      return store.operatorDeviceWrite(
        (db) =>
          db
            .query(
              `INSERT OR IGNORE INTO operator_auth_notice_deliveries
             (device_id, notice_id, claimed_at) VALUES (?, ?, ?)`,
            )
            .run(deviceId, noticeId, new Date(now()).toISOString()).changes ===
          1,
      );
    },
    hasSubscriptions(): boolean {
      return store.operatorDeviceRead(
        (db) =>
          (db
            .query<{ count: number }>(
              `SELECT COUNT(*) AS count FROM operator_devices
           JOIN operator_push_subscriptions s ON operator_devices.id = s.device_id WHERE ${active}`,
            )
            .get(...activeAt())?.count ?? 0) > 0,
      );
    },
    subscriptions() {
      return store.operatorDeviceRead((db) =>
        db
          .query<PushSubscription & SettingsRow & { id: string }>(
            `
          SELECT id, notify_decision, notify_failure, notify_completion, s.endpoint, s.p256dh, s.auth
          FROM operator_devices JOIN operator_push_subscriptions s ON id = s.device_id
          WHERE ${active}
        `,
          )
          .all(...activeAt())
          .map(({ id, endpoint, p256dh, auth, ...row }) => ({
            id,
            endpoint,
            p256dh,
            auth,
            settings: settings(row),
          })),
      );
    },
  };
}
