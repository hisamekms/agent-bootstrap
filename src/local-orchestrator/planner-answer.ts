import {
  arrayField,
  containsCredential,
  enumField,
  explainMismatch,
  objectField,
  stringField,
  toTransportSchema,
} from "./policy-answer-schema.ts";
import type { AnswerValue } from "./policy-answer-schema.ts";

export const PLANNER_ANSWER_LIMITS = {
  idCharacters: 256,
  titleCharacters: 256,
  textCharacters: 4096,
  tasks: 16,
  remaining: 64,
  acceptance: 32,
} as const;

const id = stringField(PLANNER_ANSWER_LIMITS.idCharacters);
const text = stringField(PLANNER_ANSWER_LIMITS.textCharacters);
const title = stringField(PLANNER_ANSWER_LIMITS.titleCharacters);
const acceptance = arrayField(text, PLANNER_ANSWER_LIMITS.acceptance, 1);
const contextFields = {
  readNoteVersion: {
    type: "integer",
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
  },
  triggerEventId: id,
} as const;

const pacing = {
  anyOf: [
    objectField({ kind: enumField("start") }),
    objectField({ kind: enumField("wait"), goalId: id, taskId: id }),
    objectField({ kind: enumField("start-with-caution"), note: text }),
  ],
} as const;

const task = objectField({
  title,
  description: text,
  acceptance,
  predictedPaths: arrayField(stringField(1024), 128),
  pacing,
  overlap: enumField("high", "mid", "low"),
  impact: text,
  adoptedHandoffIds: arrayField(id, 32),
  rationale: text,
});

const evidence = objectField({
  criterionId: id,
  refs: arrayField(
    objectField({
      kind: enumField("merged-pr", "check-run", "human-decision"),
      id,
    }),
    32,
    1,
  ),
});

export const plannerAnswerSchema = objectField({
  ...contextFields,
  decision: {
    anyOf: [
      objectField({
        kind: enumField("next"),
        tasks: arrayField(task, PLANNER_ANSWER_LIMITS.tasks),
        remaining: arrayField(title, PLANNER_ANSWER_LIMITS.remaining),
      }),
      objectField({
        kind: enumField("complete"),
        evidence: arrayField(evidence, 64, 1),
      }),
      objectField({ kind: enumField("propose-decision"), text }),
      objectField({ kind: enumField("answer"), questionId: id, answer: text }),
      objectField({
        kind: enumField("escalate"),
        questionId: id,
        reason: text,
      }),
      objectField({
        kind: enumField("withdraw-and-next"),
        taskId: id,
        tasks: arrayField(task, PLANNER_ANSWER_LIMITS.tasks, 1),
        remaining: arrayField(title, PLANNER_ANSWER_LIMITS.remaining),
      }),
    ],
  },
});

/** Pass this schema to `--json-schema`. The host parser always enforces the full bounds. */
export const plannerAnswerTransportSchema =
  toTransportSchema(plannerAnswerSchema);

type PlannerAnswerEnvelope = AnswerValue<typeof plannerAnswerSchema>;
/** The validated decision with its context fields available directly to callers. */
export type PlannerAnswer = Omit<PlannerAnswerEnvelope, "decision"> &
  PlannerAnswerEnvelope["decision"];
export type PacingAnswer = AnswerValue<typeof pacing>;
export type PlannerAnswerError =
  | "invalid-json"
  | "invalid-answer"
  | "duplicate-criterion"
  | "criterion-coverage"
  | "unavailable-handoff"
  | "already-adopted-handoff"
  | "duplicate-handoff"
  | "credential-leak";

export interface PlannerAnswerContext {
  /**
   * Host credential screen (recommended). It runs on the raw text before the
   * size check and parse, then on every decoded string; a hit is reported as
   * `credential-leak` without the matching text.
   */
  readonly scan?: (text: string) => boolean;
  readonly criterionIds: readonly string[];
  readonly handoffs: {
    readonly available: readonly string[];
    readonly alreadyAdopted: readonly string[];
  };
}

/** Check the answer against the host's pinned Goal criteria and handoff state. */
export function parsePlannerAnswer(
  input: unknown,
  context: PlannerAnswerContext,
):
  | { readonly ok: true; readonly answer: PlannerAnswer }
  | {
      readonly ok: false;
      readonly error: PlannerAnswerError;
      readonly field?: string;
      readonly rule?: string;
    } {
  const { scan } = context;
  let value = input;
  if (typeof input === "string") {
    if (scan?.(input)) return { ok: false, error: "credential-leak" };
    // Bound the raw transport independently of the decoded field limits.
    if (Buffer.byteLength(input) > 1024 * 1024)
      return { ok: false, error: "invalid-answer" };
    try {
      value = JSON.parse(input);
    } catch {
      return { ok: false, error: "invalid-json" };
    }
  }
  if (scan && containsCredential(value, scan))
    return { ok: false, error: "credential-leak" };
  const mismatch = explainMismatch(plannerAnswerSchema, value);
  if (mismatch)
    return {
      ok: false,
      error: "invalid-answer",
      field: mismatch.path,
      rule: mismatch.rule,
    };
  const { decision, ...metadata } = value as PlannerAnswerEnvelope;
  if (decision.kind === "complete") {
    const covered = new Set(
      decision.evidence.map(({ criterionId }) => criterionId),
    );
    if (covered.size !== decision.evidence.length)
      return { ok: false, error: "duplicate-criterion" };
    const expected = new Set(context.criterionIds);
    if (
      covered.size !== expected.size ||
      [...covered].some((id) => !expected.has(id))
    ) {
      return { ok: false, error: "criterion-coverage" };
    }
  }
  if (decision.kind === "next" || decision.kind === "withdraw-and-next") {
    const available = new Set(context.handoffs.available);
    const alreadyAdopted = new Set(context.handoffs.alreadyAdopted);
    const adopted = new Set<string>();
    for (const { adoptedHandoffIds } of decision.tasks) {
      for (const id of adoptedHandoffIds) {
        if (alreadyAdopted.has(id))
          return { ok: false, error: "already-adopted-handoff" };
        if (!available.has(id))
          return { ok: false, error: "unavailable-handoff" };
        if (adopted.has(id)) return { ok: false, error: "duplicate-handoff" };
        adopted.add(id);
      }
    }
  }
  return { ok: true, answer: { ...metadata, ...decision } };
}
