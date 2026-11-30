import assert from "node:assert/strict";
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
    /src\/main\.ts名前変更 src\/old\.ts →追加範囲外要確認\+2−1/,
  );
  assert.match(rows[1]!.textContent, /image\.png変更バイナリ/);
  assert.match(rows[2]!.textContent, /表示できません/);
  assert.equal(rows[2]!.disabled, true);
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

test("unified hunks render line numbers, signs and markup as text, and reveal context in place", async (t) => {
  const payload = "<img src=x onerror=alert(1)>";
  const diff: ProposalFileDiff = {
    ...patch,
    patch: [
      "@@ -10,3 +10,4 @@ context",
      " context",
      "-old",
      "+new",
      "+" + payload,
      " tail",
      "\\ No newline at end of file",
      "@@ -30,9 +31,9 @@",
      ...Array.from({ length: 9 }, (_, index) => ` context-${index + 1}`),
      "",
    ].join("\n"),
  };
  const { viewer, calls } = setup(t, (method) =>
    method === "proposal.files" ? files : diff,
  );
  viewer.openViewer();
  await settle();
  viewer.byClass("diff-viewer-file")[0]!.click();
  assert.match(
    viewer.byClass("diff-viewer-result")[0]!.textContent,
    /読み込み中/,
  );
  await settle();

  assert.deepEqual(calls[1], [
    "proposal.fileDiff",
    { id: binding.id, path: markedFile.path },
  ]);
  assert.deepEqual(
    viewer.byClass("diff-viewer-hunk").map((node) => node.textContent),
    ["@@ -10,3 +10,4 @@ context", "@@ -30,9 +31,9 @@"],
  );
  const lines = viewer.byClass("diff-viewer-line");
  assert.deepEqual(
    lines
      .slice(0, 5)
      .map((row) => row.children.map((cell) => cell.textContent)),
    [
      ["10", "10", " ", "context"],
      ["11", "", "-", "old"],
      ["", "11", "+", "new"],
      ["", "12", "+", payload],
      ["12", "13", " ", "tail"],
    ],
  );
  assert.deepEqual(viewer.byClass("diff-viewer-added"), [lines[2], lines[3]]);
  assert.deepEqual(viewer.byClass("diff-viewer-removed"), [lines[1]]);
  assert.equal(
    viewer.byClass("diff-viewer-line-meta")[0]?.textContent,
    "\\ No newline at end of file",
  );
  assert.equal(viewer.findAll(({ tag }) => tag === "img").length, 0);
  assert.doesNotMatch(viewer.textContent, /context-4/);
  viewer.button("3 行を表示").click();
  assert.match(viewer.textContent, /context-4.*context-5.*context-6/);
  assert.equal(calls.length, 2);
});

test("file tabs cache verified replies and show truncation, masking and withholding notes", async (t) => {
  const diff: ProposalFileDiff = {
    ...patch,
    patch: { withheld: true },
    masked: true,
    truncated: true,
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
  assert.match(
    result.textContent,
    /表示を省略しました。承認は表示されていない部分にも及びます。/,
  );
  assert.match(result.textContent, /認証情報に見える部分を伏せました。/);
  assert.match(
    result.textContent,
    /認証情報に見える内容を含むため表示しません。/,
  );

  viewer.button("ファイル全体").click();
  await settle();
  assert.deepEqual(calls[2], [
    "proposal.fileContent",
    { id: binding.id, path: markedFile.path },
  ]);
  assert.match(result.textContent, /表示を省略しました。/);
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
  const hostCheck = { kind: "host-check" as const, ...binding, diff: binding };
  let first = true;
  const { viewer } = setup(
    t,
    (method) => {
      if (method === "proposal.files") {
        const base = first ? "0".repeat(40) : binding.base;
        first = false;
        return { ...files, kind: "host-check", base };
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
      path: binaryFile.path,
      binary: true,
      patch: null,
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
    return { ...patch, patch: "@@ -0,0 +1 @@\n+loaded" };
  });
  viewer.openViewer();
  await settle();
  const row = viewer.byClass("diff-viewer-file")[0]!;
  row.click();
  await settle();
  const result = viewer.byClass("diff-viewer-result")[0]!;
  assert.match(result.textContent, /読み込めませんでした/);
  assert.deepEqual(
    result.byClass("meta").map((node) => node.textContent),
    ["disconnected"],
  );
  row.click();
  await settle();
  assert.match(result.textContent, /loaded/);
});
