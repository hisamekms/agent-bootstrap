import assert from "node:assert/strict";

// JSC stops catastrophic backtracking after a fixed step budget and reports
// no match. A fast host can reach that before the real 400 ms scan timer, so
// fire the first 400 ms timer at once, most likely before the worker starts.
// The regex need not run: this pins the timeout path of the scan. Later
// timers keep their real delay.
export async function expireFirstScanTimer<T>(
  run: () => Promise<T>,
): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  let expired = false;
  globalThis.setTimeout = ((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (!expired && delay === 400) {
      expired = true;
      return realSetTimeout(callback, 0, ...args);
    }
    return realSetTimeout(callback, delay, ...args);
  }) as typeof setTimeout;
  let result: T;
  try {
    result = await run();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  assert.ok(expired, "the scan timer was not armed");
  return result;
}
