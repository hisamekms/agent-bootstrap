import type { WorkplaceChannel } from "./channel.ts";
import { group, textElement } from "./dom.ts";
import type {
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
    > & { diff: Pick<ProposalFiles, "base" | "candidate"> });
type FileEntry = ProposalFiles["files"][number];
type FileView = "proposal.fileDiff" | "proposal.fileContent";
type DiffLine = {
  sign: " " | "+" | "-";
  text: string;
  old: number | undefined;
  current: number | undefined;
};
type Hunk = { header: string; lines: (DiffLine | string)[] };

const statusLabels = {
  added: "追加",
  deleted: "削除",
  modified: "変更",
  "type-changed": "種類の変更",
};
const mismatch = "承認対象と一致しないため表示しません。";
const withheld = "認証情報に見える内容を含むため表示しません。";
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
          ? `名前変更 ${file.renamedFrom} →`
          : `名前変更 → ${file.renamedTo}`,
        "meta diff-viewer-path",
      ),
    );
  }
  row.append(
    group(
      "span",
      "diff-viewer-file-meta",
      textElement("span", statusLabels[file.status], "chip"),
      ...(file.outOfScope
        ? [textElement("span", "範囲外", "chip caution")]
        : []),
      ...(file.humanReview
        ? [textElement("span", "要確認", "chip caution")]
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

function parseHunks(patch: string) {
  const hunks: Hunk[] = [];
  let hunk: Hunk | undefined;
  let old = 0;
  let current = 0;
  for (const line of patch.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(?: .*)?$/.exec(
      line,
    );
    if (header) {
      hunk = { header: line, lines: [] };
      hunks.push(hunk);
      old = Number(header[1]);
      current = Number(header[2]);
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

function appendContext(grid: HTMLElement, lines: DiffLine[]) {
  if (lines.length <= 8) {
    grid.append(...lines.map(diffLine));
    return;
  }
  const reveal = textElement("div", "", "diff-viewer-reveal");
  const expand = button(`${lines.length - 6} 行を表示`, "btn quiet", () => {
    const first = diffLine(lines[3]!);
    reveal.className = "";
    reveal.replaceChildren(first);
    for (let index = 4; index < lines.length - 3; index++)
      reveal.append(diffLine(lines[index]!));
    first.tabIndex = -1;
    first.focus({ preventScroll: true });
  });
  reveal.append(expand);
  grid.append(
    ...lines.slice(0, 3).map(diffLine),
    reveal,
    ...lines.slice(-3).map(diffLine),
  );
}

function unifiedDiff(patch: string) {
  const { scroll, grid } = codeBlock("差分");
  const hunks = parseHunks(patch);
  for (const { header, lines } of hunks) {
    grid.append(textElement("div", header, "diff-viewer-hunk"));
    let context: DiffLine[] = [];
    for (const line of lines) {
      if (typeof line !== "string" && line.sign === " ") {
        context.push(line);
      } else {
        appendContext(grid, context);
        context = [];
        grid.append(diffLine(line));
      }
    }
    appendContext(grid, context);
  }
  return hunks.length ? scroll : meta("表示できる行の差分はありません。");
}

function fullFile(content: string, changedLines: number[], clipped: boolean) {
  if (!content)
    return meta(clipped ? "表示できる行はありません。" : "空のファイル");
  const { scroll, grid } = codeBlock("ファイル全体");
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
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
    ...(typeof previous === "object" || typeof next === "object"
      ? [meta(withheld)]
      : []),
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

function renderFile(
  result: ProposalFileDiff | ProposalFileContent,
  entry: FileEntry,
) {
  const isDiff = "patch" in result;
  const notices = [
    ...(result.truncated ? [meta(truncated)] : []),
    ...(result.masked ? [meta("認証情報に見える部分を伏せました。")] : []),
  ];
  if (!isDiff && result.status === "deleted")
    return [meta("削除されたファイル"), ...notices];
  if (result.binary) {
    return [
      binarySizes(
        isDiff ? result.oldSize : entry.oldSize,
        isDiff ? result.newSize : result.size,
      ),
      ...notices,
    ];
  }
  const value = isDiff ? result.patch : result.content;
  if (isDiff && result.symlink) {
    const targets = symlinkTargets(result.oldTarget, result.newTarget);
    return [
      ...targets,
      ...notices,
      ...(typeof value === "object" &&
      typeof result.oldTarget !== "object" &&
      typeof result.newTarget !== "object"
        ? [meta(withheld)]
        : []),
    ];
  }
  return [
    ...notices,
    ...(result.symlink ? [meta("シンボリックリンク")] : []),
    typeof value !== "string"
      ? meta(withheld)
      : isDiff
        ? unifiedDiff(value)
        : fullFile(value, result.changedLines, result.truncated),
  ];
}

function applyError(container: HTMLElement, error: unknown) {
  container.replaceChildren(
    textElement("p", "読み込めませんでした"),
    meta(error instanceof Error ? error.message : "read-failed"),
  );
}

export function diffViewer(
  channel: Pick<WorkplaceChannel, "request">,
  proposal: DiffProposal,
) {
  const header = textElement("summary", "ファイルと差分");
  if (proposal.kind === "host-check") header.append(commitRange(proposal.diff));
  const list = textElement("div", "", "diff-viewer-files");
  const body = textElement("div", "", "diff-viewer-result");
  body.setAttribute("aria-live", "polite");
  const tabs = group(
    "div",
    "diff-viewer-tabs",
    button("差分", "btn quiet", () => void show("proposal.fileDiff")),
    button(
      "ファイル全体",
      "btn quiet",
      () => void show("proposal.fileContent"),
    ),
  );
  tabs.hidden = true;
  const viewer = group(
    "details",
    "diff-viewer",
    header,
    group(
      "div",
      "diff-viewer-layout",
      list,
      group("div", "diff-viewer-detail", tabs, body),
    ),
  );
  let binding: ProposalFiles | undefined;
  let loading = false;
  let selected:
    { entry: FileEntry; path: string; row: HTMLButtonElement } | undefined;
  let generation = 0;
  const requests: Record<
    FileView,
    Map<string, Promise<ProposalFileDiff | ProposalFileContent>>
  > = {
    "proposal.fileDiff": new Map(),
    "proposal.fileContent": new Map(),
  };

  function matches(
    response: ProposalFiles | ProposalFileDiff | ProposalFileContent,
  ) {
    const commits = proposal.kind === "host-check" ? proposal.diff : binding;
    return (
      response.id === proposal.id &&
      response.digest === proposal.digest &&
      (!commits ||
        (response.base === commits.base &&
          response.candidate === commits.candidate)) &&
      (!binding || response.diffDigest === binding.diffDigest)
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
    body.replaceChildren(meta("読み込み中"));
    const cache = requests[view];
    let pending = cache.get(path);
    try {
      if (!pending) {
        pending = channel.request(view, { id: proposal.id, path });
        cache.set(path, pending);
      }
      const result = await pending;
      if (!matches(result) || result.path !== path) {
        if (cache.get(path) === pending) cache.delete(path);
        if (version === generation) body.replaceChildren(meta(mismatch));
        return;
      }
      if (version === generation)
        body.replaceChildren(...renderFile(result, entry));
    } catch (error) {
      if (cache.get(path) === pending) cache.delete(path);
      if (version === generation) applyError(body, error);
    }
  }

  viewer.addEventListener("toggle", async () => {
    if (!viewer.open || binding || loading) return;
    loading = true;
    list.replaceChildren(meta("読み込み中"));
    try {
      const result = await channel.request("proposal.files", {
        id: proposal.id,
      });
      if (!matches(result) || result.kind !== proposal.kind) {
        list.replaceChildren(meta(mismatch));
        return;
      }
      binding = result;
      if (proposal.kind === "integration") header.append(commitRange(result));
      list.replaceChildren();
      for (const entry of result.files) {
        const path = entry.path;
        const row = fileRow(entry, () => {
          if (typeof path !== "string" || entry.withheld) return;
          selected?.row.setAttribute("aria-pressed", "false");
          selected = { entry, path, row };
          row.setAttribute("aria-pressed", "true");
          void show("proposal.fileDiff");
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
      applyError(list, error);
    } finally {
      loading = false;
    }
  });
  return viewer;
}
