import { declarationPath } from "../config/project-declaration.ts";
import { VERIFICATION_TIMEOUT_LIMIT_MS } from "../sandbox-runtime.ts";
import {
  PROFILE_RESOURCE_BOUNDS,
  ROLE_PROFILES,
  type ProfileName,
} from "../sandbox-profiles.ts";
import { validateHumanReviewPatterns } from "./human-review-paths.ts";
import type { HostCheckDeclaration } from "./host-checks.ts";
import {
  array,
  canonicalJson,
  contentDigest,
  ContractError,
  fields,
  integer,
  oneOf,
  triggerPaths,
  unique,
  verificationStepName,
  VERIFICATION_STEP_LIMIT,
} from "./model.ts";
import {
  parseArgv,
  VerificationConfigError,
  verificationField,
} from "./verification.ts";

export const CHECK_DEFINITION_FILE = declarationPath;
export const BASE_PROTECTED_PATHS = Object.freeze([declarationPath]);
export const CHECK_CONFIG_BYTES = 65_536;
export const CHECK_WHEN = [
  "implement",
  "before-ai-review",
  "before-pr",
  "merge-queue",
  "after-merge",
  "nightly",
] as const;
export const CHECK_WHERE = ["session-vm", "verification-vm", "host"] as const;
const checkNeeds = ["db", "browser", "egress"] as const;
export const CHECK_MODES = ["gate", "advisory"] as const;
export type CheckWhen = (typeof CHECK_WHEN)[number];
export type CheckWhere = (typeof CHECK_WHERE)[number];
export type CheckNeed = (typeof checkNeeds)[number];
export type CheckSource = "approved" | "local";

export type CheckDefinition = {
  name: string;
  timeoutMs?: number;
  weight?: { expectedMs?: number; memoryMiB?: number; cpus?: number };
  when: CheckWhen[];
  needs: CheckNeed[];
  mode: (typeof CHECK_MODES)[number];
  slots: number;
  flaky: "none" | "retry-once";
  triggers?: string[];
  inputs?: string[];
} & (
  | { where: "host"; hostCheck: string; argv?: never }
  | {
      where: Exclude<CheckWhere, "host">;
      argv: string[];
      hostCheck?: never;
    }
);

export interface ChecksConfig {
  profile?: ProfileName;
  protectedPaths: string[];
  definitions: CheckDefinition[];
}

export interface ResolvedChecks extends ChecksConfig {
  /** Up to 32 definitions after merging the two layers of up to 16 each. */
  definitions: (CheckDefinition & { source: CheckSource })[];
  digest: string;
}

function checkInteger(key: string, value: unknown, min: number, max: number) {
  return verificationField(
    key,
    `Provide an integer between ${min} and ${max}.`,
    () => integer(value, min, max),
  );
}

function parseWeight(value: unknown, key: string) {
  const weight = verificationField(
    key,
    "Expected only expectedMs, memoryMiB and cpus.",
    () => fields(value, ["expectedMs", "memoryMiB", "cpus"]),
  );
  const bounds = {
    expectedMs: { min: 1, max: VERIFICATION_TIMEOUT_LIMIT_MS },
    ...PROFILE_RESOURCE_BOUNDS,
  };
  const result: NonNullable<CheckDefinition["weight"]> = {};
  for (const name of ["expectedMs", "memoryMiB", "cpus"] as const) {
    if (Object.hasOwn(weight, name)) {
      const { min, max } = bounds[name];
      result[name] = checkInteger(`${key}.${name}`, weight[name], min, max);
    }
  }
  return result;
}

function parseCheckPaths(key: string, value: unknown) {
  return verificationField(
    key,
    "Use up to 64 distinct relative patterns of at most 160 characters. ** must occupy a whole path segment.",
    () => validateHumanReviewPatterns(value),
  );
}

function parseCheck(
  value: unknown,
  key: string,
  layer: CheckSource,
  names: Set<string>,
): CheckDefinition {
  const check = verificationField(
    key,
    "Expected an object with only supported keys.",
    () =>
      fields(value, [
        "name",
        "argv",
        "timeoutMs",
        "weight",
        "when",
        "where",
        "needs",
        "mode",
        "slots",
        "flaky",
        "triggers",
        "inputs",
        "hostCheck",
      ]),
  );
  const name = verificationField(
    `${key}.name`,
    "Use a unique verification step name.",
    () => {
      const name = verificationStepName(check.name);
      if (names.has(name)) throw new ContractError();
      return name;
    },
  );
  names.add(name);
  const where = verificationField(
    `${key}.where`,
    "Expected session-vm, verification-vm or host.",
    () => oneOf(check.where, CHECK_WHERE),
  );
  const mode = verificationField(
    `${key}.mode`,
    "Expected gate or advisory.",
    () => oneOf(check.mode, CHECK_MODES),
  );
  const when = verificationField(
    `${key}.when`,
    "Provide 1 to 6 distinct Check points.",
    () =>
      unique(check.when, 1, CHECK_WHEN.length, (point) =>
        oneOf(point, CHECK_WHEN),
      ).sort(),
  );
  const needs = Object.hasOwn(check, "needs")
    ? verificationField(
        `${key}.needs`,
        "Use distinct entries from db, browser and egress.",
        () =>
          unique(check.needs, 0, checkNeeds.length, (need) =>
            oneOf(need, checkNeeds),
          ).sort(),
      )
    : [];
  if (where === "session-vm" && mode !== "advisory")
    throw new VerificationConfigError(
      `${key}.mode`,
      "Session VM checks must be advisory.",
    );
  if (when.includes("implement") && where !== "session-vm")
    throw new VerificationConfigError(
      `${key}.when`,
      "The implement point requires session-vm.",
    );
  if (where === "verification-vm" && needs.includes("egress"))
    throw new VerificationConfigError(
      `${key}.needs`,
      "Verification VM checks cannot request egress.",
    );
  if (layer !== "local" && Object.hasOwn(check, "triggers"))
    throw new VerificationConfigError(
      `${key}.triggers`,
      "Allowed only in private local.json.",
    );

  const inputs = Object.hasOwn(check, "inputs")
    ? parseCheckPaths(`${key}.inputs`, check.inputs).sort()
    : undefined;
  const common = {
    name,
    mode,
    when,
    needs,
    ...(Object.hasOwn(check, "timeoutMs") && {
      timeoutMs: checkInteger(
        `${key}.timeoutMs`,
        check.timeoutMs,
        1,
        VERIFICATION_TIMEOUT_LIMIT_MS,
      ),
    }),
    ...(Object.hasOwn(check, "weight") && {
      weight: parseWeight(check.weight, `${key}.weight`),
    }),
    slots: Object.hasOwn(check, "slots")
      ? checkInteger(`${key}.slots`, check.slots, 1, 8)
      : 1,
    flaky: Object.hasOwn(check, "flaky")
      ? verificationField(`${key}.flaky`, "Expected none or retry-once.", () =>
          oneOf(check.flaky, ["none", "retry-once"] as const),
        )
      : ("none" as const),
    ...(Object.hasOwn(check, "triggers") && {
      triggers: verificationField(
        `${key}.triggers`,
        "Provide 1 to 64 relative scope paths.",
        () => triggerPaths(check.triggers).sort(),
      ),
    }),
    ...(inputs && { inputs }),
  };
  if (where === "host") {
    if (common.flaky === "retry-once")
      throw new VerificationConfigError(
        `${key}.flaky`,
        "Host Checks do not support retry-once.",
      );
    if (layer !== "local")
      throw new VerificationConfigError(
        `${key}.where`,
        "Host checks are allowed only in private local.json.",
      );
    if (Object.hasOwn(check, "argv"))
      throw new VerificationConfigError(
        `${key}.argv`,
        "Use hostCheck to reference a local host check.",
      );
    return {
      ...common,
      where,
      hostCheck: verificationField(
        `${key}.hostCheck`,
        "Name a local host check.",
        () => {
          if (
            typeof check.hostCheck !== "string" ||
            !/^[a-z0-9-]{1,32}$/.test(check.hostCheck)
          )
            throw new ContractError();
          return check.hostCheck;
        },
      ),
    };
  }
  if (Object.hasOwn(check, "hostCheck"))
    throw new VerificationConfigError(
      `${key}.hostCheck`,
      "Allowed only with where set to host.",
    );
  return { ...common, where, argv: parseArgv(check.argv, `${key}.argv`) };
}

export function parseChecksConfig(
  value: unknown,
  layer: CheckSource | "user",
): ChecksConfig {
  if (layer === "user")
    throw new VerificationConfigError(
      "checks",
      "Allowed only in approved project or private local configuration.",
    );
  const checks = verificationField(
    "checks",
    "Expected only profile, protectedPaths and definitions.",
    () => fields(value, ["profile", "protectedPaths", "definitions"]),
  );
  const names = new Set<string>();
  return {
    ...(Object.hasOwn(checks, "profile") && {
      profile: verificationField(
        "checks.profile",
        "The profile is outside the Verification allowlist.",
        () => oneOf(checks.profile, ROLE_PROFILES.Verification),
      ),
    }),
    protectedPaths: Object.hasOwn(checks, "protectedPaths")
      ? parseCheckPaths("checks.protectedPaths", checks.protectedPaths)
      : [],
    definitions: verificationField(
      "checks.definitions",
      `Provide 1 to ${VERIFICATION_STEP_LIMIT} definitions.`,
      () =>
        array(checks.definitions, 1, VERIFICATION_STEP_LIMIT, (check, index) =>
          parseCheck(check, `checks.definitions[${index}]`, layer, names),
        ),
    ),
  };
}

export function requireV2CheckInputs(
  checks?: Pick<ChecksConfig, "definitions"> | null,
) {
  for (const [index, { mode, where, inputs }] of (
    checks?.definitions ?? []
  ).entries()) {
    if (mode === "gate" && where === "verification-vm" && !inputs?.length)
      throw new VerificationConfigError(
        `checks.definitions[${index}].inputs`,
        "Verification VM gates require at least one grading input path.",
      );
  }
}

export function checksContent<Definition extends CheckDefinition>({
  profile,
  protectedPaths,
  definitions,
}: Omit<ChecksConfig, "definitions"> & { definitions: readonly Definition[] }) {
  return {
    v: 1,
    ...(profile !== undefined && { profile }),
    protectedPaths: [...protectedPaths].sort(),
    definitions: [...definitions].sort((a, b) =>
      a.name < b.name ? -1 : Number(a.name > b.name),
    ),
  };
}

export function checksDigest(checks: Omit<ResolvedChecks, "digest">): string {
  // The effective configuration includes source and the defaulted profile.
  return contentDigest(checksContent(checks));
}

export function checksConfigJson(
  checks: Omit<ResolvedChecks, "digest">,
): string {
  return canonicalJson(checksContent(checks), CHECK_CONFIG_BYTES);
}

export function resolveChecks(
  approved?: ChecksConfig,
  local?: ChecksConfig,
  hostChecks?: readonly Pick<HostCheckDeclaration, "name">[],
  verificationProfile?: ProfileName,
): ResolvedChecks | null {
  if (!approved && !local) return null;
  const definitions = new Map<string, ResolvedChecks["definitions"][number]>();
  for (const [source, config] of [
    ["approved", approved],
    ["local", local],
  ] as const) {
    for (const [index, definition] of (config?.definitions ?? []).entries()) {
      if (
        definition.where === "host" &&
        (source !== "local" ||
          !hostChecks?.some(({ name }) => name === definition.hostCheck))
      )
        throw new VerificationConfigError(
          `checks.definitions[${index}].hostCheck`,
          source === "local"
            ? "Name an existing host check in the local layer."
            : "Host checks can only be defined in the local layer. Remove this reference from the approved layer.",
        );
      definitions.set(definition.name, { ...definition, source });
    }
  }
  const profile = local?.profile ?? approved?.profile ?? verificationProfile;
  const resolved = checksContent({
    ...(profile !== undefined && { profile }),
    protectedPaths: [
      ...new Set([
        ...BASE_PROTECTED_PATHS,
        ...(approved?.protectedPaths ?? []),
        ...(local?.protectedPaths ?? []),
      ]),
    ],
    definitions: [...definitions.values()],
  });
  const { v: _, ...checks } = resolved;
  const vmGates = checks.definitions.filter(
    ({ where, mode }) => where === "verification-vm" && mode === "gate",
  );
  const unconditionalPoints = new Set(
    vmGates
      .filter(({ triggers }) => triggers === undefined)
      .flatMap(({ when }) => when),
  );
  if (
    vmGates.some(
      ({ triggers, when }) =>
        triggers !== undefined &&
        when.some((point) => !unconditionalPoints.has(point)),
    )
  )
    throw new VerificationConfigError(
      "checks.definitions",
      "At least one verification VM gate at each point must omit triggers.",
    );
  verificationField(
    "checks.definitions",
    "The merged Check configuration must fit in 64 KiB.",
    () => checksConfigJson(checks),
  );
  return { ...checks, digest: checksDigest(checks) };
}
