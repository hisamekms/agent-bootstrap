import { isIP } from "node:net";
import { digestPattern } from "./adapter.ts";
import { MISE_RELEASE_SHA256 } from "../mise-tools.ts";

export interface MiseToolsConfig {
  readonly tools: readonly string[];
  readonly javaVendors?: readonly string[];
  readonly releaseSha256?: string;
}

export interface ArtifactConfig {
  readonly name: string;
  readonly url: string;
  readonly sha256: string;
  readonly unpack: "tgz";
  readonly dest: string;
  readonly verify: readonly { path: string; sha256: string }[];
  readonly redirectHosts?: readonly string[];
}

export interface EnvironmentLayers {
  mise?: MiseToolsConfig;
  artifacts?: readonly ArtifactConfig[];
}

const namePattern = /^[a-z][a-z0-9-]{0,63}$/;
const segment = /^[A-Za-z0-9._+-]{1,128}$/;

export function layerPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 1024 &&
    value
      .split("/")
      .every((part) => segment.test(part) && part !== "." && part !== "..")
  );
}

export function artifactDestination(dest: string): string {
  if (!dest.startsWith("$HOME/") || !layerPath(dest.slice(6)))
    throw new TypeError("Invalid artifact destination");
  return dest.slice(6);
}

export function artifactHostname(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    value === value.toLowerCase() &&
    !isIP(value) &&
    value.includes(".") &&
    value
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

export function artifactUrl(value: string): URL {
  const url = new URL(value);
  if (
    value.length > 2048 ||
    !value.startsWith("https://") ||
    url.protocol !== "https:" ||
    !artifactHostname(url.hostname) ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new TypeError(
      "Expected a public HTTPS artifact URL without credentials",
    );
  return url;
}

function fields(
  value: unknown,
  allowed: readonly string[],
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => allowed.includes(key))
  );
}

function digest(value: unknown): value is string {
  return typeof value === "string" && digestPattern.test(value);
}

export function checkMiseConfig(value: unknown): void {
  if (
    !fields(value, ["tools", "javaVendors", "releaseSha256"]) ||
    !Array.isArray(value.tools) ||
    value.tools.length > 16 ||
    value.tools.some((tool) => tool !== "java") ||
    new Set(value.tools).size !== value.tools.length ||
    (value.javaVendors !== undefined &&
      (!Array.isArray(value.javaVendors) ||
        value.javaVendors.length === 0 ||
        value.javaVendors.length > 16 ||
        !value.javaVendors.every(
          (vendor) => typeof vendor === "string" && namePattern.test(vendor),
        ) ||
        new Set(value.javaVendors).size !== value.javaVendors.length)) ||
    (value.releaseSha256 !== undefined &&
      value.releaseSha256 !== MISE_RELEASE_SHA256)
  )
    throw new TypeError(
      "Expected allowlisted mise tools and Java vendors, with an optional releaseSha256 matching the built-in pin",
    );
}

export function checkArtifactsConfig(value: unknown): void {
  if (!Array.isArray(value) || value.length > 16)
    throw new TypeError("Expected at most 16 artifacts");
  const names = new Set<string>();
  const destinations: string[] = [];
  for (const item of value) {
    if (
      !fields(item, [
        "name",
        "url",
        "sha256",
        "unpack",
        "dest",
        "verify",
        "redirectHosts",
      ]) ||
      typeof item.name !== "string" ||
      !namePattern.test(item.name) ||
      names.has(item.name) ||
      typeof item.url !== "string" ||
      !digest(item.sha256) ||
      item.unpack !== "tgz" ||
      typeof item.dest !== "string" ||
      !Array.isArray(item.verify) ||
      item.verify.length > 64 ||
      (item.redirectHosts !== undefined &&
        (!Array.isArray(item.redirectHosts) ||
          item.redirectHosts.length > 4 ||
          !item.redirectHosts.every(artifactHostname) ||
          new Set(item.redirectHosts).size !== item.redirectHosts.length))
    )
      throw new TypeError("Invalid pinned artifact");
    artifactUrl(item.url);
    const dest = artifactDestination(item.dest);
    if (
      destinations.some(
        (other) =>
          dest === other ||
          dest.startsWith(other + "/") ||
          other.startsWith(dest + "/"),
      )
    )
      throw new TypeError("Overlapping artifact destinations");
    destinations.push(dest);
    names.add(item.name);
    const paths = new Set<string>();
    for (const file of item.verify) {
      if (
        !fields(file, ["path", "sha256"]) ||
        !layerPath(file.path) ||
        paths.has(file.path) ||
        !digest(file.sha256)
      )
        throw new TypeError("Invalid artifact inner file pin");
      paths.add(file.path);
    }
  }
}
