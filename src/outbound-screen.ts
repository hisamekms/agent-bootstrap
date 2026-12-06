import { hash } from "node:crypto";
import { crc32 } from "node:zlib";
import { ClaudeRunError } from "./local-orchestrator/claude-errors.ts";
import {
  builtInCredentialScanner,
  CredentialScanIncomplete,
  type CredentialScanner,
} from "./local-orchestrator/credential-scan.ts";

export type OutboundVerdict =
  | { kind: "clean" }
  | { kind: "secret"; rule: string }
  | { kind: "suspicious"; rule: string };

export const OUTBOUND_SCREEN_MAX_INPUT_BYTES = 64 * 1024;
/** Bump whenever the Concierge terminal or Host API screens change. */
export const CONCIERGE_SCREEN_VERSION: number = 1;
const maxDecodedBytes = 256 * 1024;
// Budget for the additional views generated from escaped transcript text and
// the four base64 alignments of a pasted image.
const volumeDecodedBytes = 128 * OUTBOUND_SCREEN_MAX_INPUT_BYTES;
const volumeOperationLimit = 1024 * 1024;
const longBase64Run = 1024;
const maxDecodeDepth = 4;
const maxTextPasses = 4;
const decodeTimeoutMs = 400;
// The configured scanner's worker can use up to 400 ms on its own.
const scannerTimeoutMs = 500;
const minSecretBytes = 12;
const windowBytes = 16;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Overlap for callers scanning a stream with the bounded message screen. */
export function outboundScreenOverlap(knownSecrets: readonly Uint8Array[]) {
  // Keep delimiters and context for ordinary token matches. Rules with
  // unbounded whitespace, custom regexes, or repeated decoding may need more.
  let overlap = 4 * 1024;
  for (const { byteLength } of knownSecrets) {
    const length = Math.max(byteLength, windowBytes);
    // Bound exact bytes and indexed windows, padded base64/base64url and
    // base32, hex, percent and quoted-printable triplets, compact decimal
    // lists, and single-layer character escapes (e.g. a braced Unicode
    // escape or a numeric HTML reference without extra leading zeros).
    overlap = Math.max(
      overlap,
      length,
      4 * Math.ceil(length / 3),
      8 * Math.ceil(length / 5),
      // xxd -p wraps at 60 columns. Allow CRLF and a partial first line.
      2 * length + 2 * Math.ceil((2 * length) / 60),
      3 * length,
      4 * length + 1,
      "\\u{10ffff}".length * length,
    );
  }
  return overlap;
}

const distinctiveTokenPatterns = [
  [
    "github-token",
    /(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,})/,
  ],
  ["anthropic-key", /sk-ant-[A-Za-z0-9_-]{24,}/],
  ["slack-token", /xox[abprs]-[A-Za-z0-9-]{10,}/],
  ["google-key", /AIza[A-Za-z0-9_-]{35}/],
  ["openai-key", /sk-proj-[A-Za-z0-9_-]{20,}/],
  ["stripe-key", /(?:sk|rk)_live_[A-Za-z0-9]{16,}/],
] as const;

const tokenPatterns = [
  ["aws-key", /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/],
  [
    "private-key",
    /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\t ]*(?:\r?\n[\t ]*)?[A-Za-z0-9+/]{16,}={0,2}(?=\s|$|-----END)/,
  ],
  ["jwt", /eyj[a-z0-9_-]+\.eyj[a-z0-9_-]+\.[a-z0-9_-]+/i],
] as const;

const compactTokenPatterns = [
  [
    "private-key",
    /-----BEGIN(?:[A-Z0-9]+)?PRIVATEKEY-----(?:(?:MII|b3BlbnNzaC1rZXktdjE)[A-Za-z0-9+/]{13,}|[A-Za-z0-9+/]{16,}={0,2}-----END(?:[A-Z0-9]+)?PRIVATEKEY-----)/,
  ],
] as const;
/** Recognize explicit credential formats in an already bounded text source. */
export function containsCredentialToken(text: string): boolean {
  return [
    ...distinctiveTokenPatterns,
    ...tokenPatterns,
    ...compactTokenPatterns,
  ].some(([, pattern]) => pattern.test(text));
}

export const OUTBOUND_CREDENTIAL_RULES: readonly string[] = Object.freeze([
  ...new Set([
    ...[
      ...distinctiveTokenPatterns,
      ...tokenPatterns,
      ...compactTokenPatterns,
    ].map(([rule]) => rule),
    "bearer-token",
    "high-entropy",
    "credential-leak",
    "screen-error",
    "decode-budget",
    "too-large",
  ]),
]);
const messageTokenPatterns = distinctiveTokenPatterns.map(
  ([rule, pattern]) => [rule, new RegExp(pattern.source, "i")] as const,
);
const bearer = /\bbearer\s+([a-z0-9._~+/-]+)=*/gi;
const bareOpenAIKey = /(?<![a-z0-9])sk-([a-z0-9_-]+)/gi;
const awsWhitespace = /[\s\p{White_Space}]+/u;
const spacedAwsKey =
  /\b(A[\s\p{White_Space}]*(?:K[\s\p{White_Space}]*I|S[\s\p{White_Space}]*I)[\s\p{White_Space}]*A)((?:[\s\p{White_Space}]*[A-Z0-9]){16})\b/gu;

function hasSpacedAwsKey(text: string): boolean {
  // Preserve source boundaries and avoid joining an upper-case phrase such
  // as ASIA PACIFIC ECONOMICS into a key.
  for (const [, prefix, body] of text.matchAll(spacedAwsKey)) {
    if (awsWhitespace.test(prefix!) || /\d/.test(body!)) return true;
    const chunks = body!.trim().split(awsWhitespace);
    if (
      chunks.length === 1 ||
      chunks.some((chunk) => chunk.length === 1) ||
      chunks.every((chunk) => chunk.length === 4)
    )
      return true;
  }
  return false;
}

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

function unescapeText(text: string): string {
  const controls = new Map([
    ["b", "\b"],
    ["f", "\f"],
    ["n", "\n"],
    ["r", "\r"],
    ["t", "\t"],
  ]);
  return text.replace(
    /\\(?:u\{([0-9a-f]{1,6})\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([0-3][0-7]{2}|[0-7]{1,2})|(["'\\/bfnrt]))|%u([0-9a-f]{4})/gi,
    (escape, point, unicode, hex, octal, literal, percentUnicode) => {
      if (literal !== undefined) return controls.get(literal) ?? literal;
      if (octal !== undefined)
        return String.fromCharCode(Number.parseInt(octal, 8));
      const code = Number.parseInt(
        point ?? unicode ?? hex ?? percentUnicode,
        16,
      );
      return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
    },
  );
}

function hexDigit(value: number): number {
  if (value >= 48 && value <= 57) return value - 48;
  const lower = value | 32;
  return lower >= 97 && lower <= 102 ? lower - 87 : -1;
}

function decodeEscapedBytes(bytes: Buffer, marker: number): Buffer | undefined {
  if (!bytes.includes(marker)) return;
  const output = Buffer.allocUnsafe(bytes.length);
  let length = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (byte === marker && i + 2 < bytes.length) {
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

function dictionaryLike(body: string): boolean {
  const segments = body.split("-");
  return (
    segments.length >= 2 &&
    segments.every((segment) => /^(?:[a-z]{2,}\d*|v?\d+)$/i.test(segment))
  );
}

const base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32(encoded: string): Buffer {
  const output = Buffer.allocUnsafe(Math.floor((encoded.length * 5) / 8));
  let length = 0;
  let bits = 0;
  let carry = 0;
  for (const char of encoded) {
    if (char === "=") break;
    carry = (carry << 5) | base32Alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output[length++] = (carry >> bits) & 255;
    }
  }
  return output.subarray(0, length);
}

type View = {
  text: string;
  bytes: Buffer;
  binary: boolean;
  compact: boolean;
};

function makeView(value: string | Buffer, compact = false): View {
  if (typeof value === "string")
    return { text: value, bytes: Buffer.from(value), binary: false, compact };
  try {
    return { text: utf8.decode(value), bytes: value, binary: false, compact };
  } catch {
    return {
      text: value.toString("utf8"),
      bytes: value,
      binary: true,
      compact,
    };
  }
}

function* decodedViews(
  view: View,
  checkBudget: () => void,
  volume: boolean,
): Generator<Buffer | string | { terminal: Buffer }> {
  let current = view;
  for (let pass = 0; pass < maxTextPasses; pass++) {
    checkBudget();
    const percent = decodeEscapedBytes(current.bytes, 37);
    const quoted = decodeEscapedBytes(current.bytes, 61);
    const entities = decodeEntities(current.text);
    const unescaped = unescapeText(current.text);
    if (percent) yield percent;
    if (quoted) yield quoted;
    if (entities !== current.text) yield entities;
    if (unescaped !== current.text) yield unescaped;

    // Keep the byte-preserving percent view when a decoded string contains
    // invalid UTF-8, and apply the textual decoders together on each pass.
    let combined = percent ? makeView(percent).text : current.text;
    combined = unescapeText(decodeEntities(combined));
    if (combined === current.text) break;
    yield combined;
    current = makeView(combined);
  }

  for (const [run] of view.text.matchAll(/[0-9a-f]{24,}/gi)) {
    for (let offset = 0; offset <= 1 && run.length - offset >= 24; offset++) {
      checkBudget();
      // Buffer discards a trailing nibble.
      yield Buffer.from(run.slice(offset), "hex");
    }
  }
  for (const [run] of view.text.matchAll(/[a-z0-9+/_-]{16,}/gi)) {
    for (let offset = 0; offset <= 3 && run.length - offset >= 16; offset++) {
      checkBudget();
      // Buffer accepts both alphabets and consumes whole bytes from the
      // final block, ignoring a lone trailing symbol and noncanonical bits.
      const decoded = Buffer.from(run.slice(offset), "base64");
      // Scan all four alignments, including binary bytes, but don't expand
      // another layer of views from a long paste.
      yield volume && run.length >= longBase64Run
        ? { terminal: decoded }
        : decoded;
    }
  }
  for (const [run] of view.text.matchAll(/[A-Z2-7]{16,}={0,6}/g)) {
    checkBudget();
    yield decodeBase32(run);
  }
  for (const [list] of view.text.matchAll(
    /\[\s*\d{1,3}(?:\s*,\s*\d{1,3}){11,}\s*\]/g,
  )) {
    checkBudget();
    const bytes = list.match(/\d+/g)!.map(Number);
    if (bytes.every((byte) => byte <= 255)) yield Buffer.from(bytes);
  }
}

class DecodeBudgetError extends Error {
  constructor() {
    super("Outbound decoding budget exceeded");
  }
}

function* candidateViews(
  raw: string | Buffer,
  checkBudget: () => void,
  decodedBytes: number,
  volume: boolean,
): Generator<View> {
  const seen = new Set<string>();
  let remaining = decodedBytes;
  let level: View[] = [makeView(raw)];
  seen.add(
    level[0]!.binary
      ? "binary:" + level[0]!.bytes.toString("latin1")
      : "text:" + level[0]!.text,
  );
  yield level[0]!;

  function accept(view: View): boolean {
    checkBudget();
    const key = view.binary
      ? "binary:" + view.bytes.toString("latin1")
      : (view.compact ? "compact:" : "text:") + view.text;
    if (seen.has(key)) return false;
    remaining -= view.bytes.length;
    if (remaining < 0) throw new DecodeBudgetError();
    seen.add(key);
    return true;
  }

  for (let depth = 0; level.length && depth <= maxDecodeDepth; depth++) {
    const next: View[] = [];
    for (const view of level) {
      if (volume && depth > 0 && view.binary) continue;
      const variants = [view];
      if (!view.binary) {
        const normalized = view.text.normalize("NFKC").replace(/\p{Cf}+/gu, "");
        if (normalized !== view.text) {
          const variant = makeView(normalized, view.compact);
          if (accept(variant)) {
            variants.push(variant);
            yield variant;
          }
        }
        // Also covers hex byte lists, whose spaces are their separators.
        const compact = normalized.replace(/[\s\p{White_Space}]+/gu, "");
        if (compact !== normalized) {
          const variant = makeView(compact, true);
          if (accept(variant)) {
            variants.push(variant);
            yield variant;
          }
        }
      }
      if (depth === maxDecodeDepth) continue;
      for (const variant of variants) {
        for (const decoded of decodedViews(variant, checkBudget, volume)) {
          const terminal = typeof decoded === "object" && "terminal" in decoded;
          const candidate = makeView(
            terminal ? decoded.terminal : decoded,
            variant.compact && typeof decoded === "string",
          );
          if (accept(candidate)) {
            if (!terminal) next.push(candidate);
            yield candidate;
          }
        }
      }
    }
    level = next;
  }
}

function digest(bytes: Buffer): string {
  return hash("sha256", bytes, "base64");
}

function indexKnownSecrets(secrets: readonly Uint8Array[], minimum: number) {
  const windows = new Map<number, Set<string>>();
  const foldedHexWindows = new Map<number, Set<string>>();
  const encodings = new Map<string, Map<number, Set<string>>>();
  const foldedEncodings = new Map<string, Map<number, Set<string>>>();
  // Reject most nonmatches cheaply. Only SHA-256 can confirm a match.
  const fingerprints = new Set<number>();
  let size = 0;

  function addWindow(index: Map<number, Set<string>>, bytes: Buffer) {
    let hashes = index.get(bytes.length);
    if (!hashes) index.set(bytes.length, (hashes = new Set()));
    if (bytes.length <= windowBytes) fingerprints.add(crc32(bytes));
    hashes.add(digest(bytes));
  }

  function addEncoding(index: typeof encodings, value: string) {
    const bytes = Buffer.from(value);
    if (bytes.length < windowBytes) {
      if (index === encodings) addWindow(windows, bytes);
      else if (!value.startsWith("%")) addWindow(foldedHexWindows, bytes);
      return;
    }
    const prefix = bytes.subarray(0, windowBytes);
    fingerprints.add(crc32(prefix));
    const anchor = digest(prefix);
    let candidates = index.get(anchor);
    if (!candidates) index.set(anchor, (candidates = new Map()));
    addWindow(candidates, bytes);
  }

  for (const secret of secrets) {
    if (secret.byteLength < minimum) continue;
    size += secret.byteLength;
    if (size > maxDecodedBytes)
      throw new Error("Outbound secret budget exceeded");
    const bytes = Buffer.from(secret);
    const ascii = bytes.toString("latin1");
    const foldHex = /^[a-f0-9]+$/i.test(ascii);
    const width = Math.min(bytes.length, windowBytes);
    for (let i = 0; i <= bytes.length - width; i++) {
      addWindow(windows, bytes.subarray(i, i + width));
      if (foldHex)
        addWindow(
          foldedHexWindows,
          Buffer.from(ascii.slice(i, i + width).toLowerCase()),
        );
    }
    addEncoding(encodings, bytes.toString("base64").replace(/=+$/, ""));
    addEncoding(encodings, bytes.toString("base64url"));
    const hex = bytes.toString("hex");
    addEncoding(foldedEncodings, hex);
    addEncoding(foldedEncodings, hex.replace(/../g, "%$&"));
  }

  function matches(bytes: Buffer, checkBudget: () => void): boolean {
    for (const [width, hashes] of windows) {
      for (let i = 0; i <= bytes.length - width; i++) {
        if (i % 1024 === 0) checkBudget();
        const window = bytes.subarray(i, i + width);
        if (fingerprints.has(crc32(window)) && hashes.has(digest(window)))
          return true;
      }
    }
    if (foldedHexWindows.size) {
      const input = bytes.toString("latin1");
      const runs = minimum < minSecretBytes ? /[a-f0-9]+/gi : /[a-f0-9]{12,}/gi;
      for (const [run] of input.matchAll(runs)) {
        const folded = Buffer.from(run.toLowerCase());
        for (const [width, hashes] of foldedHexWindows) {
          for (let i = 0; i <= folded.length - width; i++) {
            if (i % 1024 === 0) checkBudget();
            const window = folded.subarray(i, i + width);
            if (fingerprints.has(crc32(window)) && hashes.has(digest(window)))
              return true;
          }
        }
      }
    }
    return false;
  }

  function matchesEncodedRun(
    run: string,
    index: typeof encodings,
    checkBudget: () => void,
  ) {
    const bytes = Buffer.from(run);
    for (let i = 0; i <= bytes.length - windowBytes; i++) {
      if (i % 1024 === 0) checkBudget();
      const anchor = bytes.subarray(i, i + windowBytes);
      if (!fingerprints.has(crc32(anchor))) continue;
      const candidates = index.get(digest(anchor));
      if (!candidates) continue;
      for (const [width, hashes] of candidates) {
        checkBudget();
        if (
          i + width <= bytes.length &&
          hashes.has(digest(bytes.subarray(i, i + width)))
        )
          return true;
      }
    }
    return false;
  }

  return {
    matches,
    matchesEncoding(text: string, checkBudget: () => void) {
      if (!encodings.size && !foldedEncodings.size) return false;
      for (const [run] of text.matchAll(/[a-z0-9+/_-]{16,}/gi)) {
        if (matchesEncodedRun(run, encodings, checkBudget)) return true;
      }
      for (const [run] of text.matchAll(
        /[a-f0-9]{16,}|(?:%[a-f0-9]{2}){12,}/gi,
      )) {
        if (matchesEncodedRun(run.toLowerCase(), foldedEncodings, checkBudget))
          return true;
      }
      return false;
    },
  };
}

/** Bounded, synchronous screening for guest bytes that must be handled before
 * a terminal or network event callback returns. */
export function createKnownSecretScreen(
  secret: Uint8Array,
  matches: (data: Uint8Array) => boolean,
) {
  const known = indexKnownSecrets([secret], 1);
  const minBase64Length = Math.ceil(
    (Math.min(secret.length, windowBytes) * 4) / 3,
  );
  // A 16-byte window needs 32 digits. Shorter values still get an exact check.
  const hexRuns = new RegExp(
    `[a-f0-9]{${2 * Math.max(1, Math.min(secret.length, windowBytes))},}`,
    "g",
  );
  return (input: string | Uint8Array) => {
    const bytes =
      typeof input === "string"
        ? Buffer.from(input)
        : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    if (bytes.length > OUTBOUND_SCREEN_MAX_INPUT_BYTES || matches(bytes))
      return true;
    const encoded = bytes.toString("latin1");
    if (
      known.matches(bytes, () => {}) ||
      known.matchesEncoding(encoded, () => {})
    )
      return true;
    const percent = decodeEscapedBytes(bytes, 37);
    if (percent) {
      try {
        if (matches(percent)) return true;
      } finally {
        percent.fill(0);
      }
    }
    const compact = encoded.toLowerCase().replace(/\s+/g, "");
    for (const [run] of compact.matchAll(hexRuns)) {
      for (let offset = 0; offset < 2; offset++) {
        const decoded = Buffer.from(run.slice(offset), "hex");
        try {
          if (matches(decoded)) return true;
        } finally {
          decoded.fill(0);
        }
      }
    }
    for (const [run] of encoded.matchAll(/[a-z0-9+/_-]{2,}/gi)) {
      for (
        let offset = 0;
        offset < 4 && run.length - offset >= minBase64Length;
        offset++
      ) {
        const decoded = Buffer.from(run.slice(offset), "base64");
        try {
          if (matches(decoded)) return true;
        } finally {
          decoded.fill(0);
        }
      }
    }
    return false;
  };
}

function tokenEntropy(token: string): number {
  const counts = new Map<string, number>();
  for (const char of token) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const frequency = count / token.length;
    entropy -= frequency * Math.log2(frequency);
  }
  return entropy;
}

function hasHighEntropy(text: string): boolean {
  for (const [token] of text.matchAll(/[A-Za-z0-9+/_=-]{32,}/g)) {
    if (tokenEntropy(token) >= 4) return true;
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

/**
 * Screen one outbound message. Supply raw knownSecrets values, not whole
 * credential files. The returned function exposes only the count of values
 * shorter than 12 bytes that were skipped.
 *
 * Residuals include secrets split across calls, or split into pieces shorter
 * than 16 bytes by ordinary separators that survive normalization. Paraphrase,
 * ROT13, reversal, and homoglyphs not folded by NFKC can also evade screening.
 * A supplied scanner applies its own policy, including any legacy rules.
 */
export function createOutboundScreen({
  knownSecrets,
  scanner = builtInCredentialScanner,
  includeShortSecrets = false,
  mode = "message",
}: {
  knownSecrets: readonly Uint8Array[];
  scanner?: CredentialScanner;
  includeShortSecrets?: boolean;
  mode?: "message" | "volume";
}): ((text: string | Buffer, deadline?: number) => Promise<OutboundVerdict>) & {
  readonly skippedKnownSecrets: number;
} {
  const screenError = (): OutboundVerdict => ({
    kind: "secret",
    rule: mode === "volume" ? "screen-incomplete" : "screen-error",
  });
  let skippedKnownSecrets = 0;
  const minimum = includeShortSecrets ? 1 : minSecretBytes;
  let known: ReturnType<typeof indexKnownSecrets> | undefined;
  try {
    for (const secret of knownSecrets) {
      if (secret.byteLength < minimum) skippedKnownSecrets++;
    }
    known = indexKnownSecrets(knownSecrets, minimum);
  } catch {
    // An unusable secret index must fail closed for all messages.
  }

  async function screen(
    text: string | Buffer,
    deadline = Infinity,
  ): Promise<OutboundVerdict> {
    const volume = mode === "volume";
    const decodeDeadline = volume
      ? deadline
      : performance.now() + decodeTimeoutMs;
    let operations = 0;
    const checkBudget = () => {
      if (volume) {
        if (
          ++operations > volumeOperationLimit ||
          performance.now() >= deadline
        )
          throw new DecodeBudgetError();
      } else if (performance.now() >= decodeDeadline) {
        throw new Error("Outbound decoding timed out");
      }
    };
    const sources = new Set<string>();
    let suspiciousRule: string | undefined;
    try {
      const distinctive = volume
        ? distinctiveTokenPatterns
        : messageTokenPatterns;
      if (
        text.length > OUTBOUND_SCREEN_MAX_INPUT_BYTES ||
        Buffer.byteLength(text) > OUTBOUND_SCREEN_MAX_INPUT_BYTES
      ) {
        return { kind: "secret", rule: "too-large" };
      }
      if (!known) return screenError();
      for (const view of candidateViews(
        text,
        checkBudget,
        volume ? volumeDecodedBytes : maxDecodedBytes,
        volume,
      )) {
        checkBudget();
        if (
          known.matches(view.bytes, checkBudget) ||
          known.matchesEncoding(view.text, checkBudget)
        )
          return { kind: "secret", rule: "known-secret" };

        for (const [rule, pattern] of distinctive) {
          if (pattern.test(view.text)) return { kind: "secret", rule };
        }
        for (const [rule, pattern] of view.compact
          ? compactTokenPatterns
          : tokenPatterns) {
          if (pattern.test(view.text)) return { kind: "secret", rule };
        }
        if (view.compact) continue;
        if (hasSpacedAwsKey(view.text))
          return { kind: "secret", rule: "aws-key" };
        for (const [, body] of view.text.matchAll(bareOpenAIKey)) {
          checkBudget();
          if (
            body!.length >= 20 &&
            /[a-z]/i.test(body!) &&
            /\d/.test(body!) &&
            !dictionaryLike(body!)
          )
            return { kind: "secret", rule: "openai-key" };
          suspiciousRule ??= "openai-key";
        }
        for (const [, token] of view.text.matchAll(bearer)) {
          checkBudget();
          if (token!.length >= 20 && tokenEntropy(token!) >= 3.5)
            return { kind: "secret", rule: "bearer-token" };
        }
        // The default scanner still checks structured credentials. The outbound
        // bearer rule above replaces its legacy length-only bearer heuristic.
        const source =
          scanner === builtInCredentialScanner
            ? view.text.replace(/bearer(?=\s+[a-z0-9_./+=-])/gi, "bearer:")
            : view.text;
        sources.add(source);
        sources.add(source.toLowerCase());
        if (
          !volume &&
          !suspiciousRule &&
          !view.binary &&
          suspiciousEntropy(view.text)
        )
          suspiciousRule = "high-entropy";
      }
      checkBudget();
    } catch (error) {
      // A large high-entropy paste exhausts the decode budget; name it so the
      // refusal can be told apart from a real screening error.
      return error instanceof DecodeBudgetError
        ? { kind: "secret", rule: "decode-budget" }
        : screenError();
    }

    // A configured scanner runs operator regexes in its own bounded worker.
    // The outer deadline also covers scanners that fail to settle.
    const scannerDeadline = volume
      ? deadline
      : performance.now() + scannerTimeoutMs;
    const scanWithSignal = scanner.withSignal;
    const controller = scanWithSignal ? new AbortController() : undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const done = (): OutboundVerdict =>
        suspiciousRule
          ? { kind: "suspicious", rule: suspiciousRule }
          : { kind: "clean" };
      const scan =
        controller && scanWithSignal
          ? scanWithSignal(controller.signal, ...sources)
          : scanner(...sources);
      const result = scan.then(() => {
        if (performance.now() >= scannerDeadline) return screenError();
        return done();
      });
      if (!Number.isFinite(scannerDeadline)) return await result;
      const timeout = new Promise<OutboundVerdict>((resolve) => {
        timer = setTimeout(
          () => {
            controller?.abort();
            resolve(screenError());
          },
          Math.max(0, scannerDeadline - performance.now()),
        );
      });
      return await Promise.race([result, timeout]);
    } catch (error) {
      return performance.now() < scannerDeadline &&
        error instanceof ClaudeRunError &&
        !(error instanceof CredentialScanIncomplete) &&
        error.code === "credential-leak"
        ? { kind: "secret", rule: "credential-leak" }
        : screenError();
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.assign(screen, { skippedKnownSecrets });
}
