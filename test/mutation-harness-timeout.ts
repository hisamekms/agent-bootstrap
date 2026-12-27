import type { SpawnSyncReturns } from "node:child_process";

export const mutationHarnessTimeoutMs = 180_000;

export function mutationTestTimeout(result: SpawnSyncReturns<string>) {
  const lines = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const bunTimeout =
      /^\s+\^ this test timed out after \d+(?:\.\d+)?ms\.?\s*$/.test(
        lines[index]!,
      );
    if (bunTimeout && index > 0) {
      const failed = /^\(fail\) (?!<unknown>)([^\n]+)/.exec(lines[index - 1]!);
      if (failed) return failed[1]!.replace(/\s+\[\d+(?:\.\d+)?ms\]$/, "");
    }

    if (
      !/^\s*error: test timed out after \d+ms(?:\s+code: ["']ERR_TEST_FAILURE["'])?\s*$/.test(
        lines[index]!,
      )
    )
      continue;
    const failure =
      /\bcode: ["']ERR_TEST_FAILURE["']/.test(lines[index]!) ||
      lines
        .slice(index + 1)
        .some((line) => /^\s*code: ["']ERR_TEST_FAILURE["']\s*$/.test(line));
    if (!failure) continue;
    const failed = lines
      .slice(index + 1)
      .map((line) => /^\(fail\) (?!<unknown>)([^\n]+)/.exec(line))
      .find(Boolean);
    if (failed) return failed[1]!.replace(/\s+\[\d+(?:\.\d+)?ms\]$/, "");
  }
  return undefined;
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
