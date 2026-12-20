import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { SqliteAudit, AuditStoreError } from "../audit.ts";
import {
  configRoot,
  hasConciergeSecret,
  layerFile,
  mergeConfig,
  parseConfig,
  privatePath,
  readApproved,
  readPrivateConfig,
  userStateDirectory,
  validateProjectMountClaims,
  writePrivateConfig,
  type Config,
  type MountDeclaration,
  type VolumeDefinition,
} from "../config/layers.ts";
import { invalid } from "../config/messages.ts";
import { readProject } from "../config/projects.ts";
import type { resolveTarget } from "../local-orchestrator/target.ts";
import { isConciergeVolumeName } from "../sandbox-runtime.ts";
import { auditConciergeVolume, HostAuditError } from "../trusted-host.ts";
import type { Host } from "./prerequisites.ts";

type Target = Awaited<ReturnType<typeof resolveTarget>>;
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (path: string) => { exec(sql: string): void; close(): void };
};

const setupNext = "Run agent-bootstrap setup --target <path> again.";
const mountName = "concierge-history";
const readOnly = { readonly: true };

export interface ConciergeVolumePlan {
  name: string;
  image: string;
  keychainService: string;
  mount: string;
  directory: string;
  writeDefinition: boolean;
  writeMount: boolean;
  createImage: boolean;
}

export function hasVolumeChanges(plan: ConciergeVolumePlan | undefined) {
  return !!(plan?.writeDefinition || plan?.writeMount || plan?.createImage);
}

function readEditableLayer(layer: "user" | "local", target: Target) {
  const { env, configDirectory } = target;
  const fix = layerFile(layer, env, configDirectory);
  const root = configRoot(env);
  const read = () =>
    readPrivateConfig(fix.path, root, "$", fix, undefined, {
      cleanupTemporaryFiles: false,
    });
  const original = read();
  const raw = original ?? { version: 1 };
  return {
    config: parseConfig(structuredClone(raw), layer, fix),
    write(changes: Partial<Config>) {
      if (JSON.stringify(read()) !== JSON.stringify(original))
        invalid(
          "volumes",
          "The configuration changed during setup.",
          setupNext,
        );
      writePrivateConfig(
        fix.path,
        root,
        { ...(raw as Config), ...changes },
        original === undefined,
      );
    },
  };
}

export function planConciergeVolume(
  target: Target,
  harnesses?: Host["actorHarnesses"],
) {
  const { env, project, configDirectory } = target;
  const user = readEditableLayer("user", target);
  const local = readEditableLayer("local", target);
  const approved = readApproved(configDirectory, env, readOnly);
  function effectiveConfig(userConfig: Config, localConfig: Config) {
    const { config } = mergeConfig(
      userConfig,
      approved?.config,
      localConfig,
      env,
      configDirectory,
      harnesses,
    );
    validateProjectMountClaims(config, env, configDirectory, readOnly);
    return config;
  }
  // Named secret grants are additive across layers. Check before planning a
  // mount, and let the normal merge reject conflicting or invalid grants.
  const hasGrant = [user.config, approved?.config, local.config].some(
    (layer) => layer !== undefined && hasConciergeSecret(layer),
  );
  if (!hasGrant)
    return {
      config: effectiveConfig(user.config, local.config),
      plan: undefined,
    };

  const nameDigest = createHash("sha256")
    .update(project.name)
    .digest("hex")
    .slice(0, 12);
  const autoName = `lo-concierge-${project.id}-${nameDigest}`;
  const state = userStateDirectory(env);
  const defaultDefinition: VolumeDefinition = {
    image: join(state, "volumes", `${autoName}.sparseimage`),
    keychainService: `agent-bootstrap.${autoName}`,
    attach: "while-running",
  };
  const candidates = Object.entries(local.config.mounts ?? {}).filter(
    ([, mount]) => mount.actors.includes("Concierge"),
  );
  const [existingName, existingMount] = candidates[0] ?? [];
  const mountFix = layerFile("local", env, configDirectory);
  if (
    Object.values(user.config.mounts ?? {}).some((mount) =>
      mount.actors.includes("Concierge"),
    ) ||
    candidates.length > 1 ||
    (existingMount &&
      (existingMount.mode !== "rw" ||
        existingMount.actors.length !== 1 ||
        existingMount.env !== undefined))
  )
    invalid(
      "mounts",
      "Concierge already has a mount that cannot be used for secret-file history.",
      {
        ...mountFix,
        next: `Review the existing mount and its data with agent-bootstrap config edit --project ${project.name}. Use a dedicated read-write mount with Concierge as its only actor and omit env. ${setupNext}`,
      },
    );
  if (!existingMount && Object.hasOwn(local.config.mounts ?? {}, mountName))
    invalid(
      `mounts.${mountName}`,
      "The name for the Concierge mount is already in use.",
      mountFix,
    );

  const name = existingMount?.volume ?? autoName;
  const mount: MountDeclaration = existingMount ?? {
    volume: name,
    dir: "history",
    path: "/mnt/concierge-history",
    actors: ["Concierge"],
    mode: "rw",
  };
  const definitions = user.config.volumes ?? {};
  const configured = Object.hasOwn(definitions, name)
    ? definitions[name]
    : undefined;
  const userFix = layerFile("user", env);
  if (
    (!configured && name !== autoName) ||
    (!existingMount &&
      configured &&
      (configured.image !== defaultDefinition.image ||
        configured.keychainService !== defaultDefinition.keychainService))
  )
    invalid(
      `volumes.${name}`,
      "The existing configuration does not identify an image dedicated to this target.",
      {
        ...userFix,
        next: `Review the volume definition in agent-bootstrap config edit and its mount in agent-bootstrap config edit --project ${project.name}. ${setupNext}`,
      },
    );
  const definition = configured ?? defaultDefinition;
  const volumeEntries = { ...definitions, [name]: definition };
  const mountEntries = {
    ...local.config.mounts,
    [existingName ?? mountName]: mount,
  };
  const prospectiveUser = configured
    ? user.config
    : { ...user.config, volumes: volumeEntries };
  const prospectiveLocal = existingMount
    ? local.config
    : { ...local.config, mounts: mountEntries };
  // Validate the actual candidate, including the secret grant and all other
  // registered projects, before touching either file or requesting Keychain.
  if (!configured)
    parseConfig(
      { version: 1, volumes: { [name]: definition } },
      "user",
      userFix,
    );
  if (!existingMount)
    parseConfig(
      { version: 1, mounts: { [mountName]: mount } },
      "local",
      mountFix,
    );
  const config = effectiveConfig(prospectiveUser, prospectiveLocal);

  const image = lstatSync(definition.image, { throwIfNoEntry: false });
  if (
    image &&
    (!configured ||
      !image.isFile() ||
      image.nlink !== 1 ||
      image.uid !== process.getuid?.() ||
      realpathSync(definition.image) !== definition.image)
  )
    invalid(
      `volumes.${name}.image`,
      "The existing image cannot be adopted safely.",
      {
        ...userFix,
        next: `Review the image and confirm its ownership, path and Keychain item before reusing it. ${setupNext}`,
      },
    );

  const plan: ConciergeVolumePlan = {
    name,
    image: definition.image,
    keychainService: definition.keychainService,
    mount: existingName ?? mountName,
    directory: mount.dir,
    writeDefinition: !configured,
    writeMount: !existingMount,
    createImage: !image,
  };
  return {
    plan,
    config,
    definition,
    writeDefinition: () => user.write({ volumes: volumeEntries }),
    writeMount: () => local.write({ mounts: mountEntries }),
  };
}

function privateDatabase(path: string) {
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (
      file &&
      (!file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.())
    )
      throw new AuditStoreError("open-failed");
  }
}

export async function applyConciergeVolume(
  target: Target,
  host: Host,
  confirmed: ConciergeVolumePlan,
) {
  const { env, directory, project } = target;
  const state = userStateDirectory(env);
  if (!hasVolumeChanges(confirmed)) {
    const { plan, definition } = planConciergeVolume(
      target,
      host.actorHarnesses,
    );
    if (!plan) return;
    if (hasVolumeChanges(plan))
      invalid("volumes", "The volume plan changed during setup.", setupNext);
    if (host.platform === "darwin")
      host.openVolume?.(definition, state, plan.name).checkProvisioned();
    return;
  }
  const lockPath = join(configRoot(env), "setup-volume.sqlite");
  try {
    // Both targets and XDG state roots can share one user config. Hold an OS
    // lock across the read/merge/write so concurrent setups cannot lose entries.
    privatePath(configRoot(env), configRoot(env));
    privateDatabase(lockPath);
    const lock = new Database(lockPath);
    try {
      try {
        lock.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_BUSY") throw error;
        invalid(
          "volumes",
          "Another setup is preparing a Concierge volume.",
          setupNext,
        );
      }
      const current = readProject(project.name, env, readOnly);
      if (current?.id !== project.id || current.identity !== project.identity)
        invalid(
          "project",
          "The target registration changed during setup.",
          setupNext,
        );
      const draft = planConciergeVolume(target, host.actorHarnesses);
      const { plan } = draft;
      if (!plan || !hasVolumeChanges(plan)) return;
      if (JSON.stringify(plan) !== JSON.stringify(confirmed))
        invalid("volumes", "The volume plan changed during setup.", setupNext);
      const volume =
        host.platform === "darwin"
          ? host.openVolume?.(draft.definition, state, plan.name)
          : undefined;
      if (!volume)
        invalid(
          "volumes",
          "Encrypted volume creation requires macOS and Keychain.",
          `Use the macOS host. ${setupNext}`,
        );

      privatePath(directory, state, true);
      const auditPath = join(directory, "audit.sqlite");
      privateDatabase(auditPath);
      const audit = new SqliteAudit(auditPath);
      try {
        // Manually named definitions need the prefix required by volume.create.
        const name = plan.name;
        const auditName = isConciergeVolumeName(name)
          ? name
          : `lo-encrypted-${name}`;
        await auditConciergeVolume(audit, auditName, "volume.create", () => {
          if (plan.createImage) {
            // Managed paths live in the private state tree. An explicitly
            // configured image uses Volume.init's existing parent checks.
            if (dirname(plan.image) === join(state, "volumes"))
              privatePath(dirname(plan.image), state, true);
          } else volume.checkProvisioned();
          if (plan.writeDefinition) draft.writeDefinition();
          if (plan.createImage) volume.init(plan.directory);
          if (plan.writeMount) {
            // Disk creation can take time. Recheck project claims before
            // granting access, then publish only if local.json still matches.
            if (!planConciergeVolume(target, host.actorHarnesses).plan)
              invalid(
                "secretEnv",
                "The Concierge secret grant changed during setup.",
                setupNext,
              );
            draft.writeMount();
          }
          return { reused: !plan.createImage };
        });
      } finally {
        audit.close();
      }
      return plan;
    } finally {
      lock.close();
    }
  } catch (error) {
    if (error instanceof HostAuditError || error instanceof AuditStoreError)
      invalid(
        "volumes",
        "Setup could not record the volume operation in the target audit.",
        `Check the private state directory and its SQLite audit. ${setupNext}`,
      );
    throw error;
  }
}
