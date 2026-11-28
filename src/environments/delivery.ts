import type { SandboxEnvironment } from "../sandbox-runtime.ts";
import { EnvironmentError } from "./adapter.ts";
import { validateLayerArchive } from "./archive.ts";
import { artifactDestination } from "./layer-config.ts";
import {
  artifactRoot,
  miseVersion,
  shellQuote,
  toolsGuestDirectory,
  toolsRoot,
} from "./layers.ts";

export const secretExecutorArtifactHome = "/opt/agent-bootstrap-artifact-home";
const deliveryLimit = 1024 * 1024 * 1024;

export function prepareSandboxLayers(
  environment: SandboxEnvironment,
  verification: boolean,
  executorHome: "root" | "claude" | "claude-secret" = "root",
) {
  const claude = executorHome === "claude";
  const secretFile = executorHome === "claude-secret";
  const layers = environment.layers ?? [];
  if (
    layers.length > 17 ||
    layers.reduce(
      (size, { archive }) => size + archive.byteLength,
      environment.archive.byteLength,
    ) > deliveryLimit ||
    (environment.artifactHome !== undefined &&
      (environment.artifactHome !== "root" || !verification))
  )
    throw new EnvironmentError();
  const destinations: string[] = [];
  const pathEntries: string[] = [];
  const claudeInstalls: string[] = [];
  const staged = layers.map((layer, index) => {
    const guest = `/tmp/agent-bootstrap-layer-${index}.tar`;
    if (layer.kind === "mise") {
      if (pathEntries.length || !miseVersion(layer.javaVersion))
        throw new EnvironmentError();
      pathEntries.push(
        `${toolsGuestDirectory}/${toolsRoot}/java/${layer.javaVersion}/bin`,
      );
      return {
        guest,
        bytes: validateLayerArchive(layer.archive, toolsRoot),
        install: `mkdir -m 0755 ${toolsGuestDirectory} && tar -xf ${guest} -C ${toolsGuestDirectory} && rm -f ${guest}`,
      };
    }
    if (layer.kind !== "artifact") throw new EnvironmentError();
    const relative = artifactDestination(layer.dest);
    if (
      destinations.some(
        (path) =>
          path === relative ||
          path.startsWith(relative + "/") ||
          relative.startsWith(path + "/"),
      )
    )
      throw new EnvironmentError();
    destinations.push(relative);
    const parent = relative.split("/");
    const name = parent.pop()!;
    const install = [
      ...(claude
        ? []
        : [`home=${secretFile ? secretExecutorArtifactHome : "/root"}`]),
      // The secret-file shell is deliberately denied the CLI's own HOME.
      ...(secretFile && destinations.length === 1
        ? ['test ! -L "$home" && mkdir -m 0755 "$home"']
        : []),
      ...(verification && environment.artifactHome !== "root"
        ? ["if id -u verify >/dev/null 2>&1; then home=/home/verify; fi"]
        : []),
      'test -d "$home" && test ! -L "$home"',
      'dest="$home"',
      ...parent.map(
        (part) =>
          `dest="$dest"/${shellQuote(part)} && test ! -L "$dest" && { test -d "$dest" || mkdir -m 0755 "$dest"; }`,
      ),
      `dest="$dest"/${shellQuote(name)}`,
      'test ! -e "$dest" && test ! -L "$dest"',
      "staging=$(mktemp -d /tmp/agent-bootstrap-artifact.XXXXXXXX)",
      `tar -xf ${guest} -C "$staging"`,
      `mv -- "$staging/${artifactRoot}" "$dest"`,
      `rmdir -- "$staging" && rm -f ${guest}`,
    ]
      .map((step) => `{ ${step}; }`)
      .join(" && ");
    if (claude) claudeInstalls.push(install);
    return {
      guest,
      install: claude ? `chmod 0600 ${guest}` : install,
      bytes: validateLayerArchive(layer.archive, artifactRoot),
    };
  });
  const claudeSetup = claudeInstalls.length
    ? [
        "set -eu",
        'home="$1"',
        ...claudeInstalls.map((install) => `{ ${install}; } || exit 1`),
      ].join("\n")
    : undefined;
  return { staged, pathEntries, claudeSetup };
}
