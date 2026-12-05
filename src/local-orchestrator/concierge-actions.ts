import { statSync } from "node:fs";
import { failureGuide } from "./operator-attention.ts";

// Temporary Concierge powers (ADR 0004). The human turns groups on in the
// target's private local.json only. The host records each grant and each
// authorized action before the side effect.

export const CONCIERGE_ACTION_GROUPS = [
  "recovery",
  "planning",
  "answers",
] as const;
export type ConciergeActionGroup = (typeof CONCIERGE_ACTION_GROUPS)[number];

/** Actions the Concierge can take, keyed by the operator method they mirror. */
export const CONCIERGE_ACTIONS = {
  "task.retry": "recovery",
  "task.withdraw": "recovery",
  "task.supersede": "recovery",
} as const satisfies Record<string, ConciergeActionGroup>;
export type ConciergeAction = keyof typeof CONCIERGE_ACTIONS;
export const CONCIERGE_ACTION_NAMES = Object.keys(
  CONCIERGE_ACTIONS,
) as ConciergeAction[];

/** The Concierge's own claim about why it acted. Untrusted. */
export const CONCIERGE_ACTION_BASES = [
  "operator-request",
  "own-judgement",
] as const;
export type ConciergeActionBasis = (typeof CONCIERGE_ACTION_BASES)[number];

export const CONCIERGE_REASON_LIMIT = 500;

// Secret and host-check failures that Workplace classes as host setup or a
// plain retry, but that only the operator may clear.
const operatorOnlyFailures: ReadonlySet<string> = new Set([
  "secret-test-required",
  "host-check-verification-required",
  "host-check-tampered",
  "host-check-fault",
]);

/**
 * Failures the Concierge may not retry, replace or withdraw. They include
 * every failure Workplace asks the operator to investigate, such as a
 * credential-leak stop, so these stay in the operator's attention list.
 */
export function operatorOnlyFailure(code: string | null | undefined) {
  return (
    !!code &&
    (operatorOnlyFailures.has(code) || failureGuide(code).fix === "investigate")
  );
}

export function isConciergeActionGroup(
  value: unknown,
): value is ConciergeActionGroup {
  return (
    typeof value === "string" &&
    (CONCIERGE_ACTION_GROUPS as readonly string[]).includes(value)
  );
}

/** Sort and deduplicate groups so equal settings compare equal. */
export function normalizeConciergeActionGroups(
  groups: readonly ConciergeActionGroup[],
): ConciergeActionGroup[] {
  return CONCIERGE_ACTION_GROUPS.filter((group) => groups.includes(group));
}

export class ConciergeReasonError extends Error {}

/**
 * Validate the model-written reason. Credential screening happens separately
 * on the host before the authorization is recorded.
 */
export function validateConciergeReason(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    !value.trim() ||
    Array.from(value).length > CONCIERGE_REASON_LIMIT ||
    // oxlint-disable-next-line eslint/no-control-regex -- Reject control characters except tab and newline.
    /[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value) ||
    // Invisible format, separator and private-use characters could hide text
    // from the operator who reads the record in Workplace.
    /[\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u.test(value)
  )
    throw new ConciergeReasonError();
  return value;
}

/**
 * Identity of the private local.json at a point in time. `null` means the
 * file does not exist. The change time is set by the kernel on every write
 * or metadata change, so copying a file with its old times still changes it.
 */
export type LocalConfigFingerprint = {
  readonly ino: number;
  readonly size: number;
  readonly ctimeMs: number;
} | null;

export function localConfigFingerprint(path: string): LocalConfigFingerprint {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat
    ? { ino: stat.ino, size: stat.size, ctimeMs: stat.ctimeMs }
    : null;
}

export function parseLocalConfigFingerprint(
  value: unknown,
): LocalConfigFingerprint | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) return;
  const { ino, size, ctimeMs } = value as Record<string, unknown>;
  if (
    Object.keys(value).length !== 3 ||
    !Number.isSafeInteger(ino) ||
    !Number.isSafeInteger(size) ||
    typeof ctimeMs !== "number" ||
    !Number.isFinite(ctimeMs)
  )
    return;
  return { ino: ino as number, size: size as number, ctimeMs };
}

/**
 * How a Concierge session started. Only a launch the operator started can
 * lift a Workplace stop, never an automatic lifetime recycle.
 */
export type ConciergeActionsLaunch = {
  readonly operatorStarted: boolean;
  readonly file: LocalConfigFingerprint;
};
