import assert from "node:assert/strict";
import test from "node:test";
import { effectTitleIssues } from "../src/local-orchestrator/effect-title.ts";

test("effect titles flag bare document and line references", () => {
  for (const title of [
    "ADR 0014",
    "行 42",
    "L4",
    "ADR 0014 L4",
    "ADR 0013 規則 84〜85",
    "ＡＤＲ ００１４：Ｌ４",
  ]) {
    assert.deepEqual(effectTitleIssues(title), ["reference-only"], title);
  }
  for (const title of [
    "監査の記録から本文を外す",
    "未確認件数と上限の比べ方",
    "行 42 の監査項目",
    "ADR 0014 audit changes",
  ]) {
    assert.deepEqual(effectTitleIssues(title), [], title);
  }
});

test("effect title length follows the display language and counts Unicode characters", () => {
  for (const [language, character, limit] of [
    ["ja", "𠮷", 20],
    ["en", "a", 40],
  ] as const) {
    assert.deepEqual(effectTitleIssues(character.repeat(limit), language), []);
    assert.deepEqual(effectTitleIssues(character.repeat(limit + 1), language), [
      "too-long",
    ]);
    assert.deepEqual(effectTitleIssues(character.repeat(limit + 1)), [
      "too-long",
    ]);
  }
  assert.deepEqual(effectTitleIssues("a".repeat(21), "ja"), ["too-long"]);
  assert.deepEqual(effectTitleIssues("字".repeat(21), "en"), []);
  assert.deepEqual(effectTitleIssues("ADR " + "1".repeat(41)), [
    "reference-only",
    "too-long",
  ]);
});
