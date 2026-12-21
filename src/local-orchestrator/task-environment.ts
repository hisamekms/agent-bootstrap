import { diffPackages, parseBunLock } from "../environments/lock.ts";
import { emptyPackageDiff } from "../environments/events.ts";
import {
  foldTreePath,
  matchesTreePaths,
  parseLsTree,
  type TreeEntry,
} from "../workspace-tree.ts";
import {
  builtInCredentialScanner,
  type CredentialScanner,
} from "./credential-scan.ts";
import { ClaudeRunError } from "./claude-errors.ts";
import {
  boundedPathViolation,
  MAX_PATH_VIOLATIONS,
  type PathViolation,
  type PathViolationReason,
} from "./path-violations.ts";
import { DeclarationError } from "../environments/declarations.ts";
import {
  isBunProfile,
  type BunProfileName,
  type ProfileName,
} from "../sandbox-profiles.ts";
import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import {
  EnvironmentError,
  identifyEnvironment,
  environmentProfileName,
  type EnvironmentOperation,
} from "../environments/adapter.ts";
import {
  checkEnvironmentTree,
  validateEnvironmentArchive,
} from "../environments/archive.ts";
import {
  allowsEmptyLock,
  bunAdapter,
  hasBunLayout,
} from "../environments/bun.ts";
import {
  buildEnvironmentPlan,
  provisionEnvironment,
  type ProvisionerHost,
} from "../environments/provisioner.ts";
import { planEnvironment, sha256 } from "../environments/layers.ts";
import type { EnvironmentLayers } from "../environments/layer-config.ts";
import type {
  SandboxEnvironment,
  SandboxEnvironmentLayer,
} from "../sandbox-runtime.ts";
import {
  GitIntegrationError,
  LocalGitIntegration,
  type TreeChange,
} from "../git-integration.ts";
import type { ProfileLockEntry } from "../profile-lock.ts";
import type {
  EnsureTaskEnvironment,
  PinnedCandidate,
} from "../reviewed-integration.ts";
import { allowsPath, type DeclaredEnvironmentUpdate } from "./model.ts";
import type { OrchestratorStore } from "./store.ts";

const buildWaitMs = 5 * 60 * 1000;

export type ExecutorVmAdmission = (
  phase: "worker" | "provisioner",
  executionId: string,
) => Promise<{ release: () => void; assertCurrent: () => void }>;

/**
 * A dependency update would change files outside the Task's paths that the
 * host does not cover implicitly. `violations` are screened for display.
 */
export class EnvironmentScopeError extends EnvironmentError {
  readonly violations: PathViolation[];

  constructor(violations: PathViolation[]) {
    super("env-update-out-of-scope");
    this.violations = violations;
  }
}

async function screenedViolations(
  entries: readonly (readonly [string, PathViolationReason | undefined])[],
  scan: CredentialScanner,
) {
  const violations: PathViolation[] = [];
  for (const [path, reason] of entries.slice(0, MAX_PATH_VIOLATIONS)) {
    let display = path;
    try {
      await scan(path);
    } catch (error) {
      if (
        !(error instanceof ClaudeRunError) ||
        error.code !== "credential-leak"
      )
        throw error;
      display = "[withheld]";
    }
    violations.push(boundedPathViolation(display, false, reason));
  }
  await scan(JSON.stringify(violations));
  return violations;
}

export type TaskEnvironmentOptions = {
  readonly profile?: ProfileLockEntry | undefined;
  readonly profiles?: Readonly<
    Partial<Record<BunProfileName, ProfileLockEntry>>
  >;
  readonly autoBuild?: boolean;
  readonly allow: readonly string[];
  readonly layers?: EnvironmentLayers;
  readonly host: ProvisionerHost;
  readonly requireAudit: (executionId: string) => void;
};

export function taskEnvironmentProfile(
  options: TaskEnvironmentOptions | undefined,
  name: ProfileName | undefined,
): ProfileLockEntry | undefined {
  if (!options || !isBunProfile(name)) return undefined;
  const profile = options.profiles?.[name] ?? options.profile;
  return profile && environmentProfileName(profile.image) === name
    ? profile
    : undefined;
}

function environmentDigest(
  workspace: string | null,
  layers: readonly (readonly [string, string, string])[],
) {
  return layers.length
    ? sha256(JSON.stringify([workspace, layers]))
    : workspace;
}

export function deliveredEnvironmentDigest(
  environment: Pick<SandboxEnvironment, "archive" | "outputs" | "layers">,
) {
  return environmentDigest(
    environment.outputs.length ? sha256(environment.archive) : null,
    (environment.layers ?? []).map((layer) =>
      layer.kind === "mise"
        ? ["mise", layer.javaVersion, sha256(layer.archive)]
        : ["artifact", layer.dest, sha256(layer.archive)],
    ),
  );
}

async function hostCheckEnvironmentPlan(
  options: TaskEnvironmentOptions | undefined,
  repository: string,
  candidate: string,
  toolchainProfile: ProfileName | undefined,
) {
  if (!options || !isBunProfile(toolchainProfile)) return null;
  const tree = await LocalGitIntegration.committedTree(repository, candidate);
  const hasWorkspace = hasBunLayout(tree);
  if (
    !hasWorkspace &&
    !options.layers?.mise &&
    !options.layers?.artifacts?.length
  )
    return null;
  const profile = taskEnvironmentProfile(options, toolchainProfile);
  if (!profile) throw new EnvironmentError("env-missing");
  const plan = await planEnvironment(
    tree,
    profile.image.slice(-64),
    options.layers,
    toolchainProfile,
  );
  if (!hasWorkspace && !plan.layers.length) return null;
  return {
    plan,
    workspace: hasWorkspace ? plan.bun : undefined,
    store: options.host.store,
  };
}

export async function hostCheckEnvironmentNeedsBuild(
  ...args: Parameters<typeof hostCheckEnvironmentPlan>
) {
  const cached = await hostCheckEnvironmentPlan(...args);
  if (!cached) return false;
  const { plan, store, workspace } = cached;
  return (
    (!!workspace?.layout.outputs.length && !store.get(workspace.key)) ||
    plan.layers.some(({ identity }) => !store.get(identity.key))
  );
}

/** Read the candidate cache entries selected by Verification without provisioning them. */
export async function hostCheckArchiveDigest(
  ...args: Parameters<typeof hostCheckEnvironmentPlan>
): Promise<string | null> {
  const cached = await hostCheckEnvironmentPlan(...args);
  if (!cached) return null;
  const { plan, store, workspace } = cached;
  return environmentDigest(
    workspace?.layout.outputs.length
      ? store.archiveDigest(workspace.key)
      : null,
    plan.layers.map(({ layer, identity }) => {
      if (layer.kind === "artifact")
        return [
          "artifact",
          layer.artifact.dest,
          store.archiveDigest(identity.key),
        ];
      const java = store.get(identity.key)?.tools?.java;
      if (!java) throw new EnvironmentError("env-missing");
      return ["mise", java, store.archiveDigest(identity.key)];
    }),
  );
}

type EnvironmentPlan = Awaited<ReturnType<typeof planEnvironment>>;
type EnvironmentStore = ProvisionerHost["store"];

function readPlannedLayers(
  plan: EnvironmentPlan,
  store: EnvironmentStore,
  size: number,
) {
  const layers = plan.layers.map(
    ({ layer, identity }): SandboxEnvironmentLayer => {
      const manifest = store.get(identity.key);
      if (!manifest || (size += manifest.size) > 1024 * 1024 * 1024)
        throw new EnvironmentError();
      const archive = store.readArchive(identity.key);
      if (layer.kind === "artifact")
        return { kind: "artifact", archive, dest: layer.artifact.dest };
      const javaVersion = manifest.tools?.java;
      if (!javaVersion) throw new EnvironmentError("env-missing");
      return { kind: "mise", archive, javaVersion };
    },
  );
  return { layers, size };
}

export async function readHostCheckArchive(
  ...args: Parameters<typeof hostCheckEnvironmentPlan>
) {
  const cached = await hostCheckEnvironmentPlan(...args);
  if (!cached) return null;
  const { plan, store, workspace } = cached;
  const { outputs = [], linkTargets = [] } = workspace?.layout ?? {};
  const keys = [
    ...(outputs.length && workspace ? [workspace.key] : []),
    ...plan.layers.map(({ identity }) => identity.key),
  ];
  const holds: (() => void)[] = [];
  try {
    for (const key of keys) holds.push(store.hold(key));
    const archive =
      outputs.length && workspace
        ? store.readArchive(workspace.key)
        : new Uint8Array();
    const { layers } = readPlannedLayers(plan, store, archive.byteLength);
    return { archive, outputs, linkTargets, layers };
  } finally {
    for (const release of holds) release();
  }
}

async function withBuildSlot<T>(host: ProvisionerHost, run: () => Promise<T>) {
  const deadline = performance.now() + buildWaitMs;
  let unlock = host.store.tryLockBuild();
  while (!unlock) {
    const remaining = deadline - performance.now();
    if (remaining <= 0 || host.signal?.aborted) throw new EnvironmentError();
    await setTimeout(Math.min(100, remaining), undefined, {
      signal: host.signal,
    }).catch(() => {
      throw new EnvironmentError();
    });
    if (performance.now() >= deadline) throw new EnvironmentError();
    unlock = host.store.tryLockBuild();
  }
  try {
    return await run();
  } finally {
    unlock();
  }
}

export function taskEnvironment(
  options: TaskEnvironmentOptions,
  journal: Pick<OrchestratorStore, "recordTaskEnvironment">,
  repository: string,
  admitExecutorVm?: ExecutorVmAdmission,
) {
  const build = async <T>(
    host: ProvisionerHost,
    executionId: string,
    run: (assertCurrent: () => void) => Promise<T>,
  ) => {
    const lease = await admitExecutorVm?.("provisioner", executionId);
    try {
      return await withBuildSlot(host, () =>
        run(lease?.assertCurrent ?? (() => {})),
      );
    } finally {
      lease?.release();
    }
  };
  const ensure = async (
    {
      commit,
      profile,
      executionId,
      signal,
    }: Parameters<EnsureTaskEnvironment>[0],
    authorizeBuild?: () => Promise<void>,
  ) => {
    if (!executionId) throw new EnvironmentError();
    const host = signal
      ? {
          ...options.host,
          signal: options.host.signal
            ? AbortSignal.any([options.host.signal, signal])
            : signal,
        }
      : options.host;
    options.requireAudit(executionId);
    const invocationId = randomUUID();
    const started = performance.now();
    let key: string | undefined;
    let cacheHit = false;
    const holds: (() => void)[] = [];
    const release = () => {
      for (const drop of holds.splice(0)) drop();
    };
    let recordedStart = false;
    try {
      const entry = taskEnvironmentProfile(options, profile);
      if (!isBunProfile(profile) || !entry) throw new EnvironmentError();
      const tree = await LocalGitIntegration.committedTree(repository, commit);
      const plan = await planEnvironment(
        tree,
        entry.image.slice(-64),
        options.layers,
        profile,
      );
      key = plan.key;
      const { outputs, linkTargets, pathEntries } = plan.bun?.layout ?? {
        outputs: [],
        linkTargets: [],
        pathEntries: [],
      };
      const checkTree = () =>
        checkEnvironmentTree(
          outputs,
          tree.paths.map((path) => ({ path, directory: false })),
        );
      const identities = [
        ...(plan.bun ? [plan.bun] : []),
        ...plan.layers.map(({ identity }) => identity),
      ];
      const holdCached = () => {
        for (const { key } of identities) {
          if (!host.store.get(key)) {
            release();
            return false;
          }
          try {
            holds.push(host.store.hold(key));
          } catch (error) {
            release();
            if (host.store.get(key)) throw error;
            return false;
          }
        }
        return true;
      };
      cacheHit = holdCached();
      journal.recordTaskEnvironment(executionId, {
        kind: "environment.started",
        invocationId,
        key,
        cacheHit,
      });
      recordedStart = true;
      if (!cacheHit) {
        if (options.autoBuild !== true)
          throw new EnvironmentError("env-missing");
        checkTree();
        await build(host, executionId, async (assertCurrent) => {
          cacheHit = holdCached();
          if (!cacheHit) {
            assertCurrent();
            await authorizeBuild?.();
            signal?.throwIfAborted();
            assertCurrent();
            options.requireAudit(executionId);
            const result = await buildEnvironmentPlan(
              plan,
              { tree, profile: entry, allow: options.allow },
              plan.layers.length ? host : { ...host, invocationId },
              plan.layers.length
                ? (event) => journal.recordTaskEnvironment(executionId, event)
                : undefined,
            );
            cacheHit = result.cacheHit;
            if (!holdCached()) throw new EnvironmentError("env-missing");
          }
        });
      }
      const archive = plan.bun
        ? validateEnvironmentArchive(
            host.store.readArchive(plan.bun.key),
            outputs,
            undefined,
            linkTargets,
          )
        : new Uint8Array();
      const { layers, size } = readPlannedLayers(
        plan,
        host.store,
        archive.byteLength,
      );
      checkTree();
      options.requireAudit(executionId);
      journal.recordTaskEnvironment(executionId, {
        kind: "environment.finished",
        invocationId,
        key,
        cacheHit,
        durationMs: Math.round(performance.now() - started),
        size,
      });
      return {
        environment: {
          archive,
          outputs,
          linkTargets,
          pathEntries,
          ...(layers.length && { layers }),
        },
        release,
      };
    } catch (error) {
      release();
      const failure =
        error instanceof EnvironmentError ? error.code : "env-build-failed";
      if (!recordedStart)
        journal.recordTaskEnvironment(executionId, {
          kind: "environment.started",
          invocationId,
          ...(key ? { key } : {}),
          cacheHit,
        });
      journal.recordTaskEnvironment(executionId, {
        kind: "environment.finished",
        invocationId,
        ...(key ? { key } : {}),
        cacheHit,
        durationMs: Math.round(performance.now() - started),
        size: 0,
        failure,
        ...(error instanceof EnvironmentError &&
          error.guestOutput && { guestOutput: error.guestOutput }),
      });
      if (!key && !(error instanceof EnvironmentError))
        throw new EnvironmentError(failure);
      throw error;
    }
  };

  async function mutate(
    profileName: BunProfileName,
    commit: string,
    executionId: string,
    operation: Extract<EnvironmentOperation, "resolve" | "update">,
    update?: DeclaredEnvironmentUpdate,
    authorizeBuild?: () => Promise<void>,
  ) {
    if (options.autoBuild !== true)
      throw new EnvironmentError(
        operation === "update" ? "env-update-disabled" : "env-missing",
      );
    const { host } = options;
    const profile = taskEnvironmentProfile(options, profileName);
    options.requireAudit(executionId);
    if (!profile) throw new EnvironmentError();
    const tree = await LocalGitIntegration.committedTree(repository, commit);
    const { key } = await identifyEnvironment(
      tree,
      profile.image.slice(-64),
      bunAdapter,
      profileName,
    );
    const invocationId = randomUUID();
    const started = performance.now();
    journal.recordTaskEnvironment(executionId, {
      kind: "environment.started",
      invocationId,
      key,
      operation,
      cacheHit: false,
    });
    let failure: EnvironmentError | undefined;
    let fatal: { error: unknown } | undefined;
    let result: Awaited<ReturnType<typeof provisionEnvironment>> | undefined;
    try {
      result = await build(host, executionId, async (assertCurrent) => {
        assertCurrent();
        await authorizeBuild?.();
        assertCurrent();
        options.requireAudit(executionId);
        return provisionEnvironment(
          {
            tree,
            profile,
            operation,
            allow: options.allow,
            ...(update && {
              names: update.packages === "all" ? [] : update.packages,
              allowMajor: update.allowMajor,
            }),
          },
          { ...host, invocationId },
        );
      });
      options.requireAudit(executionId);
    } catch (error) {
      failure =
        error instanceof EnvironmentError ? error : new EnvironmentError();
      if (admitExecutorVm && !(error instanceof EnvironmentError))
        fatal = { error };
    }
    journal.recordTaskEnvironment(executionId, {
      kind: "environment.finished",
      invocationId,
      key,
      operation,
      cacheHit: false,
      durationMs: Math.round(performance.now() - started),
      size: result?.size ?? 0,
      ...(failure
        ? {
            failure: failure.code,
            ...(failure.guestOutput && { guestOutput: failure.guestOutput }),
          }
        : {
            ...(operation === "update" && { packageDiff: result!.packageDiff }),
          }),
    });
    if (fatal) throw fatal.error;
    if (failure) throw failure;
    return { ...result!, invocationId };
  }

  return Object.assign(ensure, { mutate });
}

async function treeEntries(git: LocalGitIntegration, commit: string) {
  return parseLsTree(await git.listTree(commit));
}

function sameEntry(a: TreeEntry | undefined, b: TreeEntry | undefined) {
  return a?.oid === b?.oid && a?.mode === b?.mode;
}

/** Detect path conflicts without running a merge driver or interpreting a lock as text. */
async function replayPlan(
  git: LocalGitIntegration,
  pin: Pick<PinnedCandidate, "base" | "candidate">,
  head: string,
) {
  const [old, next, current] = await Promise.all([
    treeEntries(git, pin.base),
    treeEntries(git, pin.candidate),
    treeEntries(git, head),
  ]);
  const changedUpstream = [
    ...new Set([...old.keys(), ...current.keys()]),
  ].filter((path) => !sameEntry(old.get(path), current.get(path)));
  const upstream = new Set(changedUpstream.map(foldTreePath));
  const parentPaths = (path: string) => {
    const parents: string[] = [];
    for (
      let end = path.indexOf("/");
      end !== -1;
      end = path.indexOf("/", end + 1)
    )
      parents.push(path.slice(0, end));
    return parents;
  };
  const changedDirectories = new Set([...upstream].flatMap(parentPaths));
  const paths = [...new Set([...old.keys(), ...next.keys()])].filter(
    (path) =>
      !sameEntry(old.get(path), next.get(path)) &&
      !sameEntry(next.get(path), current.get(path)),
  );
  const conflicts = paths.filter((path) => {
    const folded = foldTreePath(path);
    return (
      upstream.has(folded) ||
      changedDirectories.has(folded) ||
      parentPaths(folded).some((parent) => upstream.has(parent))
    );
  });
  const lock = bunAdapter.lockPath;
  return {
    paths,
    conflicts,
    next,
    derivedLockConflict:
      conflicts.length === 1 &&
      conflicts[0] === lock &&
      changedUpstream.includes(lock) &&
      !changedDirectories.has(foldTreePath(lock)),
  };
}

async function replayChanges(
  git: LocalGitIntegration,
  plan: Awaited<ReturnType<typeof replayPlan>>,
  excluded?: string,
) {
  const changes: TreeChange[] = [];
  let remaining = 256 * 1024 * 1024;
  for (const path of plan.paths) {
    if (path === excluded) continue;
    const entry = plan.next.get(path);
    if (!entry) changes.push({ path, deleted: true });
    else {
      const bytes = await git.treeBlob(entry.oid, Math.max(1, remaining));
      remaining -= bytes.byteLength;
      if (remaining < 0) throw new EnvironmentError();
      changes.push({ path, mode: entry.mode, bytes });
    }
  }
  return changes;
}

export async function hasDerivedLockConflict(
  git: LocalGitIntegration,
  pin: Pick<PinnedCandidate, "base" | "candidate">,
  head: string,
) {
  return (await replayPlan(git, pin, head)).derivedLockConflict;
}

export function taskEnvironmentPlan({
  options: envOptions,
  repository,
  git,
  task,
  store,
  verificationProfile,
  toolchainProfile,
  scan,
  protectedPaths = () => [],
  v2,
  admitExecutorVm,
}: {
  options: TaskEnvironmentOptions | undefined;
  repository: string;
  git: LocalGitIntegration;
  task: NonNullable<ReturnType<OrchestratorStore["claimTask"]>>;
  store: OrchestratorStore;
  verificationProfile: ProfileName | undefined;
  toolchainProfile?: ProfileName | undefined;
  scan: CredentialScanner | undefined;
  /** Live host-protected paths, read when an update changes key files. */
  protectedPaths?: () => readonly string[];
  v2?: true;
  admitExecutorVm?: ExecutorVmAdmission;
}) {
  const {
    paths,
    profile: executorProfile,
    environment: declaration,
  } = task.content;
  const bunVerification = isBunProfile(verificationProfile);
  const profile = verificationProfile ?? toolchainProfile;
  const candidateProfile = isBunProfile(profile) ? profile : executorProfile;
  const environment =
    envOptions &&
    taskEnvironment(envOptions, store, repository, admitExecutorVm);
  const autoBuild = envOptions?.autoBuild === true;
  const stale =
    autoBuild && environment && task.retries > 0
      ? store.taskLockConflict(task.id, task.retries)
      : undefined;
  const assertAllowed = (changed: readonly string[], allowLock = false) => {
    if (
      changed.some(
        (path) =>
          !allowsPath(paths, path) &&
          !(allowLock && path === bunAdapter.lockPath),
      )
    )
      throw new EnvironmentError("env-lock-mismatch");
  };
  const requireEnvironment = () => {
    if (!environment || !autoBuild)
      throw new EnvironmentError("env-update-disabled");
    return environment;
  };
  const writeEnvironment = async (
    base: string,
    startingTree: string,
    result: Awaited<ReturnType<NonNullable<typeof environment>["mutate"]>>,
    message: string,
    // An update passes the key files it covers instead of the lock grant.
    allowed: boolean | ReadonlySet<string> = false,
  ) => {
    const changed = result.changedPaths ?? [];
    if (!changed.length) return startingTree;
    if (typeof allowed === "boolean") assertAllowed(changed, allowed);
    else await updateScope(changed, allowed);
    const entries = await treeEntries(git, startingTree);
    const changes: TreeChange[] = changed.map((path) => {
      const bytes =
        path === bunAdapter.lockPath
          ? result.lock
          : result.declarations?.get(path);
      return bytes
        ? {
            path,
            bytes,
            mode: entries.get(path)?.mode === "100755" ? "100755" : "100644",
          }
        : { path, deleted: true };
    });
    await scan?.(
      ...changes.flatMap((change) =>
        "deleted" in change ? [change.path] : [change.path, change.bytes],
      ),
    );
    const details = `Agent-Bootstrap-Provisioner-Paths: ${JSON.stringify(changed)}
Agent-Bootstrap-Provisioner-Run: ${result.invocationId}
`;
    const separator = message.endsWith("\n") ? "" : "\n\n";
    return git.createCandidateTree(
      base,
      changes,
      message + separator + details,
      startingTree,
      "environment",
    );
  };
  const candidateMessage = async (commit: string) =>
    Buffer.from(await git.candidateMessage(commit)).toString("utf8");
  const readTree = (commit: string) =>
    LocalGitIntegration.committedTree(repository, commit);
  const profileDigest = taskEnvironmentProfile(
    envOptions,
    candidateProfile,
  )?.image.slice(-64);
  // An update declaration covers the adapter's key files (bun.lock and every
  // workspace manifest) for the host-side Provisioner only. The candidate
  // still passes the normal scope checks, where these files are
  // environment-key scope growth like any other Executor change.
  const updateKeyFiles = async (commit: string) =>
    new Set((await bunAdapter.layout(await readTree(commit))).keyFiles);
  const updated = (candidate: string, changedPaths: readonly string[]) => {
    const implicitPaths = changedPaths.filter(
      (path) => !allowsPath(paths, path),
    );
    return {
      candidate,
      changedPaths,
      ...(implicitPaths.length > 0 && { implicitPaths }),
    };
  };
  const updateScope = async (
    changed: readonly string[],
    keyFiles: ReadonlySet<string>,
  ) => {
    const implicitPaths = changed.filter((path) => !allowsPath(paths, path));
    const review = new Set(
      implicitPaths.length ? store.matchHumanReviewPaths(implicitPaths) : [],
    );
    const protectedList = implicitPaths.length ? protectedPaths() : [];
    const denied: (readonly [string, PathViolationReason | undefined])[] = [];
    for (const path of implicitPaths) {
      if (!keyFiles.has(path)) {
        denied.push([path, undefined]);
        continue;
      }
      if (v2) continue; // The Conductor classifies the resulting candidate.
      // Fail before the Executor when the scope-growth check would deny it,
      // in the same order as classifyScopeGrowth.
      const policy = store.scopeGrowthPolicy(task, path, undefined);
      const reason: PathViolationReason | undefined = policy.disabled
        ? "scope-growth-off"
        : review.has(path)
          ? "human-review"
          : matchesTreePaths(path, protectedList)
            ? "protected"
            : policy.humanRule
              ? "human-rule"
              : undefined;
      if (reason) denied.push([path, reason]);
    }
    if (denied.length)
      throw new EnvironmentScopeError(
        await screenedViolations(denied, scan ?? builtInCredentialScanner),
      );
  };
  return {
    ...(environment && {
      ensureEnvironment: (
        input: Parameters<EnsureTaskEnvironment>[0],
        authorizeBuild?: () => Promise<void>,
      ) =>
        isBunProfile(input.profile)
          ? environment(input, authorizeBuild)
          : Promise.resolve(undefined),
    }),
    ...(declaration && {
      async prepareEnvironmentUpdate(
        base: string,
        id: string,
        previous?: { candidate: string; changedPaths: readonly string[] },
      ) {
        const env = requireEnvironment();
        envOptions!.requireAudit(id);
        const keyFiles = await updateKeyFiles(base);
        if (previous) {
          await updateScope(previous.changedPaths, keyFiles);
          return updated(previous.candidate, previous.changedPaths);
        }
        if (!isBunProfile(candidateProfile)) throw new EnvironmentError();
        const result = await env.mutate(
          candidateProfile,
          base,
          id,
          "update",
          declaration.update,
        );
        const candidate = await writeEnvironment(
          base,
          base,
          result,
          "Environment prepared by Provisioner",
          keyFiles,
        );
        return updated(candidate, result.changedPaths ?? []);
      },
    }),
    ...(environment &&
      profileDigest &&
      isBunProfile(executorProfile) &&
      isBunProfile(candidateProfile) &&
      (autoBuild || !bunVerification) && {
        async resolveCandidate(
          pin: PinnedCandidate,
          executorBase: string,
          id: string,
          authorize: (paths?: readonly string[]) => Promise<void>,
        ) {
          const authorizeBuild = admitExecutorVm
            ? () => authorize()
            : undefined;
          const [candidate, source] = await Promise.all([
            readTree(pin.candidate),
            readTree(executorBase),
          ]);
          const [next, previous] = await Promise.all([
            identifyEnvironment(
              candidate,
              profileDigest,
              bunAdapter,
              candidateProfile,
            ),
            identifyEnvironment(
              source,
              profileDigest,
              bunAdapter,
              candidateProfile,
            ),
          ]);
          if (next.key === previous.key) {
            if (!bunVerification) {
              const [oldPlan, newPlan] = await Promise.all([
                planEnvironment(
                  source,
                  profileDigest,
                  envOptions.layers,
                  candidateProfile,
                ),
                planEnvironment(
                  candidate,
                  profileDigest,
                  envOptions.layers,
                  candidateProfile,
                ),
              ]);
              if (oldPlan.key !== newPlan.key && newPlan.layers.length) {
                const held = await environment(
                  {
                    role: "Verification",
                    profile: candidateProfile,
                    commit: pin.candidate,
                    executionId: id,
                  },
                  authorizeBuild,
                );
                held.release();
              }
            }
            return { candidate: pin.candidate };
          }
          if (
            next.lock ||
            (await allowsEmptyLock(candidate, next.layout.keyFiles.length))
          ) {
            try {
              const held = await environment(
                {
                  role: "Verification",
                  profile: candidateProfile,
                  commit: pin.candidate,
                  executionId: id,
                },
                authorizeBuild,
              );
              if (bunVerification) return { candidate: pin.candidate, held };
              held.release();
              return { candidate: pin.candidate };
            } catch (error) {
              if (
                !(error instanceof EnvironmentError) ||
                error.code !== "env-lock-mismatch"
              )
                throw error;
            }
          }
          if (!autoBuild) throw new EnvironmentError("env-missing");
          if (v2)
            await updateScope(
              [bunAdapter.lockPath],
              new Set([bunAdapter.lockPath]),
            );
          const allowLock =
            v2 ||
            store
              .taskScopeGrants(task.id, pin)
              .some(({ path }) => path === bunAdapter.lockPath);
          assertAllowed([bunAdapter.lockPath], allowLock);
          const authorizeResolution = () => authorize([bunAdapter.lockPath]);
          if (!admitExecutorVm) await authorizeResolution();
          try {
            const result = await environment.mutate(
              candidateProfile,
              pin.candidate,
              id,
              "resolve",
              undefined,
              admitExecutorVm ? authorizeResolution : undefined,
            );
            const resolved = await writeEnvironment(
              pin.base,
              pin.candidate,
              result,
              await candidateMessage(pin.candidate),
              allowLock,
            );
            if (
              resolved === pin.candidate ||
              !(
                await replayPlan(
                  git,
                  { base: pin.base, candidate: resolved },
                  pin.base,
                )
              ).paths.length
            )
              throw new EnvironmentError("env-lock-mismatch");
            if (!bunVerification) {
              const held = await environment(
                {
                  role: "Verification",
                  profile: candidateProfile,
                  commit: resolved,
                  executionId: id,
                },
                authorizeBuild,
              );
              held.release();
            }
            return { candidate: resolved };
          } catch (error) {
            if (
              error instanceof EnvironmentError &&
              !(error instanceof DeclarationError)
            )
              throw new EnvironmentError("env-lock-mismatch");
            throw error;
          }
        },
      }),
    ...(stale &&
      environment && {
        async rebaseEnvironment(base: string, id: string) {
          envOptions!.requireAudit(id);
          const plan = await replayPlan(git, stale, base);
          if (!plan.derivedLockConflict)
            throw new GitIntegrationError("stale-base");
          // This only builds a private workspace. The new candidate must earn
          // and journal its own scope grants on the new base.
          const allowLock = stale.grantedPaths.includes(bunAdapter.lockPath);
          // An update declaration covers bun.lock; writeEnvironment checks it.
          if (!declaration) assertAllowed([bunAdapter.lockPath], allowLock);
          const changes = await replayChanges(git, plan, bunAdapter.lockPath);
          const message = await candidateMessage(stale.candidate);
          const startingTree = changes.length
            ? await git.createCandidateTree(
                base,
                changes,
                message,
                base,
                "environment",
              )
            : base;
          const keyFiles = declaration
            ? await updateKeyFiles(startingTree)
            : undefined;
          if (!isBunProfile(candidateProfile)) throw new EnvironmentError();
          const result = await environment.mutate(
            candidateProfile,
            startingTree,
            id,
            declaration ? "update" : "resolve",
            declaration?.update,
          );
          const candidate = await writeEnvironment(
            base,
            startingTree,
            result,
            message,
            keyFiles ?? allowLock,
          );
          if (candidate === base) throw new GitIntegrationError("stale-base");
          // Also prepare the rebased environment when no Verification suite is configured.
          const held = await environment({
            role: "Executor",
            profile: candidateProfile,
            commit: candidate,
            executionId: id,
          });
          held.release();
          const changedPaths = result.changedPaths ?? [];
          return declaration
            ? updated(candidate, changedPaths)
            : { candidate, changedPaths };
        },
      }),
    ...(isBunProfile(executorProfile) && {
      async packageDiff(pin: PinnedCandidate, id: string, record: boolean) {
        const diff = await candidatePackageDiff(pin, readTree);
        if (
          record &&
          (diff.added.length ||
            diff.removed.length ||
            diff.changed.length ||
            store.taskPackageDiff(task.id))
        )
          store.recordTaskPackageDiff(id, diff);
        return diff;
      },
    }),
  };
}

async function candidatePackageDiff(
  pin: PinnedCandidate,
  tree: (
    commit: string,
  ) => ReturnType<typeof LocalGitIntegration.committedTree>,
) {
  try {
    const [before, after] = await Promise.all([
      tree(pin.base),
      tree(pin.candidate),
    ]);
    const [oldLock, newLock] = await Promise.all([
      before.read(bunAdapter.lockPath),
      after.read(bunAdapter.lockPath),
    ]);
    if (
      (!oldLock && !newLock) ||
      (oldLock && newLock && oldLock.equals(newLock))
    )
      return emptyPackageDiff;
    return diffPackages(
      oldLock ? parseBunLock(oldLock) : [],
      newLock ? parseBunLock(newLock) : [],
    );
  } catch (error) {
    // A Task without environment delivery may still change a lock the
    // display parser cannot summarize. Its normal review remains available.
    if (
      (error instanceof EnvironmentError &&
        error.code === "env-lock-mismatch") ||
      (error instanceof GitIntegrationError &&
        (error.code === "unsupported-entry" || error.code === "output-limit"))
    )
      return emptyPackageDiff;
    throw error;
  }
}
