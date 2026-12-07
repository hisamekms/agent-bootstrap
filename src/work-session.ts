import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  builtInCredentialScanner,
  credentialHoldReason,
  type CredentialScanner,
} from "./local-orchestrator/credential-scan.ts";
import {
  isSafeCredentialVariable,
  WORK_SESSION_HEADER_BYTES,
  WORK_SESSION_MAX_BYTES,
  type ExecResult,
  type SandboxCommand,
  type SandboxSpec,
} from "./sandbox-runtime.ts";
import {
  claudeWorkSessionProject,
  createWorkSessionState,
  invalidWorkSession as invalid,
  validWorkSessionId,
  workSessionReasons,
  workSessionTranscript,
  type OrdinaryReason,
  type ScreenBlocked,
  type WorkSessionHarness,
  type WorkSessionLaunch,
  type WorkSessionResult,
} from "./work-session-state.ts";

export { workSessionReasons, workSessionResume } from "./work-session-state.ts";
export type {
  WorkSessionHarness,
  WorkSessionLaunch,
  WorkSessionReason,
  WorkSessionResult,
  WorkSessionState,
} from "./work-session-state.ts";

const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const transcriptPaths = {
  "-workspace": new RegExp(`^projects/-workspace/(${uuid})\\.jsonl$`),
  "-review": new RegExp(`^projects/-review/(${uuid})\\.jsonl$`),
  codex: new RegExp(
    `^sessions/\\d{4}/\\d{2}/\\d{2}/rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${uuid})\\.jsonl$`,
  ),
};

export interface WorkSessionAdapter {
  captureSessionState(
    workSessionId: string,
    result: ExecResult,
  ): Promise<WorkSessionResult>;
  /** Audit the reason. Missing, too-large and invalid state can start fresh.
   * On screen-blocked, stop the workflow and defer to the operator. */
  restoreArgs(
    expectedId: string,
    result: WorkSessionResult,
  ):
    | { readonly launch: WorkSessionLaunch; readonly reason?: OrdinaryReason }
    | ScreenBlocked;
}

const missing = { reason: "session-state-missing" } as const;
const tooLarge = { reason: "session-state-too-large" } as const;
const screenBlocked = "session-state-screen-blocked";

export function executorWorkSessionId(taskId: string) {
  return "executor-" + createHash("sha256").update(taskId).digest("hex");
}
export function plannerWorkSessionId(goalId: string) {
  return "planner-" + createHash("sha256").update(goalId).digest("hex");
}
const maxFrameBytes = WORK_SESSION_HEADER_BYTES + WORK_SESSION_MAX_BYTES;
const digestBytes = 65;
const maxOwnerBytes = 97;
const modeMismatch = { reason: "session-state-mode-mismatch" } as const;
const maxModeBytes = "secret-file ".length + 64 + 1;
function modeLine(secretVariable?: string) {
  if (secretVariable === undefined) return "plain\n";
  if (!isSafeCredentialVariable(secretVariable))
    throw new Error("Invalid WorkSession delivery variable");
  return `secret-file ${secretVariable}\n`;
}
const feedbackPrefix = "feedback ";
const feedbackKeyPattern = /^[a-f0-9]{64}$/;

/** Select before building argv, using the final sandbox spec and command
 * attributes. The caller audits a refusal and builds an ordinary command. */
export function selectWorkSession(
  launch: WorkSessionLaunch | undefined,
  spec: Pick<
    SandboxSpec,
    | "interactive"
    | "debugMounts"
    | "mounts"
    | "claudeSecretSocket"
    | "researcher"
    | "verification"
  >,
  command: Pick<SandboxCommand, "input" | "secretFileProbe">,
) {
  if (
    !launch ||
    spec.interactive !== undefined ||
    spec.debugMounts !== undefined ||
    spec.mounts?.length ||
    spec.claudeSecretSocket !== undefined ||
    spec.researcher ||
    spec.verification ||
    command.input !== undefined ||
    command.secretFileProbe
  )
    return missing;
  return { launch } as const;
}

function validJsonLines(bytes: Uint8Array) {
  // Validate the record format only. The host never interprets the contents
  // of a transcript or uses any record to construct arguments.
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!text.length) return false;
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf("\n", start);
    const value: unknown = JSON.parse(
      text.slice(start, end === -1 ? undefined : end),
    );
    if (!value || typeof value !== "object" || Array.isArray(value))
      return false;
    if (end === -1) break;
    start = end + 1;
  }
  return true;
}

async function decodeFrame(
  workSessionId: string,
  harness: WorkSessionHarness,
  frame: Uint8Array,
  scan: CredentialScanner,
  secretVariable?: string,
): Promise<WorkSessionResult> {
  if (frame.byteLength > maxFrameBytes) return tooLarge;
  const end = frame.subarray(0, WORK_SESSION_HEADER_BYTES).indexOf(10);
  if (end < 0) return invalid;
  const header = Buffer.from(frame.subarray(0, end)).toString("latin1");
  const body = frame.subarray(end + 1);
  const reason = workSessionReasons.find((reason) => reason === header);
  if (reason) {
    if (body.length) return invalid;
    // Only the host can determine screening failures or owner mismatches.
    return reason === screenBlocked ||
      reason === "session-state-owner-mismatch" ||
      reason === modeMismatch.reason
      ? { reason: "session-state-invalid", detail: "forged-reason" }
      : { reason };
  }
  const sessionId =
    transcriptPaths[
      harness === "claude" ? claudeWorkSessionProject(workSessionId) : harness
    ].exec(header)?.[1];
  if (!sessionId) return invalid;
  if (body.byteLength > WORK_SESSION_MAX_BYTES) return tooLarge;
  const bytes = new Uint8Array(body);
  try {
    await builtInCredentialScanner(header, bytes);
    if (scan !== builtInCredentialScanner)
      await scan(header, new Uint8Array(bytes));
  } catch (error) {
    return {
      reason: screenBlocked,
      detail:
        credentialHoldReason(error) === "credential-leak"
          ? "credential-hit"
          : "scanner-error",
    };
  }
  try {
    if (!validJsonLines(bytes)) return invalid;
  } catch {
    return invalid;
  }
  const state = createWorkSessionState({
    workSessionId,
    harness,
    sessionId,
    path: header,
    bytes,
    ...(secretVariable !== undefined && { secretVariable }),
  });
  return { state };
}

function capturedFrame(result: ExecResult) {
  return result.status === "exited" && result.exitCode === 0
    ? result.workSession
    : undefined;
}

export function workSessionAdapter(
  harness: WorkSessionHarness,
  scan: CredentialScanner = builtInCredentialScanner,
  secretVariable?: string,
): WorkSessionAdapter {
  return {
    async captureSessionState(workSessionId, result) {
      if (!validWorkSessionId(workSessionId)) return invalid;
      const frame = capturedFrame(result);
      return frame !== undefined
        ? decodeFrame(workSessionId, harness, frame, scan, secretVariable)
        : missing;
    },
    restoreArgs(expectedId, result) {
      if ("reason" in result && result.reason === screenBlocked) return result;
      const launch = { workSessionId: expectedId };
      if ("reason" in result) return { launch, reason: result.reason };
      const transcript = workSessionTranscript(result.state);
      if (transcript && transcript.workSessionId !== expectedId)
        return { launch, reason: "session-state-owner-mismatch" };
      if (transcript && transcript.secretVariable !== secretVariable)
        return { launch, ...modeMismatch };
      return transcript?.harness === harness
        ? { launch: { ...launch, resume: result.state } }
        : { launch, ...invalid };
    },
  };
}

function sha256(data: Uint8Array) {
  return createHash("sha256").update(data).digest("hex");
}

function noEntry(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

async function privateChild(parent: string, name: string, create: boolean) {
  const path = join(parent, name);
  if (create) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    (info.mode & 0o7777) !== 0o700 ||
    info.uid !== process.getuid?.()
  )
    throw new Error("Invalid WorkSession directory");
  return path;
}

/** One bounded file per WorkSession. The caller serializes runs for each id
 * and audits returned reasons. Only a validated transcript or host screening
 * block replaces the snapshot. An unusable capture preserves the last good one. */
export class WorkSessionStore {
  readonly #projectStateDir: string;
  readonly #scan: CredentialScanner;

  constructor(
    projectStateDir: string,
    scan: CredentialScanner = builtInCredentialScanner,
  ) {
    this.#projectStateDir = projectStateDir;
    this.#scan = scan;
  }

  async #directory(id: string, create: boolean) {
    if (!validWorkSessionId(id)) throw new Error("Invalid WorkSession id");
    const info = await lstat(this.#projectStateDir);
    if (!info.isDirectory()) throw new Error("Invalid project state directory");
    const root = await realpath(this.#projectStateDir);
    return privateChild(
      await privateChild(root, "work-sessions", create),
      id,
      create,
    );
  }

  async discard(id: string): Promise<void> {
    try {
      const directory = await this.#directory(id, false);
      await rm(join(directory, "snapshot"), { force: true });
      const handle = await open(directory, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (!noEntry(error)) throw error;
    }
  }

  async capture(
    id: string,
    harness: WorkSessionHarness,
    run: ExecResult,
    beforeSave?: (result: WorkSessionResult) => void,
    feedbackKey?: string,
    secretVariable?: string,
  ): Promise<WorkSessionResult> {
    const result = await workSessionAdapter(
      harness,
      this.#scan,
      secretVariable,
    ).captureSessionState(id, run);
    beforeSave?.(result);
    const blocked = "reason" in result && result.reason === screenBlocked;
    if ("reason" in result && !blocked) return result;
    let snapshot: string | undefined;
    let temporary: string | undefined;
    try {
      const directory = await this.#directory(id, true);
      snapshot = join(directory, "snapshot");
      const previous = await lstat(snapshot).catch((error: unknown) => {
        if (!noEntry(error)) throw error;
      });
      if (previous && (!previous.isFile() || previous.nlink !== 1))
        throw new Error("Invalid WorkSession snapshot");
      const metadata = Buffer.from(id + "\n" + modeLine(secretVariable));
      let frame: Buffer;
      if ("state" in result) {
        const transcript = workSessionTranscript(result.state)!;
        frame = Buffer.concat([
          metadata,
          ...(feedbackKey && feedbackKeyPattern.test(feedbackKey)
            ? [Buffer.from(feedbackPrefix + feedbackKey + "\n")]
            : []),
          Buffer.from(transcript.path + "\n"),
          transcript.bytes,
        ]);
      } else {
        frame = Buffer.concat([
          metadata,
          Buffer.from(`${result.reason} ${result.detail}\n`),
        ]);
      }
      const path = join(directory, `snapshot-${randomUUID()}.tmp`);
      const file = await open(path, "wx", 0o600);
      temporary = path;
      try {
        await file.writeFile(
          Buffer.concat([Buffer.from(sha256(frame) + "\n"), frame]),
        );
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(path, snapshot);
      return result;
    } catch {
      if (blocked) {
        if (!snapshot)
          throw new Error("Cannot invalidate a screened WorkSession", {
            cause: result,
          });
        try {
          await rm(snapshot, { force: true });
        } catch {
          throw new Error("Cannot invalidate a screened WorkSession", {
            cause: result,
          });
        }
      }
      return "reason" in result ? result : invalid;
    } finally {
      if (temporary) await rm(temporary, { force: true }).catch(() => {});
    }
  }

  async load(
    id: string,
    harness: WorkSessionHarness,
    secretVariable?: string,
  ): Promise<WorkSessionResult & { feedbackKey?: string }> {
    try {
      const path = join(await this.#directory(id, false), "snapshot");
      const info = await lstat(path);
      if (!info.isFile() || info.nlink !== 1) return invalid;
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const opened = await file.stat();
        if (
          !opened.isFile() ||
          opened.nlink !== 1 ||
          (opened.mode & 0o7777) !== 0o600
        )
          return invalid;
        if (
          opened.size >
          maxFrameBytes +
            digestBytes +
            maxOwnerBytes +
            maxModeBytes +
            feedbackPrefix.length +
            65
        )
          return tooLarge;
        // Bound the read even if a local process changes the size after stat.
        const data = Buffer.alloc(opened.size + 1);
        let size = 0;
        while (size < data.length) {
          const { bytesRead } = await file.read(
            data,
            size,
            data.length - size,
            null,
          );
          if (!bytesRead) break;
          size += bytesRead;
        }
        if (size !== opened.size || size <= digestBytes) return invalid;
        const frame = data.subarray(digestBytes, size);
        if (
          data.subarray(0, digestBytes).toString("latin1") !==
          sha256(frame) + "\n"
        )
          return invalid;
        const owner = Buffer.from(id + "\n");
        if (!frame.subarray(0, owner.length).equals(owner))
          return { reason: "session-state-owner-mismatch" };
        const mode = modeLine(secretVariable);
        const stored = frame.subarray(owner.length);
        const endOfMode = stored.subarray(0, maxModeBytes).indexOf(10);
        const storedMode = stored.subarray(0, endOfMode + 1).toString("latin1");
        const hasMode =
          storedMode === "plain\n" ||
          (storedMode.startsWith("secret-file ") &&
            isSafeCredentialVariable(
              storedMode.slice("secret-file ".length, -1),
            ));
        const payload = hasMode ? stored.subarray(endOfMode + 1) : stored;
        // A host-recorded screening block survives a mode change or upgrade.
        for (const detail of ["credential-hit", "scanner-error"] as const) {
          if (payload.equals(Buffer.from(`${screenBlocked} ${detail}\n`)))
            return { reason: screenBlocked, detail };
        }
        // Older transcripts had no trusted delivery metadata.
        if (storedMode !== mode) return modeMismatch;
        if (
          payload.subarray(0, feedbackPrefix.length).toString() !==
          feedbackPrefix
        )
          return decodeFrame(id, harness, payload, this.#scan, secretVariable);
        const end = feedbackPrefix.length + 64;
        const feedbackKey = payload
          .subarray(feedbackPrefix.length, end)
          .toString();
        if (!feedbackKeyPattern.test(feedbackKey) || payload[end] !== 10)
          return invalid;
        const result = await decodeFrame(
          id,
          harness,
          payload.subarray(end + 1),
          this.#scan,
          secretVariable,
        );
        return "state" in result ? { ...result, feedbackKey } : result;
      } finally {
        await file.close();
      }
    } catch (error) {
      return noEntry(error) ? missing : invalid;
    }
  }
}
