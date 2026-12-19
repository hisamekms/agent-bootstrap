import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { relative, sep } from "node:path";
import { promisify } from "node:util";
import type { InboxItem } from "./inbox.ts";
import { shellWord } from "./secret-test-record.ts";

const runFile = promisify(execFile);
export const releaseCommit = /^[a-f0-9]{40}$/;

async function git(root: string, ...args: string[]) {
  const { stdout } = await runFile(
    "/usr/bin/git",
    ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd: root,
      env: {
        PATH: "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: "",
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_ATTR_NOSYSTEM: "1",
        GIT_OPTIONAL_LOCKS: "0",
      },
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  return stdout;
}

async function revision(root: string, ref: string) {
  const commit = (await git(root, "rev-parse", "--verify", ref)).trim();
  if (!releaseCommit.test(commit)) throw new Error("workplace-version-unknown");
  return commit;
}

export async function runningRelease(root: string) {
  try {
    if ((await git(root, "rev-parse", "--show-toplevel")).trim() === root)
      return await revision(root, "HEAD");
  } catch {
    // Workplace can also be launched without Git metadata.
  }
}

export async function candidateRelease(path: string, runningRoot: string) {
  const root = await realpath(path);
  if (root === runningRoot)
    throw new Error("workplace-candidate-is-running-checkout");
  const inside = relative(runningRoot, root);
  const outside = relative(root, runningRoot);
  if (![inside, outside].every((part) => part.startsWith(`..${sep}`)))
    throw new Error("workplace-checkouts-overlap");
  const commit = await runningRelease(root);
  if (!commit) throw new Error("workplace-candidate-version-unknown");
  if ((await git(root, "rev-parse", "--abbrev-ref", "HEAD")).trim() !== "HEAD")
    throw new Error("workplace-candidate-head-must-be-detached");
  try {
    // Git can invoke repository-local clean and process filters during
    // status. This checkout must be verified before any of its code runs.
    if (await git(root, "config", "--name-only", "--get-regexp", "^filter[.]"))
      throw new Error("workplace-candidate-git-filters");
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw error;
  }
  const index = await git(root, "ls-files", "-v", "--stage", "-z");
  if (index.split("\0").some((entry) => /^[a-zS] |^[A-Z] 160000 /.test(entry)))
    throw new Error("workplace-candidate-index-hides-files");
  if (
    await git(
      root,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
      "--ignore-submodules=all",
    )
  )
    throw new Error("workplace-candidate-dirty");
  if ((await runningRelease(root)) !== commit)
    throw new Error("workplace-candidate-changed");
  return { root, commit };
}

async function isAncestor(root: string, older: string, newer: string) {
  try {
    await git(root, "merge-base", "--is-ancestor", older, newer);
    return true;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
}

export const originMainWarning =
  "候補コミットが手元の origin/main に含まれることを確認できません。";

export async function workplaceOnOriginMain(root: string, commit: string) {
  try {
    return await isAncestor(
      root,
      commit,
      await revision(root, "refs/remotes/origin/main"),
    );
  } catch {
    return false;
  }
}

export async function localWorkplaceUpdate(root: string, from: string) {
  const to = await revision(root, "refs/heads/main");
  if (to === from || (await isAncestor(root, to, from))) return;
  if (!(await isAncestor(root, from, to)))
    throw new Error("workplace-version-unknown");

  return { to };
}

type UpdateState = "unknown" | "available" | "test-required" | "ready";

export function workplaceUpdateCommand(target: string, candidate?: string) {
  return `agent-bootstrap workplace update --target ${shellWord(target)} --candidate ${candidate === undefined ? "CHECKOUT" : shellWord(candidate)}`;
}

export function workplaceUpdateNotice(
  target: string,
  state: UpdateState,
  update?: { to: string; onOriginMain: boolean },
): InboxItem {
  const title = {
    unknown: "Workplace の更新状況は不明",
    available: "Workplace の更新がある",
    "test-required": "Workplace の更新には検査が必要",
    ready: "Workplace を入れ替えられる",
  }[state];
  const next = workplaceUpdateCommand(target);
  return {
    id: `workplace-update:${update?.to ?? "unknown"}:${state}`,
    kind: "workplace-update",
    weight: "action",
    subject: {},
    title,
    workplaceNext:
      state === "unknown"
        ? "稼働版とローカル main の関係を確認できません。用意した checkout を指定して確認してください。"
        : [
            "候補のコミットを別の固定 checkout に用意し、CHECKOUT をそのパスに置き換えてください。",
            ...(state === "available" ? ["候補の合格状況は不明です。"] : []),
            ...(state === "test-required"
              ? ["端末で secrets test の確認が出ます。"]
              : []),
            ...(!update?.onOriginMain ? [originMainWarning] : []),
          ].join(" "),
    next: `${next} --check`,
    at: null,
    state: "open",
  };
}

export function watchWorkplaceUpdate(
  root: string,
  from: string | undefined,
  target: string,
  reviewed?: (commit: string) => "test-required" | "ready" | undefined,
) {
  let nextRead = -Infinity;
  let pending = false;
  let items: InboxItem[] = [];
  return (now: number) => {
    if (now >= nextRead && !pending) {
      nextRead = now + 30_000;
      pending = true;
      void (async () => {
        if (!from) throw new Error("workplace-version-unknown");
        const update = await localWorkplaceUpdate(root, from);
        if (!update) return [];
        return [
          workplaceUpdateNotice(target, reviewed?.(update.to) ?? "available", {
            to: update.to,
            onOriginMain: await workplaceOnOriginMain(root, update.to),
          }),
        ];
      })()
        .then(
          (updated) => {
            items = updated;
          },
          () => {
            items = [workplaceUpdateNotice(target, "unknown")];
          },
        )
        .finally(() => {
          pending = false;
        });
    }
    return items;
  };
}

export async function changedDatabaseOwners(
  root: string,
  from: string,
  to: string,
) {
  const paths = [
    "src/local-orchestrator/vm-job.ts",
    "src/microsandbox-name.ts",
    "src/volumes/volume.ts",
  ];
  return (
    await git(root, "diff-tree", "-r", "--name-only", from, to, "--", ...paths)
  )
    .trim()
    .split("\n")
    .filter(Boolean);
}

export async function assertWorkplaceUpdate(
  root: string,
  from: string,
  to: string,
) {
  if (from === to || !(await isAncestor(root, from, to)))
    throw new Error("workplace-candidate-not-newer");
}

export async function verifyWorkplaceEntrypoints(root: string, commit: string) {
  const paths = [
    "package.json",
    "bun.lock",
    "src/onboarding/workplace-update-candidate.ts",
    "spike/local-orchestrator/concierge.ts",
  ];
  const entries = (await git(root, "ls-tree", commit, "--", ...paths))
    .trim()
    .split("\n");
  if (
    entries.length !== paths.length ||
    entries.some((entry) => !/^100(?:644|755) blob /.test(entry))
  )
    throw new Error("workplace-candidate-protocol-unavailable");
}
