import { randomUUID } from "node:crypto";
import { decideTaskFlowChange, taskFlowFromAnyState } from "./conductor.ts";
import { v2GoalDiscardOrigin } from "./goal-discard-store.ts";
import { readGoalNote, writeGoalNote } from "./goal-planning-store.ts";
import {
  sliceForActor,
  type GoalNote,
  type GoalNoteProvenance,
} from "./goal-note.ts";
import { contentDigest } from "./model.ts";
import {
  plannerQuestionBases,
  type ExecutorQuestion,
  type ExecutorQuestionRejection,
  type PlannerQuestionBasis,
  type PlannerQuestionGrounding,
} from "./question-schema.ts";
import type { RecoveryCause } from "./stop-reasons.ts";
import type { Connection } from "./store.ts";
import { recordRejectedTaskHold } from "./task-hold-rejection.ts";
import {
  plannerOverturnError,
  type TaskActionHostCheck,
} from "./v2-task-action-rules.ts";
import {
  MAX_V2_JOURNAL_ATTEMPT,
  transitionV2Task,
  validateStoredV2TaskStage,
  v2Task,
  v2UnresolvedMergeIntents,
  type V2Task,
  type ReadV2Task,
  type WorkflowAudit,
} from "./workflow-store.ts";

export type CapturedQuestion =
  ExecutorQuestion | "scan-incomplete" | "invalid-question";

type QuestionReason =
  | "scan-incomplete"
  | "invalid-question"
  | "repeated-question"
  | "planner-failed"
  | "planner-basis-ask-human"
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

export const plannerQuestionEventIndexes = `
  CREATE INDEX IF NOT EXISTS events_planner_question_answers
    ON events(kind, subject_id)
    WHERE subject_kind = 'task' AND kind = 'task.question-answered';
  CREATE INDEX IF NOT EXISTS events_planner_question_overturns
    ON events(subject_id, json_extract(data, '$.answerEventId'))
    WHERE subject_kind = 'task' AND kind = 'decision.planner-overturned';
  CREATE INDEX IF NOT EXISTS events_planner_question_routing
    ON events(kind, json_extract(data, '$.basis'))
    WHERE subject_kind = 'project' AND kind = 'project.planner-question-routing-set';
`;

export type RecordedPlannerQuestionAnswer = PlannerQuestionGrounding & {
  id: string;
  questionText: string;
  text: string;
};

const plannerAnswerRows = `
  FROM events a JOIN events g ON g.id = json_extract(a.data, '$.grayId')
  LEFT JOIN events o ON o.subject_kind = 'task' AND o.subject_id = a.subject_id
    AND o.kind = 'decision.planner-overturned'
    AND json_extract(o.data, '$.answerEventId') = a.id
`;
const plannerAnswerFilter = `WHERE a.subject_kind = 'task'
  AND a.kind = 'task.question-answered' AND g.kind = 'policy.gray-allowed'`;

type AnswerRow = { id: string; text: string; evidence: string };

function recordedAnswer({
  id,
  text,
  evidence,
}: AnswerRow): RecordedPlannerQuestionAnswer {
  const { questionText, basis, citations } = JSON.parse(
    evidence,
  ) as PlannerQuestionGrounding & { questionText: string };
  return { id, text, questionText, basis, citations };
}

export function plannerQuestionAnswers(db: Connection, taskId: string) {
  return db
    .query<AnswerRow>(
      `SELECT json_extract(a.data, '$.id') AS id,
              json_extract(a.data, '$.text') AS text, g.data AS evidence
       ${plannerAnswerRows} ${plannerAnswerFilter} AND a.subject_id = ? AND o.id IS NULL
       ORDER BY a.rowid`,
    )
    .all(taskId)
    .map(recordedAnswer);
}

function overturnablePlannerAnswer(
  db: Connection,
  taskId: string,
  answerEventId: string,
) {
  return db
    .query<{
      questionId: string;
      sourceRecordId: string;
      basis: PlannerQuestionBasis;
      questionKind: ExecutorQuestion["kind"];
    }>(
      `SELECT json_extract(a.data, '$.id') AS questionId,
            json_extract(a.data, '$.sourceRecordId') AS sourceRecordId,
            json_extract(g.data, '$.basis') AS basis,
            json_extract(a.data, '$.questionKind') AS questionKind
     ${plannerAnswerRows} ${plannerAnswerFilter} AND a.subject_id = ? AND a.id = ? AND o.id IS NULL`,
    )
    .get(taskId, answerEventId);
}

const plannerAnswerHistoryPageSize = 20;

export type PlannerAnswerHistoryEntry = RecordedPlannerQuestionAnswer & {
  answerEventId: string;
  taskRef: string;
  revision: number;
  at: string;
  overturned: boolean;
  canOverturn: boolean;
};

export type PlannerAnswerHistory = {
  entries: PlannerAnswerHistoryEntry[];
  nextBefore?: number;
  stats: {
    basis: PlannerQuestionBasis;
    total: number;
    overturned: number;
    askHuman: boolean;
  }[];
};

export function plannerQuestionHumanBases(db: Connection) {
  const settings = db
    .query<{ basis: PlannerQuestionBasis }>(
      `SELECT json_extract(data, '$.basis') AS basis
     FROM events WHERE rowid IN (
       SELECT max(rowid) FROM events
       WHERE subject_kind = 'project' AND kind = 'project.planner-question-routing-set'
       GROUP BY json_extract(data, '$.basis')
     ) AND json_extract(data, '$.askHuman') = 1`,
    )
    .all();
  return new Set(settings.map(({ basis }) => basis));
}

export function plannerQuestionAsksHuman(
  db: Connection,
  basis?: PlannerQuestionBasis,
) {
  return basis !== undefined && plannerQuestionHumanBases(db).has(basis);
}

// Use the publication of the merged head when known. For an unrecorded
// head, corrections after the last publication of this PR may be missing.
export function plannerOverturnsSincePublish(
  db: Connection,
  taskId: string,
  number: number,
  head: string,
  { requireMatchingHead = false } = {},
) {
  return db
    .query<{ id: string }>(
      `SELECT id FROM events
     WHERE subject_kind = 'task' AND kind = 'decision.planner-overturned'
       AND subject_id = ?1 AND json_extract(data, '$.afterMerge') = 0
       AND rowid > coalesce((
         SELECT coalesce(
           max(CASE WHEN json_extract(data, '$.head') = ?3 THEN rowid END),
           max(CASE WHEN NOT ?4 THEN rowid END)
         )
         FROM events
         WHERE subject_kind = 'task' AND kind = 'task.publish-ready'
           AND subject_id = ?1 AND json_extract(data, '$.number') = ?2
       ), events.rowid)
     ORDER BY rowid`,
    )
    .all(taskId, number, head, Number(requireMatchingHead));
}

type PlannerOverturnState = Pick<
  V2Task,
  "taskId" | "goalId" | "stage" | "holdReason" | "journalAttempt"
>;
type PlannerOverturnGoalStatus = Parameters<
  typeof plannerOverturnError
>[0]["goalStatus"];

export function readPlannerOverturn<State extends PlannerOverturnState>(
  db: Connection,
  state: State | null,
  goalStatus: PlannerOverturnGoalStatus,
  hostCheck: TaskActionHostCheck,
  answerEventId: string,
) {
  const answer = state && plannerAnswerInGoalNote(db, state, answerEventId);
  const error = plannerOverturnError({
    state,
    goalStatus,
    hostCheck,
    goalDiscarding: !!state && Boolean(v2GoalDiscardOrigin(db, state.goalId)),
    hasJournalRoom: !!state && state.journalAttempt < MAX_V2_JOURNAL_ATTEMPT,
    unresolvedMerge:
      !!state && v2UnresolvedMergeIntents(db, state.taskId).length > 0,
    hasAnswer: Boolean(answer),
  });
  if (error || !state || !answer)
    return { ok: false, error: error ?? "invalid-transition" } as const;
  return { ok: true, state, answer } as const;
}

export function plannerAnswerHistory(
  db: Connection,
  hostCheck: TaskActionHostCheck,
  before?: number,
): PlannerAnswerHistory {
  const rows = db
    .query<
      AnswerRow &
        PlannerOverturnState & {
          position: number;
          answerEventId: string;
          taskRef: string;
          revision: number;
          at: string;
          overturned: number;
          goalStatus: PlannerOverturnGoalStatus;
        }
    >(
      `SELECT a.rowid AS position, a.id AS answerEventId, a.at,
       json_extract(a.data, '$.id') AS id, json_extract(a.data, '$.text') AS text,
       g.data AS evidence, o.id IS NOT NULL AS overturned,
       t.ref AS taskRef, t.id AS taskId, t.goal_id AS goalId, goal.status AS goalStatus,
       s.revision, s.stage, s.hold_reason AS holdReason, s.journal_attempt AS journalAttempt
     ${plannerAnswerRows}
       JOIN tasks t ON t.id = a.subject_id
       JOIN task_stages s ON s.task_id = t.id
       JOIN goals goal ON goal.id = t.goal_id
       ${plannerAnswerFilter}
       AND (?1 IS NULL OR a.rowid < ?1)
     ORDER BY a.rowid DESC LIMIT ?2`,
    )
    .all(before ?? null, plannerAnswerHistoryPageSize + 1);
  const page = rows.slice(0, plannerAnswerHistoryPageSize);
  const totals = db
    .query<{ basis: PlannerQuestionBasis; total: number; overturned: number }>(
      `SELECT json_extract(g.data, '$.basis') AS basis,
       count(*) AS total, count(o.id) AS overturned
     ${plannerAnswerRows} ${plannerAnswerFilter} GROUP BY basis`,
    )
    .all();
  const askHuman = plannerQuestionHumanBases(db);
  return {
    entries: page.map(
      ({ answerEventId, taskRef, at, overturned, goalStatus, ...row }) => ({
        ...recordedAnswer(row),
        answerEventId,
        taskRef,
        revision: row.revision,
        at,
        overturned: Boolean(overturned),
        canOverturn:
          !overturned &&
          readPlannerOverturn(db, row, goalStatus, hostCheck, answerEventId).ok,
      }),
    ),
    ...(rows.length > page.length && { nextBefore: page.at(-1)!.position }),
    stats: plannerQuestionBases.map((basis) => {
      const total = totals.find((row) => row.basis === basis);
      return {
        basis,
        total: total?.total ?? 0,
        overturned: total?.overturned ?? 0,
        askHuman: askHuman.has(basis),
      };
    }),
  };
}

function plannerAnswerInGoalNote(
  db: Connection,
  state: PlannerOverturnState,
  answerEventId: string,
) {
  const answer = overturnablePlannerAnswer(db, state.taskId, answerEventId);
  const note = readGoalNote(db, state.goalId);
  if (!answer || !note) return null;
  const { sourceRecordId, questionId } = answer;
  const qa = note.sections.qa.find(
    ({ question, response }) =>
      question.provenance.sourceRecordId === questionId &&
      response?.provenance.sourceRecordId === sourceRecordId,
  );
  const original = note.sections.decisions.find(
    ({ provenance }) => provenance.sourceRecordId === sourceRecordId,
  );
  return qa && original?.provisional ? { ...answer, note, qa, original } : null;
}

export function replacePlannerAnswer(
  db: Connection,
  audit: WorkflowAudit,
  state: V2Task,
  answerEventId: string,
  answer: NonNullable<ReturnType<typeof plannerAnswerInGoalNote>>,
  text: string,
) {
  const {
    note,
    qa,
    original,
    sourceRecordId,
    questionId,
    basis,
    questionKind,
  } = answer;
  const provenance: GoalNoteProvenance = {
    writer: "human",
    trust: "canonical",
    sourceRecordId: randomUUID(),
    taskId: state.taskId,
    executionId: null,
    timestampMs: Date.parse(audit.at),
  };
  const result = writeGoalNote(
    db,
    audit,
    state.goalId,
    {
      ...note.sections,
      qa: note.sections.qa.map((entry) =>
        entry === qa
          ? { ...qa, response: { kind: "answer", provenance, text } }
          : entry,
      ),
      decisions: note.sections.decisions.map((entry) =>
        entry === original
          ? {
              provenance,
              text,
              sources: [],
              change:
                questionKind === "scope" || questionKind === "specification"
                  ? questionKind
                  : "implementation",
            }
          : entry,
      ),
    },
    provenance,
  );
  if (!result.ok) return result;
  const correctionId = audit.append(
    "decision.planner-overturned",
    "task",
    state.taskId,
    {
      answerEventId,
      questionId,
      basis,
      answerer: { kind: "human" },
      textDigest: contentDigest(text),
      priorSourceRecordId: sourceRecordId,
      sourceRecordId: provenance.sourceRecordId,
      noteVersion: result.note.version,
      origin: "operator-ui",
      afterMerge: state.stage === "done",
    },
  );
  return { ok: true as const, correctionId, questionId };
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
  if (plannerQuestionAsksHuman(db, question.basis))
    return "planner-basis-ask-human";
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

export function executorQuestion(
  db: Connection,
  state: Pick<
    ReadV2Task,
    "taskId" | "goalId" | "holdReason" | "revision" | "stage" | "journalAttempt"
  >,
) {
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
  const correction =
    event?.kind === "task.question-answered" &&
    db
      .query<{ at: string }>(
        `SELECT at FROM events WHERE subject_kind = 'task' AND subject_id = ?
       AND kind = 'decision.planner-overturned' AND json_extract(data, '$.questionId') = ?`,
      )
      .get(state.taskId, record.id);
  const canonical =
    correction &&
    readGoalNote(db, state.goalId)?.sections.qa.find(
      ({ question }) => question.provenance.sourceRecordId === record.id,
    )?.response;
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
    lastProgressAt: (correction && correction.at) || event?.at || asked.at,
    reason: escalated?.reason ?? status?.reason ?? record.reason,
    escalation: escalated?.text ?? null,
    started: event?.kind === "task.question-planner-started",
    plannerExecutionId: status?.executionId,
    answered: event?.kind === "task.question-answered",
    response: canonical
      ? canonical.text
      : event?.kind === "task.question-answered"
        ? (status?.text ?? null)
        : null,
    writer: canonical ? ("human" as const) : (status?.writer ?? null),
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
  const current = v2Task(db, state.taskId);
  const fresh = current?.revision === state.revision ? current : null;
  if (fresh && !validateStoredV2TaskStage(db, audit, fresh)) return null;
  const change = decideTaskFlowChange(
    fresh ?? state,
    taskFlowFromAnyState.escalateExecutorQuestion,
  );
  if (!change?.holdReason)
    return fresh ? recordRejectedTaskHold(db, audit, fresh) : null;
  audit.append("task.question-escalated", "task", state.taskId, {
    id,
    reason,
    ...(text !== undefined && { text }),
  });
  return transitionV2Task(db, audit, state.taskId, state.revision, {
    ...change,
    reason: change.holdReason,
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
  const current = v2Task(db, state.taskId);
  if (
    current?.revision !== state.revision ||
    !validateStoredV2TaskStage(db, audit, current)
  )
    return { ok: false, error: "stage-record-rejected" } as const;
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
