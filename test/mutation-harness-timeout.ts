import type { SpawnSyncReturns } from "node:child_process";

export const mutationHarnessTimeoutMs = 180_000;

export function throwIfMutationHarnessTimedOut(
  result: SpawnSyncReturns<string>,
  label: string,
) {
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (error?.code === "ETIMEDOUT") {
    throw new Error(
      `Mutation harness timed out: ${label} exceeded ${mutationHarnessTimeoutMs / 1_000} seconds`,
      { cause: error },
    );
  }
}
