import type { SpawnSyncReturns } from "node:child_process";

export const mutationHarnessTimeoutMs = 180_000;

export function mutationTestTimeout(result: SpawnSyncReturns<string>) {
  const lines = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const bunTimeout =
      /^\s+\^ this test timed out after \d+(?:\.\d+)?ms\.\s*$/.test(
        lines[index]!,
      ) ||
      /^\s+\^ this test timed out after \d+(?:\.\d+)?ms, before its done callback was called\./.test(
        lines[index]!,
      ) ||
      /^\s+\^ a beforeEach\/afterEach hook timed out (?:for this test\.\s*$|before its done callback was called\.)/.test(
        lines[index]!,
      );
    if (bunTimeout && index > 0) {
      const failed = /^\(fail\) (?!<unknown>)([^\n]*)/.exec(lines[index - 1]!);
      if (failed)
        return failed[1]!.replace(/\s+\[\d+(?:\.\d+)?ms\]$/, "") || "(unnamed)";
    }

    if (
      !/^\s*error: test timed out after \d+(?:\.\d+)?ms\s*$/.test(lines[index]!)
    )
      continue;
    if (!/^ code: "ERR_TEST_FAILURE"\s*$/.test(lines[index + 1] ?? ""))
      continue;
    for (const line of lines.slice(index + 2, index + 32)) {
      if (
        /^\(pass\) |^error: |^-{10,}$|^# Unhandled error between tests|^\S*Error: /.test(
          line,
        )
      )
        break;
      if (line.startsWith("(fail) ")) {
        const match = /^\(fail\) (?!<unknown>)([^\n]*)/.exec(line);
        return match
          ? match[1]!.replace(/\s+\[\d+(?:\.\d+)?ms\]$/, "") || "(unnamed)"
          : "node:test timeout";
      }
    }
    return "node:test timeout";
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
