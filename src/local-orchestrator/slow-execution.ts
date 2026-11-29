export const slowSampleWindowMs = 30 * 86_400_000;
export const slowSampleLimit = 20;

export type SlowExecution = {
  elapsedMs: number;
  typicalMs: number | null;
  reason: "longer-than-usual" | "near-timeout";
};

// Samples are successful executions of the same actor and mode, newest first.
// A timeout bounds only the actor command, so its clock can start after the
// execution start: `commandElapsedMs` is the time since that command began.
export function slowExecution(
  samples: readonly { startedAt: string | null; finishedAt: string | null }[],
  elapsedMs: number,
  timeoutMs: number | null,
  now: number,
  commandElapsedMs = elapsedMs,
): SlowExecution | null {
  const durations: number[] = [];
  for (const { startedAt, finishedAt } of samples) {
    const start = Date.parse(startedAt ?? "");
    const finish = Date.parse(finishedAt ?? "");
    if (
      start <= finish &&
      finish >= now - slowSampleWindowMs &&
      finish <= now
    ) {
      durations.push(finish - start);
      if (durations.length === slowSampleLimit) break;
    }
  }
  durations.sort((a, b) => a - b);
  const middle = Math.floor(durations.length / 2);
  const typicalMs =
    durations.length < 5
      ? null
      : Math.round(
          (durations[middle]! +
            durations[Math.floor((durations.length - 1) / 2)]!) /
            2,
        );
  const usualThreshold =
    typicalMs === null
      ? Infinity
      : Math.max(typicalMs * 2, typicalMs + 600_000);
  // Both thresholds are measured on the execution clock. Ties go to
  // longer-than-usual.
  const timeoutThreshold =
    timeoutMs === null
      ? Infinity
      : elapsedMs - commandElapsedMs + timeoutMs * 0.8;
  if (!(elapsedMs > Math.min(usualThreshold, timeoutThreshold))) return null;
  return {
    elapsedMs,
    typicalMs,
    reason:
      timeoutThreshold < usualThreshold ? "near-timeout" : "longer-than-usual",
  };
}
