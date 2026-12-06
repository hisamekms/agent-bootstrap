import {
  CONCIERGE_EVENTS_GUEST,
  CONCIERGE_WATCH_COMMAND,
} from "../concierge-events-guest.ts";
import {
  configRoot,
  layerFile,
  loadConfig,
  missing,
  privatePath,
  projectConfigDirectory,
  projectName,
  projectsRoot,
} from "../config/layers.ts";
import { invalid } from "../config/messages.ts";
import { requireProject, type Project } from "../config/projects.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ClaudeHostPolicy } from "../trusted-host.ts";
import type { ClaudeActor, EffectiveClaudeConfig } from "./claude-config.ts";
import { VolumeError, Volume, privateDirectory } from "../volumes/volume.ts";
import { leaseConciergeVolume } from "../volumes/concierge.ts";

import { SECRET_TOOL_DIRS } from "../secret-file.ts";
import { RESEARCH_MCP_TOOL } from "../research-tool.ts";
import {
  REVIEW_NOTES_GUEST_PATH,
  WORKER_MESSAGE_PATH,
  WORKER_SCOPE_REQUEST_PATH,
} from "../sandbox-runtime.ts";
import { createCredentialScanner } from "./credential-scan.ts";

export const orchestratorMcp = {
  type: "stdio",
  command: "/usr/bin/socat",
  args: ["STDIO", "VSOCK-CONNECT:2:5000"],
} as const;

// S5 containment applies to the Executor shell in secret-file runs.
export const SECRET_EXECUTOR_SHELL = true;

/** Managed settings that turn off auto memory and keep the built-in AGENTS.md
 * plugin (Claude Code 2.1.332) from loading repository files. */
export const CLAUDE_MANAGED_INSTRUCTION_SETTINGS = {
  autoMemoryEnabled: false,
  pluginConfigs: {
    "cc-plugin-agents-md@builtin": {
      options: { instructionFiles: "managed-only" },
    },
  },
} as const;

export function managedClaudeSettings(
  actor: ClaudeActor,
  shell = false,
  mounts: readonly string[] = [],
  auth?: "secret-file",
  commitMessageFileOnly?: true,
  collectTree?: true,
  researchUrl?: string,
) {
  const concierge = actor === "Concierge";
  const researcher = actor === "Researcher";
  const secretFile = auth === "secret-file";
  const toolDirs = Object.values(SECRET_TOOL_DIRS);
  const gitPaths = ["/workspace/.git/config", "/workspace/.git/hooks"];
  const scope = actor === "Executor" ? "/workspace" : "/review";
  const fileTools = ["Read", "Glob", "Grep", "Edit", "Write"];
  const allow = concierge
    ? [
        "mcp__orchestrator",
        ...(secretFile
          ? [
              "Bash",
              `Monitor(${CONCIERGE_WATCH_COMMAND})`,
              ...["Read", "Grep", "Glob"].map((tool) => `${tool}(//repo/**)`),
            ]
          : []),
      ]
    : researcher
      ? ["WebSearch", "WebFetch"]
      : [
          ...fileTools
            .slice(0, actor === "Executor" ? 5 : 3)
            .map((tool) => `${tool}(/${scope}/**)`),
          ...(actor === "Executor"
            ? [`Read(/${REVIEW_NOTES_GUEST_PATH})`]
            : []),
          // A tree-mode Reviewer can read both checkouts.
          ...(actor === "Reviewer"
            ? ["workspace", "workspace-base"].flatMap((directory) =>
                fileTools
                  .slice(0, 3)
                  .map((tool) => `${tool}(//${directory}/**)`),
              )
            : []),
          ...(actor === "Executor" && commitMessageFileOnly
            ? ["Read", "Edit", "Write"].map(
                (tool) => `${tool}(/${WORKER_MESSAGE_PATH})`,
              )
            : []),
          ...(actor === "Executor" && collectTree
            ? ["Read", "Edit", "Write"].map(
                (tool) => `${tool}(/${WORKER_SCOPE_REQUEST_PATH})`,
              )
            : []),
          ...(actor === "Executor" && shell && !mounts.length ? ["Bash"] : []),
          ...(researchUrl ? [RESEARCH_MCP_TOOL] : []),
        ];
  return {
    ...CLAUDE_MANAGED_INSTRUCTION_SETTINGS,
    ...(researcher ? { skipWebFetchPreflight: true } : {}),
    disableAllHooks: true,
    allowManagedMcpServersOnly: true,
    allowedMcpServers: concierge
      ? [{ serverCommand: [orchestratorMcp.command, ...orchestratorMcp.args] }]
      : !researcher && researchUrl
        ? [{ serverUrl: researchUrl }]
        : [],
    allowManagedPermissionRulesOnly: true,
    ...(secretFile
      ? {
          sandbox: {
            enabled: true,
            failIfUnavailable: true,
            allowUnsandboxedCommands: false,
            network: { allowManagedDomainsOnly: true, allowedDomains: [] },
            filesystem: {
              // The CLI talks to sandboxed commands through its temporary directory.
              denyRead: [
                "/run/secrets",
                "/etc/claude-code",
                SECRET_TOOL_DIRS.home,
                SECRET_TOOL_DIRS.config,
                ...(concierge ? mounts : []),
              ],
              allowWrite: [SECRET_TOOL_DIRS.tmp],
              denyWrite: concierge
                ? [
                    "/repo",
                    ...mounts,
                    "/etc/claude-code",
                    CONCIERGE_EVENTS_GUEST,
                  ]
                : gitPaths,
            },
          },
        }
      : {}),
    permissions: {
      disableBypassPermissionsMode: "disable",
      allow,
      deny: [
        ...[
          "/etc/claude-code",
          ...(secretFile
            ? ["/run/secrets", "/proc", "/sys", "/dev", ...toolDirs]
            : []),
          ...mounts,
        ].flatMap((path) =>
          fileTools
            // The pinned CLI also turns Edit and Write deny rules into
            // sandbox write denies. The secret-file Concierge has no Edit or
            // Write tool, and its Bash needs the temporary directory.
            .filter(
              (tool) =>
                !(
                  concierge &&
                  secretFile &&
                  path === SECRET_TOOL_DIRS.tmp &&
                  (tool === "Edit" || tool === "Write")
                ),
            )
            .flatMap((tool) => [`${tool}(/${path})`, `${tool}(/${path}/**)`]),
        ),
        ...(secretFile && !concierge
          ? gitPaths.flatMap((path) =>
              ["Write", "Edit"].flatMap((tool) => [
                `${tool}(/${path})`,
                `${tool}(/${path}/**)`,
              ]),
            )
          : []),
        ...(concierge ? ["Edit", "Write", "NotebookEdit"] : []),
        ...(researcher
          ? [...fileTools, "NotebookEdit", "Bash", "Agent", "Skill"]
          : concierge && secretFile
            ? ["WebFetch", "WebSearch", "Agent", "Skill"]
            : concierge || mounts.length
              ? ["Bash", "WebFetch", "WebSearch", "Agent", "Skill"]
              : secretFile
                ? ["WebFetch", "WebSearch", "Agent", "Skill"]
                : []),
      ],
    },
  };
}

export function createClaudePolicy(
  effective: EffectiveClaudeConfig,
  state: string,
  note: (message: string) => void,
  project?: Pick<Project, "id" | "identity" | "name">,
  env = process.env,
): ClaudeHostPolicy {
  const config = structuredClone(effective.config);
  const scan = createCredentialScanner(effective, state, note);
  function checkedVolume(
    mount: Parameters<NonNullable<ClaudeHostPolicy["beginMount"]>>[0],
    holder: Parameters<NonNullable<ClaudeHostPolicy["beginMount"]>>[1],
    secretVariable?: string,
  ) {
    const definition = config.volumes?.[mount.volume];
    if (!definition)
      throw new VolumeError(
        "config-invalid",
        `Mount "${mount.name}"`,
        "The mount's volume is undefined.",
        "Define the volume or update the mount declaration, then restart the launcher.",
      );
    const changed = (): never =>
      invalid(
        `mounts.${mount.name}`,
        "The registered project or mount grant changed before launch.",
        "Restart the launcher to load the current configuration.",
      );
    let ensureOwnership: (() => void) | undefined;
    if (project) {
      const directory = projectConfigDirectory(project.name, env);
      const root = projectsRoot(env);
      const version = (path: string) => {
        const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        return info
          ? `${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}:${info.size}`
          : undefined;
      };
      const registryVersion = version(root);
      let names: string[];
      try {
        privatePath(root, configRoot(env));
        names = readdirSync(root).filter((name) => projectName.test(name));
      } catch (error) {
        if (!missing(error)) throw error;
        names = [];
      }
      const paths = [
        layerFile("user", env).path,
        ...names.flatMap((name) => {
          const projectDirectory = projectConfigDirectory(name, env);
          return [
            join(projectDirectory, "project.json"),
            layerFile("local", env, projectDirectory).path,
          ];
        }),
      ];
      // Include other projects' claim files in the snapshot. While a
      // lease waits, another project can claim the same directory.
      const versions = paths.map(version);
      const current = loadConfig(env, directory).config;
      const declaration = current.mounts?.[mount.name];
      const currentVolume = current.volumes?.[mount.volume];
      if (
        !declaration ||
        !currentVolume ||
        declaration.volume !== mount.volume ||
        declaration.dir !== mount.dir ||
        declaration.path !== mount.path ||
        declaration.env !== mount.env ||
        (holder !== "operator shell" &&
          (declaration.mode !== mount.mode ||
            !declaration.actors.includes(holder))) ||
        currentVolume.image !== definition.image ||
        currentVolume.keychainService !== definition.keychainService ||
        (secretVariable !== undefined &&
          (Object.keys(current.mounts ?? {}).length !== 1 ||
            declaration.actors.length !== 1 ||
            current.secretEnv?.[secretVariable]?.actors.includes(
              "Concierge",
            ) !== true ||
            JSON.stringify(current.secretEnv[secretVariable]) !==
              JSON.stringify(config.secretEnv?.[secretVariable])))
      )
        changed();
      ensureOwnership = () => {
        const registered = requireProject(project.name, env);
        if (
          registered.id !== project.id ||
          registered.identity !== project.identity ||
          version(root) !== registryVersion ||
          paths.some((path, index) => version(path) !== versions[index])
        )
          changed();
      };
      ensureOwnership();
    }
    const volume = new Volume(definition, state, undefined, {
      volume: mount.volume,
      mount: mount.name,
    });
    return { volume, ensureOwnership };
  }
  return {
    auth: effective.auth,
    mounts: config.mounts,
    secretEnv: config.secretEnv,
    egress: config.egress,
    scan,
    errors: effective.errors,
    managedSettings(
      actor,
      shell,
      mounts,
      auth,
      commitMessageFileOnly,
      collectTree,
      researchUrl,
    ) {
      const dir = join(state, "claude-policy");
      privateDirectory(dir);
      const content = JSON.stringify(
        managedClaudeSettings(
          actor,
          shell,
          mounts,
          auth,
          commitMessageFileOnly,
          collectTree,
          researchUrl,
        ),
      );
      if (researchUrl) {
        const path = join(dir, `research-${randomUUID()}.json`);
        writeFileSync(path, content, { mode: 0o600, flag: "wx" });
        return { path, close: () => rmSync(path, { force: true }) };
      }
      const digest = createHash("sha256").update(content).digest("hex");
      const path = join(dir, `managed-${digest}.json`);
      // Publish only a complete file; concurrent runs may share the same policy.
      const temp = join(dir, randomUUID());
      writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
      try {
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
      return path;
    },
    async beginConciergeMount(mount, variable, ensureAudit, deadline) {
      const { volume, ensureOwnership } = checkedVolume(
        mount,
        "Concierge",
        variable,
      );
      const lease = await leaseConciergeVolume(volume, mount.dir, {
        ensureAudit,
        deadline,
        scanner: scan,
        ...(ensureOwnership && { ensureOwnership }),
      });
      return {
        ...lease,
        directory: () => {
          ensureAudit();
          ensureOwnership?.();
          return lease.directory;
        },
      };
    },
    async beginMount(mount, holder, ensureAudit, deadline) {
      const { volume, ensureOwnership } = checkedVolume(mount, holder);
      const lease = await volume.acquire(
        mount.dir,
        mount.mode ?? "ro",
        holder,
        ensureAudit,
        deadline,
        ensureOwnership,
      );
      return {
        directory: () => {
          ensureAudit();
          ensureOwnership?.();
          return volume.directory(mount.dir, holder === "operator shell");
        },
        prepare: lease.prepare,
        ready: lease.ready,
        finish: lease.release,
        quarantine: lease.quarantine,
      };
    },
    note,
  };
}
