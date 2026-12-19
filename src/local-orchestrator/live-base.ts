import { randomUUID } from "node:crypto";
import {
  lstatSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { checkDirectory } from "../config/layers.ts";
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
  snapshotDirectoryId,
  type OrchestratorStore,
  type SessionBaseFailureCode,
  type SessionSnapshotSource,
} from "./store.ts";
import { ensurePrivateRepository } from "./tasks.ts";

export const LIVE_BASE_POLL_MS = 60_000;
export const LIVE_BASE_ON_DEMAND_MS = 10_000;
export const LIVE_BASE_GRACE_MS = 15 * 60_000;
export const LIVE_BASE_ORPHAN_MS = 24 * 60 * 60_000;
export const LIVE_BASE_MAX_TREE_BYTES = 4 * 1024 ** 3;
export const LIVE_BASE_RETRY_MS = 10 * 60_000;

type PlannerContext = Awaited<ReturnType<typeof conciergeContext>>;
type AssembleLayers = Awaited<
  ReturnType<typeof readInstructionLayers>
>["reassemble"];
type BaseProvider = Pick<
  PublishProvider,
  "repository" | "remoteHead" | "ensureReviewBase"
>;

export type ReadCurrentMain = (options?: {
  fresh?: boolean;
  /** A host job already admitted before a Workplace update began. */
  finishingWork?: true;
}) => Promise<string>;

export class FreshBaseUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super("Concierge base unavailable", options);
    this.name = "FreshBaseUnavailableError";
  }
}

export interface LiveBaseOptions {
  readonly sessionId: string;
  readonly targetDir: string;
  readonly mountDir: string;
  readonly guestReadable?: true;
  readonly recordHostBase?: (
    event:
      | Parameters<OrchestratorStore["recordSessionBaseEvent"]>[1]
      | { kind: "snapshot"; commit: string; source: SessionSnapshotSource },
  ) => void;
  readonly store: Pick<
    OrchestratorStore,
    | "getProjectInstructions"
    | "hostCheckJob"
    | "isActiveConciergeSession"
    | "pendingGoalSnapshotCommits"
    | "recordSessionBaseEvent"
    | "recordSessionSnapshot"
  >;
  readonly publish?: Partial<PublishConfig>;
  readonly provider?: BaseProvider;
  readonly maxTreeBytes?: number;
  readonly remove?: typeof rm;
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
  readonly canRefresh?: () => boolean;
  readonly onRefresh?: (busy: boolean) => void;
  readonly poll?: (tick: () => void, ms: number) => () => void;
}

const localSource = { source: "local-main" } as const;
const discardPrefix = ".discard-";
const tempPrefix = ".tmp-";

// Count logical bytes of regular files only. Directories and links cost zero.
async function treeBytes(path: string): Promise<number> {
  const info = await lstat(path);
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  let bytes = 0;
  for (const name of await readdir(path))
    bytes += await treeBytes(join(path, name));
  return bytes;
}

function ownedDirectory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isDirectory() && info.uid === process.getuid?.()
    ? info
    : undefined;
}

function ownedSnapshotParent(path: string, privateMode = false): boolean {
  checkDirectory(path, privateMode);
  return !!ownedDirectory(path);
}

export class LiveBase {
  readonly #options: LiveBaseOptions;
  readonly #sessionDirectory: string;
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
      bytes: number;
    }
  >();
  readonly #discarded = new Set<string>();
  readonly #retryAt = new Map<string, number>();
  #commit: string | undefined;
  #latestRetired: string | undefined;
  #layers: ReturnType<AssembleLayers> | undefined;
  #source: SessionSnapshotSource["source"] | undefined;
  #rollback: { current: string; link: string | undefined } | undefined;
  #checkedAt = -Infinity;
  #flight: Promise<string | undefined> | undefined;
  #drain: Promise<void> | undefined;
  #clearPoll: (() => void) | undefined;
  #stopped = false;

  constructor(options: LiveBaseOptions) {
    this.#options = options;
    this.#sessionDirectory = options.guestReadable
      ? dirname(options.mountDir)
      : options.mountDir;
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
    if (this.#options.guestReadable) await chmod(this.#commits, 0o755);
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
    await this.#drain?.catch(() => {});
  }

  refresh(finishingWork = false): Promise<string | undefined> {
    if (this.#flight) return this.#flight;
    if (
      this.#stopped ||
      (!finishingWork && this.#options.canRefresh?.() === false)
    )
      return Promise.resolve(undefined);
    this.#options.onRefresh?.(true);
    return (this.#flight = this.#refresh().finally(() => {
      this.#checkedAt = this.#clock();
      this.#flight = undefined;
      this.#startDrain();
      this.#options.onRefresh?.(false);
    }));
  }

  async current({
    fresh = false,
    finishingWork,
  }: Parameters<ReadCurrentMain>[0] = {}): Promise<string> {
    if (fresh) {
      while (this.#flight) await this.#flight.catch(() => {});
      if (this.#stopped || this.#options.store.hostCheckJob())
        throw new FreshBaseUnavailableError();
      const commit = await this.refresh(finishingWork).catch(
        (cause: unknown) => {
          throw new FreshBaseUnavailableError({ cause });
        },
      );
      if (
        !commit ||
        this.#rollback ||
        this.#stopped ||
        this.#options.store.hostCheckJob()
      )
        throw new FreshBaseUnavailableError();
      return commit;
    }
    if (this.#flight) await this.#flight;
    else if (
      this.#rollback ||
      this.#clock() - this.#checkedAt > LIVE_BASE_ON_DEMAND_MS
    )
      await this.refresh(finishingWork);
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

  async #refresh(): Promise<string | undefined> {
    const now = this.#clock();
    for (const [commit, retryAt] of this.#retryAt) {
      if (retryAt <= now) this.#retryAt.delete(commit);
    }
    try {
      const remote = this.#remote && (await this.#check(this.#remote));
      const local =
        !this.#stopped && this.#source !== "remote"
          ? await this.#check(localSource)
          : undefined;
      return this.#remote ? remote : local;
    } finally {
      if (!this.#stopped && !this.#rollback) {
        await this.#prune().catch(() => {});
        await this.#sweepSnapshots().catch(() => {});
      }
    }
  }

  async #check(source: SessionSnapshotSource): Promise<string | undefined> {
    const { store, sessionId, provider, targetDir, readLocal, recordHostBase } =
      this.#options;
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
              this.#recordBaseEvent({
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
      if (commit === this.#commit && source.source === this.#source)
        return commit;
      code = "snapshot-failed";
      try {
        await this.#materialize(commit, source.source === "remote");
      } catch (error) {
        this.#retryAt.set(commit, this.#clock() + LIVE_BASE_RETRY_MS);
        if (
          error instanceof GitIntegrationError &&
          (error.code === "snapshot-too-large" ||
            error.code === "unsafe-snapshot-git-entry")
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
          if (recordHostBase)
            recordHostBase({ kind: "snapshot", commit, source });
          else store.recordSessionSnapshot(sessionId, commit, source);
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
      if (previous && previous !== commit) {
        this.#trees.get(previous)!.retiredAt = this.#clock();
        this.#latestRetired = previous;
      }
      return commit;
    } catch (error) {
      if (
        this.#stopped ||
        (error instanceof OrchestratorStoreError &&
          error.code === "host-check-blocked")
      )
        return;
      try {
        this.#recordBaseEvent({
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
    const temp = await mkdtemp(join(this.#commits, tempPrefix));
    const snapshot = await this.#options.extract(temp, commit, goalRepository);
    if (snapshot.dir !== temp || snapshot.commit !== commit)
      throw new Error("Concierge snapshot mismatch");
    const bytes = await treeBytes(temp);
    const context = await this.#options.context(snapshot);
    await rename(temp, join(this.#commits, commit));
    this.#trees.set(commit, {
      context,
      assembleLayers,
      retiredAt: this.#clock(),
      bytes,
    });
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
    const {
      store,
      sessionId,
      maxTreeBytes = LIVE_BASE_MAX_TREE_BYTES,
    } = this.#options;
    if (this.#stopped || !this.#ownsCommitDirectory()) return;
    const entries = await readdir(this.#commits);
    if (this.#stopped || !this.#ownsCommitDirectory()) return;
    for (const entry of entries) {
      if (!entry.startsWith(tempPrefix) && !entry.startsWith(discardPrefix))
        continue;
      const path = join(this.#commits, entry);
      if (ownedDirectory(path)) this.#discarded.add(path);
    }

    const pending = new Set(store.pendingGoalSnapshotCommits(sessionId));
    const cutoff = this.#clock() - LIVE_BASE_GRACE_MS;
    const candidates: [commit: string, retiredAt: number, bytes: number][] = [];
    let protectedBytes = 0;
    for (const [commit, { retiredAt, bytes }] of this.#trees) {
      if (
        commit === this.#commit ||
        (commit === this.#latestRetired && retiredAt >= cutoff)
      )
        protectedBytes += bytes;
      else if (
        retiredAt >= cutoff ||
        pending.has(commit) ||
        !this.#discardTree(commit, bytes, "retired")
      )
        candidates.push([commit, retiredAt, bytes]);
    }
    let total = 0;
    for (const { bytes } of this.#trees.values()) total += bytes;
    if (total > maxTreeBytes) {
      candidates.sort(
        ([a, aTime], [b, bTime]) =>
          Number(pending.has(a)) - Number(pending.has(b)) || aTime - bTime,
      );
      for (const [commit, , bytes] of candidates) {
        if (total <= maxTreeBytes) break;
        if (protectedBytes > maxTreeBytes && pending.has(commit)) break;
        if (!this.#discardTree(commit, bytes, "over-cap")) break;
        total -= bytes;
      }
    }
  }

  #startDrain(): void {
    if (this.#stopped || this.#drain || !this.#discarded.size) return;
    this.#drain = this.#removeDiscarded().finally(() => {
      this.#drain = undefined;
      this.#startDrain();
    });
  }

  async #removeDiscarded(): Promise<void> {
    const { remove = rm } = this.#options;
    for (const discarded of this.#discarded) {
      if (this.#stopped) return;
      try {
        const own = dirname(discarded) === this.#commits;
        if (
          own
            ? !this.#ownsCommitDirectory()
            : !ownedSnapshotParent(dirname(this.#sessionDirectory))
        )
          continue;
        const info = ownedDirectory(discarded);
        if (info && (own || (info.mode & 0o777) === 0o700))
          await remove(discarded, { recursive: true, force: true });
      } catch {
        // A later scan retries paths left on disk.
      } finally {
        this.#discarded.delete(discarded);
      }
    }
  }

  #ownsCommitDirectory(): boolean {
    const { mountDir, guestReadable } = this.#options;
    return !!(
      ownedSnapshotParent(dirname(mountDir), guestReadable === true) &&
      ownedDirectory(mountDir) &&
      ownedDirectory(this.#commits)
    );
  }

  #recordBaseEvent(
    event: Parameters<OrchestratorStore["recordSessionBaseEvent"]>[1],
  ) {
    const { store, sessionId, recordHostBase } = this.#options;
    if (recordHostBase) recordHostBase(event);
    else store.recordSessionBaseEvent(sessionId, event);
  }

  #discardTree(commit: string, bytes: number, reason: "retired" | "over-cap") {
    const path = join(this.#commits, commit);
    try {
      if (ownedDirectory(path)) {
        this.#recordBaseEvent({
          kind: "base-tree-removed",
          reason,
          commit,
          bytes,
        });
        // Isolate an audited tree before recursive deletion, which can fail
        // partway through. A later refresh can then materialize this commit.
        const discarded = join(this.#commits, discardPrefix + randomUUID());
        renameSync(path, discarded);
        this.#discarded.add(discarded);
      }
      this.#trees.delete(commit);
      if (commit === this.#latestRetired) this.#latestRetired = undefined;
      return true;
    } catch {
      // Leave the tree available and retry on a subsequent refresh.
      return false;
    }
  }

  async #sweepSnapshots(): Promise<void> {
    const { store, sessionId } = this.#options;
    const parent = dirname(this.#sessionDirectory);
    if (this.#stopped || !ownedSnapshotParent(parent)) return;
    const now = Date.now();
    for (const entry of await readdir(parent)) {
      if (this.#stopped) return;
      const discarded =
        entry.startsWith(discardPrefix) &&
        snapshotDirectoryId.test(entry.slice(discardPrefix.length));
      if (
        !discarded &&
        (!snapshotDirectoryId.test(entry) ||
          entry === sessionId ||
          entry === basename(this.#sessionDirectory))
      )
        continue;
      if (!ownedSnapshotParent(parent)) return;
      try {
        let path = join(parent, entry);
        const info = ownedDirectory(path);
        if (!info || (info.mode & 0o777) !== 0o700) continue;
        if (!discarded) {
          const exported = join(path, "export");
          const previousSession =
            ownedDirectory(join(path, ".commits")) ||
            (ownedDirectory(exported) &&
              ownedDirectory(join(exported, ".commits")));
          const age = previousSession
            ? LIVE_BASE_GRACE_MS
            : LIVE_BASE_ORPHAN_MS;
          if (
            info.mtimeMs >= now - age ||
            store.isActiveConciergeSession(entry)
          )
            continue;
          this.#recordBaseEvent({
            kind: "base-tree-removed",
            reason: "previous-run",
            entry,
          });
          const destination = join(parent, discardPrefix + randomUUID());
          renameSync(path, destination);
          path = destination;
        }
        this.#discarded.add(path);
      } catch {
        // Sweep failures leave other candidates available for this pass.
      }
    }
  }
}
