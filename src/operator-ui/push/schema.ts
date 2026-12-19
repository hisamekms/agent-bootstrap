export const operatorDeviceSchema = `
  CREATE TABLE IF NOT EXISTS operator_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    secret_hash TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_used_at TEXT,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    notify_decision INTEGER NOT NULL DEFAULT 1 CHECK (notify_decision IN (0, 1)),
    notify_failure INTEGER NOT NULL DEFAULT 1 CHECK (notify_failure IN (0, 1)),
    notify_completion INTEGER NOT NULL DEFAULT 1 CHECK (notify_completion IN (0, 1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS operator_push_subscriptions (
    device_id TEXT PRIMARY KEY REFERENCES operator_devices(id),
    endpoint TEXT NOT NULL,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS operator_auth_notice_deliveries (
    device_id TEXT NOT NULL REFERENCES operator_devices(id),
    notice_id TEXT NOT NULL,
    claimed_at TEXT NOT NULL,
    PRIMARY KEY (device_id, notice_id)
  ) STRICT;
`;

export type OperatorDeviceEvent =
  | "operator.device-paired"
  | "operator.device-revoked"
  | "operator.device-session-opened"
  | "operator.device-session-closed"
  | "operator.push-subscribed"
  | "operator.push-unsubscribed"
  | "operator.push-settings-set"
  | "operator.pairing-code-issued"
  | "operator.pairing-locked";
