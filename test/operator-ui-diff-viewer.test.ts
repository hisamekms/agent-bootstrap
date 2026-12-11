import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { diffViewer } from "../src/operator-ui/web/diff-viewer.ts";
import type {
  Methods,
  ProposalFileContent,
  ProposalFileDiff,
  ProposalFiles,
} from "../src/operator-ui/web/protocol.ts";

class TestElement extends EventTarget {
  children: TestElement[] = [];
  attributes = new Map<string, string>();
  className = "";
  title = "";
  disabled = false;
  open = false;
  private text = "";

  readonly tag: string;

  constructor(tag: string) {
    super();
    this.tag = tag;
  }

  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join("");
  }

  set textContent(text: string) {
    this.text = text;
    this.children = [];
  }

  set innerHTML(_value: string) {
    throw new Error("The viewer must render text without HTML");
  }

  append(...children: TestElement[]) {
    this.children.push(...children);
  }

  replaceChildren(...children: TestElement[]) {
    this.textContent = "";
    this.append(...children);
  }

  setAttribute(key: string, value: string) {
    this.attributes.set(key, value);
  }

  click() {
    if (!this.disabled) this.dispatchEvent(new Event("click"));
  }

  focus() {}

  findAll(match: (node: TestElement) => boolean): TestElement[] {
    return [
      ...(match(this) ? [this] : []),
      ...this.children.flatMap((child) => child.findAll(match)),
    ];
  }

  byClass(name: string) {
    return this.findAll((node) => node.className.split(" ").includes(name));
  }

  button(label: string) {
    const button = this.findAll(
      (node) => node.tag === "button" && node.textContent === label,
    )[0];
    assert.ok(button, label);
    return button;
  }

  openViewer() {
    this.open = true;
    this.dispatchEvent(new Event("toggle"));
  }
}

const binding = {
  id: "proposal",
  digest: "d".repeat(64),
  diffDigest: "e".repeat(64),
  base: "a".repeat(40),
  candidate: "b".repeat(40),
};
const proposal = { kind: "integration" as const, ...binding };
const markedFile = {
  path: "src/main.ts",
  status: "added" as const,
  oldMode: "000000",
  newMode: "100755",
  binary: false,
  symlink: false,
  outOfScope: true,
  humanReview: true,
  renamedFrom: "src/old.ts",
  added: 2,
  removed: 1,
};
const binaryFile = {
  path: "image.png",
  status: "modified" as const,
  oldMode: "100644",
  newMode: "100755",
  binary: true,
  symlink: false,
  added: null,
  removed: null,
  outOfScope: false,
  humanReview: false,
};
const screenedFile = {
  ...binaryFile,
  path: { withheld: true } as const,
  withheld: true as const,
};

const files: ProposalFiles = {
  ...binding,
  kind: "integration",
  files: [markedFile, binaryFile, screenedFile],
  omitted: 1,
};
const patch = {
  ...binding,
  path: markedFile.path,
  status: markedFile.status,
  oldMode: markedFile.oldMode,
  newMode: markedFile.newMode,
  binary: false,
  symlink: false,
  patchBytes: 200,
  truncated: false,
  masked: false,
};
const content: ProposalFileContent = {
  ...binding,
  path: markedFile.path,
  status: markedFile.status,
  oldMode: markedFile.oldMode,
  newMode: markedFile.newMode,
  binary: false,
  symlink: false,
  size: 20,
  truncated: true,
  masked: false,
  content: "first\nsecond\nthird\n",
  changedLines: [2],
};

type Read = "proposal.files" | "proposal.fileDiff" | "proposal.fileContent";
type Reply = Methods[Read]["result"];

function setup(
  t: TestContext,
  respond: (method: Read, path?: string) => Reply | Promise<Reply>,
  target: Parameters<typeof diffViewer>[1] = proposal,
) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: { createElement: (tag: string) => new TestElement(tag) },
  });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });
  const calls: Array<[Read, Methods[Read]["params"]]> = [];
  const viewer = diffViewer(
    {
      async request<M extends keyof Methods>(
        method: M,
        params: Methods[M]["params"],
      ) {
        assert.ok(
          method === "proposal.files" ||
            method === "proposal.fileDiff" ||
            method === "proposal.fileContent",
        );
        const read = params as Methods[Read]["params"];
        calls.push([method, read]);
        return (await respond(
          method,
          "path" in read ? read.path : undefined,
        )) as Methods[M]["result"];
      },
    },
    target,
  ) as unknown as TestElement;
  return { viewer, calls };
}

function settle() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

test("the file list opens lazily and renders marked files, counts and withheld paths in host order", async (t) => {
  const { viewer, calls } = setup(t, () => files);
  assert.equal(viewer.open, false);
  assert.deepEqual(calls, []);
  viewer.openViewer();
  assert.match(viewer.textContent, /読み込み中/);
  await settle();
  assert.deepEqual(calls, [["proposal.files", { id: binding.id }]]);
  const rows = viewer.byClass("diff-viewer-file");
  assert.equal(rows.length, 3);
  assert.match(
    rows[0]!.textContent,
    /src\/main\.tssrc\/old\.ts から名前変更追加グレー・Goal の範囲外要確認実行可能\+2−1/,
  );
  assert.match(
    rows[1]!.textContent,
    /image\.png変更モード 100644 → 100755バイナリ/,
  );
  assert.match(rows[2]!.textContent, /表示できません/);
  assert.equal(rows[2]!.disabled, true);
  assert.match(
    viewer.byClass("diff-viewer-files")[0]!.children[0]!.textContent,
    /UI で表示できないファイルが 1 件あります。承認はこれらにも及びます。/,
  );
  assert.match(viewer.textContent, /CLI の git diff で確認してください。/);
  rows[2]!.click();
  assert.equal(calls.length, 1);
  assert.match(
    viewer.textContent,
    /ほかに 1 件のファイルを省略しました。承認は表示されていない部分にも及びます。/,
  );
  const commits = viewer
    .byClass("diff-viewer-range")[0]!
    .children.filter(({ tag }) => tag === "code");
  assert.deepEqual(
    commits.map(({ textContent, title }) => [textContent, title]),
    [
      [binding.base.slice(0, 12), binding.base],
      [binding.candidate.slice(0, 12), binding.candidate],
    ],
  );
});

test("Git U3 hunks expand leading, middle and trailing context with both line numbers", async (t) => {
  const payload = "<img src=x onerror=alert(1)>";
  const contextLine = (index: number) => `line-${index}`;
  const first = [
    " line-7",
    " line-8",
    " line-9",
    "-old",
    "+new",
    "+" + payload,
    " line-12",
    " line-13",
    " line-14",
  ];
  const second = [
    " line-27",
    " line-28",
    " line-29",
    "-old",
    "+new",
    " line-31",
    " line-32",
    " line-33",
  ];
  const modified = {
    status: "modified",
    oldMode: "100644",
    newMode: "100644",
  } as const;
  const diff: ProposalFileDiff = {
    ...patch,
    ...modified,
    patch: [
      "@@ -7,7 +7,8 @@",
      ...first,
      "@@ -26,7 +27,7 @@",
      ...second,
      "",
    ].join("\n"),
  };
  const candidate = Array.from({ length: 36 }, (_, index) =>
    contextLine(index + 1),
  );
  candidate.splice(9, 2, "new", payload);
  candidate[29] = "new";
  const entire = {
    ...content,
    ...modified,
    content: candidate.join("\n") + "\n",
    truncated: false,
  };
  let resolveContent!: (result: ProposalFileContent) => void;
  const pending = new Promise<ProposalFileContent>((resolve) => {
    resolveContent = resolve;
  });
  const { viewer, calls } = setup(t, (method) =>
    method === "proposal.files"
      ? files
      : method === "proposal.fileDiff"
        ? diff
        : pending,
  );
  viewer.openViewer();
  await settle();
  viewer.byClass("diff-viewer-file")[0]!.click();
  const body = viewer.byClass("diff-viewer-result")[0]!;
  const status = viewer.byClass("diff-viewer-status")[0]!;
  assert.equal(body.attributes.get("aria-live"), undefined);
  assert.equal(body.attributes.get("aria-busy"), "true");
  assert.equal(status.attributes.get("role"), "status");
  assert.equal(status.attributes.get("aria-live"), "polite");
  assert.equal(status.textContent, "読み込み中");
  await settle();
  const rows = () =>
    body
      .byClass("diff-viewer-line")
      .map((row) => row.children.map((cell) => cell.textContent));
  assert.deepEqual(rows().slice(2, 6), [
    ["9", "9", " ", "line-9"],
    ["10", "", "-", "old"],
    ["", "10", "+", "new"],
    ["", "11", "+", payload],
  ]);
  assert.equal(viewer.findAll(({ tag }) => tag === "img").length, 0);
  assert.doesNotMatch(body.textContent, /line-15/);
  assert.doesNotMatch(body.textContent, /残りを表示/);
  viewer.button("6 行を表示").click();
  viewer.button("12 行を表示").click();
  assert.equal(body.attributes.get("aria-busy"), "true");
  resolveContent(entire);
  await settle();
  viewer.button("残りを表示").click();
  await settle();
  assert.equal(body.attributes.get("aria-busy"), "false");
  assert.deepEqual(rows()[0], [
    "1\n2\n3\n4\n5\n6",
    "1\n2\n3\n4\n5\n6",
    "",
    candidate.slice(0, 6).join("\n"),
  ]);
  assert.deepEqual(
    rows().find((cells) => cells[1]?.startsWith("15\n")),
    [
      "14\n15\n16\n17\n18\n19\n20\n21\n22\n23\n24\n25",
      "15\n16\n17\n18\n19\n20\n21\n22\n23\n24\n25\n26",
      "",
      candidate.slice(14, 26).join("\n"),
    ],
  );
  assert.deepEqual(rows().at(-1), [
    "33\n34\n35",
    "34\n35\n36",
    "",
    candidate.slice(33).join("\n"),
  ]);
  viewer.button("ファイル全体").click();
  await settle();
  assert.deepEqual(
    calls.map(([method]) => method),
    ["proposal.files", "proposal.fileDiff", "proposal.fileContent"],
  );
});

test("gap actions report unavailable context and deleted diffs have no gap actions", async (t) => {
  let deleted = false;
  const { renamedFrom: _renamedFrom, ...original } = markedFile;
  const { viewer, calls } = setup(t, (method, path) => {
    if (method === "proposal.files")
      return {
        ...files,
        files: [
          markedFile,
          {
            ...original,
            path: "src/deleted",
            status: "deleted",
            oldMode: "100755",
            newMode: "000000",
            renamedTo: markedFile.path,
          },
        ],
      };
    if (method === "proposal.fileContent")
      return {
        ...content,
        content: { withheld: true },
        size: 9 * 1024 * 1024,
        tooLarge: true,
      };
    deleted = path === "src/deleted";
    return {
      ...patch,
      path: path!,
      status: deleted ? "deleted" : "modified",
      patch: "@@ -9,4 +9,3 @@\n first\n second\n third\n-deleted\n",
    };
  });
  viewer.openViewer();
  await settle();
  const [first, second] = viewer.byClass("diff-viewer-file");
  assert.match(second!.textContent, /src\/main\.ts へ名前変更/);
  first!.click();
  await settle();
  viewer.button("8 行を表示").click();
  await settle();
  const status = viewer.byClass("diff-viewer-status")[0]!;
  assert.match(status.textContent, /変更のない行を表示できません。/);
  assert.match(status.textContent, /大きすぎるため表示しません。/);
  assert.match(status.textContent, /CLI の git diff で確認してください。/);
  second!.click();
  await settle();
  assert.equal(deleted, true);
  assert.equal(viewer.byClass("diff-viewer-reveal").length, 0);
  assert.equal(
    calls.filter(([method]) => method === "proposal.fileContent").length,
    1,
  );
});

test("file tabs cache verified replies and show truncation, masking and withholding notes", async (t) => {
  const diff: ProposalFileDiff = {
    ...patch,
    patch: { withheld: true },
    masked: true,
    truncated: true,
    crlf: true,
    invalidUtf8: true,
  };
  const { viewer, calls } = setup(t, (method) =>
    method === "proposal.files"
      ? files
      : method === "proposal.fileDiff"
        ? diff
        : content,
  );
  viewer.openViewer();
  await settle();
  viewer.byClass("diff-viewer-file")[0]!.click();
  await settle();
  const result = viewer.byClass("diff-viewer-result")[0]!;
  const status = viewer.byClass("diff-viewer-status")[0]!;
  assert.match(
    status.textContent,
    /表示を省略しました。承認は表示されていない部分にも及びます。/,
  );
  assert.match(status.textContent, /認証情報に見える部分を伏せました。/);
  assert.match(status.textContent, /改行コード CRLF/);
  assert.match(
    status.textContent,
    /UTF-8 として読めないバイトを置き換えました。/,
  );
  assert.match(
    status.textContent,
    /この内容は UI では確認できません。CLI の git diff で確認してください。/,
  );

  viewer.button("ファイル全体").click();
  await settle();
  assert.deepEqual(calls[2], [
    "proposal.fileContent",
    { id: binding.id, path: markedFile.path },
  ]);
  assert.match(status.textContent, /表示を省略しました。/);
  assert.deepEqual(
    result
      .byClass("diff-viewer-full")
      .map((row) => row.children.map((cell) => cell.textContent)),
    [
      ["1", "first"],
      ["2", "second"],
      ["3", "third"],
    ],
  );
  assert.equal(result.byClass("diff-viewer-added")[0]?.textContent, "2second");
  viewer.button("差分").click();
  await settle();
  viewer.button("ファイル全体").click();
  await settle();
  assert.equal(calls.length, 3);
});

test("the viewer rejects unbound lists, diffs and content", async (t) => {
  const hostCheck = {
    kind: "host-check" as const,
    ...binding,
    diff: { ...binding, digest: binding.diffDigest },
  };
  let first = true;
  const { viewer } = setup(
    t,
    (method) => {
      if (method === "proposal.files") {
        const diffDigest = first ? "0".repeat(64) : binding.diffDigest;
        first = false;
        return { ...files, kind: "host-check", diffDigest };
      }
      if (method === "proposal.fileDiff")
        return {
          ...patch,
          digest: "0".repeat(64),
          patch: "@@ -0,0 +1 @@\n+unbound",
        };
      return { ...content, candidate: "0".repeat(40), content: "unbound" };
    },
    hostCheck,
  );
  viewer.openViewer();
  await settle();
  const mismatch = /承認対象と一致しないため表示しません。/;
  assert.match(viewer.textContent, mismatch);
  assert.doesNotMatch(viewer.textContent, /src\/main\.ts/);
  viewer.open = false;
  viewer.dispatchEvent(new Event("toggle"));
  viewer.openViewer();
  await settle();
  viewer.byClass("diff-viewer-file")[0]!.click();
  await settle();
  assert.match(viewer.textContent, mismatch);
  assert.doesNotMatch(viewer.textContent, /unbound/);
  viewer.button("ファイル全体").click();
  await settle();
  assert.match(viewer.textContent, mismatch);
  assert.doesNotMatch(viewer.textContent, /unbound/);
});

test("a response for a previous selection leaves the current file visible", async (t) => {
  let resolveEarlier!: (result: ProposalFileDiff) => void;
  const earlier = new Promise<ProposalFileDiff>((resolve) => {
    resolveEarlier = resolve;
  });
  const { viewer } = setup(t, (method, path) => {
    if (method === "proposal.files") return files;
    if (path === markedFile.path) return earlier;
    return {
      ...patch,
      ...binaryFile,
      patch: "@@ -1 +1 @@\n-\\u0000before\n+\\u0000after\n",
      oldSize: 3,
      newSize: 5,
    };
  });
  viewer.openViewer();
  await settle();
  const [marked, binary] = viewer.byClass("diff-viewer-file");
  marked!.click();
  binary!.click();
  await settle();
  resolveEarlier({ ...patch, patch: "@@ -0,0 +1 @@\n+previous selection" });
  await settle();
  const result = viewer.byClass("diff-viewer-result")[0]!;
  assert.match(result.textContent, /バイナリ 3 B → 5 B/);
  assert.match(
    result.textContent,
    /テキストとして扱えないファイルです。差分をそのまま表示します。/,
  );
  assert.match(result.textContent, /モード 100644 → 100755/);
  assert.match(result.textContent, /\\u0000after/);
  assert.doesNotMatch(result.textContent, /previous selection/);
  assert.equal(binary!.attributes.get("aria-pressed"), "true");
});

test("failed reads show the error code and can be retried", async (t) => {
  let fail = true;
  const { viewer } = setup(t, (method) => {
    if (method === "proposal.files") return files;
    if (fail) {
      fail = false;
      throw new Error("disconnected");
    }
    return method === "proposal.fileContent"
      ? { ...content, content: "loaded", truncated: false }
      : { ...patch, patch: "@@ -0,0 +1 @@\n+loaded" };
  });
  viewer.openViewer();
  await settle();
  const row = viewer.byClass("diff-viewer-file")[0]!;
  row.click();
  await settle();
  const result = viewer.byClass("diff-viewer-result")[0]!;
  const status = viewer.byClass("diff-viewer-status")[0]!;
  assert.equal(status.textContent, "読み込めませんでした\ndisconnected");
  row.click();
  await settle();
  assert.match(result.textContent, /loaded/);
});

test("failed context reads retain the diff's truncation notice", async (t) => {
  const { viewer } = setup(t, (method) => {
    if (method === "proposal.files") return files;
    if (method === "proposal.fileContent") throw new Error("disconnected");
    return {
      ...patch,
      status: "modified",
      patch: "@@ -3 +3 @@\n-old\n+new\n",
      truncated: true,
    };
  });
  viewer.openViewer();
  await settle();
  viewer.byClass("diff-viewer-file")[0]!.click();
  await settle();
  viewer.button("2 行を表示").click();
  await settle();
  const status = viewer.byClass("diff-viewer-status")[0]!;
  assert.match(status.textContent, /読み込めませんでした\ndisconnected/);
  assert.match(status.textContent, /表示を省略しました。/);
});

for (const [label, probe] of [
  ["masked", { content: "［伏せ字］\nsecond\nthird\n", masked: true }],
  ["truncated", { content: "first\nsecond\nthird\n", truncated: true }],
  ["withheld", { content: { withheld: true } }],
  [
    "too large",
    { content: { withheld: true }, tooLarge: true, size: 9 * 1024 * 1024 },
  ],
] as const) {
  test(`the trailing gap stays hidden when probed content is ${label}`, async (t) => {
    const { viewer, calls } = setup(t, (method) => {
      if (method === "proposal.files") return files;
      if (method === "proposal.fileContent")
        return { ...content, status: "modified", truncated: false, ...probe };
      return {
        ...patch,
        status: "modified",
        patch: "@@ -1 +1 @@\n-old\n+first\n",
      };
    });
    viewer.openViewer();
    await settle();
    viewer.byClass("diff-viewer-file")[0]!.click();
    await settle();
    assert.ok(calls.some(([method]) => method === "proposal.fileContent"));
    assert.doesNotMatch(viewer.textContent, /残りを表示/);
  });
}

test("escaped paths and executable additions are marked in the row and both views", async (t) => {
  const path = "src/main\\u3164.ts";
  const { viewer } = setup(t, (method) => {
    if (method === "proposal.files")
      return { ...files, files: [{ ...markedFile, path, escapedPath: true }] };
    if (method === "proposal.fileContent") return { ...content, path };
    return { ...patch, path, patch: "@@ -0,0 +1 @@\n+first\n" };
  });
  viewer.openViewer();
  await settle();
  const row = viewer.byClass("diff-viewer-file")[0]!;
  const detail = viewer.byClass("diff-viewer-result")[0]!;
  function assertChips(element: TestElement) {
    const chips = element.byClass("chip");
    assert.ok(chips.some((chip) => chip.textContent === "特殊文字を表記"));
    assert.ok(
      chips.some(
        (chip) =>
          chip.textContent === "実行可能" && chip.className === "chip caution",
      ),
    );
  }
  assertChips(row);
  row.click();
  await settle();
  assertChips(detail);
  viewer.button("ファイル全体").click();
  await settle();
  assertChips(detail);
});

test("stacked file selection scrolls the tabs and labels symlinks", async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "getComputedStyle",
  );
  let stacked = false;
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: (layout: TestElement) => {
      assert.equal(layout.className, "diff-viewer-layout");
      return {
        getPropertyValue(name: string) {
          assert.equal(name, "--diff-viewer-stacked");
          return stacked ? "1" : "";
        },
      };
    },
  });
  t.after(() => {
    if (descriptor)
      Object.defineProperty(globalThis, "getComputedStyle", descriptor);
    else Reflect.deleteProperty(globalThis, "getComputedStyle");
  });
  const link = { ...markedFile, symlink: true, newMode: "120000" };
  const { viewer } = setup(t, (method) =>
    method === "proposal.files"
      ? { ...files, files: [link] }
      : {
          ...patch,
          newMode: link.newMode,
          symlink: true,
          patch: "",
          newTarget: "target",
        },
  );
  const tabs = viewer.byClass("diff-viewer-tabs")[0]!;
  const scrolls: ScrollIntoViewOptions[] = [];
  Object.assign(tabs, {
    scrollIntoView: (options: ScrollIntoViewOptions) => scrolls.push(options),
  });
  viewer.openViewer();
  await settle();
  const row = viewer.byClass("diff-viewer-file")[0]!;
  assert.match(row.textContent, /シンボリックリンク/);
  row.click();
  await settle();
  assert.deepEqual(scrolls, []);
  stacked = true;
  row.click();
  await settle();
  assert.deepEqual(scrolls, [{ block: "nearest" }]);
});

test("diff styles isolate source direction and size both line-number layouts", async () => {
  const css = await readFile(
    new URL("../src/operator-ui/web/app.css", import.meta.url),
    "utf8",
  );
  assert.match(
    css,
    /\.diff-viewer-code code,\s+\.diff-viewer-path,[^{}]*\{[^}]*direction: ltr;[^}]*unicode-bidi: isolate;/,
  );
  assert.match(
    css,
    /\.diff-viewer-line,\s+\.diff-viewer-full\s*\{[^}]*grid-template-columns: 6ch 6ch 1ch 1fr;/,
  );
  assert.match(
    css,
    /\.diff-viewer-full\s*\{[^}]*grid-template-columns: 6ch 1fr;/,
  );
  assert.match(
    css,
    /\.diff-viewer\s*\{[^}]*container: diff-viewer \/ inline-size;/,
  );
  assert.match(
    css,
    /@container diff-viewer \(width < 720px\)\s*\{\s*\.diff-viewer-layout\s*\{[^}]*--diff-viewer-stacked: 1;[^}]*grid-template-columns: minmax\(0, 1fr\);/,
  );
});
