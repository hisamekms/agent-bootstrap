import type { SpawnSyncReturns } from "node:child_process";

export const mutationHarnessTimeoutMs = 180_000;

export function mutationTestTimeout(result: SpawnSyncReturns<string>) {
  const lines = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.split("\n");
  for (let index = 0; index < lines.length; index++) {
    if (!lines[index]!.includes("timed out after")) continue;
    for (let previous = index - 1; previous >= 0; previous--) {
      const failed = /^\(fail\) (?!<unknown>)([^\n]+)/.exec(lines[previous]!);
      if (failed) return failed[1];
      if (lines[previous]!.endsWith(":")) break;
    }
  }
  return undefined;
}

export function createMutationPhaseWatchdog(
  describePhase: () => string,
  timeoutMs: number,
) {
  let timer: ReturnType<typeof setTimeout>;
  let timedOut = false;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(describePhase()));
    }, timeoutMs);
  });
  return {
    promise,
    cancel() {
      clearTimeout(timer);
    },
    get timedOut() {
      return timedOut;
    },
  };
}

export function mutationPhaseDiagnostic(phase: string, workerCount: number) {
  return `scheduler did not finish while ${phase} (${workerCount} Workers started)`;
}

export function throwIfMutationTestTimedOut(
  result: SpawnSyncReturns<string>,
  label: string,
) {
  const testName = mutationTestTimeout(result);
  if (testName)
    throw new Error(`${label} contains a timed out test: ${testName}`);
}

export function throwIfMutationHarnessTimedOut(
  result: SpawnSyncReturns<string>,
  label: string,
  timeoutMs = mutationHarnessTimeoutMs,
) {
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error?.code === "ETIMEDOUT") {
    throw new Error(
      `Mutation harness timed out: ${label} exceeded ${timeoutMs / 1_000} seconds`,
      { cause: error },
    );
  }
}
