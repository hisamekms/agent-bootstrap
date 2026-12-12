import { notificationView } from "./notification-text.ts";
import { viewFromState, viewId, type View } from "./view-history.ts";

export type WorkplacePath = `/${string}`;
const maxPath = 1024;

function pathId(value: unknown) {
  const id = viewId(value);
  return id && id !== "." && id !== ".." && !/[/\\]/.test(id) ? id : undefined;
}

function decodeId(segment: string) {
  try {
    return pathId(decodeURIComponent(segment));
  } catch {
    return undefined;
  }
}

/** Serializes the visible screen. History state keeps the in-app return context. */
export function viewPath(
  view: View,
  refs: { goalRef?: string | undefined; taskRef?: string | undefined } = {},
): WorkplacePath {
  if (view.settings) return `/settings/${view.settings}`;
  if (view.hostCheck) {
    const id = pathId(view.hostCheck.id);
    const digest = pathId(view.hostCheck.digest);
    if (id && digest) {
      const path: WorkplacePath = `/decisions/host-checks/${encodeURIComponent(id)}/${encodeURIComponent(digest)}`;
      if (path.length <= maxPath) return path;
    }
    return "/decisions";
  }
  if (view.history) return "/decisions/history";
  if (view.problems) return "/problems";
  if (view.taskId) {
    const key = pathId(refs.taskRef) ?? pathId(view.taskId);
    if (key) return `/tasks/${encodeURIComponent(key)}`;
  } else if (view.goalId) {
    const key = pathId(refs.goalRef) ?? pathId(view.goalId);
    if (key) return `/goals/${encodeURIComponent(key)}`;
  }
  return `/${view.tab}`;
}

export function viewFromPath(
  pathname: string,
  search?: string,
): View | undefined {
  if (
    pathname.length > maxPath ||
    !pathname.startsWith("/") ||
    /[^\x21-\x7e]|[\\?#]/.test(pathname)
  )
    return;
  const path =
    pathname.length > 2 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  const [tab, key, proposal, digest, ...extra] = path.slice(1).split("/");
  let candidate: unknown;
  if (key === undefined) {
    candidate = { tab: tab === "" ? "now" : tab };
  } else if (key && proposal === undefined) {
    if (tab === "goals" || tab === "tasks") {
      const id = decodeId(key);
      if (id)
        candidate = {
          tab: "goals",
          [tab === "goals" ? "goalId" : "taskId"]: id,
        };
    } else if (tab === "decisions" && key === "history") {
      candidate = { tab, history: true };
    } else if (tab === "settings") {
      candidate = { tab: "goals", settings: key };
    }
  } else if (
    tab === "decisions" &&
    key === "host-checks" &&
    proposal &&
    digest &&
    extra.length === 0
  ) {
    candidate = {
      tab,
      hostCheck: {
        id: decodeId(proposal),
        digest: decodeId(digest),
        back: { tab },
      },
    };
  }
  const view = viewFromState({ workplaceView: candidate });
  return view && search
    ? (viewFromNotification(new URLSearchParams(search).get("view")) ?? view)
    : view;
}

export function viewFromNotification(value: unknown): View | undefined {
  return viewFromState({ workplaceView: { tab: notificationView(value) } });
}

export function restoreView(state: unknown, path?: string): View | undefined {
  return (
    viewFromState(state) ??
    (path === undefined ? undefined : viewFromPath(path))
  );
}

export function isWorkplaceAppPath(pathname: string): boolean {
  return viewFromPath(pathname) !== undefined;
}

/** Read the asset path before URL parsing can resolve dot segments. */
export function workplaceRequestPath(url: string): string {
  return /^https?:\/\/[^/?#]+(\/[^?#]*)/.exec(url)?.[1] ?? "";
}
