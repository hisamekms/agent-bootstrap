import { spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const outputs = ["src/generated/domain", "test/generated/domain"];

function run(project: string, temp: string, ...args: string[]): number {
  const { error, signal, status } = spawnSync(
    process.execPath,
    [join(root, "node_modules/.bin/dt"), "--root", project, ...args],
    {
      cwd: root,
      env: {
        ...process.env,
        DOMAINTRAIL_STATE_DIR: join(temp, "state"),
        XDG_CACHE_HOME: join(temp, "cache"),
      },
      stdio: "inherit",
    },
  );
  if (error) throw error;
  if (status === null) throw new Error(`dt terminated by ${signal}`);
  return status;
}

function files(directory: string, allowMissing = false) {
  try {
    return new Map(
      readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => !entry.isDirectory())
        .map((entry) => [
          relative(directory, join(entry.parentPath, entry.name)),
          entry.isFile(),
        ]),
    );
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT")
      return new Map<string, boolean>();
    throw error;
  }
}

function checkGenerated(temp: string): number {
  // DomainTrail keeps output inside its project. Recreate the layout so
  // generation cannot update files in the checkout during verification.
  const project = join(temp, "project");
  mkdirSync(project);
  for (const input of ["domaintrail.jsonc", "model"]) {
    cpSync(join(root, input), join(project, input), { recursive: true });
  }
  const status = run(project, temp, "generate", "ts");
  if (status !== 0) return status;

  let drift = false;
  for (const output of outputs) {
    const checkedIn = join(root, output);
    const regenerated = join(project, output);
    const currentFiles = files(checkedIn, true);
    const freshFiles = files(regenerated);
    for (const path of [
      ...new Set([...currentFiles.keys(), ...freshFiles.keys()]),
    ].sort()) {
      if (
        currentFiles.get(path) &&
        freshFiles.get(path) &&
        readFileSync(join(checkedIn, path)).equals(
          readFileSync(join(regenerated, path)),
        )
      )
        continue;
      drift = true;
      console.error(`GENERATED_DRIFT ${join(output, path)}`);
    }
  }
  if (drift) {
    console.error("Run bun run generate and review the generated files.");
  }
  return drift ? 1 : 0;
}

const temp = mkdtempSync(join(tmpdir(), "ab-domaintrail-"));
try {
  switch (process.argv[2]) {
    case "check":
      process.exitCode = run(root, temp, "check", "--no-knowledge");
      break;
    case "generate":
      process.exitCode = run(root, temp, "generate", "ts");
      break;
    case "check-generated":
      process.exitCode = checkGenerated(temp);
      break;
    default:
      throw new Error("Expected check, generate or check-generated");
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
