import { spawnSync } from "node:child_process";

export const automaticResumePrefix = "AUTOMATIC_RESUME ";
export const automaticResumeReference =
  process.env.AB_AUTOMATIC_RESUME === "reference";
export const automaticResumeFiles = [
  "test/conductor-runtime.test.ts",
  "test/local-orchestrator-v2-store-holds.test.ts",
  "test/task-resume.test.ts",
];

export function automaticResumeSnapshot(label: string, value: unknown) {
  if (!process.env.AB_AUTOMATIC_RESUME) return;
  const ids = new Map<string, string>();
  const json = JSON.stringify({ label, value }, (_key, entry: unknown) => {
    if (typeof entry !== "string") return entry;
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(entry))
      return "<clock>";
    return entry.replace(
      /[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}/g,
      (id) => {
        if (!ids.has(id)) ids.set(id, "id-" + ids.size);
        return ids.get(id)!;
      },
    );
  });
  console.log(automaticResumePrefix + json);
}

export function runAutomaticResumeTests(
  mode: string,
  files = automaticResumeFiles,
  pattern = "automatic resume parity",
) {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      "--preload",
      "./test/automatic-resume-preload.ts",
      "--test-name-pattern",
      pattern,
      ...files,
    ],
    {
      cwd: import.meta.dirname + "/..",
      env: { ...process.env, AB_AUTOMATIC_RESUME: mode },
      encoding: "utf8",
      timeout: 75_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  if (result.error) throw result.error;
  return {
    status: result.status,
    snapshots: result.stdout
      .split("\n")
      .filter((line) => line.startsWith(automaticResumePrefix)),
    output: result.stderr,
  };
}
