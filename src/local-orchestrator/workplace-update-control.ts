import type { InboxItem } from "./inbox.ts";
import { shellWord } from "./secret-test-record.ts";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import {
  microsandboxNameReservation,
  microsandboxOwnerAlive,
  ownedMicrosandboxReservations,
} from "../microsandbox-name.ts";
import {
  ConductorRecoveryError,
  type VerifyConductorOwner,
} from "./conductor-execution.ts";
import { PublishError } from "../publish/port.ts";
import { lockPublisher } from "../publish/lock.ts";
import { tryIdleVmJobs, vmJobHeld } from "./vm-job.ts";
import { type OrchestratorStore } from "./store.ts";
import {
  builtInCredentialScanner,
  credentialHoldReason,
  type CredentialScanner,
} from "./credential-scan.ts";
import {
  scanRepairDraftBody,
  scanRepairDraftMetadata,
} from "./repair-store.ts";
import {
  parseUpdate,
  processAlive,
  updateId,
  unfinishedWorkplaceAdmissions,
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

export function conductorOwnerVerifier(
  home: string,
  volumes: Readonly<Record<string, { hasLeaseForPid(pid: number): boolean }>>,
  ownerAlive = microsandboxOwnerAlive,
): VerifyConductorOwner {
  const canonicalHome = realpathSync(home);
  const digest = digestCanonicalHome(canonicalHome);
  return async (pid, launcherStopped, previousDigest) => {
    if (digest !== previousDigest)
      throw new ConductorRecoveryError(
        pid,
        undefined,
        previousDigest == null ? "missing-home" : "different-home",
      );
    let resources: ConductorRecoveryError["resources"];
    try {
      if (!launcherStopped && pid !== process.pid && ownerAlive(pid))
        return false;
      resources = {
        reservations: (
          await ownedMicrosandboxReservations(canonicalHome, pid)
        ).map((vm) => ({
          vm,
          path: microsandboxNameReservation(canonicalHome, vm),
        })),
        volumes: Object.entries(volumes)
          .filter(([, volume]) => volume.hasLeaseForPid(pid))
          .map(([name]) => name),
      };
    } catch {
      throw new ConductorRecoveryError(pid);
    }
    if (resources.reservations.length || resources.volumes.length)
      throw new ConductorRecoveryError(pid, resources);
    return true;
  };
}

export function conductorMsbHomeDigest(home: string) {
  return digestCanonicalHome(realpathSync(home));
}

function digestCanonicalHome(home: string) {
  return createHash("sha256").update(home).digest("hex");
}

export class WorkplaceAdmissionClosed extends Error {
  readonly code = "workplace-drain-active";
  constructor() {
    super("workplace-drain-active");
  }
}

export const workplaceDrainMs = 30 * 60_000;

type DrainEnd =
  | "cancelled"
  | "expired"
  | "client-exited"
  | "failed"
  | "stopped"
  | "restarted";

export type WorkplaceAdmission = {
  id: string;
  deadline: string;
  blockers: string[];
};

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
  resumeDetails?: {
    ref: string;
    holdCode: string;
    heldAt: string;
    originalHold?: { code: string; at?: string };
    repairDraft?: { id: string; title: string } | { withheld: true };
  }[];
  drainSupported?: true;
  admission?: WorkplaceAdmission;
  admissionWarning?: string;
  admissionEnd?: { id: string; reason: DrainEnd };
};

export function workplaceAdmissionNotices(
  target: string,
  status: WorkplaceAdmission | undefined,
  warning: string | undefined,
): InboxItem[] {
  const cancel = `agent-bootstrap workplace update --target ${shellWord(target)} --cancel`;
  if (status)
    return [
      {
        id: `workplace-update:drain:${status.id}`,
        kind: "workplace-update",
        subject: {},
        weight: "action",
        state: "open",
        at: null,
        title: "入れ替えのために新しい仕事を止めています",
        workplaceNext: [
          status.blockers.length
            ? `待っている仕事 ${status.blockers.join("、")}`
            : "端末での検査または停止前の照合を待っています",
          `期限 ${status.deadline}`,
          "取り消すには更新を実行した端末で Ctrl+C を押すか、下のコマンドを実行してください。",
        ].join("。"),
        next: cancel,
      },
    ];
  return warning
    ? [
        {
          id: "workplace-update:drain-audit",
          kind: "workplace-update",
          subject: {},
          weight: "action",
          state: "open",
          at: null,
          title: "Workplace の受付停止の監査を確認してください",
          workplaceNext: warning,
          next: "",
        },
      ]
    : [];
}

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
  changed,
  scan = builtInCredentialScanner,
  clock = Date.now,
  ownerAlive = processAlive,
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
  changed?(open: boolean): void;
  scan?: CredentialScanner;
  clock?(): number;
  ownerAlive?(pid: number): boolean;
}) {
  const instance = randomUUID();
  const environment = workplaceLaunchEnvironment(env);
  const repairDraftChecks = new Map<string, Promise<boolean>>();
  let update: UpdateOperation | undefined;
  let drain:
    | {
        operation: UpdateOperation;
        deadline: number;
        elapsedDeadline: number;
        owner: number;
      }
    | undefined;
  let monitor: ReturnType<typeof setInterval> | undefined;
  let warning: string | undefined;
  let admissionEnd: WorkplaceUpdateStatus["admissionEnd"];
  let remainingOwnership: WorkplaceOwnership | null | undefined;

  function notify(open: boolean) {
    try {
      changed?.(open);
    } catch {
      console.error("workplace-admission-notification-failed");
    }
  }

  function blockers() {
    const waiting = [...store.workplaceUpdateBlockers(), ...busy()];
    if (remainingOwnership === null)
      waiting.push("VM と volume の所有記録を確認できません");
    else if (drain && remainingOwnership) {
      if (remainingOwnership.sandboxes.length)
        waiting.push(
          `Workplace が所有する VM ${remainingOwnership.sandboxes.length} 件`,
        );
      if (remainingOwnership.leases)
        waiting.push("Workplace が保持している volume のリース");
    }
    return waiting;
  }

  function end(operation: UpdateOperation, reason: DrainEnd) {
    const { id } = operation;
    clearInterval(monitor);
    // Reopen even if audit storage has failed. The CLI and Workplace show the
    // failed receipt, and the next launcher can reconcile the original close.
    drain = undefined;
    admissionEnd = { id, reason };
    try {
      recordUpdate(
        directory,
        operation,
        reason === "stopped" ? "admission-ended" : "admission-opened",
        reason,
      );
    } catch {
      warning =
        "受付停止の終了を監査に書けませんでした。稼働中の Workplace の受付は開いています。";
      console.error("workplace-admission-audit-failed");
    }
    if (reason !== "stopped") notify(true);
  }

  function refresh() {
    if (!drain || signal.aborted) return;
    const { operation, deadline, elapsedDeadline, owner } = drain;
    try {
      if (clock() >= deadline || performance.now() >= elapsedDeadline)
        end(operation, "expired");
      else if (!ownerAlive(owner)) end(operation, "client-exited");
    } catch {
      end(operation, "failed");
    }
  }

  function admission(): WorkplaceAdmission | undefined {
    refresh();
    if (!drain) return;
    const waiting = blockers();
    try {
      const held = vmJobHeld(env).slots.filter(({ held }) => held);
      if (held.length)
        waiting.push(
          `使用中の VM 枠 ${held.map(({ slot }) => slot).join(", ")}`,
        );
      if (!waiting.length) {
        try {
          lockPublisher(directory)();
        } catch (error) {
          if (!(error instanceof PublishError) || error.code !== "publish-busy")
            throw error;
          waiting.push("公開処理中");
        }
      }
    } catch {
      waiting.push("VM 枠または公開処理の状態を確認できません");
    }
    return {
      id: drain.operation.id,
      deadline: new Date(drain.deadline).toISOString(),
      blockers: waiting,
    };
  }

  signal.addEventListener(
    "abort",
    () => {
      if (drain) end(drain.operation, update ? "stopped" : "failed");
    },
    { once: true },
  );

  return {
    recover() {
      try {
        for (const operation of unfinishedWorkplaceAdmissions(directory))
          end(operation, "restarted");
      } catch {
        warning =
          "前回の受付停止の監査を照合できませんでした。現在の Workplace の受付は開いています。";
        console.error("workplace-admission-recovery-failed");
      }
    },
    canStart: () => !drain && !signal.aborted,
    fail() {
      if (!drain) return;
      warning =
        "入れ替え待ちの監査を書けませんでした。稼働中の Workplace の受付を開きました。";
      console.error("workplace-drain-audit-failed");
      end(drain.operation, "failed");
    },

    admission,
    warning: () => warning,

    begin(expectedInstance: string, input: unknown, owner: number) {
      refresh();
      if (signal.aborted) return "workplace-stopping";
      const operation = parseUpdate(input);
      if (operation.from !== commit || expectedInstance !== instance)
        return "stale-confirmation";
      if (!ready()) return "workplace-busy";
      if (drain) return "workplace-drain-active";
      if (!ownerAlive(owner)) return "workplace-drain-ended";
      if (!updateRecorded(directory, operation, "started"))
        return "write-failed";
      const deadline = clock() + workplaceDrainMs;
      recordUpdate(directory, operation, "admission-closed", undefined, {
        instance,
        owner,
        deadline: new Date(deadline).toISOString(),
      });
      drain = {
        operation,
        deadline,
        elapsedDeadline: performance.now() + workplaceDrainMs,
        owner,
      };
      monitor = setInterval(refresh, 1000);
      monitor.unref();
      notify(false);
    },

    cancel(
      expectedInstance: string,
      id: string,
      reason: "cancelled" | "failed",
    ) {
      refresh();
      if (expectedInstance !== instance) return "stale-confirmation";
      if (!updateId.test(id)) return "invalid-params";
      if (drain?.operation.id === id) end(drain.operation, reason);
    },

    async status(): Promise<WorkplaceUpdateStatus> {
      remainingOwnership = await ownership().catch(() => null);
      const resume = store.workplaceUpdateResumable();
      const resumeDetails: NonNullable<WorkplaceUpdateStatus["resumeDetails"]> =
        [];
      for (const { repairDraft, ...hold } of resume) {
        if (!repairDraft) {
          resumeDetails.push(hold);
          continue;
        }
        if ("withheld" in repairDraft) {
          resumeDetails.push({ ...hold, repairDraft: { withheld: true } });
          continue;
        }
        const { id, draft } = repairDraft;
        let check = repairDraftChecks.get(id);
        if (!check) {
          // Share an in-flight check with overlapping polls. Retry incomplete
          // checks on the next status request.
          check = (async () => {
            await scanRepairDraftMetadata(scan, repairDraft);
            await scanRepairDraftBody(scan, repairDraft);
            return true;
          })().catch((error: unknown) => {
            if (credentialHoldReason(error) === "scan-incomplete")
              repairDraftChecks.delete(id);
            return false;
          });
          repairDraftChecks.set(id, check);
        }
        resumeDetails.push({
          ...hold,
          repairDraft: (await check)
            ? { id, title: draft.title }
            : { withheld: true },
        });
      }
      const currentAdmission = admission();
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
        resume: resume.map(({ ref }) => ref),
        resumeDetails,
        drainSupported: true,
        ...(currentAdmission && { admission: currentAdmission }),
        ...(warning && { admissionWarning: warning }),
        ...(admissionEnd && { admissionEnd }),
      };
    },

    stop(
      revision: string,
      expectedInstance: string,
      input: unknown,
      requireDrain = false,
    ) {
      refresh();
      if (signal.aborted) return "workplace-stopping";
      const operation = parseUpdate(input);
      if (operation.from !== commit || expectedInstance !== instance)
        return "stale-confirmation";
      if (
        (drain && drain.operation.id !== operation.id) ||
        (requireDrain && !drain)
      )
        return "workplace-drain-ended";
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
