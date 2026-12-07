import type { SandboxProfile } from "../sandbox-profiles.ts";
import type { Config, SecretActor } from "../config/layers.ts";
import type { ClaudeCodeAuth } from "../claude-code.ts";
import { ConfigError } from "../config/messages.ts";
import {
  openSecretFileDelivery,
  readKeychainSecret,
  secretSocketRoot,
} from "../secret-file.ts";
import type { SecretFileDelivery } from "../secret-file.ts";
import {
  conciergeSecretTestMissing,
  conciergeSecretTestNext,
  hasConciergeSecretTestPass,
  hasSecretTestPass,
  secretCommitMessageRequired,
  secretTestCommand,
} from "./secret-test-record.ts";

type SecretConfig = Pick<
  Config,
  "secretEnv" | "secrets" | "commits" | "mounts"
>;

export function secretVariable(config: SecretConfig, actor: SecretActor) {
  return Object.entries(config.secretEnv ?? {}).find(([, grant]) =>
    grant.actors.includes(actor),
  )?.[0];
}

export function requireConciergeSecretLaunch(
  config: SecretConfig,
  auth: ClaudeCodeAuth["mode"],
  state: string,
  profile?: SandboxProfile,
) {
  const variable = secretVariable(config, "Concierge");
  if (!variable) return;
  if (auth !== "external")
    throw new ConfigError(
      `secretEnv.${variable}`,
      "Secret grants require claude.auth to be external.",
      "Select external mode or remove the grant and retry.",
    );
  if (!hasConciergeSecretTestPass(config, state, variable, profile))
    throw new ConciergeSecretTestUnavailable(variable);
  return variable;
}

export class ConciergeSecretTestUnavailable extends ConfigError {
  constructor(variable: string) {
    super(
      `secretEnv.${variable}`,
      conciergeSecretTestMissing,
      conciergeSecretTestNext,
    );
  }
}

export class SecretTestRequiredError extends ConfigError {
  readonly code = "secret-test-required";

  constructor(variable: string, target: string) {
    super(
      `secretEnv.${variable}`,
      "This credential variable has no current self-test pass for the pinned CLI and containment.",
      secretTestCommand(variable, target),
    );
  }
}

export function secretTestWarnings(
  config: SecretConfig,
  state: string,
  baseImage: string,
  target: string,
): string[] {
  return Object.keys(config.secretEnv ?? {})
    .filter(
      (variable) =>
        config.secretEnv?.[variable]?.actors.some(
          (actor) => actor !== "Concierge",
        ) &&
        !hasSecretTestPass(
          state,
          variable,
          undefined,
          baseImage,
          secretCommitMessageRequired(config, variable),
          config.secretEnv?.[variable]?.research === true,
        ),
    )
    .map(
      (variable) =>
        `Warning: ${variable} has no current self-test pass.\nnext: ${secretTestCommand(variable, target)}`,
    );
}

export function requireActorSecretTest(
  config: SecretConfig,
  state: string,
  variable: string,
  baseImage: string,
  target: string,
): void {
  if (
    !hasSecretTestPass(
      state,
      variable,
      undefined,
      baseImage,
      secretCommitMessageRequired(config, variable),
      config.secretEnv?.[variable]?.research === true,
    )
  )
    throw new SecretTestRequiredError(variable, target);
}

export async function withActorSecret<T>(
  config: SecretConfig,
  state: string,
  variable: string,
  baseImage: string,
  target: string,
  run: (options: {
    secretFile: SecretFileDelivery;
    secretTest: "passed";
    secretResearch?: true;
  }) => Promise<T>,
  read = readKeychainSecret,
  retain?: (service: string, value: Uint8Array) => () => void,
  deliveryOptions?: {
    conciergeProfile?: SandboxProfile;
    openDelivery?: typeof openSecretFileDelivery;
  },
): Promise<T> {
  const key = `secretEnv.${variable}`;
  const grant = config.secretEnv?.[variable];
  const definition = grant && config.secrets?.[grant.secret];
  if (!definition)
    throw new ConfigError(
      key,
      "The secret source is unavailable.",
      "Define the secret in the user configuration.",
    );
  if (deliveryOptions?.conciergeProfile) {
    if (
      !hasConciergeSecretTestPass(
        config,
        state,
        variable,
        deliveryOptions.conciergeProfile,
      )
    )
      throw new ConciergeSecretTestUnavailable(variable);
  } else {
    requireActorSecretTest(config, state, variable, baseImage, target);
  }
  const root = await secretSocketRoot();
  const value = await read(definition.keychainService).catch(() => {
    throw new ConfigError(
      key,
      "The secret could not be read from Keychain.",
      "Check the configured Keychain item for your account and retry.",
    );
  });
  let release: (() => void) | undefined;
  try {
    let delivery: SecretFileDelivery;
    try {
      release = retain?.(definition.keychainService, value);
      const openDelivery =
        deliveryOptions?.openDelivery ?? openSecretFileDelivery;
      delivery = await openDelivery(root, variable, value);
    } finally {
      value.fill(0);
    }
    try {
      return await run({
        secretFile: delivery,
        secretTest: "passed",
        ...(grant?.research === true && { secretResearch: true as const }),
      });
    } finally {
      try {
        await delivery.close();
      } finally {
        delivery.clearScreen();
      }
    }
  } finally {
    release?.();
  }
}
