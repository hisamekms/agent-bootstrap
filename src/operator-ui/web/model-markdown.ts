export type MarkdownInline = { kind: "text" | "code"; text: string };

export type MarkdownBlock =
  | { kind: "heading"; level: 1 | 2 | 3; content: MarkdownInline[] }
  | { kind: "paragraph"; content: MarkdownInline[] }
  | { kind: "list"; ordered: boolean; start: number; items: MarkdownInline[][] }
  | { kind: "code"; text: string };

const heading = /^(#{1,3})[ \t]+(.+)$/;
const listItem = /^(?:([-+*])|(\d{1,9})[.)])[ \t]+(.+)$/;
const fence = /^ {0,3}(`{3,}|~{3,})[^\x60]*$/;

function inline(text: string): MarkdownInline[] {
  const parts: MarkdownInline[] = [];
  let end = 0;
  const tokens =
    /!?\[[^\]\n]*\]\([^\n)]*\)|<\/?[A-Za-z][^<>\n]*>|`+([^`\n]+)`+/g;
  for (const match of text.matchAll(tokens)) {
    const { index } = match;
    if (index > end) parts.push({ kind: "text", text: text.slice(end, index) });
    const token = match[0];
    const code = token.startsWith("`") && /^`[^`]+`$/.test(token);
    parts.push(
      code ? { kind: "code", text: match[1]! } : { kind: "text", text: token },
    );
    end = index + token.length;
  }
  if (end < text.length) parts.push({ kind: "text", text: text.slice(end) });
  return parts;
}

export function parseModelMarkdown(text: string): MarkdownBlock[] {
  const lines = text.split(/\r\n?|\n/);
  const blocks: MarkdownBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index++]!;
    if (!line.trim()) continue;
    const opening = fence.exec(line)?.[1];
    const subhead = heading.exec(line);
    const item = listItem.exec(line);
    if (opening) {
      const closing = new RegExp(
        `^ {0,3}${opening[0]}{${opening.length},}[ \t]*$`,
      );
      const body: string[] = [];
      while (index < lines.length && !closing.test(lines[index]!))
        body.push(lines[index++]!);
      if (index < lines.length) index++;
      blocks.push({ kind: "code", text: body.join("\n") });
    } else if (subhead) {
      const level = subhead[1]!.length as 1 | 2 | 3;
      blocks.push({ kind: "heading", level, content: inline(subhead[2]!) });
    } else if (item) {
      const ordered = item[2] !== undefined;
      const items = [inline(item[3]!)];
      while (index < lines.length) {
        const next = listItem.exec(lines[index]!);
        if (!next || (next[2] !== undefined) !== ordered) break;
        items.push(inline(next[3]!));
        index++;
      }
      blocks.push({
        kind: "list",
        ordered,
        start: Number(item[2] ?? 1),
        items,
      });
    } else {
      const paragraph = [line.trim()];
      while (index < lines.length) {
        const next = lines[index]!;
        // As in CommonMark, only an unordered item or one starting at 1
        // interrupts a paragraph, so 「2026. 年」 stays text.
        const nextItem = listItem.exec(next);
        if (
          !next.trim() ||
          heading.test(next) ||
          (nextItem && (nextItem[2] === undefined || nextItem[2] === "1")) ||
          fence.test(next)
        )
          break;
        paragraph.push(next.trim());
        index++;
      }
      blocks.push({ kind: "paragraph", content: inline(paragraph.join(" ")) });
    }
  }
  return blocks;
}
