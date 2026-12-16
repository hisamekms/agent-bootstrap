import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { seed } from "../spike/m3/integration-smoke.ts";
import { SqliteAudit } from "../src/audit.ts";
import type { EgressPolicy } from "../src/egress-policy.ts";
import { writeWorkspaceTar } from "../src/oci-image.ts";
import { EXECUTOR_PROGRESS_PATH } from "../src/local-orchestrator/feedback-bundle.ts";
import { LocalGitIntegration } from "../src/git-integration.ts";
import { IntegrationJournal } from "../src/integration-journal.ts";
import {
  ReviewedIntegration,
  WorkerCheckpointSaved,
  WorkerNoChangesError,
} from "../src/reviewed-integration.ts";
import {
  parseExecutorQuestion,
  QUESTION_MAX_BYTES,
  validateExecutorQuestion,
} from "../src/local-orchestrator/question-schema.ts";
import {
  NOTE_LIMIT_BYTES,
  SandboxRuntimeError,
  VERIFICATION_FAILURE_VERDICT,
  VERIFICATION_TAIL_PATH,
  type SandboxRuntime,
} from "../src/sandbox-runtime.ts";
import { ProfileCatalog } from "../src/sandbox-profiles.ts";
import { HostAuditError, TrustedHost } from "../src/trusted-host.ts";
import { fakeGateway } from "./fake-gateway.ts";
import { configuredVerification } from "../src/local-orchestrator/verification.ts";
import { ClaudeRunError } from "../src/local-orchestrator/claude-errors.ts";
import { verificationStepsVersion } from "../src/verification-output.ts";
import {
  assignedReviewCriteria,
  incompleteReviewAnswerFacts,
  REVIEW_ANSWER_LIMIT_BYTES,
  REVIEW_ASSESSMENT_LIMIT_BYTES,
} from "../src/local-orchestrator/review-criteria.ts";

const profiles = new ProfileCatalog({
  base: { image: `fixture.invalid/alpine@sha256:${"a".repeat(64)}` },
});

async function fixture(
  t: { after(fn: () => Promise<void>): void },
  audited = false,
) {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "bootstrap-integration-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "repo.git");
  const journalDir = join(root, "events");
  await mkdir(repository, { mode: 0o700 });
  await mkdir(journalDir, { mode: 0o700 });
  seed(repository);
  const config = {
    binary: "/usr/bin/git",
    repository,
    stagingRoot: join(root, "worktrees"),
    branch: "main",
  };
  const git = new LocalGitIntegration(config);
  const audit = new SqliteAudit(join(root, "audit.sqlite"));
  t.after(async () => {
    audit.close();
  });
  const calls: string[] = [];
  const policies: EgressPolicy[] = [];
  const changed = Buffer.from("hello from Worker\n");
  const digest = "a".repeat(64);
  const runtime: SandboxRuntime = {
    async create(spec) {
      const id = randomUUID();
      if (spec.readOnlyFiles?.length) {
        assert.equal(spec.files, undefined);
        assert.equal(spec.readOnlyFiles[0]?.path, "candidate.diff");
        assert.deepEqual(spec.readOnlyFiles[1]?.bytes, changed);
      } else {
        assert.equal(spec.files?.[0]?.path, "hello.txt");
      }
      return { id };
    },
    async createBound(spec, id) {
      await runtime.create(spec);
      return { id, netRuleDigest: digest };
    },
    netRuleDigest: () => digest,
    async exec(_handle, command) {
      const entry = command.argv[0];
      assert.ok(entry);
      calls.push(entry);
      return {
        status: "exited",
        exitCode: 0,
        stdout: Buffer.from(
          entry === "worker"
            ? '{"tool":"collect"}'
            : entry === "revise"
              ? '{"review":"revise"}'
              : '{"review":"pass"}',
        ),
        stderr: new Uint8Array(),
      };
    },
    async collect() {
      return { files: [{ path: "hello.txt", bytes: changed }] };
    },
    async destroy() {},
  };
  const journal = new IntegrationJournal(journalDir, randomUUID());
  const plan = {
    path: "hello.txt",
    worker: { argv: ["worker"], timeoutMs: 123 },
    reviewer: { argv: ["reviewer"], timeoutMs: 123 },
    verification: { command: { argv: ["verify"], timeoutMs: 123 } },
  };
  const host = new TrustedHost(
    audit,
    runtime,
    profiles,
    audited
      ? {
          config: {
            audit: { mode: "required" },
            telemetry: {
              enabled: false,
              resourceSamplingIntervalMs: 1000,
              traceSamplingRatio: 1,
            },
          },
          gatewayHosts: ["review.invalid"],
          async gatewayFactory(options) {
            policies.push(options.policy);
            return fakeGateway([]).open(options);
          },
        }
      : undefined,
  );
  const flow = new ReviewedIntegration(git, host, journal, plan);
  return {
    flow,
    plan,
    git,
    config,
    journal,
    journalDir,
    host,
    runtime,
    audit,
    calls,
    policies,
  };
}

test("ref reads permit the launcher warning and fail closed on other stderr", async (t) => {
  const { config, git } = await fixture(t);
  const head = await git.branchHead();
  assert.ok(head);
  const binary = join(config.repository, "..", "git-with-stderr");
  const wrapped = new LocalGitIntegration({ ...config, binary });
  async function writeWrapper(sample: string) {
    await writeFile(
      binary,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = for-each-ref ]; then
    cat >&2 <<'SAMPLE'
${sample}
SAMPLE
  fi
done
exec /usr/bin/git "$@"
`,
      { mode: 0o700 },
    );
  }
  await writeWrapper(
    "git: warning: confstr() failed with code 5: couldn't get path of DARWIN_USER_TEMP_DIR; using /tmp instead",
  );
  assert.equal(await wrapped.branchHead(), head);
  await writeWrapper("fixture: harmless stderr with a successful exit");
  await assert.rejects(wrapped.branchHead(), { code: "git-failed" });
});

test("single-file integration scopes gateway services and provider to their roles", async (t) => {
  const { git, host, journal, plan, policies, audit } = await fixture(t, true);
  const workerService = { ip: "192.0.2.20", port: 8080, loopbackPort: 8081 };
  const reviewerService = { ip: "192.0.2.21", port: 8080, loopbackPort: 8082 };
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    workerHostServices: [workerService],
    reviewerHostServices: [reviewerService],
    reviewerSandbox: {
      provider: { host: "review.invalid", secretEnv: "REVIEW_KEY" },
    },
  });
  const originalWorkerService = { ...workerService };
  workerService.loopbackPort = 9999;
  const pin = await flow.prepare();
  await flow.decide(pin, "approve");
  assert.equal(await flow.integrate(), "completed");
  assert.deepEqual(
    policies.map((policy) => policy.hostServices),
    [[originalWorkerService], [reviewerService]],
  );
  assert.equal(policies[0]?.providerBinding, undefined);
  assert.deepEqual(policies[1]?.providerBinding, {
    hostname: "review.invalid",
    port: 443,
  });
  const verification = (await journal.read()).find(
    (event) => event.kind === "verification.finished",
  );
  assert.ok(verification);
  const binding = audit.readExecution(verification.run).sandboxBindings[0];
  assert.equal(binding?.egressMode, "none");
});

test("approval binds one candidate, the target and the verifier, and applies once", async (t) => {
  const { flow, plan, git, config, journal, host, calls, audit } =
    await fixture(t);
  const pin = await flow.prepare();
  assert.equal(pin.review, "pass");
  assert.deepEqual(await flow.protectedPaths(pin), []);
  assert.equal(await git.head(), pin.base);
  await assert.rejects(
    flow.decide({ ...pin, digest: "a".repeat(64) }, "approve"),
  );
  const wrongTarget = new ReviewedIntegration(
    new LocalGitIntegration({ ...config, branch: "other" }),
    host,
    journal,
    plan,
  );
  await assert.rejects(wrongTarget.decide(pin, "approve"), /incomplete/);
  await flow.decide(pin, "approve");
  plan.verification.command.argv[0] = "changed-verifier";
  const results = await Promise.allSettled([
    flow.integrate(),
    flow.integrate(),
  ]);
  assert.equal(
    results.filter(
      (value) => value.status === "fulfilled" && value.value === "completed",
    ).length,
    1,
  );
  assert.equal(await git.head(), pin.candidate);
  assert.deepEqual(calls, ["worker", "reviewer", "verify"]);
  const events = await journal.read();
  assert.equal(events.at(-1)?.kind, "integration.completed");
  assert.partialDeepStrictEqual(
    events.find(({ kind }) => kind === "human.decided"),
    {
      answererKind: "human",
      delegated: false,
    },
  );
  const recordedReview = events.find(
    (event) => event.kind === "review.submitted",
  );
  assert.ok(recordedReview);
  assert.equal(audit.read(recordedReview.run).at(-1)?.role, "Reviewer");
  await assert.rejects(flow.integrate(), /already been attempted/);
});

test("integration reads legacy decisions without answerer metadata", async (t) => {
  const { flow, journal, git } = await fixture(t);
  const { base, candidate, digest } = await flow.prepare();
  const events = await journal.read();
  await journal.append(events.length, {
    kind: "human.decided",
    base,
    candidate,
    digest,
    decision: "approve",
  });
  assert.equal(await flow.integrate(), "completed");
  assert.equal(await git.head(), candidate);
});

test("single-file review refuses a multi-file candidate from the Git adapter", async (t) => {
  const { config, host, journal, plan, git, calls } = await fixture(t);
  class MultiFileGit extends LocalGitIntegration {
    override createCandidate(base: string, path: string, bytes: Uint8Array) {
      return this.createCandidateTree(
        base,
        [
          { path, mode: "100644", bytes },
          {
            path: "unexpected.txt",
            mode: "100644",
            bytes: Buffer.from("extra\n"),
          },
        ],
        "unexpected multi-file candidate",
      );
    }
  }
  const base = await git.head();
  const flow = new ReviewedIntegration(
    new MultiFileGit(config),
    host,
    journal,
    plan,
  );
  await assert.rejects(flow.prepare(), /Could not create a review candidate/);
  assert.deepEqual(calls, ["worker"]);
  assert.equal(await git.head(), base);
});

for (const [reason, extraFile] of [
  ["no-changes", false],
  ["collection-failed", true],
] as const) {
  test(`single-file collection records ${reason} before candidate creation`, async (t) => {
    const { flow, git, journal, runtime, calls } = await fixture(t);
    const base = await git.head();
    assert.ok(base);
    const source = await git.snapshot(base, "hello.txt");
    runtime.collect = async () => ({
      files: extraFile
        ? [
            { path: "hello.txt", bytes: Buffer.from("changed\n") },
            { path: "extra.txt", bytes: Buffer.from("extra\n") },
          ]
        : [{ path: "hello.txt", bytes: source }],
    });
    await assert.rejects(flow.prepare(), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message, "Worker did not produce an eligible change");
      assert.equal(
        error instanceof WorkerNoChangesError,
        reason === "no-changes",
      );
      if (error instanceof WorkerNoChangesError)
        assert.equal(error.code, reason);
      return true;
    });
    assert.deepEqual(calls, ["worker"]);
    assert.equal(await git.head(), base);
    const events = await journal.read();
    assert.equal(
      events.some(({ kind }) => kind === "candidate.created"),
      false,
    );
    assert.partialDeepStrictEqual(events.at(-1), { kind: "denied", reason });
  });
}

test("a new base after approval is rejected without another ref update", async (t) => {
  const { flow, git, journal, calls } = await fixture(t);
  const pin = await flow.prepare();
  await flow.decide(pin, "approve");
  const external = await git.createCandidate(
    pin.base,
    "hello.txt",
    Buffer.from("concurrent base\n"),
  );
  await git.advance(pin.base, external);
  assert.equal(await flow.integrate(), "denied");
  assert.equal(await git.head(), external);
  assert.deepEqual(calls, ["worker", "reviewer"]);
  assert.equal((await journal.read()).at(-1)?.kind, "denied");
});

test("a rejected or missing human decision leaves the target at its base", async (t) => {
  for (const reject of [false, true]) {
    const { flow, git, calls } = await fixture(t);
    const pin = await flow.prepare();
    if (reject) await flow.decide(pin, "reject");
    assert.equal(await flow.integrate(), "denied");
    assert.equal(await git.head(), pin.base);
    assert.deepEqual(calls, ["worker", "reviewer"]);
  }
});

test("failed verification records its result without advancing the branch", async (t) => {
  const { plan, git, host, journal } = await fixture(t);
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    verification: {
      command: { ...plan.verification.command, argv: ["revise"] },
    },
  });
  const pin = await flow.prepare();
  await flow.decide(pin, "approve");
  assert.equal(await flow.integrate(), "denied");
  assert.equal(await git.head(), pin.base);
  assert.equal((await journal.read()).at(-2)?.kind, "verification.finished");
});

test("verification steps run when the pinned diff is unavailable and record the failing step's screened tail", async (t) => {
  const { plan, git, journal, host, runtime } = await fixture(t);
  const verification = configuredVerification({
    profile: "base",
    steps: [
      { name: "verify", argv: ["true"] },
      { name: "model", argv: ["true"], triggers: ["model/"] },
    ],
  });
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    verification: {
      ...verification,
      async changes({ base, candidate }) {
        assert.notEqual(base, candidate);
        throw new Error("diff unavailable");
      },
    },
  });
  const pin = await flow.prepareCandidate();
  const token = "sk-ant-" + "a".repeat(40);
  const tail = Buffer.from(`Error: diagnostic ${token}\n`);
  runtime.exec = async (_handle, command) => {
    assert.equal(command.argv[5], "2");
    return {
      status: "exited",
      exitCode: 0,
      stdout: Buffer.from(`${verificationStepsVersion}\n0:0:10:e\n1:7:30:e\n`),
      stderr: Buffer.alloc(0),
    };
  };
  runtime.collect = async (_handle, spec) => {
    assert.deepEqual(spec, { verificationTail: true });
    return { files: [{ path: VERIFICATION_TAIL_PATH, bytes: tail }] };
  };
  const result = await flow.verifyCandidate();
  assert.equal(result.passed, false);
  const finished = (await journal.read()).at(-1);
  assert.equal(finished?.kind, "verification.finished");
  assert.equal(finished.digest, pin.digest);
  assert.equal(finished.failedStep, "model");
  assert.deepEqual(finished.steps, [
    {
      name: "verify",
      status: "passed",
      reason: "always",
      matchedPaths: [],
      exitCode: 0,
      durationMs: 10,
    },
    {
      name: "model",
      status: "failed",
      reason: "diff-unavailable",
      matchedPaths: [],
      exitCode: 7,
      durationMs: 30,
    },
  ]);
  assert.equal(
    finished.tailDigest,
    createHash("sha256").update(tail).digest("hex"),
  );
  assert.ok(finished.notes);
  const note = Buffer.from(
    await journal.readNote(finished.notes, 16 * 1024),
  ).toString();
  assert.match(note, /^Verification step "model" exited unsuccessfully\./);
  assert.match(note, /Error: diagnostic/);
  assert.ok(!note.includes(token));
});

test("a step that times out inside the VM is a concern like a host timeout", async (t) => {
  const { plan, git, journal, host, runtime } = await fixture(t);
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    verification: {
      ...configuredVerification({
        profile: "base",
        steps: [
          { name: "verify", argv: ["true"] },
          { name: "model", argv: ["true"], timeoutMs: 1000 },
        ],
      }),
      async changes() {
        return [];
      },
    },
  });
  await flow.prepareCandidate();
  const tail = Buffer.from("Error: slow model check\n");
  runtime.exec = async () => ({
    status: "exited",
    exitCode: 0,
    stdout: Buffer.from(
      `${verificationStepsVersion}\n0:0:10:e\n1:137:1000:t\n`,
    ),
    stderr: Buffer.alloc(0),
  });
  runtime.collect = async () => ({
    files: [{ path: VERIFICATION_TAIL_PATH, bytes: tail }],
  });
  const result = await flow.verifyCandidate();
  assert.equal(result.passed, false);
  const finished = (await journal.read()).at(-1);
  assert.equal(finished?.kind, "verification.finished");
  assert.equal(finished.review, "concern");
  assert.equal(finished.failure, "timed-out");
  assert.equal(finished.failedStep, "model");
  assert.equal(finished.cleanupFailedSandboxId, undefined);
  assert.deepEqual(
    finished.steps?.map(({ status }) => status),
    ["passed", "timed-out"],
  );
  assert.equal(
    finished.tailDigest,
    createHash("sha256").update(tail).digest("hex"),
  );
  const note = Buffer.from(
    await journal.readNote(finished.notes!, 16 * 1024),
  ).toString();
  assert.match(note, /^Verification step "model" timed out\./);
  assert.match(note, /slow model check/);
});

for (const [scenario, stdout, statuses, failedStep] of [
  [
    "without stdout",
    "",
    ["not-run", "skipped", "not-run", "not-run"],
    undefined,
  ],
  [
    "with a truncated row",
    `${verificationStepsVersion}\n0:0:10:e\n1:13`,
    ["passed", "skipped", "timed-out", "not-run"],
    "checks",
  ],
  [
    "after a failure row",
    `${verificationStepsVersion}\n0:3:10:e\n`,
    ["failed", "skipped", "not-run", "not-run"],
    "verify",
  ],
  [
    "after all rows passed",
    `${verificationStepsVersion}\n0:0:10:e\n1:0:20:e\n2:0:30:e\n`,
    ["passed", "skipped", "passed", "passed"],
    undefined,
  ],
] as const) {
  test(
    `host verification timeouts keep complete rows and collect a screened tail ${scenario}`,
    { timeout: 15_000 },
    async (t) => {
      const { plan, git, journal, host, runtime, audit } = await fixture(t);
      const steps = [
        { name: "verify", argv: ["true"] },
        { name: "skip", argv: ["true"], triggers: ["model/"] },
        { name: "checks", argv: ["true"] },
        { name: "later", argv: ["true"] },
      ];
      const flow = new ReviewedIntegration(git, host, journal, {
        ...plan,
        verification: {
          ...configuredVerification({ profile: "base", steps }),
          async changes() {
            return [];
          },
        },
      });
      await flow.prepareCandidate();
      const token = "sk-ant-" + "a".repeat(40);
      const tail = Buffer.from(`Error: failure output ${token}\n`);
      runtime.collect = async (_handle, spec) => {
        assert.deepEqual(spec, { verificationTail: true });
        return { files: [{ path: VERIFICATION_TAIL_PATH, bytes: tail }] };
      };
      runtime.exec = async () => ({
        status: "timed-out",
        exitCode: null,
        stdout: Buffer.from(stdout),
        stderr: Buffer.alloc(0),
      });
      assert.equal((await flow.verifyCandidate()).passed, false);
      const finished = (await journal.read()).at(-1);
      assert.equal(finished?.kind, "verification.finished");
      assert.equal(finished.failure, "timed-out");
      assert.equal(finished.review, "concern");
      assert.equal(finished.failedStep, failedStep);
      assert.deepEqual(
        finished.steps?.map(({ status }) => status),
        [...statuses],
      );
      const timed = finished.steps?.find(
        ({ status }) => status === "timed-out",
      );
      if (timed) {
        assert.equal(Object.hasOwn(timed, "exitCode"), false);
        assert.equal(Object.hasOwn(timed, "durationMs"), false);
      }
      assert.equal(
        finished.tailDigest,
        createHash("sha256").update(tail).digest("hex"),
      );
      assert.ok(finished.notes);
      const note = Buffer.from(
        await journal.readNote(finished.notes, 16 * 1024),
      ).toString();
      assert.match(note, /Error: failure output/);
      assert.ok(!note.includes(token));
      assert.ok(
        audit
          .read(finished.run)
          .some(
            ({ kind, operation, outcome }) =>
              kind === "operation.finished" &&
              operation === "sandbox.collect" &&
              outcome === "ok",
          ),
      );
    },
  );
}

test("integration denies a changed verification step selection before running the suite", async (t) => {
  const { plan, git, journal, host, runtime } = await fixture(t);
  let unavailable = false;
  let changed = false;
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    verification: {
      ...configuredVerification({
        profile: "base",
        steps: [
          { name: "verify", argv: ["true"] },
          { name: "model", argv: ["true"], triggers: ["model/"] },
        ],
      }),
      async changes(pin) {
        if (unavailable) throw new Error("diff unavailable");
        if (changed)
          return [
            {
              path: "model/model.qnt",
              oldMode: "100644",
              newMode: "100644",
              target: null,
            },
          ];
        return git.candidateChanges(pin.base, pin.candidate);
      },
    },
  });
  const originalExec = runtime.exec.bind(runtime);
  let verificationRuns = 0;
  runtime.exec = async (handle, command) => {
    if (command.argv[3] !== "verify") return originalExec(handle, command);
    verificationRuns++;
    assert.equal(command.argv[5], "1");
    return {
      status: "exited",
      exitCode: 0,
      stdout: Buffer.from(`${verificationStepsVersion}\n0:0:10:e\n`),
      stderr: Buffer.alloc(0),
    };
  };
  const pin = await flow.prepareCandidate();
  const verification = await flow.verifyCandidate();
  assert.ok(verification.passed && verification.selection);
  assert.equal((await flow.reviewCandidate()).review, "pass");
  await flow.decide(pin, "approve");
  unavailable = true;
  await assert.rejects(
    flow.integrate(undefined, {
      verificationSelection: verification.selection,
    }),
    /Verification diff unavailable/,
  );
  assert.equal((await journal.read()).at(-1)?.kind, "human.decided");
  assert.equal(verificationRuns, 1);
  assert.equal(await git.head(), pin.base);

  unavailable = false;
  changed = true;
  assert.equal(
    await flow.integrate(undefined, {
      verificationSelection: verification.selection,
    }),
    "denied",
  );
  assert.equal(verificationRuns, 1);
  assert.equal(await git.head(), pin.base);
  assert.partialDeepStrictEqual((await journal.read()).at(-1), {
    kind: "denied",
    reason: "verification-selection-changed",
  });
});

test("verification step metadata is screened before a sandbox or journal result", async (t) => {
  for (const custom of [false, true]) {
    const { plan, git, journal, host, calls } = await fixture(t);
    const name = custom ? "fixture-credential" : "sk-ant-" + "a".repeat(40);
    const flow = new ReviewedIntegration(git, host, journal, {
      ...plan,
      ...(custom && {
        async scanCandidate(...sources) {
          if (sources.includes(name))
            throw new ClaudeRunError("credential-leak");
        },
      }),
      verification: configuredVerification({
        profile: "base",
        steps: [{ name, argv: ["true"] }],
      }),
    });
    await flow.prepareCandidate();
    await assert.rejects(flow.verifyCandidate(), { code: "credential-leak" });
    assert.deepEqual(calls, ["worker"]);
    assert.equal((await journal.read()).at(-1)?.kind, "candidate.created");
  }
});

for (const scenario of [
  "exec failure",
  "cleanup failure",
  "timeout",
] as const) {
  test(`integration Verification records ${scenario} and fails closed`, async (t) => {
    const { plan, git, host, journal, runtime } = await fixture(t);
    const flow = new ReviewedIntegration(git, host, journal, {
      ...plan,
      verification: { ...plan.verification, captureFailureTail: true },
    });
    const pin = await flow.prepare();
    await flow.decide(pin, "approve");
    runtime.exec = async () => {
      if (scenario === "exec failure")
        throw new SandboxRuntimeError("backend-failure");
      const timedOut = scenario === "timeout";
      return {
        status: timedOut ? "timed-out" : "exited",
        exitCode: timedOut ? null : 0,
        stdout: Buffer.from(VERIFICATION_FAILURE_VERDICT),
        stderr: Buffer.alloc(0),
      };
    };
    let collects = 0;
    runtime.collect = async (_handle, spec) => {
      assert.deepEqual(spec, { verificationTail: true });
      collects++;
      return {
        files: [
          {
            path: VERIFICATION_TAIL_PATH,
            bytes: Buffer.from("fixture diagnostic\n"),
          },
        ],
      };
    };
    if (scenario === "cleanup failure")
      runtime.destroy = async () => {
        throw new SandboxRuntimeError("cleanup-failed");
      };

    const run = randomUUID();
    const finishes: unknown[][] = [];
    assert.equal(
      await flow.integrate(undefined, {
        verificationObserver: {
          begin: () => run,
          finish: (...args) => {
            finishes.push(args);
          },
        },
      }),
      "denied",
    );
    const timedOut = scenario === "timeout";
    assert.deepEqual(finishes, [
      [
        run,
        false,
        timedOut ? undefined : "verification-infrastructure",
        { class: timedOut ? "timeout" : "unknown" },
      ],
    ]);
    assert.equal(await git.head(), pin.base);
    const [finished, denied] = (await journal.read()).slice(-2);
    assert.equal(finished?.kind, "verification.finished");
    assert.equal(finished.review, "concern");
    assert.equal(finished.failure, timedOut ? "timed-out" : "infrastructure");
    assert.equal(finished.sandboxOutcome, timedOut ? undefined : "failed");
    assert.ok(finished.notes);
    const note = Buffer.from(await journal.readNote(finished.notes)).toString();
    assert.match(
      note,
      timedOut
        ? /^Verification timed out/
        : scenario === "exec failure"
          ? /^Verification environment failed .*runtime: backend-failure/
          : /^Verification environment failed .*runtime: cleanup-failed/,
    );
    const hasTail = scenario !== "exec failure";
    assert.equal(collects, hasTail ? 1 : 0);
    assert.equal(note.includes("fixture diagnostic"), hasTail);
    assert.equal(Boolean(finished.tailDigest), hasTail);
    assert.partialDeepStrictEqual(denied, {
      kind: "denied",
      reason: "verification",
    });
  });
}

const privateAnswer = "fixture-private-answer";

for (const [reason, answer] of [
  ["missing-answer", undefined],
  ["not-json", Buffer.from(privateAnswer)],
  [
    "not-utf8",
    Buffer.concat([Buffer.from(privateAnswer), Buffer.from([0xff])]),
  ],
  [
    "extra-keys",
    Buffer.from(JSON.stringify({ review: "pass", [privateAnswer]: true })),
  ],
  ["bad-review", Buffer.from(JSON.stringify({ review: privateAnswer }))],
  [
    "bad-notes",
    Buffer.from(JSON.stringify({ review: "pass", notes: [privateAnswer] })),
  ],
  [
    "notes-too-long",
    Buffer.from(
      JSON.stringify({
        review: "revise",
        notes: privateAnswer + "é".repeat(NOTE_LIMIT_BYTES / 2),
      }),
    ),
  ],
  [
    "answer-too-long",
    Buffer.from(privateAnswer.padEnd(REVIEW_ANSWER_LIMIT_BYTES + 1)),
  ],
  ["answer-too-long", Buffer.from('{"review":"pass"}'.padEnd(4097))],
] as const) {
  test(`Reviewer records only the metadata for ${reason} (${answer?.length ?? 0} bytes)`, async (t) => {
    const { plan, git, host, journal } = await fixture(t);
    const flow = new ReviewedIntegration(git, host, journal, {
      ...plan,
      reviewerOutput: () => answer,
    });
    await flow.prepareCandidate();
    assert.equal((await flow.reviewCandidate()).review, "concern");
    const entries = await journal.read();
    const [invalid, unavailable, noted, submitted] = entries.slice(-4);
    assert.equal(noted?.kind, "review.noted");
    assert.equal(submitted?.kind, "review.submitted");
    assert.equal(noted.run, submitted.run);
    assert.partialDeepStrictEqual(invalid, {
      kind: "review.answer",
      run: noted.run,
      evidence: {
        attempt: 1,
        result: "invalid",
        reason,
        answerBytes: answer?.length ?? 0,
      },
    });
    assert.partialDeepStrictEqual(unavailable, {
      kind: "review.answer",
      evidence: { attempt: 2, result: "unavailable" },
    });
    const notes = Buffer.from(await journal.readNote(noted.notes)).toString();
    assert.equal(
      notes,
      answer
        ? "Reviewer answer was not valid review JSON."
        : "Reviewer returned no answer.",
    );
    assert.doesNotMatch(
      JSON.stringify(entries) + notes,
      /fixture-private-answer/,
    );
  });
}

test("Reviewer treats long whitespace-only notes as absent", async (t) => {
  const { plan, git, host, journal } = await fixture(t);
  const notes = " ".repeat(NOTE_LIMIT_BYTES) + "\t\n";
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    reviewerOutput: () =>
      Buffer.from(JSON.stringify({ review: "pass", notes })),
  });
  await flow.prepareCandidate();
  assert.equal((await flow.reviewCandidate()).review, "pass");
  const events = await journal.read();
  assert.equal(events.at(-1)?.kind, "review.submitted");
  assert.ok(
    !events.some(
      ({ kind }) => kind === "review.noted" || kind === "review.answer",
    ),
  );
});

test("assignment matches known criterion IDs with explicit boundaries", () => {
  const criteria = [
    "criterion-1",
    "criterion-12",
    "criterion-2",
    "criterion-2-3",
  ].map((id) => ({ id }));
  assert.deepEqual(
    assignedReviewCriteria(criteria, [
      "criterion-12: add docs",
      "Refer to (criterion-2-3).",
      "xcriterion-1 _criterion-1 -criterion-1 ０criterion-1 語criterion-1",
      "criterion-1-2 criterion-123 criterion-9 criterion-1‐４",
    ]),
    ["criterion-12", "criterion-2-3"],
  );
  for (const line of [
    "criterion-1を満たす",
    "criterion-1:",
    "(criterion-1)",
    "（ＣＲＩＴＥＲＩＯＮ−１）",
    "(Criterion—1)",
    "cri\u200Bterion-1の説明",
  ])
    assert.deepEqual(assignedReviewCriteria(criteria, [line]), ["criterion-1"]);
  assert.deepEqual(assignedReviewCriteria(criteria, ["criterion-2の説明"]), [
    "criterion-2",
  ]);
  assert.deepEqual(
    assignedReviewCriteria(criteria, [
      "語\u200Bcriterion-1 criterion-1\u200B2-4",
    ]),
    [],
  );
  assert.deepEqual(assignedReviewCriteria(criteria, ["Add docs."]), []);
});

const unmetCriterion = {
  id: "criterion-1",
  outcome: "unmet",
  evidence: "Missing migration example",
};

test("clipped review recovery does not infer revise from other strings or fields", () => {
  for (const text of [
    '{"review":"revised","notes":"',
    '{"nested":{"review":"revise"},"notes":"',
    '[{"review":"revise"},',
    '{"review":"pass","review":"revise","notes":"',
  ]) {
    assert.deepEqual(incompleteReviewAnswerFacts(text), {
      verdict: undefined,
      unrecognizedVerdict: false,
      findings: [],
    });
  }
});

for (const scenario of [
  "verdict-changed",
  "unmet-removed",
  "unmet-retained",
  "expired-before-launch",
  "timed-out",
  "failed",
  "credential-leak",
  "audit-failed",
] as const) {
  test(`Task Reviewer correction handles ${scenario}`, async (t) => {
    const { plan, git, host, journal } = await fixture(t);
    const initialVerdict = scenario === "verdict-changed" ? "revise" : "pass";
    const otherUnmet = { ...unmetCriterion, id: "criterion-2" };
    const badCriteria = scenario === "unmet-removed";
    const response = Buffer.from(
      JSON.stringify({
        review: initialVerdict,
        notes: badCriteria
          ? privateAnswer
          : privateAnswer.padEnd(NOTE_LIMIT_BYTES + 1),
        criteria:
          scenario === "verdict-changed"
            ? []
            : [
                {
                  ...unmetCriterion,
                  id: "ＣＲＩＴＥＲＩＯＮ−１",
                  ...(badCriteria && { evidence: [privateAnswer] }),
                },
                otherUnmet,
              ],
      }),
    );
    const capture = Buffer.from("fixture transcript");
    const restore = Buffer.from(capture);
    const workSession = { capture: "fixture capture" };
    const command = { ...plan.reviewer, timeoutMs: 10_000, workSession };
    const corrected = Buffer.from(
      JSON.stringify({
        review: "pass",
        criteria:
          scenario === "unmet-retained"
            ? [unmetCriterion, otherUnmet]
            : [otherUnmet],
      }),
    );
    const invocations: string[] = [];
    const flow = new ReviewedIntegration(
      git,
      {
        runWorker: host.runWorker.bind(host),
        runVerification: host.runVerification.bind(host),
        async runReviewer({ command }, id, context) {
          invocations.push(id!);
          if (!context) {
            assert.equal(command.workSession?.captureWhen?.(response), true);
            assert.equal(command.workSession?.captureWhen?.(corrected), false);
            return { id: id!, outcome: "ok", response, workSession: capture };
          }
          assert.equal(context.retryOfExecutionId, invocations[0]);
          assert.equal(command.workSession?.restore, restore);
          assert.equal(command.workSession?.captureWhen?.(response), false);
          if (scenario === "timed-out")
            return { id: id!, outcome: "timed-out" };
          if (scenario === "failed") return { id: id!, outcome: "failed" };
          if (scenario === "credential-leak")
            return { id: id!, outcome: "failed", code: "credential-leak" };
          return { id: id!, outcome: "ok", response: corrected };
        },
      },
      journal,
      {
        ...plan,
        reviewerGoalContext: async () => ({
          files: [],
          assignedCriterionIds: ["criterion-1", "criterion-2"],
        }),
        reviewerSession: {
          start: () =>
            scenario === "expired-before-launch"
              ? { ...command, timeoutMs: 0 }
              : command,
          async resume(_run, prompt) {
            assert.match(
              prompt,
              /Keep the original review verdict and every unmet or unclear criterion outcome unchanged/,
            );
            assert.match(prompt, /Shorten notes and evidence/);
            return { ...command, workSession: { ...workSession, restore } };
          },
        },
        recordReviewAnswer({ run, evidence }) {
          if (scenario === "audit-failed" && evidence.result === "requested")
            throw new HostAuditError(run);
        },
      },
    );
    await flow.prepareCandidate();
    if (scenario === "credential-leak")
      await assert.rejects(flow.reviewCandidate(), { code: "credential-leak" });
    else if (scenario === "audit-failed")
      await assert.rejects(flow.reviewCandidate(), HostAuditError);
    else
      assert.equal(
        (await flow.reviewCandidate()).review,
        scenario === "unmet-retained" ? "revise" : "concern",
      );

    const evidence = (await journal.read()).flatMap((event) =>
      event.kind === "review.answer" ? [event.evidence] : [],
    );
    assert.deepEqual(evidence[0], {
      attempt: 1,
      result: "invalid",
      reason: badCriteria ? "bad-criteria" : "notes-too-long",
      answerBytes: response.byteLength,
      verdict: initialVerdict,
    });
    assert.doesNotMatch(
      JSON.stringify(evidence),
      /fixture-private-answer|criterion-[12]/,
    );
    assert.ok(capture.every((byte) => byte === 0));
    if (scenario === "expired-before-launch") {
      assert.deepEqual(evidence.slice(1), [
        { attempt: 2, result: "unavailable" },
      ]);
      assert.equal(invocations.length, 1);
      return;
    }
    assert.ok(restore.every((byte) => byte === 0));
    if (scenario === "audit-failed") {
      assert.equal(invocations.length, 1);
      assert.equal(evidence.length, 2);
      assert.equal(evidence[1]?.result, "requested");
      return;
    }
    assert.equal(invocations.length, 2);
    const retryRun = invocations[1];
    const reason =
      scenario === "verdict-changed" || scenario === "unmet-removed"
        ? scenario
        : undefined;
    assert.deepEqual(evidence.slice(1), [
      { attempt: 2, result: "requested", retryRun },
      {
        attempt: 2,
        result: reason
          ? "rejected"
          : scenario === "unmet-retained"
            ? "accepted"
            : scenario === "timed-out"
              ? "unavailable"
              : "failed",
        retryRun,
        ...(reason && { reason }),
      },
    ]);
  });
}

for (const scenario of [
  ...[null, 0, true, ["revise"], {}].map((review) => ({
    name: `review value ${JSON.stringify(review)}`,
    input: JSON.stringify({ review, notes: privateAnswer }),
    invalid: "bad-review",
    final: "rejected",
    reason: "unrecognized-verdict",
    verdict: undefined,
  })),
  ...["revise", ["revise", privateAnswer], [{ review: "revise" }]].map(
    (answer) => ({
      name: `top-level ${JSON.stringify(answer)}`,
      input: JSON.stringify(answer),
      invalid: "bad-review",
      final: "rejected",
      reason: "unrecognized-verdict",
      verdict: undefined,
    }),
  ),
  ...["Review", "verdict"].map((key) => ({
    name: `alternate key ${key}`,
    input: JSON.stringify({ [key]: "Revise", notes: privateAnswer }),
    invalid: "extra-keys",
    final: "rejected",
    reason: "unrecognized-verdict",
    verdict: undefined,
  })),
  ...[
    { verdict: "reject" },
    { " re\u200bview ": false },
    { "ver\u0000dict": "reject" },
    { result: [{ " \u034fVERDICT ": "reject" }] },
    { result: [{ details: [" ReViSe "] }] },
    { Review: "Revise." },
    { review: "pass", VERDICT: null },
    { result: { review: "revise" } },
    { result: [{ details: { Verdict: false } }] },
  ].map((answer) => ({
    name: JSON.stringify(answer),
    input: JSON.stringify({ ...answer, notes: privateAnswer }),
    invalid: "extra-keys",
    final: "rejected",
    reason: "unrecognized-verdict",
    verdict: "review" in answer ? "pass" : undefined,
  })),
  {
    name: "pass under an alternate verdict key",
    input: JSON.stringify({ " ve\u200brdict ": "pass", notes: privateAnswer }),
    invalid: "extra-keys",
    final: "accepted-unknown-verdict",
  },
  ...[null, false, {}, [null], [7], [privateAnswer], [[]]].map(
    (criteria, index) => ({
      name: `malformed criteria shape ${index}`,
      input: JSON.stringify({ review: "pass", criteria }),
      invalid: "bad-criteria",
      final: "rejected",
      reason: "unmet-removed",
      verdict: "pass",
    }),
  ),
  {
    name: "unrecognized verdict",
    input: JSON.stringify({ review: "Revise", notes: privateAnswer }),
    invalid: "bad-review",
    final: "rejected",
    reason: "unrecognized-verdict",
  },
  {
    name: "unrecognized outcome",
    input: JSON.stringify({
      review: "pass",
      criteria: [
        { ...unmetCriterion, outcome: "not met", evidence: privateAnswer },
      ],
    }),
    invalid: "bad-criteria",
    final: "rejected",
    reason: "unmet-removed",
    verdict: "pass",
  },
  {
    name: "unclear outcome",
    input: JSON.stringify({
      review: "pass",
      notes: privateAnswer.padEnd(NOTE_LIMIT_BYTES + 1),
      criteria: [{ ...unmetCriterion, outcome: "unclear" }],
    }),
    invalid: "notes-too-long",
    final: "rejected",
    reason: "unmet-removed",
    verdict: "pass",
  },
  ...["unclear", "unknown"].map((outcome) => ({
    name: `${outcome} corrected to unclear`,
    input: JSON.stringify({
      review: "pass",
      notes: privateAnswer.padEnd(NOTE_LIMIT_BYTES + 1),
      criteria: [{ ...unmetCriterion, outcome }],
    }),
    invalid: "notes-too-long",
    final: outcome === "unclear" ? "accepted" : "rejected",
    reason: outcome === "unclear" ? undefined : "unmet-removed",
    verdict: "pass",
    correctedOutcome: "unclear",
  })),
  {
    name: "clipped revise first field",
    input:
      `{ "review" : "revise", "notes": "${privateAnswer.padEnd(REVIEW_ANSWER_LIMIT_BYTES)}`.slice(
        0,
        REVIEW_ANSWER_LIMIT_BYTES + 1,
      ),
    invalid: "answer-too-long",
    final: "rejected",
    reason: "verdict-changed",
    verdict: "revise",
  },
  {
    name: "unreadable answer containing review text inside a string",
    input: `{"notes": "${privateAnswer} \\"review\\":\\"revise\\"`,
    invalid: "not-json",
    final: "accepted-unknown-verdict",
  },
] as const) {
  const { name, input, invalid, final, reason, verdict } = scenario;
  test(`Task Reviewer correction to pass handles ${name}`, async (t) => {
    const { plan, git, host, journal } = await fixture(t);
    const response = Buffer.from(input);
    const corrected = Buffer.from(
      JSON.stringify({
        review: "pass",
        criteria: [
          {
            ...unmetCriterion,
            outcome:
              "correctedOutcome" in scenario
                ? scenario.correctedOutcome
                : "met",
            evidence: "",
          },
        ],
      }),
    );
    const audited: unknown[] = [];
    // Correction shares the first attempt's budget, including journal writes.
    const command = { ...plan.reviewer, timeoutMs: 10_000 };
    const flow = new ReviewedIntegration(
      git,
      {
        runWorker: host.runWorker.bind(host),
        runVerification: host.runVerification.bind(host),
        async runReviewer(_plan, id, context) {
          return context?.retryOfExecutionId
            ? { id: id!, outcome: "ok", response: corrected }
            : {
                id: id!,
                outcome: "ok",
                response,
                workSession: Buffer.from("fixture transcript"),
              };
        },
      },
      journal,
      {
        ...plan,
        reviewerGoalContext: async () => ({
          files: [],
          assignedCriterionIds: ["criterion-1"],
        }),
        reviewerSession: {
          start: () => command,
          async resume() {
            return {
              ...command,
              workSession: { capture: "", restore: Buffer.from("fixture") },
            };
          },
        },
        recordReviewAnswer: ({ evidence }) => audited.push(evidence),
      },
    );
    await flow.prepareCandidate();
    // Journal writes must not consume the retry budget in these verdict tests.
    t.mock.method(performance, "now", () => 1_000);
    assert.equal(
      (await flow.reviewCandidate()).review,
      final === "rejected" ? "concern" : "pass",
    );
    const entries = (await journal.read()).flatMap((event) =>
      event.kind === "review.answer" ? [event.evidence] : [],
    );
    assert.deepEqual(entries, audited);
    const retryRun = (entries[1] as { retryRun?: string })?.retryRun;
    assert.ok(retryRun);
    assert.deepEqual(entries, [
      {
        attempt: 1,
        result: "invalid",
        reason: invalid,
        answerBytes: response.byteLength,
        ...(verdict && { verdict }),
      },
      { attempt: 2, result: "requested", retryRun },
      { attempt: 2, result: final, retryRun, ...(reason && { reason }) },
    ]);
    assert.doesNotMatch(JSON.stringify(entries), /fixture-private-answer/);
  });
}

for (const [name, criteria] of [
  ["bad outcome", [{ ...unmetCriterion, outcome: "maybe" }]],
  ["malformed ID", [{ ...unmetCriterion, id: "criterion-1 " }]],
  [
    "too many entries",
    Array.from({ length: 33 }, (_, i) => ({
      ...unmetCriterion,
      id: `criterion-${i}`,
    })),
  ],
] as const) {
  test(`v2 flags criterion answers with ${name} as invalid`, async (t) => {
    const { plan, git, host, journal } = await fixture(t);
    const flow = new ReviewedIntegration(git, host, journal, {
      ...plan,
      reviewerGoalContext: async () => ({
        files: [],
        assignedCriterionIds: ["criterion-1"],
      }),
      reviewerOutput: () =>
        Buffer.from(JSON.stringify({ review: "pass", criteria })),
    });
    await flow.prepareCandidate();
    assert.equal((await flow.reviewCandidate()).review, "concern");
    const [invalid, , noted, submitted] = (await journal.read()).slice(-4);
    assert.partialDeepStrictEqual(invalid, {
      kind: "review.answer",
      evidence: {
        attempt: 1,
        result: "invalid",
        reason: "bad-criteria",
        answerBytes: Buffer.byteLength(
          JSON.stringify({ review: "pass", criteria }),
        ),
      },
    });
    assert.equal(noted?.kind, "review.noted");
    assert.equal(
      Buffer.from(await journal.readNote(noted.notes)).toString(),
      "Reviewer answer was not valid review JSON.",
    );
    assert.equal(submitted?.kind, "review.submitted");
    assert.equal(submitted.criteriaDigest, undefined);
  });
}

test("criteria are clipped on a UTF-8 boundary and a duplicate unmet wins", async (t) => {
  const { plan, git, host, journal } = await fixture(t);
  const evidence = "証".repeat(99) + "𠮷続";
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    reviewerGoalContext: async () => ({
      files: [],
      assignedCriterionIds: ["criterion-1", "criterion-2"],
    }),
    reviewerOutput: () =>
      Buffer.from(
        JSON.stringify({
          review: "pass",
          criteria: [
            { id: "criterion-2", outcome: "met", evidence },
            { id: "Criterion—2", outcome: "unclear", evidence: "duplicate" },
            { id: "criterion-1", outcome: "met", evidence: "duplicate" },
            { id: "ＣＲＩＴＥＲＩＯＮ−１", outcome: "unmet", evidence },
            {
              id: "criterion-1",
              outcome: "unmet",
              evidence: "later duplicate",
            },
          ],
        }),
      ),
  });
  await flow.prepareCandidate();
  assert.equal((await flow.reviewCandidate()).review, "revise");
  const submitted = (await journal.read()).at(-1);
  assert.equal(submitted?.kind, "review.submitted");
  assert.ok(submitted.criteriaDigest);
  const recorded = JSON.parse(
    Buffer.from(await journal.readNote(submitted.criteriaDigest)).toString(),
  );
  assert.deepEqual(recorded, [
    {
      id: "criterion-2",
      outcome: "met",
      evidence: "証".repeat(99),
      assigned: true,
    },
    {
      id: "criterion-1",
      outcome: "unmet",
      evidence: "証".repeat(99),
      assigned: true,
    },
  ]);
});

test("v1 keeps the verdict and ignores even malformed criteria", async (t) => {
  const { plan, git, host, journal } = await fixture(t);
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    reviewerOutput: () =>
      Buffer.from(
        JSON.stringify({
          review: "pass",
          criteria: [unmetCriterion, { invalid: "界".repeat(1500) }],
        }),
      ),
  });
  await flow.prepareCandidate();
  assert.equal((await flow.reviewCandidate()).review, "pass");
  const submitted = (await journal.read()).at(-1);
  assert.equal(submitted?.kind, "review.submitted");
  assert.equal(submitted.criteriaDigest, undefined);
});

test("legacy revise rejects a zero-width-split token in notes", async (t) => {
  const { plan, git, host, journal } = await fixture(t);
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    reviewerOutput: () =>
      Buffer.from(
        JSON.stringify({
          review: "revise",
          notes: ["gh", "p_", "abcdefghij".repeat(4)].join("\u200B"),
        }),
      ),
  });
  await flow.prepareCandidate();
  await assert.rejects(flow.reviewCandidate(), { code: "credential-leak" });
  assert.equal((await journal.read()).at(-1)?.kind, "review.authorized");
});

for (const scenario of [
  "unassigned",
  "unclear",
  "explicit-revise",
  "large",
  "oversized",
  "credential",
  "github-token",
  "credential-in-notes",
  "invisible-credential-in-notes",
  "variation-selector-in-notes",
] as const) {
  test(`v2 criterion assessment handles ${scenario} evidence`, async (t) => {
    const { plan, git, host, journal } = await fixture(t);
    const item = {
      ...unmetCriterion,
      id: scenario === "unassigned" ? "criterion-12" : "criterion-1",
      outcome: scenario === "unclear" ? "unclear" : "unmet",
      evidence:
        scenario === "credential"
          ? ["sk-", "ant-", "abcdefghij".repeat(4)].join("\u200B")
          : scenario === "github-token"
            ? ["gh", "p_", "abcdefghij".repeat(4)].join("\uFE0F")
            : "Missing\u200B evidence\nfrom the PR.\u2060",
    };
    const criteria =
      scenario === "large"
        ? Array.from({ length: 32 }, (_, i) => ({
            ...item,
            id: `criterion-${i + 1}`,
            evidence: "証".repeat(100),
          }))
        : [item];
    const reply = scenario === "explicit-revise" ? "revise" : "pass";
    const notes =
      scenario === "large"
        ? "続".repeat(600)
        : scenario === "credential-in-notes"
          ? ["gh", "p_", "abcdefghij".repeat(4)].join("\x1b[31m")
          : scenario === "invisible-credential-in-notes"
            ? ["gh", "p_", "abcdefghij".repeat(4)].join("\u200B")
            : scenario === "variation-selector-in-notes"
              ? ["gh", "p_", "abcdefghij".repeat(4)].join("\uFE0F")
              : undefined;
    const json = JSON.stringify({ review: reply, notes, criteria });
    const flow = new ReviewedIntegration(git, host, journal, {
      ...plan,
      reviewerGoalContext: async () => ({
        files: [],
        assignedCriterionIds:
          scenario === "large" ? criteria.map(({ id }) => id) : ["criterion-1"],
      }),
      reviewerOutput: () =>
        Buffer.from(
          scenario === "oversized"
            ? json.padEnd(REVIEW_ANSWER_LIMIT_BYTES + 1)
            : json,
        ),
    });
    await flow.prepareCandidate();
    if (
      scenario === "credential" ||
      scenario === "github-token" ||
      scenario === "credential-in-notes" ||
      scenario === "invisible-credential-in-notes" ||
      scenario === "variation-selector-in-notes"
    ) {
      await assert.rejects(flow.reviewCandidate(), { code: "credential-leak" });
      assert.equal((await journal.read()).at(-1)?.kind, "review.authorized");
      return;
    }
    const expected =
      scenario === "oversized"
        ? "concern"
        : scenario === "large"
          ? "revise"
          : reply;
    assert.equal((await flow.reviewCandidate()).review, expected);
    const [noted, submitted] = (await journal.read()).slice(-2);
    assert.equal(submitted?.kind, "review.submitted");
    if (scenario === "oversized") {
      assert.equal(submitted.criteriaDigest, undefined);
      return;
    }
    assert.ok(submitted.criteriaDigest);
    const recorded = JSON.parse(
      Buffer.from(
        await journal.readNote(
          submitted.criteriaDigest,
          REVIEW_ASSESSMENT_LIMIT_BYTES,
        ),
      ).toString(),
    );
    if (scenario === "large") {
      assert.ok(Buffer.byteLength(json) > 4096);
      assert.equal(recorded.length, 32);
      assert.equal(submitted.override, "criterion-unmet");
      assert.equal(submitted.unmetCriterionIds?.length, 32);
      assert.equal(noted?.kind, "review.noted");
      const feedback = new TextDecoder("utf-8", { fatal: true }).decode(
        await journal.readNote(noted.notes),
      );
      for (const [i, line] of feedback.split("\n").slice(0, 32).entries())
        assert.ok(line.startsWith(`criterion-${i + 1} unmet: 証`));
      assert.match(feedback, /\n続+$/);
      return;
    }
    assert.equal(submitted.override, undefined);
    assert.deepEqual(recorded, [
      {
        ...item,
        assigned: scenario !== "unassigned",
        evidence: "Missing evidence from the PR.",
      },
    ]);
  });
}

test("criterion audit storage fits a near-limit answer with host assignment flags", async (t) => {
  const { plan, git, host, journal } = await fixture(t);
  const criteria = Array.from({ length: 32 }, (_, i) => ({
    id: `criterion-${i + 1}`,
    outcome: "unmet",
    evidence: "x".repeat(150) + '"'.repeat(150),
  }));
  const response = Buffer.from(JSON.stringify({ review: "pass", criteria }));
  assert.ok(response.length <= REVIEW_ANSWER_LIMIT_BYTES);
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    reviewerGoalContext: async () => ({ files: [], assignedCriterionIds: [] }),
    reviewerOutput: () => response,
  });
  await flow.prepareCandidate();
  assert.equal((await flow.reviewCandidate()).review, "pass");
  const submitted = (await journal.read()).at(-1);
  assert.equal(submitted?.kind, "review.submitted");
  assert.ok(submitted.criteriaDigest);
  const stored = await journal.readNote(
    submitted.criteriaDigest,
    REVIEW_ASSESSMENT_LIMIT_BYTES,
  );
  assert.ok(stored.byteLength > REVIEW_ANSWER_LIMIT_BYTES);
  assert.deepEqual(
    JSON.parse(Buffer.from(stored).toString()),
    criteria.map((item) => ({ ...item, assigned: false })),
  );
});

test("a failed authorization write prevents the integration ref update", async (t) => {
  const { plan, git, host, journal, journalDir } = await fixture(t);
  const flow = new ReviewedIntegration(git, host, journal, plan);
  const pin = await flow.prepare();
  await flow.decide(pin, "approve");
  class FailingJournal extends IntegrationJournal {
    override async append(
      count: number,
      event: Parameters<IntegrationJournal["append"]>[1],
    ) {
      if (event.kind === "integration.authorized")
        throw new Error("Fixture audit write failed");
      return super.append(count, event);
    }
  }
  const failing = new ReviewedIntegration(
    git,
    host,
    new FailingJournal(journalDir, journal.id),
    plan,
  );
  await assert.rejects(failing.integrate(), /Fixture audit write failed/);
  assert.equal(await git.head(), pin.base);
  assert.equal((await journal.read()).at(-1)?.kind, "verification.finished");
  const before = await journal.read();
  await assert.rejects(
    flow.reviewCandidate(),
    /review has already been attempted/,
  );
  await assert.rejects(
    flow.integrate(),
    /Integration has already been attempted/,
  );
  assert.deepEqual(await journal.read(), before);
});

for (const kind of ["requested", "review.authorized"] as const) {
  test(`failure to persist ${kind} instruction metadata prevents launching its role`, async (t) => {
    const { plan, git, host, journal, journalDir, flow, calls } =
      await fixture(t);
    const base = await git.head();
    if (kind === "review.authorized") await flow.prepareCandidate();
    class FailingJournal extends IntegrationJournal {
      override async append(
        count: number,
        event: Parameters<IntegrationJournal["append"]>[1],
      ) {
        if (event.kind === kind) {
          assert.ok(event.instructionLayers);
          throw new Error("Fixture instruction record write failed");
        }
        return super.append(count, event);
      }
    }
    const failing = new ReviewedIntegration(
      git,
      host,
      new FailingJournal(journalDir, journal.id),
      { ...plan, instructionLayersBase: base, recordInstructionLayers() {} },
    );
    await assert.rejects(
      kind === "requested"
        ? failing.prepareCandidate()
        : failing.reviewCandidate(),
      /Fixture instruction record write failed/,
    );
    assert.deepEqual(calls, kind === "requested" ? [] : ["worker"]);
  });
}

test("a missing instruction layer audit hook prevents launching the Worker", async (t) => {
  const { plan, git, host, journal, calls } = await fixture(t);
  const flow = new ReviewedIntegration(git, host, journal, {
    ...plan,
    instructionLayersBase: await git.head(),
  });
  await assert.rejects(
    flow.prepareCandidate(),
    /Missing instruction layer audit hook/,
  );
  assert.deepEqual(calls, []);
});

test("verification must be configured unless the caller explicitly opts out", async (t) => {
  const { git, host, journal, plan } = await fixture(t);
  const { verification: _verification, ...unverified } = plan;
  assert.throws(
    () => new ReviewedIntegration(git, host, journal, unverified),
    /Verification is required/,
  );
  const flow = new ReviewedIntegration(git, host, journal, {
    ...unverified,
    allowUnverified: true,
  });
  const pin = await flow.prepare();
  await flow.decide(pin, "approve");
  await assert.rejects(flow.integrate(), /Verification is not configured/);
  assert.equal(await git.head(), pin.base);
});

test("checkpoint inspection screens changed files with the built-in scanner", async (t) => {
  const { git, journal, plan, host } = await fixture(t);
  const tree = writeWorkspaceTar([
    {
      path: "hello.txt",
      type: "file",
      mode: 0o644,
      linkname: "",
      data: Buffer.from(["sk", "ant", "fixture".repeat(5)].join("-")),
    },
    {
      path: EXECUTOR_PROGRESS_PATH,
      type: "file",
      mode: 0o644,
      linkname: "",
      data: Buffer.from(
        JSON.stringify({ verified: "", remaining: "", next: "Continue" }),
      ),
    },
  ]);
  const integration = new ReviewedIntegration(
    git,
    {
      runReviewer: host.runReviewer.bind(host),
      runVerification: host.runVerification.bind(host),
      async runWorker(_plan, id, _context, options) {
        assert.ok(options?.inspectWorkerTree);
        await options.inspectWorkerTree(tree);
        return { id: id!, outcome: "ok", artifacts: { files: [], tree } };
      },
    },
    journal,
    {
      worker: plan.worker,
      reviewer: plan.reviewer,
      allowUnverified: true,
      tree: {},
      executorCheckpoint: {
        previous: () => undefined,
        authorize: () => assert.fail("Should refuse the checkpoint"),
        save: () => assert.fail("Should refuse the checkpoint"),
        withhold() {},
      },
    },
  );
  await assert.rejects(integration.prepareCandidate(), {
    code: "credential-leak",
  });
});

test("Executor question schema accepts an envelope exactly at the UTF-8 limit", () => {
  const question = {
    kind: "routine",
    target: "表示順",
    evidence: "現状は昇順です。",
    text: "質問".repeat(300),
  };
  const bytes = Buffer.byteLength(JSON.stringify({ question }));
  question.text += "x".repeat(QUESTION_MAX_BYTES - bytes);
  assert.deepEqual(parseExecutorQuestion(question), question);
  assert.equal(
    parseExecutorQuestion({ ...question, text: question.text + "字" }),
    undefined,
  );
});

test("Executor accepts old stored questions and requires a matching card in new output", () => {
  const legacy = {
    kind: "scope",
    target: "表示順",
    evidence: "一覧の調整も必要です。",
    text: "一覧も変更してよいですか？",
  };
  const card = {
    type: "scope-add",
    question: "一覧も変更しますか？",
    options: [{ label: "変更する", outcome: "範囲 拡大" }],
    points: ["表示がそろう"],
    paths: ["src/list.ts"],
  };
  const validate = (question: object) => {
    const file = { question };
    return validateExecutorQuestion(
      file,
      Buffer.byteLength(JSON.stringify(file)),
    );
  };
  assert.deepEqual(parseExecutorQuestion(legacy), legacy);
  assert.deepEqual(validate({ ...legacy, card }), {
    question: { ...legacy, card },
  });
  for (const [question, field, rule] of [
    [legacy, "question.card", "missing-field"],
    [
      { ...legacy, card: { ...card, type: "executor-pick" } },
      "question.card.type",
      "question-type-mismatch",
    ],
    [
      { ...legacy, card: { ...card, paths: undefined } },
      "question.card.paths",
      "not-array",
    ],
  ] as const) {
    assert.deepEqual(validate(question), {
      question: legacy,
      rejection: { field, rule },
    });
  }
});

for (const [variant, reason] of [
  ["mixed", "invalid-question"],
  ["mixed-incomplete", "scan-incomplete"],
  ["oversized", "invalid-question"],
] as const) {
  test(`question checkpoint handles ${variant} without saving a progress note`, async (t) => {
    const { git, journal, plan, host } = await fixture(t);
    const question = {
      kind: "routine",
      target: "表示順",
      evidence: "現状は昇順です。",
      text:
        variant === "oversized" ? "質問".repeat(350) : "表示順はどうしますか？",
    };
    const payload =
      variant === "oversized"
        ? { question }
        : {
            question,
            verified: "verified",
            remaining: "remaining",
            next: "next",
          };
    const data = Buffer.from(JSON.stringify(payload));
    if (variant === "oversized") {
      assert.ok(data.byteLength > QUESTION_MAX_BYTES);
      assert.ok(question.text.length < 1024);
      assert.equal(parseExecutorQuestion(question), undefined);
    }
    const tree = writeWorkspaceTar([
      {
        path: EXECUTOR_PROGRESS_PATH,
        type: "file",
        mode: 0o644,
        linkname: "",
        data,
      },
    ]);
    let saved = false;
    let secretScreened = false;
    const integration = new ReviewedIntegration(
      git,
      {
        runReviewer: host.runReviewer.bind(host),
        runVerification: host.runVerification.bind(host),
        async runWorker(_plan, id, _context, options) {
          await options!.inspectWorkerTree!(tree, async (...sources) => {
            assert.ok(sources.includes(question.text));
            secretScreened = true;
          });
          return { id: id!, outcome: "ok", artifacts: { files: [], tree } };
        },
      },
      journal,
      {
        worker: plan.worker,
        reviewer: plan.reviewer,
        allowUnverified: true,
        tree: {},
        async scanCandidate(...sources) {
          if (variant === "mixed-incomplete" && sources.includes(question.text))
            throw new Error("fixture scanner unavailable");
        },
        executorCheckpoint: {
          previous: () => undefined,
          authorize(note, bytes, isQuestion) {
            assert.equal(note, undefined);
            assert.equal(bytes, data.byteLength);
            assert.equal(isQuestion, true);
          },
          save(_commit, note, captured) {
            assert.equal(note, undefined);
            assert.equal(captured, reason);
            saved = true;
          },
          withhold: () =>
            assert.fail("Should classify the question checkpoint"),
        },
      },
    );
    await assert.rejects(integration.prepareCandidate(), WorkerCheckpointSaved);
    assert.ok(secretScreened);
    assert.ok(saved);
  });
}
