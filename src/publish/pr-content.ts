import { createHash } from "node:crypto";

export function pullRequestContentDigest(title: string, body: string) {
  return createHash("sha256")
    .update(JSON.stringify([title, body.trimEnd()]))
    .digest("hex");
}
