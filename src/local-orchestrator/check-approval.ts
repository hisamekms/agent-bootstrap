import {
  ProjectDeclarationReadError,
  readDeclarationAtCommit,
} from "../config/projects.ts";
import { ConfigError } from "../config/messages.ts";
import { gradingInputChanges, gradingInputDigest } from "./check-inputs.ts";
import type { ProfileName } from "../sandbox-profiles.ts";
import {
  checksContent,
  resolveChecks,
  type ChecksConfig,
  type CheckDefinition,
} from "./checks.ts";
import { canonicalJson, contentDigest } from "./model.ts";
import { VerificationConfigError } from "./verification.ts";

function declaredInputs(definitions: readonly CheckDefinition[]) {
  return definitions.flatMap(({ inputs }) => inputs ?? []);
}

export interface CheckConfiguration {
  gitDir: string;
  readLocal(): {
    checks?: ChecksConfig | undefined;
    hostChecks?: readonly { name: string }[] | undefined;
    profile?: ProfileName | undefined;
  };
}

export class CandidateCheckDeclarationError extends Error {}

export function pinnedCheckConfiguration(
  config: CheckConfiguration,
  base: string,
  candidate = base,
) {
  const before = readDeclarationAtCommit(config.gitDir, base)?.checks;
  const { checks, hostChecks, profile } = config.readLocal();
  const baseChecks = resolveChecks(before, checks, hostChecks, profile);
  let after = before;
  let candidateChecks = baseChecks;
  if (candidate !== base) {
    try {
      after = readDeclarationAtCommit(config.gitDir, candidate)?.checks;
      candidateChecks = resolveChecks(after, checks, hostChecks, profile);
    } catch (error) {
      if (
        error instanceof ConfigError &&
        !(error instanceof ProjectDeclarationReadError)
      )
        throw new CandidateCheckDeclarationError(error.message, {
          cause: error,
        });
      if (error instanceof VerificationConfigError)
        throw new CandidateCheckDeclarationError(
          `${error.key}. ${error.hint}`,
          { cause: error },
        );
      throw error;
    }
  }
  const beforeContent = before ? checksContent(before) : null;
  const afterContent = after ? checksContent(after) : null;
  const definitionChanged =
    canonicalJson(beforeContent) !== canonicalJson(afterContent);
  return {
    baseChecks,
    candidateChecks,
    definitionChanged,
    definitionDiff: definitionChanged
      ? { before: beforeContent, after: afterContent }
      : null,
    configVersion: contentDigest({
      base: baseChecks?.digest ?? null,
      candidate: candidateChecks?.digest ?? null,
      declaration: afterContent,
    }),
  };
}

/** Compare the declared grading inputs of the trusted and proposed layers. */
export async function detectCheckApproval(
  gitDir: string,
  base: string,
  candidate: string,
  config = pinnedCheckConfiguration(
    { gitDir, readLocal: () => ({}) },
    base,
    candidate,
  ),
) {
  const { baseChecks, candidateChecks, definitionChanged, configVersion } =
    config;
  const baseInputs = declaredInputs(baseChecks?.definitions ?? []);
  const candidateInputs = declaredInputs(candidateChecks?.definitions ?? []);
  const [inputsChanged, inputDigest] = await Promise.all([
    gradingInputChanges(gitDir, base, candidate, [
      ...new Set([...baseInputs, ...candidateInputs]),
    ]),
    gradingInputDigest(
      gitDir,
      candidate,
      candidateInputs,
      candidateChecks?.digest ?? contentDigest(null),
    ),
  ]);
  return {
    required: definitionChanged || inputsChanged.length > 0,
    definitionChanged,
    inputsChanged,
    approvalDigest: contentDigest({ configVersion, inputDigest }),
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
  const fullSha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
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
