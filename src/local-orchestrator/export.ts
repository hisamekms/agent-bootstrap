import { OUTPUT_LANGUAGES } from "../output-language.ts";
import {
  INSTRUCTION_LAYER_CODES,
  validInstructionLayersRecord,
} from "../instruction-layers.ts";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { readClaudeRunMetrics } from "../claude-code.ts";
import { oid } from "../config/layers.ts";
import { JsonlWriter } from "../jsonl-files.ts";
import {
  CLAUDE_FAILURE_CODES,
  RETIRED_CLAUDE_FAILURE_CODES,
} from "./claude-config.ts";
import { SIGNAL_ABORT_REASONS } from "./concierge-recycle.ts";
import {
  CONCIERGE_ACTION_BASES,
  CONCIERGE_ACTION_GROUPS,
  CONCIERGE_ACTION_NAMES,
  TASK_FAILURE_WAIT_REASONS,
} from "./concierge-actions.ts";
import { CONCIERGE_REFUSAL_REASONS } from "./concierge-refusals.ts";
import {
  CONCIERGE_DRAFT_FAILURE_REASONS,
  SIGNAL_BLOCK_REASONS,
} from "./concierge-terminal.ts";
import { SCREEN_UNTRUSTED_REASONS } from "./terminal-screen.ts";
import { safeErrorClass } from "./execution-display.ts";
import { ACTOR_KINDS } from "./model.ts";
import {
  SESSION_BASE_FAILURE_CODES,
  SESSION_BASE_TREE_REMOVAL_REASONS,
  snapshotDirectoryId,
} from "./store.ts";
import { readTokenReport } from "./token-usage.ts";

type Row = Record<string, unknown>;
const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (
    filename: string,
    options: { readonly: boolean; create: boolean; strict: boolean },
  ) => {
    exec(sql: string): unknown;
    query<T>(sql: string): { iterate(): Iterable<T>; get(): T | null };
    transaction(work: () => void): () => void;
    close(): void;
  };
};
type Stream = keyof typeof queries;
type Checkpoint = { generation: string; digest: string };
type ExportState = {
  version: 1;
  source: string;
  streams: Partial<Record<Stream, Checkpoint>>;
};

const word = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/;
const timestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const label = (value: unknown, pattern = word) =>
  typeof value === "string" && value.length <= 200 && pattern.test(value)
    ? value
    : null;
const known = (value: unknown, names: readonly string[]) =>
  typeof value === "string" && names.includes(value) ? value : null;

// Also includes non-failure session end codes such as recycled.
const failureCodes = [
  ...CLAUDE_FAILURE_CODES,
  ...INSTRUCTION_LAYER_CODES,
  ...RETIRED_CLAUDE_FAILURE_CODES,
  "actor-failed",
  "approval-forbidden",
  "branch-collision",
  "candidate-failed",
  "invalid-commit-subject",
  "candidate-mismatch",
  "closed",
  "context-mismatch",
  "contract-violation",
  "directory-path",
  "env-missing",
  "evidence",
  "file-limits",
  "goal-base-mismatch",
  "goal-inactive",
  "goal-dependency-invalid",
  "goal-text-too-large",
  "goal-waiting",
  "host-error",
  "integration-evidence",
  "integration-in-progress",
  "integration-interrupted",
  "integration-rejected",
  "integration-uncertain",
  "interrupted",
  "invalid-context-path",
  "invalid-transition",
  "no-approval",
  "no-changes",
  "needs-scope",
  "not-found",
  "path-violation",
  "planner-input-too-large",
  "policy-loosening",
  "prompt-too-large",
  "worker-path-rules-too-large",
  "queue-full",
  "read-failed",
  "recycled",
  "revision-limit",
  "review-concern",
  "secret-test-required",
  "session-busy",
  "session-ended",
  "stale-base",
  "stale-digest",
  "task-constraints",
  "toolchain-profile",
  "timed-out",
  "verification",
  "verification-diff-unavailable",
  "verification-failed",
  "verification-infrastructure",
  "verification-selection-changed",
  "write-failed",
  "unsafe-repository",
  "invalid-object",
  "withdrawn",
  "superseded",
];
const failureCode = (value: unknown) =>
  value == null ? null : (known(value, failureCodes) ?? "other");

function object(value: unknown): Row {
  if (typeof value !== "string") return {};
  const parsed: unknown = JSON.parse(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Row)
    : {};
}

function instructionFields(value: unknown, role?: "Concierge") {
  const record = validInstructionLayersRecord(value, role) ? value : null;
  return {
    instruction_layers: record,
    project_instructions_version: record?.layers[1]?.version ?? null,
  };
}

function outputLanguageFields(value: unknown) {
  if (value === undefined) return {};
  const choice = value && typeof value === "object" ? (value as Row) : {};
  return {
    output_language: known(choice.language, OUTPUT_LANGUAGES),
    output_language_source: known(choice.source, [
      "workplace",
      "user",
      "approved",
      "local",
    ]),
  };
}

function nonnegativeInteger(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

function eventFields(kind: unknown, data: Row) {
  switch (kind) {
    case "execution.instruction-layers":
      return {
        invocation_id: label(data.invocationId),
        ...instructionFields(data.instructionLayers),
        ...outputLanguageFields(data.outputLanguage),
      };
    case "project.output-language-set":
      return {
        language: known(data.language, OUTPUT_LANGUAGES),
        before: known(data.before, OUTPUT_LANGUAGES),
        origin: known(data.origin, ["operator-ui"]),
      };
    case "session.instruction-layers":
      return {
        ...instructionFields(data.instructionLayers, "Concierge"),
        ...outputLanguageFields(data.outputLanguage),
      };
    case "project.instructions-set":
      return {
        version: nonnegativeInteger(data.version),
        previous_version: nonnegativeInteger(data.previousVersion),
        bytes: nonnegativeInteger(data.bytes),
        sha256: label(data.sha256, /^[a-f0-9]{64}$/),
        before_sha256: label(data.beforeSha256, /^[a-f0-9]{64}$/),
        origin: known(data.origin, ["cli", "operator-ui"]),
      };
    case "session.base-refresh-failed":
      return {
        source: known(data.source, ["local-main", "remote"]),
        code: known(data.code, SESSION_BASE_FAILURE_CODES),
      };
    case "session.base-tree-removed":
      return {
        reason: known(data.reason, SESSION_BASE_TREE_REMOVAL_REASONS),
        commit: label(data.commit, oid),
        bytes: nonnegativeInteger(data.bytes),
        entry: label(data.entry, snapshotDirectoryId),
      };
    case "concierge.draft-queued":
      return {
        sha256: label(data.sha256, /^[a-f0-9]{64}$/),
        characters: nonnegativeInteger(data.characters),
        status: known(data.status, [
          "ready",
          "terminal-idle",
          "terminal-unavailable",
          "terminal-restarting",
        ]),
        wait_ms: nonnegativeInteger(data.waitMs),
      };
    case "concierge.draft-delivered":
      return {
        sha256: label(data.sha256, /^[a-f0-9]{64}$/),
        waited_ms: nonnegativeInteger(data.waitedMs),
      };
    case "concierge.draft-failed":
      return {
        sha256: label(data.sha256, /^[a-f0-9]{64}$/),
        reason: known(data.reason, CONCIERGE_DRAFT_FAILURE_REASONS),
        waited_ms: nonnegativeInteger(data.waitedMs),
      };
    case "concierge.signal-blocked":
      return {
        // Records before task-failure signals have only "recycle".
        signal: known(data.reason, ["recycle", "task-failure"]),
        block_reason: known(data.blockReason, [
          ...SIGNAL_BLOCK_REASONS,
          ...(data.reason === "task-failure" ? TASK_FAILURE_WAIT_REASONS : []),
        ]),
        screen_reason: known(data.screenReason, SCREEN_UNTRUSTED_REASONS),
      };
    case "concierge.signal-aborted":
      return {
        abort_reason: known(data.abortReason, SIGNAL_ABORT_REASONS),
        screen_reason: known(data.screenReason, SCREEN_UNTRUSTED_REASONS),
      };
    case "task.status":
      return {
        status: known(data.status, [
          "registered",
          "running",
          "awaiting-integration",
          "awaiting-host-check",
          "succeeded",
          "failed",
          "cancelled",
        ]),
        code: failureCode(data.code),
        proposal_id: label(data.proposalId),
      };
    case "task.integrated":
      return { proposal_id: label(data.proposalId) };
    case "task.operator-action": {
      const answerer = data.answerer as Row | undefined;
      if (data.action !== "approve" || answerer?.kind !== "human") return {};
      return {
        operator_action: "approve",
        approval_carried:
          answerer.carried === true || typeof data.carriedFrom === "string",
        approval_carried_from: label(data.carriedFrom),
      };
    }
    case "task.scope-requested":
      return {
        attempt: Number.isSafeInteger(data.attempt) ? data.attempt : null,
        reason_digest:
          typeof data.reasonDigest === "string" &&
          /^[a-f0-9]{64}$/.test(data.reasonDigest)
            ? data.reasonDigest
            : null,
        reason_bytes: Number.isSafeInteger(data.reasonBytes)
          ? data.reasonBytes
          : null,
      };
    case "task.superseded":
      return {
        proposal_id: label(data.proposalId),
        replacement_task_id: label(data.replacementTaskId),
        source: known(data.source, [
          "operator",
          "concierge-draft",
          "worker-signal",
        ]),
      };
    case "session.ended":
      return {
        mode: known(data.mode, ["default", "acceptEdits", "plan", "auto"]),
        status: known(data.status, ["succeeded", "failed", "cancelled"]),
        code: failureCode(data.code),
      };
    case "session.audit-export":
      return { exported: data.exported === true };
    case "concierge.actions-enabled":
    case "concierge.actions-disabled":
      return {
        source: known(data.source, ["local", "workplace"]),
        groups: Array.isArray(data.groups)
          ? data.groups
              .map((group) => known(group, CONCIERGE_ACTION_GROUPS))
              .filter((group) => group !== null)
              .join(",")
          : null,
      };
    case "concierge.task-failure-signal":
      return {
        outcome: known(data.outcome, [
          "pending",
          "submitted",
          "aborted",
          "delivered",
        ]),
        abort_reason: known(data.reason, SIGNAL_ABORT_REASONS),
        tasks: nonnegativeInteger(data.tasks),
        delivery: known(data.delivery, ["paste", "monitor"]),
      };
    case "concierge.monitor":
      return {
        outcome: known(data.outcome, ["armed", "disarmed", "disabled"]),
        reason: known(data.reason, [
          "undelivered",
          "write-failed",
          "rearm-limit",
          "setup-failed",
        ]),
      };
    case "concierge.action-authorized":
      // The reason is model text. Export only its digest and length.
      return {
        action: known(data.action, CONCIERGE_ACTION_NAMES),
        task_id: label(data.taskId),
        call_id: label(data.callId),
        basis: known(data.basis, CONCIERGE_ACTION_BASES),
        reason_sha256: label(data.reasonSha256, /^[a-f0-9]{64}$/),
        reason_length: nonnegativeInteger(data.reasonLength),
      };
    case "concierge.action-refused":
      return {
        action: known(data.action, CONCIERGE_ACTION_NAMES),
        task_id: label(data.taskId),
        call_id: label(data.callId),
        refusal: known(data.refusal, CONCIERGE_REFUSAL_REASONS),
        basis: known(data.basis, CONCIERGE_ACTION_BASES),
        reason_sha256: label(data.reasonSha256, /^[a-f0-9]{64}$/),
        reason_length: nonnegativeInteger(data.reasonLength),
      };
    default:
      return {};
  }
}

// Only project structured fields. Prompt, result and event text can contain
// repository data, credentials or a delegated answer's authorization. This
// includes rejected path names and target paths in recovery commands.
const queries = {
  executions: {
    sql: `SELECT rowid AS sequence, id, actor, mode, goal_id, task_id, status, started_at, finished_at,
                 result_json, requested_by_json FROM executions ORDER BY rowid`,
    project({ result_json, requested_by_json, ...row }: Row) {
      const result = object(result_json);
      const { usage, rawUsage, tokens } = readTokenReport(result, false);
      const raw = rawUsage ?? usage;
      const counts = Array.isArray(raw)
        ? raw
        : raw && raw !== "unavailable"
          ? [raw]
          : [];
      const sum = (key: "input" | "output" | "cacheCreation" | "cacheRead") =>
        counts.length
          ? Math.min(
              Number.MAX_SAFE_INTEGER,
              counts.reduce((total, count) => total + count[key], 0),
            )
          : null;
      const origin = object(requested_by_json);
      const errorClass = safeErrorClass(result.errorClass);
      return {
        ...row,
        actor: known(row.actor, ACTOR_KINDS),
        mode: label(row.mode),
        session_id: label(origin.sessionId),
        invocation_id: label(result.invocationId),
        approval_proposal_id:
          row.mode === "approval" ? label(result.proposalId) : null,
        failure_code: failureCode(result.code),
        error_class: errorClass ?? null,
        ...instructionFields(result.instructionLayers),
        review_verdict: known(result.review, ["pass", "revise", "concern"]),
        revision: typeof result.revision === "boolean" ? result.revision : null,
        verification_phase: known(result.phase, ["integration"]),
        tokens,
        input_tokens: sum("input"),
        output_tokens: sum("output"),
        cache_creation_tokens: sum("cacheCreation"),
        cache_read_tokens: sum("cacheRead"),
        usage_complete: usage !== null && usage !== "unavailable",
        ...readClaudeRunMetrics(result, row.actor === "Planner" ? 2 : 1),
      };
    },
  },
  tasks: {
    sql: "SELECT id, goal_id, proposal_id, status, created_at FROM tasks ORDER BY rowid",
  },
  goals: {
    sql: "SELECT id, proposal_id, status, created_at FROM goals ORDER BY rowid",
  },
  proposals: {
    sql: `SELECT id, kind, status, created_at, decided_at, source_json, content_json
          FROM proposals ORDER BY rowid`,
    project({ source_json, content_json, ...row }: Row) {
      const source = object(source_json);
      const content = object(content_json);
      return {
        ...row,
        execution_id: label(source.executionId),
        goal_id: row.kind === "goal" ? null : label(content.goalId),
        task_id:
          row.kind === "integration" || row.kind === "host-check"
            ? label(content.taskId)
            : null,
      };
    },
  },
  approvals: {
    sql: `SELECT id, proposal_id, gate, policy, policy_source, decision, at,
                 answerer_kind, answerer_json FROM approvals ORDER BY rowid`,
    project({ answerer_json, ...row }: Row) {
      const answerer = object(answerer_json);
      const delegate = answerer.delegate as Row | undefined;
      const agent =
        row.answerer_kind === "human"
          ? known(delegate?.agent, ["claude-code", "concierge"])
          : null;
      const delegated = agent !== null;
      return {
        ...row,
        delegated,
        agent,
        session: delegated ? label(delegate?.session) : null,
        channel:
          row.answerer_kind === "human" && answerer.channel === "operator-ui"
            ? "operator-ui"
            : null,
        execution_id:
          row.answerer_kind === "agent" ? label(answerer.executionId) : null,
      };
    },
  },
  sessions: {
    sql: "SELECT id, actor, runtime_id, status, started_at, ended_at FROM actor_sessions ORDER BY rowid",
  },
  events: {
    sql: `SELECT rowid AS sequence, id, at, kind, subject_kind, subject_id, session_id,
                 execution_id, data FROM events ORDER BY rowid`,
    project({ data, ...row }: Row) {
      return { ...row, ...eventFields(row.kind, object(data)) };
    },
  },
} satisfies Record<string, { sql: string; project?: (row: Row) => Row }>;

function project(row: Row): Row {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [
      key,
      typeof value === "string"
        ? label(value, key === "at" || key.endsWith("_at") ? timestamp : word)
        : value,
    ]),
  );
}

function syncDirectory(path: string): void {
  const fd = fs.openSync(
    path,
    fs.constants.O_RDONLY | fs.constants.O_DIRECTORY,
  );
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function loadState(path: string, source: string): ExportState {
  const info = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!info) return { version: 1, source, streams: {} };
  if (!info.isFile() || (info.mode & 0o077) !== 0 || info.size > 4096)
    throw new Error("Invalid orchestrator export state");
  const state = JSON.parse(fs.readFileSync(path, "utf8")) as ExportState;
  if (state.version !== 1 || state.source !== source || !state.streams)
    throw new Error("Invalid orchestrator export state");
  for (const [stream, checkpoint] of Object.entries(state.streams)) {
    if (
      !Object.hasOwn(queries, stream) ||
      !/^[a-f0-9-]{36}$/.test(checkpoint.generation) ||
      !/^[a-f0-9]{64}$/.test(checkpoint.digest)
    )
      throw new Error("Invalid orchestrator export state");
  }
  return state;
}

function saveState(directory: string, state: ExportState): void {
  const temporary = join(directory, `.export-state-${randomUUID()}.partial`);
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(state));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, join(directory, "export-state.json"));
    syncDirectory(directory);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Publish changed stream snapshots together from one read-only transaction.
 * DuckDB reads only the generations selected by the committed checkpoint. */
export function exportOrchestrator(stateDb: string, obsDir: string): void {
  for (const _ of exportRecords(stateDb, obsDir)) {
    // The synchronous exporter consumes the same projected records.
  }
}

export async function exportOrchestratorChecked(
  stateDb: string,
  obsDir: string,
  scan: (text: string) => Promise<void>,
): Promise<void> {
  for (const batch of exportRecords(stateDb, obsDir))
    await scan(batch.map((row) => JSON.stringify(row)).join("\n"));
}

function* exportRecords(
  stateDb: string,
  obsDir: string,
): Generator<Row[], void> {
  const filename = resolve(stateDb);
  const stat = fs.lstatSync(filename, { bigint: true });
  if (!stat.isFile()) throw new Error("Invalid orchestrator database");
  const source = `${stat.dev}:${stat.ino}`;
  const directory = join(resolve(obsDir), "orchestrator");
  const lock = new JsonlWriter(directory);
  try {
    const state = loadState(join(directory, "export-state.json"), source);
    const db = new Database(filename, {
      readonly: true,
      create: false,
      strict: true,
    });
    try {
      db.exec("PRAGMA busy_timeout=1000; PRAGMA query_only=ON");
      if (
        db.query<{ application_id: number }>("PRAGMA application_id").get()
          ?.application_id !== 0x4c4f5231
      )
        throw new Error("Invalid orchestrator database");
      db.exec("BEGIN");
      let changed = false;
      const generation = randomUUID();
      for (const stream of Object.keys(queries) as Stream[]) {
        const spec: { sql: string; project?: (row: Row) => Row } =
          queries[stream];
        const query = db.query<Row>(spec.sql);
        const records = function* () {
          for (const row of query.iterate())
            yield project(spec.project?.(row) ?? row);
        };
        const hash = createHash("sha256");
        for (const record of records())
          hash.update(JSON.stringify(record)).update("\n");
        const digest = hash.digest("hex");
        if (state.streams[stream]?.digest === digest) continue;
        const streamDirectory = join(directory, stream);
        const writer = new JsonlWriter(streamDirectory);
        try {
          const pending: Row[] = [];
          function* publish() {
            if (!pending.length) return;
            yield pending;
            for (const record of pending) writer.write(record);
            pending.length = 0;
          }
          for (const record of records()) {
            pending.push({ ...record, generation });
            if (pending.length >= 256) yield* publish();
          }
          yield* publish();
        } finally {
          writer.close();
        }
        syncDirectory(streamDirectory);
        state.streams[stream] = { generation, digest };
        changed = true;
      }
      db.exec("COMMIT");
      if (changed) saveState(directory, state);
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}
