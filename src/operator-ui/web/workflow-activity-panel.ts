import type { WorkplaceChannel } from "./channel.ts";
import { group, sectionTitle, textElement } from "./dom.ts";

const labels: Record<string, string> = {
  "task.stage-changed": "Conductor が段階を更新",
  "task.question-asked": "Executor が質問を保存",
  "task.question-planner-started": "Conductor が Planner に質問",
  "task.question-escalated": "Conductor が Operator に質問を引き継ぎ",
  "task.question-answered": "Executor への回答を記録",
  "goal.planner-authorized": "Conductor が Goal の Planner を起動",
  "goal.v2-completed": "Conductor が Goal を完了",
};

export function workflowActivityPanel(
  channel: Pick<WorkplaceChannel, "request">,
  formatTimestamp: (value: string) => string,
) {
  const status = textElement("p", "", "policy-status");
  status.setAttribute("role", "status");
  const history = group("ul", "stack");
  const element = group(
    "section",
    "stack",
    sectionTitle("Workflow v2"),
    group(
      "div",
      "card",
      status,
      textElement("h4", "Conductor と Planner の記録"),
      history,
    ),
  );

  let revision = 0;
  async function load() {
    const current = ++revision;
    try {
      const events = await channel.request("activity.workflow", {});
      if (current !== revision) return;
      history.replaceChildren(
        ...(events.length
          ? events.map(({ kind, at, ref }) =>
              textElement(
                "li",
                [
                  formatTimestamp(at),
                  ref,
                  Object.hasOwn(labels, kind) ? labels[kind] : kind,
                ]
                  .filter(Boolean)
                  .join(" · "),
                "meta",
              ),
            )
          : [textElement("li", "まだありません。")]),
      );
      status.textContent = "";
    } catch {
      if (current === revision)
        status.textContent = "Workflow v2 の活動を読み込めませんでした。";
    }
  }
  return { element, load };
}
