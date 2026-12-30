import { storedObject } from "../src/local-orchestrator/stored-json.ts";
import { seedLegacyConciergeGrant } from "./local-orchestrator-fixture.ts";
import { goalAcceptanceTask } from "../src/local-orchestrator/next-task.ts";
import { createRequire } from "node:module";
import {
  parseChecksConfig,
  resolveChecks,
} from "../src/local-orchestrator/checks.ts";
import { claudeResult } from "./local-orchestrator-fixture.ts";
import {
  configRoot,
  loadConfig,
  resolvedChecks,
  userConfigPath,
  writePrivateConfig,
} from "../src/config/layers.ts";
import { requireV2Publish } from "../src/publish/tasks.ts";
import { addProject } from "../src/config/projects.ts";
import { EnvironmentStore } from "../src/environments/store.ts";
import { identifyEnvironment } from "../src/environments/adapter.ts";
import { bunAdapter } from "../src/environments/bun.ts";
import { resolveTarget } from "../src/local-orchestrator/target.ts";
import { configEnv, fixtureGit, initConfigRepo } from "./config-fixture.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { Duplex, PassThrough } from "node:stream";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { SqliteAudit } from "../src/audit.ts";
import { IntegrationJournal } from "../src/integration-journal.ts";
import {
  CODEX_INSTRUCTION_LITERAL_MAX_BYTES,
  INSTRUCTION_LAYERS_MAX_BYTES,
  InstructionLayerError,
} from "../src/instruction-layers.ts";
import { ALPINE_3_23 } from "../src/image-recipes.ts";
import {
  claudeCodeProvider,
  claudeCodeTools,
  type ClaudeCodeAuth,
} from "../src/claude-code.ts";
import {
  conciergeCommand,
  conciergeContext,
  contextManifestMaxBytes,
  parseConciergeMode,
  snapshotConciergeRepo,
  conciergeActionsIgnoredInV2,
  startConcierge,
  type ConciergeDeps,
} from "../src/local-orchestrator/concierge.ts";
import { conciergeV2Guide } from "../src/local-orchestrator/concierge-command.ts";
import { createOnDemandConcierge } from "../src/local-orchestrator/concierge-on-demand.ts";
import { queueDecisionAskBack } from "../src/local-orchestrator/decision-ask-back.ts";
import { saveExecutorQuestion } from "../src/local-orchestrator/executor-question.ts";
import { exportOrchestrator } from "../src/local-orchestrator/export.ts";
import { CONCIERGE_RECYCLE_ABORT } from "../src/local-orchestrator/concierge-recycle.ts";
import {
  attachConciergeConsole,
  createConciergeTerminalHub,
} from "../src/local-orchestrator/concierge-terminal.ts";
import {
  draftConciergeGoal,
  serveHostApiConnection,
  type HostApiOptions,
  type ExecutionRequester,
} from "../src/local-orchestrator/host-api.ts";
import {
  LiveBase,
  LIVE_BASE_ON_DEMAND_MS,
} from "../src/local-orchestrator/live-base.ts";
import {
  ContractError,
  validateGoalContent,
} from "../src/local-orchestrator/model.ts";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import { configuredVerification } from "../src/local-orchestrator/verification.ts";
import { ResearchService } from "../src/local-orchestrator/research.ts";
import { EXECUTOR_PROGRESS_PATH } from "../src/local-orchestrator/feedback-bundle.ts";
import { v2Diagnosis } from "../src/local-orchestrator/investigator-store.ts";
import { writeWorkspaceTar } from "../src/oci-image.ts";
import { localMainCommit } from "../src/local-orchestrator/tasks.ts";
import { MICROSANDBOX_LIMITS } from "../src/microsandbox.ts";
import {
  createExclusiveVmJobWaiter,
  createVmJobWaiter,
  tryStartVmJob,
  vmJobHeld,
} from "../src/local-orchestrator/vm-job.ts";
import { workplaceStop } from "../src/local-orchestrator/workplace.ts";
import {
  conductorMsbHomeDigest,
  conductorOwnerVerifier,
} from "../src/local-orchestrator/workplace-update-control.ts";
import { microsandboxNameReservation } from "../src/microsandbox-name.ts";
import { ProfileCatalog } from "../src/sandbox-profiles.ts";
import {
  HostAuditError,
  TrustedHost,
  type BoundSandboxRuntime,
} from "../src/trusted-host.ts";
import { fakeGateway } from "./fake-gateway.ts";
import {
  conciergeFailure,
  recordWorkplaceCheckConfiguration,
} from "../spike/local-orchestrator/concierge.ts";
import {
  loadClaudeConfig,
  userStateDirectory,
} from "../src/local-orchestrator/claude-config.ts";
import { createSecretScreen } from "../src/secret-file.ts";
import {
  conciergeContainmentFingerprint,
  conciergeContainmentInputs,
  hasConciergeSecretTestPass,
  recordConciergeSecretTestPass,
  recordSecretTestPass,
  secretTestFacts,
} from "../src/local-orchestrator/secret-test-record.ts";

const auth = {
  mode: "operator-credential",
  variable: "ANTHROPIC_API_KEY",
  header: "x-api-key",
} as const;

test("Workplace records configured Checks and continues when the evidence write fails", () => {
  const checks = resolveChecks(
    parseChecksConfig(
      {
        definitions: [
          {
            name: "unit",
            argv: ["bun", "test"],
            where: "verification-vm",
            mode: "gate",
            inputs: ["package.json"],
            when: ["before-pr"],
          },
        ],
      },
      "approved",
    ),
  )!;
  const defaults = {
    version: 1 as const,
    research: { concurrency: 1, standby: 0, queue: 0 },
  };
  const config = { ...defaults, checks };
  const approved = {
    version: 1 as const,
    commit: "a".repeat(40),
    blob: "b".repeat(40),
    config,
  };
  const calls: unknown[][] = [];
  const messages: string[] = [];
  const store = {
    recordCheckConfiguration(...args: unknown[]) {
      calls.push(args);
      return true;
    },
  };
  const log = (message: string) => void messages.push(message);
  recordWorkplaceCheckConfiguration(
    store,
    { config: defaults, approved: undefined },
    log,
  );
  assert.deepEqual(calls, []);
  recordWorkplaceCheckConfiguration(store, { config, approved }, log);
  assert.deepEqual(calls, [[checks, approved.commit]]);
  assert.deepEqual(messages, []);
  assert.doesNotThrow(() =>
    recordWorkplaceCheckConfiguration(
      {
        recordCheckConfiguration() {
          throw new Error("database details");
        },
      },
      { config, approved },
      log,
    ),
  );
  assert.deepEqual(messages, ["checks-configuration-record-failed"]);
});
const install = {
  binary: "/host/untrusted; binary",
  packageDir: "/host/untrusted packages",
};
const model = "claude-model.1";
const fixtureMsbHomeDigest = "c".repeat(64);
const conciergeProfile = {
  image: `localhost/agent-bootstrap/concierge@sha256:${"c".repeat(64)}`,
  memoryMiB: 2048,
  cpus: 2,
};
const conciergeSecretConfig = {
  version: 1,
  mounts: {
    history: {
      mode: "rw",
      volume: "private",
      dir: "history",
      path: "/mnt/history",
      actors: ["Concierge"],
    },
  },
  secrets: { fixture: { keychainService: "test-only" } },
  secretEnv: {
    FIXTURE_TOKEN: { secret: "fixture", actors: ["Concierge", "Executor"] },
  },
} as const;

async function fixture<T>(
  run: (
    root: string,
    store: OrchestratorStore,
    target: Awaited<ReturnType<typeof resolveTarget>>,
    bindLiveBase: (current: (() => Promise<string>) | undefined) => void,
  ) => Promise<T>,
) {
  // macOS keeps the socket path short under /private/tmp; Linux CI has /tmp.
  const root = await mkdtemp(
    join(existsSync("/private/tmp") ? "/private/tmp" : tmpdir(), "lo-test-"),
  );
  try {
    const repo = initConfigRepo(join(root, "repo"));
    let readLiveBase: (() => Promise<string>) | undefined;
    const store = OrchestratorStore.open(
      join(root, "state.db"),
      () => readLiveBase?.() ?? localMainCommit(repo, true),
    );
    try {
      const env = configEnv(root);
      addProject(repo, undefined, env);
      return await run(
        repo,
        store,
        await resolveTarget(repo, repo, env),
        (current) => {
          readLiveBase = current;
        },
      );
    } finally {
      store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function startFixtureConcierge(
  deps: ConciergeDeps,
  options: Omit<
    Parameters<typeof startConcierge>[1],
    "conductorMsbHomeDigest"
  > & {
    conductorMsbHomeDigest?: string;
  },
) {
  const unavailable = async () =>
    assert.fail("unexpected Worker or Verification");
  const directory = options.target!.directory;
  return startConcierge(
    {
      ...deps,
      config: {
        ...deps.config,
        publish: deps.config.publish ?? { enabled: true },
      },
      hostCheckPaths: deps.hostCheckPaths ?? {
        agentHome: directory,
        auditRoot: directory,
        tryJobSlot: () => () => {},
        tryRecoverySlot: () => () => {},
      },
      verification:
        deps.verification ??
        configuredVerification({ profile: "base", argv: ["fixture-check"] }),
      host: {
        prepareConciergeVolume: deps.host.prepareConciergeVolume.bind(
          deps.host,
        ),
        runConcierge: deps.host.runConcierge.bind(deps.host),
        runPlanner: deps.host.runPlanner.bind(deps.host),
        runReviewer: deps.host.runReviewer.bind(deps.host),
        runWorker: deps.host.runWorker?.bind(deps.host) ?? unavailable,
        runVerification:
          deps.host.runVerification?.bind(deps.host) ?? unavailable,
        ...(deps.host.runInvestigator && {
          runInvestigator: deps.host.runInvestigator.bind(deps.host),
        }),
      },
      ...(!deps.config.publish && {
        createLiveBase: ({
          publish: _publish,
          ...live
        }: ConstructorParameters<typeof LiveBase>[0]) =>
          deps.createLiveBase?.(live) ?? new LiveBase(live),
      }),
    },
    {
      ...options,
      conductorMsbHomeDigest:
        options.conductorMsbHomeDigest ?? fixtureMsbHomeDigest,
    },
  );
}

test("Concierge rejects missing and invalid ownership digests before startup writes", async () => {
  await fixture(async (repoRoot, store, target) => {
    const unavailable = async () => assert.fail("unexpected startup operation");
    const deps: ConciergeDeps = {
      store,
      config: { version: 1 },
      baseImage: ALPINE_3_23.reference,
      auth,
      install,
      snapshot: unavailable,
      host: {
        prepareConciergeVolume: unavailable,
        runConcierge: unavailable,
        runPlanner: unavailable,
        runReviewer: unavailable,
      },
    };
    const options = { repoRoot, target, model };
    const before = store.listEvents({ limit: 10 });
    for (const launch of [
      options,
      { ...options, conductorMsbHomeDigest: "a".repeat(63) },
      { ...options, schedulerOnly: true },
      {
        ...options,
        schedulerOnly: true,
        conductorMsbHomeDigest: "g".repeat(64),
      },
      {
        ...options,
        workplaceSignal: new AbortController().signal,
        conductorMsbHomeDigest: "",
      },
    ]) {
      await assert.rejects(
        Reflect.apply(startConcierge, undefined, [deps, launch]),
        ContractError,
      );
      assert.equal(store.v2Runtime, false);
      assert.deepEqual(store.reconciliationPreview().sessions, []);
      assert.deepEqual(store.listEvents({ limit: 10 }), before);
    }
  });
});

test("input-less VM gates fail before startup for both default and explicit v2", async () => {
  await fixture(async (repoRoot, store, target) => {
    const unavailable = async () => assert.fail("unexpected host operation");
    const file = join(target.configDirectory, "local.json");
    let launched = false;
    for (const workflow of [undefined, "v2"] as const) {
      writePrivateConfig(file, configRoot(target.env), {
        version: 1,
        ...(workflow && { workflow }),
        publish: { enabled: true },
        checks: {
          definitions: [
            {
              name: "unit",
              argv: ["fixture-check"],
              where: "verification-vm",
              mode: "gate",
              when: ["before-ai-review"],
            },
          ],
        },
      });
      const { config } = loadConfig(target.env, target.configDirectory);
      assert.equal(config.checks?.definitions[0]?.inputs, undefined);
      const running = startConcierge(
        {
          store,
          config,
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          hostCheckPaths: {
            agentHome: target.directory,
            auditRoot: target.directory,
            tryJobSlot: () => () => {},
            tryRecoverySlot: () => () => {},
          },
          async listen() {
            return { async close() {} };
          },
          host: {
            async prepareConciergeVolume() {
              return { reused: false };
            },
            async runConcierge(_plan, id, use) {
              launched = true;
              await use({
                async attach() {
                  return { exitCode: 0 };
                },
              });
              return { id, outcome: "ok" };
            },
            runPlanner: unavailable,
            runReviewer: unavailable,
          },
        },
        {
          repoRoot,
          target,
          model,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
        },
      );
      await assert.rejects(
        running,
        /checks\.definitions\[0\]\.inputs.*at least one grading input/,
      );
      assert.equal(launched, false);
    }
  });
});

test("Concierge secret grants refuse launch before touching the host", async () => {
  await fixture(async (repoRoot, store, target) => {
    const unavailable = async () => assert.fail("The host was touched");
    const deps: ConciergeDeps = {
      store,
      config: conciergeSecretConfig,
      baseImage: ALPINE_3_23.reference,
      conciergeProfile,
      auth: { mode: "external" },
      install,
      snapshot: unavailable,
      host: {
        runPlanner: unavailable,
        runReviewer: unavailable,
        runConcierge: unavailable,
        prepareConciergeVolume: unavailable,
      },
    };
    const state = userStateDirectory(target.env);
    recordSecretTestPass(state, "FIXTURE_TOKEN");
    assert.deepEqual(
      secretTestFacts(deps.config, state, deps.baseImage, conciergeProfile).map(
        ({ passed }) => passed,
      ),
      [true, false],
    );
    for (const resume of [false, true])
      await assert.rejects(
        startFixtureConcierge(deps, {
          repoRoot,
          target,
          model,
          continue: resume,
        }),
        (error: Error) => {
          assert.match(
            error.message,
            /Concierge secret-file grant has no current self-test pass/,
          );
          assert.match(
            conciergeFailure("start", error),
            /Concierge secret-file grant has no current self-test pass/,
          );
          return true;
        },
      );
    await assert.rejects(
      startFixtureConcierge({ ...deps, auth }, { repoRoot, target, model }),
      /Secret grants require claude.auth to be external/,
    );
  });
});

test("Concierge containment changes with each launch and screening input", () => {
  const variable = "FIXTURE_TOKEN";
  const inputs = conciergeContainmentInputs(
    conciergeSecretConfig,
    variable,
    conciergeProfile,
  );
  assert.ok(inputs);
  const expected = conciergeContainmentFingerprint(inputs);
  assert.match(inputs.commands[0]![2]!, /claude_config=\/mnt\/history/);
  assert.ok(inputs.channels.includes("/fixture/events:/lo-events:ro"));
  for (const changed of [
    { commands: inputs.commands.map((argv) => [...argv, "changed"]) },
    { channels: [...inputs.channels, "--changed"] },
    { resources: { ...inputs.resources, memoryMiB: 3072 } },
    { resources: { ...inputs.resources, cpus: 3 } },
    { egress: { ...inputs.egress, hosts: ["changed.invalid"] } },
    { egress: { ...inputs.egress, port: 8443 } },
    { egress: { ...inputs.egress, allowAdditional: true } },
    { screening: inputs.screening + 1 },
  ])
    assert.notEqual(
      conciergeContainmentFingerprint({ ...inputs, ...changed }),
      expected,
    );
  const research = conciergeContainmentInputs(
    {
      ...conciergeSecretConfig,
      secretEnv: {
        FIXTURE_TOKEN: {
          ...conciergeSecretConfig.secretEnv.FIXTURE_TOKEN,
          research: true,
        },
      },
    },
    variable,
    conciergeProfile,
  );
  assert.ok(research);
  assert.notDeepEqual(research.commands, inputs.commands);
});

test("secret-file continuation needs a local conversation file for /repo", async () => {
  await fixture(async (repoRoot) => {
    const command = conciergeCommand(
      { model, continue: true },
      { mode: "secret-file", variable: "FIXTURE_TOKEN" },
      undefined,
      undefined,
      "/mnt/history",
    );
    const script = command.argv[2]!;
    const check = script.slice(
      script.indexOf("    resume=\n"),
      script.indexOf("    cd /repo\n"),
    );
    const flags = script.match(/--permission-mode default([^\n]*)/)?.[1];
    assert.ok(check && flags);
    const run = () =>
      spawnSync(
        "/bin/sh",
        [
          "-ec",
          'claude_config="$1"\n' + check + `printf '%s' ${flags}`,
          "fixture",
          repoRoot,
        ],
        { encoding: "utf8" },
      );
    for (const project of ["projects/-other", "projects/-repo"])
      await mkdir(join(repoRoot, project), { recursive: true });
    await writeFile(join(repoRoot, "projects/-other/other.jsonl"), "{}\n");
    await writeFile(join(repoRoot, "projects/-repo/thread.jsonl"), "");
    const fresh = run();
    assert.equal(fresh.status, 0);
    assert.equal(fresh.stdout, "");
    assert.equal(fresh.stderr.trim().split("\n").length, 1);
    assert.match(fresh.stderr, /no \/repo conversation history/);
    await writeFile(join(repoRoot, "projects/-repo/thread.jsonl"), "{}\n");
    const resumed = run();
    assert.equal(resumed.status, 0);
    assert.equal(resumed.stdout, "--continue");
    assert.equal(resumed.stderr, "");
  });
});

test("secret-file launches keep containment and ignore a recorded recovery grant", async () => {
  await fixture(async (repoRoot, store, target) => {
    const unavailable = async () =>
      assert.fail("Unexpected legacy or scheduled host call");
    await writeFile(join(repoRoot, "README.md"), "Fixture repository");
    fixtureGit(repoRoot, "add", "README.md");
    fixtureGit(repoRoot, "commit", "-m", "Add fixture file");
    const state = userStateDirectory(target.env);
    const variable = "FIXTURE_TOKEN";
    let resumed = false;
    seedLegacyConciergeGrant(store);
    const config = conciergeSecretConfig;
    recordConciergeSecretTestPass(config, state, variable, conciergeProfile);
    for (const resources of [{ memoryMiB: 3072 }, { cpus: 3 }])
      assert.equal(
        hasConciergeSecretTestPass(config, state, variable, {
          ...conciergeProfile,
          ...resources,
        }),
        false,
      );
    assert.equal(
      hasConciergeSecretTestPass(config, state, variable, conciergeProfile),
      true,
    );
    assert.equal(
      hasConciergeSecretTestPass(config, state, variable, {
        ...conciergeProfile,
        image: conciergeProfile.image.replace(/c$/, "d"),
      }),
      false,
    );
    assert.equal(
      hasConciergeSecretTestPass(
        config,
        state,
        variable,
        conciergeProfile,
        "1.0.0",
      ),
      false,
    );
    for (const revised of [
      {
        ...config,
        mounts: { history: { ...config.mounts.history, dir: "different" } },
      },
      {
        ...config,
        secretEnv: {
          FIXTURE_TOKEN: { ...config.secretEnv.FIXTURE_TOKEN, research: true },
        },
      },
    ])
      assert.equal(
        hasConciergeSecretTestPass(revised, state, variable, conciergeProfile),
        false,
      );
    assert.deepEqual(
      secretTestFacts(
        config,
        state,
        ALPINE_3_23.reference,
        conciergeProfile,
      ).map(({ passed }) => passed),
      [false, true],
    );

    const sockets: string[] = [];
    const cleaned: string[] = [];
    let reads = 0;
    const deps: ConciergeDeps = {
      store,
      config,
      baseImage: ALPINE_3_23.reference,
      conciergeProfile,
      auth: { mode: "external" },
      install,
      snapshot: unavailable,
      async readSecret(service) {
        assert.equal(service, "test-only");
        return Buffer.from(`synthetic-value-${++reads}`);
      },
      async openSecretDelivery(root, variable, value) {
        const hostPath = join(root, `fixture-secret-${reads}`);
        const screen = createSecretScreen(value);
        return {
          hostPath,
          variable,
          matches: screen.matches,
          matchesExact: screen.matchesExact,
          snapshotForResearch: screen.snapshot,
          authorize() {},
          auditFailed: false,
          acknowledged: false,
          async close() {
            cleaned.push(hostPath);
          },
          clearScreen: screen.close,
        };
      },
      recordSecretRefusal: unavailable,
      async attachConsole(attach) {
        const { finished } = await attach({ cols: 80, rows: 24, data() {} });
        return finished;
      },
      async scan() {},
      createEventChannel() {
        return assert.fail("legacy Monitor setup");
      },
      async listen({ secretFile, monitor }) {
        assert.equal(monitor, undefined);
        assert.equal(secretFile?.research, false);
        assert.equal(secretFile?.delivery(), undefined);
        return {
          async close() {
            assert.equal(secretFile?.delivery(), undefined);
          },
        };
      },
      host: {
        runPlanner: unavailable,
        runReviewer: unavailable,
        prepareConciergeVolume: unavailable,
        async runConcierge(plan, id, use, context, options) {
          assert.equal(plan.sandbox.provider, undefined);
          assert.equal(context, undefined);
          const spec = plan.sandbox.interactive;
          assert.ok(spec && "secretFile" in spec);
          assert.equal(spec.secretFile, true);
          assert.equal("stateVolume" in spec, false);
          assert.equal("eventsDir" in spec, false);
          assert.equal((await lstat(spec.snapshotDir)).mode & 0o777, 0o755);
          assert.equal(
            (await lstat(dirname(spec.snapshotDir))).mode & 0o777,
            0o700,
          );
          assert.equal(
            (await lstat(join(spec.snapshotDir, ".commits"))).mode & 0o777,
            0o755,
          );
          assert.equal(
            (await lstat(join(spec.snapshotDir, "current", "README.md"))).mode &
              0o777,
            0o644,
          );
          assert.equal(options?.secretTest, "passed");
          assert.ok(options?.secretFile);
          assert.ok(options.secretFile.matches(`synthetic-value-${reads}`));
          assert.equal(options.secretFile.variable, variable);
          sockets.push(options.secretFile.hostPath);
          const value = await use({
            async attach(command, sink) {
              assert.equal(sink?.cols, 80);
              assert.equal(sink?.rows, 24);
              const script = command.argv[2]!;
              assert.match(
                script,
                /--mcp-config .* --strict-mcp-config --setting-sources ''/,
              );
              assert.match(script, /--disable-slash-commands/);
              assert.match(script, /--append-system-prompt "\$system_prompt"/);
              assert.match(
                script,
                /--tools Bash,Read,Grep,Glob,Monitor --model 'claude-model\.1' --permission-mode default/,
              );
              assert.equal(script.includes("--continue"), resumed);
              assert.doesNotMatch(
                script,
                /Host events reach you through Monitor|Concierge actions are on for Task recovery/,
              );
              assert.equal(script.includes("LO_MOUNT_RESTRICTED"), false);
              assert.equal(script.includes("synthetic-value-"), false);
              assert.equal(script.includes("Use orchestrator research"), false);
              return {
                terminal: { write() {}, resize() {} },
                finished: Promise.resolve({ exitCode: 0 }),
              };
            },
          });
          return { id, outcome: "ok", value };
        },
      },
    };
    for (const mode of ["auto", "plan", "acceptEdits"] as const)
      await assert.rejects(
        startFixtureConcierge(deps, { repoRoot, target, model, mode }),
        /requires permission mode default/,
      );
    assert.equal(reads, 0);
    for (const resume of [false, true]) {
      resumed = resume;
      const result = await startFixtureConcierge(deps, {
        repoRoot,
        target,
        model,
        continue: resumed,
      });
      assert.equal(result.exitCode, 0);
    }
    assert.equal(
      store
        .listEvents({ limit: 100 })
        .filter(({ kind }) => kind === "concierge.actions-enabled").length,
      1,
    );
    assert.equal(new Set(sockets).size, 2);
    assert.deepEqual(cleaned, sockets);
  });
});

test("the direct Concierge console restores the TTY when PTY input fails", async () => {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode(value: boolean) {
      this.isRaw = value;
    },
  });
  const output = Object.assign(new PassThrough(), {
    isTTY: true,
    columns: 80,
    rows: 24,
  });
  const failure = new Error("PTY write failed");
  const received: string[] = [];
  const sizes: [number, number][] = [];
  const running = attachConciergeConsole(
    async (sink) => {
      assert.equal(sink.cols, 80);
      assert.equal(sink.rows, 24);
      sink.data(Buffer.from("hello\u001b]52;c;hidden\u0007!"));
      return {
        terminal: {
          resize(cols, rows) {
            sizes.push([cols, rows]);
          },
          write(chunk) {
            received.push(Buffer.from(chunk).toString());
            throw failure;
          },
        },
        finished: new Promise(() => {}),
      };
    },
    undefined,
    input as unknown as typeof process.stdin,
    output as unknown as typeof process.stdout,
  );
  const failed = assert.rejects(running, failure);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(input.isRaw, true);
  output.columns = 100;
  output.emit("resize");
  input.write("interactive input");
  await failed;
  assert.equal(input.isRaw, false);
  assert.equal(input.listenerCount("data"), 0);
  assert.equal(output.listenerCount("resize"), 0);
  assert.equal(output.read().toString(), "hello!");
  assert.deepEqual(received, ["interactive input"]);
  assert.deepEqual(sizes, [
    [80, 24],
    [100, 24],
  ]);
});

for (const [signal, exitCode] of [
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
] as const) {
  test(
    `Workplace ${signal} destroys the Concierge sandbox and allows restart`,
    {
      timeout: 5000,
    },
    async () => {
      await fixture(async (repoRoot, store, target) => {
        const stateDirectory = dirname(repoRoot);
        const audit = new SqliteAudit(join(stateDirectory, "audit.sqlite"));
        const managed = join(stateDirectory, "managed.json");
        await writeFile(managed, "{}");
        const signals = new EventEmitter();
        const stop = workplaceStop(signals, () =>
          assert.fail("shutdown timed out"),
        );
        const calls: string[] = [];
        const ready = Promise.withResolvers<void>();
        const destroying = Promise.withResolvers<void>();
        const allowDestroy = Promise.withResolvers<void>();
        let leased = false;
        let active = false;
        let invocationId: string | undefined;
        let sessionId: string | undefined;
        const digest = "b".repeat(64);
        const runtime: BoundSandboxRuntime = {
          netRuleDigest: () => digest,
          async createBound(spec, id) {
            assert.ok(leased);
            assert.equal(active, false);
            active = true;
            invocationId = spec.invocationId;
            return { id, netRuleDigest: digest };
          },
          async create() {
            assert.fail("expected an audited create");
          },
          async createVolume() {
            return { reused: true };
          },
          async exec() {
            assert.fail("expected an interactive attachment");
          },
          async collect() {
            assert.fail("unexpected collection");
          },
          async attachTerminal(_handle, command) {
            const terminal = { write() {}, resize() {} };
            if (!command.signal)
              return { terminal, finished: Promise.resolve({ exitCode: 0 }) };
            const finished = Promise.withResolvers<{ exitCode: null }>();
            command.signal.addEventListener(
              "abort",
              () => {
                finished.resolve({ exitCode: null });
              },
              { once: true },
            );
            ready.resolve();
            return {
              terminal,
              finished: finished.promise,
            };
          },
          async destroy() {
            assert.ok(active && leased);
            assert.equal(
              audit.read(invocationId!).at(-1)?.kind,
              "operation.allowed",
            );
            assert.equal(
              audit.read(invocationId!).at(-1)?.operation,
              "sandbox.destroy",
            );
            calls.push("destroy");
            destroying.resolve();
            await allowDestroy.promise;
            active = false;
          },
        };
        const host = new TrustedHost(
          audit,
          runtime,
          new ProfileCatalog({
            base: { image: ALPINE_3_23.reference },
            concierge: {
              image: `fixture.invalid/concierge@sha256:${"c".repeat(64)}`,
            },
          }),
          {
            config: {
              audit: { mode: "required" },
              telemetry: {
                enabled: false,
                resourceSamplingIntervalMs: 1_000,
                traceSamplingRatio: 1,
              },
            },
            gatewayFactory: fakeGateway(calls).open,
            claude: {
              managedSettings: () => managed,
              note() {},
              mounts: {
                fixture: {
                  volume: "private",
                  dir: "fixture",
                  path: "/mnt/fixture",
                  actors: ["Concierge"],
                },
              },
              async beginMount() {
                assert.equal(leased, false);
                leased = true;
                return {
                  directory: () => repoRoot,
                  prepare() {},
                  ready() {},
                  finish() {
                    assert.equal(active, false);
                    calls.push("release");
                    leased = false;
                  },
                  quarantine() {
                    assert.fail("lease quarantined");
                  },
                };
              },
            },
          },
        );
        const deps: ConciergeDeps = {
          host,
          store,
          auth,
          install,
          config: { version: 1 },
          baseImage: ALPINE_3_23.reference,
          snapshot: snapshotConciergeRepo,
          async listen() {
            return { async close() {} };
          },
        };
        const options = { repoRoot, target, model };
        const running = startFixtureConcierge(deps, {
          ...options,
          terminal: createConciergeTerminalHub(),
          signal: stop.signal,
          onSession(id) {
            sessionId = id;
          },
        });
        try {
          await Promise.race([ready.promise, running]);
          assert.ok(sessionId && store.isActiveConciergeSession(sessionId));
          assert.ok(active && leased);
          signals.emit(signal);
          await Promise.race([destroying.promise, running]);
          signals.emit("SIGTERM");
          assert.equal(stop.exitCode, exitCode);
          allowDestroy.resolve();
          await running;
          assert.deepEqual(calls.slice(-2), ["destroy", "release"]);
          assert.equal(leased, false);
          assert.equal(store.isActiveConciergeSession(sessionId), false);
          assert.equal(
            audit.read(invocationId!).at(-1)?.kind,
            "invocation.finished",
          );
          const next = await startFixtureConcierge(deps, {
            ...options,
            terminal: createConciergeTerminalHub(),
          });
          assert.equal(next.outcome, "ok");
          assert.notEqual(next.sessionId, sessionId);
        } finally {
          if (!stop.signal.aborted) stop.stop();
          allowDestroy.resolve();
          await running.catch(() => {});
          stop.dispose();
          audit.close();
        }
      });
    },
  );
}

for (const ending of [
  "exit",
  "stop",
  "recycle",
  "recycle-nonzero",
  "recycle-cleanup-failed",
  "recycle-api-close-failed",
  "recycle-audit-failed",
] as const) {
  const recycle = ending.startsWith("recycle");
  const cancelled = ending !== "exit";
  test(
    recycle
      ? `Concierge records the session outcome for ${ending} without stopping Workplace writes`
      : cancelled
        ? "workplace cancellation ends the Concierge attachment and session"
        : "workplace feeds filtered PTY output to the hub and reports the Concierge exit",
    { timeout: 5000 },
    async () => {
      await fixture(async (repoRoot, store, target) => {
        const hub = createConciergeTerminalHub();
        const controller = new AbortController();
        const workplace = new AbortController();
        const signal = AbortSignal.any([workplace.signal, controller.signal]);
        let sessionId!: string;
        let operatorStops = 0;
        const deadline = "2026-12-01T00:00:00.000Z";
        const workplaceDue = { reason: "workplace-stop", deadline } as const;
        const exitCode = cancelled && ending !== "recycle-nonzero" ? null : 7;
        const finished = Promise.withResolvers<{ exitCode: number | null }>();
        const started = startFixtureConcierge(
          {
            store,
            config: { version: 1 },
            baseImage: ALPINE_3_23.reference,
            auth,
            install,
            snapshot: snapshotConciergeRepo,
            async listen(options) {
              assert.deepEqual(options.memoryHandoffDue?.(), workplaceDue);
              return {
                async close() {
                  assert.equal(
                    store.isActiveConciergeSession(options.sessionId),
                    false,
                  );
                  if (ending === "recycle-api-close-failed")
                    throw new Error("close failed");
                },
              };
            },
            host: {
              async prepareConciergeVolume() {
                return { reused: false };
              },
              async runConcierge(_plan, id, use) {
                const session = use({
                  async attach(command, sink) {
                    assert.equal(command.signal, signal);
                    assert.ok(sink);
                    assert.deepEqual([sink.cols, sink.rows], [120, 36]);
                    sink.data(Buffer.from("hello\x1b]52;c;hidden\x07!"));
                    command.signal.addEventListener(
                      "abort",
                      () => {
                        finished.resolve({ exitCode });
                      },
                      { once: true },
                    );
                    return {
                      terminal: { write() {}, resize() {} },
                      finished: finished.promise,
                    };
                  },
                });
                await new Promise<void>((resolve) => setImmediate(resolve));
                try {
                  assert.equal(hub.status, "ready");
                  assert.equal(
                    hub.attach(() => {}),
                    Buffer.from("hello!").toString("base64"),
                  );
                  if (recycle) controller.abort(CONCIERGE_RECYCLE_ABORT);
                  else if (cancelled) workplace.abort();
                } finally {
                  if (!signal.aborted) finished.resolve({ exitCode });
                  await session;
                }
                if (ending === "recycle-audit-failed")
                  throw new HostAuditError(id);
                return {
                  id,
                  outcome: "failed",
                  ...(ending === "recycle-cleanup-failed" && {
                    code: "cleanup-failed",
                  }),
                };
              },
              async runPlanner() {
                throw new Error("unexpected Planner");
              },
              async runReviewer() {
                throw new Error("unexpected Reviewer");
              },
            },
          },
          {
            repoRoot,
            target,
            model,
            terminal: hub,
            signal,
            onSession(id) {
              sessionId = id;
            },
            workplaceSignal: workplace.signal,
            workplaceHandoffDue: () => workplaceDue,
            recycleHandoffDue: () => ({ reason: "recycle", deadline }),
            async stopOperatorWrites() {
              operatorStops++;
            },
          },
        );
        if (
          ending === "recycle-audit-failed" ||
          ending === "recycle-api-close-failed"
        )
          await assert.rejects(started);
        else assert.equal((await started).exitCode, exitCode);
        assert.equal(operatorStops, ending === "stop" ? 1 : 0);
        assert.equal(hub.status, "terminal-exited");
        assert.equal(store.isActiveConciergeSession(sessionId), false);
        // API close runs after the session end record; its failure fails the
        // recycle in the lifecycle audit instead.
        const recycled =
          ending === "recycle" || ending === "recycle-api-close-failed";
        assert.deepEqual(
          store.listEvents({ subjectId: sessionId, limit: 1 })[0]?.data,
          {
            mode: "auto",
            status: recycled ? "cancelled" : "failed",
            exitCode,
            ...(recycled && { code: "recycled" }),
            ...(ending === "recycle-cleanup-failed" && {
              code: "cleanup-failed",
            }),
          },
        );
      });
    },
  );
}

const failures = [
  "start",
  "snapshot",
  "context",
  "listen",
  "volume",
  "run",
  "attach",
  "end",
  "close",
] as const;
for (const failure of [undefined, ...failures]) {
  test(
    failure
      ? `Concierge cleans up after ${failure} failure`
      : "Concierge starts and cleans up in order with an exact interactive plan",
    async () => {
      await fixture(async (repoRoot, store, target) => {
        if (!failure)
          store.configureOutputLanguage({ language: "en", source: "local" });
        const log: string[] = [];
        const step = (name: string) => {
          log.push(name);
          if (failure === name) throw new Error(name);
        };
        let snapshotDir: string | undefined;
        let socketDir: string | undefined;
        let sessionId: string | undefined;
        let runtimeId: string | undefined;
        const start = store.startSession.bind(store);
        store.startSession = (actor, runtime) => {
          step("start");
          assert.equal(actor, "Concierge");
          assert.match(runtime, /^[0-9a-f-]{36}$/);
          runtimeId = runtime;
          return start(actor, runtime);
        };
        const end = store.endSession.bind(store);
        store.endSession = (session) => {
          assert.equal(session, sessionId);
          step("end");
          end(session);
        };
        const deps: ConciergeDeps = {
          store,
          config: { version: 1 },
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          createLiveBase(options) {
            snapshotDir = options.mountDir;
            assert.equal(options.sessionId, sessionId);
            assert.ok(store.isActiveConciergeSession(options.sessionId));
            return new LiveBase({
              ...options,
              async extract(...args) {
                step("snapshot");
                return options.extract(...args);
              },
              async context(snapshot) {
                if (failure === "context") throw new Error("context");
                return options.context(snapshot);
              },
            });
          },
          async listen(options) {
            assert.equal(options.sessionId, sessionId);
            socketDir = dirname(options.socketPath);
            assert.match(
              options.socketPath,
              /^(?:\/private\/tmp|\/tmp|\/var\/folders\/.+)\/lo-[^/]+\/h\.sock$/,
            );
            assert.equal((await lstat(socketDir)).mode & 0o777, 0o700);
            step("listen");
            return {
              async close() {
                assert.equal(
                  store.isActiveConciergeSession(options.sessionId),
                  failure === "end",
                );
                assert.ok(await lstat(snapshotDir!));
                step("close");
              },
            };
          },
          host: {
            async prepareConciergeVolume(name) {
              assert.equal(name, target.volume);
              step("volume");
              if (!failure) store.setOutputLanguage("ja", "operator-ui");
              return { reused: true };
            },
            async runConcierge(plan, id, use) {
              step("run");
              const commit = fixtureGit(repoRoot, "rev-parse", "HEAD");
              assert.equal(
                await readlink(join(snapshotDir!, "current")),
                `.commits/${commit}`,
              );
              assert.ok(
                (
                  await lstat(join(snapshotDir!, ".commits", commit))
                ).isDirectory(),
              );
              assert.equal(id, runtimeId);
              assert.deepEqual(plan, {
                sandbox: {
                  profile: "concierge",
                  claude: true,
                  tools: claudeCodeTools(install, "alpine"),
                  provider: claudeCodeProvider(auth),
                  maxLifetimeMs: 28_800_000,
                  interactive: {
                    vsock: { hostPath: join(socketDir!, "h.sock"), port: 5000 },
                    stateVolume: target.volume,
                    snapshotDir,
                  },
                },
              });
              const value = await use({
                async attach(command) {
                  step("attach");
                  assert.ok(command.argv[4]?.includes(commit));
                  assert.deepEqual(
                    command,
                    conciergeCommand(
                      {
                        model,
                        outputLanguage: failure ? undefined : "ja",
                      },
                      auth,
                      {
                        text: command.argv[4]!,
                        base: commit,
                        digest: command.argv[6]!,
                      },
                      command.argv[7]!,
                    ),
                  );
                  return { exitCode: 0 };
                },
              });
              return { id, outcome: "ok", value };
            },
            async runPlanner() {
              throw new Error("unexpected Planner");
            },
            async runReviewer() {
              throw new Error("unexpected Reviewer");
            },
          },
        };
        const started = startFixtureConcierge(deps, {
          repoRoot,
          target,
          model,
          onSession(id) {
            sessionId = id;
          },
        });
        if (failure) await assert.rejects(started);
        else
          assert.deepEqual(await started, {
            sessionId,
            outcome: "ok",
            exitCode: 0,
          });

        if (sessionId) {
          assert.equal(
            store.isActiveConciergeSession(sessionId),
            failure === "end",
          );
          const events = store.listEvents({ subjectId: sessionId, limit: 5 });
          const snapshotted = failure !== "snapshot" && failure !== "context";
          const snapshotCommit = fixtureGit(repoRoot, "rev-parse", "HEAD");
          assert.deepEqual(
            events.map(({ kind }) => kind),
            [
              ...(failure === "end" ? [] : ["session.ended"]),
              ...(!failure ||
              ["run", "attach", "end", "close"].includes(failure)
                ? ["session.memory", "session.instruction-layers"]
                : []),
              snapshotted ? "session.snapshot" : "session.base-refresh-failed",
              "session.started",
            ],
          );
          assert.equal(
            store.sessionSnapshotCommit(sessionId),
            snapshotted ? snapshotCommit : null,
          );
          if (snapshotted)
            assert.deepEqual(
              events.find(({ kind }) => kind === "session.snapshot")?.data,
              { snapshotCommit, source: "local-main" },
            );
          const layerEvent = events.find(
            ({ kind }) => kind === "session.instruction-layers",
          );
          if (layerEvent)
            assert.deepEqual(
              (layerEvent.data as { outputLanguage?: unknown }).outputLanguage,
              failure ? undefined : { language: "ja", source: "workplace" },
            );
        }
        for (const dir of [snapshotDir, socketDir])
          if (dir) await assert.rejects(lstat(dir), { code: "ENOENT" });
        const setup = [
          "start",
          "snapshot",
          "listen",
          "volume",
          "run",
          "attach",
        ];
        const attempted =
          failure === "context"
            ? setup.slice(0, 2)
            : failure && setup.includes(failure)
              ? setup.slice(0, setup.indexOf(failure) + 1)
              : setup;
        const cleanup = failure === "start" ? [] : ["end"];
        if (attempted.includes("volume")) cleanup.push("close");
        assert.deepEqual(log, [...attempted, ...cleanup]);
      });
    },
  );
}

test(
  "drafting after an on-demand refresh saves the pre-refresh snapshot with the proposal",
  { timeout: 15_000 },
  async () => {
    await fixture(async (repoRoot, store, target, bindLiveBase) => {
      let now = 0;
      await writeFile(join(repoRoot, "README.md"), "Original main\n");
      await writeFile(join(repoRoot, "src"), "Original file\n");
      fixtureGit(repoRoot, "add", ".");
      fixtureGit(repoRoot, "commit", "-m", "Add original README");
      const original = fixtureGit(repoRoot, "rev-parse", "HEAD");
      let api: Parameters<NonNullable<ConciergeDeps["listen"]>>[0];
      const budgets = { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 };
      const task = {
        title: "Task",
        description: "",
        acceptance: ["Pass"],
        actor: "Executor",
        profile: "base",
        paths: ["README.md"],
        dependsOn: [],
        budgets,
      };
      await startFixtureConcierge(
        {
          store,
          config: { version: 1 },
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          createLiveBase: (options) =>
            new LiveBase({ ...options, clock: () => now }),
          async listen(options) {
            api = options;
            return { async close() {} };
          },
          host: {
            async prepareConciergeVolume() {
              return { reused: false };
            },
            async runConcierge(plan, id, use) {
              const interactive = plan.sandbox.interactive;
              assert.ok(interactive && "snapshotDir" in interactive);
              const { snapshotDir: mount } = interactive;
              assert.equal(
                await readlink(join(mount, "current")),
                `.commits/${original}`,
              );
              await use({
                async attach() {
                  const { sessionId } = api;
                  await writeFile(join(repoRoot, "README.md"), "Pinned main\n");
                  await rm(join(repoRoot, "src"));
                  await mkdir(join(repoRoot, "src"));
                  await writeFile(join(repoRoot, "src", "index.ts"), "");
                  fixtureGit(repoRoot, "add", ".");
                  fixtureGit(repoRoot, "commit", "-m", "Advance main");
                  const pinned = fixtureGit(repoRoot, "rev-parse", "HEAD");
                  fixtureGit(repoRoot, "checkout", "-b", "work", original);
                  now += LIVE_BASE_ON_DEMAND_MS + 1;
                  const proposal = await draftConciergeGoal(
                    validateGoalContent({
                      title: "Goal",
                      description: "",
                      acceptance: ["Pass"],
                      scope: {
                        paths: [...task.paths, "src"],
                        profiles: [task.profile],
                        actors: [task.actor],
                        maxTasks: 1,
                        budgets,
                      },
                    }),
                    api,
                  );
                  assert.ok(typeof proposal === "object");
                  assert.equal(store.sessionSnapshotCommit(sessionId), pinned);
                  assert.partialDeepStrictEqual(
                    store
                      .listEvents({
                        subjectId: proposal.id,
                        limit: 10,
                      })
                      .find(({ kind }) => kind === "goal.proposed")?.data,
                    {
                      snapshotCommit: original,
                    },
                  );
                  const receipt = await store.decideAsync(proposal.id, {
                    digest: proposal.digest,
                    decision: "approve",
                    answerer: { kind: "human", channel: "operator-ui" },
                  });
                  assert.ok(receipt.goalId);
                  assert.equal(
                    await readlink(join(mount, "current")),
                    `.commits/${pinned}`,
                  );
                  assert.equal(
                    await readFile(join(mount, "current", "README.md"), "utf8"),
                    "Pinned main\n",
                  );
                  assert.equal(
                    await readFile(
                      join(mount, ".commits", original, "README.md"),
                      "utf8",
                    ),
                    "Original main\n",
                  );
                  assert.deepEqual(
                    store
                      .listEvents({ subjectId: sessionId, limit: 20 })
                      .filter(({ kind }) => kind === "session.snapshot")
                      .map(({ data }) => data),
                    [pinned, original].map((snapshotCommit) => ({
                      snapshotCommit,
                      source: "local-main",
                    })),
                  );
                  assert.equal(store.goalWorkflow(receipt.goalId), "v2");
                  assert.equal(store.goalDecomposition(receipt.goalId), null);
                  return { exitCode: 0 };
                },
              });
              return { id, outcome: "ok" };
            },
            async runPlanner() {
              return assert.fail("on-demand Concierge ran Planner");
            },
            async runVerification() {
              throw new Error("Unexpected Verification");
            },
            async runReviewer() {
              throw new Error("Unexpected Reviewer");
            },
          },
        },
        {
          repoRoot,
          target,
          model,
          onLiveBase: bindLiveBase,
          workplaceSignal: new AbortController().signal,
        },
      );
    });
  },
);

for (const autoBuild of [undefined, false, true]) {
  test(`Concierge uses ${autoBuild === undefined ? "the default" : "the explicit"} automatic build setting (${autoBuild === true ? "enabled" : "disabled"}) for Tasks`, async () => {
    await fixture(async (repoRoot, store, target) => {
      await writeFile(join(repoRoot, "package.json"), '{"name":"fixture"}');
      await writeFile(
        join(repoRoot, "bun.lock"),
        '{"lockfileVersion":1,"packages":{}}',
      );
      fixtureGit(repoRoot, "add", "package.json", "bun.lock");
      fixtureGit(repoRoot, "commit", "-m", "Add Bun inputs");
      const budgets = { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 };
      store.configureWorkflow("v2");
      store.configureNextTaskSource({ next: goalAcceptanceTask });
      const goal = store.proposeGoal(
        {
          title: "Goal",
          description: "",
          acceptance: ["Pass"],
          scope: {
            paths: ["package.json"],
            profiles: ["bun"],
            actors: ["Executor"],
            maxTasks: 1,
            budgets,
          },
        },
        { kind: "operator" },
      );
      const { goalId } = await store.decideAsync(goal.id, {
        decision: "approve",
        digest: goal.digest,
        answerer: { kind: "human" },
      });
      assert.ok(goalId);
      const task = store.listTasks(goalId)[0]!;
      const stop = new AbortController();
      let buildAttempts = 0;
      let workerRuns = 0;
      const digest = "a".repeat(64);
      const taskEnvironment = {
        ...(autoBuild === false && { autoBuild: true }),
        profile: {
          image: `localhost/agent-bootstrap/bun@sha256:${digest}`,
          recipeDigest: digest,
          memoryMiB: 2048,
          cpus: 2,
        },
        allow: [],
        requireAudit() {},
        host: {
          msbHome: target.directory,
          env: target.env,
          store: new EnvironmentStore(target.project.id, target.env),
          async run(): Promise<never> {
            throw new Error("Unexpected sandbox command");
          },
          async openGateway(): Promise<never> {
            buildAttempts++;
            throw new Error("Stop fixture build before opening a gateway");
          },
        },
      };
      await startFixtureConcierge(
        {
          store,
          config: {
            version: 1,
            environment: {
              enabled: true,
              ...(autoBuild !== undefined && { autoBuild }),
            },
          },
          taskEnvironment,
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          async listen() {
            return { async close() {} };
          },
          host: {
            async prepareConciergeVolume() {
              return { reused: false };
            },
            async runConcierge() {
              return assert.fail("unexpected Concierge");
            },
            async runWorker() {
              workerRuns++;
              throw new Error("Unexpected Worker");
            },
            async runVerification() {
              throw new Error("Unexpected Verification");
            },
            async runPlanner() {
              throw new Error("Unexpected Planner");
            },
            async runReviewer() {
              throw new Error("Unexpected Reviewer");
            },
          },
        },
        {
          repoRoot,
          target,
          model,
          schedulerOnly: true,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]),
          wakeTaskPublisher() {
            if (store.v2Task(task.id)?.holdReason) stop.abort();
          },
        },
      );
      assert.equal(
        store.v2Task(task.id)?.holdReason,
        autoBuild ? "env-build-failed" : "env-missing",
      );
      assert.equal(buildAttempts, autoBuild ? 1 : 0);
      assert.equal(workerRuns, 0);
    });
  });
}

test("Concierge drains the active Planner and cancels only session-owned queued work on exit", async () => {
  await fixture(async (repoRoot, store, target) => {
    await writeFile(join(repoRoot, "README.md"), "Planner context");
    fixtureGit(repoRoot, "add", "README.md");
    fixtureGit(repoRoot, "commit", "-m", "Planner context");
    let requester: ExecutionRequester;
    let firstId: string;
    let secondId: string;
    let hostId: string;
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const interrupted = store.requestResearch({
      callerExecutionId: "previous-concierge",
      callerActor: "Concierge",
      question: "Where are the public release notes?",
    });
    assert.equal(interrupted.status, "requested");
    const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
      Database: new (path: string) => {
        query(sql: string): { run(...values: string[]): void };
        close(): void;
      };
    };
    const db = new Database(join(dirname(repoRoot), "state.db"));
    try {
      db.query("UPDATE research_calls SET created_at = ? WHERE id = ?").run(
        "2000-01-01T00:00:00.000Z",
        interrupted.id,
      );
    } finally {
      db.close();
    }
    const result = await startFixtureConcierge(
      {
        store,
        config: { version: 1 },
        baseImage: ALPINE_3_23.reference,
        auth,
        install,
        snapshot: snapshotConciergeRepo,
        async listen(options) {
          assert.partialDeepStrictEqual(store.researchCall(interrupted.id), {
            status: "failed",
            failureCode: "interrupted",
          });
          assert.ok(options.requester);
          requester = options.requester;
          return {
            async close() {
              assert.equal(store.getExecution(firstId)?.status, "timed-out");
              assert.equal(
                store.isActiveConciergeSession(options.sessionId),
                false,
              );
            },
          };
        },
        host: {
          async prepareConciergeVolume() {
            return { reused: false };
          },
          async runConcierge(_plan, id, use) {
            await use({
              async attach() {
                const sessionId = store.listEvents({ limit: 1 })[0]!.subjectId;
                const input = {
                  sessionId,
                  mode: "goal-design",
                  brief: "a plan",
                } as const;
                firstId = await requester.requestPlanner(input);
                await entered.promise;
                secondId = await requester.requestPlanner(input);
                assert.equal(store.getExecution(secondId)?.status, "queued");
                hostId = store.createExecution({
                  actor: "Planner",
                  mode: "goal-design",
                  requestedBy: { kind: "host" },
                }).id;
                return { exitCode: 17 };
              },
            });
            return { id, outcome: "failed" };
          },
          async runPlanner(plan, id) {
            assert.ok(id);
            assert.deepEqual(
              plan.sandbox.readOnlyFiles?.map(({ path }) => path),
              [
                "request.json",
                "repo/context-manifest.json",
                "repo/files.txt",
                "repo/README.md",
                "instruction-layers.txt",
              ],
            );
            entered.resolve();
            await finish.promise;
            return { id, outcome: "timed-out" };
          },
          async runReviewer() {
            throw new Error("unexpected Reviewer");
          },
        },
      },
      {
        repoRoot,
        target,
        model,
        mode: "plan",
        onRunnerDrain() {
          assert.equal(store.getExecution(firstId)?.status, "running");
          finish.resolve();
        },
      },
    );
    assert.equal(result.outcome, "failed");
    assert.equal(result.exitCode, 17);
    assert.equal(store.getExecution(firstId!)?.status, "timed-out");
    assert.equal(store.getExecution(secondId!)?.status, "cancelled");
    assert.equal(store.getExecution(hostId!)?.status, "queued");
  });
});

for (const drainTimesOut of [false, true])
  test(
    drainTimesOut
      ? "Concierge closes a v2 session after a timed-out drain finishes"
      : "Concierge keeps its v2 session active until the Worker drains",
    { timeout: 15_000 },
    async (t) => {
      await fixture(async (repoRoot, store, target) => {
        await writeFile(join(repoRoot, "README.md"), "Worker context");
        fixtureGit(repoRoot, "add", "README.md");
        fixtureGit(repoRoot, "commit", "-m", "Worker context");
        store.configureNextTaskSource({ next: goalAcceptanceTask });
        store.configureWorkflow("v2");
        const proposal = store.proposeGoal(
          {
            title: "Run a v2 Task",
            description: "",
            acceptance: ["Pass"],
            scope: {
              paths: ["README.md"],
              profiles: ["base"],
              actors: ["Executor"],
              maxTasks: 1,
              budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 },
            },
          },
          { kind: "operator" },
        );
        const { goalId } = await store.decideAsync(proposal.id, {
          digest: proposal.digest,
          decision: "approve",
          answerer: { kind: "human" },
        });
        const entered = Promise.withResolvers<string>();
        const finish = Promise.withResolvers<void>();
        const draining = Promise.withResolvers<void>();
        const stop = new AbortController();
        let sessionId: string | undefined;
        let runnerDrain: Promise<void> | undefined;
        writePrivateConfig(
          join(target.configDirectory, "local.json"),
          configRoot(target.env),
          {
            version: 1,
            workflow: "v2",
            publish: { enabled: true },
            checks: {
              definitions: [
                {
                  name: "unit",
                  argv: ["fixture-check"],
                  where: "verification-vm",
                  mode: "gate",
                  when: ["before-ai-review"],
                  inputs: ["scripts/check.sh"],
                },
              ],
            },
          },
        );
        const layers = loadConfig(target.env, target.configDirectory);
        const effective = loadClaudeConfig(
          target.env,
          target.configDirectory,
          undefined,
          layers,
        );
        assert.equal(layers.config.verification, undefined);
        assert.equal(resolvedChecks(layers)?.definitions[0]?.name, "unit");
        requireV2Publish(
          layers.config.workflow === "v2",
          layers.config.verification,
          effective.config.publish,
          resolvedChecks(layers),
        );
        const { checks: _checks, ...configWithoutChecks } = effective.config;
        const running = startFixtureConcierge(
          {
            store,
            config: drainTimesOut ? configWithoutChecks : effective.config,
            checkConfiguration: {
              gitDir: join(target.directory, "repository.git"),
              readLocal: () => ({ checks: layers.local.checks }),
            },
            createLiveBase: ({ publish: _publish, ...liveOptions }) =>
              new LiveBase(liveOptions),
            baseImage: ALPINE_3_23.reference,
            auth,
            install,
            snapshot: snapshotConciergeRepo,
            hostCheckPaths: {
              agentHome: target.directory,
              auditRoot: target.directory,
              tryJobSlot: () => () => {},
              tryRecoverySlot: () => () => {},
            },
            async listen(options) {
              assert.equal(drainTimesOut, false);
              sessionId = options.sessionId;
              return { async close() {} };
            },
            host: {
              async prepareConciergeVolume() {
                return { reused: false };
              },
              async runConcierge(_plan, id, use) {
                await use({
                  async attach() {
                    await entered.promise;
                    return { exitCode: 0 };
                  },
                });
                return { id, outcome: "ok" };
              },
              async runWorker(_plan, id) {
                entered.resolve(id!);
                await finish.promise;
                return { id: id!, outcome: "failed" };
              },
              async runVerification() {
                throw new Error("unexpected Verification");
              },
              async runPlanner() {
                throw new Error("unexpected Planner");
              },
              async runReviewer() {
                throw new Error("unexpected Reviewer");
              },
            },
          },
          {
            repoRoot,
            target,
            model,
            mode: "plan",
            signal: stop.signal,
            ...(drainTimesOut && {
              schedulerOnly: true,
              conductorMsbHomeDigest: fixtureMsbHomeDigest,
              workplaceSignal: stop.signal,
            }),
            onRunnerDrain: (drain) => {
              runnerDrain = drain;
              if (drainTimesOut) t.mock.timers.enable({ apis: ["setTimeout"] });
              draining.resolve();
            },
          },
        );
        const deadline = setTimeout(() => {
          const error = new Error(
            "Conductor did not advance from plan to implement promptly",
          );
          entered.reject(error);
          draining.reject(error);
        }, 8000);
        try {
          const workerDraining = async () => {
            const id = await entered.promise;
            if (drainTimesOut) {
              [sessionId] = store.reconciliationPreview().sessions;
              stop.abort();
            }
            await draining.promise;
            return id;
          };
          const id = await Promise.race([
            workerDraining(),
            running.then(() => {
              throw new Error("Concierge exited before the Worker drained");
            }),
          ]);
          assert.ok(sessionId);
          assert.equal(store.getExecution(id)?.status, "running");
          const other = OrchestratorStore.open(
            join(dirname(repoRoot), "state.db"),
            null,
          );
          try {
            assert.ok(
              other.reconciliationPreview().sessions.includes(sessionId),
            );
            assert.equal(other.recoverInterruptedV2Executions(), 0);
            assert.equal(other.getExecution(id)?.status, "running");
            assert.throws(
              () =>
                other.startSession(
                  "Concierge",
                  "second-launcher",
                  true,
                  fixtureMsbHomeDigest,
                ),
              {
                code: "session-busy",
              },
            );
            if (drainTimesOut) {
              t.mock.timers.tick(MICROSANDBOX_LIMITS.maxLifetimeMs + 60_000);
              assert.partialDeepStrictEqual(await running, {
                outcome: "failed",
                code: "concierge-drain-pending",
              });
              assert.ok(
                other.reconciliationPreview().sessions.includes(sessionId),
              );
              assert.equal(other.recoverInterruptedV2Executions(), 0);
              assert.equal(other.getExecution(id)?.status, "running");
              assert.throws(
                () =>
                  other.startSession(
                    "Concierge",
                    "second-scheduler",
                    "scheduler",
                    fixtureMsbHomeDigest,
                  ),
                { code: "session-busy" },
              );
              assert.deepEqual(
                other
                  .listEvents({ subjectId: sessionId, limit: 20 })
                  .find(({ kind }) => kind === "concierge.drain-pending")?.data,
                { code: "concierge-drain-pending" },
              );
              finish.resolve();
              await runnerDrain;
              assert.ok(
                !other.reconciliationPreview().sessions.includes(sessionId),
              );
              assert.equal(other.recoverInterruptedV2Executions(), 0);
              assert.equal(other.getExecution(id)?.status, "failed");
              return;
            }
            finish.resolve();
            await running;
            assert.equal(other.isActiveConciergeSession(sessionId), false);
            assert.equal(other.recoverInterruptedV2Executions(), 0);
            assert.equal(other.getExecution(id)?.status, "failed");
            assert.notDeepEqual(other.getExecution(id)?.result, {
              code: "interrupted",
            });
            assert.ok(store.listTasks(goalId!)[0]);
          } finally {
            other.close();
          }
        } finally {
          if (drainTimesOut) t.mock.timers.reset();
          clearTimeout(deadline);
          stop.abort();
          finish.resolve();
          await running.catch(() => {});
          await runnerDrain?.catch(() => {});
        }
      });
    },
  );

test("Concierge refuses further Planner work after a failed execution audit write", async () => {
  await fixture(async (repoRoot, store, target) => {
    let api: Parameters<NonNullable<ConciergeDeps["listen"]>>[0];
    let plannerCalls = 0;
    const failed = Promise.withResolvers<void>();
    store.startExecution = () => {
      failed.resolve();
      throw new Error("simulated audit failure");
    };
    const deps: ConciergeDeps = {
      store,
      config: { version: 1 },
      baseImage: ALPINE_3_23.reference,
      auth,
      install,
      snapshot: snapshotConciergeRepo,
      async listen(options) {
        api = options;
        return { async close() {} };
      },
      host: {
        async prepareConciergeVolume() {
          return { reused: true };
        },
        async runConcierge(_plan, id, use) {
          const value = await use({
            async attach() {
              const input = {
                mode: "goal-design",
                brief: "plan",
                sessionId: api.sessionId,
              } as const;
              assert.ok(api.requester);
              const first = await api.requester.requestPlanner(input);
              await failed.promise;
              await new Promise<void>((resolve) => setImmediate(resolve));
              await assert.rejects(
                api.requester.requestPlanner(input),
                /concierge-runner-failed/,
              );
              assert.equal(store.getExecution(first)?.status, "queued");
              return { exitCode: 0 };
            },
          });
          return { id, outcome: "ok", value };
        },
        async runPlanner() {
          plannerCalls++;
          throw new Error("unexpected Planner");
        },
        async runReviewer() {
          throw new Error("unexpected Reviewer");
        },
      },
    };
    await assert.rejects(
      startFixtureConcierge(deps, { repoRoot, target, model }),
      /concierge-drain-failed/,
    );
    assert.equal(plannerCalls, 0);
  });
});

for (const mode of [
  "recorded",
  "reconciled",
  "legacy",
  "legacy-resident",
] as const) {
  test(`v2 Workplace checks the old session's ownership before startup (${mode})`, async (t) => {
    await fixture(async (repoRoot, store, target) => {
      const operatorReconcile = mode === "reconciled";
      const legacy = mode === "legacy" || mode === "legacy-resident";
      const pid = 12_345;
      const previousSession = randomUUID();
      const previousExecution = randomUUID();
      const goalId = randomUUID();
      const at = new Date().toISOString();
      const home = join(dirname(repoRoot), "msb-fixture");
      await mkdir(home, { mode: 0o700 });
      // The previous release hashed the canonical path supplied by requireMsbHome.
      const homeDigest = createHash("sha256")
        .update(await realpath(home))
        .digest("hex");
      const alias = home + "-alias";
      await symlink(home, alias);
      assert.equal(conductorMsbHomeDigest(alias), homeDigest);
      const otherHome = home + "-other";
      await mkdir(otherHome, { mode: 0o700 });
      store.workflowWrite((db, audit) => {
        db.query(
          `INSERT INTO actor_sessions (id, actor, runtime_id, status, session_kind, started_at)
          VALUES (?, 'Concierge', ?, 'active', ?, ?)`,
        ).run(
          previousSession,
          randomUUID(),
          mode === "legacy-resident" ? "resident" : "scheduler",
          at,
        );
        db.query(
          `INSERT INTO events (id, at, kind, subject_kind, subject_id, session_id, data)
          VALUES (?, ?, 'session.started', 'session', ?, ?, ?)`,
        ).run(
          randomUUID(),
          at,
          previousSession,
          previousSession,
          JSON.stringify({
            pid,
            ...(!legacy && { msbHomeDigest: homeDigest }),
          }),
        );
        audit.append("conductor.execution-started", "goal", goalId, {
          executionId: previousExecution,
          pid,
          // Exercise the older PID-only journal records on the operator path.
          ...(!operatorReconcile && { sessionId: previousSession }),
          work: "plan",
          version: { task: null, note: null, trigger: null },
        });
      });
      const vm = "fixture-planner";
      const reservation = microsandboxNameReservation(home, vm);
      let lease = operatorReconcile;
      let livenessChecks = 0;
      let lookupFailure = "ESRCH";
      if (operatorReconcile) {
        await writeFile(
          reservation,
          JSON.stringify({
            kind: "sandbox",
            pid,
            created: true,
            label:
              "agent-bootstrap-create=11111111-1111-1111-1111-111111111111",
          }),
          { mode: 0o600 },
        );
      }
      const originalKill = process.kill;
      t.mock.method(
        process,
        "kill",
        (owner: number, signal?: number | NodeJS.Signals) => {
          if (owner !== pid || signal !== 0) return originalKill(owner, signal);
          livenessChecks++;
          throw Object.assign(new Error("fixture process lookup"), {
            code: lookupFailure,
          });
        },
      );
      const verifyOwner = conductorOwnerVerifier(alias, {
        "fixture-volume": {
          hasLeaseForPid: (owner) => lease && owner === pid,
        },
      });
      await assert.rejects(verifyOwner(pid, true), {
        code: "conductor-previous-resources-active",
        ownershipProblem: "missing-home",
      });
      const noHostCall = async () => assert.fail("unexpected host operation");
      const order: string[] = [];
      for (const method of [
        "recoverConductorSessions",
        "recoverConductorExecutions",
        "recoverInterruptedV2Executions",
      ] as const) {
        const real = store[method];
        t.mock.method(store, method, (...args: unknown[]) => {
          order.push(method);
          return Reflect.apply(real, store, args);
        });
      }
      const run = (stop: AbortController, verifier = verifyOwner) =>
        startFixtureConcierge(
          {
            store,
            config: { version: 1, workflow: "v2" },
            baseImage: ALPINE_3_23.reference,
            auth,
            install,
            snapshot: snapshotConciergeRepo,
            host: {
              prepareConciergeVolume: noHostCall,
              runConcierge: noHostCall,
              runPlanner: noHostCall,
              runReviewer: noHostCall,
            },
          },
          {
            repoRoot,
            target,
            model,
            schedulerOnly: true,
            signal: stop.signal,
            verifyConductorOwner: verifier,
            conductorMsbHomeDigest: conductorMsbHomeDigest(alias),
            onConductorReady() {
              order.push("publisher");
            },
            onSchedulerReady() {
              order.push("ready");
              stop.abort();
            },
          },
        );
      const settled = () =>
        store
          .listEvents({ subjectId: goalId, limit: 20 })
          .find(({ kind }) => kind === "conductor.execution-finished");
      if (legacy) {
        const reportsMissingDigest = (error: unknown) => {
          const message = conciergeFailure("launch Workplace", error);
          assert.match(message, /missing MSB_HOME digest/);
          assert.match(
            message,
            /previous compatible release.*3c09c65.*76370c7.*original MSB_HOME.*same target and database/,
          );
          assert.match(
            message,
            /agent-bootstrap --target <path> reconcile.*start its Workplace.*Stop it normally/,
          );
          return true;
        };
        // Even an empty resource directory and a stopped PID cannot establish ownership.
        await assert.rejects(
          run(new AbortController(), async () => true),
          reportsMissingDigest,
        );
        assert.deepEqual(order, ["recoverConductorSessions"]);
        assert.deepEqual(store.reconciliationPreview().sessions, [
          previousSession,
        ]);
        const ended = () =>
          store
            .listEvents({ subjectId: previousSession, limit: 5 })
            .filter(({ kind }) => kind === "session.ended")
            .map(({ data }) => data);
        assert.deepEqual(ended(), []);
        assert.equal(settled(), undefined);
        // Reconcile on the current release closes the session but cannot verify its work.
        store.reconcile(store.reconciliationPreview());
        order.length = 0;
        await assert.rejects(run(new AbortController()), reportsMissingDigest);
        assert.deepEqual(order, [
          "recoverConductorSessions",
          "recoverConductorExecutions",
        ]);
        assert.deepEqual(ended(), [
          { code: "interrupted", origin: "operator" },
        ]);
        assert.equal(settled(), undefined);
        assert.equal(livenessChecks, 0);
        return;
      }
      await assert.rejects(
        run(new AbortController(), conductorOwnerVerifier(otherHome, {})),
        /conductor-previous-resources-active/,
      );
      assert.deepEqual(order, ["recoverConductorSessions"]);
      assert.equal(settled(), undefined);
      assert.equal(livenessChecks, 0);
      order.length = 0;
      if (operatorReconcile) {
        const reportsResources = (error: unknown) => {
          const message = conciergeFailure("launch Workplace", error);
          for (const detail of [
            "conductor-previous-resources-active",
            vm,
            reservation,
            "fixture-volume",
            "Recover after a crash",
          ])
            assert.ok(message.includes(detail), message);
          return true;
        };
        await assert.rejects(run(new AbortController()), reportsResources);
        assert.deepEqual(order, ["recoverConductorSessions"]);
        assert.deepEqual(store.reconciliationPreview().sessions, [
          previousSession,
        ]);
        store.reconcile(store.reconciliationPreview());
        order.length = 0;
        await assert.rejects(
          run(new AbortController(), conductorOwnerVerifier(otherHome, {})),
          /conductor-previous-resources-active/,
        );
        assert.deepEqual(order, [
          "recoverConductorSessions",
          "recoverConductorExecutions",
        ]);
        assert.equal(settled(), undefined);
        lookupFailure = "EPERM";
        assert.equal(await verifyOwner(pid, undefined, homeDigest), false);
        livenessChecks = 0;
        order.length = 0;
        await assert.rejects(run(new AbortController()), reportsResources);
        assert.deepEqual(order, [
          "recoverConductorSessions",
          "recoverConductorExecutions",
        ]);
        assert.equal(settled(), undefined);
        assert.equal(livenessChecks, 0);
        await rm(reservation);
        lease = false;
        order.length = 0;
      }
      assert.equal((await run(new AbortController())).outcome, "ok");
      assert.deepEqual(order, [
        "recoverConductorSessions",
        "recoverConductorExecutions",
        "recoverInterruptedV2Executions",
        "publisher",
        "ready",
      ]);
      assert.deepEqual(store.reconciliationPreview().sessions, []);
      assert.equal(livenessChecks, operatorReconcile ? 0 : 1);
      assert.partialDeepStrictEqual(settled()?.data, {
        executionId: previousExecution,
        outcome: "interrupted",
        reason: "runtime-restarted",
      });
    });
  });
}

for (const scenario of [
  "stop",
  "drain failure",
  "no host-check attempt",
  "aborted boot",
] as const) {
  test(`Concierge releases its exclusive turn after ${scenario}`, async () => {
    await fixture(async (repoRoot, store, target) => {
      const stop = new AbortController();
      const hostCheck = createExclusiveVmJobWaiter(target.env);
      const boot = createExclusiveVmJobWaiter(target.env);
      const afterDrain = Promise.withResolvers<void>();
      let blocker: (() => void) | undefined;
      let factoryCalls = 0;
      let approvedRead = 0;
      let failedDrain = false;
      let failOnNextProbe = false;
      const originalHostCheckJob = store.hostCheckJob.bind(store);
      store.hostCheckJob = () => {
        if (failOnNextProbe) {
          failOnNextProbe = false;
          throw new Error("fixture drain failure");
        }
        return originalHostCheckJob();
      };
      store.hasApprovedHostCheck = () => true;
      store.activeHostCheckGates = () => {
        approvedRead++;
        return [];
      };
      const holdTurn = () => {
        blocker = tryStartVmJob(target.env);
        assert.ok(blocker);
        assert.equal(hostCheck.tryStart(), undefined);
        assert.equal(hostCheck.pending, true);
        blocker();
        blocker = undefined;
        assert.equal(tryStartVmJob(target.env), undefined);
      };
      const unavailable = async () => assert.fail("unexpected actor or VM");
      const deps: ConciergeDeps = {
        store,
        config: { version: 1 },
        baseImage: ALPINE_3_23.reference,
        auth,
        install,
        snapshot: snapshotConciergeRepo,
        hostCheckPaths: {
          agentHome: target.directory,
          auditRoot: target.directory,
          tryJobSlot: () => assert.fail("expected the exclusive waiter"),
          tryRecoverySlot: () => assert.fail("unexpected recovery"),
          exclusiveWaiter() {
            switch (factoryCalls++) {
              case 0:
                return {
                  ...hostCheck,
                  async poll(run) {
                    try {
                      return await hostCheck.poll(run);
                    } catch (error) {
                      failedDrain = true;
                      throw error;
                    } finally {
                      afterDrain.resolve();
                    }
                  },
                };
              case 1:
                return boot;
              default:
                return createExclusiveVmJobWaiter(target.env);
            }
          },
        },
        note(message) {
          if (
            scenario === "aborted boot" &&
            message.startsWith("Waiting to start Concierge.")
          ) {
            assert.equal(boot.pending, true);
            stop.abort();
          }
        },
        async listen() {
          return { async close() {} };
        },
        host: {
          async prepareConciergeVolume() {
            return { reused: true };
          },
          async runConcierge(_plan, id, use) {
            assert.notEqual(scenario, "aborted boot");
            await use({
              async attach() {
                // Attach runs synchronously before the initial drain starts.
                if (scenario !== "stop") holdTurn();
                failOnNextProbe = scenario === "drain failure";
                await afterDrain.promise;
                if (scenario === "stop") holdTurn();
                else assert.equal(hostCheck.pending, false);
                if (scenario === "no host-check attempt")
                  assert.equal(approvedRead, 0);
                return { exitCode: 0 };
              },
            });
            return { id, outcome: "ok" };
          },
          runPlanner: unavailable,
          runReviewer: unavailable,
          runWorker: unavailable,
          runVerification: unavailable,
        },
      };
      try {
        if (scenario === "aborted boot") {
          blocker = tryStartVmJob(target.env);
          assert.ok(blocker);
        }
        const running = startFixtureConcierge(deps, {
          repoRoot,
          target,
          model,
          signal: stop.signal,
        });
        if (scenario === "aborted boot") {
          await assert.rejects(running, { name: "AbortError" });
          blocker?.();
          blocker = undefined;
        } else if (scenario === "drain failure") {
          await assert.rejects(running, /concierge-drain-failed/);
          assert.equal(failedDrain, true);
        } else {
          await running;
        }
        assert.equal(hostCheck.pending, false);
        assert.equal(boot.pending, false);
        const release = tryStartVmJob(target.env);
        assert.ok(release);
        release();
      } finally {
        blocker?.();
        hostCheck.cancel();
        boot.cancel();
      }
    });
  });
}

for (const status of ["interrupted", "tampered", "host-fault"] as const) {
  test(`Concierge directs the operator to Workplace when a host check is ${status}`, async () => {
    await fixture(async (repoRoot, store, target) => {
      store.hostCheckJob = () => ({
        status,
        proposalId: "blocked-check",
        taskId: "task",
        retries: 0,
        name: "fixture",
        msbHome: null,
        pid: 1,
        fault: status === "host-fault" ? "keychain" : null,
      });
      const stop = new AbortController();
      const notes: string[] = [];
      const deps: ConciergeDeps = {
        store,
        config: { version: 1 },
        baseImage: ALPINE_3_23.reference,
        auth,
        install,
        async snapshot() {
          return assert.fail("blocked Concierge tried to snapshot");
        },
        createLiveBase() {
          return assert.fail("blocked Concierge tried to create a live base");
        },
        async listen() {
          return assert.fail("blocked Concierge tried to listen");
        },
        host: {
          async prepareConciergeVolume() {
            return assert.fail("blocked Concierge tried to prepare the VM");
          },
          async runConcierge() {
            return assert.fail("blocked Concierge tried to start the VM");
          },
          async runPlanner() {
            return assert.fail("blocked Concierge tried to run Planner");
          },
          async runReviewer() {
            return assert.fail("blocked Concierge tried to run Reviewer");
          },
        },
        note(message) {
          notes.push(message);
          stop.abort();
        },
      };
      await assert.rejects(
        startFixtureConcierge(deps, {
          repoRoot,
          target,
          model,
          signal: stop.signal,
        }),
        { name: "AbortError" },
      );
      assert.equal(notes.length, 1);
      assert.match(
        notes[0]!,
        status === "host-fault"
          ? /Host check fault \(keychain\).*open Workplace and clear the host check/
          : new RegExp(`open Workplace and clear the ${status} host check`),
      );
    });
  });
}

for (const failure of [
  undefined,
  "read",
  "settings-read",
  "audit",
  "memory-audit",
  "credential",
] as const) {
  test(`Concierge start instruction layers (${failure ?? "success"})`, async () => {
    await fixture(async (repoRoot, store, target) => {
      const rule = "Concierge's committed rule: $(exit 8)";
      const actors = join(repoRoot, ".agent-bootstrap", "actors");
      await mkdir(actors, { recursive: true });
      const file = join(actors, "concierge.md");
      if (failure === "read") await symlink("../../README.md", file);
      else
        await writeFile(
          file,
          failure === "credential" ? "Bearer " + "a".repeat(25) : rule,
        );
      fixtureGit(repoRoot, "add", ".agent-bootstrap/actors/concierge.md");
      fixtureGit(repoRoot, "commit", "-m", "Concierge rule");
      const commit = await localMainCommit(repoRoot);
      let sessionId: string | undefined;
      let apiOptions: HostApiOptions | undefined;
      let repositoryReads = 0;
      let startedAt: number | undefined;
      const first = store.setProjectInstructions(
        "Original operator policy",
        "operator-ui",
        0,
      );
      if (failure === "settings-read") {
        store.getProjectInstructions = () => {
          throw new Error("state unavailable");
        };
      }
      const handoff = await store.putMemory(
        {
          key: "handoff",
          summary: "Start here",
          tags: [],
          body: "Carry forward the open item. $(exit 7)",
        },
        { channel: "cli" },
      );
      await store.putMemory(
        {
          key: "decision/pinned",
          summary: "Pinned note",
          tags: ["pinned"],
          body: "Hidden raw note",
        },
        { channel: "cli" },
      );
      let launches = 0;
      if (failure === "memory-audit") {
        const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
          Database: new (path: string) => {
            exec(sql: string): void;
            close(): void;
          };
        };
        const db = new Database(join(dirname(repoRoot), "state.db"));
        try {
          db.exec(`CREATE TRIGGER reject_startup_memory BEFORE INSERT ON events
            WHEN NEW.kind = 'session.memory' BEGIN SELECT RAISE(ABORT, 'audit failed'); END`);
        } finally {
          db.close();
        }
      }
      if (failure === "audit") {
        store.recordSessionInstructionLayers = () => {
          throw new Error("layer audit failed");
        };
      }
      const result = startFixtureConcierge(
        {
          store,
          config: { version: 1 },
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          createLiveBase(options) {
            return new LiveBase({
              ...options,
              readLayers(commit) {
                repositoryReads++;
                return options.readLayers(commit);
              },
            });
          },
          async listen(options) {
            apiOptions = options;
            return { async close() {} };
          },
          host: {
            async prepareConciergeVolume() {
              return { reused: false };
            },
            async runConcierge(plan, id, use) {
              launches++;
              assert.ok(
                startedAt,
                "lifetime clock starts before the sandbox launches",
              );
              const now = Date.now;
              try {
                const lifetime = plan.sandbox.maxLifetimeMs!;
                Date.now = () => startedAt! + lifetime - 1;
                assert.deepEqual(apiOptions?.memoryHandoffDue?.(), {
                  reason: "lifetime",
                  deadline: new Date(startedAt + lifetime).toISOString(),
                });
              } finally {
                Date.now = now;
              }
              const event = store
                .listEvents({ subjectId: sessionId!, limit: 10 })
                .find(({ kind }) => kind === "session.instruction-layers");
              assert.ok(event, "layer audit precedes launch");
              const memoryEvent = store
                .listEvents({ subjectId: sessionId!, limit: 10 })
                .find(({ kind }) => kind === "session.memory");
              assert.ok(memoryEvent, "memory audit precedes launch");
              assert.doesNotMatch(
                JSON.stringify(memoryEvent.data),
                /Carry forward|Pinned note/,
              );
              assert.partialDeepStrictEqual(event.data, {
                instructionLayers: {
                  base: commit,
                  layers: [
                    { name: "product-invariants" },
                    {
                      name: "project-settings",
                      present: true,
                      version: first.version,
                      digest: first.sha256,
                    },
                    { name: "agents-md" },
                    { name: "role" },
                  ],
                },
              });
              assert.doesNotMatch(
                JSON.stringify(event.data),
                /committed rule|operator policy/,
              );
              await use({
                async attach(command) {
                  assert.ok(command.argv[4]?.includes(rule));
                  assert.ok(command.argv[4]?.includes(first.text));
                  assert.ok(command.argv[4]?.includes(commit));
                  assert.ok(!command.argv[2]?.includes(rule));
                  assert.equal(command.argv[5], commit);
                  assert.match(
                    command.argv[7]!,
                    /<<<agent-bootstrap memory DATA begin [0-9a-f]{32}>>>/,
                  );
                  assert.match(command.argv[7]!, /Carry forward the open item/);
                  assert.match(command.argv[7]!, /Pinned note/);
                  assert.doesNotMatch(command.argv[7]!, /Hidden raw note/);
                  assert.equal(
                    command.argv[6],
                    (event.data as { instructionLayers: { digest: string } })
                      .instructionLayers.digest,
                  );
                  assert.match(
                    command.argv[2]!,
                    /Startup instruction layers: commit \$2, digest \$3/,
                  );
                  assert.match(
                    command.argv[2]!,
                    /Discard replacements from previous processes/,
                  );
                  assert.match(
                    command.argv[2]!,
                    /get_instruction_layers whenever the inbox digest differs/,
                  );
                  assert.match(
                    command.argv[2]!,
                    /MAX_MCP_OUTPUT_TOKENS=100000 /,
                  );
                  assert.match(command.argv[2]!, /--continue/);
                  assert.match(
                    command.argv[2]!,
                    /--append-system-prompt "\$system_prompt"/,
                  );
                  return { exitCode: 0 };
                },
              });
              assert.ok(apiOptions);
              const requests = new PassThrough();
              const responses = new PassThrough();
              const socket = Duplex.from({
                readable: requests,
                writable: responses,
              });
              const serving = serveHostApiConnection(
                { socket, stop: new AbortController() },
                apiOptions,
              );
              const replies = createInterface({ input: responses })[
                Symbol.asyncIterator
              ]();
              let requestId = 0;
              const call = async (name: string) => {
                requests.write(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: ++requestId,
                    method: "tools/call",
                    params: { name, arguments: {} },
                  }) + "\n",
                );
                const { result } = JSON.parse((await replies.next()).value!);
                assert.equal(result.isError, undefined);
                return JSON.parse(result.content[0].text);
              };
              const inbox = async () =>
                (await call("get_inbox")).instructionLayers;
              const getLayers = () => call("get_instruction_layers");
              try {
                const original = await inbox();
                assert.equal(original.commit, commit);
                assert.equal(original.text, undefined);
                const second = store.setProjectInstructions(
                  "Updated operator policy",
                  "operator-ui",
                  1,
                );
                const updated = await inbox();
                assert.equal(updated.commit, commit);
                assert.notEqual(updated.digest, original.digest);
                assert.equal(updated.text, undefined);
                assert.partialDeepStrictEqual(await getLayers(), updated);
                assert.match(
                  (await getLayers()).text,
                  /Updated operator policy/,
                );
                assert.deepEqual(await inbox(), {
                  commit,
                  digest: updated.digest,
                });
                store.setProjectInstructions("", "operator-ui", second.version);
                const cleared = await inbox();
                assert.match(
                  (await getLayers()).text,
                  /layer 2 project-settings \(absent\)/,
                );
                assert.notEqual(cleared.digest, updated.digest);
                assert.deepEqual(await inbox(), {
                  commit,
                  digest: cleared.digest,
                });
                assert.equal(repositoryReads, 1);
                store.getProjectInstructions = () => {
                  throw new Error("state unavailable");
                };
                assert.deepEqual(await call("get_inbox"), {
                  items: [],
                  instructionLayers: {
                    error: "instruction-layer-unreadable",
                    next: "Check Project instructions in Workplace and the target state.db, then retry.",
                  },
                  memory: {
                    handoff: {
                      updatedAt: handoff.updatedAt,
                      version: handoff.version,
                    },
                  },
                });
              } finally {
                requests.end();
                await serving;
                responses.destroy();
              }
              return { id, outcome: "ok" };
            },
            async runPlanner() {
              return assert.fail("Planner unexpectedly started");
            },
            async runReviewer() {
              return assert.fail("Reviewer unexpectedly started");
            },
          },
        },
        {
          repoRoot,
          target,
          model,
          continue: true,
          onSandboxStarted(at) {
            startedAt = at;
          },
          onSession(id) {
            sessionId = id;
          },
        },
      );

      if (failure === "read") {
        await assert.rejects(result, (error: unknown) => {
          assert.ok(error instanceof InstructionLayerError);
          assert.equal(error.code, "instruction-layer-invalid");
          assert.ok(conciergeFailure("start", error).includes(error.next));
          return true;
        });
      } else if (failure === "settings-read") {
        await assert.rejects(result, {
          code: "instruction-layer-unreadable",
          source: "project-settings",
          next: "Check Project instructions in Workplace and the target state.db, then retry.",
        });
      } else if (failure === "credential") {
        await assert.rejects(result, { code: "credential-leak" });
      } else if (failure === "audit") {
        await assert.rejects(result, /layer audit failed/);
      } else if (failure === "memory-audit") {
        await assert.rejects(result, { code: "audit-unavailable" });
      } else {
        assert.equal((await result).outcome, "ok");
      }
      assert.equal(launches, failure ? 0 : 1);
      if (failure === "audit" || failure === "memory-audit") return;
      const stateRoot = dirname(repoRoot);
      const analysis = join(stateRoot, "analysis");
      exportOrchestrator(join(stateRoot, "state.db"), analysis);
      const eventsDir = join(analysis, "orchestrator", "events");
      const events = (
        await Promise.all(
          (await readdir(eventsDir))
            .filter((name) => name.endsWith(".jsonl"))
            .map((name) => readFile(join(eventsDir, name), "utf8")),
        )
      ).join("");
      assert.doesNotMatch(events, /committed rule|operator policy/);
      const rows = events
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.ok(rows.some(({ kind }) => kind === "session.started"));
      if (failure === "read") {
        assert.partialDeepStrictEqual(
          rows.find(({ kind }) => kind === "session.base-refresh-failed"),
          { code: "instruction-layer-invalid", source: "local-main" },
        );
      } else if (!failure) {
        assert.deepEqual(
          rows
            .filter(({ kind }) => kind === "session.instruction-layers")
            .map(({ instruction_layers, project_instructions_version }) => ({
              commit: instruction_layers.base,
              project_instructions_version,
            })),
          [1, 2, 2, 3].map((version) => ({
            commit,
            project_instructions_version: version,
          })),
        );
        assert.deepEqual(
          rows
            .filter(({ kind }) => kind === "project.instructions-set")
            .map(({ version }) => version),
          [1, 2, 3],
        );
      }
    });
  });
}

test("Concierge guest command admits only validated options and uses a fixed relay and guest state", () => {
  const alpine = conciergeCommand({ model }, auth);
  const [shell, flags, script] = alpine.argv;
  {
    const prompt = script!;
    assert.match(
      prompt,
      /For Goal drafts: Write each title as a short noun phrase describing what will change/,
    );
    assert.match(prompt, /configured output language/);
    assert.match(
      prompt,
      /at most 20 characters in Japanese and about 40 characters in English/,
    );
    assert.match(
      prompt,
      /document numbers, line numbers and internal identifiers in the description/,
    );
  }
  assert.doesNotMatch(script!, /Keep JSON keys, enum values, identifiers/);
  for (const [language, name] of [
    ["ja", "Japanese"],
    ["en", "English"],
  ] as const) {
    const localized = conciergeCommand(
      { model, outputLanguage: language },
      auth,
    );
    const instruction = ` Write replies to the operator and the titles, descriptions and acceptance criteria of drafts in ${name} (${language}). Keep JSON keys, enum values, identifiers, file paths, commands and code unchanged.`;
    const localizedScript = localized.argv[2]!;
    const systemPrompt = localizedScript.match(
      /system_prompt='([^']*)'\n/,
    )?.[1];
    assert.ok(systemPrompt);
    assert.ok(systemPrompt.endsWith(instruction));
    const appended = systemPrompt.slice(-instruction.length);
    assert.doesNotMatch(appended, /'/);
    assert.equal(localizedScript.replace(appended, ""), script);
    execFileSync("/bin/sh", ["-n"], { input: localizedScript });
  }
  for (const outputLanguage of ["fr", "ja'; echo injected; '", ""])
    assert.throws(
      () =>
        conciergeCommand(
          { model, outputLanguage: outputLanguage as "ja" },
          auth,
        ),
      /Invalid output language/,
    );
  assert.equal(shell, "/bin/sh");
  assert.equal(flags, "-ec");
  assert.deepEqual(alpine.argv.slice(3), ["concierge", "", "", ""]);
  assert.equal(alpine.workdir, "/repo");
  execFileSync("/bin/sh", ["-n"], { input: script! });
  assert.match(script!, /sha256sum -c/);
  assert.match(script!, /apk add --no-network --no-cache/);
  assert.ok(
    script!.includes("test \"$ANTHROPIC_API_KEY\" = '$MSB_ANTHROPIC_API_KEY'"),
  );
  assert.ok(script!.includes('["STDIO","VSOCK-CONNECT:2:5000"]'));
  assert.doesNotMatch(script!, /managed-settings/);
  assert.match(script!, /--strict-mcp-config --setting-sources ''/);
  assert.match(script!, /--append-system-prompt "\$system_prompt"/);
  assert.match(
    script!,
    /host lifecycle signal <id>.*handoffDue\.signalId exactly matches <id>/,
  );
  assert.match(
    script!,
    /system_prompt='[^']*get_inbox[^']*Only the operator can answer gates[^']*'\n/,
  );
  const systemPrompt = script!.match(/^\s*system_prompt='([^'\n]*)'$/m)?.[1];
  assert.ok(systemPrompt);
  for (const text of [
    "draft_task",
    "draft_supersede",
    "confirm_supersede",
    "task-failure signal",
  ])
    assert.ok(!systemPrompt.includes(text), text);
  assert.match(script!, /exec env -i .*HOME=\/state\/home/);
  assert.match(script!, /MCP_TOOL_TIMEOUT=1260000 \\/);
  assert.match(
    script!,
    /Use orchestrator research when you need public web sources/,
  );
  assert.ok(script!.includes("claude_config=/state/claude"));
  assert.ok(script!.includes('CLAUDE_CONFIG_DIR="$claude_config"'));
  assert.ok(
    script!.includes("--model 'claude-model.1' --permission-mode auto"),
  );
  assert.ok(!script!.includes("--continue"));
  for (const mode of ["default", "acceptEdits", "plan", "auto"] as const) {
    assert.equal(parseConciergeMode(mode), mode);
    const resumed = conciergeCommand({ model, mode, continue: true }, auth);
    assert.ok(
      resumed.argv[2]!.includes(`--permission-mode ${mode} --continue`),
    );
  }
  for (const mode of ["auto; ls", "bypassPermissions", "", ["auto"], null])
    assert.throws(() => parseConciergeMode(mode));
  assert.throws(() =>
    conciergeCommand({ model: "m'; touch /repo/file" }, auth),
  );
  assert.throws(() =>
    conciergeCommand({ model }, {
      ...auth,
      variable: "NAME;touch",
    } as ClaudeCodeAuth),
  );
});

test("snapshot uses committed local main, skips .local, and keeps directories private", async () => {
  await fixture(async (repoRoot, _store, projectTarget) => {
    const git = (...args: string[]) =>
      execFileSync("/usr/bin/git", args, {
        cwd: repoRoot,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        stdio: ["ignore", "pipe", "ignore"],
        encoding: "utf8",
      });
    git("init", "--initial-branch=main");
    await mkdir(join(repoRoot, ".local"));
    await mkdir(join(repoRoot, "docs/local-orchestrator"), { recursive: true });
    await writeFile(
      join(repoRoot, ".local/secret"),
      "excluded even when tracked",
    );
    await writeFile(join(repoRoot, "AGENTS.md"), "committed");
    await writeFile(
      join(repoRoot, ".gitattributes"),
      "AGENTS.md filter=fixture\n",
    );
    await writeFile(
      join(repoRoot, "docs/local-orchestrator/stage1.md"),
      "docs",
    );
    await symlink("AGENTS.md", join(repoRoot, "README.md"));
    git(
      "add",
      "AGENTS.md",
      "README.md",
      ".gitattributes",
      "docs",
      ".local/secret",
    );
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "fixture",
    );
    git("checkout", "-b", "feature");
    await writeFile(
      join(repoRoot, "docs/local-orchestrator/feature.md"),
      "feature",
    );
    git("add", "docs/local-orchestrator/feature.md");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "feature only",
    );
    git("config", "filter.fixture.smudge", "printf filtered");
    git("config", "filter.fixture.required", "true");
    await writeFile(join(repoRoot, "AGENTS.md"), "worktree version");
    await writeFile(join(repoRoot, "untracked.txt"), "untracked");

    const snapshot = await snapshotConciergeRepo(
      repoRoot,
      randomUUID(),
      undefined,
      false,
      projectTarget,
    );
    assert.equal(
      await readFile(join(snapshot.dir, "AGENTS.md"), "utf8"),
      "committed",
    );
    assert.equal((await lstat(snapshot.dir)).mode & 0o7777, 0o700);
    assert.equal(
      (await lstat(join(snapshot.dir, "docs/local-orchestrator"))).mode &
        0o7777,
      0o700,
    );
    for (const path of [".local", "state.db", "untracked.txt"])
      await assert.rejects(lstat(join(snapshot.dir, path)), { code: "ENOENT" });
    assert.deepEqual(
      (await conciergeContext(snapshot)).map(({ path }) => path),
      [
        "context-manifest.json",
        "files.txt",
        "docs/local-orchestrator/stage1.md",
      ],
    );
    assert.ok(!snapshot.files.includes(".local/secret"));
    assert.ok(!snapshot.files.includes("docs/local-orchestrator/feature.md"));
    assert.equal(snapshot.commit, git("rev-parse", "refs/heads/main").trim());
    for (const target of ["../outside", "/absolute"]) {
      await rm(join(repoRoot, "README.md"));
      await symlink(target, join(repoRoot, "README.md"));
      git("add", "README.md");
      git(
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "unsafe link",
      );
      await assert.rejects(
        snapshotConciergeRepo(
          repoRoot,
          randomUUID(),
          git("rev-parse", "HEAD").trim(),
          false,
          projectTarget,
        ),
        {
          code: "unsafe-input-symlink",
          message: /Replace absolute or escaping symlinks/,
        },
      );
    }
  });
});

test("Planner selection reserves space for request.json and instruction layers and bounds file count, bytes, and listing", async () => {
  await fixture(async (dir) => {
    const docs = "docs/local-orchestrator";
    await mkdir(join(dir, docs), { recursive: true });
    const { files, fileBytes, workspaceBytes } = MICROSANDBOX_LIMITS;
    const names = Array.from(
      { length: files + 5 },
      (_, n) => `${docs}/${String(n).padStart(3, "0")}.md`,
    );
    await Promise.all(
      names.map((path, index) =>
        writeFile(
          join(dir, path),
          Buffer.alloc(
            index === 0
              ? fileBytes + 1
              : index === 1
                ? 16 * 1024
                : index <= 3
                  ? fileBytes
                  : 0,
          ),
        ),
      ),
    );
    await writeFile(join(dir, "AGENTS.md"), Buffer.alloc(fileBytes));
    const listing = Array.from(
      { length: 2400 },
      (_, n) => `src/${"a".repeat(230)}${n}`,
    );
    const longPath = `${docs}/${"x".repeat(220)}.md`;
    const link = `${docs}/link.md`;
    await symlink("001.md", join(dir, link));
    const oddPath = 'src/odd\n"path".ts';
    const tracked = [
      "AGENTS.md",
      oddPath,
      longPath,
      link,
      ...names,
      ...listing,
    ];
    const context = await conciergeContext({
      dir,
      files: [".local/private", ...tracked],
    });
    assert.equal(context.length, files - 3);
    const [manifestFile] = context;
    assert.equal(manifestFile!.path, "context-manifest.json");
    assert.ok(manifestFile!.bytes.byteLength <= contextManifestMaxBytes);
    const manifest = JSON.parse(Buffer.from(manifestFile!.bytes).toString());
    const indexes = context.filter(({ path }) =>
      /^files(?:-\d+)?\.txt$/.test(path),
    );
    assert.ok(indexes.length >= 2);
    assert.ok(
      indexes.reduce((bytes, index) => bytes + index.bytes.byteLength, 0) <=
        2 * fileBytes,
    );
    const indexFiles = indexes.map(({ path, bytes }, index) => {
      assert.equal(path, index === 0 ? "files.txt" : `files-${index + 1}.txt`);
      const lines = Buffer.from(bytes).toString().split("\n");
      assert.equal(lines.pop(), "");
      const marker = index === indexes.length - 1 ? lines.pop() : undefined;
      return { path, lines, marker };
    });
    const indexed = indexFiles.flatMap(({ lines }) => lines);
    const omittedPaths = tracked.length - indexed.length;
    assert.ok(omittedPaths > 0);
    assert.equal(
      indexFiles.at(-1)!.marker,
      `... truncated: ${omittedPaths} more paths`,
    );
    assert.deepEqual(
      indexed,
      tracked
        .slice(0, indexed.length)
        .map((path) => (path === oddPath ? JSON.stringify(path) : path)),
    );
    assert.partialDeepStrictEqual(manifest, {
      totalPaths: tracked.length,
      indexedPaths: indexed.length,
      truncated: true,
      omittedPaths,
      indexFiles: indexFiles.map(({ path, lines }) => ({
        path,
        pathCount: lines.length,
      })),
      included: context.slice(1 + indexes.length).map(({ path }) => path),
    });
    const reasons = new Map(
      manifest.omitted.map(
        ({ path, reason }: { path: string; reason: string }) => [path, reason],
      ),
    );
    assert.equal(reasons.get(names[0]), "too-large");
    assert.equal(reasons.get(names[2]), "budget");
    assert.equal(reasons.get(names.at(-1)), "budget");
    assert.equal(reasons.get(link), "not-regular-file");
    assert.equal(reasons.get(longPath), "path-too-long");
    assert.ok(context.every(({ bytes }) => bytes.byteLength <= fileBytes));
    assert.ok(!context.some(({ path }) => path === names[0]));
    assert.ok(context.some(({ path }) => path === names[1]));
    assert.ok(
      !context.some(({ path }) => path === names[2] || path === "AGENTS.md"),
    );
    assert.ok(
      context.reduce(
        (size, { bytes }) => size + bytes.byteLength,
        fileBytes +
          INSTRUCTION_LAYERS_MAX_BYTES +
          CODEX_INSTRUCTION_LITERAL_MAX_BYTES,
      ) <= workspaceBytes,
    );
  });
});

test("Concierge refuses explicit v1 without replacing a persisted v2 Task hold", async () => {
  await fixture(async (repoRoot, store, target) => {
    store.configureNextTaskSource({ next: goalAcceptanceTask });
    store.configureWorkflow("v2");
    const proposal = store.proposeGoal(
      {
        title: "Finish a previously registered v2 Goal",
        description: "",
        acceptance: ["Pass"],
        scope: {
          paths: ["README.md"],
          profiles: ["base"],
          actors: ["Executor"],
          maxTasks: 1,
          budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 },
        },
      },
      { kind: "operator" },
    );
    const { goalId } = await store.decideAsync(proposal.id, {
      digest: proposal.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    assert.ok(goalId);
    const task = store.listTasks(goalId)[0]!;
    store.holdSuspendedV2Tasks("workflow-v1-configured");
    const audit = store.listEvents({ limit: 100 });
    const unavailable = async () => assert.fail("unexpected actor");
    await assert.rejects(
      startConcierge(
        {
          store,
          config: { version: 1, workflow: "v1" },
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: unavailable,
          host: {
            prepareConciergeVolume: unavailable,
            runConcierge: unavailable,
            runPlanner: unavailable,
            runReviewer: unavailable,
          },
        },
        {
          repoRoot,
          target,
          model,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
        },
      ),
      /workflow-v1-removed.*local.json/,
    );
    assert.deepEqual(store.listEvents({ limit: 100 }), audit);
    assert.equal(store.goalWorkflow(goalId), "v2");
    const state = store.knownV2Task(task.id)!;
    assert.equal(state.holdReason, "workflow-v1-configured");
    assert.equal(
      store.operatorV2TaskAction(
        task.id,
        state.revision,
        "withdraw",
        "operator-ui",
      )?.holdReason,
      "withdraw-pending",
    );
  });
});

for (const harness of ["claude", "codex"] as const) {
  test(
    `the Concierge launcher resumes a v2 ${harness} Executor with ResearchService attached`,
    { timeout: 10_000 },
    async () => {
      await fixture(async (repoRoot, store, target) => {
        await writeFile(join(repoRoot, "README.md"), "Original content\n");
        await writeFile(join(repoRoot, "package.json"), "{}\n");
        fixtureGit(repoRoot, "add", ".");
        fixtureGit(repoRoot, "commit", "-m", "Add README");
        store.configureNextTaskSource({ next: goalAcceptanceTask });
        store.configureWorkflow("v2");
        const request = store.proposeGoal(
          {
            title: "Update README",
            description: "",
            acceptance: ["Improve README"],
            scope: {
              paths: ["README.md"],
              profiles: ["base"],
              actors: ["Executor"],
              maxTasks: 1,
              budgets: {
                maxExecutionMs: 60_000,
                maxRetries: 2,
                maxTokens: 1000,
              },
            },
          },
          { kind: "operator" },
        );
        const { goalId } = await store.decideAsync(request.id, {
          digest: request.digest,
          decision: "approve",
          answerer: { kind: "human" },
        });
        assert.ok(goalId);
        const unavailable = async () =>
          assert.fail("unexpected actor invocation");
        const research = new ResearchService({
          store,
          host: { runResearcher: unavailable },
          pool: { concurrency: 1, standby: 0, queue: 0 },
        });
        const transcript = Buffer.from(
          '{"text":"Earlier Executor conversation"}\n',
        );
        const codexSessionId = "12345678-1234-1234-1234-123456789abc";
        let firstSession: string | undefined;
        let resumed = false;
        const second = Promise.withResolvers<void>();
        await startConcierge(
          {
            store,
            config: {
              version: 1,
              workflow: "v2",
              publish: { enabled: true },
              ...(harness === "codex" && {
                actors: { Executor: "codex" as const },
                codex: {
                  model: "fixture-model",
                  auth: "siwc" as const,
                  workSession: true,
                },
              }),
            },
            baseImage: ALPINE_3_23.reference,
            verification: configuredVerification({
              profile: "base",
              argv: ["true"],
            }),
            auth,
            install,
            research,
            async readCodexExecutor(_root, options) {
              assert.equal(harness, "codex");
              assert.equal(options.workSessionEnabled, true);
              return { binary: "/fixture/codex", catalog: "{}" };
            },
            createLiveBase: ({ publish: _publish, ...options }) =>
              new LiveBase(options),
            snapshot: snapshotConciergeRepo,
            hostCheckPaths: {
              agentHome: target.directory,
              auditRoot: target.directory,
              tryJobSlot: () => () => {},
              tryRecoverySlot: () => () => {},
            },
            async listen() {
              return { async close() {} };
            },
            host: {
              async prepareConciergeVolume() {
                return { reused: false };
              },
              async runConcierge(_plan, id, use) {
                await use({
                  async attach() {
                    const timeout = setTimeout(
                      () =>
                        second.reject(
                          new Error(
                            `Executor did not resume: ${JSON.stringify({
                              attempted: !!firstSession,
                              tasks: store
                                .listTasks(goalId)
                                .map(({ id, status }) => ({
                                  status,
                                  stage: store.v2Task(id)?.stage,
                                  hold: store.v2Task(id)?.holdReason,
                                })),
                            })}`,
                          ),
                        ),
                      5000,
                    );
                    try {
                      await second.promise;
                    } finally {
                      clearTimeout(timeout);
                    }
                    return { exitCode: 0 };
                  },
                });
                return { id, outcome: "ok" };
              },
              runPlanner: unavailable,
              runReviewer: unavailable,
              runVerification: unavailable,
              async runWorker(plan, id, _context, options) {
                try {
                  assert.equal(options?.research, research);
                  assert.ok(plan.command.researchArgv);
                  assert.ok(plan.command.workSession);
                  assert.equal(plan.command.researchWorkSession, true);
                  const session =
                    harness === "claude"
                      ? plan.command.argv.at(-2)!
                      : codexSessionId;
                  if (firstSession) {
                    assert.equal(session, firstSession);
                    assert.deepEqual(
                      Buffer.from(plan.command.workSession.restore!),
                      transcript,
                    );
                    assert.match(
                      plan.command.researchArgv[2]!,
                      harness === "claude"
                        ? /--resume "\$id"/
                        : new RegExp(`resume .*-- '${session}'`),
                    );
                    resumed = true;
                    second.resolve();
                    return { id: id!, outcome: "failed" };
                  }
                  firstSession = session;
                  assert.equal(plan.command.workSession.restore, undefined);
                  assert.doesNotMatch(
                    plan.command.researchArgv[2]!,
                    /--ephemeral/,
                  );
                  const files = {
                    "README.md": "First checkpoint\n",
                    "package.json": "{}\n",
                    [EXECUTOR_PROGRESS_PATH]: JSON.stringify({
                      verified: "README updated",
                      remaining: "Proofread",
                      next: "Proofread the README",
                    }),
                  };
                  return {
                    id: id!,
                    outcome: "ok",
                    artifacts: {
                      files: [],
                      tree: writeWorkspaceTar(
                        Object.entries(files).map(([path, text]) => ({
                          path,
                          data: Buffer.from(text),
                          linkname: "",
                          mode: 0o644,
                          type: "file" as const,
                        })),
                      ),
                    },
                    workSession: Buffer.concat([
                      Buffer.from(
                        harness === "claude"
                          ? `projects/-workspace/${session}.jsonl\n`
                          : `sessions/2026/12/07/rollout-2026-12-07T00-00-00-${session}.jsonl\n`,
                      ),
                      transcript,
                    ]),
                  };
                } catch (error) {
                  second.reject(error);
                  throw error;
                }
              },
            },
          },
          {
            repoRoot,
            target,
            model,
            conductorMsbHomeDigest: fixtureMsbHomeDigest,
          },
        );
        assert.equal(resumed, true);
      });
    },
  );
}

test(
  "v2 Workplace backs off when Goal planning cannot read fresh main",
  { timeout: 10_000 },
  async (t) => {
    await fixture(async (repoRoot, store, target) => {
      store.configureWorkflow("v2");
      const goal = store.proposeGoal(
        {
          title: "Plan after main is available",
          description: "",
          acceptance: ["Read the current main"],
          scope: {
            paths: ["README.md"],
            actors: ["Executor"],
            profiles: ["base"],
            maxTasks: 1,
            budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 },
          },
        },
        { kind: "operator" },
      );
      const { goalId } = store.decide(goal.id, {
        digest: goal.digest,
        decision: "approve",
        answerer: { kind: "human" },
      });
      assert.deepEqual(store.listTasks(goalId!), []);

      let now = 0;
      let reads = 0;
      let wake: (() => void) | undefined;
      let idle = Promise.withResolvers<void>();
      const stop = new AbortController();
      const noHostCall = async () => assert.fail("unexpected host operation");
      t.mock.method(performance, "now", () => now);
      t.mock.timers.enable({ apis: ["setInterval"] });
      const running = startFixtureConcierge(
        {
          store,
          config: { version: 1, workflow: "v2" },
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          createLiveBase(options) {
            const base = new LiveBase(options);
            const current = base.current.bind(base);
            base.current = async (request) => {
              if (request?.fresh) {
                reads++;
                throw new Error("fixture fresh main unavailable");
              }
              return current(request);
            };
            return base;
          },
          host: {
            prepareConciergeVolume: noHostCall,
            runConcierge: noHostCall,
            runPlanner: noHostCall,
            runReviewer: noHostCall,
          },
        },
        {
          repoRoot,
          target,
          model,
          schedulerOnly: true,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8_000)]),
          registerConductorWake: (callback) => {
            wake = callback;
          },
          onScheduledWork(busy) {
            if (!busy) idle.resolve();
          },
        },
      );
      const earlyExit = running.then(() =>
        assert.fail("scheduler stopped early"),
      );
      async function nextPoll(elapsedMs: number) {
        idle = Promise.withResolvers<void>();
        now += elapsedMs;
        t.mock.timers.tick(elapsedMs);
        await Promise.race([idle.promise, earlyExit]);
      }
      const assertTurns = (expected: number) => {
        assert.equal(reads, expected);
        const events = store.listEvents({ subjectId: goalId!, limit: 50 });
        for (const kind of [
          "conductor.execution-started",
          "conductor.execution-finished",
        ])
          assert.equal(
            events.filter((event) => event.kind === kind).length,
            expected,
          );
        assert.ok(
          !events.some(({ kind }) => kind === "goal.planner-authorized"),
        );
      };
      try {
        await Promise.race([idle.promise, earlyExit]);
        assertTurns(1);
        await nextPoll(1_000);
        assertTurns(1);
        await nextPoll(13_999);
        assertTurns(1);
        await nextPoll(1);
        assertTurns(2);
        idle = Promise.withResolvers<void>();
        wake!();
        await Promise.race([idle.promise, earlyExit]);
        assertTurns(3);
      } finally {
        stop.abort();
        await running;
        t.mock.timers.reset();
      }
    });
  },
);

test(
  "v2 Workplace scheduler drains a running Task and starts its next stage after reopening",
  { timeout: 15_000 },
  async () => {
    await fixture(async (repoRoot, store, target) => {
      await writeFile(join(repoRoot, "README.md"), "Worker context");
      fixtureGit(repoRoot, "add", "README.md");
      fixtureGit(repoRoot, "commit", "-m", "Worker context");
      store.configureNextTaskSource({ next: goalAcceptanceTask });
      store.configureWorkflow("v2");
      const goal = store.proposeGoal(
        {
          title: "Run while Concierge is idle",
          description: "",
          acceptance: ["Read the fixture"],
          scope: {
            paths: ["README.md"],
            actors: ["Executor"],
            profiles: ["base"],
            maxTasks: 1,
            budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 },
          },
        },
        { kind: "operator" },
      );
      const { goalId } = store.decide(goal.id, {
        digest: goal.digest,
        decision: "approve",
        answerer: { kind: "human" },
      });
      const taskId = store.listTasks(goalId!)[0]!.id;
      writePrivateConfig(
        join(target.configDirectory, "local.json"),
        configRoot(target.env),
        {
          version: 1,
          concierge: { idleMinutes: 15, actions: ["recovery"] },
          publish: { enabled: true },
          checks: {
            definitions: [
              {
                name: "unit",
                argv: ["fixture-check"],
                where: "verification-vm",
                mode: "gate",
                when: ["before-ai-review"],
                inputs: ["README.md"],
              },
            ],
          },
        },
      );
      const layers = loadConfig(target.env, target.configDirectory);
      assert.equal(layers.config.concierge?.idleMinutes, 15);
      const stop = new AbortController();
      let workerCalls = 0;
      let verificationCalls = 0;
      let accepting = true;
      let busy = false;
      let wake: ((admissionOpen?: boolean) => void) | undefined;
      const started = Promise.withResolvers<void>();
      const finishWorker = Promise.withResolvers<void>();
      const idle = Promise.withResolvers<void>();
      const releaseWrite = Promise.withResolvers<void>();
      const invalidConfig = Promise.withResolvers<void>();
      let workerSignal: AbortSignal | undefined;
      const stopAtTimeout = AbortSignal.timeout(12_000);
      const noHostCall = async () => assert.fail("unexpected host operation");
      const running = startConcierge(
        {
          store,
          config: layers.config,
          verification: configuredVerification({
            profile: "base",
            argv: ["fixture-check"],
          }),
          createLiveBase: ({ publish: _publish, ...options }) =>
            new LiveBase(options),
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          note(message) {
            if (message.includes("local.json") && message.includes("JSON"))
              invalidConfig.resolve();
          },
          hostCheckPaths: {
            agentHome: target.directory,
            auditRoot: target.directory,
            tryJobSlot: () => {
              const execution = store.currentConductorExecution;
              return () => {
                if (execution?.target.task?.stage !== "implement") return;
                // A lease is released inside its Task's async continuation.
                // The callback and work scheduled by the callback run as host.
                assert.equal(store.currentConductorExecution, undefined);
                setImmediate(() => {
                  try {
                    assert.equal(store.currentConductorExecution, undefined);
                    store.workflowWrite((_db, audit) =>
                      audit.append("conductor.base", "task", taskId, {
                        fixture: "vm-released",
                      }),
                    );
                    releaseWrite.resolve();
                  } catch (error) {
                    releaseWrite.reject(error);
                  }
                });
              };
            },
            tryRecoverySlot: () => () => {},
          },
          listen: noHostCall,
          host: {
            prepareConciergeVolume: noHostCall,
            runConcierge: noHostCall,
            runPlanner: noHostCall,
            runReviewer: noHostCall,
            async runVerification(_plan, id) {
              verificationCalls++;
              stop.abort();
              return { id: id!, outcome: "cancelled" };
            },
            async runWorker(_plan, id) {
              workerSignal = store.requireConductorExecution().abort.signal;
              workerCalls++;
              started.resolve();
              await finishWorker.promise;
              return {
                id: id!,
                outcome: "ok",
                artifacts: {
                  files: [],
                  tree: writeWorkspaceTar([
                    {
                      path: "README.md",
                      data: Buffer.from("Worker finished the fixture.\n"),
                      linkname: "",
                      mode: 0o644,
                      type: "file",
                    },
                  ]),
                },
              };
            },
          },
        },
        {
          repoRoot,
          target,
          model,
          schedulerOnly: true,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
          signal: AbortSignal.any([stop.signal, stopAtTimeout]),
          canStartWork: () => accepting,
          registerConductorWake: (callback) => {
            wake = callback;
          },
          onScheduledWork(value) {
            busy = value;
            if (!value && !accepting) idle.resolve();
          },
        },
      );
      let sessionId: string;
      try {
        const earlyExit = running.then(() =>
          assert.fail("scheduler stopped early"),
        );
        await Promise.race([started.promise, earlyExit]);
        assert.equal(busy, true);
        const configFile = join(target.configDirectory, "local.json");
        const validConfig = await readFile(configFile);
        await writeFile(configFile, "{");
        wake!();
        await Promise.race([invalidConfig.promise, earlyExit]);
        assert.equal(workerSignal?.aborted, false);
        assert.equal(store.v2Task(taskId)?.stage, "implement");
        await writeFile(configFile, validConfig);
        accepting = false;
        wake!(false);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(busy, true);
        assert.equal(verificationCalls, 0);
        finishWorker.resolve();
        await Promise.race([idle.promise, earlyExit]);
        await Promise.race([releaseWrite.promise, earlyExit]);
        assert.equal(busy, false);
        assert.equal(verificationCalls, 0);
        assert.equal(store.v2Task(taskId)?.stage, "check");
        assert.ok(
          store
            .listEvents({ limit: 100 })
            .some(
              ({ kind, data }) =>
                kind === "conductor.execution-finished" &&
                (data as { version: { task?: { stage: string } } }).version.task
                  ?.stage === "check",
            ),
        );
        accepting = true;
        wake!(true);
        const result = await running;
        assert.equal(result.outcome, "ok");
        sessionId = result.sessionId;
      } finally {
        finishWorker.resolve();
        stop.abort();
        await running;
      }
      assert.equal(workerCalls, 1);
      assert.equal(
        verificationCalls,
        1,
        JSON.stringify(store.knownV2Task(taskId)),
      );
      const kinds = store.listEvents({ limit: 100 }).map(({ kind }) => kind);
      assert.ok(kinds.includes("conductor.base"));
      assert.deepEqual(
        store
          .listEvents({ subjectId: sessionId, limit: 20 })
          .find(({ kind }) => kind === "session.started")?.data,
        {
          actor: "Concierge",
          sessionKind: "scheduler",
          pid: process.pid,
          msbHomeDigest: fixtureMsbHomeDigest,
        },
      );
      assert.deepEqual(store.reconciliationPreview().sessions, []);
    });
  },
);

for (const mode of ["verification", "review"] as const) {
  test(
    `D20 Workplace restarts a pinned ${mode} stage after stopping its VM`,
    { timeout: 18_000 },
    async () => {
      await fixture(async (repoRoot, store, target) => {
        await writeFile(join(repoRoot, "README.md"), "Worker context\n");
        fixtureGit(repoRoot, "add", "README.md");
        fixtureGit(repoRoot, "commit", "-m", "Worker context");
        store.configureNextTaskSource({ next: goalAcceptanceTask });
        store.configureWorkflow("v2");
        const proposal = store.proposeGoal(
          {
            title: "Resume validation on the saved candidate",
            description: "",
            acceptance: ["Update the README"],
            scope: {
              paths: ["README.md"],
              actors: ["Executor"],
              profiles: ["base"],
              maxTasks: 1,
              budgets: {
                maxExecutionMs: 10_000,
                maxRetries: 1,
                maxTokens: 500,
              },
            },
          },
          { kind: "operator" },
        );
        const { goalId } = store.decide(proposal.id, {
          digest: proposal.digest,
          decision: "approve",
          answerer: { kind: "human" },
        });
        const taskId = store.listTasks(goalId!)[0]!.id;
        const heldStage = mode === "verification" ? "check" : "ai-review";
        const nextStage =
          mode === "verification" ? "ai-review" : "human-review";
        const entered = Promise.withResolvers<AbortSignal>();
        const calls = { worker: 0, verification: 0, review: 0 };
        const waitForStop = async (signal: AbortSignal | undefined) => {
          assert.ok(signal);
          entered.resolve(signal);
          if (!signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
        };
        const unavailable = async () =>
          assert.fail("unexpected host operation");
        const host: ConciergeDeps["host"] = {
          prepareConciergeVolume: unavailable,
          runConcierge: unavailable,
          runPlanner: unavailable,
          async runWorker(_plan, id) {
            calls.worker++;
            return {
              id: id!,
              outcome: "ok",
              artifacts: {
                files: [],
                tree: writeWorkspaceTar([
                  {
                    path: "README.md",
                    data: Buffer.from("The Worker saved a candidate.\n"),
                    mode: 0o644,
                    linkname: "",
                    type: "file",
                  },
                ]),
              },
            };
          },
          async runVerification(plan, id) {
            calls.verification++;
            if (mode === "verification" && calls.verification === 1) {
              await waitForStop(plan.command.signal);
              return {
                id: id!,
                outcome: "cancelled",
                infrastructureFailure: {},
              };
            }
            return {
              id: id!,
              outcome: "ok",
              response: Buffer.from('{"review":"pass"}'),
            };
          },
          async runReviewer(plan, id) {
            calls.review++;
            if (mode === "review" && calls.review === 1) {
              await waitForStop(plan.command.signal);
              return { id: id!, outcome: "cancelled" };
            }
            return {
              id: id!,
              outcome: "ok",
              response: Buffer.from(
                claudeResult({ result: '{"review":"pass"}' }),
              ),
            };
          },
        };
        const deps = {
          config: { version: 1, workflow: "v2" },
          baseImage: ALPINE_3_23.reference,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          host,
        } as const;
        const launch = {
          repoRoot,
          target,
          model,
          schedulerOnly: true,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
        } as const;
        const stop = new AbortController();
        const running = startFixtureConcierge(
          { ...deps, store },
          {
            ...launch,
            signal: AbortSignal.any([stop.signal, AbortSignal.timeout(7_000)]),
          },
        );
        try {
          const vmSignal = await Promise.race([
            entered.promise,
            running.then(() => assert.fail(`${mode} never started`)),
          ]);
          assert.equal(vmSignal.aborted, false);
          stop.abort();
          assert.equal((await running).outcome, "ok");
          assert.equal(vmSignal.aborted, true);
        } finally {
          stop.abort();
          await running;
        }
        const pinned = store.knownV2Task(taskId)!;
        assert.equal(pinned.stage, heldStage);
        assert.equal(pinned.holdReason, null);
        assert.ok(pinned.candidateCommit && pinned.candidateDigest);
        assert.partialDeepStrictEqual(
          store.recentTaskExecutions(taskId).find((run) => run.mode === mode),
          {
            status: "failed",
            result: { code: "interrupted", stoppedByConductor: true },
          },
        );
        const journal = new IntegrationJournal(
          join(
            target.directory,
            "integrations",
            taskId,
            `v2-${pinned.journalAttempt}`,
          ),
          taskId,
        );
        assert.equal((await journal.read()).at(-1)?.kind, `${mode}.authorized`);
        const checks = () =>
          store.workflowRead((db) =>
            db
              .query<{ status: string }>(
                "SELECT status FROM check_runs WHERE task_id = ? ORDER BY rowid",
              )
              .all(taskId)
              .map(({ status }) => status),
          );
        assert.deepEqual(
          checks(),
          mode === "verification" ? ["interrupted"] : ["passed"],
        );

        const reopened = OrchestratorStore.open(
          join(dirname(repoRoot), "state.db"),
          null,
        );
        const stopped = new AbortController();
        try {
          const result = await startFixtureConcierge(
            { ...deps, store: reopened },
            {
              ...launch,
              signal: AbortSignal.any([
                stopped.signal,
                AbortSignal.timeout(7_000),
              ]),
              wakeTaskPublisher() {
                const current = reopened.knownV2Task(taskId)!;
                if (current.stage === nextStage || current.holdReason)
                  stopped.abort();
              },
            },
          );
          assert.equal(result.outcome, "ok");
          const resumed = reopened.knownV2Task(taskId)!;
          assert.equal(resumed.stage, nextStage, JSON.stringify(resumed));
          assert.equal(resumed.holdReason, null);
          assert.equal(resumed.candidateCommit, pinned.candidateCommit);
          assert.equal(resumed.candidateDigest, pinned.candidateDigest);
          assert.equal(resumed.journalAttempt, pinned.journalAttempt + 1);
          assert.deepEqual(
            calls,
            mode === "verification"
              ? { worker: 1, verification: 2, review: 0 }
              : { worker: 1, verification: 1, review: 2 },
          );
          assert.deepEqual(
            checks(),
            mode === "verification" ? ["interrupted", "passed"] : ["passed"],
          );
        } finally {
          stopped.abort();
          reopened.close();
        }
      });
    },
  );
}

for (const scenario of [
  "cached",
  "uncached",
  "after Worker",
  "long Reviewer drain after Worker",
  "configuration changed after Worker",
  "Goal note changed after Worker started",
  "Goal note changed while waiting for Worker",
  "withdraw",
  "configuration changed",
  "pool restored to two slots while waiting for Worker",
  "withdraw while Worker waits for one slot",
] as const)
  test(
    `Bun Executor shares VM admission with Concierge (${scenario})`,
    { timeout: 25_000 },
    async (t) => {
      await fixture(async (repoRoot, store, target) => {
        const image = ALPINE_3_23.reference;
        const base = { image, memoryMiB: 1024, cpus: 2 };
        const concierge = { image, memoryMiB: 512, cpus: 1 };
        const profileDigest = image.slice(-64);
        const bun = {
          ...base,
          image: `localhost/agent-bootstrap/bun@sha256:${profileDigest}`,
        };
        const profiles = new ProfileCatalog({ base, concierge, bun });
        const manifest = '{"name":"fixture"}';
        const lock = '{"lockfileVersion":1,"packages":{}}';
        await writeFile(join(repoRoot, "package.json"), manifest);
        await writeFile(join(repoRoot, "bun.lock"), lock);
        fixtureGit(repoRoot, "add", "package.json", "bun.lock");
        fixtureGit(repoRoot, "commit", "-m", "Add Bun fixture");
        const cache = new EnvironmentStore(target.project.id, target.env);
        const longReviewerDrain =
          scenario === "long Reviewer drain after Worker";
        const configurationChangedAfterWorker =
          scenario === "configuration changed after Worker";
        const noteChangedDuringWorker =
          scenario === "Goal note changed after Worker started";
        const noteChangedBeforeWorker =
          scenario === "Goal note changed while waiting for Worker";
        const resolvesAfterWorker =
          scenario === "after Worker" ||
          longReviewerDrain ||
          configurationChangedAfterWorker ||
          noteChangedDuringWorker;
        const archive = writeWorkspaceTar([
          {
            path: "node_modules",
            data: Buffer.alloc(0),
            mode: 0o755,
            linkname: "",
            type: "directory",
          },
        ]);
        if (scenario === "cached" || resolvesAfterWorker) {
          const { key } = await identifyEnvironment(
            {
              paths: ["package.json", "bun.lock"],
              async read(path) {
                return Buffer.from(path === "package.json" ? manifest : lock);
              },
            },
            profileDigest,
            bunAdapter,
            "bun",
          );
          await cache.publish(
            {
              key,
              adapter: "bun",
              profileDigest,
              hasLock: true,
              packages: [],
              size: archive.length,
              createdAt: new Date().toISOString(),
            },
            archive,
          );
        }
        const configureSlots = (slots: 1 | 2) =>
          writePrivateConfig(
            userConfigPath(target.env),
            configRoot(target.env),
            {
              version: 1,
              vmJobs: { slots, memoryMiB: 1536, cpus: 3 },
            },
          );
        configureSlots(2);
        store.configureNextTaskSource({ next: goalAcceptanceTask });
        store.configureWorkflow("v2");
        const goal = store.proposeGoal(
          {
            title: "Run while Concierge is idle",
            description: "",
            acceptance: ["Read the fixture"],
            scope: {
              paths: ["package.json"],
              actors: ["Executor"],
              profiles: ["bun"],
              maxTasks: longReviewerDrain ? 2 : 1,
              budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 },
            },
          },
          { kind: "operator" },
        );
        const { goalId } = store.decide(goal.id, {
          digest: goal.digest,
          decision: "approve",
          answerer: { kind: "human" },
        });
        assert.ok(goalId);
        const [task] = store.listTasks(goalId);
        assert.ok(task);
        const updatedPurpose = "Use the updated Goal note";
        const updateGoalNote = () => {
          const before = store.getGoalNote(goalId)!.version;
          assert.equal(
            store.editHumanGoalNote(
              goalId,
              before,
              { purpose: updatedPurpose, acceptance: ["Read the fixture"] },
              "operator-ui",
            ),
            null,
          );
          assert.ok(store.getGoalNote(goalId)!.version > before);
        };

        const inUse = () =>
          vmJobHeld(target.env)
            .slots.filter(({ held }) => held)
            .map(({ slot }) => slot);
        const stop = new AbortController();
        const workerStarted = Promise.withResolvers<void>();
        const finishWorker = Promise.withResolvers<void>();
        const reviewing = Promise.withResolvers<void>();
        const finishReview = Promise.withResolvers<void>();
        let accepting = true;
        const waiting = Promise.withResolvers<string>();
        const waitingForOneSlot = Promise.withResolvers<void>();
        const withdrawnAtOneSlot = Promise.withResolvers<void>();
        const resolutionHeld = Promise.withResolvers<void>();
        const anotherPlanned = Promise.withResolvers<void>();
        let otherTaskId: string | undefined;
        let wakeConductor: (() => void) | undefined;
        let blocked: (() => void) | undefined;
        let builds = 0;
        let configVersion = "initial";
        const cancelWorker =
          scenario === "withdraw" || scenario === "configuration changed";
        const withdrawAtOneSlot =
          scenario === "withdraw while Worker waits for one slot";
        const switchSlots =
          withdrawAtOneSlot ||
          scenario === "pool restored to two slots while waiting for Worker";
        const blockWorker =
          cancelWorker || noteChangedBeforeWorker || switchSlots;
        const registerAnotherTask = () => {
          const original = store.getGoal(goalId)!;
          const other = store.proposeGoal(
            {
              ...original.content,
              title: "Plan another Goal while the VM is busy",
            },
            { kind: "operator" },
          );
          const registered = store.decide(other.id, {
            digest: other.digest,
            decision: "approve",
            answerer: { kind: "human" },
          });
          otherTaskId = store.listTasks(registered.goalId!)[0]!.id;
        };
        const unavailable = async () =>
          assert.fail("unexpected host operation");
        let workerCalls = 0;
        const deps: ConciergeDeps = {
          store,
          executorVmConfiguration: () => ({
            provisioner: configVersion,
            worker: "worker-config",
          }),
          config: {
            version: 1,
            workflow: "v2",
            environment: { enabled: true, autoBuild: true },
          },
          verification: configuredVerification({
            profile: "bun",
            argv: ["fixture-check"],
          }),
          taskEnvironment: {
            profile: { ...bun, recipeDigest: profileDigest },
            allow: [],
            requireAudit() {
              if (
                blockWorker &&
                builds === 1 &&
                inUse().length === 0 &&
                !blocked
              ) {
                blocked = tryStartVmJob(target.env);
                assert.ok(blocked);
              }
            },
            host: {
              env: target.env,
              msbHome: target.directory,
              store: cache,
              async openGateway() {
                builds++;
                assert.equal(inUse().length, 8);
                assert.equal(
                  tryStartVmJob(target.env, {
                    exclusive: false,
                    weight: concierge,
                  }),
                  undefined,
                );
                assert.ok(
                  store
                    .listEvents({ subjectId: task.id, limit: 20 })
                    .some(
                      ({ kind, data }) =>
                        kind === "task.vm-phase-authorized" &&
                        (data as { phase: string }).phase === "provisioner",
                    ),
                );
                return {
                  socksPort: 19100,
                  dnsPort: 19153,
                  username: "fake",
                  password: "fixture",
                  quarantined: false,
                  async close() {},
                };
              },
              async run(args) {
                if (args[0] === "list") return { code: 0, stdout: "[]" };
                if (args[0] === "copy")
                  await writeFile(
                    args[2]!,
                    args[1]!.endsWith("bun.lock") ? lock : archive,
                  );
                return { code: 0, stdout: "" };
              },
            },
          },
          createLiveBase: ({ publish: _publish, ...options }) =>
            new LiveBase(options),
          baseImage: image,
          profiles,
          conciergeProfile: concierge,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          note(message) {
            if (message.startsWith("Waiting to start a Conductor VM job."))
              waiting.resolve(message);
            if (message.includes("The shared VM job slot is busy."))
              waitingForOneSlot.resolve();
          },
          hostCheckPaths: {
            agentHome: target.directory,
            auditRoot: target.directory,
            tryJobSlot: () => tryStartVmJob(target.env),
            tryRecoverySlot: () => assert.fail("unexpected recovery"),
            // Let the fixture Reviewer and Worker share the pool while the
            // real Provisioner waiter queues during the scheduler drain.
            exclusiveWaiter: () =>
              longReviewerDrain
                ? createVmJobWaiter<void>(target.env, () => ({
                    weight: concierge,
                  }))
                : createExclusiveVmJobWaiter(target.env),
          },
          async listen() {
            return { async close() {} };
          },
          host: {
            async prepareConciergeVolume() {
              return { reused: true };
            },
            async runConcierge(_plan, id, use) {
              assert.deepEqual(inUse(), [0, 1]);
              assert.ok(
                store
                  .listEvents({ limit: 30 })
                  .some(({ kind }) => kind === "session.instruction-layers"),
              );
              await use({
                async attach() {
                  assert.deepEqual(inUse(), [0]);
                  return {
                    terminal: { write() {}, resize() {} },
                    finished: Promise.resolve({ exitCode: 0 }),
                  };
                },
              });
              return { id, outcome: "ok" };
            },
            runPlanner: unavailable,
            async runReviewer(_plan, id) {
              assert.ok(longReviewerDrain);
              reviewing.resolve();
              await finishReview.promise;
              return { id: id!, outcome: "timed-out" };
            },
            runVerification: unavailable,
            async runWorker(plan, id) {
              try {
                workerCalls++;
                const expectedTaskId = withdrawAtOneSlot
                  ? otherTaskId
                  : task.id;
                assert.ok(expectedTaskId);
                assert.equal(plan.sandbox.profile, "bun");
                assert.ok(plan.sandbox.environment);
                assert.deepEqual(inUse(), [0]);
                assert.ok(
                  store
                    .listEvents({ subjectId: expectedTaskId, limit: 15 })
                    .some(
                      ({ kind, data }) =>
                        kind === "task.vm-phase-authorized" &&
                        (data as { phase: string; executionId: string })
                          .phase === "worker" &&
                        (data as { executionId: string }).executionId === id,
                    ),
                );
                assert.ok(
                  store
                    .listEvents({ subjectId: id!, limit: 10 })
                    .some(
                      ({ kind }) => kind === "execution.instruction-layers",
                    ),
                );
                if (noteChangedBeforeWorker)
                  assert.ok(
                    plan.sandbox.readOnlyFiles?.some(
                      ({ path, bytes }) =>
                        path.startsWith("goal-note") &&
                        Buffer.from(bytes).toString().includes(updatedPurpose),
                    ),
                  );
                workerStarted.resolve();
                await finishWorker.promise;
                if (resolvesAfterWorker)
                  return {
                    id: id!,
                    outcome: "ok",
                    artifacts: {
                      files: [],
                      message: Buffer.from("Change the fixture"),
                      tree: writeWorkspaceTar(
                        [
                          ["bun.lock", lock],
                          ["package.json", '{"name":"changed"}'],
                        ].map(([path, value]) => ({
                          path: path!,
                          data: Buffer.from(value!),
                          mode: 0o644,
                          linkname: "",
                          type: "file",
                        })),
                      ),
                    },
                  };
                return { id: id!, outcome: "cancelled" };
              } catch (error) {
                workerStarted.reject(error);
                throw error;
              }
            },
          },
        };
        const launch = {
          repoRoot,
          target,
          model,
          workplaceSignal: stop.signal,
        };
        const scheduler = {
          ...launch,
          schedulerOnly: true,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
          canStartWork: () => accepting,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]),
          registerConductorWake(wake: (() => void) | undefined) {
            wakeConductor = wake;
          },
          wakeTaskPublisher() {
            if (otherTaskId && store.v2Task(otherTaskId)?.stage === "implement")
              anotherPlanned.resolve();
            const current = store.knownV2Task(task.id);
            if (current?.holdReason === "environment-resolve-config-changed")
              resolutionHeld.resolve();
            if (
              withdrawAtOneSlot &&
              current?.holdReason === "withdraw-pending" &&
              store.recentTaskExecutions(task.id)[0]?.finishedAt
            )
              withdrawnAtOneSlot.resolve();
            if (
              current?.stage === "check" ||
              (current?.holdReason === "withdraw-pending" &&
                !withdrawAtOneSlot) ||
              current?.holdReason === "config-invalid"
            )
              stop.abort();
          },
        } as const;
        const running = startFixtureConcierge(deps, scheduler);
        try {
          const unexpectedExit = running.then(() =>
            assert.fail(
              `scheduler stopped before expected VM admission (${store.v2Task(task.id)?.stage}/${store.v2Task(task.id)?.holdReason})`,
            ),
          );
          if (blockWorker) {
            assert.match(
              await Promise.race([waiting.promise, unexpectedExit]),
              /No shared VM job slot/,
            );
            if (switchSlots) {
              configureSlots(1);
              wakeConductor?.();
              await Promise.race([waitingForOneSlot.promise, unexpectedExit]);
              if (withdrawAtOneSlot) {
                store.operatorV2TaskAction(
                  task.id,
                  store.v2Task(task.id)!.revision,
                  "withdraw",
                  "operator-ui",
                );
                wakeConductor?.();
                await Promise.race([
                  withdrawnAtOneSlot.promise,
                  unexpectedExit,
                ]);
                assert.partialDeepStrictEqual(
                  store.recentTaskExecutions(task.id)[0],
                  { status: "failed", result: { code: "interrupted" } },
                );
                const completion = store
                  .listEvents({ subjectId: task.id, limit: 30 })
                  .find(({ kind }) => kind === "conductor.execution-finished");
                assert.partialDeepStrictEqual(completion?.data, {
                  outcome: "discarded",
                  reason: "task-version-changed",
                });
                assert.equal(workerCalls, 0);
                registerAnotherTask();
              }
              configureSlots(2);
              blocked?.();
              wakeConductor?.();
              await Promise.race([workerStarted.promise, unexpectedExit]);
              assert.equal(workerCalls, 1);
              assert.equal(builds, 1);
              return;
            }
            if (scenario === "withdraw") {
              registerAnotherTask();
              wakeConductor?.();
              await Promise.race([anotherPlanned.promise, unexpectedExit]);
              assert.equal(workerCalls, 0);
              assert.equal(inUse().length, 8);
              store.operatorV2TaskAction(
                task.id,
                store.v2Task(task.id)!.revision,
                "withdraw",
                "operator-ui",
              );
            } else if (noteChangedBeforeWorker) updateGoalNote();
            else configVersion = "changed";
            blocked?.();
            if (cancelWorker) {
              await running;
              assert.equal(
                store.v2Task(task.id)?.holdReason,
                scenario === "withdraw" ? "withdraw-pending" : "config-invalid",
              );
              assert.equal(builds, 1);
              assert.equal(workerCalls, 0);
              return;
            }
            await Promise.race([workerStarted.promise, unexpectedExit]);
            assert.equal(store.v2Task(task.id)?.holdReason, null);
            assert.equal(store.v2Task(task.id)?.journalAttempt, 1);
            const reasons = store
              .listEvents({ subjectId: task.id, limit: 30 })
              .filter(({ kind }) => kind === "task.stage-changed")
              .map(({ data }) => (data as { reason: string }).reason);
            assert.ok(reasons.includes("executor-prompt-changed"));
            assert.ok(!reasons.includes("interrupted"));
            assert.equal(builds, 1);
            assert.equal(workerCalls, 1);
            return;
          }
          await Promise.race([workerStarted.promise, unexpectedExit]);
          if (resolvesAfterWorker) {
            assert.equal(builds, 0);
            if (longReviewerDrain) {
              t.mock.timers.enable({
                apis: ["Date", "setInterval"],
                now: Date.now(),
              });
              store.setProjectDefaults(
                { "task-registration": "agent" },
                { kind: "operator" },
                "operator-ui",
              );
              const pending = store.proposeTask(
                {
                  ...task.content,
                  title: "Registration approval during Worker",
                },
                { kind: "actor", actor: "Planner", executionId: randomUUID() },
              );
              assert.ok(store.proposalAwaitsAgentApproval(pending.id));
              wakeConductor?.();
              await Promise.race([reviewing.promise, unexpectedExit]);
            } else {
              blocked = tryStartVmJob(target.env, {
                exclusive: false,
                weight: concierge,
              });
              assert.ok(blocked);
            }
            if (noteChangedDuringWorker) updateGoalNote();
            finishWorker.resolve();
            assert.match(
              await Promise.race([waiting.promise, unexpectedExit]),
              /all VM jobs to finish/,
            );
            assert.equal(builds, 0);
            assert.deepEqual(inUse(), [1]);
            const tryShared = () =>
              tryStartVmJob(target.env, {
                exclusive: false,
                weight: concierge,
              });
            assert.equal(tryShared(), undefined);
            if (longReviewerDrain) {
              t.mock.timers.tick(12_000);
              const later = createExclusiveVmJobWaiter(target.env);
              try {
                assert.equal(later.tryStart(), undefined);
                assert.match(
                  later.waitReason(),
                  /behind a queued exclusive VM job/,
                );
              } finally {
                later.cancel();
              }
              const intruder = tryShared();
              intruder?.();
              assert.equal(
                intruder,
                undefined,
                "the Provisioner keeps its turn",
              );
              accepting = false;
              wakeConductor?.();
              const next = tryShared();
              assert.ok(next, "closing admission releases the host turn");
              next();
              finishReview.resolve();
              stop.abort();
              assert.equal((await running).outcome, "ok");
              assert.equal(builds, 0);
              return;
            }
            assert.ok(blocked);
            if (configurationChangedAfterWorker) {
              const attempt = store.v2Task(task.id)!.journalAttempt;
              const journal = new IntegrationJournal(
                join(
                  target.directory,
                  "integrations",
                  task.id,
                  `v2-${attempt}`,
                ),
                task.id,
              );
              const saved = (await journal.read()).at(-1);
              assert.ok(saved?.kind === "candidate.created");
              configVersion = "changed";
              blocked();
              await Promise.race([resolutionHeld.promise, unexpectedExit]);
              assert.equal(builds, 0);
              assert.deepEqual(inUse(), []);
              assert.ok(
                !store
                  .listEvents({ subjectId: task.id, limit: 30 })
                  .some(
                    ({ kind, data }) =>
                      kind === "task.vm-phase-authorized" &&
                      (data as { phase: string }).phase === "provisioner",
                  ),
              );
              const held = store.knownV2Task(task.id)!;
              assert.equal(held.candidateCommit, saved.candidate);
              assert.equal(held.candidateDigest, saved.digest);
              assert.equal(held.journalAttempt, attempt);
              assert.equal(
                (await journal.read()).at(-1)?.kind,
                "candidate.created",
              );
              const resumed = store.operatorV2TaskAction(
                task.id,
                held.revision,
                "resume",
                "operator-ui",
              );
              assert.equal(resumed?.candidateCommit, saved.candidate);
              assert.equal(resumed?.candidateDigest, saved.digest);
              wakeConductor?.();
              await running;
              assert.equal(
                store.v2Task(task.id)?.candidateCommit,
                saved.candidate,
              );
              assert.equal(
                store.v2Task(task.id)?.candidateDigest,
                saved.digest,
              );
            } else {
              blocked();
              await Promise.race([
                running,
                resolutionHeld.promise.then(() =>
                  assert.fail("Goal note update held environment resolution"),
                ),
              ]);
            }
            assert.equal(store.v2Task(task.id)?.stage, "check");
            assert.equal(store.v2Task(task.id)?.holdReason, null);
            assert.equal(builds, 1);
            assert.equal(workerCalls, 1);
            return;
          }
          assert.equal(builds, scenario === "cached" ? 0 : 1);
          await assert.rejects(startFixtureConcierge(deps, scheduler), {
            code: "session-busy",
          });
          const terminal = createConciergeTerminalHub();
          let ready = false;
          const result = await startFixtureConcierge(deps, {
            ...launch,
            terminal,
            signal: AbortSignal.timeout(5_000),
            onTerminalReady: () => {
              ready = true;
            },
          });
          assert.equal(result.outcome, "ok");
          assert.equal(ready, true);
          assert.equal(workerCalls, 1);
          assert.deepEqual(inUse(), [0]);
        } finally {
          stop.abort();
          finishWorker.resolve();
          finishReview.resolve();
          blocked?.();
          await running;
          assert.deepEqual(inUse(), []);
        }
      });
    },
  );

for (const mode of [
  "external without a grant",
  "secret with a pass",
  "secret without a pass",
]) {
  test(`v2 Workplace starts Investigator with ${mode}`, async () => {
    await fixture(async (repoRoot, store, target) => {
      await writeFile(join(repoRoot, "README.md"), "Task context");
      fixtureGit(repoRoot, "add", "README.md");
      fixtureGit(repoRoot, "commit", "-m", "Add Task context");
      store.configureNextTaskSource({ next: goalAcceptanceTask });
      store.configureWorkflow("v2");
      const goal = store.proposeGoal(
        {
          title: "Diagnose a held Task",
          description: "",
          acceptance: ["Read the fixture"],
          scope: {
            paths: ["README.md"],
            actors: ["Executor"],
            profiles: ["base"],
            maxTasks: 1,
            budgets: { maxExecutionMs: 1000, maxRetries: 2, maxTokens: 500 },
          },
        },
        { kind: "operator" },
      );
      const { goalId } = store.decide(goal.id, {
        digest: goal.digest,
        decision: "approve",
        answerer: { kind: "human" },
      });
      assert.ok(goalId);
      const task = store.listTasks(goalId)[0]!;
      const state = store.knownV2Task(task.id)!;
      store.transitionV2Task(task.id, state.revision, {
        stage: state.stage,
        reason: "actor-failed",
        holdReason: "actor-failed",
      });
      const variable = "FIXTURE_TOKEN";
      const value = "synthetic-investigator-fixture";
      const baseImage = ALPINE_3_23.reference;
      const grant = {
        secret: "fixture",
        actors:
          mode === "external without a grant"
            ? (["Planner"] as const)
            : (["Planner", "Investigator"] as const),
        research: true,
      } as const;
      const stateDirectory = userStateDirectory(target.env);
      if (mode === "secret with a pass")
        recordSecretTestPass(
          stateDirectory,
          variable,
          undefined,
          baseImage,
          false,
          true,
        );
      const stop = new AbortController();
      const notes: string[] = [];
      let reads = 0;
      let calls = 0;
      let closed = 0;
      const unavailable = async () => assert.fail("unexpected host operation");
      const noGrant = mode === "external without a grant";
      const hasV2Work = store.hasV2Work.bind(store);
      let schedulerTicked = false;
      if (noGrant) {
        store.hasV2Work = () => {
          schedulerTicked = true;
          setImmediate(() => stop.abort());
          return hasV2Work();
        };
      }
      const result = await startConcierge(
        {
          store,
          config: {
            version: 1,
            workflow: "v2",
            publish: { enabled: true },
            secrets: { fixture: { keychainService: "fixture" } },
            secretEnv: { [variable]: grant },
          },
          createLiveBase: ({ publish: _publish, ...options }) =>
            new LiveBase(options),
          baseImage,
          auth: { mode: "external" },
          verification: configuredVerification({
            profile: "base",
            argv: ["true"],
          }),
          install,
          snapshot: unavailable,
          async scan() {},
          async readSecret(service) {
            assert.equal(service, "fixture");
            reads++;
            return Buffer.from(value);
          },
          async openSecretDelivery(_root, variable, bytes) {
            const screen = createSecretScreen(bytes);
            return {
              hostPath: "/fixture/delivery",
              variable,
              matches: screen.matches,
              matchesExact: screen.matchesExact,
              snapshotForResearch: screen.snapshot,
              authorize() {},
              auditFailed: false,
              acknowledged: false,
              async close() {
                closed++;
              },
              clearScreen: screen.close,
            };
          },
          note: (message) => notes.push(message),
          hostCheckPaths: {
            agentHome: target.directory,
            auditRoot: target.directory,
            tryJobSlot: () => () => {},
            tryRecoverySlot: () => () => {},
          },
          listen: unavailable,
          host: {
            prepareConciergeVolume: unavailable,
            runConcierge: unavailable,
            runPlanner: unavailable,
            runReviewer: unavailable,
            runWorker: unavailable,
            runVerification: unavailable,
            async runInvestigator(plan, id, _context, options) {
              calls++;
              assert.equal(plan.sandbox.provider, undefined);
              assert.equal(plan.command.researchArgv, undefined);
              assert.equal(plan.command.workSession, undefined);
              assert.equal(plan.command.claudeSecretVariable, variable);
              assert.equal(options?.secretTest, "passed");
              assert.equal(options.secretFile?.variable, variable);
              assert.ok(options.secretFile?.matches(value));
              return {
                id: id!,
                outcome: "ok",
                response: Buffer.from(
                  claudeResult({
                    result: JSON.stringify({
                      class: "flaky",
                      evidence: [{ kind: "trace", ref: "fixture evidence" }],
                      recommended: "human",
                    }),
                  }),
                ),
              };
            },
          },
        },
        {
          repoRoot,
          target,
          model,
          schedulerOnly: true,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
          wakeTaskPublisher() {
            if (
              store.v2Task(task.id)?.holdReason ===
              (mode === "secret with a pass"
                ? "repair-failed"
                : "investigator-human")
            )
              stop.abort();
          },
        },
      );
      assert.equal(result.outcome, "ok");
      assert.equal(stop.signal.aborted, true);
      assert.equal(calls, mode === "secret with a pass" ? 1 : 0);
      if (noGrant) {
        assert.equal(schedulerTicked, true);
        assert.equal(store.v2Task(task.id)?.holdReason, "actor-failed");
        assert.equal(
          store.workflowRead((db) => v2Diagnosis(db, task.id)),
          undefined,
        );
        assert.ok(
          !store
            .listEvents({ subjectId: task.id, limit: 20 })
            .some(({ kind }) => kind === "task.investigator-started"),
        );
        return;
      }
      assert.equal(reads, mode === "secret with a pass" ? 1 : 0);
      assert.equal(closed, reads);
      assert.equal(
        notes.some((note) =>
          note.includes(`secrets test ${variable} --target`),
        ),
        mode === "secret without a pass",
      );
      assert.equal(
        store.workflowRead(
          (db) => storedObject(v2Diagnosis(db, task.id)?.decision)?.reason,
        ),
        mode === "secret without a pass"
          ? "investigator-failed"
          : "recommended-human",
      );
    });
  });
}

test("the Workplace scheduler resumes a Task after the stall monitor clears a host outage", async () => {
  await fixture(async (repoRoot, store, target) => {
    store.configureWorkflow("v2");
    store.configureNextTaskSource({ next: goalAcceptanceTask });
    const proposal = store.proposeGoal(
      {
        title: "Wait for the host network",
        description: "",
        acceptance: ["Complete the fixture"],
        scope: {
          paths: ["README.md"],
          profiles: ["base"],
          actors: ["Executor"],
          maxTasks: 3,
          budgets: { maxExecutionMs: 1_000, maxRetries: 0, maxTokens: 500 },
        },
      },
      { kind: "operator" },
    );
    const { goalId } = await store.decideAsync(proposal.id, {
      digest: proposal.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    const pending = store.nextStartableV2Task()!;
    const faults: string[] = [];
    for (const title of ["First network failure", "Second network failure"]) {
      const receipt = store.proposeTask(
        { ...goalAcceptanceTask(store.getGoal(goalId!)!), title },
        { kind: "host" },
      );
      assert.equal(receipt.status, "registered");
      const task = store.knownV2Task(receipt.taskId)!;
      store.transitionV2Task(task.taskId, task.revision, {
        stage: task.stage,
        reason: "actor-failed",
        holdReason: "actor-failed",
      });
      const id = randomUUID();
      store.workflowWrite((db, audit) =>
        db
          .query(
            `INSERT INTO executions
            (id, actor, mode, requested_by_json, goal_id, task_id, status, result_json, finished_at)
            VALUES (?, 'Executor', 'task', '{"kind":"host"}', ?, ?, 'failed', ?, ?)`,
          )
          .run(
            id,
            goalId!,
            task.taskId,
            JSON.stringify({ networkTransient: { evidence: { servfail: 1 } } }),
            audit.at,
          ),
      );
      faults.push(id);
    }

    const stop = new AbortController();
    const waiting = Promise.withResolvers<void>();
    const resumed = Promise.withResolvers<void>();
    let wake: (() => void) | undefined;
    const unavailable = async () => assert.fail("unexpected sandbox operation");
    const running = startFixtureConcierge(
      {
        store,
        config: { version: 1, workflow: "v2" },
        baseImage: ALPINE_3_23.reference,
        auth,
        install,
        snapshot: snapshotConciergeRepo,
        listen: unavailable,
        host: {
          prepareConciergeVolume: unavailable,
          runConcierge: unavailable,
          runPlanner: unavailable,
          runReviewer: unavailable,
        },
      },
      {
        repoRoot,
        target,
        model,
        schedulerOnly: true,
        workplaceSignal: stop.signal,
        signal: stop.signal,
        registerConductorWake: (callback) => {
          wake = callback;
        },
        wakeTaskPublisher() {
          const task = store.knownV2Task(pending.taskId);
          if (task?.holdReason === "host-network-outage") waiting.resolve();
          if (task?.holdReason === null && task.revision > pending.revision) {
            resumed.resolve();
            stop.abort();
          }
        },
      },
    );
    const exited = running.then(() => assert.fail("scheduler exited early"));
    try {
      await Promise.race([waiting.promise, exited]);
      const detection = store
        .listEvents({ subjectId: "project", limit: 20 })
        .find(({ kind }) => kind === "project.stall-outage-detected");
      assert.ok(detection);
      assert.deepEqual(
        store.v2TaskOperatorView(pending.taskId)?.recoveryWait?.stop.condition,
        { kind: "condition", outageEventId: detection.id },
      );
      assert.equal(store.observeTaskStalls(), false);

      store.workflowWrite((db, audit) =>
        db
          .query(
            `INSERT INTO executions
          (id, actor, mode, requested_by_json, goal_id, task_id, status, result_json, finished_at)
          SELECT ?, actor, mode, requested_by_json, goal_id, task_id, 'succeeded', '{}', ?
          FROM executions WHERE id = ?`,
          )
          .run(randomUUID(), audit.at, faults[0]!),
      );
      assert.equal(store.getExecution(faults[0]!)?.status, "failed");
      assert.equal(store.observeTaskStalls(), true);
      wake?.();
      await Promise.race([resumed.promise, exited]);
      const finishes = store
        .listEvents({ subjectId: pending.taskId, limit: 20 })
        .filter(({ kind }) => kind === "task.recovery-wait-finished");
      assert.equal(finishes.length, 1);
      assert.partialDeepStrictEqual(finishes[0]?.data, { result: "resume" });
    } finally {
      stop.abort();
      assert.equal((await running).outcome, "ok");
    }
  });
});

test("v2 Workplace refuses a second scheduler and admits the on-demand Concierge", async () => {
  await fixture(async (repoRoot, store, target) => {
    const noHostCall = async () => assert.fail("unexpected host operation");
    const deps: ConciergeDeps = {
      store,
      config: {
        version: 1,
        workflow: "v2",
        publish: { enabled: true },
      },
      checkConfiguration: {
        gitDir: join(target.directory, "repository.git"),
        readLocal: () => ({
          checks: parseChecksConfig(
            {
              definitions: [
                {
                  name: "unit",
                  argv: ["fixture-check"],
                  where: "verification-vm",
                  mode: "gate",
                  when: ["before-ai-review"],
                  inputs: ["README.md"],
                },
              ],
            },
            "local",
          ),
        }),
      },
      createLiveBase: ({ publish: _publish, ...options }) =>
        new LiveBase(options),
      baseImage: ALPINE_3_23.reference,
      auth,
      install,
      snapshot: snapshotConciergeRepo,
      hostCheckPaths: {
        agentHome: target.directory,
        auditRoot: target.directory,
        tryJobSlot: () => () => {},
        tryRecoverySlot: () => () => {},
      },
      listen: noHostCall,
      host: {
        prepareConciergeVolume: noHostCall,
        runConcierge: noHostCall,
        runWorker: noHostCall,
        runPlanner: noHostCall,
        runReviewer: noHostCall,
        runVerification: noHostCall,
      },
    };
    const other = OrchestratorStore.open(
      join(dirname(repoRoot), "state.db"),
      null,
    );
    const stop = new AbortController();
    const started = Promise.withResolvers<void>();
    const launch = { repoRoot, target, model, workplaceSignal: stop.signal };
    let schedulerSessionId: string | undefined;
    const scheduler = {
      ...launch,
      schedulerOnly: true,
      conductorMsbHomeDigest: fixtureMsbHomeDigest,
      signal: stop.signal,
    } as const;
    const running = startConcierge(deps, {
      ...scheduler,
      onSession: (id) => {
        schedulerSessionId = id;
      },
      registerConductorWake: (wake) => {
        if (wake) started.resolve();
      },
    });
    try {
      await Promise.race([
        started.promise,
        running.then(() => assert.fail("scheduler exited early")),
      ]);
      const [schedulerId] = store.reconciliationPreview().sessions;
      assert.ok(schedulerId);
      assert.equal(schedulerSessionId, schedulerId);
      await assert.rejects(
        startConcierge({ ...deps, store: other }, scheduler),
        {
          code: "session-busy",
        },
      );
      let interactiveSessionId: string | undefined;
      // A grant recorded by an earlier v1 session does not carry into v2.
      seedLegacyConciergeGrant(other);
      const notes: string[] = [];
      let script = "";
      const interactive = await startConcierge(
        {
          ...deps,
          config: { ...deps.config, concierge: { actions: ["recovery"] } },
          note: (message) => notes.push(message),
          store: other,
          onSessionStarted: noHostCall,
          async listen({ requester }) {
            assert.equal(requester, undefined);
            return { async close() {} };
          },
          host: {
            ...deps.host,
            async prepareConciergeVolume() {
              return { reused: false };
            },
            async runConcierge(_plan, id, use) {
              assert.ok(interactiveSessionId);
              assert.equal(
                other.isActiveConciergeSession(interactiveSessionId),
                true,
              );
              assert.ok(
                other.reconciliationPreview().sessions.includes(schedulerId),
              );
              await use({
                async attach(command) {
                  script = command.argv[2]!;
                  return { exitCode: 0 };
                },
              });
              return { id, outcome: "ok" };
            },
          },
        },
        {
          ...launch,
          onSession: (id) => {
            interactiveSessionId = id;
          },
          registerConductorWake: () => assert.fail("unexpected Conductor"),
        },
      );
      assert.equal(interactive.outcome, "ok");
      assert.deepEqual(other.reconciliationPreview().sessions, [schedulerId]);
      assert.ok(script.includes(conciergeV2Guide));
      assert.ok(!script.includes("task-failure signal"));
      assert.ok(!script.includes("Host events reach you through Monitor"));
      assert.ok(notes.includes(conciergeActionsIgnoredInV2));
      assert.ok(!notes.some((note) => note.startsWith("Concierge actions")));
    } finally {
      stop.abort();
      try {
        await running;
      } finally {
        other.close();
      }
    }
    assert.deepEqual(store.reconciliationPreview().sessions, []);
    assert.ok(
      store
        .listEvents({ subjectId: schedulerSessionId, limit: 20 })
        .some(({ kind }) => kind === "session.ended"),
    );
  });
});

for (const memoryMiB of [undefined, 1024]) {
  test(`on-demand Concierge reports ${memoryMiB === undefined ? "missing" : "oversized"} VM job weight`, async () => {
    await fixture(async (repoRoot, store, target) => {
      writePrivateConfig(userConfigPath(target.env), configRoot(target.env), {
        version: 1,
        vmJobs: { slots: 2, memoryMiB: 512 },
      });
      const image = ALPINE_3_23.reference;
      const profiles = new ProfileCatalog({
        base: { image },
        concierge: { image, ...(memoryMiB !== undefined && { memoryMiB }) },
      });
      const notes: string[] = [];
      const unavailable = async () => assert.fail("unexpected host operation");
      const terminal = createConciergeTerminalHub();
      const workplaceSignal = new AbortController().signal;
      const controller = createOnDemandConcierge({
        terminal,
        store,
        signal: workplaceSignal,
        idleMs: 60_000,
        launch({ resume, ...session }) {
          return startFixtureConcierge(
            {
              store,
              config: { version: 1, workflow: "v2" },
              baseImage: image,
              profiles,
              conciergeProfile: profiles.get("concierge"),
              auth,
              install,
              snapshot: snapshotConciergeRepo,
              createLiveBase: ({ publish: _publish, ...options }) =>
                new LiveBase(options),
              note: (message) => notes.push(message),
              async listen() {
                return { async close() {} };
              },
              host: {
                prepareConciergeVolume: unavailable,
                runConcierge: unavailable,
                runPlanner: unavailable,
                runReviewer: unavailable,
              },
            },
            {
              ...session,
              continue: resume,
              repoRoot,
              target,
              model,
              terminal,
              workplaceSignal,
            },
          );
        },
      });
      assert.equal(controller.start(), undefined);
      assert.equal((await controller.close())?.code, "concierge-start-failed");
      assert.equal(controller.status().errorCode, "concierge-start-failed");
      assert.deepEqual(store.reconciliationPreview().sessions, []);
      assert.equal(notes.length, 1);
      assert.match(notes[0]!, /vmJobs\.memoryMiB/);
      assert.match(
        notes[0]!,
        memoryMiB === undefined
          ? /must declare[^\n]*\nnext: Set the resource/
          : /exceeding the shared budget of 512[^\n]*\nnext: Choose a lighter sandbox profile/,
      );
    });
  });
}

test("Workplace shows an invalid Planner VM budget and holds the Goal", async () => {
  await fixture(async (repoRoot, store, target) => {
    writePrivateConfig(userConfigPath(target.env), configRoot(target.env), {
      version: 1,
      vmJobs: { slots: 2, memoryMiB: 512 },
    });
    store.configureWorkflow("v2");
    const proposal = store.proposeGoal(
      {
        title: "Plan the fixture",
        description: "",
        acceptance: ["Read the fixture"],
        scope: {
          paths: ["README.md"],
          actors: ["Executor"],
          profiles: ["base"],
          maxTasks: 1,
          budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 },
        },
      },
      { kind: "operator" },
    );
    const { goalId } = store.decide(proposal.id, {
      digest: proposal.digest,
      decision: "approve",
      answerer: { kind: "human" },
    });
    assert.ok(goalId);
    const stop = new AbortController();
    const notes: string[] = [];
    const image = ALPINE_3_23.reference;
    const unavailable = async () => assert.fail("unexpected host operation");
    const result = await startFixtureConcierge(
      {
        store,
        config: { version: 1, workflow: "v2" },
        baseImage: image,
        profiles: new ProfileCatalog({
          base: { image, memoryMiB: 1024 },
          concierge: { image, memoryMiB: 512 },
        }),
        auth,
        install,
        snapshot: snapshotConciergeRepo,
        note: (message) => notes.push(message),
        host: {
          prepareConciergeVolume: unavailable,
          runConcierge: unavailable,
          runPlanner: unavailable,
          runReviewer: unavailable,
        },
      },
      {
        repoRoot,
        target,
        model,
        schedulerOnly: true,
        conductorMsbHomeDigest: fixtureMsbHomeDigest,
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
        wakeTaskPublisher() {
          stop.abort();
        },
      },
    );
    assert.equal(result.outcome, "ok");
    assert.ok(stop.signal.aborted);
    assert.ok(
      notes.some((note) =>
        /vmJobs\.memoryMiB.*exceeding the shared budget of 512/.test(note),
      ),
    );
    const events = store.listEvents({ subjectId: goalId, limit: 30 });
    assert.partialDeepStrictEqual(
      events.find(({ kind }) => kind === "goal.v2-held")?.data,
      { reason: "config-invalid" },
    );
    assert.ok(!events.some(({ kind }) => kind === "goal.planner-authorized"));
    assert.equal(store.nextGoalPlanningTurn(), undefined);
  });
});

function createPhaseWatchdog(describePhase: () => string, timeoutMs: number) {
  let timer: ReturnType<typeof setTimeout>;
  let timedOut = false;
  const promise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`watchdog expired: ${describePhase()}`));
    }, timeoutMs);
  });
  return {
    promise,
    cancel() {
      clearTimeout(timer);
    },
    get timedOut() {
      return timedOut;
    },
  };
}

function phaseDiagnostic(phase: string, workerCount: number) {
  return `phase did not complete: ${phase} (${workerCount} Workers started)`;
}

test(
  "D20 registration approval queues while two Conductor Workers use the pool",
  { timeout: 30_000 },
  async () => {
    await fixture(async (repoRoot, store, target) => {
      await writeFile(join(repoRoot, "README.md"), "Worker context");
      fixtureGit(repoRoot, "add", "README.md");
      fixtureGit(repoRoot, "commit", "-m", "Worker context");
      writePrivateConfig(userConfigPath(target.env), configRoot(target.env), {
        version: 1,
        vmJobs: { slots: 2 },
      });
      store.configureWorkflow("v2");
      store.configureNextTaskSource({ next: goalAcceptanceTask });
      const register = (title: string) => {
        const goal = store.proposeGoal(
          {
            title,
            description: "",
            acceptance: ["Read the fixture"],
            scope: {
              paths: ["README.md"],
              actors: ["Executor"],
              profiles: ["base"],
              maxTasks: 2,
              budgets: {
                maxExecutionMs: 10_000,
                maxRetries: 1,
                maxTokens: 500,
              },
            },
          },
          { kind: "operator" },
        );
        const { goalId } = store.decide(goal.id, {
          decision: "approve",
          answerer: { kind: "human" },
          digest: goal.digest,
        });
        assert.ok(goalId);
        return store.listTasks(goalId)[0]!;
      };
      const first = register("First shared Worker");
      const second = register("Second shared Worker");
      const third = register("Later shared Worker").id;
      const paused = store.transitionV2Task(
        third,
        store.v2Task(third)!.revision,
        {
          stage: "plan",
          reason: "fixture-paused",
          holdReason: "fixture-paused",
        },
      )!;
      const workers = [first, second].map(() => Promise.withResolvers<void>());
      const started = Promise.withResolvers<void>();
      const queued = Promise.withResolvers<void>();
      const reviewed = Promise.withResolvers<{
        mode: string | undefined;
        workers: string[];
        slots: number;
      }>();
      const firstFinished = Promise.withResolvers<void>();
      const stop = new AbortController();
      const starts: string[] = [];
      const image = ALPINE_3_23.reference;
      let wake: (() => void) | undefined;
      const unavailable = async () => assert.fail("unexpected host operation");
      const result = startFixtureConcierge(
        {
          store,
          config: { version: 1, workflow: "v2" },
          profiles: new ProfileCatalog({ base: { image } }),
          baseImage: image,
          auth,
          install,
          snapshot: snapshotConciergeRepo,
          hostCheckPaths: {
            agentHome: target.directory,
            auditRoot: target.directory,
            tryJobSlot: () => assert.fail("expected a VM waiter"),
            tryRecoverySlot: () => assert.fail("unexpected VM recovery"),
            exclusiveWaiter() {
              const waiter = createExclusiveVmJobWaiter(target.env);
              const poll = waiter.tryStart;
              waiter.tryStart = () => {
                const release = poll();
                if (waiter.pending) queued.resolve();
                return release;
              };
              return waiter;
            },
          },
          host: {
            prepareConciergeVolume: unavailable,
            runConcierge: unavailable,
            runPlanner: unavailable,
            runVerification: unavailable,
            async runWorker(_plan, id) {
              const taskId = store.getExecution(id!)?.taskId;
              assert.ok(taskId);
              starts.push(taskId);
              const index = [first.id, second.id].indexOf(taskId);
              if (index >= 0) {
                if (starts.length === 2) started.resolve();
                await workers[index]!.promise;
              }
              return { id: id!, outcome: "cancelled" };
            },
            async runReviewer(_plan, id) {
              reviewed.resolve({
                mode: store.getExecution(id!)?.mode,
                workers: [...starts].sort(),
                slots: vmJobHeld(target.env).slots.filter(({ held }) => held)
                  .length,
              });
              return { id: id!, outcome: "timed-out" };
            },
          },
        },
        {
          repoRoot,
          target,
          model,
          schedulerOnly: true,
          conductorMsbHomeDigest: fixtureMsbHomeDigest,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(25_000)]),
          registerConductorWake(callback) {
            wake = callback;
          },
          wakeTaskPublisher() {
            if (store.recentTaskExecutions(first.id)[0]?.finishedAt)
              firstFinished.resolve();
            for (const task of [first, second]) {
              const state = store.v2Task(task.id);
              if (state?.holdReason && !starts.includes(task.id))
                started.reject(
                  new Error(
                    `${task.content.title} held before Worker start: ${state.holdReason}`,
                  ),
                );
            }
          },
        },
      );
      let phase = "starting the two Workers";
      const describePhase = () => phaseDiagnostic(phase, starts.length);
      const phaseWatchdog = createPhaseWatchdog(describePhase, 24_000);
      const earlyExit = result.then(() =>
        assert.fail(`scheduler ended early: ${describePhase()}`),
      );
      const waitForPhase = <T>(promise: Promise<T>) =>
        Promise.race([promise, earlyExit, phaseWatchdog.promise]);
      try {
        await waitForPhase(started.promise);
        assert.deepEqual([...starts].sort(), [first.id, second.id].sort());
        assert.equal(
          vmJobHeld(target.env).slots.filter(({ held }) => held).length,
          2,
        );
        store.setProjectDefaults(
          { "task-registration": "agent" },
          { kind: "operator" },
          "operator-ui",
        );
        const pending = store.proposeTask(
          {
            ...first.content,
            title: "Task awaiting its registration reviewer",
          },
          { kind: "actor", actor: "Planner", executionId: randomUUID() },
        );
        assert.equal(pending.status, "pending");
        assert.equal(store.proposalAwaitsAgentApproval(pending.id), true);
        phase = "queueing the approval";
        wake?.();
        await waitForPhase(queued.promise);
        store.transitionV2Task(third, paused.revision, {
          stage: "plan",
          reason: "fixture-resumed",
          holdReason: null,
        });
        workers[0]!.resolve();
        phase = "releasing the first Worker";
        // With one Worker still running, the later Worker cannot use the free
        // shared slot ahead of the registration approval's exclusive request.
        wake?.();
        await waitForPhase(firstFinished.promise);
        assert.equal(
          vmJobHeld(target.env).slots.filter(({ held }) => held).length,
          1,
        );
        const intruder = tryStartVmJob(target.env, { exclusive: false });
        intruder?.();
        assert.equal(intruder, undefined);
        assert.ok(!starts.includes(third));
        workers[1]!.resolve();
        phase = "starting the approval Reviewer";
        assert.deepEqual(await waitForPhase(reviewed.promise), {
          mode: "approval",
          workers: [first.id, second.id].sort(),
          slots: 8,
        });
      } finally {
        phaseWatchdog.cancel();
        for (const worker of workers) worker.resolve();
        stop.abort();
        if (!phaseWatchdog.timedOut) await result;
      }
    });
  },
);

test("phase watchdog reports the stopped phase and Worker count", async () => {
  let phase = "starting the two Workers";
  let workerCount = 0;
  const watchdog = createPhaseWatchdog(
    () => phaseDiagnostic(phase, workerCount),
    1,
  );
  phase = "queueing the approval";
  workerCount = 2;
  await assert.rejects(watchdog.promise, {
    message: `watchdog expired: ${phaseDiagnostic(phase, workerCount)}`,
  });
  assert.equal(watchdog.timedOut, true);
  watchdog.cancel();
});

for (const exclusiveWork of [
  "ActorRunner Planner",
  "clarification for a removed profile",
  "withdrawn clarification for a removed profile",
] as const) {
  test(
    `the scheduler retries its exclusive turn before starting Executor (${exclusiveWork})`,
    { timeout: 20_000 },
    async () => {
      await fixture(async (repoRoot, store, target) => {
        writePrivateConfig(userConfigPath(target.env), configRoot(target.env), {
          version: 1,
          vmJobs: { slots: 2 },
        });
        store.configureWorkflow("v2");
        store.configureNextTaskSource({ next: goalAcceptanceTask });
        const register = (title: string, profile: "base" | "bun") => {
          const goal = store.proposeGoal(
            {
              title,
              description: "",
              acceptance: ["Read the fixture"],
              scope: {
                paths: ["README.md"],
                actors: ["Executor"],
                profiles: [profile],
                maxTasks: 1,
                budgets: {
                  maxExecutionMs: 1000,
                  maxRetries: 0,
                  maxTokens: 500,
                },
              },
            },
            { kind: "operator" },
          );
          const { goalId } = store.decide(goal.id, {
            digest: goal.digest,
            decision: "approve",
            answerer: { kind: "human" },
          });
          return store.listTasks(goalId!)[0]!;
        };
        const task = register("Run the Executor", "base");
        const planner = exclusiveWork === "ActorRunner Planner";
        const withdrawn = exclusiveWork.startsWith("withdrawn");
        const retired = planner
          ? undefined
          : register("Use the retired profile", "bun");
        const retried = Promise.withResolvers<void>();
        let implementPolls = 0;
        const observePoll = () => {
          if (
            store.v2Task(task.id)?.stage === "implement" &&
            ++implementPolls === 2
          )
            retried.resolve();
        };
        if (retired) {
          const state = store.transitionV2Task(retired.id, 0, {
            stage: "implement",
            baseMainCommit: await localMainCommit(repoRoot),
            reason: "executor-question",
            holdReason: "executor-question",
          })!;
          store.workflowWrite((db, audit) =>
            saveExecutorQuestion(db, audit, state, {
              kind: "specification",
              target: "fixture",
              evidence: "There are two supported formats.",
              text: "Which format should the fixture use?",
            }),
          );
          const subject = store.decisionAskBackTarget("task", retired.id);
          assert.ok(subject);
          assert.equal(
            await queueDecisionAskBack(
              store,
              subject,
              "Explain the alternatives",
            ),
            null,
          );
          const readTarget = store.decisionAskBackTarget.bind(store);
          store.decisionAskBackTarget = (kind, id) => {
            const current = readTarget(kind, id);
            if (current && id === retired.id) observePoll();
            return current;
          };
        }
        const blocker = tryStartVmJob(target.env, { exclusive: false });
        assert.ok(blocker);
        const stop = new AbortController();
        const signal = AbortSignal.any([
          stop.signal,
          AbortSignal.timeout(15_000),
        ]);
        const terminalDone = Promise.withResolvers<void>();
        signal.addEventListener("abort", () => terminalDone.resolve(), {
          once: true,
        });
        const starts: string[] = [];
        let askBackFinishedBeforeWorker = false;
        let plannerSlots: number | undefined;
        const image = ALPINE_3_23.reference;
        const unavailable = async () =>
          assert.fail("unexpected host operation");
        const result = startFixtureConcierge(
          {
            store,
            config: { version: 1, workflow: "v2" },
            baseImage: image,
            profiles: new ProfileCatalog({
              base: { image },
              concierge: { image },
            }),
            auth,
            install,
            snapshot: snapshotConciergeRepo,
            createLiveBase: ({ publish: _publish, ...options }) =>
              new LiveBase(options),
            hostCheckPaths: {
              agentHome: target.directory,
              auditRoot: target.directory,
              tryJobSlot: () => assert.fail("expected the exclusive waiter"),
              tryRecoverySlot: () => assert.fail("unexpected recovery"),
              exclusiveWaiter() {
                const waiter = createExclusiveVmJobWaiter(target.env);
                const tryStart = waiter.tryStart;
                waiter.tryStart = () => {
                  const release = tryStart();
                  if (planner && !release) observePoll();
                  return release;
                };
                return waiter;
              },
            },
            async listen({ requester, sessionId }) {
              assert.ok(planner && requester);
              await requester.requestPlanner({
                mode: "goal-design",
                brief: "Plan the fixture",
                sessionId,
              });
              return { async close() {} };
            },
            host: {
              async prepareConciergeVolume() {
                return { reused: true };
              },
              async runConcierge(_plan, id, use) {
                await use({
                  async attach() {
                    await terminalDone.promise;
                    return { exitCode: 0 };
                  },
                });
                return { id, outcome: "ok" };
              },
              async runPlanner(_plan, id) {
                assert.ok(id);
                starts.push("Planner");
                plannerSlots = vmJobHeld(target.env).slots.filter(
                  ({ held }) => held,
                ).length;
                return { id, outcome: "timed-out" };
              },
              runReviewer: unavailable,
              async runWorker(_plan, id) {
                if (retired)
                  askBackFinishedBeforeWorker = store
                    .listEvents({ subjectId: retired.id, limit: 25 })
                    .some(({ kind }) => kind === "decision.ask-back-finished");
                starts.push("Executor");
                if (planner) terminalDone.resolve();
                else stop.abort();
                return { id: id!, outcome: "cancelled" };
              },
            },
          },
          {
            repoRoot,
            target,
            model,
            ...(!planner && {
              schedulerOnly: true,
              conductorMsbHomeDigest: fixtureMsbHomeDigest,
            }),
            signal,
          },
        );
        try {
          await Promise.race([
            retried.promise,
            result.then(() =>
              assert.fail(
                "scheduler ended without retrying its exclusive turn",
              ),
            ),
          ]);
          assert.deepEqual(starts, []);
          assert.ok(
            !store
              .listEvents({ subjectId: task.id, limit: 25 })
              .some(
                ({ kind, data }) =>
                  kind === "task.stage-started" &&
                  (data as { stage: string }).stage === "implement",
              ),
          );
          const lateShared = tryStartVmJob(target.env, { exclusive: false });
          lateShared?.();
          assert.equal(lateShared, undefined);
          if (withdrawn && retired)
            store.operatorV2TaskAction(
              retired.id,
              store.v2Task(retired.id)!.revision,
              "withdraw",
              "operator-ui",
            );
          else blocker();
          assert.equal((await result).outcome, "ok");
          assert.deepEqual(
            starts,
            planner ? ["Planner", "Executor"] : ["Executor"],
          );
          if (planner) assert.equal(plannerSlots, 8);
          if (retired) {
            assert.equal(askBackFinishedBeforeWorker, true);
            const events = store.listEvents({
              subjectId: retired.id,
              limit: 25,
            });
            assert.equal(
              events.some(({ kind }) => kind === "decision.ask-back-started"),
              !withdrawn,
            );
            assert.partialDeepStrictEqual(
              events.find(({ kind }) => kind === "decision.ask-back-finished")
                ?.data,
              { failure: withdrawn ? "failed" : "session-unavailable" },
            );
          }
          assert.equal(
            vmJobHeld(target.env).slots.filter(({ held }) => held).length,
            withdrawn ? 1 : 0,
          );
        } finally {
          blocker();
          stop.abort();
          terminalDone.resolve();
          await result;
        }
      });
    },
  );
}
