import { CONCIERGE_REFUSAL_LABELS } from "../../local-orchestrator/concierge-refusals.ts";
import type { WorkplaceChannel } from "./channel.ts";
import { action, group, sectionTitle, textElement } from "./dom.ts";
import type {
  ConciergeActionGroup,
  ConciergeActionRecord,
  ConciergeActionsView,
} from "./protocol.ts";

const groupLabels: Record<ConciergeActionGroup, string> = {
  recovery: "後始末",
  planning: "計画",
  answers: "判断待ちへの回答",
};
const actionLabels: Record<ConciergeActionRecord["action"], string> = {
  "task.retry": "やり直し",
  "task.withdraw": "取り下げ",
  "task.supersede": "置き換えの確定",
};
const outcomeLabels: Record<ConciergeActionRecord["outcome"], string> = {
  ok: "済み",
  denied: "断られた",
  error: "失敗",
  pending: "結果の記録なし",
};
const basisLabels: Record<ConciergeActionRecord["basis"], string> = {
  "operator-request": "人に頼まれた（Concierge の申告）",
  "own-judgement": "Concierge の判断（Concierge の申告）",
};

export function conciergeActionsPanel(
  channel: Pick<WorkplaceChannel, "request">,
  formatTimestamp: (value: string) => string,
) {
  const effective = textElement("small", "読み込み中…");
  const status = textElement("p", "", "policy-status");
  status.setAttribute("role", "status");
  const stopButton = action(
    "Concierge の操作を止める",
    "concierge-stop-actions",
    () => void stop(),
    "btn danger",
  );
  const history = group("ul", "stack");
  const title = sectionTitle("Concierge に任せる操作");
  const historyTitle = textElement("h4", "Concierge がしたこと");
  const controls = group(
    "div",
    "setting",
    group(
      "div",
      "label",
      textElement(
        "small",
        "local.json の concierge.actions で人がオンにしたときだけ、Concierge が失敗した Task の後始末（やり直し・取り下げ・置き換えの確定）をします。止めるのはここから、オンにするのは local.json からです（Workplace からはオンにできません）。",
      ),
      effective,
    ),
    stopButton,
  );
  const element = group(
    "section",
    "stack",
    title,
    group("div", "card", controls, status, historyTitle, history),
  );

  let state: ConciergeActionsView["state"] | undefined;
  let busy = false;
  let revision = 0;

  // Stopping is the safe direction, so the button stays usable while the
  // state is unknown, for example after a failed read.
  function updateButton() {
    stopButton.disabled = busy || state?.enabled === false;
  }

  function actionRow(record: ConciergeActionRecord) {
    const {
      at,
      action,
      taskRef,
      title,
      outcome,
      code,
      basis,
      reason,
      refusal,
    } = record;
    const time = textElement("time", formatTimestamp(at));
    time.dateTime = at;
    const task = taskRef === null ? title : `${taskRef} ${title}`;
    const result =
      outcomeLabels[outcome] + (code === null ? "" : `（${code}）`);
    return group(
      "li",
      "",
      group(
        "p",
        "meta",
        time,
        textElement("span", ` · ${actionLabels[action]} · ${task} · ${result}`),
      ),
      ...(refusal
        ? [
            textElement(
              "p",
              `人に回した理由：${CONCIERGE_REFUSAL_LABELS[refusal]}`,
              "meta",
            ),
          ]
        : []),
      textElement("p", basisLabels[basis], "meta"),
      group(
        "div",
        "",
        textElement("small", "理由（Concierge が書いた文）", "meta"),
        textElement("p", reason, "proposal-text model-content"),
      ),
    );
  }

  async function read() {
    const current = ++revision;
    try {
      const value = await channel.request("concierge.actions", {});
      if (current !== revision) return;
      state = value.state;
      const events = value.workflowEvents;
      controls.hidden = events !== undefined;
      title.textContent = events ? "Workflow v2" : "Concierge に任せる操作";
      historyTitle.textContent = events
        ? "Conductor と Planner の記録"
        : "Concierge がしたこと";
      if (events) {
        const kinds: Record<string, string> = {
          "task.stage-changed": "Conductor が段階を更新",
          "task.question-asked": "Executor が質問を保存",
          "task.question-planner-started": "Conductor が Planner に質問",
          "task.question-escalated": "Conductor が Operator に質問を引き継ぎ",
          "task.question-answered": "Executor への回答を記録",
          "goal.planner-authorized": "Conductor が Goal の Planner を起動",
          "goal.v2-completed": "Conductor が Goal を完了",
        };
        history.replaceChildren(
          ...(events.length
            ? events.map(({ kind, at, ref }) =>
                textElement(
                  "li",
                  [formatTimestamp(at), ref, kinds[kind] ?? kind]
                    .filter(Boolean)
                    .join(" · "),
                  "meta",
                ),
              )
            : [textElement("li", "まだありません。")]),
        );
        status.textContent = "";
        updateButton();
        return;
      }
      effective.textContent = state.enabled
        ? `いま：オン（${state.groups.map((name) => groupLabels[name]).join("・")}）`
        : state.source === "workplace"
          ? "いま：オフ（Workplace で止めました。自動の入れ替えでは戻りません。もう一度オンにするには、local.json を保存し直してから、ここから Concierge を再起動するか Workplace を起動し直します）"
          : "いま：オフ";
      history.replaceChildren(
        ...(value.actions.length
          ? value.actions.map(actionRow)
          : [textElement("li", "まだありません。")]),
      );
      status.textContent = "";
      updateButton();
    } catch {
      if (current !== revision) return;
      if (!state) effective.textContent = "";
      status.textContent = "Concierge の操作の記録を読み込めませんでした。";
    }
  }

  async function load() {
    if (!busy) await read();
  }

  async function stop() {
    if (busy || state?.enabled === false) return;
    busy = true;
    revision++;
    status.textContent = "";
    updateButton();
    try {
      await channel.request("concierge.stopActions", {});
      state = undefined;
      effective.textContent = "読み込み中…";
      await read();
    } catch {
      status.textContent = "止められませんでした。もう一度押してください。";
    } finally {
      busy = false;
      updateButton();
    }
  }

  updateButton();
  return { element, load };
}
