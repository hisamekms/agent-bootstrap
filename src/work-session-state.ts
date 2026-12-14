export type WorkSessionHarness = "claude" | "codex";
export const workSessionReasons = [
  "session-state-missing",
  "session-state-too-large",
  "session-state-capture-timeout",
  "session-state-mode-mismatch",
  "session-state-invalid",
  "session-state-owner-mismatch",
  "session-state-screen-blocked",
] as const;
export type WorkSessionReason = (typeof workSessionReasons)[number];

const stateBrand = Symbol("WorkSessionState");

/** A single regular transcript, with no harness settings, auth or indexes. */
export type WorkSessionState = {
  readonly [stateBrand]: true;
};

type Transcript = {
  readonly workSessionId: string;
  readonly harness: WorkSessionHarness;
  readonly sessionId: string;
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly secretVariable?: string;
};
const transcripts = new WeakMap<WorkSessionState, Transcript>();

export type OrdinaryReason = Exclude<
  WorkSessionReason,
  "session-state-screen-blocked"
>;
export type ScreenBlocked = {
  readonly reason: "session-state-screen-blocked";
  readonly detail: "credential-hit" | "scanner-error";
};
/** A guest frame claimed a reason only the host may assign. Start fresh and
 * audit the forged claim. */
export type ForgedReason = {
  readonly reason: "session-state-invalid";
  readonly detail: "forged-reason";
};
export type WorkSessionResult =
  | { readonly state: WorkSessionState }
  | { readonly reason: OrdinaryReason }
  | ForgedReason
  | ScreenBlocked;

export interface WorkSessionLaunch {
  /** Host-assigned id derived from the actor and its Task or Goal owner. */
  readonly workSessionId: string;
  readonly resume?: WorkSessionState;
}

export const invalidWorkSession = { reason: "session-state-invalid" } as const;

export function claudeWorkSessionProject(id: string) {
  return id.startsWith("planner-") || id.startsWith("reviewer-")
    ? "-review"
    : "-workspace";
}

export function validWorkSessionId(id: string) {
  return (
    typeof id === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id) &&
    !id.endsWith("\n")
  );
}

/** Register a transcript after the host has validated and screened it. */
export function createWorkSessionState(
  transcript: Transcript,
): WorkSessionState {
  const state = Object.freeze({ [stateBrand]: true } as const);
  transcripts.set(state, transcript);
  return state;
}

/** Read the registered transcript for host-side storage and adapter checks. */
export function workSessionTranscript(state: WorkSessionState) {
  return transcripts.get(state);
}

export function workSessionResume(
  harness: WorkSessionHarness,
  expectedId: string,
  launch: WorkSessionLaunch,
  secretVariable?: string,
) {
  if (!validWorkSessionId(expectedId) || launch.workSessionId !== expectedId)
    return invalidWorkSession;
  if (!launch.resume) return { transcript: undefined };
  const transcript = transcripts.get(launch.resume);
  if (transcript && transcript.secretVariable !== secretVariable)
    return { reason: "session-state-mode-mismatch" } as const;
  return transcript?.harness === harness &&
    transcript.workSessionId === expectedId
    ? { transcript: { ...transcript, bytes: new Uint8Array(transcript.bytes) } }
    : invalidWorkSession;
}
