import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readlinkSync, unlinkSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  conciergeContext,
  extractConciergeTree,
  readTargetInstructionLayers,
} from "../src/local-orchestrator/concierge.ts";
import {
  LiveBase,
  LIVE_BASE_GRACE_MS,
  LIVE_BASE_ON_DEMAND_MS,
  LIVE_BASE_POLL_MS,
  LIVE_BASE_RETRY_MS,
  type LiveBaseOptions,
} from "../src/local-orchestrator/live-base.ts";
import { OrchestratorStore } from "../src/local-orchestrator/store.ts";
import {
  ensurePrivateRepository,
  importGoalBase,
  localMainCommit,
} from "../src/local-orchestrator/tasks.ts";
import { githubGh } from "../src/publish/github-gh.ts";
import { fixtureGit, initConfigRepo } from "./config-fixture.ts";

const proposal = {
  title: "Goal",
  description: "",
  acceptance: ["Pass"],
  scope: {
    paths: ["README.md"],
    profiles: ["base"],
    actors: ["Executor"],
    maxTasks: 1,
    budgets: { maxExecutionMs: 1000, maxRetries: 0, maxTokens: 500 },
  },
};

async function advance(repo: string, content: string) {
  await writeFile(join(repo, "README.md"), content);
  fixtureGit(repo, "add", ".");
  fixtureGit(repo, "commit", "-m", content);
  return localMainCommit(repo);
}

async function fixture(
  run: (fixture: {
    root: string;
    repo: string;
    store: OrchestratorStore;
    sessionId: string;
    mount: string;
    mountLink: () => Promise<string>;
    events: (kind: string) => unknown[];
    setTime: (time: number) => void;
    start: (overrides?: Partial<LiveBaseOptions>) => Promise<LiveBase>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "live-base-test-"));
  const bases: LiveBase[] = [];
  let now = 0;
  const store = OrchestratorStore.open(join(root, "state.db"), () =>
    bases[0]!.current(),
  );
  try {
    const repo = initConfigRepo(join(root, "checkout"));
    const { id: sessionId } = store.startSession(
      "Concierge",
      randomUUID(),
      true,
    );
    const mount = join(root, "mount");
    await mkdir(mount, { mode: 0o700 });
    await run({
      root,
      repo,
      store,
      sessionId,
      mount,
      mountLink: () => readlink(join(mount, "current")),
      events: (kind) =>
        store
          .listEvents({ subjectId: sessionId, limit: 100 })
          .filter((event) => event.kind === kind)
          .map(({ data }) => data),
      setTime: (time) => {
        now = time;
      },
      async start(overrides) {
        const base = new LiveBase({
          sessionId,
          targetDir: root,
          mountDir: mount,
          store,
          clock: () => now,
          readLocal: () => localMainCommit(repo),
          extract: (dir, commit, goalRepository) =>
            extractConciergeTree(repo, root, dir, commit, goalRepository),
          context: conciergeContext,
          readLayers: (commit) =>
            readTargetInstructionLayers(
              root,
              repo,
              commit,
              "Concierge",
              "planning",
            ),
          ...overrides,
        });
        bases.push(base);
        await base.start();
        return base;
      },
    });
  } finally {
    for (const base of bases) await base.stop();
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

test("invalid Concierge layers prevent a live base move and back off", async () => {
  await fixture(
    async ({
      root,
      repo,
      store,
      sessionId,
      mountLink,
      events,
      setTime,
      start,
    }) => {
      const first = await advance(repo, "good base");
      let reads = 0;
      const base = await start({
        readLayers(commit) {
          reads++;
          return readTargetInstructionLayers(
            root,
            repo,
            commit,
            "Concierge",
            "planning",
          );
        },
      });
      const original = await base.currentLayers();
      assert.equal(original.base, first);
      await symlink("/outside/README.md", join(repo, "AGENTS.md"));
      await advance(repo, "invalid layer");
      await base.refresh();
      assert.equal(await mountLink(), `.commits/${first}`);
      assert.deepEqual(await base.currentLayers(), original);
      assert.equal(store.sessionSnapshotCommit(sessionId), first);
      assert.deepEqual(events("session.base-refresh-failed"), [
        {
          source: "local-main",
          code: "instruction-layer-invalid",
        },
      ]);
      await base.refresh();
      assert.equal(reads, 2);
      setTime(LIVE_BASE_RETRY_MS);
      await base.refresh();
      assert.equal(reads, 3);

      await rm(join(repo, "AGENTS.md"));
      await writeFile(join(repo, "AGENTS.md"), "Updated project rules");
      const next = await advance(repo, "valid layer");
      await base.refresh();
      const current = await base.currentLayers();
      assert.equal(current.base, next);
      assert.notEqual(current.digest, original.digest);
      assert.match(current.text, /Updated project rules/);
      assert.equal(await mountLink(), `.commits/${next}`);
    },
  );
});

test("live local base refreshes once per check and stops its poll", async () => {
  await fixture(
    async ({
      repo,
      store,
      sessionId,
      mount,
      mountLink,
      events,
      setTime,
      start,
    }) => {
      const first = await advance(repo, "original");
      let reads = 0;
      let tick!: () => void;
      let cleared = false;
      let hold: Promise<void> | undefined;
      const base = await start({
        readLocal: async () => {
          reads++;
          await hold;
          return localMainCommit(repo);
        },
        poll(callback, ms) {
          assert.equal(ms, LIVE_BASE_POLL_MS);
          tick = callback;
          return () => {
            cleared = true;
          };
        },
      });
      assert.equal(await mountLink(), `.commits/${first}`);
      assert.equal(store.activeConciergeSnapshotCommit(), first);
      await base.refresh();
      assert.deepEqual(events("session.snapshot"), [
        { snapshotCommit: first, source: "local-main" },
      ]);
      const second = await advance(repo, "updated");
      setTime(LIVE_BASE_ON_DEMAND_MS);
      assert.equal(await base.current(), first);
      assert.equal(reads, 2);
      setTime(LIVE_BASE_ON_DEMAND_MS + 1);
      const release = Promise.withResolvers<void>();
      hold = release.promise;
      const current = base.current();
      tick();
      const refresh = base.refresh();
      assert.equal(refresh, base.refresh());
      release.resolve();
      assert.equal(await current, second);
      await refresh;
      assert.equal(reads, 3);
      assert.equal(await mountLink(), `.commits/${second}`);
      assert.equal(
        await readFile(join(mount, "current", "README.md"), "utf8"),
        "updated",
      );
      assert.equal(store.sessionSnapshotCommit(sessionId), second);
      assert.deepEqual(
        events("session.snapshot"),
        [second, first].map((snapshotCommit) => ({
          snapshotCommit,
          source: "local-main",
        })),
      );
      await base.stop();
      assert.equal(cleared, true);
      tick();
      await base.refresh();
      assert.equal(reads, 3);
    },
  );
});

test("read, unsafe snapshot, and snapshot audit failures preserve the last good base", async () => {
  await fixture(async ({ repo, store, mount, mountLink, events, start }) => {
    const first = await advance(repo, "safe");
    let failRead = false;
    const base = await start({
      readLocal: async () => {
        if (failRead) throw new Error("private path and URL");
        return localMainCommit(repo);
      },
    });
    failRead = true;
    await base.refresh();
    failRead = false;
    await symlink("../../outside", join(repo, "unsafe"));
    await advance(repo, "unsafe");
    await base.refresh();
    assert.deepEqual(await readdir(join(mount, ".commits")), [first]);
    await rm(join(repo, "unsafe"));
    const next = await advance(repo, "safe again");
    const write = store.recordSessionSnapshot.bind(store);
    let linkAtAudit: string | undefined;
    store.recordSessionSnapshot = () => {
      linkAtAudit = readlinkSync(join(mount, "current"));
      throw new Error("audit is unavailable");
    };
    await base.refresh();
    assert.equal(linkAtAudit, `.commits/${next}`);
    assert.equal(await base.current(), first);
    assert.equal(await mountLink(), `.commits/${first}`);
    assert.equal(store.activeConciergeSnapshotCommit(), first);
    assert.deepEqual(events("session.base-refresh-failed"), [
      { source: "local-main", code: "snapshot-record-failed" },
      { source: "local-main", code: "snapshot-failed" },
      { source: "local-main", code: "base-unavailable" },
    ]);
    store.recordSessionSnapshot = write;
    await base.refresh();
    assert.equal(await base.current(), next);
  });
});

test("stop waits for an in-flight refresh and prevents it from swapping the base", async () => {
  await fixture(async ({ repo, mountLink, events, start }) => {
    const first = await advance(repo, "first");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const base = await start({
      async context(snapshot) {
        if (snapshot.commit !== first) {
          entered.resolve();
          await release.promise;
        }
        return conciergeContext(snapshot);
      },
    });
    await advance(repo, "second");
    const refresh = base.refresh();
    await entered.promise;
    let stopped = false;
    const stopping = base.stop().then(() => {
      stopped = true;
    });
    try {
      await Promise.resolve();
      assert.equal(stopped, false);
    } finally {
      release.resolve();
      await Promise.all([stopping, refresh]);
    }
    assert.equal(await mountLink(), `.commits/${first}`);
    assert.deepEqual(events("session.snapshot"), [
      { snapshotCommit: first, source: "local-main" },
    ]);
  });
});

test("failed context backs off by commit and records one failure per attempt", async () => {
  await fixture(async ({ repo, events, setTime, start }) => {
    const first = await advance(repo, "first");
    let bad: string | undefined;
    let attempts = 0;
    const base = await start({
      async context(snapshot) {
        if (snapshot.commit === bad) {
          attempts++;
          throw new Error("context failed");
        }
        return conciergeContext(snapshot);
      },
    });
    bad = await advance(repo, "bad");
    await base.refresh();
    assert.equal(await base.current(), first);
    const good = await advance(repo, "good");
    await base.refresh();
    assert.equal(await base.current(), good);
    fixtureGit(repo, "update-ref", "refs/heads/main", bad);
    setTime(LIVE_BASE_RETRY_MS - 1);
    await base.refresh();
    assert.equal(attempts, 1);
    const failure = { source: "local-main", code: "snapshot-failed" };
    assert.deepEqual(events("session.base-refresh-failed"), [failure]);
    setTime(LIVE_BASE_RETRY_MS);
    await base.refresh();
    assert.equal(attempts, 2);
    assert.deepEqual(events("session.base-refresh-failed"), [failure, failure]);
    assert.equal(await base.current(), good);
  });
});

test("snapshot archiving ignores export attributes and accepts gitlinks", async () => {
  await fixture(async ({ root, repo, mount, start }) => {
    await writeFile(
      join(repo, ".gitattributes"),
      "hidden export-ignore\nsubstituted export-subst\n",
    );
    await writeFile(join(repo, "hidden"), "Keep this file\n");
    await writeFile(join(repo, "substituted"), "$Format:%H$\n");
    fixtureGit(
      repo,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${await localMainCommit(repo)},module`,
    );
    fixtureGit(repo, "add", ".gitattributes", "hidden", "substituted");
    fixtureGit(repo, "commit", "-m", "Add export attributes and gitlink");
    const base = await start();
    assert.equal(await base.current(), await localMainCommit(repo));
    assert.equal(
      await readFile(join(mount, "current", "hidden"), "utf8"),
      "Keep this file\n",
    );
    assert.equal(
      await readFile(join(mount, "current", "substituted"), "utf8"),
      "$Format:%H$\n",
    );
    assert.deepEqual(await readdir(join(mount, "current", "module")), []);
    assert.deepEqual(
      (await readdir(root)).filter((name) => name.startsWith(".git-")),
      [],
    );
  });
});

test("snapshot preflight rejects oversized blob totals and entry counts", async () => {
  await fixture(async ({ root, repo, events, start }) => {
    const first = await advance(repo, "first");
    // Small limits keep the fixture fast; production uses the exported caps.
    const limits = { bytes: 64 * 16, files: 100 };
    const base = await start({
      extract: (dir, commit, goalRepository) =>
        extractConciergeTree(repo, root, dir, commit, goalRepository, limits),
    });
    const blob = join(root, "blob");
    await writeFile(blob, "");
    const size = limits.bytes / 64;
    await truncate(blob, size);
    const large = fixtureGit(repo, "hash-object", "-w", blob);
    await truncate(blob, 0);
    const empty = fixtureGit(repo, "hash-object", "-w", blob);
    for (const [oid, count] of [
      [large, 65],
      [empty, limits.files + 1],
    ] as const) {
      const tree = execFileSync("/usr/bin/git", ["mktree"], {
        cwd: repo,
        env: {
          PATH: "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        input: Array.from(
          { length: count },
          (_, i) => `100644 blob ${oid}\tfile-${i}\n`,
        ).join(""),
        encoding: "utf8",
      }).trim();
      const commit = fixtureGit(
        repo,
        "commit-tree",
        tree,
        "-p",
        first,
        "-m",
        "Oversized tree",
      );
      fixtureGit(repo, "update-ref", "refs/heads/main", commit);
      const output = join(root, "output");
      await mkdir(output, { recursive: true });
      await assert.rejects(
        extractConciergeTree(repo, root, output, commit, false, limits),
        { code: "snapshot-too-large" },
      );
      assert.deepEqual(await readdir(output), []);
      await base.refresh();
      assert.equal(await base.current(), first);
    }
    const failure = { source: "local-main", code: "snapshot-too-large" };
    assert.deepEqual(events("session.base-refresh-failed"), [failure, failure]);
  });
});

test("instruction layer reads use the last resolved base during a slow refresh", async () => {
  await fixture(async ({ repo, start, store, setTime }) => {
    const first = await advance(repo, "first");
    let baseReads = 0;
    let pending: Promise<string> | undefined;
    const base = await start({
      readLocal() {
        baseReads++;
        return pending ?? Promise.resolve(first);
      },
    });
    const original = base.resolvedLayers();
    const second = await advance(repo, "second");
    const refresh = Promise.withResolvers<string>();
    pending = refresh.promise;
    setTime(LIVE_BASE_ON_DEMAND_MS + 1);
    try {
      assert.equal(base.resolvedLayers(), original);
      assert.equal(baseReads, 1);
      assert.equal(base.resolvedLayers({ refresh: true }), original);
      assert.equal(baseReads, 2);
      store.setProjectInstructions("Current operator policy", "operator-ui", 0);
      const updated = base.resolvedLayers();
      assert.equal(updated.base, first);
      assert.match(updated.text, /Current operator policy/);
    } finally {
      refresh.resolve(second);
    }
    assert.equal((await base.currentLayers()).base, second);
  });
});

test("a blocked rollback withholds the base until the previous link can be restored", async () => {
  await fixture(async ({ repo, store, mount, mountLink, start }) => {
    const first = await advance(repo, "first");
    const base = await start();
    await advance(repo, "second");
    const current = join(mount, "current");
    store.recordSessionSnapshot = () => {
      unlinkSync(current);
      mkdirSync(current);
      throw new Error("audit is unavailable");
    };
    await base.refresh();
    await assert.rejects(base.current(), /Concierge base unavailable/);
    assert.throws(() => base.resolvedLayers(), /Concierge base unavailable/);
    assert.equal(store.activeConciergeSnapshotCommit(), first);
    await rm(current, { recursive: true });
    fixtureGit(repo, "update-ref", "refs/heads/main", first);
    assert.equal(await base.current(), first);
    assert.equal(await mountLink(), `.commits/${first}`);
  });
});

test("remote base fetch is audited before transfer and remote-only commits work for instructions and Goal imports", async () => {
  await fixture(
    async ({ root, repo, store, sessionId, mountLink, events, start }) => {
      const local = await localMainCommit(repo);
      const upstream = initConfigRepo(join(root, "upstream"));
      await writeFile(
        join(upstream, "AGENTS.md"),
        "Remote target instructions\n",
      );
      const remoteHead = await advance(upstream, "remote base");
      const later = await advance(upstream, "remote next");
      let head = remoteHead;
      let heads = 0;
      let transfers = 0;
      let blocked = false;
      store.hostCheckJob = () =>
        blocked
          ? {
              status: "running",
              proposalId: "host-check",
              taskId: "task",
              retries: 0,
              name: "fixture",
              msbHome: null,
              pid: 1,
              fault: null,
            }
          : null;
      const destination = {
        remote: "origin",
        repository: "example/target",
        base: "main",
        branch: "main",
      };
      const base = await start({
        publish: { enabled: true },
        provider: {
          async repository(remote) {
            assert.equal(remote, "origin");
            return destination.repository;
          },
          async remoteHead(input) {
            assert.deepEqual(input, destination);
            heads++;
            return head;
          },
          async ensureReviewBase(input, repository, commit, authorize) {
            assert.deepEqual(input, destination);
            assert.equal(repository, join(root, "repository.git"));
            assert.equal(commit, head);
            authorize(true);
            assert.deepEqual(events("session.base-authorized")[0], {
              step: "fetch-base",
              remote: "origin",
              base: "main",
              commit,
            });
            transfers++;
            await importGoalBase(upstream, repository, commit);
          },
        },
      });
      assert.equal(await mountLink(), `.commits/${remoteHead}`);
      const conciergeLayers = await base.currentLayers();
      assert.equal(conciergeLayers.base, remoteHead);
      assert.match(conciergeLayers.text, /Remote target instructions/);
      assert.deepEqual(events("session.snapshot"), [
        {
          snapshotCommit: remoteHead,
          source: "remote",
          remote: "origin",
          base: "main",
        },
      ]);
      assert.equal(await localMainCommit(repo), local);
      const layers = await readTargetInstructionLayers(
        root,
        repo,
        remoteHead,
        "Planner",
        "target",
      );
      assert.equal(layers.goalRepository, false);
      const repository = join(root, "repository.git");
      await importGoalBase(
        join(root, "missing-checkout"),
        repository,
        remoteHead,
        "goal-base",
      );
      const pinned = join(root, "pinned");
      await mkdir(pinned, { mode: 0o700 });
      await extractConciergeTree(repo, root, pinned, remoteHead, false);
      assert.equal(
        await readFile(join(pinned, "README.md"), "utf8"),
        "remote base",
      );

      blocked = true;
      await base.refresh();
      assert.equal(heads, 1);
      assert.deepEqual(events("session.base-refresh-failed"), []);
      blocked = false;
      head = later;
      const record = store.recordSessionBaseEvent.bind(store);
      store.recordSessionBaseEvent = (id, event) => {
        if (event.kind === "base-authorized")
          throw new Error("audit write failed");
        record(id, event);
      };
      await base.refresh();
      assert.equal(heads, 2);
      assert.equal(transfers, 1);
      assert.equal(await base.current(), remoteHead);
      assert.equal(await mountLink(), `.commits/${remoteHead}`);
      assert.deepEqual(events("session.base-refresh-failed"), [
        { source: "remote", code: "base-authorization-failed" },
      ]);
      store.recordSessionBaseEvent = record;
      store.endSession(sessionId);
      await base.refresh();
      assert.equal(transfers, 1);
      assert.equal(events("session.base-authorized").length, 1);
      assert.equal(store.activeConciergeSnapshotCommit(), null);
    },
  );
});

test("initial remote failure falls back to local main and later recovery swaps to the remote", async () => {
  await fixture(async ({ repo, mountLink, events, start }) => {
    const local = await localMainCommit(repo);
    let head: string | null = null;
    const base = await start({
      publish: { enabled: true, remote: "upstream", base: "release" },
      provider: {
        async repository() {
          return "example/target";
        },
        async remoteHead() {
          return head;
        },
        async ensureReviewBase(_, repository, commit, authorize) {
          authorize(true);
          await importGoalBase(repo, repository, commit);
        },
      },
    });
    assert.equal(await mountLink(), `.commits/${local}`);
    assert.deepEqual(events("session.base-refresh-failed"), [
      { source: "remote", code: "base-unavailable" },
    ]);
    const nextLocal = await advance(repo, "local merge");
    await base.refresh();
    assert.equal(await base.current(), nextLocal);
    head = await advance(repo, "remote recovered");
    await base.refresh();
    assert.equal(await mountLink(), `.commits/${head}`);
    assert.deepEqual(events("session.snapshot"), [
      {
        snapshotCommit: head,
        source: "remote",
        remote: "upstream",
        base: "release",
      },
      { snapshotCommit: nextLocal, source: "local-main" },
      { snapshotCommit: local, source: "local-main" },
    ]);
  });
});

test("a failed remote fetch backs off by commit instead of retrying every check", async () => {
  await fixture(async ({ repo, events, setTime, start }) => {
    const local = await localMainCommit(repo);
    const head = await advance(repo, "remote head");
    fixtureGit(repo, "update-ref", "refs/heads/main", local);
    let fetches = 0;
    const base = await start({
      publish: { enabled: true },
      provider: {
        async repository() {
          return "example/target";
        },
        async remoteHead() {
          return head;
        },
        async ensureReviewBase(_, __, commit, authorize) {
          authorize(true);
          fetches++;
          throw new Error(`fetch of ${commit} failed`);
        },
      },
    });
    assert.equal(fetches, 1);
    assert.equal(await base.current(), local);
    setTime(LIVE_BASE_RETRY_MS - 1);
    await base.refresh();
    assert.equal(fetches, 1);
    const failure = { source: "remote", code: "base-fetch-failed" };
    assert.deepEqual(events("session.base-refresh-failed"), [failure]);
    assert.equal(events("session.base-authorized").length, 1);
    setTime(LIVE_BASE_RETRY_MS);
    await base.refresh();
    assert.equal(fetches, 2);
    assert.deepEqual(events("session.base-refresh-failed"), [failure, failure]);
  });
});

test("local fallback tracks merges while checks are blocked and pins an existing remote commit without transfer", async () => {
  await fixture(async ({ root, repo, store, events, start }) => {
    const first = await advance(repo, "first");
    let head = first;
    const readHostCheck = store.hostCheckJob.bind(store);
    store.hostCheckJob = () => ({
      status: "running",
      proposalId: "host-check",
      taskId: "task",
      retries: 0,
      name: "fixture",
      msbHome: null,
      pid: 1,
      fault: null,
    });
    const repository = await ensurePrivateRepository(root);
    const ref = "refs/ab/concierge-base";
    await importGoalBase(repo, repository, first);
    fixtureGit(repository, "update-ref", ref, first);
    const adapter = githubGh(
      repo,
      { HOME: root },
      async (binary, args, cwd, env) => {
        assert.equal(binary, "git");
        assert.equal(args[2], `--git-dir=${repository}`);
        assert.ok(
          ["config", "cat-file", "for-each-ref", "update-ref"].includes(
            args[3]!,
          ),
        );
        assert.equal(env.GIT_ALLOW_PROTOCOL, "");
        return {
          stdout: execFileSync("/usr/bin/git", args, {
            cwd,
            env,
            encoding: "utf8",
          }),
          diagnostic: "",
          ok: true,
        };
      },
    );
    let remoteChecks = 0;
    const authorizations: boolean[] = [];
    const base = await start({
      publish: { enabled: true },
      provider: {
        async repository() {
          return "example/target";
        },
        async remoteHead() {
          remoteChecks++;
          return head;
        },
        async ensureReviewBase(destination, bare, commit, authorize) {
          await adapter.ensureReviewBase(
            destination,
            bare,
            commit,
            (transfer) => {
              authorizations.push(transfer);
              authorize(transfer);
              assert.equal(fixtureGit(repository, "rev-parse", ref), first);
            },
          );
        },
      },
    });
    head = await advance(repo, "local merge");
    await importGoalBase(repo, repository, head);
    await base.refresh();
    assert.equal(await base.current(), head);
    assert.equal(remoteChecks, 0);
    assert.deepEqual(events("session.base-refresh-failed"), []);
    store.hostCheckJob = readHostCheck;
    await base.refresh();
    assert.equal(remoteChecks, 1);
    assert.deepEqual(authorizations, [false]);
    assert.equal(fixtureGit(repository, "rev-parse", ref), head);
    assert.deepEqual(events("session.base-authorized"), [
      { step: "pin-base", remote: "origin", base: "main", commit: head },
    ]);
    assert.deepEqual(events("session.snapshot")[0], {
      snapshotCommit: head,
      source: "remote",
      remote: "origin",
      base: "main",
    });
    fixtureGit(repository, "update-ref", ref, first);
    await base.refresh();
    assert.deepEqual(authorizations, [false, false]);
    assert.equal(fixtureGit(repository, "rev-parse", ref), head);
    assert.equal(events("session.snapshot").length, 3);
  });
});

test("pruning honors the grace period and pending proposals, and registration preserves the proposal base", async () => {
  await fixture(async ({ repo, store, sessionId, mount, setTime, start }) => {
    const first = await advance(repo, "first");
    const base = await start();
    const origin = { kind: "actor", actor: "Concierge", sessionId } as const;
    const draft = store.proposeGoal(proposal, origin);
    const other = store.proposeGoal(
      { ...proposal, title: "Another Goal" },
      origin,
    );
    assert.deepEqual(store.pendingGoalSnapshotCommits(sessionId), [first]);
    const proposed = store
      .listEvents({ subjectId: draft.id, limit: 10 })
      .find(({ kind }) => kind === "goal.proposed");
    assert.partialDeepStrictEqual(proposed?.data, { snapshotCommit: first });

    const second = await advance(repo, "second");
    await base.refresh();
    setTime(LIVE_BASE_GRACE_MS);
    const third = await advance(repo, "third");
    await base.refresh();
    assert.deepEqual(
      (await readdir(join(mount, ".commits"))).sort(),
      [first, second, third].sort(),
    );

    setTime(2 * LIVE_BASE_GRACE_MS + 1);
    const fourth = await advance(repo, "fourth");
    await base.refresh();
    assert.deepEqual(
      (await readdir(join(mount, ".commits"))).sort(),
      [first, third, fourth].sort(),
    );
    assert.equal(base.context(second), undefined);

    for (const pending of [draft, other]) {
      const receipt = await store.decideAsync(pending.id, {
        decision: "approve",
        digest: pending.digest,
        answerer: { kind: "human", channel: "operator-ui" },
      });
      assert.ok(receipt.goalId);
      const registered = store
        .listEvents({ subjectId: receipt.goalId, limit: 10 })
        .find(({ kind }) => kind === "goal.registered");
      assert.partialDeepStrictEqual(registered?.data, {
        planningCommit: first,
        conciergeCommit: first,
        baseAtApproval: fourth,
      });
    }
    assert.deepEqual(store.pendingGoalSnapshotCommits(sessionId), []);
    await base.refresh();
    assert.deepEqual(
      (await readdir(join(mount, ".commits"))).sort(),
      [third, fourth].sort(),
    );
  });
});
