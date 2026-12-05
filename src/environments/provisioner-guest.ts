import { DeclarationError } from "./declarations.ts";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { posix, join } from "node:path";
import { MISE_RELEASE_SHA256 } from "../mise-tools.ts";
import { readTar } from "../oci-image.ts";
import type { AuditInput } from "../audit.ts";
import { EnvironmentError, type EnvironmentStep } from "./adapter.ts";
import {
  environmentArchiveLimit,
  toolsArchiveLimit,
  validateEnvironmentArchive,
  validateLayerArchive,
} from "./archive.ts";

import {
  artifactDownloadPath,
  miseResults,
  prepareArtifactArchive,
  shellQuote as quote,
  toolsRoot,
  type ProvisionerLayer,
} from "./layers.ts";

const minute = 60_000;
const lockLimit = 16 * 1024 * 1024;
const outputDirectory = "/tmp/environment-result";
const guestHome = "/tmp/environment-home";

function execArgs(name: string, script: string, timeout: number) {
  return [
    "exec",
    "--no-stdin",
    "--no-tty",
    "--timeout",
    `${timeout / 1000}s`,
    name,
    "--",
    "/bin/sh",
    "-ec",
    script,
  ];
}

export async function readOutput(path: string, limit: number) {
  if (!(await lstat(path)).isFile()) throw new EnvironmentError();
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > limit) throw new EnvironmentError();
    const bytes = Buffer.alloc(info.size);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
        offset,
      );
      if (!bytesRead) throw new EnvironmentError();
      offset += bytesRead;
    }
    if ((await file.stat()).size !== bytes.length) throw new EnvironmentError();
    return bytes;
  } finally {
    await file.close();
  }
}

type WriteAudit = (event: Omit<AuditInput, "invocationId" | "role">) => void;
type Run = (args: string[], timeout: number) => Promise<string>;
/** The guest command a following exec runs, for the guest output log. */
export type GuestStep =
  | "setup"
  | "package-command"
  | "archive"
  | "lock"
  | "declarations"
  | "layer-output";
export type LabelStep = (step: GuestStep | undefined) => void;

function auditedGuest(write: WriteAudit, run: Run, label?: LabelStep) {
  return async (
    operation: "sandbox.exec" | "sandbox.collect",
    args: string[],
    timeout: number,
    step?: GuestStep,
  ) => {
    write({ kind: "operation.requested", operation });
    write({ kind: "operation.allowed", operation });
    label?.(operation === "sandbox.exec" ? step : undefined);
    let outcome: "ok" | "failed" = "failed";
    try {
      const output = await run(args, timeout);
      outcome = "ok";
      return output;
    } finally {
      write({ kind: "operation.finished", operation, outcome });
    }
  };
}
const asGuest = (script: string) => `cd /tmp/environment-work
exec su -s /bin/sh -c ${quote(`export HOME=${guestHome}
${script}`)} -- nobody`;
// Open the response as root in a private directory and set a hard
// file-size limit before dropping privileges for the producer.
const capture = (script: string, file: string, limit: number) =>
  `umask 077
ulimit -f ${limit / 512}
${asGuest(script)} > ${outputDirectory}/${file}`;

interface GuestOutput {
  archive?: Uint8Array;
  lock?: Uint8Array;
  outdated?: string;
  declarations?: ReadonlyMap<string, Uint8Array>;
}

/**
 * A package manager may remove an empty output root that setup created, for
 * example `bun update` drops a workspace's `node_modules` when every
 * dependency is hoisted. Recreate a missing root as an empty directory so
 * the archive keeps every root. A symlink or other non-directory still fails.
 */
export function restoreOutputRoots(roots: readonly string[]) {
  return `for root in ${roots.map(quote).join(" ")}; do
if [ ! -e "$root" ] && [ ! -L "$root" ]; then mkdir -m 0755 -- "$root"; fi
done`;
}

export async function runProvisionerGuest(
  name: string,
  step: EnvironmentStep,
  roots: readonly string[],
  linkTargets: readonly string[],
  staging: string,
  declarations: readonly string[],
  write: (event: Omit<AuditInput, "invocationId" | "role">) => void,
  run: (args: string[], timeout: number) => Promise<string>,
  packagePhase: (active: boolean) => void,
  label?: LabelStep,
): Promise<GuestOutput> {
  const result: GuestOutput = {};
  const response = join(staging, "outputs.tar");
  const responseLock = join(staging, "bun.lock");
  const audited = auditedGuest(write, run, label);
  const outputs = roots.map(quote).join(" ");
  const manifests = declarations.map(quote).join(" ");
  const parents = [...new Set(declarations.map((path) => posix.dirname(path)))]
    .map(quote)
    .join(" ");
  const setup = [
    "mkdir -m 0755 /tmp/environment-work",
    `mkdir -m 0700 ${outputDirectory} ${guestHome}`,
    `chown nobody ${guestHome}`,
    "chown root /tmp/environment-input /tmp/environment-input/tree.tar",
    "chmod 0500 /tmp/environment-input",
    "chmod 0400 /tmp/environment-input/tree.tar",
    "cd /tmp/environment-work",
    "tar -xf /tmp/environment-input/tree.tar",
    "chmod -R a-w .",
    ...(step.archive
      ? [
          `mkdir -p -- ${outputs}`,
          `chown nobody -- ${outputs}`,
          `chmod 0755 -- ${outputs}`,
        ]
      : []),
    ...(step.writesLock
      ? [
          "chmod 1777 .",
          "if [ -f bun.lock ]; then chown nobody bun.lock; chmod 0600 bun.lock; fi",
        ]
      : []),
    ...(declarations.length
      ? [
          `for file in ${manifests}; do [ ! -L "$file" ] && [ -f "$file" ] || exit 1; done`,
          ...(step.writesDeclarations
            ? [
                `chown nobody -- ${manifests}`,
                `chmod u+w -- ${manifests}`,
                `chmod 1777 -- ${parents}`,
              ]
            : []),
        ]
      : []),
  ].join("\n");
  await audited(
    "sandbox.exec",
    execArgs(name, setup, minute),
    minute * 2,
    "setup",
  );
  const command = step.argv.map(quote).join(" ");
  packagePhase(true);
  try {
    const commandOutput = await audited(
      "sandbox.exec",
      execArgs(name, asGuest(`exec ${command}`), 10 * minute),
      11 * minute,
      "package-command",
    );
    if (step.reportsOutdated) result.outdated = commandOutput;
  } finally {
    packagePhase(false);
  }
  if (step.archive) {
    await audited(
      "sandbox.exec",
      execArgs(
        name,
        capture(
          `${restoreOutputRoots(roots)}
tar -cf - -- ${outputs}`,
          "outputs.tar",
          environmentArchiveLimit,
        ),
        minute,
      ),
      minute * 2,
      "archive",
    );
    await audited(
      "sandbox.collect",
      ["copy", `${name}:${outputDirectory}/outputs.tar`, response],
      minute,
    );
    result.archive = validateEnvironmentArchive(
      await readOutput(response, environmentArchiveLimit),
      roots,
      environmentArchiveLimit,
      linkTargets,
    );
  }
  if (step.writesLock) {
    await audited(
      "sandbox.exec",
      execArgs(
        name,
        capture(
          `if [ -L bun.lock ]; then exit 1; fi
if [ -f bun.lock ]; then cat bun.lock; fi`,
          "bun.lock",
          lockLimit,
        ),
        minute,
      ),
      minute * 2,
      "lock",
    );
    await audited(
      "sandbox.collect",
      ["copy", `${name}:${outputDirectory}/bun.lock`, responseLock],
      minute,
    );
    result.lock = await readOutput(responseLock, lockLimit);
  }
  if (declarations.length) {
    const nameInGuest = "declarations.tar";
    const response = join(staging, nameInGuest);
    await audited(
      "sandbox.exec",
      execArgs(
        name,
        capture(`tar -cf - -- ${manifests}`, nameInGuest, lockLimit),
        minute,
      ),
      minute * 2,
      "declarations",
    );
    await audited(
      "sandbox.collect",
      ["copy", `${name}:${outputDirectory}/${nameInGuest}`, response],
      minute,
    );
    try {
      const expected = new Set(declarations);
      const files = new Map<string, Uint8Array>();
      for (const entry of readTar(
        await readOutput(response, lockLimit),
        lockLimit,
        true,
      )) {
        if (entry.type !== "file" || !expected.delete(entry.path))
          throw new DeclarationError();
        files.set(entry.path, entry.data);
      }
      if (expected.size) throw new DeclarationError();
      result.declarations = files;
    } catch {
      throw new DeclarationError();
    }
  }
  return result;
}

export async function runLayerGuest(
  name: string,
  layer: ProvisionerLayer,
  step: EnvironmentStep,
  staging: string,
  write: WriteAudit,
  run: Run,
  packagePhase: (active: boolean) => void,
  label?: LabelStep,
) {
  const audited = auditedGuest(write, run, label);
  const exec = (script: string, step: GuestStep, timeout = minute) =>
    audited(
      "sandbox.exec",
      execArgs(name, script, timeout),
      timeout + minute,
      step,
    );
  await exec(
    [
      "mkdir -m 0755 /tmp/environment-work",
      `mkdir -m 0700 ${outputDirectory} ${guestHome}`,
      `chown nobody ${guestHome}`,
      "chown root /tmp/environment-input",
      "chmod 0700 /tmp/environment-input",
      ...(layer.kind === "mise"
        ? [
            "mkdir -m 0755 /tmp/environment-release",
            `printf '%s  %s\\n' ${quote(MISE_RELEASE_SHA256)} /tmp/environment-input/mise.tar.gz | sha256sum -c -`,
            "tar -xOzf /tmp/environment-input/mise.tar.gz mise/bin/mise > /tmp/environment-release/mise",
            "chmod 0755 /tmp/environment-release/mise",
            `mkdir -m 0755 /tmp/environment-work/${toolsRoot}`,
            `chown nobody /tmp/environment-work/${toolsRoot}`,
          ]
        : []),
    ].join("\n"),
    "setup",
  );
  packagePhase(true);
  try {
    await exec(
      asGuest(`exec ${step.argv.map(quote).join(" ")}`),
      "package-command",
      10 * minute,
    );
  } finally {
    packagePhase(false);
  }
  await exec(
    capture(
      layer.kind === "mise"
        ? `tar -cf - -- ${toolsRoot}`
        : `cat ${artifactDownloadPath}`,
      "layer-output",
      toolsArchiveLimit,
    ),
    "layer-output",
  );
  const output = join(staging, "layer-output");
  await audited(
    "sandbox.collect",
    ["copy", `${name}:${outputDirectory}/layer-output`, output],
    minute,
  );
  const bytes = await readOutput(output, toolsArchiveLimit);
  if (layer.kind === "artifact")
    return { archive: prepareArtifactArchive(bytes, layer.artifact) };
  const archive = validateLayerArchive(bytes, toolsRoot);
  return { archive, tools: miseResults(archive, layer) };
}
