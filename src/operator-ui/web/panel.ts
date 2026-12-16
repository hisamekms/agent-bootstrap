import { memoryPanel } from "./memory-panel.ts";
import { outputLanguageSetting } from "./output-language-setting.ts";
import { conciergeActionsPanel } from "./concierge-actions-panel.ts";
import { CONCIERGE_REFUSAL_LABELS } from "../../local-orchestrator/concierge-refusals.ts";
import {
  escapeTerminalControls,
  gitDiffCommand,
} from "../../local-orchestrator/display-text.ts";
import { declarationPath } from "../../config/project-declaration.ts";
import { commitSubjectLimit } from "../../commit-convention.ts";
import type {
  AdoptedDecisionRule,
  DecisionSnapshot,
  DecisionStreak,
  DecisionType,
  ScopeDecisionTarget,
} from "../../local-orchestrator/decision-history.ts";
import {
  proposalWithheldFields,
  type ProposalScreenedField,
} from "../../local-orchestrator/proposal-screening.ts";
import {
  action,
  element,
  group,
  restoreFocus,
  sectionTitle,
  textElement,
} from "./dom.ts";
import {
  adoptedDecisionRuleCard,
  decisionAskBack,
  decisionCandidateCard,
  decisionChoices,
  decisionEvidence,
  decisionPresentation,
  decisionQuestionText,
  decisionRuleAdoption,
  decisionScope,
  type DecisionOption,
  humanDecisionDetail,
  humanDecisionLabel,
  ignoreDecisionKey,
  legacyDecisionOptions,
  scopePathChoices,
  type DecisionQuestion,
} from "./decision-card.ts";
import { diffViewer } from "./diff-viewer.ts";
import {
  createNowVisit,
  nowContents,
  nowTaskNote,
  nowTaskStates,
  type NowTask,
} from "./now.ts";
import {
  goalFilters,
  goalMatches,
  goalPrNumbers,
  goalPrRange,
  goalStatus,
  type GoalFilter,
  type GoalListStatus,
  type GoalNow,
  type GoalRepair,
} from "./goal-list.ts";
import { scopeGrantChips } from "./scope-grants.ts";
import {
  delegationPanel,
  goalDelegation,
  projectInstructionsEditor,
  taskDelegation,
} from "./delegation-panel.ts";
import { taskStages } from "../../local-orchestrator/operator-estimates.ts";
import {
  failureGuide,
  holdReason,
  knownFailureCode,
  replacementRequest,
  failureReason as sharedFailureReason,
  taskStopHold,
  workerNoChangesReason,
} from "../../local-orchestrator/operator-attention.ts";
import { v2TaskActionStateError } from "../../local-orchestrator/v2-task-action-rules.ts";
import {
  goalPublishConfirmation,
  goalPrOpenGuidance,
  type GoalPublishConfirmationPr,
  type GoalPrActions,
  type GoalPublishView,
} from "../../publish/protocol.ts";
import {
  autoMergeMethods,
  mergeMethods,
  type PublishChecks,
  type PublishCheckState,
  type PublishFailure,
} from "../../publish/port.ts";
import type { PanelAnswer } from "../../local-orchestrator/proposal-answer.ts";
import type { WorkplaceChannel } from "./channel.ts";
import {
  aiPending,
  estimateLabel,
  gateLabels,
  settingLabel,
  formatDuration,
  formatTimestamp,
  formatTokens,
  linkedRecordRefIndex,
  pendingDecisions,
  planningDraft,
  groupProblems,
  retryCommand,
  validScopeRequest,
  type Activity,
  type ActivityRow,
  type AgentDecision,
  type AnswerableProposal,
  type ExecutorFailure,
  type GoalDetail,
  type GoalSummary,
  type GoalTimelineEntry,
  type HostCheckProposal,
  type Methods,
  type PanelInboxItem,
  type Problem,
  type RecentGoalEvents,
  type ReviewFindings,
  type ReviewableProposal,
  type SlowExecution,
  type TaskDetail,
  type TaskSummary,
  type VerificationRound,
  type TaskTimelineAttempt,
  type TaskTimelineEntry,
} from "./protocol.ts";

import { icon, visual, workStateMark } from "./icons.ts";
import {
  normalize,
  tabs,
  viewKey,
  viewState,
  type BaseView,
  type HostCheckView,
  type SettingsSection,
  type Tab,
  type View,
  type ViewHistory,
} from "./view-history.ts";
import { restoreView, viewPath } from "./view-path.ts";
import {
  compareWorkStates,
  goalProgressFraction,
  remainingWording,
  shortPrimaryLabel,
  taskProgressFraction,
  taskWorkState,
  workStateLabel,
  type WorkState,
} from "./work-state.ts";
import {
  parseModelMarkdown,
  type MarkdownBlock,
  type MarkdownInline,
} from "./model-markdown.ts";

const labels = {
  registered: "順番待ち",
  running: "実行中",
  review: "実行中",
  "awaiting-integration": "順番待ち",
  "awaiting-host-check": "順番待ち",
  done: "完了",
  failed: "停止中",
  cancelled: "取り消し",
  active: "進行中",
} as const;

const answerLabels = {
  "host-check": "ホスト検査",
  goal: "Goal の提案",
  task: "Task の提案",
  integration: "統合",
} as const;
const proposalKinds = {
  "goal-registration": answerLabels.goal,
  "task-registration": answerLabels.task,
  integration: answerLabels.integration,
} as const;

const statusGlyphs = {
  danger: "✕",
  attention: "●",
  caution: "▲",
  ai: "✦",
  done: "✓",
  neutral: "○",
} as const;

type StatusRole = keyof typeof statusGlyphs;

function statusGlyph(role: StatusRole) {
  const glyph = textElement("span", statusGlyphs[role], "status-glyph");
  glyph.setAttribute("aria-hidden", "true");
  return glyph;
}

function cautionMark(label: string) {
  return group(
    "span",
    "meta caution",
    statusGlyph("caution"),
    document.createTextNode(` ${label}`),
  );
}

function chip(label: string, role: StatusRole) {
  const node = group(
    "span",
    `chip ${role}`,
    statusGlyph(role),
    textElement("span", label),
  );
  node.title = label;
  return node;
}

export function executionDuration(ms: number) {
  const hourMs = 3_600_000;
  const hours = Math.floor(ms / hourMs);
  if (!hours) return formatDuration(ms);
  const remainder = ms % hourMs;
  return `${hours} 時間${remainder >= 60_000 ? ` ${formatDuration(remainder)}` : ""}`;
}

function cautionSnapshot(key: string, value: unknown) {
  if (
    key === "slow" &&
    value &&
    typeof value === "object" &&
    "elapsedMs" in value &&
    typeof value.elapsedMs === "number"
  )
    return { ...value, elapsedMs: executionDuration(value.elapsedMs) };
  return value;
}

function guidanceWording(text: string) {
  return text
    .replaceAll("ホストチェック", "ホスト検査")
    .replaceAll("ホスト検証", "ホスト検査")
    .replaceAll("再試行する", "やり直す")
    .replaceAll("再試行してください", "やり直してください")
    .replaceAll("再試行でき", "やり直せ");
}

function failureReason(code: string | null) {
  return guidanceWording(sharedFailureReason(code));
}

function modelAttribution() {
  return textElement("span", "AI の記述 ", "sr-only");
}

function modelTitle<K extends "h1" | "h2" | "h3" | "span">(
  tag: K,
  value: string,
  classes = "title",
) {
  return group(
    tag,
    `${classes} model-title`,
    modelAttribution(),
    textElement("bdi", value),
  );
}

function decisionTitleParts(question: DecisionQuestion) {
  if (typeof question === "string") return [document.createTextNode(question)];
  return [modelAttribution(), textElement("bdi", question.model)];
}

function decisionTitle(question: DecisionQuestion) {
  return group("h3", "decision-question", ...decisionTitleParts(question));
}

function packageDiffLines(entries: readonly string[], total: number) {
  const more = total - entries.length;
  return more > 0 ? [...entries, `ほか ${more} 件`] : entries;
}

function modelBox(label: string, lines: readonly string[]) {
  return group(
    "div",
    "card",
    group(
      "h3",
      "section-title",
      modelAttribution(),
      document.createTextNode(label),
    ),
    ...lines.map((line) => textElement("pre", line, "model-content")),
  );
}

function markdownInline(content: MarkdownInline[]) {
  return content.map(({ kind, text }) =>
    kind === "code" ? textElement("code", text) : document.createTextNode(text),
  );
}

function markdownBlock(block: MarkdownBlock): HTMLElement {
  switch (block.kind) {
    case "code":
      return group("pre", "", textElement("code", block.text));
    case "heading":
      return group(
        block.level === 1 ? "h3" : block.level === 2 ? "h4" : "h5",
        "",
        ...markdownInline(block.content),
      );
    case "paragraph":
      return group("p", "", ...markdownInline(block.content));
    case "list": {
      const items = block.items.map((item) =>
        group("li", "", ...markdownInline(item)),
      );
      if (!block.ordered) return group("ul", "", ...items);
      const list = group("ol", "", ...items);
      list.start = block.start;
      return list;
    }
  }
}

function markdown(text: string) {
  return group(
    "div",
    "goal-markdown model-content",
    ...parseModelMarkdown(text).map(markdownBlock),
  );
}

type ModelNoteRenderer = (
  findings: ReviewFindings,
  key: string,
  kind?: "workerNote",
) => HTMLElement;

function reviewFindingsExcerpt(blocks: MarkdownBlock[]) {
  const excerpt: MarkdownBlock[] = [];
  let lines = 8;
  let characters = 600;
  const fits = (text: string, height = 1) => {
    const length = Array.from(text).length;
    if (height > lines || length > characters) return false;
    lines -= height;
    characters -= length;
    return true;
  };
  const inlineText = (parts: MarkdownInline[]) =>
    parts.map(({ text }) => text).join("");
  for (const block of blocks) {
    if (block.kind === "list") {
      const items: MarkdownInline[][] = [];
      for (const item of block.items) {
        if (!fits(inlineText(item))) break;
        items.push(item);
      }
      // Always show something: an oversized first item is shown whole.
      if (!items.length && !excerpt.length && block.items[0])
        items.push(block.items[0]);
      if (items.length) excerpt.push({ ...block, items });
      if (items.length < block.items.length) return { excerpt, clipped: true };
    } else {
      const fitsBlock =
        block.kind === "code"
          ? fits(block.text, block.text.split("\n").length)
          : fits(inlineText(block.content));
      if (!fitsBlock) {
        // Always show something: an oversized first block is shown whole.
        if (!excerpt.length) excerpt.push(block);
        return { excerpt, clipped: blocks.length > 1 };
      }
      excerpt.push(block);
    }
  }
  return { excerpt, clipped: false };
}

function modelNoteBlock(
  findings: ReviewFindings,
  key: string,
  opened: Set<string>,
  kind?: "workerNote",
) {
  const worker = kind === "workerNote";
  const title = worker ? "Worker のメモ" : "Reviewer の指摘";
  const block = group(
    "div",
    "review-findings",
    textElement("p", title, "meta"),
  );
  if (findings === null || "withheld" in findings) {
    block.append(
      textElement(
        "p",
        findings === null
          ? `${title}は残っていません。`
          : `安全に表示できると確かめられなかったため、${worker ? "メモ" : "指摘"}を隠しました。`,
        "meta",
      ),
    );
    return block;
  }

  const { text, masked } = findings;
  const blocks = parseModelMarkdown(text);
  const { excerpt, clipped } = reviewFindingsExcerpt(blocks);
  const render = (expanded: boolean) =>
    (expanded ? blocks : excerpt).map(markdownBlock);
  const content = group(
    "div",
    "goal-markdown model-content",
    ...render(opened.has(key)),
  );
  block.append(content);
  if (clipped) {
    const label = (expanded: boolean) => (expanded ? "たたむ" : "続きを読む");
    const toggle = action(
      label(opened.has(key)),
      `review-findings:${key}`,
      () => {
        const expanded = !opened.has(key);
        if (expanded) opened.add(key);
        else opened.delete(key);
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.textContent = label(expanded);
        content.replaceChildren(...render(expanded));
      },
      "link",
    );
    content.id = `review-findings:${key}`;
    toggle.setAttribute("aria-controls", content.id);
    toggle.setAttribute("aria-expanded", String(opened.has(key)));
    block.append(toggle);
  }
  if (masked)
    block.append(
      textElement(
        "p",
        worker
          ? "（一部を伏せました）"
          : "指摘に資格情報らしい文字列があり、伏せています。",
        "meta caution",
      ),
    );
  return block;
}

function facts(rows: readonly (readonly [string, string | Node])[]) {
  return group(
    "dl",
    "detail",
    ...rows.flatMap(([label, value]) => [
      textElement("dt", label),
      group(
        "dd",
        "",
        typeof value === "string" ? document.createTextNode(value) : value,
      ),
    ]),
  );
}

function empty(message: string) {
  return textElement("p", message, "card empty");
}

function time(at: string | null) {
  const node = textElement("time", formatTimestamp(at));
  if (at !== null) node.dateTime = at;
  return node;
}

function progress(value: number, max: number, label: string, over = false) {
  const track = textElement(
    "progress",
    "",
    over ? "progress over" : "progress",
  );
  track.max = max || 1;
  track.value = value;
  track.setAttribute("aria-label", label);
  return track;
}

function commandControls(
  command: string,
  label: string,
  key: string,
  show: boolean,
) {
  const text = textElement("pre", command, "cmd");
  text.hidden = !show;
  const status = textElement("span", "", "muted");
  status.setAttribute("role", "status");
  const copy = action(label, key, () => void copyCommand());
  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command);
      status.textContent = "コピーしました。";
    } catch {
      text.hidden = false;
      const range = document.createRange();
      range.selectNodeContents(text);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      status.textContent = "コマンドを選択しました。";
    }
  }
  return { text, copy, status };
}

function answerError(code: string) {
  switch (code) {
    case "stale-digest":
      return "内容が変わりました。もう一度確認してください";
    case "stale-policy":
      return "適用ルールが変わりました。もう一度確認してください。";
    case "invalid-transition":
      return "この提案はすでに判断待ちではありません。";
    case "human-review-required":
      return "人の確認が必要なパスを確認してください。";
    case "bridge-host-checks-disabled":
      return "この Workplace はホスト検査の承認を受け付けない設定で起動しています。--dev-bridge-host-checks を付けて起動し直してください。";
    case "approval-forbidden":
      return "現在のポリシーではパネルから回答できません。";
    case "goal-pr-open":
      return goalPrOpenGuidance;
    case "actor-unavailable":
      return "Researcher は未対応です。この提案を却下し、利用できるアクターで作り直してください。";
    case "toolchain-profile":
      return "対象プロジェクトの Bun プロファイルに合わせて提案を作り直してください。";
    case "local-main-unavailable":
      return "対象リポジトリのローカル main を読み取れません。main を復元してから再度承認してください。";
    case "goal-dependency-invalid":
      return "依存先の Goal が見つからないか、取り消されています。依存先の指定を確認してください。";
    case "goal-text-too-large":
      return "Goal の説明・完了条件・範囲のパスがサイズ上限を超えています。この提案を却下し、Concierge に内容を短くするか、複数の Goal に分けるよう頼んでください。";
    case "scope-answer-too-large":
      return "選んだパスが回答の上限を超えています。選択を減らしてください。";
    case "goal-waiting":
      return "依存先の Goal が完了すると Task の計画を始められます。";
    case "not-found":
      return "提案が見つかりません。";
    default:
      return `回答の結果を確認できませんでした（${code}）。`;
  }
}

const withheldText = "資格情報のような文字列を含むため隠しました";
const withheldApproval =
  "隠した項目があるため、画面からは承認できません。CLI で内容を確認してください。";

function proposalList(
  value: readonly string[] | { readonly withheld: true },
  classes?: string,
) {
  return "withheld" in value
    ? textElement("p", withheldText)
    : textElement("pre", value.join("\n") || "なし", classes);
}

function reviewPathList(paths: readonly string[], omitted = 0) {
  return proposalList([
    ...paths.map(escapeTerminalControls),
    ...(omitted ? [`+ ${omitted} 件`] : []),
  ]);
}

const proposalFieldLabels: Record<ProposalScreenedField, string> = {
  description: "説明",
  acceptance: "受け入れ条件",
  findings: "所見",
  paths: "対象パス",
  pathViolations: "範囲外のパス",
  changedPaths: "変更パス",
  diffStat: "変更規模",
  ruleId: "ルール ID",
  ruleName: "ルール名",
};

function maskedExplanation(fields: readonly ProposalScreenedField[]) {
  return `${fields.map((field) => proposalFieldLabels[field]).join("、")}に資格情報らしい文字列があり、伏せています。`;
}

function proposalHasWithheld(proposal: ReviewableProposal) {
  return proposalWithheldFields(proposal).length > 0;
}

function workplaceDecisions(items: readonly PanelInboxItem[]) {
  return [
    ...pendingDecisions(items),
    ...items.filter(
      ({ kind, state }) => kind === "pr-auto-merge" && state !== "resolved",
    ),
  ];
}

function pendingReviewSamples(items: readonly PanelInboxItem[]) {
  return items.filter(
    ({ kind, state }) =>
      kind === "task-v2-auto-merge-sample" && state === "open",
  );
}

function splitDecisions(items: readonly PanelInboxItem[]) {
  const human: PanelInboxItem[] = [];
  const ai: PanelInboxItem[] = [];
  const armed: PanelInboxItem[] = [];
  for (const item of items) {
    const section =
      item.kind === "pr-auto-merge" ? armed : aiPending(item) ? ai : human;
    section.push(item);
  }
  return { human, ai, armed };
}

function decisionWaitingSince(item: PanelInboxItem) {
  const since = Date.parse(item.at ?? "");
  return Number.isFinite(since) ? since : Infinity;
}

function rememberedDetails(
  label: string,
  key: string,
  opened: Set<string>,
  ...children: Node[]
) {
  const summary = textElement("summary", label);
  summary.dataset.focusKey = key;
  const details = group("details", "card fold", summary, ...children);
  details.open = opened.has(key);
  details.addEventListener("toggle", () => {
    if (!details.isConnected) return;
    if (details.open) opened.add(key);
    else opened.delete(key);
  });
  return details;
}

function aiSection(
  items: PanelInboxItem[],
  surface: string,
  opened: Set<string>,
  render: (item: PanelInboxItem) => HTMLElement,
) {
  return rememberedDetails(
    `AI が答える予定（${items.length} 件）`,
    `ai-decisions:${surface}`,
    opened,
    group("div", "stack", ...items.map(render)),
  );
}

function diffStatTotals(stat: string) {
  const body = stat.trimEnd();
  return /^(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?$/.exec(
    body.slice(body.lastIndexOf("\n") + 1).trim(),
  );
}

function diffSummary(proposal: {
  changedLines: number | null;
  diffStat: ReviewableProposal["diffStat"];
}) {
  const { changedLines, diffStat } = proposal;
  const stat = typeof diffStat === "string" ? diffStat.trim() : "";
  const summary = diffStatTotals(stat);
  const added = Number(summary?.[2] ?? 0);
  const removed = Number(summary?.[3] ?? 0);
  const total = added + removed;
  const split =
    Boolean(summary) &&
    Number.isSafeInteger(total) &&
    (changedLines === null
      ? !/\|\s+Bin \d+ -> \d+ bytes$/m.test(stat)
      : total === changedLines);
  return diffCounts(added, removed, split, changedLines);
}

function diffCounts(
  added: number,
  removed: number,
  split: boolean,
  changedLines: number | null = null,
) {
  const total = added + removed;
  const addedBlocks =
    split && added > 0
      ? removed === 0
        ? 5
        : Math.min(4, Math.max(1, Math.round((added / total) * 5)))
      : 0;
  const blocks = group(
    "span",
    "diff-blocks",
    ...Array.from({ length: 5 }, (_, index) => {
      const kind =
        !split || total === 0
          ? "neutral"
          : index < addedBlocks
            ? "added"
            : "removed";
      return group(
        "span",
        `diff-block ${kind}`,
        icon(
          kind === "added" ? "plus" : kind === "removed" ? "minus" : "circle",
        ),
      );
    }),
  );
  const label = split
    ? `追加 ${added} 行、削除 ${removed} 行`
    : changedLines === null
      ? "変更行数は不明"
      : `変更 ${changedLines} 行`;
  const result = group(
    "span",
    "visual diff-summary",
    blocks,
    ...(split
      ? [
          textElement("span", `+${added}`, "added"),
          textElement("span", `−${removed}`, "removed"),
        ]
      : [
          textElement(
            "span",
            changedLines === null ? "—" : String(changedLines),
          ),
        ]),
  );
  result.setAttribute("role", "img");
  result.setAttribute("aria-label", label);
  result.title = label;
  return result;
}

function proposalKeyFacts(proposal: ReviewableProposal) {
  if (proposal.kind === "integration") {
    const passed = proposal.modelText.verdict === "pass";
    return [
      visual(
        passed ? "check" : "cross",
        passed ? "AI レビュー合格" : "AI レビューに懸念あり",
        passed ? "status-text done" : "status-text danger",
      ),
      visual(
        "file",
        `${proposal.changedFiles} ファイル`,
        "",
        String(proposal.changedFiles),
      ),
      diffSummary(proposal),
      ...(proposal.hostChecksPassed
        ? [
            visual("check", "VM 検証に合格", "status-text done"),
            visual("check", "ホスト検査に合格", "status-text done"),
          ]
        : []),
    ];
  }
  const { acceptance } = proposal.modelText;
  const conditions =
    "withheld" in acceptance
      ? textElement("span", withheldText)
      : visual(
          "checklist",
          `受け入れ条件 ${acceptance.length} 件`,
          "",
          String(acceptance.length),
        );
  const paths = proposal.paths;
  const pathFact =
    "withheld" in paths
      ? textElement("span", withheldText)
      : visual(
          "folder",
          paths.length ? `対象パス ${paths.join("、")}` : "対象パスなし",
          "path-fact",
          textElement("bdi", paths[0] ?? "—"),
          ...(paths.length > 1
            ? [textElement("span", `+${paths.length - 1}`, "meta")]
            : []),
        );
  return [
    conditions,
    ...(proposal.kind === "goal"
      ? [
          visual(
            "tasks",
            `Task 上限 ${proposal.maxTasks}`,
            "",
            String(proposal.maxTasks),
          ),
        ]
      : []),
    pathFact,
  ];
}

function delegationExplanation(gates: readonly (keyof typeof gateLabels)[]) {
  return `提案では、この先の判断を AI に任せるよう求めています（${gates.map((gate) => gateLabels[gate]).join("、")}）。実際の判断者はホストが適用する設定で決まります。`;
}

function warningSummary(label: string, explanation: string, key: string) {
  const warning = group(
    "span",
    "visual warning warning-summary",
    icon("warning"),
  );
  warning.append(
    label,
    textElement("span", ` ${explanation}`, "warning-explanation"),
  );
  warning.title = explanation;
  warning.tabIndex = 0;
  warning.dataset.focusKey = key;
  return warning;
}

function delegationWarning(
  gates: readonly (keyof typeof gateLabels)[],
  key: string,
) {
  return warningSummary(
    "委任拡大の提案",
    delegationExplanation(gates),
    `delegation:${key}`,
  );
}

function proposalHasCancelledDependency(proposal: ReviewableProposal) {
  return (
    proposal.kind === "goal" &&
    proposal.dependsOn?.some(({ status }) => status === "cancelled")
  );
}

function proposalDependencies(proposal: ReviewableProposal) {
  if (proposal.kind !== "goal" || !proposal.dependsOn?.length) return [];
  return [
    facts([
      [
        "開始条件",
        group(
          "span",
          "",
          ...proposal.dependsOn.map(({ ref, title, status }, index) =>
            group(
              "span",
              "",
              textElement("span", `${index ? "、" : ""}${ref} `),
              modelTitle("span", title),
              textElement("span", `（${goalDependencyStatuses[status]}）`),
            ),
          ),
          textElement("span", "の完了後"),
        ),
      ],
    ]),
    ...(proposal.status === "pending" &&
    proposalHasCancelledDependency(proposal)
      ? [
          textElement(
            "p",
            "依存先の Goal が取り消されています。この提案は承認できません。",
            "warning",
          ),
        ]
      : []),
  ];
}

function scopeOverlapWarning(proposal: ReviewableProposal) {
  if (!("overlaps" in proposal) || !proposal.overlaps?.length) return [];
  return [
    group(
      "div",
      "stack warning",
      group(
        "p",
        "visual",
        icon("warning"),
        textElement("strong", "他の Goal と範囲が重なっています"),
      ),
      group(
        "ul",
        "",
        ...proposal.overlaps.map(({ goalRef, goalTitle, paths, omitted }) =>
          group(
            "li",
            "model-content proposal-text",
            textElement("span", `${goalRef} `),
            modelTitle("span", goalTitle),
            textElement(
              "span",
              `: ${paths.join("、")}${omitted ? `（ほか ${omitted} 件）` : ""}`,
            ),
          ),
        ),
      ),
      textElement(
        "p",
        proposal.kind === "goal"
          ? "先に終わらせたい Goal があれば、Goal 提案の dependsOn に加えてください。"
          : "先に終わらせたい Goal があれば、この Task の Goal を依存させることを検討してください。",
      ),
    ),
  ];
}

function proposalWarnings(
  proposal: ReviewableProposal,
  pendingGates: readonly (keyof typeof gateLabels)[],
  key: string,
) {
  const violations = proposal.pathViolations;
  const hidden = proposalWithheldFields(proposal);
  const gates = [...new Set([...pendingGates, ...proposal.loosening])];
  return [
    ...scopeOverlapWarning(proposal),
    ...(proposal.approvalFailure
      ? [
          textElement(
            "p",
            `${failureReason(proposal.approvalFailure.code)}。 ${proposal.approvalFailure.next}`,
            "warning",
          ),
        ]
      : []),
    ...("expectedToolchainProfile" in proposal &&
    proposal.expectedToolchainProfile
      ? [
          textElement(
            "p",
            `このプロジェクトの Bun 作業には ${proposal.expectedToolchainProfile} を指定してください。`,
            "warning",
          ),
        ]
      : []),
    ...((proposal.kind !== "task" || !proposal.pathsAreAdvisory) &&
    ("withheld" in violations || violations.length)
      ? [
          warningSummary(
            "withheld" in violations ? "範囲外" : `範囲外 ${violations.length}`,
            "withheld" in violations
              ? withheldText
              : `範囲外のパス\n${violations.join("\n")}`,
            `scope:${key}`,
          ),
        ]
      : []),
    ...(gates.length ? [delegationWarning(gates, key)] : []),
    ...(proposal.maskedFields
      ? [
          warningSummary(
            "伏せ字あり",
            maskedExplanation(proposal.maskedFields),
            `masked:${key}`,
          ),
        ]
      : []),
    ...(hidden.length
      ? [
          textElement(
            "p",
            `${withheldApproval} 非表示の項目は${hidden.map((field) => proposalFieldLabels[field]).join("、")}です。`,
            "warning",
          ),
        ]
      : []),
  ];
}

function proposalEvidence(
  channel: Pick<WorkplaceChannel, "request">,
  proposal: ReviewableProposal,
  pendingGates: readonly (keyof typeof gateLabels)[],
  compact = false,
) {
  const { pathViolations } = proposal;
  const gates = [...new Set([...pendingGates, ...proposal.loosening])];
  const { origin, budgets, effectivePolicy, policySource, ruleId, ruleName } =
    proposal;
  const policy =
    effectivePolicy && policySource
      ? `${effectivePolicy === "human" ? "人" : "AI"}、${settingLabel({
          policy: effectivePolicy,
          source: policySource,
          ...(ruleId !== undefined && {
            ruleId: typeof ruleId === "string" ? ruleId : withheldText,
          }),
          ...(ruleName !== undefined && {
            ruleName: typeof ruleName === "string" ? ruleName : withheldText,
          }),
          ...(proposal.invariant && { invariant: proposal.invariant }),
        })}`
      : "—";
  const hostFacts: [string, string | Node][] = [
    [
      "提案元",
      origin.kind === "actor"
        ? origin.actor
        : origin.kind === "host"
          ? "ホスト"
          : "オペレーター",
    ],
    ["適用ポリシー", policy],
    [
      "予算",
      `${formatDuration(budgets.maxExecutionMs)} / ${formatTokens(budgets.maxTokens)} トークン / やり直し ${budgets.maxRetries} 回`,
    ],
  ];

  const model = group(
    "section",
    "stack",
    textElement("h4", "AI の記述", "section-title"),
  );
  let evidence: HTMLElement;
  if (proposal.kind === "integration") {
    if (compact) {
      evidence = compactIntegrationEvidence(proposal);
    } else {
      evidence = facts([
        ["変更パス", proposalList(proposal.changedPaths)],
        ...(proposal.humanReviewPaths?.length
          ? [
              [
                "人の確認が必要なパス",
                reviewPathList(proposal.humanReviewPaths),
              ] as [string, Node],
            ]
          : []),
        [
          "変更規模",
          typeof proposal.diffStat === "string"
            ? textElement("pre", proposal.diffStat.trim())
            : withheldText,
        ],
      ]);
      const { verdict, findings } = proposal.modelText;
      model.append(
        verdict === "pass"
          ? textElement("p", "AI レビューに合格しました。")
          : textElement("p", "AI レビューで懸念が報告されました。", "warning"),
      );
      if (findings !== null)
        model.append(
          facts([
            [
              "所見",
              textElement(
                "pre",
                typeof findings === "string" ? findings : withheldText,
                "model-content proposal-text",
              ),
            ],
          ]),
        );
    }
  } else {
    evidence = facts([["対象パス", proposalList(proposal.paths)]]);
    if (proposal.kind === "goal")
      hostFacts.push(
        ["実行ロール", proposal.actors.join("、") || "なし"],
        ["プロファイル", proposal.profiles.join("、") || "なし"],
        ["Task 上限", String(proposal.maxTasks)],
      );
    else
      hostFacts.push(
        ["実行ロール", proposal.actor],
        ["プロファイル", proposal.profile],
      );
    const { description, acceptance } = proposal.modelText;
    model.append(
      facts([
        [
          "説明",
          compact && typeof description === "string"
            ? markdown(description || "なし")
            : textElement(
                "pre",
                typeof description === "string"
                  ? description || "なし"
                  : withheldText,
                "model-content proposal-text",
              ),
        ],
        [
          "受け入れ条件",
          "withheld" in acceptance
            ? textElement("p", withheldText)
            : acceptance.length
              ? group(
                  "ul",
                  "",
                  ...acceptance.map((item) =>
                    compact
                      ? group("li", "", markdown(item))
                      : textElement("li", item, "model-content proposal-text"),
                  ),
                )
              : textElement("p", "なし"),
        ],
      ]),
    );
  }
  return group(
    "div",
    "stack",
    ...("withheld" in pathViolations || pathViolations.length
      ? [
          facts([
            [
              proposal.kind === "task" && proposal.pathsAreAdvisory
                ? "Goal の範囲外の計画パス"
                : "範囲外のパス",
              proposalList(pathViolations),
            ],
          ]),
        ]
      : []),
    ...(gates.length
      ? [textElement("p", delegationExplanation(gates), "warning")]
      : []),
    ...(proposal.maskedFields
      ? [textElement("p", maskedExplanation(proposal.maskedFields), "warning")]
      : []),
    evidence,
    ...(proposal.kind === "integration" && proposal.verificationSteps
      ? [verificationStepList(proposal.verificationSteps)]
      : []),
    ...(compact && proposal.kind === "integration" ? [] : [model]),
    ...(proposal.kind === "integration" ? [diffViewer(channel, proposal)] : []),
    group(
      "details",
      "execution-conditions",
      textElement("summary", "実行の条件"),
      ...(proposal.humanAnswerRequired || proposal.humanApprovalRequired
        ? [textElement("p", "人の判断が必要")]
        : []),
      facts(hostFacts),
    ),
  );
}

function compactIntegrationEvidence(
  proposal: Extract<ReviewableProposal, { kind: "integration" }>,
) {
  const { changedPaths, diffStat } = proposal;
  const { verdict, findings } = proposal.modelText;
  const paths = "withheld" in changedPaths ? [] : changedPaths;
  const changes = new Map<string, string>();
  const counts = (added: number, removed: number) =>
    [added ? `+${added}` : "", removed ? `−${removed}` : ""]
      .filter(Boolean)
      .join(" ");
  if (typeof diffStat === "string") {
    const totals = diffStatTotals(diffStat);
    if (paths.length === 1 && totals?.[1] === "1") {
      changes.set(
        paths[0]!,
        counts(Number(totals[2] ?? 0), Number(totals[3] ?? 0)),
      );
    } else {
      for (const line of diffStat.split("\n")) {
        const stat = /^\s*(.+?)\s+\|\s+(\d+)\s*([+-]*)$/.exec(line);
        if (!stat) continue;
        const [, path, count, bars] = stat;
        // Git can abbreviate paths and scale the graph. Only show exact matches.
        if (Number(count) !== bars!.length) continue;
        const added = bars!.replaceAll("-", "").length;
        changes.set(path!, counts(added, bars!.length - added));
      }
    }
  }
  const diff = textElement(
    "pre",
    typeof diffStat === "string" ? diffStat.trim() : withheldText,
  );
  diff.id = `goal-diff-${proposal.id}`;
  diff.hidden = true;
  const toggle = action(
    "差分",
    `diff:${proposal.id}`,
    () => {
      diff.hidden = !diff.hidden;
      toggle.setAttribute("aria-expanded", String(!diff.hidden));
    },
    "link",
  );
  toggle.setAttribute("aria-expanded", "false");
  toggle.setAttribute("aria-controls", diff.id);
  return group(
    "div",
    "goal-section-content",
    ...("withheld" in changedPaths
      ? [textElement("p", withheldText)]
      : [
          group(
            "ul",
            "goal-changed-files",
            ...paths.map((path) =>
              group(
                "li",
                "",
                textElement("code", path),
                textElement("span", changes.get(path) || "—", "meta"),
              ),
            ),
          ),
        ]),
    ...(proposal.humanReviewPaths?.length
      ? [
          facts([
            ["人の確認が必要なパス", reviewPathList(proposal.humanReviewPaths)],
          ]),
        ]
      : []),
    textElement(
      "p",
      verdict === "pass" ? "Reviewer: 指摘なし" : "Reviewer: 懸念あり",
      verdict === "pass" ? "meta" : "meta caution",
    ),
    ...(proposal.hostChecksPassed
      ? [
          textElement("p", "VM 検証に合格", "meta"),
          textElement("p", "ホスト検査に合格", "meta"),
        ]
      : []),
    ...(findings === null
      ? []
      : [
          group(
            "pre",
            "model-content proposal-text",
            modelAttribution(),
            document.createTextNode(
              typeof findings === "string" ? findings : withheldText,
            ),
          ),
        ]),
    toggle,
    diff,
  );
}

type GoalDecisionDisclosure = { id?: string; close?: () => void };

type Watch = (
  node: HTMLElement,
  ids: readonly string[],
  load?: () => void,
) => void;
type GoalLink = (
  id?: string | null,
  ref?: string | null,
  label?: string,
) => Node[];

function plannerAskBlock(
  ask: NonNullable<GoalDetail["plannerAsk"]>,
  inboxId?: string,
) {
  if ("withheld" in ask)
    return textElement(
      "p",
      "Planner の質問は認証情報の検査で非表示にしました。",
      "meta",
    );
  if ("unavailable" in ask)
    return textElement(
      "p",
      inboxId
        ? "Goal 詳細のメモ（plan-rationale）で Planner の質問を確認してください。"
        : "Planner の質問は下のメモ（plan-rationale）で確認してください。",
      "meta",
    );

  const excerpt = inboxId
    ? Array.from(ask.text).slice(0, 200).join("")
    : ask.text;
  const clipped = excerpt !== ask.text;
  const structured = ask.structured;
  return group(
    "div",
    "stack",
    textElement("strong", "Planner からの質問"),
    textElement("p", clipped ? `${excerpt}…` : excerpt, "planner-ask-text"),
    ...(clipped
      ? [
          detailFold("質問の全文を表示", `planner-ask:${inboxId}`, [
            textElement("p", ask.text, "planner-ask-text"),
          ]),
        ]
      : []),
    ...(structured
      ? [
          textElement("p", structured.question, "planner-ask-text"),
          ...(ask.criteria?.length
            ? [
                group(
                  "ul",
                  "stack",
                  ...ask.criteria.map(({ id, text }) =>
                    textElement("li", `${id} — ${text}`, "planner-ask-text"),
                  ),
                ),
                textElement(
                  "p",
                  "判断に条件 ID を書かない場合は、ここに表示した条件に対する判断として記録されます。",
                  "meta",
                ),
              ]
            : []),
          ...(!inboxId
            ? [
                group(
                  "ul",
                  "stack",
                  ...structured.options.map(({ label, text }) =>
                    textElement("li", `${label} — ${text}`, "planner-ask-text"),
                  ),
                ),
              ]
            : []),
          ...(structured.recommended
            ? [
                textElement(
                  "p",
                  `Planner のおすすめ: ${structured.recommended.label}${
                    inboxId
                      ? ` — ${
                          structured.options.find(
                            ({ label }) =>
                              label === structured.recommended?.label,
                          )?.text ?? ""
                        }`
                      : ""
                  }\n${structured.recommended.reason}`,
                  "planner-ask-text",
                ),
                textElement(
                  "p",
                  "おすすめは参考情報です。決めるのは人です。",
                  "meta",
                ),
              ]
            : []),
        ]
      : []),
  );
}

export function createInboxPanel(
  channel: Pick<WorkplaceChannel, "request">,
  refresh: (message?: string) => void,
  watch: Watch,
  unwatch: (root: HTMLElement) => void,
  onGoalApproved: (item: PanelInboxItem, ref: string) => void = () => {},
  openHostCheck?: (item: PanelInboxItem) => void,
  openTask?: (goalId: string, taskId: string, section?: "record") => void,
  planner?: {
    askFor: (item: PanelInboxItem) => GoalDetail["plannerAsk"];
    openEditor: (goalId: string) => void;
  },
  queue?: {
    root: HTMLElement;
    focusConcierge: () => void;
    allowHostChecks: () => boolean;
    waitingTasks: (item: PanelInboxItem) => number | undefined;
    presentation: (
      item: PanelInboxItem,
    ) => ReturnType<typeof decisionPresentation>;
    taskFor: (item: PanelInboxItem, taskId: string) => Promise<TaskDetail>;
    updateCounts: (human: PanelInboxItem[], ai: number) => void;
  },
) {
  const inbox = element("inbox-items");
  const batch = element("answer-batch");
  const results = element("answer-results");
  const evidence = queue && decisionEvidence(queue.root);
  const presentation = queue?.presentation ?? decisionPresentation;
  type Receipt = {
    item: PanelInboxItem;
    kind: string;
    question: DecisionQuestion;
    text: string;
    next: string;
  };
  const receipts = new Map<string, Receipt>();
  let lastHostCheckApproval: { identity: string; count: number } | undefined;
  type PendingAnswer = {
    rows: Receipt[];
    undo: () => void;
    sending: boolean;
  };
  const pendingAnswers = new Map<string, PendingAnswer>();
  let renderCurrent = () => {};
  let submissions = Promise.resolve();
  let keyboardCards: HTMLElement[] = [];
  let humanHistory = new Map<string, DecisionStreak>();
  const adoptedByType = new Map<string, AdoptedDecisionRule>();
  const chosen = new Map<string, string>();
  const cards = new Map<
    string,
    Map<
      string,
      {
        signature: string;
        node: HTMLElement;
        updateButtons: () => void;
        updateSelection?: () => void;
        askBack?: ReturnType<typeof decisionAskBack>;
      }
    >
  >();
  const expanded = new Set<string>();
  const openedSections = new Set<string>();
  const stale = new Map<string, string>();
  const stalePolicy = new Set<string>();
  const previews = new Map<
    string,
    { key: string; pending: Promise<ReviewableProposal> }
  >();
  let prefetch = Promise.resolve();
  let proposals: PanelInboxItem[] = [];
  let controls: (() => void)[] = [];
  let answering = false;
  let queueVisible = true;
  let cancelConfirmation: ((root?: HTMLElement) => void) | undefined;
  let previous = "";
  let revision = 0;

  const selection = textElement("span", "", "q");
  const clear = action(
    "選択を解除",
    "clear-selection",
    () => {
      cancelConfirmation?.();
      chosen.clear();
      updateControls();
      inbox.querySelector<HTMLElement>("input")?.focus();
    },
    "link",
  );
  const batchButton = action(
    "",
    "approve-batch",
    () => {
      const pinned = proposals.filter(
        (item) =>
          "answer" in item && chosen.get(item.answer.id) === item.answer.digest,
      );
      if (pinned.length >= 2)
        confirm(batch, pinned, "approve", batchButton, batchActions);
    },
    "btn primary",
  );
  const batchActions = group("div", "actions", selection, clear, batchButton);
  batch.append(batchActions);

  function focusCard(card: HTMLElement | undefined) {
    (card ?? element("tab-decisions")).focus();
  }

  function onDecisionKey(event: KeyboardEvent) {
    if (!queueVisible || ignoreDecisionKey(event)) return;
    const active = document.activeElement;
    const index = keyboardCards.findIndex((card) => card.contains(active));
    if (event.key === "j" || event.key === "k") {
      if (!keyboardCards.length) return;
      const step = event.key === "j" ? 1 : -1;
      const next =
        index < 0 && step < 0 ? keyboardCards.length - 1 : index + step;
      event.preventDefault();
      focusCard(
        keyboardCards[Math.max(0, Math.min(next, keyboardCards.length - 1))],
      );
      return;
    }
    const card =
      keyboardCards[index] ??
      (active === queue?.root || active === element("tab-decisions")
        ? keyboardCards[0]
        : undefined);
    if (!card) return;
    if (event.key === "Enter") {
      if (event.repeat) return;
      if (active !== card && active !== queue?.root) return;
      const details =
        card.querySelector<HTMLButtonElement>(".decision-details");
      if (!details) return;
      event.preventDefault();
      details.click();
    } else if (event.key === "y" || event.key === "n") {
      if (event.repeat) return;
      const id = card.dataset.decisionId;
      const key = event.key === "y" ? "approve" : "reject";
      const button = Array.from(
        card.querySelectorAll<HTMLButtonElement>("button"),
      ).find(
        (node) =>
          !node.disabled &&
          !node.closest("[hidden]") &&
          (node.dataset.focusKey === `${key}:${id}` ||
            node.dataset.decisionShortcut === event.key),
      );
      if (!button) return;
      if (key === "reject" && button.getAttribute("aria-expanded") === "true")
        return;
      event.preventDefault();
      button.click();
    }
  }
  queue?.root.addEventListener("keydown", onDecisionKey);
  if (queue)
    element("tab-decisions").addEventListener("keydown", onDecisionKey);

  function enqueueAnswer(apply: () => Promise<void>) {
    const result = submissions.then(apply);
    submissions = result.catch(() => {});
    return result;
  }

  // The host has no retract operation. Hold the write locally until undo expires.
  function stage(rows: Receipt[], apply: () => Promise<void>) {
    return new Promise<void>((resolve, reject) => {
      if (rows.some(({ item }) => pendingAnswers.has(item.id))) {
        resolve();
        return;
      }
      const index = keyboardCards.findIndex(
        ({ dataset }) => dataset.decisionId === rows[0]?.item.id,
      );
      const pending: PendingAnswer = {
        rows,
        undo() {
          if (pending.sending) return;
          clearTimeout(timer);
          finish();
          if (queueVisible)
            focusCard(
              keyboardCards.find(
                ({ dataset }) => dataset.decisionId === rows[0]?.item.id,
              ),
            );
          resolve();
        },
        sending: false,
      };
      function finish() {
        for (const { item } of rows) pendingAnswers.delete(item.id);
        revision++;
        renderCurrent();
      }
      const timer = setTimeout(() => {
        pending.sending = true;
        revision++;
        renderCurrent();
        void enqueueAnswer(async () => {
          try {
            await apply();
          } finally {
            finish();
          }
        }).then(resolve, reject);
      }, 10_000);
      for (const { item } of rows) {
        pendingAnswers.set(item.id, pending);
        if ("answer" in item) chosen.delete(item.answer.id);
      }
      evidence?.close(false);
      revision++;
      renderCurrent();
      if (queueVisible)
        focusCard(
          keyboardCards[index] ??
            keyboardCards.at(-1) ??
            inbox.querySelector<HTMLElement>(".decision-undo") ??
            undefined,
        );
    });
  }

  function updateControls() {
    for (const update of controls) update();
    batch.hidden = chosen.size < 2 || !queueVisible;
    clear.disabled = batchButton.disabled = answering;
    selection.textContent = `${chosen.size} 件を選択中`;
    batchButton.textContent = `${chosen.size} 件をまとめて承認`;
  }

  function preview(id: string, answer?: AnswerableProposal) {
    const key = JSON.stringify([
      answer?.digest,
      answer?.approve,
      answer?.reject,
      answer?.takeover,
    ]);
    const existing = previews.get(id);
    if (existing?.key === key) return existing.pending;
    const pending = channel
      .request("proposal.get", { id })
      .then((proposal) => {
        if (proposal.kind === "host-check") throw new Error("invalid-response");
        return proposal;
      })
      .catch((error: unknown) => {
        if (previews.get(id)?.pending === pending) previews.delete(id);
        throw error;
      });
    previews.set(id, { key, pending });
    return pending;
  }

  function staleAnswer(
    answer: AnswerableProposal,
    item: PanelInboxItem,
    policyChanged = false,
    compact?: GoalDecisionDisclosure,
  ) {
    const reopen = compact && compact.id !== item.id;
    if (!reopen && !policyChanged && stale.get(answer.id) === answer.digest)
      return;
    if (policyChanged) stalePolicy.add(item.id);
    else {
      stale.set(answer.id, answer.digest);
      stalePolicy.delete(item.id);
    }
    expanded.add(item.id);
    if (reopen) {
      compact.close?.();
      delete compact.close;
      compact.id = item.id;
      cards.get(item.id)?.delete("goal");
    }
    previews.delete(answer.id);
    revision++;
    refresh();
  }

  function invalidateProposal(item: PanelInboxItem, proposalId: string) {
    previews.delete(proposalId);
    cards.delete(item.id);
    revision++;
  }

  async function validate(answer: AnswerableProposal) {
    const proposal = await preview(answer.id, answer);
    if (proposal.digest !== answer.digest) throw new Error("stale-digest");
    if (proposal.status !== "pending") throw new Error("invalid-transition");
    if (proposalHasWithheld(proposal)) throw new Error("withheld");
    if (proposalHasCancelledDependency(proposal))
      throw new Error("goal-dependency-invalid");
    return proposal;
  }

  async function send(...args: Parameters<typeof sendNow>) {
    const [
      rows,
      decision,
      status,
      done,
      takeover,
      acknowledgeProtected,
      compact,
      response,
    ] = args;
    if (queue && !compact && (response || rows.length > 1)) {
      cancelConfirmation?.();
      try {
        await stage(
          rows.map((item) => {
            const { kind, question } = presentation(item);
            return {
              item,
              kind: response?.kind ?? kind,
              question: response?.question ?? question,
              text: response?.text ?? (decision === "reject" ? "却下" : "承認"),
              next: "",
            };
          }),
          () =>
            sendNow(
              rows,
              decision,
              status,
              () => {},
              takeover,
              acknowledgeProtected,
              compact,
              response,
            ),
        );
      } finally {
        done();
      }
    } else if (!rows.some(({ id }) => pendingAnswers.has(id)))
      await enqueueAnswer(() => sendNow(...args));
    else done();
  }

  async function sendNow(
    rows: PanelInboxItem[],
    decision: PanelAnswer["decision"],
    status: HTMLElement,
    done: () => void,
    takeover?: true,
    acknowledgeProtected?: string,
    compact?: GoalDecisionDisclosure,
    response?: {
      kind: string;
      question: DecisionQuestion;
      text: string;
      next: () => Promise<string> | string;
    },
  ) {
    if (answering) return;
    if (response && rows.some((item) => receipts.has(item.id))) return;
    if (
      rows.some(
        (item) => "answer" in item && item.answer.kind === "host-check",
      ) &&
      (decision === "approve" || rows.length !== 1)
    ) {
      status.replaceChildren(
        textElement("p", answerError("approval-forbidden"), "status-error"),
      );
      return;
    }
    answering = true;
    updateControls();
    const pinned = rows.flatMap((item) =>
      "answer" in item ? [{ item, answer: item.answer }] : [],
    );
    const answers = pinned.map(({ answer: { id, digest } }) => ({
      id,
      digest,
      decision,
      ...(takeover && { takeover }),
      ...(acknowledgeProtected && {
        acknowledgeProtected,
      }),
    }));
    function report(code: string) {
      const message = textElement("p", answerError(code), "status-error");
      status.append(message);
      if (status !== results)
        results.append(textElement("p", answerError(code), "status-error"));
    }
    results.replaceChildren();
    status.replaceChildren();
    try {
      const outcomes =
        answers.length === 1 && answers[0]
          ? [await channel.request("proposal.answer", answers[0])]
          : await channel.request("proposal.answerMany", { answers });
      for (const outcome of outcomes) {
        const match = pinned.find(({ answer }) => answer.id === outcome.id);
        if (!match) continue;
        const { item, answer } = match;
        if ("error" in outcome) {
          if (
            outcome.error.code === "stale-digest" ||
            outcome.error.code === "stale-policy"
          )
            staleAnswer(
              answer,
              item,
              outcome.error.code === "stale-policy",
              compact,
            );
          if (outcome.error.code === "goal-dependency-invalid")
            invalidateProposal(item, answer.id);
          report(outcome.error.code);
          continue;
        }
        previews.delete(answer.id);
        if (response)
          record(
            item,
            response.kind,
            response.question,
            response.text,
            await response.next(),
          );
        else if (queue && rows.length > 1) {
          const { kind, question } = presentation(item);
          record(item, kind, question, "承認", "承認後の処理に進みます。");
        }
        if (decision === "approve" && answer.kind === "goal") {
          try {
            const approved = await channel.request("proposal.get", {
              id: answer.id,
            });
            if (
              approved.kind !== "goal" ||
              approved.status !== "approved" ||
              !approved.goalRef
            )
              throw new Error("invalid-response");
            onGoalApproved(item, approved.goalRef);
          } catch {
            results.append(
              textElement(
                "p",
                "承認を記録しました。Goal の参照を取得できませんでした。",
                "notice",
              ),
            );
          }
        } else {
          results.append(
            textElement(
              "p",
              `${item.subject.ref ? `${item.subject.ref} の` : ""}${decision === "approve" ? "承認" : "却下"}を記録しました。`,
              "notice",
            ),
          );
        }
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : "write-failed";
      if (code === "stale-digest" || code === "stale-policy")
        for (const { answer, item } of pinned)
          staleAnswer(answer, item, code === "stale-policy", compact);
      if (code === "goal-dependency-invalid")
        for (const { item, answer } of pinned)
          invalidateProposal(item, answer.id);
      report(code);
    } finally {
      for (const { id } of answers) chosen.delete(id);
      answering = false;
      done();
      updateControls();
      refresh();
    }
  }

  function confirm(
    container: HTMLElement,
    pinned: PanelInboxItem[],
    decision: PanelAnswer["decision"] | "takeover",
    trigger: HTMLElement,
    actions: HTMLElement,
    status = results,
    compact?: GoalDecisionDisclosure,
    response?: Parameters<typeof send>[7],
  ) {
    if (answering) return;
    cancelConfirmation?.();
    const answers = pinned.flatMap((item) =>
      "answer" in item ? [item.answer] : [],
    );
    const first = answers[0];
    const integration = first?.kind === "integration";
    const reject = decision === "reject";
    const takeover = decision === "takeover";
    const rejectOnly = reject || (takeover && first?.approve);
    const title = first?.title ?? pinned[0]?.modelText ?? "提案";
    const message = takeover
      ? `「${title}」に AI の代わりに回答します。`
      : reject
        ? `「${title}」を却下します。`
        : pinned.length > 1
          ? `${pinned.length} 件を承認します。`
          : `「${title}」を${integration ? "統合" : "承認"}します。`;
    const msg = textElement("bdi", message, "q");
    const protectedEvidence = group("div", "stack");
    protectedEvidence.hidden = true;
    let acknowledgeProtected: string | undefined;
    const cancel = action("戻る", "cancel-answer", () => {
      close();
      trigger.focus();
    });
    const approval =
      integration && pinned.length === 1 ? "承認して統合を確定" : "承認を確定";
    const submit = submitButton(rejectOnly ? "reject" : "approve");
    const decline =
      takeover && !rejectOnly && !first?.reject
        ? submitButton("reject")
        : undefined;
    function submitButton(answer: PanelAnswer["decision"]) {
      const button = action(
        answer === "reject" ? "却下を確定" : approval,
        takeover ? `submit-takeover:${answer}` : "submit-answer",
        () => {
          if (button.disabled || cancelConfirmation !== close || answering)
            return;
          submit.disabled = cancel.disabled = true;
          if (decline) decline.disabled = true;
          void send(
            pinned,
            answer,
            status,
            () => {
              if (cancelConfirmation === close) {
                close();
                trigger.focus({ preventScroll: true });
              }
            },
            takeover ? true : undefined,
            acknowledgeProtected,
            compact,
            response,
          );
        },
        answer === "reject" ? "btn danger" : "btn primary",
      );
      return button;
    }
    const strip = group(
      "div",
      rejectOnly ? "confirm reject" : "confirm",
      msg,
      protectedEvidence,
      cancel,
      ...(decline ? [decline] : []),
      submit,
    );
    strip.setAttribute("role", "group");
    strip.setAttribute("aria-label", "回答の確認");
    actions.hidden = true;
    container.append(strip);
    cancelConfirmation = close;
    cancel.focus();

    function close(root?: HTMLElement) {
      if (root && !root.contains(strip)) return;
      strip.remove();
      actions.hidden = false;
      if (cancelConfirmation === close) cancelConfirmation = undefined;
    }

    if (!rejectOnly) {
      submit.disabled = true;
      void Promise.all(
        pinned.map(async (item) => {
          if (!("answer" in item)) return "提案を取得できませんでした。";
          const { answer } = item;
          try {
            const proposal = await validate(answer);
            return {
              masked: Boolean(proposal.maskedFields?.length),
              ...(proposal.kind === "integration" && {
                protectedPaths: proposal.protectedPaths,
                protectedDigest: proposal.protectedDigest,
              }),
            };
          } catch (error) {
            const code = error instanceof Error ? error.message : "read-failed";
            if (code === "stale-digest")
              staleAnswer(answer, item, false, compact);
            if (code === "invalid-transition") refresh();
            return code === "withheld"
              ? withheldApproval
              : code === "stale-digest" ||
                  code === "invalid-transition" ||
                  code === "goal-dependency-invalid"
                ? answerError(code)
                : "提案の詳細を取得できませんでした。";
          }
        }),
      ).then((messages) => {
        if (cancelConfirmation !== close) return;
        const errors = [
          ...new Set(messages.filter((result) => typeof result === "string")),
        ];
        if (
          messages.some((result) => typeof result === "object" && result.masked)
        )
          msg.textContent = `${message} 伏せ字を含む提案があります。`;
        const protectedPaths = messages.flatMap((result) =>
          typeof result === "object" ? (result.protectedPaths ?? []) : [],
        );
        if (protectedPaths.length) {
          if (pinned.length === 1) {
            const result = messages[0];
            if (typeof result === "object")
              acknowledgeProtected = result.protectedDigest;
            protectedEvidence.hidden = false;
            protectedEvidence.replaceChildren(
              textElement(
                "p",
                "保護対象の変更を確認し、承認して統合を確定します。",
              ),
              facts([["確認するパス", reviewPathList(protectedPaths)]]),
            );
            submit.textContent = "パスを確認して統合を確定";
          } else {
            errors.push(
              "人の確認が必要なパスを含む提案は個別に承認してください。",
            );
          }
        }
        status.replaceChildren(
          ...errors.map((error) => textElement("p", error, "warning")),
        );
        submit.disabled = errors.length > 0;
        submit.hidden = errors.includes(withheldApproval);
      });
    }
  }

  function decisionHeading(
    item: PanelInboxItem,
    kind: string,
    answered = false,
    questionStatus?: HTMLElement,
  ) {
    const glyph =
      kind === "承認 · 範囲"
        ? "plus"
        : kind.startsWith("質問")
          ? "checklist"
          : kind === "レビュー"
            ? "merge"
            : kind === "承認 · ホストの検査"
              ? "approved"
              : "person";
    const since = item.at ? Date.parse(item.at) : NaN;
    const clock =
      !answered && Number.isFinite(since)
        ? visual(
            "clock",
            "",
            "meta",
            textElement("span", "", "decision-duration"),
          )
        : undefined;
    if (clock) {
      clock.dataset.decisionSince = String(since);
      updateWait(clock);
    }
    const count = queue?.waitingTasks(item);
    return group(
      "div",
      "card-top",
      visual(
        glyph,
        kind,
        answered ? "status-text done" : "status-text attention",
        kind,
      ),
      ...(questionStatus ? [questionStatus] : []),
      ...refNodes(decisionTarget(item)),
      ...(answered
        ? []
        : [
            textElement(
              "span",
              count === undefined ? "待ち件数 —" : `待ち ${count} 件`,
              "meta",
            ),
            clock ?? textElement("span", "待ち時間 —", "meta"),
          ]),
      ...(item.at
        ? [textElement("span", `最新 ${formatTimestamp(item.at)}`, "meta")]
        : []),
    );
  }

  function updateWait(clock: HTMLElement) {
    const wait = executionDuration(
      Math.max(0, Date.now() - Number(clock.dataset.decisionSince)),
    );
    const duration = clock.querySelector(".decision-duration");
    if (duration?.textContent === wait) return;
    if (duration) duration.textContent = wait;
    clock.title = `待ち時間 ${wait}`;
    clock.setAttribute("aria-label", clock.title);
  }

  function previousDecision(kind: string) {
    return [...receipts.values()]
      .reverse()
      .find((receipt) => receipt.kind === kind);
  }

  function record(
    item: PanelInboxItem,
    kind: string,
    question: DecisionQuestion,
    text: string,
    next: string,
  ) {
    if (!queue) return;
    receipts.set(item.id, { item, kind, question, text, next });
    for (const node of inbox.querySelectorAll<HTMLElement>(
      ".decision-previous",
    )) {
      if (node.dataset.decisionKind !== kind) continue;
      node.textContent = node.title = `前回 · ${text}`;
      node.hidden = false;
    }
    revision++;
  }

  function evidenceButton(
    item: PanelInboxItem,
    question: DecisionQuestion,
    kind: string,
    label: string,
    content: HTMLElement,
    answers: HTMLElement,
    load?: () => void,
    decisionType?: DecisionType,
    openDiff?: boolean,
  ) {
    const button = action(
      label,
      `${openDiff ? "diff" : "detail"}:${item.id}`,
      () => {
        load?.();
        const previous = decisionType ? undefined : previousDecision(kind);
        const typedPrevious = decisionType && humanHistory.get(decisionType);
        const full = group("div", "stack", content);
        if (!decisionNumber(item.subject))
          full.append(facts([["内部 ID", decisionRef(item)]]));
        if (typedPrevious)
          full.append(
            facts([
              ["同じ型の前回の回答", humanDecisionDetail(typedPrevious.answer)],
            ]),
          );
        if (previous)
          full.append(
            facts([
              ["同じ型の前回の回答", previous.text],
              ["次の動き", previous.next],
            ]),
          );
        evidence?.toggle(button, decisionTitleParts(question), full, answers);
        if (openDiff && button.getAttribute("aria-expanded") === "true") {
          const viewer =
            content.querySelector<HTMLDetailsElement>(".diff-viewer");
          if (viewer) {
            viewer.open = true;
            viewer.scrollIntoView?.({ block: "start" });
          }
        }
      },
      openDiff ? "link" : "link decision-details",
    );
    button.setAttribute("aria-controls", "decision-evidence");
    button.setAttribute("aria-expanded", "false");
    return button;
  }

  function decisionFooter(
    item: PanelInboxItem,
    question: DecisionQuestion,
    ...links: HTMLElement[]
  ) {
    return decisionConsult(item, question, false, ...links);
  }

  function decisionConsult(
    item: PanelInboxItem,
    question: DecisionQuestion,
    answered: boolean,
    ...links: HTMLElement[]
  ) {
    const status = textElement("p", "", "meta decision-event");
    status.setAttribute("role", "status");
    const consult = draftButton(
      channel,
      answered ? "指示を足す" : "Concierge に相談",
      `${answered ? "decision-follow-up" : "decision-consult"}:${item.id}`,
      answered
        ? `${decisionRef(item)}「${decisionQuestionText(question)}」への追加の指示です。\n`
        : `${item.subject.ref ?? ""}「${decisionQuestionText(question)}」の判断に必要な材料を整理してください。`,
      status,
      (queued) => {
        if (!queued) queue?.focusConcierge();
      },
      "Concierge に下書きを入れました。送るまで何も起きません。",
      true,
    );
    if (answered) consult.className = "btn primary";
    return group(
      "div",
      "stack",
      group("div", "actions", ...links, consult),
      status,
    );
  }

  function decisionFields(item: PanelInboxItem, ...optional: Node[]) {
    return group(
      "div",
      "stack decision-fields",
      facts([
        [
          "止まる",
          item.decisionCard?.stops ??
            (item.subject.taskId
              ? "Task の次の工程"
              : item.subject.goalId
                ? "Goal の次の工程"
                : "承認後の処理"),
        ],
      ]),
      ...optional,
    );
  }

  function decisionLinks(
    item: PanelInboxItem,
    goalLink: GoalLink,
    diff?: HTMLElement,
    publish = "pullRequest" in item ? item.pullRequest.publish : item,
  ) {
    const { goalId, goalRef, taskId } = item.subject;
    const task =
      openTask && goalId && taskId
        ? action(
            "⧉ Task",
            `decision-task:${item.id}`,
            () => openTask(goalId, taskId),
            "link",
          )
        : undefined;
    const recordLink =
      openTask && goalId && taskId
        ? action(
            "≡ 記録",
            `decision-record:${item.id}`,
            () => openTask(goalId, taskId, "record"),
            "link",
          )
        : undefined;
    const pr = goalPrLink(publish, "↗ PR");
    return group(
      "div",
      "rowline decision-links",
      ...(task ? [task] : []),
      ...goalLink(goalId, goalRef, "◎ Goal"),
      ...(diff ? [diff] : []),
      ...(pr ? [pr] : []),
      ...(recordLink ? [recordLink] : []),
    );
  }

  function composeDecisionCard(
    row: HTMLElement,
    heading: HTMLElement,
    fields: HTMLElement,
    operations: HTMLElement,
    links: HTMLElement,
    details: HTMLElement,
  ) {
    row.replaceChildren(heading, fields, operations, links, details);
  }

  function updateHumanDecisionChip(node: HTMLElement) {
    const type = node.dataset.decisionType ?? "";
    const previous = humanHistory.get(type);
    const rule = adoptedByType.get(type);
    const entries = [
      ...(previous
        ? [`${humanDecisionLabel(previous.answer)} ×${previous.count}`]
        : []),
      ...(rule ? [decisionRuleAdoption(rule)] : []),
    ];
    node.hidden = !entries.length;
    node.textContent = entries.length ? `前回：${entries.join(" · ")}` : "";
    node.title = previous
      ? humanDecisionDetail(previous.answer)
      : node.textContent;
  }

  function previousDecisionChip(kind: string, decisionType?: DecisionType) {
    if (decisionType) {
      const node = textElement("span", "", "chip neutral decision-previous");
      node.dataset.decisionType = decisionType;
      updateHumanDecisionChip(node);
      return node;
    }
    const previous = previousDecision(kind);
    const node = textElement(
      "span",
      previous ? `前回 · ${previous.text}` : "",
      "chip neutral decision-previous",
    );
    node.dataset.decisionKind = kind;
    node.hidden = !previous;
    if (previous) node.title = node.textContent;
    return node;
  }

  function hostCheckPrevious(item: PanelInboxItem, identity?: string) {
    const count = Math.max(
      item.hostCheckApprovalCount ?? 1,
      identity && lastHostCheckApproval?.identity === identity
        ? lastHostCheckApproval.count + 1
        : 1,
    );
    return {
      count,
      field:
        count > 1
          ? facts([
              ["前回", `同じ承認 ${count} 回目 · ルールにすれば次から来ない`],
            ])
          : undefined,
    };
  }

  async function draftDestination(
    question: DecisionQuestion,
    destination: string,
  ) {
    if (destination === "止めておく") return "作業は保留のままです。";
    try {
      const result = await channel.request("concierge.draft", {
        text: `「${decisionQuestionText(question)}」への回答は「${destination}」です。次の作業案を整理してください。`,
      });
      return result?.queued
        ? "Concierge の起動後に下書きを入れます。"
        : "Concierge の下書きを用意しました。";
    } catch {
      return "Concierge の下書きを用意できませんでした。「Concierge に相談」からもう一度頼めます。";
    }
  }

  function declineDecision(
    item: PanelInboxItem,
    label: string,
    send: (destination: string) => Promise<void>,
    options = [
      { text: "やり直す" },
      { text: "分ける" },
      { text: "止めておく" },
    ],
  ) {
    const choices = decisionChoices(
      `destination:${item.id}`,
      "却下した後の行き先",
      options,
      "この行き先で送る",
      send,
    );
    choices.hidden = true;
    const button = action(label, `reject:${item.id}`, () => {
      if (button.disabled) return;
      choices.hidden = !choices.hidden;
      button.setAttribute("aria-expanded", String(!choices.hidden));
      if (!choices.hidden) choices.querySelector("input")?.focus();
    });
    button.className += " decision-decline";
    choices.id = `destination-${item.id}`;
    button.setAttribute("aria-controls", choices.id);
    button.setAttribute("aria-expanded", "false");
    return { button, choices };
  }

  function workflowDecision(
    item: PanelInboxItem,
    goalLink: GoalLink,
    ask: GoalDetail["plannerAsk"],
    askBack: ReturnType<typeof decisionAskBack>,
  ) {
    const { goalId, taskId } = item.subject;
    const { kind, question } = presentation(item);
    let decisionType =
      ask && "text" in ask ? ask.structured?.card?.type : undefined;
    const row = group("li", "card stack decision-card");
    const heading = group("div", "stack decision-heading");
    const l0 = group("div", "stack");
    const askBackFallback = group(
      "div",
      "stack decision-ask-back-fallback",
      ...(askBack ? [askBack.trigger, askBack.content] : []),
    );
    const destinationStatus = textElement("p", "", "meta decision-event");
    destinationStatus.setAttribute("role", "status");
    const l1 = group("div", "stack");
    const full = group(
      "div",
      "stack",
      textElement("p", item.workplaceNext ?? item.next),
    );
    const details = group("div", "stack");
    const evidenceContent = group("div", "stack", l1, full);
    const fields = decisionFields(item);
    const summary = group("div", "stack");
    const previousField = group("div", "stack");
    fields.append(summary, previousField);
    const other = group("div", "stack");
    const plannerOperations = group("div", "actions decision-planner-actions");
    const operations = group(
      "div",
      "stack",
      l0,
      askBackFallback,
      destinationStatus,
      plannerOperations,
      other,
    );
    const pr = "pullRequest" in item ? item.pullRequest.publish : item;
    const diff = prFilesLink(pr, "± 差分");
    const localDiff = group("div", "");
    localDiff.hidden = true;
    const links = decisionLinks(item, goalLink, diff ?? localDiff, pr);
    composeDecisionCard(row, heading, fields, operations, links, details);
    function updateHeading() {
      const open = evidenceButton(
        item,
        question,
        kind,
        "▸ 詳しく",
        evidenceContent,
        row,
        undefined,
        decisionType,
      );
      heading.replaceChildren(
        decisionHeading(item, kind, false, askBack?.badge),
        decisionTitle(question),
      );
      previousField.replaceChildren(
        ...(kind === "承認 · ホストの検査" || item.decisionCard
          ? []
          : [previousDecisionChip(kind, decisionType)]),
      );
      if (!diff && full.querySelector(".diff-viewer")) {
        localDiff.replaceChildren(
          evidenceButton(
            item,
            question,
            kind,
            "± 差分",
            evidenceContent,
            row,
            undefined,
            decisionType,
            true,
          ),
        );
        localDiff.hidden = false;
      }
      other.replaceChildren(decisionConsult(item, question, false));
      details.replaceChildren(open);
      evidence?.reconcile(inbox);
    }
    updateHeading();

    const data = item.decisionCard;
    if (data) {
      const reason = escapeTerminalControls(data.reason);
      summary.append(facts([["理由", reason]]));
      const note = textElement("p", "操作は見本です。", "meta");
      other.replaceChildren();
      if (data.kind === "human-only") {
        const done = action(
          "済んだ",
          `example-answer:${item.id}:send`,
          () => {},
          "btn primary",
        );
        done.disabled = true;
        summary.append(facts([["何を", escapeTerminalControls(data.work)]]));
        full.replaceChildren(
          textElement(
            "p",
            data.instructions
              .split("\n")
              .map(escapeTerminalControls)
              .join("\n"),
            "proposal-text",
          ),
        );
        l0.append(
          group(
            "div",
            "actions",
            done,
            action("手順を開く", `instructions:${item.id}`, () =>
              details.querySelector("button")?.click(),
            ),
          ),
          note,
        );
      } else {
        if (data.kind === "limit-approval")
          summary.append(facts([["上限", escapeTerminalControls(data.limit)]]));
        l0.append(
          decisionChoices(
            `example-answer:${item.id}`,
            "作業の進め方",
            data.options,
            data.kind === "limit-approval" ? "この案を承認" : "この方法を選ぶ",
            undefined,
          ),
          note,
        );
        full.replaceChildren(textElement("p", item.workplaceNext ?? item.next));
      }
      return row;
    }

    function accepted(text: string, next: string) {
      record(item, kind, question, text, next);
      refresh();
    }

    function submit(text: string, apply: () => Promise<void>) {
      return stage([{ item, kind, question, text, next: "" }], apply);
    }

    async function showWaitingDestination(destination: string) {
      const next = await draftDestination(question, destination);
      destinationStatus.textContent = `「${destination}」を受け付けました。 ${next} ホストでは引き続き判断待ちです。`;
    }

    function keepWaiting(destination: string) {
      return submit(destination, () => showWaitingDestination(destination));
    }

    function questionGuidance(next: string) {
      return textElement(
        "p",
        askBack
          ? `${next} 分からなければ「分からない」で AI に聞き返せます。`
          : next,
      );
    }
    function answerQuestion(
      label: string,
      options: DecisionOption[],
      submitLabel: string,
      send: (text: string, index: number) => Promise<void>,
      pills = false,
    ) {
      l0.replaceChildren(
        questionGuidance(
          options.length
            ? "選択肢を選んで送ります。"
            : "答えを入力して送ります。",
        ),
        decisionChoices(
          `answer:${item.id}`,
          label,
          options,
          submitLabel,
          send,
          pills,
          askBack,
        ),
      );
    }
    function yesNo(
      yes: string | ReturnType<typeof scopePathChoices>,
      no: string,
      approve: (text: string) => Promise<void>,
      reject: (destination: string) => Promise<void>,
      blocked?: string,
      alternate?: { label: string; key: string; send: () => Promise<void> },
    ) {
      const feedback = textElement("p", "", "status-error decision-event");
      feedback.setAttribute("role", "status");
      let sending = false;
      const scope = typeof yes === "string" ? undefined : yes;
      function update() {
        yesButton.textContent =
          typeof yes === "string"
            ? yes
            : yes.count
              ? `${yes.count} 件足す`
              : "1 件以上選ぶ";
        yesButton.disabled = sending || Boolean(blocked) || scope?.count === 0;
        decline.button.disabled = sending;
        if (alternative) alternative.disabled = sending;
        scope?.setDisabled(sending);
      }
      const send = async (apply: () => Promise<void>) => {
        if (sending) return;
        sending = true;
        update();
        feedback.textContent = "";
        try {
          await apply();
        } finally {
          sending = false;
          update();
        }
      };
      function apply(operation: () => Promise<void>) {
        void send(operation).catch((error: unknown) => {
          feedback.textContent = answerError(
            error instanceof Error ? error.message : "write-failed",
          );
        });
      }
      const yesButton = action(
        "",
        `approve:${item.id}`,
        () => {
          if (yesButton.disabled) return;
          const text = scope?.answer() ?? yesButton.textContent;
          apply(() => submit(text, () => approve(text)));
        },
        "btn primary",
      );
      const alternative =
        alternate &&
        action(alternate.label, alternate.key, () =>
          apply(() => submit(alternate.label, alternate.send)),
        );
      const decline = declineDecision(item, no, (destination) =>
        send(() => reject(destination)),
      );
      if (scope && askBack) askBack.trigger.className = "btn secondary";
      l0.replaceChildren(
        ...(scope
          ? [
              questionGuidance(
                "追加するパスを選び、追加するかどうかを決めます。",
              ),
              scope.chips,
            ]
          : []),
        group(
          "div",
          "actions",
          yesButton,
          decline.button,
          ...(alternative ? [alternative] : []),
          ...(scope && askBack ? [askBack.trigger] : []),
        ),
        ...(scope && askBack ? [askBack.content] : []),
        decline.choices,
        ...(blocked ? [textElement("p", blocked, "meta")] : []),
        feedback,
      );
      update();
      return update;
    }

    function scopeDecision(
      paths: readonly string[],
      humanReviewPaths: readonly string[],
      points: readonly string[],
      save: (text: string) => Promise<void>,
      target: ScopeDecisionTarget,
    ) {
      const scope = scopePathChoices(item.id, paths, humanReviewPaths, () =>
        update(),
      );
      l1.append(
        group(
          "div",
          "stack",
          scope.tree,
          ...points.map((point) =>
            textElement("p", escapeTerminalControls(point)),
          ),
        ),
      );
      const update = yesNo(scope, "追加しない…", save, (destination) =>
        submit(destination, async () => {
          await channel.request("decision.declineScope", {
            target,
            destination,
          });
          await showWaitingDestination(destination);
          refresh();
        }),
      );
    }

    if ("pullRequest" in item) {
      const { publish, actions } = item.pullRequest;
      summary.append(
        facts([["変更", prDiff(publish)]]),
        facts([
          [
            "理由",
            group(
              "div",
              "rowline pr-facts",
              prCheckCounts(publish),
              prReview(publish),
              ...prWarnings(publish),
            ),
          ],
        ]),
      );
      const diffLink = prFilesLink(publish);
      full.append(
        textElement("p", `PR #${publish.prNumber}`, "meta"),
        prDetailFacts(publish),
        ...(diffLink ? [diffLink] : []),
        ...prActionWarning(publish),
        ...(publish.humanReviewPaths?.length
          ? [
              facts([
                [
                  "人の確認が必要なパス",
                  reviewPathList(publish.humanReviewPaths),
                ],
              ]),
            ]
          : []),
      );
      const no = declineDecision(item, "マージしない…", keepWaiting);
      l0.append(
        group(
          "div",
          "actions",
          prControls(
            channel,
            goalId!,
            publish,
            actions,
            "card",
            refresh,
            undefined,
            accepted,
            submit,
          ),
          no.button,
        ),
        no.choices,
      );
      return row;
    }

    if (ask) {
      full.replaceChildren(plannerAskBlock(ask));
      if (!("text" in ask)) l0.append(plannerAskBlock(ask, item.id));
      if (planner && goalId)
        plannerOperations.append(
          action(
            "判断をメモに書く",
            `planner-decision:${item.id}`,
            () => planner.openEditor(goalId),
            "link",
          ),
        );
      if (goalId && "text" in ask) {
        const { structured, invocationId, holdEventId, noteVersion } = ask;
        const card = structured?.card;
        if (structured?.recommended)
          summary.append(
            facts([
              ["推奨", escapeTerminalControls(structured.recommended.label)],
            ]),
          );
        const save = async (
          text: string,
          change: "specification" | "scope",
          selectedLabel?: string | null,
        ) => {
          if (change === "scope" && text.length > 8192)
            throw new Error("scope-answer-too-large");
          const goal = await channel.request("goal.get", { id: goalId });
          if (goal.status !== "active" || !goal.goalNote)
            throw new Error("Goal のメモを取得できませんでした。");
          const current = goal.plannerAsk;
          if (
            !current ||
            !("text" in current) ||
            current.invocationId !== invocationId ||
            current.holdEventId !== holdEventId ||
            current.noteVersion !== noteVersion
          )
            throw new Error(
              "質問が更新されました。最新の質問を確認してください。",
            );
          await channel.request("goal.editNote", {
            id: goalId,
            version: goal.goalNote.version,
            edit: { text, change },
            ...(structured && {
              answeredAsk: { invocationId, holdEventId, noteVersion },
            }),
            ...(selectedLabel !== undefined && { selectedLabel }),
          });
          accepted(text, "判断を Goal のメモに記録しました。");
        };
        if (card?.type === "scope-add" && card.paths) {
          scopeDecision(
            card.paths,
            ask.humanReviewPaths ?? [],
            card.points,
            (text) => save(text, "scope"),
            {
              kind: "goal",
              id: goalId,
              invocationId,
              holdEventId,
              noteVersion,
            },
          );
          return row;
        }
        const suggested = structured?.recommended;
        if (suggested)
          heading.append(chip(`✦ おすすめ · ${suggested.label}`, "neutral"));
        const points = [
          ...(card?.points.map((point) => textElement("p", point)) ?? []),
          ...(suggested ? [textElement("p", suggested.reason, "muted")] : []),
          ...(ask.criteria?.map(({ id, text }) =>
            textElement("p", `${id} · ${text}`),
          ) ?? []),
        ];
        if (points.length) l1.append(group("div", "stack", ...points));
        const options =
          structured?.options.map(({ label, text }) => {
            const result = card?.options.find(
              (option) => option.label === label,
            )?.outcome;
            return {
              text: `${label}: ${text}`,
              recommended: label === suggested?.label,
              ...(result && { result }),
            };
          }) ?? legacyDecisionOptions(ask.text);
        answerQuestion(
          "仕様の答え",
          options,
          "Goal のメモに記録して計画を続ける",
          (text, index) =>
            submit(text, () =>
              save(
                text,
                "specification",
                card ? (structured?.options[index]?.label ?? null) : undefined,
              ),
            ),
        );
      }
      return row;
    }

    if ("answer" in item && item.answer.kind === "host-check") {
      const expected = item.answer;
      summary.append(
        facts([["理由", "ホストで検査を実行する前に承認が必要です。"]]),
      );
      l0.append(textElement("p", "検査の内容を読み込み中…", "meta"));
      void channel
        .request("proposal.get", { id: expected.id })
        .then((proposal) => {
          if (
            proposal.kind !== "host-check" ||
            proposal.id !== expected.id ||
            proposal.digest !== expected.digest ||
            proposal.status !== "pending"
          )
            throw new Error("stale-digest");
          const identity = JSON.stringify(
            proposal.checks
              .map(({ name, declarationDigest }) => [name, declarationDigest])
              .sort(),
          );
          const previous = hostCheckPrevious(item, identity);
          summary.append(
            facts([
              ["何を", proposal.checks.map(({ name }) => name).join("、")],
            ]),
          );
          const form = hostCheckDecision(
            channel,
            proposal,
            proposal.title ?? decisionQuestionText(question),
            () => inbox.contains(row) || pendingAnswers.has(item.id),
            queue?.allowHostChecks() === true,
            async (params) => {
              if (params.decision === "reject") {
                await channel.request("proposal.answer", params);
                lastHostCheckApproval = undefined;
                return;
              }
              const text = params.integrateOnPass
                ? "検査を承認し、合格後に統合"
                : "検査を承認";
              await submit(text, async () => {
                await channel.request("proposal.answer", params);
                lastHostCheckApproval = {
                  identity,
                  count: hostCheckPrevious(item, identity).count,
                };
                accepted(text, "ホストで検査を実行します。");
              });
            },
            true,
          );
          const decline = declineDecision(item, "実行しない…", (value) =>
            submit(`却下 · ${value}`, async () => {
              await form.reject();
              accepted(
                `却下 · ${value}`,
                await draftDestination(question, value),
              );
            }),
          );
          form.actions.append(decline.button);
          l0.replaceChildren(form.controls, decline.choices);
          full.replaceChildren(...form.contents);
          updateHeading();
          if (previous.field) previousField.replaceChildren(previous.field);
          l1.append(
            group(
              "div",
              "stack",
              facts([
                ["検査", proposal.checks.map(({ name }) => name).join("、")],
                ["変更規模", textElement("pre", proposal.diffStat.trim())],
              ]),
            ),
          );
          form.update();
        })
        .catch((error: unknown) => {
          l0.replaceChildren(
            textElement(
              "p",
              error instanceof Error && error.message === "stale-digest"
                ? answerError("stale-digest")
                : "検査の詳細を取得できませんでした。",
              "warning",
            ),
          );
        });
      return row;
    }

    if (item.kind === "goal-dependency-cancelled" && goalId) {
      void channel
        .request("goal.get", { id: goalId })
        .then((goal) => {
          const dependencies =
            goal.nextAction?.kind === "dependency-cancelled"
              ? goal.nextAction.dependencies
              : [];
          const dependency = dependencies.find(
            ({ id }) => item.id === `goal-dependency-cancelled:${goalId}:${id}`,
          );
          if (!dependency) return;
          l1.append(
            group(
              "div",
              "stack",
              textElement("p", `依存先 ${dependency.ref} は取り消されました。`),
            ),
          );
          l0.append(
            goalDependencyReleaseAction(
              channel,
              goal,
              dependency,
              (message) => refresh(message),
              (apply) =>
                submit(`${dependency.ref} への依存を解除`, async () => {
                  await apply();
                  accepted(
                    `${dependency.ref} への依存を解除`,
                    "残りの条件がそろったら Task の計画・実行に進みます。",
                  );
                }),
            ),
          );
        })
        .catch(() => {
          l0.replaceChildren(
            textElement(
              "p",
              "Goal の依存関係を取得できませんでした。",
              "warning",
            ),
          );
        });
      return row;
    }

    if (!taskId || !item.kind.startsWith("task-v2-")) {
      if (item.next.startsWith("agent-bootstrap ")) {
        const command = commandControls(
          item.next,
          "CLI コマンドをコピー",
          `copy:${item.id}`,
          true,
        );
        if (item.kind === "secret-test-required")
          command.copy.className = "btn primary";
        l0.append(command.text, command.copy, command.status);
      }
      return row;
    }
    l0.append(textElement("p", "Task の情報を読み込み中…", "meta"));
    void queue!
      .taskFor(item, taskId)
      .then((task) => {
        const workflow = task.workflow;
        const pending = workflow?.question;
        const guidance = item.workplaceNext ?? item.next;
        l0.replaceChildren(textElement("p", guidance, "meta"));
        if (!workflow) return;
        const { revision, merge } = workflow;
        if (item.id !== `${item.kind}:${taskId}:${revision}`) {
          l0.replaceChildren(
            textElement("p", answerError("stale-digest"), "warning"),
          );
          return;
        }
        if (
          item.kind === "task-v2-held" &&
          pending?.pending &&
          pending.canAnswer
        ) {
          const card = pending.card;
          decisionType = card?.type;
          updateHeading();
          if (pending.escalation)
            summary.append(
              facts([["理由", escapeTerminalControls(pending.escalation)]]),
            );
          if (card?.recommended)
            summary.append(
              facts([["推奨", escapeTerminalControls(card.recommended)]]),
            );
          full.replaceChildren(
            ...(card
              ? [textElement("p", escapeTerminalControls(card.question))]
              : []),
            textElement(
              "pre",
              escapeTerminalControls(
                pending.text ?? "質問の本文は利用できません。",
              ),
            ),
            ...(pending.evidence
              ? [
                  facts([
                    [
                      "根拠",
                      textElement(
                        "pre",
                        escapeTerminalControls(pending.evidence),
                      ),
                    ],
                  ]),
                ]
              : []),
            ...(pending.escalation
              ? [
                  facts([
                    [
                      "Operator に回した理由",
                      textElement(
                        "pre",
                        escapeTerminalControls(pending.escalation),
                      ),
                    ],
                  ]),
                ]
              : []),
          );
          const save = async (text: string, selectedLabel?: string | null) => {
            await channel.request("task.answerQuestion", {
              id: task.id,
              revision,
              questionId: pending.id,
              text,
              ...(selectedLabel !== undefined && { selectedLabel }),
            });
            accepted(text, "Executor の再開に進みます。");
          };
          if (card?.type === "scope-add" && card.paths) {
            scopeDecision(
              card.paths,
              "humanReviewPaths" in pending
                ? (pending.humanReviewPaths ?? [])
                : [],
              card.points,
              save,
              { kind: "task", id: task.id, revision, questionId: pending.id },
            );
            return;
          }
          const points =
            card?.points ?? (pending.reason ? [pending.reason] : []);
          if (points.length)
            l1.append(
              group(
                "div",
                "stack",
                ...points.map((point) => textElement("p", point)),
              ),
            );
          answerQuestion(
            "Executor への回答",
            card?.options.map(({ label, outcome }) => ({
              text: label,
              result: outcome,
              recommended: label === card.recommended,
            })) ?? legacyDecisionOptions(pending.text ?? ""),
            "回答を送って Executor を再開",
            (text, index) => {
              const option = card?.options[index];
              const response = option ? `${text}: ${option.outcome}` : text;
              return submit(response, () =>
                save(response, card ? (option?.label ?? null) : undefined),
              );
            },
            true,
          );
        } else if (
          item.kind === "task-v2-merge" ||
          item.kind === "task-v2-review"
        ) {
          const canReview =
            item.kind === "task-v2-review" &&
            workflow.wait?.waitingFor === "human-review";
          const pinned = "taskMerge" in item ? item.taskMerge : undefined;
          const reviewDigest =
            merge?.humanReviewPaths &&
            merge.protectedPaths &&
            merge.reviewDigest;
          const method =
            merge?.defaultMethod && merge.actions?.[merge.defaultMethod]
              ? merge.defaultMethod
              : merge?.actions?.squash
                ? "squash"
                : merge?.actions?.merge
                  ? "merge"
                  : undefined;
          const reviewMethod = reviewDigest
            ? (merge?.defaultMethod ?? "squash")
            : undefined;
          if (merge && reviewDigest) full.append(taskMergeReviewPaths(merge));
          if (item.prNumber)
            full.append(textElement("p", `PR #${item.prNumber}`, "meta"));
          if (workflow.wait) full.append(taskWaitFacts(workflow.wait));
          const diffLink = prFilesLink(item);
          if (diffLink) full.append(diffLink);
          if (workflow.reviewTier)
            full.append(
              facts([
                ["レビューの確認パス", proposalList(workflow.reviewTier.paths)],
              ]),
            );
          const ci = task.verificationRounds
            .map((round) => round.verdict)
            .join("、");
          l1.append(
            group(
              "div",
              "stack",
              facts([
                ["CI", ci || "状態を確認できません"],
                ["レビュー", canReview ? "人の承認待ち" : "マージ待ち"],
              ]),
            ),
          );
          if (task.verificationRounds.length)
            full.append(verificationResults(task.verificationRounds));
          if (pinned && revision !== pinned.revision) return;
          const available = canReview || (method && reviewDigest);
          yesNo(
            canReview && !reviewMethod
              ? "承認のみ"
              : canReview
                ? "承認してマージ"
                : "マージする",
            "承認しない…",
            async () => {
              if (canReview) {
                await channel.request("task.review", {
                  id: task.id,
                  revision,
                  action: "approve",
                  ...(reviewMethod && reviewDigest
                    ? { merge: reviewMethod, reviewDigest }
                    : {}),
                });
              } else if (method && reviewDigest) {
                await channel.request("task.merge", {
                  id: task.id,
                  revision,
                  method,
                  reviewDigest,
                });
              }
              accepted(
                canReview ? "承認" : "マージ",
                canReview && !reviewMethod
                  ? "Task の承認を記録しました。"
                  : "マージの処理に進みます。",
              );
            },
            async (value) => {
              if (workflow.canRevise && value === "やり直す") {
                await submit(value, async () => {
                  await channel.request("task.review", {
                    id: task.id,
                    revision,
                    action: "revise",
                    note: "この変更を見直してください。",
                  });
                  accepted(value, "Task を修正します。");
                });
              } else await keepWaiting(value);
            },
            available
              ? undefined
              : "現在のマージ承認に必要な情報を取得できません。",
            canReview && reviewMethod
              ? {
                  label: "承認のみ",
                  key: `task-approve:${task.id}:only`,
                  send: async () => {
                    await channel.request("task.review", {
                      id: task.id,
                      revision,
                      action: "approve",
                    });
                    accepted("承認のみ", "Task の承認を記録しました。");
                  },
                }
              : undefined,
          );
          if (
            merge &&
            reviewDigest &&
            (merge.humanReviewPaths?.length || merge.protectedPaths?.length)
          )
            summary.append(facts([["変更", taskMergeReviewPaths(merge)]]));
        } else if (workflow.checkApproval) {
          const check = workflow.checkApproval;
          if (check.inputsChanged.length)
            summary.append(
              facts([["変更", `${check.inputsChanged.length} 件の採点入力`]]),
            );
          full.replaceChildren(...checkDefinitionEvidence(check));
          if (check.inputsChanged.length)
            l1.append(
              group(
                "div",
                "stack",
                decisionScope(check.inputsChanged.map(escapeTerminalControls)),
              ),
            );
          if (check.definitionDiffOmitted || check.inputPatchOmitted)
            l1.append(
              textElement(
                "p",
                "差分の一部を省略しています。根拠から確認してください。",
                "warning",
              ),
            );
          yesNo(
            "変更を承認",
            "承認しない…",
            async () => {
              await channel.request("task.review", {
                id: task.id,
                revision: check.revision,
                action: "approve-checks",
              });
              accepted("検査の変更を承認", "承認した検査で作業が進みます。");
            },
            (value) =>
              submit(`差し戻し · ${value}`, async () => {
                await channel.request("task.review", {
                  id: task.id,
                  revision: check.revision,
                  action: "reject-checks",
                });
                accepted(
                  `差し戻し · ${value}`,
                  await draftDestination(question, value),
                );
              }),
          );
        } else if (
          workflow.holdReason === "host-check-required" &&
          task.hostCheckRequest &&
          !task.hostCheckJob
        ) {
          const previous = hostCheckPrevious(item);
          if (previous.field) previousField.replaceChildren(previous.field);
          summary.append(
            facts([
              ["理由", "ホストで検査を実行する前に承認が必要です。"],
              [
                "何を",
                task.hostCheckRequest.checks.map(({ name }) => name).join("、"),
              ],
            ]),
          );
          const form = taskHostCheckForm(
            task,
            {
              request: channel.request.bind(channel),
              allowHostChecks: queue?.allowHostChecks() === true,
            },
            () => {
              accepted("検査を承認", "ホストで検査を実行します。");
            },
            (reject) => {
              const decline = declineDecision(item, "実行しない…", (value) =>
                submit(`却下 · ${value}`, async () => {
                  await reject();
                  accepted(
                    `却下 · ${value}`,
                    await draftDestination(question, value),
                  );
                }),
              );
              return decline;
            },
            submit,
          );
          if (!form) return;
          l0.replaceChildren(form.controls);
          full.replaceChildren(form.evidence);
          l1.append(
            group(
              "div",
              "stack",
              facts([
                [
                  "検査",
                  task.hostCheckRequest.checks
                    .map(({ name }) => name)
                    .join("、"),
                ],
              ]),
            ),
          );
        } else {
          if (
            workflow.holdReason === "credential-leak" ||
            workflow.holdReason === "scan-incomplete"
          ) {
            summary.append(facts([["原因", holdReason(workflow.holdReason)]]));
          }
          const controls = taskWorkflowControls(
            task,
            {
              request: channel.request.bind(channel),
              allowHostChecks: queue?.allowHostChecks() === true,
            },
            () => accepted("操作を受け付けました", "Task の処理が進みます。"),
            submit,
          );
          if (controls) l0.append(controls);
        }
      })
      .catch(() => {
        l0.replaceChildren(
          textElement("p", "Task の情報を取得できませんでした。", "warning"),
        );
      });
    return row;
  }

  function card(
    item: PanelInboxItem,
    goalLink: GoalLink,
    options: {
      batch?: boolean;
      goalRef?: string;
      flat?: boolean;
      surface?: "decisions" | "list" | "goal";
      goalTitle?: string;
      compact?: GoalDecisionDisclosure;
    } = {},
  ) {
    const { compact, ...cacheOptions } = options;
    const answer = "answer" in item ? item.answer : undefined;
    const modern = options.batch && evidence;
    const { kind: type, question } = presentation(item);
    const hostCheck = answer?.kind === "host-check";
    const name = answer?.title ?? item.modelText;
    const id = item.subject.proposalId;
    const needsReview = id !== undefined && stale.has(id);
    const ask =
      item.kind === "goal-v2-held" && options.surface === "decisions"
        ? planner?.askFor(item)
        : undefined;
    const progress = "askBack" in item ? item.askBack : undefined;
    const identity = {
      ...item,
      state: undefined,
      askBack: progress?.questionId,
    };
    const signature = JSON.stringify([
      identity,
      { ...cacheOptions, compact: Boolean(compact) },
      id && stale.get(id),
      stalePolicy.has(item.id),
      ask,
      modern && { type, question },
      modern && queue?.allowHostChecks(),
      modern && queue?.waitingTasks(item),
      modern && hostCheck && lastHostCheckApproval,
    ]);
    const cached = options.surface && cards.get(item.id)?.get(options.surface);
    if (cached && signature === cached.signature) {
      if (progress) cached.askBack?.update(progress);
      if (options.batch) {
        controls.push(cached.updateButtons);
        if (cached.updateSelection) controls.push(cached.updateSelection);
      }
      watch(cached.node, item.state === "open" ? [item.id] : []);
      return cached.node;
    }
    const askBack = decisionAskBack(
      item,
      channel,
      refresh,
      options.surface ?? "standalone",
    );
    if (modern && (hostCheck || !answer || item.decisionCard)) {
      const row = workflowDecision(item, goalLink, ask, askBack);
      const surfaces = cards.get(item.id) ?? new Map();
      surfaces.set("decisions", {
        signature,
        node: row,
        updateButtons: () => {},
        askBack,
      });
      cards.set(item.id, surfaces);
      watch(row, item.state === "open" ? [item.id] : []);
      return row;
    }
    if ("pullRequest" in item) {
      const row = prDecisionCard(
        channel,
        item,
        goalLink,
        Boolean(options.flat),
        refresh,
      );
      watch(row, item.state === "open" ? [item.id] : []);
      if (options.surface) {
        const surfaces = cards.get(item.id) ?? new Map();
        surfaces.set(options.surface, {
          signature,
          node: row,
          updateButtons: () => {},
        });
        cards.set(item.id, surfaces);
      }
      return row;
    }
    if (
      item.kind.startsWith("task-v2-") ||
      (item.kind === "goal-v2-held" && !answer)
    ) {
      const { goalId, goalRef, taskId } = item.subject;
      const pr = goalPrLink(item);
      const taskLink =
        openTask && goalId && taskId
          ? inboxTaskLink(item, () => openTask(goalId, taskId))
          : null;
      const row = group(
        options.batch ? "li" : "article",
        "card stack",
        ...(item.kind === "task-v2-review" || item.kind === "task-v2-merge"
          ? [
              statusMark(
                item.kind === "task-v2-review"
                  ? "Task のレビュー"
                  : "Task のマージ",
                "attention",
              ),
            ]
          : []),
        textElement("h3", item.title, "title"),
        textElement(
          "p",
          item.workplaceNext ??
            (item.next.startsWith("agent-bootstrap ") &&
            (item.kind === "task-v2-held" || item.kind === "goal-v2-held")
              ? `${taskId ? "Task" : "Goal"} 詳細で理由を確認してください。`
              : item.next),
          "meta",
        ),
        ...(ask ? [plannerAskBlock(ask, item.id)] : []),
        group(
          "div",
          "rowline",
          ...(pr ? [pr] : []),
          ...(taskLink ? [taskLink] : goalLink(goalId, goalRef)),
          ...(ask && planner && goalId
            ? [
                action(
                  "判断をメモに書く",
                  `planner-decision:${item.id}`,
                  () => planner.openEditor(goalId),
                  "link",
                ),
              ]
            : []),
        ),
        ...(askBack
          ? [
              group("div", "stack", askBack.trigger, askBack.content),
              decisionFooter(item, question),
            ]
          : []),
      );
      watch(row, item.state === "open" ? [item.id] : []);
      if ((ask || askBack) && options.surface) {
        const surfaces = cards.get(item.id) ?? new Map();
        surfaces.set(options.surface, {
          signature,
          node: row,
          updateButtons: () => {},
          askBack,
        });
        cards.set(item.id, surfaces);
      }
      return row;
    }
    if (item.kind === "goal-dependency-cancelled") {
      const { goalId, goalRef } = item.subject;
      const links = goalLink(goalId, goalRef);
      for (const link of links)
        if (link instanceof HTMLElement) {
          const button = link.querySelector("button");
          if (button) button.dataset.focusKey = `detail:${item.id}`;
        }
      const row = group(
        options.batch ? "li" : "article",
        "card stack",
        statusMark("Goal の依存関係", "attention"),
        textElement("h3", item.title, "title"),
        textElement("p", item.next, "meta"),
        ...links,
      );
      watch(row, item.state === "open" ? [item.id] : []);
      return row;
    }
    const reason = textElement(
      "span",
      needsReview
        ? answerError("stale-digest")
        : compact && stalePolicy.has(item.id)
          ? answerError("stale-policy")
          : !compact &&
              !aiPending(item) &&
              (!options.surface || options.surface === "list")
            ? "あなたが答える"
            : "",
      "decision-reason",
    );
    const kind =
      item.kind in proposalKinds
        ? proposalKinds[item.kind as keyof typeof proposalKinds]
        : undefined;
    const subject = item.subject;
    const goalProposal = item.kind === "goal-registration";
    const subjectRef =
      subject.taskRef ??
      (compact || goalProposal ? (subject.ref ?? subject.goalRef) : undefined);
    const top = modern
      ? decisionHeading(item, type)
      : group(
          "div",
          "card-top",
          kind
            ? statusMark(kind, aiPending(item) ? "ai" : "attention")
            : chip(
                item.kind === "secret-test-required"
                  ? "シークレットの動作確認"
                  : item.title,
                aiPending(item) ? "ai" : "attention",
              ),
          ...refNodes(subjectRef),
          ...(aiPending(item) ? [chip("AI が回答予定", "ai")] : []),
          ...(answer?.agentFailed
            ? [
                chip(
                  `AI が判断できませんでした（${failureReason(answer.agentFailed.code)}）`,
                  "attention",
                ),
              ]
            : []),
          reason,
        );
    const row = textElement(
      options.batch ? "li" : "article",
      "",
      compact
        ? "goal-decision"
        : `card${modern ? " stack decision-card" : ""}${options.flat ? " flat" : ""}${aiPending(item) ? " ai-pending-card" : ""}`,
    );
    const keyFact = textElement("div", "", "decision-key-fact");
    const scope = group("div", "stack");
    keyFact.hidden = true;
    const warnings = group("div", "stack decision-warnings");
    if (hostCheck)
      warnings.append(
        textElement("p", "ホスト検査の承認には詳細画面が必要です。", "muted"),
      );
    if (answer?.agentGates.length)
      warnings.append(delegationWarning(answer.agentGates, item.id));
    const detail = textElement("div", "", "stack decision-detail");
    detail.hidden = compact ? compact.id !== item.id : !expanded.has(item.id);
    const info = textElement("div", "", "stack");
    const status = textElement("div", "", "decision-event");
    status.setAttribute("role", "status");
    detail.append(info);
    const command = commandControls(
      item.next,
      "CLI コマンドをコピー",
      `copy:${item.id}`,
      !answer,
    );
    const more = textElement("summary", "…");
    more.setAttribute("aria-label", "提案のその他の操作");
    more.dataset.focusKey = `more:${item.id}`;
    const menu = group("details", "decision-menu", more, command.copy);
    menu.hidden = hostCheck;
    command.status.className = "muted decision-command-status";
    command.copy.addEventListener("click", () => {
      if (menu.hidden) return;
      menu.open = false;
      more.focus();
    });
    menu.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || !menu.open) return;
      event.stopPropagation();
      menu.open = false;
      more.focus();
    });
    const inlineCopy = group("div", "actions");
    inlineCopy.hidden = true;
    function showCommand() {
      menu.hidden = true;
      command.text.hidden = false;
      inlineCopy.hidden = false;
      inlineCopy.append(command.copy);
    }
    if (!answer) showCommand();
    const arrow = icon("chevron");
    const fileCount = textElement("span", "", "meta");
    const rowWarnings = group("span", "goal-row-warnings");
    function closeCompact() {
      cancelConfirmation?.(row);
      detail.hidden = true;
      updateDisclosure();
    }
    const toggle = modern
      ? evidenceButton(
          item,
          question,
          type,
          "▸ 詳しく",
          info,
          row,
          () => void load(),
        )
      : action(
          "",
          hostCheck && !compact ? "" : `detail:${item.id}`,
          () => {
            cancelConfirmation?.();
            detail.hidden = !detail.hidden;
            if (compact) {
              if (detail.hidden) {
                delete compact.id;
                delete compact.close;
              } else {
                compact.close?.();
                compact.id = item.id;
                compact.close = closeCompact;
                void load();
              }
            } else if (detail.hidden) expanded.delete(item.id);
            else {
              expanded.add(item.id);
              void load();
            }
            updateDisclosure();
            toggle.focus({ preventScroll: true });
          },
          compact ? "link work-icon-button goal-decision-row" : "link",
        );
    toggle.hidden = hostCheck && !compact;
    const compactTitle = group(
      "div",
      "work-row-main",
      group(
        "div",
        "work-row-title",
        ...refNodes(subjectRef ?? options.goalRef),
        name
          ? modelTitle("span", name, "work-title")
          : textElement("span", item.title, "work-title"),
      ),
      group(
        "div",
        "work-decision-note",
        textElement(
          "span",
          hostCheck ? answerLabels["host-check"] : (kind ?? item.title),
          "work-note",
        ),
        fileCount,
        rowWarnings,
      ),
    );
    if (compact) {
      toggle.setAttribute("aria-controls", `goal-decision-${item.id}`);
      toggle.setAttribute("aria-label", `${name ?? item.title} の詳細を開閉`);
      detail.id = `goal-decision-${item.id}`;
      toggle.append(arrow);
    }
    const hostCheckDetail =
      hostCheck && openHostCheck
        ? action(
            "ホスト検査の詳細",
            compact ? `host-check:${item.id}` : `detail:${item.id}`,
            () => openHostCheck(item),
            "link",
          )
        : undefined;
    const hint = textElement("span", "読んだ内容で確定します", "muted");
    const actions = group(
      "div",
      "actions decision-actions",
      ...(!compact && !modern ? [toggle] : []),
      ...(hostCheckDetail ? [hostCheckDetail] : []),
      ...(compact && item.kind === "goal-v2-held"
        ? goalLink(subject.goalId, subject.goalRef)
        : []),
      menu,
      textElement("span", "", "spacer"),
      hint,
    );
    const answerArea = group("div", "stack", actions, status);
    let viewed: ReviewableProposal | undefined;
    let loading = false;
    let approvalWithheld = false;
    let approve: HTMLButtonElement | undefined;
    let reject: HTMLButtonElement | undefined;
    let takeover: HTMLButtonElement | undefined;
    let sending = false;
    function updateRowWarnings() {
      if (!compact) return;
      const violations = viewed?.pathViolations;
      const labels = [
        reason.textContent && "内容が更新されました",
        !(viewed?.kind === "task" && viewed.pathsAreAdvisory) &&
          violations &&
          ("withheld" in violations || violations.length) &&
          "範囲外",
        (answer?.agentGates.length || viewed?.loosening.length) && "委任拡大",
        viewed?.maskedFields && "伏せ字あり",
        viewed &&
          "overlaps" in viewed &&
          viewed.overlaps?.length &&
          "範囲が重複",
        (approvalWithheld ||
          (viewed && proposalHasCancelledDependency(viewed))) &&
          "承認できません",
        viewed &&
          "expectedToolchainProfile" in viewed &&
          viewed.expectedToolchainProfile &&
          "プロファイルを確認",
        viewed?.kind === "integration" &&
          viewed.modelText.verdict !== "pass" &&
          "Reviewer: 懸念あり",
      ].filter(
        (label): label is string =>
          typeof label === "string" && label.length > 0,
      );
      rowWarnings.replaceChildren(...labels.map(cautionMark));
      rowWarnings.hidden = !detail.hidden || !labels.length;
    }
    function canApprove() {
      return (
        !answering &&
        !sending &&
        viewed?.status === "pending" &&
        viewed.digest === answer?.digest &&
        !approvalWithheld &&
        !proposalHasCancelledDependency(viewed)
      );
    }
    function updateButtons() {
      if (reject) reject.disabled = answering;
      if (takeover) takeover.disabled = answering;
      if (approve) {
        approve.disabled = !canApprove();
        approve.hidden = approvalWithheld;
      }
      hint.hidden =
        Boolean(modern) ||
        detail.hidden ||
        !answer?.approve ||
        approvalWithheld;
    }
    function updateDisclosure() {
      if (modern) {
        updateButtons();
        return;
      }
      if (compact) {
        toggle.setAttribute("aria-expanded", String(!detail.hidden));
        updateRowWarnings();
        updateButtons();
        return;
      }
      const parent = detail.hidden ? answerArea : detail;
      if (actions.parentElement !== parent) parent.prepend(actions);
      if (!detail.hidden && detail.lastElementChild !== actions)
        detail.append(actions);
      toggle.textContent = detail.hidden ? "詳細" : "詳細を閉じる";
      toggle.setAttribute("aria-expanded", String(!detail.hidden));
      updateButtons();
    }
    const cli =
      compact &&
      action(
        "CLI で",
        `open-cli:${item.id}`,
        () => {
          if (detail.hidden) toggle.click();
          command.copy.focus();
        },
        "btn secondary work-primary",
      );
    if (cli) cli.hidden = Boolean(answer);
    let updateSelection: (() => void) | undefined;
    if (
      options.batch &&
      answer?.approve &&
      !hostCheck &&
      !answer.humanReviewRequired
    ) {
      const checkbox = textElement("input", "", "check");
      checkbox.type = "checkbox";
      checkbox.dataset.focusKey = `choose:${item.id}`;
      checkbox.setAttribute(
        "aria-label",
        `${name ?? kind} をまとめて承認する項目に追加`,
      );
      checkbox.addEventListener("change", () => {
        if (checkbox.disabled) return;
        cancelConfirmation?.();
        if (checkbox.checked) chosen.set(answer.id, answer.digest);
        else chosen.delete(answer.id);
        updateControls();
      });
      updateSelection = () => {
        checkbox.checked = chosen.get(answer.id) === answer.digest;
        checkbox.disabled =
          !canApprove() || (!checkbox.checked && chosen.size >= 20);
        checkbox.hidden = approvalWithheld;
      };
      updateSelection();
      controls.push(updateSelection);
      top.prepend(checkbox);
    }
    let destination: HTMLElement | undefined;
    if (answer?.reject && modern) {
      const decline = declineDecision(
        item,
        answer.kind === "task"
          ? "追加しない…"
          : answer.kind === "integration"
            ? "承認しない…"
            : "登録しない…",
        async (value) =>
          send(
            [item],
            "reject",
            status,
            () => {},
            undefined,
            undefined,
            undefined,
            {
              kind: type,
              question,
              text: `却下 · ${value}`,
              next: () => draftDestination(question, value),
            },
          ),
      );
      reject = decline.button;
      destination = decline.choices;
    } else if (answer?.reject) {
      const button = action(
        "却下",
        `reject:${item.id}`,
        () =>
          confirm(
            answerArea,
            [item],
            "reject",
            button,
            actions,
            status,
            compact,
          ),
        compact ? "link" : undefined,
      );
      reject = button;
      actions.append(button);
    }
    if (answer?.approve && !hostCheck) {
      const button = action(
        answer.kind === "integration"
          ? compact
            ? "統合"
            : "承認して統合"
          : modern && answer.kind === "task"
            ? "追加する"
            : "承認",
        `approve:${item.id}`,
        () => {
          if (button.disabled || answering || sending) return;
          if (
            (!modern && detail.hidden) ||
            (viewed?.kind === "integration" && viewed.protectedPaths?.length)
          )
            confirm(
              answerArea,
              [item],
              "approve",
              button,
              actions,
              status,
              compact,
              modern ? approvalReceipt() : undefined,
            );
          else {
            cancelConfirmation?.();
            sending = true;
            button.disabled = true;
            void send(
              [item],
              "approve",
              status,
              () => {
                sending = false;
                updateButtons();
              },
              undefined,
              undefined,
              compact,
              modern ? approvalReceipt() : undefined,
            );
          }
        },
        "btn primary",
      );
      approve = button;
      if (modern) {
        actions.prepend(button);
        if (reject) actions.append(reject);
      } else actions.append(button);
    } else if (modern && reject) actions.append(reject);
    function approvalReceipt() {
      return {
        kind: type,
        question,
        text: approve?.textContent ?? "承認",
        next: () =>
          answer?.kind === "integration"
            ? "統合処理に進みます。"
            : "承認した内容で作業が進みます。",
      };
    }
    if (answer?.takeover) {
      const button = action("自分で答える", `takeover:${item.id}`, () => {
        if (answering) return;
        detail.hidden = false;
        expanded.add(item.id);
        updateDisclosure();
        void load();
        confirm(
          answerArea,
          [item],
          "takeover",
          button,
          actions,
          status,
          compact,
          modern ? approvalReceipt() : undefined,
        );
      });
      takeover = button;
      actions.append(button);
    }
    if (options.batch) controls.push(updateButtons);
    updateDisclosure();

    let modernFacts: { change: HTMLElement; diff: HTMLElement } | undefined;
    if (compact) {
      if (!detail.hidden) compact.close = closeCompact;
      detail.prepend(reason, warnings);
      detail.append(command.text, inlineCopy, command.status, actions);
      const primary = approve ?? hostCheckDetail;
      if (primary) primary.className += " work-primary";
      row.append(
        group(
          "div",
          "work-row detail",
          workStateMark("yours"),
          compactTitle,
          textElement("span", ""),
          group("div", "work-decision-choice", ...(reject ? [reject] : [])),
          group(
            "div",
            "work-decision-choice",
            ...(primary ? [primary] : []),
            ...(cli ? [cli] : []),
          ),
          toggle,
        ),
        detail,
        answerArea,
      );
    } else if (modern) {
      const diff = document.createElement("div");
      diff.hidden = true;
      if (answer?.kind === "integration")
        diff.append(
          evidenceButton(
            item,
            question,
            type,
            "± 差分",
            info,
            row,
            () => void load(),
            undefined,
            true,
          ),
        );
      const change = facts([["変更", keyFact]]);
      change.hidden = true;
      keyFact.hidden = false;
      composeDecisionCard(
        row,
        group("div", "stack decision-heading", top, decisionTitle(question)),
        decisionFields(
          item,
          change,
          previousDecisionChip(type),
          ...(answer?.agentFailed
            ? [
                facts([
                  [
                    "理由",
                    `AI が判断できませんでした（${failureReason(answer.agentFailed.code)}）`,
                  ],
                ]),
              ]
            : []),
          reason,
          warnings,
        ),
        group(
          "div",
          "stack",
          command.text,
          inlineCopy,
          command.status,
          answerArea,
          ...(destination ? [destination] : []),
          decisionConsult(item, question, false),
        ),
        decisionLinks(item, goalLink, diff),
        toggle,
      );
      modernFacts = { change, diff };
      if (item.workplaceNext) info.append(textElement("p", item.workplaceNext));
    } else
      row.append(
        top,
        name ? modelTitle("h3", name) : textElement("h3", item.title, "title"),
        ...(options.goalRef || (goalProposal && subjectRef)
          ? []
          : goalLink(subject.goalId, subject.goalRef)),
        ...(item.workplaceNext
          ? [textElement("p", item.workplaceNext, "meta")]
          : []),
        keyFact,
        warnings,
        command.text,
        inlineCopy,
        command.status,
        detail,
        answerArea,
      );
    function renderEvidence() {
      if (
        viewed &&
        (modern || !detail.hidden) &&
        !info.querySelector(".proposal-evidence")
      ) {
        const rendered = proposalEvidence(
          channel,
          viewed,
          answer?.agentGates ?? [],
          Boolean(compact),
        );
        rendered.className += " proposal-evidence";
        info.replaceChildren(...(modern ? [scope] : []), rendered);
      }
    }
    async function load() {
      if (viewed) {
        renderEvidence();
        return;
      }
      if (!id || answer?.kind === "host-check") return;
      if (modern || !detail.hidden)
        info.textContent = "提案の詳細を読み込み中…";
      if (loading) return;
      loading = true;
      try {
        const proposal = await preview(id, answer);
        if (answer && proposal.digest !== answer.digest) {
          reason.textContent = answerError("stale-digest");
          info.replaceChildren();
          updateRowWarnings();
          // A background prefetch must not open or close rows on its own.
          staleAnswer(
            answer,
            item,
            false,
            compact?.id === item.id ? compact : undefined,
          );
          return;
        }
        viewed = proposal;
        approvalWithheld = proposalHasWithheld(proposal);
        if (compact) {
          updateRowWarnings();
          const files =
            proposal.kind === "integration"
              ? proposal.changedFiles
              : "withheld" in proposal.paths
                ? null
                : proposal.paths.length;
          fileCount.textContent =
            files === null ? withheldText : `${files} ファイル`;
        } else {
          keyFact.replaceChildren(...proposalKeyFacts(proposal));
          keyFact.hidden = false;
          if (modernFacts) {
            modernFacts.change.hidden = false;
            modernFacts.diff.hidden = proposal.kind !== "integration";
          }
          if (modern) {
            const paths =
              proposal.kind === "integration"
                ? proposal.changedPaths
                : proposal.paths;
            if (!("withheld" in paths) && paths.length)
              scope.replaceChildren(decisionScope(paths));
          }
        }
        restoreFocus(warnings, () =>
          warnings.replaceChildren(
            ...proposalDependencies(proposal),
            ...proposalWarnings(proposal, answer?.agentGates ?? [], item.id),
          ),
        );
        if (approvalWithheld) {
          showCommand();
          if (cli) cli.hidden = false;
        }
        if (approvalWithheld || proposalHasCancelledDependency(proposal)) {
          if (answer && chosen.get(answer.id) === answer.digest) {
            cancelConfirmation?.(batch);
            chosen.delete(answer.id);
            updateControls();
          }
        }
        renderEvidence();
        updateButtons();
        updateSelection?.();
      } catch {
        info.textContent = "提案の詳細を取得できませんでした。";
      } finally {
        loading = false;
      }
    }
    // Proposal reads can be expensive and share the host's serial connection.
    // Keep eager summaries in order while detail and answer actions can read immediately.
    if (detail.hidden)
      prefetch = prefetch.then(() => (row.isConnected ? load() : undefined));
    else void load();
    watch(row, item.state === "open" ? [item.id] : []);
    if (options.surface) {
      const surfaces = cards.get(item.id) ?? new Map();
      surfaces.set(options.surface, {
        signature,
        node: row,
        updateButtons,
        ...(updateSelection && { updateSelection }),
      });
      cards.set(item.id, surfaces);
    }
    return row;
  }

  function renderPending(pending: PendingAnswer, goalLink: GoalLink) {
    const [first] = pending.rows;
    if (!first) throw new Error("missing pending answer");
    const single = pending.rows.length === 1;
    const status = textElement(
      "p",
      `${pending.sending ? "送信中" : "受け付けました"} · ${first.text}`,
      "decision-receipt",
    );
    status.setAttribute("role", "status");
    const row = group("article", "card stack decision-card answered");
    const details = evidenceButton(
      first.item,
      first.question,
      first.kind,
      "▸ 詳しく",
      group(
        "ul",
        "stack",
        ...pending.rows.map(({ question, text }) =>
          group(
            "li",
            "",
            ...decisionTitleParts(question),
            document.createTextNode(` · ${text}`),
          ),
        ),
      ),
      row,
    );
    composeDecisionCard(
      row,
      group(
        "div",
        "stack decision-heading",
        decisionHeading(first.item, first.kind, true),
        decisionTitle(
          single ? first.question : `${pending.rows.length} 件の回答`,
        ),
      ),
      decisionFields(first.item, status),
      group(
        "div",
        "actions",
        ...(pending.sending
          ? []
          : [
              action(
                "取り消す",
                `undo-answer:${first.item.id}`,
                pending.undo,
                "btn primary decision-undo",
              ),
            ]),
      ),
      single
        ? decisionLinks(
            first.item,
            goalLink,
            prFilesLink(first.item, "± 差分") ?? undefined,
          )
        : group("div", "decision-links"),
      details,
    );
    return row;
  }

  function renderReceipt(receipt: Receipt, goalLink: GoalLink) {
    const status = group(
      "div",
      "rowline decision-receipt",
      chip("回答済み", "done"),
      textElement("span", receipt.text),
      textElement("span", receipt.next, "meta"),
    );
    status.setAttribute("role", "status");
    const { item, kind, question } = receipt;
    const row = group("li", "card stack decision-card answered");
    composeDecisionCard(
      row,
      group(
        "div",
        "stack decision-heading",
        decisionHeading(item, kind, true),
        decisionTitle(question),
      ),
      decisionFields(item, status),
      decisionConsult(item, question, true),
      decisionLinks(item, goalLink, prFilesLink(item, "± 差分") ?? undefined),
      evidenceButton(
        item,
        question,
        kind,
        "▸ 詳しく",
        facts([
          ["回答", receipt.text],
          ["次の動き", receipt.next],
        ]),
        row,
      ),
    );
    return row;
  }

  const panel = {
    card,
    openedSections,
    setHumanHistory(previous: DecisionStreak[], rules: AdoptedDecisionRule[]) {
      humanHistory = new Map(previous.map((entry) => [entry.type, entry]));
      adoptedByType.clear();
      for (const rule of rules)
        if (!adoptedByType.has(rule.type)) adoptedByType.set(rule.type, rule);
      for (const node of inbox.querySelectorAll<HTMLElement>(
        "[data-decision-type]",
      ))
        updateHumanDecisionChip(node);
    },
    setQueueVisible(visible: boolean) {
      queueVisible = visible;
      if (!visible) {
        evidence?.close(false);
        cancelConfirmation?.(inbox);
        for (const button of inbox.querySelectorAll<HTMLButtonElement>(
          ".decision-decline[aria-expanded=true]",
        ))
          button.click();
      }
      updateControls();
    },
    cancelConfirmation(root: HTMLElement) {
      cancelConfirmation?.(root);
    },
    get revision() {
      return revision;
    },
    invalidate() {
      previous = "";
      revision++;
      evidence?.close(false);
      previews.clear();
      cards.clear();
    },
    render(
      rows: PanelInboxItem[],
      goalLink: GoalLink,
      goalTitle: (id?: string) => string | undefined,
      extra: {
        anchors: string[];
        render: (id: string) => HTMLElement | undefined;
      } = { anchors: [], render: () => undefined },
      tracking: unknown = null,
      localChange = false,
    ) {
      renderCurrent = () =>
        panel.render(rows, goalLink, goalTitle, extra, tracking, true);
      for (const clock of inbox.querySelectorAll<HTMLElement>(
        "[data-decision-since]",
      ))
        updateWait(clock);
      const snapshot = JSON.stringify([
        revision,
        tracking,
        decisionSnapshot(rows),
        rows.map((row) => goalTitle(row.subject.goalId)),
        rows.map((row) => row.kind === "goal-v2-held" && planner?.askFor(row)),
        queue && rows.map((item) => presentation(item)),
        queue?.allowHostChecks(),
        rows.map((row) => queue?.waitingTasks(row)),
      ]);
      if (
        snapshot === previous ||
        (!localChange && inbox.querySelector("[data-operator-confirming]"))
      )
        return;
      previous = snapshot;
      const inboxChanged =
        JSON.stringify(decisionSnapshot(proposals)) !==
        JSON.stringify(decisionSnapshot(rows));
      proposals = rows;
      for (const item of rows) {
        const receipt = receipts.get(item.id);
        if (
          receipt &&
          "pullRequest" in item &&
          JSON.stringify(decisionSnapshot([receipt.item])) !==
            JSON.stringify(decisionSnapshot([item]))
        )
          receipts.delete(item.id);
      }
      if (inboxChanged) cancelConfirmation?.(batch);
      const approvable = new Map(
        proposals.flatMap((item) =>
          "answer" in item &&
          item.answer.kind !== "host-check" &&
          item.answer.approve
            ? [[item.answer.id, item.answer.digest]]
            : [],
        ),
      );
      const ids = new Set(rows.map((row) => row.subject.proposalId));
      for (const [id, digest] of chosen)
        if (approvable.get(id) !== digest) chosen.delete(id);
      for (const map of [stale, previews])
        for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
      const rowIds = new Set(rows.map(({ id }) => id));
      for (const id of expanded) if (!rowIds.has(id)) expanded.delete(id);
      for (const id of stalePolicy) if (!rowIds.has(id)) stalePolicy.delete(id);
      for (const id of cards.keys()) if (!rowIds.has(id)) cards.delete(id);
      controls = [];
      restoreFocus(
        inbox,
        () => {
          unwatch(inbox);
          const unanswered = rows.filter(
            ({ id }) => !receipts.has(id) && !pendingAnswers.has(id),
          );
          const { human, ai, armed } = splitDecisions(unanswered);
          if (queue)
            human.sort(
              (a, b) =>
                (queue.waitingTasks(b) ?? 0) - (queue.waitingTasks(a) ?? 0) ||
                decisionWaitingSince(a) - decisionWaitingSince(b),
            );
          queue?.updateCounts(human, ai.length);
          function renderCard(item: PanelInboxItem) {
            const node = card(item, goalLink, {
              batch: true,
              surface: "decisions",
              goalTitle: goalTitle(item.subject.goalId) ?? "",
            });
            if (queue) {
              node.tabIndex = -1;
              node.dataset.decisionId = item.id;
              node.dataset.focusKey = `card:${item.id}`;
            }
            return node;
          }
          const humanCards = queue
            ? [
                ...human.map(renderCard),
                ...extra.anchors.flatMap((id) => {
                  const track = extra.render(id);
                  return track ? [track] : [];
                }),
              ]
            : withTracking(human, extra, renderCard);
          keyboardCards = queue ? humanCards.slice(0, human.length) : [];
          const pending = [...new Set(pendingAnswers.values())];
          inbox.replaceChildren(
            ...(keyboardCards.length
              ? [
                  group(
                    "div",
                    "rowline meta decision-key-help",
                    textElement("span", "待っている作業が多い順"),
                    textElement(
                      "span",
                      "j / k 移動 · y / n 回答 · Enter 詳しく · Esc 詳細を閉じる",
                    ),
                  ),
                ]
              : []),
            ...(pending.length
              ? [
                  group(
                    "div",
                    "stack decision-pending",
                    ...pending.map((answer) => renderPending(answer, goalLink)),
                  ),
                ]
              : []),
            ...(rows.length || humanCards.length
              ? [
                  group(
                    "section",
                    "stack",
                    sectionTitle(`あなたが答える（${human.length} 件）`),
                    humanCards.length
                      ? group("ul", "stack", ...humanCards)
                      : textElement(
                          "p",
                          "あなたが答える項目はありません。",
                          "meta",
                        ),
                  ),
                ]
              : []),
            ...(ai.length
              ? [
                  aiSection(ai, "decisions", openedSections, (item) =>
                    card(item, goalLink, {
                      surface: "decisions",
                      goalTitle: goalTitle(item.subject.goalId) ?? "",
                    }),
                  ),
                ]
              : []),
            ...(armed.length
              ? [
                  armedSection(armed, "decisions", openedSections, (item) =>
                    card(item, goalLink, { flat: true, surface: "decisions" }),
                  ),
                ]
              : []),
            ...(receipts.size
              ? [
                  rememberedDetails(
                    `回答済み（${receipts.size} 件）`,
                    "answered-decisions",
                    openedSections,
                    group(
                      "ul",
                      "stack",
                      ...[...receipts.values()]
                        .reverse()
                        .map((receipt) => renderReceipt(receipt, goalLink)),
                    ),
                  ),
                ]
              : []),
          );
        },
        element("tab-decisions"),
      );
      evidence?.reconcile(inbox);
      element("empty-inbox").hidden =
        rows.length !== 0 || extra.anchors.length !== 0 || receipts.size !== 0;
      updateControls();
    },
  };
  return panel;
}

function decisionSnapshot(items: readonly PanelInboxItem[]) {
  return items.map(({ state: _state, ...item }) => item);
}

function withTracking(
  rows: PanelInboxItem[],
  extra: { anchors: string[]; render: (id: string) => HTMLElement | undefined },
  card: (item: PanelInboxItem) => HTMLElement,
) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return [...new Set([...extra.anchors, ...byId.keys()])].flatMap((id) => {
    const tracking = extra.render(id);
    const row = byId.get(id);
    return tracking ? [tracking] : row ? [card(row)] : [];
  });
}

const timelineIcons = {
  started: "start",
  succeeded: "check",
  failed: "stop",
  approved: "approved",
  rejected: "rejected",
  integrated: "merge",
  exported: "export",
} as const;

function timelineMark(kind: keyof typeof timelineIcons, label: string) {
  return visual(timelineIcons[kind], label, `timeline-mark ${kind}`);
}

function decisionHistoryRef(entry: AgentDecision) {
  return (
    entry.taskRef ??
    entry.ref ??
    entry.goalRef ??
    entry.taskId ??
    entry.goalId ??
    entry.id
  );
}

function historyCards(
  rows: AgentDecision[],
  openSettings: () => void,
  titleFor: (entry: AgentDecision) => string | undefined,
  openSubject: (subject: { goalId?: string; taskId?: string }) => void,
  showTitle = true,
) {
  return [
    ...(showTitle ? [sectionTitle("AI が判断したもの")] : []),
    rows.length
      ? group(
          "div",
          "card timeline",
          ...rows.map((entry) => {
            const approved = entry.result === "approve";
            const title = titleFor(entry);
            const { goalId, taskId } = entry;
            const subject = taskId || goalId;
            const caption = title
              ? modelTitle("span", title, "model-content")
              : textElement("span", taskId ? "Task" : goalId ? "Goal" : "提案");
            const link = action(
              "",
              `history:${entry.id}`,
              () =>
                openSubject({
                  ...(goalId && { goalId }),
                  ...(taskId && { taskId }),
                }),
              "link",
            );
            link.append(caption);
            const names = group(
              "span",
              "grow",
              textElement(
                "span",
                `${gateLabels[entry.gate]} · `,
                "history-kind",
              ),
              ...refNodes(decisionHistoryRef(entry)),
              subject ? link : caption,
            );
            const row = group(
              "div",
              "activity",
              timelineMark(
                approved ? "approved" : "rejected",
                approved ? "AI が承認" : "AI が却下",
              ),
              names,
              time(entry.at),
              action(
                settingLabel(entry.setting),
                `rule:${entry.id}`,
                openSettings,
                "link",
              ),
            );
            if (!entry.reasons.length) return row;
            const more = group(
              "details",
              "",
              textElement("summary", "Reviewer の理由", "muted"),
              modelBox("理由", entry.reasons),
            );
            return group("div", "", row, more);
          }),
        )
      : empty("AI の判断はありません。"),
  ];
}

function goalAgentHistory(
  channel: OperatorRequest,
  goal: GoalDetail,
  opened: Set<string>,
  openSettings: () => void,
  openSubject: (subject: { goalId?: string; taskId?: string }) => void,
) {
  const body = group("div", "stack");
  const fold = rememberedDetails(
    "AI が判断したもの",
    `goal-agent-history:${goal.id}`,
    opened,
    body,
  );
  fold.addEventListener("toggle", () => {
    if (!fold.open || !fold.isConnected) return;
    body.replaceChildren(textElement("p", "読み込み中…", "meta"));
    void channel
      .request("decision.history", {})
      .then((entries) => {
        const tasks = new Map(goal.tasks.map(({ id, title }) => [id, title]));
        const rows = entries.filter(
          ({ goalId, taskId }) =>
            goalId === goal.id || (taskId && tasks.has(taskId)),
        );
        body.replaceChildren(
          ...historyCards(
            rows,
            openSettings,
            ({ taskId }) => (taskId ? tasks.get(taskId) : goal.title),
            openSubject,
            false,
          ),
        );
      })
      .catch(() => {
        body.replaceChildren(
          textElement("p", "AI の判断を取得できませんでした。", "meta"),
        );
      });
  });
  return fold;
}

function refNodes(ref?: string | null) {
  return ref ? [textElement("span", ref, "ref")] : [];
}

const publishStateLabels = {
  disabled: "無効",
  pending: "未公開",
  pushing: "送信中",
  pushed: "プッシュ済み",
  "pr-open": "オープン",
  merged: "マージ済み",
  "merged-stale": "マージ後に変更あり",
  closed: "クローズ済み",
  cancelled: "取り消し済み",
  failed: "公開処理に失敗",
} satisfies Record<GoalSummary["publish"]["state"], string>;

const publishStateIcons = {
  disabled: "idle",
  pending: "hourglass",
  pushing: "export",
  pushed: "export",
  "pr-open": "pullRequest",
  merged: "merge",
  "merged-stale": "merge",
  closed: "cross",
  cancelled: "cross",
  failed: "warning",
} as const;

const checkState = {
  none: ["circle", "チェックなし"],
  pending: ["hourglass", "チェック中"],
  failed: ["cross", "チェック失敗"],
  passed: ["check", "チェック通過"],
  unknown: ["circle", "チェックの状態は不明"],
} as const satisfies Record<PublishChecks, readonly [string, string]>;

const autoMergeLabels = {
  off: "オフ",
  squash: "スカッシュ",
  merge: "マージコミット",
  rebase: "リベース",
} as const;

const publishFailures = {
  "publish-disabled": [
    "PR 公開が無効",
    "local.json の公開設定を確認してください。",
  ],
  "publish-not-ready": [
    "公開の準備ができていない",
    "Task の統合と判断待ちを確認してください。",
  ],
  "publish-busy": [
    "別の処理が実行中",
    "処理が終わってからもう一度送ってください。",
  ],
  "publish-stale-head": [
    "Goal の先端が変更された",
    "最新の先端を確認してもう一度送ってください。",
  ],
  "publish-destination-invalid": [
    "公開先が無効",
    "local.json のリモートとベースを確認してください。",
  ],
  "publish-destination-changed": [
    "公開先が変更された",
    "最初に使った公開先とブランチを確認してください。",
  ],
  "publish-remote-head-changed": [
    "リモートの先端が変更された",
    "リモートを最後に送った先端に戻してから、もう一度送ってください。",
  ],
  "publish-export-failed": [
    "書き出しに失敗",
    "手元のブランチを確認してから、もう一度送ってください。",
  ],
  "branch-checked-out": [
    "書き出し先が使用中",
    "書き出し先を使用中の worktree で別のブランチに切り替えてください。",
  ],
  "non-fast-forward": [
    "手元のブランチを早送りできない",
    "手元のブランチの履歴を確認してください。",
  ],
  "invalid-object": [
    "コミットを確認できない",
    "手元に Goal のコミットがあるか確認してください。",
  ],
  "unsafe-repository": [
    "リポジトリの安全性を確認できない",
    "手元のリポジトリ設定を確認してください。",
  ],
  "publish-non-fast-forward": [
    "リモートのブランチを早送りできない",
    "リモートのブランチの履歴を確認してください。",
  ],
  "publish-screen-blocked": [
    "公開前の検査で停止",
    "履歴と PR に含まれる文面を確認してください。",
  ],
  "publish-invalid-title": [
    "PR タイトルがコミット規約に従っていません",
    "「もう一度送る」を開き、プロジェクトのコミット規約に合う PR タイトルを入力してください。",
  ],
  "publish-push-failed": [
    "プッシュに失敗",
    "リモートへの接続と書き込み権限を確認してください。",
  ],
  "publish-pr-failed": [
    "PR の作成または取得に失敗",
    "GitHub の接続と PR の状態を確認してください。",
  ],
  "publish-merge-failed": [
    "PR をマージできませんでした",
    "GitHub で PR の状態を確認してください。",
  ],
  "pr-retargeted": [
    "PR のマージ先が変更されました",
    "GitHub で PR のベースブランチを確認してください。",
  ],
  "publish-merge-base-moved": [
    "マージ先のブランチが進みました",
    "ホストが最新のベースで候補と検査結果を確認します。",
  ],
  "publish-merge-blocked": [
    "GitHub がマージを保留しました",
    "GitHub で PR のマージ条件を確認してください。",
  ],
  "publish-merge-head-changed": [
    "PR の先頭コミットが変わりました",
    "ホストが PR と候補の一致を確認します。",
  ],
  "publish-merge-method-not-allowed": [
    "GitHub がマージ方式を拒否しました",
    "GitHub が許可しているマージ方式を選んでください。",
  ],
  "publish-merge-pending": [
    "マージ条件を確認中",
    "GitHub で PR のチェック状況を確認できます。",
  ],
  "publish-merge-outcome-unknown": [
    "マージの結果を確認中",
    "GitHub でマージされたかどうかを確認するまで、同じ基点の他の Task はマージしません。",
  ],
  "publish-close-failed": [
    "PR を閉じられませんでした",
    "GitHub で PR の状態を確認してください。",
  ],
  "publish-close-unconfirmed": [
    "PR が開いたままです",
    "Goal は残しています。GitHub で PR の状態を確認してください。",
  ],
  "publish-comment-unsupported": [
    "PR に取り下げの理由を投稿できません",
    "PR へのコメントに対応する Publish プロバイダーを使ってください。",
  ],
  "publish-branch-delete-failed": [
    "リモートブランチを削除できませんでした",
    "Goal は残しています。GitHub の接続と書き込み権限を確認してください。",
  ],
  "publish-branch-delete-rejected": [
    "GitHub がリモートブランチの削除を拒否しました",
    "Goal は残しています。GitHub のルールと書き込み権限を確認してください。",
  ],
  "publish-checks-failed": [
    "チェック失敗",
    "GitHub で失敗したチェックを確認してください。",
  ],
  "publish-checks-pending": [
    "チェック中",
    "チェックが通るまで待つか、自動マージを設定してください。",
  ],
  "publish-checks-unknown": [
    "チェックの状態は不明",
    "GitHub でチェックの状態を確認するか、自動マージを設定してください。",
  ],
  "publish-not-mergeable": [
    "PR をマージできません",
    "GitHub でマージを妨げている条件を確認してください。",
  ],
  "publish-no-checks": [
    "チェックがありません",
    "最新の PR の状態を確認してからマージしてください。",
  ],
  "publish-auto-merge-failed": [
    "自動マージの設定に失敗",
    "GitHub で PR の自動マージ設定を確認してください。",
  ],
  "auto-merge-disarm-failed": [
    "自動マージを解除できない",
    "GitHub で PR の自動マージを解除してください。",
  ],
  "auto-merge-unavailable": [
    "自動マージを利用できない",
    "GitHub の設定を確認するか、PR を手動でマージしてください。",
  ],
  "publish-poll-failed": [
    "PR の状態を取得できない",
    "GitHub への接続と PR の状態を確認してください。",
  ],
  "publish-audit-failed": [
    "公開の監査記録に失敗",
    "Workplace の保存先を確認してください。",
  ],
} satisfies Record<PublishFailure, readonly [string, string]>;

const emptyDecompositionAction = "Concierge に Task 分割を頼む";
const emptyDecompositionMessage = "Task が登録されていません。";

function turnReason(goal: GoalSummary, prSeparator = " · "): string {
  const { reason } = goal.turn;
  switch (reason.kind) {
    case "v1-history":
      return "v1 の履歴";
    case "approvals":
      return `判断 ${reason.count} 件`;
    case "task-held":
      return `Task の保留 ${reason.count} 件`;
    case "discarding":
      return reason.task
        ? `取り消し中 · ${reason.task.ref} が保留`
        : "取り消し中";
    case "cancelled":
      return "取り消し済み";
    case "waiting-for-goals":
      return `待機中（${reason.goalRefs.join("、")} の完了待ち）`;
    case "dependency-cancelled":
      return `依存先の Goal が取り消されました（${reason.goalRefs.join("、")}）`;
    case "failed":
      return `${reason.taskRef} · ${failureGuide(reason.code).summary}`;
    case "decomposing":
      return "Task に分けています";
    case "retry-decomposition":
      return "Task 分割をやり直す";
    case "decomposition-input-too-large":
      return failureGuide("planner-input-too-large").summary;
    case "empty-decomposition":
      return emptyDecompositionAction;
    case "planning":
      return "AI が計画中";
    case "running":
      return "作業中";
    case "queued":
      return "待ち · 順番";
    case "not-planned":
      return "計画前";
    case "exportable":
      return "書き出し可能";
    case "exported":
      return "手元に書き出し済み";
    case "publishing":
      return "公開中";
    case "pr-open":
      return `PR #${reason.prNumber}${prSeparator}${prShortState(goal.publish)}`;
    case "merged":
      return `PR #${reason.prNumber}${prSeparator}${publishStateLabels[goal.publish.state]}`;
    case "pr-closed":
      return `PR #${reason.prNumber}${prSeparator}クローズ済み`;
    case "publish-failed":
      return publishFailures[reason.code][0];
    case "completed":
      return "完了";
    case "idle":
      return "作業なし";
  }
}

function shortEta(estimate: GoalSummary["estimate"]) {
  const label = estimateLabel(estimate.remainingMs);
  return label
    ? [visual("clock", label, "eta", label.replace("（現時点の計画では）", ""))]
    : [];
}

export function goalProgress(goal: GoalSummary) {
  const {
    done,
    total,
    running,
    failed,
    cancelled = 0,
    retired = 0,
  } = goal.progress;
  const waiting = total - done - running - failed - cancelled;
  const segments = [
    ["done", "check", done, "完了"],
    ["running", "sparkle", running, "実行中"],
    ["waiting", "hourglass", waiting, "待機"],
    ["failed", "cross", failed, "失敗"],
    ["cancelled", "rejected", retired, "取り下げまたは置き換え"],
    ["cancelled", "rejected", cancelled - retired, "取り下げ済み"],
  ] as const;
  const bar = group("span", "goal-progress-bar");
  for (const [stage, glyph, count, name] of segments) {
    if (!count) continue;
    const segment = group(
      "span",
      `goal-progress-segment ${stage}`,
      icon(glyph),
    );
    // Hovering one segment names its stage and count.
    segment.title = `${name} ${count} 件`;
    segment.style.flexGrow = String(count);
    bar.append(segment);
  }
  const summary = group(
    "span",
    "visual goal-progress",
    bar,
    textElement(
      "span",
      `${done}/${total}${retired ? ` 完了、${retired} 件取り下げまたは置き換え` : ""}`,
    ),
  );
  const label = `Task ${done} / ${total} 完了、実行中 ${running}、待機 ${waiting}、失敗 ${failed}${retired ? `、取り下げまたは置き換え ${retired}` : ""}${cancelled > retired ? `、取り下げ済み ${cancelled - retired}` : ""}`;
  summary.setAttribute("role", "img");
  summary.setAttribute("aria-label", label);
  summary.title = label;
  return group("span", "goal-metrics", summary, ...shortEta(goal.estimate));
}

const workflowStageLabels = {
  plan: "計画",
  implement: "実装",
  check: "検証",
  "ai-review": "AI レビュー",
  "human-review": "人のレビュー",
  "merge-queue": "マージ",
  done: "完了",
  withdrawn: "取り下げ済み",
} satisfies Record<NonNullable<TaskSummary["workflowStage"]>, string>;

function taskFlowNote(
  task: TaskSummary,
  run: ActivityRow | undefined,
  blocked: boolean,
  needsDecision: boolean,
): string {
  if (blocked) return "ホスト検査で停止";
  const { workflowStage, workflowHoldReason } = task;
  if (task.status === "succeeded") return task.completionNote ?? "コミットのみ";
  if (task.status === "cancelled") return task.retired ? "取り下げ済み" : "";
  if (workflowHoldReason === "repair-failed") return "修理を諦めた";
  if (workflowHoldReason === "investigator-replan") return "修理中";
  if (
    workflowHoldReason === "transient-stage-retry" &&
    task.workflowHoldOwner === "ai"
  )
    return "再試行を待機中";
  if (task.workflowHoldOwner === "ai") return "調査中";
  if (
    !workflowHoldReason &&
    (task.stage === "registered" || workflowStage === "plan")
  ) {
    const dependencies = task.waitingFor ?? [];
    if (task.waitingForGoals?.length)
      return `${task.waitingForGoals.join("、")} の完了待ち`;
    if (dependencies.length)
      return dependencies.every((ref) => ref !== null)
        ? `${dependencies.join("、")} 待ち`
        : "依存 Task 待ち";
  }
  if (workflowStage) {
    const label = workflowStageLabels[workflowStage];
    if (workflowHoldReason === "executor-question")
      return "Executor の質問への回答待ち";
    if (workflowHoldReason === "merged-unbound")
      return "GitHub のマージ結果の確認待ち";
    if (workflowHoldReason)
      return `${label}で保留 · ${failureGuide(workflowHoldReason).summary}`;
    if (task.workflowCarryPending) return "承認を引き継いでいます";
    if (workflowStage === "merge-queue")
      return needsDecision ? "GitHub での人のマージ待ち" : "マージの準備中";
    if (workflowStage === "human-review")
      return needsDecision ? "人のレビュー待ち" : "PR を準備中";
    if (workflowStage === "done" || workflowStage === "withdrawn") return label;
    if (task.retries > 0) return `再試行 ${task.retries}回目`;
    return run ? runningState(run) : `${label}中`;
  }
  switch (task.stage) {
    case "done":
      return task.completionNote ?? "コミットのみ";
    case "cancelled":
      return "";
    case "failed": {
      const stage = task.verification
        ? "検証"
        : task.failureStage === "review"
          ? "レビュー"
          : task.failureStage === "awaiting-integration"
            ? "統合"
            : "実行";
      return stage === "レビュー" ? "レビューで指摘" : `${stage}で失敗`;
    }
    case "registered":
      return "";
    case "running":
      return task.retries > 0
        ? `再試行 ${task.retries}回目`
        : run
          ? runningState(run)
          : "";
    case "review":
      return task.verification ? "検証中" : "レビュー中";
    case "awaiting-host-check":
      if (run) return "ホスト検査中";
      return needsDecision ? "ホスト検査の判断待ち" : "ホスト検査待ち";
    case "awaiting-integration":
      return needsDecision ? "統合の判断待ち" : "統合待ち";
  }
}

function taskRemaining(task: TaskSummary, state: WorkState) {
  return remainingWording({
    state,
    remainingMs: task.estimate.remainingMs,
    dependencyRef: task.waitingForGoals?.[0] ?? task.waitingFor?.[0] ?? null,
    slow: task.slow,
  });
}

function goalTaskStates(
  goal: GoalDetail,
  running: ActivityRow[],
  human: PanelInboxItem[],
  current: readonly NowTask[],
) {
  const runs = new Map(running.map((row) => [row.taskId, row]));
  const needsDecision = new Set(human.map(({ subject }) => subject.taskId));
  const currentTasks = new Map(current.map((task) => [task.id, task]));
  return goal.tasks.map((task) => {
    const run = runs.get(task.id);
    const blocked = goal.hostCheckBlock?.taskId === task.id;
    const yours = needsDecision.has(task.id);
    const current = currentTasks.get(task.id);
    const state = taskWorkState(task, {
      blocked,
      needsDecision: yours,
      running: Boolean(run),
    });
    return {
      task,
      state: blocked ? ("failed" as const) : currentTaskState(state, current),
      note:
        (!blocked && currentTaskNote(current)) ||
        taskFlowNote(task, run, blocked, yours),
    };
  });
}

function currentTaskState(state: WorkState, current?: NowTask): WorkState {
  if (state === "done" || state === "cancelled" || !current) return state;
  if (
    current.state === "stalled" ||
    current.state === "failed" ||
    (current.state === "pending" && state === "ai") ||
    (current.state === "running" && nowTaskNote(current)) ||
    (current.state === "human" && current.note)
  )
    return nowTaskStates[current.state];
  return state;
}

function currentTaskNote(current?: NowTask) {
  const note = current && nowTaskNote(current);
  return note === "失敗" ? undefined : note;
}

function taskFlow(
  goal: GoalDetail,
  tasks: ReturnType<typeof goalTaskStates>,
  openTask: (id: string) => void,
) {
  const flow = group(
    "ol",
    "task-flow",
    ...tasks
      .toSorted((a, b) => compareWorkStates(a.state, b.state))
      .map(({ task, state, note }) => {
        const link = action(
          "",
          task.id,
          () => openTask(task.id),
          "link work-title",
        );
        link.append(modelTitle("span", task.title));
        const remaining = taskRemaining(task, state);
        const timing = detailProgress(taskProgressFraction(task), remaining);
        if (task.slow) timing.title = slowComparedDuration(task.slow);
        if (note) timing.prepend(textElement("span", note, "work-note"));
        return group(
          "li",
          "work-row detail",
          workStateMark(state),
          group("div", "work-row-title", ...refNodes(task.ref), link),
          timing,
          textElement("span", ""),
          group(
            "span",
            "work-replacement",
            ...(task.retired?.kind === "superseded"
              ? [
                  textElement("span", "置き換え →", "work-note"),
                  taskReplacementLink(task.retired.replacement, openTask),
                ]
              : []),
          ),
          textElement("span", ""),
        );
      }),
  );
  flow.setAttribute("role", "list");
  return detailFold(
    `Task · ${goal.progress.total}`,
    `goal-tasks:${goal.id}`,
    [
      ...(goal.turn.reason.kind === "decomposing"
        ? [textElement("p", turnReason(goal), "work-note")]
        : []),
      ...(goal.slow && !goal.slow.taskId
        ? [textElement("p", "長引いている", "work-note")]
        : []),
      ...(tasks.length
        ? [flow]
        : goal.turn.reason.kind === "decomposing"
          ? []
          : [empty("まだ Task はありません。")]),
      ...(goal.progress.total > tasks.length
        ? [
            textElement(
              "p",
              `${goal.progress.total} 件中 ${tasks.length} 件を表示しています。`,
              "meta",
            ),
          ]
        : []),
    ],
    true,
  );
}

function slowComparedDuration(slow: SlowExecution) {
  const elapsed = executionDuration(slow.elapsedMs);
  return slow.typicalMs === null
    ? elapsed
    : `${elapsed}（ふだん ${executionDuration(slow.typicalMs)}）`;
}

function runningState(run: ActivityRow) {
  if (run.resolvingDependencies) return "依存を解決中";
  if (run.preparingEnvironment) return "環境を準備中";
  if (run.mode === "task-decomposition") return "Task に分けています";
  return run.actor === "Planner" ? "AI が計画中" : "AI が実行中";
}

function runningLine(run: ActivityRow, open: () => void) {
  const elapsed = textElement("span", "", "meta elapsed");
  elapsed.dataset.startedAt = run.startedAt ?? "";
  elapsed.textContent = elapsedLabel(run.startedAt);
  const row = group(
    "div",
    "running-line",
    statusGlyph("ai"),
    ...refNodes(
      run.taskRef ?? run.goalRef ?? run.taskId ?? run.goalId ?? run.id,
    ),
    modelTitle("span", run.taskTitle ?? run.goalTitle ?? "", "grow"),
    textElement("span", runningState(run), "meta"),
    elapsed,
  );
  if (!run.taskId && !run.goalId) return row;
  const link = action("", `run:${run.id}`, open, "link running-link");
  link.append(row);
  return link;
}

function elapsedLabel(startedAt: string | null) {
  const started = startedAt ? Date.parse(startedAt) : Number.NaN;
  return Number.isFinite(started)
    ? formatDuration(Math.max(0, Date.now() - started))
    : "—";
}

function workplaceRow(
  key: string,
  state: WorkState,
  kind: string,
  ref: string,
  title: string,
  since: string | null | undefined,
  open: () => void,
) {
  const row = action("", key, open, "workplace-row");
  const heading = textElement("bdi", title, "workplace-row-title");
  const elapsed = textElement("span", "", "meta workplace-row-time");
  if (since && Number.isFinite(Date.parse(since))) {
    elapsed.className += " elapsed";
    elapsed.dataset.startedAt = since;
    elapsed.textContent = elapsedLabel(since);
  }
  row.append(
    workStateMark(state),
    textElement("span", kind, "meta workplace-row-kind"),
    ...refNodes(ref),
    heading,
    elapsed,
    textElement("span", "開く", "workplace-row-open"),
  );
  return group("li", "", row);
}

function decisionRef({ id, subject }: PanelInboxItem) {
  return (
    subject.taskRef ??
    subject.ref ??
    subject.goalRef ??
    subject.taskId ??
    subject.goalId ??
    subject.proposalId ??
    id
  );
}

function decisionNumber({ taskRef, ref, goalRef }: PanelInboxItem["subject"]) {
  const refs = [taskRef, ref, goalRef];
  return (
    refs.find((value) => value && /^G\d+-\d+$/.test(value)) ??
    refs.find((value) => value && /^G\d+$/.test(value))
  );
}

function decisionTarget(item: PanelInboxItem) {
  return (
    decisionNumber(item.subject) ??
    (item.kind === "goal-registration" ? "＋ Goal" : "ab")
  );
}

function decisionRow(
  item: PanelInboxItem,
  { kind, question }: ReturnType<typeof decisionPresentation>,
  open: () => void,
  prefix: string,
) {
  const title = decisionQuestionText(question);
  return workplaceRow(
    `${prefix}:${item.id}`,
    "yours",
    kind,
    decisionTarget(item),
    title,
    item.at,
    open,
  );
}

function goalSection(title: string, children: Node[]) {
  return group(
    "section",
    "goal-section",
    textElement("h2", title),
    ...children,
  );
}

const cancelPendingAction = new WeakMap<HTMLElement, () => boolean>();

function goalDisclosure(
  label: string,
  closeLabel: string,
  key: string,
  opened: Set<string>,
  content: HTMLElement,
) {
  const toggle = action(
    "",
    key,
    () => {
      if (opened.has(key)) {
        for (const confirmation of content.querySelectorAll<HTMLElement>(
          "[data-operator-confirming]",
        )) {
          if (!cancelPendingAction.get(confirmation)?.()) return;
        }
        for (const editor of content.querySelectorAll<HTMLElement>(
          "[data-policy-editing]",
        )) {
          for (const key of ["policy-cancel", "cancel-rule", "policy-reload"]) {
            if (editor.dataset.policyEditing === undefined) break;
            const cancel = Array.from(editor.querySelectorAll("button")).find(
              ({ dataset }) => dataset.focusKey === key,
            );
            if (cancel && !cancel.disabled) cancel.click();
          }
          if (editor.dataset.policyEditing !== undefined) return;
        }
        opened.delete(key);
        toggle.focus({ preventScroll: true });
      } else opened.add(key);
      update();
    },
    "link goal-disclosure",
  );
  content.id = key;
  toggle.setAttribute("aria-controls", key);
  function update() {
    const open = opened.has(key);
    content.hidden = !open;
    toggle.textContent = open ? closeLabel : label;
    toggle.setAttribute("aria-expanded", String(open));
  }
  update();
  return toggle;
}

function detailProgress(
  fraction: number,
  remaining: ReturnType<typeof remainingWording>,
  note?: string,
) {
  const fill = textElement("span", "");
  const percent = Math.round(fraction * 100);
  fill.style.width = `${percent}%`;
  const bar = group(
    "span",
    `work-progress${note === undefined ? "" : " thick"}`,
    fill,
  );
  bar.setAttribute("role", "progressbar");
  bar.setAttribute("aria-label", "進み");
  bar.setAttribute("aria-valuenow", String(percent));
  return group(
    "div",
    note === undefined ? "work-row-progress" : "work-header-progress",
    bar,
    textElement(
      note === undefined ? "span" : "strong",
      remaining.text,
      `work-note ${remaining.tone}`,
    ),
    ...(note === undefined ? [] : [textElement("span", note, "work-note")]),
  );
}

function detailFold(
  label: string,
  key: string,
  contents: Node[],
  open = false,
) {
  const summary = group(
    "summary",
    "work-fold-title",
    icon("chevron"),
    textElement("span", label, "work-heading"),
  );
  summary.dataset.focusKey = key;
  const fold = group(
    "details",
    "work-fold",
    summary,
    group("div", "work-fold-content", ...contents),
  );
  summary.addEventListener("click", (event) => {
    if (
      fold.open &&
      fold.querySelector("[data-operator-confirming], [data-policy-editing]")
    )
      event.preventDefault();
  });
  fold.open = open;
  return fold;
}

type WorkOperation = {
  label: string;
  target?: HTMLElement | undefined;
  reason?: string | undefined;
  danger?: boolean;
  run?: boolean;
};

function operationTargets(root: HTMLElement) {
  const controls = new Map(
    Array.from(
      root.querySelectorAll<HTMLElement>("[data-focus-key]"),
      (node) => [node.dataset.focusKey, node] as const,
    ),
  );
  return (key: string) => controls.get(key);
}

function revealOperation(root: HTMLElement, target: HTMLElement) {
  const panels: HTMLElement[] = [];
  for (
    let panel = target.parentElement;
    panel && panel !== root;
    panel = panel.parentElement
  )
    panels.unshift(panel);
  const toggles = root.querySelectorAll<HTMLElement>("button");
  for (const panel of panels) {
    if (panel.matches("details")) (panel as HTMLDetailsElement).open = true;
    else if (panel.hidden && panel.id)
      Array.from(toggles)
        .find((toggle) => toggle.getAttribute("aria-controls") === panel.id)
        ?.click();
  }
  target.focus();
}

function workMenu(
  root: HTMLElement,
  subject: "Goal" | "Task",
  id: string,
  operations: WorkOperation[],
) {
  const label = `${subject} の操作`;
  const key = `work-menu:${id}`;
  const menu = group("ul", "work-menu");
  menu.id = key;
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label);
  menu.hidden = true;
  const trigger = action(
    "",
    key,
    () => {
      if (menu.hidden) open();
      else close();
    },
    "link work-icon-button",
  );
  trigger.append(icon("more"));
  trigger.setAttribute("aria-label", label);
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-controls", key);
  const anchor = group("div", "work-menu-anchor", trigger, menu);
  const items: HTMLButtonElement[] = [];
  const updateItems: (() => void)[] = [];
  function entry({ label, target, reason, run }: WorkOperation) {
    function unavailable() {
      if (reason) return reason;
      if (!target?.isConnected || target.hidden) return "現在は使えません";
      if (
        target.closest("[data-operator-confirming]") ||
        (target.matches("button") && (target as HTMLButtonElement).disabled)
      )
        return "操作中";
      return "";
    }
    const button = action(
      label,
      key,
      () => {
        if (!target || unavailable()) return;
        close(false);
        revealOperation(root, target);
        if (
          run ||
          (target.matches(".goal-disclosure") &&
            target.getAttribute("aria-expanded") === "false")
        )
          target.click();
      },
      "link",
    );
    button.tabIndex = -1;
    button.setAttribute("role", "menuitem");
    const row = group("li", "work-menu-item", button);
    row.setAttribute("role", "none");
    const why = textElement("span", "", "work-menu-reason");
    why.id = `${key}:reason:${items.length}`;
    row.append(why);
    updateItems.push(() => {
      const message = unavailable();
      why.hidden = !message;
      why.textContent = message;
      if (message) {
        button.setAttribute("aria-disabled", "true");
        button.setAttribute("aria-describedby", why.id);
      } else {
        button.removeAttribute("aria-disabled");
        button.removeAttribute("aria-describedby");
      }
    });
    items.push(button);
    return row;
  }
  menu.append(...operations.filter(({ danger }) => !danger).map(entry));
  const dangerous = operations.filter(({ danger }) => danger);
  if (dangerous.length) {
    const list = group("ul", "work-menu-danger", ...dangerous.map(entry));
    list.setAttribute("role", "group");
    list.setAttribute("aria-label", "停止・取り消し操作");
    const wrapper = group("li", "", list);
    wrapper.setAttribute("role", "none");
    menu.append(wrapper);
  }
  function close(restore = true) {
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    if (restore) trigger.focus();
  }
  function open(last = false) {
    for (const update of updateItems) update();
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    items.at(last ? -1 : 0)?.focus();
  }
  anchor.addEventListener("focusout", ({ relatedTarget }) => {
    if (
      relatedTarget instanceof Node &&
      !anchor.contains(relatedTarget) &&
      !menu.hidden
    )
      close(false);
  });
  anchor.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      const last = event.key === "ArrowUp" || event.key === "End";
      if (menu.hidden) open(last);
      else {
        const current = items.findIndex(
          (item) => item === document.activeElement,
        );
        const index =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? items.length - 1
              : (current + items.length + (last ? -1 : 1)) % items.length;
        items[index]?.focus();
      }
    } else if (event.key === "Tab" && !menu.hidden) close();
  });
  return anchor;
}

function goalStatusMark({ mark, label }: GoalListStatus) {
  return workStateMark(mark, label);
}

function goalProgressHeader(
  goal: GoalDetail,
  tasks: ReturnType<typeof goalTaskStates>,
  status: GoalListStatus,
  running: ActivityRow[],
  prs: number[],
  nextGoals: GoalSummary[],
  open: (view: View) => void,
) {
  const decisions = goal.goalNote?.sections.decisions;
  const latest = decisions?.reduce<(typeof decisions)[number] | undefined>(
    (last, entry) =>
      !last || entry.provenance.timestampMs >= last.provenance.timestampMs
        ? entry
        : last,
    undefined,
  );
  const approvals = goal.timeline.filter(
    ({ kind }) => kind === "approved" || kind === "rejected",
  );
  const lastApproval = approvals.reduce<(typeof approvals)[number] | undefined>(
    (last, approval) => (!last || approval.at > last.at ? approval : last),
    undefined,
  );
  const decisionSummary = decisions?.length
    ? `${decisions.length} 件 · ${latest?.text ?? ""}`
    : lastApproval
      ? `${approvals.length} 件 · ${lastApproval.ref ?? goal.ref} ${lastApproval.kind === "approved" ? "承認" : "却下"}`
      : "0 件";
  const activeIds = new Set(running.map(({ taskId }) => taskId));
  const current = tasks.filter(
    ({ task, state }) => activeIds.has(task.id) || state === "ai",
  );
  const { reason } = goal.turn;
  const currentLabel = current.length
    ? current
        .map(
          ({ task, note }) =>
            `${task.ref} · ${task.workflowStage ? workflowStageLabels[task.workflowStage] : note}`,
        )
        .join("、")
    : reason.kind === "running"
      ? [reason.taskRef, turnReason(goal)].filter(Boolean).join(" · ")
      : ["planning", "decomposing"].includes(reason.kind)
        ? turnReason(goal)
        : "—";
  const next = group(
    "span",
    "goal-next-links",
    ...nextGoals.map(({ id, ref, title }) => {
      const link = action(
        "",
        `next-goal:${id}`,
        () => open({ tab: "goals", goalId: id }),
        "link",
      );
      link.append(...refNodes(ref), modelTitle("span", title));
      return link;
    }),
  );
  return group(
    "header",
    "work-detail-header goal-head",
    group(
      "div",
      "work-header-main",
      group(
        "div",
        "goal-heading",
        goalStatusMark(status),
        textElement("span", status.label, `goal-list-status ${status.mark}`),
        ...refNodes(goal.ref),
        ...(status.note ? [textElement("span", status.note, "meta")] : []),
      ),
      modelTitle("h1", goal.title, "work-heading"),
      facts([
        [
          "自動マージ",
          goal.publish.autoMerge === "off"
            ? "なし"
            : `あり · ${autoMergeLabels[goal.publish.autoMerge]}`,
        ],
        ["いまの Task", currentLabel],
        [
          "Task",
          `${goal.progress.done}/${goal.progress.total} 完了 · 実行中 ${goal.progress.running}`,
        ],
        ["PR の範囲", goalPrRange(prs)],
        ["決定", decisionSummary],
        ...(reason.kind === "waiting-for-goals" ||
        reason.kind === "dependency-cancelled"
          ? [["順番", `← ${reason.goalRefs.join("、")}`] as const]
          : []),
        ["次の Goal", nextGoals.length ? next : "—"],
      ]),
    ),
  );
}

function attentionRow(
  state: WorkState,
  title: HTMLElement,
  note: string,
  details: HTMLDetailsElement,
  {
    primary,
    primaryLabel,
    revealOnly = false,
    progress,
  }: {
    primary?: HTMLElement | undefined;
    primaryLabel?: string | undefined;
    revealOnly?: boolean;
    progress?: HTMLElement | undefined;
  } = {},
) {
  const summary = details.querySelector("summary")!;
  const toggle = action(
    "",
    `open:${summary.dataset.focusKey}`,
    () => {
      if (details.open && details.querySelector("[data-operator-confirming]"))
        return;
      if (details.open && details.contains(document.activeElement))
        toggle.focus();
      setOpen(!details.open);
    },
    "link work-icon-button",
  );
  toggle.append(icon("chevron"));
  toggle.setAttribute("aria-label", `${title.textContent} の詳細を開閉`);
  details.id = summary.dataset.focusKey!;
  toggle.setAttribute("aria-controls", details.id);
  summary.hidden = true;
  function setOpen(open: boolean) {
    details.open = open;
    toggle.setAttribute("aria-expanded", String(open));
  }
  setOpen(details.open);
  details.addEventListener("toggle", () =>
    toggle.setAttribute("aria-expanded", String(details.open)),
  );
  const failurePrimary = primary?.dataset.failurePrimary ? primary : undefined;
  if (failurePrimary) {
    failurePrimary.className = workFailurePrimaryClass(failurePrimary);
    failurePrimary.addEventListener("click", () => setOpen(true), {
      capture: true,
    });
  }
  const perform =
    failurePrimary ??
    (primary &&
      action(
        primaryLabel ?? primary.textContent ?? "",
        `primary:${primary.dataset.focusKey}`,
        () => {
          setOpen(true);
          if (
            primary.closest("[hidden]") ||
            (primary.matches("button") &&
              (primary as HTMLButtonElement).disabled)
          )
            return;
          primary.focus();
          if (!revealOnly) primary.click();
        },
        "btn primary work-primary",
      ));
  if (perform) shortenPrimary(perform);
  const requestAgain = details.querySelector<HTMLButtonElement>(
    "[data-replacement-request-again]",
  );
  requestAgain?.addEventListener("click", () => setOpen(true), {
    capture: true,
  });
  return group(
    "article",
    "work-attention-item",
    group(
      "div",
      "work-row detail",
      workStateMark(state),
      group(
        "div",
        "work-row-main",
        title,
        textElement(
          "span",
          note,
          `work-note${state === "failed" ? " danger" : ""}`,
        ),
      ),
      progress ?? textElement("span", ""),
      textElement("span", ""),
      perform && requestAgain
        ? group("div", "failure-pending-actions", perform, requestAgain)
        : (perform ?? textElement("span", "")),
      toggle,
    ),
    details,
  );
}

function goalAttentionCard(
  label: string,
  subject: { ref: string; title: string; task?: TaskSummary },
  message: string | HTMLElement,
  ...controls: Node[]
) {
  const { task } = subject;
  const details = detailFold("失敗の詳細", `goal-failure:${subject.ref}`, [
    ...(task?.attempt.current
      ? [
          textElement(
            "p",
            `試行 ${task.attempt.current}/${task.attempt.max}`,
            "meta",
          ),
        ]
      : []),
    typeof message === "string"
      ? textElement("p", message, "body-text")
      : message,
    group("div", "actions", ...controls),
  ]);
  const buttons = Array.from(
    details.querySelectorAll<HTMLButtonElement>("button"),
  );
  const classified = Boolean(details.querySelector("[data-failure-actions]"));
  const primary = classified
    ? (details.querySelector<HTMLElement>("[data-failure-primary]") ??
      undefined)
    : (buttons.find(({ dataset: { focusKey } }) =>
        /^(retry|attention-block|attention:publish):/.test(focusKey ?? ""),
      ) ??
      buttons.find(({ dataset }) =>
        dataset.focusKey?.startsWith("attention-task:"),
      ));
  const card = attentionRow(
    "failed",
    group(
      "div",
      "work-row-title",
      ...refNodes(subject.ref),
      modelTitle("span", subject.title, "work-title"),
    ),
    label,
    details,
    {
      primary,
      progress: task
        ? detailProgress(
            taskProgressFraction(task),
            taskRemaining(task, "failed"),
          )
        : undefined,
    },
  );
  card.className += " attention-card";
  return card;
}

const hostCheckBlockLabels = {
  tampered: "ホスト検査後に改変を検出",
  interrupted: "ホスト検査が中断",
  "host-fault": "ホスト検査でホスト側のエラーが発生",
} as const;

function goalIssues(goal: GoalSummary | GoalDetail, problems: Problem[][]) {
  const detail = "tasks" in goal ? goal : undefined;
  const block = detail?.hostCheckBlock;
  const taskProblems = problems.filter(([problem]) => {
    const isBlockTask = block && block.taskId === problem?.taskId;
    return (
      problem?.goalId === goal.id &&
      problem.kind !== "legacy-records-on-v2" &&
      !isBlockTask
    );
  });
  const problemTaskIds = new Set(
    taskProblems.map(([problem]) => problem?.taskId),
  );
  const failedTasks =
    goal.status === "active"
      ? (detail?.tasks ?? []).filter(
          (task) =>
            task.stage === "failed" &&
            task.id !== block?.taskId &&
            !problemTaskIds.has(task.id),
        )
      : [];
  const next = goal.nextAction;
  const publishFailure =
    goal.publish.prActionFailure?.code ??
    goal.publish.failure ??
    (next?.kind === "publish-failed" ? next.code : undefined);
  const abnormalTasks = detail
    ? taskProblems.length + failedTasks.length + Number(Boolean(block))
    : Math.max(
        taskProblems.length,
        goal.status === "active" ? goal.progress.failed : 0,
      );
  return {
    block,
    taskProblems,
    failedTasks,
    publishFailure,
    abnormal:
      abnormalTasks +
      Number(Boolean(publishFailure) || next?.kind === "pr-closed"),
  };
}

const goalHistoryTime = new Intl.DateTimeFormat("ja-JP", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const goalHistoryDate = new Intl.DateTimeFormat("ja-JP", {
  month: "numeric",
  day: "numeric",
});

function inboxTaskLink(item: PanelInboxItem, open: () => void) {
  const { taskRef } = item.subject;
  return action(
    "taskMerge" in item && item.taskMerge
      ? "マージの確認を開く"
      : taskRef
        ? `Task ${taskRef} を開く`
        : "Task を開く",
    `detail:${item.id}`,
    open,
    "link",
  );
}

function goalHistory(
  goal: GoalDetail,
  activity: PanelInboxItem[],
  watch: Watch,
  opened: Set<string>,
  open: (view: View) => void,
) {
  const recent = [
    ...activity.map((item) => {
      const ref = item.subject.taskRef ?? item.subject.goalRef ?? goal.ref;
      const v2Task = item.kind.startsWith("task-v2-");
      const { goalId, taskId } = item.subject;
      const sentence =
        v2Task || item.kind === "goal-v2-held"
          ? item.title
          : item.kind === "task-running"
            ? `${ref} を開始`
            : item.kind === "task-failed"
              ? item.title === failureReason("actor-unavailable")
                ? `${ref} · ${item.title}`
                : `${ref} が失敗（${item.title}）`
              : `${ref} が完了`;
      return {
        at: item.at,
        sentence,
        unread:
          item.state === "open" && item.kind !== "task-v2-auto-merge-sample"
            ? [item.id]
            : [],
        pr: v2Task ? goalPrLink(item) : null,
        taskLink:
          v2Task && goalId && taskId
            ? inboxTaskLink(item, () => open({ tab: "goals", goalId, taskId }))
            : null,
      };
    }),
    ...(goal.timeline ?? []).map(({ kind, at, ref, proposalKind }) => {
      const result = {
        approved: "承認",
        rejected: "却下",
        integrated: "統合",
        exported: "書き出し",
      }[kind];
      const target = ref ?? goal.ref;
      const label = proposalKind && answerLabels[proposalKind];
      const sentence = label
        ? `${target} の${/^[A-Za-z]/.test(label) ? " " : ""}${label}を${result}`
        : `${target} を${result}`;
      return { at, sentence, unread: [], pr: null, taskLink: null };
    }),
  ].sort(
    (a, b) => (Date.parse(b.at ?? "") || 0) - (Date.parse(a.at ?? "") || 0),
  );
  const today = new Date().toDateString();
  const rows = recent.map(({ at, sentence, unread, pr, taskLink }) => {
    const timestamp = Date.parse(at ?? "");
    const date = new Date(timestamp);
    const stamp = textElement(
      "time",
      Number.isFinite(timestamp)
        ? `${date.toDateString() === today ? "" : `${goalHistoryDate.format(date)} `}${goalHistoryTime.format(date)}`
        : "—",
      "meta",
    );
    if (at !== null) stamp.dateTime = at;
    const row = group(
      "li",
      "",
      stamp,
      textElement("span", sentence),
      ...(pr ? [pr] : []),
      ...(taskLink ? [taskLink] : []),
    );
    watch(row, unread);
    return row;
  });
  const preview = group("ol", "goal-history", ...rows.slice(0, 3));
  const more = group("ol", "goal-history", ...rows.slice(3));
  more.start = 4;
  return goalSection(
    "履歴",
    rows.length
      ? [
          preview,
          ...(rows.length > 3
            ? [
                more,
                goalDisclosure(
                  "すべて見る",
                  "最新 3 件だけ見る",
                  `goal-history:${goal.id}`,
                  opened,
                  more,
                ),
              ]
            : []),
        ]
      : [textElement("p", "まだ動きはありません。", "meta")],
  );
}

function goalDescription(goal: GoalDetail) {
  const purpose = goal.goalNote?.sections["purpose-acceptance"][0];
  const blocks = parseModelMarkdown(purpose?.purpose ?? goal.description);
  const acceptance =
    purpose?.acceptance.map(({ text }) => text) ?? goal.acceptance;
  const full = group(
    "div",
    "goal-section-content",
    modelAttribution(),
    ...(blocks.length
      ? [
          group(
            "div",
            "goal-markdown model-content",
            ...blocks.map(markdownBlock),
          ),
        ]
      : []),
    textElement("h3", "受け入れ条件", "goal-subhead"),
    ...(acceptance.length
      ? [
          group(
            "ul",
            "goal-checklist",
            ...acceptance.map((item) => group("li", "", markdown(item))),
          ),
        ]
      : [textElement("p", "なし", "meta")]),
    facts([
      ["アクター", goal.scope.actors.join("、") || "—"],
      ["プロファイル", goal.scope.profiles.join("、") || "—"],
      ["Task 上限", String(goal.scope.maxTasks)],
    ]),
  );
  return goalSection("目的", [full]);
}

function goalScope(goal: GoalDetail) {
  const { maxExecutionMs, maxTokens, maxRetries } = goal.budgets;
  return goalSection("範囲と予算", [
    facts([
      [
        "パス",
        group(
          "div",
          "goal-paths",
          ...goal.scope.paths.map((path) => textElement("code", path)),
        ),
      ],
      ["時間", `1 Task ${formatDuration(maxExecutionMs)}まで`],
      ["トークン", `1 Task ${formatTokens(maxTokens)} まで`],
      ["やり直し", `${maxRetries} 回まで`],
    ]),
  ]);
}

const goalDependencyStatuses = {
  done: "完了",
  active: "進行中",
  cancelled: "取り消し済み",
};

function goalDependencies(
  channel: OperatorRequest,
  goal: GoalDetail,
  selectGoal: (id: string) => void,
  refresh: ActionRefresh,
) {
  if (!goal.dependencies?.length) return [];
  const prominent =
    goal.nextAction?.kind === "dependency-cancelled"
      ? goal.nextAction.dependencies
      : [];
  return [
    goalSection("依存先の Goal", [
      group(
        "ul",
        "stack",
        ...goal.dependencies.map(({ id, ref, title, status, released }) =>
          group(
            "li",
            "rowline",
            action(ref, `dependency:${id}`, () => selectGoal(id), "link"),
            modelTitle("span", title),
            textElement(
              "span",
              released ? "外した" : goalDependencyStatuses[status],
              "meta",
            ),
            ...(goal.status === "active" &&
            goal.turn.reason.kind !== "v1-history" &&
            status !== "done" &&
            !released &&
            !prominent.some((dependency) => dependency.id === id)
              ? [
                  goalDependencyReleaseAction(
                    channel,
                    goal,
                    { id, ref },
                    refresh,
                  ),
                ]
              : []),
          ),
        ),
      ),
    ]),
  ];
}

function goalDelegationSection(
  goal: GoalDetail,
  controls: Node,
  opened: Set<string>,
) {
  const humanRegistration =
    goal.effectivePolicies["task-registration"].policy === "human";
  const humanIntegration =
    goal.effectivePolicies.integration.policy === "human";
  const integration = humanIntegration ? "人が判断" : " AI が判断";
  const summary =
    humanRegistration === humanIntegration
      ? `Task 登録も統合も${integration}`
      : `Task 登録は${humanRegistration ? "人" : " AI"}、統合は${integration}`;
  const panel = group("div", "goal-section-content", controls);
  const toggle = goalDisclosure(
    "変える",
    "閉じる",
    `goal-delegation:${goal.id}`,
    opened,
    panel,
  );
  return goalSection("任せ方", [
    group(
      "div",
      "goal-delegation-summary",
      textElement("span", summary),
      toggle,
    ),
    panel,
  ]);
}

type GoalDecisionDraft = { ask: string; text?: string; change?: string };

export function goalNoteSection(
  goal: GoalDetail,
  save: (
    edit:
      | { purpose: string; acceptance: readonly string[] }
      | { text: string; change: "implementation" | "specification" | "scope" },
    answeredAsk?: Methods["goal.editNote"]["params"]["answeredAsk"],
  ) => Promise<unknown>,
  clearBoundaryHold: () => Promise<unknown>,
  decisionDrafts?: Map<string, GoalDecisionDraft>,
) {
  const { goalNote, completionEvidence, plannerAsk } = goal;
  const nodes: HTMLElement[] = [];
  if (goal.status === "active" && goal.goalBoundaryHeld) {
    const clear = textElement(
      "button",
      "境界保留を解除して Planner セッションを破棄",
    );
    const status = textElement("p", "");
    status.setAttribute("role", "status");
    clear.addEventListener("click", () => {
      clear.disabled = true;
      void clearBoundaryHold().catch((error: unknown) => {
        status.textContent =
          error instanceof Error ? error.message : "解除できませんでした";
        clear.disabled = false;
      });
    });
    const reason = goal.goalBoundaryHoldReason;
    nodes.push(
      group(
        "div",
        "stack",
        ...(reason ? [textElement("p", `境界保留 · ${reason}`)] : []),
        clear,
        status,
      ),
    );
  }
  if (plannerAsk) nodes.push(plannerAskBlock(plannerAsk));
  if (goalNote) {
    const { sections, version, digest } = goalNote;
    const records: HTMLElement[] = Object.entries(sections).flatMap(
      ([section, entries]) =>
        entries.map((entry: object) =>
          group(
            "div",
            "stack",
            textElement("strong", section),
            textElement("pre", JSON.stringify(entry, null, 2)),
          ),
        ),
    );
    if (goal.status === "active") {
      const canonical = sections["purpose-acceptance"][0]!;
      const purpose = document.createElement("textarea");
      purpose.value = canonical.purpose;
      const criteria = canonical.acceptance.map(({ text }) => {
        const input = document.createElement("textarea");
        input.value = text;
        return input;
      });
      const decision = document.createElement("textarea");
      decision.dataset.focusKey = `goal-note-decision:${goal.id}`;
      const displayedAsk =
        plannerAsk && "text" in plannerAsk && plannerAsk.structured
          ? plannerAsk
          : undefined;
      const structured = displayedAsk?.structured;
      const answeredAsk = displayedAsk && {
        invocationId: displayedAsk.invocationId,
        holdEventId: displayedAsk.holdEventId,
        noteVersion: displayedAsk.noteVersion,
      };
      const criterionIds = structured?.criterionIds ?? [];
      const prefill = criterionIds.map((id) => `${id}: `).join("\n");
      // A draft belongs to one Planner ask. A new ask brings a new prefill.
      const askKey =
        plannerAsk && "text" in plannerAsk
          ? `${plannerAsk.invocationId}:${plannerAsk.holdEventId}:${plannerAsk.noteVersion}`
          : "";
      // A withheld or unavailable ask has no key. Keep the operator's draft.
      const stored = decisionDrafts?.get(goal.id);
      const draft =
        stored && (askKey === "" || stored.ask === askKey) ? stored : undefined;
      if (stored && !draft) decisionDrafts?.delete(goal.id);
      decision.value = draft?.text ?? prefill;
      const saveDraft = (edit: Omit<GoalDecisionDraft, "ask">) =>
        decisionDrafts?.set(goal.id, {
          ...decisionDrafts.get(goal.id),
          ...edit,
          ask: askKey || (decisionDrafts.get(goal.id)?.ask ?? ""),
        });
      const add = textElement("button", "人の判断を記録");
      const updateDecisionSubmit = () => {
        // Only criterion labels without a decision are an untouched template.
        add.disabled =
          prefill !== "" &&
          decision.value
            .split("\n")
            .every((line) => /^\s*(criterion-\S+:\s*)?$/.test(line));
      };
      updateDecisionSubmit();
      const updateDecision = () => {
        saveDraft({ text: decision.value });
        updateDecisionSubmit();
      };
      decision.addEventListener("input", updateDecision);
      const optionButtons =
        structured?.options.map(({ label, text }) => {
          const button = document.createElement("button");
          // Isolate the model label from the host-authored text.
          button.append("「", textElement("bdi", label), "」を下書きに入れる");
          button.type = "button";
          button.addEventListener("click", () => {
            const option = `${label}: ${text}`.replaceAll("\0", "\uFFFD");
            const current = decision.value.trimEnd();
            decision.value =
              current === prefill.trimEnd()
                ? `${prefill ? prefill + "\n" : ""}${option}`
                : current
                  ? `${current}\n${option}`
                  : option;
            updateDecision();
            decision.focus();
          });
          return button;
        }) ?? [];
      const change = document.createElement("select");
      for (const [value, label] of [
        ["implementation", "実装"],
        ["specification", "仕様"],
        ["scope", "範囲"],
      ]) {
        const option = textElement("option", label!);
        option.setAttribute("value", value!);
        change.append(option);
      }
      if (draft?.change !== undefined) change.value = draft.change;
      change.addEventListener("change", () =>
        saveDraft({ change: change.value }),
      );
      const status = textElement("p", "");
      status.setAttribute("role", "status");
      const apply = (edit: Parameters<typeof save>[0]) => {
        status.textContent = "保存中";
        void save(edit, "text" in edit ? answeredAsk : undefined).then(
          () => {
            status.textContent = "保存しました";
          },
          (error: unknown) => {
            status.textContent =
              error instanceof Error ? error.message : "保存できませんでした";
          },
        );
      };
      const update = textElement("button", "目的・受け入れ条件を保存");
      update.addEventListener("click", () =>
        apply({
          purpose: purpose.value,
          acceptance: criteria.map(({ value }) => value),
        }),
      );
      add.addEventListener("click", () => {
        if (add.disabled) return;
        const kind = change.value;
        if (
          kind === "implementation" ||
          kind === "specification" ||
          kind === "scope"
        )
          apply({ text: decision.value, change: kind });
      });
      records.push(
        detailFold("人の記録を編集", `goal-note-edit:${goal.id}`, [
          group(
            "div",
            "stack",
            group("label", "stack", textElement("span", "目的"), purpose),
            ...criteria.map((input, index) =>
              group(
                "label",
                "stack",
                textElement(
                  "span",
                  `受け入れ条件 ${canonical.acceptance[index]!.id}`,
                ),
                input,
              ),
            ),
            update,
            group("label", "stack", textElement("span", "判断の種類"), change),
            group(
              "label",
              "stack",
              textElement(
                "span",
                "判断（完了の証拠にする場合は受け入れ条件 ID を記載）",
              ),
              decision,
            ),
            ...optionButtons,
            add,
            status,
          ),
        ]),
      );
    }
    nodes.push(
      detailFold(`Goal ノート · v${version}`, `goal-note:${goal.id}`, [
        textElement("p", digest, "meta"),
        ...records,
      ]),
    );
  }
  if (completionEvidence) {
    nodes.push(
      detailFold("完了の証拠", `goal-evidence:${goal.id}`, [
        textElement(
          "p",
          `main ${completionEvidence.main} · Goal ノート v${completionEvidence.noteVersion}`,
          "meta",
        ),
        ...completionEvidence.evidence.map(({ criterionId, refs }) =>
          group(
            "div",
            "stack",
            textElement("strong", criterionId),
            ...refs.map(({ kind, id }) => textElement("p", `${kind} ${id}`)),
          ),
        ),
      ]),
    );
  }
  return nodes;
}

function goalDetail(
  goal: GoalDetail,
  bar: HTMLElement,
  attention: HTMLElement[],
  running: ActivityRow[],
  human: PanelInboxItem[],
  decisions: Node[],
  otherActions: Node[],
  delegation: Node,
  activity: PanelInboxItem[],
  open: (view: View) => void,
  dependencies: HTMLElement[],
  watch: Watch,
  supplementary: Node[],
  publication: HTMLElement,
  opened: Set<string>,
  openTaskRecord: (taskId: string) => void,
  stop: HTMLElement | undefined,
  summary: {
    status: GoalListStatus;
    prs: number[];
    next: GoalSummary[];
    currentTasks: readonly NowTask[];
  },
) {
  const otherCount = otherActions.filter(
    (node) =>
      node instanceof HTMLElement &&
      (node.matches("button") || node.querySelector("button")),
  ).length;
  const prDecision =
    publication.querySelector<HTMLElement>(".goal-pr-decision");
  if (prDecision) {
    const primary = Array.from(prDecision.querySelectorAll("button")).find(
      ({ dataset }) =>
        [`pr-merge:${goal.id}`, `pr-auto:${goal.id}`].includes(
          dataset.focusKey ?? "",
        ),
    );
    decisions.push(
      attentionRow(
        "yours",
        textElement(
          "span",
          `PR #${goal.publish.prNumber} の判断`,
          "work-title",
        ),
        prShortState(goal.publish),
        detailFold("PR の詳細", `goal-pr:${goal.id}`, [prDecision]),
        { primary, revealOnly: true },
      ),
    );
  }
  const sections = group(
    "div",
    "goal-side",
    ...(summary.status.note
      ? [facts([["状態の内訳", summary.status.note]])]
      : []),
    goalDescription(goal),
    ...(goal.tasks.length
      ? [
          goalSection("Task ごとの記録", [
            textElement(
              "p",
              `${goal.progress.done}/${goal.progress.total} 完了`,
              "meta",
            ),
            group(
              "ul",
              "stack",
              ...goal.tasks.map(({ id, ref, title }) =>
                group(
                  "li",
                  "rowline",
                  action(
                    ref,
                    `goal-task-record:${id}`,
                    () => openTaskRecord(id),
                    "link",
                  ),
                  modelTitle("span", title),
                ),
              ),
            ),
          ]),
        ]
      : []),
    goalScope(goal),
    publication,
    goalDelegationSection(goal, delegation, opened),
    goalHistory(goal, activity, watch, opened, open),
    ...dependencies,
    ...supplementary,
  );
  const attentionCount =
    attention.length + Number(decisions.length > 0) + otherCount;
  const tasks = goalTaskStates(goal, running, human, summary.currentTasks);
  const header = goalProgressHeader(
    goal,
    tasks,
    summary.status,
    running,
    summary.prs,
    summary.next,
    open,
  );
  if (goal.status === "discarding" || goal.discarded)
    header.append(textElement("p", turnReason(goal), "work-note"));
  const main = group(
    "div",
    "work-main",
    bar,
    header,
    group(
      "div",
      "goal-main work-detail-sections",
      ...(attention.length || decisions.length || otherActions.length
        ? [
            group(
              "section",
              "goal-section work-attention",
              ...(attentionCount
                ? [textElement("h2", "確認と操作", "work-heading")]
                : []),
              group(
                "div",
                "work-detail-list",
                ...attention,
                ...(decisions.length
                  ? [goalDecisionRows(goal, decisions)]
                  : []),
                ...(otherActions.length
                  ? [group("div", "work-other-actions stack", ...otherActions)]
                  : []),
              ),
            ),
          ]
        : []),
      group(
        "div",
        "work-detail-folds",
        taskFlow(goal, tasks, (taskId) =>
          open({ tab: "goals", goalId: goal.id, taskId }),
        ),
        detailFold("最近の出来事", `goal-record:${goal.id}`, [
          goalRecord(goal, open),
        ]),
        detailFold("詳しく", `goal-info:${goal.id}`, [sections]),
      ),
    ),
  );
  const root = group("div", "goal-detail work-detail", main);
  root.dataset.goalRef = goal.ref;
  const operations = goalOperations(root, goal);
  if (stop)
    operations.push({
      label: "Workplace を全停止",
      target: stop,
      danger: true,
      run: true,
    });
  header.append(workMenu(root, "Goal", goal.id, operations));
  return [root];
}

function goalDecisionRows(goal: GoalDetail, decisions: Node[]) {
  const label = `判断 ${decisions.length}`;
  return attentionRow(
    "yours",
    textElement("span", label, "work-title"),
    "",
    detailFold(
      label,
      `goal-decisions:${goal.id}`,
      [group("div", "work-decisions", ...decisions)],
      true,
    ),
  );
}

function goalOperations(root: HTMLElement, goal: GoalDetail): WorkOperation[] {
  if (goal.turn.reason.kind === "v1-history") return [];
  const { id, publish } = goal;
  const get = operationTargets(root);
  const controls = Array.from(
    root.querySelectorAll<HTMLButtonElement>("[data-focus-key]"),
  );
  const operation = (
    label: string,
    key: string,
    reason?: string,
    danger = false,
  ): WorkOperation => {
    const target = get(key);
    return { label, target, reason: target ? undefined : reason, danger };
  };
  const plan = get(`plan:${goal.ref}`);
  const consultations = controls.filter(({ dataset }) =>
    dataset.focusKey?.startsWith("consult:"),
  );
  const consultation = plan ?? consultations[0];
  const retryPublish = get(`attention:publish:${id}`) ?? get(`publish:${id}`);
  const prReason =
    goal.prState === "open"
      ? publish.humanReviewDiffUnavailable
        ? "ベースを確認できません"
        : publish.prActionOutcome
          ? "結果を確認中"
          : publish.checks === "pending"
            ? "チェック中"
            : prBlock(publish) ||
              (publish.autoMergeEnabled
                ? "自動マージ待ち"
                : "いまの PR 状態では使用不可")
      : "開いている PR がありません";
  const exportReason = goal.exportBlockReason
    ? exportBlockMessages[goal.exportBlockReason]
    : goal.exportPreview && goal.exportPreview.from === goal.exportPreview.to
      ? "書き出し済み"
      : goal.turn.reason.kind === "exportable"
        ? "書き出し先を確認できません"
        : "書き出せる変更がありません";
  const operations: WorkOperation[] = [
    {
      label: "Concierge に相談",
      target: consultation,
      reason: consultation ? undefined : "相談できる計画・問題がありません",
      run: true,
    },
    operation("任せ方を変える", `goal-delegation:${id}`),
    ...(!publish.taskPullRequests
      ? [
          operation(
            "ベースを更新",
            `goal-base:${id}`,
            goal.baseUpdateBlocked
              ? goalBaseBlockLabels[goal.baseUpdateBlocked.reason]
              : "更新できるベースがありません",
          ),
          goal.prState !== "open" && autoMergeBlock(goal)
            ? { label: "届け方を変える", reason: autoMergeBlock(goal) }
            : operation(
                "届け方を変える",
                `goal-delivery:${id}`,
                "届け方の設定がありません",
              ),
          {
            label: retryPublish?.textContent || "PR を作る",
            target: retryPublish,
            reason: retryPublish
              ? undefined
              : !publish.enabled
                ? "PR 公開が無効"
                : goal.prState === "open"
                  ? "PR は作成済み"
                  : goal.progress.done < goal.progress.total
                    ? `統合 ${goal.progress.done}/${goal.progress.total}`
                    : "公開の準備ができていません",
          },
          operation("マージ", `pr-merge:${id}`, prReason),
          operation(
            "自動マージ",
            `pr-auto:${id}`,
            publish.autoMergeUnavailable
              ? "GitHub の設定を確認してください"
              : autoMergeBlock(goal) || prReason,
          ),
          goal.exportBlockReason
            ? { label: "書き出し", reason: exportReason }
            : operation("書き出し", `export:${id}`, exportReason),
        ]
      : []),
  ];
  for (const button of controls) {
    const key = button.dataset.focusKey ?? "";
    if (key.startsWith("consult:") && button !== consultation) {
      const ref = goal.tasks.find(({ id }) => key === `consult:${id}`)?.ref;
      operations.push({
        label: ref ? `Concierge に相談（${ref}）` : "Concierge に相談",
        target: button,
        run: true,
      });
    }
    if (key.startsWith(`release-dependency:${id}:`))
      operations.push({
        label: button.textContent ?? "依存を外す",
        target: button,
      });
  }
  if (!operations.some(({ label }) => label.startsWith("依存を外す")))
    operations.push({ label: "依存を外す", reason: "外せる依存がありません" });
  for (const [label, key] of [
    ["自動マージを解除", `pr-off:${id}`],
    ["PR を開く", `open-pr:${id}`],
    ["Task 分割をやり直す", `retry-decomposition:${id}`],
    ["手で完了にする", `complete-after-merge:${id}`],
    ["ホスト検査を開く", `next-host-check:${id}`],
    ["書き出しコマンドをコピー", "export-goal"],
  ] as const) {
    const target = get(key);
    if (target)
      operations.push({
        label,
        target,
        run: key === "export-goal" || key === `open-pr:${id}`,
      });
  }
  if (!publish.taskPullRequests)
    operations.push(operation("PR を閉じる", `pr-close:${id}`, prReason, true));
  const combined = get(`pr-closeDiscard:${id}`);
  if (combined)
    operations.push({
      label: "PR を閉じて Goal を取り消す",
      target: combined,
      danger: true,
    });
  const discard =
    get(`discard-v2:${id}`) ??
    get(`discard-nopr:${id}`) ??
    get(`attention:publish-discard:${id}`) ??
    get(`publish-discard:${id}`) ??
    controls.find(({ dataset }) => dataset.focusKey?.startsWith("discard:"));
  if (discard)
    operations.push({
      label: "Goal を取り消す",
      target: discard,
      danger: true,
    });
  return operations;
}

const exportBlockMessages = {
  "branch-checked-out":
    "書き出し先のブランチはワークツリーでチェックアウトされています。先に別のブランチに切り替えてください。",
  "non-fast-forward":
    "書き出し先のブランチに Goal に含まれないコミットがあるため、ブランチを移動できません。",
};

const alreadyExported = (head: string) =>
  `書き出し先のブランチはすでに Goal の先端（${head.slice(0, 12)}）を指しています。`;

export function goalExport(
  channel: Pick<WorkplaceChannel, "request">,
  goal: GoalDetail,
  message: string,
  refresh: (message: string) => void,
) {
  // A blocker message from an earlier attempt is stale once the blocker is gone.
  const stale = (Object.values(exportBlockMessages) as string[]).includes(
    message,
  );
  if (
    stale &&
    (!goal.exportBlockReason ||
      exportBlockMessages[goal.exportBlockReason] !== message)
  )
    message = "";
  const area = group("div", "stack");
  const feedback = textElement("p", message, "meta decision-event");
  feedback.setAttribute("role", "status");
  if (goal.turn.reason.kind !== "exportable") {
    if (message) area.append(feedback);
    else area.hidden = true;
    return area;
  }
  const preview = goal.exportPreview;
  if (preview && preview.from === preview.to) {
    const status = alreadyExported(preview.to);
    area.append(textElement("p", status, "meta"));
    if (message && message !== status) area.append(feedback);
    return group("section", "card", area);
  }
  const blocker = goal.exportBlockReason
    ? exportBlockMessages[goal.exportBlockReason]
    : null;
  if (blocker) area.append(textElement("p", blocker, "meta"));

  const key = goal.id;
  const { text, copy, status } = commandControls(
    `agent-bootstrap export-goal-branch ${goal.ref}`,
    "CLI コマンドをコピー",
    "export-goal",
    true,
  );
  const fallback = group(
    "div",
    "stack",
    text,
    group("div", "actions", copy, status),
  );
  const start = action(
    "ブランチを書き出す",
    `export:${key}`,
    () => {
      if (start.disabled) return;
      start.disabled = true;
      feedback.hidden = false;
      feedback.textContent = "書き出し先とブランチを確認しています…";
      void channel
        .request("goal.get", { id: key })
        .then((current) => {
          if (current.ref !== goal.ref) {
            changed();
            return;
          }
          const preview = current.exportPreview;
          if (current.exportBlockReason)
            refreshStatus(exportBlockMessages[current.exportBlockReason]);
          else if (!preview) changed();
          else if (preview.from === preview.to)
            refreshStatus(alreadyExported(preview.to));
          else confirm(preview);
        })
        .catch(() => {
          feedback.textContent = "書き出しの内容を確認できませんでした。";
          start.disabled = false;
        });
    },
    "btn primary",
  );
  feedback.hidden = !message || message === blocker;
  if (preview) area.append(group("div", "actions", start));
  area.append(feedback);

  function refreshStatus(text: string) {
    start.hidden = true;
    feedback.textContent = text;
    feedback.hidden = false;
    refresh(text);
  }

  function changed() {
    const message =
      "Goal または書き出し先のブランチが変わりました。更新した内容を確認してください。";
    feedback.textContent = message;
    refresh(message);
  }

  function confirm({
    branch,
    target,
    from,
    to,
  }: NonNullable<GoalDetail["exportPreview"]>) {
    feedback.textContent = "";
    feedback.hidden = true;
    start.hidden = true;
    const cancel = action("戻る", `back-export:${key}`, () => reset());
    const submit = action(
      "書き出しを確定",
      `confirm-export:${key}`,
      () => {
        if (submit.disabled) return;
        submit.disabled = cancel.disabled = true;
        void channel
          .request("goal.export", {
            id: key,
            confirm: `export-goal-branch ${goal.ref} ${to.slice(0, 12)}`,
            expectedHead: to,
          })
          .then(({ branch }) => {
            strip.remove();
            const message = `${target} で ${branch} をレビューしてください。準備ができたらプッシュし、main へのプルリクエストを作成してください。`;
            feedback.textContent = message;
            feedback.hidden = false;
            refresh(message);
          })
          .catch((error: unknown) => {
            feedback.hidden = false;
            const code = error instanceof Error ? error.message : "";
            if (code === "branch-checked-out" || code === "non-fast-forward") {
              strip.remove();
              refreshStatus(exportBlockMessages[code]);
              return;
            }
            if (code === "already-exported") {
              strip.remove();
              refreshStatus(alreadyExported(to));
              return;
            }
            if (
              code === "stale-base" ||
              code === "goal-inactive" ||
              code === "integration-uncertain" ||
              code === "not-found"
            ) {
              strip.remove();
              changed();
              return;
            }
            if (code === "goal-export-record-failed") {
              strip.remove();
              const message = `${target} の ${branch} は更新されましたが、書き出しの完了を記録できませんでした。ブランチはすでに Goal の先端にあるので、書き出し直す必要はありません。監査記録を確認してください。`;
              feedback.textContent = message;
              refresh(message);
              return;
            }
            reset();
            feedback.textContent =
              code === "credential-leak"
                ? "資格情報の検査でブロックされたため、ブランチを書き出せませんでした。"
                : "ブランチの書き出しを確定できませんでした。";
          });
      },
      "btn primary",
    );
    const strip = group(
      "div",
      "confirm",
      group(
        "div",
        "q",
        facts([
          ["ブランチ", branch],
          ["書き出し先", target],
          ["コミット", `${from?.slice(0, 12) ?? "なし"} → ${to.slice(0, 12)}`],
        ]),
        textElement(
          "p",
          "ローカルブランチを作成または更新します。プッシュは行いません。",
        ),
      ),
      cancel,
      submit,
    );
    strip.setAttribute("role", "group");
    strip.setAttribute("aria-label", "ブランチの書き出しの確認");
    area.append(strip);
    cancel.focus();

    function reset() {
      strip.remove();
      start.hidden = false;
      start.disabled = false;
      start.focus();
    }
  }

  return group("section", "card", area, fallback);
}

function tokenBudget(
  tokens: number | null,
  max: number,
  incomplete = false,
  prefix = "",
) {
  const usage =
    tokens === null
      ? "不明"
      : `${incomplete ? "少なくとも " : ""}${formatTokens(tokens)}`;
  const label = `${usage} / ${formatTokens(max)} トークン`;
  const over = tokens !== null && max > 0 && tokens > max;
  const caption = textElement("p", prefix + label, "meta");
  if (over)
    caption.append(" ", visual("warning", "予算超過", "status-text caution"));
  return [
    caption,
    ...(tokens === null || max === 0
      ? []
      : [progress(tokens, max, label, over)]),
  ];
}

const pathViolationLabels = {
  "outside-goal": "Goal の範囲外",
  "invalid-path": "無効なパス",
  "git-control": "Git・CI の制御ファイル",
  symlink: "シンボリックリンク",
  gitlink: "Git サブモジュール",
  "type-change": "ファイルの種類の変更",
  "non-regular": "通常のファイル以外",
  "case-collision": "大文字・小文字を区別しない環境で名前が衝突",
  credential: "認証情報の検出",
  "human-review": "人の確認が必要なパス",
  protected: "保護対象のパス",
  "human-rule": "人が判断する委任ルール",
  "scope-growth-off": "範囲付与が無効",
  "symlink-target": "許可範囲外のリンク先",
  "candidate-denied": "同じ候補に拒否されたパスがある",
} as const;

function rejectedPaths(
  paths: NonNullable<NonNullable<TaskDetail["failure"]>["rejectedPaths"]>,
) {
  return group(
    "ul",
    "stack",
    ...paths.map(({ path, symlink, reason }) =>
      group(
        "li",
        "",
        textElement("code", escapeTerminalControls(path)),
        ...(reason || symlink
          ? [
              textElement(
                "span",
                `（${reason ? pathViolationLabels[reason] : "シンボリックリンク"}）`,
                "meta",
              ),
            ]
          : []),
      ),
    ),
  );
}

const executorFailureLabels: Record<ExecutorFailure["reason"], string> = {
  "no-changes": "変更なしで停止",
  "path-violation": "パス違反",
  "executor-failed": "AI の実行エラー",
  "executor-timeout": "AI の実行が時間切れ",
  "collection-failed": "変更の収集に失敗",
};

function workerScopeRequest(task: TaskDetail) {
  const { failure } = task;
  if (
    task.status === "failed" &&
    failure?.code === "needs-scope" &&
    validScopeRequest(failure.scopeRequest)
  )
    return failure.scopeRequest;
}

function actorFailureOutput(failure: { tail?: string; redacted?: true }) {
  if (failure.tail)
    return [
      group(
        "details",
        "",
        textElement("summary", "実行エラーの出力", "meta"),
        textElement("pre", failure.tail, "model-content"),
      ),
    ];
  return failure.redacted
    ? [textElement("p", "実行エラーの出力は非表示です。", "meta")]
    : [];
}

type GuestOutputView = NonNullable<
  NonNullable<TaskDetail["failure"]>["guestOutput"]
>;

function guestOutputSection(output: GuestOutputView) {
  const path = commandControls(
    output.path,
    "ログのパスをコピー",
    "copy-guest-output-path",
    false,
  );
  const notes = [
    ...("redactions" in output && output.redactions
      ? [`認証情報らしい ${output.redactions} か所を［伏せ字］にしています。`]
      : []),
    ...("withheldStreams" in output && output.withheldStreams
      ? [
          `検査を終えられなかった ${output.withheldStreams} 個の出力は保存していません。`,
        ]
      : []),
    ...("truncated" in output && output.truncated
      ? ["全体はログのファイルにあります。"]
      : []),
  ];
  return [
    group(
      "details",
      "",
      textElement("summary", "VM のコマンドの出力（最後の 60 行まで）", "meta"),
      "tail" in output && output.tail !== undefined
        ? textElement("pre", output.tail, "model-content")
        : textElement(
            "p",
            "出力は認証情報の検査を通らなかったため表示しません。",
            "meta",
          ),
      ...notes.map((note) => textElement("p", note, "meta")),
      group(
        "div",
        "actions",
        textElement("code", output.path),
        path.copy,
        path.status,
      ),
      path.text,
    ),
  ];
}

function failureCard(
  task: TaskDetail,
  command: string | undefined,
  renderFindings: ModelNoteRenderer,
) {
  if (!task.failure) return [];
  const { code, next, reviewFindings, workerNote, actorFailure } = task.failure;
  const scopeRequest = workerScopeRequest(task);
  const { executorFailure } = task;
  const paths = executorFailure?.rejectedPaths ?? task.failure.rejectedPaths;
  const retry = command
    ? commandControls(command, "やり直すコマンドをコピー", "copy-retry", true)
    : undefined;
  return [
    group(
      "div",
      "card banner-danger",
      group(
        "div",
        "rowline",
        chip("失敗", "danger"),
        textElement(
          "span",
          task.workflowVersion === "v2"
            ? failureGuide(code).summary
            : failureGuide(code).why,
          "grow",
        ),
        ...(actorFailure
          ? [textElement("span", actorFailure.label, "meta")]
          : []),
        ...(retry ? [retry.copy, retry.status] : []),
      ),
      // The scope request below already explains a needs-scope stop.
      ...(executorFailure && !scopeRequest
        ? [
            textElement(
              "p",
              executorFailureLabels[executorFailure.reason],
              "meta",
            ),
          ]
        : []),
      ...(actorFailure ? actorFailureOutput(actorFailure) : []),
      ...(task.failure.guestOutput
        ? guestOutputSection(task.failure.guestOutput)
        : []),
      ...(next ? [textElement("p", next, "meta")] : []),
      ...(scopeRequest
        ? [
            group(
              "div",
              "scope-request",
              group(
                "div",
                "rowline",
                chip("主張", "neutral"),
                textElement(
                  "p",
                  `Worker が範囲外のファイルを求めています: ${scopeRequest.paths.map(escapeTerminalControls).join("、")}`,
                  "model-content",
                ),
              ),
              ...(scopeRequest.humanReviewPaths?.map((path) =>
                group(
                  "div",
                  "actions",
                  textElement("code", escapeTerminalControls(path)),
                  cautionMark("人の確認が必要"),
                ),
              ) ?? []),
              renderFindings(
                scopeRequest.reason,
                `task-scope:${task.id}:${task.retries}`,
                "workerNote",
              ),
              ...(scopeRequest.observedPaths
                ? [
                    group("div", "rowline", chip("観測", "neutral")),
                    group(
                      "ul",
                      "",
                      ...scopeRequest.observedPaths.map((path) =>
                        group(
                          "li",
                          "",
                          textElement("code", escapeTerminalControls(path)),
                        ),
                      ),
                    ),
                  ]
                : []),
            ),
          ]
        : []),
      ...(reviewFindings !== undefined
        ? [renderFindings(reviewFindings, `task:${task.id}:${task.retries}`)]
        : []),
      ...(workerNote !== undefined
        ? [
            renderFindings(
              workerNote,
              `task-worker:${task.id}:${task.retries}`,
              "workerNote",
            ),
          ]
        : []),
      ...(paths?.length
        ? [sectionTitle("拒否されたパス"), rejectedPaths(paths)]
        : []),
      ...(workerNote === undefined && executorFailure?.report
        ? [
            group(
              "details",
              "",
              textElement("summary", "AI の実行報告", "meta"),
              textElement("pre", executorFailure.report, "model-content"),
            ),
          ]
        : []),
      ...(retry ? [retry.text] : []),
    ),
  ];
}

const verificationVerdicts = {
  pass: ["通過", "done"],
  revise: ["要修正", "caution"],
  concern: ["懸念あり", "danger"],
} as const;

const verificationStepStatuses = {
  ran: ["実行済み", "neutral"],
  passed: ["通過", "done"],
  failed: ["失敗", "danger"],
  "timed-out": ["時間切れ", "danger"],
  skipped: ["スキップ", "caution"],
  "not-run": ["実行結果なし", "caution"],
} as const;

const verificationStepReasons = {
  always: "毎回実行",
  matched: "対象パスに変更あり",
  "no-trigger": "対象パスに変更なし",
  "diff-unavailable": "差分を取得できないため実行",
} as const;

function verificationStepList(
  steps: NonNullable<
    VerificationRound["steps"] | HostCheckProposal["verificationSteps"]
  >,
) {
  return group(
    "section",
    "stack",
    textElement("h4", "検証手順", "section-title"),
    group(
      "ul",
      "stack",
      ...steps.map((step) => {
        const [label, tone] = verificationStepStatuses[step.status];
        return group(
          "li",
          "",
          group(
            "div",
            "rowline",
            textElement("code", step.name),
            chip(label, tone),
            textElement("span", verificationStepReasons[step.reason], "meta"),
            ...("exitCode" in step
              ? [
                  textElement(
                    "span",
                    `終了コード ${step.exitCode} / ${step.durationMs} ms`,
                    "meta",
                  ),
                ]
              : []),
          ),
          ...(step.matchedPaths.length || step.matchedPathsOmitted
            ? [reviewPathList(step.matchedPaths, step.matchedPathsOmitted)]
            : []),
        );
      }),
    ),
  );
}

function verificationCleanupFailure(sandboxId: string) {
  return group(
    "div",
    "reason",
    document.createTextNode("検証サンドボックスの削除に失敗しました。 "),
    textElement("code", sandboxId),
  );
}

function verificationResults(rounds: readonly VerificationRound[]) {
  return group(
    "ol",
    "stack",
    ...rounds.map(
      (
        {
          round,
          verdict,
          failure,
          runtimeCode,
          timedOut,
          totalDurationMs,
          candidate,
          note,
          cleanupFailedSandboxId,
          steps,
          failedStep,
        },
        index,
      ) => {
        const [label, tone] = verificationVerdicts[verdict];
        const code = runtimeCode ? `（${runtimeCode}）` : "";
        const warning =
          failure === "infrastructure"
            ? runtimeCode === "invalid-input"
              ? "検証用の VM を起動できませんでした（invalid-input）。テストの結果ではありません。"
              : `検証環境の失敗${code}。テストの結果ではありません。`
            : failure === "no-result"
              ? `検証は結果を返しませんでした${code}。`
              : undefined;
        const duration =
          totalDurationMs === undefined
            ? "—"
            : totalDurationMs < 1000
              ? "1 秒未満"
              : totalDurationMs < 60_000
                ? `${Math.floor(totalDurationMs / 1000)} 秒`
                : formatDuration(totalDurationMs);
        return group(
          "li",
          "",
          group(
            "div",
            "rowline",
            textElement("span", `検証 ${round} 回目`),
            chip(
              index === 0 && verdict === "pass" ? "通過（最新）" : label,
              tone,
            ),
            ...(timedOut ? [chip("時間切れ", "danger")] : []),
            textElement("span", `所要（全体） ${duration}`, "meta"),
            ...(candidate ? [textElement("code", candidate, "meta")] : []),
          ),
          ...(warning ? [textElement("p", warning, "warning")] : []),
          ...(cleanupFailedSandboxId
            ? [verificationCleanupFailure(cleanupFailedSandboxId)]
            : []),
          ...(failedStep
            ? [textElement("p", `失敗した検証手順 ${failedStep}`, "warning")]
            : []),
          ...(steps ? [verificationStepList(steps)] : []),
          ...(note
            ? [
                group(
                  "details",
                  "",
                  textElement("summary", "検証の出力", "meta"),
                  textElement("pre", note, "model-content"),
                ),
              ]
            : []),
        );
      },
    ),
  );
}

// Which attempts of a Task record the person opened or closed, by Task.
const recordOpen = new Map<string, boolean>();
const recordTime = new Intl.DateTimeFormat("ja-JP", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});
const recordDay = new Intl.DateTimeFormat("ja-JP", {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const recordTones: Record<TaskTimelineEntry["tone"], string> = {
  failed: "失敗",
  success: "成功",
  waiting: "待ち",
  concierge: "Concierge の操作",
  neutral: "",
};

function recordClock(at: string, format: Intl.DateTimeFormat) {
  const time = Date.parse(at);
  const node = textElement(
    "time",
    Number.isFinite(time) ? format.format(time) : "—",
    "record-time",
  );
  node.dateTime = at;
  return node;
}

function recordOrigin(attempt: TaskTimelineAttempt) {
  const who = {
    operator: "あなた",
    concierge: "Concierge",
    host: "自動",
    supersede: "置き換えで登録",
    plan: "計画から登録",
  }[attempt.origin];
  return attempt.beyondLimit ? `${who} · 上限を超えて` : who;
}

function recordEvent(
  at: string,
  tone: TaskTimelineEntry["tone"],
  body: Node,
  format = recordTime,
) {
  const dot = textElement(
    "span",
    tone === "concierge" ? statusGlyphs.ai : "",
    "record-dot",
  );
  dot.dataset.tone = tone;
  dot.setAttribute("aria-hidden", "true");
  return group("li", "record-event", recordClock(at, format), dot, body);
}

function recordEventText(
  entry: Pick<GoalTimelineEntry, "tone" | "text">,
  link?: HTMLAnchorElement,
) {
  const tone = recordTones[entry.tone];
  return group(
    "p",
    `record-text${entry.tone === "failed" ? " strong" : ""}`,
    ...(tone ? [textElement("span", `${tone}: `, "sr-only")] : []),
    ...(link
      ? linkedRecordText(entry.text, link)
      : [document.createTextNode(entry.text)]),
  );
}

function recordReason(reason: string) {
  return group(
    "p",
    "record-reason model-content",
    textElement("span", "Concierge の理由（AI の記述）: ", "sr-only"),
    textElement("span", "理由：", "meta"),
    textElement("bdi", reason),
  );
}

function recordReasonWithheld() {
  return textElement("p", "理由は秘密情報の可能性があるため伏せました", "meta");
}

function goalRecordClock(at: string, today: string) {
  return new Date(at).toDateString() === today ? goalHistoryTime : recordDay;
}

function recordRefLink(
  ref: string,
  view: View,
  refs: Parameters<typeof viewPath>[1],
  open: (view: View) => void,
) {
  const link = textElement("a", ref, "record-link");
  link.setAttribute("href", viewPath(view, refs));
  link.addEventListener("click", (event) => {
    if (
      event.button > 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey
    )
      return;
    event.preventDefault();
    open(view);
  });
  return link;
}

function linkedRecordText(text: string, link: HTMLAnchorElement) {
  const ref = link.textContent ?? "";
  const index = linkedRecordRefIndex(text, ref);
  if (index === undefined) return [link, document.createTextNode(` · ${text}`)];
  return [
    document.createTextNode(text.slice(0, index)),
    link,
    document.createTextNode(text.slice(index + ref.length)),
  ];
}

function goalRecord(goal: GoalDetail, open: (view: View) => void) {
  const { entries, earlierEventsOmitted, unavailable } = goal.record;
  const today = new Date().toDateString();
  const taskIds = new Map(goal.tasks.map(({ ref, id }) => [ref, id]));
  const aside = group(
    "section",
    "goal-record",
    !unavailable && entries.length
      ? group(
          "ol",
          "record-events",
          ...entries.map((entry) => {
            const { at, tone, taskRef, note, reason, reasonWithheld } = entry;
            const link = taskRef
              ? recordRefLink(
                  taskRef,
                  {
                    tab: "goals",
                    goalId: goal.id,
                    taskId: taskIds.get(taskRef) ?? taskRef,
                  },
                  { goalRef: goal.ref, taskRef },
                  open,
                )
              : undefined;
            const body = group(
              "div",
              "record-body",
              ...(link ? [] : refNodes(goal.ref)),
              recordEventText(entry, link),
            );
            if (note) body.append(textElement("p", note, "meta"));
            if (reason !== undefined)
              body.append(
                group(
                  "details",
                  "record-details",
                  textElement("summary", "Concierge の理由を見る"),
                  recordReason(reason),
                ),
              );
            else if (reasonWithheld) body.append(recordReasonWithheld());
            return recordEvent(at, tone, body, goalRecordClock(at, today));
          }),
        )
      : textElement(
          "p",
          unavailable ? "記録を読めませんでした" : "まだ出来事はありません。",
          "meta",
        ),
  );
  aside.setAttribute("aria-label", "記録");
  if (earlierEventsOmitted)
    aside.append(textElement("p", "これより前の出来事は省略しました", "meta"));
  return aside;
}

function taskRecordEntry(task: TaskDetail, entry: TaskTimelineEntry) {
  const text = recordEventText(entry);
  const body = group("div", "record-body", ...refNodes(task.ref), text);
  if (entry.note) body.append(textElement("p", entry.note, "meta"));
  if (entry.reason !== undefined) body.append(recordReason(entry.reason));
  else if (entry.reasonWithheld) body.append(recordReasonWithheld());
  if (entry.retryNote !== undefined) {
    const note = task.retryHistory.find(
      ({ attempt }) => attempt === entry.retryNote,
    )?.note;
    if (note)
      body.append(
        group(
          "details",
          "record-details",
          textElement("summary", "やり直しの指示を見る"),
          textElement("pre", note, "model-content"),
        ),
      );
  }
  if (entry.output) {
    const { tail, withheld, lines, path, truncated } = entry.output;
    body.append(
      withheld
        ? textElement(
            "p",
            "VM の出力は秘密情報の可能性があるため伏せました",
            "meta",
          )
        : group(
            "details",
            "record-details",
            textElement(
              "summary",
              `VM の出力を見る（最後の ${lines} 行${truncated ? "・途中から" : ""}）`,
            ),
            textElement("pre", tail ?? "", "record-log"),
            textElement("p", `全体: ${path}`, "meta"),
          ),
    );
  }
  if (entry.verificationRound !== undefined) {
    const round = task.verificationRounds.find(
      ({ round }) => round === entry.verificationRound,
    );
    if (round) {
      const [label] = verificationVerdicts[round.verdict];
      text.append(document.createTextNode(`（${round.round} 回目: ${label}）`));
      if (round.note || round.steps || round.failedStep || round.failure)
        body.append(
          group(
            "details",
            "record-details",
            textElement("summary", "検証の結果を見る"),
            verificationResults([round]),
          ),
        );
    }
  }
  return recordEvent(entry.at, entry.tone, body);
}

function recordEvents(task: TaskDetail, attempt: TaskTimelineAttempt) {
  const list = group(
    "ol",
    "record-events",
    ...attempt.events.map((entry) => taskRecordEntry(task, entry)),
  );
  return list;
}

/** The Task record: attempts newest first, the latest one open. */
function taskRecord(task: TaskDetail) {
  const { attempts, earlierAttemptsOmitted, attemptEventsOmitted } =
    task.timeline;
  const heading = group(
    "div",
    "record-heading",
    textElement("h2", "記録", "work-heading"),
    ...(attempts.length > 1
      ? [textElement("span", "回ごと · 新しい順", "meta")]
      : []),
  );
  const aside = group("section", "work-side task-record", heading);
  aside.tabIndex = -1;
  aside.setAttribute("aria-label", "記録");
  // Results the record could not place in an attempt stay readable below it.
  const placed = attempts.flatMap(({ events }) => events);
  const rounds = task.verificationRounds.filter(
    ({ round }) =>
      !placed.some(({ verificationRound }) => verificationRound === round),
  );
  const notes = task.retryHistory.filter(
    ({ attempt, note }) =>
      note !== null && !placed.some(({ retryNote }) => retryNote === attempt),
  );
  const extras = [
    ...(earlierAttemptsOmitted
      ? [textElement("p", "これより前の回は省略しました", "meta")]
      : []),
    ...(attemptEventsOmitted
      ? [textElement("p", "最新の回の記録を一部省略しました", "meta")]
      : []),
    ...(rounds.length
      ? [
          group(
            "details",
            "record-details",
            textElement("summary", "検証結果"),
            verificationResults(rounds),
          ),
        ]
      : []),
    ...notes.map(({ attempt, at, note }) =>
      group(
        "details",
        "record-details",
        textElement(
          "summary",
          `やり直しの指示（${attempt + 1} 回目 · ${formatTimestamp(at)}）`,
        ),
        textElement("pre", note ?? "", "model-content"),
      ),
    ),
  ];
  if (!attempts.length) {
    aside.append(textElement("p", "記録はまだありません。", "meta"), ...extras);
    return aside;
  }
  if (attempts.length === 1 && !earlierAttemptsOmitted) {
    aside.append(recordEvents(task, attempts[0]!), ...extras);
    return aside;
  }
  const list = group("div", "record-attempts");
  attempts.forEach((attempt, index) => {
    const key = `${task.id}:${attempt.attempt}`;
    const open = recordOpen.get(key) ?? index === 0;
    const events = recordEvents(task, attempt);
    events.id = `record-${task.id}-${attempt.attempt}`.replace(
      /[^A-Za-z0-9_-]/g,
      "-",
    );
    events.hidden = !open;
    const toggle = group(
      "button",
      "record-attempt",
      group(
        "span",
        "record-attempt-main",
        group(
          "span",
          "",
          textElement("span", `${attempt.attempt} 回目`, "strong"),
          textElement("span", ` · ${recordOrigin(attempt)}`, "meta"),
        ),
        textElement("span", attempt.summary, "meta record-summary"),
      ),
      recordClock(attempt.startedAt, recordDay),
      icon("chevron"),
    );
    toggle.type = "button";
    toggle.dataset.focusKey = `record:${key}`;
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-controls", events.id);
    toggle.addEventListener("click", () => {
      const next = events.hidden === true;
      events.hidden = !next;
      toggle.setAttribute("aria-expanded", String(next));
      recordOpen.set(key, next);
    });
    list.append(group("div", "record-attempt-group", toggle, events));
  });
  aside.append(list, ...extras);
  return aside;
}

function taskWaitFacts(
  wait: NonNullable<NonNullable<TaskDetail["workflow"]>["wait"]>,
) {
  const labels: Record<string, string> = {
    "operator-answer": "Operator の回答",
    planner: "Planner の回答",
    "retry-time": "再開予定時刻",
    "network-recovery": "ネットワークの復旧",
    "planner-turn": "Planner を起動",
    "planner-result": "Planner の結果を受け取る",
    investigator: "Investigator の診断",
    "investigator-result": "Investigator の診断結果を受け取る",
    "host-network-check": "ホストが通信の復旧を確認",
    "merge-queue-check": "マージ待ちを確認",
    publisher: "Task の PR を公開",
    "publish-task-pr": "Task の PR を準備",
    "check-approval-required": "Operator による検査の承認",
    "human-review": "Operator によるレビュー",
    "human-merge": "Operator によるマージの承認",
    "merge-authorization": "Operator によるマージの承認",
    "merge-queue": "マージキュー",
    "host-merge": "ホストのマージ待ち",
    "remote-checks": "GitHub のマージ条件を確認中",
    "merge-fence": "同じベースへのマージ結果を確認中",
    "merge-commit-pending": "GitHub のマージコミットを確認中",
  };
  const date = (at: string) => new Date(at).toLocaleString();
  const event = wait.nextAutomatic;
  return facts([
    ["待機対象", labels[wait.waitingFor] ?? wait.waitingFor],
    ...("prNumber" in wait && wait.prNumber
      ? ([["PR", goalPrLink(wait) ?? `PR #${wait.prNumber}`]] as const)
      : []),
    ["待機開始", date(wait.since)],
    ...("deadline" in wait && typeof wait.deadline === "string"
      ? ([["待機期限", date(wait.deadline)]] as const)
      : []),
    ["最後に進んだ時点", date(wait.lastProgressAt)],
    [
      "次に自動で起きること",
      (event && (labels[event] ?? date(event))) || "Operator の操作を待つ",
    ],
  ]);
}

const investigatorOperatorHolds = new Set([
  "investigator-human",
  "round-trip-limit",
  "revision-limit",
  "collision-limit",
  "replan-limit",
  "task-budget",
  "stage-retry-limit",
]);

function investigatorCard(workflow: NonNullable<TaskDetail["workflow"]>) {
  const { investigator, diagnosis: result } = workflow;
  if (!investigator && !result) return;
  const evidenceLabels = {
    "check-run": "CheckRun",
    trace: "Task trace",
    log: "ログ",
  };
  const actionLabels = {
    "executor-fix": "Executor に差し戻す",
    replan: "Planner に計画し直しを依頼する",
    "retry-stage": "段階をやり直す",
    "resume-task": "Task を再開する",
    "restart-task-vm": "Task の VM を再起動する",
    "release-slot": "Task の枠を返す",
    "restart-workplace-component": "Concierge を再起動する",
    human: "Operator に引き継ぐ",
    "use-resume-policy": "自動再開の条件に従う",
  };
  const reasonLabels: Record<
    NonNullable<typeof result>["decision"]["reason"],
    string
  > = {
    "hard-stop": "安全上の停止",
    "human-only-stop": "人の操作が必要",
    "budget-exceeded": "実行予算を超過",
    "checkpoint-limit": "中間保存の上限に到達",
    "clean-rebase-limit": "rebase の上限に到達",
    "collision-limit": "競合の上限に到達",
    "interrupted-limit": "中断からの再試行上限に到達",
    "journal-attempt-limit": "実行の試行上限に到達",
    "replan-limit": "計画の見直し上限に到達",
    "revision-limit": "修正回数の上限に到達",
    "round-trip-limit": "差し戻し回数の上限に到達",
    "task-budget": "Task の回復予算を使い切った",
    "stage-retry-limit": "段階の再試行上限に到達",
    "repeat-hold": "同じ理由で再度保留",
    "investigator-failed": "調査を完了できなかった",
    "invalid-diagnosis": "診断の形式が不正",
    "unknown-class": "原因を分類できなかった",
    "repeat-replacement-class": "計画の見直し後に同じ種類の問題が発生",
    "replacement-requires-human": "計画の見直しに人の判断が必要",
    "executor-session-unavailable": "Executor の会話を利用できない",
    "stage-not-retryable": "段階をやり直せない",
    "recommended-human": "調査役が人の判断を推奨",
    "repair-action-rejected": "修理操作が拒否された",
    "repair-attempt-limit": "修理の試行上限に到達",
    "repair-action-limit": "同じ修理操作の上限に到達",
    "recoverable-stop": "自動で回復できる停止",
    "recommended-executor-fix": "調査役が Executor への差し戻しを推奨",
    "recommended-replan": "調査役が計画の見直しを推奨",
    "recommended-retry-stage": "調査役が段階の再試行を推奨",
    "recommended-repair-action": "調査役が修理操作を推奨",
  };
  const diagnosis = result?.diagnosis;
  const running = investigator
    ? textElement(
        "p",
        investigator.attachment
          ? "Investigator が補足の診断を実行中"
          : "Investigator が診断中",
      )
    : undefined;
  running?.setAttribute("role", "status");
  return group(
    "section",
    "card stack",
    sectionTitle("Investigator の診断"),
    ...(running ? [running] : []),
    ...(investigator?.attachment
      ? [facts([["診断開始", new Date(investigator.since).toLocaleString()]])]
      : []),
    ...(result
      ? [
          facts([
            ...(diagnosis
              ? ([
                  ["分類", diagnosis.class],
                  ["勧める対応", actionLabels[diagnosis.recommended]],
                ] as const)
              : []),
            ["Conductor が決めた対応", actionLabels[result.decision.action]],
            [
              "振り分けの理由",
              reasonLabels[result.decision.reason] ?? "理由を確認できません",
            ],
          ]),
          ...(diagnosis
            ? [
                textElement("p", "根拠", "meta"),
                group(
                  "ul",
                  "stack",
                  ...diagnosis.evidence.map(({ kind, ref }) =>
                    group(
                      "li",
                      "stack",
                      textElement("span", evidenceLabels[kind], "meta"),
                      textElement("pre", escapeTerminalControls(ref)),
                    ),
                  ),
                ),
              ]
            : [textElement("p", "診断の根拠は表示できません。", "meta")]),
        ]
      : []),
  );
}

export function checkApprovalControls(
  task: TaskDetail,
  channel: OperatorRequest,
  refresh: () => void,
) {
  const workflow = task.workflow;
  if (!workflow) return;
  const { question } = workflow;
  const controls = [
    taskWorkflowControls(task, channel, refresh),
    investigatorCard(workflow),
  ].filter((node) => node !== undefined);
  if (!question)
    return controls.length > 1
      ? group("div", "stack", ...controls)
      : controls[0];
  let status = "終了";
  if (question.response !== null) status = "回答済み";
  else if (question.pending) {
    if (question.canAnswer) status = "Operator の回答待ち";
    else if (workflow.wait?.nextAutomatic === "planner-result")
      status = "Planner が回答を作成中";
    else if (workflow.wait?.waitingFor === "planner")
      status = "Planner の起動待ち";
    else status = "保留中";
  }
  const card = group(
    "section",
    "card stack",
    sectionTitle("Executor の質問"),
    facts([["状態", status]]),
    textElement(
      "pre",
      escapeTerminalControls(question.text ?? "質問の本文は利用できません。"),
    ),
    ...(question.evidence
      ? [
          textElement("p", "質問の根拠", "meta"),
          textElement("pre", escapeTerminalControls(question.evidence)),
        ]
      : []),
    ...(question.escalation
      ? [
          textElement("p", "Planner が Operator に回した理由", "meta"),
          textElement("pre", escapeTerminalControls(question.escalation)),
        ]
      : []),
    ...(question.reason ? [facts([["理由", question.reason]])] : []),
    ...(question.response !== null
      ? [
          textElement(
            "p",
            question.writer === "human"
              ? "Operator の回答"
              : question.writer === "planner"
                ? "Planner の回答"
                : "回答",
            "meta",
          ),
          textElement("pre", escapeTerminalControls(question.response)),
        ]
      : []),
  );
  if (question.pending && question.canAnswer) {
    const answer = document.createElement("textarea");
    answer.setAttribute("aria-label", "Executor への回答");
    answer.maxLength = 2048;
    const feedback = textElement("p", "", "meta");
    feedback.setAttribute("role", "status");
    const submit = action("回答して再開", `answer-question:${task.id}`, () => {
      submit.disabled = true;
      void channel
        .request("task.answerQuestion", {
          id: task.id,
          revision: workflow.revision,
          questionId: question.id,
          text: answer.value,
        })
        .then(refresh, (error: unknown) => {
          feedback.textContent =
            error instanceof Error && error.message === "scan-incomplete"
              ? "機密情報の検査が未完了のため、回答を保存できませんでした。"
              : error instanceof Error
                ? error.message
                : "回答を保存できませんでした";
          submit.disabled = false;
        });
    });
    card.append(answer, submit, feedback);
  }

  return controls.length ? group("div", "stack", card, ...controls) : card;
}

function taskMergeReviewPaths(
  merge: NonNullable<NonNullable<TaskDetail["workflow"]>["merge"]>,
) {
  return group(
    "div",
    "stack",
    textElement("p", "人による確認が必要なパス", "meta"),
    textElement("pre", merge.humanReviewPaths?.join("\n") || "なし"),
    textElement("p", "保護対象のパス", "meta"),
    textElement("pre", merge.protectedPaths?.join("\n") || "なし"),
  );
}

function taskMergeControls(
  id: string,
  revision: number,
  merge: NonNullable<NonNullable<TaskDetail["workflow"]>["merge"]>,
  channel: OperatorRequest,
  refresh: () => void,
) {
  const { actions, reviewDigest } = merge;
  if (
    !actions ||
    !reviewDigest ||
    !merge.humanReviewPaths ||
    !merge.protectedPaths
  )
    return textElement(
      "p",
      "確認対象のパスを読み込めないため、マージを承認できません。",
      "meta",
    );
  const feedback = textElement("p", "", "meta");
  feedback.setAttribute("role", "status");
  const methods = ["squash", "merge"] as const;
  const buttons = methods
    .filter((method) => actions[method])
    .map((method) =>
      action(
        method === "squash" ? "Squash でマージ" : "Merge commit でマージ",
        `task-merge:${id}:${method}`,
        () => {
          buttons.forEach((button) => (button.disabled = true));
          void channel
            .request("task.merge", { id, revision, method, reviewDigest })
            .then(refresh, (error: unknown) => {
              feedback.textContent =
                error instanceof Error ? error.message : "操作に失敗しました";
              buttons.forEach((button) => (button.disabled = false));
            });
        },
      ),
    );
  return group(
    "div",
    "stack",
    taskMergeReviewPaths(merge),
    group("div", "rowline", ...buttons),
    feedback,
  );
}

function taskReviewControls(
  task: TaskDetail,
  workflow: NonNullable<TaskDetail["workflow"]>,
  channel: OperatorRequest,
  refresh: () => void,
) {
  const feedback = textElement("p", "", "meta");
  feedback.setAttribute("role", "status");
  const review = workflow.merge;
  const reviewDigest =
    review?.humanReviewPaths && review.protectedPaths
      ? review.reviewDigest
      : undefined;
  const defaultMethod = review?.defaultMethod ?? "squash";
  const methods = reviewDigest ? [defaultMethod, undefined] : [undefined];
  const buttons = methods.map((merge) =>
    action(
      merge ? "承認してマージ" : "承認のみ",
      `task-approve:${task.id}:${merge ?? "only"}`,
      () => {
        buttons.forEach((button) => (button.disabled = true));
        void channel
          .request("task.review", {
            id: task.id,
            revision: workflow.revision,
            action: "approve",
            ...(merge && reviewDigest ? { merge, reviewDigest } : {}),
          })
          .then(refresh, (error: unknown) => {
            feedback.textContent =
              error instanceof Error ? error.message : "操作に失敗しました";
            buttons.forEach((button) => (button.disabled = false));
          });
      },
      merge ? "btn primary" : "btn secondary",
    ),
  );
  return group(
    "div",
    "stack",
    review && reviewDigest
      ? taskMergeReviewPaths(review)
      : textElement(
          "p",
          "確認対象のパスを読み込めないため、マージを承認できません。",
          "meta",
        ),
    group("div", "rowline", ...buttons),
    feedback,
  );
}

function taskReviseControls(
  id: string,
  revision: number,
  channel: OperatorRequest,
  refresh: () => void,
) {
  const note = document.createElement("textarea");
  note.rows = 3;
  const label = textElement("label", "修正指示", "stack");
  label.append(note);
  const feedback = textElement("p", "", "meta");
  feedback.setAttribute("role", "status");
  const submit = action("修正を依頼", `task-revise:${id}`, () => {
    if (!note.value.trim() || Array.from(note.value).length > retryNoteLimit) {
      feedback.textContent = `修正指示を ${retryNoteLimit} 文字以内で入力してください。`;
      note.focus();
      return;
    }
    feedback.textContent = "";
    submit.disabled = true;
    void channel
      .request("task.review", {
        id,
        revision,
        action: "revise",
        note: note.value,
      })
      .then(refresh, (error: unknown) => {
        feedback.textContent =
          error instanceof Error ? error.message : "操作に失敗しました";
        submit.disabled = false;
      });
  });
  return detailFold("修正を依頼", `task-revise-form:${id}`, [
    label,
    submit,
    feedback,
  ]);
}

function hostCheckInputDelta(
  since: NonNullable<
    NonNullable<HostCheckProposal["checks"][number]["carryOver"]>["since"]
  >,
) {
  return group(
    "div",
    "stack",
    textElement("h5", "前回の承認から変わった入力", "section-title"),
    facts([
      [
        "トリガー・既定の監視対象などのパス",
        proposalList([
          ...since.changedPaths.map(escapeTerminalControls),
          ...(since.truncated ? ["ほか省略"] : []),
        ]),
      ],
      ["検査の宣言", since.declarationChanged ? "変更あり" : "変更なし"],
      [
        "argv[0] の実パス・SHA-256",
        since.executableChanged ? "変更あり" : "変更なし",
      ],
      ["キーチェーン項目", since.keychainChanged ? "変更あり" : "変更なし"],
      ...(since.environmentChanged === undefined
        ? []
        : [
            [
              "依存パッケージの環境",
              since.environmentChanged ? "変更あり" : "変更なし",
            ] as const,
          ]),
      ...(since.protectedPathsChanged === undefined
        ? []
        : [
            [
              "保護パス",
              since.protectedPathsChanged ? "変更あり" : "変更なし",
            ] as const,
          ]),
    ]),
  );
}

function taskHostCheckControls(
  task: TaskDetail,
  channel: OperatorRequest,
  refresh: () => void,
) {
  const form = taskHostCheckForm(task, channel, refresh);
  return form
    ? group("section", "card stack", form.evidence, form.controls)
    : textElement("p", "ホスト検査の承認内容を表示できません。", "meta");
}

function taskHostCheckForm(
  task: TaskDetail,
  channel: OperatorRequest,
  refresh: () => void,
  declineOptions?: (reject: () => Promise<void>) => {
    button: HTMLButtonElement;
    choices: HTMLElement;
  },
  stageApproval?: (text: string, apply: () => Promise<void>) => Promise<void>,
) {
  const request = task.hostCheckRequest;
  if (!request) return;
  const {
    base,
    candidate,
    approvalDigest,
    checks,
    revision,
    exposure,
    carryOverDiff,
    carryOverNotice,
    previousPinUnavailable,
    protectedPaths,
  } = request;
  const acknowledge = textElement("input", "", "check");
  acknowledge.type = "checkbox";
  acknowledge.dataset.focusKey = `task-host-check:exposure:${task.id}`;
  const canApprove =
    channel.allowHostChecks === true && !previousPinUnavailable;
  const feedback = textElement("p", "", "meta");
  feedback.setAttribute("role", "status");
  let sending = false;
  let stale = false;
  const approve = action(
    "承認して実行",
    `task-host-check:approve:${task.id}`,
    () => void send("approve"),
    "btn primary",
  );
  approve.dataset.decisionShortcut = "y";
  const reject = action(
    "却下",
    `task-host-check:reject:${task.id}`,
    () => void send("reject"),
    "btn danger",
  );
  const decline = declineOptions?.(() => send("reject", true));
  const update = () => {
    reject.disabled = sending || stale;
    if (decline) decline.button.disabled = reject.disabled;
    acknowledge.disabled = reject.disabled || !canApprove;
    approve.disabled = acknowledge.disabled || !acknowledge.checked;
  };
  acknowledge.addEventListener("change", update);
  update();

  async function send(decision: "approve" | "reject", fromOptions = false) {
    if ((decision === "approve" ? approve : reject).disabled) {
      if (fromOptions) throw new Error("最新の検査内容を確認してください。");
      return;
    }
    sending = true;
    feedback.textContent = "";
    update();
    let applied = false;
    try {
      const apply = async () => {
        await channel.request("task.answerHostCheck", {
          taskId: task.id,
          revision,
          decision,
          approvalDigest,
          acknowledgeExposure: decision === "approve",
        });
        applied = true;
        if (!fromOptions) refresh();
      };
      if (decision === "approve" && stageApproval)
        await stageApproval("検査を承認", apply);
      else await apply();
    } catch (error) {
      const code = error instanceof Error ? error.message : "write-failed";
      feedback.textContent =
        code === "stale-task-stage"
          ? "Task の状態が変わりました。最新の内容を確認してください。"
          : answerError(code);
      stale = code === "stale-task-stage" || code === "stale-digest";
      if (fromOptions) throw new Error(feedback.textContent);
    } finally {
      if (!applied) {
        sending = false;
        update();
      }
    }
  }

  const evidence = group(
    "div",
    "stack",
    sectionTitle("ホスト検査の承認"),
    ...checks.map((check) =>
      group(
        "div",
        "stack",
        textElement("h4", escapeTerminalControls(check.name)),
        facts([
          [
            "実行コマンド（argv）",
            textElement(
              "code",
              escapeTerminalControls(JSON.stringify(check.argv)),
            ),
          ],
          [
            "環境変数名",
            proposalList(check.envNames.map(escapeTerminalControls)),
          ],
          [
            "キーチェーンのサービス名",
            proposalList(check.keychainServices.map(escapeTerminalControls)),
          ],
          ["VM の数", String(check.vmCount)],
          ["制限時間", `${check.timeoutMs.toLocaleString()} ms`],
          [
            "判定に一致したパス",
            proposalList(check.matchedPaths.map(escapeTerminalControls)),
          ],
        ]),
        ...(check.carryOver?.since
          ? [hostCheckInputDelta(check.carryOver.since)]
          : []),
      ),
    ),
    ...(carryOverNotice
      ? [textElement("p", escapeTerminalControls(carryOverNotice), "meta")]
      : []),
    facts([
      ["基点", textElement("code", base)],
      ["候補", textElement("code", candidate)],
      ...(carryOverDiff
        ? [
            [
              "前回の承認からの変更ファイル",
              proposalList([
                ...carryOverDiff.changedPaths.map(escapeTerminalControls),
                ...(carryOverDiff.truncated ? ["ほか省略"] : []),
              ]),
            ] as const,
          ]
        : []),
      [
        "変更された保護パス",
        proposalList(protectedPaths.map(escapeTerminalControls)),
      ],
      ["承認ダイジェスト", textElement("code", approvalDigest)],
    ]),
  );
  const controls = group(
    "div",
    "stack",
    textElement("p", escapeTerminalControls(exposure), "warning"),
    group(
      "label",
      "rowline",
      acknowledge,
      textElement("span", "ホストでの実行範囲を確認しました"),
    ),
    group("div", "rowline", approve, decline?.button ?? reject),
    ...(decline ? [decline.choices] : []),
    ...(channel.allowHostChecks !== true
      ? [
          textElement(
            "p",
            answerError("bridge-host-checks-disabled"),
            "warning",
          ),
        ]
      : []),
    ...(previousPinUnavailable
      ? [
          textElement(
            "p",
            "現在の実行ファイルを確認できません。修復してから「承認内容を再確認」を選んでください。",
            "warning",
          ),
        ]
      : []),
    feedback,
  );
  return { evidence, controls };
}

function v2TaskWithdrawalControls(
  task: TaskDetail,
  channel: OperatorRequest,
  refresh: () => void,
) {
  const { id, workflow } = task;
  if (
    !workflow ||
    workflow.holdReason === "merged-unbound" ||
    v2TaskActionStateError("withdraw", {
      state: workflow,
      revision: workflow.revision,
      goalDiscarding: false,
      hostCheckPresent: Boolean(task.hostCheckJob),
    })
  )
    return;
  const { revision } = workflow;
  const key = `task-withdraw:${id}`;
  const feedback = textElement("p", "", "meta");
  feedback.setAttribute("role", "status");
  const open = action("取り下げる", key, () => {
    if (open.hidden || open.disabled) return;
    area.dataset.operatorConfirming = "true";
    open.hidden = true;
    confirmation.hidden = false;
    feedback.textContent = "";
    cancel.focus();
  });
  const cancel = action("戻る", `${key}:cancel`, () => {
    closeConfirmation();
    feedback.textContent = "";
    open.focus();
  });
  const submit = action(
    "取り下げる",
    `${key}:confirm`,
    () => {
      if (submit.disabled) return;
      submit.disabled = cancel.disabled = true;
      feedback.textContent = "Task の取り下げを依頼しています。";
      void channel
        .request("task.review", { id, revision, action: "withdraw" })
        .then((receipt) => {
          if (!receipt) throw new Error("invalid-transition");
          closeConfirmation();
          open.disabled = true;
          feedback.textContent = "Task の取り下げを依頼しました。";
          refresh();
        })
        .catch((error: unknown) => {
          feedback.textContent = taskChangeError(error);
          submit.disabled = cancel.disabled = false;
          submit.focus();
        });
    },
    "btn primary",
  );
  const confirmation = group(
    "div",
    "confirm stack task-change-confirm",
    textElement("p", "この Task を取り下げますか？"),
    group("div", "actions", cancel, submit),
  );
  confirmation.hidden = true;
  const area = group("div", "stack", open, confirmation, feedback);
  function closeConfirmation() {
    delete area.dataset.operatorConfirming;
    confirmation.hidden = true;
    open.hidden = false;
  }
  return area;
}

function taskWorkflowControls(
  task: TaskDetail,
  channel: OperatorRequest,
  refresh: () => void,
  stageAnswer?: (text: string, apply: () => Promise<void>) => Promise<void>,
) {
  const workflow = task.workflow;
  if (!workflow) return;
  const { revision } = workflow;
  async function applyReview(
    label: string,
    action: "resume" | "accept-merged",
  ) {
    const apply = async () => {
      await channel.request("task.review", {
        id: task.id,
        revision,
        action,
      });
      refresh();
    };
    if (stageAnswer) await stageAnswer(label, apply);
    else await apply();
  }
  const resumeControls = (label: string, confidential = false) => {
    const feedback = textElement("p", "", "meta");
    feedback.setAttribute("role", "status");
    const resume = action(label, `recovery-resume:${task.id}`, () => {
      resume.disabled = true;
      void applyReview(label, "resume")
        .catch((error: unknown) => {
          feedback.textContent =
            error instanceof Error ? error.message : "操作に失敗しました";
        })
        .finally(() => {
          resume.disabled = false;
        });
    });
    if (confidential) {
      resume.className = "btn primary";
      const override = action(
        "誤検知として通す",
        `false-positive:${task.id}`,
        () => {},
      );
      override.disabled = true;
      return [
        group("div", "actions", resume, override),
        textElement(
          "p",
          "誤検知の承認は Workplace から記録できません。",
          "meta",
        ),
        feedback,
      ];
    }
    return [resume, feedback];
  };
  const displayWait = workflow.wait;
  if (workflow.holdReason === "executor-question" && workflow.question?.pending)
    return displayWait ? taskWaitFacts(displayWait) : undefined;
  if (workflow.holdReason === "merged-unbound") {
    const feedback = textElement("p", "", "meta");
    feedback.setAttribute("role", "status");
    const accept = action(
      "マージを受け入れる",
      `accept-merged:${task.id}`,
      () => {
        accept.disabled = true;
        void applyReview("マージを受け入れる", "accept-merged")
          .catch((error: unknown) => {
            feedback.textContent =
              error instanceof Error ? error.message : "操作に失敗しました";
          })
          .finally(() => {
            accept.disabled = false;
          });
      },
    );
    return group(
      "section",
      "card stack",
      sectionTitle("GitHub のマージを確認"),
      textElement(
        "p",
        "PR は GitHub でマージ済みです。このマージをホストの承認と結びつけられなかったため、Task は保留中です。GitHub で内容を確認してマージを受け入れると、この Task を完了として記録します。",
      ),
      ...(workflow.mergedObservation ? [accept, feedback] : []),
    );
  }
  const wait = workflow.recoveryWait;
  if (wait) {
    const { condition, deadlineMs } = wait.stop;
    return group(
      "section",
      "card stack",
      sectionTitle("自動再開を待っています"),
      ...(displayWait ? [taskWaitFacts(displayWait)] : []),
      facts([
        ["待機開始", new Date(wait.startedAtMs).toLocaleString()],
        [
          "再開条件",
          condition.kind === "time"
            ? new Date(condition.retryAtMs).toLocaleString()
            : "ホストが通信の復旧を確認",
        ],
        ["待機期限", new Date(deadlineMs).toLocaleString()],
      ]),
      ...resumeControls("待機を解除して再開"),
    );
  }
  const request = workflow.checkApproval;
  if (!request) {
    const hold = workflow.holdReason;
    if (hold === "host-check-required" && task.hostCheckJob?.taskId === task.id)
      return displayWait ? taskWaitFacts(displayWait) : undefined;
    if (hold === "host-check-required")
      return group(
        "div",
        "stack",
        taskHostCheckControls(task, channel, refresh),
        ...resumeControls("承認内容を再確認"),
        ...(displayWait ? [taskWaitFacts(displayWait)] : []),
      );
    const hostCheckStop = {
      "host-check-inputs-unavailable":
        "検証 VM とホスト検査の環境アーカイブが一致しません。環境を確認してから再開してください。",
      "host-check-fault":
        "ホスト検査に障害が発生しました。原因を修復してからブロックを解除してください。",
      "host-check-tampered":
        "ホスト検査中に承認済みの入力や保護対象が変わりました。変更を確認してからブロックを解除してください。",
      "host-check-interrupted":
        "ホスト検査が中断されました。残っている VM やプロセスを確認してからブロックを解除してください。",
    } as const;
    if (hold && Object.hasOwn(hostCheckStop, hold))
      return group(
        "div",
        "stack",
        textElement(
          "p",
          hostCheckStop[hold as keyof typeof hostCheckStop],
          "warning",
        ),
        ...(task.hostCheckJob ? [] : resumeControls("再開")),
      );
    if (!hold) {
      const { merge, reviewTier } = workflow;
      const controls =
        displayWait?.waitingFor === "human-review"
          ? taskReviewControls(task, workflow, channel, refresh)
          : merge?.actions &&
            taskMergeControls(
              task.id,
              workflow.revision,
              merge,
              channel,
              refresh,
            );
      const tierReasons: Record<string, string> = {
        "project-human-only": "プロジェクト設定",
        "goal-auto-merge-off": "Goal の自動マージがオフ",
        "human-review-paths": "人の確認が必要なパス",
        "repository-control-paths":
          "リポジトリの制御またはエージェントの指示ファイル",
        "protected-paths": "検査の保護パスまたは採点入力",
        "check-approval": "今回の検査に人の承認あり",
        "size-limit": "変更量の上限を超過",
        "diff-unavailable": "差分を確認できない",
        "rule-approval-void": "Goal の自動マージ設定が変更された",
        "human-approval-not-carried": "rebase 後に人の承認を引き継げなかった",
        "ai-review-unavailable": "AI レビューの記録を確認できない",
        "check-evidence-unavailable":
          "現在の設定に対応する検査結果を確認できない",
      };
      const rows = [
        ...(displayWait ? [taskWaitFacts(displayWait)] : []),
        ...(merge?.approvalCarriedFrom
          ? [
              facts([
                [
                  "承認の引き継ぎ元",
                  `carried from ${merge.approvalCarriedFrom}`,
                ],
              ]),
            ]
          : []),
        ...(reviewTier
          ? [
              facts([
                ["レビューの階層", reviewTier.tier === "human" ? "人" : "AI"],
                ...(reviewTier.reasons.length
                  ? [
                      [
                        "理由",
                        reviewTier.reasons
                          .map((reason) => tierReasons[reason] ?? reason)
                          .join("、"),
                      ] as [string, string],
                    ]
                  : []),
                ...(reviewTier.paths.length
                  ? [
                      ["対象パス", reviewPathList(reviewTier.paths)] as [
                        string,
                        Node,
                      ],
                    ]
                  : []),
              ]),
            ]
          : []),
        ...(displayWait &&
        "reason" in displayWait &&
        displayWait.reason === "remote-enforcement-unverified"
          ? [
              textElement(
                "p",
                "GitHub で最新の基点を要求する保護を確認できません (remote-enforcement-unverified)。自動マージを待機しています。",
                "meta",
              ),
            ]
          : []),
        ...(workflow.canRevise
          ? [taskReviseControls(task.id, workflow.revision, channel, refresh)]
          : []),
        ...(controls ? [controls] : []),
      ];
      return rows.length ? group("section", "card stack", ...rows) : undefined;
    }
    const guide = failureGuide(hold);
    const scopeHold =
      hold === "needs-scope" ||
      (hold === "investigator-human" &&
        workflow.originalHoldReason === "needs-scope");
    const message =
      hold === task.failure?.code
        ? []
        : [
            textElement(
              "p",
              hold === "merge-method-not-allowed"
                ? `GitHub が選択したマージ方式を許可していません (${hold})。再開して、もう一方の方式を承認してください。`
                : hold === "merge-unconfirmed"
                  ? `送ったマージの結果を確認できていません (${hold})。GitHub で PR を確認してください。マージ済みなら再開すると完了を記録します。マージをやめる場合は Task を取り下げるか PR を閉じてください。それまで同じ基点の他の Task はマージしません。`
                  : scopeHold
                    ? guide.summary
                    : `${guide.summary} (${hold})。 ${guide.why}`,
              "meta",
            ),
          ];
    if (workflow.originalHoldReason)
      message.push(
        textElement(
          "p",
          `元の保留理由 · ${holdReason(workflow.originalHoldReason, "理由を確認できません")}`,
          "meta",
        ),
      );
    if (scopeHold)
      message.push(
        textElement(
          "p",
          "「再開」すると、同じ Task で範囲外のファイルも編集できます。人のレビュー対象のファイルを変更した場合は、マージの前に人が確認します。",
          "meta",
        ),
      );
    const atBudgetLimit =
      hold === "task-budget" || hold === "stage-retry-limit";
    const canResume =
      scopeHold ||
      investigatorOperatorHolds.has(hold) ||
      [
        "approval-stale",
        "rebase-empty",
        "clean-rebase-limit",
        "merge-blocked",
        "merge-unconfirmed",
        "merge-rejected",
        "merge-method-not-allowed",
        "approval-inputs-unavailable",
        "remote-checks-failed",
        "remote-merge-queue",
      ].includes(hold) ||
      hold === "investigator-replan" ||
      hold === "recovery-deadline-passed";
    if (workflow.question?.pending && hold === "credential-leak")
      return group(
        "section",
        "card stack",
        ...message,
        textElement(
          "p",
          "機密情報が入った原因を解消してから再開してください。Executor は新しい会話で始めます。",
          "meta",
        ),
        ...(displayWait ? [taskWaitFacts(displayWait)] : []),
        ...(stageAnswer
          ? resumeControls("捨ててやり直す", true)
          : resumeControls("再開")),
      );
    if (!canResume)
      return displayWait
        ? group("section", "card stack", ...message, taskWaitFacts(displayWait))
        : message[0];
    const usage = workflow.recoveryUsage;
    return group(
      "section",
      "card stack",
      ...message,
      ...(displayWait ? [taskWaitFacts(displayWait)] : []),
      ...(usage && atBudgetLimit
        ? [
            facts([
              ["自動回復の試行回数", usage.attempts.toLocaleString()],
              [
                "自動回復の経過時間",
                `${Math.floor(usage.elapsedMs / 1_000).toLocaleString()} 秒`,
              ],
            ]),
          ]
        : []),
      ...resumeControls("再開"),
    );
  }
  const feedback = textElement("p", "", "meta");
  feedback.setAttribute("role", "status");
  const choices = [
    ["approve-checks", "検査の変更を承認"],
    ["reject-checks", "検査の変更を差し戻す"],
  ] as const;
  const buttons = choices.map(([choice, label]) =>
    action(label, `${choice}:${task.id}`, () => {
      buttons.forEach((button) => (button.disabled = true));
      void channel
        .request("task.review", {
          id: task.id,
          revision: request.revision,
          action: choice,
        })
        .then(refresh, (error: unknown) => {
          feedback.textContent =
            error instanceof Error ? error.message : "操作に失敗しました";
          buttons.forEach((button) => (button.disabled = false));
        });
    }),
  );
  return group(
    "section",
    "card stack",
    sectionTitle("検査の変更を確認"),
    ...(displayWait ? [taskWaitFacts(displayWait)] : []),
    ...checkDefinitionEvidence(request),
    group("div", "rowline", ...buttons),
    feedback,
  );
}

function checkDefinitionEvidence(
  request: NonNullable<NonNullable<TaskDetail["workflow"]>["checkApproval"]>,
) {
  const displayDiff = (text: string) =>
    text.split("\n").map(escapeTerminalControls).join("\n");
  return [
    facts([
      ["基点", request.base],
      ["候補", request.head],
    ]),
    ...(request.definitionDiff
      ? [
          textElement("h4", "変更前の検査定義"),
          textElement(
            "pre",
            displayDiff(JSON.stringify(request.definitionDiff.before, null, 2)),
          ),
          textElement("h4", "変更後の検査定義"),
          textElement(
            "pre",
            displayDiff(JSON.stringify(request.definitionDiff.after, null, 2)),
          ),
        ]
      : []),
    ...(request.definitionDiffOmitted
      ? [
          textElement(
            "p",
            "検査定義の差分が表示上限を超えました。承認前に、対象の状態ディレクトリにある repository.git で差分を確認してください。",
            "meta",
          ),
          ...diffHint(
            gitDiffCommand(request.base, request.head, [declarationPath]),
          ),
        ]
      : []),
    ...(request.inputsChanged.length
      ? [
          textElement("h4", "変更された採点入力"),
          group(
            "ul",
            "stack",
            ...request.inputsChanged.map((path) =>
              textElement("li", escapeTerminalControls(path)),
            ),
          ),
        ]
      : []),
    ...(request.inputPatch !== null
      ? [textElement("pre", displayDiff(request.inputPatch))]
      : []),
    ...(request.inputPatchOmitted
      ? [
          textElement(
            "p",
            "採点入力の差分が表示上限を超えました。承認前に、対象の状態ディレクトリにある repository.git で差分を確認してください。",
            "meta",
          ),
          ...diffHint(
            gitDiffCommand(
              request.base,
              request.head,
              request.inputsOmitted ? [] : request.inputsChanged,
            ),
          ),
        ]
      : []),
    ...(request.inputsOmitted
      ? [textElement("p", `ほか ${request.inputsOmitted} 件`, "meta")]
      : []),
  ];
}

function taskDetail(
  task: TaskDetail,
  delegation: HTMLElement | undefined,
  pending: PanelInboxItem | undefined,
  openDecisions: () => void,
  command: string | undefined,
  retry: Node | undefined,
  hostCheckClear: HTMLElement | undefined,
  renderFindings: ModelNoteRenderer,
  openTask: (id: string) => void,
  checkControls?: HTMLElement,
  nowTask?: NowTask,
  v2Withdrawal?: HTMLElement,
) {
  const needsDecision = Boolean(pending && !aiPending(pending));
  // A blocked host check stops all work, but only its own Task failed.
  const ownBlock = task.hostCheckJob?.taskId === task.id;
  const ownClear = ownBlock ? hostCheckClear : undefined;
  const diagnosing = task.workflow?.investigator?.attachment === false;
  const hold = task.workflow?.holdReason;
  const investigatorHandoff = investigatorOperatorHolds.has(hold ?? "");
  const replanning = hold === "investigator-replan";
  const current =
    ownBlock ||
    (nowTask?.state === "human" && hold && hold !== "merged-unbound")
      ? undefined
      : nowTask;
  const taskState = currentTaskState(
    ownBlock
      ? "failed"
      : diagnosing || replanning
        ? "ai"
        : investigatorHandoff
          ? "yours"
          : taskWorkState(
              {
                ...task,
                workflowHoldReason: hold ?? task.workflowHoldReason ?? null,
              },
              {
                blocked: false,
                needsDecision,
                running: Boolean(task.runningHostCheck),
              },
            ),
    current,
  );
  const currentStage = ownBlock
    ? "awaiting-host-check"
    : (task.failure?.stage ?? task.stage);
  const currentIndex =
    currentStage === "awaiting-host-check"
      ? taskStages.indexOf("review")
      : currentStage === "cancelled"
        ? taskStages.indexOf("done")
        : Math.max(
            0,
            taskStages.findIndex((stage) => stage === currentStage),
          );
  const stageLabels = ["順番", "実行", "検証・レビュー", "統合", "完了"];
  const stages = group(
    "ol",
    "work-stages",
    ...taskStages.map((stage, index) => {
      const active = index === currentIndex;
      const failed = active && taskState === "failed";
      const owner = active
        ? taskState
        : index < currentIndex || stage === "done"
          ? "done"
          : stage === "registered"
            ? "waiting"
            : stage === "awaiting-integration" &&
                task.effectiveIntegrationPolicy.policy === "human"
              ? "yours"
              : "ai";
      const item = group(
        "li",
        `work-stage${index <= currentIndex ? " passed" : ""}${failed ? " danger" : ""}`,
        workStateMark(owner),
        textElement("span", stageLabels[index]!, "work-stage-label"),
      );
      if (active) item.setAttribute("aria-current", "step");
      return item;
    }),
  );
  stages.setAttribute("role", "list");
  stages.setAttribute("aria-label", "工程");
  const note =
    currentTaskNote(current) ??
    (task.runningHostCheck
      ? "ホスト検査中"
      : ownClear
        ? "ホスト検査で停止"
        : diagnosing
          ? "Investigator が診断中"
          : investigatorHandoff || replanning
            ? failureGuide(hold).summary
            : taskFlowNote(task, undefined, false, needsDecision));
  const summary =
    taskState === "ai" || taskState === "waiting"
      ? [note || workStateLabel(taskState), "あなたは待つだけ"].join(" · ")
      : note;
  const header = group(
    "header",
    "work-detail-header",
    group(
      "div",
      "work-header-main",
      group(
        "div",
        "goal-heading",
        workStateMark(taskState),
        ...refNodes(task.ref),
        modelTitle("h1", task.title, "work-heading"),
      ),
      detailProgress(
        taskProgressFraction(
          task.failure ? { ...task, failureStage: task.failure.stage } : task,
        ),
        taskRemaining(task, taskState),
        summary,
      ),
    ),
  );
  const pr = task.pullRequest && goalPrLink(task.pullRequest);
  const prLine = textElement("p", "", "meta");
  if (pr) prLine.append("この Task は ", pr, " に含まれます");
  const review = pending?.kind === "task-v2-review" ? pending : undefined;
  const reviewPr = review && goalPrLink(review);
  const decision =
    pending && !review && pending.kind !== "task-v2-merge"
      ? action(
          pending.kind === "host-check" ? "ホスト検査を開く" : "判断する",
          "task-decision",
          openDecisions,
          "btn primary",
        )
      : undefined;
  const changes = group("div", "stack", ...(retry ? [retry] : []));
  const retryButton = task.failure
    ? (changes.querySelector<HTMLElement>("[data-failure-primary]") ??
      undefined)
    : operationTargets(changes)(`retry:${task.id}`);
  const failure = failureCard(task, command, renderFindings);
  const inspectFailure =
    task.failure && failureGuide(task.failure.code).fix === "investigate"
      ? action("詳細を見る", `failure-detail:${task.id}`, () => {
          record.open = true;
          record.querySelector("summary")?.focus();
        })
      : undefined;
  if (inspectFailure) inspectFailure.dataset.failurePrimary = "true";
  const needsAttention =
    taskState === "failed" ||
    (taskState !== "ai" && Boolean(task.failure)) ||
    needsDecision ||
    Boolean(task.attention);
  const attention = needsAttention
    ? attentionRow(
        taskState === "failed" ? "failed" : "yours",
        textElement(
          "span",
          taskState === "failed" ? "あなた" : "あなたの番",
          "work-title",
        ),
        ownBlock && task.hostCheckJob
          ? hostCheckBlockLabels[task.hostCheckJob.status]
          : task.failure
            ? task.workflowVersion === "v2"
              ? failureGuide(task.failure.code).summary
              : failureGuide(task.failure.code).why
            : (task.attention ?? note),
        detailFold("対応の詳細", `task-attention:${task.id}`, [
          ...(ownClear ? [ownClear] : []),
          ...(decision ? [decision] : []),
          ...(review
            ? [
                textElement(
                  "p",
                  "差分を確認してから承認してください。修正の依頼にはターミナルを使えます。",
                ),
                ...(reviewPr ? [reviewPr] : []),
                textElement(
                  "code",
                  `agent-bootstrap task-review ${task.ref} approve`,
                ),
                textElement(
                  "code",
                  `agent-bootstrap task-review ${task.ref} revise --note-file <path>`,
                ),
              ]
            : []),
          ...(taskState === "failed" || task.failure ? [changes] : []),
          ...(task.attention ? [textElement("p", task.attention, "meta")] : []),
        ]),
        {
          primary:
            ownClear?.querySelector("button") ??
            decision ??
            retryButton ??
            inspectFailure,
          primaryLabel: ownClear ? "ホスト検査を開く" : undefined,
          revealOnly: Boolean(ownClear),
        },
      )
    : undefined;
  const info = detailFold("情報", `task-info:${task.id}`, [
    facts([
      ...(note ? [["状態の内訳", note] as const] : []),
      ["パス", task.paths.join(", ") || "—"],
      ...(task.outsideGoalPaths
        ? [
            [
              "Goal の範囲外の計画パス",
              reviewPathList(task.outsideGoalPaths),
            ] as [string, Node],
          ]
        : []),
      ["試行", `${task.attempt.current} / ${task.attempt.max}`],
      [
        "経過時間",
        `${formatDuration(task.elapsedMs)}（上限 ${formatDuration(task.budgets.maxExecutionMs)}）`,
      ],
      [
        "実行者",
        task.executions.find(
          ({ actor, mode }) => actor === "Executor" && mode === "task",
        )?.harness === "codex"
          ? "Executor（Codex）"
          : task.actor,
      ],
    ]),
    ...tokenBudget(
      task.tokensUsed,
      task.budgets.maxTokens,
      task.tokensIncomplete,
    ),
    ...(delegation
      ? [group("section", "stack", sectionTitle("統合の判断者"), delegation)]
      : []),
    ...(pr ? [prLine] : []),
    ...(task.retired
      ? [
          taskChangeResult(
            task.ref,
            task.retired.kind === "superseded"
              ? task.retired.replacement
              : undefined,
            openTask,
          ),
        ]
      : []),
    ...(task.supersedes
      ? [
          group(
            "p",
            "meta",
            taskReplacementLink(task.supersedes, openTask),
            document.createTextNode(" の置き換え"),
          ),
        ]
      : []),
    ...(task.scopeGrants
      ? [
          group(
            "section",
            "stack",
            sectionTitle("付与されたパス"),
            group(
              "ul",
              "stack",
              ...task.scopeGrants.map(({ path, categories }) =>
                group(
                  "li",
                  "rowline",
                  textElement("code", path),
                  ...scopeGrantChips(categories),
                ),
              ),
            ),
            ...(task.scopeGrantsOmitted
              ? [
                  textElement(
                    "p",
                    `ほか ${task.scopeGrantsOmitted} 件を省略`,
                    "meta",
                  ),
                ]
              : []),
          ),
        ]
      : []),
    ...(task.category
      ? [modelBox("計画で申告されたカテゴリー", [task.category])]
      : []),
    ...(task.description ? [modelBox("説明", [task.description])] : []),
    modelBox("受け入れ条件", task.acceptance),
    ...(task.environment
      ? [
          modelBox("依存の更新", [
            task.environment.update.packages === "all"
              ? "すべてのパッケージ"
              : task.environment.update.packages.join(", "),
            task.environment.update.allowMajor
              ? "メジャー更新を許可"
              : "宣言された範囲内で更新",
          ]),
        ]
      : []),
    ...(task.packageDiff
      ? [
          ...(task.packageDiff.added.length
            ? [
                modelBox(
                  "追加された依存",
                  packageDiffLines(
                    task.packageDiff.added,
                    task.packageDiff.totals.added,
                  ),
                ),
              ]
            : []),
          ...(task.packageDiff.removed.length
            ? [
                modelBox(
                  "削除された依存",
                  packageDiffLines(
                    task.packageDiff.removed,
                    task.packageDiff.totals.removed,
                  ),
                ),
              ]
            : []),
          ...(task.packageDiff.changed.length
            ? [
                modelBox(
                  "変更された依存",
                  packageDiffLines(
                    task.packageDiff.changed.map(
                      ({ name, from, to }) =>
                        `${from.map((version) => `${name}@${version}`).join(", ")} → ${to.map((version) => `${name}@${version}`).join(", ")}`,
                    ),
                    task.packageDiff.totals.changed,
                  ),
                ),
              ]
            : []),
        ]
      : []),
  ]);
  const situationItems: Node[] = [
    ...(checkControls ? [checkControls] : []),
    ...(v2Withdrawal ? [v2Withdrawal] : []),
    // Another Task's block still stops this one; keep its controls reachable.
    ...(hostCheckClear && !ownClear ? [hostCheckClear] : []),
    ...(!attention && decision ? [decision] : []),
    ...(taskState !== "failed" && !task.failure && retry ? [changes] : []),
    ...failure,
    ...(task.integrationNotice
      ? [
          textElement(
            "p",
            task.integrationNotice === "verification-diff-unavailable"
              ? "検証対象の差分を取得できなかったため、統合を保留しています。"
              : "検証手順の選択が変わり、統合承認が失効したため、Task を再検証します。",
            "meta",
          ),
        ]
      : []),
    ...hostCheckResults(task),
    ...(!task.verificationRounds?.length && task.verificationNote
      ? [
          sectionTitle("検証の失敗出力"),
          group(
            "details",
            "",
            textElement("summary", "検証の出力", "meta"),
            textElement("pre", task.verificationNote, "model-content"),
          ),
        ]
      : []),
  ];
  if (!situationItems.length)
    situationItems.push(
      textElement("p", "いま対応することはありません。", "meta"),
    );
  // The record is history; what still needs action stays in the main column.
  const record = detailFold(
    task.failure ? "失敗の詳細" : "いまの状況",
    `task-record:${task.id}`,
    situationItems,
  );
  info
    .querySelector(".work-fold-content")
    ?.append(
      sectionTitle("最近の実行"),
      ...(task.executions.length
        ? task.executions.map(
            ({
              actor,
              mode,
              status,
              startedAt,
              finishedAt,
              tokens,
              harness,
              model,
              environment,
              projectInstructionsVersion,
              code,
              next,
            }) =>
              group(
                "div",
                "stack",
                textElement(
                  "p",
                  `${actor === "Planner" ? "AI が計画" : actor === "Reviewer" ? "AI が検証・レビュー" : "AI が実行"}${harness === "codex" ? "（Codex）" : ""}${model ? ` / ${model}` : ""} / ${mode} / ${status} · ${formatTimestamp(startedAt)} → ${formatTimestamp(finishedAt)}${environment ? ` · 環境 ${environment.key}（${environment.failure ? failureReason(environment.failure) : environment.cacheHit ? "キャッシュ" : "ビルド"}）` : ""}`,
                  "meta",
                ),
                ...(projectInstructionsVersion === undefined
                  ? []
                  : [
                      textElement(
                        "p",
                        `プロジェクト指示 バージョン ${projectInstructionsVersion}`,
                        "meta",
                      ),
                    ]),
                ...tokenBudget(tokens, task.budgets.maxTokens),
                ...(code ? [textElement("code", code)] : []),
                ...(next ? [textElement("p", next, "meta")] : []),
              ),
          )
        : [textElement("p", "実行はありません。", "meta")]),
    );
  const main = group(
    "div",
    "work-main",
    header,
    group(
      "div",
      "work-detail-sections",
      ...(attention ? [attention] : []),
      stages,
    ),
    group("div", "work-detail-folds", info, record),
  );
  const root = group(
    "div",
    "task-detail work-detail work-split",
    main,
    taskRecord(task),
  );
  const operations = taskOperations(task, root, delegation);
  if (operations.length)
    header.append(workMenu(root, "Task", task.id, operations));
  return [root];
}

function taskOperations(
  task: TaskDetail,
  root: HTMLElement,
  delegation: HTMLElement | undefined,
): WorkOperation[] {
  const get = operationTargets(root);
  const { id } = task;
  const stopped = task.hostCheckJob
    ? "ホスト検査で停止中"
    : task.stage === "awaiting-host-check"
      ? "ホスト検査待ち"
      : task.stage === "awaiting-integration"
        ? "統合待ち"
        : task.stage === "running" || task.stage === "review"
          ? "実行中"
          : task.stage === "done" || task.stage === "cancelled"
            ? workStateLabel(task.stage)
            : undefined;
  const operation = (
    label: string,
    key: string,
    reason: string,
    run = false,
  ): WorkOperation => {
    const target = get(key);
    return { label, target, reason: target ? undefined : reason, run };
  };
  const operations: WorkOperation[] = delegation
    ? [
        operation(
          "やり直す",
          `retry:${id}`,
          stopped ??
            (task.status === "failed" ? "やり直し不可" : "失敗時に使用可"),
        ),
        operation(
          "範囲を足して置き換える",
          `task-supersede:${id}`,
          stopped ?? "置き換え不可",
        ),
        {
          label: "統合の判断者を変える",
          target: delegation.querySelector("button") ?? undefined,
        },
        operation(
          "置き換えを頼む",
          `task-supersede:${id}:consult`,
          stopped ?? "置き換え案が必要な失敗時に使用可",
          true,
        ),
        operation(
          "やり直すコマンドをコピー",
          "copy-retry",
          stopped ?? "コマンドがありません",
          true,
        ),
      ]
    : [];
  for (const [label, key] of [
    ["この案で置き換える", `task-supersede:${id}:worker`],
    ["Concierge の案を開く", `task-supersede:${id}:draft`],
    ["ホスト検査のブロックを解除", "clear-host-check"],
    ["判断を開く", "task-decision"],
  ] as const) {
    const target = get(key);
    if (target) operations.push({ label, target });
  }
  if (delegation || get(`task-withdraw:${id}`))
    operations.push({
      ...operation(
        "取り下げる",
        `task-withdraw:${id}`,
        stopped ?? "取り下げ不可",
        Boolean(task.workflow),
      ),
      danger: true,
    });
  return operations;
}

type OperatorRequest = Pick<WorkplaceChannel, "request"> &
  Partial<Pick<WorkplaceChannel, "allowHostChecks">>;

function hostCheckResults(task: TaskDetail) {
  if (
    !task.runningHostCheck &&
    !task.hostChecks?.length &&
    !task.hostCheckCarryOvers?.length
  )
    return [];
  const card = group(
    "section",
    "card stack",
    sectionTitle("ホストで実行する検査"),
  );
  if (task.runningHostCheck) {
    const { name, startedAt } = task.runningHostCheck;
    const elapsed = textElement(
      "span",
      elapsedLabel(startedAt),
      "meta elapsed",
    );
    elapsed.dataset.startedAt = startedAt ?? "";
    card.append(
      group(
        "div",
        "rowline",
        chip("実行中", "ai"),
        textElement("span", name),
        elapsed,
      ),
    );
  }
  for (const {
    proposalId,
    sourceProposalId,
    approvedAt,
    approver,
    changedPaths,
    truncated,
  } of task.hostCheckCarryOvers ?? []) {
    card.append(
      group(
        "details",
        "stack",
        textElement("summary", "前回のホスト検査の承認を引き継ぎました"),
        facts([
          ["今回の提案", proposalId],
          ["承認元の提案", sourceProposalId],
          [
            "承認者",
            approver.channel === "operator-ui" ? "操作画面の操作者" : "人",
          ],
          ["承認日時", new Date(approvedAt).toLocaleString("ja-JP")],
          [
            "前回の承認からの変更ファイル",
            proposalList([
              ...changedPaths.map(escapeTerminalControls),
              ...(truncated ? ["ほか省略"] : []),
            ]),
          ],
        ]),
      ),
    );
  }
  for (const {
    name,
    exitStatus,
    signal,
    timedOut,
    durationMs,
    tail,
    failure,
    cleanupFailed,
    tampered,
  } of task.hostChecks ?? []) {
    const passed =
      exitStatus === 0 &&
      !signal &&
      !timedOut &&
      !failure &&
      !cleanupFailed &&
      !tampered;
    const outcome = [
      exitStatus !== null && `終了コード ${exitStatus}`,
      signal,
      timedOut && "タイムアウト",
      failure,
      cleanupFailed && "cleanup",
      tampered && "改変を検出",
      formatDuration(durationMs),
    ]
      .filter(Boolean)
      .join(" · ");
    card.append(
      group(
        "div",
        "rowline",
        chip(passed ? "合格" : "失敗", passed ? "done" : "danger"),
        textElement("span", name),
        textElement("span", outcome, "meta"),
      ),
    );
    if (tail)
      card.append(
        group(
          "details",
          "",
          textElement("summary", "検査の出力（末尾・マスク済み）", "meta"),
          textElement("pre", tail, "model-content"),
        ),
      );
  }
  return [card];
}

function hostCheckBlock(
  channel: OperatorRequest,
  job: NonNullable<TaskDetail["hostCheckJob"]>,
  refresh: ActionRefresh,
) {
  const { name, status, proposalId, fault, signal } = job;
  const instructions = (
    {
      tampered:
        "対象の設定と承認の状態を調べ、必要な修復をしてから解除してください。",
      interrupted:
        "doctor で検査の MSB_HOME を確認し、残っている VM を片付けてから解除してください。",
      "host-fault":
        "エラーの原因を解消してから解除してください。ホスト検査には再承認が必要です。",
    } as const
  )[status];
  return group(
    "div",
    "card banner-danger",
    sectionTitle(hostCheckBlockLabels[status]),
    textElement("p", name),
    ...(fault ? [textElement("code", fault)] : []),
    ...(signal ? [textElement("code", signal)] : []),
    textElement(
      "p",
      "この対象の Task、統合、修正、AI による回答、公開を停止しています。新しい VM ジョブも開始できません。",
    ),
    textElement("p", instructions),
    confirmedAction(
      "ホスト検査のブロックを解除",
      "clear-host-check",
      async () => ({
        lines: [instructions],
        phrase: `clear-interrupted-host-check ${proposalId}`,
        danger: true,
        apply: (confirm) =>
          channel.request("hostCheck.clearInterrupted", {
            id: proposalId,
            confirm,
          }),
      }),
      refresh,
    ),
  );
}

function hostCheckScopeEvidence(
  evidence: NonNullable<HostCheckProposal["scopeGrowthEnvironment"]>,
) {
  const statuses = { added: "追加", deleted: "削除", modified: "変更" };
  return group(
    "section",
    "stack",
    sectionTitle("環境の鍵ファイルへの範囲付与"),
    proposalList(evidence.paths),
    textElement("h5", "package.json の scripts 差分"),
    ...(evidence.scripts.length
      ? evidence.scripts.map(({ path, diff, truncated }) =>
          group(
            "div",
            "stack",
            textElement("code", path),
            diff
              ? textElement("pre", diff)
              : textElement(
                  "p",
                  diff === null || truncated
                    ? "差分を表示できません。"
                    : "変更なし",
                  "meta",
                ),
            ...(truncated
              ? [textElement("p", "一部を省略しました。", "meta")]
              : []),
          ),
        )
      : [
          textElement(
            "p",
            evidence.truncated ? "表示できる差分はありません。" : "変更なし",
            "meta",
          ),
        ]),
    textElement("h5", "ロックファイルの変更"),
    ...(evidence.lockfiles.length
      ? [
          group(
            "ul",
            "stack",
            ...evidence.lockfiles.map(({ path, status, added, removed }) =>
              group(
                "li",
                "rowline",
                textElement("code", path),
                textElement("span", statuses[status]),
                textElement(
                  "span",
                  added === null ? "バイナリ" : `+${added} −${removed}`,
                  "meta",
                ),
              ),
            ),
          ),
        ]
      : [
          textElement(
            "p",
            evidence.truncated ? "表示できる変更はありません。" : "変更なし",
            "meta",
          ),
        ]),
    ...(evidence.truncated
      ? [
          textElement(
            "p",
            "一部を省略しました。ファイルと差分で全体を確認してください。",
            "meta",
          ),
        ]
      : []),
  );
}

function hostCheckDecision(
  channel: Pick<WorkplaceChannel, "request">,
  proposal: HostCheckProposal,
  title: string,
  canAnswer: () => boolean,
  canApprove: boolean,
  answer: (params: PanelAnswer) => Promise<void>,
  inline = false,
) {
  const { approvalDigest, protectedPaths, humanReviewPaths } = proposal;
  const separateIntegration =
    humanReviewPaths.length > 0 ||
    proposal.humanReviewPathsOmitted > 0 ||
    proposal.protectedPathsOmitted > 0;
  const hasPaths = protectedPaths.length > 0 || separateIntegration;
  const truncated =
    proposal.diffStatTruncated ||
    proposal.protectedPathsOmitted > 0 ||
    proposal.humanReviewPathsOmitted > 0 ||
    proposal.checks.some(({ matchedPathsOmitted }) => matchedPathsOmitted > 0);
  const digest = commandControls(
    approvalDigest,
    "ダイジェストをコピー",
    `host-check:copy:${proposal.id}`,
    false,
  );
  const shortDigest = textElement("code", approvalDigest.slice(0, 12));
  shortDigest.title = approvalDigest;
  const exposure = textElement("input", "", "check");
  const paths = textElement("input", "", "check");
  exposure.type = paths.type = "checkbox";
  exposure.dataset.focusKey = `host-check:exposure:${proposal.id}`;
  paths.dataset.focusKey = `host-check:paths:${proposal.id}`;
  const status = textElement("p", "", "status-error");
  status.setAttribute("role", "status");
  let sending = false;
  let stale = false;
  const approve = action(
    "承認",
    `host-check:approve:${proposal.id}`,
    () => void send("approve"),
    "btn primary",
  );
  approve.dataset.decisionShortcut = "y";
  const combined = action(
    "承認して、通ったら統合",
    `host-check:integrate:${proposal.id}`,
    () => void send("approve", true),
  );
  const reject = action(
    "却下",
    `host-check:reject:${proposal.id}`,
    () => void send("reject"),
  );
  exposure.addEventListener("change", update);
  paths.addEventListener("change", update);
  update();

  function update() {
    const unavailable = sending || stale || !canAnswer();
    reject.disabled = unavailable;
    exposure.disabled = paths.disabled = unavailable || !canApprove;
    approve.disabled =
      exposure.disabled || !exposure.checked || (hasPaths && !paths.checked);
    combined.disabled = approve.disabled || separateIntegration;
  }

  async function send(
    decision: PanelAnswer["decision"],
    integrate = false,
    fromOptions = false,
  ) {
    update();
    const button =
      decision === "reject" ? reject : integrate ? combined : approve;
    if (button.disabled) {
      if (fromOptions) throw new Error("最新の検査内容を確認してください。");
      return;
    }
    sending = true;
    status.textContent = "";
    update();
    try {
      await answer({
        id: proposal.id,
        digest: proposal.digest,
        decision,
        ...(decision === "approve" &&
          exposure.checked && { approvalDigest, acknowledgeExposure: true }),
        ...(integrate && {
          integrateOnPass: { acknowledgeProtected: [...protectedPaths] },
        }),
      });
    } catch (error) {
      const code = error instanceof Error ? error.message : "write-failed";
      stale = [
        "stale-digest",
        "stale-policy",
        "invalid-transition",
        "human-review-required",
      ].includes(code);
      status.textContent = answerError(code);
      if (fromOptions) throw new Error(status.textContent);
    } finally {
      sending = false;
      update();
    }
  }

  const checkEvidence = proposal.checks.map((check) =>
    group(
      "section",
      "stack",
      textElement("h4", check.name, "section-title"),
      facts([
        [
          "条件に一致したパス",
          reviewPathList(check.matchedPaths, check.matchedPathsOmitted),
        ],
        [
          "実行コマンド（argv）",
          textElement(
            "pre",
            JSON.stringify(check.argv, null, 2)
              .split("\n")
              .map(escapeTerminalControls)
              .join("\n"),
          ),
        ],
        ["環境変数名", proposalList(check.envNames)],
        ["キーチェーンのサービス名", proposalList(check.keychainServices)],
        ["VM の数", String(check.vmCount)],
      ]),
      ...(check.carryOver?.since
        ? [hostCheckInputDelta(check.carryOver.since)]
        : []),
    ),
  );
  const exposureLabel = group(
    "label",
    "rowline",
    exposure,
    textElement("span", "この検査がアクセスできる範囲を確認しました。"),
  );
  const pathsLabel = group(
    "label",
    "rowline",
    paths,
    textElement("span", "表示されたパスの変更を確認しました。"),
  );
  const actions = group(
    "div",
    "actions",
    ...(inline ? [approve, combined] : [reject, combined, approve]),
  );
  const controls = group("div", "stack");
  if (inline)
    controls.append(
      textElement(
        "p",
        "検査はこの Mac であなたの権限で動き、ネットワーク、ファイル、キーチェーンを使えます。",
        "warning",
      ),
      ...(!canApprove
        ? [
            textElement(
              "p",
              answerError("bridge-host-checks-disabled"),
              "warning",
            ),
          ]
        : []),
      exposureLabel,
      ...(hasPaths
        ? [
            facts([
              [
                "保護対象のパス",
                reviewPathList(protectedPaths, proposal.protectedPathsOmitted),
              ],
              [
                "人の確認が必要なパス",
                reviewPathList(
                  humanReviewPaths,
                  proposal.humanReviewPathsOmitted,
                ),
              ],
            ]),
            pathsLabel,
          ]
        : []),
      actions,
      status,
    );
  return {
    update,
    reject: () => send("reject", false, true),
    controls,
    actions,
    contents: [
      group(
        "header",
        "card stack",
        group(
          "div",
          "rowline",
          ...refNodes(proposal.taskRef),
          sectionTitle("ホストで実行する検査"),
        ),
        modelTitle("span", title),
        ...(!canApprove
          ? [
              textElement(
                "p",
                answerError("bridge-host-checks-disabled"),
                "warning",
              ),
            ]
          : []),
      ),
      group(
        "section",
        "card banner-danger",
        sectionTitle("この Mac で検査を実行します"),
        textElement(
          "p",
          "検査はこの Mac であなたの権限で動き、あなたのネットワーク、ファイル、キーチェーンを使えます。あなたが書き込めるファイルを変更したり、確認なしで読み出せるキーチェーン項目を読んだりできます。",
        ),
        textElement(
          "p",
          "ここに表示した環境変数やキーチェーン項目は、検査に渡す最低限のものです。検査は一覧にない項目にもアクセスできます。",
        ),
        textElement("p", "この承認だけが歯止めです。", "title"),
        ...(proposal.checks.every(({ carryOver }) => carryOver)
          ? [
              textElement(
                "p",
                "この承認は、同じ Task の同じ試行かつ同じベースで、トリガーとベースラインのパス・宣言・argv[0]・Keychain 項目・依存パッケージの環境・保護パスが変わらず、新たな範囲付与も記録されていない後続の候補に引き継がれます。トリガーに含まれないファイルの変更は確認されません。",
              ),
            ]
          : []),
        ...(inline ? [] : [exposureLabel]),
      ),
      group(
        "section",
        "card stack",
        group(
          "div",
          "rowline",
          sectionTitle("承認する差分"),
          diffSummary({ changedLines: null, diffStat: proposal.diffStat }),
        ),
        facts([
          ["ベース", textElement("code", proposal.diff.base)],
          ["候補", textElement("code", proposal.diff.candidate)],
          ["変更規模", textElement("pre", proposal.diffStat.trim())],
          [
            "保護対象のパス",
            reviewPathList(protectedPaths, proposal.protectedPathsOmitted),
          ],
          [
            "人の確認が必要なパス",
            reviewPathList(humanReviewPaths, proposal.humanReviewPathsOmitted),
          ],
        ]),
        ...(proposal.verificationSteps
          ? [verificationStepList(proposal.verificationSteps)]
          : []),
        ...(proposal.scopeGrowthEnvironment
          ? [hostCheckScopeEvidence(proposal.scopeGrowthEnvironment)]
          : []),
        ...(truncated
          ? [
              textElement(
                "p",
                "表示を省略しています。承認は表示されていない変更にも及びます。",
                "meta",
              ),
              textElement(
                "p",
                "変更全体は CLI の git diff でも確認できます。",
                "meta",
              ),
            ]
          : []),
        diffViewer(channel, proposal),
        ...(!inline && hasPaths ? [pathsLabel] : []),
      ),
      group(
        "section",
        "card stack",
        ...checkEvidence,
        facts([
          [
            "承認ダイジェスト",
            group(
              "div",
              "rowline",
              shortDigest,
              digest.copy,
              digest.status,
              digest.text,
            ),
          ],
        ]),
      ),
      group(
        "div",
        "card stack",
        ...(separateIntegration
          ? [
              textElement(
                "p",
                proposal.protectedPathsOmitted > 0
                  ? "保護対象のパスの表示を省略しているため、統合は検査の合格後に別途承認してください。"
                  : "人の確認が必要なパスがあるため、統合は検査の合格後に別途承認してください。",
                "meta",
              ),
            ]
          : []),
        ...(inline ? [] : [actions, status]),
      ),
    ],
  };
}

// Show a short name in the fixed primary column and keep the full label for
// hover and screen readers.
function shortenPrimary(button: HTMLElement) {
  const full = button.textContent ?? "";
  const short = shortPrimaryLabel(full);
  button.title ||= full;
  if (!button.getAttribute("aria-label"))
    button.setAttribute("aria-label", button.title);
  if (short === full) return;
  button.textContent = short;
}

function labelGoalNextButton(button: HTMLButtonElement, ref: string) {
  const label = button.getAttribute("aria-label") ?? button.textContent;
  if (label)
    button.setAttribute(
      "aria-label",
      label === "もう一度送る"
        ? `${ref} をもう一度送る`
        : label === "Goal を取り消す" || label === "この Goal を取り消す"
          ? `${ref} を取り消す`
          : `${ref} の ${label}`,
    );
}

function labelGoalNextConfirmation(
  trigger: HTMLElement,
  cancel: HTMLButtonElement,
  submit: HTMLButtonElement,
) {
  const ref = trigger.closest<HTMLElement>(".goal-detail")?.dataset.goalRef;
  if (ref) {
    labelGoalNextButton(cancel, ref);
    labelGoalNextButton(submit, ref);
  }
}

function confirmedAction(
  label: string,
  key: string,
  getPreview: () => Promise<{
    lines: string[];
    controls?: HTMLElement[];
    phrase?: string;
    typedRef?: string;
    titleInput?: boolean;
    submitLabel?: string;
    danger?: boolean;
    apply: (confirm: string, title?: string) => Promise<unknown>;
  }>,
  refresh: ActionRefresh,
  options?: {
    changeSource: EventTarget;
    available: () => boolean;
    onConfirming: (confirming: boolean) => void;
  },
  startClass?: string,
) {
  const panel = group(
    "div",
    options ? "stack publish-setting-action" : "stack",
  );
  const status = textElement("p", "", "meta");
  status.setAttribute("role", "status");
  status.hidden = true;
  const start = action(
    label,
    key,
    () => {
      if (start.disabled || start.hidden) return;
      let applying = false;
      const cancelPending = () => {
        if (applying) return false;
        reset();
        refresh(undefined, false, true, true);
        return true;
      };
      cancelPendingAction.set(panel, cancelPending);
      start.disabled = true;
      options?.onConfirming(true);
      panel.dataset.operatorConfirming = "true";
      status.hidden = true;
      void getPreview()
        .then((preview) => {
          const {
            lines,
            controls,
            phrase,
            typedRef,
            titleInput,
            submitLabel,
            danger,
            apply,
          } = preview;
          if (cancelPendingAction.get(panel) !== cancelPending) return;
          const title = titleInput
            ? document.createElement("input")
            : undefined;
          if (title) {
            title.type = "text";
            title.setAttribute("aria-label", "PR タイトル");
            title.autocomplete = "off";
            title.maxLength = commitSubjectLimit * 2;
          }
          const ref = typedRef ? document.createElement("input") : undefined;
          if (ref) {
            ref.type = "text";
            ref.autocomplete = "off";
            ref.spellcheck = false;
          }
          const cancel = action("戻る", `${key}:cancel`, () => {
            if (cancelPending()) start.focus();
          });
          const submit = action(
            submitLabel ?? label,
            `${key}:confirm`,
            () => {
              if (submit.disabled || (ref && ref.value !== typedRef)) return;
              applying = true;
              submit.disabled = cancel.disabled = true;
              if (ref) ref.disabled = true;
              void apply(
                ref?.value ?? phrase ?? label,
                title?.value || undefined,
              )
                .then(() => {
                  reset();
                  refresh();
                })
                .catch((error: unknown) => failed(error, true));
            },
            danger ? "btn danger" : "btn primary",
          );
          if (ref) {
            submit.disabled = true;
            ref.addEventListener("input", () => {
              submit.disabled = applying || ref.value !== typedRef;
            });
          }
          labelGoalNextConfirmation(start, cancel, submit);
          confirmation.className = danger ? "confirm reject" : "confirm";
          confirmation.hidden = false;
          confirmation.append(
            ...lines.map((line) => textElement("p", line)),
            ...(controls ?? []),
            ...(ref
              ? [
                  group(
                    "label",
                    "stack",
                    textElement("span", `確認のため ${typedRef} を入力`),
                    ref,
                  ),
                ]
              : []),
            ...(title
              ? [
                  group(
                    "label",
                    "stack",
                    textElement("span", "PR タイトル"),
                    title,
                  ),
                ]
              : []),
            group("div", "actions", cancel, submit),
          );
          (ref ?? title ?? cancel).focus();
        })
        .catch((error: unknown) => {
          if (cancelPendingAction.get(panel) === cancelPending) failed(error);
        });
    },
    startClass,
  );
  const confirmation = group("div", "");
  confirmation.setAttribute("role", "group");
  confirmation.setAttribute("aria-label", "操作の確認");
  confirmation.hidden = true;
  panel.append(start, status, confirmation);
  if (options) {
    start.hidden = !options.available();
    options.changeSource.addEventListener("change", () => {
      start.hidden = !options.available();
    });
  }
  return panel;

  function reset() {
    cancelPendingAction.delete(panel);
    confirmation.replaceChildren();
    confirmation.className = "";
    confirmation.hidden = true;
    start.disabled = false;
    options?.onConfirming(false);
    if (options) start.hidden = !options.available();
    delete panel.dataset.operatorConfirming;
  }

  // Only a confirmed request can be lost: a preview that fails after its
  // panel was discarded was never confirmed.
  function failed(error: unknown, applied = false) {
    const code = error instanceof Error ? error.message : "";
    const lost = unseen(panel);
    reset();
    if (lost && !applied) return;
    // The confirm button is gone: keep focus on the way back to a fresh preview.
    if (applied && !lost) start.focus();
    status.hidden = false;
    if (
      applied &&
      key === "workplace:stop" &&
      ["write-failed", "read-failed", "closed"].includes(code)
    ) {
      status.textContent =
        "終了を記録できませんでした。Workplace のターミナルで Ctrl-C を押してください。";
      // The host may be gone: report the outcome without reading again.
      refresh(status.textContent, lost, false);
      return;
    }
    status.textContent =
      code === "environment-build-running"
        ? "別の環境の準備が進行中です"
        : code === "workplace-stopping"
          ? "Workplace を終了しています。"
          : [
                "stale-base",
                "stale-confirmation",
                "confirmation-mismatch",
                "goal-base-stale",
                "goal-base-ineligible",
                "invalid-transition",
                "environment-current",
                "publish-stale-head",
              ].includes(code)
            ? "状況が変わりました。最新の内容を確認してください。"
            : code === "goal-head-unavailable"
              ? "Goal のブランチを確認できないため、取り消せません。"
              : code === "goal-busy"
                ? "Goal は作業中のため、取り消せません。"
                : "操作を完了できませんでした。";
    if (Object.hasOwn(publishFailures, code)) {
      const [label, next] = publishFailures[code as PublishFailure];
      status.textContent = `${label}。 ${next}`;
    }
    if (key.includes("publish-discard:") && code === "host-check-blocked")
      status.textContent =
        "ホスト検査が実行中です。完了後にもう一度お試しください。";
    if (code === "goal-pr-open") status.textContent = goalPrOpenGuidance;
    if (code === "goal-pr-state-unavailable")
      status.textContent = goalPrStateUnavailable;
    if (code === "goal-base-tasks-pending")
      status.textContent =
        "未完了の Task があります。先に Task を取り下げてください。";
    refresh(status.textContent, lost);
  }
}

/**
 * Receives the outcome of a confirmed action. `unseen` is true when the
 * action's panel was torn down or hidden before the request finished, so its
 * own status line can no longer reach the operator. `reload` is false when
 * reading from the host again would only bury the outcome.
 */
type ActionRefresh = (
  message?: string,
  unseen?: boolean,
  reload?: boolean,
  // A cancelled confirmation changes nothing: earlier outcomes stay.
  cancelled?: boolean,
) => void;

function unseen(node: HTMLElement) {
  return !node.isConnected || Boolean(node.closest("[hidden]"));
}

function autoMergeBlock(goal: GoalDetail) {
  const { enabled, humanReviewPaths } = goal.publish;
  if (goal.publish.taskPullRequests)
    return goal.status === "active" ? "" : "Goal は終了しています。";
  if (goal.publish.humanReviewDiffUnavailable)
    return "変更パスを確認できないため、自動マージは無効です。";
  if (humanReviewPaths?.length)
    return "人の確認が必要なパスを変更しているため、自動マージは無効です。";
  if (!enabled) return "プロジェクトで PR 公開が無効です。";
  if (goal.status === "cancelled") return "Goal は取り消し済みです。";
  if (goal.prState === "closed") return "PR はクローズ済みです。";
  if (goal.prState === "merged") return "PR はマージ済みです。";
  return "";
}

/** The only external origin the panel links to (navigation, never loading). */
const GITHUB_ORIGIN = "https://github.com";

function goalPrLink(
  { prNumber, prUrl }: Pick<GoalPublishView, "prNumber" | "prUrl">,
  label = `PR #${prNumber}`,
) {
  if (!prNumber || !prUrl) return null;
  let url: URL;
  try {
    url = new URL(prUrl);
  } catch {
    return null;
  }
  if (
    url.href !== prUrl ||
    url.origin !== GITHUB_ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/[a-z0-9-]+\/[a-z0-9_.-]+\/pull\/[1-9][0-9]*$/i.test(url.pathname) ||
    !url.pathname.endsWith(`/pull/${prNumber}`)
  )
    return null;
  const link = textElement("a", label);
  link.setAttribute("href", prUrl);
  link.setAttribute("target", "_blank");
  link.setAttribute("rel", "noopener noreferrer");
  return link;
}

function prFilesLink(
  publish: Pick<GoalPublishView, "prNumber" | "prUrl">,
  label = "GitHub で差分を開く",
) {
  const link = goalPrLink(publish, label);
  if (link) link.setAttribute("href", `${link.getAttribute("href")}/files`);
  return link;
}

function reviewSampleCard(
  item: PanelInboxItem,
  confirm: () => Promise<void>,
  returnSample: () => Promise<void>,
) {
  const { taskRef, taskId, ref } = item.subject;
  const feedback = textElement("p", "", "status-error decision-event");
  feedback.setAttribute("role", "status");
  async function submit(operation: () => Promise<void>, error: string) {
    if (okay.disabled) return;
    okay.disabled = true;
    if (revert) revert.disabled = true;
    feedback.textContent = "";
    try {
      await operation();
    } catch {
      feedback.textContent = error;
      okay.disabled = false;
      if (revert) revert.disabled = false;
    }
  }
  const okay = action(
    "問題なし",
    `sample-ok:${item.id}`,
    () => void submit(confirm, "抜き取りの確認を保存できませんでした。"),
  );
  const diff = prFilesLink(item, "差分を見る");
  const prUrl = goalPrLink(item)?.getAttribute("href");
  const revert =
    prUrl &&
    action(
      "差し戻す",
      `sample-return:${item.id}`,
      () =>
        void submit(async () => {
          window.open(prUrl, "_blank", "noopener,noreferrer");
          await returnSample();
        }, "抜き取りの差し戻しを保存できませんでした。"),
    );
  if (revert) revert.setAttribute("aria-label", "差し戻す（元の PR を開く）");
  const stamp = time(item.at);
  stamp.className = "meta";
  return group(
    "li",
    "card stack",
    group(
      "div",
      "rowline",
      textElement("span", taskRef ?? ref ?? taskId ?? item.id, "ref"),
      stamp,
    ),
    textElement("h4", "自動マージの確認", "title"),
    group(
      "div",
      "actions",
      ...(diff ? [diff] : []),
      okay,
      ...(revert ? [revert] : []),
    ),
    feedback,
  );
}

type PullRequestItem = Extract<PanelInboxItem, { pullRequest: unknown }>;

const reviewLabels = {
  approved: "承認",
  "changes-requested": "変更リクエストあり",
  "review-required": "レビューが必要",
  none: "なし",
} as const;

const methodNotes = {
  squash: "1 つのコミットにまとめる",
  merge: "マージコミットを作る",
  rebase: "コミットを main に積み直す",
} as const;

const checkMarks = {
  pass: ["check", "通過", "status-text done"],
  pending: ["hourglass", "チェック中", "status-text neutral"],
  fail: ["cross", "失敗", "status-text danger"],
} as const;

function prReview({ review = "none" }: GoalPublishView) {
  return visual(
    "eye",
    `GitHub のレビュー ${reviewLabels[review]}`,
    review === "approved" ? "status-text done" : "meta",
    reviewLabels[review],
  );
}

function prDiff({ changedFiles, additions, deletions }: GoalPublishView) {
  return group(
    "span",
    "pr-diff",
    visual(
      "file",
      changedFiles === undefined
        ? "変更ファイル数は不明"
        : `変更 ${changedFiles} ファイル`,
      "",
      changedFiles === undefined ? "—" : `${changedFiles} ファイル`,
    ),
    diffCounts(
      additions ?? 0,
      deletions ?? 0,
      additions !== undefined && deletions !== undefined,
    ),
  );
}

function prCheckMark({ checks }: GoalPublishView) {
  const mark = checks && checkState[checks];
  return mark
    ? visual(
        mark[0],
        mark[1],
        checks === "passed"
          ? "status-text done"
          : checks === "failed"
            ? "status-text danger"
            : checks === "unknown"
              ? "status-text caution"
              : "status-text neutral",
      )
    : visual("circle", "チェックの結果なし", "meta");
}

function prCheckCount(publish: GoalPublishView, state: PublishCheckState) {
  return (
    publish.checkCounts?.[state] ??
    publish.checkRuns?.filter((check) => check.state === state).length
  );
}

function prCheckCounts(publish: GoalPublishView) {
  return group(
    "span",
    "pr-checks",
    ...(["pass", "pending", "fail"] as const).map((state) => {
      const [glyph, label, tone] = checkMarks[state];
      const count = prCheckCount(publish, state);
      return visual(
        glyph,
        `${label} ${count ?? "不明"}`,
        tone,
        String(count ?? "—"),
      );
    }),
  );
}

function prBlock(publish: GoalPublishView) {
  if (publish.mergeable === "conflict")
    return `${publish.base ?? "main"} とぶつかっています`;
  if (publish.mergeable === "blocked") return "マージがブロックされています";
  return "";
}

function prShortState(publish: GoalPublishView): string {
  if (publish.closeDiscard) return "PR を閉じて取り消しています";
  if (publish.failure) return publishFailures[publish.failure][0];
  if (publish.prActionOutcome === "unknown") return "結果を確認中";
  if (publish.autoMergeEnabled)
    return `自動マージ待ち（${publish.autoMergeEnabled}）`;
  const block = prBlock(publish);
  if (publish.checks === "failed" || block)
    return [publish.checks === "failed" ? "チェック失敗" : "", block]
      .filter(Boolean)
      .join(" · ");
  if (publish.checks === "passed" && publish.mergeable === "clean")
    return "マージできます";
  if (publish.checks === "pending") return "チェック中";
  if (publish.checks === "none") return "チェックなし";
  if (publish.checks === "unknown") return checkState.unknown[1];
  return "マージ可否を確認中";
}

function prActionWarning(publish: GoalPublishView) {
  const failure = publish.prActionFailure;
  return failure ? [chip(publishFailures[failure.code][0], "danger")] : [];
}

function prWarnings(publish: GoalPublishView) {
  const failed =
    publish.checkRuns?.filter(({ state }) => state === "fail") ?? [];
  const block = prBlock(publish);
  const failedCount = prCheckCount(publish, "fail");
  return [
    ...(publish.checks === "failed"
      ? [
          chip(
            `チェック失敗${failedCount ? ` ${failedCount}` : ""}${failed.length ? `（${failed.map(({ name }) => name).join("、")}）` : ""}`,
            "danger",
          ),
        ]
      : []),
    ...(block ? [chip(block, "danger")] : []),
    ...(publish.checks === "none" ? [chip("チェックなし", "neutral")] : []),
    ...prActionWarning(publish),
    ...(publish.failure
      ? [chip(publishFailures[publish.failure][0], "danger")]
      : []),
  ];
}

function statusMark(label: string, role: StatusRole) {
  const mark = chip(label, role);
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", label);
  return mark;
}

function prHeaderLink(publish: GoalPublishView) {
  const link = goalPrLink(publish);
  if (!link) return textElement("span", `PR #${publish.prNumber}`);
  link.className = "visual pr-external";
  link.append(icon("external"));
  return link;
}

function armedSection(
  items: PanelInboxItem[],
  surface: string,
  opened: Set<string>,
  render: (item: PanelInboxItem) => HTMLElement,
) {
  return rememberedDetails(
    `自動マージ待ち（${items.length} 件）`,
    `pr-armed:${surface}`,
    opened,
    group("div", "stack", ...items.map(render)),
  );
}

function prDecisionCard(
  channel: OperatorRequest,
  item: PullRequestItem,
  goalLink: GoalLink,
  flat: boolean,
  refresh: (message?: string) => void,
) {
  const { publish, actions } = item.pullRequest;
  const { goalId, goalRef } = item.subject;
  const waiting = item.kind === "pr-auto-merge";
  const controls = prControls(
    channel,
    goalId!,
    publish,
    actions,
    waiting ? "armed" : "card",
    refresh,
  );
  const title = modelTitle(waiting ? "span" : "h3", item.title, "title grow");
  if (waiting && publish.autoMergeEnabled)
    return group(
      "div",
      "pr-armed-row",
      group(
        "div",
        "rowline",
        ...goalLink(goalId, goalRef),
        title,
        publish.checks === "pending"
          ? visual(
              "hourglass",
              "チェック中",
              "status-text neutral",
              `チェック中 ${prCheckCount(publish, "pending") ?? "—"}`,
            )
          : prCheckMark(publish),
        chip(publish.autoMergeEnabled, "neutral"),
        ...prActionWarning(publish),
        controls,
      ),
    );
  const warnings = prWarnings(publish);
  const card = group(
    flat ? "article" : "li",
    "card stack pr-decision",
    group(
      "div",
      "rowline",
      statusMark("PR のマージ", "attention"),
      ...goalLink(goalId, goalRef),
      prHeaderLink(publish),
    ),
    title,
    group(
      "div",
      "rowline pr-facts",
      prCheckCounts(publish),
      prDiff(publish),
      prReview(publish),
    ),
    ...(warnings.length ? [group("div", "rowline", ...warnings)] : []),
    ...(publish.failure
      ? [textElement("p", publishFailures[publish.failure][1], "meta")]
      : []),
    ...(publish.humanReviewPaths?.length
      ? [
          textElement(
            "p",
            "指定されたパスの変更は操作画面で人が判断します。",
            "muted",
          ),
          facts([
            ["人の確認が必要なパス", reviewPathList(publish.humanReviewPaths)],
          ]),
        ]
      : []),
    controls,
  );
  card.tabIndex = -1;
  card.dataset.focusKey = `detail:${item.id}`;
  return card;
}

function prDetailFacts(publish: GoalPublishView) {
  const facts = group("dl", "pr-detail-facts");
  function entry(label: string, ...value: Node[]) {
    facts.append(textElement("dt", label), group("dd", "rowline", ...value));
  }
  entry(
    "チェック",
    ...(publish.checkRuns?.length
      ? publish.checkRuns.map(({ name, state }) => {
          const [glyph, label, tone] = checkMarks[state];
          return visual(glyph, `${name}（${label}）`, tone, name);
        })
      : [
          textElement(
            "span",
            checkState[publish.checks ?? "unknown"][1],
            "meta",
          ),
        ]),
  );
  entry("レビュー", prReview(publish));
  entry("変更", prDiff(publish));
  const block = prBlock(publish);
  entry(
    "ぶつかり",
    block
      ? visual("warning", block, "status-text danger", block)
      : publish.mergeable === "clean"
        ? visual("check", "なし", "status-text neutral", "なし")
        : textElement("span", "不明", "meta"),
  );
  return facts;
}

function prControls(
  channel: OperatorRequest,
  id: string,
  publish: GoalPublishView,
  permissions: GoalPrActions,
  layout: "card" | "detail" | "armed",
  refresh: (message?: string) => void,
  methodControls?: HTMLElement,
  accepted?: (answer: string, next: string) => void,
  stageAnswer?: (text: string, apply: () => Promise<void>) => Promise<void>,
) {
  const controls = group("div", "pr-controls");
  const actions = group("div", "actions pr-actions");
  const strip = group("div", "confirm pr-confirm");
  strip.setAttribute("role", "group");
  strip.hidden = true;
  const status = textElement("p", "", "meta");
  status.setAttribute("role", "status");
  status.hidden = true;
  controls.append(actions, strip, status);
  if (publish.humanReviewDiffUnavailable)
    controls.prepend(
      textElement(
        "p",
        "ベースのコミットを確認できません。GitHub で PR をレビューしてマージしてください。",
        "meta",
      ),
    );
  const defaultMethod = publish.mergeMethod ?? "squash";
  let method = defaultMethod;
  const armed = publish.autoMergeEnabled;
  const blocked = Boolean(prBlock(publish)) || publish.checks === "failed";
  const ready =
    !blocked && publish.checks === "passed" && publish.mergeable === "clean";
  const pending = !blocked && publish.checks === "pending";
  const noChecks = publish.checks === "none";
  const unknownChecks =
    publish.checks === "unknown" || publish.checks === undefined;
  const canMerge =
    !publish.humanReviewDiffUnavailable &&
    !publish.failure &&
    !blocked &&
    (ready || noChecks);
  const canAuto = Boolean(
    !publish.humanReviewDiffUnavailable &&
    !publish.humanReviewPaths?.length &&
    permissions.autoMerge &&
    publish.enabled &&
    !publish.failure &&
    !blocked &&
    (ready || pending || noChecks || unknownChecks),
  );
  const number = publish.prNumber;
  const procedures = {
    merge: ["マージの確認", "マージを確定"],
    auto: ["自動マージの確認", "自動マージを確定"],
    close: ["PR を閉じる確認", "閉じるを確定"],
    closeDiscard: ["PR を閉じて Goal を取り消す確認", "取り消す"],
    off: ["自動マージ解除の確認", "解除を確定"],
  } as const;

  function ask(kind: keyof typeof procedures, trigger: HTMLElement) {
    const selected = method;
    const dangerous = kind === "close" || kind === "closeDiscard";
    const confirm =
      kind === "merge"
        ? permissions.merge?.[selected]
        : kind === "close"
          ? permissions.close
          : kind === "closeDiscard"
            ? permissions.closeAndDiscard
            : permissions.autoMerge?.[kind === "off" ? "off" : selected];
    if (!confirm) return;
    const messages = {
      merge: `PR #${number} を ${selected} でマージします。${noChecks ? " チェックがありません。" : " チェックは通過しています。"}`,
      auto: `${noChecks ? "マージ可能になったら" : "チェックが通ったら"}、PR #${number} を ${selected} で自動マージします。`,
      close: `PR #${number} を閉じます。Goal は「あなたの番」に移ります。`,
      closeDiscard: `PR #${number} を閉じ、リモートブランチ ${publish.branch} を削除して Goal を取り消します。Workplace から元に戻すことはできません。`,
      off: `PR #${number} の自動マージを解除します。`,
    };
    const reset = () => {
      actions.hidden = false;
      strip.hidden = true;
      strip.replaceChildren();
      delete controls.dataset.operatorConfirming;
    };
    const [label, submitText] = procedures[kind];
    const key = `pr-${kind}:${id}`;
    const back = action("戻る", `${key}:cancel`, () => {
      reset();
      trigger.focus();
      refresh();
    });
    const submit = action(
      submitText,
      `${key}:confirm`,
      () => {
        if (submit.disabled) return;
        submit.disabled = back.disabled = true;
        const request = () =>
          kind === "merge"
            ? channel.request("goal.merge", {
                id,
                method: selected,
                confirm,
                ...(noChecks && { noChecks: true as const }),
              })
            : kind === "close"
              ? channel.request("goal.closePr", { id, confirm })
              : kind === "closeDiscard"
                ? channel.request("goal.closePrAndDiscard", { id, confirm })
                : channel.request("goal.setAutoMerge", {
                    id,
                    method: kind === "off" ? "off" : selected,
                    confirm,
                  });
        const apply = () =>
          request()
            .then((result) => {
              reset();
              const message =
                kind === "off"
                  ? "自動マージの解除を受け付けました。"
                  : kind === "closeDiscard"
                    ? "status" in result && result.status === "closing"
                      ? "PR を閉じて Goal を取り消す処理を続けています。GitHub に届いたら自動で終わります。"
                      : `PR #${number} を閉じて Goal を取り消しました。`
                    : kind === "auto"
                      ? "自動マージの設定を受け付けました。"
                      : "state" in result && result.state === "merged"
                        ? `PR #${number} をマージしました。${"goalCompleted" in result && result.goalCompleted ? "Goal を完了にしました。" : ""}`
                        : "state" in result && result.state === "closed"
                          ? `PR #${number} を閉じました。送り直すか、Goal を取り消せます。`
                          : "prActionOutcome" in result &&
                              result.prActionOutcome === "unknown"
                            ? "結果を確認中"
                            : `PR #${number} の状態を確認しています。`;
              status.textContent = message;
              status.hidden = false;
              accepted?.(label, message);
              if (!accepted) refresh(message);
            })
            .catch((error: unknown) => {
              reset();
              const code = error instanceof Error ? error.message : "";
              status.textContent =
                code === "goal-pr-state-unavailable"
                  ? "GitHub に届かないため Goal は残しています。接続を確認してください。"
                  : kind === "closeDiscard" && code === "goal-busy"
                    ? "Goal の処理が進行中です。終わってから取り消してください。"
                    : kind === "closeDiscard" && code === "host-check-blocked"
                      ? "ホスト検査が終わってから取り消してください。"
                      : Object.hasOwn(publishFailures, code)
                        ? publishFailures[code as PublishFailure].join("。 ")
                        : "操作を完了できませんでした。最新の PR の状態を確認してください。";
              status.hidden = false;
              if (!stageAnswer) trigger.focus();
              refresh(status.textContent);
            });
        if (stageAnswer) {
          reset();
          void stageAnswer(submitText, apply);
        } else void apply();
      },
      dangerous
        ? "btn danger"
        : kind === "merge" && noChecks
          ? "btn secondary"
          : "btn primary",
    );
    strip.className = dangerous
      ? "confirm reject pr-confirm"
      : "confirm pr-confirm";
    strip.setAttribute("aria-label", label);
    strip.replaceChildren(
      textElement("span", messages[kind], "grow"),
      ...(kind === "merge" && publish.humanReviewPaths?.length
        ? [
            facts([
              [
                "人の確認が必要なパス",
                reviewPathList(publish.humanReviewPaths),
              ],
            ]),
          ]
        : []),
      back,
      submit,
    );
    actions.hidden = status.hidden = true;
    strip.hidden = false;
    controls.dataset.operatorConfirming = "true";
    back.focus();
  }

  function button(
    label: string,
    kind: keyof typeof procedures,
    classes: string,
  ) {
    const node = action(
      label,
      `pr-${kind}:${id}`,
      () => ask(kind, node),
      classes,
    );
    if (kind === "merge" || kind === "auto")
      node.dataset.decisionShortcut = "y";
    return node;
  }

  const closeDiscard = permissions.closeAndDiscard
    ? button("PRを閉じてGoalを取り消す", "closeDiscard", "btn danger")
    : null;

  if (armed) {
    if (layout === "detail" && !publish.failure && !publish.prActionOutcome) {
      actions.className += " pr-armed";
      actions.append(
        textElement(
          "span",
          `${noChecks ? "マージ可能になったら" : "チェックが通ったら"}、GitHub が ${armed} でマージします。`,
          "grow",
        ),
      );
    }
    if (permissions.autoMerge?.off)
      actions.append(
        button(
          layout === "armed" ? "解除" : "自動マージを解除",
          "off",
          "btn secondary",
        ),
      );
    if (closeDiscard) actions.append(closeDiscard);
    return controls;
  }

  const merge =
    canMerge && permissions.merge
      ? button("", "merge", noChecks ? "btn secondary" : "btn primary")
      : null;
  const auto = canAuto
    ? button(
        layout === "detail" ? "自動マージ" : "",
        "auto",
        layout === "detail" && ready ? "btn secondary" : "btn primary",
      )
    : null;
  const mainAction = noChecks ? (auto ?? merge) : (merge ?? auto);
  if (accepted)
    for (const control of [merge, auto])
      if (control)
        control.className =
          control === mainAction ? "btn primary" : "btn secondary";
  const close = permissions.close
    ? button("PR を閉じる", "close", "btn danger")
    : null;
  const chosenMethod = textElement("span", "", "meta");
  const updateMethod = () => {
    if (merge) {
      merge.textContent = methodControls ? "マージ" : `マージ（${method}）`;
      if (methodControls)
        merge.setAttribute("aria-label", `マージ（${method}）`);
    }
    chosenMethod.textContent = method;
    if (auto && layout === "card") auto.textContent = `自動マージ（${method}）`;
  };
  updateMethod();

  if (layout === "detail" && mainAction) {
    const select = document.createElement("select");
    select.className = "publish-method";
    select.setAttribute("aria-label", "マージの方式");
    for (const value of mergeMethods) {
      const option = textElement(
        "option",
        value === defaultMethod ? `${value}（既定）` : value,
      );
      option.value = value;
      select.append(option);
    }
    select.value = method;
    select.addEventListener("change", () => {
      method =
        mergeMethods.find((value) => value === select.value) ?? defaultMethod;
      updateMethod();
    });
    (methodControls ?? actions).append(
      group(
        "label",
        "publish-setting grow",
        textElement("span", "方式"),
        select,
      ),
    );
  }
  if (pending)
    actions.append(
      textElement(
        "span",
        "チェック中のため、いまはマージできません",
        "meta grow",
      ),
    );
  if (!mainAction) {
    const link = goalPrLink(publish, "PR を見る");
    if (link) actions.append(link);
  }
  if (close && (layout === "detail" || !mainAction)) actions.append(close);
  if (closeDiscard) actions.append(closeDiscard);
  if (layout === "detail") {
    if (auto) actions.append(auto);
    if (merge)
      actions.append(
        ...(methodControls
          ? [group("div", "goal-merge-action", merge, chosenMethod)]
          : [merge]),
      );
  } else if (mainAction) {
    if (noChecks && merge && mainAction !== merge) actions.append(merge);
    const menu = group("div", "pr-method-menu");
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", "マージの方式");
    menu.hidden = true;
    const toggle = action(
      "",
      `pr-method:${id}`,
      () => setOpen(Boolean(menu.hidden)),
      "btn secondary",
    );
    toggle.append(icon("chevron"));
    toggle.setAttribute("aria-label", "マージの方式を選ぶ");
    toggle.setAttribute("aria-haspopup", "menu");
    toggle.setAttribute("aria-expanded", "false");
    const items = mergeMethods.map((value) => {
      const entry = action(
        "",
        `pr-method:${id}:${value}`,
        () => {
          method = value;
          updateMethod();
          setOpen(false);
          toggle.focus();
        },
        "pr-method-option",
      );
      entry.setAttribute("role", "menuitemradio");
      entry.tabIndex = -1;
      entry.append(
        textElement("strong", value),
        textElement(
          "span",
          value === "rebase" && publish.base && publish.base !== "main"
            ? `コミットを ${publish.base} に積み直す`
            : methodNotes[value],
          "meta",
        ),
      );
      return entry;
    });
    function setOpen(open: boolean) {
      menu.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      if (!open) return;
      for (const [index, item] of items.entries())
        item.setAttribute(
          "aria-checked",
          String(mergeMethods[index] === method),
        );
      items[mergeMethods.indexOf(method)]?.focus();
    }
    const split = group("div", "pr-split", mainAction, toggle, menu);
    split.addEventListener("focusout", ({ relatedTarget }) => {
      if (relatedTarget instanceof Node && !split.contains(relatedTarget))
        setOpen(false);
    });
    split.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !menu.hidden) {
        event.preventDefault();
        setOpen(false);
        toggle.focus();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        if (menu.hidden) setOpen(true);
        else {
          const index = items.findIndex(
            (item) => item === document.activeElement,
          );
          const next =
            (index + (event.key === "ArrowDown" ? 1 : items.length - 1)) %
            items.length;
          items[next]?.focus();
        }
      }
    });
    menu.append(...items);
    actions.append(split);
  }
  return controls;
}

function goalMergeCompletionAction(
  channel: OperatorRequest,
  goal: Pick<GoalSummary, "id">,
  confirmDigest: string,
  refresh: (message?: string) => void,
) {
  const { id: key } = goal;
  return confirmedAction(
    "手で完了にする",
    `complete-after-merge:${key}`,
    async () => {
      const current = await channel.request("goal.get", { id: key });
      const preview = current.mergeCompletion;
      if (!preview || preview.confirm !== confirmDigest)
        throw new Error("stale-confirmation");
      const { prNumber, mergedHead, confirm } = preview;
      return {
        lines: [
          `PR #${prNumber} のマージ済みコミット ${mergedHead.slice(0, 12)} を確認して、${current.ref} を完了にします。`,
        ],
        submitLabel: "完了を確定",
        apply: () =>
          channel.request("goal.completeAfterMerge", {
            id: key,
            confirm,
          }),
      };
    },
    refresh,
  );
}

function goalPublishAction(
  channel: OperatorRequest,
  goal: Pick<GoalSummary, "id" | "ref" | "publish">,
  refresh: (message?: string) => void,
  focusPrefix = "",
) {
  const { id: key } = goal;
  const { publish } = goal;
  return confirmedAction(
    publish.state === "failed" || publish.state === "closed"
      ? "もう一度送る"
      : "PR を作る",
    `${focusPrefix}publish:${key}`,
    async () => {
      const current = await channel.request("goal.get", { id: key });
      if (!current.publishPreview || current.ref !== goal.ref)
        throw new Error("stale-confirmation");
      const { expectedHead } = current.publishPreview;
      const { prNumber, branch } = current.publish;
      const expectedPr: GoalPublishConfirmationPr =
        prNumber && current.prState
          ? { number: prNumber, state: current.prState }
          : null;
      return {
        lines: [
          `${branch} に ${expectedHead.slice(0, 12)} を送り、PR を公開します。`,
          ...(current.prState === "closed"
            ? [`PR #${prNumber} はクローズ済みです。`]
            : []),
        ],
        phrase: goalPublishConfirmation(current.ref, expectedHead),
        titleInput: current.publish.failure === "publish-invalid-title",
        apply: (confirm: string, operatorTitle?: string) =>
          channel.request("goal.publish", {
            id: key,
            expectedHead,
            confirm,
            expectedPr,
            ...(operatorTitle !== undefined && { operatorTitle }),
          }),
      };
    },
    refresh,
    undefined,
    goal.publish.state === "failed" || goal.publish.state === "closed"
      ? "btn primary"
      : undefined,
  );
}

const goalPrStateUnavailable =
  "GitHub から PR の状態を読み取れないため、取り消せません。接続と認証を確かめてから、もう一度試してください。";

function goalClosedDiscardAction(
  channel: OperatorRequest,
  goal: Pick<GoalSummary, "id" | "ref" | "publish">,
  refresh: (message?: string) => void,
  focusPrefix = "",
) {
  const { id: key } = goal;
  const { publish } = goal;
  return confirmedAction(
    "Goal を取り消す",
    `${focusPrefix}publish-discard:${key}`,
    async () => {
      const current = await channel.request("goal.get", { id: key });
      const expectedClosedPrNumber = current.publish.prNumber;
      if (
        current.ref !== goal.ref ||
        current.prState !== "closed" ||
        current.status !== "active" ||
        !expectedClosedPrNumber ||
        expectedClosedPrNumber !== publish.prNumber
      )
        throw new Error("stale-confirmation");
      if (!current.headAvailable) throw new Error("goal-head-unavailable");
      const next = current.nextAction;
      if (!next || !("discard" in next) || !next.discard)
        throw new Error("goal-busy");
      return {
        lines: [`${current.ref} を取り消します。取り消すと戻せません。`],
        submitLabel: "取り消す",
        danger: true,
        apply: () =>
          channel.request("goal.discard", {
            id: key,
            confirm: current.ref,
            expectedHead: current.head,
            expectedClosedPrNumber,
          }),
      };
    },
    refresh,
    undefined,
    "btn danger",
  );
}

function v2GoalDiscardAction(
  channel: OperatorRequest,
  goal: Pick<GoalSummary, "id" | "ref">,
  refresh: ActionRefresh,
) {
  const { id, ref } = goal;
  return confirmedAction(
    "Goal を取り消す",
    `discard-v2:${id}`,
    async () => {
      const current = await channel.request("goal.get", { id });
      if (
        current.ref !== ref ||
        current.status !== "active" ||
        !current.v2Discard
      )
        throw new Error("stale-confirmation");
      return {
        lines: [
          `${ref} を取り消し、Task ${current.v2Discard.tasks} 件の取り下げを開始します。`,
          "開いている Task の PR を閉じます。",
        ],
        typedRef: ref,
        submitLabel: "取り消す",
        danger: true,
        apply: (confirm) => channel.request("goal.discard", { id, confirm }),
      };
    },
    refresh,
    undefined,
    "btn danger",
  );
}

function goalDiscardWithoutPrLines(goal: GoalDetail) {
  const { reason } = goal.turn;
  const exportedBranch =
    reason.kind === "exported"
      ? `対象リポジトリに書き出したブランチ ${reason.branch}`
      : "対象リポジトリに書き出し済みのブランチがある場合、そのブランチ";
  return [
    "この Goal に PR はありません。agent-bootstrap の状態ディレクトリに内部 Goal ブランチがあれば削除します。",
    `${exportedBranch}は削除されず、この操作でそのコミットが main にマージされることもありません。`,
  ];
}

function goalDiscardWithoutPrAction(
  channel: OperatorRequest,
  goal: Pick<GoalSummary, "id" | "ref">,
  refresh: (message?: string) => void,
  label = "Goal を取り消す",
) {
  const { id, ref } = goal;
  return confirmedAction(
    label,
    `discard-nopr:${id}`,
    async () => {
      const current = await channel.request("goal.get", { id });
      if (
        current.ref !== ref ||
        current.status !== "active" ||
        current.publish.prNumber !== undefined ||
        current.prState !== undefined ||
        !current.headAvailable ||
        current.discardWithoutPr !== true
      )
        throw new Error("stale-confirmation");
      return {
        lines: [
          `${ref} を取り消します。取り消すと戻せません。`,
          ...goalDiscardWithoutPrLines(current),
        ],
        submitLabel: "取り消す",
        danger: true,
        apply: () =>
          channel.request("goal.discard", {
            id,
            confirm: current.ref,
            expectedHead: current.head,
            withoutPr: true,
          }),
      };
    },
    refresh,
    undefined,
    "btn danger",
  );
}

function goalDependencyReleaseAction(
  channel: OperatorRequest,
  goal: Pick<GoalSummary, "id" | "ref">,
  dependency: { id: string; ref: string },
  refresh: ActionRefresh,
  stageRelease?: (apply: () => Promise<void>) => Promise<void>,
) {
  return confirmedAction(
    `依存を外す（${dependency.ref}）`,
    `release-dependency:${goal.id}:${dependency.id}`,
    async () => {
      const current = await channel.request("goal.get", { id: goal.id });
      if (
        current.ref !== goal.ref ||
        current.status !== "active" ||
        !current.dependencies?.some(
          ({ id, ref, status, released }) =>
            id === dependency.id &&
            ref === dependency.ref &&
            status !== "done" &&
            !released,
        )
      )
        throw new Error("stale-confirmation");
      const apply = async () => {
        await channel.request("goal.releaseDependency", {
          id: goal.id,
          dependencyId: dependency.id,
        });
      };
      return {
        lines: [
          `${goal.ref} の依存先から ${dependency.ref} を外します。`,
          `残りの依存先があればその条件を満たした後、${dependency.ref} の完了を待たずに Task を計画・実行します。`,
        ],
        submitLabel: "依存を外す",
        apply: () => (stageRelease ? stageRelease(apply) : apply()),
      };
    },
    refresh,
  );
}

function goalDependencyControls(
  channel: OperatorRequest,
  goal: Pick<GoalSummary, "id" | "ref">,
  next: Extract<GoalSummary["nextAction"], { kind: "dependency-cancelled" }>,
  refresh: ActionRefresh,
) {
  return [
    ...next.dependencies.map((dependency) =>
      goalDependencyReleaseAction(channel, goal, dependency, refresh),
    ),
    ...(next.discard
      ? [
          goalDiscardWithoutPrAction(
            channel,
            goal,
            refresh,
            "この Goal を取り消す",
          ),
        ]
      : []),
  ];
}

export function goalPublishPanel(
  channel: OperatorRequest,
  goal: GoalDetail,
  message: string,
  refresh: (message?: string) => void,
  delivery?: HTMLElement,
) {
  const publish = goal.publish;
  if (
    !publish.taskPullRequests &&
    !publish.enabled &&
    publish.state === "disabled" &&
    !publish.humanReviewPaths?.length
  )
    return [];

  const isPr = !publish.taskPullRequests && publish.prNumber !== undefined;
  const stateLabel = publish.closeDiscard
    ? prShortState(publish)
    : goal.prState === "open"
      ? publish.failure || publish.prActionOutcome
        ? prShortState(publish)
        : publish.autoMergeEnabled
          ? "自動マージ待ち"
          : publish.checks && !prBlock(publish)
            ? checkState[publish.checks][1]
            : prShortState(publish)
      : publish.state === "pending" && goal.turn.reason.kind === "publishing"
        ? "公開待ち"
        : publishStateLabels[publish.state];
  const displayState = delivery
    ? stateLabel.replaceAll(" · ", "、")
    : stateLabel;
  const state = publish.taskPullRequests
    ? textElement("p", "Task ごとに PR を公開します。", "meta")
    : isPr
      ? group(
          "div",
          "rowline pr-detail-header",
          visual("pullRequest", "PR"),
          sectionTitle("PR"),
          prHeaderLink(publish),
          chip(
            displayState,
            publish.state === "failed" ||
              publish.failure ||
              publish.checks === "failed" ||
              prBlock(publish)
              ? "danger"
              : publish.state === "merged"
                ? "done"
                : publish.state === "merged-stale" ||
                    publish.checks === "unknown" ||
                    publish.prActionOutcome
                  ? "caution"
                  : publish.state === "pushing"
                    ? "ai"
                    : publish.state === "pr-open" &&
                        publish.checks === "passed" &&
                        publish.mergeable === "clean" &&
                        !publish.autoMergeEnabled
                      ? "attention"
                      : "neutral",
          ),
          ...(publish.checks === "none" && stateLabel !== "チェックなし"
            ? [chip("チェックなし", "neutral")]
            : []),
          ...prActionWarning(publish),
          ...(!delivery
            ? [textElement("span", publish.branch, "grow meta")]
            : []),
          textElement(
            "span",
            `最終確認 ${formatTimestamp(publish.lastCheckedAt ?? null)}`,
            "meta",
          ),
        )
      : group(
          "div",
          "turn-line",
          visual(publishStateIcons[publish.state], stateLabel),
          textElement("span", stateLabel),
        );
  if (goal.turn.reason.kind === "v1-history") return isPr ? [state] : [];
  const failure = publish.failure && publishFailures[publish.failure];
  const feedback = textElement("p", message, "meta decision-event");
  feedback.setAttribute("role", "status");
  feedback.hidden = !message;

  const blocked = autoMergeBlock(goal);
  const method = document.createElement("select");
  method.className = "publish-method";
  method.setAttribute("aria-label", "自動マージの方式");
  for (const value of autoMergeMethods) {
    if (publish.taskPullRequests && value === "rebase") continue;
    const option = textElement("option", autoMergeLabels[value]);
    option.value = value;
    method.append(option);
  }
  method.value = publish.autoMerge;
  method.disabled = Boolean(blocked);
  const key = goal.id;
  const methodChanged = () => method.value !== publish.autoMerge;
  const setting = confirmedAction(
    "変更を確認",
    `auto-merge:${key}`,
    async () => {
      const selected = method.value as (typeof autoMergeMethods)[number];
      const current = await channel.request("goal.get", { id: key });
      if (autoMergeBlock(current) || current.ref !== goal.ref)
        throw new Error("stale-confirmation");
      const confirm = current.autoMergeConfirmations[selected];
      return {
        lines: [`自動マージを「${autoMergeLabels[selected]}」に変更します。`],
        submitLabel: "変更を確定",
        apply: () =>
          channel.request("goal.setAutoMerge", {
            id: key,
            method: selected,
            confirm,
          }),
      };
    },
    refresh,
    {
      changeSource: method,
      available: methodChanged,
      onConfirming: (confirming) => {
        method.disabled = confirming;
      },
    },
  );
  const source =
    publish.autoMergeSource === "goal"
      ? "この Goal の設定"
      : publish.taskPullRequests
        ? "既定値"
        : "プロジェクトの既定値";
  const settings = group(
    "div",
    "goal-section-content",
    ...(!isPr
      ? [
          group(
            "label",
            "publish-setting",
            textElement("span", "自動マージ"),
            method,
          ),
          textElement("p", blocked ? `${source}。 ${blocked}` : source, "meta"),
          ...(!blocked ? [setting] : []),
        ]
      : []),
  );
  if (delivery && !isPr) delivery.append(settings);
  return [
    group(
      "section",
      delivery
        ? "goal-section-content goal-publish"
        : "card stack goal-publish",
      ...(!isPr && !delivery ? [sectionTitle("PR 公開")] : []),
      ...(isPr || !delivery ? [state] : []),
      ...(publish.humanReviewPaths?.length
        ? [
            facts([
              [
                "人の確認が必要なパス",
                reviewPathList(publish.humanReviewPaths),
              ],
            ]),
          ]
        : []),
      ...(isPr
        ? [prDetailFacts(publish)]
        : delivery
          ? []
          : [facts([["ブランチ", publish.branch]])]),
      ...(goal.prState === "open" && goal.status !== "cancelled"
        ? [
            prControls(
              channel,
              key,
              publish,
              goal.prActions ?? {},
              "detail",
              refresh,
              delivery,
            ),
          ]
        : []),
      ...(failure
        ? [
            group(
              "div",
              "stack",
              textElement("p", failure[0]),
              textElement("p", failure[1], "meta"),
            ),
          ]
        : []),
      ...(publish.autoMergeUnavailable
        ? [
            textElement(
              "p",
              "自動マージは使えません（GitHub の設定を確認してください）",
              "meta",
            ),
          ]
        : []),
      ...(goal.status === "active" && goal.prState === "open"
        ? [textElement("p", goalPrOpenGuidance, "meta")]
        : []),
      ...(goal.mergeCompletion
        ? [
            textElement(
              "p",
              (publish.state === "merged-stale"
                ? "マージされた PR のコミットと Goal の先端または公開したコミットが一致しません。"
                : "PR はマージ済みですが、Goal の完了条件を満たしていません。") +
                "GitHub でマージ内容を確認し、作業が完了していれば手で完了にできます。",
              "meta",
            ),
            goalMergeCompletionAction(
              channel,
              goal,
              goal.mergeCompletion.confirm,
              refresh,
            ),
          ]
        : []),
      ...(!delivery && goal.publishPreview
        ? [goalPublishAction(channel, goal, refresh)]
        : []),
      ...(goal.nextAction &&
      "discard" in goal.nextAction &&
      goal.nextAction.discard
        ? [goalClosedDiscardAction(channel, goal, refresh)]
        : []),
      ...(!isPr && !delivery ? [settings] : []),
      feedback,
    ),
  ];
}

function projectPublishSettings(
  publish: Methods["status"]["result"]["publish"],
) {
  return [
    sectionTitle("PR 公開"),
    facts([
      ["公開", publish.enabled ? "有効" : "無効"],
      ["リモート", publish.remote],
      ["ベース", publish.base],
      ["既定のマージ方式", publish.mergeMethod],
      ["既定の自動マージ", autoMergeLabels[publish.autoMerge]],
    ]),
    textElement(
      "p",
      "変更するにはプロジェクトの local.json を編集してください。",
      "meta",
    ),
  ];
}

const goalBaseBlockLabels: Record<
  NonNullable<GoalDetail["baseUpdateBlocked"]>["reason"],
  string
> = {
  "goal-inactive": "Goal が進行中でないため、ベースは更新できません。",
  "goal-waiting":
    "依存先の Goal の完了を待っているため、ベースは更新できません。",
  "branch-not-owned": "Goal のブランチを持たないため、ベースは更新できません。",
  "task-in-progress":
    "実行中か統合待ちの Task があるため、ベースは更新できません。",
  "task-succeeded": "成功した Task があるため、ベースは更新できません。",
  "integration-proposal": "統合の提案があるため、ベースは更新できません。",
  "integration-history":
    "統合に進んだ Task があるため、ベースは更新できません。",
  "base-already-updated": "ベースは更新済みです。",
  "no-pinned-base": "固定されたベースがないため、ベースは更新できません。",
  "tasks-pending": "未完了の Task があるため、ベースは更新できません。",
  "pr-open": "PR が開いているため、ベースは更新できません。",
  "stale-head": "Goal のブランチが記録と異なるため、ベースは更新できません。",
  unavailable: "ベースを確認できないため、更新できません。",
};

function goalPublication(
  channel: OperatorRequest,
  goal: GoalDetail,
  message: string,
  refresh: (message?: string) => void,
  exportControls: HTMLElement,
  baseControls: Node[],
  opened: Set<string>,
  prDecision?: PanelInboxItem,
) {
  const { publish } = goal;
  const delivery = group("div", "goal-section-content");
  const pr = goalPublishPanel(channel, goal, message, refresh, delivery);
  const prContent = pr[0];
  if (prDecision && prContent) {
    prContent.className += " goal-pr-decision";
    prContent.dataset.focusKey = `detail:${prDecision.id}`;
    prContent.tabIndex = -1;
  }
  const base = group("div", "goal-section-content", ...baseControls);
  const stale = Boolean(goal.baseUpdatePreview);
  const commit = goal.baseCommit ?? goal.planningCommit;
  // Offer 「届け方を変える」 only when it opens real settings.
  const deliveryToggle = delivery.childElementCount
    ? goalDisclosure(
        "届け方を変える",
        "届け方の設定を閉じる",
        `goal-delivery:${goal.id}`,
        opened,
        delivery,
      )
    : undefined;
  if (prDecision && prContent && deliveryToggle)
    prContent.append(deliveryToggle, delivery);
  const state =
    publish.state === "disabled"
      ? "PR 公開は無効です。"
      : publish.state === "pending" && !goal.publishPreview
        ? "未公開。全 Task の統合後に PR を作れます。"
        : publish.state === "pending"
          ? "未公開。PR を作れます。"
          : `${publishStateLabels[publish.state]}。`;
  const prLink = goalPrLink(publish, "PR を開く");
  if (prLink) prLink.dataset.focusKey = `open-pr:${goal.id}`;
  return goalSection("公開", [
    ...(!publish.taskPullRequests && publish.prNumber === undefined
      ? [textElement("p", state)]
      : []),
    ...(prLink ? [prLink] : []),
    ...(goal.publishPreview ? [goalPublishAction(channel, goal, refresh)] : []),
    ...(!exportControls.hidden ? [exportControls] : []),
    facts([
      [
        "ブランチ",
        textElement("code", publish.enabled ? publish.branch : goal.branch),
      ],
      ...(publish.enabled &&
      !publish.taskPullRequests &&
      publish.prNumber === undefined
        ? [
            ["マージ", `${publish.mergeMethod ?? "squash"}（既定）`] as [
              string,
              string,
            ],
          ]
        : []),
      [
        "ベース",
        group(
          "div",
          "goal-paths",
          textElement("code", commit?.slice(0, 7) ?? publish.base ?? "—"),
          ...(stale ? [cautionMark("ベースが古い")] : []),
        ),
      ],
    ]),
    ...pr,
    group(
      "div",
      "goal-publication-links",
      ...(baseControls.length
        ? [
            goalDisclosure(
              "ベースを更新",
              "ベースの更新を閉じる",
              `goal-base:${goal.id}`,
              opened,
              base,
            ),
          ]
        : goal.baseUpdateBlocked
          ? [
              textElement(
                "p",
                goalBaseBlockLabels[goal.baseUpdateBlocked.reason],
                "meta",
              ),
            ]
          : []),
      ...(!prDecision && deliveryToggle ? [deliveryToggle] : []),
    ),
    ...(baseControls.length ? [base] : []),
    ...(!prDecision && deliveryToggle ? [delivery] : []),
  ]);
}

export function goalBaseUpdate(
  channel: OperatorRequest,
  goal: GoalDetail,
  refresh: ActionRefresh,
) {
  if (!goal.baseUpdatePreview) return [];
  return [
    group(
      "section",
      "card",
      confirmedAction(
        "ベースを更新する",
        `base:${goal.id}`,
        async () => {
          const updated = await channel.request("goal.get", { id: goal.id });
          const preview = updated.baseUpdatePreview;
          if (!preview) throw new Error("stale-base");
          const { from, to } = preview;
          return {
            lines: [`ベースコミット ${from.slice(0, 12)} → ${to.slice(0, 12)}`],
            phrase: `update-goal-base ${goal.ref} ${to.slice(0, 12)}`,
            apply: (confirm) =>
              channel.request("goal.updateBase", {
                id: goal.id,
                confirm,
                from,
                to,
              }),
          };
        },
        refresh,
      ),
    ),
  ];
}

export function environmentControls(
  channel: OperatorRequest,
  { status, build }: Methods["environment.status"]["result"],
  refresh: ActionRefresh,
) {
  if (!status && !build) return [];
  const label = { current: "最新", stale: "古い", missing: "未作成" };
  const buildResult =
    build?.state === "running"
      ? "環境を準備中"
      : build?.state === "succeeded"
        ? `${build.key.slice(0, 12)} · ${build.size} バイト · ${build.cacheHit ? "キャッシュ" : "ビルド"}${build.warning ? ` · ${build.warning}` : ""}`
        : build?.state === "failed"
          ? `${build.key.slice(0, 12)} · ${build.failure}${build.gatewayStopped ? ` · ゲートウェイ停止 ${build.gatewayStopped}` : ""}`
          : "";
  return [
    sectionTitle("環境"),
    ...(status
      ? [
          textElement(
            "p",
            `${label[status.state]} · ${status.key.slice(0, 12)} · ロック ${status.hasLock ? "あり" : "なし"} · ${status.size} バイト`,
            "meta",
          ),
        ]
      : []),
    ...(buildResult ? [textElement("p", buildResult, "meta")] : []),
    ...(status && status.state !== "current" && build?.state !== "running"
      ? [
          confirmedAction(
            "環境を作る",
            "environment:build",
            async () => {
              const preview = await channel.request(
                "environment.buildPreview",
                {},
              );
              return {
                lines: [
                  preview.destinations.length
                    ? `Provisioner VM がネットワークに接続します。接続先は ${preview.destinations.join("、")} です。`
                    : "Provisioner VM に許可されたネットワーク接続先はありません。",
                  ...(preview.responsibilityNotice
                    ? [preview.responsibilityNotice]
                    : []),
                ],
                apply: () =>
                  channel.request("environment.build", {
                    confirmation: preview.confirmation,
                  }),
              };
            },
            refresh,
          ),
        ]
      : []),
  ];
}

export function workplaceStopControls(
  channel: OperatorRequest,
  refresh: ActionRefresh,
  focusConcierge = () => {},
  label = "Workplace を終える",
) {
  return confirmedAction(
    label,
    "workplace:stop",
    async () => {
      const { runningTasks, revision } = await channel.request(
        "workplace.stopPreview",
        {},
      );
      return {
        phrase: "Workplace を終える",
        submitLabel: "Workplace を終える",
        danger: true,
        lines: [
          "Workplace のセッションを終了します。",
          "引き継ぎを保存する場合は、終了を確定する前に下書きを送信し、更新を確認してください。",
          ...(runningTasks
            ? [
                `実行中の Task が ${runningTasks} 件あります。終了処理に時間がかかる場合があります。`,
              ]
            : []),
        ],
        controls: [handoffDraft(channel, focusConcierge)],
        apply: (confirm) =>
          channel.request("workplace.stop", { confirm, revision }),
      };
    },
    refresh,
    undefined,
    label === "全停止" ? "link toolbar-button stop-button" : undefined,
  );
}

const conciergeTakeovers = new WeakMap<
  OperatorRequest,
  () => Promise<boolean>
>();

function draftButton(
  channel: OperatorRequest,
  label: string,
  key: string,
  text: string,
  status: HTMLElement,
  onDraft: (queued: boolean) => void,
  success: string,
  repeatable = false,
) {
  const button = action(label, key, () => {
    if (button.disabled) return;
    button.disabled = true;
    status.textContent = "";
    void channel
      .request("concierge.draft", { text })
      .then((result) => {
        const queued = result?.queued === true;
        status.textContent = queued
          ? "Concierge の起動を待ってから下書きを入れます。"
          : success;
        if (repeatable || queued) button.disabled = false;
        else if (key.startsWith("plan:")) button.remove();
        onDraft(queued);
      })
      .catch((error: unknown) => {
        button.disabled = false;
        if (
          !(error instanceof Error) ||
          error.message !== "terminal-read-only"
        ) {
          status.textContent = "Concierge に下書きを入れられませんでした。";
          return;
        }
        const takeover = action("この画面で入力する", `${key}:takeover`, () => {
          if (takeover.disabled) return;
          takeover.disabled = true;
          button.disabled = true;
          void (
            conciergeTakeovers.get(channel)?.() ?? Promise.resolve(false)
          ).then((taken) => {
            button.disabled = false;
            if (taken)
              status.textContent =
                "この画面で入力できるようにしました。もう一度押してください。";
            else takeover.disabled = false;
          });
        });
        status.replaceChildren(
          group(
            "span",
            "actions",
            textElement(
              "span",
              "別の画面が Concierge に入力中のため、頼めませんでした。",
              "danger-text",
            ),
            takeover,
          ),
        );
      });
  });
  return button;
}

function handoffDraft(channel: OperatorRequest, focusConcierge: () => void) {
  const status = textElement("p", "", "meta");
  status.setAttribute("role", "status");
  return group(
    "div",
    "stack",
    draftButton(
      channel,
      "Concierge に handoff の更新を頼む",
      "memory:handoff-draft",
      "【ホストからの引き継ぎリマインダー】残作業と次の手順を handoff に保存してください。",
      status,
      focusConcierge,
      "下書きを入れました。Concierge の端末で Enter を押して送信してください。",
      true,
    ),
    status,
  );
}

function isV2Hold(
  problem: Problem | RetryFailureContext,
): problem is Extract<Problem, { kind: "goal-v2-held" | "task-v2-held" }> {
  return problem.kind === "goal-v2-held" || problem.kind === "task-v2-held";
}

function consultation(
  channel: OperatorRequest,
  problem: Problem | RetryFailureContext,
  status: HTMLElement,
  focus: () => void,
  holdKey?: string,
) {
  const ref = problem.ref ?? "";
  const subject = `${ref}「${problem.title}」`;
  let text: string;
  if (isV2Hold(problem)) {
    text = `${subject}が止まっています（${holdReason(problem.code)}）。理由を調べて、次にどうするか提案してください。`;
  } else {
    const reason =
      "code" in problem
        ? failureReason(problem.code)
        : problem.kind === "execution-over-budget"
          ? "予算超過"
          : "対象範囲外の変更";
    text = `${subject}が${reason}で失敗しました。原因を調べて、次にどうするか提案してください。`;
  }
  return draftButton(
    channel,
    holdKey ? "保留について Concierge に相談" : "Concierge に相談",
    `consult:${problem.taskId ?? problem.goalId}${holdKey ? `:${holdKey}` : ""}`,
    text,
    status,
    focus,
    "Concierge に下書きを入れました。送るまで何も起きません。",
  );
}

// Keep an unsent retry instruction when a retry fails for a reason other
// than the instruction itself, so the operator does not have to retype it.
const retryNoteDrafts = new Map<string, string>();
const retryNoteLimit = 2000;
let retryNoteCounter = 0;
let reviewChoiceCounter = 0;

function reviewRetryDraft(findings: ReviewFindings) {
  if (findings === null)
    return {
      reason: "指摘が残っていないため、下書きは空です。",
    };
  if ("withheld" in findings)
    return { reason: "指摘を表示できないため、下書きには入れていません。" };
  if (findings.masked)
    return {
      reason:
        "指摘に資格情報らしい文字列があるため、下書きには入れていません。",
    };
  const text = findings.text
    .toWellFormed()
    // oxlint-disable-next-line eslint/no-control-regex -- Retry notes reject these controls.
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .replace(
      /[\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Default_Ignorable_Code_Point}]/gu,
      "",
    );
  if (!text.trim())
    return {
      reason: "指摘から入力できる文字が残らなかったため、下書きは空です。",
    };
  const characters = Array.from(text);
  if (characters.length <= retryNoteLimit) return { text };
  const draft = characters.slice(0, retryNoteLimit).join("");
  return {
    text: draft.trim() ? draft : "",
    reason: `長いため ${retryNoteLimit} 文字までを入れました。`,
  };
}

type TaskChangeReceipt =
  Methods["task.withdraw"]["result"] | Methods["task.supersede"]["result"];
type TaskChangeControls = {
  accepted: (receipt: TaskChangeReceipt) => void;
  hasWorkerSignal?: boolean;
};

const taskChangeErrors: Record<string, string> = {
  "scope-grant-directory":
    "ディレクトリは指定できません。ファイルを 1 件ずつ書いてください。",
  "scope-grant-invalid":
    "追加するファイルを確認してください。重複、.git、無効なパスは指定できません。Goal 範囲外は 8 件までです。",
  "scope-grant-credential":
    "認証情報の確認を通過しませんでした。入力を見直してください。",
  "task-supersede-unchanged":
    "ファイル、説明、完了条件のいずれかを変更してください。",
  "supersede-source-invalid":
    "案は使えなくなりました。最新の内容を確認してください。",
  "task-has-dependents": "依存する Task が残っています。先に対応してください。",
  "task-change-channel": "この操作は Workplace から行ってください。",
  "confirmation-mismatch":
    "確認の内容が変わりました。もう一度確認してください。",
  "invalid-transition":
    "Task の状態が変わりました。最新の内容を確認してください。",
  "goal-pr-open": "PR が開いているか、すでに統合された Goal です。",
  "goal-inactive": "この Goal は進行中ではありません。",
  "session-busy": "Task の実行が終わってから操作してください。",
  "host-check-blocked": "停止中のホスト検査に対応してから操作してください。",
  "task-constraints":
    "説明、完了条件、依存関係、Goal の制約を確認してください。",
  "toolchain-profile": "この Task の実行環境は利用できません。",
  "stale-digest": "Task の内容が変わりました。最新の内容を確認してください。",
  "not-found": "Task が見つかりません。",
  "invalid-params": "入力を確認してください。",
  "workplace-stopping": "Workplace を終了しています。",
};

function taskChangeError(error: unknown) {
  const code = error instanceof Error ? error.message : "";
  return Object.hasOwn(taskChangeErrors, code)
    ? taskChangeErrors[code]!
    : "操作を完了できませんでした。";
}

// The state the preview showed has changed: sending the same phrase again
// cannot succeed, so the operator must preview again.
const staleTaskChange = new Set([
  "confirmation-mismatch",
  "invalid-transition",
  "stale-digest",
]);

const withdrawalOutcomes: Record<
  Methods["task.withdrawPreview"]["result"]["goalOutcome"],
  string
> = {
  complete: "取り下げると Goal は完了します",
  "others-remain": "ほかの Task が残っています",
  "no-success":
    "取り下げても Goal は完了しません。成功した Task がありません。Goal を計画し直すか取り消してください。",
};

function normalizeTaskText(value: string) {
  return value.replace(/\r\n/g, "\n");
}

function supersedeWarnings(
  contradictions: Methods["task.supersedePreview"]["result"]["contradictions"],
  key: string,
  description?: HTMLTextAreaElement,
  acceptance?: readonly { textarea: HTMLTextAreaElement; index: number }[],
) {
  const lines = new Map<
    string,
    { index: number | undefined; line: string; paths: string[] }
  >();
  for (const { field, index, line, path } of contradictions) {
    const lineKey = JSON.stringify([field, index, line]);
    const existing = lines.get(lineKey);
    if (existing) existing.paths.push(path);
    else lines.set(lineKey, { index, line, paths: [path] });
  }
  return group(
    "div",
    "stack supersede-contradictions",
    textElement(
      "p",
      "このままだと Worker がまた止まる可能性があります。次の文が追加したファイルを禁じています:",
    ),
    group(
      "ul",
      "",
      ...Array.from(lines.values(), ({ index, line, paths }, n) => {
        const entry = index === undefined ? undefined : acceptance?.[index];
        const textarea = index === undefined ? description : entry?.textarea;
        return group(
          "li",
          "",
          textarea
            ? action(
                index === undefined
                  ? "説明"
                  : `完了条件 ${(entry?.index ?? index) + 1}`,
                `${key}:contradiction:${n}`,
                () => {
                  textarea.focus();
                  for (const match of textarea.value.matchAll(/[^\n]+/g)) {
                    if (match[0].trim() !== line) continue;
                    const start = match.index + match[0].indexOf(line);
                    textarea.setSelectionRange?.(start, start + line.length);
                    break;
                  }
                },
                "link",
              )
            : textElement(
                "span",
                index === undefined ? "説明" : `完了条件 ${index + 1}`,
              ),
          document.createTextNode(" "),
          textElement("bdi", escapeTerminalControls(line)),
          textElement(
            "bdi",
            `（${paths.map(escapeTerminalControls).join("、")}）`,
          ),
        );
      }),
    ),
    // The host returns at most 32 warnings.
    ...(contradictions.length >= 32
      ? [textElement("p", "ほかにもある可能性があります。", "meta")]
      : []),
  );
}

function supersedeParams(
  task: Pick<TaskDetail, "id" | "description" | "acceptance">,
  description: string,
  criteria: readonly string[],
  addedFiles: readonly string[],
): Methods["task.supersedePreview"]["params"] {
  const nextDescription = normalizeTaskText(description);
  const acceptance = criteria
    .map(normalizeTaskText)
    .filter((value) => value !== "");
  return {
    id: task.id,
    addedPaths: addedFiles.map((path) => path.trim()).filter(Boolean),
    ...(nextDescription !== normalizeTaskText(task.description) && {
      description: nextDescription,
    }),
    ...(JSON.stringify(acceptance) !==
      JSON.stringify(task.acceptance.map(normalizeTaskText)) && { acceptance }),
  };
}

function applySupersede(
  channel: OperatorRequest,
  params: Methods["task.supersedePreview"]["params"],
  preview: Pick<
    Methods["task.supersedePreview"]["result"],
    "confirm" | "revision"
  >,
  source: NonNullable<Methods["task.supersede"]["params"]["source"]>,
) {
  return channel.request("task.supersede", {
    ...params,
    confirm: preview.confirm,
    revision: preview.revision,
    source,
  });
}

function supersedeFiles(
  preview: Methods["task.supersedePreview"]["result"],
  showEmpty = false,
) {
  const outside = new Set(preview.scopeDelta.outsideGoalScope);
  const added = new Set(preview.scopeDelta.addedPaths);
  const inherited = [...outside].filter((path) => !added.has(path));

  return preview.addedFiles.length || inherited.length
    ? [
        group(
          "ul",
          "stack",
          ...preview.addedFiles.map(({ path, humanReview, caution }) =>
            group(
              "li",
              "actions",
              textElement("bdi", escapeTerminalControls(path)),
              chip("ファイル", "neutral"),
              chip("追加", "neutral"),
              ...(outside.has(path)
                ? [chip("グレー・Goal の範囲外", "neutral")]
                : []),
              ...(humanReview
                ? [cautionMark("人の確認が必要（確認対象パス）")]
                : []),
              ...(caution ? [cautionMark("注意が必要なファイル")] : []),
            ),
          ),
          ...inherited.map((path) =>
            group(
              "li",
              "actions",
              textElement("bdi", escapeTerminalControls(path)),
              chip("引き継ぎ", "neutral"),
              chip("グレー・Goal の範囲外", "neutral"),
              ...(preview.inheritedHumanReviewPaths?.includes(path)
                ? [cautionMark("人の確認が必要（確認対象パス）")]
                : []),
            ),
          ),
        ),
      ]
    : showEmpty
      ? [textElement("p", "追加するファイルはありません。", "meta")]
      : [];
}

function taskChangeActions(
  channel: OperatorRequest,
  id: string,
  ref: string | null | undefined,
  canSupersede: boolean,
  canWithdraw: boolean,
  failed: boolean,
  hasDraft: boolean,
  focusConcierge: () => void,
  area: HTMLElement,
  buttons: HTMLElement,
  status: HTMLElement,
  { accepted, hasWorkerSignal }: TaskChangeControls,
  options?: { compact: boolean; code: string | null; ownReplacement: boolean },
) {
  const workerSignalUnavailable = "Worker の案は使えなくなりました。";
  function start(
    kind: "supersede" | "withdraw",
    label: string,
    source: NonNullable<
      Methods["task.supersede"]["params"]["source"]
    > = "operator",
  ) {
    const key = `task-${kind}:${id}`;
    const trigger = action(
      label,
      source === "worker-signal"
        ? `${key}:worker`
        : source === "concierge-draft"
          ? `${key}:draft`
          : key,
      () => {
        if (buttons.hidden) return;
        area.dataset.operatorConfirming = "true";
        status.textContent = "";
        buttons.hidden = true;
        let active = true;
        let sending = false;
        const content = group("div", "stack");
        const cancel = action("戻る", `${key}:cancel`, () => {
          close();
          // An expired suggestion removes its own button.
          (trigger.isConnected
            ? trigger
            : buttons.querySelector<HTMLElement>("button")
          )?.focus();
        });
        const actions = group("div", "actions", cancel);
        const dialog = group(
          "div",
          "confirm stack task-change-confirm",
          content,
          actions,
        );
        dialog.setAttribute("role", "group");
        dialog.setAttribute("aria-label", label);
        area.append(dialog, status);
        cancel.focus();

        function close() {
          active = false;
          dialog.remove();
          delete area.dataset.operatorConfirming;
          buttons.hidden = false;
        }

        // The button sends the phrase exactly as the preview returned it, so
        // the host still rejects it when the previewed state has changed.
        function confirm(
          phrase: string,
          submitLabel: string,
          send: (confirm: string) => Promise<TaskChangeReceipt>,
          onError: (stale: boolean, code: string) => void,
        ) {
          const submit = action(
            submitLabel,
            `${key}:confirm`,
            () => {
              if (submit.disabled || sending) return;
              sending = true;
              submit.disabled = cancel.disabled = true;
              status.textContent = "";
              void send(phrase)
                .then((receipt) => {
                  close();
                  buttons.hidden = true;
                  accepted(receipt);
                })
                .catch((error: unknown) => {
                  sending = false;
                  submit.disabled = cancel.disabled = false;
                  status.textContent = taskChangeError(error);
                  const code = error instanceof Error ? error.message : "";
                  onError(staleTaskChange.has(code), code);
                });
            },
            "btn primary",
          );
          return submit;
        }

        if (kind === "withdraw") {
          const again = action(
            "もう一度確認する",
            `${key}:preview`,
            () => {
              if (again.disabled) return;
              again.disabled = true;
              previewWithdrawal();
            },
            "btn secondary",
          );
          const previewWithdrawal = () => {
            void channel
              .request("task.withdrawPreview", { id })
              .then((preview) => {
                if (!active) return;
                again.remove();
                again.disabled = false;
                status.textContent = "";
                content.replaceChildren();
                const { dependents, goalOutcome } = preview;
                if (dependents.length) {
                  content.append(
                    textElement("p", taskChangeErrors["task-has-dependents"]!),
                    group(
                      "ul",
                      "stack",
                      ...dependents.map(({ ref, title, status }) =>
                        group(
                          "li",
                          "",
                          document.createTextNode(`${ref ?? "未登録"} `),
                          modelTitle("span", escapeTerminalControls(title)),
                          textElement(
                            "span",
                            `（${status === "pending" ? "承認待ち" : status === "succeeded" ? "完了" : labels[status]}）`,
                          ),
                        ),
                      ),
                    ),
                  );
                }
                content.append(
                  textElement("p", withdrawalOutcomes[goalOutcome]),
                );
                if (!dependents.length) {
                  const submit = confirm(
                    preview.confirm,
                    "取り下げる",
                    (phrase) =>
                      channel.request("task.withdraw", {
                        id,
                        confirm: phrase,
                        revision: preview.revision,
                      }),
                    (stale) => {
                      if (!stale) return submit.focus();
                      submit.remove();
                      actions.append(again);
                      again.focus();
                    },
                  );
                  actions.append(submit);
                }
                cancel.focus();
              })
              .catch((error: unknown) => {
                if (!active) return;
                again.disabled = false;
                status.textContent = taskChangeError(error);
              });
          };
          previewWithdrawal();
          return;
        }

        void channel
          .request("task.get", { id })
          .then((task) => {
            if (!active) return;
            const draft =
              source === "concierge-draft" ? task.supersedeDraft : undefined;
            const signal =
              source === "worker-signal" ? workerScopeRequest(task) : undefined;
            const missingSignal = source === "worker-signal" && !signal;
            const final = group("div", "stack");
            const oldPaths = group(
              "ul",
              "stack",
              ...task.paths.map((path) =>
                group(
                  "li",
                  "",
                  textElement("code", escapeTerminalControls(path)),
                ),
              ),
            );
            const description = document.createElement("textarea");
            const addedFiles = document.createElement("textarea");
            description.value = missingSignal
              ? ""
              : (draft?.description ?? task.description);
            description.rows = 3;
            description.maxLength = 20_000;
            addedFiles.rows = 3;
            addedFiles.value =
              (signal?.paths ?? draft?.addedFiles)?.join("\n") ?? "";
            const criteria = group("div", "stack");
            const entries: HTMLTextAreaElement[] = [];
            const edit = () => {
              final.replaceChildren();
              status.textContent = "";
            };
            const addCriterion = (value: string) => {
              const input = document.createElement("textarea");
              input.value = value;
              input.rows = 2;
              input.maxLength = 20_000;
              input.addEventListener("input", edit);
              entries.push(input);
              criteria.append(
                group(
                  "label",
                  "stack",
                  textElement("span", `完了条件 ${entries.length}`, "meta"),
                  input,
                ),
              );
              add.disabled = entries.length === 32;
              return input;
            };
            const add = action(
              "完了条件を追加",
              `${key}:criterion`,
              () => {
                edit();
                addCriterion("").focus();
              },
              "link",
            );
            if (!missingSignal)
              (draft?.acceptance ?? task.acceptance).forEach(addCriterion);
            description.addEventListener("input", edit);
            addedFiles.addEventListener("input", edit);
            const previewButton = action(
              "確認する",
              `${key}:preview`,
              () => {
                if (previewButton.disabled || sending) return;
                edit();
                const acceptanceEntries = entries
                  .map((textarea, index) => ({
                    textarea,
                    index,
                    value: normalizeTaskText(textarea.value),
                  }))
                  .filter(({ value }) => value !== "");
                const params = supersedeParams(
                  task,
                  description.value,
                  acceptanceEntries.map(({ value }) => value),
                  addedFiles.value.split(/\r?\n/),
                );
                editor.disabled = true;
                void channel
                  .request("task.supersedePreview", params)
                  .then((preview) => {
                    if (!active) return;
                    const delta = group(
                      "div",
                      "card stack task-scope-delta",
                      textElement("p", "置き換えの変更内容", "title"),
                      ...(task.actor !== preview.content.actor
                        ? [
                            textElement(
                              "p",
                              `実行者を ${task.actor} から ${preview.content.actor}（${preview.content.profile}）に変更`,
                              "meta",
                            ),
                          ]
                        : []),
                      ...(preview.contradictions.length
                        ? [
                            supersedeWarnings(
                              preview.contradictions,
                              key,
                              description,
                              acceptanceEntries,
                            ),
                          ]
                        : []),
                      ...(preview.original.description !==
                      preview.content.description
                        ? [textElement("p", "説明を変更", "meta")]
                        : []),
                      ...(JSON.stringify(preview.original.acceptance) !==
                      JSON.stringify(preview.content.acceptance)
                        ? [textElement("p", "完了条件を変更", "meta")]
                        : []),
                      ...supersedeFiles(preview, true),
                    );
                    delta.tabIndex = -1;
                    const submit = confirm(
                      preview.confirm,
                      "置き換えを確定",
                      () => {
                        editor.disabled = true;
                        return applySupersede(channel, params, preview, source);
                      },
                      (stale, code) => {
                        if (code === "supersede-source-invalid") {
                          // The suggestion is gone, so drop its stale button.
                          trigger.remove();
                          final.replaceChildren();
                          cancel.focus();
                          return;
                        }
                        editor.disabled = false;
                        if (!stale) return submit.focus();
                        final.replaceChildren();
                        previewButton.focus();
                      },
                    );
                    final.append(delta, group("div", "actions", submit));
                    editor.disabled = false;
                    delta.focus();
                  })
                  .catch((error: unknown) => {
                    if (!active) return;
                    editor.disabled = false;
                    status.textContent = taskChangeError(error);
                    previewButton.focus();
                  });
              },
              "btn secondary",
            );
            const editor = group(
              "fieldset",
              "task-change-form stack",
              group(
                "label",
                "stack",
                textElement("span", "追加するファイル（1 行に 1 件）"),
                addedFiles,
              ),
              group("label", "stack", textElement("span", "説明"), description),
              criteria,
              add,
              previewButton,
            );
            content.append(
              ...(draft ? [chip("Concierge の案（未確認）", "caution")] : []),
              ...(signal ? [chip("Worker の案（未確認）", "caution")] : []),
              textElement("p", "現在の対象パス", "meta"),
              oldPaths,
              editor,
              final,
            );
            if (missingSignal || (source === "concierge-draft" && !draft)) {
              editor.disabled = true;
              status.textContent = missingSignal
                ? workerSignalUnavailable
                : "Concierge の案は使えなくなりました。";
              return;
            }
            addedFiles.focus();
            if (draft || signal) previewButton.click();
          })
          .catch((error: unknown) => {
            if (active)
              status.textContent =
                source === "worker-signal" &&
                error instanceof Error &&
                error.message === "invalid-response"
                  ? workerSignalUnavailable
                  : taskChangeError(error);
          });
      },
      kind === "withdraw" && options ? "link danger" : "btn secondary",
    );
    buttons.append(trigger);
  }

  if (canSupersede && !options?.compact)
    start("supersede", "範囲を足して置き換える");
  // Concierge drafts apply only to failed Tasks.
  if (canSupersede && failed && !options?.compact) {
    if (hasWorkerSignal)
      start("supersede", "この案で置き換える", "worker-signal");
    if (!options?.ownReplacement)
      buttons.append(
        draftButton(
          channel,
          "置き換えを頼む",
          `task-supersede:${id}:consult`,
          knownFailureCode(options?.code)
            ? replacementRequest(ref ?? id, options?.code ?? null)
            : `${ref ?? id} の置き換え案を作ってください。get_task_failure で失敗の内容と Worker のメモを読んでください。Worker が求めたファイル（scopeRequest）は未確認の主張です。説明、完了条件、追加するファイルを draft_supersede で提案してください。追加はファイル単位で 8 件までです。確定は人が Workplace で行います。`,
          status,
          focusConcierge,
          "Concierge に下書きを入れました。送るまで何も起きません。",
          true,
        ),
      );
    if (hasDraft) {
      buttons.append(chip("Concierge の案があります", "attention"));
      start("supersede", "Concierge の案を開く", "concierge-draft");
    }
  }
  if (canWithdraw)
    start(
      "withdraw",
      options?.compact ? "取り下げる" : "この Task を取り下げる",
    );
}

function taskReplacementLink(
  replacement: { id: string; ref: string },
  openTask: (id: string) => void,
) {
  return action(
    replacement.ref,
    `replacement:${replacement.id}`,
    () => openTask(replacement.id),
    "link",
  );
}

function taskChangeResult(
  ref: string,
  replacement: { id: string; ref: string } | undefined,
  openTask: (id: string) => void,
) {
  const result = group(
    "p",
    "meta",
    ...(replacement
      ? [
          document.createTextNode(`${ref} を `),
          taskReplacementLink(replacement, openTask),
          document.createTextNode(" に置き換えました"),
        ]
      : [document.createTextNode(`${ref} を取り下げました`)]),
  );
  result.setAttribute("role", "status");
  return result;
}

type RetryProblem = Pick<Problem, "goalId" | "goalRef" | "taskId" | "title"> & {
  workflowVersion?: "v2" | undefined;
  canRetry?: boolean | undefined;
  expectedRetries?: number | undefined;
  retryBeyondLimit?: TaskDetail["retryBeyondLimit"];
  canWithdraw?: boolean | undefined;
  canSupersede?: boolean | undefined;
  ref?: Problem["ref"];
  failed?: boolean;
  supersedeDraft?: true | undefined;
};

type RetryFailureContext = RetryProblem & {
  kind: "task-failed";
  code: string | null;
  ref: Problem["ref"];
  next?: string | undefined;
  failedAt?: string | undefined;
};

function canRetryProblem(problem: Problem | RetryProblem) {
  return (
    ("canRetry" in problem && problem.canRetry) ||
    ("retryBeyondLimit" in problem && Boolean(problem.retryBeyondLimit))
  );
}

type FailureView = {
  surface: "goal" | "task" | "problems";
  openTask: (id: string, showDraft?: boolean) => void;
  refresh: () => void;
  wakeAt: (at: number) => void;
};

const replacementDrafts = new Map<string, number>();
const replacementDraftTimeout = 10 * 60_000;
const seenHostSteps = new Set<string>();
const replacementDraftSuccess =
  "Concierge に下書きを入れました。Concierge の端末で Enter を押すと頼めます。";
const localWaitTime = new Intl.DateTimeFormat("ja-JP", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

function waitUntil(code: string | null, failedAt?: string) {
  const minutes = failureGuide(code).waitMinutes;
  return failedAt && minutes ? Date.parse(failedAt) + minutes * 60_000 : NaN;
}

function replacementCompare(
  channel: OperatorRequest,
  id: string,
  area: HTMLElement,
  trigger: HTMLButtonElement,
  status: HTMLElement,
  { openTask, refresh }: FailureView,
) {
  const content = group("div", "stack");
  const back = action(
    "戻る",
    `compare:${id}:back`,
    () => {
      close();
      trigger.focus();
    },
    "link",
  );
  const actions = group("div", "actions failure-compare-actions", back);
  const compare = group("div", "stack failure-compare", content, actions);
  compare.dataset.operatorConfirming = "true";
  const triggerClass = trigger.className;
  trigger.disabled = true;
  trigger.className =
    triggerClass.replace(/(^| )primary(?= |$)/, "$1secondary") +
    " failure-ghost";
  status.textContent = "案を確認しています…";
  area.append(compare);
  back.focus();

  let active = true;
  function close() {
    active = false;
    compare.remove();
    trigger.className = triggerClass;
    trigger.disabled = false;
    status.textContent = "";
  }
  function failed(error: unknown) {
    if (!active) return;
    if (
      error instanceof Error &&
      error.message === "supersede-source-invalid"
    ) {
      close();
      trigger.remove();
      refresh();
    }
    status.textContent = taskChangeError(error);
  }
  void (async () => {
    const task = await channel.request("task.get", { id });
    if (!active) return;
    const draft = task.supersedeDraft;
    if (!draft) throw new Error("supersede-source-invalid");
    const params = supersedeParams(
      task,
      draft.description ?? task.description,
      draft.acceptance ?? task.acceptance,
      draft.addedFiles ?? [],
    );
    const preview = await channel.request("task.supersedePreview", params);
    if (!active) return;
    status.textContent = "";
    const countText = (value: string) =>
      `${Array.from(value).length.toLocaleString("ja-JP")} 字`;
    const rows = [
      ["", "いま", "案"],
      [
        "説明",
        countText(preview.original.description),
        countText(preview.content.description),
      ],
      [
        "完了条件",
        `${preview.original.acceptance.length} 項目`,
        `${preview.content.acceptance.length} 項目`,
      ],
      ["追加するファイル", "0 件", `${preview.addedFiles.length} 件`],
    ];
    content.append(
      group(
        "div",
        "failure-compare-grid",
        ...rows.flatMap((row, index) =>
          row.map((value, column) =>
            textElement(
              column === 2 && index > 0 ? "strong" : "span",
              value,
              column === 0 || index === 0 ? "meta" : "",
            ),
          ),
        ),
      ),
      sectionTitle("案の説明"),
      group(
        "div",
        "failure-compare-description",
        modelTitle(
          "span",
          preview.content.description
            .split("\n")
            .map(escapeTerminalControls)
            .join("\n"),
          "model-content",
        ),
      ),
      sectionTitle("案の完了条件"),
      group(
        "ul",
        "stack failure-compare-acceptance",
        ...preview.content.acceptance.map((criterion) =>
          group(
            "li",
            "",
            modelTitle("span", escapeTerminalControls(criterion)),
          ),
        ),
      ),
      action(
        "案の全文を見る",
        `compare:${id}:full`,
        () => openTask(id, true),
        "link",
      ),
      ...(preview.contradictions.length
        ? [supersedeWarnings(preview.contradictions, `compare:${id}`)]
        : []),
      sectionTitle("追加するファイル"),
      ...supersedeFiles(preview, true),
    );
    if (draft.conciergeRefusal)
      content.append(
        textElement(
          "p",
          `Concierge は自分で確定せず、あなたに回しました：${CONCIERGE_REFUSAL_LABELS[draft.conciergeRefusal]}`,
        ),
      );
    const apply = action(
      "置き換える",
      `compare:${id}:apply`,
      () => {
        if (apply.disabled) return;
        apply.disabled = back.disabled = true;
        status.textContent = "";
        void applySupersede(channel, params, preview, "concierge-draft")
          .then(() => {
            close();
            trigger.disabled = true;
            refresh();
          })
          .catch((error: unknown) => {
            apply.disabled = back.disabled = false;
            if (error instanceof Error && staleTaskChange.has(error.message))
              apply.remove();
            failed(error);
          });
      },
      "btn primary",
    );
    actions.append(apply);
  })().catch(failed);
}

function workFailurePrimaryClass(button: HTMLElement, fixedWidth = true) {
  return `btn primary failure-primary${fixedWidth ? " work-primary" : ""}${button.className.includes("failure-ghost") ? " failure-ghost" : ""}`;
}

function failureNext(
  channel: OperatorRequest,
  problem: RetryFailureContext,
  area: HTMLElement,
  buttons: HTMLElement,
  status: HTMLElement,
  retry: HTMLButtonElement | undefined,
  view: FailureView,
  focusConcierge: () => void,
) {
  const { taskId: id, code, expectedRetries } = problem;
  if (!id) return undefined;
  const key = `${id}:${expectedRetries}`;
  const ref = problem.ref ?? id;
  const guide = failureGuide(code);
  const canDraft =
    problem.canSupersede &&
    code !== "actor-unavailable" &&
    problem.failed !== false;
  const open = (label: string, prefix: string) =>
    action(label, `${prefix}:${id}`, () => view.openTask(id), "link");
  const withTitle = (button: HTMLButtonElement, title: string) => {
    button.title = title;
    button.setAttribute("aria-label", title);
    return button;
  };
  const replacement = (again = false) =>
    withTitle(
      draftButton(
        channel,
        again ? "もう一度頼む" : "置き換えを頼む",
        `task-supersede:${id}:consult${again ? ":again" : ""}`,
        replacementRequest(ref, code),
        status,
        (queued) => {
          if (!queued && guide.fix === "change-task") {
            replacementDrafts.set(id, Date.now());
            view.refresh();
          }
          focusConcierge();
        },
        replacementDraftSuccess,
      ),
      again ? "Concierge にもう一度頼む" : "Concierge に置き換えを頼む",
    );
  const investigate = () => {
    const consult = consultation(channel, problem, status, focusConcierge);
    consult.className = "btn secondary";
    buttons.append(consult);
    return view.surface === "task"
      ? undefined
      : withTitle(open("詳細を見る", "failure-detail"), "Task の詳細を見る");
  };
  const ghost = (label: string, title: string) => {
    const button = action(label, `failure-wait:${id}`, () => {});
    button.disabled = true;
    button.title = title;
    button.setAttribute("aria-label", title);
    button.className += " failure-ghost";
    return button;
  };
  const requestedAt = replacementDrafts.get(id);
  const expiresAt = (requestedAt ?? -Infinity) + replacementDraftTimeout;
  if (problem.supersedeDraft || expiresAt <= Date.now())
    replacementDrafts.delete(id);
  switch (guide.fix) {
    case "retry":
      return retry ?? investigate();
    case "retry-with-notes":
      if (canDraft && view.surface === "goal") buttons.append(replacement());
      return retry ?? investigate();
    case "change-task": {
      if (!canDraft) return investigate();
      if (problem.supersedeDraft && view.surface === "task")
        return action("案を確認", `failure-compare:${id}`, () => {
          operationTargets(area)(`task-supersede:${id}:draft`)?.click();
        });
      if (problem.supersedeDraft) {
        const show = action("案を確認", `failure-compare:${id}`, () => {
          if (!show.disabled)
            replacementCompare(channel, id, area, show, status, view);
        });
        return withTitle(show, "Concierge の案を確認する");
      }
      if (replacementDrafts.has(id)) {
        view.wakeAt(expiresAt);
        status.textContent = replacementDraftSuccess;
        const again = replacement(true);
        again.className = "btn secondary";
        again.dataset.replacementRequestAgain = "true";
        buttons.prepend(again);
        return ghost(
          "案を作成中…",
          "Concierge が案を作っています。Concierge の端末で Enter を押していなければ、押してください。",
        );
      }
      return replacement();
    }
    case "host-setup": {
      const steps = group("div", "stack failure-steps");
      const next = problem.next ?? guide.steps;
      if (next) steps.append(textElement("p", next));
      if (guide.command) {
        const command = guide.command;
        const feedback = textElement("span", "", "meta");
        feedback.setAttribute("role", "status");
        const copy = action("コピー", `failure-copy:${id}`, () => {
          void (async () => {
            try {
              await navigator.clipboard.writeText(command);
              feedback.textContent = "コピーしました";
            } catch {
              feedback.textContent = "コピーできませんでした";
            }
          })();
        });
        steps.append(
          group("div", "actions", textElement("code", command), copy, feedback),
        );
      }
      steps.hidden = !seenHostSteps.has(key);
      area.append(steps);
      if (!steps.hidden) return retry ?? investigate();
      return withTitle(
        action("手順を見る", `failure-steps:${id}`, () => {
          seenHostSteps.add(key);
          steps.hidden = false;
          view.refresh();
        }),
        "ホストで実行する手順を見る",
      );
    }
    case "wait": {
      const at = waitUntil(code, problem.failedAt);
      if (at > Date.now()) {
        retry?.remove();
        view.wakeAt(at);
        const time = localWaitTime.format(at);
        return ghost(`${time} から`, `${time} 以降にやり直せます`);
      }
      if (guide.waitMinutes) return retry ?? investigate();
      retry?.remove();
      return ghost("待つ", guide.outcome);
    }
    case "investigate":
      return investigate();
  }
}

export function problemActions(
  channel: OperatorRequest,
  problem: Problem | RetryProblem | RetryFailureContext,
  goalTitle: string | undefined,
  goalLink: GoalLink,
  focusConcierge: () => void,
  accepted: (receipt: "retried" | "cancelled") => void,
  review?: { findings: ReviewFindings; output: HTMLElement },
  taskChange?: TaskChangeControls,
  failureView?: FailureView,
  omitConsultation = false,
) {
  const { goalId, goalRef, taskId, expectedRetries } = problem;
  const v2 = problem.workflowVersion === "v2";
  const fullProblem = "kind" in problem ? problem : undefined;
  const key = taskId ?? goalId ?? "problem";
  const draftKey = `${taskId}:${expectedRetries}`;
  const area = group("div", review ? "stack review-actions-area" : "stack");
  const status = textElement("p", "", "meta decision-event");
  status.setAttribute("role", "status");
  const buttons = group("div", review ? "review-actions" : "actions");
  const links = review
    ? group("div", "actions review-links", review.output)
    : buttons;
  const failure: RetryFailureContext | undefined =
    !v2 &&
    failureView &&
    fullProblem &&
    "code" in fullProblem &&
    (fullProblem.kind === "task-failed" ||
      fullProblem.kind === "path-violation")
      ? {
          ...fullProblem,
          kind: "task-failed",
          ...("at" in fullProblem && {
            failedAt: fullProblem.at,
            next: fullProblem.detail,
          }),
        }
      : undefined;
  const guide = failure && failureGuide(failure.code);
  if (failure) area.dataset.failureActions = "true";
  if (fullProblem && !failure && !omitConsultation) {
    const consult = consultation(channel, fullProblem, status, focusConcierge);
    if (review) consult.className = "link";
    else links.append(textElement("span", "", "spacer"));
    links.append(consult);
  }
  if (review) buttons.append(links);
  area.append(buttons, status);

  function confirm(
    message: string | [string, ...string[]],
    label: string,
    trigger: HTMLElement,
    danger: boolean,
    send: (note?: string) => Promise<unknown>,
    receipt: "retried" | "cancelled",
    noteLabel = "やり直す（指示を添えて）",
    withFindings?: ReviewFindings | false,
  ) {
    status.textContent = "";
    buttons.hidden = true;
    area.dataset.operatorConfirming = "true";
    const [line, ...details]: [string, ...string[]] =
      typeof message === "string" ? [message] : message;
    const msg = textElement("bdi", line, "q");
    if (danger)
      msg.append(textElement("span", "取り消すと戻せません。", "danger-text"));
    for (const detail of details)
      msg.append(document.createElement("br"), textElement("span", detail));
    const note =
      receipt === "retried" ? document.createElement("textarea") : undefined;
    const draft =
      note && withFindings !== false
        ? retryNoteDrafts.get(draftKey)
        : undefined;
    const prefill =
      draft === undefined &&
      withFindings !== undefined &&
      withFindings !== false
        ? reviewRetryDraft(withFindings)
        : undefined;
    const draftReason =
      draft !== undefined
        ? "前に書いた指示を表示しています。"
        : prefill?.reason;
    const draftStatus = draftReason
      ? textElement("p", draftReason, "meta review-prefill-status")
      : undefined;
    const prefillText = prefill?.text;
    const modelDraftStatus = prefillText
      ? textElement(
          "p",
          "Reviewer の指摘から作った下書きです。読んで直してから送ってください。",
          "meta caution review-prefill-status",
        )
      : undefined;
    const counter = textElement("span", `0 / ${retryNoteLimit}`, "meta");
    const cancel = action("戻る", `back:${key}`, () => {
      // An emptied textarea clears the saved draft so the findings prefill returns.
      if (
        note &&
        (withFindings === undefined ||
          (withFindings !== false && !note.value.trim()))
      )
        retryNoteDrafts.delete(draftKey);
      status.textContent = "";
      reset();
    });
    const submit = action(
      label,
      `confirm:${key}`,
      () => {
        if (submit.disabled) return;
        submit.disabled = cancel.disabled = true;
        if (note) note.disabled = true;
        status.textContent = "";
        void send(note?.value.trim() ? note.value : undefined)
          .then(() => {
            delete area.dataset.operatorConfirming;
            if (note) retryNoteDrafts.delete(draftKey);
            area.replaceChildren(problemReceipt(problem, receipt, goalLink));
            accepted(receipt);
          })
          .catch((error: unknown) => {
            const code = error instanceof Error ? error.message : "";
            if (
              note &&
              (code === "retry-note-invalid" ||
                code === "retry-note-credential")
            ) {
              submit.disabled = cancel.disabled = note.disabled = false;
              status.textContent =
                code === "retry-note-invalid"
                  ? "指示は 2,000 文字以内で、制御文字や見えない書式文字（「❤️」のような絵文字に付く異体字セレクタや結合文字を含む）を含めずに入力してください。改行とタブは使えます。"
                  : "指示を送れませんでした。秘密情報らしき記述を取り除いてから、もう一度お試しください。";
              note.focus();
              return;
            }
            if (note?.value.trim() && note.value !== prefillText)
              retryNoteDrafts.set(draftKey, note.value);
            else if (note && withFindings !== false)
              retryNoteDrafts.delete(draftKey);
            reset();
            status.textContent =
              code === "stale-base" ||
              (receipt === "cancelled" && code === "stale-confirmation")
                ? "Goal が変わりました。もう一度確認してください。"
                : code === "goal-head-unavailable"
                  ? "Goal のブランチを確認できないため、取り消せません。"
                  : code === "goal-busy"
                    ? "Goal は作業中のため、取り消せません。"
                    : code === "task-retry-changed"
                      ? "Task が変わりました。もう一度確認してください。"
                      : code === "task-retry-override-limit"
                        ? "上限を超えてやり直せる回数を使い切りました。"
                        : code === "host-check-blocked"
                          ? "先に Workplace の Task 詳細でホスト検査のブロックを解除してください。"
                          : "操作を確定できませんでした。";
            if (receipt === "cancelled" && code === "host-check-blocked")
              status.textContent =
                "ホスト検査が実行中です。完了後にもう一度お試しください。";
            if (code === "goal-pr-open")
              status.textContent = goalPrOpenGuidance;
            if (code === "goal-pr-state-unavailable")
              status.textContent = goalPrStateUnavailable;
          });
      },
      danger ? "btn danger" : "btn primary",
    );
    const strip = group(
      "div",
      danger ? "confirm reject" : "confirm",
      msg,
      ...(note
        ? [
            group(
              "label",
              "retry-note",
              textElement("span", "次の試行への指示（任意）", "meta"),
              note,
            ),
            counter,
            ...(draftStatus ? [draftStatus] : []),
            ...(modelDraftStatus ? [modelDraftStatus] : []),
          ]
        : []),
      cancel,
      submit,
    );
    labelGoalNextConfirmation(trigger, cancel, submit);
    if (note) {
      // The native maxLength counts UTF-16 units; count code points instead.
      const limit = retryNoteLimit;
      note.rows = prefillText
        ? Math.min(12, Math.max(3, prefillText.split("\n").length))
        : 3;
      if (prefillText) note.className = "review-note-prefilled";
      counter.id = `retry-note-count-${++retryNoteCounter}`;
      if (draftStatus) draftStatus.id = `${counter.id}-draft`;
      if (modelDraftStatus) modelDraftStatus.id = `${counter.id}-prefill`;
      const ref = trigger.closest<HTMLElement>(".goal-detail")?.dataset.goalRef;
      const update = (composing = false) => {
        const characters = Array.from(note.value);
        if (!composing && characters.length > limit)
          note.value = characters.slice(0, limit).join("");
        const descriptions = [counter.id];
        if (draftStatus) {
          draftStatus.hidden =
            !prefillText && draft === undefined && Boolean(note.value);
          if (!draftStatus.hidden) descriptions.push(draftStatus.id);
        }
        if (modelDraftStatus) {
          modelDraftStatus.hidden = note.value !== prefillText;
          if (!modelDraftStatus.hidden) descriptions.push(modelDraftStatus.id);
        }
        note.setAttribute("aria-describedby", descriptions.join(" "));
        counter.textContent = `${Math.min(characters.length, limit)} / ${limit}`;
        submit.textContent = note.value.trim() ? noteLabel : label;
        if (ref)
          submit.setAttribute("aria-label", `${ref} の ${submit.textContent}`);
      };
      note.addEventListener("input", (event) =>
        update((event as InputEvent).isComposing === true),
      );
      note.addEventListener("compositionend", () => update());
      // The native textarea limit uses UTF-16. Count supplementary characters
      // once, including when pasted into the middle of an existing note.
      const insert = (event: Event, text: string) => {
        const inserted = text.replace(/\r\n?/g, "\n");
        const start = note.selectionStart;
        const end = note.selectionEnd;
        const rest = note.value.slice(0, start) + note.value.slice(end);
        if (!inserted || rest.length + inserted.length <= limit) return;
        const remaining = Math.max(0, limit - Array.from(rest).length);
        event.preventDefault();
        note.setRangeText(
          Array.from(inserted).slice(0, remaining).join(""),
          start,
          end,
          "end",
        );
        update();
      };
      note.addEventListener("beforeinput", (event) => {
        if (!event.cancelable || !event.inputType.startsWith("insert")) return;
        const text =
          event.inputType === "insertLineBreak" ||
          event.inputType === "insertParagraph"
            ? "\n"
            : (event.data ?? event.dataTransfer?.getData("text/plain") ?? "");
        insert(event, text);
      });
      note.addEventListener("paste", (event) => {
        insert(event, event.clipboardData?.getData("text/plain") ?? "");
      });
      note.value = draft ?? prefillText ?? "";
      update();
    }
    strip.setAttribute("role", "group");
    strip.setAttribute("aria-label", "操作の確認");
    area.append(strip);
    if (guide?.fix === "retry-with-notes" && note) note.focus();
    else cancel.focus();

    function reset() {
      strip.remove();
      buttons.hidden = false;
      delete area.dataset.operatorConfirming;
      trigger.focus();
    }
  }

  if (
    !v2 &&
    fullProblem &&
    "goalDiscardable" in fullProblem &&
    fullProblem.goalDiscardable === true &&
    goalId &&
    goalRef
  ) {
    const restore = (message: string) => {
      discard.disabled = false;
      buttons.hidden = false;
      status.textContent = message;
      discard.focus();
    };
    const discard = action(
      "Goal を取り消す",
      `discard:${key}`,
      () => {
        if (buttons.hidden || discard.disabled) return;
        discard.disabled = true;
        buttons.hidden = true;
        status.textContent = "Goal を確認しています…";
        void channel
          .request("goal.get", { id: goalId })
          .then((goal) => {
            if (goal.headAvailable !== true || goal.ref !== goalRef)
              throw new Error("goal-head-unavailable");
            const binding = goal.discardBinding;
            if (!binding) {
              let message = "この Goal は現在取り消せません。";
              if (goal.status === "active" && goal.prState === "open")
                message += "PR を閉じてから取り消してください。";
              else if (
                goal.status === "active" &&
                goal.prState === undefined &&
                (goal.publish.state === "pushing" ||
                  goal.publish.state === "pushed" ||
                  goal.publish.state === "failed")
              )
                message +=
                  "PR の公開を始めた Goal は、ホストの端末から discard-goal で取り消せます。";
              restore(message);
              return;
            }
            confirm(
              [
                `${goal.ref}「${goal.title || goalTitle || goal.ref}」を取り消します。`,
                ...(binding.withoutPr ? goalDiscardWithoutPrLines(goal) : []),
              ],
              "取り消す",
              discard,
              true,
              () =>
                channel.request("goal.discard", {
                  id: goal.id,
                  confirm: goal.ref,
                  expectedHead: goal.head,
                  ...binding,
                }),
              "cancelled",
            );
            discard.disabled = false;
          })
          .catch(() =>
            restore("Goal のブランチを確認できないため、取り消せません。"),
          );
      },
      review ? "link" : "btn secondary",
    );
    if (review) links.append(discard);
    else buttons.prepend(discard);
  }
  const canRetry = !v2 && "canRetry" in problem && problem.canRetry;
  const offer =
    !v2 && !canRetry && "retryBeyondLimit" in problem
      ? problem.retryBeyondLimit
      : undefined;
  let retryControl: HTMLButtonElement | undefined;
  if (taskId && typeof expectedRetries === "number" && (canRetry || offer)) {
    const overrideLabel = "やり直す（上限を超えて）";
    const retryButton = (
      label: string,
      focusKey: string,
      classes: string,
      withFindings?: ReviewFindings | false,
    ) => {
      const retry = action(
        label,
        focusKey,
        () => {
          if (buttons.hidden) return;
          confirm(
            offer
              ? `「${problem.title}」はやり直しの上限（${offer.limit} 回）に達しています。使った回数は ${offer.retries} 回です。上限を超えて 1 回だけやり直します（残り ${offer.overrideLimit - offer.overrides} 回）。人が上限を超えたことを監査に残します。指示を書くと次の試行に渡します。`
              : `「${problem.title}」をやり直します（予算はリセット）。指示を書くと次の試行に渡します。`,
            offer ? overrideLabel : "やり直す",
            retry,
            false,
            (note) =>
              channel.request("task.retry", {
                id: taskId,
                expectedRetries,
                ...(note !== undefined && { note }),
                ...(offer && {
                  beyondLimit: true,
                  confirm: `retry-beyond-limit ${taskId} ${expectedRetries}`,
                }),
              }),
            "retried",
            offer ? overrideLabel : undefined,
            withFindings,
          );
        },
        classes,
      );
      return retry;
    };
    const failureRetryLabel =
      guide?.fix === "retry-with-notes" ? guide.action : "やり直す";
    const describeRetry = (button: HTMLButtonElement) => {
      const full =
        guide?.fix === "retry-with-notes"
          ? guide.action === "指摘で直す"
            ? "指摘を添えてやり直す"
            : "指示を添えてやり直す"
          : "やり直す";
      button.title = offer ? `${full}（上限を超えて）` : full;
      button.setAttribute("aria-label", button.title);
    };
    if (failure && !review) {
      retryControl = retryButton(
        failureRetryLabel,
        `retry:${key}`,
        "btn secondary",
      );
      describeRetry(retryControl);
      buttons.append(retryControl);
    } else if (review) {
      const choice = (button: HTMLElement, consequence: string) => {
        const description = textElement("p", consequence, "meta");
        description.id = `review-choice-${++reviewChoiceCounter}`;
        button.setAttribute("aria-describedby", description.id);
        return group("div", "review-choice", button, description);
      };
      retryControl = retryButton(
        failure
          ? failureRetryLabel
          : offer
            ? overrideLabel
            : "やり直す（指摘を添えて）",
        `retry:${key}`,
        failure ? "btn secondary" : "btn primary",
        review.findings,
      );
      if (failure) describeRetry(retryControl);
      const choices = group(
        "div",
        "review-choices",
        choice(
          retryControl,
          (offer ? "上限を超えて 1 回だけやり直します。" : "") +
            (review.findings &&
            "text" in review.findings &&
            !review.findings.masked
              ? "指摘を下書きに入れます。直してから送ると、次の実行、レビュー、統合の承認に 1 回だけ届きます。"
              : "自分で指示を書くと、次の試行に 1 回だけ届きます。"),
        ),
        ...(offer
          ? []
          : [
              choice(
                retryButton(
                  "やり直す（そのまま）",
                  `retry-plain:${key}`,
                  "btn secondary",
                  false,
                ),
                "指摘は渡さず、同じ内容でもう一度試します。",
              ),
            ]),
      );
      buttons.prepend(choices);
    } else
      buttons.append(
        retryButton(
          offer ? overrideLabel : "やり直す",
          `retry:${key}`,
          offer ? "link" : "btn primary",
        ),
      );
  }
  if (!v2 && taskId && taskChange)
    taskChangeActions(
      channel,
      taskId,
      "taskRef" in problem
        ? problem.taskRef
        : "ref" in problem
          ? problem.ref
          : undefined,
      "canSupersede" in problem && problem.canSupersede === true,
      "canWithdraw" in problem && problem.canWithdraw === true,
      "failed" in problem
        ? problem.failed === true
        : "kind" in problem &&
            (!("code" in problem) || problem.code !== "actor-unavailable"),
      "supersedeDraft" in problem && problem.supersedeDraft === true,
      focusConcierge,
      area,
      buttons,
      status,
      taskChange,
      failure && failureView
        ? {
            compact: failureView.surface === "goal",
            code: failure.code,
            ownReplacement:
              guide?.fix === "change-task" && !failure.supersedeDraft,
          }
        : undefined,
    );
  if (failure && failureView) {
    const primary = failureNext(
      channel,
      failure,
      area,
      buttons,
      status,
      retryControl,
      failureView,
      focusConcierge,
    );
    if (primary) {
      primary.dataset.failurePrimary = "true";
      if (failureView.surface === "problems") {
        primary.className = workFailurePrimaryClass(primary, false);
        shortenPrimary(primary);
      }
      if (!buttons.contains(primary)) buttons.prepend(primary);
    }
  }
  return area;
}

function problemReceipt(
  problem: Pick<Problem, "goalId" | "goalRef">,
  receipt: "retried" | "cancelled",
  goalLink: GoalLink,
) {
  const text =
    receipt === "retried"
      ? [chip("受け付けました", "ai"), textElement("span", "待ち · 順番")]
      : [textElement("span", `${problem.goalRef} を取り消しました。`)];
  return group(
    "div",
    "confirm",
    ...text,
    ...goalLink(problem.goalId, problem.goalRef),
  );
}

function problemReason(rows: Problem[]) {
  if (rows.some(({ kind }) => kind === "execution-over-budget"))
    return "予算超過";
  const failure = rows.find((row) => !isV2Hold(row) && "code" in row);
  if (failure && "actorFailure" in failure && failure.actorFailure)
    return failure.actorFailure.label;
  if (failure && "code" in failure) return failureReason(failure.code);
  if (rows.some(({ kind }) => kind === "path-violation")) return "パス違反";
  const hold = rows.find(isV2Hold);
  return hold ? `保留 · ${holdReason(hold.code)}` : "パス違反";
}

function problemCard(
  rows: Problem[],
  items: PanelInboxItem[],
  channel: WorkplaceChannel,
  goalLink: GoalLink,
  select: (subject: { goalId?: string; taskId?: string }) => void,
  title: string | undefined,
  focusConcierge: () => void,
  accepted: (problem: Problem, receipt: "retried" | "cancelled") => void,
  taskChange: TaskChangeControls,
  watch: Watch,
  renderFindings: ModelNoteRenderer,
  failureView: FailureView,
) {
  const first = rows[0]!;
  if (first.kind === "legacy-records-on-v2")
    return group(
      "article",
      "card",
      group("div", "card-top", ...refNodes(first.goalRef)),
      textElement("p", first.detail),
    );
  const { goalId, taskId } = first;
  const model = rows.find(({ title }) => title)?.title;
  const actionProblem =
    rows.find(canRetryProblem) ??
    rows.find((row) => "canRetry" in row) ??
    rows.find((row) => !isV2Hold(row)) ??
    first;
  const onlyHolds = rows.every(isV2Hold);
  const over = rows.filter(({ kind }) => kind === "execution-over-budget");
  const matching = items.filter(
    (item) =>
      item.state === "open" &&
      ((item.kind === "task-failed" &&
        Boolean(taskId) &&
        item.subject.taskId === taskId) ||
        (item.kind === "execution-over-budget" &&
          over.some(
            (problem) => problem.executionId === item.subject.executionId,
          ))),
  );
  const usage = textElement("div", "", "stack");

  const card = group(
    "article",
    "card",
    group(
      "div",
      "card-top",
      chip(problemReason(rows), onlyHolds ? "attention" : "danger"),
      ...refNodes(
        first.taskRef ??
          first.ref ??
          first.goalRef ??
          taskId ??
          goalId ??
          first.executionId,
      ),
      time(first.at),
    ),
    model
      ? modelTitle("h3", model)
      : textElement("h3", taskId ?? goalId ?? "問題", "title"),
    ...goalLink(goalId, first.goalRef),
    ...rows.map((row, index) => {
      const status = textElement("p", "", "meta decision-event");
      status.setAttribute("role", "status");
      return group(
        "div",
        "reason",
        ...(row !== first
          ? [time(row.at), document.createTextNode(" · ")]
          : []),
        ...("actorFailure" in row && row.actorFailure
          ? [
              ...(row === first
                ? []
                : [textElement("p", row.actorFailure.label)]),
              ...actorFailureOutput(row.actorFailure),
            ]
          : []),
        ...(isV2Hold(row)
          ? onlyHolds && row === first
            ? []
            : [document.createTextNode(`保留 · ${holdReason(row.code)}`)]
          : [document.createTextNode(guidanceWording(row.detail))]),
        ...(isV2Hold(row)
          ? [
              group(
                "div",
                "actions hold-consultation",
                consultation(
                  channel,
                  row,
                  status,
                  focusConcierge,
                  row === actionProblem ? undefined : `hold:${row.at}:${index}`,
                ),
                status,
              ),
            ]
          : []),
        ...("guidance" in row && row.guidance
          ? [textElement("p", row.guidance)]
          : []),
        ...("cleanupFailedSandboxIds" in row
          ? row.cleanupFailedSandboxIds.map(verificationCleanupFailure)
          : []),
        ...("rejectedPaths" in row && row.rejectedPaths?.length
          ? [rejectedPaths(row.rejectedPaths)]
          : []),
        ...(row.kind === "task-failed" && row.reviewFindings !== undefined
          ? [
              renderFindings(
                row.reviewFindings,
                `problem:${row.taskId}:${row.expectedRetries}`,
              ),
            ]
          : []),
        ...(row.kind === "task-failed" && row.workerNote !== undefined
          ? [
              renderFindings(
                row.workerNote,
                `problem-worker:${row.taskId}:${row.expectedRetries}`,
                "workerNote",
              ),
            ]
          : []),
      );
    }),
    usage,
    taskId
      ? action(
          "Task を開く",
          `problem:${taskId}`,
          () => select({ taskId }),
          "link",
        )
      : textElement("span", ""),
    problemActions(
      channel,
      actionProblem,
      title,
      goalLink,
      focusConcierge,
      (receipt) => accepted(actionProblem, receipt),
      undefined,
      taskChange,
      failureView,
      isV2Hold(actionProblem),
    ),
  );
  watch(
    card,
    matching.map(({ id }) => id),
    over.length && taskId
      ? () => {
          void channel
            .request("task.get", { id: taskId })
            .then((task) => {
              const max = task.budgets.maxTokens;
              const reports = over.flatMap(({ executionId }) => {
                const tokens = task.executions.find(
                  ({ id }) => id === executionId,
                )?.tokens;
                if (tokens == null) return [];

                return tokenBudget(
                  tokens,
                  max,
                  false,
                  `実行 ${executionId?.slice(0, 8)} · `,
                );
              });
              usage.append(...reports);
              if (reports.length === 0) {
                usage.append(
                  sectionTitle("Task 全体のトークン使用量"),
                  ...tokenBudget(
                    task.tokensUsed,
                    task.budgets.maxTokens,
                    task.tokensIncomplete,
                  ),
                );
              }
            })
            .catch(() => {
              usage.textContent = "トークン使用量を取得できませんでした。";
            });
        }
      : undefined,
  );
  return card;
}

const settingsSections = {
  delegation: "delegation",
  memory: "memory-settings",
  display: "display-settings",
  connection: "connection-settings",
  notifications: "notification-settings",
  workplace: "workplace-settings",
} satisfies Record<SettingsSection, string>;

const handoffFailureReasons: Readonly<Record<string, string>> = {
  "monitor-undelivered": "Monitor で届けた知らせが読まれなかったため",
  "monitor-write-failed": "Monitor 用の知らせを書けなかったため",
  "signal-covered": "ほかの知らせで既に届いていたため",
  "operator-input": "入力中だったため",
  "pending-draft": "未送信の下書きがあるため",
  "screen-untrusted": "端末の画面を確かめられなかったため",
  "dialog-visible": "端末にダイアログが出ていたため",
  "dialog-marker": "端末にダイアログが出ていたため",
  "input-not-empty": "入力欄に文字が残っていたため",
  "echo-unverified": "入力が反映されたか確かめられなかったため",
  "terminal-unavailable": "端末を使えなかったため",
  "handoff-unavailable": "handoff を使えなかったため",
  cutoff: "自動で頼める時刻を過ぎたため",
  "paste-failed": "端末に貼り付けられなかったため",
  "submit-failed": "端末から送信できなかったため",
  "session-ended": "端末のセッションが終了したため",
  synchronizing: "端末を同期していたため",
  "input-box-missing": "入力欄を見つけられなかったため",
  "cursor-outside-input": "カーソルが入力欄の外にあったため",
  "input-cursor-unverified": "入力欄のカーソルを確かめられなかったため",
  "operator-active": "端末で入力していたため",
  "output-active": "Concierge が出力中だったため",
  "concierge-executing": "Concierge の依頼した実行が動いていたため",
  "signal-failed": "知らせの準備に失敗したため",
};

function signalReasonText(codes: readonly string[]) {
  return [
    ...new Set(
      codes.map((code) =>
        Object.hasOwn(handoffFailureReasons, code)
          ? handoffFailureReasons[code]!
          : "端末の状態のため",
      ),
    ),
  ].join("、");
}

export function createHostPanel(
  channel?: WorkplaceChannel,
  focusConcierge = () => {},
  openNotifications = () => {},
  viewHistory?: ViewHistory,
  takeConciergeInput = async () => false,
  initialView?: View,
) {
  if (channel) conciergeTakeovers.set(channel, takeConciergeInput);
  const notice = element("inbox-notice");
  const handoffNotice = element("memory-handoff-notice");
  let handoffView = "";
  function showHandoff(deadline?: string, concierge?: Activity["concierge"]) {
    const outcome = concierge?.lastSignalOutcome;
    const reasons = [
      ...(outcome?.startsWith("aborted:") ? [outcome.slice(8)] : []),
      ...(concierge?.signalBlockReasons ?? []),
    ];
    const explanation = signalReasonText(reasons);
    const key = JSON.stringify([
      deadline,
      !!concierge,
      concierge?.automaticSignalEnabled,
      outcome,
      concierge?.signalBlockReasons,
    ]);
    if (key === handoffView) return;
    handoffView = key;
    handoffNotice.hidden = !deadline;
    handoffNotice.replaceChildren();
    if (deadline && channel)
      handoffNotice.append(
        textElement(
          "p",
          concierge?.automaticSignalEnabled
            ? `Concierge VM の入れ替え予定は ${formatTimestamp(deadline)} です。ホストは端末がアイドル状態のときに引き継ぎを自動で依頼します。下書きが未送信の間は自動送信されません。`
            : `${concierge ? "Concierge VM の入れ替え予定" : "Concierge の終了予定"}は ${formatTimestamp(deadline)} です。必要に応じて handoff を更新してください。`,
        ),
        ...(explanation
          ? [
              textElement(
                "p",
                `自動で handoff を頼めませんでした（${explanation}）。`,
              ),
            ]
          : []),
        handoffDraft(channel, focusConcierge),
      );
  }
  const lifecycleNotice = element("concierge-lifecycle-notice");
  let lifecycleView = "";
  function showConciergeLifecycle(concierge?: Activity["concierge"]) {
    if (!channel) return;
    const retryAt = concierge?.nextRetryAt;
    const waiting = retryAt !== undefined && Date.parse(retryAt) > Date.now();
    const key = JSON.stringify([concierge, waiting]);
    if (key === lifecycleView) return;
    lifecycleView = key;
    lifecycleNotice.replaceChildren();
    const actions = group("div", "concierge-lifecycle-actions");
    let restartStatus: HTMLElement | undefined;
    if (concierge?.lastRecycle) {
      const { at, result } = concierge.lastRecycle;
      lifecycleNotice.append(
        textElement(
          "p",
          result === "succeeded"
            ? `Concierge の VM を ${formatTimestamp(at)} に入れ替えました（${concierge.freshConversation ? "新しい会話" : "会話は継続"}）。`
            : `Concierge VM の入れ替えに失敗しました（${formatTimestamp(at)}）。`,
        ),
      );
    }
    if (concierge?.monitor) {
      const { armed, armedUntil } = concierge.monitor;
      lifecycleNotice.append(
        textElement(
          "p",
          armed && armedUntil
            ? `失敗の知らせは Monitor で届けます（${formatTimestamp(armedUntil)} まで待ち受け）。`
            : "Concierge の Monitor が止まっています。失敗の知らせは端末への貼り付けで届けます。",
        ),
      );
    }
    const failureBlocks = concierge?.taskFailureSignalBlockReasons;
    if (failureBlocks?.length) {
      const blocked = textElement(
        "p",
        `Concierge に失敗の知らせを届けられていません（${signalReasonText(failureBlocks)}）。`,
      );
      lifecycleNotice.append(blocked);
      if (concierge?.taskFailureSignalStuckSince) {
        blocked.setAttribute("role", "alert");
        lifecycleNotice.append(
          textElement(
            "p",
            `${formatTimestamp(concierge.taskFailureSignalStuckSince)} から 5 分以上届けられていません。端末の下書きを送るか消すか、失敗した Task を Concierge に直接伝えてください。`,
          ),
        );
      }
    }
    if (concierge?.waitingFor === "tasks")
      lifecycleNotice.append(
        textElement(
          "p",
          "Concierge VM の入れ替え前に実行中のタスクの終了を待っています。",
        ),
      );
    if (concierge?.state === "stopped") {
      const exited = concierge.errorCode === "concierge-exited";
      lifecycleNotice.append(
        textElement(
          "p",
          concierge.errorCode === "concierge-idle"
            ? concierge.nextStart === "resume"
              ? "入力すると前回の会話の続きから Concierge を起動します。"
              : concierge.nextStart === "fresh"
                ? "入力すると新しい会話で Concierge を起動します。"
                : "入力すると Concierge を起動します。"
            : exited
              ? "Concierge を終了しました。再開できます。"
              : `Concierge が停止しました（${concierge.errorCode ?? "concierge-exited"}）。`,
        ),
      );
      if (concierge.errorCode === "concierge-cleanup-required") {
        lifecycleNotice.append(
          textElement(
            "p",
            "Workplace を停止してください。ホスト監査の Concierge のサンドボックス ID を手掛かりに、起動時と同じ MSB_HOME で残存 VM を確認・削除し、状態ボリュームは保持してください。",
          ),
          textElement(
            "p",
            "暗号化ボリュームをマウントしていた場合は、agent-bootstrap volume status <name> と agent-bootstrap doctor で隔離されたリースによる stale 状態を確認してください。VM が残っておらず、他の実行やボリュームシェルも終了したことを確認してから、agent-bootstrap volume detach <name> --force で復旧し、Workplace を起動してください。Concierge の状態ボリューム専用の修復コマンドはありません。",
          ),
        );
      } else {
        if (concierge.retryFresh)
          lifecycleNotice.append(
            textElement(
              "p",
              "次に再開するときは新しい会話を開始し、引き継ぎメモリを読み込みます。",
            ),
          );
        const button = action("Concierge を再開", "concierge-restart", () => {
          button.disabled = true;
          void channel.request("concierge.restart", {}).then(
            () => void refresh(true),
            (error: Error) => {
              result.textContent =
                error.message === "concierge-retry-later"
                  ? exited
                    ? "再開できる時刻までお待ちください。"
                    : "再開できる時刻までお待ちください。"
                  : error.message === "concierge-drain-pending"
                    ? "実行中のタスクが終了するまでお待ちください。"
                    : exited
                      ? "Concierge を再開できませんでした。"
                      : "Concierge を再開できませんでした。";
              button.disabled = false;
              void refresh(true);
            },
          );
        });
        button.disabled = waiting;
        const result = textElement(
          "p",
          waiting && retryAt
            ? `${formatTimestamp(retryAt)} からやり直せます。`
            : "",
        );
        result.setAttribute("role", "status");
        actions.append(button);
        restartStatus = result;
      }
    }
    if (
      concierge?.nextStart &&
      concierge.errorCode !== "concierge-cleanup-required"
    )
      actions.append(
        confirmedAction(
          "新しい会話",
          "concierge-new-session",
          async () => ({
            lines: [
              "今の会話を終えて新しい会話を始めます。応答中なら止めます。送信待ちの下書きは破棄します。会話の内容は記録しません。",
            ],
            submitLabel: "新しい会話を始める",
            apply: () => channel.request("concierge.newSession", {}),
          }),
          (message, _unseen, reload, cancelled) => {
            if (!message && !cancelled && reload !== false) void refresh(true);
          },
        ),
      );
    if (actions.childElementCount) lifecycleNotice.append(actions);
    if (restartStatus) lifecycleNotice.append(restartStatus);
    if (concierge?.staleCode)
      lifecycleNotice.append(
        textElement(
          "p",
          "agent-bootstrap の main が更新されています。反映には Workplace の再起動が必要です",
        ),
      );
    lifecycleNotice.hidden = !lifecycleNotice.childElementCount;
  }
  let view: View = { tab: "goals" };
  // The screen of the current history entry, so an unchanged screen is not
  // pushed twice, and the screen restored from history until it has loaded.
  let historyKey = viewKey(view);
  let historyPath: string = viewPath(view);
  let restoredView: View | undefined;
  let settings: SettingsSection | undefined;
  let settingsTrigger: HTMLElement | undefined;
  let previousView = "";
  let pendingTaskDraft: string | undefined;
  let pendingGoalNoteDecision: string | undefined;
  const goalDecisionDrafts = new Map<string, GoalDecisionDraft>();
  let failureWake: ReturnType<typeof setTimeout> | undefined;
  let failureWakeAt = Infinity;
  function clearFailureWake() {
    clearTimeout(failureWake);
    failureWake = undefined;
    failureWakeAt = Infinity;
  }
  function refreshFailure() {
    previousView = "";
    void refresh(false);
  }
  function failureView(
    surface: FailureView["surface"],
    openTask: FailureView["openTask"],
  ): FailureView {
    return {
      surface,
      openTask(id, showDraft) {
        openTask(id);
        if (showDraft) pendingTaskDraft = id;
      },
      refresh: refreshFailure,
      wakeAt(at) {
        if (at >= failureWakeAt) return;
        clearFailureWake();
        failureWakeAt = at;
        failureWake = setTimeout(
          () => {
            clearFailureWake();
            // The panel may outlive its document (tests, a closed page).
            if (typeof document !== "undefined") refreshFailure();
          },
          Math.max(0, at - Date.now()),
        );
      },
    };
  }
  let previousPolicy = "";
  const memory = channel && memoryPanel(channel);
  const delegationSettings = group("div", "stack", empty("読み込み中…"));
  const projectInstructions =
    channel && projectInstructionsEditor(channel, formatTimestamp);
  const outputLanguage = channel && outputLanguageSetting(channel);
  const conciergeActions =
    channel && conciergeActionsPanel(channel, formatTimestamp);
  let previousWorkplace = "";
  let previousHistory = "";
  const improvementSignatures = new Map<string, string>();
  const reviewCorrectionsSeen = element(
    "review-corrections-seen",
  ) as HTMLButtonElement;
  const reviewCorrectionsError = element("review-corrections-error");
  let displayedCorrectionThrough: string | undefined;
  let acknowledgingCorrections = false;
  reviewCorrectionsSeen.addEventListener("click", async () => {
    const through = displayedCorrectionThrough;
    if (!channel || !through || acknowledgingCorrections) return;
    acknowledgingCorrections = true;
    reviewCorrectionsSeen.disabled = true;
    reviewCorrectionsError.hidden = true;
    try {
      await channel.request("decision.markReviewCorrectionsSeen", { through });
      await refresh();
    } catch {
      reviewCorrectionsError.textContent = "確認を保存できませんでした。";
      reviewCorrectionsError.hidden = false;
    } finally {
      acknowledgingCorrections = false;
      reviewCorrectionsSeen.disabled = !displayedCorrectionThrough;
    }
  });
  let pendingFocus: string | undefined;
  let focusGoalSwitcher = false;
  let focusTaskRecord = false;
  let updateHostCheck: (() => void) | undefined;
  let loading = false;
  let refreshNeeded = false;
  let badgesNeeded = false;
  let disconnected = true;
  let items: PanelInboxItem[] = [];
  let goals: GoalSummary[] = [];
  let goalRecent: RecentGoalEvents = { entries: [] };
  let problems: Problem[][] = [];
  const plannerAsks = new Map<
    string,
    { goalId: string | null; ask: NonNullable<GoalDetail["plannerAsk"]> }
  >();
  const decisionTasks = new Map<
    string,
    { read: Promise<TaskDetail>; task?: TaskDetail }
  >();

  function decisionTask(item: PanelInboxItem, taskId: string) {
    const current = decisionTasks.get(item.id);
    if (current) return current.read;
    const entry: { read: Promise<TaskDetail>; task?: TaskDetail } = {
      read: channel!.request("task.get", { id: taskId }),
    };
    decisionTasks.set(item.id, entry);
    // A stale or failed read can be retried on the next refresh.
    function discard() {
      if (decisionTasks.get(item.id) === entry) decisionTasks.delete(item.id);
    }
    void entry.read.then((task) => {
      if (item.id === `${item.kind}:${task.id}:${task.workflow?.revision}`)
        entry.task = task;
      else discard();
    }, discard);
    return entry.read;
  }

  function presentDecision(item: PanelInboxItem) {
    const entry = plannerAsks.get(item.id);
    return decisionPresentation(item, {
      ask:
        entry && entry.goalId === item.subject.goalId ? entry.ask : undefined,
      task: decisionTasks.get(item.id)?.task,
      goalTitle: goalTitle(item.subject.goalId),
    });
  }

  let lastGoal: GoalDetail | undefined;
  let lastTask: Methods["task.get"]["result"] | undefined;
  const exportMessages = new Map<string, string>();
  const publishMessages = new Map<string, string>();
  let prMessage = "";
  // Failures of confirmed Workplace actions whose panel was gone when the
  // request finished, kept until the Workplace section shows them again.
  const workplaceOutcomes = new Map<string, string>();
  let environment: Methods["environment.status"]["result"] | undefined;
  let goalSearch = "";
  let goalFilter: GoalFilter = "all";
  const goalDisclosures = new Set<string>();
  const openedReviewFindings = new Set<string>();
  const renderReviewFindings: ModelNoteRenderer = (findings, key, kind) =>
    modelNoteBlock(findings, key, openedReviewFindings, kind);
  const goalDecisionDisclosures = new Map<string, GoalDecisionDisclosure>();
  const draftedPlans = new Set<string>();
  // Empty-decomposition drafts keep the button but keep showing their status.
  const draftedEmptyPlans = new Set<string>();
  const tracks = new Map<
    string,
    { ref: string; title: string; goal?: GoalSummary }
  >();
  const problemReceipts = new Map<
    string,
    { problem: Problem; receipt: "retried" | "cancelled" }
  >();
  const taskChangeReceipts = new Map<string, TaskChangeReceipt>();
  let decisionOrder: string[] = [];
  let activity: Activity = {
    running: [],
    queued: [],
    queuedCount: 0,
    yourTurn: 0,
  };

  function planButton(
    ref: string,
    title: string,
    emptyDecomposition = false,
    soleAction = false,
  ) {
    const status = textElement("span", "", "muted");
    status.setAttribute("role", "status");
    const message = "下書きを入れました（Enter で送ります）";
    const alreadyDrafted = !emptyDecomposition && draftedPlans.has(ref);
    if (alreadyDrafted || (emptyDecomposition && draftedEmptyPlans.has(ref)))
      status.textContent = message;
    const button =
      channel &&
      draftButton(
        channel,
        emptyDecomposition
          ? emptyDecompositionAction
          : "Concierge に計画を頼む",
        `plan:${ref}`,
        planningDraft(ref, title),
        status,
        (queued) => {
          focusConcierge();
          if (queued) return;
          (emptyDecomposition ? draftedEmptyPlans : draftedPlans).add(ref);
          void refresh(false);
        },
        message,
        emptyDecomposition,
      );
    if (button && soleAction) button.className = "btn primary";
    return group(
      "span",
      "plan-action",
      ...(button && !alreadyDrafted ? [button] : []),
      status,
    );
  }

  function decompositionControls(goal: GoalSummary, soleAction = false) {
    if (goal.status !== "active" || goal.publish.taskPullRequests) return [];
    const { decomposition } = goal;
    if (decomposition?.retryable) {
      const status = textElement(
        "span",
        decomposition.blockedReason
          ? "計画を待ち行列に追加できませんでした。"
          : decomposition.instructionFailure
            ? [
                failureReason(decomposition.instructionFailure.code),
                decomposition.instructionFailure.next,
              ]
                .filter(Boolean)
                .join("。")
            : decomposition.failureCode
              ? failureReason(decomposition.failureCode)
              : decomposition.status === "timed-out"
                ? "AI の計画が時間切れになりました。"
                : "AI が計画を完了できませんでした。",
        "muted",
      );
      status.setAttribute("role", "status");
      const retry = action(
        "Task 分割をやり直す",
        `retry-decomposition:${goal.id}`,
        () => {
          if (!channel || retry.disabled) return;
          retry.disabled = true;
          void channel
            .request("goal.retryDecomposition", { id: goal.id })
            .then(() => refresh(false))
            .catch(() => {
              status.textContent = "やり直しを受け付けられませんでした。";
              retry.disabled = false;
            });
        },
        soleAction ? "btn primary" : undefined,
      );
      retry.disabled = !channel;
      return [group("div", "rowline", status, retry)];
    }
    return [];
  }

  function goalHostCheckButton(
    goal: GoalSummary,
    proposal: Pick<AnswerableProposal, "id" | "digest">,
  ) {
    return action(
      "ホスト検査の詳細を開く",
      `next-host-check:${goal.id}`,
      () => void showHostCheck(proposal, view, { goalId: goal.id }),
      "btn primary",
    );
  }

  function goalDetailBar(
    goal: GoalDetail,
    status: GoalListStatus,
    now: GoalNow | undefined,
  ) {
    const options = goals.some(({ id }) => id === goal.id)
      ? goals.map((entry) => (entry.id === goal.id ? goal : entry))
      : [goal, ...goals];
    const switcher = textElement("select", "", "row-text");
    switcher.id = "goal-switcher";
    switcher.dataset.focusKey = "goal-switcher";
    for (const entry of options) {
      const state = entry.id === goal.id ? status : goalCondition(entry, now);
      const option = textElement(
        "option",
        `${entry.ref} ${entry.title}（${state.label}）`,
      );
      option.value = entry.id;
      switcher.append(option);
    }
    switcher.value = goal.id;
    switcher.addEventListener("change", () => {
      if (
        switcher.value !== goal.id &&
        options.some(({ id }) => id === switcher.value)
      )
        navigate({ tab: "goals", goalId: switcher.value }, undefined, true);
    });
    const label = textElement("label", "Goal", "label");
    label.setAttribute("for", switcher.id);
    const back = textElement("a", "← Goal 一覧", "link");
    back.href = "#goals";
    back.dataset.focusKey = "back-list";
    back.addEventListener("click", (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)
        return;
      event.preventDefault();
      navigate({ tab: "goals" });
    });
    const bar = group("nav", "goal-detail-bar", back, label, switcher);
    bar.setAttribute("aria-label", "Goal の移動");
    return bar;
  }

  function detailAttention(
    goal: GoalDetail,
    {
      block,
      taskProblems,
      failedTasks,
      publishFailure,
    }: ReturnType<typeof goalIssues>,
    openTask: (id: string) => void,
    currentTasks: readonly NowTask[],
  ) {
    if (!channel) return [];
    const operator = channel;
    const cards: HTMLElement[] = [];
    const recovering = new Set(
      currentTasks
        .filter((task) => task.state === "running" && nowTaskNote(task))
        .map(({ id }) => id),
    );
    const open = (id: string, label: string, key = "attention-task") =>
      action(label, `${key}:${id}`, () => openTask(id), "link");
    const failureTaskLink = (id: string, code: string | null) =>
      open(
        id,
        failureGuide(code).fix === "change-task" ? "Task を開く" : "失敗の出力",
      );
    const actionsForFailure = (
      problem: Problem | RetryFailureContext,
      review?: { findings: ReviewFindings; output: HTMLElement },
    ) =>
      problemActions(
        operator,
        goal.publish.taskPullRequests
          ? { ...problem, workflowVersion: "v2" }
          : problem,
        goal.title,
        goalLink,
        focusConcierge,
        refreshFailure,
        review,
        { accepted: refreshFailure },
        failureView("goal", openTask),
      );
    const why = (code: string | null, next?: string | HTMLElement) => {
      const guide = failureGuide(code);
      const reason = goal.publish.taskPullRequests ? guide.summary : guide.why;
      return group(
        "div",
        "stack",
        textElement("p", reason, "body-text"),
        ...(next && next !== reason
          ? [typeof next === "string" ? textElement("p", next, "meta") : next]
          : []),
      );
    };
    const reviewCard = (
      subject: Parameters<typeof goalAttentionCard>[1],
      problem: RetryFailureContext & { taskId: string },
      findings: ReviewFindings,
    ) =>
      goalAttentionCard(
        failureReason("review-concern"),
        subject,
        why(
          problem.code,
          renderReviewFindings(
            findings,
            `goal:${problem.taskId}:${subject.task?.attempt.current ?? problem.expectedRetries ?? 0}`,
          ),
        ),
        actionsForFailure(problem, {
          findings,
          output: open(problem.taskId, "出力"),
        }),
      );
    const workerStopDetail = (
      note: ReviewFindings | undefined,
      id: string,
      retries?: number,
    ) =>
      group(
        "div",
        "stack",
        textElement("p", guidanceWording(workerNoChangesReason), "body-text"),
        ...(note !== undefined
          ? [
              renderReviewFindings(
                note,
                `goal-worker:${id}:${retries}`,
                "workerNote",
              ),
            ]
          : []),
      );
    const watchFailure = (card: HTMLElement, taskId: string | null) => {
      if (!taskId) return;
      const failureItem = items.find(
        (item) =>
          item.state === "open" &&
          item.kind === "task-failed" &&
          item.subject.taskId === taskId,
      );
      if (failureItem) watch(card, [failureItem.id]);
    };
    if (block) {
      const subject = goal.tasks.find(({ id }) => id === block.taskId);
      const card = goalAttentionCard(
        hostCheckBlockLabels[block.status],
        {
          ref: block.taskRef,
          title: subject?.title ?? goal.title,
          ...(subject && { task: subject }),
        },
        "ホスト検査のブロックを解除するまで、作業は停止しています。",
        open(block.taskId, "ホスト検査の詳細を開く", "attention-block"),
      );
      watchFailure(card, block.taskId);
      cards.push(card);
    }
    for (const rows of taskProblems) {
      const problem = rows[0]!;
      if (problem.taskId && recovering.has(problem.taskId)) continue;
      const task = goal.tasks.find(({ id }) => id === problem.taskId);
      const retryable =
        rows.find(canRetryProblem) ?? rows.find((row) => "canRetry" in row);
      const context = retryable ?? problem;
      const subject = {
        ref: problem.taskRef ?? goal.ref,
        title: task?.title ?? (problem.title || goal.title),
        ...(task && { task }),
      };
      const next = goal.nextAction;
      const currentFindings =
        next?.kind === "failed" &&
        next.code === "review-concern" &&
        next.task?.id === context.taskId &&
        (next.task.retry ?? next.task.retryBeyondLimit?.retries) ===
          context.expectedRetries
          ? next.task.reviewFindings
          : undefined;
      const card =
        context.kind === "task-failed" &&
        context.code === "review-concern" &&
        context.taskId
          ? reviewCard(
              subject,
              { ...context, kind: context.kind, taskId: context.taskId },
              context.reviewFindings === undefined
                ? (currentFindings ?? null)
                : context.reviewFindings,
            )
          : goalAttentionCard(
              problemReason(rows),
              subject,
              "code" in context
                ? why(
                    context.code,
                    context.kind === "task-failed" &&
                      context.taskId &&
                      context.workerNote !== undefined
                      ? workerStopDetail(
                          context.workerNote,
                          context.taskId,
                          context.expectedRetries,
                        )
                      : context.detail,
                  )
                : context.detail,
              ...(problem.taskId
                ? [
                    failureTaskLink(
                      problem.taskId,
                      "code" in context ? context.code : null,
                    ),
                  ]
                : []),
              actionsForFailure(context),
            );
      watchFailure(card, problem.taskId);
      cards.push(card);
    }
    for (const task of failedTasks) {
      if (recovering.has(task.id)) continue;
      const next = goal.nextAction;
      const failed =
        next?.kind === "failed" && next.task?.id === task.id ? next : undefined;
      const retry = failed?.task?.retry;
      const problem: RetryFailureContext & { taskId: string } = {
        kind: "task-failed",
        code: failed?.code ?? null,
        ref: task.ref,
        taskId: task.id,
        goalRef: goal.ref,
        goalId: goal.id,
        title: task.title,
        canRetry: typeof retry === "number",
        expectedRetries:
          retry ?? failed?.task?.retryBeyondLimit?.retries ?? task.retries,
        retryBeyondLimit: failed?.task?.retryBeyondLimit,
        canWithdraw: failed?.task?.canWithdraw,
        canSupersede: failed?.task?.canSupersede,
        failed: task.status === "failed",
        supersedeDraft: failed?.task?.supersedeDraft,
        failedAt: failed?.task?.failedAt,
        next: failed?.next,
      };
      const card =
        failed?.code === "review-concern"
          ? reviewCard(
              { ref: task.ref, title: task.title, task },
              problem,
              failed.task?.reviewFindings ?? null,
            )
          : goalAttentionCard(
              failed ? failureReason(failed.code) : "Task に失敗",
              { ref: task.ref, title: task.title, task },
              why(
                problem.code,
                failed?.code === "no-changes"
                  ? workerStopDetail(
                      failed.task?.workerNote,
                      task.id,
                      task.retries,
                    )
                  : failed?.next,
              ),
              failureTaskLink(task.id, problem.code),
              actionsForFailure(problem),
            );
      watchFailure(card, task.id);
      cards.push(card);
    }
    const next = goal.nextAction;
    if (publishFailure || next?.kind === "pr-closed") {
      const [label, message] = publishFailure
        ? publishFailures[publishFailure]
        : ["PR が閉じられました", "GitHub で PR の状態を確認してください。"];
      const refreshAction = (feedback = "") => {
        publishMessages.set(goal.id, feedback);
        previousView = "";
        void refresh();
      };
      const link = goalPrLink(goal.publish);
      const canAct =
        next?.kind === "publish-failed" || next?.kind === "pr-closed";
      cards.push(
        goalAttentionCard(
          label,
          goal,
          message,
          ...(canAct && next.republish
            ? [goalPublishAction(operator, goal, refreshAction, "attention:")]
            : []),
          ...(canAct && next.discard
            ? [
                goalClosedDiscardAction(
                  operator,
                  goal,
                  refreshAction,
                  "attention:",
                ),
              ]
            : []),
          ...(link ? [link] : []),
          ...(publishMessages.get(goal.id)
            ? [textElement("p", publishMessages.get(goal.id)!, "meta")]
            : []),
        ),
      );
    }
    return cards;
  }

  function goalCondition(
    goal: GoalSummary,
    now?: GoalNow,
    tasks: readonly TaskSummary[] = [],
  ): GoalListStatus {
    const current = now?.goals?.entries.find(({ id }) => id === goal.id);
    const currentTasks = current?.tasks ?? [];
    const related = ({
      goalId,
      goalRef,
    }: {
      goalId?: string | null;
      goalRef?: string | null;
    }) => goalId === goal.id || goalRef === goal.ref;
    const goalProblems = problems.flat().filter(related);
    const repairing = new Map<string, GoalRepair>();
    const stopped = new Set<string>();
    const failed = new Set<string>();
    const abandoned = new Set<string>();
    const terminal = new Set([
      ...currentTasks
        .filter(({ state }) => state === "done" || state === "cancelled")
        .map(({ ref }) => ref),
      ...tasks
        .filter(
          ({ status }) => status === "succeeded" || status === "cancelled",
        )
        .map(({ ref }) => ref),
    ]);
    if (goal.status === "active") {
      const activeRefs = new Set(
        activity.running.filter(related).map(({ taskRef }) => taskRef),
      );
      for (const repair of now?.repairs ?? []) {
        const { taskRef } = repair;
        if (!taskRef.startsWith(`${goal.ref}-`) || terminal.has(taskRef))
          continue;
        if (repair.status === "repairing") repairing.set(taskRef, "修理中");
        if (repair.status === "investigating") repairing.set(taskRef, "調査中");
        if (repair.status === "failed") {
          const detail = tasks.find(({ ref }) => ref === taskRef);
          const task = currentTasks.find(({ ref }) => ref === taskRef);
          // A repair record can outlive a hold after an operator resumes the Task.
          if (
            detail
              ? detail.workflowHoldReason === "repair-failed"
              : !activeRefs.has(taskRef) &&
                (task?.state === "running" || task?.state === "stalled")
          ) {
            stopped.add(taskRef);
            abandoned.add(taskRef);
          }
        }
      }
      for (const task of tasks) {
        if (task.workflowHoldReason === "investigator-replan")
          repairing.set(task.ref, "修理中");
        else if (
          task.workflowHoldReason !== "repair-failed" &&
          task.workflowHoldOwner === "ai" &&
          !repairing.has(task.ref)
        )
          repairing.set(task.ref, "調査中");
        if (task.status === "failed") failed.add(task.ref);
        if (task.workflowHoldReason === "repair-failed")
          abandoned.add(task.ref);
        if (task.workflowHoldReason && taskStopHold(task.workflowHoldReason))
          stopped.add(task.ref);
      }
      for (const problem of goalProblems) {
        const { taskRef, taskId } = problem;
        if (!taskRef || terminal.has(taskRef)) continue;
        if (problem.kind === "task-failed") failed.add(taskRef);
        if (problem.kind !== "task-v2-held") continue;
        if (problem.code === "investigator-replan")
          repairing.set(taskRef, "修理中");
        else if (
          problem.code !== "repair-failed" &&
          !repairing.has(taskRef) &&
          !abandoned.has(taskRef) &&
          !now?.yourTurn?.truncated &&
          current?.runningTasks.some(({ id }) => id === taskId)
        )
          repairing.set(taskRef, "調査中");
        else if (!problem.holdInboxId && taskStopHold(problem.code))
          stopped.add(taskRef);
        if (problem.code === "repair-failed") abandoned.add(taskRef);
      }
      if (goal.turn.reason.kind === "failed")
        failed.add(goal.turn.reason.taskRef);
      for (const { ref, state } of currentTasks) {
        if (state === "stalled") stopped.add(ref);
        if (state === "failed") failed.add(ref);
      }
    }
    const human =
      pendingDecisions(items).some((item) => {
        const { kind, subject } = item;
        const { taskRef } = subject;
        return (
          !aiPending(item) &&
          related(subject) &&
          (kind !== "task-v2-held" ||
            (taskRef !== undefined &&
              !terminal.has(taskRef) &&
              !stopped.has(taskRef) &&
              !repairing.has(taskRef)))
        );
      }) || currentTasks.some(({ state }) => state === "human");
    const stoppedTasks = new Set(
      [...failed, ...stopped].filter((ref) => !repairing.has(ref)),
    );
    const unobservedFailures =
      goal.status === "active" && goal.progress.failed > failed.size;
    const running =
      repairing.size > 0 ||
      currentTasks.some(
        ({ ref, state }) => state === "running" && !stoppedTasks.has(ref),
      );
    const status = goalStatus(goal, {
      human,
      stopped: stoppedTasks.size > 0 || unobservedFailures,
      running,
    });
    if (status.label === "実行中") {
      const repair = [...repairing.values()].includes("修理中")
        ? "修理中"
        : repairing.values().next().value;
      if (repair) return { ...status, note: repair };
      const retry = tasks.reduce(
        (latest, task) =>
          currentTasks.some(
            ({ ref, state }) => ref === task.ref && state === "running",
          )
            ? Math.max(latest, task.retries)
            : latest,
        0,
      );
      if (retry) return { ...status, note: `再試行 ${retry}回目` };
    }
    if (
      status.label === "停止中" &&
      [...abandoned].some((ref) => stoppedTasks.has(ref))
    )
      return { ...status, note: "修理を諦めた" };
    if (
      status.label === "停止中" &&
      currentTasks.some(
        ({ ref, state }) => state === "stalled" && stoppedTasks.has(ref),
      )
    )
      return { ...status, note: "動きなし" };
    return status;
  }

  type GoalListEntry = {
    goal: GoalSummary;
    prs: number[];
    status: GoalListStatus;
  };
  let goalListView: ReturnType<typeof createGoalListView> | undefined;

  function createGoalListView() {
    const search = textElement("input", "");
    search.type = "search";
    search.placeholder = "G 番号・題名・PR";
    search.value = goalSearch;
    search.dataset.focusKey = "goal-search";
    search.setAttribute("aria-label", "Goal を検索");
    const filters = group("div", "goal-filters");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "Goal の状態");
    const rows = group("div", "goal-list-rows");
    const result = textElement("p", "", "card empty");
    result.setAttribute("role", "status");
    let entries: GoalListEntry[] = [];
    const buttons = Object.keys(goalFilters).map((key) => {
      const filter = key as GoalFilter;
      const button = action(
        goalFilters[filter],
        `goal-filter:${filter}`,
        () => {
          goalFilter = filter;
          update();
        },
      );
      return { filter, button };
    });
    filters.append(...buttons.map(({ button }) => button));

    function update() {
      const matches = entries.filter(({ goal, prs }) =>
        goalMatches(goal, prs, goalSearch),
      );
      for (const { filter, button } of buttons) {
        const count =
          filter === "all"
            ? matches.length
            : matches.filter(({ status }) => status.filter === filter).length;
        button.textContent = `${goalFilters[filter]} ${count}`;
        button.setAttribute("aria-pressed", String(goalFilter === filter));
      }
      const visible = matches.filter(
        ({ status }) => goalFilter === "all" || status.filter === goalFilter,
      );
      rows.replaceChildren(
        ...visible.map(({ goal, prs, status }) => {
          const { reason } = goal.turn;
          const recent = goalRecent.entries.find(
            ({ goalRef }) => goalRef === goal.ref,
          );
          const merge = goalRecent.entries.find(
            ({ goalRef, text }) =>
              goalRef === goal.ref && text.endsWith("がマージされた"),
          );
          const mergedAt = merge?.at ?? goal.publish.lastCheckedAt;
          const mergeDate =
            status.note === "マージ" &&
            mergedAt &&
            Number.isFinite(Date.parse(mergedAt))
              ? goalHistoryDate.format(new Date(mergedAt))
              : "";
          const progress =
            reason.kind === "waiting-for-goals" ||
            reason.kind === "dependency-cancelled"
              ? `← ${reason.goalRefs.join("、")}`
              : status.note === "マージ"
                ? [mergeDate, ...(prs.length ? [goalPrRange(prs)] : [])]
                    .filter(Boolean)
                    .join(" · ")
                : `Task ${goal.progress.done}/${goal.progress.total}`;
          const at = recent?.at ?? goal.createdAt;
          const time = textElement(
            "time",
            formatTimestamp(at),
            "meta goal-list-time",
          );
          time.dateTime = at;
          time.title = recent ? "最近の出来事" : "登録";
          const progressLabel = group(
            "span",
            "meta goal-list-progress",
            ...(status.note
              ? [textElement("span", status.note, "goal-list-note")]
              : []),
            textElement("span", progress),
          );
          if (mergeDate && !merge) progressLabel.title = "マージの確認日";
          const row = action(
            "",
            goal.id,
            () => navigate({ tab: "goals", goalId: goal.id }),
            "goal-list-row",
          );
          row.dataset.goalRef = goal.ref;
          row.append(
            goalStatusMark(status),
            textElement(
              "span",
              status.label,
              `goal-list-status ${status.mark}`,
            ),
            ...refNodes(goal.ref),
            modelTitle("span", goal.title, "goal-list-subject"),
            progressLabel,
            time,
          );
          return row;
        }),
      );
      rows.hidden = !visible.length;
      result.hidden = Boolean(visible.length);
      result.textContent = goals.length
        ? "該当する Goal はありません。"
        : "Goal はありません。";
    }
    search.addEventListener("input", () => {
      goalSearch = search.value;
      update();
    });
    return {
      root: group("div", "goal-list", search, filters, rows, result),
      render(next: GoalListEntry[]) {
        entries = next;
        restoreFocus(rows, update, search);
      },
    };
  }

  function trackingData() {
    return [...tracks].map(([id, track]) => [
      id,
      track,
      draftedPlans.has(track.ref),
      activity.running.find(
        (run) => run.goalRef === track.ref && run.actor === "Planner",
      ),
      activity.queued.some(
        (run) => run.goalRef === track.ref && run.actor === "Planner",
      ),
    ]);
  }

  function trackingCard(id: string) {
    const track = tracks.get(id);
    if (!track) return;
    const { ref, title, goal } = track;
    const planner = activity.running.find(
      (run) => run.goalRef === ref && run.actor === "Planner",
    );
    const queued = activity.queued.some(
      (run) => run.goalRef === ref && run.actor === "Planner",
    );
    const decomposition = goal?.decomposition;
    const started = Boolean(
      planner ||
      queued ||
      goal?.progress.total ||
      goal?.turn.reason.kind === "planning" ||
      goal?.turn.reason.kind === "decomposing",
    );
    const plannerStatus = planner
      ? runningLine(planner, () => selectRun(planner))
      : textElement(
          "span",
          queued || (decomposition && !decomposition.executionId)
            ? "待ち · 順番"
            : goal?.progress.total
              ? "Task を分けました"
              : "",
          "muted",
        );
    const step = (label: string, note?: Node, complete = false) =>
      group(
        "li",
        complete ? "complete" : "",
        textElement("span", complete ? "✓" : "○", "track-mark"),
        textElement("span", label),
        ...(note ? [note] : []),
      );
    const card = group(
      "li",
      "card tracking-card",
      group("div", "card-top", chip("受け付けました", "ai"), ...refNodes(ref)),
      modelTitle("h3", title),
      group(
        "ol",
        "tracking-steps",
        step(
          "Goal を承認",
          textElement("span", `${ref} を作りました`, "muted"),
          true,
        ),
        ...(!decomposition && goal && !goal.publish.taskPullRequests
          ? [
              step(
                "Concierge に知らせる",
                started ? undefined : planButton(ref, title),
                started || draftedPlans.has(ref),
              ),
            ]
          : []),
        step(
          "AI が Task を分ける",
          decomposition?.failureCode === "planner-input-too-large"
            ? textElement(
                "span",
                failureGuide("planner-input-too-large").outcome,
                "muted",
              )
            : decomposition?.retryable
              ? textElement(
                  "span",
                  "Task 分割を完了できませんでした。Goal の概要からやり直せます。",
                  "muted",
                )
              : plannerStatus,
          Boolean(goal?.progress.total),
        ),
        step(
          "Task の承認",
          textElement("span", "あなたの番になったら、ここに出ます", "muted"),
        ),
      ),
      group(
        "div",
        "actions",
        ...goalLink(goal?.id, ref),
        textElement("span", "", "spacer"),
        action(
          "閉じる",
          `track-close:${id}`,
          () => {
            tracks.delete(id);
            inbox?.render(
              workplaceDecisions(items),
              goalLink,
              goalTitle,
              trackSlots(),
              trackingData(),
            );
          },
          "link",
        ),
      ),
    );
    card.setAttribute("aria-live", "polite");
    return card;
  }

  function trackSlots() {
    return {
      anchors: tracks.size ? decisionOrder : [],
      render: trackingCard,
    };
  }

  function selectRun({ goalId, taskId }: ActivityRow) {
    if (goalId || taskId)
      navigate({
        tab: "goals",
        ...(goalId && { goalId }),
        ...(taskId && { taskId }),
      });
  }

  const nowVisit = createNowVisit();
  function updateNowVisibility() {
    nowVisit.setVisible(view.tab === "now" && !settings && !document.hidden);
  }

  function renderNow(
    now: Methods["workplace.now"]["result"],
    human: PanelInboxItem[],
    improvements: number,
  ) {
    const taskStates = new Map(
      now.goals.entries.flatMap(({ tasks }) =>
        tasks.map(({ id, state }) => [id, state] as const),
      ),
    );
    const yours = human
      .filter(({ kind, subject: { taskId } }) => {
        if (kind !== "task-v2-held" || !taskId) return true;
        const state = taskStates.get(taskId);
        return state === undefined || state === "human";
      })
      .sort((a, b) => decisionWaitingSince(a) - decisionWaitingSince(b));
    const aiActive = activity.running.length > 0;
    renderWork(
      [now, yours, yours.map(presentDecision), aiActive, improvements],
      () => {
        const contents = nowContents(
          now,
          yours.map((item) =>
            decisionRow(
              item,
              presentDecision(item),
              () => navigate({ tab: "decisions" }, item.id),
              "now-decision",
            ),
          ),
          aiActive,
          improvements,
          (goalId) => navigate({ tab: "goals", goalId }),
          ({ id, ref }) =>
            navigate({
              tab: "goals",
              ...(/^G\d+-\d+$/.test(ref) ? { taskId: id } : { goalId: id }),
            }),
          () => navigate({ tab: "improvements" }),
        );
        return contents.length ? contents : [empty("いまは動きがありません。")];
      },
    );
    nowVisit.displayed();
  }

  const compactToggle = element("decision-compact-toggle");
  const compactList = element("decision-compact");
  let compact = false;
  function setCompact(next: boolean) {
    compact = next;
    compactToggle.setAttribute("aria-pressed", String(compact));
    element("inbox-items").hidden = compact;
    compactList.hidden = !compact;
    inbox?.setQueueVisible(decisionQueueVisible() && !compact);
  }

  compactToggle.addEventListener("click", () => setCompact(!compact));

  const marked = new Set<string>();
  const observed = new WeakMap<
    Element,
    { ids: readonly string[]; load?: () => void }
  >();
  const visible = new IntersectionObserver(
    (entries) => {
      const ids = new Set<string>();
      for (const { target, intersectionRatio } of entries) {
        if (intersectionRatio < 0.1 || !target.isConnected) continue;
        const entry = observed.get(target);
        if (!entry) continue;
        visible.unobserve(target);
        entry.load?.();
        for (const id of entry.ids) {
          if (!marked.has(id)) ids.add(id);
        }
      }
      if (!channel || disconnected || !ids.size) return;
      for (const id of ids) marked.add(id);
      void channel.request("inbox.markSeen", { ids: [...ids] }).catch(() => {
        for (const id of ids) marked.delete(id);
        notice.textContent = "受信項目を確認済みにできませんでした。";
      });
    },
    { threshold: 0.1 },
  );
  const watch: Watch = (node, ids, load) => {
    if (!ids.length && !load) return;
    observed.set(node, { ids, ...(load && { load }) });
    visible.observe(node);
  };
  function unwatch(root: HTMLElement) {
    for (const node of root.querySelectorAll("*")) {
      if (observed.has(node)) {
        observed.delete(node);
        visible.unobserve(node);
      }
    }
  }
  const inbox =
    channel &&
    createInboxPanel(
      channel,
      (message) => {
        if (message) notice.textContent = prMessage = message;
        void refresh();
      },
      watch,
      unwatch,
      (item, ref) => {
        if (!decisionOrder.includes(item.id)) decisionOrder.push(item.id);
        tracks.set(item.id, {
          ref,
          title: ("answer" in item ? item.answer.title : item.modelText) ?? ref,
        });
      },
      (item) => void openHostCheck(item),
      (goalId, taskId, section) => {
        navigate({ tab: "goals", goalId, taskId });
        focusTaskRecord = section === "record";
      },
      {
        askFor: (item) => {
          const entry = plannerAsks.get(item.id);
          if (entry && entry.goalId === item.subject.goalId) return entry.ask;
        },
        openEditor: (goalId) => {
          navigate({ tab: "goals", goalId });
          pendingGoalNoteDecision = goalId;
        },
      },
      {
        root: element("decisions"),
        focusConcierge,
        allowHostChecks: () => channel.allowHostChecks,
        presentation: presentDecision,
        taskFor: decisionTask,
        updateCounts: updateDecisionCounts,
        waitingTasks: (item) => {
          if (item.subject.taskId || item.kind === "task-registration")
            return 1;
          const goal = goals.find(({ id }) => id === item.subject.goalId);
          return goal ? goal.progress.total - goal.progress.done : undefined;
        },
      },
    );

  function goalTitle(id?: string | null) {
    return id === lastGoal?.id
      ? lastGoal?.title
      : goals.find((goal) => goal.id === id)?.title;
  }

  function goalLink(id?: string | null, ref?: string | null, label?: string) {
    if (!id) return [];
    const title = goalTitle(id);
    ref ??= goals.find((goal) => goal.id === id)?.ref;
    if (!title && !ref) return [];
    const link = action(
      label ?? "",
      `goal:${id}`,
      () => navigate({ tab: "goals", goalId: id }),
      "link visual",
    );
    if (!label) link.append(icon("flag"), ...refNodes(ref));

    link.setAttribute(
      "aria-label",
      ["Goal", ref, title].filter(Boolean).join(" "),
    );
    link.title = title ?? `Goal ${ref}`;
    return [group("div", "meta", link)];
  }

  function decisionQueueVisible() {
    return (
      view.tab === "decisions" && !view.history && !view.hostCheck && !settings
    );
  }

  function updateVisibility() {
    updateNowVisibility();
    for (const tab of tabs) {
      const selected = tab === view.tab;
      const button = element(`tab-${tab}`);
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      element(tab).hidden = Boolean(settings) || !selected;
    }
    element("decision-queue").hidden = Boolean(view.history || view.hostCheck);
    element("improvement-overview").hidden = Boolean(view.problems);
    element("problem-list").hidden = !view.problems;
    inbox?.setQueueVisible(decisionQueueVisible() && !compact);
    element("host-check-detail").hidden = !view.hostCheck;
    element("decision-history-view").hidden = !view.history;
    element("decisions").dataset.history = String(Boolean(view.history));
    element("host-tabs").hidden = Boolean(settings);
    element("settings-back").hidden = !settings;
    element("settings").hidden = !settings;
    element("settings-toggle").setAttribute(
      "aria-pressed",
      String(Boolean(settings)),
    );
    for (const [key, id] of Object.entries(settingsSections)) {
      const nav = element(`settings-${key}`);
      if (key === settings) nav.setAttribute("aria-current", "page");
      else nav.removeAttribute("aria-current");
      element(id).hidden = key !== settings;
    }
  }

  function openSettings(
    section: SettingsSection,
    trigger = document.activeElement,
    record: "push" | "none" = "push",
  ) {
    closeStop(false);
    if (!settings && trigger instanceof HTMLElement) settingsTrigger = trigger;
    if (section !== settings) {
      leaveWorkplaceSettings();
      if (section === "workplace") notice.textContent = "";
    }
    settings = section;
    view.settings = section;
    recordView(view, record);
    updateVisibility();
    element(`settings-${section}`).focus();
    if (section === "notifications") openNotifications();
    if (section === "memory") {
      const panel = element("memory-settings");
      if (!memory) panel.replaceChildren(empty("ホストに接続されていません。"));
      else {
        if (!memory.element.isConnected) panel.replaceChildren(memory.element);
        void memory.search();
      }
    }
    if (section === "delegation" && !previousPolicy)
      delegationSettings.replaceChildren(
        empty(disconnected ? "ホストに接続されていません。" : "読み込み中…"),
      );
    if (section === "delegation" && !delegationSettings.isConnected)
      element("delegation").replaceChildren(
        delegationSettings,
        ...(projectInstructions ? [projectInstructions.element] : []),
        ...(outputLanguage ? [outputLanguage.element] : []),
        ...(conciergeActions ? [conciergeActions.element] : []),
      );
    void refresh(false);
  }

  function closeSettings() {
    if (!settings) return false;
    closeStop(false);
    leaveWorkplaceSettings();
    settings = undefined;
    delete view.settings;
    recordView(view, "push");
    updateVisibility();
    const target =
      settingsTrigger?.isConnected && !settingsTrigger.closest("[hidden]")
        ? settingsTrigger
        : element(`tab-${view.tab}`);
    target.focus({ preventScroll: true });
    settingsTrigger = undefined;
    void refresh(false);
    return true;
  }

  function leaveWorkplaceSettings() {
    if (settings !== "workplace") return;
    // Discard previews, including any that are still loading.
    element("workplace-controls").replaceChildren();
    previousWorkplace = "";
  }

  // Shows an outcome that the action's own panel can no longer show, wherever
  // the operator is now.
  function announceUnseen(message?: string, unseen?: boolean) {
    if (!message || !unseen) return false;
    notice.textContent = prMessage = message;
    return true;
  }

  let goalNotice = "";
  function goalRefresh(): ActionRefresh {
    return (message, unseen, _reload, cancelled) => {
      if (message && announceUnseen(message, unseen)) goalNotice = message;
      else if (goalNotice && !cancelled) {
        if (prMessage === goalNotice) prMessage = notice.textContent = "";
        goalNotice = "";
      }
      void refresh(false);
    };
  }

  function workplaceRefresh(key: string): ActionRefresh {
    return (message, unseen, reload = true, cancelled = false) => {
      announceUnseen(message, unseen);
      // Rebuilt either way: the rebuild shows the outcome, and drops older ones.
      if (message) workplaceOutcomes.set(key, message);
      else if (!cancelled) workplaceOutcomes.delete(key);
      if (!cancelled) previousWorkplace = "";
      if (reload) void refresh(false);
      else if (settings === "workplace") renderWorkplace();
    };
  }

  function renderWorkplace() {
    const controls = element("workplace-controls");
    const snapshot = JSON.stringify(environment ?? null);
    if (
      !channel ||
      snapshot === previousWorkplace ||
      controls.querySelector("[data-operator-confirming]")
    )
      return;
    previousWorkplace = snapshot;
    const outcomes = [...workplaceOutcomes.values()];
    workplaceOutcomes.clear();
    // Shown here now, so the global notice need not repeat them.
    if (outcomes.includes(prMessage)) prMessage = "";
    if (outcomes.includes(notice.textContent ?? "")) notice.textContent = "";
    restoreFocus(
      controls,
      () =>
        controls.replaceChildren(
          ...outcomes.map((message) => {
            const line = textElement("p", message, "meta");
            line.setAttribute("role", "status");
            return line;
          }),
          ...(environment
            ? environmentControls(
                channel,
                environment,
                workplaceRefresh("environment:build"),
              )
            : []),
        ),
      element("settings-workplace"),
    );
  }

  element("settings-toggle").addEventListener("click", () => {
    if (!closeSettings()) openSettings("delegation");
  });
  element("settings-back").addEventListener("click", closeSettings);
  for (const key of Object.keys(settingsSections) as SettingsSection[])
    element(`settings-${key}`).addEventListener("click", () =>
      openSettings(key),
    );

  const stopRoot = element("workplace-stop");
  if (channel)
    stopRoot.replaceChildren(
      workplaceStopControls(
        channel,
        (message, unseen, reload = true) => {
          announceUnseen(message, unseen);
          if (reload) void refresh(false);
        },
        focusConcierge,
        "全停止",
      ),
    );
  else {
    const stop = textElement(
      "button",
      "全停止",
      "link toolbar-button stop-button",
    );
    stop.disabled = true;
    stopRoot.replaceChildren(stop);
  }

  function closeStop(restore = true) {
    const panel = stopRoot.querySelector<HTMLElement>(
      "[data-operator-confirming]",
    );
    if (panel) {
      if (!cancelPendingAction.get(panel)?.()) return false;
    } else {
      const status = stopRoot.querySelector<HTMLElement>("p.meta");
      if (!status || status.hidden) return false;
      status.hidden = true;
    }
    if (restore)
      stopRoot.querySelector("button")?.focus({ preventScroll: true });
    return true;
  }

  function breadcrumb(current: View, task?: TaskDetail) {
    if (!current.goalId && !current.taskId) return [];
    const nav = group(
      "nav",
      "crumbs",
      action(
        "Goal 一覧",
        "back-list",
        () => {
          navigate({ tab: "goals" });
          element("tab-goals").focus();
        },
        "link",
      ),
    );
    nav.setAttribute("aria-label", "現在地");
    function separator() {
      const node = textElement("span", "›");
      node.setAttribute("aria-hidden", "true");
      nav.append(node);
    }
    const goalId = task?.goalId ?? current.goalId;
    const title = goalTitle(goalId);
    if (current.taskId && goalId) {
      separator();
      const back = action(
        "",
        "back-goal",
        () => navigate({ tab: "goals", goalId }),
        "link",
      );
      back.append(
        ...refNodes(task?.goalRef),
        textElement("bdi", title ?? "Goal 詳細"),
      );
      nav.append(back);
    }
    separator();
    const here = textElement(
      "bdi",
      task?.title ?? title ?? (current.taskId ? "Task 詳細" : "Goal 詳細"),
    );
    here.setAttribute("aria-current", "page");
    nav.append(...refNodes(task?.ref), here);
    return [nav];
  }

  function pathFor(next: View) {
    return viewPath(next, {
      goalRef:
        next.goalId === lastGoal?.id
          ? lastGoal?.ref
          : (goals.find(({ id }) => id === next.goalId)?.ref ??
            (next.goalId === lastTask?.goalId ? lastTask?.goalRef : undefined)),
      taskRef:
        next.taskId === lastTask?.id
          ? lastTask?.ref
          : lastGoal?.tasks.find(({ id }) => id === next.taskId)?.ref,
    });
  }

  function recordView(next: View, record: "push" | "replace" | "none") {
    const key = viewKey(next);
    if (record === "replace" || (record === "push" && key !== historyKey)) {
      const path = pathFor(next);
      viewHistory?.[record](viewState(next), path);
      historyPath = path;
    }
    historyKey = key;
  }

  function navigate(
    next: View,
    decisionId?: string,
    fromGoalSwitcher = false,
    record: "push" | "replace" | "none" = "push",
  ) {
    if (next.settings) {
      const { settings: _settings, ...base } = next;
      next = base;
    }
    recordView(next, record);
    restoredView = undefined;
    closeStop(false);
    leaveWorkplaceSettings();
    settings = undefined;
    settingsTrigger = undefined;
    openedReviewFindings.clear();
    if (view.problems && !next.problems) {
      problemReceipts.clear();
      taskChangeReceipts.clear();
    }
    if (next.history) inbox?.cancelConfirmation(element("decisions"));
    if (view.hostCheck && !next.hostCheck) {
      element("host-check-detail").replaceChildren();
      updateHostCheck = undefined;
    }
    const wasHistory = view.history;
    view = next;
    pendingTaskDraft = pendingGoalNoteDecision = undefined;
    focusTaskRecord = false;
    clearFailureWake();
    previousView = "";
    pendingFocus = decisionId;
    focusGoalSwitcher = fromGoalSwitcher;
    updateVisibility();
    element(view.tab).scrollTop = 0;
    if (
      view.tab !== "decisions" &&
      (view.tab !== "improvements" || view.problems)
    ) {
      const contents = workContent();
      unwatch(contents);
      contents.replaceChildren(
        ...breadcrumb(view),
        empty(disconnected ? "ホストに接続されていません。" : "読み込み中…"),
      );
      if (view.goalId || view.taskId) contents.querySelector("button")?.focus();
      else if (view.problems) element("problem-list-back").focus();
      else element(`tab-${view.tab}`).focus();
    } else if (view.tab === "decisions") {
      if (decisionId) setCompact(false);
      element("inbox").scrollTop = 0;
      if (view.history) element("decision-history-back").focus();
      else if (wasHistory && !decisionId)
        element("decision-history-open").focus();
      else if (!focusDecision()) element("tab-decisions").focus();
    } else element("tab-improvements").focus();
    void refresh();
  }

  function openHostCheck(item: PanelInboxItem, back = view) {
    if (!("answer" in item) || item.answer.kind !== "host-check") return;
    return showHostCheck(item.answer, back, {
      itemId: item.id,
      title: item.answer.title ?? item.title,
    });
  }

  async function showHostCheck(
    expected: Pick<AnswerableProposal, "id" | "digest">,
    from: View,
    source: { itemId?: string; goalId?: string; title?: string },
    record: "push" | "none" = "push",
  ) {
    if (!channel) return;
    // A check opened from another check returns where that one would.
    const back: BaseView = from.hostCheck
      ? from.hostCheck.back
      : (normalize(from) as BaseView);
    const hostCheck: HostCheckView = {
      id: expected.id,
      digest: expected.digest,
      ...(source.itemId !== undefined && { itemId: source.itemId }),
      ...(source.goalId !== undefined && { goalId: source.goalId }),
      back,
    };
    const current: View = { tab: "decisions", hostCheck };
    const panel = element("host-check-detail");
    const goBack = (record: "push" | "replace" = "push") =>
      navigate(
        back,
        back.tab === "decisions" ? source.itemId : undefined,
        false,
        record,
      );
    const backButton = action(
      back.tab === "goals"
        ? back.taskId
          ? "← Task 詳細"
          : "← Goal"
        : back.tab === "now"
          ? "← いま"
          : "← 判断",
      "host-check:back",
      () => goBack(),
      "link",
    );
    inbox?.cancelConfirmation(element("decisions"));
    updateHostCheck = undefined;
    navigate(current, undefined, false, record);
    panel.replaceChildren(backButton, empty("検査の詳細を読み込み中…"));
    backButton.focus();
    const socket = channel.socket;
    const available = () =>
      current === view &&
      !settings &&
      !disconnected &&
      channel.socket === socket &&
      ((source.itemId === undefined &&
        goals.some(
          ({ id, nextAction }) =>
            (source.goalId === undefined || id === source.goalId) &&
            nextAction?.kind === "host-check" &&
            nextAction.proposal.id === expected.id &&
            nextAction.proposal.digest === expected.digest,
        )) ||
        (!source.goalId &&
          pendingDecisions(items).some(
            (row) =>
              "answer" in row &&
              row.answer.kind === "host-check" &&
              row.answer.id === expected.id &&
              row.answer.digest === expected.digest,
          )));
    try {
      const proposal = await channel.request("proposal.get", {
        id: expected.id,
      });
      if (current !== view) return;
      if (proposal.kind !== "host-check" || proposal.id !== expected.id)
        throw new Error("invalid-response");
      if (proposal.status !== "pending") throw new Error("invalid-transition");
      if (proposal.digest !== expected.digest) throw new Error("stale-digest");
      const form = hostCheckDecision(
        channel,
        proposal,
        proposal.title ?? source.title ?? "",
        available,
        channel.allowHostChecks,
        async (params) => {
          await channel.request("proposal.answer", params);
          if (current !== view) return;
          prMessage =
            params.decision === "approve"
              ? "ホスト検査の承認を記録しました。"
              : "ホスト検査の却下を記録しました。";
          // The answered check is not a screen to come back to.
          goBack("replace");
        },
      );
      updateHostCheck = form.update;
      panel.replaceChildren(backButton, ...form.contents);
    } catch (error) {
      if (current !== view) return;
      const code = error instanceof Error ? error.message : "read-failed";
      panel.replaceChildren(
        backButton,
        empty(
          code === "invalid-transition" || code === "stale-digest"
            ? answerError(code)
            : "検査の詳細を取得できませんでした。",
        ),
      );
    }
  }

  element("problem-list-open").addEventListener("click", () =>
    navigate({ tab: "improvements", problems: true }),
  );
  element("problem-list-back").addEventListener("click", () => {
    navigate({ tab: "improvements" });
    const repairs = element("repair-records");
    (repairs.hidden
      ? element("tab-improvements")
      : element("problem-list-open")
    ).focus();
  });

  const historySearch = element("decision-history-search") as HTMLInputElement;
  let decisionHistory: AgentDecision[] | undefined;
  historySearch.addEventListener("input", renderDecisionHistory);
  element("history-search-open").addEventListener("click", () => {
    navigate({ tab: "decisions", history: true });
    historySearch.focus();
  });

  function renderDecisionHistory() {
    const titleFor = (entry: AgentDecision) =>
      entry.taskId
        ? (lastGoal?.tasks.find(({ id }) => id === entry.taskId)?.title ??
          problems.flat().find(({ taskId }) => taskId === entry.taskId)?.title)
        : goalTitle(entry.goalId);
    const query = historySearch.value.trim().toLowerCase();
    const rows = decisionHistory?.filter(
      (entry) =>
        !query ||
        [
          decisionHistoryRef(entry),
          titleFor(entry),
          gateLabels[entry.gate],
          settingLabel(entry.setting),
          entry.at,
          formatTimestamp(entry.at),
          entry.result === "approve" ? "承認" : "却下",
          ...entry.reasons,
        ].some((value) => value?.toLowerCase().includes(query)),
    );
    const snapshot = JSON.stringify([
      query,
      rows?.map((entry) => [entry, titleFor(entry)]),
    ]);
    if (snapshot === previousHistory) return;
    previousHistory = snapshot;
    const panel = element("decision-history");
    restoreFocus(
      panel,
      () =>
        panel.replaceChildren(
          ...(rows
            ? query && !rows.length
              ? [empty("一致する履歴はありません。")]
              : historyCards(
                  rows,
                  () => openSettings("delegation"),
                  titleFor,
                  (subject) => navigate({ tab: "goals", ...subject }),
                )
            : [empty("AI の判断履歴を取得できませんでした。")]),
        ),
      historySearch,
    );
  }

  element("decision-history-open").addEventListener("click", () =>
    navigate({ tab: "decisions", history: true }),
  );
  element("decision-history-back").addEventListener("click", () =>
    navigate({ tab: "decisions" }),
  );

  function focusDecision() {
    if (!pendingFocus) return false;
    const target =
      Array.from(
        element("inbox-items").querySelectorAll<HTMLButtonElement>(
          "[data-focus-key]",
        ),
      ).find((node) => node.dataset.focusKey === `detail:${pendingFocus}`) ??
      operationTargets(element("inbox-items"))(`card:${pendingFocus}`);
    if (!target) return false;
    pendingFocus = undefined;
    const section = target.closest("details.fold") as HTMLDetailsElement | null;
    if (section) {
      section.open = true;
      inbox?.openedSections.add("ai-decisions:decisions");
    }
    target.focus();
    return true;
  }

  for (const [index, tab] of tabs.entries()) {
    const button = element(`tab-${tab}`);
    button.addEventListener("click", () => navigate({ tab }));
    button.addEventListener("keydown", (event) => {
      const next = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      const target = next === undefined ? undefined : tabs[next];
      if (!target) return;
      event.preventDefault();
      navigate({ tab: target });
      element(`tab-${target}`).focus();
    });
  }

  function workContent() {
    return element(
      view.problems
        ? "problem-content"
        : view.tab === "now"
          ? "now-content"
          : "goal-content",
    );
  }

  function renderWork(
    data: unknown,
    contents: () => Node[],
    task?: TaskDetail,
    goal?: GoalDetail,
  ) {
    const snapshot = JSON.stringify(data, cautionSnapshot);
    const panel = workContent();
    if (
      snapshot === previousView ||
      panel.querySelector("[data-policy-editing], [data-operator-confirming]")
    )
      return;
    previousView = snapshot;
    clearFailureWake();
    restoreFocus(
      panel,
      () => {
        const folds = new Map(
          Array.from(
            panel.querySelectorAll<HTMLDetailsElement>(".work-fold"),
          ).map(
            (fold) =>
              [
                fold.querySelector("summary")?.dataset.focusKey,
                fold.open,
              ] as const,
          ),
        );
        unwatch(panel);
        panel.replaceChildren(
          ...(goal ? [] : breadcrumb(view, task)),
          ...contents(),
        );
        for (const fold of panel.querySelectorAll<HTMLDetailsElement>(
          ".work-fold",
        )) {
          const key = fold.querySelector("summary")?.dataset.focusKey;
          const open = folds.get(key);
          if (open !== undefined && fold.open !== open) {
            const toggle = operationTargets(panel)(`open:${key}`);
            if (toggle) toggle.click();
            else fold.open = open;
          }
        }
      },
      element(`tab-${view.tab}`),
    );
    if (goal && focusGoalSwitcher) {
      focusGoalSwitcher = false;
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active.dataset.focusKey === "back-list"
      )
        panel
          .querySelector<HTMLSelectElement>("select")
          ?.focus({ preventScroll: true });
    }
    if (task && focusTaskRecord) {
      focusTaskRecord = false;
      const record = panel.querySelector<HTMLElement>(".task-record");
      record?.focus({ preventScroll: true });
      record?.scrollIntoView?.({ block: "start" });
    }
  }

  function savedPolicy() {
    inbox?.invalidate();
    previousView = previousPolicy = "";
    void refresh(false);
  }

  function updateDecisionCounts(human: PanelInboxItem[], ai: number) {
    const count = human.length;
    element("badge-decisions").replaceChildren(
      ...(count ? [icon("person"), textElement("span", String(count))] : []),
    );
    element("tab-decisions").setAttribute(
      "aria-label",
      `判断。あなたが答える ${count} 件、AI が答える予定 ${ai} 件`,
    );
    compactToggle.hidden = !count;
    if (!count && compact) setCompact(false);
    restoreFocus(
      compactList,
      () =>
        compactList.replaceChildren(
          ...human.map((item) =>
            decisionRow(
              item,
              presentDecision(item),
              () => {
                setCompact(false);
                pendingFocus = item.id;
                if (!focusDecision()) compactToggle.focus();
              },
              "compact-decision",
            ),
          ),
        ),
      compactToggle,
    );
  }

  function renderImprovementSection<T>(
    id: string,
    title: string,
    rows: readonly T[],
    card: (row: T) => HTMLElement,
  ) {
    const signature = JSON.stringify(rows);
    if (signature === improvementSignatures.get(id)) return;
    improvementSignatures.set(id, signature);
    const panel = element(id);
    panel.hidden = !rows.length;
    restoreFocus(
      panel,
      () =>
        panel.replaceChildren(
          ...(rows.length
            ? [sectionTitle(title), group("ul", "stack", ...rows.map(card))]
            : []),
        ),
      element("tab-improvements"),
    );
  }

  async function refresh(updateBadges = true) {
    if (
      !channel ||
      disconnected ||
      document.hidden ||
      channel.socket.readyState !== WebSocket.OPEN
    )
      return;
    refreshNeeded = true;
    badgesNeeded ||= updateBadges;
    if (loading) return;
    loading = true;
    try {
      do {
        refreshNeeded = false;
        const refreshBadges = badgesNeeded;
        badgesNeeded = false;
        const current = view;
        const section = settings;
        const socket = channel.socket;
        const loadWork = !section;
        const decisionTab = loadWork && current.tab === "decisions";
        const improvementTab = loadWork && current.tab === "improvements";
        const problemTab = improvementTab && current.problems;
        const improvementOverview = improvementTab && !current.problems;
        const nowTab = loadWork && current.tab === "now";
        const since = nowVisit.since;
        const goalTab = loadWork && current.tab === "goals";
        const goalList = goalTab && !current.goalId && !current.taskId;
        const [
          itemResult,
          problemResult,
          goalResult,
          nowResult,
          recentResult,
          goal,
          task,
          policy,
          projectInstructionsResult,
          history,
          activityResult,
          environmentResult,
          projectStatus,
          humanHistory,
          adoptedRules,
        ] = await Promise.allSettled([
          refreshBadges || loadWork
            ? channel.request("inbox.list", {})
            : undefined,
          refreshBadges || loadWork
            ? channel.request("problem.list", {})
            : undefined,
          refreshBadges || current.hostCheck || (goalTab && !current.taskId)
            ? channel.request("goal.list", {})
            : undefined,
          nowTab || goalTab
            ? channel.request("workplace.now", nowTab && since ? { since } : {})
            : undefined,
          goalList ? channel.request("goal.recent", {}) : undefined,
          goalTab && current.goalId && !current.taskId
            ? channel.request("goal.get", { id: current.goalId })
            : undefined,
          goalTab && current.taskId
            ? channel.request("task.get", { id: current.taskId })
            : undefined,
          section === "delegation"
            ? channel.request("policy.get", {})
            : undefined,
          section === "delegation"
            ? channel.request("settings.getProjectInstructions", {})
            : undefined,
          decisionTab ? channel.request("decision.history", {}) : undefined,
          channel.request("activity.get", {}),
          channel.request("environment.status", {}),
          section === "connection" ? channel.request("status", {}) : undefined,
          decisionTab || improvementOverview || nowTab
            ? channel.request("decision.humanHistory", {})
            : undefined,
          decisionTab || improvementOverview
            ? channel.request("decision.adoptedRules", {})
            : undefined,
          section === "delegation" ? outputLanguage?.load() : undefined,
          section === "delegation" ? conciergeActions?.load() : undefined,
        ] as const);
        if (disconnected || socket !== channel.socket) continue;
        if (itemResult.status === "fulfilled" && itemResult.value) {
          items = itemResult.value;
          const activeIds = new Set(items.map(({ id }) => id));
          for (const id of marked) if (!activeIds.has(id)) marked.delete(id);
        }
        if (problemResult.status === "fulfilled" && problemResult.value) {
          // problem.list still carries the screened Planner ask for its inbox card.
          plannerAsks.clear();
          const visibleProblems: Problem[] = [];
          for (const problem of problemResult.value) {
            if (!isV2Hold(problem) || !problem.holdInboxId) {
              visibleProblems.push(problem);
            } else if (
              problem.kind === "goal-v2-held" &&
              problem.code === "needs-human" &&
              problem.plannerAsk
            ) {
              plannerAsks.set(problem.holdInboxId, {
                goalId: problem.goalId,
                ask: problem.plannerAsk,
              });
            }
          }
          problems = groupProblems(visibleProblems);
        }
        if (goalResult.status === "fulfilled" && goalResult.value) {
          const previouslyCancelled = new Set(
            goals
              .filter(({ status }) => status === "cancelled")
              .map(({ id }) => id),
          );
          goals = goalResult.value;
          if (
            goals.some(
              ({ id, status }) =>
                status === "cancelled" && !previouslyCancelled.has(id),
            )
          )
            inbox?.invalidate();
        }
        if (
          recentResult.status === "fulfilled" &&
          Array.isArray(recentResult.value?.entries)
        )
          goalRecent = recentResult.value;
        if (activityResult.status === "fulfilled") {
          activity = activityResult.value;
          showHandoff(activity?.handoffDue?.deadline, activity?.concierge);
          showConciergeLifecycle(activity.concierge);
        }
        if (environmentResult.status === "fulfilled")
          environment = environmentResult.value;
        const snapshot: DecisionSnapshot | undefined =
          humanHistory.status === "fulfilled" ? humanHistory.value : undefined;
        const rules =
          adoptedRules.status === "fulfilled" ? (adoptedRules.value ?? []) : [];
        if (decisionTab)
          inbox?.setHumanHistory(snapshot?.previous ?? [], rules);
        const samples = pendingReviewSamples(items);
        if (improvementOverview && current === view && section === settings) {
          const candidates = snapshot?.candidates ?? [];
          const acceptedUnknownVerdictCount =
            snapshot?.acceptedUnknownVerdictCount ?? 0;
          const through = acceptedUnknownVerdictCount
            ? snapshot?.acceptedUnknownVerdictThrough
            : undefined;
          if (through !== displayedCorrectionThrough)
            reviewCorrectionsError.hidden = true;
          if (!through && document.activeElement === reviewCorrectionsSeen)
            element("tab-improvements").focus();
          displayedCorrectionThrough = through;
          reviewCorrectionsSeen.hidden = !through;
          reviewCorrectionsSeen.disabled = !through || acknowledgingCorrections;
          element("review-corrections").hidden = !acceptedUnknownVerdictCount;
          const taskRefs = snapshot?.acceptedUnknownVerdictTaskRefs ?? [];
          const omittedTasks =
            (snapshot?.acceptedUnknownVerdictTaskCount ?? taskRefs.length) -
            taskRefs.length;
          const unlinkedEvents =
            snapshot?.acceptedUnknownVerdictUnlinkedEventCount ?? 0;
          const omitted = element("accepted-unknown-verdict-omitted");
          omitted.hidden = omittedTasks === 0;
          omitted.textContent = `ほか ${omittedTasks} 件は一覧にない`;
          const unlinked = element("accepted-unknown-verdict-unlinked");
          unlinked.hidden = unlinkedEvents === 0;
          unlinked.textContent = `Task 参照を表示できない記録が ${unlinkedEvents} 件あります。`;
          const seenNote = element("review-corrections-seen-note");
          seenNote.hidden =
            !through || (omittedTasks === 0 && unlinkedEvents === 0);
          seenNote.textContent =
            "「確認した」を押すと、一覧にない分も確認済みになります。";
          const correctionTasks = element("accepted-unknown-verdict-tasks");
          correctionTasks.hidden = taskRefs.length === 0;
          correctionTasks.replaceChildren(
            ...taskRefs.map((ref) => {
              const item = document.createElement("li");
              item.append(
                recordRefLink(ref, { tab: "goals", taskId: ref }, {}, navigate),
              );
              return item;
            }),
          );
          element("accepted-unknown-verdict-count").textContent =
            `最初の判定を読み取れず、答え直しの合格を受理 · 未確認 ${acceptedUnknownVerdictCount} 件`;
          renderImprovementSection(
            "decision-candidates",
            "ルールの候補",
            candidates,
            (candidate) =>
              decisionCandidateCard(candidate, async (id, decision) => {
                await channel.request("decision.reviewCandidate", {
                  id,
                  decision,
                });
                void refresh();
              }),
          );
          renderImprovementSection(
            "review-samples",
            "抜き取り",
            samples,
            (item) =>
              reviewSampleCard(
                item,
                async () => {
                  const result = await channel.request("inbox.markSeen", {
                    ids: [item.id],
                  });
                  if (!result.marked) throw new Error("sample-unavailable");
                  void refresh();
                },
                async () => {
                  await channel.request("inbox.returnSample", { id: item.id });
                  void refresh();
                },
              ),
          );
          renderImprovementSection(
            "adopted-rules",
            "採ったルール",
            rules,
            (rule) =>
              adoptedDecisionRuleCard(rule, async (id) => {
                await channel.request("decision.removeRule", { id });
                void refresh();
              }),
          );
          const status = element("empty-improvements");
          const readErrors = [
            ...(!snapshot ? ["ルールの候補を取得できませんでした。"] : []),
            ...(itemResult.status === "rejected"
              ? ["抜き取りを取得できませんでした。"]
              : []),
            ...(adoptedRules.status === "rejected"
              ? ["採ったルールを取得できませんでした。"]
              : []),
          ].join(" ");
          const message =
            readErrors ||
            (!candidates.length &&
            !samples.length &&
            !rules.length &&
            !acceptedUnknownVerdictCount &&
            !problems.length
              ? "確認する改善項目はありません。"
              : "");
          if (status.textContent !== message) status.textContent = message;
          status.hidden = !message;
        }
        const pending = workplaceDecisions(items);
        const pendingIds = new Set(pending.map(({ id }) => id));
        for (const id of decisionTasks.keys())
          if (!pendingIds.has(id)) decisionTasks.delete(id);
        if (loadWork) {
          const reads = pending.flatMap((item) => {
            const {
              kind,
              subject: { taskId },
            } = item;
            return taskId &&
              !item.decisionCard &&
              !decisionTasks.get(item.id)?.task &&
              (kind === "task-v2-held" ||
                kind === "task-v2-review" ||
                kind === "task-v2-merge")
              ? [decisionTask(item, taskId)]
              : [];
          });
          if (reads.length) await Promise.allSettled(reads);
          if (disconnected || socket !== channel.socket) continue;
        }

        for (const [id, track] of tracks) {
          const { ref } = track;
          const goal = goals.find((entry) => entry.ref === ref) ?? track.goal;
          if (goal) track.goal = goal;
          if (
            pending.some(
              ({ subject }) =>
                subject.goalRef === ref || (goal && subject.goalId === goal.id),
            )
          )
            tracks.delete(id);
        }
        if (!tracks.size) decisionOrder = pending.map(({ id }) => id);
        else {
          const active = new Set([
            ...pending.map(({ id }) => id),
            ...tracks.keys(),
          ]);
          decisionOrder = [
            ...new Set([
              ...decisionOrder.filter((id) => active.has(id)),
              ...pending.map(({ id }) => id),
            ]),
          ];
        }
        // A failed Goal load must not move focus on a later refresh.
        if (
          goalTab &&
          !current.taskId &&
          pendingGoalNoteDecision === current.goalId &&
          (goal.status === "rejected" || !goal.value)
        )
          pendingGoalNoteDecision = undefined;
        if (
          itemResult.status === "fulfilled" ||
          problemResult.status === "fulfilled"
        )
          inbox?.render(
            pending,
            goalLink,
            goalTitle,
            trackSlots(),
            trackingData(),
          );
        const { human } = splitDecisions(pending);
        element("repair-records").hidden = !problems.length;
        element("problem-list-open").textContent =
          `記録を見る（${problems.length} 件）›`;
        const reads = [
          itemResult,
          problemResult,
          goalResult,
          nowResult,
          recentResult,
          goal,
          task,
          policy,
          projectInstructionsResult,
          history,
          humanHistory,
          adoptedRules,
          activityResult,
        ];
        if (
          reads.some(
            (result) =>
              result.status === "fulfilled" && result.value !== undefined,
          )
        )
          element("connection-update").textContent = new Date().toLocaleString(
            "ja-JP",
          );
        if (current !== view || section !== settings) continue;
        // Once a restored screen has loaded, it behaves like any other.
        if (
          current === restoredView &&
          ((goal.status === "fulfilled" && goal.value) ||
            (task.status === "fulfilled" && task.value))
        )
          restoredView = undefined;
        const loadedGoal = goal.status === "fulfilled" ? goal.value : undefined;
        const loadedTask = task.status === "fulfilled" ? task.value : undefined;
        if (loadedGoal || loadedTask) {
          if (loadedGoal) lastGoal = loadedGoal;
          if (loadedTask) lastTask = loadedTask;
          const resolved: View = {
            ...current,
            ...(loadedGoal && { goalId: loadedGoal.id }),
            ...(loadedTask && {
              taskId: loadedTask.id,
              ...(current.goalId && { goalId: loadedTask.goalId }),
            }),
          };
          if (viewKey(resolved) !== historyKey) view = resolved;
          if (view !== current || pathFor(view) !== historyPath)
            recordView(view, "replace");
        }
        updateHostCheck?.();
        if (reads.some(({ status }) => status === "rejected"))
          notice.textContent = "作業の状況を一部更新できませんでした。";
        else if (!section || section === "delegation")
          notice.textContent = prMessage;
        else if (section === "workplace") notice.textContent = "";

        if (section === "delegation") {
          const panel = delegationSettings;
          projectInstructions?.update(
            projectInstructionsResult.status === "fulfilled"
              ? projectInstructionsResult.value
              : undefined,
          );
          if (policy.status === "fulfilled" && policy.value) {
            const value = policy.value;
            const snapshot = JSON.stringify(value);
            if (
              snapshot !== previousPolicy &&
              !panel.querySelector("[data-policy-editing]")
            ) {
              previousPolicy = snapshot;
              restoreFocus(
                panel,
                () =>
                  panel.replaceChildren(
                    delegationPanel(value, channel, savedPolicy),
                  ),
                element("settings-delegation"),
              );
            }
          } else if (!previousPolicy)
            panel.replaceChildren(empty("設定を取得できませんでした。"));
          continue;
        }
        if (section === "workplace") {
          renderWorkplace();
          continue;
        }
        if (section === "connection") {
          const settings =
            projectStatus.status === "fulfilled" &&
            projectStatus.value?.publish;
          element("publish-settings").replaceChildren(
            ...(settings
              ? projectPublishSettings(settings)
              : [empty("PR 公開の設定を取得できませんでした。")]),
          );
          continue;
        }

        if (decisionTab) {
          if (itemResult.status === "fulfilled") {
            // A decision answered meanwhile never gets a card: drop the request.
            if (!focusDecision()) pendingFocus = undefined;
          }
          const rows =
            history.status === "fulfilled" ? history.value : undefined;
          element("decision-history-open").textContent = rows
            ? `AI が判断したもの（${rows.length} 件）›`
            : "AI が判断したもの ›";
          decisionHistory = rows;
          renderDecisionHistory();
        } else if (nowTab) {
          if (document.hidden || since !== nowVisit.since) continue;
          if (nowResult.status === "fulfilled" && nowResult.value?.goals)
            renderNow(
              nowResult.value,
              human,
              (snapshot?.candidates?.length ?? 0) + samples.length,
            );
          else
            renderWork(null, () => [
              empty("いまの状況を取得できませんでした。"),
            ]);
        } else if (goal.status === "fulfilled" && goal.value) {
          const detail = goal.value;
          const exportMessage = exportMessages.get(detail.id) ?? "";
          const publishMessage = publishMessages.get(detail.id) ?? "";
          const tasks = new Set(detail.tasks.map(({ id }) => id));
          const related = (item: PanelInboxItem) =>
            item.subject.goalId === detail.id ||
            Boolean(item.subject.taskId && tasks.has(item.subject.taskId));
          const decisions = pending.filter(related);
          const goalDecisions = splitDecisions(decisions);
          const humanDecisions = goalDecisions.human.filter(
            ({ kind }) =>
              kind !== "pr-merge" && kind !== "goal-dependency-cancelled",
          );
          const compact = goalDecisionDisclosures.get(detail.id) ?? {};
          goalDecisionDisclosures.set(detail.id, compact);
          if (!humanDecisions.some(({ id }) => id === compact.id)) {
            compact.close?.();
            delete compact.close;
            delete compact.id;
          }
          const decisionCard = (
            item: PanelInboxItem,
            compactState?: GoalDecisionDisclosure,
          ) =>
            inbox!.card(item, goalLink, {
              goalRef: detail.ref,
              surface: "goal",
              ...(compactState && { compact: compactState }),
            });
          const recent = items.filter(
            (item) =>
              (item.weight === "info" || item.kind === "task-failed") &&
              related(item),
          );
          const running = activity.running.filter(
            ({ goalId }) => goalId === detail.id,
          );
          const issues = goalIssues(detail, problems);
          const now =
            nowResult.status === "fulfilled" ? nowResult.value : undefined;
          const goalSummary = {
            status: goalCondition(detail, now, detail.tasks),
            prs: goalPrNumbers(detail, items),
            currentTasks:
              now?.goals?.entries.find(({ id }) => id === detail.id)?.tasks ??
              [],
            next: goals.filter(
              ({ id, turn: { reason } }) =>
                id !== detail.id &&
                reason.kind === "waiting-for-goals" &&
                reason.goalRefs.includes(detail.ref),
            ),
          };
          const openTask = (taskId: string) =>
            navigate({ tab: "goals", goalId: detail.id, taskId });
          renderWork(
            [
              {
                ...detail,
                tasks: detail.tasks.map((task) => [
                  { ...task, elapsedMs: undefined, estimate: undefined },
                  taskRemaining(task, "ai"),
                  Math.round(taskProgressFraction(task) * 100),
                ]),
              },
              Math.round(goalProgressFraction(detail, detail.tasks) * 100),
              new Date().toDateString(),
              decisionSnapshot(decisions),
              inbox?.revision,
              decisionSnapshot(recent),
              running,
              goals,
              decisionSnapshot(human),
              problems,
              goalSummary,
              draftedPlans.has(detail.ref),
              draftedEmptyPlans.has(detail.ref),
              exportMessage,
              publishMessage,
            ],
            () => {
              const otherActions: Node[] = [];
              const next = detail.nextAction;
              const soleAction = humanDecisions.length === 0;
              if (next?.kind === "retry-decomposition")
                otherActions.push(...decompositionControls(detail, soleAction));
              if (
                !detail.publish.taskPullRequests &&
                next?.kind === "decomposition-input-too-large"
              )
                otherActions.push(
                  textElement(
                    "p",
                    failureGuide("planner-input-too-large").outcome,
                    "meta",
                  ),
                );
              if (
                !detail.publish.taskPullRequests &&
                next?.kind === "empty-decomposition"
              )
                otherActions.push(
                  textElement("p", emptyDecompositionMessage, "meta"),
                  planButton(detail.ref, detail.title, true, soleAction),
                );
              if (
                !detail.publish.taskPullRequests &&
                detail.turn.reason.kind === "not-planned" &&
                next?.kind !== "empty-decomposition"
              )
                otherActions.push(
                  planButton(detail.ref, detail.title, false, soleAction),
                );
              if (
                next?.kind === "host-check" &&
                !humanDecisions.some(
                  (item) =>
                    "answer" in item && item.answer.id === next.proposal.id,
                )
              )
                otherActions.push(goalHostCheckButton(detail, next.proposal));
              if (next?.kind === "dependency-cancelled")
                otherActions.push(
                  ...goalDependencyControls(
                    channel,
                    detail,
                    next,
                    () => void refresh(),
                  ),
                );
              else if (detail.discardWithoutPr)
                otherActions.push(
                  goalDiscardWithoutPrAction(
                    channel,
                    detail,
                    () => void refresh(),
                  ),
                );

              if (next?.kind === "idle" || next?.kind === "discard-task-held") {
                const stopped = next.kind === "idle" ? next.tasks : [next.task];
                otherActions.push(
                  ...stopped.map(({ id, ref }) =>
                    action(
                      `Task を開く · ${ref}`,
                      `next-task:${id}`,
                      () => openTask(id),
                      "link",
                    ),
                  ),
                );
              }

              if (detail.v2Discard)
                otherActions.push(
                  v2GoalDiscardAction(channel, detail, goalRefresh()),
                );

              return goalDetail(
                detail,
                goalDetailBar(detail, goalSummary.status, now),
                detailAttention(
                  detail,
                  issues,
                  openTask,
                  goalSummary.currentTasks,
                ),
                running,
                goalDecisions.human,
                inbox
                  ? humanDecisions.map((item) => decisionCard(item, compact))
                  : [],
                otherActions,
                goalDelegation(detail, channel, savedPolicy),
                recent,
                (next) => navigate(next),
                goalDependencies(
                  channel,
                  detail,
                  (goalId) => navigate({ tab: "goals", goalId }),
                  goalRefresh(),
                ),
                watch,
                [
                  ...(inbox && goalDecisions.ai.length
                    ? [
                        aiSection(
                          goalDecisions.ai,
                          `goal:${detail.id}`,
                          inbox.openedSections,
                          (item) => decisionCard(item),
                        ),
                      ]
                    : []),
                  ...goalNoteSection(
                    detail,
                    async (edit, answeredAsk) => {
                      const draft = goalDecisionDrafts.get(detail.id);
                      await channel.request("goal.editNote", {
                        id: detail.id,
                        version: detail.goalNote!.version,
                        edit,
                        ...(answeredAsk && { answeredAsk }),
                      });
                      if (
                        "text" in edit &&
                        goalDecisionDrafts.get(detail.id) === draft
                      )
                        goalDecisionDrafts.delete(detail.id);
                      previousView = "";
                      await refresh(false);
                    },
                    async () => {
                      await channel.request("goal.clearBoundaryHold", {
                        id: detail.id,
                      });
                      previousView = "";
                      await refresh(false);
                    },
                    goalDecisionDrafts,
                  ),
                  goalAgentHistory(
                    channel,
                    detail,
                    goalDisclosures,
                    () => openSettings("delegation"),
                    (subject) => navigate({ tab: "goals", ...subject }),
                  ),
                ],
                goalPublication(
                  channel,
                  detail,
                  publishMessage,
                  (message = "") => {
                    publishMessages.set(detail.id, message);
                    previousView = "";
                    void refresh();
                  },
                  goalExport(channel, detail, exportMessage, (message) => {
                    exportMessages.set(detail.id, message);
                    previousView = "";
                    void refresh(false);
                  }),
                  goalBaseUpdate(channel, detail, goalRefresh()),
                  goalDisclosures,
                  goalDecisions.human.find(({ kind }) => kind === "pr-merge"),
                ),
                goalDisclosures,
                (taskId) => {
                  openTask(taskId);
                  focusTaskRecord = true;
                },
                operationTargets(stopRoot)("workplace:stop"),
                goalSummary,
              );
            },
            undefined,
            detail,
          );
          if (pendingGoalNoteDecision === detail.id) {
            pendingGoalNoteDecision = undefined;
            const panel = element("goal-content");
            const editor = operationTargets(panel)(
              `goal-note-decision:${detail.id}`,
            );
            if (editor) revealOperation(panel, editor);
          }
        } else if (task.status === "fulfilled" && task.value) {
          const detail = task.value;
          const nowTask =
            nowResult.status === "fulfilled"
              ? nowResult.value?.goals?.entries
                  .find(({ id }) => id === detail.goalId)
                  ?.tasks.find(({ id }) => id === detail.id)
              : undefined;
          const decision = pending.find(
            (item) => item.subject.taskId === detail.id,
          );
          const v2 =
            detail.workflowVersion === "v2" || detail.workflow !== undefined;
          const command =
            v2 || detail.hostCheckJob
              ? undefined
              : retryCommand(detail.id, items);
          renderWork(
            [detail, decision?.id, command, goalTitle(detail.goalId), nowTask],
            () =>
              taskDetail(
                detail,
                v2 ? undefined : taskDelegation(detail, channel, savedPolicy),
                decision,
                () => {
                  if (decision?.kind === "host-check")
                    void openHostCheck(decision);
                  else navigate({ tab: "decisions" }, decision?.id);
                },
                command,
                !v2 &&
                  (detail.canRetry ||
                    detail.retryBeyondLimit ||
                    detail.canWithdraw ||
                    detail.canSupersede ||
                    detail.failure) &&
                  !detail.hostCheckJob
                  ? problemActions(
                      channel,
                      {
                        goalId: detail.goalId,
                        goalRef: detail.goalRef,
                        taskId: detail.id,
                        ref: detail.ref,
                        title: detail.title,
                        expectedRetries: detail.retries,
                        canRetry: detail.canRetry,
                        canWithdraw: detail.canWithdraw,
                        canSupersede: detail.canSupersede,
                        failed: detail.status === "failed",
                        ...(detail.failure && {
                          kind: "task-failed" as const,
                          code: detail.failure.code,
                          next: detail.failure.next,
                          failedAt:
                            problems
                              .flat()
                              .find(
                                (problem) =>
                                  problem.taskId === detail.id &&
                                  problem.expectedRetries === detail.retries &&
                                  "code" in problem,
                              )?.at ??
                            detail.executions.find(
                              ({ code }) => code === detail.failure?.code,
                            )?.finishedAt ??
                            undefined,
                        }),
                        ...(detail.supersedeDraft && { supersedeDraft: true }),
                        ...(detail.retryBeyondLimit && {
                          retryBeyondLimit: detail.retryBeyondLimit,
                        }),
                      },
                      undefined,
                      goalLink,
                      focusConcierge,
                      () => void refresh(),
                      undefined,
                      {
                        accepted: () => void refresh(),
                        hasWorkerSignal: !!workerScopeRequest(detail),
                      },
                      detail.failure
                        ? failureView("task", (taskId) =>
                            navigate({ tab: "goals", taskId }),
                          )
                        : undefined,
                    )
                  : undefined,
                detail.hostCheckJob
                  ? hostCheckBlock(channel, detail.hostCheckJob, goalRefresh())
                  : undefined,
                renderReviewFindings,
                (taskId) => navigate({ tab: "goals", taskId }),
                checkApprovalControls(detail, channel, () => void refresh()),
                nowTask,
                v2TaskWithdrawalControls(detail, channel, () => void refresh()),
              ),
            detail,
          );
          if (pendingTaskDraft === detail.id) {
            pendingTaskDraft = undefined;
            operationTargets(element("goal-content"))(
              `failure-compare:${detail.id}`,
            )?.click();
          }
        } else if (problemTab && problemResult.status === "fulfilled") {
          for (const [id, { problem }] of problemReceipts) {
            if (
              problems.some((rows) =>
                rows.some(
                  (row) =>
                    row.taskId === id &&
                    row.expectedRetries !== problem.expectedRetries,
                ),
              )
            )
              problemReceipts.delete(id);
          }
          const receipts = [...problemReceipts.values()];
          const taskChanges = [...taskChangeReceipts.values()];
          const currentProblems = problems.filter(
            (rows) =>
              !rows.some(
                ({ taskId }) => taskId && taskChangeReceipts.has(taskId),
              ) &&
              !receipts.some(({ problem, receipt }) =>
                rows.some((row) =>
                  receipt === "cancelled"
                    ? row.goalId === problem.goalId
                    : row.taskId === problem.taskId,
                ),
              ),
          );
          renderWork(
            [
              currentProblems,
              receipts,
              taskChanges,
              currentProblems.map(([row]) => goalTitle(row?.goalId)),
            ],
            () => [
              ...receipts.map(({ problem, receipt }) =>
                problemReceipt(problem, receipt, goalLink),
              ),
              ...taskChanges.map((receipt) =>
                taskChangeResult(
                  receipt.ref,
                  "replacementTaskId" in receipt
                    ? {
                        id: receipt.replacementTaskId,
                        ref: receipt.replacementRef,
                      }
                    : undefined,
                  (taskId) => navigate({ tab: "goals", taskId }),
                ),
              ),
              ...(currentProblems.length
                ? currentProblems.map((rows) =>
                    problemCard(
                      rows,
                      items,
                      channel,
                      goalLink,
                      (subject) => navigate({ tab: "goals", ...subject }),
                      goalTitle(rows[0]?.goalId),
                      focusConcierge,
                      (problem, receipt) => {
                        const key =
                          (receipt === "retried"
                            ? problem.taskId
                            : problem.goalId) ?? "";
                        problemReceipts.set(key, { problem, receipt });
                        void refresh();
                      },
                      {
                        accepted: (receipt) => {
                          taskChangeReceipts.set(receipt.id, receipt);
                          void refresh();
                        },
                      },
                      watch,
                      renderReviewFindings,
                      failureView("problems", (taskId) =>
                        navigate({ tab: "goals", taskId }),
                      ),
                    ),
                  )
                : receipts.length || taskChanges.length
                  ? []
                  : [empty("問題はありません。")]),
            ],
          );
        } else if (goalList) {
          const panel = workContent();
          if (goalResult.status === "fulfilled") {
            const now =
              nowResult.status === "fulfilled" ? nowResult.value : undefined;
            const entries = goals.map((goal) => ({
              goal,
              prs: goalPrNumbers(goal, items),
              status: goalCondition(goal, now),
            }));
            const snapshot = JSON.stringify(
              [entries, goalRecent],
              cautionSnapshot,
            );
            if (
              snapshot !== previousView ||
              !goalListView ||
              !panel.contains(goalListView.root)
            ) {
              previousView = snapshot;
              goalListView ??= createGoalListView();
              goalListView.render(entries);
              if (!panel.contains(goalListView.root))
                panel.replaceChildren(goalListView.root);
            }
          } else if (!goalListView || !panel.contains(goalListView.root)) {
            renderWork(null, () => [
              empty("Goal の一覧を取得できませんでした。"),
            ]);
          }
        } else if (
          goalTab &&
          current === restoredView &&
          [goal, task].some(
            (result) =>
              result.status === "rejected" &&
              result.reason instanceof Error &&
              (result.reason.message === "not-found" ||
                result.reason.message === "invalid-params"),
          )
        ) {
          // A Goal or Task reached through history that no longer exists.
          navigate({ tab: "goals" }, undefined, false, "replace");
        } else if (goalTab || problemTab) {
          renderWork(null, () => [
            empty("詳細または一覧を取得できませんでした。"),
          ]);
        }
      } while (refreshNeeded && !document.hidden);
    } finally {
      loading = false;
    }
  }

  let poll = 0;
  if (channel) {
    window.setInterval(() => {
      if (!disconnected) showConciergeLifecycle(activity?.concierge);
      void refresh(++poll % 4 === 0);
      for (const time of document.querySelectorAll<HTMLTimeElement>(
        ".goal-list-time",
      )) {
        const label = formatTimestamp(time.dateTime);
        if (label !== time.textContent) time.textContent = label;
      }
      for (const elapsed of document.querySelectorAll<HTMLElement>(
        ".elapsed",
      )) {
        const time = elapsedLabel(elapsed.dataset.startedAt ?? null);
        if (time === elapsed.textContent) continue;
        elapsed.textContent = time;
        const prefix = elapsed.dataset.labelPrefix;
        if (prefix)
          elapsed.parentElement?.setAttribute(
            "aria-label",
            `${prefix} ${time}`,
          );
      }
    }, 5000);
    document.addEventListener("visibilitychange", () => {
      updateNowVisibility();
      void refresh();
    });
    window.addEventListener("pagehide", () => nowVisit.setVisible(false));
    window.addEventListener("pageshow", ({ persisted }) => {
      if (persisted) {
        updateNowVisibility();
        void refresh();
      }
    });
  }
  // Shows the screen of a history entry that the browser moved to.
  function restore(state: unknown, path?: string) {
    // Leaving a screen through history never answers what it was confirming.
    inbox?.cancelConfirmation(element("decisions"));
    const restored = restoreView(state, path);
    if (!restored) {
      navigate({ tab: "goals" }, undefined, false, "replace");
      return;
    }
    historyPath = path ?? pathFor(restored);
    showView(restored, "none");
    if (restored.goalId || restored.taskId) restoredView = view;
  }

  function showView(next: View, record: "push" | "none") {
    if (next.settings) recordView(next, record);
    const navigation = next.settings ? "none" : record;
    if (next.hostCheck && channel && !disconnected) {
      const { back, itemId, goalId } = next.hostCheck;
      void showHostCheck(
        next.hostCheck,
        back,
        {
          ...(itemId !== undefined && { itemId }),
          ...(goalId !== undefined && { goalId }),
        },
        navigation,
      );
    } else navigate(normalize(next), undefined, false, navigation);
    if (next.settings) openSettings(next.settings, undefined, "none");
  }

  if (initialView) showView(initialView.hostCheck?.back ?? initialView, "none");
  updateVisibility();
  recordView(initialView ?? view, "replace");
  return {
    refresh,
    closeSettings,
    closeStop,
    restore,
    show(screen: Tab | View) {
      showView(typeof screen === "string" ? { tab: screen } : screen, "push");
    },
    connect() {
      disconnected = false;
      if (settings === "memory") void memory?.search();
      inbox?.invalidate();
      if (view.hostCheck) showView(view, "none");
      else void refresh();
    },
    disconnect() {
      decisionTasks.clear();
      if (failureWake !== undefined) previousView = "";
      clearFailureWake();
      disconnected = true;
      showHandoff();
      showConciergeLifecycle();
      updateHostCheck?.();
    },
    sessionEnded() {
      showHandoff();
      showConciergeLifecycle();
      closeStop(false);
      stopRoot.querySelector("button")?.setAttribute("disabled", "");
      notice.textContent = "Workplace は終了しました。";
    },
  };
}

function diffHint(command: string | null) {
  return command === null ? [] : [textElement("pre", command)];
}
