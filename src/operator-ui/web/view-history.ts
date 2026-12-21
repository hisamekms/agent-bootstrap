// Browser history entries for the host panel's screens. Entries carry only
// the screen and record ids, never the connection token, and a restored
// entry is validated before the panel uses it.

import type { WorkplacePath } from "./view-path.ts";

export const screens = ["home", "goals", "improvements", "activity"] as const;
export type Screen = (typeof screens)[number];

export const settingsSectionNames = [
  "delegation",
  "memory",
  "display",
  "connection",
  "notifications",
  "workplace",
] as const;
export type SettingsSection = (typeof settingsSectionNames)[number];

function isSettingsSection(value: unknown): value is SettingsSection {
  return settingsSectionNames.includes(value as SettingsSection);
}

export type BaseView = {
  tab: Screen;
  goalId?: string;
  taskId?: string;
  history?: true;
  problems?: true;
  settings?: SettingsSection;
};
export type HostCheckView = {
  id: string;
  digest: string;
  itemId?: string;
  goalId?: string;
  back: BaseView;
};
export type View = BaseView & { hostCheck?: HostCheckView };

type ParentScreen = Extract<Screen, "home" | "goals" | "improvements">;
export type ViewHistoryContext = {
  workplaceParent?: ParentScreen;
  workplaceParentDetached?: true;
  workplaceSourceBack?: true;
  workplaceSettingsBack?: true;
};
export type ViewHistoryState = { workplaceView: View } & ViewHistoryContext;
export type ViewHistory = {
  push(state: ViewHistoryState, path: WorkplacePath): void;
  replace(state: ViewHistoryState, path: WorkplacePath): void;
  back?(): void;
};

const maxId = 256;

export function viewId(value: unknown) {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxId &&
    /^[\x21-\x7e]+$/.test(value)
    ? value
    : undefined;
}

function optionalId(record: Record<string, unknown>, key: string) {
  if (!(key in record) || record[key] === undefined) return { ok: true };
  const value = viewId(record[key]);
  return value ? { ok: true, value } : { ok: false };
}

function record(value: unknown) {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function baseView(value: unknown): BaseView | undefined {
  const entry = record(value);
  if (!entry) return;
  const legacyProblems = entry.tab === "problems";
  const tab = legacyProblems
    ? "improvements"
    : entry.tab === "now" || entry.tab === "decisions"
      ? "home"
      : (entry.tab as Screen);
  if (!screens.includes(tab)) return;
  const goalId = optionalId(entry, "goalId");
  const taskId = optionalId(entry, "taskId");
  if (!goalId.ok || !taskId.ok) return;
  if (entry.history !== undefined && entry.history !== true) return;
  if (entry.problems !== undefined && entry.problems !== true) return;
  const settings = entry.settings;
  if (settings !== undefined && !isSettingsSection(settings)) return;
  if (tab !== "goals" && (goalId.value || taskId.value)) return;
  if (tab !== "home" && entry.history) return;
  if (tab !== "improvements" && entry.problems) return;
  return normalize({
    tab,
    ...(goalId.value && { goalId: goalId.value }),
    ...(taskId.value && { taskId: taskId.value }),
    ...(entry.history === true && { history: true as const }),
    ...((legacyProblems || entry.problems === true) && {
      problems: true as const,
    }),
    ...(settings && { settings }),
  });
}

function hostCheckView(value: unknown): HostCheckView | undefined {
  const entry = record(value);
  if (!entry) return;
  const proposal = viewId(entry.id);
  const digest = viewId(entry.digest);
  const itemId = optionalId(entry, "itemId");
  const goalId = optionalId(entry, "goalId");
  const back = baseView(entry.back);
  if (!proposal || !digest || !itemId.ok || !goalId.ok || !back) return;
  return {
    id: proposal,
    digest,
    ...(itemId.value && { itemId: itemId.value }),
    ...(goalId.value && { goalId: goalId.value }),
    back,
  };
}

/** Copies only the fields a screen is made of, in a fixed order. */
export function normalize(view: View): View {
  const host = view.hostCheck;
  return {
    tab: view.tab,
    ...(view.goalId !== undefined && { goalId: view.goalId }),
    ...(view.taskId !== undefined && { taskId: view.taskId }),
    ...(view.history && { history: true as const }),
    ...(view.problems && { problems: true as const }),
    ...(isSettingsSection(view.settings) && { settings: view.settings }),
    ...(host && {
      hostCheck: {
        id: host.id,
        digest: host.digest,
        ...(host.itemId !== undefined && { itemId: host.itemId }),
        ...(host.goalId !== undefined && { goalId: host.goalId }),
        back: normalize(host.back) as BaseView,
      },
    }),
  };
}

export function viewKey(view: View) {
  return JSON.stringify(normalize(view));
}

function acceptsParent(view: View, parent: ParentScreen) {
  if (view.settings || view.hostCheck || view.taskId) return false;
  if (parent === "goals") return view.tab === "goals" && Boolean(view.goalId);
  if (parent === "improvements") return Boolean(view.problems);
  return view.tab !== "home" || Boolean(view.history);
}

export function parentScreen(from: View, to: View): ParentScreen | undefined {
  // A parent must be the preceding history entry so Back can traverse to it.
  if (from.settings || from.hostCheck || from.goalId || from.taskId) return;
  if (from.history || from.problems || from.tab === "activity") return;
  if (acceptsParent(to, from.tab)) return from.tab;
}

export function historyContext(state: unknown, view: View): ViewHistoryContext {
  const entry = record(state);
  const parent = entry?.workplaceParent;
  const { settings, ...base } = view;
  const source = base.hostCheck?.back ?? base;
  const { taskId, ...primary } = source;
  const hasParent =
    (!taskId || primary.goalId) &&
    (parent === "home" || parent === "goals" || parent === "improvements") &&
    acceptsParent(primary, parent);
  return {
    ...(hasParent && {
      workplaceParent: parent,
      ...(entry?.workplaceParentDetached === true && {
        workplaceParentDetached: true,
      }),
    }),
    ...((base.hostCheck || (base.taskId && base.goalId)) &&
      entry?.workplaceSourceBack === true && { workplaceSourceBack: true }),
    ...(settings &&
      entry?.workplaceSettingsBack === true && {
        workplaceSettingsBack: true,
      }),
  };
}

export function viewState(
  view: View,
  context?: ViewHistoryContext,
): ViewHistoryState {
  return {
    workplaceView: normalize(view),
    ...historyContext(context, view),
  };
}

/** Reads a history entry's screen; anything unexpected yields undefined. */
export function viewFromState(state: unknown): View | undefined {
  const entry = record(state);
  const value = record(entry?.workplaceView);
  if (!value) return;
  const base = baseView({ ...value, hostCheck: undefined });
  if (!base) return;
  if (value.hostCheck === undefined) return base;
  if (base.tab !== "home" || base.goalId || base.taskId || base.history) return;
  const hostCheck = hostCheckView(value.hostCheck);
  return hostCheck && { ...base, hostCheck };
}

/** Records the screen at its path, dropping the previous query and fragment. */
export function browserViewHistory(history: History): ViewHistory {
  return {
    push(state, path) {
      history.pushState(state, "", path);
    },
    replace(state, path) {
      history.replaceState(state, "", path);
    },
    back() {
      history.back();
    },
  };
}
