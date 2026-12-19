import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  configRoot,
  readPrivateConfig,
  userConfigPath,
  userStateDirectory,
  writePrivateConfig,
} from "../config/layers.ts";
import { isSafeCredentialVariable } from "../sandbox-runtime.ts";
import type { SecretTestFact } from "./inbox.ts";
import { hasRecordedSecretTestFact } from "./secret-test-record.ts";
import { workplaceLaunchEnvironment } from "./workplace-update-control.ts";

type Fact = Pick<SecretTestFact, "variable" | "version" | "actor">;

export function workplacePreflightBinding(
  env: NodeJS.ProcessEnv,
  configDirectory: string,
  args: readonly string[],
) {
  const values = [
    userConfigPath(env),
    join(configDirectory, "project.json"),
    join(configDirectory, "local.json"),
    join(configDirectory, "approved.json"),
  ].map((file) =>
    readPrivateConfig(
      file,
      configRoot(env),
      "workplace-update",
      "Review the registered project's configuration.",
      undefined,
      { cleanupTemporaryFiles: false },
    ),
  );
  return createHash("sha256")
    .update(JSON.stringify([values, workplaceLaunchEnvironment(env), args]))
    .digest("hex");
}

const fileFor = (directory: string, commit: string) =>
  join(directory, "workplace-updates", `preflight-${commit}.json`);

export function saveWorkplacePreflight(
  directory: string,
  commit: string,
  checkout: string,
  binding: string,
  facts: readonly Fact[],
) {
  writePrivateConfig(fileFor(directory, commit), directory, {
    checkout,
    binding,
    facts: facts.map(({ variable, version, actor }) => ({
      variable,
      version,
      ...(actor && { actor }),
    })),
  });
}

function validFact(value: unknown): value is Fact {
  return (
    !!value &&
    typeof value === "object" &&
    "variable" in value &&
    isSafeCredentialVariable(value.variable) &&
    "version" in value &&
    typeof value.version === "string" &&
    (!("actor" in value) || value.actor === "Concierge")
  );
}

export function readWorkplacePreflight(
  directory: string,
  commit: string,
  binding: string,
  env: NodeJS.ProcessEnv,
) {
  const record = readPrivateConfig(
    fileFor(directory, commit),
    directory,
    "workplace-update",
    "Review the candidate checkout again.",
    undefined,
    { cleanupTemporaryFiles: false },
  );
  if (
    !record ||
    typeof record !== "object" ||
    !("checkout" in record) ||
    typeof record.checkout !== "string" ||
    !("binding" in record) ||
    record.binding !== binding ||
    !("facts" in record) ||
    !Array.isArray(record.facts) ||
    !record.facts.every(validFact)
  )
    return;
  const required = record.facts.some(
    (fact) => !hasRecordedSecretTestFact(userStateDirectory(env), fact),
  );
  return {
    checkout: record.checkout,
    state: required ? "test-required" : "ready",
  } as const;
}
