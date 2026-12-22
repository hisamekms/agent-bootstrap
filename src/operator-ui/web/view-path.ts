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
      const path: WorkplacePath = `/host-checks/${encodeURIComponent(id)}/${encodeURIComponent(digest)}`;
      if (path.length <= maxPath) return path;
    }
    return "/";
  }
  if (view.history) return "/history";
  if (view.problems) return "/problems";
  if (view.taskId) {
    const key = pathId(refs.taskRef) ?? pathId(view.taskId);
    if (key) return `/tasks/${encodeURIComponent(key)}`;
  } else if (view.goalId) {
    const key = pathId(refs.goalRef) ?? pathId(view.goalId);
    if (key) return `/goals/${encodeURIComponent(key)}`;
  }
  return view.tab === "home" ? "/" : `/${view.tab}`;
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
  const segments = path.slice(1).split("/");
  // Older bookmarked decision URLs use a prefix the home no longer needs.
  if (
    segments[0] === "decisions" &&
    ((segments[1] === "history" && segments.length === 2) ||
      (segments[1] === "host-checks" && segments.length === 4))
  )
    segments.shift();
  const [tab, key, digest] = segments;
  let candidate: unknown;
  if (segments.length === 1) {
    candidate =
      tab === "history"
        ? { tab: "home", history: true }
        : tab === "settings"
          ? { tab: "home", settings: "delegation" }
          : { tab: tab || "home" };
  } else if (key && segments.length === 2) {
    if (tab === "goals" || tab === "tasks") {
      const id = decodeId(key);
      if (id)
        candidate = {
          tab: "goals",
          [tab === "goals" ? "goalId" : "taskId"]: id,
        };
    } else if (tab === "settings") {
      candidate = { tab: "home", settings: key };
    }
  } else if (tab === "host-checks" && key && digest && segments.length === 3) {
    candidate = {
      tab: "home",
      hostCheck: {
        id: decodeId(key),
        digest: decodeId(digest),
        back: { tab: "home" },
      },
    };
  }
  const view = viewFromState({ workplaceView: candidate });
  return view && search
    ? (viewFromNotification(new URLSearchParams(search).get("view")) ?? view)
    : view;
}

export function viewFromNotification(value: unknown): View | undefined {
  switch (notificationView(value)) {
    case "delegation":
      return { tab: "home", settings: "delegation" };
    case "decisions":
      return { tab: "home" };
    case "goals":
      return { tab: "goals" };
    case "problems":
      return { tab: "improvements", problems: true };
  }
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
