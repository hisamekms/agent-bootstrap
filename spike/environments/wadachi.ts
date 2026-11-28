import { VERIFICATION_LIFETIME_GRACE_MS } from "../../src/sandbox-runtime.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { SqliteAudit } from "../../src/audit.ts";
import { resolveMsbHome } from "../../src/config/msb-home.ts";
import { EgressGateway } from "../../src/egress-gateway.ts";
import { artifactDestination } from "../../src/environments/layer-config.ts";
import {
  planEnvironment,
  shellQuote,
  toolsGuestDirectory,
} from "../../src/environments/layers.ts";
import { EnvironmentStore } from "../../src/environments/store.ts";
import { LocalGitIntegration } from "../../src/git-integration.ts";
import { taskEnvironment } from "../../src/local-orchestrator/task-environment.ts";
import { resolveTarget } from "../../src/local-orchestrator/target.ts";
import { configuredVerification } from "../../src/local-orchestrator/verification.ts";
import { MicrosandboxRuntime } from "../../src/microsandbox.ts";
import { MISE_MSB, offlineMiseEnv } from "../../src/mise-tools.ts";
import {
  buildEnvironment,
  environmentBuildConfig,
} from "../../src/onboarding/environment.ts";
import { systemHost } from "../../src/onboarding/prerequisites.ts";
import {
  parseProfileLock,
  profileCatalog,
  PROFILE_LOCK_PATH,
} from "../../src/profile-lock.ts";
import { TrustedHost } from "../../src/trusted-host.ts";

const version = "temurin-27.0.1.1+4";
const archivePin =
  "8ac8488422c30d552735bae11b92a2d014d8e02e8608702acc08f9a2d8a9abb2";
const jarPath = "apalache/lib/apalache.jar";
const jarPin =
  "e5223915507b65cc5f1638bd037ede60f8a4fc1644aff46355779f9b05df9262";
const destination = "$HOME/.quint/apalache-dist-0.62.4";

async function main(args: string[]) {
  const [path, allow] = args;
  assert.ok(
    path && allow === "--allow-network" && args.length === 2,
    "Usage: bun spike/environments/wadachi.ts <registered wadachi checkout> --allow-network",
  );
  const target = await resolveTarget(path);
  const { bootstrapRoot, project, env } = target;
  const config = environmentBuildConfig(target, systemHost);
  const settings = config.environment;
  assert.ok(
    settings?.enabled && settings.mise?.tools.includes("java"),
    "Enable environment delivery and allow java in the target's private config.",
  );
  const apalache = settings.artifacts?.find(({ name }) => name === "apalache");
  assert.ok(
    apalache?.sha256 === archivePin &&
      apalache.dest === destination &&
      apalache.verify.some(
        ({ path, sha256 }) => path === jarPath && sha256 === jarPin,
      ),
    "Configure the pinned Apalache artifact for wadachi.",
  );
  const lock = parseProfileLock(
    await readFile(join(bootstrapRoot, PROFILE_LOCK_PATH), "utf8"),
  );
  const profileName = "bun-glibc";
  const profile = lock.profiles[profileName];
  assert.ok(lock.base && profile, "Prepare the pinned bun-glibc profile.");
  const tree = await LocalGitIntegration.committedTree(project.identity);
  const plan = await planEnvironment(
    tree,
    profile.image.slice(-64),
    settings,
    profileName,
  );
  assert.ok(
    plan.bun &&
      plan.layers.some(
        ({ layer }) =>
          layer.kind === "mise" && layer.selections.java === version,
      ),
  );
  assert.ok(plan.skipped.includes("microsandbox"));
  const store = new EnvironmentStore(project.id, env);
  const home = await resolveMsbHome(env, config);
  assert.ok("path" in home);
  const msb = await systemHost.command(
    "mise",
    [...MISE_MSB.slice(0, -1), "/usr/bin/which", "msb"],
    {
      ...offlineMiseEnv(env),
      MSB_HOME: home.path,
    },
    10_000,
  );
  assert.equal(msb.code, 0, "Resolve the pinned Microsandbox binary offline.");

  const local = join(bootstrapRoot, ".local");
  await mkdir(local, { mode: 0o700, recursive: true });
  const root = await mkdtemp(join(local, "wadachi-environment-"));
  const auditPath = join(root, "audit.sqlite");
  console.log(
    JSON.stringify({ auditPath, commit: tree.commit, key: plan.key }),
  );
  const audit = new SqliteAudit(auditPath);
  const catalog = profileCatalog(lock.base, lock);
  const runtime = new MicrosandboxRuntime({
    binary: msb.stdout.trim(),
    home: home.path,
    profiles: catalog,
    stagingRoot: join(root, "sandboxes"),
  });
  const host = new TrustedHost(audit, runtime, catalog, {
    config: {
      audit: { mode: "required" },
      telemetry: {
        enabled: false,
        traceSamplingRatio: 0,
        resourceSamplingIntervalMs: 1000,
      },
    },
    gatewayFactory: EgressGateway.open,
  });
  try {
    const unlock = store.tryLockBuild();
    assert.ok(unlock, "Wait for the target's active environment build.");
    const result = await buildEnvironment(target, profile, systemHost, {
      store,
      tree,
      config,
      showResponsibility: console.error,
    }).finally(unlock);
    console.log(JSON.stringify(result));
    const executionId = randomUUID();
    const ensure = taskEnvironment(
      {
        profile,
        layers: settings,
        allow: settings.allow ?? [],
        requireAudit: host.requireTaskEnvironmentAudit.bind(host),
        host: {
          env,
          store,
          async run() {
            throw new Error("Verification must use cached layers");
          },
        },
      },
      {
        recordTaskEnvironment: (_id, event) =>
          console.log(JSON.stringify(event)),
      },
      project.identity,
    );
    const held = await ensure({
      role: "Verification",
      profile: profileName,
      commit: tree.commit,
      executionId,
    });
    // Use a private bare copy, as the orchestrator does, never the checkout.
    const repository = join(root, "repository.git");
    execFileSync("/usr/bin/git", ["init", "--bare", "-q", repository]);
    execFileSync("/usr/bin/git", [
      "-C",
      repository,
      "fetch",
      "-q",
      "--no-tags",
      project.identity,
      `${tree.commit}:refs/heads/main`,
    ]);
    const git = new LocalGitIntegration({
      binary: "/usr/bin/git",
      repository,
      branch: "main",
      stagingRoot: join(root, "git"),
    });
    try {
      const workspace = await git.prepareWorkspace({ base: tree.commit });
      try {
        const { command } = configuredVerification({
          profile: profileName,
          timeoutMs: 1_800_000,
          argv: [
            "/bin/sh",
            "-ec",
            [
              `test "$(command -v java)" = ${shellQuote(`${toolsGuestDirectory}/tools/java/${version}/bin/java`)}`,
              "java -version",
              'export QUINT_HOME="$HOME/.quint"',
              `cache="$HOME"/${shellQuote(artifactDestination(destination))}`,
              'test -x "$cache/apalache/bin/apalache-mc"',
              `printf '%s  %s\\n' '${jarPin}' "$cache/${jarPath}" | sha256sum -c -`,
              // apalache-mc adds -Xmx4096m without JVM_ARGS, too large for 2 GiB.
              "export JVM_ARGS=-Xmx768m",
              "bun verify",
              // bmc:quint is outside bun verify and is the step that needs glibc.
              "exec bun run bmc:quint:run",
            ].join("\n"),
          ],
        });
        const result = await host.runVerification(
          {
            sandbox: {
              profile: profileName,
              // Match the product: without this the backend default (120 s) ends the VM.
              maxLifetimeMs: command.timeoutMs + VERIFICATION_LIFETIME_GRACE_MS,
              repository: { gitDir: workspace.gitDir, tree: workspace.tree },
              environment: held.environment,
            },
            command,
            captureFailureTail: true,
          },
          executionId,
        );
        if (result.failureTail)
          console.error(Buffer.from(result.failureTail).toString());
        assert.equal(result.outcome, "ok", result.code);
        assert.ok(result.response);
        assert.equal(
          JSON.parse(Buffer.from(result.response).toString()).review,
          "pass",
        );
        console.log("Wadachi Java and Apalache passed offline Verification.");
      } finally {
        await git.cleanupWorkspace(workspace.directory);
      }
    } finally {
      held.release();
    }
  } finally {
    audit.close();
    await rm(join(root, "sandboxes"), { recursive: true, force: true });
  }
}

if (import.meta.main) await main(process.argv.slice(2));
