import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePlannerQuestionAnswer } from "../src/local-orchestrator/question-schema.ts";

const answer = {
  kind: "answer",
  text: "Follow the guide.",
  basis: "repo-doc",
  citations: ["docs/guide.md:2"],
};

test("Planner answer parser rejects control characters in citations", () => {
  assert.deepEqual(parsePlannerQuestionAnswer(answer), answer);
  for (const character of ["\u0000", "\n", "\u200b", "\u2028"])
    assert.equal(
      parsePlannerQuestionAnswer({
        ...answer,
        citations: [`docs/${character}guide.md`],
      }),
      undefined,
    );
});

test("Planner answer parser rejects duplicate citations", () => {
  assert.equal(
    parsePlannerQuestionAnswer({
      ...answer,
      citations: [...answer.citations, ...answer.citations],
    }),
    undefined,
  );
});

test("Planner escalation rejects a basis or citations and accepts null fields", () => {
  const escalation = { kind: "escalate", text: "The guide is ambiguous." };
  assert.deepEqual(parsePlannerQuestionAnswer(escalation), escalation);
  assert.deepEqual(
    parsePlannerQuestionAnswer({ ...escalation, basis: null, citations: null }),
    escalation,
  );
  assert.equal(
    parsePlannerQuestionAnswer({ ...escalation, basis: answer.basis }),
    undefined,
  );
  assert.equal(
    parsePlannerQuestionAnswer({ ...escalation, citations: answer.citations }),
    undefined,
  );
});

test("Planner answer parser caps JSON-encoded text at 3072 bytes", () => {
  const text = '"'.repeat(1535);
  assert.deepEqual(parsePlannerQuestionAnswer({ ...answer, text }), {
    ...answer,
    text,
  });
  assert.equal(
    parsePlannerQuestionAnswer({ ...answer, text: text + "a" }),
    undefined,
  );
});
