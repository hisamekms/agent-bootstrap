export interface AuthNoticeSettings {
  readonly codexAfterDays?: number;
  readonly secretEnv?: Readonly<Record<string, string>>;
}

/** Use UTC for calendar arithmetic between dates, including across DST. */
export function calendarDateMs(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return undefined;
  const at = Date.parse(value);
  if (Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value)
    return at;
}
