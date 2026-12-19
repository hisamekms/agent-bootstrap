import { createHash, randomUUID } from "node:crypto";
import { ownedMicrosandboxReservations } from "../microsandbox-name.ts";
import { PublishError } from "../publish/port.ts";
import { lockPublisher } from "../publish/lock.ts";
import { tryIdleVmJobs } from "./vm-job.ts";
import { type OrchestratorStore } from "./store.ts";
import {
  parseUpdate,
  recordUpdate,
  updateRecorded,
  type UpdateOperation,
} from "./workplace-update-state.ts";

const launchEnvironmentKeys = [
  "HOME",
  "PATH",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
  "GH_CONFIG_DIR",
  "MSB_HOME",
  "LO_CLAUDE_BINARY",
  "LO_CLAUDE_MODEL",
  "LO_CLAUDE_AUTH",
  "LO_CLAUDE_KEYCHAIN",
] as const;

export function workplaceLaunchEnvironment(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(
    launchEnvironmentKeys.map((key) => [
      key,
      createHash("sha256")
        .update(JSON.stringify(env[key] ?? null))
        .digest("hex"),
    ]),
  );
}

export function workplaceEnvironmentDifferences(
  previous: ReturnType<typeof workplaceLaunchEnvironment>,
  env: NodeJS.ProcessEnv,
) {
  const current = workplaceLaunchEnvironment(env);
  return launchEnvironmentKeys.filter((key) => previous[key] !== current[key]);
}

export type WorkplaceOwnership = {
  sandboxes: readonly string[];
  leases: boolean;
};

export function workplaceOwnershipProbe(
  home: string,
  volumes: readonly { hasLeaseForPid(pid: number): boolean }[],
  pid: number,
) {
  return async (): Promise<WorkplaceOwnership> => ({
    sandboxes: await ownedMicrosandboxReservations(home, pid),
    leases: volumes.map((volume) => volume.hasLeaseForPid(pid)).includes(true),
  });
}

export type WorkplaceUpdateStatus = {
  instance: string;
  pid: number;
  root: string;
  commit: string | null;
  args: string[];
  environment: ReturnType<typeof workplaceLaunchEnvironment>;
  ready: boolean;
  stopping: boolean;
  revision: string;
  blockers: string[];
  resume: string[];
};

export function createWorkplaceUpdateControl({
  root,
  commit,
  args,
  env,
  store,
  directory,
  signal,
  ready,
  busy,
  stop,
  ownership,
}: {
  root: string;
  commit: string | undefined;
  args: string[];
  env: NodeJS.ProcessEnv;
  store: OrchestratorStore;
  directory: string;
  signal: AbortSignal;
  ready(): boolean;
  busy(): string[];
  stop(): void;
  ownership(): Promise<WorkplaceOwnership>;
}) {
  const instance = randomUUID();
  const environment = workplaceLaunchEnvironment(env);
  let update: UpdateOperation | undefined;
  function blockers() {
    return [...store.workplaceUpdateBlockers(), ...busy()];
  }
  return {
    async status(): Promise<WorkplaceUpdateStatus> {
      const ownershipReadable = await ownership().then(
        () => true,
        () => false,
      );
      return {
        instance,
        pid: process.pid,
        root,
        commit: commit ?? null,
        args,
        environment,
        ready: ready(),
        stopping: signal.aborted,
        revision: store.workplaceStopPreview().revision,
        blockers: [
          ...blockers(),
          ...(!ownershipReadable
            ? ["VM と volume の所有記録を確認できません"]
            : []),
        ],
        resume: store.workplaceUpdateResumable(),
      };
    },

    stop(revision: string, expectedInstance: string, input: unknown) {
      if (signal.aborted) return "workplace-stopping";
      const operation = parseUpdate(input);
      if (operation.from !== commit || expectedInstance !== instance)
        return "stale-confirmation";
      if (!ready() || blockers().length) return "workplace-busy";
      if (!updateRecorded(directory, operation, "started"))
        return "write-failed";

      // Both leases are obtained without waiting for jobs to finish. Abort the
      // scheduler in the same turn, before releasing the admission leases.
      const vm = tryIdleVmJobs(env);
      if (!vm) return "workplace-vm-jobs-busy";
      try {
        try {
          let publish: () => void;
          try {
            publish = lockPublisher(directory);
          } catch (error) {
            if (error instanceof PublishError && error.code === "publish-busy")
              return "workplace-publishing";
            throw error;
          }
          try {
            if (blockers().length) return "workplace-busy";
            recordUpdate(directory, operation, "stopping");
            store.recordWorkplaceStop(revision, "workplace-update");
            update = operation;
            stop();
          } finally {
            publish();
          }
        } finally {
          vm();
        }
      } catch (error) {
        if (update?.id === operation.id) return "workplace-stop-unconfirmed";
        throw error;
      }
    },

    async cleanedUp() {
      if (!update) return;
      const remaining = await ownership();
      if (remaining.sandboxes.length) throw new Error("workplace-vms-remain");
      if (remaining.leases) throw new Error("workplace-volume-leases-remain");
      recordUpdate(directory, update, "stopped");
    },
  };
}
