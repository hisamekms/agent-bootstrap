import {
  claudeCodeCommand,
  claudeCodeProvider,
  parseClaudeCodeResult,
  CLAUDE_MAX_TURNS,
  type ClaudeCodeAuth,
  type GuestKind,
} from "./claude-code.ts";
import {
  codexProvider,
  codexRoleCommand,
  type CodexOptions,
} from "./codex-exec.ts";
import type { ProfileName } from "./sandbox-profiles.ts";
import type { WorkSessionLaunch } from "./work-session.ts";
import type {
  SandboxCommand,
  SandboxSpec,
  SandboxTool,
} from "./sandbox-runtime.ts";

/** The official agent CLI an actor runs on. */
export type Harness = "codex" | "claude";
export const ACTORS = ["Coordinator", "Planner", "Worker", "Reviewer"] as const;
export type Actor = (typeof ACTORS)[number];
export type ActorHarnesses = Readonly<Record<Actor, Harness>>;
export type LocalActorHarnesses = Readonly<
  Record<
    "Concierge" | "Planner" | "Investigator" | "Executor" | "Reviewer",
    Harness
  >
>;

// Default harnesses for the local orchestrator.
export const localActorHarnesses: LocalActorHarnesses = Object.freeze({
  Concierge: "claude",
  Planner: "claude",
  Investigator: "claude",
  Executor: "claude",
  Reviewer: "claude",
});

/**
 * Parse `Coordinator=codex,Worker=claude` (or `all=claude`) into a harness
 * per actor; unnamed actors get `fallback`. Unknown actors or harnesses are
 * refused.
 */
export function parseActorHarnesses(
  text: string | undefined,
  fallback: Harness = "codex",
): ActorHarnesses {
  const result: Record<Actor, Harness> = {
    Coordinator: fallback,
    Planner: fallback,
    Worker: fallback,
    Reviewer: fallback,
  };
  for (const part of (text ?? "").split(",").map((item) => item.trim())) {
    if (!part) continue;
    const [actor, harness, extra] = part.split("=");
    if (extra !== undefined || (harness !== "codex" && harness !== "claude"))
      throw new Error("Invalid actor harness");
    if (actor === "all") for (const name of ACTORS) result[name] = harness;
    else if (ACTORS.includes(actor as Actor)) result[actor as Actor] = harness;
    else throw new Error("Invalid actor harness");
  }
  return Object.freeze(result);
}

/** The guest userland of a profile's image: base and db are Alpine, browser
 * is Debian. */
export function guestOf(profile: ProfileName): GuestKind {
  return profile === "browser" ? "debian" : "alpine";
}

/** Sandbox inputs and the guest command for one Planner, Worker or Reviewer
 * invocation. Every harness follows the same output contract: Worker prints
 * the collect request, Reviewer yields a review or approval verdict, and
 * Planner yields its plan. `reviewerOutput` unwraps Claude's role answers. */
export interface RoleHarness {
  readonly workSessionEnabled?: boolean;
  readonly harness: Harness;
  readonly model: string;
  readonly sandbox: Pick<
    SandboxSpec,
    "tools" | "provider" | "hostTcpPort" | "profile" | "claude"
  >;
  command(task: {
    readonly role: "Planner" | "Worker" | "Reviewer";
    readonly mode?: "approval";
    /** The Planner answer's top-level key: goal design or Task plans. */
    readonly answer?:
      | "goals"
      | "tasks"
      | "goal-turn"
      | "executor-question"
      | "decision-clarification"
      | "investigator";
    readonly prompt: string;
    readonly timeoutMs: number;
    readonly environment?: boolean;
    readonly commitMessageRequired?: true;
    readonly scopeRequest?: true;
    /** The guest prepends /review/task-fields.txt to the prompt. */
    readonly taskFields?: true;
    readonly workSession?: WorkSessionLaunch;
  }): SandboxCommand;
  readonly reviewerOutput?: (
    response: Uint8Array | undefined,
  ) => Uint8Array | undefined;
}

export function codexRoleHarness(
  options: CodexOptions,
  tools: SandboxTool[],
  hostTcpPort?: number,
  profile?: ProfileName,
): RoleHarness {
  const provider = codexProvider(options.endpoint);
  return {
    harness: "codex",
    workSessionEnabled: options.workSessionEnabled === true,
    model: options.model,
    sandbox: {
      tools,
      ...(provider ? { provider } : {}),
      ...(hostTcpPort !== undefined ? { hostTcpPort } : {}),
      ...(profile ? { profile } : {}),
    },
    command: (task) => codexRoleCommand(task, options),
  };
}

export function claudeRoleHarness(options: {
  readonly auth: ClaudeCodeAuth;
  readonly model: string;
  readonly tools: SandboxTool[];
  /** Local stand-in for the provider host, for fixtures. */
  readonly fixture?: { host: string; port: number; upstreamCaCertPath: string };
  readonly maxTurns?: number;
  readonly gatewayHosts?: readonly string[];
  /** Opt-in Bash for the Worker command only. */
  readonly shell?: boolean;
  readonly reportWorkerUsage?: boolean;
  /** Guest userland the tools and command are built for. Default: from
   * `profile`, else Alpine. */
  readonly guest?: GuestKind;
  readonly profile?: ProfileName;
}): RoleHarness {
  const guest =
    options.guest ?? (options.profile ? guestOf(options.profile) : "alpine");
  const provider =
    options.auth.mode === "external" || options.auth.mode === "secret-file"
      ? undefined
      : claudeCodeProvider(options.auth, options.fixture, options.gatewayHosts);
  const baseUrl = options.fixture
    ? `https://${options.fixture.host}:${options.fixture.port}`
    : undefined;
  return {
    harness: "claude",
    workSessionEnabled: true,
    model: options.model,
    sandbox: {
      tools: options.tools,
      claude: true,
      ...(provider ? { provider } : {}),
      ...(options.profile ? { profile: options.profile } : {}),
    },
    command: (task) =>
      claudeCodeCommand(
        {
          role: task.role,
          prompt: task.prompt,
          model: options.model,
          maxTurns: options.maxTurns ?? CLAUDE_MAX_TURNS,
          timeoutMs: task.timeoutMs,
          ...(task.role === "Reviewer" && {
            answerSchema: task.mode === "approval" ? "approval" : "review",
          }),
          ...(task.role === "Planner" && {
            answerSchema: task.answer ?? "tasks",
          }),
          ...(task.environment ? { environment: true } : {}),
          ...(task.commitMessageRequired
            ? { commitMessageRequired: true }
            : {}),
          ...(task.scopeRequest ? { scopeRequest: true } : {}),
          ...(task.taskFields ? { taskFields: true } : {}),
          ...(task.workSession ? { workSession: task.workSession } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(options.shell && task.role === "Worker" ? { shell: true } : {}),
          ...(options.reportWorkerUsage && task.role === "Worker"
            ? { reportWorkerUsage: true }
            : {}),
        },
        options.auth,
        guest,
      ),
    // Reviewer and Planner commands carry a JSON schema, so only the
    // CLI-validated object counts. Prose, even with JSON in it, is no answer.
    reviewerOutput: (response) => {
      const result = parseClaudeCodeResult(response);
      return result && !result.isError && result.structuredOutput !== undefined
        ? Buffer.from(JSON.stringify(result.structuredOutput))
        : undefined;
    },
  };
}
