import {
  RESEARCH_REPORT_MAX_BYTES,
  RESEARCH_REPORT_MAX_SOURCES,
} from "../research-tool.ts";
import { validPackageName } from "../environments/lock.ts";
import { createHash } from "node:crypto";
import { types } from "node:util";
import {
  RESEARCH_QUESTION_MAX_BYTES,
  SANDBOX_COMMAND_INPUT_LIMIT,
  TASK_EXECUTION_LIMIT_MS,
} from "../sandbox-runtime.ts";
import {
  isBunProfile,
  ROLE_PROFILES,
  type BunProfileName,
  type ProfileName,
} from "../sandbox-profiles.ts";

export const ACTOR_KINDS = Object.freeze([
  "Concierge",
  "Planner",
  "Researcher",
  "Executor",
  "Reviewer",
] as const);
export type ActorKind = (typeof ACTOR_KINDS)[number];
// Gates accepted in configurable policy layers. Host-check policy is an invariant.
export const GATES = Object.freeze([
  "goal-registration",
  "task-registration",
  "integration",
] as const);
export type PolicyGate = (typeof GATES)[number];
export type Gate = PolicyGate | "host-check";
export type Policy = "human" | "agent";
export type PolicySet = Partial<Record<PolicyGate, Policy>>;
export const TASK_CATEGORIES = [
  "bugfix",
  "docs",
  "test",
  "refactor",
  "feature",
  "chore",
] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];
export type PolicySource = "default" | "request" | "goal" | "task";

export interface Budgets {
  readonly maxExecutionMs: number;
  readonly maxRetries: number;
  readonly maxTokens: number;
}
export interface GoalScope {
  readonly paths: readonly string[];
  readonly profiles: readonly ProfileName[];
  readonly actors: readonly ActorKind[];
  readonly maxTasks: number;
  readonly budgets: Budgets;
}
export interface GoalContent {
  readonly title: string;
  readonly description: string;
  readonly acceptance: readonly string[];
  readonly scope: GoalScope;
  readonly policies?: PolicySet;
  readonly dependsOn?: readonly string[];
}

// In the split Planner input, description and acceptance are raw UTF-8 files,
// while scope.paths stays JSON-encoded in goal.json. Charge the encoded array
// to both budgets. Its 240 KiB cap leaves 16 KiB in goal.json for the bounded
// metadata and text file references. The 1 MiB workspace leaves 512 KiB for
// these Goal fields after reserving a full request file, both instruction
// files, and 80 KiB for other Goal metadata, Task summaries and context.
// The model tests check these budgets against the actual adapter limits.
export const GOAL_TEXT_MAX_BYTES = 512 * 1024;
export const GOAL_PATHS_JSON_MAX_BYTES = 240 * 1024;
// Keep the quoted package list within the guest command argument limit.
export const maxNamedUpdatePackages = 256;

export interface DeclaredEnvironmentUpdate {
  readonly adapter: "bun";
  readonly packages: "all" | readonly string[];
  readonly allowMajor: boolean;
}

export interface TaskContent {
  readonly goalId: string;
  readonly title: string;
  readonly description: string;
  readonly acceptance: readonly string[];
  readonly actor: "Executor" | "Researcher";
  readonly category?: TaskCategory;
  readonly profile: ProfileName;
  readonly paths: readonly string[];
  readonly dependsOn: readonly string[];
  readonly supersedes?: string;
  readonly environment?: { readonly update: DeclaredEnvironmentUpdate };
  readonly budgets: Budgets;
  readonly policies?: PolicySet;
}

export interface ResearchReport {
  readonly report: string;
  readonly sources: readonly {
    readonly url: string;
    readonly title: string;
  }[];
}

export type ResearchCaller = Exclude<ActorKind, "Researcher">;

export function validateResearchQuestion(value: unknown): string {
  const question = string(value, 1, RESEARCH_QUESTION_MAX_BYTES);
  if (
    !question.trim() ||
    !question.isWellFormed() ||
    Buffer.byteLength(question) > RESEARCH_QUESTION_MAX_BYTES ||
    Buffer.byteLength(JSON.stringify({ question })) >
      SANDBOX_COMMAND_INPUT_LIMIT ||
    /(?![\n\t])\p{Cc}/u.test(question)
  )
    throw new ContractError();
  return question;
}

export function validateResearchReport(value: unknown): ResearchReport {
  const input = fields(value, ["report", "sources"]);
  const { report } = input;
  if (
    typeof report !== "string" ||
    !report ||
    Buffer.byteLength(report) > RESEARCH_REPORT_MAX_BYTES
  )
    throw new ContractError();
  const sources = array(
    input.sources,
    0,
    RESEARCH_REPORT_MAX_SOURCES,
    (value) => {
      const source = fields(value, ["url", "title"]);
      const url = string(source.url, 1, 2048);
      const { title } = source;
      if (
        Buffer.byteLength(url) > 2048 ||
        !/^https:\/\/[^/\\?#\s]/i.test(url) ||
        !URL.canParse(url) ||
        typeof title !== "string" ||
        title.length > 400 ||
        [...title].length > 200
      )
        throw new ContractError();
      return { url, title };
    },
  );
  return freeze({ report, sources });
}

export interface IntegrationContent {
  readonly taskId: string;
  readonly goalId: string;
  readonly branch: string;
  readonly base: string;
  readonly candidate: string;
  readonly digest: string;
  readonly changedPaths: readonly string[];
  readonly grantedPaths?: readonly string[];
  readonly symlinks?: readonly string[];
  readonly verified?: boolean;
  readonly verificationSelection?: VerificationSelection;
  readonly review: { readonly result: "pass"; readonly notes?: string };
}

export const VERIFICATION_STEP_LIMIT = 16;
// Leave space in the 4096-byte journal record for 16 results and their
// omission counts, plus the failing step, tail digest and note digest.
export const VERIFICATION_MATCHED_PATH_BYTES = 256;

export function verificationStepName(value: unknown): string {
  const name = string(value, 1, 64);
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new ContractError();
  return name;
}

export type VerificationStepMatch = {
  readonly name: string;
  readonly matchedPaths: readonly string[];
  readonly matchedPathsOmitted?: number;
};

export type VerificationSelection = {
  readonly declarationDigest: string;
  readonly matchesDigest: string;
  readonly steps: readonly (VerificationStepMatch &
    (
      | {
          readonly status: "ran";
          readonly reason: "always" | "matched" | "diff-unavailable";
        }
      | { readonly status: "skipped"; readonly reason: "no-trigger" }
    ))[];
};

export function verificationStepMatch(
  data: Record<string, unknown>,
): VerificationStepMatch {
  return {
    name: verificationStepName(data.name),
    matchedPaths: unique(
      data.matchedPaths,
      0,
      VERIFICATION_MATCHED_PATH_BYTES,
      (value) => {
        const path = scopePath(value);
        if (path.endsWith("/")) throw new ContractError();
        return path;
      },
    ),
    ...(Object.hasOwn(data, "matchedPathsOmitted") && {
      matchedPathsOmitted: integer(data.matchedPathsOmitted, 1, 10_000),
    }),
  };
}

export function checkVerificationStepMatches(
  steps: readonly VerificationStepMatch[],
) {
  const bytes = steps.reduce(
    (total, { matchedPaths }) =>
      total + Buffer.byteLength(JSON.stringify(matchedPaths)) - 2,
    0,
  );
  if (
    bytes > VERIFICATION_MATCHED_PATH_BYTES ||
    new Set(steps.map(({ name }) => name)).size !== steps.length
  )
    throw new ContractError();
}

export function validateVerificationSelection(
  value: unknown,
): VerificationSelection {
  const data = fields(value, ["declarationDigest", "matchesDigest", "steps"]);
  const digest = (value: unknown) => {
    if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
      throw new ContractError();
    return value;
  };
  const steps = array(data.steps, 1, VERIFICATION_STEP_LIMIT, (step) => {
    const entry = fields(step, [
      "name",
      "status",
      "reason",
      "matchedPaths",
      "matchedPathsOmitted",
    ]);
    const match = verificationStepMatch(entry);
    const status = oneOf(entry.status, ["ran", "skipped"]);
    const matched =
      match.matchedPaths.length > 0 || match.matchedPathsOmitted !== undefined;
    if (matched !== (entry.reason === "matched")) throw new ContractError();
    return status === "skipped"
      ? { ...match, status, reason: oneOf(entry.reason, ["no-trigger"]) }
      : {
          ...match,
          status,
          reason: oneOf(entry.reason, [
            "always",
            "matched",
            "diff-unavailable",
          ]),
        };
  });
  checkVerificationStepMatches(steps);
  if (!steps.some(({ reason }) => reason === "always"))
    throw new ContractError();
  return {
    declarationDigest: digest(data.declarationDigest),
    matchesDigest: digest(data.matchesDigest),
    steps,
  };
}

export function goalBranch(goalId: string): string {
  const prefix = goalId.split("-")[0];
  if (!prefix || !/^[a-f0-9]{8}$/.test(prefix)) throw new ContractError();
  return `lo/goal-${prefix}`;
}

export function validateIntegrationContent(value: unknown): IntegrationContent {
  const input = fields(value, [
    "taskId",
    "goalId",
    "branch",
    "base",
    "candidate",
    "digest",
    "changedPaths",
    "grantedPaths",
    "symlinks",
    "verified",
    "verificationSelection",
    "review",
  ]);
  const goalId = identifier(input.goalId);
  const branch = goalBranch(goalId);
  const oid = (value: unknown, length: number) => {
    const hash = string(value, length, length);
    if (!/^[a-f0-9]+$/.test(hash)) throw new ContractError();
    return hash;
  };
  if (input.branch !== branch) throw new ContractError();
  const review = fields(input.review, ["result", "notes"]);
  const changedPaths = unique(input.changedPaths, 1, 10_000, (value) => {
    const name = scopePath(value);
    if (name.endsWith("/")) throw new ContractError();
    return name;
  });
  const symlinks = Object.hasOwn(input, "symlinks")
    ? unique(input.symlinks, 0, changedPaths.length, scopePath)
    : undefined;
  const verified = input.verified;
  if (Object.hasOwn(input, "verified") && typeof verified !== "boolean")
    throw new ContractError();
  const changed = new Set(changedPaths);
  const grantedPaths = Object.hasOwn(input, "grantedPaths")
    ? unique(input.grantedPaths, 0, changedPaths.length, scopePath)
    : undefined;
  if (
    [...(symlinks ?? []), ...(grantedPaths ?? [])].some(
      (name) => !changed.has(name),
    )
  )
    throw new ContractError();
  const selection = Object.hasOwn(input, "verificationSelection")
    ? validateVerificationSelection(input.verificationSelection)
    : undefined;
  if (
    selection &&
    (verified !== true ||
      selection.steps.some(
        ({ matchedPaths, matchedPathsOmitted }) =>
          matchedPaths.length + (matchedPathsOmitted ?? 0) > changed.size ||
          matchedPaths.some((path) => !changed.has(path)),
      ))
  )
    throw new ContractError();
  return freeze({
    taskId: identifier(input.taskId),
    goalId,
    branch,
    base: oid(input.base, 40),
    candidate: oid(input.candidate, 40),
    digest: oid(input.digest, 64),
    changedPaths,
    ...(grantedPaths && { grantedPaths }),
    ...(symlinks === undefined ? {} : { symlinks }),
    ...(typeof verified === "boolean" ? { verified } : {}),
    ...(selection && { verificationSelection: selection }),
    review: {
      result: oneOf(review.result, ["pass"]),
      ...(Object.hasOwn(review, "notes")
        ? { notes: string(review.notes, 1, 2048) }
        : {}),
    },
  });
}

export class ContractError extends Error {
  constructor() {
    super("Invalid local orchestrator input");
    this.name = "ContractError";
  }
}

/**
 * A contract failure that names the failing field and its fixed constraint.
 * The message stays generic, and neither part repeats the input.
 */
export class ContractFieldError extends ContractError {
  readonly field: string;
  readonly constraint: string;
  constructor(field: string, constraint: string) {
    super();
    this.field = field;
    this.constraint = constraint;
  }
}

/** Name the field for the innermost contract failure in parse. */
export function atField<T>(
  field: string,
  constraint: string,
  parse: () => T,
): T {
  try {
    return parse();
  } catch (error) {
    if (
      error instanceof ContractError &&
      !(error instanceof ContractFieldError) &&
      !(error instanceof GoalTextTooLargeError)
    )
      throw new ContractFieldError(field, constraint);
    throw error;
  }
}

export class GoalTextTooLargeError extends ContractError {
  override message = `Goal description, acceptance and JSON-encoded scope.paths must total at most ${GOAL_TEXT_MAX_BYTES} UTF-8 bytes, with at most ${GOAL_PATHS_JSON_MAX_BYTES} bytes for scope.paths`;
}

export function fields(
  value: unknown,
  allowed: readonly string[],
): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== "object" ||
    types.isProxy(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new ContractError();
  const copy: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== "string" ||
      !allowed.includes(key) ||
      !descriptor?.enumerable ||
      !("value" in descriptor)
    )
      throw new ContractError();
    copy[key] = descriptor.value;
  }
  return copy;
}

export function oneOf<T extends string>(
  value: unknown,
  choices: readonly T[],
): T {
  if (typeof value !== "string" || !choices.some((choice) => choice === value))
    throw new ContractError();
  return value as T;
}

export function integer(value: unknown, min: number, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new ContractError();
  return value === 0 ? 0 : value;
}

export function string(value: unknown, min: number, max: number): string {
  if (
    typeof value !== "string" ||
    value.length < min ||
    value.length > max ||
    value.includes("\0")
  )
    throw new ContractError();
  return value;
}

export function gitCommit(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
  )
    throw new ContractError();
  return value;
}

export function identifier(value: unknown): string {
  const id = string(value, 1, 200);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/.test(id)) throw new ContractError();
  return id;
}

export function array<T>(
  value: unknown,
  min: number,
  max: number,
  parse: (item: unknown, index: number) => T,
): T[] {
  if (
    types.isProxy(value) ||
    !Array.isArray(value) ||
    value.length < min ||
    value.length > max ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    throw new ContractError();
  return Array.from({ length: value.length }, (_, index) => {
    const entry = Object.getOwnPropertyDescriptor(value, index);
    if (!entry?.enumerable || !("value" in entry)) throw new ContractError();
    return parse(entry.value, index);
  });
}

export function unique<T>(
  value: unknown,
  min: number,
  max: number,
  parse: (item: unknown) => T,
): T[] {
  const items = array(value, min, max, parse);
  if (new Set(items).size !== items.length) throw new ContractError();
  return items;
}

export function scopePath(value: unknown): string {
  const name = string(value, 1, 4096);
  const segments = name.replace(/\/$/, "").split("/");
  if (
    /[\\\p{Cc}\p{Cs}]/u.test(name) ||
    /^[a-z]:/i.test(name) ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  )
    throw new ContractError();
  return name;
}

export function triggerPaths(value: unknown): string[] {
  return array(value, 1, 64, scopePath);
}

export function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function validatePolicies(value: unknown): PolicySet {
  const input = fields(value, GATES);
  const policies: PolicySet = {};
  for (const gate of GATES) {
    if (Object.hasOwn(input, gate))
      policies[gate] = oneOf(input[gate], ["human", "agent"]);
  }
  return freeze(policies);
}

const budgetKeys = ["maxExecutionMs", "maxRetries", "maxTokens"] as const;
const profiles = ROLE_PROFILES.Worker;

export function targetTaskProfiles(toolchain: BunProfileName) {
  return profiles.filter(
    (profile) => !isBunProfile(profile) || profile === toolchain,
  );
}

export function defaultGoalProfiles(toolchain: BunProfileName) {
  return [
    toolchain,
    ...targetTaskProfiles(toolchain).filter((profile) => profile !== toolchain),
  ];
}

export function mismatchesToolchain(
  profile: ProfileName,
  toolchain: BunProfileName,
) {
  return isBunProfile(profile) && profile !== toolchain;
}

export const BUDGET_LIMITS = Object.freeze({
  maxExecutionMs: { minimum: 1, maximum: TASK_EXECUTION_LIMIT_MS },
  maxRetries: { minimum: 0, maximum: 10 },
  maxTokens: { minimum: 1, maximum: 10_000_000 },
});
export const CONTENT_TEXT_LIMITS = Object.freeze({
  title: 200,
  description: 20_000,
  acceptanceItems: 32,
  acceptanceItem: 20_000,
  goalPaths: 64,
  goalDependsOn: 8,
  maxTasks: 1000,
});

function budgets(value: unknown, field: string): Budgets {
  const input = atField(
    field,
    "must be an object with exactly maxExecutionMs, maxRetries and maxTokens",
    () => fields(value, budgetKeys),
  );
  const limit = (key: (typeof budgetKeys)[number]) => {
    const { minimum, maximum } = BUDGET_LIMITS[key];
    return atField(
      `${field}.${key}`,
      `is required and must be an integer from ${minimum} to ${maximum}`,
      () => integer(input[key], minimum, maximum),
    );
  };
  return {
    maxExecutionMs: limit("maxExecutionMs"),
    maxRetries: limit("maxRetries"),
    maxTokens: limit("maxTokens"),
  };
}

const sharedKeys = ["title", "description", "acceptance", "policies"];

function shared(input: Record<string, unknown>) {
  const title = atField(
    "title",
    `is required and must be a string of 1 to ${CONTENT_TEXT_LIMITS.title} characters with no control characters or line breaks`,
    () => {
      const title = string(input.title, 1, CONTENT_TEXT_LIMITS.title);
      if (/\p{Cc}/u.test(title)) throw new ContractError();
      return title;
    },
  );
  return {
    title,
    description: atField(
      "description",
      `is required and must be a string of at most ${CONTENT_TEXT_LIMITS.description} characters (it may be empty)`,
      () => string(input.description, 0, CONTENT_TEXT_LIMITS.description),
    ),
    acceptance: atField(
      "acceptance",
      `is required and must be an array of 1 to ${CONTENT_TEXT_LIMITS.acceptanceItems} distinct non-empty strings of at most ${CONTENT_TEXT_LIMITS.acceptanceItem} characters each`,
      () =>
        unique(
          input.acceptance,
          1,
          CONTENT_TEXT_LIMITS.acceptanceItems,
          (item) => string(item, 1, CONTENT_TEXT_LIMITS.acceptanceItem),
        ),
    ),
    ...(Object.hasOwn(input, "policies")
      ? {
          policies: atField(
            "policies",
            `must be an object whose optional keys ${GATES.join(", ")} each take human or agent`,
            () => validatePolicies(input.policies),
          ),
        }
      : {}),
  };
}

export function validateGoalContent(
  value: unknown,
  defaultToolchain?: BunProfileName,
): GoalContent {
  const goal = parseStoredGoalContent(value, defaultToolchain);
  if (!goal.description.isWellFormed())
    throw new ContractFieldError(
      "description",
      "must be well-formed Unicode text",
    );
  if (goal.acceptance.some((item) => !item.isWellFormed()))
    throw new ContractFieldError(
      "acceptance",
      "must contain only well-formed Unicode text",
    );
  assertGoalTextSize(goal);
  return goal;
}

export function assertGoalTextSize({
  description,
  acceptance,
  scope: { paths },
}: GoalContent) {
  const pathBytes = Buffer.byteLength(JSON.stringify(paths));
  if (
    pathBytes > GOAL_PATHS_JSON_MAX_BYTES ||
    acceptance.reduce(
      (bytes, item) => bytes + Buffer.byteLength(item),
      pathBytes + Buffer.byteLength(description),
    ) > GOAL_TEXT_MAX_BYTES
  )
    throw new GoalTextTooLargeError();
}

/** Preserve historical records so operators can still inspect and discard them. */
export function parseStoredGoalContent(
  value: unknown,
  defaultToolchain?: BunProfileName,
): GoalContent {
  const input = atField(
    "(root)",
    "must be an object with title, description, acceptance and scope, and optionally policies and dependsOn, and no other fields",
    () => fields(value, [...sharedKeys, "scope", "dependsOn"]),
  );
  const scope = atField(
    "scope",
    `is required and must be an object with paths, actors, maxTasks and budgets, and optionally profiles, and no other fields`,
    () =>
      fields(input.scope, [
        "paths",
        "profiles",
        "actors",
        "maxTasks",
        "budgets",
      ]),
  );
  const limits = CONTENT_TEXT_LIMITS;
  return freeze({
    ...shared(input),
    ...(Object.hasOwn(input, "dependsOn") && {
      dependsOn: atField(
        "dependsOn",
        `must be an array of 1 to ${limits.goalDependsOn} distinct registered Goal refs such as G17 or Goal IDs (UUIDs)`,
        () =>
          unique(input.dependsOn, 1, limits.goalDependsOn, (item) => {
            const id = identifier(item);
            if (/^g[0-9]+$/i.test(id)) return id.toUpperCase();
            if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id))
              throw new ContractError();
            return id;
          }),
      ),
    }),
    scope: {
      paths: atField(
        "scope.paths",
        `is required and must be an array of 1 to ${limits.goalPaths} distinct repository-relative paths with no empty, "." or ".." segments, backslashes, drive letters or control characters`,
        () => unique(scope.paths, 1, limits.goalPaths, scopePath),
      ),
      profiles:
        defaultToolchain !== undefined && !Object.hasOwn(scope, "profiles")
          ? defaultGoalProfiles(defaultToolchain)
          : atField(
              "scope.profiles",
              `must be an array of distinct profiles from ${(defaultToolchain === undefined ? profiles : targetTaskProfiles(defaultToolchain)).join(", ")}`,
              () =>
                unique(scope.profiles, 0, profiles.length, (item) =>
                  oneOf(item, profiles),
                ),
            ),
      actors: atField(
        "scope.actors",
        `is required and must be an array of distinct actors from ${ACTOR_KINDS.slice(1).join(", ")}`,
        () =>
          unique(scope.actors, 0, 4, (item) =>
            oneOf(item, ACTOR_KINDS.slice(1)),
          ),
      ),
      maxTasks: atField(
        "scope.maxTasks",
        `is required and must be an integer from 1 to ${limits.maxTasks}`,
        () => integer(scope.maxTasks, 1, limits.maxTasks),
      ),
      budgets: budgets(scope.budgets, "scope.budgets"),
    },
  });
}

function validateTaskEnvironment(
  value: unknown,
  actor: TaskContent["actor"],
  profile: ProfileName,
  paths: readonly string[],
) {
  if (
    actor !== "Executor" ||
    !isBunProfile(profile) ||
    !allowsPath(paths, "bun.lock") ||
    !allowsPath(paths, "package.json")
  )
    throw new ContractError();
  const { update } = fields(value, ["update"]);
  const { adapter, packages, allowMajor } = fields(update, [
    "adapter",
    "packages",
    "allowMajor",
  ]);
  if (typeof allowMajor !== "boolean" || (allowMajor && packages === "all"))
    throw new ContractError();
  return {
    update: {
      adapter: oneOf(adapter, ["bun"]),
      packages:
        packages === "all"
          ? ("all" as const)
          : unique(packages, 1, maxNamedUpdatePackages, (name) => {
              if (!validPackageName(name)) throw new ContractError();
              return name;
            }),
      allowMajor,
    },
  };
}

export function validateTaskContent(value: unknown): TaskContent {
  const input = atField(
    "(root)",
    "must be an object with goalId, title, description, acceptance, actor, profile, paths, dependsOn and budgets, and optionally category, policies, supersedes and environment, and no other fields",
    () =>
      fields(value, [
        ...sharedKeys,
        "goalId",
        "actor",
        "category",
        "profile",
        "paths",
        "dependsOn",
        "supersedes",
        "budgets",
        "environment",
      ]),
  );
  const actor = atField(
    "actor",
    "is required and must be Executor or Researcher",
    () => oneOf(input.actor, ["Executor", "Researcher"] as const),
  );
  const profile = atField(
    "profile",
    `is required and must be one of ${profiles.join(", ")}`,
    () => oneOf(input.profile, profiles),
  );
  const paths =
    actor === "Executor"
      ? atField(
          "paths",
          `is required and must be an array of 1 to ${CONTENT_TEXT_LIMITS.goalPaths} distinct repository-relative paths with no empty, "." or ".." segments, backslashes, drive letters or control characters`,
          () =>
            unique(input.paths, 1, CONTENT_TEXT_LIMITS.goalPaths, scopePath),
        )
      : atField("paths", "must be an empty array for a Researcher Task", () =>
          unique(input.paths, 0, 0, scopePath),
        );
  return freeze({
    ...shared(input),
    goalId: atField(
      "goalId",
      "is required and must be a registered Goal ID",
      () => identifier(input.goalId),
    ),
    actor,
    ...(Object.hasOwn(input, "category")
      ? {
          category: atField(
            "category",
            `must be one of ${TASK_CATEGORIES.join(", ")}`,
            () => oneOf(input.category, TASK_CATEGORIES),
          ),
        }
      : {}),
    profile,
    ...(Object.hasOwn(input, "environment")
      ? {
          environment: atField(
            "environment",
            "must be { update: { adapter: bun, packages: all or package names, allowMajor } } on an Executor Task with a Bun profile whose paths allow package.json and bun.lock; allowMajor must be false with all",
            () =>
              validateTaskEnvironment(input.environment, actor, profile, paths),
          ),
        }
      : {}),
    paths,
    dependsOn: atField(
      "dependsOn",
      "is required and must be an array of distinct Task IDs (it may be empty)",
      () => unique(input.dependsOn, 0, 1000, identifier),
    ),
    ...(Object.hasOwn(input, "supersedes")
      ? {
          supersedes: atField("supersedes", "must be a Task ID", () =>
            identifier(input.supersedes),
          ),
        }
      : {}),
    budgets: budgets(input.budgets, "budgets"),
  });
}

export function canonicalJson(value: unknown, maxBytes = Infinity): string {
  const chunks: string[] = [];
  let bytes = 0;
  function append(chunk: string): void {
    bytes += Buffer.byteLength(chunk);
    if (bytes > maxBytes) throw new ContractError();
    chunks.push(chunk);
  }
  function write(item: unknown, depth: number): void {
    if (depth > 64 || types.isProxy(item)) throw new ContractError();
    if (
      item === null ||
      typeof item === "boolean" ||
      typeof item === "string" ||
      (typeof item === "number" && Number.isFinite(item))
    ) {
      append(JSON.stringify(item));
      return;
    }
    if (Array.isArray(item)) {
      append("[");
      array(item, 0, maxBytes, (child, index) => {
        if (index > 0) append(",");
        write(child, depth + 1);
      });
      append("]");
      return;
    }
    if (typeof item !== "object") throw new ContractError();
    const keys = Object.keys(item).sort();
    const input = fields(item, keys);
    append("{");
    for (const [index, key] of keys.entries()) {
      if (index > 0) append(",");
      append(JSON.stringify(key));
      append(":");
      write(input[key], depth + 1);
    }
    append("}");
  }
  write(value, 0);
  return chunks.join("");
}

export function contentDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

export function taskLimitReasons(
  goal: GoalContent,
  task: TaskContent,
  registeredTaskCount: number,
): string[] {
  const reasons: string[] = [];
  for (const key of ["maxExecutionMs", "maxRetries"] as const) {
    if (task.budgets[key] > goal.scope.budgets[key]) reasons.push(key);
  }
  if (registeredTaskCount >= goal.scope.maxTasks) reasons.push("maxTasks");
  return reasons;
}

export function allowsPath(paths: readonly string[], path: string): boolean {
  return paths.some(
    (scope) =>
      path === scope || (scope.endsWith("/") && path.startsWith(scope)),
  );
}

export function fitsScope(
  goal: GoalContent,
  task: TaskContent,
  registeredTaskCount: number,
  { pathsAreAdvisory = false }: { pathsAreAdvisory?: boolean } = {},
): { ok: true } | { ok: false; reasons: string[] } {
  const reasons: string[] = [];
  if (
    !pathsAreAdvisory &&
    task.paths.some((path) => !allowsPath(goal.scope.paths, path))
  )
    reasons.push("paths");
  if (!goal.scope.profiles.includes(task.profile)) reasons.push("profile");
  if (!goal.scope.actors.includes(task.actor)) reasons.push("actor");
  reasons.push(...taskLimitReasons(goal, task, registeredTaskCount));
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

export interface PolicyLayers {
  readonly defaults: PolicySet;
  readonly request?: PolicySet;
  readonly goal?: PolicySet;
  readonly task?: PolicySet;
}

export function resolvePolicy(
  gate: PolicyGate,
  layers: PolicyLayers,
): { policy: Policy; source: PolicySource } {
  for (const source of ["task", "goal", "request"] as const) {
    const policy = layers[source]?.[gate];
    if (policy !== undefined) return { policy, source };
  }
  return { policy: layers.defaults[gate] ?? "human", source: "default" };
}

export function loosens(prior: Policy, next: Policy): boolean {
  return prior === "human" && next === "agent";
}

export function requestedLoosening(
  layersBefore: PolicyLayers,
  requested: PolicySet,
): Gate[] {
  return GATES.filter((gate) => {
    const policy = requested[gate];
    return (
      policy !== undefined &&
      loosens(resolvePolicy(gate, layersBefore).policy, policy)
    );
  });
}
