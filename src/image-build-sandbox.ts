import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  microsandboxListHas,
  reserveMicrosandboxName,
} from "./microsandbox-name.ts";
import { join } from "node:path";
import { SqliteAudit, type AuditInput } from "./audit.ts";
import { EgressGateway, type EgressGatewayOptions } from "./egress-gateway.ts";
import { EgressPolicy, gatewayPolicyDigest } from "./egress-policy.ts";
import { buildEgress } from "./image-recipes.ts";
import { digestNetworkArgs, networkArgs } from "./microsandbox.ts";
import { userStateDirectory } from "./local-orchestrator/claude-config.ts";
import { privateDirectory } from "./volumes/volume.ts";
import { isBunProfile, type ProfileName } from "./sandbox-profiles.ts";
import type { HostGateway } from "./trusted-host.ts";

export function buildSandboxPlan(profile: string, env: NodeJS.ProcessEnv) {
  return {
    egress: "gateway",
    allow: buildEgress(profile),
    auditPath: join(userStateDirectory(env), "builds", "audit.sqlite"),
  };
}

type Run = (
  args: string[],
  timeoutMs: number,
  env?: Record<string, string>,
  signal?: AbortSignal,
) => Promise<string>;

export async function withBuildSandbox<T>({
  profile,
  image,
  digest,
  memoryMiB,
  cpus,
  packageDir,
  smoke = false,
  env,
  home,
  run,
  use,
  openGateway = EgressGateway.open,
  provisioner,
  signal,
}: {
  profile: ProfileName;
  image: string;
  digest: string;
  memoryMiB: number;
  cpus: number;
  packageDir?: string;
  smoke?: boolean;
  env: NodeJS.ProcessEnv;
  home: string;
  run: Run;
  use: (name: string, run: Run) => Promise<T>;
  signal?: AbortSignal;
  openGateway?: (options: EgressGatewayOptions) => Promise<HostGateway>;
  provisioner?: {
    readonly audit: SqliteAudit;
    readonly invocationId: string;
    readonly policy: EgressPolicy;
    readonly inputDirectory: string;
    readonly limits?: EgressGatewayOptions["limits"];
  };
}): Promise<T> {
  signal?.throwIfAborted();
  if (
    provisioner &&
    (!isBunProfile(profile) || smoke || packageDir !== undefined)
  )
    throw new Error("Invalid Provisioner sandbox");
  const plan = provisioner ? undefined : buildSandboxPlan(profile, env);
  if (plan) {
    privateDirectory(userStateDirectory(env));
    privateDirectory(join(userStateDirectory(env), "builds"));
  }
  const policy =
    provisioner?.policy ??
    new EgressPolicy({ allow: smoke ? [] : plan!.allow });
  const audit = provisioner?.audit ?? new SqliteAudit(plan!.auditPath);
  const invocationId = provisioner?.invocationId ?? randomUUID();
  const sandboxId = `bootstrap-${randomUUID()}`;
  const write = (event: Omit<AuditInput, "invocationId">) =>
    audit.append({
      ...event,
      invocationId,
      role: provisioner ? "Provisioner" : "Verification",
    });
  const authorize = (operation: "sandbox.create" | "sandbox.destroy") => {
    write({
      kind: "operation.requested",
      operation,
      ...(operation === "sandbox.create" ? { profile, image: digest } : {}),
    });
    write({ kind: "operation.allowed", operation });
  };
  let gateway: HostGateway | undefined;
  let reservation:
    Awaited<ReturnType<typeof reserveMicrosandboxName>> | undefined;
  let created = false;
  let createUncertain = false;
  let failure: { error: unknown } | undefined;
  let result: T;
  let outcome: "ok" | "failed" = "failed";
  const abort = new AbortController();
  const runSignal = signal
    ? AbortSignal.any([signal, abort.signal])
    : abort.signal;
  // Smoke tests run with no network at all, like task VMs: a gateway with an
  // empty allowlist would quarantine on a browser's startup lookups.
  const gatewayDown = () => !smoke && gateway?.quarantined !== false;
  const ensureAudit = () => {
    runSignal.throwIfAborted();
    if (!audit.isV5Writable || gatewayDown())
      throw new Error("Image build gateway or audit unavailable");
  };

  const remove = async () => {
    try {
      let removalFailure: { error: unknown } | undefined;
      try {
        await run(["rm", "--force", "--label", reservation!.label], 60_000);
      } catch (error) {
        removalFailure = { error };
      }
      if (createUncertain)
        throw new Error("Cannot confirm that the backend create stopped");
      const inventory = await run(["list", "--format", "json"], 15_000);
      if (microsandboxListHas(inventory, sandboxId)) {
        if (removalFailure) throw removalFailure.error;
        throw new Error(
          "The image build sandbox is still present after label removal",
        );
      }
      created = false;
    } catch (error) {
      write({
        kind: "operation.finished",
        operation: "sandbox.destroy",
        outcome: createUncertain ? "interrupted" : "failed",
      });
      throw error;
    }
  };

  const destroy = async () => {
    try {
      authorize("sandbox.destroy");
    } finally {
      // Emergency teardown remains necessary after a failed audit write.
      await remove();
    }
    write({
      kind: "operation.finished",
      operation: "sandbox.destroy",
      outcome: "ok",
    });
  };

  const finish = async () => {
    try {
      if (created) await destroy();
    } finally {
      try {
        if (reservation && !created)
          await rm(reservation.path, { force: true });
      } finally {
        await gateway?.close();
      }
    }
  };

  try {
    write({ kind: "invocation.started" });
    audit.appendExecutionContext({
      executionId: invocationId,
      attributes: {
        purpose: provisioner
          ? "environment"
          : smoke
            ? "image-smoke"
            : "image-build",
      },
    });
    runSignal.throwIfAborted();
    reservation = await reserveMicrosandboxName(home, sandboxId);
    if (!smoke)
      gateway = await openGateway({
        executionId: invocationId,
        sandboxLabel: sandboxId,
        policy,
        audit,
        ...(provisioner?.limits && { limits: provisioner.limits }),
      });
    ensureAudit();
    const passwordEnv = "AGENT_GATEWAY_BUILD_SECRET";
    const args = networkArgs(
      gateway && {
        socksPort: gateway.socksPort,
        dnsPort: gateway.dnsPort,
        username: gateway.username,
        passwordEnv,
      },
    );
    authorize("sandbox.create");
    audit.appendSandboxBinding({
      invocationId,
      sandboxId,
      runtimeKind: "microsandbox",
      netRuleDigest: digestNetworkArgs(args),
      ...(gateway
        ? {
            egressMode: "gateway",
            gatewayPolicyId: policy.policyId,
            gatewayPolicyDigest: gatewayPolicyDigest(policy),
          }
        : { egressMode: "none" }),
    });
    const timer = setInterval(() => {
      if (!audit.isV5Writable || gatewayDown()) abort.abort();
    }, 25);
    try {
      ensureAudit();
      const password = gateway?.password;
      if (gateway && !/^[\x21-\x7e]{1,255}$/.test(password ?? ""))
        throw new Error("Image build gateway credential unavailable");
      ensureAudit();
      created = true; // A failing backend may still have created the VM.
      try {
        await run(
          [
            "create",
            "--name",
            sandboxId,
            "--label",
            `agent-bootstrap-invocation=${invocationId}`,
            "--label",
            reservation.label,
            "--pull",
            "never",
            ...args,
            "--memory",
            `${memoryMiB}M`,
            "--cpus",
            String(cpus),
            "--max-duration",
            "900s",
            ...(provisioner
              ? [
                  "--copy-dir",
                  `${provisioner.inputDirectory}:/tmp/environment-input`,
                ]
              : []),
            ...(packageDir ? ["--copy-dir", `${packageDir}:/tmp/pkgs`] : []),
            image,
          ],
          300_000,
          password === undefined ? {} : { [passwordEnv]: password },
          runSignal,
        );
      } catch (error) {
        const result = error as {
          name?: unknown;
          killed?: unknown;
          code?: unknown;
          exitCode?: unknown;
        } | null;
        // A numeric nonzero exit establishes that the CLI stopped normally.
        // Aborts, timeouts, and transport failures have no such evidence.
        const exitCode = result?.exitCode ?? result?.code;
        createUncertain =
          result?.name === "AbortError" ||
          result?.killed === true ||
          typeof exitCode !== "number" ||
          !Number.isInteger(exitCode) ||
          exitCode <= 0;
        try {
          write({
            kind: "operation.finished",
            operation: "sandbox.create",
            outcome: "failed",
          });
        } catch {
          // Preserve the original create error if the audit became unwritable.
        }
        throw error;
      }
      ensureAudit();
      write({
        kind: "operation.finished",
        operation: "sandbox.create",
        outcome: "ok",
      });
      result = await use(sandboxId, async (args, timeout) => {
        ensureAudit();
        const output = await run(args, timeout, undefined, runSignal);
        ensureAudit();
        return output;
      });
      ensureAudit();
      outcome = "ok";
    } finally {
      clearInterval(timer);
    }
  } catch (error) {
    failure = { error };
  }
  try {
    await finish();
  } catch (error) {
    outcome = "failed";
    failure ??= { error };
  }
  try {
    write({ kind: "invocation.finished", outcome });
  } catch (error) {
    failure ??= { error };
  } finally {
    try {
      if (!provisioner) audit.close();
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  return result!;
}
