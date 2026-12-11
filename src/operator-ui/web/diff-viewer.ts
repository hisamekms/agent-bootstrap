import type { WorkplaceChannel } from "./channel.ts";
import { group, textElement } from "./dom.ts";
import { scopeGrantChips } from "./scope-grants.ts";
import type {
  Methods,
  Proposal,
  ProposalFileContent,
  ProposalFileDiff,
  ProposalFiles,
} from "./protocol.ts";

type DiffProposal =
  | Pick<Extract<Proposal, { kind: "integration" }>, "kind" | "id" | "digest">
  | (Pick<
      Extract<Proposal, { kind: "host-check" }>,
      "kind" | "id" | "digest"
    > & { diff: { base: string; candidate: string; digest: string } });
type FileEntry = ProposalFiles["files"][number];
type FileView = "proposal.fileDiff" | "proposal.fileContent";
type DiffLine = {
  sign: " " | "+" | "-";
  text: string;
  old: number | undefined;
  current: number | undefined;
};
type Hunk = {
  header: string;
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  lines: (DiffLine | string)[];
};
type Gap = { start: number; end?: number; offset: number };
type ReadContext = () => Promise<ProposalFileContent | undefined>;

const statusLabels = {
  added: "追加",
  deleted: "削除",
  modified: "変更",
  "type-changed": "種類の変更",
};
const mismatch = "承認対象と一致しないため表示しません。";
const unviewable =
  "この内容は UI では確認できません。CLI の git diff で確認してください。";
const missingContext = "変更のない行を表示できません。";
const truncated =
  "表示を省略しました。承認は表示されていない部分にも及びます。";

function meta(text: string) {
  return textElement("p", text, "meta");
}

function button(label: string, classes: string, click: () => void) {
  const control = textElement("button", label, classes);
  control.type = "button";
  control.addEventListener("click", click);
  return control;
}

function commitRange({
  base,
  candidate,
}: Pick<ProposalFiles, "base" | "candidate">) {
  const short = (commit: string) => {
    const code = textElement("code", commit.slice(0, 12));
    code.title = commit;
    return code;
  };
  return group(
    "span",
    "diff-viewer-range meta",
    short(base),
    textElement("span", ".."),
    short(candidate),
  );
}

function modeChips(file: Pick<FileEntry, "oldMode" | "newMode">) {
  const { oldMode, newMode } = file;
  if (oldMode === "000000" && newMode === "100755")
    return [textElement("span", "実行可能", "chip caution")];
  if (oldMode !== "000000" && newMode !== "000000" && oldMode !== newMode)
    return [
      textElement("span", `モード ${oldMode} → ${newMode}`, "chip caution"),
    ];
  return [];
}

function fileRow(file: FileEntry, select: () => void) {
  const path = typeof file.path === "string" ? file.path : undefined;
  const row = button("", "diff-viewer-file", select);
  row.disabled = path === undefined || file.withheld === true;
  if (!row.disabled) row.setAttribute("aria-pressed", "false");
  const filename = textElement(
    "code",
    row.disabled ? "表示できません" : (path ?? ""),
    "diff-viewer-path",
  );
  if (!row.disabled && path) filename.title = path;
  row.append(filename);
  if (file.renamedFrom || file.renamedTo) {
    row.append(
      textElement(
        "span",
        file.renamedFrom
          ? `${file.renamedFrom} から名前変更`
          : `${file.renamedTo} へ名前変更`,
        "meta diff-viewer-path",
      ),
    );
  }
  row.append(
    group(
      "span",
      "diff-viewer-file-meta",
      textElement("span", statusLabels[file.status], "chip"),
      ...(file.outOfScope && !file.scopeGrant?.includes("goal-scope-outside")
        ? [textElement("span", "グレー・Goal の範囲外", "chip caution")]
        : []),
      ...(file.humanReview
        ? [textElement("span", "要確認", "chip caution")]
        : []),
      ...(file.scopeGrant ? scopeGrantChips(file.scopeGrant) : []),
      ...modeChips(file),
      ...escapedPathChips(file),
      ...(file.symlink
        ? [textElement("span", "シンボリックリンク", "chip")]
        : []),
      file.binary
        ? textElement("span", "バイナリ", "meta")
        : group(
            "span",
            "diff-viewer-count",
            textElement("span", `+${file.added}`, "diff-viewer-count-added"),
            textElement(
              "span",
              `−${file.removed}`,
              "diff-viewer-count-removed",
            ),
          ),
    ),
  );
  return row;
}

function escapedPathChips(file: FileEntry) {
  return file.escapedPath
    ? [textElement("span", "特殊文字を表記", "chip")]
    : [];
}

function parseHunks(patch: string) {
  const hunks: Hunk[] = [];
  let hunk: Hunk | undefined;
  let old = 0;
  let current = 0;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(
      line,
    );
    if (header) {
      const oldCount = Number(header[2] ?? 1);
      const newCount = Number(header[4] ?? 1);
      old = Number(header[1]) + Number(oldCount === 0);
      current = Number(header[3]) + Number(newCount === 0);
      hunk = {
        header: line,
        oldStart: old,
        oldEnd: old + oldCount,
        newStart: current,
        newEnd: current + newCount,
        lines: [],
      };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (line === "\\ No newline at end of file") {
      hunk.lines.push(line);
      continue;
    }
    const sign = line[0];
    if (sign === " " || sign === "+" || sign === "-") {
      hunk.lines.push({
        sign,
        text: line.slice(1),
        old: sign === "+" ? undefined : old++,
        current: sign === "-" ? undefined : current++,
      });
    }
  }
  return hunks;
}

function codeBlock(label: string) {
  const scroll = textElement("div", "", "diff-viewer-scroll");
  scroll.tabIndex = 0;
  scroll.setAttribute("role", "region");
  scroll.setAttribute("aria-label", label);
  const grid = textElement("div", "", "diff-viewer-code");
  scroll.append(grid);
  return { scroll, grid };
}

function diffLine(line: DiffLine | string) {
  if (typeof line === "string")
    return textElement("div", line, "diff-viewer-line-meta");
  const style =
    line.sign === "+"
      ? " diff-viewer-added"
      : line.sign === "-"
        ? " diff-viewer-removed"
        : "";
  return group(
    "div",
    "diff-viewer-line" + style,
    textElement("span", String(line.old ?? ""), "diff-viewer-number"),
    textElement("span", String(line.current ?? ""), "diff-viewer-number"),
    textElement("span", line.sign, "diff-viewer-sign"),
    textElement("code", line.text),
  );
}

function contentLines(content: string) {
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function gapRow(
  gap: Gap,
  read: ReadContext,
  announce: (message: string) => void,
) {
  const reveal = textElement("div", "", "diff-viewer-reveal");
  const expand = button(
    gap.end === undefined ? "残りを表示" : `${gap.end - gap.start} 行を表示`,
    "btn secondary",
    () => void show(),
  );
  reveal.append(expand);

  async function show() {
    expand.disabled = true;
    const result = await read();
    if (!result) {
      expand.disabled = false;
      return;
    }
    const lines =
      typeof result.content === "string" ? contentLines(result.content) : [];
    const end = gap.end ?? lines.length + 1;
    const missing =
      result.masked ||
      typeof result.content !== "string" ||
      end > lines.length + 1 ||
      (gap.end === undefined && result.truncated);
    const numbers = (offset: number) =>
      Array.from(
        { length: end - gap.start },
        (_, index) => gap.start + offset + index,
      ).join("\n");
    const replacement = missing
      ? meta(missingContext)
      : group(
          "div",
          "diff-viewer-line",
          textElement("span", numbers(gap.offset), "diff-viewer-number"),
          textElement("span", numbers(0), "diff-viewer-number"),
          textElement("span", ""),
          textElement("code", lines.slice(gap.start - 1, end - 1).join("\n")),
        );
    reveal.className = "";
    reveal.replaceChildren(replacement);
    replacement.tabIndex = -1;
    replacement.focus({ preventScroll: true });
    if (missing) announce([missingContext, ...fileNotices(result)].join("\n"));
  }

  return reveal;
}

function unifiedDiff(
  patch: string,
  context:
    | {
        read: ReadContext;
        announce: (message: string) => void;
        probe: ReadContext;
      }
    | undefined,
  complete: boolean,
) {
  const { scroll, grid } = codeBlock("差分");
  const hunks = parseHunks(patch);
  let old = 1;
  let current = 1;
  for (const hunk of hunks) {
    if (
      context &&
      hunk.newStart > current &&
      hunk.oldStart - old === hunk.newStart - current
    )
      grid.append(
        gapRow(
          { start: current, end: hunk.newStart, offset: old - current },
          context.read,
          context.announce,
        ),
      );
    grid.append(textElement("div", hunk.header, "diff-viewer-hunk"));
    for (const line of hunk.lines) grid.append(diffLine(line));
    old = hunk.oldEnd;
    current = hunk.newEnd;
  }
  if (context && complete && hunks.length) {
    // The last hunk gives the starting line, while the candidate supplies EOF.
    const offset = old - current;
    void context.probe().then((result) => {
      if (
        typeof result?.content === "string" &&
        !result.masked &&
        !result.truncated &&
        !result.tooLarge &&
        contentLines(result.content).length >= current
      )
        grid.append(
          gapRow({ start: current, offset }, context.read, context.announce),
        );
    });
  }
  return hunks.length ? scroll : meta("表示できる行の差分はありません。");
}

function fullFile(content: string, changedLines: number[], clipped: boolean) {
  if (!content)
    return meta(clipped ? "表示できる行はありません。" : "空のファイル");
  const { scroll, grid } = codeBlock("ファイル全体");
  const lines = contentLines(content);
  const changed = new Set(changedLines);
  // Keep consecutive lines with the same highlight in one DOM block.
  let start = 0;
  while (start < lines.length) {
    const added = changed.has(start + 1);
    let end = start + 1;
    while (end < lines.length && changed.has(end + 1) === added) end++;
    const numbers = Array.from(
      { length: end - start },
      (_, offset) => start + offset + 1,
    );
    grid.append(
      group(
        "div",
        added ? "diff-viewer-full diff-viewer-added" : "diff-viewer-full",
        textElement("span", numbers.join("\n"), "diff-viewer-number"),
        textElement("code", lines.slice(start, end).join("\n")),
      ),
    );
    start = end;
  }
  return scroll;
}

function binarySizes(oldSize?: number, newSize?: number) {
  const size = (bytes: number | undefined) =>
    bytes === undefined ? "—" : `${bytes} B`;
  return meta(`バイナリ ${size(oldSize)} → ${size(newSize)}`);
}

function symlinkTargets(
  previous: ProposalFileDiff["oldTarget"],
  next: ProposalFileDiff["newTarget"],
) {
  const target = (value: string | undefined) =>
    textElement("code", value ?? "—");
  return [
    meta("シンボリックリンク"),
    ...(typeof previous === "string" || typeof next === "string"
      ? [
          group(
            "p",
            "diff-viewer-target",
            target(typeof previous === "object" ? "表示できません" : previous),
            textElement("span", " → "),
            target(typeof next === "object" ? "表示できません" : next),
          ),
        ]
      : []),
  ];
}

function fileNotices(result: ProposalFileDiff | ProposalFileContent) {
  const isDiff = "patch" in result;
  return [
    ...(result.truncated ? [truncated] : []),
    ...(result.masked ? ["認証情報に見える部分を伏せました。"] : []),
    ...(result.crlf ? ["改行コード CRLF"] : []),
    ...(result.invalidUtf8
      ? ["UTF-8 として読めないバイトを置き換えました。"]
      : []),
    ...(!isDiff && result.tooLarge ? ["大きすぎるため表示しません。"] : []),
    ...((
      isDiff
        ? typeof result.patch === "object" ||
          typeof result.oldTarget === "object" ||
          typeof result.newTarget === "object"
        : typeof result.content === "object" && result.content !== null
    )
      ? [unviewable]
      : []),
  ];
}

function renderFile(
  result: ProposalFileDiff | ProposalFileContent,
  entry: FileEntry,
  context: NonNullable<Parameters<typeof unifiedDiff>[1]>,
) {
  const isDiff = "patch" in result;
  const chips = [
    ...(entry.scopeGrant ? scopeGrantChips(entry.scopeGrant) : []),
    ...modeChips(result),
    ...escapedPathChips(entry),
  ];
  const metadata = chips.length
    ? [group("div", "diff-viewer-file-meta", ...chips)]
    : [];
  if (!isDiff && result.status === "deleted")
    return [...metadata, meta("削除されたファイル")];
  if (result.binary) {
    metadata.push(
      binarySizes(
        isDiff ? result.oldSize : entry.oldSize,
        isDiff ? result.newSize : result.size,
      ),
    );
    if (!isDiff) return metadata;
    metadata.push(
      meta("テキストとして扱えないファイルです。差分をそのまま表示します。"),
    );
  }
  if (isDiff && result.symlink) {
    return [...metadata, ...symlinkTargets(result.oldTarget, result.newTarget)];
  }
  if (isDiff) {
    if (typeof result.patch !== "string") return metadata;
    return [
      ...metadata,
      unifiedDiff(
        result.patch,
        result.status === "deleted" || result.binary ? undefined : context,
        result.status !== "added" && !result.truncated,
      ),
    ];
  }
  if (result.symlink) metadata.push(meta("シンボリックリンク"));
  if (typeof result.content === "string")
    metadata.push(
      fullFile(result.content, result.changedLines, result.truncated),
    );
  return metadata;
}

function errorMessage(error: unknown) {
  return `読み込めませんでした\n${error instanceof Error ? error.message : "read-failed"}`;
}

export function diffViewer(
  channel: Pick<WorkplaceChannel, "request">,
  proposal: DiffProposal,
) {
  const header = textElement("summary", "ファイルと差分");
  if (proposal.kind === "host-check") header.append(commitRange(proposal.diff));
  const list = textElement("div", "", "diff-viewer-files");
  const body = textElement("div", "", "diff-viewer-result");
  const status = textElement("p", "", "meta diff-viewer-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const tabs = group(
    "div",
    "diff-viewer-tabs",
    button("差分", "btn secondary", () => void show("proposal.fileDiff")),
    button(
      "ファイル全体",
      "btn secondary",
      () => void show("proposal.fileContent"),
    ),
  );
  tabs.hidden = true;
  const layout = group(
    "div",
    "diff-viewer-layout",
    list,
    group("div", "diff-viewer-detail", tabs, status, body),
  );
  const viewer = group("details", "diff-viewer", header, layout);
  let binding: ProposalFiles | undefined;
  let loading = false;
  let selected:
    { entry: FileEntry; path: string; row: HTMLButtonElement } | undefined;
  let generation = 0;
  const requests: {
    [View in FileView]: Map<string, Promise<Methods[View]["result"]>>;
  } = {
    "proposal.fileDiff": new Map(),
    "proposal.fileContent": new Map(),
  };

  function matches(
    response: ProposalFiles | ProposalFileDiff | ProposalFileContent,
  ) {
    const commits = proposal.kind === "host-check" ? proposal.diff : binding;
    const diffDigest =
      proposal.kind === "host-check"
        ? proposal.diff.digest
        : binding?.diffDigest;
    return (
      response.id === proposal.id &&
      response.digest === proposal.digest &&
      (!commits ||
        (response.base === commits.base &&
          response.candidate === commits.candidate)) &&
      (diffDigest === undefined || response.diffDigest === diffDigest)
    );
  }

  async function readFile<V extends FileView>(view: V, path: string) {
    const cache: Map<string, Promise<Methods[V]["result"]>> = requests[view];
    let pending = cache.get(path);
    try {
      if (!pending) {
        pending = channel.request(view, { id: proposal.id, path });
        cache.set(path, pending);
      }
      const result = await pending;
      if (!matches(result) || result.path !== path) throw new Error(mismatch);
      return result;
    } catch (error) {
      if (cache.get(path) === pending) cache.delete(path);
      throw error;
    }
  }

  function announceError(
    error: unknown,
    result?: ProposalFileDiff | ProposalFileContent,
  ) {
    const message =
      error instanceof Error && error.message === mismatch
        ? mismatch
        : errorMessage(error);
    status.textContent = [message, ...(result ? fileNotices(result) : [])].join(
      "\n",
    );
  }

  async function show(view: FileView) {
    if (!selected) return;
    const { entry, path } = selected;
    const version = ++generation;
    tabs.hidden = false;
    tabs.children[0]?.setAttribute(
      "aria-pressed",
      String(view === "proposal.fileDiff"),
    );
    tabs.children[1]?.setAttribute(
      "aria-pressed",
      String(view === "proposal.fileContent"),
    );
    let pending = 0;
    function updateBusy(delta: number) {
      pending += delta;
      if (version === generation)
        body.setAttribute("aria-busy", String(pending > 0));
    }
    body.replaceChildren();
    updateBusy(1);
    status.textContent = "読み込み中";
    try {
      const result = await readFile(view, path);
      if (version !== generation) return;
      const notices = fileNotices(result).join("\n");
      status.textContent = notices;
      const context = {
        probe: async () => {
          updateBusy(1);
          try {
            const content = await readFile("proposal.fileContent", path);
            return version === generation ? content : undefined;
          } catch {
            // A context or full-file action can retry a failed background read.
            return undefined;
          } finally {
            updateBusy(-1);
          }
        },
        read: async () => {
          updateBusy(1);
          status.textContent = "読み込み中";
          try {
            const content = await readFile("proposal.fileContent", path);
            if (version !== generation) return;
            status.textContent = [
              ...new Set([...fileNotices(result), ...fileNotices(content)]),
            ].join("\n");
            return content;
          } catch (error) {
            if (version === generation) announceError(error, result);
            return undefined;
          } finally {
            updateBusy(-1);
          }
        },
        announce: (message: string) => {
          if (version === generation)
            status.textContent = [notices, message].filter(Boolean).join("\n");
        },
      };
      body.replaceChildren(...renderFile(result, entry, context));
    } catch (error) {
      if (version === generation) announceError(error);
    } finally {
      updateBusy(-1);
    }
  }

  viewer.addEventListener("toggle", async () => {
    if (!viewer.open || binding || loading) return;
    loading = true;
    status.textContent = "読み込み中";
    try {
      const result = await channel.request("proposal.files", {
        id: proposal.id,
      });
      if (!matches(result) || result.kind !== proposal.kind) {
        status.textContent = mismatch;
        return;
      }
      binding = result;
      if (proposal.kind === "integration") header.append(commitRange(result));
      list.replaceChildren();
      status.textContent = "";
      const unavailable = result.files.filter((file) => file.withheld).length;
      if (unavailable)
        list.append(
          meta(
            `UI で表示できないファイルが ${unavailable} 件あります。承認はこれらにも及びます。`,
          ),
          meta(unviewable),
        );
      for (const entry of result.files) {
        const path = entry.path;
        const row = fileRow(entry, () => {
          if (typeof path !== "string" || entry.withheld) return;
          selected?.row.setAttribute("aria-pressed", "false");
          selected = { entry, path, row };
          row.setAttribute("aria-pressed", "true");
          void show("proposal.fileDiff");
          if (
            globalThis
              .getComputedStyle?.(layout)
              .getPropertyValue("--diff-viewer-stacked")
              .trim() === "1"
          )
            tabs.scrollIntoView?.({ block: "nearest" });
        });
        list.append(row);
      }
      if (result.omitted > 0)
        list.append(
          meta(
            `ほかに ${result.omitted} 件のファイルを省略しました。承認は表示されていない部分にも及びます。`,
          ),
        );
      else if (!result.files.length)
        list.append(meta("変更ファイルはありません。"));
    } catch (error) {
      announceError(error);
    } finally {
      loading = false;
    }
  });
  return viewer;
}
