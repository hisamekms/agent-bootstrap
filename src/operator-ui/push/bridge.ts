import { fields, identifier } from "../../local-orchestrator/model.ts";
import { OrchestratorStoreError } from "../../local-orchestrator/store.ts";
import type { DeviceRegistry } from "./devices.ts";
import type { PushNotifier } from "./notifier.ts";

export type BridgeDevices = {
  registry: DeviceRegistry;
  notifier?: Pick<PushNotifier, "sendTest">;
  vapidPublicKey: string;
  stopping?: () => boolean;
};

const cookieName = "__Host-ab-device";
const bodyLimit = 1024;

export function cookieDevice(request: Request, registry: DeviceRegistry) {
  const header = request.headers.get("cookie");
  if (!header || header.includes(",")) return;
  let credential: string | undefined;
  for (const pair of header.split(";")) {
    const index = pair.indexOf("=");
    if ((index < 0 ? pair : pair.slice(0, index)).trim() !== cookieName)
      continue;
    if (
      credential !== undefined ||
      !pair.trimStart().startsWith(cookieName + "=")
    )
      return;
    credential = pair.trimStart().slice(cookieName.length + 1);
  }
  return credential === undefined ? undefined : registry.verify(credential)?.id;
}

async function readPairingBody(request: Request): Promise<string | undefined> {
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > bodyLimit))
    return;
  const reader = request.body?.getReader();
  if (!reader) return "";
  const bytes = new Uint8Array(bodyLimit);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bodyLimit) {
        void reader.cancel().catch(() => {});
        return;
      }
      bytes.set(value, size);
      size += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, size),
  );
}

export async function pairDevice(
  request: Request,
  { registry, stopping }: BridgeDevices,
  origin: string,
  headers: HeadersInit,
): Promise<Response> {
  const error = (reason: string, status: number) =>
    Response.json({ error: reason }, { status, headers });
  if (request.headers.get("origin") !== origin) return error("invalid", 403);
  if (
    !/^application\/json(?:; *charset=utf-8)?$/i.test(
      request.headers.get("content-type") ?? "",
    )
  )
    return error("invalid", 415);
  let code: string;
  let name: string;
  try {
    const body = await readPairingBody(request);
    if (body === undefined) return error("invalid", 413);
    const params = fields(JSON.parse(body), ["code", "name"]);
    if (typeof params.name !== "string") return error("name-invalid", 400);
    if (typeof params.code !== "string") return error("invalid", 400);
    code = params.code;
    name = params.name;
  } catch {
    return error("invalid", 400);
  }
  if (stopping?.()) return error("workplace-stopping", 503);
  const result = registry.redeem(code, name);
  if (!result.ok)
    return error(
      result.reason,
      {
        invalid: 400,
        "name-invalid": 400,
        expired: 400,
        locked: 429,
        "write-failed": 500,
      }[result.reason],
    );
  const maxAge = Math.max(
    0,
    Math.ceil((Date.parse(result.expiresAt) - Date.now()) / 1000),
  );
  const responseHeaders = new Headers(headers);
  responseHeaders.set(
    "Set-Cookie",
    `${cookieName}=${result.credential}; Path=/; Max-Age=${maxAge}; Secure; HttpOnly; SameSite=Strict`,
  );
  return new Response(null, { status: 204, headers: responseHeaders });
}

const methods = new Set([
  "device.list",
  "device.revoke",
  "device.pairingCode",
  "push.config",
  "push.subscribe",
  "push.unsubscribe",
  "push.settings",
  "push.test",
]);

type Reply = { result: object } | { error: { code: string } };
const error = (code: string): Reply => ({ error: { code } });

export function deviceMethod(
  { registry, notifier, vapidPublicKey, stopping }: BridgeDevices,
  deviceId: string | undefined,
  method: string,
  params: unknown,
): Reply | Promise<Reply> | undefined {
  if (!methods.has(method)) return;
  if (method !== "device.list" && method !== "push.config" && stopping?.())
    return error("workplace-stopping");
  let input: Record<string, unknown>;
  try {
    switch (method) {
      case "device.revoke":
        input = fields(params, ["id"]);
        return registry.revoke(
          identifier(input.id),
          deviceId ? { by: "device", actor: deviceId } : { by: "token" },
        )
          ? { result: {} }
          : error("not-found");
      case "push.subscribe": {
        input = fields(params, ["endpoint", "p256dh", "auth"]);
        if (!deviceId) return error("device-required");
        const { endpoint, p256dh, auth } = input;
        if (
          typeof endpoint !== "string" ||
          typeof p256dh !== "string" ||
          typeof auth !== "string" ||
          !registry.setSubscription(deviceId, { endpoint, p256dh, auth })
        )
          return error("invalid-params");
        return { result: {} };
      }
      case "push.settings": {
        input = fields(params, ["id", "decision", "failure", "completion"]);
        const { id, decision, failure, completion } = input;
        const requestedId = identifier(id);
        if (deviceId && requestedId !== deviceId)
          return error("device-mismatch");
        if (
          typeof decision !== "boolean" ||
          typeof failure !== "boolean" ||
          typeof completion !== "boolean"
        )
          return error("invalid-params");
        return registry.setSettings(requestedId, {
          decision,
          failure,
          completion,
        })
          ? { result: {} }
          : error("not-found");
      }
    }
    fields(params, []);
    switch (method) {
      case "device.list":
        return {
          result: registry
            .list()
            .map((device) => ({ ...device, current: device.id === deviceId })),
        };
      case "device.pairingCode":
        return deviceId
          ? error("token-required")
          : { result: registry.issuePairingCode() };
      case "push.config":
        return { result: { vapidPublicKey } };
      case "push.unsubscribe":
        if (!deviceId) return error("device-required");
        registry.removeSubscription(deviceId, "operator");
        return { result: {} };
      case "push.test":
        if (!deviceId) return error("device-required");
        return notifier
          ? notifier.sendTest(deviceId).then(
              (result) =>
                result === "rate-limited"
                  ? error(result)
                  : { result: { result } },
              () => ({ result: { result: "failed" } }),
            )
          : { result: { result: "failed" } };
    }
  } catch (cause) {
    return error(
      cause instanceof OrchestratorStoreError ? cause.code : "invalid-params",
    );
  }
}
