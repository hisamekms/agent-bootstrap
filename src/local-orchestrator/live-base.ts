import { randomUUID } from "node:crypto";
import { renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  InstructionLayerError,
  readProjectInstructionLayer,
  type readInstructionLayers,
} from "../instruction-layers.ts";
import { GitIntegrationError } from "../git-integration.ts";
import {
  publishDefaults,
  type PublishConfig,
  type PublishDestination,
  type PublishProvider,
} from "../publish/port.ts";
import type { ConciergeSnapshot, conciergeContext } from "./concierge.ts";
import { gitCommit } from "./model.ts";
import {
  OrchestratorStoreError,
  type OrchestratorStore,
  type SessionBaseFailureCode,
  type SessionSnapshotSource,
} from "./store.ts";
import { ensurePrivateRepository } from "./tasks.ts";

export const LIVE_BASE_POLL_MS = 60_000;
export const LIVE_BASE_ON_DEMAND_MS = 10_000;
export const LIVE_BASE_GRACE_MS = 15 * 60_000;
export const LIVE_BASE_RETRY_MS = 10 * 60_000;

type PlannerContext = Awaited<ReturnType<typeof conciergeContext>>;
type AssembleLayers = Awaited<
  ReturnType<typeof readInstructionLayers>
>["reassemble"];
type BaseProvider = Pick<
  PublishProvider,
  "repository" | "remoteHead" | "ensureReviewBase"
>;

export interface LiveBaseOptions {
  readonly sessionId: string;
  readonly targetDir: string;
  readonly mountDir: string;
  readonly store: Pick<
    OrchestratorStore,
    | "getProjectInstructions"
    | "hostCheckJob"
    | "pendingGoalSnapshotCommits"
    | "recordSessionBaseEvent"
    | "recordSessionSnapshot"
  >;
  readonly publish?: Partial<PublishConfig>;
  readonly provider?: BaseProvider;
  readonly readLocal: () => Promise<string>;
  readonly extract: (
    dir: string,
    commit: string,
    goalRepository: boolean,
  ) => Promise<ConciergeSnapshot>;
  readonly readLayers: (
    commit: string,
  ) => ReturnType<typeof readInstructionLayers>;
  readonly context: (snapshot: ConciergeSnapshot) => Promise<PlannerContext>;
  readonly clock?: () => number;
  readonly poll?: (tick: () => void, ms: number) => () => void;
}

const localSource = { source: "local-main" } as const;

export class LiveBase {
  readonly #options: LiveBaseOptions;
  readonly #commits: string;
  readonly #clock: () => number;
  readonly #remote:
    Extract<SessionSnapshotSource, { source: "remote" }> | undefined;
  readonly #trees = new Map<
    string,
    {
      context: PlannerContext;
      assembleLayers: AssembleLayers;
      retiredAt: number;
    }
  >();
  readonly #discarded = new Set<string>();
  readonly #retryAt = new Map<string, number>();
  #commit: string | undefined;
  #layers: ReturnType<AssembleLayers> | undefined;
  #source: SessionSnapshotSource["source"] | undefined;
  #rollback: { current: string; link: string | undefined } | undefined;
  #checkedAt = -Infinity;
  #flight: Promise<void> | undefined;
  #clearPoll: (() => void) | undefined;
  #stopped = false;

  constructor(options: LiveBaseOptions) {
    this.#options = options;
    this.#commits = join(options.mountDir, ".commits");
    this.#clock = options.clock ?? (() => performance.now());
    if (options.publish?.enabled === true) {
      this.#remote = {
        source: "remote",
        remote: options.publish.remote ?? publishDefaults.remote,
        base: options.publish.base ?? publishDefaults.base,
      };
    }
  }

  async start(): Promise<void> {
    await mkdir(this.#commits, { mode: 0o700 });
    await this.refresh();
    if (!this.#commit || this.#stopped)
      throw new Error("Concierge base unavailable");
    const tick = () => void this.refresh().catch(() => {});
    if (this.#options.poll) {
      this.#clearPoll = this.#options.poll(tick, LIVE_BASE_POLL_MS);
    } else {
      const timer = setInterval(tick, LIVE_BASE_POLL_MS);
      timer.unref();
      this.#clearPoll = () => clearInterval(timer);
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#clearPoll?.();
    await this.#flight?.catch(() => {});
  }

  refresh(): Promise<void> {
    if (this.#stopped) return Promise.resolve();
    return (this.#flight ??= this.#refresh().finally(() => {
      this.#checkedAt = this.#clock();
      this.#flight = undefined;
    }));
  }

  async current(): Promise<string> {
    if (this.#flight) await this.#flight;
    else if (
      this.#rollback ||
      this.#clock() - this.#checkedAt > LIVE_BASE_ON_DEMAND_MS
    )
      await this.refresh();
    if (!this.#commit || this.#rollback)
      throw new Error("Concierge base unavailable");
    return this.#commit;
  }

  async currentLayers() {
    await this.current();
    return this.resolvedLayers();
  }

  // MCP reads use the last published snapshot while a base refresh runs.
  resolvedLayers({ refresh = false } = {}) {
    if (refresh && this.#clock() - this.#checkedAt > LIVE_BASE_ON_DEMAND_MS)
      void this.refresh().catch(() => {});
    const commit = this.#commit;
    if (!commit || this.#rollback || this.#stopped)
      throw new Error("Concierge base unavailable");
    const project = readProjectInstructionLayer(() =>
      this.#options.store.getProjectInstructions(),
    );
    if (
      this.#layers &&
      this.#layers.base === commit &&
      this.#layers.layers[1]?.version === project?.version
    )
      return this.#layers;
    return (this.#layers = this.#trees.get(commit)!.assembleLayers(project));
  }

  context(commit: string | null): PlannerContext | undefined {
    const key = commit ?? this.#commit;
    return key === undefined ? undefined : this.#trees.get(key)?.context;
  }

  async #refresh(): Promise<void> {
    const now = this.#clock();
    for (const [commit, retryAt] of this.#retryAt) {
      if (retryAt <= now) this.#retryAt.delete(commit);
    }
    try {
      if (this.#remote) await this.#check(this.#remote);
      if (!this.#stopped && this.#source !== "remote")
        await this.#check(localSource);
    } finally {
      if (!this.#stopped && !this.#rollback)
        await this.#prune().catch(() => {});
    }
  }

  async #check(source: SessionSnapshotSource): Promise<void> {
    const { store, sessionId, provider, targetDir, readLocal } = this.#options;
    let code: SessionBaseFailureCode = "snapshot-record-failed";
    try {
      this.#restore();
      code = "base-unavailable";
      let commit: string;
      let destination: PublishDestination | undefined;
      if (source.source === "remote") {
        if (store.hostCheckJob()) return;
        if (!provider) throw new Error("Publish provider unavailable");
        const { remote, base } = source;
        const repository = await provider.repository(remote);
        if (this.#stopped || store.hostCheckJob()) return;
        destination = { remote, repository, base, branch: base };
        commit = gitCommit(await provider.remoteHead(destination));
      } else {
        commit = gitCommit(await readLocal());
      }
      if (
        this.#stopped ||
        (destination && store.hostCheckJob()) ||
        this.#retryAt.has(commit)
      )
        return;
      if (destination && provider) {
        const { remote, base } = destination;
        code = "base-fetch-failed";
        const bare = await ensurePrivateRepository(targetDir);
        if (this.#stopped || store.hostCheckJob()) return;
        try {
          await provider.ensureReviewBase(
            destination,
            bare,
            commit,
            (transfer) => {
              if (this.#stopped)
                throw new Error("Concierge base refresh interrupted");
              if (store.hostCheckJob())
                throw new OrchestratorStoreError("host-check-blocked");
              code = "base-authorization-failed";
              store.recordSessionBaseEvent(sessionId, {
                kind: "base-authorized",
                step: transfer ? "fetch-base" : "pin-base",
                remote,
                base,
                commit,
              });
              code = "base-fetch-failed";
            },
          );
        } catch (error) {
          // A failed fetch or pin is not retried on every tick.
          if (
            !this.#stopped &&
            !(
              error instanceof OrchestratorStoreError &&
              error.code === "host-check-blocked"
            )
          )
            this.#retryAt.set(commit, this.#clock() + LIVE_BASE_RETRY_MS);
          throw error;
        }
        if (this.#stopped || store.hostCheckJob()) return;
      }
      if (commit === this.#commit && source.source === this.#source) return;
      code = "snapshot-failed";
      try {
        await this.#materialize(commit, source.source === "remote");
      } catch (error) {
        this.#retryAt.set(commit, this.#clock() + LIVE_BASE_RETRY_MS);
        if (
          error instanceof GitIntegrationError &&
          error.code === "snapshot-too-large"
        )
          code = error.code;
        if (error instanceof InstructionLayerError) code = error.code;
        throw error;
      }
      if (this.#stopped || (source.source === "remote" && store.hostCheckJob()))
        return;
      const previous = this.#commit;
      const current = join(this.#options.mountDir, "current");
      const rollback = previous && this.#createLink(previous);
      try {
        const next = this.#createLink(commit);
        try {
          renameSync(next, current);
        } catch (error) {
          unlinkSync(next);
          throw error;
        }
        try {
          code = "snapshot-record-failed";
          store.recordSessionSnapshot(sessionId, commit, source);
        } catch (error) {
          this.#rollback = { current, link: rollback };
          this.#restore();
          throw error;
        }
      } finally {
        if (rollback && !this.#rollback) {
          try {
            rmSync(rollback, { force: true });
          } catch {
            // Session cleanup removes any leftover link.
          }
        }
      }
      this.#commit = commit;
      this.#source = source.source;
      if (previous) this.#trees.get(previous)!.retiredAt = this.#clock();
    } catch (error) {
      if (
        this.#stopped ||
        (error instanceof OrchestratorStoreError &&
          error.code === "host-check-blocked")
      )
        return;
      try {
        store.recordSessionBaseEvent(sessionId, {
          kind: "base-refresh-failed",
          source: source.source,
          code,
        });
      } catch {
        // A failed audit write must not break the last good base.
      }
      if (
        !this.#commit &&
        (source.source === "local-main" ||
          error instanceof InstructionLayerError)
      )
        throw error;
    }
  }

  async #materialize(commit: string, goalRepository: boolean): Promise<void> {
    if (this.#trees.has(commit)) return;
    const { reassemble: assembleLayers } =
      await this.#options.readLayers(commit);
    const temp = await mkdtemp(join(this.#commits, ".tmp-"));
    try {
      const snapshot = await this.#options.extract(
        temp,
        commit,
        goalRepository,
      );
      if (snapshot.dir !== temp || snapshot.commit !== commit)
        throw new Error("Concierge snapshot mismatch");
      const context = await this.#options.context(snapshot);
      await rename(temp, join(this.#commits, commit));
      this.#trees.set(commit, {
        context,
        assembleLayers,
        retiredAt: this.#clock(),
      });
    } catch (error) {
      await rm(temp, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  #createLink(commit: string): string {
    const { mountDir } = this.#options;
    const link = join(mountDir, `.current-${randomUUID()}`);
    symlinkSync(`.commits/${commit}`, link);
    return link;
  }

  #restore(): void {
    if (!this.#rollback) return;
    const { current, link } = this.#rollback;
    if (link) renameSync(link, current);
    else rmSync(current, { force: true });
    this.#rollback = undefined;
  }

  async #prune(): Promise<void> {
    const { store, sessionId } = this.#options;
    const pending = new Set(store.pendingGoalSnapshotCommits(sessionId));
    const cutoff = this.#clock() - LIVE_BASE_GRACE_MS;
    for (const [commit, { retiredAt }] of this.#trees) {
      if (this.#stopped) return;
      if (commit === this.#commit || retiredAt >= cutoff || pending.has(commit))
        continue;
      const discarded = join(this.#commits, `.tmp-${randomUUID()}`);
      try {
        // Retire the tree atomically so a failed recursive removal cannot
        // leave a partial snapshot available for reuse by commit.
        await rename(join(this.#commits, commit), discarded);
        this.#discarded.add(discarded);
        this.#trees.delete(commit);
      } catch {
        // Retry on a subsequent refresh.
      }
    }
    for (const discarded of this.#discarded) {
      if (this.#stopped) return;
      try {
        await rm(discarded, { recursive: true, force: true });
        this.#discarded.delete(discarded);
      } catch {
        // Retry on a subsequent refresh.
      }
    }
  }
}
