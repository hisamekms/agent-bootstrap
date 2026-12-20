import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readlinkSync, unlinkSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import {
  conciergeContext,
  extractConciergeTree,
  readTargetInstructionLayers,
} from "../src/local-orchestrator/concierge.ts";
import {
  FreshBaseUnavailableError,
  LiveBase,
  LIVE_BASE_GRACE_MS,
  LIVE_BASE_ON_DEMAND_MS,
  LIVE_BASE_ORPHAN_MS,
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

// Git, tar, and fixture filesystem operations can queue behind other tests.
function test(name: string, run: () => Promise<void>) {
  nodeTest(name, { timeout: 30_000 }, run);
}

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

async function commitTrees(mount: string) {
  return (await readdir(join(mount, ".commits")))
    .filter((name) => !name.startsWith("."))
    .sort();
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
    assertRemoved: (path: string) => Promise<void>;
    assertNoCleanupLeftovers: () => Promise<void>;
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
      "a".repeat(64),
    );
    const mount = join(root, "target-state", "snapshots", sessionId);
    await mkdir(mount, { recursive: true, mode: 0o700 });
    const removals = new Map<string, PromiseWithResolvers<void>>();
    function removal(path: string) {
      let completion = removals.get(path);
      if (!completion) {
        completion = Promise.withResolvers<void>();
        removals.set(path, completion);
      }
      return completion;
    }
    async function assertRemoved(path: string) {
      await removal(path).promise;
      await assert.rejects(lstat(path), { code: "ENOENT" });
    }
    const commits = join(mount, ".commits");
    const leftovers = async () =>
      (await readdir(commits)).filter(
        (name) => name.startsWith(".tmp-") || name.startsWith(".discard-"),
      );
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
      assertRemoved,
      async assertNoCleanupLeftovers() {
        await Promise.all(
          (await leftovers()).map((name) => assertRemoved(join(commits, name))),
        );
        assert.deepEqual(await leftovers(), []);
      },
      async start({ remove = rm, ...overrides } = {}) {
        const base = new LiveBase({
          sessionId,
          targetDir: root,
          mountDir: mount,
          store,
          clock: () => now,
          // The polling test supplies its own tick, and other tests refresh explicitly.
          poll: () => () => {},
          async remove(path, options) {
            await remove(path, options);
            removal(String(path)).resolve();
          },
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

test("Workplace admission pauses background refresh and permits fresh reads for admitted work", async () => {
  await fixture(async ({ start, repo }) => {
    let open = true;
    const base = await start({ canRefresh: () => open });
    const before = await base.current();
    open = false;
    const after = await advance(repo, "new base during Workplace drain");
    assert.notEqual(before, after);
    assert.equal(await base.refresh(), undefined);
    await assert.rejects(
      base.current({ fresh: true }),
      FreshBaseUnavailableError,
    );
    assert.equal(
      await base.current({ fresh: true, finishingWork: true }),
      after,
    );
  });
});

test("a fresh read bypasses the cache and starts another refresh after an in-flight check", async () => {
  await fixture(async ({ repo, start }) => {
    let head = await localMainCommit(repo);
    let reads = 0;
    const release = Promise.withResolvers<void>();
    const base = await start({
      readLocal: async () => {
        const checked = head;
        if (++reads === 3) await release.promise;
        return checked;
      },
    });

    const second = await advance(repo, "second");
    head = second;
    assert.notEqual(await base.current(), second);
    assert.equal(await base.current({ fresh: true }), second);
    assert.equal(reads, 2);

    const third = await advance(repo, "third");
    const inFlight = base.refresh();
    head = third;
    const fresh = base.current({ fresh: true });
    assert.equal(reads, 3);
    release.resolve();
    await inFlight;
    assert.equal(await fresh, third);
    assert.equal(reads, 4);
  });
});

test("a failed fresh local read reports unavailability and leaves the cached base readable", async () => {
  await fixture(async ({ repo, start }) => {
    const head = await localMainCommit(repo);
    let fail = false;
    const base = await start({
      readLocal: async () => {
        if (fail) throw new Error("local read failed");
        return head;
      },
    });
    fail = true;
    await assert.rejects(
      base.current({ fresh: true }),
      FreshBaseUnavailableError,
    );
    assert.equal(await base.current(), head);
  });
});

test("read, unsafe snapshot, and snapshot audit failures preserve the last good base", async () => {
  await fixture(async (setup) => {
    const {
      repo,
      store,
      mount,
      mountLink,
      events,
      assertNoCleanupLeftovers,
      start,
    } = setup;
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
    assert.deepEqual(await commitTrees(mount), [first]);
    await assertNoCleanupLeftovers();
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
    await assert.rejects(
      base.current({ fresh: true }),
      FreshBaseUnavailableError,
    );
    assert.deepEqual(events("session.snapshot"), [
      { snapshotCommit: first, source: "local-main" },
    ]);
  });
});

test("failed context backs off by commit and records one failure per attempt", async () => {
  await fixture(async (setup) => {
    const { repo, events, setTime, assertNoCleanupLeftovers, start } = setup;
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
    await assertNoCleanupLeftovers();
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
    await assertNoCleanupLeftovers();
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
  await fixture(async (setup) => {
    const { root, repo, events, assertNoCleanupLeftovers, start } = setup;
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
      await assertNoCleanupLeftovers();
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
    await assert.rejects(
      base.current({ fresh: true }),
      FreshBaseUnavailableError,
    );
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
      await assert.rejects(
        base.current({ fresh: true }),
        FreshBaseUnavailableError,
      );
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
    await assert.rejects(
      base.current({ fresh: true }),
      FreshBaseUnavailableError,
    );
    head = await advance(repo, "remote recovered");
    assert.equal(await base.current({ fresh: true }), head);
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
    await assert.rejects(
      base.current({ fresh: true }),
      FreshBaseUnavailableError,
    );
    assert.equal(fetches, 1);
    const failure = { source: "remote", code: "base-fetch-failed" };
    assert.deepEqual(events("session.base-refresh-failed"), [failure]);
    assert.equal(events("session.base-authorized").length, 1);
    setTime(LIVE_BASE_RETRY_MS);
    await assert.rejects(
      base.current({ fresh: true }),
      FreshBaseUnavailableError,
    );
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
    assert.deepEqual(await commitTrees(mount), [first, second, third].sort());

    setTime(2 * LIVE_BASE_GRACE_MS + 1);
    const fourth = await advance(repo, "fourth");
    await base.refresh();
    assert.deepEqual(await commitTrees(mount), [first, third, fourth].sort());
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
    assert.deepEqual(await commitTrees(mount), [third, fourth].sort());
  });
});

test("switching the same commit from local to remote preserves the current tree and the previous tree's grace", async () => {
  await fixture(async ({ repo, mount, events, start }) => {
    const first = await advance(repo, "a");
    let head: string | null = null;
    const base = await start({
      maxTreeBytes: 1,
      publish: { enabled: true },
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
    const second = await advance(repo, "b");
    await base.refresh();
    const context = base.context(second);
    assert.ok(context);
    assert.deepEqual(await commitTrees(mount), [first, second].sort());

    head = second;
    await base.refresh();
    assert.equal(await base.current(), second);
    assert.equal(base.context(second), context);
    assert.deepEqual(await commitTrees(mount), [first, second].sort());
    assert.deepEqual(events("session.base-tree-removed"), []);
    assert.partialDeepStrictEqual(events("session.snapshot")[0], {
      source: "remote",
      snapshotCommit: second,
    });
  });
});

test("a failed over-cap audit leaves the tree and stops eviction for that pass", async () => {
  await fixture(async ({ repo, store, mount, events, setTime, start }) => {
    const first = await advance(repo, "a");
    const base = await start({ maxTreeBytes: 3 });
    const second = await advance(repo, "b");
    await base.refresh();
    setTime(1);
    const third = await advance(repo, "c");
    await base.refresh();

    const attempts: string[] = [];
    const record = store.recordSessionBaseEvent.bind(store);
    store.recordSessionBaseEvent = (id, event) => {
      if (event.kind === "base-tree-removed" && event.reason === "over-cap") {
        attempts.push(event.commit);
        if (event.commit === first) throw new Error("audit failed");
      }
      record(id, event);
    };
    setTime(2);
    const fourth = await advance(repo, "d");
    await base.refresh();
    assert.deepEqual(attempts, [first]);
    assert.deepEqual(
      await commitTrees(mount),
      [first, second, third, fourth].sort(),
    );
    assert.ok(base.context(first));
    assert.deepEqual(events("session.base-tree-removed"), []);

    store.recordSessionBaseEvent = record;
    await base.refresh();
    assert.deepEqual(await commitTrees(mount), [second, third, fourth].sort());
    assert.deepEqual(events("session.base-tree-removed"), [
      { reason: "over-cap", commit: first, bytes: 1 },
    ]);
  });
});

test("over-cap pruning retries a failed retired tree before younger candidates", async () => {
  await fixture(async ({ repo, store, mount, events, setTime, start }) => {
    const first = await advance(repo, "a");
    const base = await start({ maxTreeBytes: 3 });
    const second = await advance(repo, "b");
    await base.refresh();

    const attempts: { commit: string; reason: string }[] = [];
    const record = store.recordSessionBaseEvent.bind(store);
    store.recordSessionBaseEvent = (id, event) => {
      if (
        event.kind === "base-tree-removed" &&
        event.reason !== "previous-run"
      ) {
        attempts.push({ commit: event.commit, reason: event.reason });
        if (event.commit === first) throw new Error("audit failed");
      }
      record(id, event);
    };
    setTime(LIVE_BASE_GRACE_MS + 1);
    const third = await advance(repo, "c");
    await base.refresh();
    assert.deepEqual(attempts, [{ commit: first, reason: "retired" }]);
    attempts.length = 0;

    const fourth = await advance(repo, "d");
    await base.refresh();
    assert.deepEqual(attempts, [
      { commit: first, reason: "retired" },
      { commit: first, reason: "over-cap" },
    ]);
    assert.deepEqual(
      await commitTrees(mount),
      [first, second, third, fourth].sort(),
    );
    assert.ok(base.context(first));
    assert.deepEqual(events("session.base-tree-removed"), []);

    store.recordSessionBaseEvent = record;
    await base.refresh();
    assert.deepEqual(await commitTrees(mount), [second, third, fourth].sort());
    assert.deepEqual(events("session.base-tree-removed"), [
      { reason: "retired", commit: first, bytes: 1 },
    ]);
  });
});

test("a pending latest-retired tree becomes eligible over the cap once its grace elapses", async () => {
  await fixture(
    async ({ repo, store, sessionId, mount, events, setTime, start }) => {
      const first = await advance(repo, "a");
      const base = await start({ maxTreeBytes: 1 });
      store.proposeGoal(proposal, {
        kind: "actor",
        actor: "Concierge",
        sessionId,
      });
      const second = await advance(repo, "b");
      await base.refresh();
      setTime(LIVE_BASE_GRACE_MS);
      await base.refresh();
      assert.deepEqual(await commitTrees(mount), [first, second].sort());
      assert.deepEqual(events("session.base-tree-removed"), []);
      setTime(LIVE_BASE_GRACE_MS + 1);
      await base.refresh();
      assert.deepEqual(await commitTrees(mount), [second]);
      assert.deepEqual(events("session.base-tree-removed"), [
        { reason: "over-cap", commit: first, bytes: 1 },
      ]);
    },
  );
});

test("the cap evicts non-pending trees first and protects the current and latest retired trees", async () => {
  await fixture(
    async ({ repo, store, sessionId, mount, events, setTime, start }) => {
      const first = await advance(repo, "a");
      const base = await start({ maxTreeBytes: 6 });
      const origin = { kind: "actor", actor: "Concierge", sessionId } as const;
      store.proposeGoal(proposal, origin);
      const move = async (time: number, content: string) => {
        setTime(time);
        const commit = await advance(repo, content);
        await base.refresh();
        return commit;
      };
      const second = await move(1, "b");
      const third = await move(2, "c");
      const fourth = await move(3, "d");
      store.proposeGoal({ ...proposal, title: "Another Goal" }, origin);
      const fifth = await move(4, "e");
      const sixth = await move(5, "ff");
      assert.deepEqual(events("session.base-tree-removed"), [
        { reason: "over-cap", commit: second, bytes: 1 },
      ]);
      const current = await move(6, "oversized");

      assert.deepEqual(
        events("session.base-tree-removed").reverse(),
        [second, third, fifth].map((commit) => ({
          reason: "over-cap",
          commit,
          bytes: 1,
        })),
      );
      assert.deepEqual(
        await commitTrees(mount),
        [first, fourth, sixth, current].sort(),
      );
      assert.equal(await base.current(), current);
      assert.ok(base.context(first));
      assert.ok(base.context(sixth));

      setTime(LIVE_BASE_GRACE_MS + 7);
      await base.refresh();
      assert.deepEqual(
        await commitTrees(mount),
        [first, fourth, current].sort(),
      );
      assert.deepEqual(events("session.base-tree-removed")[0], {
        reason: "retired",
        commit: sixth,
        bytes: 2,
      });
    },
  );
});

test("retired trees survive audit failure and recursive removal leaves external symlink targets intact", async () => {
  await fixture(
    async ({
      root,
      repo,
      store,
      mount,
      events,
      setTime,
      assertNoCleanupLeftovers,
      start,
    }) => {
      const outside = join(root, "outside");
      await mkdir(outside);
      await writeFile(join(outside, "file"), "keep");
      const first = await advance(repo, "first");
      const firstTree = join(mount, ".commits", first);
      const base = await start({
        async extract(dir, commit, goalRepository) {
          const snapshot = await extractConciergeTree(
            repo,
            root,
            dir,
            commit,
            goalRepository,
          );
          if (commit === first) await symlink(outside, join(dir, "external"));
          return snapshot;
        },
      });
      await advance(repo, "second");
      await base.refresh();

      const record = store.recordSessionBaseEvent.bind(store);
      store.recordSessionBaseEvent = (sessionId, event) => {
        if (event.kind === "base-tree-removed") throw new Error("audit failed");
        record(sessionId, event);
      };
      setTime(LIVE_BASE_GRACE_MS + 1);
      await base.refresh();
      assert.ok((await lstat(firstTree)).isDirectory());
      assert.ok(base.context(first));
      assert.deepEqual(events("session.base-tree-removed"), []);

      store.recordSessionBaseEvent = (sessionId, event) => {
        if (event.kind === "base-tree-removed")
          assert.ok(lstatSync(firstTree).isDirectory());
        record(sessionId, event);
      };
      await base.refresh();
      await assert.rejects(lstat(firstTree), { code: "ENOENT" });
      await assertNoCleanupLeftovers();
      assert.equal(await readFile(join(outside, "file"), "utf8"), "keep");
      assert.deepEqual(events("session.base-tree-removed"), [
        { reason: "retired", commit: first, bytes: 5 },
      ]);
    },
  );
});

test("a retired tree replaced with a symlink is dropped without removal", async () => {
  await fixture(async ({ root, repo, mount, events, setTime, start }) => {
    const first = await advance(repo, "first");
    const base = await start();
    const second = await advance(repo, "second");
    assert.equal(await base.refresh(), second);
    assert.ok(base.context(first));
    const path = join(mount, ".commits", first);
    await rm(path, { recursive: true });
    await symlink(root, path);
    setTime(LIVE_BASE_GRACE_MS + 1);
    await base.refresh();
    assert.equal(base.context(first), undefined);
    assert.equal(await readlink(path), root);
    assert.deepEqual(events("session.base-tree-removed"), []);
  });
});

for (const guestReadable of [false, true]) {
  test(`startup and refresh sweep stale snapshots with guest-readable export ${guestReadable}`, async () => {
    await fixture(async ({ mount, store, events, assertRemoved, start }) => {
      const parent = dirname(mount);
      const ended = store.startSession("Concierge", randomUUID()).id;
      store.endSession(ended);
      const active = store.startSession("Concierge", randomUUID()).id;
      const young = randomUUID();
      const pinned = randomUUID();
      const fakeSession = randomUUID();
      const orphan = randomUUID();
      const unsafeLink = randomUUID();
      const wrongMode = randomUUID();
      const nonUuid = "other";
      const discard = `.discard-${randomUUID()}`;
      const discardLink = `.discard-${randomUUID()}`;
      const old = new Date(Date.now() - LIVE_BASE_GRACE_MS - 60_000);
      const orphanAge = new Date(Date.now() - LIVE_BASE_ORPHAN_MS - 60_000);
      const sessions = new Set<string>([ended, active, young, wrongMode]);
      for (const entry of [
        ended,
        active,
        young,
        pinned,
        fakeSession,
        orphan,
        wrongMode,
        nonUuid,
        discard,
      ]) {
        const path = join(parent, entry);
        await mkdir(path, { mode: 0o700 });
        if (entry === ended)
          await mkdir(join(path, "export", ".commits"), { recursive: true });
        else if (sessions.has(entry)) await mkdir(join(path, ".commits"));
        if (entry === wrongMode) await chmod(path, 0o500);
        if (entry !== young && entry !== discard)
          await utimes(
            path,
            entry === orphan ? orphanAge : old,
            entry === orphan ? orphanAge : old,
          );
      }
      await symlink(
        join(parent, ended, "export"),
        join(parent, fakeSession, "export"),
      );
      await utimes(join(parent, fakeSession), old, old);
      await symlink(join(parent, nonUuid), join(parent, unsafeLink));
      await symlink(join(parent, nonUuid), join(parent, discardLink));
      const exportDir = join(mount, "export");
      if (guestReadable) await mkdir(exportDir, { mode: 0o755 });
      const base = await start(
        guestReadable
          ? { mountDir: exportDir, guestReadable: true }
          : undefined,
      );
      await assert.rejects(lstat(join(parent, ended)), { code: "ENOENT" });
      await assert.rejects(lstat(join(parent, orphan)), { code: "ENOENT" });
      await assertRemoved(join(parent, discard));
      assert.ok((await lstat(mount)).isDirectory());
      for (const dir of [
        active,
        young,
        pinned,
        fakeSession,
        wrongMode,
        nonUuid,
      ])
        assert.ok((await lstat(join(parent, dir))).isDirectory());
      for (const link of [unsafeLink, discardLink])
        assert.ok((await lstat(join(parent, link))).isSymbolicLink());
      assert.equal(events("session.base-tree-removed").length, 2);
      for (const entry of [ended, orphan])
        assert.deepEqual(
          events("session.base-tree-removed").find(
            (data) => (data as { entry: string }).entry === entry,
          ),
          { reason: "previous-run", entry },
        );

      const record = store.recordSessionBaseEvent.bind(store);
      store.recordSessionBaseEvent = (id, event) => {
        if (event.kind === "base-tree-removed") throw new Error("audit failed");
        record(id, event);
      };
      await utimes(join(parent, young), old, old);
      await utimes(mount, old, old);
      await base.refresh();
      assert.ok((await lstat(join(parent, young))).isDirectory());
      assert.equal(events("session.base-tree-removed").length, 2);
      store.recordSessionBaseEvent = record;
      await base.refresh();
      await assert.rejects(lstat(join(parent, young)), { code: "ENOENT" });
      assert.ok((await lstat(mount)).isDirectory());
      assert.deepEqual(events("session.base-tree-removed")[0], {
        reason: "previous-run",
        entry: young,
      });
      await chmod(join(parent, wrongMode), 0o700);
    });
  });
}

test("prune retries owned temporary and discarded leftovers without auditing them", async () => {
  await fixture(async ({ mount, events, assertRemoved, start }) => {
    const commits = join(mount, ".commits");
    const temp = join(commits, ".tmp-leftover");
    const discard = join(commits, ".discard-leftover");
    const link = join(commits, ".tmp-link");
    const firstAttempt = Promise.withResolvers<void>();
    let attempts = 0;
    const base = await start({
      async remove(path, options) {
        if (path === temp && ++attempts === 1) {
          firstAttempt.resolve();
          throw new Error("remove failed");
        }
        await rm(path, options);
      },
    });
    await mkdir(temp);
    await mkdir(discard);
    await symlink(temp, link);
    await base.refresh();
    await firstAttempt.promise;
    assert.ok((await lstat(temp)).isDirectory());
    await base.refresh();
    await assertRemoved(temp);
    await assertRemoved(discard);
    assert.equal(attempts, 2);
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.deepEqual(events("session.base-tree-removed"), []);
  });
});

test("start, current, and refresh proceed during removal while stop waits for the active item", async () => {
  await fixture(async ({ repo, mount, start }) => {
    const parentDiscard = join(dirname(mount), `.discard-${randomUUID()}`);
    const temp = join(mount, ".commits", ".tmp-leftover");
    const queued = join(mount, ".commits", ".tmp-queued");
    await mkdir(parentDiscard, { mode: 0o700 });
    const paths: string[] = [];
    const releaseParent = Promise.withResolvers<void>();
    const releaseTemp = Promise.withResolvers<void>();
    const tempStarted = Promise.withResolvers<void>();
    // Leave time to release both gates before the test runner times out.
    const abortDeadline = new AbortController();
    const deadline = delay(20_000, undefined, {
      ref: false,
      signal: abortDeadline.signal,
    }).then(() => {
      throw new Error("Timed out while a background remove was stalled");
    });
    try {
      const base = await Promise.race([
        start({
          async remove(path, options) {
            paths.push(String(path));
            if (path === parentDiscard) await releaseParent.promise;
            if (path === temp) {
              tempStarted.resolve();
              await releaseTemp.promise;
            }
            await rm(path, options);
          },
        }),
        deadline,
      ]);
      assert.deepEqual(paths, [parentDiscard]);
      await mkdir(temp);
      const next = await advance(repo, "next");
      const refresh = base.refresh();
      const current = base.current();
      await Promise.race([refresh, deadline]);
      assert.equal(await Promise.race([current, deadline]), next);
      assert.deepEqual(paths, [parentDiscard]);
      releaseParent.resolve();
      await Promise.race([tempStarted.promise, deadline]);
      await mkdir(queued);
      await Promise.race([base.refresh(), deadline]);
      assert.deepEqual(paths, [parentDiscard, temp]);
      const stopping = base.stop();
      assert.equal(
        await Promise.race([
          stopping.then(() => "stopped"),
          setImmediate("waiting"),
        ]),
        "waiting",
      );
      releaseTemp.resolve();
      await Promise.race([stopping, deadline]);
      await assert.rejects(lstat(temp), { code: "ENOENT" });
      assert.deepEqual(paths, [parentDiscard, temp]);
      assert.ok((await lstat(queued)).isDirectory());
    } finally {
      abortDeadline.abort();
      releaseParent.resolve();
      releaseTemp.resolve();
    }
  });
});

test("refresh skips cleanup through a symlink above the snapshots directory", async () => {
  await fixture(async ({ root, repo, mount, events, setTime, start }) => {
    const parent = dirname(mount);
    const targetState = dirname(parent);
    const relocated = join(root, "relocated");
    const stale = randomUUID();
    const old = new Date(Date.now() - LIVE_BASE_ORPHAN_MS - 60_000);
    const first = await advance(repo, "first");
    const base = await start();
    await advance(repo, "second");
    await base.refresh();
    await mkdir(join(parent, stale), { mode: 0o700 });
    await utimes(join(parent, stale), old, old);
    await rename(targetState, relocated);
    await symlink(relocated, targetState);
    setTime(LIVE_BASE_GRACE_MS + 1);
    await base.refresh();
    assert.ok((await lstat(join(relocated, "snapshots", stale))).isDirectory());
    assert.ok((await lstat(join(mount, ".commits", first))).isDirectory());
    assert.deepEqual(events("session.base-tree-removed"), []);
  });
});
