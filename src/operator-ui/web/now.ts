import { MISSING_GOAL_DEPENDENCY } from "../../local-orchestrator/display-text.ts";
import { action, group, sectionTitle, textElement } from "./dom.ts";
import { workStateMark } from "./icons.ts";
import { formatDuration, type Methods } from "./protocol.ts";
import {
  compareWorkStates,
  workStateLabel,
  type WorkState,
} from "./work-state.ts";

type Now = Methods["workplace.now"]["result"];
type NowGoal = Now["goals"]["entries"][number];
export type NowTask = NowGoal["tasks"][number];
type Pace = Now["pace"];
type Recent = NonNullable<Now["sinceLastVisit"]>;
type HistoryEntry = Recent["goalsAdded"]["entries"][number];

const visitKey = "workplace.now.last-visit";
const visitMinimumMs = 10_000;

function savedVisit() {
  try {
    const timestamp = Date.parse(localStorage.getItem(visitKey) ?? "");
    if (Number.isFinite(timestamp) && timestamp <= Date.now())
      return new Date(timestamp).toISOString();
  } catch {
    // ブラウザが保存を許可しなくても画面は開ける。
  }
}

export function createNowVisit() {
  let visible = false;
  let since: string | undefined;
  let startedAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function save() {
    const now = Date.now();
    if (startedAt === undefined || now - startedAt < visitMinimumMs) return;
    try {
      const latest = new Date(now).toISOString();
      if (latest > (savedVisit() ?? "")) localStorage.setItem(visitKey, latest);
    } catch {
      // 保存できなければ次も初回と同じ表示にする。
    }
  }

  return {
    get since() {
      return since;
    },
    setVisible(next: boolean) {
      if (next === visible) return;
      visible = next;
      if (next) since = savedVisit();
      else {
        clearTimeout(timer);
        save();
        startedAt = undefined;
      }
    },
    displayed() {
      if (!visible || startedAt !== undefined) return;
      startedAt = Date.now();
      timer = setTimeout(save, visitMinimumMs);
    },
  };
}

export function workplaceHeading(title: string) {
  const characters = Array.from(title);
  const heading = textElement(
    "bdi",
    characters.length > 20 ? characters.slice(0, 19).join("") + "…" : title,
    "workplace-row-title",
  );
  heading.title = title;
  return heading;
}

export const nowTaskStates = {
  done: "done",
  cancelled: "cancelled",
  running: "ai",
  stalled: "failed",
  failed: "failed",
  human: "yours",
  pending: "waiting",
} satisfies Record<NowTask["state"], WorkState>;

export function nowTaskNote(task: NowTask) {
  if (task.state === "stalled")
    return `${formatDuration(task.inactiveMs)} 動きなし`;
  return "note" in task ? task.note : undefined;
}

const stages: Readonly<Record<string, string>> = {
  plan: "計画中",
  implement: "実行中",
  running: "実行中",
  check: "検査中",
  "ai-review": "レビュー中",
  review: "レビュー中",
  "human-review": "レビュー待ち",
  "merge-queue": "マージ待ち",
  "awaiting-integration": "マージ待ち",
  integration: "マージ待ち",
};

function star() {
  const mark = textElement("span", "✦", "now-star");
  mark.setAttribute("aria-hidden", "true");
  return mark;
}

function ref(label: string) {
  return textElement("span", label, "ref");
}

function goalWorkState(goal: NowGoal): WorkState {
  if (goal.state === "dependency-missing") return "yours";
  if (goal.state === "dependency-wait") return "waiting";
  if (goal.state === "planning") return "ai";
  return (
    goal.tasks
      .map(({ state }) => nowTaskStates[state])
      .filter((state) => state !== "cancelled")
      .sort(compareWorkStates)[0] ?? "waiting"
  );
}

export function homeGoalRow(
  goal: NowGoal,
  open: () => void,
  progress?: { done: number; total: number },
) {
  const { done, total } = progress ?? {
    done: goal.tasks.filter(({ state }) => state === "done").length,
    total: goal.tasks.length,
  };
  const state = goalWorkState(goal);
  const current =
    goal.runningTasks[0] ??
    goal.tasks.find((task) => nowTaskStates[task.state] === state);
  const stage =
    goal.state === "planning"
      ? "計画中"
      : goal.state === "dependency-missing"
        ? MISSING_GOAL_DEPENDENCY
        : goal.state === "dependency-wait"
          ? `${goal.waitingFor.map(({ ref }) => ref).join("、")} 待ち`
          : current?.state === "running"
            ? (nowTaskNote(current) ?? stages[current.stage] ?? "実行中")
            : current?.state === "stalled"
              ? "動きなし"
              : current && (nowTaskNote(current) ?? workStateLabel(state));
  const fill = textElement("span", "", "home-goal-fill");
  fill.style.inlineSize = `${total ? (done / total) * 100 : 0}%`;
  const bar = group("span", "home-goal-bar", fill);
  bar.setAttribute("aria-hidden", "true");
  const count = textElement("span", `${done} / ${total}`, "meta");
  count.setAttribute("aria-label", `Task ${done} 件完了、全 ${total} 件`);
  const button = action("", `home-goal:${goal.id}`, open, "now-goal home-goal");
  const title = textElement("bdi", goal.title, "home-goal-name");
  title.title = goal.title;
  const mark = workStateMark(state);
  mark.setAttribute("aria-hidden", "true");
  const status = group(
    "span",
    "home-goal-status meta",
    mark,
    textElement("span", workStateLabel(state)),
  );
  const stageLabel = textElement(
    "span",
    stage ?? "順番待ち",
    "home-goal-stage meta",
  );
  stageLabel.title = stageLabel.textContent;
  button.append(
    ref(goal.ref),
    status,
    title,
    group("span", "home-goal-count", count, bar),
    stageLabel,
  );
  return group("li", "", button);
}

function goalRow(goal: NowGoal, open: () => void) {
  const { tasks, runningTasks, state } = goal;
  const goalState = goalWorkState(goal);
  const cells = group(
    "span",
    "now-task-cells",
    ...tasks.map((task) => {
      const cell = textElement("span", "", `now-task-cell ${task.state}`);
      const label = `${task.ref} · ${workStateLabel(nowTaskStates[task.state])}`;
      cell.setAttribute("role", "img");
      cell.setAttribute("aria-label", label);
      const note = nowTaskNote(task);
      cell.title = note ? `${label} · ${note}` : label;
      if (task.state === "running") cell.append(star());
      return cell;
    }),
  );
  const progress = group("span", "now-goal-progress");
  if (tasks.length) progress.append(cells);
  if (state === "planning") {
    progress.append(
      textElement(
        "span",
        `計画中 ${formatDuration(goal.planningElapsedMs)}`,
        "meta",
      ),
    );
  } else if (state === "dependency-missing") {
    progress.append(textElement("span", MISSING_GOAL_DEPENDENCY, "meta"));
  } else if (state === "dependency-wait") {
    for (const dependency of goal.waitingFor)
      progress.append(
        group(
          "span",
          "now-running-task meta",
          ref(dependency.ref),
          textElement("span", "順番待ち"),
        ),
      );
  } else {
    for (const task of runningTasks)
      progress.append(
        group(
          "span",
          "now-running-task meta",
          ref(task.ref),
          star(),
          textElement(
            "span",
            nowTaskNote(task) ??
              `${stages[task.stage] ?? "実行中"} ${formatDuration(task.stageElapsedMs)}`,
          ),
        ),
      );
    for (const task of tasks) {
      if (task.state === "running" || task.state === "done") continue;
      const note = nowTaskNote(task);
      if (note)
        progress.append(
          group(
            "span",
            "now-running-task meta",
            ref(task.ref),
            textElement("span", note),
          ),
        );
    }
  }
  const button = action("", `now-goal:${goal.id}`, open, "now-goal");
  button.append(
    group(
      "span",
      "now-goal-title",
      workStateMark(goalState),
      ref(goal.ref),
      workplaceHeading(goal.title),
    ),
    progress,
  );
  return group("li", "", button);
}

const historyLabels = {
  goalsCompleted: "✓ Goal 完了",
  merges: "⇡ マージ",
  recoveries: "↻ 回復",
  resumes: "▶ 再開",
  goalsAdded: "＋ Goal",
} as const;

type HistoryKind = keyof typeof historyLabels;
const historyKinds = Object.keys(historyLabels) as HistoryKind[];

const localClock = new Intl.DateTimeFormat("ja-JP", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function recentChanges(recent: Recent, open: (entry: HistoryEntry) => void) {
  const kinds = historyKinds.filter((kind) => recent[kind].count > 0);
  const summary = group(
    "summary",
    "now-history-summary",
    ...kinds.map((kind) =>
      textElement("span", `${historyLabels[kind]} ${recent[kind].count}`),
    ),
  );
  summary.dataset.focusKey = "now-history-summary";
  const entries = kinds
    .flatMap((kind) => recent[kind].entries.map((entry) => ({ kind, entry })))
    .sort((a, b) => b.entry.at.localeCompare(a.entry.at));
  const rows = entries.map(({ kind, entry }) => {
    const item = action(
      "",
      `now-history:${kind}:${entry.id}:${entry.at}`,
      () => open(entry),
      "now-history-row",
    );
    const [mark, ...words] = historyLabels[kind].split(" ");
    const time = textElement(
      "time",
      localClock.format(Date.parse(entry.at)),
      "meta",
    );
    time.dateTime = entry.at;
    const kindLabel = group(
      "span",
      "meta",
      document.createTextNode(mark ?? ""),
      textElement("span", ` ${words.join(" ")}`, "now-history-kind"),
    );
    kindLabel.setAttribute("role", "img");
    kindLabel.setAttribute("aria-label", words.join(" "));
    item.append(kindLabel, ref(entry.ref), workplaceHeading(entry.title), time);
    return group("li", "", item);
  });
  const details = group(
    "details",
    "work-fold now-history",
    summary,
    group("ul", "stack", ...rows),
    ...(recent.truncated
      ? [textElement("p", "一部の履歴を省略しています。", "meta")]
      : []),
  );
  return { details, summary };
}

function percentage(rate: number | null) {
  return rate === null ? "—" : `${Math.round(rate * 100)}%`;
}

function sparkline(daily: Pace["daily"]) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 100 28");
  svg.setAttribute("class", "now-sparkline");
  svg.setAttribute("role", "img");
  svg.setAttribute(
    "aria-label",
    daily
      .map(
        ({ day, rate }) =>
          `${day} ${rate === null ? "完了なし" : percentage(rate)}`,
      )
      .join("、"),
  );
  const path = document.createElementNS(ns, "path");
  let points = "";
  let previous = false;
  for (const [index, { rate }] of daily.entries()) {
    if (rate === null) {
      previous = false;
      continue;
    }
    const x = 4 + (index * 92) / (daily.length - 1);
    const y = 24 - rate * 20;
    points += `${previous ? "L" : "M"}${x} ${y}`;
    previous = true;
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", String(x));
    dot.setAttribute("cy", String(y));
    dot.setAttribute("r", "2");
    svg.append(dot);
  }
  path.setAttribute("d", points);
  svg.prepend(path);
  return svg;
}

export function paceSection(pace: Pace) {
  const { completed, straightThrough } = pace.daily.reduce(
    (total, day) => ({
      completed: total.completed + day.completed,
      straightThrough: total.straightThrough + day.straightThrough,
    }),
    { completed: 0, straightThrough: 0 },
  );
  const rate = completed ? straightThrough / completed : null;
  const { medianDurationMs: duration, medianHumanWaitMs: wait } = pace;
  const hasRates = rate !== null || pace.previousWeek.rate !== null;
  if (!hasRates && duration === null) return [];
  const cards: HTMLElement[] = [];
  if (hasRates)
    cards.push(
      group(
        "div",
        "now-pace-card",
        textElement("span", `素通り率 ${percentage(rate)}`, "now-metric"),
        sparkline(pace.daily),
        textElement(
          "span",
          `前週 ${percentage(pace.previousWeek.rate)}`,
          "meta",
        ),
      ),
    );
  if (duration !== null) {
    const bar = group("span", "now-duration-bar");
    bar.setAttribute("aria-hidden", "true");
    if (wait !== null && wait > 0 && duration > 0) {
      const band = textElement("span", "", "now-human-wait");
      band.style.inlineSize = percentage(Math.min(1, wait / duration));
      bar.append(band);
    }
    cards.push(
      group(
        "div",
        "now-pace-card",
        textElement(
          "span",
          `所要の中央値 ${formatDuration(duration)}`,
          "now-metric",
        ),
        bar,
        ...(wait === null
          ? []
          : [
              textElement(
                "span",
                `人待ち ${wait === 0 ? "0 分" : formatDuration(wait)}`,
                "meta",
              ),
            ]),
      ),
    );
  }
  return [
    group(
      "section",
      "stack",
      sectionTitle("ペース"),
      ...(cards.length ? [group("div", "now-pace", ...cards)] : []),
      ...(pace.truncated
        ? [textElement("p", "一部の Task で集計しています。", "meta")]
        : []),
    ),
  ];
}

export function activityContents(
  now: Now,
  aiActive: boolean,
  openGoal: (id: string) => void,
  openHistory: (entry: HistoryEntry) => void,
) {
  const { goals, sinceLastVisit: recent, repairCount } = now;
  const history =
    recent && historyKinds.some((kind) => recent[kind].count)
      ? recentChanges(recent, openHistory)
      : undefined;
  const chips = group("div", "now-chips");
  if (history && recent) {
    const hours = Math.max(
      0,
      Math.floor((Date.parse(now.at) - Date.parse(recent.since)) / 3_600_000),
    );
    const button = action(
      `前回から ${hours}h`,
      "now-last-visit",
      () => {
        history.details.open = !history.details.open;
        if (history.details.open) history.summary.focus();
      },
      "chip now-chip-button",
    );
    history.details.id = "now-recent-changes";
    button.setAttribute("aria-controls", history.details.id);
    button.setAttribute("aria-expanded", "false");
    history.details.addEventListener("toggle", () =>
      button.setAttribute("aria-expanded", String(history.details.open)),
    );
    chips.append(button);
  }
  if (repairCount)
    chips.append(
      textElement("span", `ab の修理 ${repairCount}`, "chip neutral"),
    );
  if (
    aiActive ||
    repairCount ||
    goals.entries.some(
      (goal) => goal.state === "planning" || goal.runningTasks.length,
    )
  )
    chips.append(group("span", "chip ai", star(), textElement("span", "AI")));

  const result: HTMLElement[] = [];
  if (chips.childElementCount) result.push(chips);
  if (history) result.push(history.details);
  if (goals.entries.length)
    result.push(
      group(
        "section",
        "stack",
        sectionTitle("動いている"),
        group(
          "ul",
          "stack",
          ...goals.entries.map((goal) =>
            goalRow(goal, () => openGoal(goal.id)),
          ),
        ),
        ...(goals.truncated
          ? [textElement("p", "一部の Goal・Task を省略しています。", "meta")]
          : []),
      ),
    );
  return result;
}
