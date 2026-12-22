import assert from "node:assert/strict";
import test from "node:test";
import { ClaudeRunError } from "../src/local-orchestrator/claude-errors.ts";
import type {
  GoalNote,
  GoalNoteProvenance,
} from "../src/local-orchestrator/goal-note.ts";
import {
  requestsExcludedScope,
  screenedScopeRequest,
  validateScopeRequest,
} from "../src/local-orchestrator/scope-request.ts";

function noteWithDecision(text: string, canonical = true): GoalNote {
  const provenance: GoalNoteProvenance = {
    writer: canonical ? "human" : "planner",
    trust: canonical ? "canonical" : "ai-judgment",
    sourceRecordId: "decision",
    executionId: null,
    taskId: null,
    timestampMs: 0,
  };
  return {
    goalId: "goal",
    version: 1,
    digest: "a".repeat(64),
    sections: {
      "purpose-acceptance": [],
      decisions: [{ text, provenance, change: "scope", sources: [] }],
      qa: [],
      "plan-rationale": [],
      "findings-handoff": [],
      "settled-review-findings": [],
    },
  };
}

test("recognizes explicit exclusions in headings, lists, and sentences", () => {
  for (const text of [
    "## 範囲外\n\n- 署名\n- 監査",
    "範囲外:\n1. 監査\n2. 署名",
    "署名・監査・ハッシュは範囲外（別の Goal で扱う）",
    "署名は範囲外（別の Goal で扱う。実施時期は未定）。",
    "署名は範囲外とします。",
    "署名の変更は範囲外",
    "  - 署名の修正は対象外です (separate Goal)",
    "Out of scope: signature",
  ]) {
    assert.equal(
      requestsExcludedScope(noteWithDecision(text), {
        paths: ["src/signature.ts"],
        reason: "Required by the Task",
      }),
      true,
      text,
    );
  }
  for (const text of [
    "範囲外：`src/audit/`",
    "範囲外：`src/audit/`（別の Goal で扱う）",
    "### 対象外\n- `src/audit/**`",
  ]) {
    const note = noteWithDecision(text);
    assert.equal(
      requestsExcludedScope(note, {
        paths: ["src/audit/events.ts"],
        reason: "",
      }),
      true,
      text,
    );
    assert.equal(
      requestsExcludedScope(note, {
        paths: ["src/auditing/events.ts"],
        reason: "",
      }),
      false,
      text,
    );
  }
});

test("does not infer exclusions from nearby lists, negations, or Planner text", () => {
  const request = { paths: ["src/signature.ts"], reason: "" };
  for (const text of [
    "## 範囲外\n- 監査\n\n## 範囲内\n- 署名",
    "範囲外:\n- 監査\n\n実装する項目\n- 署名",
    "署名の変更は範囲外ではありません。",
    "署名は範囲外ですか。",
  ]) {
    assert.equal(
      requestsExcludedScope(noteWithDecision(text), request),
      false,
      text,
    );
  }
  assert.equal(
    requestsExcludedScope(noteWithDecision("署名は範囲外", false), request),
    false,
  );
});

test("matches coordinated areas, phrases in reasons, and camel-case paths", () => {
  for (const [text, path, reason] of [
    ["署名と監査は範囲外", "src/signature.ts", ""],
    ["署名や監査は範囲外", "src/audit.ts", ""],
    ["署名および監査は範囲外", "src/signature.ts", ""],
    ["署名及び監査は範囲外", "src/audit.ts", ""],
    ["署名/監査は範囲外", "src/audit.ts", ""],
    ["Out of scope: signature / audit", "src/audit.ts", ""],
    [
      "ワークフローは範囲外",
      "src/update.ts",
      "ワークフローも編集する必要があります",
    ],
    ["サーバーは範囲外", "src/update.ts", "サーバーの変更が必要です"],
    ["公開 API は範囲外", "src/update.ts", "公開 api にフィールドを追加します"],
    ["依存関係の更新は範囲外", "src/update.ts", "依存関係の更新が必要です"],
    [
      "Out of scope: release workflow",
      "src/update.ts",
      "Update the Release Workflow",
    ],
    [
      "Out of scope: release workflow",
      "src/update.ts",
      "Update releaseWorkflow",
    ],
    ["監査は範囲外", "src/auditLog.ts", ""],
    ["監査は範囲外", "src/update.ts", "UpdateAuditLog is affected"],
  ] as const) {
    assert.equal(
      requestsExcludedScope(noteWithDecision(text), { paths: [path], reason }),
      true,
      `${text} · ${path} · ${reason}`,
    );
  }
  for (const [text, path, reason] of [
    ["監査は範囲外", "src/auditing.ts", "The auditing feature is affected"],
    ["Out of scope: `src/audit/`", "src/note.ts", "Update another file"],
    ["範囲外: src/audit/", "src/auditing/events.ts", ""],
    ["範囲外: `src/署名/監査/`", "src/signature.ts", ""],
    ["ワークフローは範囲外", "src/update.ts", "UI を変更する必要があります"],
    [
      "Out of scope: release workflow",
      "src/update.ts",
      "Update the testing workflow",
    ],
  ] as const) {
    assert.equal(
      requestsExcludedScope(noteWithDecision(text), { paths: [path], reason }),
      false,
      `${text} · ${path} · ${reason}`,
    );
  }
});

test("empty scope exclusion markers do not match the request reason", () => {
  for (const marker of ["なし", "-"]) {
    assert.equal(
      requestsExcludedScope(noteWithDecision(`範囲外: ${marker}`), {
        paths: ["src/audit.ts"],
        reason: "変更なし - 依頼先の確認が必要です。",
      }),
      false,
    );
  }
});

const outcome = "needs-scope";
const token = "sk-ant-" + "a".repeat(40);
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const check = (paths: unknown, reason = "Need this file", extra = {}) =>
  validateScopeRequest(
    encode({ outcome, paths, reason, ...extra }),
    ["src/"],
    ["directory/file.ts"],
  );

for (const kind of [
  "built-in credential",
  "additional credential",
  "wrong byte count",
] as const) {
  test(`screened scope reason rejects ${kind}`, async () => {
    const reason = kind === "built-in credential" ? token : "Fixture reason";
    const bytes = Buffer.from(reason);
    const evidence = {
      paths: ["docs/next.md"],
      reasonDigest: "a".repeat(64),
      reasonBytes: bytes.byteLength + Number(kind === "wrong byte count"),
    };
    const scan = async (...sources: (string | Uint8Array)[]) => {
      if (kind === "additional credential" && sources.includes(reason))
        throw new ClaudeRunError("credential-leak");
    };
    await assert.rejects(
      screenedScopeRequest(evidence, async () => bytes, scan),
      kind === "wrong byte count"
        ? { message: "scope-note-size" }
        : { code: "credential-leak" },
    );
  });
}

test("accepts one to eight exact files, dropping entries already in scope", async () => {
  assert.deepEqual(await check(["outside.ts", "src/in.ts"]), {
    status: "valid",
    paths: ["outside.ts"],
    reason: "Need this file",
  });
  const paths = Array.from({ length: 8 }, (_, index) => `dir/${index}.ts`);
  assert.deepEqual(await check(paths), {
    status: "valid",
    paths,
    reason: "Need this file",
  });
  assert.deepEqual(await check(["outside.ts"], "😀".repeat(500)), {
    status: "valid",
    paths: ["outside.ts"],
    reason: "😀".repeat(500),
  });
});

test("rejects too many or invalid paths, directories, and requests already in scope", async () => {
  for (const paths of [
    [],
    Array.from({ length: 9 }, (_, index) => `${index}.ts`),
    [".git/config"],
    ["a/.GIT/x"],
    ["a:b"],
    ["dir/"],
    [" outside.ts"],
    ["a\u202eb.ts"],
    ["a\u2028b.ts"],
    ["x/../outside.ts"],
    ["a.ts", "A.ts"],
    ["é.ts", "e\u0301.ts"],
    [true],
  ]) {
    assert.deepEqual(await check(paths), {
      status: "invalid",
      cause: "invalid-paths",
    });
  }
  assert.deepEqual(await check(["directory"]), {
    status: "invalid",
    cause: "directory-path",
  });
  assert.deepEqual(await check(["src/in.ts"]), {
    status: "invalid",
    cause: "all-in-scope",
  });
});

test("rejects malformed JSON, UTF-8, envelopes, and reasons", async () => {
  for (const bytes of [Buffer.from("{"), Buffer.from([0xff])]) {
    assert.deepEqual(await validateScopeRequest(bytes, [], []), {
      status: "invalid",
      cause: "invalid-json",
    });
  }
  for (const extra of [{ outcome: "wrong" }, { extra: "value" }]) {
    assert.deepEqual(await check(["outside.ts"], "reason", extra), {
      status: "invalid",
      cause: "invalid-shape",
    });
  }
  for (const reason of ["😀".repeat(501), "bad\0reason"]) {
    assert.deepEqual(await check(["outside.ts"], reason), {
      status: "invalid",
      cause: "invalid-reason",
    });
  }
});

test("rejects credentials in paths and masks credentials in normalized reasons", async () => {
  for (const path of [`outside/${token}`, `src/${token}`]) {
    assert.deepEqual(await check(["outside.ts", path]), {
      status: "invalid",
      cause: "credential",
    });
  }
  assert.deepEqual(await check(["outside.ts"], `Reason\r\n${token} \ud800`), {
    status: "valid",
    paths: ["outside.ts"],
    reason: "Reason\n［伏せ字］ �",
  });
});
