import { write } from "node:fs";
import { setImmediate as nextTurn } from "node:timers/promises";
import { dirname, join } from "node:path";
import { ValueType, type Meter } from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import {
  JsonLogsSerializer,
  JsonMetricsSerializer,
  JsonTraceSerializer,
} from "@opentelemetry/otlp-transformer";
import type { LogRecordExporter } from "@opentelemetry/sdk-logs";
import type { PushMetricExporter } from "@opentelemetry/sdk-metrics";
import type { SpanExporter } from "@opentelemetry/sdk-trace";
import {
  JsonlFileError,
  TelemetryJsonlDirectory,
  type TelemetryJsonlOptions,
  type TelemetrySignal as Signal,
} from "./jsonl-files.ts";
import { DEFAULT_TELEMETRY_MAX_TOTAL_BYTES } from "./observability-config.ts";

type FailureKind =
  JsonlFileError["code"] | "queue-full" | "serialization-failed";

export type OtlpFileExporterOptions = {
  readonly maxTotalBytes?: number;
  readonly writerOptions?: TelemetryJsonlOptions;
  readonly monotonicNow?: () => number;
  readonly writeDiagnostic?: (line: string) => void;
};

// Bound pending work including the active export. Flush and shutdown only
// add barriers, and can still run when the queue is full.
export const MAX_PENDING_EXPORTS = 256;

export function createExportQueue() {
  let tail = Promise.resolve();
  let pending = 0;

  function afterPending(work: () => Promise<void>): Promise<void> {
    const task = tail.then(work);
    tail = task.catch(() => {});
    return task;
  }

  return {
    enqueue(work: () => Promise<void>): boolean {
      if (pending >= MAX_PENDING_EXPORTS) return false;
      pending++;
      void afterPending(async () => {
        try {
          await nextTurn();
          await work();
        } finally {
          pending--;
        }
      });
      return true;
    },
    flush: () => tail,
    afterPending,
  };
}

export function writeTelemetryDiagnostic(line: string): void {
  write(2, line, () => {});
}

function diagnosticPath(path: string): string {
  const quoted = JSON.stringify(path);
  return /\s/u.test(path) || quoted.slice(1, -1) !== path ? quoted : path;
}

function lockDiagnostic(error: JsonlFileError, path: string): string {
  const lock = diagnosticPath(path);
  const directory = diagnosticPath(dirname(path));
  let advice: string;
  switch (error.reason) {
    case "owner-running":
    case "start-unknown":
      advice =
        "Stop the other writer or use a different observability directory.";
      break;
    case "reclaim-in-progress":
      advice = `If no process is reclaiming the lock, remove ${diagnosticPath(error.guardPath ?? `${path}.reclaim`)}.`;
      break;
    case "lock-changed":
      advice =
        "The lock changed during acquisition. A later export will retry.";
      break;
    case "incomplete":
      advice = `Another writer is starting; a later export will retry. If this persists, confirm no writer is active and remove ${lock}.`;
      break;
    case "malformed":
      advice = `Inspect ${lock}. Confirm no other process writes to ${directory}, then remove ${lock}.`;
      break;
    case undefined:
      advice = "Lock acquisition failed.";
      break;
    default:
      advice = `Confirm no other process writes to ${directory}, then remove ${lock}.`;
  }
  const pid = error.pid === undefined ? "" : ` pid=${error.pid}`;
  if (error.guardPath && error.reason !== "reclaim-in-progress") {
    advice += ` If no process is reclaiming the lock, remove ${diagnosticPath(error.guardPath)}.`;
  }
  const reason = error.reason === undefined ? "" : ` reason=${error.reason}`;
  return `obs.telemetry.dropped kind=${error.code}${reason} lock=${lock}${pid} — ${advice}\n`;
}

/**
 * Export telemetry from trusted host instrumentation. Callers must select
 * safe attributes and log bodies before submitting records to the SDK.
 */
export function createOtlpFileExporters(
  obsDir: string,
  options: OtlpFileExporterOptions = {},
) {
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const writeDiagnostic = options.writeDiagnostic ?? writeTelemetryDiagnostic;
  const lastDiagnostic = new Map<FailureKind, number>();
  const reportedLocks = new Set<string>();
  let dropped = 0;
  const queue = createExportQueue();
  const writer = new TelemetryJsonlDirectory(
    join(obsDir, "telemetry"),
    options.maxTotalBytes ?? DEFAULT_TELEMETRY_MAX_TOTAL_BYTES,
    {
      monotonicNow,
      ...options.writerOptions,
      onLockReclaimed(info) {
        try {
          writeDiagnostic(
            `obs.telemetry.lock-reclaimed path=${diagnosticPath(info.lockPath)} pid=${info.pid} reason=${info.reason}\n`,
          );
        } catch {
          // Diagnostic sinks must not interfere with telemetry.
        }
        options.writerOptions?.onLockReclaimed?.(info);
      },
    },
  );

  function failure(
    signal: Signal,
    failure: FailureKind | JsonlFileError,
  ): ExportResult {
    const kind = failure instanceof JsonlFileError ? failure.code : failure;
    dropped++;
    try {
      if (
        failure instanceof JsonlFileError &&
        (failure.lockPath || failure.guardPath)
      ) {
        const key = JSON.stringify([
          kind,
          failure.reason,
          failure.lockPath,
          failure.pid,
          failure.guardPath,
        ]);
        if (!reportedLocks.has(key)) {
          reportedLocks.add(key);
          const path =
            failure.lockPath ?? join(obsDir, "telemetry", "writer.lock");
          writeDiagnostic(lockDiagnostic(failure, path));
        }
      } else {
        const now = monotonicNow();
        const last = lastDiagnostic.get(kind);
        if (last === undefined || now - last >= 60_000) {
          lastDiagnostic.set(kind, now);
          writeDiagnostic(
            `obs.telemetry.dropped signal=${signal} kind=${kind}\n`,
          );
        }
      }
    } catch {
      // An unavailable diagnostic sink must not prevent delivery of the result.
    }
    return {
      code: ExportResultCode.FAILED,
      error: new Error(`OTLP file export: ${kind}`),
    };
  }

  function exporter<Input>(
    signal: Signal,
    serialize: (data: Input) => Uint8Array | undefined,
  ) {
    const decoder = new TextDecoder();
    let closing: Promise<void> | undefined;

    async function write(data: Input): Promise<ExportResult> {
      let record: object;
      try {
        record = JSON.parse(decoder.decode(serialize(data)));
      } catch {
        return failure(signal, "serialization-failed");
      }
      try {
        await writer.write(signal, record);
      } catch (error) {
        return failure(
          signal,
          error instanceof JsonlFileError ? error : "write-failed",
        );
      }
      reportedLocks.clear();
      return { code: ExportResultCode.SUCCESS };
    }

    return {
      export(data: Input, callback: (result: ExportResult) => void): void {
        if (closing) callback(failure(signal, "closed"));
        else if (!queue.enqueue(async () => callback(await write(data))))
          callback(failure(signal, "queue-full"));
      },
      forceFlush: queue.flush,
      shutdown(): Promise<void> {
        return (closing ??= queue.afterPending(async () => {
          try {
            await writer.close(signal);
          } catch (error) {
            failure(
              signal,
              error instanceof JsonlFileError ? error : "write-failed",
            );
          }
        }));
      },
    };
  }

  return {
    traces: exporter(
      "traces",
      JsonTraceSerializer.serializeRequest,
    ) satisfies SpanExporter,
    metrics: exporter(
      "metrics",
      JsonMetricsSerializer.serializeRequest,
    ) satisfies PushMetricExporter,
    logs: exporter(
      "logs",
      JsonLogsSerializer.serializeRequest,
    ) satisfies LogRecordExporter,
    get dropped(): number {
      return dropped;
    },
    registerDroppedCounter(meter: Meter): void {
      meter
        .createObservableCounter("obs.telemetry.dropped", {
          valueType: ValueType.INT,
        })
        .addCallback((result) => result.observe(dropped));
    },
  };
}
