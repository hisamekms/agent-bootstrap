import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { join } from "node:path";
import type { BunProfileName } from "../sandbox-profiles.ts";
import {
  MISE_FLAGS,
  MISE_RELEASE,
  MISE_RELEASE_SHA256,
} from "../mise-tools.ts";
import {
  EnvironmentError,
  identifyEnvironment,
  type EnvironmentAdapter,
  type EnvironmentTree,
} from "./adapter.ts";
import {
  readEnvironmentTar,
  toolsArchiveLimit,
  validateEnvironmentEntries,
} from "./archive.ts";
import { bunAdapter, hasBunLayout } from "./bun.ts";
import {
  artifactUrl,
  checkArtifactsConfig,
  checkMiseConfig,
  type ArtifactConfig,
  type EnvironmentLayers,
  type MiseToolsConfig,
} from "./layer-config.ts";

declare const Bun: { TOML: { parse(value: string): unknown } };

export const MISE_RELEASE_FILE = `mise-v${MISE_RELEASE}-linux-arm64-musl.tar.gz`;
export const MISE_STAGE_PATH = join(
  ".local",
  "mise",
  MISE_RELEASE,
  MISE_RELEASE_FILE,
);
export const toolsRoot = "tools";
export const artifactRoot = "artifact";
export const toolsGuestDirectory = "/opt/agent-bootstrap-tools";

export const sha256 = (bytes: Uint8Array | string) =>
  createHash("sha256").update(bytes).digest("hex");
export const shellQuote = (value: string) =>
  "'" + value.replaceAll("'", "'\"'\"'") + "'";

export function miseVersion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/.test(value)
  );
}

type Layer = {
  readonly adapter: EnvironmentAdapter;
};

export type MiseLayer = Layer & {
  readonly kind: "mise";
  readonly selections: Readonly<Record<string, string>>;
};

export type ArtifactLayer = Layer & {
  readonly kind: "artifact";
  readonly artifact: ArtifactConfig;
};

export type ProvisionerLayer = MiseLayer | ArtifactLayer;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new EnvironmentError();
  return value as Record<string, unknown>;
}

async function readToml(tree: EnvironmentTree, path: string) {
  const bytes = await tree.read(path);
  if (!bytes) return undefined;
  if (bytes.length > 1024 * 1024) throw new EnvironmentError();
  return object(
    Bun.TOML.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
}

function adapter(
  name: string,
  keyFiles: readonly string[],
  keyInputs: readonly string[],
  output: string,
  hosts: readonly string[],
  command: string,
): EnvironmentAdapter {
  const argv = ["/bin/sh", "-ec", command];
  return {
    name,
    recipeVersion: 1,
    keyInputs: [...keyInputs, sha256(JSON.stringify(argv))],
    lockPath: name === "mise" ? "mise.lock" : "",
    defaultEgress: hosts.map((hostname) => ({ hostname, port: 443 })),
    async layout() {
      return { keyFiles, outputs: [output], linkTargets: [], pathEntries: [] };
    },
    command(operation) {
      if (operation === "build")
        return {
          argv,
          archive: true,
          writesLock: false,
          reportsOutdated: false,
        };
    },
  };
}

function javaLock(entry: unknown) {
  if (Array.isArray(entry)) {
    if (entry.length !== 1) throw new EnvironmentError("env-lock-mismatch");
    entry = entry[0];
  }
  const { version, platforms } = object(entry);
  const { checksum } = object(object(platforms ?? {})["linux-arm64"] ?? {});
  if (
    !miseVersion(version) ||
    (checksum !== undefined &&
      (typeof checksum !== "string" ||
        !/^(?:sha256:)?[a-f0-9]{64}$/.test(checksum)))
  )
    throw new EnvironmentError("env-lock-mismatch");
  return { version, checksum: checksum?.replace(/^sha256:/, "") };
}

export async function miseLayer(
  tree: EnvironmentTree,
  config: MiseToolsConfig | undefined,
) {
  if (!config) return { skipped: [] };
  checkMiseConfig(config);
  if (!tree.paths.includes("mise.toml")) return { skipped: [] };
  const declaration = await readToml(tree, "mise.toml");
  const tools = object(declaration?.tools ?? {});
  const allowed = new Set(config.tools);
  const skipped = Object.keys(tools)
    .filter((name) => !allowed.has(name))
    .map((name) =>
      /^[a-zA-Z0-9@:/._+-]{1,128}$/.test(name) ? name : "<invalid tool name>",
    )
    .sort();
  const selected = [...allowed]
    .filter((name) => Object.hasOwn(tools, name))
    .sort();
  if (!selected.length) return { skipped };

  const lock = await readToml(tree, "mise.lock");
  const lockTools = object(lock?.tools ?? {});
  const declarationVersion = tools.java;
  if (!miseVersion(declarationVersion)) throw new EnvironmentError();
  const locked =
    lockTools.java === undefined ? undefined : javaLock(lockTools.java);
  const version = locked?.version ?? declarationVersion;
  const vendors = [...(config.javaVendors ?? ["temurin"])].sort();
  const vendor = vendors.find(
    (name) =>
      version.startsWith(name + "-") &&
      /^\d+(?:\.\d+){2,}(?:[+-]\d+(?:\.\d+)*)?$/.test(
        version.slice(name.length + 1),
      ),
  );
  if (!vendor) throw new EnvironmentError("env-lock-mismatch");
  const javaVersion = version.slice(vendor.length + 1);
  const matches = (resolved: string) =>
    resolved === declarationVersion ||
    resolved.startsWith(declarationVersion + ".") ||
    resolved.startsWith(declarationVersion + "+");
  if (
    locked &&
    !matches(version) &&
    !matches(javaVersion) &&
    declarationVersion !== "latest" &&
    declarationVersion !== vendor + "-latest"
  )
    throw new EnvironmentError("env-lock-mismatch");

  const spec = shellQuote(`java@${version}`);
  const mise = ["/tmp/environment-release/mise", ...MISE_FLAGS].join(" ");
  const checksum = locked?.checksum;
  const command = [
    "cd /tmp/environment-home",
    "export MISE_DATA_DIR=$HOME/data MISE_CACHE_DIR=$HOME/cache MISE_YES=1",
    "export MISE_NOT_FOUND_AUTO_INSTALL=false MISE_EXEC_AUTO_INSTALL=false",
    // The exact version is pinned, so skip the separate version-list host.
    "export MISE_USE_VERSIONS_HOST=false",
    ...(checksum ? ["export MISE_ALWAYS_KEEP_DOWNLOAD=1"] : []),
    `${mise} install ${spec}`,
    ...(checksum
      ? [
          `set -- "$MISE_DATA_DIR/downloads/java/${version}"/*`,
          `if ! { test "$#" -eq 1 && test -f "$1" && test ! -L "$1" &&
            actual=$(sha256sum < "$1") && test "$actual" = ${shellQuote(checksum + "  -")}; }; then
            printf '%s\\n' 'Java archive checksum mismatch' >&2
            exit 1
          fi`,
        ]
      : []),
    `p=$(${mise} where ${spec})`,
    // busybox realpath rejects `--`; mise where prints an absolute path.
    'case "$p" in /*) ;; *) exit 1 ;; esac',
    'p=$(realpath "$p")',
    `test "$p" = "$MISE_DATA_DIR/installs/java/${version}"`,
    'test -x "$p/bin/java"',
    `mkdir -- /tmp/environment-work/${toolsRoot}/java`,
    `mv -- "$p" /tmp/environment-work/${toolsRoot}/java/${version}`,
  ].join("\n");
  const layer: MiseLayer = {
    kind: "mise",
    selections: { java: version },
    adapter: adapter(
      "mise",
      ["mise.toml", "mise.lock"],
      [MISE_RELEASE, MISE_RELEASE_SHA256, ...vendors],
      toolsRoot,
      [
        "mise-java.jdx.dev",
        "github.com",
        "release-assets.githubusercontent.com",
      ],
      command,
    ),
  };
  return { skipped, layer };
}

export function miseResults(bytes: Uint8Array, layer: MiseLayer) {
  const entries = readEnvironmentTar(bytes, toolsArchiveLimit);
  const tools = new Map<string, string>();
  const paths = new Map(entries.map((entry) => [entry.path, entry]));
  for (const { path, type } of entries) {
    const [, name, version, ...rest] = path.split("/");
    if (!name) continue;
    if (!Object.hasOwn(layer.selections, name)) throw new EnvironmentError();
    if (!version || rest.length) continue;
    const java = paths.get(`${path}/bin/java`);
    if (
      type !== "directory" ||
      !Object.hasOwn(layer.selections, name) ||
      !miseVersion(version) ||
      tools.has(name) ||
      version !== layer.selections[name] ||
      paths.get(`${path}/bin`)?.type !== "directory" ||
      !java ||
      (java.type !== "symlink" &&
        (!["file", "hardlink"].includes(java.type) || !(java.mode & 0o111)))
    )
      throw new EnvironmentError("env-lock-mismatch");
    tools.set(name, version);
  }
  if (tools.size !== Object.keys(layer.selections).length)
    throw new EnvironmentError("env-lock-mismatch");
  return Object.fromEntries([...tools].sort());
}

export const artifactDownloadPath = "/tmp/environment-home/download.tgz";

/** Runs with the pinned Bun in the credential-free Provisioner. */
export const downloadArtifact = String.raw`
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
const [source, digest, allowed, limit, output] = process.argv.slice(-5);
const hosts = new Set(JSON.parse(allowed));
let url = new URL(source);
for (let redirect = 0; ; redirect++) {
  if (redirect > 4 || url.protocol !== "https:" || !hosts.has(url.hostname) ||
      url.port || url.username || url.password)
    throw Error("Artifact redirect refused");
  const response = await fetch(url, {
    redirect: "manual",
    headers: { "accept-encoding": "identity" },
  });
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!location) throw Error("Artifact redirect refused");
    url = new URL(location, url);
    continue;
  }
  if (response.status !== 200 || !response.body) throw Error("Artifact download failed");
  const hash = createHash("sha256");
  let length = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, _encoding, callback) {
      length += chunk.length;
      if (length > Number(limit)) return callback(Error("Artifact too large"));
      hash.update(chunk);
      callback(null, chunk);
    },
  }), createWriteStream(output, { flags: "wx", mode: 0o600 }));
  if (hash.digest("hex") !== digest) throw Error("Artifact SHA-256 mismatch");
  break;
}
`;

export function artifactLayer(artifact: ArtifactConfig): ArtifactLayer {
  const hosts = [
    ...new Set([
      artifactUrl(artifact.url).hostname,
      ...(artifact.redirectHosts ?? []),
    ]),
  ].sort();
  const command = [
    "/usr/local/bin/bun",
    "--cwd",
    "/tmp/environment-home",
    "-e",
    downloadArtifact,
    "--",
    artifact.url,
    artifact.sha256,
    JSON.stringify(hosts),
    String(toolsArchiveLimit),
    artifactDownloadPath,
  ]
    .map(shellQuote)
    .join(" ");
  return {
    kind: "artifact",
    artifact,
    adapter: adapter(
      `artifact-${artifact.name}`,
      [],
      [
        artifact.url,
        artifact.sha256,
        artifact.unpack,
        artifact.dest,
        ...hosts,
        ...artifact.verify
          .map(({ path, sha256 }) => `${path}:${sha256}`)
          .sort(),
      ],
      artifactRoot,
      hosts,
      command,
    ),
  };
}

export function prepareArtifactArchive(
  bytes: Uint8Array,
  artifact: ArtifactConfig,
  limit = toolsArchiveLimit,
) {
  try {
    if (bytes.length > limit || sha256(bytes) !== artifact.sha256)
      throw new EnvironmentError();
    const entries = readEnvironmentTar(
      gunzipSync(bytes, { maxOutputLength: limit }),
      limit,
    );
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    for (const file of artifact.verify) {
      const entry = byPath.get(file.path);
      if (entry?.type !== "file" || sha256(entry.data) !== file.sha256)
        throw new EnvironmentError();
    }
    return validateEnvironmentEntries(
      [
        {
          path: artifactRoot,
          type: "directory",
          mode: 0o755,
          linkname: "",
          data: new Uint8Array(),
        },
        ...entries.map((entry) => ({
          ...entry,
          path: `${artifactRoot}/${entry.path}`,
          linkname:
            entry.type === "hardlink"
              ? `${artifactRoot}/${entry.linkname}`
              : entry.linkname,
        })),
      ],
      [artifactRoot],
      limit,
      [],
      true,
    );
  } catch {
    throw new EnvironmentError();
  }
}

export async function planEnvironment(
  tree: EnvironmentTree,
  profileDigest: string,
  config: EnvironmentLayers = {},
  profile: BunProfileName = "bun",
) {
  const { layer, skipped } = await miseLayer(tree, config.mise);
  if (config.artifacts) checkArtifactsConfig(config.artifacts);
  const extra = [
    ...(layer ? [layer] : []),
    ...(config.artifacts ?? [])
      .map(artifactLayer)
      .sort((a, b) => a.adapter.name.localeCompare(b.adapter.name)),
  ];
  const bun =
    hasBunLayout(tree) || !extra.length
      ? await identifyEnvironment(tree, profileDigest, bunAdapter, profile)
      : undefined;
  const layers = await Promise.all(
    extra.map(async (layer) => ({
      layer,
      identity: await identifyEnvironment(
        tree,
        profileDigest,
        layer.adapter,
        profile,
      ),
    })),
  );
  return {
    profile,
    profileDigest,
    bun,
    layers,
    skipped,
    key: layers.length
      ? sha256(
          JSON.stringify([
            bun?.key,
            ...layers.map(({ identity }) => identity.key),
          ]),
        )
      : bun!.key,
  };
}
