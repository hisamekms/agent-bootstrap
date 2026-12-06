import { readDeclarationAtCommit } from "../config/projects.ts";
import { gradingInputChanges, gradingInputDigest } from "./check-inputs.ts";
import type { CheckDefinition } from "./checks.ts";
import { canonicalJson, contentDigest } from "./model.ts";

function declaredInputs(definitions: readonly CheckDefinition[]) {
  return definitions.flatMap(({ inputs }) => inputs ?? []);
}

/** Detect changes using only declarations committed to the repository. */
export async function detectCheckApproval(
  gitDir: string,
  base: string,
  candidate: string,
) {
  const before = readDeclarationAtCommit(gitDir, base)?.checks ?? null;
  const after = readDeclarationAtCommit(gitDir, candidate)?.checks ?? null;
  const definitionChanged = canonicalJson(before) !== canonicalJson(after);
  const baseInputs = declaredInputs(before?.definitions ?? []);
  const candidateInputs = declaredInputs(after?.definitions ?? []);
  const [inputsChanged, approvalDigest] = await Promise.all([
    gradingInputChanges(gitDir, base, candidate, [
      ...new Set([...baseInputs, ...candidateInputs]),
    ]),
    gradingInputDigest(
      gitDir,
      candidate,
      candidateInputs,
      contentDigest(after?.definitions ?? []),
    ),
  ]);
  return {
    required: definitionChanged || inputsChanged.length > 0,
    definitionChanged,
    inputsChanged,
    approvalDigest,
  };
}

export interface CheckApprovalBinding {
  readonly base: string;
  readonly head: string;
  readonly checkDefinitionVersion: string;
  readonly reviewRuleVersion: string;
}

export function matchesCheckApprovalBinding(
  approved: CheckApprovalBinding,
  current: CheckApprovalBinding,
): boolean {
  return (
    approved.base === current.base &&
    approved.head === current.head &&
    approved.checkDefinitionVersion === current.checkDefinitionVersion &&
    approved.reviewRuleVersion === current.reviewRuleVersion
  );
}
