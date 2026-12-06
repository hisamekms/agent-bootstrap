import { readDeclarationAtCommit } from "../config/projects.ts";
import { gradingInputChanges, gradingInputDigest } from "./check-inputs.ts";
import { checksContent, type CheckDefinition } from "./checks.ts";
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
  const approvedChecks = after ? checksContent(after) : null;
  // Taking inputs from the approved base is deferred to a later PR.
  // For now, treat declared inputs as protected files in the candidate.
  const [inputsChanged, inputDigest] = await Promise.all([
    gradingInputChanges(gitDir, base, candidate, [
      ...new Set([...baseInputs, ...candidateInputs]),
    ]),
    gradingInputDigest(
      gitDir,
      candidate,
      candidateInputs,
      contentDigest(approvedChecks),
    ),
  ]);
  return {
    required: definitionChanged || inputsChanged.length > 0,
    definitionChanged,
    inputsChanged,
    approvalDigest: contentDigest({
      checks: approvedChecks,
      gradingInputDigest: inputDigest,
    }),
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
  const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  return (
    approved.base === current.base &&
    approved.head === current.head &&
    approved.checkDefinitionVersion === current.checkDefinitionVersion &&
    approved.reviewRuleVersion === current.reviewRuleVersion &&
    fullSha.test(current.base) &&
    fullSha.test(current.head) &&
    [current.checkDefinitionVersion, current.reviewRuleVersion].every(
      (version) => typeof version === "string" && version.trim().length > 0,
    )
  );
}
