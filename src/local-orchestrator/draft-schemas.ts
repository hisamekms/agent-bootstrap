import { ROLE_PROFILES, type ProfileName } from "../sandbox-profiles.ts";
import {
  BUDGET_LIMITS,
  CONTENT_TEXT_LIMITS,
  ContractFieldError,
  GATES,
  GoalTextTooLargeError,
  maxNamedUpdatePackages,
  TASK_CATEGORIES,
} from "./model.ts";

// JSON Schemas for the Concierge draft_goal and draft_task tools. They describe
// validateGoalContent and validateTaskContent so a model can build valid input
// directly. The host validators stay authoritative: they also check limits a
// JSON Schema cannot express, such as UTF-8 byte totals and path segments.

const limits = CONTENT_TEXT_LIMITS;
const scopePathItem = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  description:
    'Repository-relative path. End a directory with "/". No leading "/", empty, "." or ".." segments, backslashes, drive letters or control characters.',
};
const budgetsSchema = {
  type: "object",
  description: "Per-Task limits. All three fields are required.",
  properties: Object.fromEntries(
    Object.entries(BUDGET_LIMITS).map(([key, { minimum, maximum }]) => [
      key,
      { type: "integer", minimum, maximum },
    ]),
  ),
  required: Object.keys(BUDGET_LIMITS),
  additionalProperties: false,
};
const sharedProperties = {
  title: {
    type: "string",
    minLength: 1,
    maxLength: limits.title,
    // Unicode Cc is U+0000..U+001F and U+007F..U+009F.
    pattern: "^[^\\u0000-\\u001f\\u007f-\\u009f]*$",
    description: "One line with no control characters or line breaks.",
  },
  description: {
    type: "string",
    maxLength: limits.description,
    description: "Free text. It may contain line breaks and may be empty.",
  },
  acceptance: {
    type: "array",
    minItems: 1,
    maxItems: limits.acceptanceItems,
    uniqueItems: true,
    items: { type: "string", minLength: 1, maxLength: limits.acceptanceItem },
    description: "Distinct, checkable acceptance criteria.",
  },
  policies: {
    type: "object",
    description:
      "Optional gate policy request. Asking for agent is a request the operator reviews, not an effective policy.",
    properties: Object.fromEntries(
      GATES.map((gate) => [gate, { type: "string", enum: ["human", "agent"] }]),
    ),
    additionalProperties: false,
  },
};

/** The draft_goal content schema offering only the target's profiles. */
export const goalContentSchema = (
  profiles: readonly ProfileName[] = ROLE_PROFILES.Worker,
) => ({
  type: "object",
  properties: {
    ...sharedProperties,
    dependsOn: {
      type: "array",
      minItems: 1,
      maxItems: limits.goalDependsOn,
      uniqueItems: true,
      items: {
        type: "string",
        pattern:
          "^(?:[Gg][0-9]+|[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12})$",
      },
      description:
        "Optional registered Goal refs such as G17 or Goal IDs (UUIDs) in this target. Omit the field when there are none.",
    },
    scope: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          minItems: 1,
          maxItems: limits.goalPaths,
          uniqueItems: true,
          items: scopePathItem,
        },
        profiles: {
          type: "array",
          uniqueItems: true,
          items: { type: "string", enum: profiles },
          description:
            "Omit to use the target defaults. Use the target Bun profile for Bun work.",
        },
        actors: {
          type: "array",
          uniqueItems: true,
          items: {
            type: "string",
            enum: ["Planner", "Executor", "Reviewer"],
          },
        },
        maxTasks: { type: "integer", minimum: 1, maximum: limits.maxTasks },
        budgets: budgetsSchema,
      },
      required: ["paths", "actors", "maxTasks", "budgets"],
      additionalProperties: false,
    },
  },
  required: ["title", "description", "acceptance", "scope"],
  additionalProperties: false,
});

/** The draft_task content schema offering only the target's profiles. */
export const taskContentSchema = (
  profiles: readonly ProfileName[] = ROLE_PROFILES.Worker,
) => ({
  type: "object",
  properties: {
    goalId: {
      type: "string",
      minLength: 1,
      maxLength: 200,
      description: "The registered Goal ID.",
    },
    ...sharedProperties,
    actor: { type: "string", enum: ["Executor"] },
    category: { type: "string", enum: TASK_CATEGORIES },
    profile: { type: "string", enum: profiles },
    paths: {
      type: "array",
      minItems: 1,
      maxItems: limits.goalPaths,
      uniqueItems: true,
      items: scopePathItem,
    },
    dependsOn: {
      type: "array",
      maxItems: 1000,
      uniqueItems: true,
      items: { type: "string", minLength: 1, maxLength: 200 },
      description: "Task IDs this Task waits for. Use [] when there are none.",
    },
    environment: {
      type: "object",
      description:
        "Optional dependency update. Requires a Bun profile and paths that allow package.json and bun.lock.",
      properties: {
        update: {
          type: "object",
          properties: {
            adapter: { type: "string", enum: ["bun"] },
            packages: {
              anyOf: [
                { type: "string", enum: ["all"] },
                {
                  type: "array",
                  minItems: 1,
                  maxItems: maxNamedUpdatePackages,
                  uniqueItems: true,
                  items: { type: "string" },
                },
              ],
            },
            allowMajor: {
              type: "boolean",
              description: 'Must be false when packages is "all".',
            },
          },
          required: ["adapter", "packages", "allowMajor"],
          additionalProperties: false,
        },
      },
      required: ["update"],
      additionalProperties: false,
    },
    budgets: budgetsSchema,
  },
  required: [
    "goalId",
    "title",
    "description",
    "acceptance",
    "actor",
    "profile",
    "paths",
    "dependsOn",
    "budgets",
  ],
  additionalProperties: false,
});

/**
 * A fixed message for a rejected draft. It names the field and constraint and
 * never repeats the submitted content.
 */
export function draftArgumentMessage(error: unknown): string | undefined {
  if (error instanceof GoalTextTooLargeError) return `${error.message}.`;
  if (!(error instanceof ContractFieldError)) return undefined;
  const field = error.field === "(root)" ? "content" : `content.${error.field}`;
  return `${field} ${error.constraint}. Fix this field and call the tool again.`;
}
