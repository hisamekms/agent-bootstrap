import type { SecretTestFact } from "./inbox.ts";
import { escapeTerminalControls } from "./analysis.ts";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  CLAUDE_CODE,
  CLAUDE_CODE_BUILDS,
  CLAUDE_CODE_GUEST_PACKAGES,
  CLAUDE_CONCIERGE_SECRET_TOOLS,
  SECRET_FILE_PACKAGES,
  claudeConciergeSecretLauncherTemplate,
  secretFileLauncherTemplate,
} from "../claude-code.ts";
import {
  readPrivateConfig,
  writePrivateConfig,
  type Config,
} from "../config/layers.ts";
import { ALPINE_3_23 } from "../image-recipes.ts";
import { SECRET_FILE_PLAIN_EGRESS } from "../egress-policy.ts";
import {
  conciergeSecretChannelArgs,
  workSessionCaptureWrapper,
} from "../microsandbox.ts";
import { CONCIERGE_SCREEN_VERSION } from "../outbound-screen.ts";
import type { SandboxProfile } from "../sandbox-profiles.ts";
import { conciergeCommand } from "./concierge-command.ts";
import type { TranscriptModels } from "./concierge-secret-test.ts";
import { isModelName, MAX_RECORDED_MODELS } from "./model-names.ts";
import { isSafeCredentialVariable } from "../sandbox-runtime.ts";
import {
  RESEARCH_MCP_BASE_URL,
  RESEARCH_TOOL_TIMEOUT_MS,
} from "../research-tool.ts";
import {
  managedClaudeSettings,
  orchestratorMcp,
  SECRET_EXECUTOR_SHELL,
} from "./claude-policy.ts";

type SecretCommitConfig = Pick<Config, "secretEnv" | "commits" | "mounts">;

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
        launcher: secretFileLauncherTemplate(
          commitMessageRequired,
          true,
          research,
        ),
        workSessionCaptureWrapper,
        // The Investigator uses the Planner settings with research disabled
        // and shares the disposable Worker pass for this variable.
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
  containment: string | undefined,
  actor?: "Concierge",
) => {
  if (!isSafeCredentialVariable(variable) || !/^\d+\.\d+\.\d+$/.test(version))
    throw new Error("Invalid secret self-test record");
  return join(
    stateDirectory,
    "secret-tests",
    version,
    `${variable}${actor ? ".concierge" : ""}${containment ? "." + containment : ""}.json`,
  );
};

const next = "Run agent-bootstrap secrets test for the granted variable.";

export const conciergeSecretTestMissing =
  "The Concierge secret-file grant has no current self-test pass for the pinned CLI and containment.";
export const conciergeSecretTestNext =
  "Run agent-bootstrap secrets test <VAR> --target <path> for the Concierge grant, or remove the Concierge grant and restore the previous authentication configuration.";

export function conciergeContainmentInputs(
  config: SecretCommitConfig,
  variable: string,
  profile: SandboxProfile | undefined,
) {
  if (
    !profile ||
    !/^localhost\/agent-bootstrap\/concierge@sha256:[0-9a-f]{64}$/.test(
      profile.image,
    )
  )
    return;
  const mounts = Object.entries(config.mounts ?? {});
  const [name, mount] = mounts[0] ?? [];
  if (
    mounts.length !== 1 ||
    !name ||
    !mount ||
    mount.mode !== "rw" ||
    mount.env !== undefined ||
    mount.actors.length !== 1 ||
    mount.actors[0] !== "Concierge"
  )
    return;
  const grant = config.secretEnv?.[variable];
  if (!grant?.actors.includes("Concierge")) return;
  const research = grant.research === true;
  return {
    actor: "Concierge",
    image: profile.image,
    resources: { memoryMiB: profile.memoryMiB, cpus: profile.cpus },
    cli: CLAUDE_CODE_BUILDS.alpine.sha256,
    packages: [...CLAUDE_CODE_GUEST_PACKAGES, ...SECRET_FILE_PACKAGES],
    mount: {
      name,
      volume: mount.volume,
      dir: mount.dir,
      path: mount.path,
      mode: mount.mode,
    },
    tools: CLAUDE_CONCIERGE_SECRET_TOOLS,
    research,
    researchToolTimeoutMs: RESEARCH_TOOL_TIMEOUT_MS,
    relay: { orchestrator: orchestratorMcp, bash: false },
    launcher: claudeConciergeSecretLauncherTemplate(),
    commands: (
      [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ] as const
    ).map(
      ([resume, selfTest]) =>
        conciergeCommand(
          {
            model: "fixture-model",
            mode: "default",
            continue: resume,
            secretResearch: research,
            ...(selfTest && { selfTest: true as const }),
          },
          { mode: "secret-file", variable: "FIXTURE_TOKEN" },
          undefined,
          undefined,
          mount.path,
        ).argv,
    ),
    channels: conciergeSecretChannelArgs({
      eventsDir: "/fixture/events",
      hostPath: "/fixture/orchestrator.sock",
      snapshotDir: "/fixture/repo",
      secretSocket: "/fixture/delivery.sock",
    }),
    egress: SECRET_FILE_PLAIN_EGRESS,
    screening: CONCIERGE_SCREEN_VERSION,
    settings: managedClaudeSettings(
      "Concierge",
      true,
      [mount.path],
      "secret-file",
    ),
  };
}

export function conciergeContainmentFingerprint(
  inputs: NonNullable<ReturnType<typeof conciergeContainmentInputs>>,
): string {
  return createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
}

function conciergeContainment(
  config: SecretCommitConfig,
  variable: string,
  profile: SandboxProfile | undefined,
) {
  const inputs = conciergeContainmentInputs(config, variable, profile);
  return inputs && conciergeContainmentFingerprint(inputs);
}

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
  conciergeProfile?: SandboxProfile,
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
        version: `${CLAUDE_CODE.version}:${conciergeContainment(config, variable, conciergeProfile) ?? "unavailable"}`,
        actor: "Concierge",
        passed: hasConciergeSecretTestPass(
          config,
          stateDirectory,
          variable,
          conciergeProfile,
        ),
      });
    return facts;
  });
}

export function hasConciergeSecretTestPass(
  config: SecretCommitConfig,
  stateDirectory: string,
  variable: string,
  conciergeProfile?: SandboxProfile,
  version: string = CLAUDE_CODE.version,
): boolean {
  const containment = conciergeContainment(config, variable, conciergeProfile);
  if (!containment) return false;
  return hasRecordedConciergePass(
    stateDirectory,
    variable,
    version,
    containment,
  );
}

function hasRecordedConciergePass(
  stateDirectory: string,
  variable: string,
  version: string,
  containment: string,
  readonly = false,
) {
  try {
    const read = (fingerprint?: string) =>
      readPrivateConfig(
        recordPath(stateDirectory, variable, version, fingerprint, "Concierge"),
        stateDirectory,
        "secret-tests",
        conciergeSecretTestNext,
        8192,
        { cleanupTemporaryFiles: !readonly },
      );
    // Older Concierge records use the same fingerprint in the file body.
    const record = read(containment) ?? read();
    return Boolean(
      record &&
      typeof record === "object" &&
      // A sixth key records the models that answered; it is not evidence.
      (Object.keys(record).length === 5 ||
        (Object.keys(record).length === 6 &&
          "models" in record &&
          isRecordedModels(record.models))) &&
      "schema" in record &&
      record.schema === 2 &&
      "actor" in record &&
      record.actor === "Concierge" &&
      "variable" in record &&
      record.variable === variable &&
      "version" in record &&
      record.version === version &&
      "containment" in record &&
      record.containment === containment,
    );
  } catch {
    return false;
  }
}

const isStringArray = (value: unknown, max: number): value is string[] =>
  Array.isArray(value) &&
  value.length <= max &&
  value.every((item) => isModelName(item));

/** The exact `models` shape that `recordConciergeSecretTestPass` writes. */
function isRecordedModels(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const models = value as Record<string, unknown>;
  const keys = Object.keys(models).sort();
  return (
    JSON.stringify(keys) ===
      JSON.stringify(["fallbacks", "requested", "used"]) &&
    isModelName(models.requested) &&
    isStringArray(models.used, MAX_RECORDED_MODELS) &&
    Array.isArray(models.fallbacks) &&
    models.fallbacks.length <= MAX_RECORDED_MODELS &&
    models.fallbacks.every(
      (entry: unknown) =>
        !!entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        JSON.stringify(Object.keys(entry).sort()) ===
          JSON.stringify(["from", "to"]) &&
        isModelName((entry as { from: unknown }).from) &&
        isModelName((entry as { to: unknown }).to),
    )
  );
}

export function recordConciergeSecretTestPass(
  config: SecretCommitConfig,
  stateDirectory: string,
  variable: string,
  conciergeProfile: SandboxProfile,
  version: string = CLAUDE_CODE.version,
  models?: TranscriptModels,
): void {
  const containment = conciergeContainment(config, variable, conciergeProfile);
  if (!containment)
    throw new Error("Invalid Concierge secret self-test containment");
  // Which models answered the probe, for people; never a pass input. A shape
  // the reader would reject is left out so that the pass itself is kept.
  const recorded = models && {
    requested: models.requested,
    used: [...models.used],
    fallbacks: models.fallbacks.map(({ from, to }) => ({ from, to })),
  };
  writePrivateConfig(
    recordPath(stateDirectory, variable, version, containment, "Concierge"),
    stateDirectory,
    {
      schema: 2,
      actor: "Concierge",
      variable,
      version,
      containment,
      ...(recorded && isRecordedModels(recorded) && { models: recorded }),
    },
  );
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
    const fingerprint = containment(baseImage, commitMessageRequired, research);
    return hasRecordedWorkerPass(
      stateDirectory,
      variable,
      version,
      fingerprint,
    );
  } catch {
    return false;
  }
}

function hasRecordedWorkerPass(
  stateDirectory: string,
  variable: string,
  version: string,
  fingerprint: string,
  readonly = false,
) {
  try {
    const result = readPrivateConfig(
      recordPath(stateDirectory, variable, version, fingerprint),
      stateDirectory,
      "secret-tests",
      next,
      512,
      { cleanupTemporaryFiles: !readonly },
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
      result.containment === fingerprint,
    );
  } catch {
    return false;
  }
}

/** Read an existing pass for a fingerprint inspected by the candidate.
 * This is display evidence only. The launcher computes its own fingerprints.
 */
export function hasRecordedSecretTestFact(
  stateDirectory: string,
  fact: Pick<SecretTestFact, "variable" | "version" | "actor">,
) {
  const [version, fingerprint, extra] = fact.version.split(":");
  if (
    !version ||
    !/^\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?$/.test(version) ||
    !fingerprint ||
    !/^[a-f0-9]{64}$/.test(fingerprint) ||
    extra !== undefined
  )
    return false;
  return fact.actor === "Concierge"
    ? hasRecordedConciergePass(
        stateDirectory,
        fact.variable,
        version,
        fingerprint,
        true,
      )
    : hasRecordedWorkerPass(
        stateDirectory,
        fact.variable,
        version,
        fingerprint,
        true,
      );
}

export function recordSecretTestPass(
  stateDirectory: string,
  variable: string,
  version: string = CLAUDE_CODE.version,
  baseImage: string = ALPINE_3_23.reference,
  commitMessageRequired = false,
  research = false,
): void {
  const fingerprint = containment(baseImage, commitMessageRequired, research);
  writePrivateConfig(
    recordPath(stateDirectory, variable, version, fingerprint),
    stateDirectory,
    {
      schema: 2,
      variable,
      version,
      containment: fingerprint,
    },
  );
}
