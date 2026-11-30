import assert from "node:assert/strict";
import { test } from "node:test";
import { findSupersedeContradictions } from "../src/local-orchestrator/supersede-contradictions.ts";

test("supersede flags all three instructions left over from G15", () => {
  const path = "package.json";
  const description = "package.json の scripts は変えません";
  const acceptance = [
    "package.json の scripts を変えずに検証できる",
    "変更は spec/quint/ の中だけにある",
  ];
  assert.deepEqual(
    findSupersedeContradictions(
      { description: ` \r\n  ${description} \r\n`, acceptance },
      [path],
    ),
    [
      { field: "description", line: description, path },
      { field: "acceptance", index: 0, line: acceptance[0], path },
      { field: "acceptance", index: 1, line: acceptance[1], path },
    ],
  );
  assert.deepEqual(
    findSupersedeContradictions({ description, acceptance }, [
      "spec/quint/x.qnt",
    ]),
    [],
  );
});

test("supersede recognizes English restrictions, directory scopes, and normalized path mentions", () => {
  const description = [
    "Do not change package.json",
    "must not modify src/",
    "out of scope: package.json",
    "Changes only under spec/",
    "src/ は触らない",
    "ＳＲＣ/ｎｅｗ.ｔｓ は変えない",
    "Don't change src/nested",
  ];
  const added = ["src/nested/new.ts", "package.json", "src/new.ts"];
  assert.deepEqual(
    findSupersedeContradictions(
      { description: description.join("\n"), acceptance: [] },
      [...added, "spec/example.qnt"],
    ).map(({ line, path }) => [line, path]),
    [
      [description[0], added[1]],
      [description[1], added[0]],
      [description[1], added[2]],
      [description[2], added[1]],
      ...added.map((path) => [description[3], path]),
      [description[4], added[0]],
      [description[4], added[2]],
      [description[5], added[2]],
      [description[6], added[0]],
    ],
  );
});

test("supersede ignores unrelated instructions and partial path tokens", () => {
  const description = [
    "Run only the quint tests",
    "Tests pass only in CI",
    "README.md は変えない",
    "Do not change data.ts",
    "Do not change a.tsx",
    "Do not change src/a.ts/child",
    "Do not change src/sibling.ts",
  ].join("\n");
  assert.deepEqual(
    findSupersedeContradictions({ description, acceptance: [] }, [
      "package.json",
      "src/a.ts",
    ]),
    [],
  );
});

test("supersede treats 以外は変えない as allowing the listed paths", () => {
  const line = "変更は README.md、src/ 以外は変えない";
  const path = "package.json";
  assert.deepEqual(
    findSupersedeContradictions(
      { description: line, acceptance: ["Changes only in README.md."] },
      ["Readme.md", "src/a.ts", path],
    ),
    [
      { field: "description", line, path },
      {
        field: "acceptance",
        index: 0,
        line: "Changes only in README.md.",
        path: "src/a.ts",
      },
      {
        field: "acceptance",
        index: 0,
        line: "Changes only in README.md.",
        path,
      },
    ],
  );
});

test("supersede deduplicates identical warnings and caps results in input order", () => {
  const line = "Changes only under spec/";
  const paths = Array.from({ length: 30 }, (_, i) => `src/${i}.ts`);
  assert.deepEqual(
    findSupersedeContradictions(
      { description: `${line}\n  ${line}`, acceptance: ["\n" + line, line] },
      [paths[0]!, ...paths],
    ),
    [
      ...paths.map((path) => ({ field: "description", line, path })),
      ...paths
        .slice(0, 2)
        .map((path) => ({ field: "acceptance", index: 0, line, path })),
    ],
  );
});

test("supersede matches each Japanese pattern alone and keeps the acceptance index", () => {
  const acceptance = [
    "テストが通る",
    "package.json は範囲外",
    "変更は spec/ の中だけ",
    "変更が spec/ だけにある",
  ];
  assert.deepEqual(
    findSupersedeContradictions({ description: "説明", acceptance }, [
      "package.json",
      "spec/a.qnt",
    ]),
    [
      {
        field: "acceptance",
        index: 1,
        line: acceptance[1],
        path: "package.json",
      },
      {
        field: "acceptance",
        index: 2,
        line: acceptance[2],
        path: "package.json",
      },
      {
        field: "acceptance",
        index: 3,
        line: acceptance[3],
        path: "package.json",
      },
    ],
  );
});

test("supersede flags paths outside an allow list, not the allowed ones", () => {
  const lines = [
    "src/ 以外は変えません",
    "src/ 以外を触らない",
    "Changes only under src/; do not change anything else",
    "変更は spec/quint の中だけにある",
    "Changes only in ./spec/quint/",
  ];
  assert.deepEqual(
    findSupersedeContradictions(
      { description: lines.join("\n"), acceptance: [] },
      ["src/a.ts", "spec/quint/x.qnt", "package.json"],
    ).map(({ line, path }) => [line, path]),
    [
      [lines[0], "spec/quint/x.qnt"],
      [lines[0], "package.json"],
      [lines[1], "spec/quint/x.qnt"],
      [lines[1], "package.json"],
      [lines[2], "spec/quint/x.qnt"],
      [lines[2], "package.json"],
      [lines[3], "src/a.ts"],
      [lines[3], "package.json"],
      [lines[4], "src/a.ts"],
      [lines[4], "package.json"],
    ],
  );
});

test("supersede ignores extensions and bare top-level words, and accepts a curly apostrophe", () => {
  assert.deepEqual(
    findSupersedeContradictions(
      {
        description: [
          "Do not change package.json.bak",
          "Do not change the test expectations",
          "Don’t change test/",
        ].join("\n"),
        acceptance: [],
      },
      ["package.json", "test/x.test.ts"],
    ).map(({ line, path }) => [line, path]),
    [["Don’t change test/", "test/x.test.ts"]],
  );
});
