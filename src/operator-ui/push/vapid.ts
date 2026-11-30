import { createECDH, createPrivateKey, sign } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdtempDisposableSync,
  openSync,
  readFileSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import { privatePath } from "../../config/layers.ts";

export type VapidKeys = { publicKey: string; privateKey: string };

export function decodeBase64Url(value: string, size: number): Buffer {
  if (typeof value !== "string" || value.length !== Math.ceil((size * 4) / 3))
    throw new Error("Invalid base64url value");
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length !== size || bytes.toString("base64url") !== value)
    throw new Error("Invalid base64url value");
  return bytes;
}

export function loadOrCreateVapidKeys(stateDirectory: string): VapidKeys {
  const directory = join(stateDirectory, "operator", "push");
  privatePath(directory, stateDirectory, true);
  const path = join(directory, "vapid.json");

  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const ecdh = createECDH("prime256v1");
    const publicKey = ecdh.generateKeys().toString("base64url");
    const privateKey = Buffer.from(
      ecdh.getPrivateKey("hex").padStart(64, "0"),
      "hex",
    ).toString("base64url");
    using temporary = mkdtempDisposableSync(join(directory, ".vapid-"));
    const staged = join(temporary.path, "vapid.json");
    writeFileSync(staged, JSON.stringify({ publicKey, privateKey }), {
      flag: "wx",
      mode: 0o600,
    });
    try {
      linkSync(staged, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const check = (stat: Stats) => {
    if (!stat.isFile() || (stat.mode & 0o077) !== 0)
      throw new Error("Unsafe VAPID key file");
  };
  check(lstatSync(path));
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    check(fstatSync(fd));
    try {
      const { publicKey, privateKey } = JSON.parse(
        readFileSync(fd, "utf8"),
      ) as VapidKeys;
      const ecdh = createECDH("prime256v1");
      ecdh.setPrivateKey(decodeBase64Url(privateKey, 32));
      if (ecdh.getPublicKey().equals(decodeBase64Url(publicKey, 65)))
        return { publicKey, privateKey };
    } catch {
      // Parsing errors can include key material.
    }
    throw new Error("Invalid VAPID key pair");
  } finally {
    closeSync(fd);
  }
}

export function vapidAuthorization({
  endpoint,
  keys,
  subject,
  now,
}: {
  endpoint: URL;
  keys: VapidKeys;
  subject: string;
  now: number;
}): string {
  const publicPoint = decodeBase64Url(keys.publicKey, 65);
  const key = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: publicPoint.subarray(1, 33).toString("base64url"),
      y: publicPoint.subarray(33).toString("base64url"),
      d: keys.privateKey,
    },
  });
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ typ: "JWT", alg: "ES256" });
  const claims = encode({
    aud: endpoint.origin,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: subject,
  });
  const input = `${header}.${claims}`;
  const signature = sign("sha256", Buffer.from(input), {
    key,
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${input}.${signature.toString("base64url")}, k=${keys.publicKey}`;
}
