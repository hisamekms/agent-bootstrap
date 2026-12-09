import {
  isInstructionLayerCode,
  isInstructionLayerNext,
  validInstructionLayersRecord,
} from "../instruction-layers.ts";
import { declarationFailureNote } from "../environments/declarations.ts";
import { commitMessageRevisionNote } from "../commit-convention.ts";
import { codexFailureActions, isCodexFailureCode } from "../codex-exec.ts";
import { escapeTerminalControls } from "./analysis.ts";
import { validReviewCriterionIds } from "./review-criteria.ts";
import {
  failureGuide,
  workerNoChangesReason,
  workerNeedsScopeReason,
  workerPathRulesTooLargeReason,
} from "./operator-attention.ts";

export function safeErrorClass(value: unknown): string | undefined {
  if (
    typeof value === "string" &&
    /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/.test(value)
  )
    return value;
}

export function criterionOverrideText(id: unknown, evidence: string) {
  const ids = [id];
  if (!validReviewCriterionIds(ids)) return;
  return ["Executor に差し戻しました", ids[0], evidence]
    .filter(Boolean)
    .join(" · ");
}

const maxFieldLength = 4000;

export function boundField(value: string): string {
  // Bound the displayed string even when escaping expands its contents.
  const length = (text: string) =>
    escapeTerminalControls(JSON.stringify(text)).length;
  let end = Math.min(value.length, maxFieldLength);
  if (end === value.length && length(value) <= maxFieldLength) return value;

  let start = 0;
  while (start < end) {
    const middle = Math.ceil((start + end) / 2);
    if (length(`${value.slice(0, middle)}…`) <= maxFieldLength) start = middle;
    else end = middle - 1;
  }
  return `${value.slice(0, start)}…`;
}

export function executionDisplay(result: unknown): {
  code?: string;
  next?: string;
  errorClass?: string;
  projectInstructionsVersion?: number;
} {
  if (!result || typeof result !== "object") return {};
  const version =
    "instructionLayers" in result &&
    validInstructionLayersRecord(result.instructionLayers)
      ? result.instructionLayers.layers[1]?.version
      : undefined;
  const project =
    version === undefined ? {} : { projectInstructionsVersion: version };
  const code = "code" in result ? result.code : undefined;
  if (typeof code !== "string") return project;
  const errorClass =
    "errorClass" in result ? safeErrorClass(result.errorClass) : undefined;
  const next =
    code === "no-changes"
      ? workerNoChangesReason
      : code === "needs-scope"
        ? workerNeedsScopeReason
        : code === "worker-path-rules-too-large"
          ? workerPathRulesTooLargeReason
          : isCodexFailureCode(code)
            ? codexFailureActions[code]
            : isInstructionLayerCode(code) &&
                "next" in result &&
                isInstructionLayerNext(result.next)
              ? result.next
              : "next" in result &&
                  typeof result.next === "string" &&
                  (code === "secret-test-required" ||
                    code === "env-missing" ||
                    (code === "invalid-commit-subject" &&
                      result.next === commitMessageRevisionNote) ||
                    (code === "env-build-failed" &&
                      result.next === declarationFailureNote))
                ? result.next
                : undefined;
  return {
    ...project,
    code: escapeTerminalControls(boundField(code)),
    ...(errorClass && { errorClass }),
    ...(next !== undefined && {
      next: escapeTerminalControls(boundField(next)),
    }),
  };
}

export function instructionFailureDisplay(result: unknown) {
  const { code, next } = executionDisplay(result);
  if (isInstructionLayerCode(code) && next) return { code, next };
}

export function approvalFailureDisplay(result: unknown) {
  if (executionDisplay(result).code === "goal-text-too-large")
    return {
      code: "goal-text-too-large" as const,
      next: failureGuide("goal-text-too-large").outcome,
    };
  return instructionFailureDisplay(result);
}
