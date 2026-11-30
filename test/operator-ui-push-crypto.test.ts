import assert from "node:assert/strict";
import { createECDH, createPublicKey, verify } from "node:crypto";
import { chmodSync, lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { checkPushEndpoint } from "../src/operator-ui/push/endpoint.ts";
import {
  decryptPushPayload,
  encryptPushPayload,
} from "../src/operator-ui/push/encrypt.ts";
import {
  loadOrCreateVapidKeys,
  vapidAuthorization,
} from "../src/operator-ui/push/vapid.ts";
import { orchestratorFixture } from "./local-orchestrator-fixture.ts";

const decode = (value: string) => Buffer.from(value, "base64url");

test("RFC 8291 Appendix A encryption matches the exact published body", () => {
  const plaintext = Buffer.from("When I grow up, I want to be a watermelon");
  const uaPrivate = decode("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94");
  const uaPublic = decode(
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  );
  const authSecret = decode("BTBZMqHH6r4Tts7J_aSIgg");
  const salt = decode("DGv6ra1nlYgDCS1FRnbzlw");
  const serverKeys = {
    privateKey: decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    publicKey: decode(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    ),
  };
  const expected = decode(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
  assert.deepEqual(
    decryptPushPayload({ body: expected, uaPrivate, authSecret }),
    plaintext,
  );
  assert.deepEqual(
    encryptPushPayload({ plaintext, uaPublic, authSecret, serverKeys, salt }),
    expected,
  );
});

test("push encryption round-trips the maximum payload and rejects larger or modified records", () => {
  const ua = createECDH("prime256v1");
  const uaPublic = ua.generateKeys();
  const uaPrivate = ua.getPrivateKey();
  const authSecret = Buffer.alloc(16, 7);
  const plaintext = Buffer.alloc(3993, 3);
  const body = encryptPushPayload({ plaintext, uaPublic, authSecret });
  assert.equal(body.length, 4096);
  assert.deepEqual(
    decryptPushPayload({ body, uaPrivate, authSecret }),
    plaintext,
  );
  body[86] = body.readUInt8(86) ^ 1;
  assert.throws(() => decryptPushPayload({ body, uaPrivate, authSecret }));
  assert.throws(() =>
    encryptPushPayload({ plaintext: Buffer.alloc(3994), uaPublic, authSecret }),
  );
});

test("VAPID authorization signs the expected claims and keys persist with private permissions", () => {
  using fixture = orchestratorFixture("push-vapid-");
  const keys = loadOrCreateVapidKeys(fixture.root);
  const file = join(fixture.root, "operator", "push", "vapid.json");
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.deepEqual(loadOrCreateVapidKeys(fixture.root), keys);

  const endpoint = new URL("https://web.push.apple.com/private-path");
  const subject = "https://workplace.example.ts.net";
  const now = 123_456_789;
  const authorization = vapidAuthorization({ endpoint, keys, subject, now });
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(
    authorization,
  );
  assert.ok(match);
  const [, header, claims, signature, publicKey] = match;
  assert.ok(header && claims && signature && publicKey);
  assert.equal(publicKey, keys.publicKey);
  assert.deepEqual(JSON.parse(decode(header).toString()), {
    typ: "JWT",
    alg: "ES256",
  });
  assert.deepEqual(JSON.parse(decode(claims).toString()), {
    aud: endpoint.origin,
    exp: Math.floor(now / 1000) + 43_200,
    sub: subject,
  });
  const point = decode(publicKey);
  const key = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  });
  assert.ok(
    verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key, dsaEncoding: "ieee-p1363" },
      decode(signature),
    ),
  );

  chmodSync(file, 0o644);
  assert.throws(
    () => loadOrCreateVapidKeys(fixture.root),
    /Unsafe VAPID key file/,
  );
  chmodSync(file, 0o600);
  writeFileSync(file, '{"privateKey":UNQUOTED_KEY_MARKER}');
  assert.throws(() => loadOrCreateVapidKeys(fixture.root), {
    message: "Invalid VAPID key pair",
  });
});

test("only allowed HTTPS push service endpoints pass validation", () => {
  for (const host of [
    "web.push.apple.com",
    "fcm.googleapis.com",
    "updates.push.services.mozilla.com",
    "wns1.notify.windows.com",
  ])
    assert.equal(
      checkPushEndpoint(`https://${host}/subscription?key=1`).hostname,
      host,
    );
  for (const url of [
    "http://web.push.apple.com",
    "https://evil.test",
    "https://web.push.apple.com.evil.test",
    "https://user:pw@web.push.apple.com",
    "https://@web.push.apple.com",
    "https://web.push.apple.com:444",
    "https://127.0.0.1",
    "https://[::1]",
    "https://web.push.apple.com/#",
    "https://web.push.apple.com/#marker",
    "https://notify.windows.com",
    "https://bad_.notify.windows.com",
    "https://-bad.notify.windows.com",
    "https://bad..notify.windows.com",
    "https://fcm.googleapis.com/" + "a".repeat(2048),
  ])
    assert.throws(() => checkPushEndpoint(url), /Invalid push endpoint/, url);
});
