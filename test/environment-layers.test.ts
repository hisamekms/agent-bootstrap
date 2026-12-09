import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { SqliteAudit } from "../src/audit.ts";
import { parseConfig, projectConfigDirectory } from "../src/config/layers.ts";
import {
  identifyEnvironment,
  type EnvironmentTree,
} from "../src/environments/adapter.ts";
import {
  prepareSandboxLayers,
  secretExecutorArtifactHome,
} from "../src/environments/delivery.ts";
import {
  artifactDestination,
  type ArtifactConfig,
} from "../src/environments/layer-config.ts";
import {
  MISE_STAGE_PATH,
  artifactLayer,
  downloadArtifact,
  miseLayer,
  planEnvironment,
  prepareArtifactArchive,
  toolsGuestDirectory,
  sha256,
} from "../src/environments/layers.ts";
import {
  buildEnvironmentPlan,
  provisionerPolicy,
} from "../src/environments/provisioner.ts";
import { runLayerGuest } from "../src/environments/provisioner-guest.ts";
import { EnvironmentStore } from "../src/environments/store.ts";
import {
  deliveredEnvironmentDigest,
  hostCheckArchiveDigest,
  readHostCheckArchive,
  taskEnvironment,
} from "../src/local-orchestrator/task-environment.ts";
import { MISE_RELEASE_SHA256 } from "../src/mise-tools.ts";
import {
  readTar,
  writeWorkspaceTar,
  type TarEntryView,
} from "../src/oci-image.ts";
import {
  environmentDoctor,
  inspectEnvironment,
} from "../src/onboarding/environment.ts";

const image = "a".repeat(64);
const targetId = "0123456789ab";
const java = "temurin-27.0.1.1+4";
const declarations = `[tools]\njava = "${java}"\nmicrosandbox = "0.8.3"\n`;
const javaDownload = "fixture Java archive";
const committedLock = `[[tools.java]]
version = "${java}"
[tools.java.platforms.linux-x64]
checksum = "sha256:${"a".repeat(64)}"
[tools.java.platforms.linux-arm64]
checksum = "sha256:${sha256(javaDownload)}"
`;
const tools = { tools: ["java"] };
const profile = {
  image: `localhost/agent-bootstrap/bun-glibc@sha256:${image}`,
  recipeDigest: image,
  cpus: 2,
  memoryMiB: 2048,
};

const tree = (files: Record<string, string>): EnvironmentTree => ({
  paths: Object.keys(files),
  async read(path) {
    return Object.hasOwn(files, path) ? Buffer.from(files[path]!) : undefined;
  },
});

const entry = (
  path: string,
  type: TarEntryView["type"],
  data = "",
  linkname = "",
): TarEntryView => ({
  path,
  type,
  mode: type === "directory" || path.endsWith("/java") ? 0o755 : 0o644,
  data: Buffer.from(data),
  linkname,
});

const jar = entry("apalache/lib/apalache.jar", "file", "fixture jar");
const artifactTar = writeWorkspaceTar([
  entry("apalache", "directory"),
  entry("apalache/lib", "directory"),
  jar,
]);
const artifactBytes = gzipSync(artifactTar);
const artifact: ArtifactConfig = {
  name: "apalache",
  url: "https://github.com/owner/repo/releases/download/v0.62.4/apalache.tgz",
  sha256: sha256(artifactBytes),
  dest: "$HOME/.quint/apalache-dist-0.62.4",
  unpack: "tgz",
  verify: [{ path: jar.path, sha256: sha256(jar.data) }],
};

async function staging(t: TestContext) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "env-layers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Bun, Java and artifact cache identities distinguish the two Bun profiles", async () => {
  const source = tree({
    "package.json": "{}",
    "mise.toml": declarations,
    "mise.lock": committedLock,
  });
  const config = { mise: tools, artifacts: [artifact] };
  // Use the same digest to verify that the profile name itself isolates the entries.
  const alpine = await planEnvironment(source, image, config, "bun");
  const debian = await planEnvironment(source, image, config, "bun-glibc");
  assert.notEqual(debian.key, alpine.key);
  assert.notEqual(debian.bun!.key, alpine.bun!.key);
  assert.equal(debian.layers.length, 2);
  for (const [index, { identity }] of debian.layers.entries()) {
    assert.equal(identity.profile, "bun-glibc");
    assert.notEqual(identity.key, alpine.layers[index]!.identity.key);
  }
});

test("mise keys pin declaration, lock, image, recipe, release and build argv", async () => {
  const input = { "mise.toml": declarations, "mise.lock": committedLock };
  const get = async (
    files: Record<string, string>,
    digest = image,
    config: Parameters<typeof miseLayer>[1] = tools,
  ) => planEnvironment(tree(files), digest, { mise: config });
  const initial = await get(input);
  const { layer, identity } = initial.layers[0]!;
  assert.equal(layer.kind, "mise");
  assert.deepEqual(initial.skipped, ["microsandbox"]);
  const command = layer.adapter.command("build", true)!.argv.at(-1)!;
  assert.match(
    command,
    /--no-config --no-env --no-hooks install 'java@temurin-27.0.1.1\+4'/,
  );
  assert.match(command, /^export MISE_USE_VERSIONS_HOST=false$/m);
  assert.match(
    command,
    /^case "\$p" in \/\*\) ;; \*\) exit 1 ;; esac\np=\$\(realpath "\$p"\)$/m,
  );
  assert.doesNotMatch(command, /microsandbox|activate|shims/);
  assert.equal(initial.bun, undefined);
  assert.equal(
    (await get({ ...input, "README.md": "unrelated" })).key,
    initial.key,
  );
  for (const changed of [
    await get({ ...input, "mise.toml": declarations + "\n" }),
    await get({ ...input, "mise.lock": committedLock + "\n" }),
    await get({ "mise.toml": declarations }),
    await get(input, "c".repeat(64)),
    await get(input, image, { ...tools, javaVendors: ["temurin", "zulu"] }),
  ])
    assert.notEqual(changed.key, initial.key);
  assert.equal(
    (await get(input, image, { ...tools, releaseSha256: MISE_RELEASE_SHA256 }))
      .key,
    initial.key,
  );
  await assert.rejects(
    get(input, image, { ...tools, releaseSha256: image }),
    /built-in pin/,
  );
  for (const build of [layer, artifactLayer(artifact)]) {
    const argv = build.adapter.command("build", true)!.argv;
    assert.ok(build.adapter.keyInputs?.includes(sha256(JSON.stringify(argv))));
  }
  assert.notEqual(
    (
      await identifyEnvironment(tree(input), image, {
        ...layer.adapter,
        recipeVersion: layer.adapter.recipeVersion + 1,
      })
    ).key,
    identity.key,
  );
  assert.deepEqual((await miseLayer(tree(input), { tools: [] })).skipped, [
    "java",
    "microsandbox",
  ]);
  await assert.rejects(
    miseLayer(
      tree({ "mise.toml": '[tools]\njava="https://bad.example/jdk"' }),
      tools,
    ),
  );
  await assert.rejects(
    miseLayer(
      tree({
        ...input,
        "mise.lock": committedLock.replace(java, "temurin-21"),
      }),
      tools,
    ),
    { code: "env-lock-mismatch" },
  );

  const settings = {
    version: 1,
    environment: { mise: tools, artifacts: [artifact] },
  };
  assert.deepEqual(
    parseConfig(settings, "local").environment,
    settings.environment,
  );
  assert.throws(() => parseConfig(settings, "approved"), /environment/);
  assert.throws(
    () =>
      parseConfig(
        {
          version: 1,
          environment: {
            mise: { ...tools, tools: ["java", "microsandbox"] },
          },
        },
        "local",
      ),
    /environment.mise/,
  );
  assert.throws(
    () =>
      parseConfig(
        {
          version: 1,
          environment: {
            artifacts: [
              artifact,
              { ...artifact, name: "second", dest: artifact.dest + "/nested" },
            ],
          },
        },
        "local",
      ),
    /environment.artifacts/,
  );
  assert.deepEqual(
    provisionerPolicy(["private.example:8443"], layer).allow.map(
      (item) => item.hostname,
    ),
    [
      "github.com",
      "mise-java.jdx.dev",
      "private.example",
      "release-assets.githubusercontent.com",
    ],
  );
  assert.deepEqual(
    provisionerPolicy(["private.example:8443"], artifactLayer(artifact)).allow,
    [{ hostname: "github.com", port: 443 }],
  );
  assert.deepEqual(
    provisionerPolicy(
      [],
      artifactLayer({
        ...artifact,
        redirectHosts: ["release-assets.githubusercontent.com"],
      }),
    ).allow.map((item) => item.hostname),
    ["github.com", "release-assets.githubusercontent.com"],
  );
  assert.notEqual(
    (await get(input)).key,
    (
      await planEnvironment(tree(input), image, {
        mise: tools,
        artifacts: [artifact],
      })
    ).key,
  );
});

test("Java needs an allowed vendor and a full version, or a matching exact lock", async () => {
  const select = (version: string, lock?: string, javaVendors?: string[]) =>
    miseLayer(
      tree({
        "mise.toml": `[tools]\njava = "${version}"\n`,
        ...(lock && { "mise.lock": lock }),
      }),
      { ...tools, ...(javaVendors && { javaVendors }) },
    );
  for (const version of [
    "latest",
    "temurin-latest",
    "27",
    "temurin-27.0",
    "zulu-27.0.1",
    "27.0.1",
  ])
    await assert.rejects(select(version), { code: "env-lock-mismatch" });
  for (const version of ["latest", "temurin-latest", "27", "temurin-27.0"])
    assert.equal(
      (await select(version, committedLock)).layer?.selections.java,
      java,
    );
  await assert.rejects(
    select("latest", committedLock.replace("temurin-", "zulu-")),
    { code: "env-lock-mismatch" },
  );
  await assert.rejects(
    select("latest", committedLock.replace(java, "temurin-27")),
    { code: "env-lock-mismatch" },
  );
  await assert.rejects(select("zulu-27", committedLock), {
    code: "env-lock-mismatch",
  });
  assert.equal(
    (await select("zulu-27.0.1", undefined, ["zulu"])).layer?.selections.java,
    "zulu-27.0.1",
  );
});

test("artifact validation verifies both pins and rejects unsafe or oversized archives", () => {
  const prepared = prepareArtifactArchive(artifactBytes, artifact);
  assert.deepEqual(
    readTar(prepared, 16384, true).map((item) => item.path),
    [
      "artifact",
      "artifact/apalache",
      "artifact/apalache/lib",
      "artifact/apalache/lib/apalache.jar",
    ],
  );
  assert.throws(() =>
    prepareArtifactArchive(artifactBytes, { ...artifact, sha256: image }),
  );
  assert.throws(() =>
    prepareArtifactArchive(artifactBytes, {
      ...artifact,
      verify: [{ path: jar.path, sha256: image }],
    }),
  );
  const check = (
    tar: Uint8Array,
    limit?: number,
    verify: ArtifactConfig["verify"] = [],
  ) => {
    const bytes = gzipSync(tar);
    return prepareArtifactArchive(
      bytes,
      { ...artifact, sha256: sha256(bytes), verify },
      limit,
    );
  };
  for (const [entries, diagnostic] of [
    [[entry("/absolute", "file")], /absolute workspace entry/],
    [[entry("../escape", "file")], /traversal|\.\./],
    [[entry("link", "symlink", "", "/absolute")], /absolute workspace entry/],
    [[entry("link", "hardlink", "", "../escape")], /traversal|\.\./],
    [
      [
        entry("inner", "symlink", "", "target"),
        entry("target", "directory"),
        entry("inner/child", "file"),
      ],
      /parent is not a directory/,
    ],
  ] as const) {
    const tar = writeWorkspaceTar(entries);
    assert.throws(() => readTar(tar, tar.byteLength, true), diagnostic);
    assert.throws(() => check(tar), { code: "env-build-failed" });
  }
  const target = entry("target", "file", "safe");
  assert.doesNotThrow(() =>
    check(writeWorkspaceTar([target, entry("link", "symlink", "", "target")])),
  );
  for (const link of ["../escape", "../artifact/target"]) {
    const tar = writeWorkspaceTar([target, entry("link", "symlink", "", link)]);
    assert.doesNotThrow(() => readTar(tar, tar.byteLength, true));
    assert.throws(() => check(tar), { code: "env-build-failed" });
  }
  for (const [flag, type] of [
    ["3", "char"],
    ["4", "block"],
    ["6", "fifo"],
  ]) {
    // Change the entry type and recompute the tar header checksum.
    const tar = Buffer.from(writeWorkspaceTar([entry("special", "file")]));
    tar[156] = flag!.charCodeAt(0);
    tar.fill(0x20, 148, 156);
    const sum = tar.subarray(0, 512).reduce((total, byte) => total + byte, 0);
    tar.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
    assert.equal(readTar(tar, tar.byteLength, true)[0]?.type, type);
    assert.throws(() => check(tar), { code: "env-build-failed" });
  }
  const hardlink = writeWorkspaceTar([
    target,
    entry("link", "hardlink", "", "target"),
  ]);
  assert.doesNotThrow(() => check(hardlink));
  assert.throws(
    () =>
      check(hardlink, undefined, [
        { path: "link", sha256: sha256(target.data) },
      ]),
    { code: "env-build-failed" },
  );

  const bomb = writeWorkspaceTar([
    entry("bomb", "file", "x".repeat(128 * 1024)),
  ]);
  const limit = 4096;
  assert.ok(gzipSync(bomb).byteLength < limit && bomb.byteLength > limit);
  assert.throws(() => gunzipSync(gzipSync(bomb), { maxOutputLength: limit }));
  assert.throws(() => check(bomb, limit), { code: "env-build-failed" });
});

test("the guest downloader follows only pinned hosts and checks the raw bytes", async (t) => {
  const root = await staging(t);
  const fixture = join(root, "apalache.tgz");
  const preload = join(root, "fetch-fixture.js");
  await writeFile(fixture, artifactBytes);
  await writeFile(
    preload,
    `
    import { readFile } from "node:fs/promises";
    globalThis.fetch = async (url, options) => {
      if (options.redirect !== "manual") throw Error("Expected manual redirects");
      if (url.href === ${JSON.stringify(artifact.url)})
        return new Response(null, { status: 302, headers: {
          location: "https://release-assets.githubusercontent.com/fixture?signature=private",
        } });
      if (url.hostname !== "release-assets.githubusercontent.com") throw Error("Unexpected host");
      return new Response(await readFile(${JSON.stringify(fixture)}));
    };
  `,
  );
  const run = (
    name: string,
    hosts: string[],
    digest = artifact.sha256,
    limit = 16_384,
  ) =>
    spawnSync(
      process.execPath,
      [
        "--preload",
        preload,
        "-e",
        downloadArtifact,
        "--",
        artifact.url,
        digest,
        JSON.stringify(hosts),
        String(limit),
        join(root, name),
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
  const github = ["github.com"];
  const withRedirect = [...github, "release-assets.githubusercontent.com"];
  const blocked = run("blocked.tgz", github);
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /Artifact redirect refused/);
  const mismatch = run("mismatch.tgz", withRedirect, image);
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /SHA-256 mismatch/);
  const large = run("large.tgz", withRedirect, artifact.sha256, 4);
  assert.notEqual(large.status, 0);
  assert.match(large.stderr, /Artifact too large/);
  const allowed = run("allowed.tgz", withRedirect);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.deepEqual(await readFile(join(root, "allowed.tgz")), artifactBytes);
});

const fakeMise = `#!/bin/sh
set -eu
test "$1 $2 $3" = "--no-config --no-env --no-hooks"
test "$#" = 5
test "$MISE_USE_VERSIONS_HOST" = false
case "$4" in
install)
  test "$MISE_ALWAYS_KEEP_DOWNLOAD" = 1
  download="$MISE_DATA_DIR/downloads/java/${java}"
  mkdir -p "$download"
  printf '%s' '${javaDownload}' > "$download/java.tar.gz"
  mkdir -p "$MISE_DATA_DIR/installs/java/${java}/bin"
  printf '%s\\n' '#!/bin/sh' 'echo fake java' > "$MISE_DATA_DIR/installs/java/${java}/bin/java"
  chmod +x "$MISE_DATA_DIR/installs/java/${java}/bin/java"
  ;;
where) printf '%s\\n' "$MISE_DATA_DIR/installs/java/${java}" ;;
*) exit 1 ;;
esac
test "$5" = "java@${java}"
`;

test("prepareSandboxLayers rejects colliding destinations and picks the Verification home", async (t) => {
  const root = await staging(t);
  const archive = prepareArtifactArchive(artifactBytes, artifact);
  const layer = { kind: "artifact", dest: artifact.dest, archive } as const;
  const environment = {
    archive: new Uint8Array(),
    outputs: [],
    pathEntries: [],
    linkTargets: [],
    layers: [layer],
  };
  for (const dest of [layer.dest, layer.dest + "/nested", "$HOME/.quint"]) {
    assert.throws(
      () =>
        prepareSandboxLayers(
          {
            ...environment,
            layers: [layer, { ...layer, dest }],
          },
          false,
        ),
      { code: "env-build-failed" },
    );
  }
  assert.throws(
    () => prepareSandboxLayers({ ...environment, artifactHome: "root" }, false),
    { code: "env-build-failed" },
  );
  const padded = new Uint8Array(64 * 1024 * 1024 + 512);
  padded.set(archive);
  const oversized = { ...layer, archive: padded };
  assert.throws(
    () =>
      prepareSandboxLayers(
        {
          ...environment,
          layers: Array.from({ length: 16 }, (_, i) => ({
            ...oversized,
            dest: `$HOME/fixture-${i}`,
          })),
        },
        false,
      ),
    { code: "env-build-failed" },
  );

  const apply = async (
    name: string,
    verification: boolean,
    artifactHome?: "root",
    collision?: "symlink" | "directory",
  ) => {
    const fixture = join(root, name);
    const rootHome = join(fixture, "root");
    const verifyHome = join(fixture, "verify");
    const dest = artifactDestination(layer.dest);
    await mkdir(rootHome, { recursive: true });
    await mkdir(verifyHome);
    if (collision === "symlink")
      await symlink(verifyHome, join(rootHome, ".quint"));
    if (collision === "directory") {
      await mkdir(join(rootHome, dest), { recursive: true });
      await writeFile(join(rootHome, dest, "sentinel"), "existing");
    }
    const [staged] = prepareSandboxLayers(
      {
        ...environment,
        ...(artifactHome && { artifactHome }),
      },
      verification,
    ).staged;
    const tar = join(fixture, "input.tar");
    await writeFile(tar, staged!.bytes);
    const script = staged!.install
      .replaceAll(staged!.guest, tar)
      .replace("/root", rootHome)
      .replace("/home/verify", verifyHome)
      .replace("/tmp/agent-bootstrap-artifact.", fixture + "/stage.");
    const output = spawnSync(
      "/bin/sh",
      ["-ec", 'id() { test "$*" = "-u verify"; }\n' + script],
      {
        encoding: "utf8",
        env: { ...process.env, COPYFILE_DISABLE: "1" },
      },
    );
    if (collision) {
      assert.notEqual(output.status, 0);
      assert.deepEqual(await readFile(tar), Buffer.from(archive));
      await assert.rejects(readFile(join(verifyHome, dest, jar.path)), {
        code: "ENOENT",
      });
      if (collision === "directory")
        assert.equal(
          await readFile(join(rootHome, dest, "sentinel"), "utf8"),
          "existing",
        );
    } else {
      assert.equal(output.status, 0, output.stderr);
      const [home, other] =
        artifactHome === "root"
          ? [rootHome, verifyHome]
          : [verifyHome, rootHome];
      assert.deepEqual(await readFile(join(home, dest, jar.path)), jar.data);
      await assert.rejects(readFile(join(other, dest, jar.path)), {
        code: "ENOENT",
      });
    }
  };
  await apply("symlink", false, undefined, "symlink");
  await apply("existing", false, undefined, "directory");
  await apply("non-root", true);
  await apply("root", true, "root");
});

test("the pinned release checks, Java archive lock and artifact reach Task delivery and doctor", async (t) => {
  const root = await staging(t);
  const release = gzipSync(
    writeWorkspaceTar([
      entry("mise", "directory"),
      entry("mise/bin", "directory"),
      entry("mise/bin/mise", "file", fakeMise),
    ]),
  );
  const releasePath = join(root, MISE_STAGE_PATH);
  const artifactPath = join(root, "local-apalache.tgz");
  await mkdir(dirname(releasePath), { recursive: true });
  await writeFile(releasePath, release);
  await writeFile(artifactPath, artifactBytes);

  const lock = { version: 1 as const, profiles: { "bun-glibc": profile } };
  const config = {
    mise: tools,
    artifacts: [artifact],
  };
  const env = {
    HOME: root,
    XDG_STATE_HOME: join(root, "state"),
    XDG_CONFIG_HOME: join(root, "config"),
  };
  const store = new EnvironmentStore(targetId, env);
  const repository = join(root, "target");
  await mkdir(repository);
  const git = (...args: string[]) => {
    const result = spawnSync("/usr/bin/git", args, {
      cwd: repository,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  await writeFile(join(repository, "mise.toml"), declarations);
  await writeFile(join(repository, "mise.lock"), committedLock);
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "commit",
    "-m",
    "Tools",
  );
  const commit = git("rev-parse", "HEAD");
  const target = {
    project: {
      version: 1 as const,
      id: targetId,
      name: "fixture",
      identity: join(repository, ".git"),
    },
    env,
    configDirectory: projectConfigDirectory("fixture", env),
  };
  await mkdir(target.configDirectory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(target.configDirectory, "local.json"),
    JSON.stringify({
      version: 1,
      verification: { profile: "bun-glibc", argv: ["bun", "verify"] },
      environment: { ...config, enabled: true },
    }),
    { mode: 0o600 },
  );

  await inspectEnvironment(target, profile, store);
  const missing = await environmentDoctor(target, lock);
  assert.equal(missing.status, "missing");
  assert.match(
    missing.detail,
    /mise\s+missing[\s\S]*artifact-apalache\s+missing/,
  );
  assert.match(missing.detail, /Skipped mise tools: microsandbox/);

  const sourceTree = {
    ...tree({ "mise.toml": declarations, "mise.lock": committedLock }),
    async pack() {
      assert.fail("tool VMs get neither the repository nor its config");
    },
  };
  let calls = 0;
  const host = {
    env,
    msbHome: root,
    store,
    bootstrapRoot: root,
    async openGateway({
      policy,
    }: {
      policy: ReturnType<typeof provisionerPolicy>;
    }) {
      assert.deepEqual(
        policy.allow.map(({ hostname, port }) => [hostname, port]),
        [["github.com", 443]],
      );
      return {
        socksPort: 4567,
        dnsPort: 4568,
        username: "fake",
        password: "fake",
        quarantined: false,
        async close() {},
      };
    },
    async run(args: readonly string[]) {
      if (args[0] === "list") return { code: 0, stdout: "[]" };
      calls++;
      if (args[0] === "create") {
        assert.equal(args.at(-1), profile.image);
        const [input] = args[args.indexOf("--copy-dir") + 1]!.split(":");
        assert.deepEqual(
          await readFile(join(input!, "mise.tar.gz")).catch(() => undefined),
          undefined,
        );
      } else if (args[0] === "copy") {
        await copyFile(artifactPath, args[2]!);
      }
      return { code: 0, stdout: "" };
    },
  };
  const plan = await planEnvironment(sourceTree, image, config, "bun-glibc");
  const input = { tree: sourceTree, profile, allow: [] };
  const { layer, identity } = plan.layers[0]!;
  assert.equal(layer.kind, "mise");
  const options = {
    host,
    profiles: lock.profiles,
    layers: config,
    allow: [],
    requireAudit() {},
  };
  await assert.rejects(
    hostCheckArchiveDigest(
      options,
      target.project.identity,
      commit,
      "bun-glibc",
    ),
    { code: "env-missing" },
  );
  await assert.rejects(buildEnvironmentPlan(plan, input, host), {
    code: "env-build-failed",
  });
  assert.equal(calls, 0);

  const runJavaGuest = async (
    name: string,
    releasePin: string,
    candidate: typeof layer,
  ) => {
    const fixtureRoot = join(root, name);
    await mkdir(join(fixtureRoot, "environment-input"), { recursive: true });
    await writeFile(
      join(fixtureRoot, "environment-input", "mise.tar.gz"),
      release,
    );
    return runLayerGuest(
      name,
      candidate,
      candidate.adapter.command("build", true)!,
      fixtureRoot,
      () => {},
      async (args) => {
        if (args[0] === "copy") {
          await copyFile(
            join(fixtureRoot, "environment-result", "layer-output"),
            args[2]!,
          );
          return "";
        }
        const script = args.at(-1)!;
        if (script.includes("mise.tar.gz"))
          assert.ok(script.includes(MISE_RELEASE_SHA256));
        // Substitute only the guest release pin when running the fixture,
        // after exercising the production pin with the same fixture bytes.
        const local = script
          .replaceAll("/tmp/environment-", fixtureRoot + "/environment-")
          .replace(MISE_RELEASE_SHA256, releasePin)
          .split("\n")
          .filter((line) => !line.startsWith("chown "))
          .join("\n")
          .replace("exec su -s /bin/sh -c ", "/bin/sh -ec ")
          .replace(/ -- nobody$/, "");
        const result = spawnSync("/bin/sh", ["-ec", local], {
          encoding: "utf8",
          env: { ...process.env, COPYFILE_DISABLE: "1" },
        });
        if (result.status !== 0) throw Error(result.stderr + result.stdout);
        return result.stdout;
      },
      () => {},
    );
  };
  await assert.rejects(
    runJavaGuest("release-mismatch", MISE_RELEASE_SHA256, layer),
    /checksum|FAILED/i,
  );
  const wrongDigest = committedLock.replace(sha256(javaDownload), image);
  const wrongLayer = (
    await miseLayer(
      tree({ "mise.toml": declarations, "mise.lock": wrongDigest }),
      tools,
    )
  ).layer!;
  await assert.rejects(
    runJavaGuest("download-mismatch", sha256(release), wrongLayer),
    /Java archive checksum mismatch/,
  );
  const table = committedLock.replace("[[tools.java]]", "[tools.java]");
  const tableLayer = (
    await miseLayer(
      tree({ "mise.toml": declarations, "mise.lock": table }),
      tools,
    )
  ).layer!;
  const builtJava = await runJavaGuest("java", sha256(release), tableLayer);
  assert.deepEqual(builtJava.tools, { java });
  const javaManifest = {
    key: identity.key,
    adapter: "mise",
    profileDigest: image,
    profile: "bun-glibc" as const,
    createdAt: new Date().toISOString(),
    size: builtJava.archive.byteLength,
    packages: [],
    hasLock: true,
    archiveSha256: sha256(builtJava.archive),
  };
  await store.publish({ ...javaManifest, tools: { java } }, builtJava.archive);
  // Simulate a stale cache entry with an archive but no tool metadata.
  const get = store.get.bind(store);
  store.get = (key) => (key === identity.key ? javaManifest : get(key));
  try {
    await assert.rejects(
      hostCheckArchiveDigest(
        options,
        target.project.identity,
        commit,
        "bun-glibc",
      ),
      { code: "env-missing" },
    );
  } finally {
    store.get = get;
  }
  const layerRecords: Parameters<
    NonNullable<Parameters<typeof buildEnvironmentPlan>[3]>
  >[0][] = [];
  const result = await buildEnvironmentPlan(plan, input, host, (event) =>
    layerRecords.push(event),
  );
  const starts = layerRecords.filter(
    ({ kind }) => kind === "environment.started",
  );
  assert.deepEqual(
    starts.map(({ key }) => key),
    plan.layers.map(({ identity }) => identity.key),
  );
  assert.equal(new Set(starts.map(({ invocationId }) => invocationId)).size, 2);
  assert.deepEqual(
    starts.map(({ cacheHit }) => cacheHit),
    [true, false],
  );
  const audit = new SqliteAudit(join(store.directory, "audit.sqlite"));
  try {
    for (const { invocationId, cacheHit } of starts)
      assert.equal(
        audit.readExecution(invocationId).sandboxBindings.length,
        cacheHit ? 0 : 1,
      );
  } finally {
    audit.close();
  }
  assert.equal(result.cacheHit, false);
  assert.equal(calls, 6);
  const [mise, apalache] = plan.layers.map(({ identity }) =>
    store.get(identity.key)!,
  );
  assert.deepEqual(mise!.tools, { java });
  assert.equal(mise!.archiveSha256, store.archiveDigest(mise!.key));
  assert.equal(apalache!.archiveSha256, store.archiveDigest(apalache!.key));

  const doctor = await environmentDoctor(target, lock);
  assert.equal(doctor.status, "ok");
  assert.match(doctor.detail, /java@temurin-27.0.1.1\+4/);
  assert.match(doctor.detail, new RegExp(apalache!.archiveSha256!));
  const deliver = taskEnvironment(
    options,
    { recordTaskEnvironment() {} },
    target.project.identity,
  );
  const archiveInputs = [
    options,
    target.project.identity,
    commit,
    "bun-glibc",
  ] as const;
  const cachedArchive = await readHostCheckArchive(...archiveInputs);
  assert.ok(cachedArchive);
  const approvedArchiveDigest = await hostCheckArchiveDigest(...archiveInputs);
  assert.match(approvedArchiveDigest ?? "", /^[a-f0-9]{64}$/);
  assert.equal(
    deliveredEnvironmentDigest(cachedArchive),
    approvedArchiveDigest,
  );
  for (const role of ["Executor", "Verification"] as const) {
    const delivered = await deliver({
      commit,
      role,
      profile: "bun-glibc",
      executionId: "fixture",
    });
    try {
      assert.equal(
        deliveredEnvironmentDigest(delivered.environment),
        approvedArchiveDigest,
      );
      const { staged, pathEntries } = prepareSandboxLayers(
        delivered.environment,
        role === "Verification",
      );
      if (role === "Executor") {
        const claude = prepareSandboxLayers(
          delivered.environment,
          false,
          "claude",
        );
        const secret = prepareSandboxLayers(
          delivered.environment,
          false,
          "claude-secret",
        );
        assert.equal(secret.claudeSetup, undefined);
        assert.ok(
          secret.staged[1]!.install.includes(
            `home=${secretExecutorArtifactHome}`,
          ),
        );
        const deferred = claude.staged[1]!;
        assert.match(deferred.install, /^chmod 0600 /);
        const home = join(root, "claude-home");
        const tar = join(root, "claude-artifact.tar");
        await mkdir(home);
        await writeFile(tar, deferred.bytes);
        const script = claude
          .claudeSetup!.replaceAll(deferred.guest, tar)
          .replace("/tmp/agent-bootstrap-artifact.", root + "/claude-stage.");
        const applied = spawnSync("/bin/sh", ["-ec", script, "fixture", home], {
          encoding: "utf8",
          env: { ...process.env, COPYFILE_DISABLE: "1" },
        });
        assert.equal(applied.status, 0, applied.stderr);
        assert.deepEqual(
          await readFile(
            join(home, artifactDestination(artifact.dest), jar.path),
          ),
          jar.data,
        );
      }
      assert.deepEqual(pathEntries, [
        `/opt/agent-bootstrap-tools/tools/java/${java}/bin`,
      ]);
      assert.match(staged[1]!.install, /home=\/root/);
      assert.equal(
        staged[1]!.install.includes("home=/home/verify"),
        role === "Verification",
      );
      for (const { install } of staged)
        assert.equal(spawnSync("/bin/sh", ["-n", "-c", install]).status, 0);
      const taskRoot = join(root, role);
      const guestHome = join(taskRoot, "guest-home");
      const guestTools = join(taskRoot, "guest-tools");
      await mkdir(guestHome, { recursive: true });
      for (const { guest, install, bytes } of staged) {
        const tar = join(taskRoot, "input.tar");
        await writeFile(tar, bytes);
        const script = install
          .replaceAll(guest, tar)
          .replaceAll(toolsGuestDirectory, guestTools)
          .replaceAll("/root", guestHome)
          .replaceAll("/home/verify", guestHome)
          .replace("/tmp/agent-bootstrap-artifact.", taskRoot + "/artifact.");
        const output = spawnSync("/bin/sh", ["-ec", script], {
          encoding: "utf8",
          env: { ...process.env, COPYFILE_DISABLE: "1" },
        });
        assert.equal(output.status, 0, output.stderr);
      }
      const launched = spawnSync("/bin/sh", ["-ec", "java"], {
        encoding: "utf8",
        env: {
          PATH:
            pathEntries[0]!.replace(toolsGuestDirectory, guestTools) +
            ":/usr/bin:/bin",
        },
      });
      assert.equal(launched.status, 0, launched.stderr);
      assert.equal(launched.stdout.trim(), "fake java");
      assert.deepEqual(
        await readFile(
          join(guestHome, artifactDestination(artifact.dest), jar.path),
        ),
        jar.data,
      );

      assert.equal(
        prepareSandboxLayers(
          { ...delivered.environment, artifactHome: "root" },
          true,
        ).staged[1]!.install.includes("home=/home/verify"),
        false,
      );
    } finally {
      delivered.release();
    }
  }
  for (const dest of [
    "$HOME",
    "$HOME/../other",
    "$HOME//root",
    "$HOME/.quint/$HOME",
    "/root/test",
    "${HOME}/.quint",
  ])
    assert.throws(() => artifactDestination(dest));
  assert.equal(calls, 6);
  const archivePath = join(
    store.directory,
    "entries",
    apalache!.key,
    `sha256-${apalache!.archiveSha256}.tar`,
  );
  await writeFile(archivePath, Buffer.alloc(apalache!.size));
  assert.throws(() => store.readArchive(apalache!.key), {
    code: "env-build-failed",
  });
});
