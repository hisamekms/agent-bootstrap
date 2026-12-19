import { WorkplaceAdmissionClosed } from "../local-orchestrator/workplace-update-control.ts";
import { withVmJob } from "../local-orchestrator/vm-job.ts";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  loadConfig,
  targetVerificationProfile,
  projectConfigDirectory,
  projectStateDirectory,
} from "../config/layers.ts";
import {
  DEFAULT_GUEST_OUTPUT_MODE,
  guestOutputPath,
  readGuestOutputTail,
  type GuestOutputSink,
} from "../guest-output.ts";
import {
  CredentialScanIncomplete,
  builtInCredentialScanner,
  configuredCredentialScanner,
  type CredentialScanner,
} from "../local-orchestrator/credential-scan.ts";
import { escapeTerminalControls } from "../local-orchestrator/display-text.ts";
import { type Project } from "../config/projects.ts";
import { resolveMsbHome } from "../config/msb-home.ts";
import {
  EnvironmentError,
  environmentProfileName,
} from "../environments/adapter.ts";
import { planEnvironment } from "../environments/layers.ts";
import type { EnvironmentManifest } from "../environments/store.ts";
import {
  buildEnvironmentPlan,
  type ProvisionerHost,
} from "../environments/provisioner.ts";
import { EnvironmentStore } from "../environments/store.ts";
import { LocalGitIntegration } from "../git-integration.ts";
import { resolveTarget } from "../local-orchestrator/target.ts";
import { MISE_MSB, offlineMiseEnv } from "../mise-tools.ts";
import { publishPrivateFile } from "../private-journal.ts";
import {
  targetToolchainProfile,
  type ProfileName,
} from "../sandbox-profiles.ts";
import type { ProfileLock, ProfileLockEntry } from "../profile-lock.ts";
import type { BootstrapIo } from "./cli.ts";
import { readLock, type Check, type Host } from "./prerequisites.ts";

type Target = {
  project: Project;
  env: NodeJS.ProcessEnv;
  configDirectory?: string;
};

export interface EnvironmentStatus {
  readonly key: string;
  readonly state: "current" | "stale" | "missing";
  readonly hasLock: boolean;
  readonly size: number;
  readonly layers?: readonly (Pick<
    EnvironmentStatus,
    "key" | "state" | "hasLock" | "size"
  > &
    Pick<EnvironmentManifest, "adapter" | "archiveSha256" | "tools">)[];
  readonly skippedMiseTools?: readonly string[];
}

export const environmentResponsibilityNotice =
  "You are responsible for the packages and tools declared by the target, including install scripts. Agent-bootstrap isolates the build from host credentials, other targets, host paths and the audit record.";

const responsibilityRecord = "responsibility-shown";
export class EnvironmentBuildBusyError extends Error {
  readonly code = "environment-build-running";

  constructor() {
    super("Another environment build is running for this target.");
  }
}

type BuildTarget = Target & { configDirectory: string; bootstrapRoot?: string };
type BuildHost = Pick<Host, "env" | "actorHarnesses" | "command"> &
  Pick<ProvisionerHost, "openGateway">;

function integer(value: string | undefined) {
  if (!value || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new Error("usage");
  return Number(value);
}

export function parseEnvironmentArgs(args: readonly string[]) {
  const [command] = args;
  if (command !== "build" && command !== "status" && command !== "prune")
    throw new Error("usage");
  let target: string | undefined;
  let keep: number | undefined;
  let maxAgeMs: number | undefined;
  let allowNetwork = false;
  const seen = new Set<string>();
  for (let index = 1; index < args.length; index++) {
    const flag = args[index]!;
    if (seen.has(flag)) throw new Error("usage");
    seen.add(flag);
    switch (flag) {
      case "--target":
        target = args[++index];
        if (!target || target.startsWith("-") || target.includes("\0"))
          throw new Error("usage");
        break;
      case "--allow-network":
        if (command !== "build") throw new Error("usage");
        allowNetwork = true;
        break;
      case "--keep":
        if (command !== "prune") throw new Error("usage");
        keep = integer(args[++index]);
        break;
      case "--max-age-days":
        if (command !== "prune") throw new Error("usage");
        maxAgeMs = integer(args[++index]) * 86_400_000;
        if (!Number.isSafeInteger(maxAgeMs)) throw new Error("usage");
        break;
      default:
        throw new Error("usage");
    }
  }
  if (!target) throw new Error("usage");
  return {
    command,
    target,
    allowNetwork,
    prune: {
      ...(keep !== undefined && { keep }),
      ...(maxAgeMs !== undefined && { maxAgeMs }),
    },
  };
}

async function committedTree(target: Target) {
  return LocalGitIntegration.committedTree(target.project.identity);
}

export async function environmentStatus(
  target: Target,
  profile: ProfileLockEntry,
  store = new EnvironmentStore(target.project.id, target.env),
): Promise<EnvironmentStatus> {
  return (await inspectEnvironment(target, profile, store)).status;
}

function targetConfig(target: Target) {
  const directory =
    target.configDirectory ??
    projectConfigDirectory(target.project.name, target.env);
  return loadConfig(target.env, directory).config;
}

export function projectEnvironmentProfile(
  lock: ProfileLock | undefined,
  verification: ProfileName | undefined,
) {
  return lock?.profiles[targetToolchainProfile(verification)];
}

export async function inspectEnvironment(
  target: Target,
  profile: ProfileLockEntry,
  store: EnvironmentStore,
  config = targetConfig(target).environment,
) {
  const tree = await committedTree(target);
  const plan = await planEnvironment(
    tree,
    profile.image.slice(-64),
    config,
    environmentProfileName(profile.image),
  );
  return { tree, plan, status: statusForPlan(plan, store) };
}

function statusForPlan(
  plan: Awaited<ReturnType<typeof planEnvironment>>,
  store: EnvironmentStore,
): EnvironmentStatus {
  const recentEntries = store.list();
  const describe = (adapter: string, key: string, hasLock: boolean) => {
    const current = store.get(key);
    const recent =
      current ??
      recentEntries.find(
        (entry) =>
          entry.adapter === adapter &&
          (entry.profile ?? "bun") === plan.profile,
      );
    const state = current ? "current" : recent ? "stale" : "missing";
    return {
      adapter,
      key,
      hasLock,
      state,
      size: recent?.size ?? 0,
      ...(current?.archiveSha256 && { archiveSha256: current.archiveSha256 }),
      ...(current?.tools && { tools: current.tools }),
    } as const;
  };
  const layers = [
    ...(plan.bun
      ? [describe("bun", plan.bun.key, plan.bun.lock !== undefined)]
      : []),
    ...plan.layers.map(({ layer, identity }) =>
      describe(
        layer.adapter.name,
        identity.key,
        layer.kind === "artifact" || identity.lock !== undefined,
      ),
    ),
  ];
  return {
    key: plan.key,
    hasLock: layers.every(({ hasLock }) => hasLock),
    state: layers.every(({ state }) => state === "current")
      ? "current"
      : layers.every(({ state }) => state === "missing")
        ? "missing"
        : "stale",
    size: layers.reduce((size, layer) => size + layer.size, 0),
    ...(plan.layers.length > 0 && { layers }),
    ...(plan.skipped.length > 0 && { skippedMiseTools: plan.skipped }),
  };
}

function showStatus({
  key,
  state,
  hasLock,
  size,
  layers,
  skippedMiseTools,
}: EnvironmentStatus) {
  return [
    `${state}  ${key}  lock ${hasLock ? "present" : "missing"}  ${size} bytes`,
    ...(layers?.map((layer) =>
      [
        layer.adapter,
        layer.state,
        layer.key,
        `lock ${layer.hasLock ? "present" : "missing"}`,
        ...(layer.tools
          ? Object.entries(layer.tools).map(
              ([name, version]) => `${name}@${version}`,
            )
          : []),
        ...(layer.archiveSha256 ? [`sha256:${layer.archiveSha256}`] : []),
      ].join("  "),
    ) ?? []),
    ...(skippedMiseTools
      ? [`Skipped mise tools: ${skippedMiseTools.join(", ")}`]
      : []),
  ].join("\n");
}

export async function environmentDoctor(
  target: Target,
  profile: ProfileLockEntry | ProfileLock,
  id = "environment",
): Promise<Check> {
  try {
    const config = targetConfig(target);
    const entry =
      "image" in profile
        ? profile
        : projectEnvironmentProfile(profile, targetVerificationProfile(config));
    if (!entry)
      return {
        id,
        status: "missing",
        detail: "The environment profile is absent from the image lock.",
        fix: [],
        needsNetwork: false,
        needsHuman: false,
      };
    const tree = await committedTree(target);
    const plan = await planEnvironment(
      tree,
      entry.image.slice(-64),
      config.environment,
      environmentProfileName(entry.image),
    );
    if (!tree.paths.includes("package.json") && !plan.layers.length)
      return {
        id,
        status: "skipped",
        detail:
          "No package.json or enabled tools or artifacts in the committed environment." +
          (plan.skipped.length
            ? ` Skipped mise tools: ${plan.skipped.join(", ")}`
            : ""),
        fix: [],
        needsNetwork: false,
        needsHuman: false,
      };
    const environment = statusForPlan(
      plan,
      new EnvironmentStore(target.project.id, target.env),
    );
    return {
      id,
      status: environment.state === "current" ? "ok" : "missing",
      detail: showStatus(environment),
      fix: [],
      needsNetwork: false,
      needsHuman: false,
      environment,
    };
  } catch {
    return {
      id,
      status: "wrong",
      detail: "Could not inspect the committed environment.",
      fix: [],
      needsNetwork: false,
      needsHuman: false,
    };
  }
}

export function environmentBuildConfig(target: BuildTarget, host: BuildHost) {
  return loadConfig(host.env, target.configDirectory, host.actorHarnesses)
    .config;
}

export async function environmentResponsibilityShown(store: EnvironmentStore) {
  let record;
  try {
    record = await lstat(join(store.directory, responsibilityRecord));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (
    !record.isFile() ||
    (record.mode & 0o777) !== 0o600 ||
    (process.getuid && record.uid !== process.getuid()) ||
    record.size !== 2
  )
    throw new EnvironmentError();
  return true;
}

/** Screened guest output for a host-started build, in the project state. */
export function environmentGuestOutput(
  target: Target,
  env: NodeJS.ProcessEnv,
  config: Pick<ReturnType<typeof loadConfig>["config"], "diagnostics">,
): GuestOutputSink {
  const stateDirectory = projectStateDirectory(target.project.name, env);
  let scan: CredentialScanner;
  try {
    scan =
      configuredCredentialScanner(
        stateDirectory,
        () => {},
        env,
        undefined,
        target.configDirectory ??
          projectConfigDirectory(target.project.name, env),
      ) ?? builtInCredentialScanner;
  } catch {
    // Without the configured patterns, keep nothing rather than less screening.
    scan = async () => {
      throw new CredentialScanIncomplete();
    };
  }
  return {
    stateDirectory,
    mode: config.diagnostics?.guestOutput ?? DEFAULT_GUEST_OUTPUT_MODE,
    scan,
  };
}

/** The stored guest output of a failed build, for the terminal. */
export async function guestOutputSummary(
  target: Target,
  env: NodeJS.ProcessEnv,
  error: unknown,
  lines = 20,
) {
  if (!(error instanceof EnvironmentError) || !error.guestOutput) return;
  const stateDirectory = projectStateDirectory(target.project.name, env);
  const read = await readGuestOutputTail(stateDirectory, error.guestOutput.id, {
    lines,
    bytes: 8 * 1024,
  });
  const path = guestOutputPath(stateDirectory, error.guestOutput.id);
  return [
    `Guest command output (screened for credentials): ${path}`,
    ...(read
      ? read.tail
          .split("\n")
          .map(
            (line) =>
              `  ${escapeTerminalControls(line.replaceAll("\t", "    "))}`,
          )
      : []),
  ].join("\n");
}

export async function buildEnvironment(
  target: BuildTarget,
  profile: ProfileLockEntry,
  host: BuildHost,
  options: {
    store: EnvironmentStore;
    tree?: Awaited<ReturnType<typeof committedTree>>;
    config?: ReturnType<typeof environmentBuildConfig>;
    showResponsibility?: (notice: string) => void;
    signal?: AbortSignal;
    canStart?: () => boolean;
  },
) {
  const { store, signal } = options;
  signal?.throwIfAborted();
  const config = options.config ?? environmentBuildConfig(target, host);
  const home = await resolveMsbHome(host.env, config);
  signal?.throwIfAborted();
  if (!("path" in home)) throw new EnvironmentError();
  store.prepare();
  try {
    await publishPrivateFile(store.directory, responsibilityRecord, "1\n");
    options.showResponsibility?.(environmentResponsibilityNotice);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "EEXIST" ||
      !(await environmentResponsibilityShown(store))
    )
      throw error;
  }
  const tree = options.tree ?? (await committedTree(target));
  const profileName = environmentProfileName(profile.image);
  const overrides = config.profileResources?.[profileName];
  const weight = {
    memoryMiB: overrides?.memoryMiB ?? profile.memoryMiB,
    cpus: overrides?.cpus ?? profile.cpus,
  };
  const plan = await planEnvironment(
    tree,
    profile.image.slice(-64),
    config.environment,
    profileName,
  );
  if (options.canStart?.() === false) throw new WorkplaceAdmissionClosed();
  const result = await withVmJob(
    host.env,
    () =>
      buildEnvironmentPlan(
        plan,
        {
          tree,
          profile,
          allow: config.environment?.allow ?? [],
        },
        {
          env: host.env,
          msbHome: home.path,
          store,
          profileResources: config.profileResources,
          guestOutput: environmentGuestOutput(target, host.env, config),
          ...(target.bootstrapRoot && { bootstrapRoot: target.bootstrapRoot }),
          ...(signal && { signal }),
          ...(host.openGateway && { openGateway: host.openGateway }),
          run(args, timeout, extra, signal) {
            return host.command(
              "mise",
              [...MISE_MSB, ...args],
              {
                ...offlineMiseEnv(host.env),
                MSB_HOME: home.path,
                ...extra,
              },
              timeout,
              signal,
            );
          },
        },
      ),
    { exclusive: true, weight },
  );
  const { key, cacheHit, size, warning } = result;
  return {
    key,
    cacheHit,
    size,
    ...(warning && { warning }),
    ...(plan.skipped.length > 0 && { skippedMiseTools: plan.skipped }),
  };
}

export async function runEnvironmentCommand(
  options: ReturnType<typeof parseEnvironmentArgs>,
  root: string,
  host: Host,
  io: BootstrapIo,
  print: (value: unknown) => void,
  json: boolean,
) {
  const target = await resolveTarget(options.target, root, host.env);
  const store = new EnvironmentStore(target.project.id, host.env);
  if (options.command === "prune") {
    const removed = store.prune(options.prune);
    if (json) print({ removed });
    else io.stdout.write(`Removed ${removed.length} environment entries.\n`);
    return;
  }
  const profile = projectEnvironmentProfile(
    await readLock(root),
    targetVerificationProfile(targetConfig(target)),
  );
  if (!profile) throw new EnvironmentError();
  if (options.command === "status") {
    const status = await environmentStatus(target, profile, store);
    if (json) print(status);
    else io.stdout.write(`${showStatus(status)}\n`);
    return;
  }
  if (!options.allowNetwork) throw new EnvironmentError();
  const release = store.tryLockBuild();
  if (!release) throw new EnvironmentBuildBusyError();
  const result = await buildEnvironment(target, profile, host, {
    store,
    showResponsibility: (notice) => io.stderr.write(`${notice}\n`),
  })
    .catch(async (error: unknown) => {
      const summary = await guestOutputSummary(target, host.env, error).catch(
        () => undefined,
      );
      if (summary) io.stderr.write(`${summary}\n`);
      throw error;
    })
    .finally(release);
  const { key, cacheHit, size, warning } = result;
  if (json) print(result);
  else {
    io.stdout.write(
      `${key}  ${size} bytes  ${cacheHit ? "cached" : "built"}\n`,
    );
    if (result.skippedMiseTools)
      io.stderr.write(
        `Skipped mise tools: ${result.skippedMiseTools.join(", ")}\n`,
      );
    if (warning)
      io.stderr.write(
        `${warning}  No committed bun.lock. Bun resolved dependencies inside the Provisioner.\n`,
      );
  }
}
