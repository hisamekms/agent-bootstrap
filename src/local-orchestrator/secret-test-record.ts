import type { SecretTestFact } from "./inbox.ts";
import { escapeTerminalControls } from "./analysis.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  CLAUDE_CODE,
  SECRET_FILE_PACKAGES,
  secretFileLauncherTemplate,
} from "../claude-code.ts";
import {
  readPrivateConfig,
  writePrivateConfig,
  type Config,
} from "../config/layers.ts";
import { ALPINE_3_23 } from "../image-recipes.ts";
import { isSafeCredentialVariable } from "../sandbox-runtime.ts";
import {
  RESEARCH_MCP_BASE_URL,
  RESEARCH_TOOL_TIMEOUT_MS,
} from "../research-tool.ts";
import {
  managedClaudeSettings,
  SECRET_EXECUTOR_SHELL,
} from "./claude-policy.ts";

type SecretCommitConfig = Pick<Config, "secretEnv" | "commits">;

export function secretCommitMessageRequired(
  config: SecretCommitConfig,
  variable: string,
) {
  return (
    config.commits !== undefined &&
    config.secretEnv?.[variable]?.actors.includes("Executor") === true
  );
}

function containment(
  baseImage: string,
  commitMessageRequired: boolean,
  research: boolean,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        research,
        launcher: secretFileLauncherTemplate(commitMessageRequired, true),
        settings: (
          ["Planner", "Executor", "Reviewer", "Researcher"] as const
        ).map((actor) =>
          managedClaudeSettings(
            actor,
            actor === "Executor" && SECRET_EXECUTOR_SHELL,
            [],
            "secret-file",
            actor === "Executor" && commitMessageRequired ? true : undefined,
            actor === "Executor" ? true : undefined,
            research && actor !== "Researcher"
              ? `${RESEARCH_MCP_BASE_URL}/00000000-0000-0000-0000-000000000000`
              : undefined,
          ),
        ),
        researchToolTimeoutMs: RESEARCH_TOOL_TIMEOUT_MS,
        packages: SECRET_FILE_PACKAGES.map(({ name, sha256 }) => ({
          name,
          sha256,
        })),
        baseImage,
      }),
    )
    .digest("hex");
}

const recordPath = (
  stateDirectory: string,
  variable: string,
  version: string,
  commitMessageRequired: boolean,
) => {
  if (!isSafeCredentialVariable(variable) || !/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("Invalid secret self-test record");
  return join(
    stateDirectory,
    "secret-tests",
    version,
    `${variable}${commitMessageRequired ? ".commits" : ""}.json`,
  );
};

const next = "Run agent-bootstrap secrets test for the granted variable.";

export const conciergeSecretTestMissing =
  "The Concierge secret-file self-test is not available yet.";
export const conciergeSecretTestNext =
  "Wait for Concierge secret-file support, or remove the Concierge grant and restore the previous authentication configuration.";

export function shellWord(target: string): string {
  let quoted = target;
  if (escapeTerminalControls(target) !== target) {
    // Use one shell word even for paths containing terminal controls.
    const escaped = Array.from(target, (character) => {
      if (character === "\\" || character === "'") return "\\" + character;
      if (escapeTerminalControls(character) === character) return character;
      return "\\U" + character.codePointAt(0)!.toString(16).padStart(8, "0");
    }).join("");
    quoted = "$'" + escaped + "'";
  } else if (!/^[\w./-]+$/.test(target)) {
    quoted = "'" + target.replaceAll("'", "'\\''") + "'";
  }
  return quoted;
}

export function secretTestCommand(variable: string, target: string): string {
  return `agent-bootstrap secrets test ${variable} --target ${shellWord(target)}`;
}

export function secretTestFacts(
  config: SecretCommitConfig,
  stateDirectory: string,
  baseImage: string,
): SecretTestFact[] {
  return Object.entries(config.secretEnv ?? {}).flatMap(([variable, grant]) => {
    const required = secretCommitMessageRequired(config, variable);
    const research = config.secretEnv?.[variable]?.research === true;
    const facts: SecretTestFact[] = [];
    if (grant.actors.some((actor) => actor !== "Concierge"))
      facts.push({
        variable,
        version: `${CLAUDE_CODE.version}:${containment(baseImage, required, research)}`,
        passed: hasSecretTestPass(
          stateDirectory,
          variable,
          undefined,
          baseImage,
          required,
          research,
        ),
      });
    if (grant.actors.includes("Concierge"))
      facts.push({
        variable,
        version: CLAUDE_CODE.version,
        actor: "Concierge",
        passed: false,
      });
    return facts;
  });
}

export function hasSecretTestPass(
  stateDirectory: string,
  variable: string,
  version: string = CLAUDE_CODE.version,
  baseImage: string = ALPINE_3_23.reference,
  commitMessageRequired = false,
  research = false,
): boolean {
  try {
    const result = readPrivateConfig(
      recordPath(stateDirectory, variable, version, commitMessageRequired),
      stateDirectory,
      "secret-tests",
      next,
      512,
    );
    return Boolean(
      result &&
      typeof result === "object" &&
      Object.keys(result).length === 4 &&
      "schema" in result &&
      result.schema === 2 &&
      "variable" in result &&
      result.variable === variable &&
      "version" in result &&
      result.version === version &&
      "containment" in result &&
      result.containment ===
        containment(baseImage, commitMessageRequired, research),
    );
  } catch {
    return false;
  }
}

export function recordSecretTestPass(
  stateDirectory: string,
  variable: string,
  version: string = CLAUDE_CODE.version,
  baseImage: string = ALPINE_3_23.reference,
  commitMessageRequired = false,
  research = false,
): void {
  writePrivateConfig(
    recordPath(stateDirectory, variable, version, commitMessageRequired),
    stateDirectory,
    {
      schema: 2,
      variable,
      version,
      containment: containment(baseImage, commitMessageRequired, research),
    },
  );
}
