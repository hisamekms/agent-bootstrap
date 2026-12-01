import type {
  MemoryDeletion,
  MemoryEntry,
  MemoryQuery,
} from "../../local-orchestrator/memory.ts";
import {
  bidiControlPattern,
  escapeTerminalControls,
} from "../../local-orchestrator/display-text.ts";
import type { WorkplaceChannel } from "./channel.ts";
import { action, group, sectionTitle, textElement } from "./dom.ts";
import { formatTimestamp } from "./protocol.ts";

function input(type = "text") {
  const field = document.createElement("input");
  field.type = type;
  return field;
}

function select(options: readonly (readonly [string, string])[]) {
  const field = document.createElement("select");
  for (const [value, label] of options) {
    const option = textElement("option", label);
    option.value = value;
    field.append(option);
  }
  return field;
}

function field(label: string, control: HTMLElement) {
  return group("label", "stack", textElement("span", label), control);
}

function tags(value: string) {
  return value
    .trim()
    .split(/[\s,]+/u)
    .filter(Boolean);
}

function memoryText(text: string) {
  return textElement("bdi", escapeTerminalControls(text));
}

function failure(error: unknown) {
  const messages: Record<string, string> = {
    "memory-stale":
      "最新の版と競合しました。入力は保持されています。最新版を読み込んで確認してください。",
    "memory-capacity":
      "記憶の上限に達しました。既存の記憶を削除してから追加してください。",
    "audit-unavailable": "監査を記録できなかったため処理できません。",
    "invalid-params": "入力形式または文字数を確認してください。",
    "credential-leak": "認証情報を含む可能性があるため処理できません。",
    disconnected: "ホストに接続されていません。",
  };
  return (
    messages[error instanceof Error ? error.message : ""] ??
    "記憶を処理できませんでした。"
  );
}

export function memoryPanel(channel: Pick<WorkplaceChannel, "request">) {
  const text = input("search");
  const keyFilter = input();
  const all = input();
  const any = input();
  const none = input();
  const author = select([
    ["", "すべて"],
    ["concierge", "Concierge"],
    ["human", "人"],
  ]);
  const after = input("datetime-local");
  const before = input("datetime-local");
  const sort = select([
    ["", "自動"],
    ["relevance", "関連度"],
    ["updated", "更新順"],
  ]);
  const limit = input("number");
  limit.min = "1";
  limit.max = "50";
  limit.value = "20";
  const filters = group(
    "form",
    "card rule-form stack",
    field("検索語", text),
    field("キー（末尾 / は前方一致）", keyFilter),
    group(
      "details",
      "stack",
      textElement("summary", "検索条件"),
      field("すべて含むタグ", all),
      field("いずれかを含むタグ", any),
      field("含まないタグ", none),
      field("作成者", author),
      field("更新日時の下限（ローカル時刻）", after),
      field("更新日時の上限（ローカル時刻）", before),
      field("並び順", sort),
      field("表示件数", limit),
    ),
  );
  const submit = textElement("button", "検索", "btn secondary");
  submit.type = "submit";
  filters.append(submit);
  const results = group("div", "stack");
  const deletionList = group("div", "stack");
  const listStatus = textElement("p", "", "meta");
  listStatus.setAttribute("role", "status");

  const editorTitle = sectionTitle("記憶を追加");
  const key = input();
  key.required = true;
  key.pattern = "[a-z0-9._\\/\\-]{1,128}";
  key.maxLength = 128;
  const summary = input();
  summary.required = true;
  const entryTags = input();
  const body = document.createElement("textarea");
  body.rows = 8;
  const editorStatus = textElement("p", "", "meta");
  editorStatus.setAttribute("role", "status");
  const bytes = textElement("p", "0 / 4096 バイト", "meta");
  const updateBytes = () => {
    bytes.textContent = `${new TextEncoder().encode(body.value).length} / 4096 バイト`;
  };
  body.addEventListener("input", updateBytes);
  const save = textElement("button", "保存", "btn secondary");
  save.type = "submit";
  const remove = action("削除", "memory:delete", () => void write(true));
  const reload = action("最新版を読み込む", "memory:reload", () => {
    const entryKey = conflictKey ?? selected?.key;
    if (entryKey) void open(entryKey);
  });
  const actions = group("div", "actions", save, remove, reload);
  const editor = group(
    "form",
    "card rule-form stack",
    editorTitle,
    field("キー", key),
    field("要約（1 行、160 文字まで）", summary),
    field("タグ（空白またはカンマ区切り）", entryTags),
    field("本文", body),
    bytes,
    actions,
    editorStatus,
  );
  let selected: MemoryEntry | null = null;
  let conflictKey: string | undefined;
  let editing = false;
  let searchId = 0;
  let openId = 0;
  const editorValues = () =>
    JSON.stringify([key.value, summary.value, entryTags.value, body.value]);
  let savedValues = "";
  const confirmDiscard = () =>
    editorValues() === savedValues ||
    window.confirm("保存していない入力を破棄しますか？");

  function fill(entry: MemoryEntry | null, message = "") {
    selected = entry;
    conflictKey = undefined;
    key.value = entry?.key ?? "";
    key.readOnly = !!entry;
    summary.value = escapeTerminalControls(entry?.summary ?? "");
    entryTags.value = entry?.tags.join(" ") ?? "";
    body.value = (entry?.body ?? "").replace(
      bidiControlPattern(),
      escapeTerminalControls,
    );
    savedValues = editorValues();
    updateBytes();
    editorTitle.textContent = entry
      ? `記憶を編集 · v${entry.version} · ${formatTimestamp(entry.updatedAt)}`
      : "記憶を追加";
    remove.hidden = !entry;
    reload.hidden = !entry;
    editorStatus.textContent =
      entry && (summary.value !== entry.summary || body.value !== entry.body)
        ? "保存済みの制御文字をエスケープして表示しています。保存すると表示どおりの内容になります。"
        : message;
  }

  function query(): MemoryQuery {
    return {
      ...(text.value.trim() && { text: text.value }),
      ...(keyFilter.value.trim() && { key: keyFilter.value.trim() }),
      tags: {
        ...(all.value.trim() && { all: tags(all.value) }),
        ...(any.value.trim() && { any: tags(any.value) }),
        ...(none.value.trim() && { none: tags(none.value) }),
      },
      ...(author.value && { author: author.value as "concierge" | "human" }),
      ...(after.value && { updatedAfter: new Date(after.value).toISOString() }),
      ...(before.value && {
        updatedBefore: new Date(before.value).toISOString(),
      }),
      ...(sort.value && { sort: sort.value as "relevance" | "updated" }),
      ...(limit.value && { limit: Number(limit.value) }),
    };
  }

  async function search() {
    const current = ++searchId;
    listStatus.textContent = "検索中…";
    try {
      const {
        items,
        truncated,
        deletions = [],
      } = await channel.request("memory.search", query());
      if (current !== searchId) return;
      listStatus.textContent = truncated
        ? `${items.length} 件を表示しています。条件を絞るとさらに探せます。`
        : `${items.length} 件`;
      results.replaceChildren(
        ...items.map((item) => {
          const withheld = "withheld" in item;
          const heading = withheld
            ? memoryText(item.key)
            : action("", `memory:open:${item.key}`, () => void open(item.key));
          if (!withheld) heading.append(memoryText(item.key));
          return group(
            "article",
            "card stack",
            heading,
            ...(withheld
              ? [
                  textElement("p", "認証情報の検査により表示を保留しました。"),
                  action(
                    "削除",
                    `memory:delete-withheld:${item.key}`,
                    () => void deleteWithheld(item),
                  ),
                ]
              : [group("p", "", memoryText(item.summary))]),
            ...(item.unseen ? [textElement("span", "新着", "chip")] : []),
            group(
              "p",
              "meta",
              document.createTextNode(
                [
                  item.author === "concierge" ? "Concierge" : "人",
                  formatTimestamp(item.updatedAt),
                  `v${item.version}`,
                ].join(" · "),
              ),
              ...(item.tags ?? []).flatMap((tag) => [
                document.createTextNode(" · "),
                memoryText(tag),
              ]),
            ),
            ...(item.snippet
              ? [group("p", "meta", memoryText(item.snippet))]
              : []),
          );
        }),
      );
      deletionList.replaceChildren(
        ...(deletions.length
          ? [
              sectionTitle("Concierge が削除"),
              ...deletions.map((item) =>
                group(
                  "article",
                  "card stack",
                  memoryText(item.key),
                  textElement(
                    "p",
                    `v${item.version} · ${formatTimestamp(item.updatedAt)}`,
                    "meta",
                  ),
                  action(
                    "既読にする",
                    `memory:seen-deletion:${item.key}:${item.version}`,
                    () => void markSeen(item, true),
                  ),
                ),
              ),
            ]
          : []),
      );
    } catch (error) {
      if (current !== searchId) return;
      results.replaceChildren();
      deletionList.replaceChildren();
      listStatus.textContent = failure(error);
    }
  }

  async function open(entryKey: string) {
    if (editing || !confirmDiscard()) return;
    const draft = editorValues();
    const current = ++openId;
    try {
      const entry = await channel.request("memory.get", { key: entryKey });
      if (current !== openId) return;
      if (!entry) {
        editorStatus.textContent = "この記憶は削除されています。";
        void search();
        return;
      }
      if (editorValues() !== draft && !confirmDiscard()) return;
      fill(entry);
      if (editor.isConnected && !editor.closest("[hidden]")) summary.focus();
      if (entry.author === "concierge") void markSeen(entry);
    } catch (error) {
      if (current === openId) editorStatus.textContent = failure(error);
    }
  }

  async function markSeen({ key, version }: MemoryDeletion, deleted?: true) {
    try {
      await channel.request("memory.markSeen", {
        key,
        expectedVersion: version,
        ...(deleted && { deleted }),
      });
    } catch (error) {
      if (!(error instanceof Error && error.message === "memory-stale")) {
        listStatus.textContent = failure(error);
        return;
      }
    }
    await search();
  }

  async function deleteWithheld({ key, version }: MemoryDeletion) {
    if (!window.confirm(`「${escapeTerminalControls(key)}」を削除しますか？`))
      return;
    try {
      await channel.request("memory.delete", { key, expectedVersion: version });
    } catch (error) {
      await search();
      listStatus.textContent =
        error instanceof Error && error.message === "memory-stale"
          ? "記憶の版が変わりました。一覧を更新しました。"
          : failure(error);
      return;
    }
    await search();
  }

  async function write(deleting: boolean) {
    if (editing || (deleting && !selected)) return;
    if (deleting && !window.confirm(`「${selected!.key}」を削除しますか？`))
      return;
    const current = ++openId;
    editing = true;
    for (const control of [key, summary, entryTags, body, save, remove, reload])
      control.disabled = true;
    editorStatus.textContent = "";
    try {
      if (deleting && selected) {
        await channel.request("memory.delete", {
          key: selected.key,
          expectedVersion: selected.version,
        });
        fill(null, "削除しました。");
      } else {
        const draft = {
          key: key.value,
          summary: summary.value,
          tags: tags(entryTags.value),
          body: body.value,
        };
        const { version, updatedAt } = await channel.request("memory.put", {
          ...draft,
          expectedVersion: selected?.version ?? 0,
        });
        fill(
          { ...draft, author: "human", version, updatedAt },
          "保存しました。",
        );
      }
      void search();
    } catch (error) {
      if (current === openId) {
        editorStatus.textContent = failure(error);
        if (error instanceof Error && error.message === "memory-stale") {
          conflictKey = selected?.key ?? key.value;
          reload.hidden = false;
        }
      }
    } finally {
      editing = false;
      for (const control of [
        key,
        summary,
        entryTags,
        body,
        save,
        remove,
        reload,
      ])
        control.disabled = false;
    }
  }

  editor.addEventListener("submit", (event) => {
    event.preventDefault();
    void write(false);
  });
  filters.addEventListener("submit", (event) => {
    event.preventDefault();
    void search();
  });
  fill(null);
  return {
    element: group(
      "div",
      "stack",
      sectionTitle("記憶"),
      filters,
      listStatus,
      deletionList,
      results,
      action("記憶を追加", "memory:new", () => {
        if (editing || !confirmDiscard()) return;
        ++openId;
        fill(null);
        key.focus();
      }),
      editor,
    ),
    search,
  };
}
