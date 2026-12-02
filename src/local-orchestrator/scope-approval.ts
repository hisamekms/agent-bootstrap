import type { GitDiffFile, LocalGitIntegration } from "../git-integration.ts";
import { escapeTerminalControls } from "./display-text.ts";
import { localGit } from "./tasks.ts";
import type { IntegrationContent } from "./model.ts";

const manifestLimit = 1024 * 1024;
const evidenceLimit = 24 * 1024;
const fileLimit = 40;
const lockNames = new Set(["bun.lock", "mise.lock"]);
type ScriptDiff = { diff: string | null; truncated?: true };

async function scripts(
  git: LocalGitIntegration,
  mode: string,
  oid: string,
): Promise<Record<string, string>> {
  if (mode === "000000") return {};
  if (mode !== "100644" && mode !== "100755") throw new Error("Invalid mode");
  const { bytes, size } = await git.blobPrefix(oid, manifestLimit);
  if (size > manifestLimit) throw new Error("Manifest exceeds display limit");
  const parsed: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid manifest");
  if (!Object.hasOwn(parsed, "scripts")) return {};
  const value = (parsed as { scripts: unknown }).scripts;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid scripts");
  if (!Object.values(value).every((script) => typeof script === "string"))
    throw new Error("Invalid script");
  return value as Record<string, string>;
}

async function scriptsDiff(
  git: LocalGitIntegration,
  file: GitDiffFile,
  byteLimit: number,
): Promise<{ view: ScriptDiff; sources: string[] }> {
  try {
    const [before, after] = await Promise.all([
      scripts(git, file.oldMode, file.oldOid),
      scripts(git, file.newMode, file.newOid),
    ]);
    const diff: string[] = [];
    const sources: string[] = [];
    let bytes = 0;
    for (const name of new Set([
      ...Object.keys(before),
      ...Object.keys(after),
    ])) {
      const old = Object.hasOwn(before, name) ? before[name] : undefined;
      const next = Object.hasOwn(after, name) ? after[name] : undefined;
      if (old === next) continue;
      for (const [sign, command] of [
        ["-", old],
        ["+", next],
      ] as const) {
        if (command === undefined) continue;
        const line = escapeTerminalControls(
          `${sign} ${JSON.stringify(name)}: ${JSON.stringify(command)}`,
        );
        bytes += Buffer.byteLength(JSON.stringify(line));
        if (bytes > byteLimit)
          return { view: { diff: diff.join("\n"), truncated: true }, sources };
        diff.push(line);
        sources.push(name, command);
      }
    }
    return { view: { diff: diff.join("\n") }, sources };
  } catch {
    return { view: { diff: null }, sources: [] };
  }
}

/** Evidence for the already verified candidate diff, without checkout. */
export async function scopeApprovalEvidence(
  directory: string,
  candidate: IntegrationContent,
  grantedPaths: readonly string[],
) {
  const git = localGit(directory, candidate.branch);
  const files = await git.diffFiles(candidate.base, candidate.candidate);
  const changedPaths = new Set(files.map(({ path }) => path));
  const evidence = {
    paths: [] as string[],
    scripts: [] as ({ path: string } & ScriptDiff)[],
    lockfiles: [] as {
      path: string;
      status: "added" | "deleted" | "modified";
      added: number | null;
      removed: number | null;
    }[],
    truncated: false,
  };
  const sources: string[] = [];
  let remaining = evidenceLimit;
  function append<T>(target: T[], item: T) {
    remaining -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (target.length >= fileLimit || remaining < 0) {
      evidence.truncated = true;
      return false;
    }
    target.push(item);
    return true;
  }
  for (const path of grantedPaths) {
    if (!changedPaths.has(path)) continue;
    if (!append(evidence.paths, escapeTerminalControls(path))) break;
    sources.push(path);
  }
  for (const { path, oldMode, newMode, added, removed } of files) {
    if (!lockNames.has(path.split("/").at(-1)!)) continue;
    if (
      !append(evidence.lockfiles, {
        path: escapeTerminalControls(path),
        status:
          oldMode === "000000"
            ? "added"
            : newMode === "000000"
              ? "deleted"
              : "modified",
        added,
        removed,
      })
    )
      break;
    sources.push(path);
  }
  for (const file of files) {
    if (file.path.split("/").at(-1) !== "package.json") continue;
    const path = escapeTerminalControls(file.path);
    const overhead =
      Buffer.byteLength(JSON.stringify({ path, diff: "", truncated: true })) +
      1;
    if (evidence.scripts.length === fileLimit || remaining < overhead) {
      evidence.truncated = true;
      break;
    }
    const { view, sources: scriptSources } = await scriptsDiff(
      git,
      file,
      remaining - overhead,
    );
    if (
      !append(evidence.scripts, {
        path,
        ...view,
      })
    )
      break;
    sources.push(file.path, ...scriptSources);
  }
  return { evidence, sources };
}
