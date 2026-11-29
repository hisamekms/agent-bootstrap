import assert from "node:assert/strict";
import { test } from "node:test";
import { parseModelMarkdown } from "../src/operator-ui/web/model-markdown.ts";

test("model Markdown parses headings, paragraphs, lists, and fenced code", () => {
  assert.deepEqual(
    parseModelMarkdown(
      "# 操作\r\n## 条件\r\n### 手順\r\n\r\nUse `bun`.\r\nSecond line.\r\n\r\n- A\r\n* `B`\r\n3. C\r\n4. D\r\n\r\n````ts\r\n# literal\r\n```\r\n````",
    ),
    [
      { kind: "heading", level: 1, content: [{ kind: "text", text: "操作" }] },
      { kind: "heading", level: 2, content: [{ kind: "text", text: "条件" }] },
      { kind: "heading", level: 3, content: [{ kind: "text", text: "手順" }] },
      {
        kind: "paragraph",
        content: [
          { kind: "text", text: "Use " },
          { kind: "code", text: "bun" },
          { kind: "text", text: ". Second line." },
        ],
      },
      {
        kind: "list",
        ordered: false,
        start: 1,
        items: [[{ kind: "text", text: "A" }], [{ kind: "code", text: "B" }]],
      },
      {
        kind: "list",
        ordered: true,
        start: 3,
        items: [[{ kind: "text", text: "C" }], [{ kind: "text", text: "D" }]],
      },
      { kind: "code", text: "# literal\n```" },
    ],
  );
});

test("model Markdown leaves links, images, and HTML as text", () => {
  const literal =
    "<img src=x onerror=alert(1)> ![image](https://example.com) [`link`](javascript:alert) &lt;script&gt;";
  const [paragraph] = parseModelMarkdown(literal);
  assert.equal(paragraph?.kind, "paragraph");
  if (paragraph?.kind !== "paragraph") return;
  assert.ok(paragraph.content.every(({ kind }) => kind === "text"));
  assert.equal(paragraph.content.map(({ text }) => text).join(""), literal);
  assert.deepEqual(parseModelMarkdown("   \n\n"), []);
  assert.deepEqual(parseModelMarkdown("~~~\n- literal"), [
    { kind: "code", text: "- literal" },
  ]);
});

test("model Markdown keeps code beside loose angle brackets and lazy numbers", () => {
  assert.deepEqual(parseModelMarkdown("a < `b` > c"), [
    {
      kind: "paragraph",
      content: [
        { kind: "text", text: "a < " },
        { kind: "code", text: "b" },
        { kind: "text", text: " > c" },
      ],
    },
  ]);
  assert.deepEqual(parseModelMarkdown("期限は\n2026. 年末"), [
    {
      kind: "paragraph",
      content: [{ kind: "text", text: "期限は 2026. 年末" }],
    },
  ]);
  assert.deepEqual(parseModelMarkdown("手順\n1. 読む"), [
    { kind: "paragraph", content: [{ kind: "text", text: "手順" }] },
    {
      kind: "list",
      ordered: true,
      start: 1,
      items: [[{ kind: "text", text: "読む" }]],
    },
  ]);
  assert.deepEqual(parseModelMarkdown("#### 深い見出し"), [
    { kind: "paragraph", content: [{ kind: "text", text: "#### 深い見出し" }] },
  ]);
});
