import type { ClaudeCodeResult } from "./claude-code.ts";
import {
  builtInCredentialScanner,
  credentialScanClean,
  proposalCredentialCheck,
  type CredentialScanner,
} from "./local-orchestrator/credential-scan.ts";

const classes = [
  "usage-limit",
  "rate-limited",
  "overloaded",
  "auth",
  "prompt-too-long",
  "max-turns",
  "timeout",
  "exit-nonzero",
  "unknown",
] as const;

export interface ActorFailure {
  readonly class: (typeof classes)[number];
  /** Epoch milliseconds from a provider's structured usage-limit response. */
  readonly resetAtMs?: number;
  readonly subtype?: string;
  readonly exitCode?: number;
  readonly tail?: string;
  readonly redacted?: true;
}

const tailLimit = 2048;

/** A CLI subtype reaches Concierge, so keep only identifier-shaped values. */
function safeSubtype(value: unknown) {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value)
    ? value
    : undefined;
}

function clean(text: string) {
  return (
    text
      .toWellFormed()
      // Keep line breaks for reading the tail and strip terminal and bidi controls.
      // oxlint-disable-next-line eslint/no-control-regex -- Strip ANSI CSI escapes.
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
      .replace(/\r\n/g, "\n")
      .replace(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
  );
}

function boundedTail(text: string) {
  const bytes = Buffer.from(clean(text).trim());
  let start = Math.max(0, bytes.length - tailLimit);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
}

function classify(
  timedOut: boolean,
  exitCode: number | null | undefined,
  subtype: string | undefined,
  status: number | undefined,
  message: string,
): ActorFailure["class"] {
  if (timedOut) return "timeout";
  if (
    subtype === "error_max_turns" ||
    /\b(?:max(?:imum)?[ _-]turns|turn limit)\b/i.test(message)
  )
    return "max-turns";
  if (
    /\b(?:usage[ _-]limit(?:[ _-](?:reached|exceeded))?|(?:insufficient[ _-])?quota(?:[ _-]exceeded)?|out of (?:usage|credits)|hit your limit|(?:daily|weekly|monthly|session) limit)\b/i.test(
      message,
    )
  )
    return "usage-limit";
  if (
    /\b(?:prompt is too long|prompt[ _-]too[ _-]long|context[ _-]length[ _-]exceeded|context window|request too large)\b/i.test(
      message,
    ) ||
    status === 413
  )
    return "prompt-too-long";
  if (status === 529 || /\boverloaded(?:_error)?\b/i.test(message))
    return "overloaded";
  if (
    status === 401 ||
    status === 403 ||
    /\b(?:authentication[ _-](?:failed|failure|error)|invalid[ _-](?:x-)?api[ _-]key|unauthorized|not logged in|login required)\b/i.test(
      message,
    )
  )
    return "auth";
  if (
    status === 429 ||
    /\b(?:rate[ _-]limit(?:ed|_error)?|too many requests)\b/i.test(message)
  )
    return "rate-limited";
  return exitCode ? "exit-nonzero" : "unknown";
}

export async function captureActorFailure(input: {
  timedOut?: boolean;
  exitCode?: number | null;
  claude?:
    | Pick<ClaudeCodeResult, "text" | "subtype" | "apiErrorStatus">
    | null
    | undefined;
  stderr?: Uint8Array | undefined;
  fallback?: Uint8Array | undefined;
  authFailure?: boolean;
  withheld?: boolean;
  matchesSecret?: ((source: string | Uint8Array) => boolean) | undefined;
  scan?: CredentialScanner | undefined;
}): Promise<ActorFailure> {
  const { claude, exitCode } = input;
  const stderr = new TextDecoder().decode(input.stderr);
  const fallback = new TextDecoder().decode(input.fallback);
  const errorOutput = clean(stderr.trim() || fallback).trim();
  const lastLine = errorOutput.slice(errorOutput.lastIndexOf("\n") + 1);
  const message = [claude?.text.slice(0, 8192), lastLine.slice(-8192)]
    .filter(Boolean)
    .join("\n");
  const match =
    /\b(?:HTTP(?:\/[\d.]+)?|(?:unexpected )?status(?:[ _-]code)?|API error)[\s:=(]*(401|403|413|429|529)\b/i.exec(
      message,
    );
  const failure = {
    class: classify(
      input.timedOut === true,
      exitCode,
      claude?.subtype,
      input.authFailure
        ? 401
        : (claude?.apiErrorStatus ?? (match ? Number(match[1]) : undefined)),
      message,
    ),
    ...(typeof exitCode === "number" &&
      Number.isSafeInteger(exitCode) && { exitCode }),
  };
  if (input.withheld) return { ...failure, redacted: true };
  return screenFailureText(
    failure,
    safeSubtype(claude?.subtype),
    boundedTail(stderr.trim() || claude?.text || fallback),
    input.scan,
    input.matchesSecret,
    [stderr, claude?.text ?? "", claude?.subtype ?? "", fallback],
    [input.stderr, input.fallback].filter(
      (source): source is Uint8Array => source !== undefined,
    ),
  );
}

async function screenFailureText(
  failure: Pick<ActorFailure, "class" | "exitCode">,
  subtype: string | undefined,
  tail: string | undefined,
  scan?: CredentialScanner,
  matchesSecret?: (source: string | Uint8Array) => boolean,
  originals: string[] = [],
  raw: Uint8Array[] = [],
): Promise<ActorFailure> {
  const textSources = [
    ...originals,
    ...originals.map(clean),
    ...disclosureSources(subtype, tail),
  ].filter((source): source is string => Boolean(source));
  const sources = [...raw, ...textSources];
  try {
    if (matchesSecret && sources.some(matchesSecret))
      return { ...failure, redacted: true };
    if (sources.length) {
      await builtInCredentialScanner(...sources);
      if (scan && scan !== builtInCredentialScanner) await scan(...sources);
    }
  } catch {
    return { ...failure, redacted: true };
  }
  return { ...failure, ...(subtype && { subtype }), ...(tail && { tail }) };
}

/** Read persisted diagnostics as untrusted data. */
export async function readActorFailures(
  results: readonly unknown[],
  scan = builtInCredentialScanner,
  includeTail = false,
): Promise<(ActorFailure | undefined)[]> {
  const failures = results.map((result) => failureFields(result, includeTail));
  const text = failures.flatMap((failure, index) =>
    failure && (failure.subtype || failure.tail)
      ? [
          {
            index,
            sources: disclosureSources(failure.subtype, failure.tail),
          },
        ]
      : [],
  );
  if (!text.length) return failures;
  const checked = await proposalCredentialCheck(scan)(
    text.map(({ sources }) => sources),
  );
  await Promise.all(
    text.map(async ({ index, sources }, checkedIndex) => {
      try {
        if (credentialScanClean(checked[checkedIndex] ?? null)) {
          await builtInCredentialScanner(...sources);
          return;
        }
      } catch {
        // A scanner fault withholds the same fields as a match.
      }
      const { class: classification, exitCode } = failures[index]!;
      failures[index] = {
        class: classification,
        ...(exitCode !== undefined && { exitCode }),
        redacted: true,
      };
    }),
  );
  return failures;
}

export async function readActorFailure(
  result: unknown,
  scan?: CredentialScanner,
  includeTail = false,
): Promise<ActorFailure | undefined> {
  return (await readActorFailures([result], scan, includeTail))[0];
}

function failureFields(
  result: unknown,
  includeTail: boolean,
): ActorFailure | undefined {
  if (!result || typeof result !== "object" || !("failure" in result)) return;
  const value = result.failure;
  if (!value || typeof value !== "object" || !("class" in value)) return;
  const classification = classes.find((entry) => entry === value.class);
  if (!classification) return;
  const failure = {
    class: classification,
    ...("exitCode" in value &&
      typeof value.exitCode === "number" &&
      Number.isSafeInteger(value.exitCode) && { exitCode: value.exitCode }),
  };
  if ("redacted" in value && value.redacted === true)
    return { ...failure, redacted: true };
  const subtype = "subtype" in value ? safeSubtype(value.subtype) : undefined;
  const tail =
    includeTail &&
    "tail" in value &&
    typeof value.tail === "string" &&
    Buffer.byteLength(value.tail) <= tailLimit
      ? boundedTail(value.tail)
      : undefined;
  return { ...failure, ...(subtype && { subtype }), ...(tail && { tail }) };
}

function disclosureSources(subtype?: string, tail?: string): string[] {
  return [
    ...(subtype ? [subtype] : []),
    ...(tail ? [tail] : []),
    ...(subtype || tail ? [JSON.stringify({ subtype, tail })] : []),
  ];
}
