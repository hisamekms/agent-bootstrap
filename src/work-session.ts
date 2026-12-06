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
  WORK_SESSION_HEADER_BYTES,
  WORK_SESSION_MAX_BYTES,
  type ExecResult,
  type SandboxCommand,
  type SandboxSpec,
} from "./sandbox-runtime.ts";
import {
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
  claude: new RegExp(`^projects/-workspace/(${uuid})\\.jsonl$`),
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
const maxFrameBytes = WORK_SESSION_HEADER_BYTES + WORK_SESSION_MAX_BYTES;
const digestBytes = 65;
const maxOwnerBytes = 97;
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
    | "researchMcpConfig"
  >,
  command: Pick<
    SandboxCommand,
    "input" | "claudeSecretVariable" | "secretFileProbe"
  >,
) {
  if (
    !launch ||
    spec.interactive !== undefined ||
    spec.debugMounts !== undefined ||
    spec.mounts?.length ||
    spec.claudeSecretSocket !== undefined ||
    spec.researcher ||
    spec.verification ||
    spec.researchMcpConfig !== undefined ||
    command.input !== undefined ||
    command.claudeSecretVariable !== undefined ||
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
    return reason === screenBlocked || reason === "session-state-owner-mismatch"
      ? { reason: "session-state-invalid", detail: "forged-reason" }
      : { reason };
  }
  const sessionId = transcriptPaths[harness].exec(header)?.[1];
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
): WorkSessionAdapter {
  return {
    async captureSessionState(workSessionId, result) {
      if (!validWorkSessionId(workSessionId)) return invalid;
      const frame = capturedFrame(result);
      return frame !== undefined
        ? decodeFrame(workSessionId, harness, frame, scan)
        : missing;
    },
    restoreArgs(expectedId, result) {
      if ("reason" in result && result.reason === screenBlocked) return result;
      const launch = { workSessionId: expectedId };
      if ("reason" in result) return { launch, reason: result.reason };
      const transcript = workSessionTranscript(result.state);
      if (transcript && transcript.workSessionId !== expectedId)
        return { launch, reason: "session-state-owner-mismatch" };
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
 * and audits returned reasons. Only a frame from a successful run replaces
 * the snapshot, including an explicit guest reason. Without a frame we keep
 * the existing snapshot. Missing, too-large and invalid state allow a fresh
 * session. Screen-blocked always stops the workflow for an operator decision. */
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
  ): Promise<WorkSessionResult> {
    const result = await workSessionAdapter(
      harness,
      this.#scan,
    ).captureSessionState(id, run);
    beforeSave?.(result);
    if (capturedFrame(run) === undefined || !validWorkSessionId(id))
      return result;
    const blocked = "reason" in result && result.reason === screenBlocked;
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
      const owner = Buffer.from(id + "\n");
      let frame: Buffer;
      if ("state" in result) {
        const transcript = workSessionTranscript(result.state)!;
        frame = Buffer.concat([
          owner,
          ...(feedbackKey && feedbackKeyPattern.test(feedbackKey)
            ? [Buffer.from(feedbackPrefix + feedbackKey + "\n")]
            : []),
          Buffer.from(transcript.path + "\n"),
          transcript.bytes,
        ]);
      } else {
        frame = Buffer.concat([
          owner,
          Buffer.from(
            blocked
              ? `${result.reason} ${result.detail}\n`
              : result.reason + "\n",
          ),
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
        const payload = frame.subarray(owner.length);
        for (const detail of ["credential-hit", "scanner-error"] as const) {
          if (payload.equals(Buffer.from(`${screenBlocked} ${detail}\n`)))
            return { reason: screenBlocked, detail };
        }
        if (
          payload.subarray(0, feedbackPrefix.length).toString() !==
          feedbackPrefix
        )
          return decodeFrame(id, harness, payload, this.#scan);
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
