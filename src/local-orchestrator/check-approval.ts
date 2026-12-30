import { storedObject } from "./stored-json.ts";
import {
  ProjectDeclarationReadError,
  readDeclarationAtCommit,
} from "../config/projects.ts";
import {
  checkApprovalBindingMatches,
  checkCheckApprovalRecord,
} from "../generated/domain/Workflow.ts";
import { ConfigError } from "../config/messages.ts";
import { gradingInputChanges, gradingInputDigest } from "./check-inputs.ts";
import type { ProfileName } from "../sandbox-profiles.ts";
import {
  checksContent,
  parseChecksConfig,
  requireV2CheckInputs,
  resolveChecks,
  type ChecksConfig,
  type CheckDefinition,
} from "./checks.ts";
import { canonicalJson, contentDigest } from "./model.ts";
import { VerificationConfigError } from "./verification.ts";

function declaredInputs(definitions: readonly CheckDefinition[]) {
  return definitions.flatMap(({ inputs }) => inputs ?? []);
}

export function checkApprovalInputPatterns({
  baseChecks,
  candidateChecks,
}: ReturnType<typeof pinnedCheckConfiguration>) {
  return [
    ...new Set([
      ...declaredInputs(baseChecks?.definitions ?? []),
      ...declaredInputs(candidateChecks?.definitions ?? []),
    ]),
  ];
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

export class BaseCheckConfigurationError extends Error {}

function invalidCheckConfiguration(
  error: unknown,
): error is ConfigError | VerificationConfigError {
  return (
    error instanceof VerificationConfigError ||
    (error instanceof ConfigError &&
      !(error instanceof ProjectDeclarationReadError))
  );
}

export function pinnedCheckConfiguration(
  config: CheckConfiguration,
  base: string,
  candidate = base,
) {
  let before: ChecksConfig | undefined;
  let local: ReturnType<CheckConfiguration["readLocal"]>;
  let baseChecks: ReturnType<typeof resolveChecks>;
  try {
    before = readDeclarationAtCommit(config.gitDir, base)?.checks;
    local = config.readLocal();
    requireV2CheckInputs(before);
    requireV2CheckInputs(local.checks);
    baseChecks = resolveChecks(
      before,
      local.checks,
      local.hostChecks,
      local.profile,
    );
  } catch (error) {
    if (invalidCheckConfiguration(error))
      throw new BaseCheckConfigurationError("check-config-invalid", {
        cause: error,
      });
    throw error;
  }
  let after = before;
  let candidateChecks = baseChecks;
  if (candidate !== base) {
    try {
      after = readDeclarationAtCommit(config.gitDir, candidate)?.checks;
      requireV2CheckInputs(after);
      candidateChecks = resolveChecks(
        after,
        local.checks,
        local.hostChecks,
        local.profile,
      );
    } catch (error) {
      if (!invalidCheckConfiguration(error)) throw error;
      const message =
        error instanceof VerificationConfigError
          ? `${error.key}. ${error.hint}`
          : error.message;
      throw new CandidateCheckDeclarationError(message, { cause: error });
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
  const { candidateChecks, definitionChanged, configVersion } = config;
  const inputs = checkApprovalInputPatterns(config);
  const [inputsChanged, inputDigest] = await Promise.all([
    gradingInputChanges(gitDir, base, candidate, inputs),
    gradingInputDigest(
      gitDir,
      candidate,
      inputs,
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

function readableCheckDefinition(value: unknown): boolean {
  if (value === null) return true;
  const content = storedObject(value);
  if (content?.v !== 1 || !Array.isArray(content.protectedPaths)) return false;
  const { v: _version, ...checks } = content;
  try {
    parseChecksConfig(checks, "approved");
    return true;
  } catch (error) {
    if (error instanceof VerificationConfigError) return false;
    throw error;
  }
}

export function readableCheckDefinitionDiff(value: unknown): boolean {
  if (value === null) return true;
  const diff = storedObject(value);
  return (
    diff !== null &&
    readableCheckDefinition(diff.before) &&
    readableCheckDefinition(diff.after) &&
    (diff.before !== null || diff.after !== null)
  );
}

export function parseCheckApprovalBinding(
  value: unknown,
): CheckApprovalBinding | null {
  const saved = storedObject(value);
  if (!saved) return null;
  const { base, head, checkDefinitionVersion, reviewRuleVersion } = saved;
  if (
    typeof base !== "string" ||
    typeof head !== "string" ||
    typeof checkDefinitionVersion !== "string" ||
    typeof reviewRuleVersion !== "string"
  )
    return null;
  return { base, head, checkDefinitionVersion, reviewRuleVersion };
}

export function matchesCheckApprovalBinding(
  approved: CheckApprovalBinding,
  current: CheckApprovalBinding,
): boolean {
  return (
    validCheckApprovalBinding(current) &&
    checkApprovalBindingMatches(
      checkApprovalRecord(approved),
      checkApprovalRecord(current),
    )
  );
}

export function validCheckApprovalBinding(binding: CheckApprovalBinding) {
  return checkCheckApprovalRecord(checkApprovalRecord(binding)).length === 0;
}

function checkApprovalRecord(binding: CheckApprovalBinding) {
  const base = approvalText(binding?.base) ?? "";
  const head = approvalText(binding?.head) ?? "";
  const checkDefinitionVersion =
    approvalText(binding?.checkDefinitionVersion) ?? "";
  const reviewRuleVersion = approvalText(binding?.reviewRuleVersion) ?? "";
  return {
    base,
    head,
    checkDefinitionVersion,
    reviewRuleVersion,
    checkVersionPresent: checkDefinitionVersion.trim().length > 0,
    reviewVersionPresent: reviewRuleVersion.trim().length > 0,
  };
}

export function approvalText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
