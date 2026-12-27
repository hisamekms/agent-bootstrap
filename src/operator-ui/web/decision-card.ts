import { escapeTerminalControls } from "../../local-orchestrator/display-text.ts";
import type {
  AdoptedDecisionRule,
  DecisionCandidate,
  HumanDecision,
} from "../../local-orchestrator/decision-history.ts";
import { action, group, textElement } from "./dom.ts";
import type { GoalDetail, PanelInboxItem, TaskDetail } from "./protocol.ts";
import type { WorkplaceChannel } from "./channel.ts";
import type { DecisionAskBackProgress } from "../../local-orchestrator/decision-ask-back.ts";

const askBackFailures = {
  "config-invalid": "VM の予算設定に誤りがあるため、聞き返しを開始できません。",
  "timed-out": "聞き返しが時間切れになりました。",
  failed: "説明を取得できませんでした。",
  "session-unavailable": "元の会話を再開できませんでした。",
  "invalid-answer": "説明の形式が条件に合わず、表示できません。",
  "credential-leak": "資格情報のような文字列を含むため、説明を表示できません。",
  "scan-incomplete": "資格情報の検査を完了できず、説明を表示できません。",
};

export function decisionAskBack(
  item: PanelInboxItem,
  channel: Pick<WorkplaceChannel, "request">,
  refresh: () => void,
  surface: string,
) {
  if (!("askBack" in item) || !item.askBack || item.state === "resolved")
    return;
  const kind = item.askBack.actor === "Planner" ? "goal" : "task";
  const id = kind === "goal" ? item.subject.goalId : item.subject.taskId;
  if (!id) return;
  let current = item.askBack;
  let sentRound: number | undefined;
  let error = "";
  const field = textElement("input", "", "decision-other");
  field.type = "text";
  field.maxLength = 512;
  field.placeholder = "補足（任意）";
  field.setAttribute("aria-label", "AI に伝える補足（任意）");
  field.dataset.focusKey = `ask-back-note:${item.id}`;
  const status = textElement("p", "", "meta decision-event");
  status.setAttribute("role", "status");
  const badge = textElement("span", "", "chip neutral");
  const explanation = textElement("p", "", "model-content proposal-text");
  const response = group(
    "div",
    "stack decision-ask-back-answer",
    textElement("p", `✦ ${current.actor} の答え`),
    explanation,
  );
  const trigger = action(
    "分からない",
    `unsure:${item.id}`,
    () => {
      if (trigger.disabled) return;
      form.hidden = !form.hidden;
      trigger.setAttribute("aria-expanded", String(!form.hidden));
      if (!form.hidden) field.focus();
    },
    "decision-option decision-unsure",
  );
  const send = action("聞き返す", `ask-back-send:${item.id}`, () => {
    if (send.disabled) return;
    const note = field.value.trim();
    if (new TextEncoder().encode(note).length > 512) {
      error = "補足を短くしてください（512 バイトまで）。";
      render();
      return;
    }
    const expected = current.round + 1;
    sentRound = expected;
    error = "";
    render();
    void channel
      .request("decision.askBack", {
        kind,
        id,
        questionId: current.questionId,
        ...(note && { note }),
      })
      .then(
        () => {
          field.value = "";
          form.hidden = true;
          trigger.setAttribute("aria-expanded", "false");
          refresh();
        },
        (failure: unknown) => {
          sentRound = undefined;
          const code = failure instanceof Error ? failure.message : "";
          error =
            code === "credential-leak"
              ? "資格情報のような文字列を含むため、補足を送れません。"
              : code === "ask-back-limit"
                ? "聞き返せる回数の上限に達しました。"
                : code === "invalid-transition"
                  ? "この質問はすでに判断待ちではありません。"
                  : code === "ask-back-pending"
                    ? "この質問は聞き返し中です。"
                    : "聞き返しを送れませんでした。";
          render();
          refresh();
        },
      );
  });
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      send.click();
    }
  });
  const form = group("div", "stack", field, send);
  form.id = `ask-back:${surface}:${item.id}`;
  form.hidden = true;
  trigger.setAttribute("aria-controls", form.id);
  trigger.setAttribute("aria-expanded", "false");
  const content = group(
    "div",
    "stack decision-ask-back",
    form,
    status,
    response,
  );
  function render() {
    const waiting = sentRound !== undefined || current.state === "asking";
    const limit = current.remaining === 0;
    trigger.disabled = send.disabled = field.disabled = waiting || limit;
    const answer =
      current.state === "finished" && "answer" in current ? current.answer : "";
    badge.textContent = waiting ? "聞き返し中" : answer ? "聞き返しの答え" : "";
    badge.hidden = !badge.textContent;
    response.hidden = !answer;
    explanation.textContent = answer
      .split("\n")
      .map(escapeTerminalControls)
      .join("\n");
    const failed =
      current.state === "finished" && "failure" in current
        ? askBackFailures[current.failure]
        : "";
    status.textContent = waiting
      ? `${current.actor} に聞き返しています（質問中）`
      : [error || failed, limit ? "聞き返せる回数の上限に達しました。" : ""]
          .filter(Boolean)
          .join(" ");
  }
  render();
  return {
    badge,
    trigger,
    content,
    update(next: DecisionAskBackProgress) {
      if (
        next.round >= current.round &&
        next.questionId === current.questionId
      ) {
        if (next.round >= (sentRound ?? Infinity)) sentRound = undefined;
        if (next.state === "asking" || next.round !== current.round) error = "";
        current = next;
        render();
      }
    },
  };
}

export function ignoreDecisionKey(event: KeyboardEvent) {
  return (
    event.defaultPrevented ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    (event.target instanceof HTMLElement &&
      (event.target.isContentEditable ||
        event.target.closest("input, textarea, select")))
  );
}

export function humanDecisionLabel(answer: HumanDecision) {
  if (answer.kind === "choice") return answer.label;
  if (answer.kind === "other") return "その他";
  return answer.kind;
}

export function humanDecisionDetail(answer: HumanDecision) {
  return answer.kind === "N"
    ? `N · ${answer.destination}`
    : humanDecisionLabel(answer);
}

const adoptionDate = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium" });

export function decisionRuleAdoption({ adoptedAt }: AdoptedDecisionRule) {
  return `ルールにした（${adoptionDate.format(new Date(adoptedAt))}）`;
}

function ruleCard(
  candidate: DecisionCandidate,
  description: string,
  feedback: HTMLElement,
  ...buttons: HTMLButtonElement[]
) {
  const name = {
    "scope-add": "範囲の追加",
    "spec-choice": "仕様の選択",
    "executor-pick": "Executor の質問",
  }[candidate.type];
  return group(
    "li",
    "card stack rule-candidate",
    group(
      "div",
      "rule-candidate-row",
      textElement("p", `${name} → ${description}`),
      group("div", "actions", ...buttons),
    ),
    feedback,
  );
}

export function decisionCandidateCard(
  candidate: DecisionCandidate,
  review: (id: string, decision: "adopt" | "reject") => Promise<void>,
) {
  const feedback = textElement("p", "", "status-error decision-event");
  feedback.setAttribute("role", "status");
  async function submit(decision: "adopt" | "reject") {
    if (adopt.disabled) return;
    adopt.disabled = reject.disabled = true;
    feedback.textContent = "";
    try {
      await review(candidate.id, decision);
    } catch {
      feedback.textContent = "ルール候補の判断を保存できませんでした。";
      adopt.disabled = reject.disabled = false;
    }
  }
  const adopt = action(
    "採る",
    `candidate-adopt:${candidate.id}`,
    () => void submit("adopt"),
  );
  const reject = action(
    "捨てる",
    `candidate-reject:${candidate.id}`,
    () => void submit("reject"),
  );
  return ruleCard(
    candidate,
    `${humanDecisionDetail(candidate.answer)} ×${candidate.count}`,
    feedback,
    adopt,
    reject,
  );
}

export function adoptedDecisionRuleCard(
  rule: AdoptedDecisionRule,
  remove: (id: string) => Promise<void>,
) {
  const feedback = textElement("p", "", "status-error decision-event");
  feedback.setAttribute("role", "status");
  const button = action("外す", `rule-remove:${rule.id}`, () => {
    if (button.disabled) return;
    button.disabled = true;
    feedback.textContent = "";
    void remove(rule.id).catch(() => {
      feedback.textContent = "ルールを外せませんでした。";
      button.disabled = false;
    });
  });
  return ruleCard(
    rule,
    `${humanDecisionDetail(rule.answer)} · ${decisionRuleAdoption(rule)}`,
    feedback,
    button,
  );
}

export function decisionEvidence(root: HTMLElement) {
  const body = group("div", "decision-evidence-body stack");
  const title = textElement("h3", "", "title");
  title.id = "decision-evidence-title";
  const closeButton = action("×", "close-decision-evidence", () => close());
  closeButton.setAttribute("aria-label", "根拠を閉じる");
  const panel = group(
    "aside",
    "decision-evidence",
    group("div", "rowline decision-evidence-header", title, closeButton),
    body,
  );
  panel.id = "decision-evidence";
  panel.hidden = true;
  panel.setAttribute("aria-labelledby", title.id);
  root.append(panel);
  let source: HTMLButtonElement | undefined;

  function close(focus = true) {
    if (!source) return;
    const trigger = source;
    source = undefined;
    trigger.setAttribute("aria-expanded", "false");
    panel.hidden = true;
    body.replaceChildren();
    if (focus && trigger.isConnected) trigger.focus({ preventScroll: true });
  }

  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !source || ignoreDecisionKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  });

  return {
    close,
    isOpenFor(card: HTMLElement) {
      return source !== undefined && card.contains(source);
    },
    reconcile(inbox: HTMLElement) {
      if (source && !inbox.contains(source)) close(false);
    },
    toggle(
      trigger: HTMLButtonElement,
      heading: Node[],
      content: HTMLElement,
      answers: HTMLElement,
    ) {
      const wasOpen = source === trigger;
      close(false);
      if (wasOpen) return;
      source = trigger;
      trigger.setAttribute("aria-expanded", "true");
      title.replaceChildren(...heading);
      body.replaceChildren(content);
      panel.hidden = false;
      body.scrollTop = 0;
      // The sheet takes its own grid row on narrow containers. Scroll the
      // resized queue so the selected question and its controls stay reachable.
      closeButton.focus({ preventScroll: true });
      answers.scrollIntoView?.({ block: "start" });
    },
  };
}

export type DecisionOption = {
  text: string;
  result?: string;
  chips?: readonly string[];
  recommended?: boolean;
};

function decisionOptionText(option: DecisionOption) {
  return group(
    "span",
    "stack",
    textElement(
      "span",
      `${option.recommended ? "✦ " : ""}${escapeTerminalControls(option.text)}`,
    ),
    ...(option.result
      ? [textElement("span", escapeTerminalControls(option.result), "meta")]
      : []),
    ...(option.chips?.length
      ? [
          group(
            "span",
            "rowline",
            ...option.chips.map((label) =>
              textElement(
                "span",
                escapeTerminalControls(label),
                "chip neutral",
              ),
            ),
          ),
        ]
      : []),
  );
}

export function decisionChoices(
  key: string,
  label: string,
  options: readonly DecisionOption[],
  submitLabel: string,
  submit: ((text: string, index: number) => Promise<void>) | undefined,
  pills = false,
  askBack?: ReturnType<typeof decisionAskBack>,
) {
  const field = textElement("input", "", "decision-other");
  field.type = "text";
  field.maxLength = 2000;
  field.placeholder = "1 行で入力";
  field.setAttribute("aria-label", "その他の内容");
  field.dataset.focusKey = `${key}:other`;
  const status = textElement("p", "", "status-error decision-event");
  status.setAttribute("role", "status");
  let selected = options.length ? -1 : 0;
  let sending = false;
  const choicesWithOther = submit ? [...options, { text: "その他" }] : options;
  const radios = choicesWithOther.map((option, index) => {
    const radio = textElement("input", "", "check");
    radio.type = "radio";
    radio.name = key;
    radio.dataset.focusKey = `${key}:option:${index}`;
    radio.addEventListener("change", () => {
      if (sending) return;
      selected = index;
      update();
      if (index === options.length) field.focus();
    });
    return {
      radio,
      row: group("label", "decision-option", radio, decisionOptionText(option)),
    };
  });
  const send = action(
    submitLabel,
    `${key}:send`,
    () => {
      if (!submit || send.disabled) return;
      sending = true;
      status.textContent = "";
      update();
      void submit(options[selected]?.text ?? field.value.trim(), selected)
        .catch((error: unknown) => {
          status.textContent =
            error instanceof Error
              ? error.message
              : "回答を保存できませんでした。";
        })
        .finally(() => {
          sending = false;
          update();
        });
    },
    "btn primary",
  );
  function update() {
    field.hidden = selected !== options.length;
    field.disabled = sending;
    for (const [index, { radio }] of radios.entries()) {
      radio.checked = index === selected;
      radio.disabled = sending;
    }
    send.disabled =
      !submit ||
      sending ||
      selected < 0 ||
      (!field.hidden && !field.value.trim());
  }
  field.addEventListener("input", update);
  const choices = group(
    "div",
    "decision-radios",
    ...radios.map(({ row }) => row),
  );
  choices.setAttribute("role", "radiogroup");
  choices.setAttribute("aria-label", label);
  update();
  return group(
    "div",
    "stack",
    group(
      "div",
      pills ? "decision-options pills" : "decision-options",
      choices,
      ...(askBack ? [askBack.trigger] : []),
    ),
    ...(askBack ? [askBack.content] : []),
    field,
    send,
    status,
  );
}

export function decisionPresentation(
  item: PanelInboxItem,
  context: {
    ask?: GoalDetail["plannerAsk"];
    task?: TaskDetail | undefined;
    goalTitle?: string | undefined;
  } = {},
) {
  const { ask, task, goalTitle } = context;
  const proposal = "answer" in item ? item.answer : undefined;
  const planner = ask && "text" in ask ? ask.structured : undefined;
  const workflow = task?.workflow;
  const executor = workflow?.question?.pending ? workflow.question : undefined;
  const card = planner?.card ?? executor?.card;
  const subject = proposal?.title ?? task?.title ?? item.modelText ?? goalTitle;
  const topic = subject
    ?.trim()
    .replace(/を([^を]+)する$/u, "の$1")
    .replace(/する$/u, "");
  const subjectLabel = topic && (shortDecisionHeading(topic) ?? `「${topic}」`);
  const heading = (kind: string, target: string, summary?: string) => {
    const withTarget =
      subjectLabel &&
      (subjectLabel === target || subjectLabel.endsWith(`の${target}`)
        ? subjectLabel
        : `${subjectLabel}の${target}`);
    const title = decisionSummary(summary) ?? shortDecisionHeading(withTarget);
    return { kind, question: title ? modelQuestion(title) : target };
  };
  switch (item.decisionCard?.kind) {
    case "technical-limit":
      return heading("技術上の制限", "検査方法", item.title);
    case "limit-approval":
      return heading("上限 · AI の案を承認", "残りの作業方針", item.title);
    case "human-only":
      return heading("あなたにしかできない", "作業の再開手順", item.title);
  }
  if (
    card?.type === "scope-add" ||
    proposal?.kind === "task" ||
    item.kind === "task-registration"
  )
    return heading("承認 · 範囲", "作業範囲の追加", card?.question);
  if (
    proposal?.kind === "host-check" ||
    item.kind === "host-check" ||
    workflow?.holdReason === "host-check-required"
  )
    return heading("承認 · ホストの検査", "検査");
  if (
    proposal?.kind === "integration" ||
    item.kind === "integration" ||
    item.kind === "pr-merge" ||
    item.kind === "task-v2-review" ||
    item.kind === "task-v2-merge"
  )
    return heading("レビュー", "変更", topic);
  if (proposal?.kind === "goal" || item.kind === "goal-registration")
    return heading("承認 · 新しい Goal", "Goal の登録");
  if (workflow?.checkApproval)
    return heading("承認 · 検査定義", "検査定義の変更");
  if (item.kind === "secret-test-required")
    return heading("機密", "シークレットの動作確認");
  if (item.kind === "task-v2-advisory-notice")
    return { kind: "機密", question: item.title };
  if (item.kind === "workplace-update")
    return heading("Workplace の更新", item.title);
  if (item.kind === "auth-renewal") return heading("認証の更新", item.title);
  if (
    workflow?.holdReason === "credential-leak" ||
    workflow?.holdReason === "scan-incomplete"
  )
    return heading("機密", "機密の取り扱い");
  if (item.kind === "goal-dependency-cancelled")
    return heading("承認 · 依存関係", "依存関係の解除");
  if (item.kind === "goal-dependency-missing")
    return heading("Goal の依存関係", item.title);
  const actor = "askBack" in item ? item.askBack.actor : undefined;
  if (ask || actor === "Planner")
    return heading(
      "質問 · Goal（Planner）",
      "仕様の選択",
      decisionSummary(card?.question) ?? planner?.question,
    );
  if (
    executor ||
    actor === "Executor" ||
    workflow?.holdReason === "executor-question"
  )
    return heading("質問 · Task（Executor）", "進め方", card?.question);
  return heading("質問", "再開方針");
}

function decisionSummary(text?: string) {
  const question = text?.trim();
  const yesNo = question?.replace(
    /を([\p{Script=Han}\p{Script=Katakana}ー]+)しますか[？?]?$/u,
    "の$1",
  );
  return shortDecisionHeading(yesNo);
}

function shortDecisionHeading(text?: string) {
  const title = text?.trim();
  if (
    title &&
    Array.from(escapeTerminalControls(title)).length <= 20 &&
    !/[？?。！!…\r\n]|(?:ますか|ですか|でしょうか|ください|[うくぐすつぬぶむる])$|^(?:Planner|Executor) の質問$|(?:PR #\d+|criterion-\d+)/u.test(
      title,
    )
  )
    return title;
}

export type DecisionQuestion = string | { model: string };

function modelQuestion(model: string) {
  return { model: escapeTerminalControls(model) };
}

export function decisionQuestionText(question: DecisionQuestion) {
  return typeof question === "string" ? question : question.model;
}

export function decisionScope(
  paths: readonly string[],
  renderPath?: (segment: string, path: string) => HTMLElement,
) {
  type Entry = { paths: string[]; children: Tree };
  type Tree = Map<string, Entry>;
  const tree: Tree = new Map();
  for (const path of paths) {
    const segments = path.split("/").filter(Boolean);
    const directories = segments.slice(0, 8);
    if (segments.length > 8) directories.push(segments.slice(8).join("/"));
    let level = tree;
    for (const [index, segment] of directories.entries()) {
      const entry: Entry = level.get(segment) ?? {
        paths: [],
        children: new Map(),
      };
      if (index === directories.length - 1) entry.paths.push(path);
      level.set(segment, entry);
      level = entry.children;
    }
  }
  function list(level: Tree): HTMLElement {
    return group(
      "ul",
      "decision-scope",
      ...Array.from(level, ([segment, { paths, children }]) =>
        group(
          "li",
          "",
          ...(renderPath && paths.length
            ? paths.map((path) =>
                renderPath(path.endsWith("/") ? `${segment}/` : segment, path),
              )
            : [
                textElement(
                  "code",
                  paths.some((path) => !path.endsWith("/"))
                    ? segment
                    : `${segment}/`,
                ),
              ]),
          ...(children.size ? [list(children)] : []),
        ),
      ),
    );
  }
  return list(tree);
}

export function scopePathChoices(
  key: string,
  candidates: readonly string[],
  humanReviewPaths: readonly string[],
  onChange: () => void,
) {
  const paths = [...new Set(candidates)];
  const selected = new Set(paths);
  const review = new Set(humanReviewPaths);
  const treePaths = new Map<string, HTMLElement>();
  const tree = decisionScope(paths, (segment, path) => {
    const label = textElement("code", escapeTerminalControls(segment));
    treePaths.set(path, label);
    return group(
      "div",
      "rowline scope-path-entry",
      label,
      ...(review.has(path)
        ? [textElement("span", "人の確認", "chip caution")]
        : []),
    );
  });
  const buttons = paths.map((path, index) => {
    const full = escapeTerminalControls(path);
    const name = full.replace(/\/$/, "").split("/").at(-1) || full;
    const button = action(
      name,
      `scope-path:${key}:${index}`,
      () => {
        if (button.disabled) return;
        const checked = !selected.delete(path);
        if (checked) selected.add(path);
        button.setAttribute("aria-pressed", String(checked));
        const label = treePaths.get(path);
        if (label) label.className = checked ? "" : "scope-path-omitted";
        onChange();
      },
      "chip scope-path-choice",
    );
    button.title = full;
    button.setAttribute("aria-label", full);
    button.setAttribute("aria-pressed", "true");
    return button;
  });
  const chips = group("div", "rowline scope-path-choices", ...buttons);
  chips.setAttribute("role", "group");
  chips.setAttribute("aria-label", "追加するパス");
  return {
    chips,
    tree,
    get count() {
      return selected.size;
    },
    answer() {
      return `追加するパス\n${paths.filter((path) => selected.has(path)).join("\n")}`;
    },
    setDisabled(disabled: boolean) {
      for (const button of buttons) button.disabled = disabled;
    },
  };
}

export function legacyDecisionOptions(text: string) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^(?:[A-Z]|\d+)[.．、)]\s*\S/.test(line))
    .map((text) => ({ text: escapeTerminalControls(text) }));
}
