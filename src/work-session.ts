import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  builtInCredentialScanner,
  type CredentialScanner,
} from "./local-orchestrator/credential-scan.ts";
import {
  WORK_SESSION_HEADER_BYTES,
  WORK_SESSION_MAX_BYTES,
  type ExecResult,
} from "./sandbox-runtime.ts";

export type WorkSessionHarness = "claude" | "codex";
export const workSessionReasons = [
  "session-state-missing",
  "session-state-too-large",
  "session-state-invalid",
  "session-state-screen-blocked",
] as const;
export type WorkSessionReason = (typeof workSessionReasons)[number];

const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const transcriptPaths = {
  claude: new RegExp(`^projects/-workspace/(${uuid})\\.jsonl$`),
  codex: new RegExp(
    `^sessions/\\d{4}/\\d{2}/\\d{2}/rollout-\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-(${uuid})\\.jsonl$`,
  ),
};
const stateBrand = Symbol("WorkSessionState");

/** A single regular transcript, with no harness settings, auth or indexes. */
export type WorkSessionState = {
  readonly [stateBrand]: true;
};

type Transcript = {
  readonly harness: WorkSessionHarness;
  readonly sessionId: string;
  readonly path: string;
  readonly bytes: Uint8Array;
};
const transcripts = new WeakMap<WorkSessionState, Transcript>();

export type WorkSessionResult =
  { readonly state: WorkSessionState } | { readonly reason: WorkSessionReason };

export type WorkSessionLaunch =
  { readonly resume?: never } | { readonly resume: WorkSessionState };

export interface WorkSessionAdapter {
  captureSessionState(result: ExecResult): Promise<WorkSessionResult>;
  restoreArgs(result: WorkSessionResult): WorkSessionLaunch;
}

export function workSessionResume(
  harness: WorkSessionHarness,
  launch: WorkSessionLaunch,
) {
  const transcript = launch.resume && transcripts.get(launch.resume);
  return transcript?.harness === harness
    ? { ...transcript, bytes: new Uint8Array(transcript.bytes) }
    : undefined;
}

const invalid = { reason: "session-state-invalid" } as const;
const missing = { reason: "session-state-missing" } as const;
const tooLarge = { reason: "session-state-too-large" } as const;
const screenBlocked = { reason: "session-state-screen-blocked" } as const;
const maxFrameBytes = WORK_SESSION_HEADER_BYTES + WORK_SESSION_MAX_BYTES;
const digestBytes = 65;

function resultReason(header: string): WorkSessionReason | undefined {
  return workSessionReasons.find((reason) => reason === header);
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
  harness: WorkSessionHarness,
  frame: Uint8Array,
  scan: CredentialScanner,
): Promise<WorkSessionResult> {
  if (frame.byteLength > maxFrameBytes) return tooLarge;
  const end = frame.subarray(0, WORK_SESSION_HEADER_BYTES).indexOf(10);
  if (end < 0) return invalid;
  const header = Buffer.from(frame.subarray(0, end)).toString("latin1");
  const body = frame.subarray(end + 1);
  const reason = resultReason(header);
  if (reason) return body.length ? invalid : { reason };
  const sessionId = transcriptPaths[harness].exec(header)?.[1];
  if (!sessionId) return invalid;
  if (body.byteLength > WORK_SESSION_MAX_BYTES) return tooLarge;
  const bytes = new Uint8Array(body);
  try {
    if (!validJsonLines(bytes)) return invalid;
  } catch {
    return invalid;
  }
  try {
    await builtInCredentialScanner(header, bytes);
    if (scan !== builtInCredentialScanner)
      await scan(header, new Uint8Array(bytes));
  } catch {
    return screenBlocked;
  }
  const state = Object.freeze({ [stateBrand]: true } as const);
  transcripts.set(state, { harness, sessionId, path: header, bytes });
  return { state };
}

export function workSessionAdapter(
  harness: WorkSessionHarness,
  scan: CredentialScanner = builtInCredentialScanner,
): WorkSessionAdapter {
  return {
    async captureSessionState(result) {
      return result.status === "exited" &&
        result.exitCode === 0 &&
        result.workSession
        ? decodeFrame(harness, result.workSession, scan)
        : missing;
    },
    restoreArgs(result) {
      return "state" in result &&
        transcripts.get(result.state)?.harness === harness
        ? { resume: result.state }
        : {};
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
  if (!info.isDirectory() || (info.mode & 0o7777) !== 0o700)
    throw new Error("Invalid WorkSession directory");
  return path;
}

/** One bounded file per WorkSession. The caller serializes runs for each
 * WorkSession and records returned reasons in the host's workflow audit. */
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
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id) || id.endsWith("\n"))
      throw new Error("Invalid WorkSession id");
    const info = await lstat(this.#projectStateDir);
    if (!info.isDirectory()) throw new Error("Invalid project state directory");
    const root = await realpath(this.#projectStateDir);
    return privateChild(
      await privateChild(root, "work-sessions", create),
      id,
      create,
    );
  }

  async capture(
    id: string,
    harness: WorkSessionHarness,
    run: ExecResult,
  ): Promise<WorkSessionResult> {
    const result = await workSessionAdapter(
      harness,
      this.#scan,
    ).captureSessionState(run);
    let temporary: string | undefined;
    try {
      const directory = await this.#directory(id, true);
      const snapshot = join(directory, "snapshot");
      const previous = await lstat(snapshot).catch((error: unknown) => {
        if (!noEntry(error)) throw error;
      });
      if (previous && (!previous.isFile() || previous.nlink !== 1))
        return invalid;
      let frame: Buffer;
      if ("state" in result) {
        const transcript = transcripts.get(result.state)!;
        frame = Buffer.concat([
          Buffer.from(transcript.path + "\n"),
          transcript.bytes,
        ]);
      } else {
        frame = Buffer.from(result.reason + "\n");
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
      // A rejected capture replaces the previous snapshot with a reason.
      await rename(path, snapshot);
      return result;
    } catch {
      return "reason" in result ? result : invalid;
    } finally {
      if (temporary) await rm(temporary, { force: true }).catch(() => {});
    }
  }

  async load(
    id: string,
    harness: WorkSessionHarness,
  ): Promise<WorkSessionResult> {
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
        if (opened.size > maxFrameBytes + digestBytes) return tooLarge;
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
        return decodeFrame(harness, frame, this.#scan);
      } finally {
        await file.close();
      }
    } catch (error) {
      return noEntry(error) ? missing : invalid;
    }
  }
}
