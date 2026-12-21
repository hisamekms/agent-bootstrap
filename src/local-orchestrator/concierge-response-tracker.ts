export const responseGraceMs = 1_500;

export type ResponseNotice = "response-started" | "response-finished";

export type ResponseState =
  "inactive" | "starting" | "waiting" | "responding" | "cleared" | "finished";

export type ResponseInput =
  | { type: "title"; title: string }
  | { type: "progress"; state: number }
  | { type: "reset" | "ready" | "grace-elapsed" };

type Signal =
  | "waitingTitle"
  | "busyTitle"
  | "progressActive"
  | "progressCleared"
  | "reset"
  | "ready"
  | "grace-elapsed";

type Transition = readonly [ResponseState, ResponseNotice?];

const inactive = ["inactive"] as const;
const starting = ["starting"] as const;
const waiting = ["waiting"] as const;
const responding = ["responding"] as const;
const cleared = ["cleared"] as const;
const finished = ["finished"] as const;
const startResponse = ["responding", "response-started"] as const;
const finishAtWaiting = ["waiting", "response-finished"] as const;
const finishAfterGrace = ["finished", "response-finished"] as const;

// Require a waiting title after readiness. After a grace-based finish,
// Claude can still write busy titles. New progress can begin another response.
const transitions: Record<ResponseState, Record<Signal, Transition>> = {
  inactive: {
    reset: inactive,
    ready: starting,
    waitingTitle: inactive,
    busyTitle: inactive,
    progressActive: inactive,
    progressCleared: inactive,
    "grace-elapsed": inactive,
  },
  starting: {
    reset: inactive,
    ready: starting,
    waitingTitle: waiting,
    busyTitle: starting,
    progressActive: starting,
    progressCleared: starting,
    "grace-elapsed": starting,
  },
  waiting: {
    reset: inactive,
    ready: waiting,
    waitingTitle: waiting,
    busyTitle: startResponse,
    progressActive: startResponse,
    progressCleared: waiting,
    "grace-elapsed": waiting,
  },
  responding: {
    reset: inactive,
    ready: responding,
    waitingTitle: finishAtWaiting,
    busyTitle: responding,
    progressActive: responding,
    progressCleared: cleared,
    "grace-elapsed": responding,
  },
  cleared: {
    reset: inactive,
    ready: cleared,
    waitingTitle: finishAtWaiting,
    busyTitle: cleared,
    progressActive: responding,
    progressCleared: cleared,
    "grace-elapsed": finishAfterGrace,
  },
  finished: {
    reset: inactive,
    ready: finished,
    waitingTitle: waiting,
    busyTitle: finished,
    progressActive: startResponse,
    progressCleared: finished,
    "grace-elapsed": finished,
  },
};

export function advanceResponse(
  state: ResponseState,
  input: ResponseInput,
): Transition {
  const signal =
    input.type === "title"
      ? input.title.startsWith("✳")
        ? "waitingTitle"
        : "busyTitle"
      : input.type === "progress"
        ? input.state === 0
          ? "progressCleared"
          : "progressActive"
        : input.type;
  return transitions[state][signal];
}
