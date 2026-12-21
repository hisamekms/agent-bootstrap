import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SqliteAudit, type AuditInput, type NetworkEvent } from "../audit.ts";
import { environmentDestination } from "../config/layers.ts";
import { EgressGateway, type EgressGatewayOptions } from "../egress-gateway.ts";
import { EgressPolicy } from "../egress-policy.ts";
import {
  createGuestOutputLog,
  type GuestOutputRecord,
  type GuestOutputSink,
} from "../guest-output.ts";
import { withBuildSandbox } from "../image-build-sandbox.ts";
import { MISE_RELEASE_SHA256 } from "../mise-tools.ts";
import { publishPrivateFile } from "../private-journal.ts";
import type { ProfileLockEntry } from "../profile-lock.ts";
import type { ProfileResourceOverrides } from "../sandbox-profiles.ts";
import type { HostGateway } from "../trusted-host.ts";
import {
  classifyTransientFailure,
  readTransientNetworkEvidence,
} from "../transient-failure.ts";
import {
  EnvironmentError,
  GATEWAY_STOPS,
  identifyEnvironment,
  environmentProfileName,
  type EnvironmentOperation,
  type EnvironmentTree,
} from "./adapter.ts";
import { allowsEmptyLock, bunAdapter, environmentPath } from "./bun.ts";
import { checkDeclaration } from "./declarations.ts";
import {
  emptyPackageDiff,
  type EnvironmentEvidence,
  type EnvironmentEvent,
} from "./events.ts";
import {
  readOutput,
  runLayerGuest,
  runProvisionerGuest,
  type GuestStep,
} from "./provisioner-guest.ts";
import { diffPackages, parseBunLock, summarizePackageDiff } from "./lock.ts";
import {
  MISE_STAGE_PATH,
  sha256,
  type ProvisionerLayer,
  type planEnvironment,
} from "./layers.ts";
import type { EnvironmentManifest, EnvironmentStore } from "./store.ts";

/** Package managers open many connections at once (Bun up to 16 here, see
 * bun.ts), so the Provisioner gets more headroom than a task VM. */
export const provisionerGatewayLimits = Object.freeze({
  attemptBurst: 128,
  attemptsPerSecond: 64,
  maxNetworkRows: 65_536,
});

export type ProvisionerCommand = (
  args: readonly string[],
  timeoutMs: number,
  environment?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<{ code: number | null; stdout: string; stderr?: string }>;

interface ProvisionerInput {
  readonly tree: EnvironmentTree & { pack(output: string): Promise<void> };
  readonly profile: ProfileLockEntry;
  readonly operation: EnvironmentOperation;
  readonly names?: readonly string[];
  readonly allowMajor?: boolean;
  readonly allow: readonly string[];
  readonly layer?: ProvisionerLayer;
}

export interface ProvisionerHost {
  readonly invocationId?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly msbHome: string;
  readonly store: EnvironmentStore;
  readonly profileResources?: ProfileResourceOverrides | undefined;
  readonly bootstrapRoot?: string;
  readonly run: ProvisionerCommand;
  readonly signal?: AbortSignal;
  readonly openGateway?: (
    options: EgressGatewayOptions,
  ) => Promise<HostGateway>;
  readonly openAudit?: (path: string) => SqliteAudit;
  /** Where and how to keep screened guest command output. Absent keeps none. */
  readonly guestOutput?: GuestOutputSink | undefined;
}

export function provisionerPolicy(
  allow: readonly string[],
  layer?: ProvisionerLayer,
) {
  return new EgressPolicy({
    allow: [
      ...(layer?.adapter ?? bunAdapter).defaultEgress,
      ...(layer?.kind === "artifact" ? [] : allow.map(environmentDestination)),
    ],
  });
}

function checkInput(input: ProvisionerInput) {
  if (
    Reflect.ownKeys(input).some(
      (key) =>
        ![
          "tree",
          "profile",
          "operation",
          "names",
          "allowMajor",
          "allow",
          "layer",
        ].includes(String(key)),
    ) ||
    Reflect.ownKeys(input.profile).some(
      (key) =>
        !["image", "recipeDigest", "memoryMiB", "cpus", "packages"].includes(
          String(key),
        ),
    )
  )
    throw new EnvironmentError();
  environmentProfileName(input.profile.image);
}

function networkEvidence(events: readonly NetworkEvent[]) {
  const allowed = new Map<string, string>();
  const reached = new Set<string>();
  let failed = false;
  for (const event of events) {
    if (
      event.phase === "decided" &&
      event.decision === "allow" &&
      event.hostname
    )
      allowed.set(
        event.connectionId,
        `${event.hostname}:${event.destinationPort}`,
      );
    else if (
      (event.phase === "decided" || event.phase === "dns") &&
      event.decision === "deny"
    )
      failed = true;
    else if (event.phase === "finished") {
      const destination = allowed.get(event.connectionId);
      if (destination && event.result === "connected") reached.add(destination);
      else if (event.result === "connect-failed") failed = true;
    }
  }
  return { reached: [...reached].sort(), failed };
}

class CommandFailure extends EnvironmentError {
  readonly canBeFetch: boolean;
  readonly exitCode: number | null;

  constructor(
    canBeFetch: boolean,
    fetchDiagnostic = false,
    lockMismatch = false,
    exitCode: number | null = null,
  ) {
    super(
      lockMismatch
        ? "env-lock-mismatch"
        : fetchDiagnostic
          ? "env-fetch-failed"
          : "env-build-failed",
    );
    this.canBeFetch = canBeFetch;
    this.exitCode = exitCode;
  }
}

async function prepareProvisioner(
  {
    tree,
    profile,
    operation,
    names,
    allowMajor,
    allow,
    layer,
  }: ProvisionerInput,
  { store, openAudit }: ProvisionerHost,
) {
  try {
    const policy = provisionerPolicy(allow, layer);
    const adapter = layer?.adapter ?? bunAdapter;
    const identity = await identifyEnvironment(
      tree,
      profile.image.slice(-64),
      adapter,
      environmentProfileName(profile.image),
    );
    const step = adapter.command(
      operation,
      identity.lock !== undefined,
      names,
      allowMajor,
    );
    if (!step) throw new EnvironmentError();
    store.prepare();
    const path = join(store.directory, "audit.sqlite");
    try {
      await (await open(path, "wx", 0o600)).close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = await lstat(path);
    if (
      !info.isFile() ||
      (process.getuid && info.uid !== process.getuid()) ||
      (info.mode & 0o777) !== 0o600
    )
      throw new EnvironmentError();
    const audit = (openAudit ?? ((filename) => new SqliteAudit(filename)))(
      path,
    );
    return { policy, identity, step, audit };
  } catch {
    throw new EnvironmentError();
  }
}

export async function provisionEnvironment(
  input: ProvisionerInput,
  host: ProvisionerHost,
) {
  checkInput(input);
  const { tree, profile, operation, layer } = input;
  const { env, store, signal } = host;
  if (signal?.aborted) throw new EnvironmentError();
  const { policy, identity, step, audit } = await prepareProvisioner(
    input,
    host,
  );
  const invocationId = host.invocationId ?? randomUUID();
  const { key, layout, lock, profileDigest, profile: profileName } = identity;
  const resources = host.profileResources?.[profileName];
  const started = performance.now();
  const write = (event: Omit<AuditInput, "invocationId" | "role">) =>
    audit.append({ ...event, invocationId, role: "Provisioner" });
  const record = async (
    kind: EnvironmentEvent["kind"],
    detail: EnvironmentEvidence,
  ) => {
    const event: EnvironmentEvent = { ...detail, kind, invocationId };
    write({ kind, detail });
    await publishPrivateFile(
      store.directory,
      `${invocationId}.${kind}.json`,
      JSON.stringify(event),
    );
  };

  let cache: EnvironmentManifest | undefined;
  let release: (() => void) | undefined;
  let staging: string | undefined;
  let archive: Uint8Array | undefined;
  let tools: Readonly<Record<string, string>> | undefined;
  let declarations: ReadonlyMap<string, Uint8Array> | undefined;
  const changedPaths: string[] = [];
  let afterLock: Uint8Array | undefined;
  let outdated: string | undefined;
  let failure: EnvironmentError | undefined;
  let gateway: HostGateway | undefined;
  let packages: readonly string[] = [];
  let previousPackages: readonly string[] = [];
  let manifest: EnvironmentManifest | undefined;
  const guestLog = createGuestOutputLog(host.guestOutput);
  let guestStep: GuestStep | undefined;
  const labelStep = (step: GuestStep | undefined) => {
    guestStep = step;
  };
  const initial = {
    key,
    operation,
    durationMs: 0,
    size: 0,
    cacheHit: false,
    destinationsReached: [],
    packageDiff: emptyPackageDiff,
    ...(step.warning && { warning: step.warning }),
  };
  try {
    cache = operation === "build" ? store.get(key) : undefined;
    if (cache)
      try {
        release = store.hold(key);
      } catch {
        // A concurrent prune is removing this entry: build it again.
        cache = undefined;
      }
    await record("environment.started", {
      ...initial,
      size: cache?.size ?? 0,
      cacheHit: !!cache,
    });
    try {
      signal?.throwIfAborted();
      const before = lock && !layer ? parseBunLock(lock) : [];
      packages = cache?.packages ?? before;
      previousPackages =
        operation === "build"
          ? ((
              cache ??
              store
                .list()
                .find(
                  (entry) =>
                    (entry.profile ?? "bun") === profileName &&
                    entry.adapter === (layer?.adapter.name ?? bunAdapter.name),
                )
            )?.packages ?? before)
          : before;
      manifest = cache;
      if (!cache) {
        if (
          !layer &&
          (!tree.paths.includes("package.json") ||
            layout.outputs.some(
              (output) =>
                !environmentPath(output) ||
                tree.paths.some(
                  (path) => path === output || path.startsWith(`${output}/`),
                ),
            ))
        )
          throw new EnvironmentError();
        const runDirectory = await mkdtemp(
          join(store.directory, ".provision-"),
        );
        staging = runDirectory;
        const source = join(runDirectory, "input");
        if (source.includes(":")) throw new EnvironmentError();
        await mkdir(source, { mode: 0o700 });
        if (!layer) await tree.pack(join(source, "tree.tar"));
        if (layer?.kind === "mise") {
          if (!host.bootstrapRoot) throw new EnvironmentError();
          const release = await readOutput(
            join(host.bootstrapRoot, MISE_STAGE_PATH),
            128 * 1024 * 1024,
          );
          if (sha256(release) !== MISE_RELEASE_SHA256)
            throw new EnvironmentError();
          await writeFile(join(source, "mise.tar.gz"), release, {
            mode: 0o600,
            flag: "wx",
          });
        }
        let packageCommand = false;
        await withBuildSandbox({
          profile: profileName,
          image: profile.image,
          digest: profileDigest,
          memoryMiB: resources?.memoryMiB ?? profile.memoryMiB,
          cpus: resources?.cpus ?? profile.cpus,
          env,
          home: host.msbHome,
          ...(signal && { signal }),
          provisioner: {
            audit,
            invocationId,
            policy,
            inputDirectory: source,
            limits: provisionerGatewayLimits,
          },
          async openGateway(options) {
            const opened = await (host.openGateway ?? EgressGateway.open)(
              options,
            );
            gateway = opened;
            return opened;
          },
          async run(args, timeoutMs, environment, signal) {
            const step = args[0] === "exec" ? guestStep : undefined;
            guestStep = undefined;
            let result;
            try {
              result = await host.run(args, timeoutMs, environment, signal);
            } catch (error) {
              if (step)
                guestLog.add(
                  step,
                  { code: null },
                  "The command did not finish: it timed out, was stopped or could not start.",
                );
              throw error;
            }
            // Keep the full text for the guest output log. It is screened
            // before the host writes it, and never shown from here.
            if (step) guestLog.add(step, result);
            if (result.code !== 0) {
              // Classify fixed diagnostics only. Guest output can contain private data.
              const diagnostic = packageCommand ? (result.stderr ?? "") : "";
              throw new CommandFailure(
                packageCommand,
                /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|FailedToDownload|ConnectionRefused|ConnectionClosed)\b|failed to (?:download|resolve)/i.test(
                  diagnostic,
                ) ||
                  /Artifact download failed|error: (?:GET|POST) .* - (?:401|403|404|429|5\d\d)\b/.test(
                    diagnostic,
                  ),
                /lockfile had changes|frozen lockfile|^Java archive checksum mismatch$/im.test(
                  diagnostic,
                ),
                result.code,
              );
            }
            return result.stdout;
          },
          async use(name, run) {
            const phase = (active: boolean) => {
              packageCommand = active;
            };
            if (layer) {
              ({ archive, tools } = await runLayerGuest(
                name,
                layer,
                step,
                runDirectory,
                write,
                run,
                phase,
                labelStep,
              ));
              return;
            }
            ({
              archive,
              lock: afterLock,
              outdated,
              declarations,
            } = await runProvisionerGuest(
              name,
              step,
              layout.outputs,
              layout.linkTargets,
              runDirectory,
              step.writesDeclarations || operation === "resolve"
                ? layout.keyFiles.filter((path) => path !== bunAdapter.lockPath)
                : [],
              write,
              run,
              phase,
              labelStep,
            ));
          },
        });
        const restoredDeclarations = new Map<string, Uint8Array>();
        for (const [path, bytes] of declarations ?? []) {
          const restored = checkDeclaration(
            await tree.read(path),
            bytes,
            operation === "update" ? input : undefined,
          );
          if (restored) {
            restoredDeclarations.set(path, restored);
            changedPaths.push(path);
          }
        }
        if (declarations) declarations = restoredDeclarations;
        if (step.writesLock) {
          if (afterLock?.length) packages = parseBunLock(afterLock);
          else if (await allowsEmptyLock(tree, layout.keyFiles.length)) {
            afterLock = undefined;
            packages = [];
          } else throw new EnvironmentError("env-lock-mismatch");
          if (
            operation !== "build" &&
            !Buffer.from(afterLock ?? Buffer.alloc(0)).equals(
              Buffer.from(lock ?? Buffer.alloc(0)),
            )
          )
            changedPaths.push(bunAdapter.lockPath);
        }
      }
      signal?.throwIfAborted();
      if (!audit.isV5Writable) throw new EnvironmentError();
      if (operation === "build" && archive)
        manifest = await store.publish(
          {
            key,
            adapter: layer?.adapter.name ?? bunAdapter.name,
            ...(layer && { archiveSha256: sha256(archive) }),
            ...(tools && { tools }),
            profileDigest,
            profile: profileName,
            createdAt: new Date().toISOString(),
            size: archive.byteLength,
            packages,
            hasLock: lock !== undefined,
          },
          archive,
        );
    } catch (error) {
      failure =
        error instanceof EnvironmentError ? error : new EnvironmentError();
    }
    const network = networkEvidence(
      audit.readExecution(invocationId).networkEvents,
    );
    if (
      failure instanceof CommandFailure &&
      failure.canBeFetch &&
      failure.code !== "env-lock-mismatch" &&
      failure.exitCode !== null &&
      !signal?.aborted
    ) {
      const transient = classifyTransientFailure(
        { outcome: "failed", timedOut: false, failureClass: "exit-nonzero" },
        readTransientNetworkEvidence(audit, invocationId, gateway?.quarantined),
        Date.now(),
        "egress",
      );
      if (transient.kind === "network-transient") {
        failure = new EnvironmentError("env-fetch-failed");
        failure.networkTransient = transient;
      }
    }
    if (
      failure instanceof CommandFailure &&
      failure.canBeFetch &&
      failure.code !== "env-lock-mismatch" &&
      network.failed
    )
      failure = new EnvironmentError("env-fetch-failed");
    // A gateway that stopped every flow explains the failure better than the
    // package manager's own message.
    const stopped = gateway?.quarantineReason;
    const gatewayStopped = GATEWAY_STOPS.find((reason) => reason === stopped);
    // Only budget stops are fetch problems; audit and listener stops are host
    // faults, so they keep their code and only add the reason.
    if (failure && gatewayStopped)
      failure = new EnvironmentError(
        gatewayStopped === "rate-limited" ||
          gatewayStopped === "network-row-limit"
          ? "env-fetch-failed"
          : failure.code,
        gatewayStopped,
      );
    let guestOutput: GuestOutputRecord | undefined;
    try {
      guestOutput = await guestLog.persist();
    } catch {
      // A log that cannot be written leaves the build result unchanged.
    }
    if (failure && guestOutput) failure.guestOutput = guestOutput;
    const size = manifest?.size ?? archive?.byteLength ?? 0;
    const detail = {
      ...initial,
      durationMs: Math.round(performance.now() - started),
      size,
      cacheHit: !!cache,
      destinationsReached: network.reached,
      packageDiff: failure
        ? emptyPackageDiff
        : summarizePackageDiff(
            diffPackages(previousPackages, manifest?.packages ?? packages),
          ),
      ...(!failure &&
        changedPaths.length > 0 && { changedPaths: changedPaths.sort() }),
      ...(failure && { failure: failure.code }),
      ...(failure?.gatewayStopped && {
        gatewayStopped: failure.gatewayStopped,
      }),
      ...(guestOutput && { guestOutput }),
    };
    await record("environment.finished", detail);
    if (failure) throw failure;
    return {
      ...detail,
      manifest,
      archive: manifest ? undefined : archive,
      lock: afterLock,
      declarations,
      outdated,
    };
  } catch (error) {
    throw error instanceof EnvironmentError ? error : new EnvironmentError();
  } finally {
    try {
      release?.();
      if (staging) await rm(staging, { recursive: true, force: true });
    } finally {
      audit.close();
    }
  }
}

type LayerBuildRecord = {
  invocationId: string;
  key: string;
  operation: "build";
  cacheHit: boolean;
} & (
  | { kind: "environment.started" }
  | {
      kind: "environment.finished";
      durationMs: number;
      size: number;
      failure?: EnvironmentError["code"];
      guestOutput?: GuestOutputRecord;
    }
);

export async function buildEnvironmentPlan(
  plan: Awaited<ReturnType<typeof planEnvironment>>,
  input: Pick<ProvisionerInput, "tree" | "profile" | "allow">,
  host: ProvisionerHost,
  recordLayer?: (event: LayerBuildRecord) => void,
) {
  if (
    plan.profile !== environmentProfileName(input.profile.image) ||
    plan.profileDigest !== input.profile.image.slice(-64)
  )
    throw new EnvironmentError();
  let cacheHit = true;
  let size = 0;
  let warning: Awaited<ReturnType<typeof provisionEnvironment>>["warning"];
  const build = async (key: string, layer?: ProvisionerLayer) => {
    const invocationId = recordLayer ? randomUUID() : host.invocationId;
    const evidence = recordLayer
      ? {
          invocationId: invocationId!,
          key,
          operation: "build" as const,
          cacheHit: !!host.store.get(key),
        }
      : undefined;
    const started = performance.now();
    if (evidence) recordLayer!({ ...evidence, kind: "environment.started" });
    let result;
    try {
      result = await provisionEnvironment(
        {
          ...input,
          operation: "build",
          ...(layer && { layer }),
        },
        invocationId ? { ...host, invocationId } : host,
      );
      if (result.key !== key || !result.manifest) throw new EnvironmentError();
    } catch (error) {
      if (evidence)
        recordLayer!({
          ...evidence,
          kind: "environment.finished",
          durationMs: Math.round(performance.now() - started),
          size: 0,
          failure:
            error instanceof EnvironmentError ? error.code : "env-build-failed",
          ...(error instanceof EnvironmentError &&
            error.guestOutput && { guestOutput: error.guestOutput }),
        });
      throw error;
    }
    if (evidence)
      recordLayer!({
        ...evidence,
        kind: "environment.finished",
        durationMs: result.durationMs,
        cacheHit: result.cacheHit,
        size: result.size,
      });
    cacheHit &&= result.cacheHit;
    size += result.size;
    warning ??= result.warning;
  };
  if (plan.bun) await build(plan.bun.key);
  for (const { layer, identity } of plan.layers)
    await build(identity.key, layer);
  return { key: plan.key, cacheHit, size, ...(warning && { warning }) };
}
