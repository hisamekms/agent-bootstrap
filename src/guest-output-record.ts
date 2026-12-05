/** The audit shape of a stored guest command log. A leaf module so audit
 * parsing does not load the credential scanner. */
export const GUEST_OUTPUT_MODES = ["full", "tail", "off"] as const;
export type GuestOutputMode = (typeof GUEST_OUTPUT_MODES)[number];
export const DEFAULT_GUEST_OUTPUT_MODE: GuestOutputMode = "full";

export function isGuestOutputMode(value: unknown): value is GuestOutputMode {
  return GUEST_OUTPUT_MODES.some((mode) => mode === value);
}

export const guestOutputIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What the audit records about a stored log. It never holds output text. */
export interface GuestOutputRecord {
  readonly id: string;
  readonly bytes: number;
  readonly sha256: string;
  /** Credential spans replaced with the mask marker. */
  readonly redactions: number;
  /** Streams left out because screening could not finish. */
  readonly withheld: number;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseGuestOutputRecord(value: unknown): GuestOutputRecord {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Invalid guest output record");
  const { id, bytes, sha256, redactions, withheld, ...rest } = value as Record<
    string,
    unknown
  >;
  if (
    Object.keys(rest).length ||
    typeof id !== "string" ||
    !guestOutputIdPattern.test(id) ||
    !count(bytes) ||
    typeof sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    !count(redactions) ||
    !count(withheld)
  )
    throw new TypeError("Invalid guest output record");
  return { id, bytes, sha256, redactions, withheld };
}
