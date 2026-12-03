import { ClaudeRunError } from "./local-orchestrator/claude-errors.ts";
import {
  builtInCredentialScanner,
  type CredentialScanner,
} from "./local-orchestrator/credential-scan.ts";

export type OutboundVerdict =
  | { kind: "clean" }
  | { kind: "secret"; rule: string }
  | { kind: "suspicious"; rule: string };

const maxInputBytes = 64 * 1024;
const maxDecodedBytes = 256 * 1024;
const maxDecodeDepth = 2;
const maxPercentPasses = 3;
const timeoutMs = 400;
const windowBytes = 16;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const tokenPatterns = [
  ["github-token", /(?:gh[pousr]_[a-z0-9]{30,}|github_pat_[a-z0-9_]{22,})/i],
  ["aws-key", /(?:akia|asia)[a-z0-9]{16}/i],
  ["anthropic-key", /sk-ant-[a-z0-9_-]{24,}/i],
  ["openai-key", /(?:sk-proj-|(?<![a-z0-9])sk-)[a-z0-9_-]{20,}/i],
  ["slack-token", /xox[abprs]-[a-z0-9-]{10,}/i],
  ["google-key", /aiza[a-z0-9_-]{35}/i],
  ["stripe-key", /(?:sk|rk)_live_[a-z0-9]{16,}/i],
  ["private-key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/i],
  ["jwt", /eyj[a-z0-9_-]+\.eyj[a-z0-9_-]+\./i],
  [
    "bearer-token",
    /\bauthorization[\t ]*:[\t ]*bearer[\t ]+[a-z0-9._~+/-]{8,}=*/i,
  ],
] as const;

// WHATWG named character references, from Python's standard-library HTML5 table.
// Secrets are ASCII, so numeric references plus the common named ones suffice.
const namedEntities = new Map<string, string>(
  [
    ["amp", "&"],
    ["lt", "<"],
    ["gt", ">"],
    ["quot", '"'],
    ["apos", "'"],
    ["nbsp", "\u00a0"],
    ["sol", "/"],
    ["colon", ":"],
    ["equals", "="],
    ["plus", "+"],
    ["percnt", "%"],
    ["period", "."],
    ["comma", ","],
    ["lowbar", "_"],
    ["hyphen", "-"],
    ["dash", "-"],
    ["num", "#"],
    ["quest", "?"],
    ["excl", "!"],
    ["commat", "@"],
    ["dollar", "$"],
    ["semi", ";"],
    ["bsol", "\\"],
    ["Tab", "\t"],
    ["NewLine", "\n"],
  ].flatMap(([name, value]) => [
    [name, value],
    [`${name};`, value],
  ]) as [string, string][],
);
const legacyHtmlCodes = new TextDecoder("windows-1252");

function decodeEntities(text: string): string {
  return text.replace(
    /&#(x[0-9a-f]+|[0-9]+);?|&([a-z][a-z0-9]{0,30};?)/gi,
    (entity, numeric: string | undefined, named: string | undefined) => {
      if (named !== undefined) {
        // HTML consumes the longest matching name, including legacy names
        // that can end without a semicolon.
        for (let length = named.length; length > 0; length--) {
          const replacement = namedEntities.get(named.slice(0, length));
          if (replacement !== undefined)
            return replacement + named.slice(length);
        }
        return entity;
      }
      const hex = numeric?.[0]?.toLowerCase() === "x";
      const code = Number.parseInt(
        numeric?.slice(hex ? 1 : 0) ?? "",
        hex ? 16 : 10,
      );
      if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff))
        return "�";
      if (code >= 0x80 && code <= 0x9f)
        return legacyHtmlCodes.decode(Uint8Array.of(code));
      return String.fromCodePoint(code);
    },
  );
}

function unescapeBackslashes(text: string): string {
  return text.replace(
    /\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|(["'\\/bfnrt]))/g,
    (
      _,
      unicode: string | undefined,
      hex: string | undefined,
      escaped: string,
    ) => {
      const code = unicode ?? hex;
      if (code !== undefined)
        return String.fromCharCode(Number.parseInt(code, 16));
      switch (escaped) {
        case "b":
          return "\b";
        case "f":
          return "\f";
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        default:
          return escaped;
      }
    },
  );
}

function hexDigit(value: number): number {
  if (value >= 48 && value <= 57) return value - 48;
  const lower = value | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

function percentDecode(bytes: Buffer): Buffer | undefined {
  if (!bytes.includes(37)) return;
  const output = Buffer.allocUnsafe(bytes.length);
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (byte === 37 && i + 2 < bytes.length) {
      const hi = hexDigit(bytes[i + 1]!);
      const lo = hexDigit(bytes[i + 2]!);
      if (hi >= 0 && lo >= 0) {
        output[length++] = (hi << 4) | lo;
        i += 2;
        continue;
      }
    }
    output[length++] = byte;
  }
  if (length !== bytes.length) return output.subarray(0, length);
}

function decodeBase64(encoded: string, encoding: "base64" | "base64url") {
  const bytes = Buffer.from(encoded, encoding);
  // Buffer accepts malformed padding and unused bits. Require a round trip.
  const canonical = bytes.toString(encoding);
  const unpadded = canonical.replace(/=+$/, "");
  const padded = unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, "=");
  if (encoded === unpadded || encoded === padded) return bytes;
}

type View = {
  text: string;
  bytes: Buffer;
  binary: boolean;
  percentDecoded: boolean;
};

function candidateViews(raw: string, checkBudget: () => void): View[] {
  const initial: View = {
    text: raw,
    bytes: Buffer.from(raw),
    binary: false,
    percentDecoded: false,
  };
  const views = [initial];
  const seenText = new Set([raw]);
  const seenBinary = new Set<string>();
  let remaining = maxDecodedBytes;

  function add(value: string | Buffer, next: View[], percentDecoded = false) {
    checkBudget();
    let text: string;
    let bytes: Buffer;
    let binary = false;
    if (typeof value === "string") {
      text = value;
      bytes = Buffer.from(value);
    } else {
      bytes = value;
      try {
        text = utf8.decode(bytes);
      } catch {
        binary = true;
        text = bytes.toString("utf8");
      }
    }
    const seen = binary ? seenBinary : seenText;
    const key = binary ? bytes.toString("latin1") : text;
    if (seen.has(key)) return;
    remaining -= bytes.length;
    if (remaining < 0) throw new Error("Outbound decoding budget exceeded");
    seen.add(key);
    const view = { text, bytes, binary, percentDecoded };
    views.push(view);
    next.push(view);
  }

  let level = [initial];
  for (let depth = 0; depth < maxDecodeDepth; depth++) {
    const next: View[] = [];
    for (const view of level) {
      if (!view.percentDecoded) {
        let bytes = view.bytes;
        for (let pass = 0; pass < maxPercentPasses; pass++) {
          checkBudget();
          const decoded = percentDecode(bytes);
          if (decoded === undefined) break;
          add(decoded, next, true);
          bytes = decoded;
        }
      }
      const entities = decodeEntities(view.text);
      if (entities !== view.text) add(entities, next);
      const unescaped = unescapeBackslashes(view.text);
      if (unescaped !== view.text) add(unescaped, next);
      for (const match of view.text.matchAll(/[0-9a-f]{32,}/gi)) {
        checkBudget();
        if (match[0].length % 2 === 0) add(Buffer.from(match[0], "hex"), next);
      }
      for (const encoding of ["base64", "base64url"] as const) {
        const runs =
          encoding === "base64"
            ? /[a-z0-9+/]{16,}={0,2}/gi
            : /[a-z0-9_-]{16,}={0,2}/gi;
        for (const match of view.text.matchAll(runs)) {
          checkBudget();
          const decoded = decodeBase64(match[0], encoding);
          if (decoded) add(decoded, next);
        }
      }
    }
    level = next;
  }
  return views;
}

function indexKnownSecrets(secrets: readonly Uint8Array[]) {
  const whole = new Set<string>();
  const windows = new Set<string>();
  const base64 = new Set<string>();
  const hex = new Set<string>();
  const percent = new Set<string>();
  let size = 0;
  for (const secret of secrets) {
    size += Math.max(1, secret.byteLength);
    if (size > maxDecodedBytes)
      throw new Error("Outbound secret budget exceeded");
    if (!secret.length) continue;
    const bytes = Buffer.from(secret);
    const value = bytes.toString("latin1");
    if (bytes.length < windowBytes) whole.add(value);
    for (let i = 0; i <= bytes.length - windowBytes; i++) {
      windows.add(value.slice(i, i + windowBytes));
    }
    base64.add(bytes.toString("base64").replace(/=+$/, ""));
    base64.add(bytes.toString("base64url"));
    const hexValue = bytes.toString("hex");
    hex.add(hexValue);
    percent.add(hexValue.replace(/../g, "%$&"));
    bytes.fill(0);
  }

  function includesAny(
    text: string,
    values: Set<string>,
    checkBudget: () => void,
  ) {
    for (const value of values) {
      checkBudget();
      if (text.includes(value)) return true;
    }
    return false;
  }

  return {
    matchesEncoding(raw: string, checkBudget: () => void) {
      return (
        includesAny(raw, base64, checkBudget) ||
        includesAny(raw.toLowerCase(), hex, checkBudget) ||
        includesAny(
          raw.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toLowerCase()),
          percent,
          checkBudget,
        )
      );
    },
    matches(bytes: Buffer, checkBudget: () => void) {
      if (!whole.size && !windows.size) return false;
      const input = bytes.toString("latin1");
      if (includesAny(input, whole, checkBudget)) return true;
      if (!windows.size) return false;
      for (let i = 0; i <= input.length - windowBytes; i++) {
        if (i % 1024 === 0) checkBudget();
        if (windows.has(input.slice(i, i + windowBytes))) return true;
      }
      return false;
    },
  };
}

function hasHighEntropy(text: string): boolean {
  for (const [token] of text.matchAll(/[A-Za-z0-9+/_=-]{32,}/g)) {
    const counts = new Map<string, number>();
    for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1);
    let entropy = 0;
    for (const count of counts.values()) {
      const frequency = count / token.length;
      entropy -= frequency * Math.log2(frequency);
    }
    if (entropy >= 4) return true;
  }
  return false;
}

function suspiciousEntropy(text: string): boolean {
  let end = 0;
  for (const url of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    if (hasHighEntropy(text.slice(end, url.index))) return true;
    end = url.index + url[0].length;
    const match = /^https?:\/\/([^/?#]+)([^?#]*)(.*)$/i.exec(url[0]);
    if (!match || match[1]?.includes("@")) {
      if (hasHighEntropy(url[0])) return true;
      continue;
    }
    if (hasHighEntropy(match[1]!) || hasHighEntropy(match[3]!)) return true;
    for (const segment of match[2]!.split("/")) {
      // Commit hashes, UUIDs and multiword documentation slugs are ordinary paths.
      if (
        /^(?:[a-f0-9]{32,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(
          segment,
        )
      )
        continue;
      if (/^[a-z]{2,}(?:-[a-z0-9]{2,}){2,}(?:\.[a-z]{2,5})?$/.test(segment))
        continue;
      if (hasHighEntropy(segment)) return true;
    }
  }
  return hasHighEntropy(text.slice(end));
}

/** Screen one outbound message. Separately submitted or split fragments can
 * evade matching when no individual fragment contains a recognizable token
 * or an intact secret window. */
export function createOutboundScreen({
  knownSecrets,
  scanner = builtInCredentialScanner,
}: {
  knownSecrets: readonly Uint8Array[];
  scanner?: CredentialScanner;
}): (text: string) => Promise<OutboundVerdict> {
  const screenError = (): OutboundVerdict => ({
    kind: "secret",
    rule: "screen-error",
  });
  let known: ReturnType<typeof indexKnownSecrets> | undefined;
  try {
    known = indexKnownSecrets(knownSecrets);
  } catch {
    // An unusable secret index must fail closed for all messages.
  }

  return async (text) => {
    const deadline = performance.now() + timeoutMs;
    const checkBudget = () => {
      if (performance.now() >= deadline)
        throw new Error("Outbound screen timed out");
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (
        text.length > maxInputBytes ||
        Buffer.byteLength(text) > maxInputBytes
      ) {
        return { kind: "secret", rule: "too-large" };
      }
      if (!known) return screenError();
      if (known.matchesEncoding(text, checkBudget))
        return { kind: "secret", rule: "known-secret" };
      const views = candidateViews(text, checkBudget);
      const sources = new Set<string>();
      let suspicious = false;
      for (const view of views) {
        checkBudget();
        if (known.matches(view.bytes, checkBudget))
          return { kind: "secret", rule: "known-secret" };
        for (const [rule, pattern] of tokenPatterns) {
          if (pattern.test(view.text)) return { kind: "secret", rule };
        }
        sources.add(view.text);
        sources.add(view.text.toLowerCase());
        if (!suspicious && !view.binary)
          suspicious = suspiciousEntropy(view.text);
      }
      checkBudget();
      const timeout = new Promise<OutboundVerdict>((resolve) => {
        timer = setTimeout(
          () => resolve(screenError()),
          deadline - performance.now(),
        );
      });
      return await Promise.race([
        // The configured scanner batches its operator patterns into one worker.
        scanner(...sources).then((): OutboundVerdict => {
          checkBudget();
          return suspicious
            ? { kind: "suspicious", rule: "high-entropy" }
            : { kind: "clean" };
        }),
        timeout,
      ]);
    } catch (error) {
      return performance.now() < deadline &&
        error instanceof ClaudeRunError &&
        error.code === "credential-leak"
        ? { kind: "secret", rule: "credential-leak" }
        : screenError();
    } finally {
      clearTimeout(timer);
    }
  };
}
