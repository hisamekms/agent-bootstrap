import { createHash } from "node:crypto";
import { join } from "node:path";
import { SqliteAudit, auditSchemaVersion } from "../audit.ts";
import { loadConfig, userStateDirectory } from "../config/layers.ts";
import { requireMsbHome } from "../config/msb-home.ts";
import { ALPINE_3_23 } from "../image-recipes.ts";
import { loadClaudeConfig } from "../local-orchestrator/claude-config.ts";
import { secretTestFacts } from "../local-orchestrator/secret-test-record.ts";
import { orchestratorSchemaVersion } from "../local-orchestrator/store.ts";
import { resolveTarget } from "../local-orchestrator/target.ts";
import { parseWorkplaceArgs } from "../local-orchestrator/workplace.ts";
import { loadWorkplaceAssets } from "../operator-ui/assets.ts";
import { profileCatalog } from "../profile-lock.ts";
import { Volume } from "../volumes/volume.ts";
import { doctor, msb, readLock, type Host } from "./prerequisites.ts";

export { systemHost } from "./prerequisites.ts";
export { runSecretTest } from "../local-orchestrator/secret-test.ts";
export { VmJobBusyError } from "../local-orchestrator/vm-job.ts";

export const workplaceSchemaVersions = {
  state: orchestratorSchemaVersion,
  audit: auditSchemaVersion,
};

export async function inspectWorkplaceCandidate(
  root: string,
  host: Host,
  args: readonly string[],
  artifacts: boolean,
) {
  const flags = parseWorkplaceArgs(args);
  const target = await resolveTarget(flags.target, root, host.env, {
    readonly: true,
  });
  const readConfig = () =>
    loadConfig(host.env, target.configDirectory, host.actorHarnesses, {
      readonly: true,
    });
  const layers = readConfig();
  // Private config contains credential references. Keep the binding in memory.
  const binding = (value: typeof layers) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const configuration = binding(layers);
  const effective = loadClaudeConfig(
    host.env,
    target.configDirectory,
    flags.claudeAuth,
    layers,
  );
  const home = await requireMsbHome(host.env, layers.user);
  const lock = await readLock(root);
  const profiles = profileCatalog(
    ALPINE_3_23.reference,
    lock,
    effective.config.profileResources,
  );
  const checks = artifacts
    ? await doctor(root, host, flags.target, true, flags.claudeAuth, {
        workplaceUpdate: true,
      })
    : undefined;
  if (checks?.first) return { failure: checks.first.id } as const;
  if (artifacts) {
    if (flags.devBridge) await loadWorkplaceAssets();
    const audit = new SqliteAudit(join(target.directory, "audit.sqlite"), {
      readonly: true,
    });
    audit.close();
  }
  const facts = secretTestFacts(
    effective.config,
    userStateDirectory(host.env),
    profiles.get("base").image,
    profiles.has("concierge") ? profiles.get("concierge") : undefined,
  );
  if (configuration !== binding(readConfig()))
    throw new Error("workplace-config-changed");
  return {
    project: target.project.id,
    directory: target.directory,
    configuration,
    home,
    volumes: effective.config.volumes ?? {},
    required: [
      ...new Set(
        facts.filter(({ passed }) => !passed).map(({ variable }) => variable),
      ),
    ],
  } as const;
}

export async function verifyStoppedWorkplace(
  host: Host,
  home: string,
  volumes: NonNullable<ReturnType<typeof loadConfig>["config"]["volumes"]>,
) {
  const inventory = await msb(host, home, ["ls", "--format", "json"], 5000);
  if (inventory.code !== 0)
    throw new Error("workplace-vm-inventory-unavailable");
  const rows: unknown = JSON.parse(inventory.stdout);
  if (!Array.isArray(rows))
    throw new Error("workplace-vm-inventory-unavailable");
  if (rows.length) throw new Error("workplace-vms-remain");
  for (const volume of Object.values(volumes)) {
    const status = new Volume(volume, userStateDirectory(host.env)).status({
      readonly: true,
    });
    if (status.active || status.mounted || status.quarantine || status.stale)
      throw new Error("workplace-volume-leases-remain");
  }
}
