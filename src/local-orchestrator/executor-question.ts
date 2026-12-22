import { randomUUID } from "node:crypto";
import { readGoalNote, writeGoalNote } from "./goal-planning-store.ts";
import {
  sliceForActor,
  type GoalNote,
  type GoalNoteProvenance,
} from "./goal-note.ts";
import { contentDigest } from "./model.ts";
import type {
  ExecutorQuestion,
  ExecutorQuestionRejection,
  PlannerQuestionGrounding,
} from "./question-schema.ts";
import type { RecoveryCause } from "./stop-reasons.ts";
import type { Connection } from "./store.ts";
import {
  transitionV2Task,
  type V2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

export type CapturedQuestion =
  ExecutorQuestion | "scan-incomplete" | "invalid-question";

type QuestionReason =
  | "scan-incomplete"
  | "invalid-question"
  | "repeated-question"
  | "planner-failed"
  | "invalid-answer"
  | "planner-escalated"
  | "planner-context-changed"
  | "planner-interrupted"
  | "planner-task-budget"
  | "planner-specification-limit"
  | Exclude<ExecutorQuestion["kind"], "routine">;

type QuestionRecord = {
  id: string;
  attempt: number;
  question: ExecutorQuestion | null;
  cause: RecoveryCause | null;
  reason: QuestionReason | null;
  executionId: string | null;
};

type QuestionEvent = {
  eventId: string;
  kind:
    | "task.question-asked"
    | "task.question-planner-started"
    | "task.question-escalated"
    | "task.question-answered";
  at: string;
  data: string;
};

export const plannerQuestionCandidateCategory = "planner-answered-question";

export type RecordedPlannerQuestionAnswer = PlannerQuestionGrounding & {
  id: string;
  questionText: string;
  text: string;
};

export function plannerQuestionAnswers(db: Connection, taskId: string) {
  return db
    .query<{ id: string; text: string; evidence: string }>(
      `SELECT json_extract(a.data, '$.id') AS id,
              json_extract(a.data, '$.text') AS text, g.data AS evidence
       FROM events a JOIN events g ON g.id = json_extract(a.data, '$.grayId')
       WHERE a.subject_kind = 'task' AND a.subject_id = ?
         AND a.kind = 'task.question-answered' AND g.kind = 'policy.gray-allowed'
       ORDER BY a.rowid`,
    )
    .all(taskId)
    .map(({ id, text, evidence }): RecordedPlannerQuestionAnswer => {
      const { questionText, basis, citations } = JSON.parse(evidence) as Omit<
        RecordedPlannerQuestionAnswer,
        "id" | "text"
      >;
      return { id, text, questionText, basis, citations };
    });
}

export function validPlannerQuestionCitations(
  note: GoalNote,
  { basis, citations }: PlannerQuestionGrounding,
  repositoryCitations: readonly string[],
) {
  const records = sliceForActor(note, "planner").records;
  return citations.every((citation) => {
    const matching = records.filter(
      ({ entry }) => entry.provenance.sourceRecordId === citation,
    );
    if (basis !== "acceptance-criteria" && basis !== "goal-note")
      return matching.length === 0 && repositoryCitations.includes(citation);
    return (
      matching.length > 0 &&
      matching.every(({ section, entry }) => {
        if (basis === "acceptance-criteria" && section !== "purpose-acceptance")
          return false;
        if ("provisional" in entry && entry.provisional) return false;
        const { writer, trust } = entry.provenance;
        return (
          (writer === "human" && trust === "canonical") ||
          (section === "host-records" &&
            writer === "conductor" &&
            trust === "host-record")
        );
      })
    );
  });
}

function questionReason(
  db: Connection,
  taskId: string,
  question: ExecutorQuestion,
  repeated: boolean,
): QuestionReason | null {
  const { kind } = question;
  if (kind === "approval" || kind === "host-check" || kind === "secrets")
    return kind;
  if (repeated) return "repeated-question";
  const third = db
    .query(
      `SELECT 1 FROM events WHERE subject_kind = 'task' AND subject_id = ?
     AND kind = 'task.question-answered' AND json_extract(data, '$.writer') = 'planner'
     LIMIT 1 OFFSET 2`,
    )
    .get(taskId);
  return third ? "planner-specification-limit" : null;
}

export function saveExecutorQuestion(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  captured: CapturedQuestion,
  executionId?: string,
  rejected = false,
) {
  const question = typeof captured === "string" ? null : captured;
  const cause = question && {
    stage: state.stage,
    target: question.target.trim().normalize("NFC"),
    evidence: contentDigest(question.evidence.trim().normalize("NFC")),
  };
  const related =
    cause &&
    db
      .query<{ evidence: string }>(
        `SELECT json_extract(data, '$.cause.evidence') AS evidence FROM events
     WHERE subject_kind = 'task' AND subject_id = ?
       AND kind = 'task.question-asked' AND json_extract(data, '$.cause.stage') = ?
       AND json_extract(data, '$.cause.target') = ?`,
      )
      .all(state.taskId, cause.stage, cause.target);
  const reason = rejected
    ? "invalid-question"
    : typeof captured === "string"
      ? captured
      : questionReason(
          db,
          state.taskId,
          captured,
          related?.some((row) => row.evidence === cause?.evidence) ?? false,
        );
  const record: QuestionRecord = {
    id: randomUUID(),
    attempt: state.journalAttempt,
    question,
    cause,
    reason,
    executionId: executionId ?? null,
  };
  audit.append("task.question-asked", "task", state.taskId, {
    ...record,
    reask: !!related?.length,
  });
}

export function executorQuestionRejection(
  db: Connection,
  taskId: string,
  attempt: number,
) {
  return db
    .query<ExecutorQuestionRejection>(
      `SELECT json_extract(data, '$.field') AS field,
              json_extract(data, '$.rule') AS rule
       FROM events WHERE subject_kind = 'task' AND subject_id = ?
         AND kind = 'task.question-rejected'
         AND json_extract(data, '$.attempt') = ?
         AND json_extract(data, '$.retry') = 1
       ORDER BY rowid DESC LIMIT 1`,
    )
    .get(taskId, attempt);
}

export function executorQuestion(db: Connection, state: V2Task) {
  const asked = db
    .query<QuestionEvent>(
      `SELECT id AS eventId, kind, at, data FROM events WHERE subject_kind = 'task'
      AND subject_id = ? AND kind = 'task.question-asked' ORDER BY rowid DESC LIMIT 1`,
    )
    .get(state.taskId);
  if (!asked) return null;
  const record = JSON.parse(asked.data) as QuestionRecord & { reask: boolean };
  const events = db
    .query<QuestionEvent>(
      `SELECT kind, at, data FROM events WHERE rowid IN (
        SELECT max(rowid) FROM events WHERE subject_kind = 'task'
        AND subject_id = ? AND kind IN ('task.question-planner-started',
          'task.question-escalated', 'task.question-answered')
        AND json_extract(data, '$.id') = ? GROUP BY kind
      ) ORDER BY rowid DESC`,
    )
    .all(state.taskId, record.id);
  const [event] = events;
  const escalation = events.find(
    ({ kind }) => kind === "task.question-escalated",
  );
  const escalated =
    escalation &&
    (JSON.parse(escalation.data) as {
      text?: string;
      reason: QuestionReason;
    });
  const status =
    event &&
    (JSON.parse(event.data) as {
      reason?: QuestionReason;
      text?: string;
      writer?: "human" | "planner";
      executionId?: string;
    });
  return {
    ...record,
    eventId: asked.eventId,
    askedAt: asked.at,
    lastProgressAt: event?.at ?? asked.at,
    reason: escalated?.reason ?? status?.reason ?? record.reason,
    escalation: escalated?.text ?? null,
    started: event?.kind === "task.question-planner-started",
    plannerExecutionId: status?.executionId,
    answered: event?.kind === "task.question-answered",
    response:
      event?.kind === "task.question-answered" ? (status?.text ?? null) : null,
    writer: status?.writer ?? null,
    pending:
      state.stage === "implement" &&
      record.attempt === state.journalAttempt &&
      event?.kind !== "task.question-answered",
  };
}

export function escalateQuestion(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  id: string,
  reason: QuestionReason,
  text?: string,
) {
  audit.append("task.question-escalated", "task", state.taskId, {
    id,
    reason,
    ...(text !== undefined && { text }),
  });
  return transitionV2Task(db, audit, state.taskId, state.revision, {
    stage: state.stage,
    holdReason: "executor-question",
    reason: "executor-question",
  });
}

export function answerExecutorQuestion(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  question: NonNullable<ReturnType<typeof executorQuestion>>,
  text: string,
  author:
    | { writer: "human"; origin: "cli" | "operator-ui" }
    | {
        writer: "planner";
        executionId: string;
        grounding: PlannerQuestionGrounding;
      },
) {
  const note = readGoalNote(db, state.goalId);
  if (!note) throw new Error("missing-goal-note");
  const provenance: GoalNoteProvenance = {
    writer: author.writer,
    trust: author.writer === "human" ? "canonical" : "ai-judgment",
    sourceRecordId: randomUUID(),
    taskId: state.taskId,
    executionId: author.writer === "planner" ? author.executionId : null,
    timestampMs: Date.parse(audit.at),
  };
  const questionProvenance: GoalNoteProvenance = {
    writer: "executor",
    trust: "untrusted-data",
    sourceRecordId: question.id,
    taskId: state.taskId,
    executionId: question.executionId,
    timestampMs: Date.parse(question.askedAt),
  };
  const questionKind = question.question?.kind;
  const questionText =
    question.question?.text ?? "Question content unavailable.";
  const grounding = author.writer === "planner" ? author.grounding : undefined;
  const result = writeGoalNote(
    db,
    audit,
    state.goalId,
    {
      ...note.sections,
      qa: [
        ...note.sections.qa,
        {
          question: {
            provenance: questionProvenance,
            text: questionText,
          },
          response: { kind: "answer", provenance, text },
          relevantTaskIds: [state.taskId],
        },
      ],
      decisions: [
        ...note.sections.decisions,
        {
          provenance,
          change:
            author.writer === "human" &&
            (questionKind === "specification" || questionKind === "scope")
              ? questionKind
              : "implementation",
          text,
          sources: [],
          ...(grounding && { provisional: grounding }),
        },
      ],
    },
    provenance,
  );
  if (!result.ok) return result;
  const grayId =
    grounding &&
    audit.append("policy.gray-allowed", "task", state.taskId, {
      category: plannerQuestionCandidateCategory,
      reason: "Planner answered using verified citations.",
      questionId: question.id,
      questionKind,
      questionText,
      ...grounding,
      digest: contentDigest(grounding.citations),
    });
  audit.append("task.question-answered", "task", state.taskId, {
    writer: author.writer,
    ...(author.writer === "human"
      ? { origin: author.origin }
      : {
          executionId: author.executionId,
          questionKind,
          grayId,
        }),
    id: question.id,
    sourceRecordId: provenance.sourceRecordId,
    text,
  });
  const next = transitionV2Task(db, audit, state.taskId, state.revision, {
    stage: state.stage,
    holdReason: null,
    reason: "question-answered",
    journalAttempt: state.journalAttempt + 1,
  });
  return { ok: true as const, next };
}
