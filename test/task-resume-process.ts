import { spawnSync } from "node:child_process";

export const resumeSnapshotPrefix = "TASK_RESUME_SNAPSHOT ";

export function runTaskResumeTests(
  selection?: string,
  file = "test/task-resume.test.ts",
  pattern?: string,
) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...(selection === undefined
        ? []
        : ["--preload", "./test/task-resume-preload.ts"]),
      ...(pattern ? ["--test-name-pattern", pattern] : []),
      file,
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: {
        ...process.env,
        AB_TASK_RESUME_PRELOAD: selection,
        AB_TASK_RESUME_COMPARE:
          !pattern && (selection === "reference" || selection === undefined)
            ? "1"
            : undefined,
      },
      encoding: "utf8",
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  const lines = result.stdout.split("\n");
  return {
    status: result.status,
    snapshots: lines.filter((line) => line.startsWith(resumeSnapshotPrefix)),
    output:
      lines
        .filter((line) => !line.startsWith(resumeSnapshotPrefix))
        .join("\n") + result.stderr,
  };
}
