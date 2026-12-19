import { createHash, randomUUID } from "node:crypto";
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

export function workplaceLaunchEnvironment(env: NodeJS.ProcessEnv) {
  // Compare only host launcher overrides. Private grants are re-read by doctor.
  return createHash("sha256")
    .update(
      JSON.stringify([
        env.MSB_HOME,
        env.LO_CLAUDE_BINARY,
        env.LO_CLAUDE_MODEL,
        env.LO_CLAUDE_AUTH,
        env.LO_CLAUDE_KEYCHAIN,
        env.PATH,
      ]),
    )
    .digest("hex");
}

export type WorkplaceUpdateStatus = {
  instance: string;
  pid: number;
  root: string;
  commit: string | null;
  args: string[];
  environment: string;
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
  verifyCleanup,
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
  verifyCleanup(): Promise<void>;
}) {
  const instance = randomUUID();
  const environment = workplaceLaunchEnvironment(env);
  let update: UpdateOperation | undefined;
  function blockers() {
    return [...store.workplaceUpdateBlockers(), ...busy()];
  }
  return {
    status(): WorkplaceUpdateStatus {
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
        blockers: blockers(),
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
      await verifyCleanup();
      recordUpdate(directory, update, "stopped");
    },
  };
}
