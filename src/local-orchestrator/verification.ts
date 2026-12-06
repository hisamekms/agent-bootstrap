import { join } from "node:path";
import { MICROSANDBOX_LIMITS } from "../microsandbox.ts";
import type { Verification } from "../reviewed-integration.ts";
import { VERIFICATION_TIMEOUT_LIMIT_MS } from "../sandbox-runtime.ts";
import {
  PROFILE_NAMES,
  ROLE_PROFILES,
  type ProfileName,
} from "../sandbox-profiles.ts";
import {
  configRoot,
  loadConfig,
  readLayer,
  writePrivateConfig,
} from "../config/layers.ts";
import {
  verificationCommandScript,
  verificationRootCommandScript,
  verificationStepsCommandScript,
  verificationStepsRootCommandScript,
} from "../verification-output.ts";
import {
  array,
  ContractError,
  fields,
  integer,
  oneOf,
  triggerPaths,
  VERIFICATION_STEP_LIMIT,
  verificationStepName,
} from "./model.ts";
import { stepsIdentity, type VerificationStep } from "./verification-steps.ts";

export type VerificationConfig = {
  readonly profile: ProfileName;
  readonly timeoutMs?: number;
  readonly user?: "root";
} & (
  | { readonly argv: readonly string[]; readonly steps?: never }
  | { readonly steps: readonly VerificationStep[]; readonly argv?: never }
);

export class VerificationConfigError extends ContractError {
  readonly key: string;
  readonly hint: string;

  constructor(key: string, hint: string) {
    super();
    this.key = key;
    this.hint = hint;
  }
}

export function verificationField<T>(
  key: string,
  hint: string,
  parse: () => T,
): T {
  try {
    return parse();
  } catch (error) {
    if (error instanceof VerificationConfigError) throw error;
    throw new VerificationConfigError(key, hint);
  }
}

export function parseArgv(value: unknown, key: string): string[] {
  return verificationField(
    key,
    "Provide a nonempty command and valid argument list.",
    () => {
      const argv = array(value, 1, 32, (entry) => {
        if (
          typeof entry !== "string" ||
          entry.length > 1024 ||
          entry.includes("\0")
        )
          throw new ContractError();
        return entry;
      });
      if (!argv[0]) throw new ContractError();
      return argv;
    },
  );
}

export function parseVerificationConfig(value: unknown): VerificationConfig {
  const input = fields(value, [
    "profile",
    "argv",
    "steps",
    "timeoutMs",
    "user",
  ]);
  const { profile, argv, steps, timeoutMs, user } = input;
  const name = oneOf(profile, PROFILE_NAMES);
  if (!ROLE_PROFILES.Verification.includes(name)) throw new ContractError();
  const withSteps = Object.hasOwn(input, "steps");
  if (Object.hasOwn(input, "argv") === withSteps)
    throw new VerificationConfigError(
      "verification",
      "Provide exactly one of argv or steps.",
    );
  const common = {
    ...(Object.hasOwn(input, "timeoutMs")
      ? { timeoutMs: integer(timeoutMs, 1, VERIFICATION_TIMEOUT_LIMIT_MS) }
      : {}),
    ...(Object.hasOwn(input, "user") ? { user: oneOf(user, ["root"]) } : {}),
  };
  if (!withSteps)
    return {
      profile: name,
      argv: parseArgv(argv, "verification.argv"),
      ...common,
    };
  const names = new Set<string>();
  const declarations = verificationField(
    "verification.steps",
    `Provide a list with 1 to ${VERIFICATION_STEP_LIMIT} entries.`,
    () =>
      array(steps, 1, VERIFICATION_STEP_LIMIT, (value, index) => {
        const key = `verification.steps[${index}]`;
        const step = verificationField(
          key,
          "Expected an object with only supported keys.",
          () => fields(value, ["name", "argv", "triggers", "timeoutMs"]),
        );
        const name = verificationField(
          `${key}.name`,
          "Use a unique name of up to 64 lowercase letters, digits, dots, underscores or hyphens, starting with a letter or digit.",
          () => {
            const name = verificationStepName(step.name);
            if (names.has(name)) throw new ContractError();
            return name;
          },
        );
        names.add(name);
        return {
          name,
          argv: parseArgv(step.argv, `${key}.argv`),
          ...(Object.hasOwn(step, "triggers") && {
            triggers: verificationField(
              `${key}.triggers`,
              "Omit triggers to always run the step, or provide 1 to 64 relative scope paths.",
              () => triggerPaths(step.triggers),
            ),
          }),
          ...(Object.hasOwn(step, "timeoutMs") && {
            timeoutMs: verificationField(
              `${key}.timeoutMs`,
              `Provide an integer between 1 and ${VERIFICATION_TIMEOUT_LIMIT_MS} milliseconds.`,
              () => integer(step.timeoutMs, 1, VERIFICATION_TIMEOUT_LIMIT_MS),
            ),
          }),
        };
      }),
  );
  if (common.user === "root" && declarations.length > 1)
    throw new VerificationConfigError(
      "verification.steps",
      'Only one step is allowed with user: "root" because root can forge later step results.',
    );
  if (declarations.every(({ triggers }) => triggers !== undefined))
    throw new VerificationConfigError(
      "verification.steps",
      "At least one step must omit triggers.",
    );
  return { profile: name, steps: declarations, ...common };
}

export function readVerificationConfig(
  directory: string,
  env = process.env,
): VerificationConfig | null {
  return loadConfig(env, directory).config.verification ?? null;
}

/** The operator CLI holds the target's SQLite writer lock while publishing. */
export function writeVerificationConfig(
  directory: string,
  config: VerificationConfig | null,
  env = process.env,
): void {
  const local = readLayer("local", directory, env);
  if (config === null) delete local.verification;
  else local.verification = config;
  writePrivateConfig(join(directory, "local.json"), configRoot(env), local);
}

// The previous fixed wrapper is part of existing journal target digests.
// Change this identity whenever the verdict semantics or the verdict
// channel change, so that pins made under the old meaning lapse.
const verificationIdentityScript = `
# Verification redirects stdin and closes inherited descriptors 3–63.
if ( "$@" ) >/dev/null 2>&1; then
  printf '%s\\n' '{"review":"pass"}'
else
  printf '%s\\n' '{"review":"revise","tests":{"passed":0,"failed":1,"failures":["Verification command exited unsuccessfully"]}}'
fi
`;

export function configuredVerification(
  config: VerificationConfig,
): Verification {
  const root = config.user === "root";
  const label = root ? "verify-root" : "verify";
  const timeoutMs = config.timeoutMs ?? MICROSANDBOX_LIMITS.commandTimeoutMs;
  if (config.steps) {
    return {
      profile: config.profile,
      captureFailureTail: true,
      steps: config.steps,
      identityArgv: stepsIdentity(config.steps, label),
      command: {
        argv: [
          "/bin/sh",
          "-c",
          root
            ? verificationStepsRootCommandScript
            : verificationStepsCommandScript,
          label,
        ],
        timeoutMs,
      },
    };
  }
  return {
    profile: config.profile,
    captureFailureTail: true,
    identityArgv: [
      "/bin/sh",
      "-c",
      verificationIdentityScript,
      label,
      ...config.argv,
    ],
    command: {
      argv: [
        "/bin/sh",
        "-c",
        root ? verificationRootCommandScript : verificationCommandScript,
        label,
        ...config.argv,
      ],
      timeoutMs,
    },
  };
}
