import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  hkdfSync,
  randomBytes,
} from "node:crypto";

const recordSize = 4096;
const headerSize = 86;
const tagSize = 16;

function keys(
  sharedSecret: Buffer,
  authSecret: Buffer,
  salt: Buffer,
  uaPublic: Buffer,
  serverPublic: Buffer,
) {
  if (authSecret.length !== 16 || salt.length !== 16)
    throw new Error("Invalid push encryption parameters");
  const info = Buffer.concat([
    Buffer.from("WebPush: info\0"),
    uaPublic,
    serverPublic,
  ]);
  const ikm = Buffer.from(
    hkdfSync("sha256", sharedSecret, authSecret, info, 32),
  );
  return {
    cek: Buffer.from(
      hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16),
    ),
    nonce: Buffer.from(
      hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12),
    ),
  };
}

export function encryptPushPayload({
  plaintext,
  uaPublic,
  authSecret,
  serverKeys,
  salt = randomBytes(16),
}: {
  plaintext: Buffer;
  uaPublic: Buffer;
  authSecret: Buffer;
  serverKeys?: { privateKey: Buffer; publicKey?: Buffer };
  salt?: Buffer;
}): Buffer {
  if (plaintext.length > 3993) throw new Error("Push payload too large");
  if (uaPublic.length !== 65 || uaPublic[0] !== 4)
    throw new Error("Invalid push public key");
  const ecdh = createECDH("prime256v1");
  if (serverKeys) ecdh.setPrivateKey(serverKeys.privateKey);
  else ecdh.generateKeys();
  const serverPublic = ecdh.getPublicKey();
  if (serverKeys?.publicKey && !serverPublic.equals(serverKeys.publicKey))
    throw new Error("Invalid push server key pair");
  const { cek, nonce } = keys(
    ecdh.computeSecret(uaPublic),
    authSecret,
    salt,
    uaPublic,
    serverPublic,
  );
  const header = Buffer.alloc(headerSize);
  salt.copy(header);
  header.writeUInt32BE(recordSize, 16);
  header[20] = serverPublic.length;
  serverPublic.copy(header, 21);
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  return Buffer.concat([
    header,
    cipher.update(plaintext),
    cipher.update(Buffer.from([2])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

export function decryptPushPayload({
  body,
  uaPrivate,
  authSecret,
}: {
  body: Buffer;
  uaPrivate: Buffer;
  authSecret: Buffer;
}): Buffer {
  if (
    body.length < headerSize + tagSize + 1 ||
    body.length - headerSize > body.readUInt32BE(16) ||
    body[20] !== 65 ||
    body[21] !== 4
  )
    throw new Error("Invalid push record");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivate);
  const serverPublic = body.subarray(21, headerSize);
  const { cek, nonce } = keys(
    ecdh.computeSecret(serverPublic),
    authSecret,
    body.subarray(0, 16),
    ecdh.getPublicKey(),
    serverPublic,
  );
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(body.subarray(-tagSize));
  const plaintext = Buffer.concat([
    decipher.update(body.subarray(headerSize, -tagSize)),
    decipher.final(),
  ]);
  let end = plaintext.length - 1;
  while (plaintext[end] === 0) end--;
  if (plaintext[end] !== 2) throw new Error("Invalid push delimiter");
  return plaintext.subarray(0, end);
}
