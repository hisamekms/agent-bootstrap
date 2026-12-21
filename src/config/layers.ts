import {
  defaultReviewAutoMerge,
  type ReviewAutoMerge,
} from "../local-orchestrator/review-tier.ts";
import { MAX_PACING_WAIT_MS } from "../local-orchestrator/pacing.ts";
import {
  stallThresholdsMs,
  type StallSettings,
} from "../local-orchestrator/stall-settings.ts";
import {
  parseChecksConfig,
  resolveChecks,
  type ChecksConfig,
  type ResolvedChecks,
} from "../local-orchestrator/checks.ts";
import {
  DEFAULT_MAX_STOP_DEADLINE_MS,
  type TaskRecoveryBudget,
} from "../local-orchestrator/stop-reasons.ts";
import { INTERACTIVE_MAX_LIFETIME_MS } from "../sandbox-runtime.ts";
import {
  CONCIERGE_ACTION_GROUPS,
  isConciergeActionGroup,
  normalizeConciergeActionGroups,
  type ConciergeActionGroup,
} from "../local-orchestrator/concierge-actions.ts";
import { isOutputLanguage, type OutputLanguage } from "../output-language.ts";
import {
  isGuestOutputMode,
  type GuestOutputMode,
} from "../guest-output-record.ts";
import {
  checkArtifactsConfig,
  checkMiseConfig,
  type EnvironmentLayers,
} from "../environments/layer-config.ts";
import { validateHumanReviewPatterns } from "../local-orchestrator/human-review-paths.ts";
import {
  autoMergeMethods,
  mergeMethods,
  validPublishRef,
  validPublishRemote,
  type PublishConfig,
} from "../publish/port.ts";
import { codexExecutorOptions } from "../local-orchestrator/codex-executor.ts";
import {
  commitScope,
  commitScopeLimit,
  commitSubjectLimit,
  commitType,
  type CommitConvention,
} from "../commit-convention.ts";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os, { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, basename } from "node:path";
import {
  PROFILE_NAMES,
  PROFILE_RESOURCE_BOUNDS,
  ROLE_PROFILES,
  type ProfileName,
  type ProfileResourceOverrides,
  type ProfileRole,
} from "../sandbox-profiles.ts";
import {
  parseVerificationConfig,
  VerificationConfigError,
  type VerificationConfig,
} from "../local-orchestrator/verification.ts";
import {
  parseHostChecks,
  validateHostCheckHomes,
  type HostCheckDeclaration,
} from "../local-orchestrator/host-checks.ts";
import { msbHomeCandidate } from "./msb-home.ts";
import { listProjects } from "./projects.ts";
import {
  localActorHarnesses,
  type Harness,
  type LocalActorHarnesses,
} from "../actors.ts";
import { validCodexModel } from "../codex-exec.ts";
import { EgressPolicy, type HostPort } from "../egress-policy.ts";
import { CLAUDE_MOUNT_ENV } from "../claude-code.ts";
import {
  calendarDateMs,
  type AuthNoticeSettings,
} from "../auth-notice-settings.ts";
import {
  isSafeCredentialVariable,
  VERIFICATION_TIMEOUT_LIMIT_MS,
} from "../sandbox-runtime.ts";
import {
  CLAUDE_ACTORS,
  validClaudeHostname,
  validService,
  validateClaudeLayer,
} from "../local-orchestrator/claude-config.ts";
import {
  ActorConfigError,
  ConfigError,
  invalid,
  type ConfigFix,
} from "./messages.ts";

export type Layer = "user" | "approved" | "local";
export const projectName = /^[a-z][a-z0-9-]{0,47}$/;
const egressActors = [
  "Concierge",
  "Planner",
  "Investigator",
  "Researcher",
  "Executor",
  "Reviewer",
  "Coordinator",
  "shell",
] as const;
export type EgressActor = (typeof egressActors)[number];
type Profiles = Partial<Record<ProfileRole, ProfileName>>;
export interface VolumeDefinition {
  image: string;
  keychainService: string;
  attach: "while-running";
}
export const mountSegment = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const mountPath = /^\/mnt\/[a-z0-9][a-z0-9._-]{0,63}$/;
export interface MountDeclaration {
  volume: string;
  dir: string;
  path: string;
  actors: readonly string[];
  mode?: "ro" | "rw";
  env?: string;
}
export interface SecretDefinition {
  readonly keychainService: string;
}
const secretActors = [
  "Concierge",
  "Planner",
  "Investigator",
  "Executor",
  "Reviewer",
  "Researcher",
] as const;
export type SecretActor = (typeof secretActors)[number];
export interface SecretEnvGrant {
  readonly secret: string;
  readonly actors: readonly SecretActor[];
  readonly research?: boolean;
}
export const DEFAULT_CONCIERGE_LIFETIME_MINUTES = 480;
export const MAX_VM_JOB_SLOTS = 8;

export interface VmJobsConfig {
  slots: number;
  memoryMiB?: number;
  cpus?: number;
}

export interface ResearchSettings {
  concurrency: number;
  standby: number;
  queue: number;
}

export interface PacingSettings {
  readonly goalConcurrency?: number;
  readonly projectConcurrency?: number;
  readonly maxWaitMs?: number;
}

export type RecoverySettings = Partial<TaskRecoveryBudget> & {
  readonly deadlineMs?: number;
};

export interface Config {
  version: 1;
  workflow?: "v1" | "v2";
  recovery?: RecoverySettings;
  pacing?: PacingSettings;
  stall?: StallSettings;
  humanWaitReminderMs?: number;
  humanWaitReminderStagesMs?: readonly number[];
  humanWaitDigestTimes?: readonly string[];
  checks?: ChecksConfig;
  actors?: { Executor?: Harness };
  codex?: { model?: string; auth?: "siwc"; workSession?: boolean };
  microsandbox?: { home: string };
  vmJobs?: VmJobsConfig;
  repositories?: { root: string };
  verification?: VerificationConfig;
  review?: { humanPaths?: readonly string[]; autoMerge?: ReviewAutoMerge };
  commits?: CommitConvention;
  language?: { output?: OutputLanguage };
  /** Private debugging settings, local.json only. */
  diagnostics?: { guestOutput?: GuestOutputMode };
  authNotices?: AuthNoticeSettings;
  concierge?: {
    lifetimeMinutes?: number;
    idleMinutes?: number;
    baseTreesMaxBytes?: number;
    actions?: readonly ConciergeActionGroup[];
  };
  research?: Partial<ResearchSettings>;
  hostChecks?: readonly HostCheckDeclaration[];
  claude?: Record<string, unknown>;
  profiles?: Profiles;
  profileResources?: ProfileResourceOverrides;
  egress?: Partial<Record<EgressActor, readonly string[]>>;
  publish?: Partial<PublishConfig>;
  environment?: EnvironmentLayers & {
    enabled?: boolean;
    autoBuild?: boolean;
    allow?: readonly string[];
  };
  mounts?: Record<string, MountDeclaration>;
  volumes?: Record<string, VolumeDefinition>;
  secrets?: Record<string, SecretDefinition>;
  secretEnv?: Record<string, SecretEnvGrant>;
}

/** Read the target profile from merged settings or from the layers being merged. */
export function targetVerificationProfile(
  config: {
    verification?: VerificationConfig;
    checks?: ChecksConfig | undefined;
  },
  local?: Pick<Config, "checks">,
): ProfileName | undefined {
  return (
    config.verification?.profile ??
    local?.checks?.profile ??
    config.checks?.profile
  );
}

export interface ApprovedConfig {
  version: 1;
  commit: string;
  blob: string;
  config: Config;
}

export const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const missing = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code === "ENOENT";
const xdg = (value: string | undefined, fallback: string) =>
  value && isAbsolute(value) ? resolve(value) : resolve(fallback);
export const configRoot = (env = process.env) =>
  join(
    xdg(env.XDG_CONFIG_HOME, join(env.HOME || homedir(), ".config")),
    "agent-bootstrap",
  );
export const userConfigPath = (env = process.env) =>
  join(configRoot(env), "config.json");
export const userStateDirectory = (env = process.env) =>
  join(
    xdg(env.XDG_STATE_HOME, join(env.HOME || homedir(), ".local/state")),
    "agent-bootstrap",
  );
export const projectsRoot = (env = process.env) =>
  join(configRoot(env), "projects");
export const projectConfigDirectory = (name: string, env = process.env) => {
  if (!projectName.test(name))
    invalid(
      "project.name",
      "Use a lowercase project name with up to 48 letters, digits or hyphens.",
      "Run agent-bootstrap project list.",
    );
  return join(projectsRoot(env), name);
};
export const projectStateDirectory = (name: string, env = process.env) =>
  join(userStateDirectory(env), "projects", name);

export function layerFix(
  layer: Layer | "declaration",
  {
    env,
    path = layer === "user"
      ? env
        ? userConfigPath(env)
        : "config.json"
      : `${layer}.json`,
    name,
  }: { env?: NodeJS.ProcessEnv; path?: string; name?: string } = {},
): ConfigFix {
  const parent = basename(dirname(path));
  name ??= projectName.test(parent) ? parent : "<name>";
  const next =
    layer === "approved" || layer === "declaration"
      ? `Review .agent-bootstrap/project.json on main and run agent-bootstrap project approve ${name}.`
      : `Run agent-bootstrap config edit${layer === "local" ? ` --project ${name}` : ""} and correct the indicated key.`;
  return {
    label:
      layer === "declaration"
        ? "project declaration"
        : `${layer} configuration`,
    path,
    next,
  };
}

export const layerFile = (
  layer: Layer,
  env = process.env,
  directory?: string,
) =>
  layer !== "user" && directory
    ? layerFix(layer, { path: join(directory, `${layer}.json`) })
    : layerFix(layer, { env });

export function checkDirectory(
  path: string,
  privateMode = false,
  create = false,
  fix?: ConfigFix,
): void {
  const parent = dirname(path);
  if (parent !== path) checkDirectory(parent, false, create, fix);
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const info = lstatSync(path);
  const uid = process.getuid?.();
  const mode = info.mode & 0o7777;
  if (
    !info.isDirectory() ||
    (privateMode
      ? info.uid !== uid || mode !== 0o700
      : (info.uid !== uid && info.uid !== 0) ||
        ((mode & 0o022) !== 0 && !(info.uid === 0 && mode === 0o1777)))
  ) {
    const next = `Check the owner, permissions and links at ${path}.`;
    invalid(
      path,
      "Use safe directories without links and check their owner and permissions.",
      fix ? { ...fix, next: `${next} ${fix.next}` } : next,
    );
  }
}

/** Check every application-owned directory, including when a file is absent. */
export function privatePath(
  path: string,
  root: string,
  create = false,
  fix?: ConfigFix,
): void {
  const parent = dirname(path);
  if (path !== root) {
    if (parent === path)
      invalid(
        path,
        "The path is outside the configuration or state root.",
        fix ?? "Check the XDG paths.",
      );
    privatePath(parent, root, create, fix);
  }
  checkDirectory(path, true, create, fix);
}

function unlinkIfPresent(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

export function privateConfigDirectory(
  path: string,
  root: string,
  create = false,
  fix?: ConfigFix,
): void {
  privatePath(path, root, create, fix);
  let removed = false;
  for (const name of readdirSync(path)) {
    if (!name.startsWith(".config-")) continue;
    const entry = join(path, name);
    if (lstatSync(entry, { throwIfNoEntry: false })?.isFile())
      removed = unlinkIfPresent(entry) || removed;
  }
  if (removed) syncDirectory(path);
}

function readPrivateBytes(
  path: string,
  root: string,
  key: string,
  next: string | ConfigFix,
  limit: number | undefined,
  cleanupTemporaryFiles = true,
): Buffer | undefined {
  const directory = dirname(path);
  const fix = typeof next === "string" ? undefined : next;
  let fd: number;
  try {
    if (cleanupTemporaryFiles)
      privateConfigDirectory(directory, root, false, fix);
    else privatePath(directory, root, false, fix);
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (missing(error)) return undefined;
    if (error instanceof ConfigError) throw error;
    if (
      (error as NodeJS.ErrnoException).code === "ELOOP" &&
      typeof next !== "string"
    )
      return invalid(key, "Use a regular configuration file without links.", {
        ...next,
        next: `Replace the symbolic link at ${path} with a private regular file. ${next.next}`,
      });
    return invalid(
      key,
      "Use a private directory and a regular file without links.",
      next,
    );
  }
  try {
    let info = fstatSync(fd);
    // A writer may have published a hard link since the first cleanup.
    if (cleanupTemporaryFiles && info.isFile() && info.nlink > 1) {
      privateConfigDirectory(directory, root, false, fix);
      info = fstatSync(fd);
    }
    if (!info.isFile() || info.nlink !== 1)
      return invalid(
        key,
        "Use a regular configuration file with no links.",
        typeof next === "string"
          ? next
          : {
              ...next,
              next: `Replace ${path} with a regular file that has no other links. ${next.next}`,
            },
      );
    if (info.uid !== process.getuid?.())
      return invalid(
        key,
        "The configuration file must be owned by the current user.",
        typeof next === "string"
          ? next
          : {
              ...next,
              next: `Restore current-user ownership of ${path}. ${next.next}`,
            },
      );
    if ((info.mode & 0o7777) !== 0o600) {
      const shellPath = /^[\w./-]+$/.test(path)
        ? path
        : "'" + path.replaceAll("'", "'\"'\"'") + "'";
      return invalid(
        key,
        "The configuration file must have mode 0600.",
        typeof next === "string"
          ? next
          : { ...next, next: `Run chmod 600 ${shellPath}. ${next.next}` },
      );
    }
    if (limit === undefined) return Buffer.alloc(0);
    if (info.size > limit)
      return invalid(
        key,
        "The configuration file exceeds its size limit.",
        next,
      );
    const bytes = Buffer.alloc(info.size + 1);
    const count = readSync(fd, bytes);
    if (count !== info.size)
      return invalid(
        key,
        "The configuration file changed while being read.",
        next,
      );
    return bytes.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

export const maxConfigBytes = 256 * 1024;

export function readPrivateConfig(
  path: string,
  root: string,
  key: string,
  next: string | ConfigFix,
  limit = maxConfigBytes,
  options: { cleanupTemporaryFiles?: boolean } = {},
): unknown {
  const bytes = readPrivateBytes(
    path,
    root,
    key,
    next,
    limit,
    options.cleanupTemporaryFiles,
  );
  return bytes === undefined ? undefined : parseJson(bytes, key, next);
}

export function hasEditableConfig(
  path: string,
  root: string,
  layer: "user" | "local",
) {
  const fix = layerFix(layer, { path });
  return readPrivateBytes(path, root, "$", fix, undefined) !== undefined;
}

export function syncDirectory(path: string) {
  const dir = openSync(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

export function writePrivateConfig(
  path: string,
  root: string,
  value: unknown,
  exclusive = false,
) {
  const directory = dirname(path);
  privateConfigDirectory(directory, root, true);
  const bytes = JSON.stringify(value, null, 2) + "\n";
  for (;;) {
    const temp = join(directory, `.config-${randomUUID()}`);
    const fd = openSync(temp, "wx", 0o600);
    try {
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        if (exclusive) linkSync(temp, path);
        else renameSync(temp, path);
      } catch (error) {
        // A concurrent config access can remove the temp before publication.
        if (missing(error)) continue;
        throw error;
      }
    } finally {
      unlinkIfPresent(temp);
    }
    syncDirectory(directory);
    return;
  }
}

export function parseJson(
  bytes: Uint8Array,
  key: string,
  next: string | ConfigFix,
): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return invalid(key, "Provide valid UTF-8 JSON.", next);
  }
}

export function declarationBounds(
  value: unknown,
  key: string,
  next: string | ConfigFix,
  depth = 1,
): void {
  if (value === null || typeof value !== "object") return;
  if (depth > 8)
    invalid(
      key,
      "JSON may contain at most eight levels of objects and lists.",
      next,
    );
  if (Array.isArray(value) && value.length > 64)
    invalid(key, "A list may contain at most 64 entries.", next);
  for (const entry of Object.values(value))
    declarationBounds(entry, key, next, depth + 1);
}

export function record(
  value: unknown,
  key: string,
  next: string | ConfigFix,
  keys?: readonly string[],
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return invalid(key, "Expected an object.", next);
  const result = value as Record<string, unknown>;
  if (keys && Object.keys(result).some((name) => !keys.includes(name)))
    invalid(key, "An unknown or disallowed key is present.", next);
  return result;
}

function validateActorConfig(
  raw: Record<string, unknown>,
  allowed: boolean,
  fix: ConfigFix,
) {
  for (const key of ["actors", "codex"] as const) {
    if (!Object.hasOwn(raw, key)) continue;
    if (!allowed)
      throw new ActorConfigError(
        key,
        "This key is allowed only in user configuration or private local.json.",
        {
          ...fix,
          next: `Remove ${key} from the project declaration and re-approve it. Use agent-bootstrap config edit to set it privately.`,
        },
      );
    const value = raw[key];
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new ActorConfigError(key, "Expected an object.", fix);
    const entry = value as Record<string, unknown>;
    if (key === "actors") {
      if (Object.keys(entry).some((actor) => actor !== "Executor"))
        throw new ActorConfigError(
          key,
          "Only Executor can select a harness.",
          fix,
        );
      if (
        "Executor" in entry &&
        entry.Executor !== "codex" &&
        entry.Executor !== "claude"
      )
        throw new ActorConfigError(
          "actors.Executor",
          "Choose codex or claude.",
          fix,
        );
    } else {
      if (
        Object.keys(entry).some(
          (field) => !["model", "auth", "workSession"].includes(field),
        )
      )
        throw new ActorConfigError(
          key,
          "Only model, auth and workSession are supported.",
          fix,
        );
      if ("workSession" in entry && typeof entry.workSession !== "boolean")
        throw new ActorConfigError(
          "codex.workSession",
          "Expected a boolean.",
          fix,
        );
      if ("model" in entry && !validCodexModel(entry.model))
        throw new ActorConfigError(
          "codex.model",
          "Provide a valid Codex model ID.",
          fix,
        );
      if ("auth" in entry && entry.auth !== "siwc")
        throw new ActorConfigError("codex.auth", "Choose siwc.", fix);
    }
  }
}

export function environmentDestination(value: unknown): HostPort {
  const match =
    typeof value === "string" && /^([^:]+):([1-9][0-9]{0,4})$/.exec(value);
  if (!match || !validClaudeHostname(match[1]!) || Number(match[2]) > 65535)
    throw new TypeError("Invalid environment destination");
  return new EgressPolicy({
    allow: [{ hostname: match[1]!, port: Number(match[2]) }],
  }).allow[0]!;
}

function validateProfileResources(value: unknown, next: ConfigFix) {
  const resources = record(value, "profileResources", next);
  const hostLimits = {
    memoryMiB: Math.floor(os.totalmem() / (2 * 1024 ** 2)),
    cpus: os.availableParallelism(),
  };
  for (const [name, entry] of Object.entries(resources)) {
    const path = `profileResources.${name}`;
    if (!PROFILE_NAMES.some((profile) => profile === name))
      invalid(path, "Expected a known sandbox profile name.", next);
    const limits = record(entry, path, next, ["memoryMiB", "cpus"]);
    for (const field of ["memoryMiB", "cpus"] as const) {
      if (!Object.hasOwn(limits, field)) continue;
      const limit = limits[field];
      const { min, max } = PROFILE_RESOURCE_BOUNDS[field];
      if (
        typeof limit !== "number" ||
        !Number.isSafeInteger(limit) ||
        limit < min ||
        limit > max
      )
        invalid(
          `${path}.${field}`,
          `Expected an integer from ${min} to ${max}.`,
          next,
        );
      if (limit > hostLimits[field])
        invalid(
          `${path}.${field}`,
          field === "memoryMiB"
            ? `Half of the host's physical memory is ${hostLimits.memoryMiB} MiB.`
            : `The host has ${hostLimits.cpus} available CPUs.`,
          next,
        );
    }
  }
}

const privateExecutionSetting =
  "Allowed only in user configuration or private local.json.";

function rejectSharedResearch(next: ConfigFix): never {
  return invalid("research", privateExecutionSetting, {
    ...next,
    next: `Remove research from .agent-bootstrap/project.json on main. ${next.next} Use agent-bootstrap config edit (optionally with --project) to set it privately.`,
  });
}

function validateResearchStandby(
  standby: number,
  concurrency: number,
  next: ConfigFix,
) {
  if (standby > concurrency)
    invalid(
      "research.standby",
      "Must be less than or equal to research.concurrency.",
      next,
    );
}

function parseResearchSettings(value: unknown, next: ConfigFix) {
  const keys = ["concurrency", "standby", "queue"] as const;
  const settings = record(value, "research", next, keys);
  const result: Partial<ResearchSettings> = {};
  for (const key of keys) {
    if (!Object.hasOwn(settings, key)) continue;
    const number = settings[key];
    const minimum = key === "concurrency" ? 1 : 0;
    if (
      typeof number !== "number" ||
      !Number.isInteger(number) ||
      number < minimum
    )
      invalid(
        `research.${key}`,
        `Expected an integer of at least ${minimum}.`,
        next,
      );
    result[key] = number;
  }
  if (result.standby !== undefined && result.concurrency !== undefined)
    validateResearchStandby(result.standby, result.concurrency, next);
  return result;
}

function parseConciergeSettings(value: unknown, layer: Layer, next: ConfigFix) {
  const settings = record(value, "concierge", next, [
    "lifetimeMinutes",
    "idleMinutes",
    "baseTreesMaxBytes",
    "actions",
  ]);
  const result: NonNullable<Config["concierge"]> = {};
  if (Object.hasOwn(settings, "lifetimeMinutes")) {
    if (layer !== "local")
      invalid(
        "concierge.lifetimeMinutes",
        "Allowed only in private local.json.",
        next,
      );
    const { lifetimeMinutes } = settings;
    const max = INTERACTIVE_MAX_LIFETIME_MS / 60_000;
    if (
      typeof lifetimeMinutes !== "number" ||
      !Number.isInteger(lifetimeMinutes) ||
      lifetimeMinutes < 60 ||
      lifetimeMinutes > max
    )
      invalid(
        "concierge.lifetimeMinutes",
        `Expected an integer from 60 to ${max}.`,
        next,
      );
    result.lifetimeMinutes = lifetimeMinutes;
  }
  if (Object.hasOwn(settings, "idleMinutes")) {
    const { idleMinutes } = settings;
    if (
      layer !== "local" ||
      typeof idleMinutes !== "number" ||
      !Number.isInteger(idleMinutes) ||
      idleMinutes < 1 ||
      idleMinutes > 120
    )
      invalid(
        "concierge.idleMinutes",
        "Expected an integer from 1 to 120 in private local.json.",
        next,
      );
    result.idleMinutes = idleMinutes;
  }
  if (Object.hasOwn(settings, "baseTreesMaxBytes")) {
    const { baseTreesMaxBytes } = settings;
    if (
      typeof baseTreesMaxBytes !== "number" ||
      !Number.isSafeInteger(baseTreesMaxBytes) ||
      baseTreesMaxBytes < 0 ||
      baseTreesMaxBytes > 1024 ** 4
    )
      invalid(
        "concierge.baseTreesMaxBytes",
        "Expected an integer from 0 to 1099511627776 bytes (1 TiB).",
        next,
      );
    result.baseTreesMaxBytes = baseTreesMaxBytes;
  }
  if (Object.hasOwn(settings, "actions")) {
    // Only the human's private file can widen what the Concierge may do.
    if (layer !== "local")
      invalid(
        "concierge.actions",
        "Allowed only in private local.json. Concierge actions are a private, temporary grant.",
        next,
      );
    const { actions } = settings;
    if (
      !Array.isArray(actions) ||
      actions.length > CONCIERGE_ACTION_GROUPS.length ||
      !actions.every(isConciergeActionGroup) ||
      new Set(actions).size !== actions.length
    )
      invalid(
        "concierge.actions",
        `Expected a list of distinct groups from ${CONCIERGE_ACTION_GROUPS.join(", ")}.`,
        next,
      );
    result.actions = normalizeConciergeActionGroups(actions);
  }
  if (!Object.keys(result).length)
    invalid("concierge", "Expected a Concierge setting.", next);
  return result;
}

function validateWorkflow(settings: object, layer: Layer, next: ConfigFix) {
  if (!Object.hasOwn(settings, "workflow")) return;
  if (layer !== "local")
    invalid("workflow", "Allowed only in private local.json.", next);
  const { workflow } = settings as { workflow: unknown };
  if (workflow !== "v1" && workflow !== "v2")
    invalid("workflow", 'Expected "v1" or "v2".', next);
}

function validateRecovery(settings: object, layer: Layer, next: ConfigFix) {
  if (!Object.hasOwn(settings, "recovery")) return;
  if (layer !== "local")
    invalid("recovery", "Allowed only in private local.json.", next);
  const { recovery } = settings as { recovery: unknown };
  const fields = ["maxAttempts", "maxElapsedMs", "deadlineMs"] as const;
  const values = record(recovery, "recovery", next, fields);
  for (const field of fields) {
    if (!Object.hasOwn(values, field)) continue;
    const value = values[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      invalid(`recovery.${field}`, "Expected a nonnegative integer.", next);
    if (field === "deadlineMs" && value > DEFAULT_MAX_STOP_DEADLINE_MS)
      invalid(
        "recovery.deadlineMs",
        "Use at most 24 hours (86400000 ms).",
        next,
      );
  }
}

function validatePacing(settings: object, layer: Layer, next: ConfigFix) {
  if (!Object.hasOwn(settings, "pacing")) return;
  if (layer !== "local")
    invalid("pacing", "Allowed only in private local.json.", next);
  const { pacing } = settings as { pacing: unknown };
  const values = record(pacing, "pacing", next, [
    "goalConcurrency",
    "projectConcurrency",
    "maxWaitMs",
  ]);
  for (const [field, min, max] of [
    ["goalConcurrency", 1, MAX_VM_JOB_SLOTS],
    ["projectConcurrency", 1, MAX_VM_JOB_SLOTS],
    ["maxWaitMs", 0, MAX_PACING_WAIT_MS],
  ] as const) {
    if (!Object.hasOwn(values, field)) continue;
    const value = values[field];
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < min ||
      value > max
    )
      invalid(
        `pacing.${field}`,
        `Expected an integer from ${min} to ${max}.`,
        next,
      );
  }
}

function validateStall(settings: object, layer: Layer, next: ConfigFix) {
  if (!Object.hasOwn(settings, "stall")) return;
  if (layer !== "local")
    invalid("stall", "Allowed only in private local.json.", next);
  const { stall } = settings as { stall: unknown };
  const values = record(stall, "stall", next, Object.keys(stallThresholdsMs));
  for (const [stage, value] of Object.entries(values)) {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
      invalid(
        `stall.${stage}`,
        "Expected a positive integer in milliseconds.",
        next,
      );
  }
}

function validateHumanWaitReminder(
  settings: object,
  layer: Layer,
  next: ConfigFix,
) {
  const values = settings as Record<string, unknown>;
  for (const key of [
    "humanWaitReminderMs",
    "humanWaitReminderStagesMs",
    "humanWaitDigestTimes",
  ] as const) {
    if (!Object.hasOwn(values, key)) continue;
    if (layer !== "local")
      invalid(key, "Allowed only in private local.json.", next);
    const value = values[key];
    if (key === "humanWaitReminderMs") {
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 0
      )
        invalid(key, "Expected a non-negative integer in milliseconds.", next);
    } else if (key === "humanWaitReminderStagesMs") {
      if (
        !Array.isArray(value) ||
        value.length !== 3 ||
        value.some(
          (ms, index) =>
            !Number.isSafeInteger(ms) ||
            ms < 1 ||
            (index > 0 && ms <= value[index - 1]),
        )
      )
        invalid(
          key,
          "Expected three increasing positive integers in milliseconds.",
          next,
        );
    } else if (
      !Array.isArray(value) ||
      value.length > 8 ||
      value.some(
        (time) =>
          typeof time !== "string" ||
          !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(time),
      ) ||
      new Set(value).size !== value.length
    )
      invalid(
        key,
        "Expected up to eight distinct local times in HH:MM format.",
        next,
      );
  }
}

function privateReviewKey(value: unknown) {
  return value && typeof value === "object" && Object.hasOwn(value, "autoMerge")
    ? "review.autoMerge"
    : "review.humanPaths";
}

function parseReviewAutoMerge(
  value: unknown,
  next: ConfigFix,
): ReviewAutoMerge {
  const rule = record(value, "review.autoMerge", next, [
    "mode",
    "maxChangedFiles",
    "maxChangedLines",
    "sampleRate",
  ]);
  const result = { ...defaultReviewAutoMerge };
  if (Object.hasOwn(rule, "mode")) {
    if (rule.mode !== "human-only" && rule.mode !== "ai-tier")
      invalid("review.autoMerge.mode", "Expected human-only or ai-tier.", next);
    result.mode = rule.mode;
  }
  for (const [key, limit] of [
    ["maxChangedFiles", 1000],
    ["maxChangedLines", 100000],
  ] as const) {
    if (!Object.hasOwn(rule, key)) continue;
    const size = rule[key];
    if (
      typeof size !== "number" ||
      !Number.isInteger(size) ||
      size < 1 ||
      size > limit
    )
      invalid(
        `review.autoMerge.${key}`,
        `Expected an integer from 1 to ${limit}.`,
        next,
      );
    result[key] = size;
  }
  if (Object.hasOwn(rule, "sampleRate")) {
    const rate = rule.sampleRate;
    if (
      typeof rate !== "number" ||
      !Number.isFinite(rate) ||
      rate < 0 ||
      rate > 1
    )
      invalid(
        "review.autoMerge.sampleRate",
        "Expected a number from 0 to 1.",
        next,
      );
    result.sampleRate = rate;
  }
  return result;
}

function validateAuthNotices(value: unknown, layer: Layer, next: ConfigFix) {
  const key = "authNotices";
  if (layer !== "local")
    invalid(key, "Allowed only in private local.json.", next);
  const settings = record(value, key, next, ["codexAfterDays", "secretEnv"]);
  if (Object.hasOwn(settings, "codexAfterDays")) {
    const days = settings.codexAfterDays;
    if (typeof days !== "number" || !Number.isSafeInteger(days) || days < 1)
      invalid(`${key}.codexAfterDays`, "Expected a positive integer.", next);
  }
  if (Object.hasOwn(settings, "secretEnv")) {
    const dates = record(settings.secretEnv, `${key}.secretEnv`, next);
    for (const [variable, date] of Object.entries(dates)) {
      if (
        !isSafeCredentialVariable(variable) ||
        calendarDateMs(date) === undefined
      )
        invalid(
          `${key}.secretEnv`,
          "Expected safe credential variable names and valid YYYY-MM-DD dates.",
          next,
        );
    }
  }
}

export function parseConfig(
  value: unknown,
  layer: Layer,
  next = layerFix(layer),
): Config {
  const key = "$";
  const keys = ["version", "verification", "profiles", "egress", "language"];
  if (layer !== "approved")
    keys.push(
      "claude",
      "mounts",
      "secretEnv",
      "actors",
      "codex",
      "environment",
      "publish",
      "profileResources",
      "concierge",
      "research",
    );
  if (layer === "user")
    keys.push("volumes", "secrets", "microsandbox", "repositories", "vmJobs");
  if (layer === "local")
    keys.push(
      "hostChecks",
      "review",
      "diagnostics",
      "authNotices",
      "workflow",
      "recovery",
      "pacing",
      "stall",
      "humanWaitReminderMs",
      "humanWaitReminderStagesMs",
      "humanWaitDigestTimes",
    );
  if (layer !== "user") keys.push("commits", "checks");
  const raw = record(value, key, next);
  if (Object.hasOwn(raw, "authNotices"))
    validateAuthNotices(raw.authNotices, layer, next);
  let vmJobs: VmJobsConfig | undefined;
  if (Object.hasOwn(raw, "vmJobs")) {
    if (layer !== "user")
      invalid("vmJobs", "Allowed only in user configuration.", next);
    const jobs = record(raw.vmJobs, "vmJobs", next, [
      "slots",
      "memoryMiB",
      "cpus",
    ]);
    for (const field of ["slots", "memoryMiB", "cpus"] as const) {
      if (!Object.hasOwn(jobs, field)) continue;
      const value = jobs[field];
      const max =
        field === "slots" ? MAX_VM_JOB_SLOTS : Number.MAX_SAFE_INTEGER;
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < 1 ||
        value > max
      )
        invalid(
          `vmJobs.${field}`,
          `Expected an integer from 1 to ${max}.`,
          next,
        );
    }
    vmJobs = { ...jobs, slots: jobs.slots ?? 1 } as VmJobsConfig;
  }
  validateWorkflow(raw, layer, next);
  validateRecovery(raw, layer, next);
  validatePacing(raw, layer, next);
  validateStall(raw, layer, next);
  validateHumanWaitReminder(raw, layer, next);
  let checks: ChecksConfig | undefined;
  if (Object.hasOwn(raw, "checks")) {
    try {
      checks = parseChecksConfig(raw.checks, layer);
    } catch (error) {
      if (!(error instanceof VerificationConfigError)) throw error;
      invalid(error.key, error.hint, next);
    }
  }
  if (Object.hasOwn(raw, "research")) {
    if (layer === "approved") rejectSharedResearch(next);
    parseResearchSettings(raw.research, next);
  }
  for (const field of ["profileResources", "concierge"])
    if (layer === "approved" && Object.hasOwn(raw, field))
      invalid(field, privateExecutionSetting, next);
  if (Object.hasOwn(raw, "hostChecks") && layer !== "local")
    invalid("hostChecks", "Allowed only in private local.json.", next);
  if (Object.hasOwn(raw, "review") && layer !== "local")
    invalid(
      privateReviewKey(raw.review),
      "Allowed only in private local.json.",
      next,
    );
  if (Object.hasOwn(raw, "diagnostics")) {
    // Guest output is private debugging data about this machine's runs.
    if (layer !== "local")
      invalid("diagnostics", "Allowed only in private local.json.", next);
    const diagnostics = record(raw.diagnostics, "diagnostics", next, [
      "guestOutput",
    ]);
    if (
      Object.hasOwn(diagnostics, "guestOutput") &&
      !isGuestOutputMode(diagnostics.guestOutput)
    )
      invalid(
        "diagnostics.guestOutput",
        'Expected "full", "tail" or "off".',
        next,
      );
  }
  if (Object.hasOwn(raw, "concierge"))
    parseConciergeSettings(raw.concierge, layer, next);
  validateActorConfig(raw, layer !== "approved", next);
  if (Object.hasOwn(raw, "microsandbox") && layer !== "user")
    invalid(
      "microsandbox",
      "The Microsandbox home holds images, volumes and VM state for the whole machine and is a trusted input allowed only in user configuration.",
      next,
    );
  for (const field of [
    "commits",
    "claude",
    "mounts",
    "volumes",
    "secrets",
    "secretEnv",
    "repositories",
    "environment",
    "publish",
  ])
    if (Object.hasOwn(raw, field) && !keys.includes(field))
      invalid(field, "This key is disallowed in this layer.", next);
  record(raw, key, next, keys);
  if (raw.version !== 1)
    invalid("version", "Expected configuration version 1.", next);
  if (Object.hasOwn(raw, "language")) {
    const language = record(raw.language, "language", next, ["output"]);
    if (Object.hasOwn(language, "output") && !isOutputLanguage(language.output))
      invalid("language.output", 'Expected "ja" or "en".', next);
  }
  if (Object.hasOwn(raw, "profileResources"))
    validateProfileResources(raw.profileResources, next);
  if ("commits" in raw) {
    const commits = record(raw.commits, "commits", next, [
      "convention",
      "types",
      "scopes",
      "subjectLanguage",
      "maxSubjectLength",
    ]);
    if (commits.convention !== "conventional")
      invalid("commits.convention", 'Only "conventional" is supported.', next);
    for (const [field, pattern] of [
      ["types", commitType],
      ["scopes", commitScope],
    ] as const) {
      if (field === "scopes" && !Object.hasOwn(commits, field)) continue;
      const entries = commits[field];
      if (
        !Array.isArray(entries) ||
        entries.length < 1 ||
        entries.length > 32 ||
        !entries.every(
          (entry) =>
            typeof entry === "string" &&
            (field !== "scopes" || entry.length <= commitScopeLimit) &&
            pattern.test(entry),
        ) ||
        new Set(entries).size !== entries.length
      )
        invalid(
          `commits.${field}`,
          "Expected 1 to 32 distinct lowercase identifiers of up to 32 characters.",
          next,
        );
    }
    const { subjectLanguage, maxSubjectLength } = commits;
    if (
      Object.hasOwn(commits, "subjectLanguage") &&
      (typeof subjectLanguage !== "string" ||
        !subjectLanguage.length ||
        subjectLanguage.trim() !== subjectLanguage ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(subjectLanguage) ||
        [...subjectLanguage].length > 64)
    )
      invalid(
        "commits.subjectLanguage",
        "Expected a single line of 1 to 64 characters without surrounding whitespace.",
        next,
      );
    if (
      typeof maxSubjectLength !== "number" ||
      !Number.isInteger(maxSubjectLength) ||
      maxSubjectLength < 1 ||
      maxSubjectLength > commitSubjectLimit
    )
      invalid(
        "commits.maxSubjectLength",
        `Expected an integer from 1 to ${commitSubjectLimit}.`,
        next,
      );
  }
  if ("microsandbox" in raw) {
    const { home } = record(raw.microsandbox, "microsandbox", next, ["home"]);
    if (typeof home !== "string" || !isAbsolute(home))
      invalid("microsandbox.home", "Expected an absolute path string.", next);
  }
  if ("repositories" in raw) {
    const { root } = record(raw.repositories, "repositories", next, ["root"]);
    if (typeof root !== "string" || !isAbsolute(root) || root.includes("\0"))
      invalid(
        "repositories.root",
        "Expected an absolute directory path.",
        next,
      );
  }
  if ("verification" in raw) {
    const verification = record(raw.verification, "verification", next, [
      "profile",
      "argv",
      "steps",
      "timeoutMs",
      "user",
    ]);
    if (Object.hasOwn(verification, "user")) {
      if (layer !== "local")
        invalid(
          "verification.user",
          "Allowed only in private local.json.",
          next,
        );
      if (verification.user !== "root")
        invalid("verification.user", 'Expected "root".', next);
    }
    if (
      !ROLE_PROFILES.Verification.some(
        (profile) => profile === verification.profile,
      )
    )
      invalid(
        "verification.profile",
        "The profile is outside the Verification allowlist.",
        next,
      );
    const { timeoutMs } = verification;
    if (
      Object.hasOwn(verification, "timeoutMs") &&
      (typeof timeoutMs !== "number" ||
        !Number.isSafeInteger(timeoutMs) ||
        timeoutMs < 1 ||
        timeoutMs > VERIFICATION_TIMEOUT_LIMIT_MS)
    )
      invalid(
        "verification.timeoutMs",
        `Provide an integer between 1 and ${VERIFICATION_TIMEOUT_LIMIT_MS} milliseconds.`,
        next,
      );
    if (layer !== "local" && Array.isArray(verification.steps)) {
      for (const [index, step] of verification.steps.entries()) {
        if (step && typeof step === "object" && Object.hasOwn(step, "triggers"))
          invalid(
            `verification.steps[${index}].triggers`,
            "Allowed only in private local.json.",
            next,
          );
      }
    }
    try {
      parseVerificationConfig(verification);
    } catch (error) {
      if (error instanceof VerificationConfigError)
        invalid(error.key, error.hint, next);
      invalid(
        "verification.argv",
        "Provide a nonempty command and valid argument list.",
        next,
      );
    }
  }
  if ("claude" in raw) validateClaudeLayer(raw.claude, layer, next);
  if ("profiles" in raw) {
    const profiles = record(
      raw.profiles,
      "profiles",
      next,
      Object.keys(ROLE_PROFILES),
    );
    for (const [role, profile] of Object.entries(profiles)) {
      if (!ROLE_PROFILES[role as ProfileRole].some((name) => name === profile))
        invalid(
          `profiles.${role}`,
          "The profile is outside the role allowlist.",
          next,
        );
    }
  }
  if ("egress" in raw) {
    const egress = record(raw.egress, "egress", next, [
      ...egressActors,
      "Verification",
    ]);
    for (const [actor, destinations] of Object.entries(egress)) {
      if (actor === "Verification")
        invalid(
          "egress.Verification",
          "Verification runs tests against unreviewed changes and always stays offline.",
          next,
        );
      if (
        layer === "approved" &&
        (actor === "Coordinator" || actor === "shell")
      )
        invalid(
          `egress.${actor}`,
          "This actor cannot receive egress from a project declaration.",
          next,
        );
      if (
        !Array.isArray(destinations) ||
        destinations.length > 64 ||
        destinations.some(
          (item) =>
            typeof item !== "string" ||
            !item.endsWith(":443") ||
            !validClaudeHostname(item.slice(0, -4)),
        )
      )
        invalid(
          `egress.${actor}`,
          "Expected a list of DNS hostnames with HTTPS port 443.",
          next,
        );
    }
  }
  if ("publish" in raw) {
    const publish = record(raw.publish, "publish", next, [
      "enabled",
      "remote",
      "base",
      "autoMerge",
      "mergeMethod",
    ]);
    if (Object.hasOwn(publish, "enabled")) {
      if (layer !== "local")
        invalid("publish.enabled", "Allowed only in private local.json.", next);
      if (typeof publish.enabled !== "boolean")
        invalid("publish.enabled", "Expected a boolean.", next);
    }
    if (Object.hasOwn(publish, "remote") && !validPublishRemote(publish.remote))
      invalid("publish.remote", "Expected a Git remote name.", next);
    if (Object.hasOwn(publish, "base") && !validPublishRef(publish.base))
      invalid("publish.base", "Expected a Git ref name.", next);
    if (
      Object.hasOwn(publish, "autoMerge") &&
      !autoMergeMethods.some((method) => method === publish.autoMerge)
    )
      invalid(
        "publish.autoMerge",
        "Expected off, squash, merge or rebase.",
        next,
      );
    if (
      Object.hasOwn(publish, "mergeMethod") &&
      !mergeMethods.some((method) => method === publish.mergeMethod)
    )
      invalid("publish.mergeMethod", "Expected squash, merge or rebase.", next);
  }
  if ("environment" in raw) {
    const environment = record(raw.environment, "environment", next, [
      "allow",
      "enabled",
      "autoBuild",
      "mise",
      "artifacts",
    ]);
    for (const [key, check] of [
      ["mise", checkMiseConfig],
      ["artifacts", checkArtifactsConfig],
    ] as const) {
      if (!Object.hasOwn(environment, key)) continue;
      try {
        check(environment[key]);
      } catch (error) {
        invalid(`environment.${key}`, (error as Error).message, next);
      }
    }
    for (const key of ["enabled", "autoBuild"] as const)
      if (
        Object.hasOwn(environment, key) &&
        typeof environment[key] !== "boolean"
      )
        invalid(`environment.${key}`, "Expected a boolean.", next);
    try {
      if (Object.hasOwn(environment, "allow")) {
        const { allow } = environment;
        if (!Array.isArray(allow) || allow.length > 64) throw new TypeError();
        allow.forEach(environmentDestination);
      }
    } catch {
      invalid(
        "environment.allow",
        "Expected a list of DNS hostnames with ports.",
        next,
      );
    }
  }
  for (const slot of ["mounts", "volumes"] as const) {
    if (!(slot in raw)) continue;
    for (const [name, value] of Object.entries(record(raw[slot], slot, next))) {
      if (!projectName.test(name))
        invalid(slot, "Expected a valid entry name.", next);
      const keyPath = `${slot}.${name}`;
      if (slot === "volumes") {
        const entry = record(value, keyPath, next, [
          "image",
          "keychainService",
          "attach",
        ]);
        if (
          typeof entry.image !== "string" ||
          !isAbsolute(entry.image) ||
          resolve(entry.image) !== entry.image ||
          !entry.image.endsWith(".sparseimage") ||
          /[\0\r\n:=,]/.test(entry.image)
        )
          invalid(
            `${keyPath}.image`,
            "Expected a canonical absolute sparse image path.",
            next,
          );
        if (!validService(entry.keychainService))
          invalid(
            `${keyPath}.keychainService`,
            "Expected a valid Keychain service name.",
            next,
          );
        if (entry.attach !== "while-running")
          invalid(
            `${keyPath}.attach`,
            "Expected the while-running attachment mode.",
            next,
          );
      } else {
        const entry = record(value, keyPath, next, [
          "volume",
          "dir",
          "actors",
          "path",
          "mode",
          "env",
        ]);
        if (typeof entry.volume !== "string" || !projectName.test(entry.volume))
          invalid(`${keyPath}.volume`, "Expected a volume name.", next);
        if (typeof entry.dir !== "string" || !mountSegment.test(entry.dir))
          invalid(`${keyPath}.dir`, "Expected a single directory name.", next);
        if (typeof entry.path !== "string" || !mountPath.test(entry.path))
          invalid(
            `${keyPath}.path`,
            "Expected a single directory below /mnt.",
            next,
          );
        if (
          !Array.isArray(entry.actors) ||
          !entry.actors.length ||
          new Set(entry.actors).size !== entry.actors.length
        )
          invalid(
            `${keyPath}.actors`,
            "Expected a nonempty list of distinct actors.",
            next,
          );
        if (entry.actors.includes("Verification"))
          invalid(
            `${keyPath}.actors`,
            "Verification cannot receive mounts.",
            next,
          );
        if (
          !entry.actors.every((actor) =>
            CLAUDE_ACTORS.some((supported) => supported === actor),
          )
        )
          invalid(
            `${keyPath}.actors`,
            "An actor has no adapter that can enforce mount restrictions.",
            next,
          );
        if ("mode" in entry && entry.mode !== "ro" && entry.mode !== "rw")
          invalid(
            `${keyPath}.mode`,
            "Expected a read-only or read-write mount mode.",
            next,
          );
        if (entry.mode === "rw" && layer !== "local")
          invalid(
            `${keyPath}.mode`,
            "Read-write mounts are restricted to local.json.",
            next,
          );
        if (entry.mode === "rw" && entry.actors.length !== 1)
          invalid(
            `${keyPath}.actors`,
            "A read-write mount must have exactly one actor.",
            next,
          );
        if (
          "env" in entry &&
          !CLAUDE_MOUNT_ENV.some((name) => name === entry.env)
        )
          invalid(
            `${keyPath}.env`,
            "The variable is outside the adapter's mount allowlist.",
            next,
          );
      }
    }
  }
  if ("secrets" in raw) {
    for (const [name, value] of Object.entries(
      record(raw.secrets, "secrets", next),
    )) {
      if (!projectName.test(name))
        invalid("secrets", "Expected a valid entry name.", next);
      const path = `secrets.${name}`;
      const entry = record(value, path, next, ["keychainService"]);
      if (!validService(entry.keychainService))
        invalid(
          `${path}.keychainService`,
          "Expected a valid Keychain service name.",
          next,
        );
    }
  }
  if ("secretEnv" in raw) {
    for (const [variable, value] of Object.entries(
      record(raw.secretEnv, "secretEnv", next),
    )) {
      if (!isSafeCredentialVariable(variable))
        invalid("secretEnv", "Expected a safe credential variable name.", next);
      const path = `secretEnv.${variable}`;
      if (variable === "ANTHROPIC_API_KEY")
        invalid(
          path,
          "The adapter reserves this variable for header substitution.",
          next,
        );
      const entry = record(value, path, next, ["secret", "actors", "research"]);
      if ("research" in entry && typeof entry.research !== "boolean")
        invalid(`${path}.research`, "Expected a boolean.", next);
      if (typeof entry.secret !== "string" || !projectName.test(entry.secret))
        invalid(`${path}.secret`, "Expected a valid secret source name.", next);
      if (
        !Array.isArray(entry.actors) ||
        !entry.actors.length ||
        new Set(entry.actors).size !== entry.actors.length ||
        !entry.actors.every((actor) =>
          secretActors.some((name) => name === actor),
        )
      )
        invalid(
          `${path}.actors`,
          `Expected a nonempty list of distinct actors from ${secretActors.join(", ")}.`,
          next,
        );
    }
  }
  const config = raw as unknown as Config;
  if (Object.hasOwn(raw, "review")) {
    const review = record(raw.review, "review", next, [
      "humanPaths",
      "autoMerge",
    ]);
    config.review = {};
    try {
      if (Object.hasOwn(review, "humanPaths"))
        config.review.humanPaths = validateHumanReviewPatterns(
          review.humanPaths,
        );
    } catch {
      invalid(
        "review.humanPaths",
        "Use up to 64 distinct relative patterns of at most 160 characters. ** must occupy a whole path segment.",
        next,
      );
    }
    if (Object.hasOwn(review, "autoMerge"))
      config.review.autoMerge = parseReviewAutoMerge(review.autoMerge, next);
  }
  return {
    ...config,
    ...(vmJobs && { vmJobs }),
    ...(checks && { checks }),
    ...(Object.hasOwn(raw, "hostChecks") && {
      hostChecks: parseHostChecks(raw.hostChecks, next),
    }),
  };
}

export function readLayer(
  layer: "user" | "local",
  directory?: string,
  env = process.env,
  required = false,
  options?: { readonly?: boolean },
): Config {
  const fix = layerFile(layer, env, directory);
  const value = readPrivateConfig(
    fix.path,
    configRoot(env),
    "$",
    fix,
    undefined,
    {
      cleanupTemporaryFiles: !options?.readonly,
    },
  );
  if (value === undefined && required)
    invalid(
      "$",
      "The editor must leave a configuration file at this path.",
      fix,
    );
  return value === undefined ? { version: 1 } : parseConfig(value, layer, fix);
}

/** Map the launcher's private project state directory back to its config layer. */
export function readProjectRecoverySettings(
  stateDirectory: string,
  env = process.env,
): RecoverySettings | undefined {
  function canonical(path: string) {
    try {
      return realpathSync(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw new ConfigError(
        "project.stateDirectory",
        "Could not resolve the project state directory.",
        "Check the project state directory and restart Workplace.",
      );
    }
  }
  const actual = canonical(stateDirectory);
  if (!actual) return;
  const name = basename(actual);
  if (
    !projectName.test(name) ||
    actual !== canonical(projectStateDirectory(name, env))
  )
    return;
  return readLayer("local", projectConfigDirectory(name, env), env).recovery;
}

export function readApproved(
  directory: string,
  env = process.env,
  options?: { readonly?: boolean },
): ApprovedConfig | undefined {
  const next = layerFile("approved", env, directory);
  const value = readPrivateConfig(
    next.path,
    configRoot(env),
    "$",
    next,
    undefined,
    {
      cleanupTemporaryFiles: !options?.readonly,
    },
  );
  if (value === undefined) return undefined;
  const raw = record(value, "$", next, ["version", "commit", "blob", "config"]);
  if (raw.version !== 1)
    invalid("version", "Expected configuration version 1.", next);
  if (typeof raw.commit !== "string" || !oid.test(raw.commit))
    invalid("commit", "Expected a valid Git commit object ID.", next);
  if (
    typeof raw.blob !== "string" ||
    !oid.test(raw.blob) ||
    raw.commit.length !== raw.blob.length
  )
    invalid(
      "blob",
      "Expected a Git blob object ID matching the commit format.",
      next,
    );
  declarationBounds(raw.config, "config", next);
  return {
    version: 1,
    commit: raw.commit,
    blob: raw.blob,
    config: parseConfig(raw.config, "approved", next),
  };
}

export function validateLocalHostChecks(
  checks: readonly HostCheckDeclaration[],
  user: Config,
  env: NodeJS.ProcessEnv,
  directory?: string,
) {
  validateHostCheckHomes(
    checks,
    msbHomeCandidate(env, user).candidate,
    layerFile("local", env, directory),
  );
}

interface ConfigLoadOptions {
  readonly?: boolean;
  /** Read the current layers so the Verification CLI can repair a conflict. */
  allowProfileConflict?: boolean;
}

export function mergeConfig(
  user: Config,
  approved: Config | undefined,
  local: Config,
  env = process.env,
  directory?: string,
  harnesses = localActorHarnesses,
  options: ConfigLoadOptions = {},
) {
  const config: Omit<Config, "checks"> = { version: 1 };
  const sources: Record<string, Layer | Layer[]> = Object.create(null);
  if (user.vmJobs) {
    config.vmJobs = user.vmJobs;
    sources.vmJobs = "user";
  }
  if (user.microsandbox) {
    config.microsandbox = user.microsandbox;
    sources["microsandbox.home"] = "user";
  }
  if (user.repositories) {
    config.repositories = user.repositories;
    sources["repositories.root"] = "user";
  }
  for (const layer of ["user", "approved"] as const) {
    const settings = layer === "user" ? user : approved;
    if (settings && Object.hasOwn(settings, "review"))
      invalid(
        privateReviewKey(settings.review),
        "Allowed only in private local.json.",
        layerFile(layer, env, directory),
      );
  }
  for (const [layer, settings] of [
    ["user", user],
    ["approved", approved],
    ["local", local],
  ] as const) {
    if (layer !== "user" && settings && Object.hasOwn(settings, "vmJobs"))
      invalid(
        "vmJobs",
        "Allowed only in user configuration.",
        layerFile(layer, env, directory),
      );
    if (settings) {
      const next = layerFile(layer, env, directory);
      if (Object.hasOwn(settings, "authNotices"))
        validateAuthNotices(settings.authNotices, layer, next);
      validateWorkflow(settings, layer, next);
      validateRecovery(settings, layer, next);
      validatePacing(settings, layer, next);
      validateStall(settings, layer, next);
      validateHumanWaitReminder(settings, layer, next);
    }
  }
  if (Object.hasOwn(user, "checks"))
    invalid(
      "checks",
      "Allowed only in approved project or private local configuration.",
      layerFile("user", env, directory),
    );
  if (local.pacing) {
    config.pacing = local.pacing;
    sources.pacing = "local";
  }
  if (local.stall) {
    config.stall = local.stall;
    sources.stall = "local";
  }
  for (const key of [
    "humanWaitReminderMs",
    "humanWaitReminderStagesMs",
    "humanWaitDigestTimes",
  ] as const) {
    if (local[key] !== undefined) {
      Object.assign(config, { [key]: local[key] });
      sources[key] = "local";
    }
  }
  if (local.recovery) {
    config.recovery = local.recovery;
    sources.recovery = "local";
  }
  if (local.workflow) {
    config.workflow = local.workflow;
    sources.workflow = "local";
  }
  if (local.review) {
    config.review = local.review;
    if (local.review.humanPaths) sources["review.humanPaths"] = "local";
    if (local.review.autoMerge) sources["review.autoMerge"] = "local";
  }
  if (local.diagnostics?.guestOutput !== undefined) {
    config.diagnostics = { guestOutput: local.diagnostics.guestOutput };
    sources["diagnostics.guestOutput"] = "local";
  }
  if (local.authNotices) {
    config.authNotices = local.authNotices;
    sources.authNotices = "local";
  }
  if (local.hostChecks) {
    validateLocalHostChecks(local.hostChecks, user, env, directory);
    config.hostChecks = local.hostChecks;
    sources.hostChecks = "local";
  }
  const layers = { user, approved, local };
  if (approved && Object.hasOwn(approved, "research"))
    rejectSharedResearch(layerFile("approved", env, directory));
  for (const field of ["profileResources", "concierge"])
    if (approved && Object.hasOwn(approved, field))
      invalid(
        field,
        privateExecutionSetting,
        layerFile("approved", env, directory),
      );
  if (approved)
    validateActorConfig(
      approved as unknown as Record<string, unknown>,
      false,
      layerFile("approved", env, directory),
    );
  for (const layer of ["user", "approved", "local"] as const) {
    const current = layers[layer];
    if (!current) continue;
    const output = current.language?.output;
    if (output !== undefined) {
      config.language = { output };
      sources["language.output"] = layer;
    }
    if (Object.hasOwn(current, "research")) {
      const settings = parseResearchSettings(
        current.research,
        layerFile(layer, env, directory),
      );
      config.research = { ...config.research, ...settings };
      for (const key of Object.keys(settings))
        sources[`research.${key}`] = layer;
    }
    if (Object.hasOwn(current, "concierge")) {
      const settings = parseConciergeSettings(
        current.concierge,
        layer,
        layerFile(layer, env, directory),
      );
      config.concierge = { ...config.concierge, ...settings };
      for (const key of Object.keys(settings))
        sources[`concierge.${key}`] = layer;
    }
    if (current.actors?.Executor) {
      config.actors = { Executor: current.actors.Executor };
      sources["actors.Executor"] = layer;
    }
    if (current.codex) {
      config.codex = { ...config.codex, ...current.codex };
      for (const key of Object.keys(current.codex))
        sources[`codex.${key}`] = layer;
    }
    if (current.verification) {
      config.verification = current.verification;
      sources.verification = layer;
    }
    if (layer !== "user" && current.commits) {
      config.commits = current.commits;
      sources.commits = layer;
    }
    for (const [role, value] of Object.entries(current.profiles ?? {})) {
      (config.profiles ??= {})[role as ProfileRole] = value;
      sources[`profiles.${role}`] = layer;
    }
    for (const name of PROFILE_NAMES) {
      const limits = current.profileResources?.[name];
      if (!limits) continue;
      for (const field of ["memoryMiB", "cpus"] as const)
        if (limits[field] !== undefined)
          sources[`profileResources.${name}.${field}`] = layer;
      (config.profileResources ??= {})[name] = {
        ...config.profileResources?.[name],
        ...limits,
      };
    }
    for (const [actor, values] of Object.entries(current.egress ?? {})) {
      if (actor === "shell" && directory !== undefined) continue;
      const entries = ((config.egress ??= {})[actor as EgressActor] ??=
        []) as string[];
      const origins = (sources[`egress.${actor}`] ??= []) as Layer[];
      for (const destination of values) {
        if (entries.includes(destination)) continue;
        entries.push(destination);
        origins.push(layer);
      }
    }
    if (layer === "approved" && Object.hasOwn(current, "publish"))
      invalid(
        "publish",
        "This key is disallowed in this layer.",
        layerFile(layer, env, directory),
      );
    if (
      layer === "user" &&
      current.publish &&
      Object.hasOwn(current.publish, "enabled")
    )
      invalid(
        "publish.enabled",
        "Allowed only in private local.json.",
        layerFile(layer, env),
      );
    if (current.publish) {
      config.publish = { ...config.publish, ...current.publish };
      for (const key of Object.keys(current.publish))
        sources[`publish.${key}`] = layer;
    }
    if (layer === "approved" && current.environment)
      invalid(
        "environment",
        "This key is disallowed in this layer.",
        layerFile(layer, env, directory),
      );
    if (current.environment) {
      const environment = (config.environment ??= {});
      if (current.environment.enabled !== undefined) {
        environment.enabled = current.environment.enabled;
        sources["environment.enabled"] = layer;
      }
      if (current.environment.autoBuild !== undefined) {
        environment.autoBuild = current.environment.autoBuild;
        sources["environment.autoBuild"] = layer;
      }
      if (current.environment.mise !== undefined) {
        environment.mise = current.environment.mise;
        sources["environment.mise"] = layer;
      }
      if (current.environment.artifacts !== undefined) {
        environment.artifacts = current.environment.artifacts;
        sources["environment.artifacts"] = layer;
      }
      if (current.environment.allow !== undefined) {
        const entries = (environment.allow ??= []) as string[];
        const origins = (sources["environment.allow"] ??= []) as Layer[];
        for (const destination of current.environment.allow) {
          if (entries.includes(destination)) continue;
          entries.push(destination);
          origins.push(layer);
        }
      }
    }
    for (const key of ["mounts", "volumes", "secrets", "secretEnv"] as const) {
      for (const [name, entry] of Object.entries(current[key] ?? {})) {
        const path = `${key}.${name}`;
        if (Object.hasOwn(sources, path))
          invalid(
            path,
            "A named entry appears in more than one layer.",
            layerFile(layer, env, directory),
          );
        Object.defineProperty((config[key] ??= {}), name, {
          value:
            key === "mounts"
              ? {
                  ...(entry as MountDeclaration),
                  mode: (entry as MountDeclaration).mode ?? "ro",
                }
              : entry,
          enumerable: true,
        });
        sources[path] = layer;
      }
    }
    if (current.claude) {
      const claude = (config.claude ??= {});
      for (const [key, value] of Object.entries(current.claude)) {
        if (key === "apiKey") {
          const target = (claude[key] ??= {}) as Record<string, unknown>;
          for (const [field, entry] of Object.entries(
            value as Record<string, unknown>,
          )) {
            target[field] = entry;
            sources[`claude.apiKey.${field}`] = layer;
          }
        } else if (key === "leakPatterns" || key === "errors") {
          const entries = (claude[key] ??= []) as unknown[];
          const origins = (sources[`claude.${key}`] ??= []) as Layer[];
          for (const entry of value as unknown[]) {
            if (
              entries.some(
                (previous) =>
                  JSON.stringify(previous) === JSON.stringify(entry),
              )
            )
              continue;
            entries.push(entry);
            origins.push(layer);
          }
        } else {
          claude[key] = value;
          sources[`claude.${key}`] = layer;
        }
      }
    }
  }
  const images = new Set<string>();
  const imageIdentities = new Set<string>();
  const services = new Set<string>();
  for (const [name, volume] of Object.entries(config.volumes ?? {})) {
    // Existing images can share a canonical path through aliases, or share
    // the same file through hard links. Definitions can also precede init.
    let image;
    try {
      image = statSync(volume.image, {
        bigint: true,
        throwIfNoEntry: false,
      });
    } catch {
      invalid(
        `volumes.${name}.image`,
        "The volume image path could not be inspected.",
        {
          ...layerFile("user", env),
          next: "Check the configured image path and restore access to its parent directories, then retry.",
        },
      );
    }
    const identity = image && `${image.dev}:${image.ino}`;
    if (
      images.has(volume.image) ||
      (identity !== undefined && imageIdentities.has(identity)) ||
      services.has(volume.keychainService)
    )
      invalid(
        `volumes.${name}`,
        "Volume definitions must have distinct images and Keychain services.",
        layerFile("user", env),
      );
    images.add(volume.image);
    if (identity !== undefined) imageIdentities.add(identity);
    services.add(volume.keychainService);
  }
  const actorHarnesses: LocalActorHarnesses = {
    ...harnesses,
    ...config.actors,
  };
  codexExecutorOptions(config);
  const entries = Object.entries(config.mounts ?? {});
  for (const [index, [name, mount]] of entries.entries()) {
    const path = `mounts.${name}`;
    const fix = layerFile(sources[path] as Layer, env, directory);
    if (
      mount.actors.some(
        (actor) =>
          actorHarnesses[actor as keyof LocalActorHarnesses] !== "claude",
      )
    )
      invalid(
        `${path}.actors`,
        "A mounted actor must use the Claude adapter.",
        fix,
      );
    if (!Object.hasOwn(config.volumes ?? {}, mount.volume))
      invalid(`${path}.volume`, "The referenced volume is undefined.", fix);
    for (const [, previous] of entries.slice(0, index)) {
      if (previous.path === mount.path)
        invalid(`${path}.path`, "Two mounts share a guest path.", fix);
      if (
        mount.env &&
        previous.env === mount.env &&
        previous.actors.some((actor) => mount.actors.includes(actor))
      )
        invalid(
          `${path}.env`,
          "An actor receives the same variable from two mounts.",
          fix,
        );
      if (conflictingClaims(previous, mount))
        invalid(
          `${path}.dir`,
          "A writable directory must belong to a single mount.",
          fix,
        );
    }
  }
  validateSecretGrants(config, sources, actorHarnesses, env, directory);
  const concurrency = config.research?.concurrency ?? 1;
  const standby = config.research?.standby ?? 1;
  const queue = config.research?.queue ?? 4 * concurrency;
  validateResearchStandby(
    standby,
    concurrency,
    // Name the layer that supplied the out-of-range standby value, or the
    // concurrency it is compared with when standby is the default.
    layerFile(
      ((sources["research.standby"] ?? sources["research.concurrency"]) as
        Layer | undefined) ?? "user",
      env,
      directory,
    ),
  );
  const checksProfile = local.checks?.profile ?? approved?.checks?.profile;
  const verificationProfile = config.verification?.profile;
  const verificationSource = sources.verification;
  if (
    !options.allowProfileConflict &&
    typeof verificationSource === "string" &&
    verificationProfile &&
    checksProfile &&
    verificationProfile !== checksProfile
  ) {
    const checksSource = local.checks?.profile ? "local" : "approved";
    const verificationFile = layerFile(verificationSource, env, directory);
    const checksFile = layerFile(checksSource, env, directory);
    const fixVerification =
      verificationSource === "local" && checksSource !== "local";
    invalid(
      fixVerification ? "verification.profile" : "checks.profile",
      `verification.profile (in ${verificationFile.path}) and checks.profile (in ${checksFile.path}) name different profiles. Use one profile for both, or remove one of them.`,
      fixVerification ? verificationFile : checksFile,
    );
  }
  let checks: ResolvedChecks | null;
  try {
    checks = resolveChecks(
      approved?.checks,
      local.checks,
      config.hostChecks,
      targetVerificationProfile({ ...config, checks: approved?.checks }, local),
    );
  } catch (error) {
    if (!(error instanceof VerificationConfigError)) throw error;
    invalid(
      error.key,
      error.hint,
      layerFile(local.checks ? "local" : "approved", env, directory),
    );
  }
  if (checks)
    sources.checks =
      approved?.checks && local.checks
        ? ["approved", "local"]
        : local.checks
          ? "local"
          : "approved";
  return {
    config: {
      ...config,
      ...(checks && { checks }),
      research: { concurrency, standby, queue },
    },
    sources,
    actorHarnesses,
  };
}

export function resolvedChecks(
  loaded: Pick<ReturnType<typeof mergeConfig>, "config">,
): ResolvedChecks | null {
  return loaded.config.checks ?? null;
}

function validateSecretGrants(
  config: Config,
  sources: Record<string, Layer | Layer[]>,
  harnesses: LocalActorHarnesses,
  env: NodeJS.ProcessEnv,
  directory?: string,
) {
  const grantedActors = new Set<SecretActor>();
  const mountedActors = new Set(
    Object.values(config.mounts ?? {}).flatMap((mount) => mount.actors),
  );
  for (const [variable, grant] of Object.entries(config.secretEnv ?? {})) {
    const path = `secretEnv.${variable}`;
    const fix = layerFile(sources[path] as Layer, env, directory);
    if (!Object.hasOwn(config.secrets ?? {}, grant.secret))
      invalid(`${path}.secret`, "The referenced secret source is undefined.", {
        ...fix,
        next: "Use agent-bootstrap config edit to define the source in the user configuration, or correct the grant.",
      });
    if (config.claude?.auth !== "external") {
      const authFix = layerFile(
        (sources["claude.auth"] ?? sources[path]) as Layer,
        env,
        directory,
      );
      invalid(
        "claude.auth",
        "Secret grants require claude.auth set to external.",
        {
          ...authFix,
          next: `Set claude.auth to external or remove the grant. ${authFix.next}`,
        },
      );
    }
    for (const actor of grant.actors) {
      const actorPath = `${path}.actors`;
      if (grantedActors.has(actor))
        invalid(
          actorPath,
          `${actor} can receive one secret variable per run.`,
          fix,
        );
      if (actor !== "Researcher" && harnesses[actor] !== "claude")
        invalid(
          actorPath,
          `${actor} must use the Claude adapter for secret grants.`,
          fix,
        );
      const role = actor === "Executor" ? "Worker" : actor;
      const profile = config.profiles?.[role] ?? "base";
      if (actor !== "Concierge" && profile !== "base") {
        const profilePath = `profiles.${role}`;
        invalid(
          profilePath,
          `${actor} requires the base Alpine profile for secret grants.`,
          layerFile(sources[profilePath] as Layer, env, directory),
        );
      }
      // A user-layer grant may be read by machine-wide commands such as
      // volume init. The local mount is available when a target is selected.
      if (actor === "Concierge" && directory !== undefined) {
        const mounts = Object.entries(config.mounts ?? {});
        const [name, mount] = mounts[0] ?? [];
        const local = layerFile("local", env, directory);
        if (
          mounts.length !== 1 ||
          !name ||
          !mount ||
          mount.mode !== "rw" ||
          mount.actors.length !== 1 ||
          mount.actors[0] !== "Concierge"
        )
          invalid(
            "mounts",
            "A Concierge secret grant requires exactly one declared mount, dedicated to Concierge and writable.",
            {
              ...local,
              next:
                mounts.length === 0
                  ? "Run agent-bootstrap setup --target <path> to prepare the dedicated Concierge volume."
                  : "Use one read-write mount for Concierge in the target's local.json. Remove other mount declarations or remove the Concierge grant, then run agent-bootstrap setup --target <path>.",
            },
          );
        if (mount.env !== undefined)
          invalid(
            `mounts.${name}.env`,
            "The host assigns the Concierge history and settings directory.",
            {
              ...local,
              next: "Remove env from the dedicated Concierge mount in local.json.",
            },
          );
      } else if (actor !== "Concierge" && mountedActors.has(actor))
        invalid(
          actorPath,
          `${actor} has a mount and cannot receive a secret grant.`,
          fix,
        );
      if (config.egress?.[actor]?.length) {
        const egressPath = `egress.${actor}`;
        invalid(
          egressPath,
          `${actor} cannot receive added egress with a secret grant.`,
          layerFile((sources[egressPath] as Layer[])[0]!, env, directory),
        );
      }
      grantedActors.add(actor);
    }
  }
}

export function conflictingClaims(
  left: MountDeclaration,
  right: MountDeclaration,
) {
  return (
    left.volume === right.volume &&
    left.dir === right.dir &&
    (left.mode === "rw" || right.mode === "rw")
  );
}

export function hasConciergeSecret(config: Pick<Config, "secretEnv">) {
  return Object.values(config.secretEnv ?? {}).some((grant) =>
    grant.actors.includes("Concierge"),
  );
}

function localMountClaims(
  directory: string,
  env: NodeJS.ProcessEnv,
  options: ConfigLoadOptions,
) {
  const fix = layerFile("local", env, directory);
  const result = { mounts: [] as MountDeclaration[], conciergeSecret: false };
  let mounts: Record<string, unknown>;
  let secretEnv: unknown;
  try {
    const raw = readPrivateConfig(
      fix.path,
      configRoot(env),
      "$",
      fix,
      undefined,
      {
        cleanupTemporaryFiles: !options.readonly,
      },
    );
    if (raw === undefined) return result;
    const local = record(raw, "$", fix);
    if (local.mounts === undefined) return result;
    mounts = record(local.mounts, "mounts", fix);
    secretEnv = local.secretEnv;
  } catch (error) {
    if (error instanceof ConfigError) return result;
    throw error;
  }
  if (secretEnv !== undefined) {
    try {
      result.conciergeSecret = hasConciergeSecret(
        parseConfig({ version: 1, secretEnv }, "local", fix),
      );
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
    }
  }
  for (const [name, mount] of Object.entries(mounts)) {
    try {
      const local = parseConfig(
        { version: 1, mounts: { [name]: mount } },
        "local",
        fix,
      );
      result.mounts.push(...Object.values(local.mounts ?? {}));
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
    }
  }
  return result;
}

export function loadConfig(
  env = process.env,
  directory?: string,
  harnesses = localActorHarnesses,
  options: ConfigLoadOptions = {},
) {
  const user = readLayer("user", undefined, env, false, options);
  const local = directory
    ? readLayer("local", directory, env, false, options)
    : { version: 1 as const };
  const approved = directory
    ? readApproved(directory, env, options)
    : undefined;
  const merged = mergeConfig(
    user,
    approved?.config,
    local,
    env,
    directory,
    harnesses,
    options,
  );
  if (directory)
    validateProjectMountClaims(merged.config, env, directory, options);
  return {
    ...merged,
    directory,
    user,
    local,
    approved,
  };
}

export function validateProjectMountClaims(
  config: Config,
  env: NodeJS.ProcessEnv,
  directory: string,
  options: ConfigLoadOptions = {},
) {
  const mounts = Object.entries(config.mounts ?? {});
  if (mounts.length) {
    const conciergeSecret = hasConciergeSecret(config);
    for (const project of listProjects(env, options)) {
      const other = projectConfigDirectory(project.name, env);
      if (other === directory) continue;
      const { mounts: claims, conciergeSecret: otherConciergeSecret } =
        localMountClaims(other, env, options);
      for (const [name, mount] of mounts) {
        if (
          (conciergeSecret || otherConciergeSecret) &&
          claims.some((claim) => claim.volume === mount.volume)
        )
          invalid(
            `mounts.${name}.volume`,
            "A Concierge secret-file volume must be dedicated to this target.",
            `Choose a dedicated encrypted volume or remove the volume claim in project ${project.name}, then run agent-bootstrap doctor.`,
          );
        if (claims.some((claim) => conflictingClaims(claim, mount)))
          invalid(
            `mounts.${name}.dir`,
            "A directory with a write grant is also claimed by another project.",
            `Resolve the directory claim in project ${project.name}, then run agent-bootstrap doctor.`,
          );
      }
    }
  }
}
