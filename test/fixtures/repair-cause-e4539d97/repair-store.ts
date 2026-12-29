// e4539d97 の repair-store.ts と investigator.ts から等価比較に必要な定義を保存する。
export const repairClasses = [
  "environment",
  "flaky",
  "infrastructure",
] as const;
export type RepairClass = (typeof repairClasses)[number];

type RepairCause = RepairClass | "stalled" | "ab-code";

export function repairClass(value: string | null): RepairClass | undefined {
  return repairClasses.find((entry) => entry === value);
}

export const knownRepairCauses = new Map<string, RepairCause>([
  ["stalled", "stalled"],
  ["check-command-not-found", "environment"],
  ["env-build-failed", "environment"],
  ["env-fetch-failed", "environment"],
  ["env-missing", "environment"],
  ["actor-unavailable", "infrastructure"],
  ["attempt-open-failed", "infrastructure"],
  ["base-import-failed", "infrastructure"],
  ["host-error", "infrastructure"],
  ["mount-busy", "infrastructure"],
  ["timed-out", "infrastructure"],
  ["verification-infrastructure", "infrastructure"],
]);

export function hostRepairCause(hold: string | null) {
  return hold ? (knownRepairCauses.get(hold) ?? repairClass(hold)) : undefined;
}

// These are host-observed codes, never a model's explanation or recommendation.
export function humanRepairPrerequisite(code: string) {
  if (
    [
      "auth-required",
      "authentication-failed",
      "codex-auth",
      "siwc-missing",
      "siwc-rejected",
    ].includes(code)
  )
    return "auth-required";
  if (["usage-limit", "rate-limited"].includes(code)) return "usage-limit";
}
