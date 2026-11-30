// Real-VM smoke for the verification step wrapper. It runs one VM at a time
// with the pinned profile images, no credentials and no network grant.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteAudit } from "../../src/audit.ts";
import { resolveMsbHome } from "../../src/config/msb-home.ts";
import { EgressGateway } from "../../src/egress-gateway.ts";
import { LocalGitIntegration } from "../../src/git-integration.ts";
import { configuredVerification } from "../../src/local-orchestrator/verification.ts";
import {
  selectVerificationSteps,
  verificationStepCommand,
  verificationStepResults,
  type VerificationStep,
} from "../../src/local-orchestrator/verification-steps.ts";
import { MicrosandboxRuntime } from "../../src/microsandbox.ts";
import { MISE_MSB, offlineMiseEnv } from "../../src/mise-tools.ts";
import { systemHost } from "../../src/onboarding/prerequisites.ts";
import {
  parseProfileLock,
  profileCatalog,
  PROFILE_LOCK_PATH,
} from "../../src/profile-lock.ts";
import { VERIFICATION_LIFETIME_GRACE_MS } from "../../src/sandbox-runtime.ts";
import type { ProfileName } from "../../src/sandbox-profiles.ts";
import { TrustedHost } from "../../src/trusted-host.ts";

const sh = (script: string) => ["/bin/sh", "-c", script];
const pidFile = "/tmp/verification-steps-smoke.pid";

// Each case is one VM. Statuses list every declared step in order.
const cases: {
  name: string;
  steps: VerificationStep[];
  statuses: string[];
  review: "pass" | "revise" | "concern";
  exitCodes?: (number | undefined)[];
  tail?: RegExp;
}[] = [
  {
    name: "pass-skip-cleanup",
    steps: [
      {
        name: "identity",
        // All four real, effective, saved and filesystem IDs must be 1000.
        argv: sh(
          [
            "grep -Eq '^Uid:[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000$' /proc/self/status",
            "grep -Eq '^Gid:[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000[[:space:]]+1000$' /proc/self/status",
            // su keeps the account's own group; setpriv clears the list.
            "grep -Eq '^Groups:([[:space:]]+1000)*[[:space:]]*$' /proc/self/status",
            "grep -Eq '^NoNewPrivs:[[:space:]]+1$' /proc/self/status",
            "test -w .",
          ].join(" && "),
        ),
      },
      {
        name: "leave-process",
        // A detached process must not survive into the next step.
        argv: sh(
          `setsid sleep 300 </dev/null >/dev/null 2>&1 & echo $! > ${pidFile}; echo shared > shared.txt`,
        ),
      },
      {
        name: "after-cleanup",
        argv: sh(
          `pid=$(cat ${pidFile}) && test -n "$pid" && ! kill -0 "$pid" 2>/dev/null && test "$(cat shared.txt)" = shared`,
        ),
      },
      {
        name: "model",
        argv: sh("echo should-not-run; exit 3"),
        triggers: ["model/"],
      },
    ],
    statuses: ["passed", "passed", "passed", "skipped"],
    review: "pass",
  },
  {
    // Output is kept only for a failing step, so fail to record the IDs.
    name: "identity-evidence",
    steps: [
      {
        name: "show",
        argv: sh(
          "grep -E '^(Uid|Gid|Groups|NoNewPrivs):' /proc/self/status; id; exit 1",
        ),
      },
    ],
    statuses: ["failed"],
    exitCodes: [1],
    review: "revise",
    tail: /Uid:\t1000\t1000\t1000\t1000\n/,
  },
  {
    name: "failure",
    steps: [
      { name: "first", argv: sh("true") },
      {
        name: "broken",
        argv: sh("echo smoke-failure-marker; exit 7"),
        triggers: ["docs/"],
      },
      { name: "later", argv: sh("echo should-not-run") },
    ],
    statuses: ["passed", "failed", "not-run"],
    exitCodes: [0, 7, undefined],
    review: "revise",
    tail: /smoke-failure-marker/,
  },
  {
    name: "timeout-fractional",
    steps: [
      { name: "first", argv: sh("true") },
      {
        name: "slow",
        argv: sh("echo smoke-timeout-marker; sleep 30"),
        timeoutMs: 1500,
      },
      { name: "later", argv: sh("echo should-not-run") },
    ],
    statuses: ["passed", "timed-out", "not-run"],
    exitCodes: [0, 137, undefined],
    review: "concern",
    tail: /smoke-timeout-marker/,
  },
  {
    name: "timeout-integer",
    steps: [
      {
        name: "slow",
        argv: sh("echo smoke-timeout-marker; sleep 30"),
        timeoutMs: 2000,
      },
      { name: "later", argv: sh("echo should-not-run") },
    ],
    statuses: ["timed-out", "not-run"],
    exitCodes: [137, undefined],
    review: "concern",
    tail: /smoke-timeout-marker/,
  },
];

function git(cwd: string, ...args: string[]) {
  return execFileSync("/usr/bin/git", args, {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "smoke",
      GIT_AUTHOR_EMAIL: "smoke@example.invalid",
      GIT_COMMITTER_NAME: "smoke",
      GIT_COMMITTER_EMAIL: "smoke@example.invalid",
    },
  })
    .toString()
    .trim();
}

async function main(args: string[]) {
  const profiles = args.length ? args : ["base", "bun-glibc"];
  const bootstrapRoot = join(dirname(fileURLToPath(import.meta.url)), "../..");
  const lock = parseProfileLock(
    await readFile(join(bootstrapRoot, PROFILE_LOCK_PATH), "utf8"),
  );
  assert.ok(lock.base);
  const env = process.env;
  const home = await resolveMsbHome(env, {});
  assert.ok("path" in home);
  const msb = await systemHost.command(
    "mise",
    [...MISE_MSB.slice(0, -1), "/usr/bin/which", "msb"],
    { ...offlineMiseEnv(env), MSB_HOME: home.path },
    10_000,
  );
  assert.equal(msb.code, 0, "Resolve the pinned Microsandbox binary offline.");

  const local = join(bootstrapRoot, ".local");
  await mkdir(local, { mode: 0o700, recursive: true });
  const root = await mkdtemp(join(local, "verification-steps-smoke-"));
  // A disposable repository: the candidate changes docs/ only.
  const work = join(root, "work");
  await mkdir(join(work, "model"), { recursive: true });
  await mkdir(join(work, "docs"), { recursive: true });
  git(root, "init", "-q", "-b", "main", work);
  await writeFile(join(work, "model", "spec.txt"), "model\n");
  await writeFile(join(work, "docs", "a.md"), "base\n");
  git(work, "add", "model/spec.txt", "docs/a.md");
  git(work, "commit", "-q", "-m", "base");
  const base = git(work, "rev-parse", "HEAD");
  await writeFile(join(work, "docs", "a.md"), "candidate\n");
  git(work, "commit", "-q", "-am", "candidate");
  const candidate = git(work, "rev-parse", "HEAD");
  const repository = join(root, "repository.git");
  // A private bare copy without remotes, as the orchestrator keeps it.
  git(root, "init", "-q", "--bare", repository);
  git(
    repository,
    "fetch",
    "-q",
    "--no-tags",
    work,
    `${candidate}:refs/heads/main`,
  );
  git(repository, "update-ref", "refs/heads/main", base);

  const audit = new SqliteAudit(join(root, "audit.sqlite"));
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
  const integration = new LocalGitIntegration({
    binary: "/usr/bin/git",
    repository,
    branch: "main",
    stagingRoot: join(root, "git"),
  });
  const changes = await integration.candidateChanges(base, candidate);
  const results: unknown[] = [];
  let failed = false;
  try {
    for (const profile of profiles as ProfileName[]) {
      for (const smoke of cases) {
        const verification = configuredVerification({
          profile,
          timeoutMs: 120_000,
          steps: smoke.steps,
        });
        const selection = selectVerificationSteps(smoke.steps, changes);
        const { command, files } = verificationStepCommand(
          verification.command,
          smoke.steps,
          selection,
        );
        const workspace = await integration.prepareWorkspace({
          base: candidate,
        });
        const started = Date.now();
        try {
          const run = await host.runVerification(
            {
              sandbox: {
                profile,
                maxLifetimeMs: Math.max(
                  300_000,
                  command.timeoutMs + VERIFICATION_LIFETIME_GRACE_MS,
                ),
                readOnlyFiles: files,
                repository: { gitDir: workspace.gitDir, tree: workspace.tree },
              },
              command,
              captureFailureTail: true,
            },
            randomUUID(),
          );
          const stepResults = verificationStepResults(
            selection,
            run.outcome === "ok" || run.outcome === "timed-out"
              ? run.response
              : undefined,
            run.outcome === "timed-out",
          );
          const tail = run.failureTail
            ? Buffer.from(run.failureTail).toString()
            : undefined;
          const summary = {
            profile,
            case: smoke.name,
            outcome: run.outcome,
            ...(run.code && { code: run.code }),
            review: stepResults.review,
            steps: stepResults.steps.map((step) => ({
              name: step.name,
              status: step.status,
              ...("exitCode" in step && { exitCode: step.exitCode }),
              ...("durationMs" in step && { durationMs: step.durationMs }),
            })),
            wallMs: Date.now() - started,
            ...(tail && { tailBytes: tail.length }),
          };
          console.log(JSON.stringify(summary));
          if (smoke.name === "identity-evidence" && tail)
            console.log(tail.replace(/^\0T/, ""));
          results.push(summary);
          try {
            assert.equal(run.outcome, "ok");
            assert.equal(stepResults.review, smoke.review);
            assert.deepEqual(
              stepResults.steps.map(({ status }) => status),
              smoke.statuses,
            );
            if (smoke.exitCodes)
              assert.deepEqual(
                stepResults.steps.map((step) =>
                  "exitCode" in step ? step.exitCode : undefined,
                ),
                smoke.exitCodes,
              );
            if (smoke.tail) {
              assert.match(tail ?? "", smoke.tail);
              assert.doesNotMatch(tail ?? "", /should-not-run/);
            } else assert.equal(tail, undefined);
          } catch (error) {
            failed = true;
            console.error(`FAILED ${profile} ${smoke.name}:`, error);
            if (tail) console.error(tail);
          }
        } finally {
          await integration.cleanupWorkspace(workspace.directory);
        }
      }
    }
  } finally {
    audit.close();
    await rm(join(root, "sandboxes"), { recursive: true, force: true });
  }
  console.log(
    failed ? "Smoke failed." : "All verification step smokes passed.",
  );
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.main) await main(process.argv.slice(2));
