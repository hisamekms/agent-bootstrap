import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  chmodSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import {
  configRoot,
  loadConfig,
  parseConfig,
  projectConfigDirectory,
  userConfigPath,
  userStateDirectory,
  writePrivateConfig,
} from "../src/config/layers.ts";
import { ConfigError } from "../src/config/messages.ts";
import { migrate } from "../src/config/migrate.ts";
import { addProject, removeProject } from "../src/config/projects.ts";
import { loadClaudeConfig } from "../src/local-orchestrator/claude-config.ts";
import { createCredentialScanner } from "../src/local-orchestrator/credential-scan.ts";
import {
  createClaudePolicy,
  managedClaudeSettings,
} from "../src/local-orchestrator/claude-policy.ts";
import { runBootstrap, type BootstrapIo } from "../src/onboarding/cli.ts";
import { localActorHarnesses } from "../src/actors.ts";
import { doctor, systemHost } from "../src/onboarding/prerequisites.ts";
import { OUTBOUND_SCREEN_MAX_INPUT_BYTES } from "../src/outbound-screen.ts";
import {
  leaseConciergeVolume,
  osOwnedVolumeMetadata,
  seedConciergeOnboarding,
} from "../src/volumes/concierge.ts";
import {
  MountBusy,
  Volume,
  type VolumeCommand,
} from "../src/volumes/volume.ts";
import { configEnv, initConfigRepo } from "./config-fixture.ts";

const { Database } = createRequire(import.meta.url)("bun:sqlite") as {
  Database: new (
    path: string,
    options?: { readonly?: boolean },
  ) => {
    query(sql: string): { all(): unknown[] };
    run(sql: string): void;
    [Symbol.dispose](): void;
  };
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "declared-volumes-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = configEnv(root);
  const definition = {
    image: join(root, "volume.sparseimage"),
    keychainService: "volume-service",
    attach: "while-running",
  } as const;
  let attachment = "";
  let detachFailure = false;
  let attachedDevice: number | undefined;
  let attachFault: "symlink" | "owner" | "device" | undefined;
  const symlinkTarget = join(root, "symlink-target");
  const events: { command: string; args: string[]; input?: Buffer }[] = [];
  const command: VolumeCommand = (file, args, input) => {
    const [command] = args as [string];
    events.push({
      command,
      args,
      ...(input ? { input: Buffer.from(input) } : {}),
    });
    if (file.endsWith("/plutil"))
      return {
        status: 0,
        stdout: Buffer.from(
          JSON.stringify({
            images: attachment
              ? [
                  {
                    "image-path": definition.image,
                    "system-entities": [
                      {
                        "mount-point": attachment,
                        "dev-entry": "/dev/disk99s1",
                      },
                    ],
                  },
                ]
              : [],
          }),
        ),
      };
    if (command === "create")
      writeFileSync(definition.image, "", { mode: 0o600 });
    if (command === "isencrypted")
      return { status: 0, stdout: Buffer.from("encrypted: YES\n") };
    if (command === "attach") {
      attachment = args[args.indexOf("-mountpoint") + 1]!;
      chmodSync(attachment, 0o755);
      attachedDevice = lstatSync(attachment).dev;
      if (attachFault === "symlink") {
        rmSync(attachment, { recursive: true });
        mkdirSync(symlinkTarget, { mode: 0o755 });
        symlinkSync(symlinkTarget, attachment);
      }
    }
    if (command === "detach") {
      if (detachFailure) return { status: 1, stdout: Buffer.alloc(0) };
      attachment = "";
    }
    if (command === "find-generic-password")
      return args.includes("-w")
        ? { status: 0, stdout: Buffer.from("volume-fixture-passphrase\n") }
        : { status: 44, stdout: Buffer.alloc(0) };
    return { status: 0, stdout: Buffer.alloc(0) };
  };
  return {
    root,
    env,
    definition,
    volume: () =>
      new Volume(definition, userStateDirectory(env), command, {
        volume: "private",
        mount: "example",
        mountIo: {
          deviceNumber(path) {
            assert.equal(path, "/dev/disk99s1");
            return attachedDevice;
          },
          rootStat(fd) {
            const info = fstatSync(fd);
            return {
              dev: info.dev + Number(attachFault === "device"),
              uid: info.uid + Number(attachFault === "owner"),
              isDirectory: () => info.isDirectory(),
            };
          },
        },
      }),
    setAttachFault: (fault: typeof attachFault) => {
      attachFault = fault;
    },
    symlinkTarget,
    events,
    loseAttachment: () => {
      attachment = "";
    },
    failDetach: () => {
      detachFailure = true;
    },
  };
}

const mount = {
  volume: "private",
  dir: "parent",
  path: "/mnt/example",
  actors: ["Executor"],
  env: "CLAUDE_CONFIG_DIR",
} as const;
const audit = () => {};

const conciergeMount = {
  volume: "private",
  dir: "history",
  path: "/mnt/history",
  actors: ["Concierge"],
  mode: "rw",
} as const;
const conciergeGrant = {
  FIXTURE_TOKEN: { secret: "fixture", actors: ["Concierge"] },
};

test("Concierge secret grants require one private writable mount without env", (t) => {
  const { root, env, definition } = fixture(t);
  const repo = initConfigRepo(join(root, "project"));
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  const user = {
    version: 1,
    volumes: { private: definition },
    secrets: { fixture: { keychainService: "credential-fixture" } },
    claude: { auth: "external" },
  };
  const writeUser = (grant?: typeof conciergeGrant) =>
    writePrivateConfig(userConfigPath(env), configRoot(env), {
      ...user,
      ...(grant && { secretEnv: grant }),
    });
  const writeLocal = (
    mounts: Record<string, unknown>,
    grant?: typeof conciergeGrant,
  ) =>
    writePrivateConfig(join(directory, "local.json"), configRoot(env), {
      version: 1,
      mounts,
      profiles: { Concierge: "concierge" },
      ...(grant && { secretEnv: grant }),
    });
  writeUser();
  assert.throws(
    () => parseConfig({ version: 1, secretEnv: conciergeGrant }, "approved"),
    /secretEnv.*disallowed/,
  );
  const legacy = { ...conciergeMount, env: "CLAUDE_CONFIG_DIR" };
  writeLocal({ history: legacy, extra: mount });
  assert.equal(
    loadConfig(env, directory).config.mounts?.history?.env,
    legacy.env,
  );
  for (const [mounts, reason, next] of [
    [{}, /exactly one declared mount/, /setup --target/],
    [{ history: { ...conciergeMount, mode: "ro" } }, /writable/, /read-write/],
    [
      { history: { ...conciergeMount, actors: ["Executor"] } },
      /dedicated to Concierge/,
      /read-write/,
    ],
    [{ history: legacy }, /assigns the Concierge history/, /Remove env/],
    [
      { history: conciergeMount, extra: mount },
      /exactly one declared mount/,
      /Remove other mount/,
    ],
  ] as const) {
    writeLocal(mounts, conciergeGrant);
    assert.throws(
      () => loadConfig(env, directory),
      (error: ConfigError) =>
        reason.test(error.message) && next.test(error.next),
    );
  }
  writeLocal({ history: conciergeMount }, conciergeGrant);
  assert.deepEqual(loadConfig(env, directory).config.secretEnv, conciergeGrant);
  writeLocal({ history: conciergeMount });
  writeUser(conciergeGrant);
  assert.deepEqual(loadConfig(env).config.volumes, user.volumes);
  assert.deepEqual(loadConfig(env, directory).config.secretEnv, conciergeGrant);

  const otherRepo = initConfigRepo(join(root, "other-project"));
  const other = addProject(otherRepo, undefined, env);
  const otherDirectory = projectConfigDirectory(other.name, env);
  writePrivateConfig(join(otherDirectory, "local.json"), configRoot(env), {
    version: 1,
    mounts: { other: { ...mount, dir: "other", path: "/mnt/other" } },
  });
  assert.throws(
    () => loadConfig(env, directory),
    /must be dedicated to this target/,
  );
  writeUser();
  writeLocal({ history: conciergeMount }, conciergeGrant);
  assert.throws(
    () => loadConfig(env, otherDirectory),
    /must be dedicated to this target/,
  );

  const alias = {
    ...definition,
    image: join(root, "alias.sparseimage"),
    keychainService: "alias-service",
  };
  writeFileSync(definition.image, "fixture", { mode: 0o600 });
  linkSync(definition.image, alias.image);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    ...user,
    volumes: { private: definition, alias },
  });
  writePrivateConfig(join(otherDirectory, "local.json"), configRoot(env), {
    version: 1,
    mounts: {
      other: {
        ...mount,
        volume: "alias",
        dir: "other",
        path: "/mnt/other",
        mode: "rw",
      },
    },
  });
  assert.throws(() => loadConfig(env, directory), /distinct images/);
  assert.throws(() => loadConfig(env, otherDirectory), /distinct images/);
  rmSync(alias.image);
  symlinkSync(definition.image, alias.image);
  assert.throws(() => loadConfig(env, directory), /distinct images/);
  rmSync(alias.image);
  symlinkSync(alias.image, alias.image);
  assert.throws(
    () => loadConfig(env, directory),
    (error) =>
      error instanceof ConfigError &&
      error.message.includes("volumes.alias.image") &&
      error.next.includes("restore access"),
  );
});

test("doctor reports a missing Concierge self-test from private config", async (t) => {
  const { root, env, definition } = fixture(t);
  const repo = initConfigRepo(join(root, "project"));
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    volumes: { private: definition },
    secrets: { fixture: { keychainService: "credential-fixture" } },
    claude: { auth: "external" },
  });
  writePrivateConfig(join(directory, "local.json"), configRoot(env), {
    version: 1,
    mounts: { history: conciergeMount },
    secretEnv: conciergeGrant,
  });
  const report = await doctor(
    fileURLToPath(new URL("..", import.meta.url)),
    {
      ...systemHost,
      platform: "linux",
      env,
      async command() {
        return { code: 1, stdout: "" };
      },
    },
    repo,
  );
  const check = report.checks.find(
    ({ id }) => id === "secretEnv.FIXTURE_TOKEN",
  );
  assert.equal(check?.status, "missing");
  assert.match(
    check?.detail ?? "",
    /Concierge secret-file grant has no current self-test pass/,
  );
});

const volumeEvents = (volume: Volume) =>
  new Database(join(volume.mount, "..", "lock.sqlite"), { readonly: true });

for (const [label, makeEntry, reason] of [
  [
    "known filename",
    (path: string) => writeFileSync(join(path, ".credentials.json"), "{}"),
    "login-state",
  ],
  [
    "renamed login state",
    (path: string) =>
      writeFileSync(
        join(path, "renamed"),
        JSON.stringify({
          accessToken: "fixture",
          refreshToken: "fixture",
          expiresAt: 1,
        }),
      ),
    "credential-pattern",
  ],
  [
    "credential-shaped content",
    (path: string) =>
      writeFileSync(join(path, "notes.txt"), `ghp_${"a".repeat(36)}`),
    "credential-pattern",
  ],
  [
    "absolute symlink",
    (path: string) => symlinkSync("/nonexistent", join(path, "symlink")),
    "unsafe-entry",
  ],
  [
    "escaping symlink",
    (path: string) => symlinkSync("../outside", join(path, "symlink")),
    "unsafe-entry",
  ],
  [
    "symlink escaping the mounted directory",
    (path: string) => {
      mkdirSync(join(path, "history"), { mode: 0o700 });
      writeFileSync(join(path, "foo"), "fixture");
      symlinkSync("../foo", join(path, "history", "x"));
    },
    "unsafe-entry",
  ],
  [
    "parent traversal through another symlink",
    (path: string) => {
      const dir = join(path, "debug");
      mkdirSync(dir);
      symlinkSync("..", join(dir, "up"));
      symlinkSync("up/../outside", join(dir, "latest"));
    },
    "unsafe-entry",
  ],
  [
    "a credential pattern in symlink text",
    (path: string) =>
      symlinkSync(`ghp_${"b".repeat(36)}`, join(path, "symlink")),
    "credential-pattern",
  ],
  [
    "unreadable file",
    (path: string) =>
      writeFileSync(join(path, "unreadable"), "unreadable", { mode: 0 }),
    "unreadable-entry",
  ],
] as const) {
  test(`Concierge pre-scan refuses ${label} and releases its lease`, async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    makeEntry(volume.mount);
    await assert.rejects(
      leaseConciergeVolume(volume, "history", { ensureAudit: audit }),
      {
        code: "config-invalid",
        message: new RegExp(reason),
      },
    );
    assert.deepEqual(volume.status(), {
      mounted: false,
      active: 0,
      stale: false,
    });
    using db = volumeEvents(volume);
    assert.deepEqual(
      db
        .query(
          "SELECT destination, phase, event, reason FROM concierge_scan_audit ORDER BY sequence",
        )
        .all(),
      [
        { destination: "private", phase: "pre", event: "start", reason: null },
        { destination: "private", phase: "pre", event: "result", reason },
      ],
    );
  });
}

const fixtureSecret = Buffer.from("th1s/is+a-fixture-for-persistent-scan");
const splitSecret = fixtureSecret.subarray(0, 16);
const shortSecret = Buffer.from("z&7");
const boundarySecret = Buffer.concat([
  Buffer.from([0xfb, 0xff]),
  fixtureSecret.subarray(0, 23),
]);
const allPercent = (bytes: Buffer) =>
  bytes.toString("hex").replace(/../g, "%$&");
const chunkSize = OUTBOUND_SCREEN_MAX_INPUT_BYTES;
const acrossChunkBoundary = (text: string | Buffer) => {
  const bytes = Buffer.from(text);
  return Buffer.concat([Buffer.alloc(chunkSize - (bytes.length >> 1)), bytes]);
};

test("Concierge accepts internal Claude debug links and screens dangling link text", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const debug = join(volume.mount, "debug");
  const historyDebug = join(volume.mount, "history", "debug");
  mkdirSync(historyDebug, { recursive: true, mode: 0o700 });
  mkdirSync(debug);
  writeFileSync(join(debug, "session.txt"), "Claude debug log\n");
  const latest = join(debug, "latest");
  symlinkSync("session.txt", latest);
  symlinkSync("../debug/session.txt", join(debug, "previous"));
  symlinkSync("../debug/session.txt", join(historyDebug, "previous"));
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  await lease.finish([fixtureSecret]);
  const nextLease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  rmSync(latest);
  symlinkSync(fixtureSecret.toString("base64"), latest);
  await assert.rejects(nextLease.finish([fixtureSecret]), /delivered-secret/);
});

function pastedImage(seed: number, size: number): Buffer {
  const key = createHash("sha256").update(String(seed)).digest();
  const cipher = createCipheriv("aes-256-ctr", key, Buffer.alloc(16));
  return cipher.update(Buffer.alloc(size));
}

test(
  "Concierge scans seeded pasted images and JSON-escaped repository source",
  { timeout: 30_000 },
  async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    const transcript = (file: string, content: string) =>
      writeFileSync(join(volume.mount, file), JSON.stringify({ content }));
    for (let seed = 0; seed < 32; seed++)
      transcript(
        `paste-${seed}.json`,
        pastedImage(seed, 48 * 1024).toString("base64"),
      );
    const long = pastedImage(32, 768 * 1024);
    const encoded = long.toString("base64");
    assert.equal(encoded.length, 1024 ** 2);
    transcript("long-paste.json", encoded);
    for (const file of [
      "trusted-host.ts",
      "volumes/volume.ts",
      "config/layers.ts",
    ])
      transcript(
        file.replaceAll("/", "-") + ".json",
        readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"),
      );

    const lease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
    });
    await lease.finish([fixtureSecret]);
    assert.equal(volume.status().quarantine, undefined);
  },
);

for (const [label, content] of [
  [
    "inside",
    () => {
      const image = pastedImage(32, 768 * 1024);
      fixtureSecret.copy(image, image.length / 2 + 1);
      return image.toString("base64");
    },
  ],
  [
    "after",
    () =>
      pastedImage(32, 768 * 1024).toString("base64") +
      " " +
      fixtureSecret.toString(),
  ],
] as const) {
  test(
    `Concierge finds a delivered value ${label} a MiB base64 run`,
    { timeout: 30_000 },
    async (t) => {
      const { volume: makeVolume } = fixture(t);
      const volume = makeVolume();
      volume.init();
      const lease = await leaseConciergeVolume(volume, "history", {
        ensureAudit: audit,
      });
      writeFileSync(
        join(lease.directory, "paste.json"),
        JSON.stringify({ content: content() }),
      );
      await assert.rejects(lease.finish([fixtureSecret]), /delivered-secret/);
    },
  );
}

test("Concierge catches a JWT straddling a chunk boundary beyond the old overlap", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  const jwt =
    "eyJhbGciOiJIUzI1NiJ9.eyJ" + "a".repeat(1024) + ".QWxhZGRpbjpvcGVu";
  writeFileSync(join(lease.directory, "jwt.txt"), acrossChunkBoundary(jwt));
  await assert.rejects(lease.finish("unarmed"), /credential-pattern/);
});

for (const [label, name, contents, reason] of [
  [
    "exact bytes",
    "transcript",
    Buffer.concat([Buffer.from([255]), fixtureSecret]),
    "delivered-secret",
  ],
  [
    "16-byte window",
    fixtureSecret.subarray(8, 24).toString(),
    "",
    "delivered-secret",
  ],
  [
    "base64",
    "shell-snapshot",
    fixtureSecret.toString("base64"),
    "delivered-secret",
  ],
  [
    "base64url",
    "todo",
    fixtureSecret.toString("base64url"),
    "delivered-secret",
  ],
  ["percent encoding", "cache", allPercent(fixtureSecret), "delivered-secret"],
  [
    "short value in base64",
    "cache",
    shortSecret.toString("base64"),
    "delivered-secret",
  ],
  [
    "short value in percent encoding",
    "cache",
    allPercent(shortSecret),
    "delivered-secret",
  ],
  [
    "short value in hex",
    "cache",
    shortSecret.toString("hex").toUpperCase(),
    "delivered-secret",
  ],
  [
    "token pattern",
    "transcript",
    `ghp_${"b".repeat(36)}`,
    "credential-pattern",
  ],
  [
    "exact bytes across a chunk boundary",
    "transcript",
    acrossChunkBoundary(shortSecret),
    "delivered-secret",
  ],
  [
    "16-byte window across a chunk boundary",
    "transcript",
    acrossChunkBoundary(fixtureSecret.subarray(8, 24)),
    "delivered-secret",
  ],
  ...(["base64", "base64url"] as const).map(
    (encoding) =>
      [
        `${encoding} across a chunk boundary`,
        "transcript",
        acrossChunkBoundary(boundarySecret.toString(encoding)),
        "delivered-secret",
      ] as const,
  ),
  [
    "percent encoding across a chunk boundary",
    "transcript",
    acrossChunkBoundary(allPercent(boundarySecret)),
    "delivered-secret",
  ],
  [
    "token pattern across a chunk boundary",
    "transcript",
    acrossChunkBoundary(`ghp_${"b".repeat(36)}`),
    "credential-pattern",
  ],
  [
    "normalized token across a UTF-8 chunk boundary",
    "transcript",
    acrossChunkBoundary(`ｇｈｐ＿${"ｂ".repeat(35)}`),
    "credential-pattern",
  ],
  [
    "structured login state spread across chunks",
    "transcript",
    '{"accessToken":"fixture",' +
      " ".repeat(chunkSize) +
      '"refreshToken":"fixture","expiresAt":1}',
    "credential-pattern",
  ],
  [
    "login-state value longer than a chunk",
    "transcript",
    '{"accessToken":"' +
      ".".repeat(chunkSize) +
      '","refreshToken":"fixture","expiresAt":1}',
    "screen-incomplete",
  ],
] as const) {
  test(`Concierge post-scan quarantines on ${label}`, async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    const lease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
    });
    const cache = join(volume.mount, "outside-history", "nested");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, name), contents);
    await assert.rejects(
      lease.finish([fixtureSecret, shortSecret, boundarySecret]),
      {
        code: "volume-quarantined",
        message: new RegExp(reason),
      },
    );
    assert.equal(makeVolume().status().quarantine, reason);
    volume.detach(true);
    await assert.rejects(
      leaseConciergeVolume(makeVolume(), "history", { ensureAudit: audit }),
      { code: "volume-quarantined" },
    );
    using db = volumeEvents(volume);
    const events = db
      .query(
        "SELECT destination, phase, event, reason FROM concierge_scan_audit ORDER BY sequence",
      )
      .all();
    assert.deepEqual(events.slice(-3), [
      { destination: "private", phase: "post", event: "start", reason: null },
      { destination: "private", phase: "post", event: "result", reason },
      { destination: "private", phase: "post", event: "quarantine", reason },
    ]);
    assert.ok(!JSON.stringify(events).includes(fixtureSecret.toString()));
    assert.ok(!JSON.stringify(events).includes(shortSecret.toString()));
  });
}

test(
  "Concierge scans a multi-MiB transcript and records usage in the existing audit database",
  { timeout: 60_000 },
  async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    using db = new Database(join(volume.mount, "..", "lock.sqlite"));
    db.run(
      "CREATE TABLE concierge_scan_audit (sequence INTEGER PRIMARY KEY, recorded_at TEXT NOT NULL, lease_id TEXT NOT NULL, destination TEXT NOT NULL, phase TEXT NOT NULL, event TEXT NOT NULL, reason TEXT)",
    );
    db.run(
      "INSERT INTO concierge_scan_audit (recorded_at, lease_id, destination, phase, event) VALUES ('earlier', 'previous', 'private', 'pre', 'start')",
    );
    const code = [
      "export function renderMessage(message: string) {",
      '  const escaped = message.replace(/\\s+/g, " ").replaceAll("<", "&lt;");',
      '  return JSON.stringify({ text: `${escaped}\\n`, locale: "日本語" });',
      "}",
    ].join("\n");
    const line =
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: code }] },
      }) + "\n";
    const transcript = Buffer.from(
      line.repeat(Math.ceil((3 * 1024 ** 2) / Buffer.byteLength(line)) + 1),
    );
    assert.ok(transcript.length > 3 * 1024 ** 2);
    const name = "transcript.jsonl";
    writeFileSync(join(volume.mount, name), transcript);
    const lease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
    });
    await lease.finish([fixtureSecret]);
    const rows = db
      .query(
        "SELECT phase, reason, entries_scanned, bytes_scanned, duration_ms, finish_mode FROM concierge_scan_audit WHERE event = 'result' ORDER BY sequence",
      )
      .all() as {
      phase: string;
      reason: string;
      entries_scanned: number;
      bytes_scanned: number;
      duration_ms: number;
      finish_mode: string | null;
    }[];
    assert.deepEqual(
      rows.map(({ duration_ms, ...row }) => {
        assert.ok(Number.isFinite(duration_ms) && duration_ms > 0);
        return row;
      }),
      [
        {
          phase: "pre",
          reason: "clean",
          entries_scanned: 1,
          bytes_scanned: transcript.length + name.length,
          finish_mode: null,
        },
        {
          phase: "post",
          reason: "clean",
          // The pre-start seed adds history/.claude.json.
          entries_scanned: 3,
          bytes_scanned:
            transcript.length +
            name.length +
            "history".length +
            "history/.claude.json".length +
            '{"hasCompletedOnboarding":true}'.length,
          finish_mode: "delivered",
        },
      ],
    );
    assert.deepEqual(
      db
        .query(
          "SELECT bytes_scanned FROM concierge_scan_audit WHERE lease_id = 'previous'",
        )
        .all(),
      [{ bytes_scanned: null }],
    );

    writeFileSync(join(volume.mount, name), "");
    const nextLease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
    });
    const prefix = '{"type":"assistant","text":"';
    const escapedSecret = Array.from(
      splitSecret,
      (byte) => `\\u00${byte.toString(16).padStart(2, "0")}`,
    ).join("");
    const lineWithSecret =
      prefix +
      ".".repeat(chunkSize - prefix.length - (escapedSecret.length >> 1)) +
      escapedSecret +
      '"}\n';
    writeFileSync(
      join(volume.mount, name),
      Buffer.concat([Buffer.from(lineWithSecret), transcript]),
    );
    await assert.rejects(nextLease.finish([splitSecret]), /delivered-secret/);
  },
);

test("Concierge scans a pasted base64 image and detects a value split across chunks", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const width = 128;
  const height = 192;
  const image = Buffer.alloc(54 + width * height * 3);
  image.write("BM");
  image.writeUInt32LE(image.length, 2);
  image.writeUInt32LE(54, 10);
  image.writeUInt32LE(40, 14);
  image.writeInt32LE(width, 18);
  image.writeInt32LE(height, 22);
  image.writeUInt16LE(1, 26);
  image.writeUInt16LE(24, 28);
  for (let offset = 54; offset < image.length; offset += 32)
    createHash("sha256").update(String(offset)).digest().copy(image, offset);
  const imageLine = (data: string) =>
    JSON.stringify({
      type: "user",
      message: {
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/bmp", data },
          },
        ],
      },
    }) + "\n";
  const name = join(volume.mount, "image.jsonl");
  const base64 = image.toString("base64");
  const line = imageLine(base64);
  assert.ok(base64.length > 64 * 1024);
  writeFileSync(name, line);
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  await lease.finish([Buffer.alloc(4096, 0xff)]);
  const nextLease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  const boundary = Math.floor(((chunkSize - line.indexOf(base64)) * 3) / 4);
  // Misalign the secret within the surrounding base64 groups so the screen
  // must decode the run, with the overlap covering the original cut.
  const offset = Math.floor((boundary - splitSecret.length / 2) / 3) * 3 + 1;
  splitSecret.copy(image, offset);
  writeFileSync(name, imageLine(image.toString("base64")));
  await assert.rejects(nextLease.finish([splitSecret]), /delivered-secret/);
});

for (const [label, limits] of [
  ["entry", { entries: 1, bytes: chunkSize * 2 }],
  ["total byte", { entries: 3, bytes: chunkSize }],
] as const) {
  test(`Concierge post-scan quarantines when the ${label} budget is exceeded`, async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    const lease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
      limits,
    });
    for (const name of ["first", "second"])
      writeFileSync(join(volume.mount, name), Buffer.alloc(chunkSize / 2));
    await assert.rejects(lease.finish([fixtureSecret]), {
      code: "volume-quarantined",
      message: /size-budget/,
    });
    assert.equal(volume.status().quarantine, "size-budget");
  });
}

test("Concierge leases exclude operator shells and unrelated directory mounts until post-scan", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const shell = await volume.acquire("other", "rw", "operator shell", audit);
  await assert.rejects(
    leaseConciergeVolume(makeVolume(), "history", {
      ensureAudit: audit,
      deadline: performance.now(),
    }),
    MountBusy,
  );
  shell.release();
  const scanning = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let post = false;
  const lease = await leaseConciergeVolume(makeVolume(), "history", {
    ensureAudit: audit,
    async scanner() {
      if (!post) return;
      scanning.resolve();
      await resume.promise;
    },
  });
  post = true;
  const postScan = lease.finish([fixtureSecret]);
  await scanning.promise;
  for (const [mode, holder] of [
    ["rw", "operator shell"],
    ["ro", "Reviewer"],
  ] as const)
    await assert.rejects(
      volume.acquire("other", mode, holder, audit, performance.now()),
      MountBusy,
    );
  resume.resolve();
  await postScan;
  const next = await volume.acquire("other", "rw", "operator shell", audit);
  next.release();
});

test("Concierge post-scan refuses a detached image even with a readable mountpoint", async (t) => {
  const { volume: makeVolume, loseAttachment } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  loseAttachment();
  await assert.rejects(lease.finish([fixtureSecret]), {
    code: "volume-quarantined",
    message: /attachment-unverified/,
  });
  assert.equal(volume.status().quarantine, "attachment-unverified");
  await assert.rejects(
    leaseConciergeVolume(makeVolume(), "history", { ensureAudit: audit }),
    { code: "volume-quarantined" },
  );
});

test("Concierge post-scan cannot clear quarantine without delivered values", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  await assert.rejects(
    lease.finish([]),
    /requires the delivered credential values/,
  );
  assert.equal(volume.status().quarantine, "post-scan-unconfirmed");
});

test("Concierge clears the pending quarantine after an unarmed start if the full pattern scan is clean", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const options = { ensureAudit: audit };
  const lease = await leaseConciergeVolume(volume, "history", options);
  writeFileSync(
    join(volume.mount, "startup.log"),
    "Startup failed before delivery",
  );
  await lease.finish("unarmed");
  assert.equal(volume.status().quarantine, undefined);
  using db = volumeEvents(volume);
  assert.deepEqual(
    db
      .query(
        "SELECT finish_mode FROM concierge_scan_audit WHERE phase = 'post' AND event = 'result'",
      )
      .all(),
    [{ finish_mode: "unarmed" }],
  );

  const retry = await leaseConciergeVolume(volume, "history", options);
  writeFileSync(join(volume.mount, "outside-history"), `ghp_${"b".repeat(36)}`);
  await assert.rejects(retry.finish("unarmed"), /credential-pattern/);
  assert.equal(volume.status().quarantine, "credential-pattern");
});

for (const [path, kind] of [
  ["CLAUDE.md", "file"],
  ["settings.json", "file"],
  ["commands/x.md", "file"],
  ["plugins/marketplaces/fixture", "directory"],
  ["plugins/installed_plugins.json", "file"],
  ["plugins/marketplaces", "file"],
  ["plugins", "link"],
  ["dev-mods/fixture", "directory"],
  ["dev-mods/mod.ts", "file"],
  ["dev-mods", "link"],
  ["cache/model-catalog/settings.json", "file"],
  ["sessions/hooks", "directory"],
  ["daemon/alias", "link"],
  ["seed-admin/deep/CLAUDE.md", "file"],
  ["hooks", "directory"],
  ["projects/-repo/CLAUDE.md", "file"],
  ["projects/-alias", "link"],
  ["projects/-repo/deep/SeTTingsFixture.JsOn~old", "file"],
  ["ClAuDe.Md.backup", "file"],
  ["unknown-file", "file"],
  ["settings.json", "link"],
  ["projects/-repo/hooks/x.md", "changed"],
  ["settings.json", "recreated"],
  ["settings.json", "removed"],
] as const) {
  test(`Concierge quarantines planted config at ${path} (${kind})`, async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    const root = join(volume.mount, "history");
    const entry = join(root, path);
    if (kind === "changed" || kind === "recreated" || kind === "removed") {
      mkdirSync(root, { mode: 0o700 });
      mkdirSync(dirname(entry), { recursive: true });
      writeFileSync(entry, "{}");
    }
    const lease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
    });
    mkdirSync(dirname(entry), { recursive: true });
    if (kind === "directory") mkdirSync(entry);
    else if (kind === "link") symlinkSync("history.jsonl", entry);
    else if (kind === "removed") rmSync(entry);
    else {
      if (kind === "recreated") {
        renameSync(entry, join(root, "settings.json.previous"));
        writeFileSync(entry, "{}");
        rmSync(join(root, "settings.json.previous"));
      } else writeFileSync(entry, "fixture");
    }
    await assert.rejects(lease.finish([fixtureSecret]), {
      code: "volume-quarantined",
      message: /planted-config/,
    });
    using db = volumeEvents(volume);
    assert.deepEqual(
      db
        .query(
          "SELECT reason FROM concierge_scan_audit WHERE event = 'quarantine'",
        )
        .all(),
      [{ reason: "planted-config" }],
    );
  });
}

test("Concierge permits unchanged operator configuration and ordinary CLI writes", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const root = join(volume.mount, "history");
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(root, "settings.json"), "{}");
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  mkdirSync(join(root, ".claude.json.lock"));
  // The guest launcher may correct the mode of an operator-kept entry.
  chmodSync(join(root, "settings.json"), 0o600);
  for (const path of [
    "projects/-repo/conversation-id.jsonl",
    "projects/-repo/memory/MEMORY.md",
    "todos/x.json",
    "cache/model-catalog/catalog.json",
    "sessions/session.json",
    "daemon/state.json",
    "seed-admin/state.json",
    ".cc-writes/write.tmp",
    "history.jsonl",
    ".claude.json",
    ".claude.json.backup.123",
    ".claude.json.42.abc123.tmp",
  ]) {
    const entry = join(root, path);
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, "{}");
  }
  // The pinned CLI creates these startup-loaded directories empty.
  mkdirSync(join(root, "dev-mods"));
  mkdirSync(join(root, "plugins/marketplaces"), { recursive: true });
  await lease.finish([fixtureSecret]);
  assert.equal(volume.status().quarantine, undefined);
});

// The pinned CLI keeps x5c-signed JWS attestations of its startup caches
// beside them. The fixture has the CLI's shape and no real signature.
const segment = (value: unknown) =>
  Buffer.from(JSON.stringify(value)).toString("base64url");
const signedCache = ({
  header = {},
  payload = {},
  extra = {},
}: {
  header?: Record<string, unknown>;
  payload?: Record<string, unknown>;
  extra?: Record<string, unknown>;
} = {}) =>
  JSON.stringify({
    jws: [
      segment({
        alg: "ES256",
        typ: "cc-signed-cache+jws",
        kid: "fixture",
        x5c: ["MIIBfixture", "MIIBfixtureroot"],
        ...header,
      }),
      segment({
        v: 1,
        typ: "policy-limits",
        iat: 1_700_000_000,
        exp: 1_700_086_400,
        sha: `sha256:${"0".repeat(64)}`,
        ...payload,
      }),
      Buffer.from("fixture-signature-bytes").toString("base64url"),
    ].join("."),
    receivedAt: 1_700_000_000_000,
    ...extra,
  });

test("Concierge marks onboarding done on a fresh dedicated volume", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  assert.deepEqual(
    JSON.parse(readFileSync(join(lease.directory, ".claude.json"), "utf8")),
    { hasCompletedOnboarding: true },
  );
  await lease.finish("unarmed");
  assert.equal(volume.status().quarantine, undefined);
});

test("Concierge onboarding seed adds only the flag and leaves other entries alone", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ab-onboarding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, ".claude.json");
  writeFileSync(path, JSON.stringify({ userID: "fixture", projects: {} }));
  seedConciergeOnboarding(dir);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    userID: "fixture",
    projects: {},
    hasCompletedOnboarding: true,
  });
  assert.deepEqual(
    readdirSync(dir).filter((name) => name !== ".claude.json"),
    [],
  );
  // Already marked: unchanged bytes.
  const marked = readFileSync(path);
  seedConciergeOnboarding(dir);
  assert.deepEqual(readFileSync(path), marked);
  for (const contents of ["not json", "[]", '"text"']) {
    writeFileSync(path, contents);
    seedConciergeOnboarding(dir);
    assert.equal(readFileSync(path, "utf8"), contents);
  }
  // A link is never followed or replaced.
  rmSync(path);
  writeFileSync(join(dir, "target.json"), "{}");
  symlinkSync("target.json", path);
  seedConciergeOnboarding(dir);
  assert.equal(lstatSync(path).isSymbolicLink(), true);
  assert.equal(readFileSync(join(dir, "target.json"), "utf8"), "{}");
});

test("Concierge skips only root-owned macOS metadata directories at the volume root", () => {
  const stat = (uid: number, directory = true, link = false) => ({
    uid,
    isDirectory: () => directory,
    isSymbolicLink: () => link,
  });
  for (const name of [".fseventsd", ".Spotlight-V100", ".Trashes"])
    assert.equal(osOwnedVolumeMetadata("", name, stat(0)), true);
  // A user-owned entry, a file, a link, a nested path or another name is scanned.
  assert.equal(osOwnedVolumeMetadata("", ".fseventsd", stat(501)), false);
  assert.equal(osOwnedVolumeMetadata("", ".fseventsd", stat(0, false)), false);
  assert.equal(
    osOwnedVolumeMetadata("", ".fseventsd", stat(0, true, true)),
    false,
  );
  assert.equal(osOwnedVolumeMetadata("history", ".fseventsd", stat(0)), false);
  assert.equal(osOwnedVolumeMetadata("", ".FSEventsD", stat(0)), false);
  assert.equal(osOwnedVolumeMetadata("", "history", stat(0)), false);
});

test("Concierge still scans a user-owned .fseventsd at the volume root", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  mkdirSync(join(volume.mount, ".fseventsd"));
  writeFileSync(
    join(volume.mount, ".fseventsd", "log"),
    `ghp_${"b".repeat(36)}`,
  );
  await assert.rejects(lease.finish([fixtureSecret]), /credential-pattern/);
});

test("Concierge still refuses an unreadable user-owned .fseventsd at the volume root", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  const dir = join(volume.mount, ".fseventsd");
  mkdirSync(dir);
  chmodSync(dir, 0);
  try {
    await assert.rejects(lease.finish([fixtureSecret]), /unreadable-entry/);
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("Concierge permits the CLI's signed startup caches", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const root = join(volume.mount, "history");
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  for (const [path, contents] of [
    ["policy-limits.json", '{"restrictions":{}}'],
    ["policy-limits.json.signature.json", signedCache()],
    ["policy-limits.json.signature-iat.json", '{"typ":"","iat":0}'],
    ["policy-limits.json.stamp.json", '{"v":1}'],
    ["remote-settings.json", "{}"],
    ["remote-settings.json.synced-at", "1700000000000"],
    [
      "remote-settings.json.signature.json",
      signedCache({ payload: { typ: "remote-settings", abs: true } }),
    ],
  ] as const)
    writeFileSync(join(root, path), contents);
  await lease.finish([fixtureSecret]);
  assert.equal(volume.status().quarantine, undefined);
});

for (const [label, path, contents, reason] of [
  [
    "remote managed settings",
    "remote-settings.json",
    '{"permissions":{"allow":["Bash"]}}',
    "planted-config",
  ],
  [
    "a non-object remote settings cache",
    "remote-settings.json",
    "[]",
    "planted-config",
  ],
  [
    "a bearer JWT in a signature file",
    "policy-limits.json.signature.json",
    JSON.stringify({
      jws: `eyJhbGciOiJIUzI1NiJ9.eyJ${"a".repeat(40)}.QWxhZGRpbjpvcGVu`,
      receivedAt: 1,
    }),
    "credential-pattern",
  ],
  [
    "a signature file with another header type",
    "policy-limits.json.signature.json",
    signedCache({ header: { typ: "JWT" } }),
    "credential-pattern",
  ],
  [
    "a signature file without a certificate chain",
    "policy-limits.json.signature.json",
    signedCache({ header: { x5c: undefined } }),
    "credential-pattern",
  ],
  [
    "a signature file with extra fields",
    "policy-limits.json.signature.json",
    signedCache({ extra: { token: "fixture" } }),
    "credential-pattern",
  ],
  [
    "a credential inside the signed payload",
    "policy-limits.json.signature.json",
    signedCache({ payload: { note: `ghp_${"b".repeat(36)}` } }),
    "credential-pattern",
  ],
  [
    "the delivered value inside the signed payload",
    "policy-limits.json.signature.json",
    signedCache({ payload: { note: fixtureSecret.toString() } }),
    "delivered-secret",
  ],
  [
    "a signed cache outside the config root",
    "projects/policy-limits.json.signature.json",
    signedCache(),
    "credential-pattern",
  ],
  [
    "a signed cache under another name",
    "settings-cache.signature.json",
    signedCache(),
    "credential-pattern",
  ],
] as const) {
  test(`Concierge still refuses ${label}`, async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    const root = join(volume.mount, "history");
    const lease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
    });
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
    await assert.rejects(lease.finish([fixtureSecret]), {
      code: "volume-quarantined",
      message: new RegExp(reason),
    });
  });
}

// A hidden value beside a well-shaped JWS must still reach the raw screen.
const wellShapedJws = (JSON.parse(signedCache()) as { jws: string }).jws;
const bearerJwt = `eyJhbGciOiJIUzI1NiJ9.eyJ${"a".repeat(40)}.QWxhZGRpbjpvcGVu`;
for (const [label, contents, reason] of [
  [
    "a duplicate jws key hiding a bearer JWT",
    `{"jws":"${bearerJwt}","jws":"${wellShapedJws}","receivedAt":1}`,
    "credential-pattern",
  ],
  [
    "a duplicate jws key hiding the delivered value",
    `{"jws":"${fixtureSecret.toString()}","jws":"${wellShapedJws}","receivedAt":1}`,
    "delivered-secret",
  ],
  [
    "a duplicate jws key hiding a GitHub token",
    `{"jws":"ghp_${"b".repeat(36)}","jws":"${wellShapedJws}","receivedAt":1}`,
    "credential-pattern",
  ],
  [
    "a duplicate receivedAt key",
    `{"jws":"${wellShapedJws}","receivedAt":"${bearerJwt}","receivedAt":1}`,
    "credential-pattern",
  ],
  [
    "an escaped jws key",
    `{"\\u006aws":"${bearerJwt}","jws":"${wellShapedJws}","receivedAt":1}`,
    "credential-pattern",
  ],
  [
    "extra whitespace",
    `{ "jws": "${wellShapedJws}", "receivedAt": 1 }`,
    "credential-pattern",
  ],
  [
    "a trailing newline",
    `{"jws":"${wellShapedJws}","receivedAt":1}\n`,
    "credential-pattern",
  ],
  [
    "a string receivedAt",
    `{"jws":"${wellShapedJws}","receivedAt":"1"}`,
    "credential-pattern",
  ],
  [
    "a non-finite receivedAt",
    `{"jws":"${wellShapedJws}","receivedAt":1e999}`,
    "credential-pattern",
  ],
] as const) {
  test(`Concierge screens the raw signature file with ${label}`, async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    const lease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
    });
    writeFileSync(
      join(volume.mount, "history", "policy-limits.json.signature.json"),
      contents,
    );
    await assert.rejects(lease.finish([fixtureSecret]), {
      code: "volume-quarantined",
      message: new RegExp(reason),
    });
  });
}

test("Concierge screens a signature file over one chunk as raw text", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  const [header, payload] = wellShapedJws.split(".");
  const large = JSON.stringify({
    jws: `${header}.${payload}.${"A".repeat(chunkSize)}`,
    receivedAt: 1,
  });
  assert.ok(large.length > chunkSize);
  writeFileSync(
    join(volume.mount, "history", "policy-limits.json.signature.json"),
    large,
  );
  await assert.rejects(lease.finish([fixtureSecret]), /credential-pattern/);
});

test("Concierge permits the CLI rewriting signed caches kept from a previous launch", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const root = join(volume.mount, "history");
  const write = (stamp: number) => {
    for (const [path, contents] of [
      ["policy-limits.json", `{"restrictions":{},"n":${stamp}}`],
      [
        "policy-limits.json.signature.json",
        signedCache({ payload: { iat: stamp } }),
      ],
      ["policy-limits.json.stamp.json", `{"v":1,"confirmed_at":${stamp}}`],
      ["remote-settings.json", "{}"],
      ["remote-settings.json.synced-at", String(stamp)],
    ] as const) {
      rmSync(join(root, path), { force: true });
      writeFileSync(join(root, path), contents);
    }
  };
  const options = { ensureAudit: audit };
  const first = await leaseConciergeVolume(volume, "history", options);
  write(1);
  await first.finish([fixtureSecret]);
  const second = await leaseConciergeVolume(volume, "history", options);
  write(2);
  await second.finish([fixtureSecret]);
  assert.equal(volume.status().quarantine, undefined);
});

test("Concierge quarantines remote settings that gain content after an empty pre-scan copy", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const root = join(volume.mount, "history");
  mkdirSync(root, { mode: 0o700 });
  writeFileSync(join(root, "remote-settings.json"), "{}");
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  writeFileSync(join(root, "remote-settings.json"), '{"env":{"A":"1"}}');
  await assert.rejects(lease.finish([fixtureSecret]), /planted-config/);
});

for (const [label, path, contents] of [
  ["an empty object with a BOM", "remote-settings.json", "﻿{}"],
  ["a case-variant remote settings name", "Remote-Settings.json", "{}"],
  ["a case-variant policy limits name", "Policy-Limits.json", "{}"],
  ["a case-variant stamp name", "remote-settings.json.Synced-At", "1"],
] as const) {
  test(`Concierge watches ${label}`, async (t) => {
    const { volume: makeVolume } = fixture(t);
    const volume = makeVolume();
    volume.init();
    const lease = await leaseConciergeVolume(volume, "history", {
      ensureAudit: audit,
    });
    writeFileSync(join(volume.mount, "history", path), contents);
    await assert.rejects(lease.finish([fixtureSecret]), /planted-config/);
  });
}

test("Concierge screens a case-variant signature name as raw text", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  writeFileSync(
    join(volume.mount, "history", "Policy-Limits.json.signature.json"),
    signedCache(),
  );
  await assert.rejects(lease.finish([fixtureSecret]), /credential-pattern/);
});

test("Concierge watches a signed cache name that is not a regular file", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const root = join(volume.mount, "history");
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  writeFileSync(join(root, "history.jsonl"), "{}");
  symlinkSync("history.jsonl", join(root, "remote-settings.json"));
  await assert.rejects(lease.finish([fixtureSecret]), /planted-config/);
});

test("Concierge refuses a pre-existing plugins directory beyond the CLI's clean-start shape", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const root = join(volume.mount, "history");
  mkdirSync(join(root, "plugins/marketplaces/fixture"), { recursive: true });
  await assert.rejects(
    leaseConciergeVolume(volume, "history", { ensureAudit: audit }),
    /planted-config/,
  );
});

test("Concierge watches the effective configuration behind an operator-kept symlink", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const root = join(volume.mount, "history");
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(join(root, "projects/-repo"), { recursive: true });
  const target = join(root, "projects/-repo/shared.json");
  writeFileSync(target, "{}");
  symlinkSync("projects/-repo/shared.json", join(root, "settings.json"));
  const options = { ensureAudit: audit };
  const original = await leaseConciergeVolume(volume, "history", options);
  await original.finish("unarmed");
  const lease = await leaseConciergeVolume(volume, "history", options);
  writeFileSync(target, '{ "fixture": true }');
  await assert.rejects(lease.finish("unarmed"), /planted-config/);
});

test("Concierge deadline quarantines an incomplete unarmed scan and records progress", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const text = "startup stopped early";
  const name = "startup.log";
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
    limits: { bytes: chunkSize, entries: 10, durationMs: 100 },
    scanner: async (...sources) => {
      if (sources.includes(text)) now = 101;
    },
  });
  writeFileSync(join(volume.mount, name), text);
  await assert.rejects(lease.finish("unarmed"), /screen-incomplete/);
  assert.equal(volume.status().quarantine, "screen-incomplete");
  using db = volumeEvents(volume);
  const events = db
    .query(
      "SELECT event, reason, entries_scanned, bytes_scanned, duration_ms FROM concierge_scan_audit WHERE phase = 'post' AND event IN ('result', 'quarantine') ORDER BY sequence",
    )
    .all();
  assert.equal(events.length, 2);
  const [result, quarantine] = events as {
    event: string;
    reason: string;
    entries_scanned: number;
    bytes_scanned: number;
    duration_ms: number;
  }[];
  assert.equal(result!.event, "result");
  assert.equal(result!.reason, "screen-incomplete");
  assert.equal(result!.duration_ms, 101);
  assert.ok(result!.entries_scanned > 0);
  assert.ok(result!.bytes_scanned >= name.length + text.length);
  assert.deepEqual(quarantine, { ...result, event: "quarantine" });
});

test("Concierge overall deadline ends a stalled configured screen", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  let post = false;
  let stalled = false;
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
    limits: { bytes: chunkSize, entries: 10, durationMs: 500 },
    scanner: async () => {
      if (!post) return;
      stalled = true;
      await new Promise<void>(() => {});
    },
  });
  post = true;
  await assert.rejects(lease.finish("unarmed"), /screen-incomplete/);
  assert.equal(stalled, true);
  assert.equal(volume.status().quarantine, "screen-incomplete");
});

test("Concierge quarantines an operator regex timeout as an incomplete screen", async (t) => {
  const { volume: makeVolume, root } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const scanner = createCredentialScanner(
    { leakPatterns: ["^([a]+)+$"] },
    join(root, "evidence"),
    () => {},
  );
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
    scanner,
  });
  writeFileSync(join(lease.directory, "notes"), "a".repeat(48) + "!");
  // JSC stops this backtracking after a fixed step budget and reports no
  // match. A fast host can reach that before the real 400 ms scan timer, so
  // drive the timer while the worker is still running.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let settled = false;
    const finished = assert
      .rejects(lease.finish("unarmed"), /screen-incomplete/)
      .finally(() => {
        settled = true;
      });
    while (!settled) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(400);
    }
    await finished;
  } finally {
    t.mock.timers.reset();
  }
  assert.equal(volume.status().quarantine, "screen-incomplete");
  assert.equal(existsSync(join(root, "evidence")), false);
});

test("Concierge scan audit failure refuses exposure and preserves the pending post-scan guard", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const first = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  await first.finish([fixtureSecret]);
  using db = new Database(join(volume.mount, "..", "lock.sqlite"));
  db.run(`CREATE TRIGGER refuse_scan BEFORE INSERT ON concierge_scan_audit
    WHEN new.phase = 'pre' AND new.event = 'start'
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  await assert.rejects(
    leaseConciergeVolume(volume, "history", { ensureAudit: audit }),
    /audit unavailable/,
  );
  assert.equal(volume.status().mounted, false);
  db.run("DROP TRIGGER refuse_scan");
  const lease = await leaseConciergeVolume(volume, "history", {
    ensureAudit: audit,
  });
  db.run(`CREATE TRIGGER refuse_scan BEFORE INSERT ON concierge_scan_audit
    WHEN new.phase = 'post' AND new.event = 'result'
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
  await assert.rejects(lease.finish([fixtureSecret]), /audit unavailable/);
  assert.equal(makeVolume().status().quarantine, "post-scan-unconfirmed");
  await assert.rejects(
    leaseConciergeVolume(makeVolume(), "history", { ensureAudit: audit }),
    { code: "volume-quarantined" },
  );
});

test("Concierge retains an orphan lease and quarantine when shutdown is unconfirmed", async (t) => {
  const { volume } = fixture(t);
  const first = volume();
  first.init();
  const lease = await leaseConciergeVolume(first, "history", {
    ensureAudit: audit,
  });
  lease.abandon();
  assert.equal(first.status().stale, true);
  assert.equal(first.status().quarantine, "post-scan-unconfirmed");
  first.detach(true);
  await assert.rejects(
    leaseConciergeVolume(volume(), "history", { ensureAudit: audit }),
    { code: "volume-quarantined" },
  );
});

test("encrypted image initialization and independent directory leases keep passphrases off argv", async (t) => {
  const { volume, events } = fixture(t);
  const first = volume();
  const second = volume();
  first.init();
  assert.equal(lstatSync(first.mount).mode & 0o7777, 0o700);
  assert.deepEqual(first.status(), { mounted: false, active: 0, stale: false });
  assert.deepEqual(
    events
      .filter(({ command }) => command === "attach" || command === "detach")
      .map(({ command }) => command),
    ["attach", "detach"],
  );
  const create = events.find(({ command }) => command === "create")!;
  assert.ok(create.args.includes("APFS") && create.args.includes("AES-256"));
  assert.ok(create.args.includes("-stdinpass"));
  assert.equal(create.args[create.args.indexOf("-mode") + 1], "0700");
  assert.match(create.input!.toString(), /^[a-f0-9]{64}\0$/);
  assert.equal(
    events.some(({ args }) =>
      args.join(" ").includes(create.input!.toString().slice(0, -1)),
    ),
    false,
  );

  const initial = await first.acquire("parent", "ro", "Executor", audit);
  assert.equal(lstatSync(first.mount).mode & 0o7777, 0o700);
  initial.prepare();
  initial.ready();
  const overlap = await second.acquire("parent", "ro", "Reviewer", audit);
  const separate = await second.acquire("other", "rw", "operator shell", audit);
  assert.deepEqual(first.status(), { mounted: true, active: 3, stale: false });
  await assert.rejects(
    second.acquire(
      "parent",
      "rw",
      "operator shell",
      audit,
      performance.now() + 20,
    ),
    (error: MountBusy) =>
      error.code === "mount-busy" &&
      /Executor run|Reviewer run/.test(error.next),
  );
  assert.throws(() => first.detach(true), { code: "volume-detached" });
  initial.release();
  overlap.release();
  separate.release();
  assert.deepEqual(first.status(), { mounted: false, active: 0, stale: false });
  assert.equal(events.filter(({ command }) => command === "attach").length, 2);

  const writer = await first.acquire("parent", "rw", "operator shell", audit);
  await assert.rejects(
    second.acquire("parent", "ro", "Reviewer", audit, performance.now()),
    (error: MountBusy) =>
      error.code === "mount-busy" &&
      /Mount "example".*busy/.test(error.message) &&
      /operator shell/.test(error.next),
  );
  const path = first.directory("parent", true);
  assert.equal(lstatSync(path).mode & 0o7777, 0o700);
  symlinkSync(path, join(first.mount, "alias"));
  assert.throws(() => first.directory("alias"), {
    code: "config-invalid",
    message: /Mount "example" directory.*symbolic link/,
    next: /Replace the link/,
  });
  for (const entry of [path, first.mount]) {
    chmodSync(entry, 0o755);
    assert.throws(() => first.directory("parent"), {
      code: "config-invalid",
      message: /Mount "example".*mode 0700/,
      next: /chmod 700/,
    });
    chmodSync(entry, 0o700);
  }
  writer.quarantine();
  assert.equal(first.status().stale, true);
  assert.throws(() => first.detach(), { code: "volume-detached" });
  first.detach(true);
  assert.deepEqual(first.status(), { mounted: false, active: 0, stale: false });
});

test("releasing a recovered sandbox lease clears its quarantine", async (t) => {
  const { volume: makeVolume } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const lease = await volume.acquire("fixture", "rw", "Concierge", () => {});
  lease.prepare();
  lease.quarantine();
  assert.equal(volume.status().stale, true);
  await assert.rejects(
    volume.acquire("fixture", "rw", "Concierge", () => {}),
    {
      code: "volume-detached",
    },
  );
  lease.release();
  assert.deepEqual(volume.status(), {
    mounted: false,
    active: 0,
    stale: false,
  });
  const next = await volume.acquire("fixture", "rw", "Concierge", () => {});
  next.release();
});

for (const [fault, code, message] of [
  ["symlink", "config-invalid", /Mount "example" root.*symbolic link/],
  ["owner", "config-invalid", /Mount "example" root.*not owned/],
  ["device", "volume-detached", /Mount "example".*expected mounted device/],
] as const) {
  test(`attach refuses a mounted root with a ${fault} mismatch`, (t) => {
    const {
      volume: makeVolume,
      setAttachFault,
      symlinkTarget,
      events,
    } = fixture(t);
    const volume = makeVolume();
    volume.init();
    setAttachFault(fault);
    assert.throws(() => volume.attach(), { code, message });
    const untouched = fault === "symlink" ? symlinkTarget : volume.mount;
    assert.equal(lstatSync(untouched).mode & 0o7777, 0o755);
    assert.deepEqual(events.at(-1)?.args, ["detach", "/dev/disk99s1"]);
    assert.deepEqual(volume.status(), {
      mounted: false,
      active: 0,
      stale: false,
    });
  });
}

test("failed attach cleanup keeps the validation code and gives recovery steps", (t) => {
  const { volume: makeVolume, setAttachFault, failDetach } = fixture(t);
  const volume = makeVolume();
  volume.init();
  setAttachFault("owner");
  failDetach();
  assert.throws(() => volume.attach(), {
    code: "config-invalid",
    message: /not owned.*could not detach/,
    next: /volume status private.*volume detach private --force/,
  });
  assert.deepEqual(volume.status(), { mounted: true, active: 0, stale: true });
});

test("manual volume attachment is consumed by the next lease and failed detach is recoverable", async (t) => {
  const { volume: makeVolume, failDetach } = fixture(t);
  const volume = makeVolume();
  volume.init();
  volume.attach();
  assert.deepEqual(volume.status(), { mounted: true, active: 1, stale: false });
  const lease = await volume.acquire("parent", "ro", "Executor", audit);
  failDetach();
  assert.throws(lease.release, { code: "volume-detached" });
  assert.deepEqual(volume.status(), { mounted: true, active: 0, stale: true });
});

test("mount schema rejects invalid paths, environments, actors and user write grants", (t) => {
  const { env, definition } = fixture(t);
  const volumes = { private: definition };
  for (const [patch, expected] of [
    [{ dir: "../nested" }, /mounts\.example\.dir/],
    [{ path: "/mnt/nested/dir" }, /mounts\.example\.path/],
    [{ mode: "rw" }, /mounts\.example\.mode/],
    [{ actors: ["Verification"] }, /Verification cannot receive/],
    [{ actors: ["Coordinator"] }, /no adapter/],
    [{ env: "PATH" }, /mounts\.example\.env/],
    [{ env: "ANTHROPIC_API_KEY" }, /mounts\.example\.env/],
    [{ env: "AGENT_BOOTSTRAP_GATEWAY_SECRET" }, /mounts\.example\.env/],
  ] as const) {
    assert.throws(
      () =>
        parseConfig(
          { version: 1, volumes, mounts: { example: { ...mount, ...patch } } },
          "user",
        ),
      (error: ConfigError) => expected.test(error.message) && !!error.next,
    );
  }
  assert.throws(
    () =>
      parseConfig(
        {
          version: 1,
          mounts: {
            example: {
              ...mount,
              mode: "rw",
              actors: ["Executor", "Reviewer"],
            },
          },
        },
        "local",
      ),
    /exactly one actor/,
  );
  assert.throws(
    () => parseConfig({ version: 1, volumes, mounts: { Bad: mount } }, "user"),
    /entry name/,
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    volumes,
    mounts: { example: mount },
  });
  assert.equal(loadConfig(env).config.mounts?.example?.mode, "ro");
});

test("writable ownership excludes every read claim on the same directory", (t) => {
  const { root, env, definition } = fixture(t);
  const first = addProject(initConfigRepo(join(root, "first")), undefined, env);
  const second = addProject(
    initConfigRepo(join(root, "second")),
    undefined,
    env,
  );
  const unaffected = addProject(
    initConfigRepo(join(root, "unaffected")),
    undefined,
    env,
  );
  const directory = (name: string) => projectConfigDirectory(name, env);
  const local = (name: string, mounts: object) =>
    writePrivateConfig(join(directory(name), "local.json"), configRoot(env), {
      version: 1,
      mounts,
    });
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    volumes: { private: definition },
  });
  local(first.name, {
    example: { ...mount, mode: "rw" },
    reader: { ...mount, path: "/mnt/other", actors: ["Reviewer"] },
  });
  assert.throws(() => loadConfig(env, directory(first.name)), /single mount/);
  local(first.name, { example: { ...mount, mode: "rw" } });
  local(second.name, { reader: { ...mount, actors: ["Reviewer"] } });
  assert.throws(
    () => loadConfig(env, directory(first.name)),
    (error: ConfigError) => error.next.includes(second.name),
  );
  assert.throws(
    () => loadConfig(env, directory(second.name)),
    (error: ConfigError) => error.next.includes(first.name),
  );
  assert.equal(
    loadConfig(env, directory(unaffected.name)).config.mounts,
    undefined,
  );
  removeProject(first.name, env);
  assert.equal(
    loadConfig(env, directory(second.name)).config.mounts?.reader?.mode,
    "ro",
  );
});

test("managed settings keep mounts outside file-tool scopes and remove shell tools", () => {
  for (const [actor, scope] of [
    ["Executor", "workspace"],
    ["Reviewer", "review"],
  ] as const) {
    const settings = managedClaudeSettings(actor, true, [mount.path]);
    assert.equal(settings.allowManagedPermissionRulesOnly, true);
    assert.equal(settings.permissions.allow.includes("Bash"), false);
    assert.ok(settings.permissions.deny.includes("Bash"));
    // Besides its scope, the Executor reads revision notes and the Reviewer
    // reads both checkouts.
    const extra =
      actor === "Executor"
        ? ["Read(//review-notes/review-notes.txt)"]
        : ["workspace", "workspace-base"].flatMap((directory) =>
            ["Read", "Glob", "Grep"].map(
              (tool) => `${tool}(//${directory}/**)`,
            ),
          );
    assert.ok(
      settings.permissions.allow.every(
        (rule) => rule.includes(`//${scope}/**`) || extra.includes(rule),
      ),
    );
    for (const rule of extra)
      assert.ok(settings.permissions.allow.includes(rule), rule);
    for (const tool of ["Read", "Glob", "Grep", "Edit", "Write"]) {
      assert.ok(settings.permissions.deny.includes(`${tool}(/${mount.path})`));
      assert.ok(
        settings.permissions.deny.includes(`${tool}(/${mount.path}/**)`),
      );
    }
  }
});

test("managed settings deny writing tools to the Concierge with or without mounts", () => {
  for (const mounts of [[], [mount.path]]) {
    const deny = managedClaudeSettings("Concierge", false, mounts).permissions
      .deny;
    for (const tool of ["Edit", "Write", "NotebookEdit", "Bash"])
      assert.ok(deny.includes(tool), `${tool} with ${mounts.length} mounts`);
  }
  for (const actor of ["Executor", "Reviewer"] as const)
    assert.equal(
      managedClaudeSettings(actor, true).permissions.deny.includes("Edit"),
      false,
    );
});

test("migration converts mounts and actor egress once and refuses active attachments or leases", async (t) => {
  const { root, env, definition, volume: makeVolume } = fixture(t);
  const repo = initConfigRepo(join(root, "migration"));
  const project = addProject(repo, undefined, env);
  const second = addProject(
    initConfigRepo(join(root, "second")),
    undefined,
    env,
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    claude: {
      auth: "config-dir",
      configDir: {
        volume: definition,
        groups: { shared: { actors: ["Executor", "Reviewer"] } },
        egress: ["models.example.test:443"],
        loginEgress: ["shell.example.test:443"],
        errors: [{ match: "fixture", code: "auth-required" }],
        leakPatterns: ["private-fixture-pattern"],
      },
    },
  });
  assert.throws(
    () =>
      migrate(repo, [], env, () => {
        throw new Error("attached");
      }),
    /must be detached/,
  );
  const volume = makeVolume();
  volume.init();
  const lease = await volume.acquire("shared", "ro", "Executor", audit);
  assert.throws(
    () => migrate(repo, [], env, () => {}),
    /A lease or run is active/,
  );
  lease.release();
  const result = migrate(repo, [], env, () => {});
  assert.deepEqual(result.volumeMigration?.actorsLosingShellTools, [
    "Executor",
    "Reviewer",
  ]);
  assert.deepEqual(result.volumeMigration?.actorsLosingWriteAccess, [
    "Executor",
    "Reviewer",
  ]);
  assert.deepEqual(loadConfig(env).user, {
    version: 1,
    volumes: { private: definition },
    egress: { shell: ["shell.example.test:443"] },
  });
  assert.deepEqual(
    result.volumeMigration?.projects,
    [project, second].map(({ name }) => ({
      project: name,
      addedMounts: 1,
      addedEgress: { Executor: 1, Reviewer: 1 },
      actorsLosingShellTools: ["Executor", "Reviewer"],
    })),
  );
  for (const { name } of [project, second]) {
    const directory = projectConfigDirectory(name, env);
    const { local } = loadConfig(env, directory);
    const effective = loadClaudeConfig(env, directory);
    assert.equal(effective.auth, "external");
    assert.deepEqual(local.mounts?.shared, {
      volume: "private",
      dir: "shared",
      path: "/mnt/shared",
      actors: ["Executor", "Reviewer"],
      mode: "ro",
      env: "CLAUDE_CONFIG_DIR",
    });
    assert.deepEqual(local.egress, {
      Executor: ["models.example.test:443"],
      Reviewer: ["models.example.test:443"],
    });
    assert.deepEqual(effective.config.egress, local.egress);
    assert.equal(effective.errors[0]?.code, "auth-required");
    assert.deepEqual(effective.leakPatterns, ["private-fixture-pattern"]);
  }
  const files = [
    userConfigPath(env),
    ...[project, second].map(({ name }) =>
      join(projectConfigDirectory(name, env), "local.json"),
    ),
  ];
  const snapshot = files.map((path) => readFileSync(path, "utf8"));
  assert.deepEqual(
    migrate(repo, [], env, () => {}),
    { projects: [], orphanedVolumes: [] },
  );
  assert.deepEqual(
    files.map((path) => readFileSync(path, "utf8")),
    snapshot,
  );
});

test("volume CLI reports a named fault without exposing configuration values", async (t) => {
  const { root, env, definition } = fixture(t);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    volumes: { private: definition },
  });
  const state = userStateDirectory(env);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  chmodSync(state, 0o755);
  const output: string[] = [];
  const io: BootstrapIo = {
    stdin: process.stdin,
    isTTY: false,
    conciergeTTY: false,
    stdout: { write: (text) => output.push(text) },
    stderr: { write: (text) => output.push(text) },
    async prompt() {
      return "";
    },
  };
  const result = await runBootstrap(["volume", "status", "private"], root, io, {
    ...systemHost,
    env,
  });
  assert.equal(result, 1);
  const message = output.join("");
  assert.match(message, /Volume "private".*state directory is unsafe/);
  assert.match(message, /\nnext: .*mode 0700/);
  assert.ok(
    !message.includes(root) && !message.includes(definition.keychainService),
  );
});

test("volume shell requires a TTY and resolves the named mount before launching", async (t) => {
  const { env, root, definition } = fixture(t);
  const home = mkdtempSync(join(realpathSync("/tmp"), "ab-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  env.HOME = home;
  const repo = initConfigRepo(join(root, "project"));
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    repositories: { root },
    volumes: { private: definition },
    mounts: { example: mount },
  });
  addProject(repo, undefined, env);
  const output: string[] = [];
  let launches = 0;
  const io: BootstrapIo = {
    stdin: process.stdin,
    isTTY: false,
    conciergeTTY: false,
    stdout: { write: (text) => output.push(text) },
    stderr: { write: (text) => output.push(text) },
    async prompt() {
      return "";
    },
    async launch(_, args) {
      launches++;
      assert.deepEqual(args, ["--volume-shell", "example", "--target", repo]);
      return true;
    },
  };
  const host = { ...systemHost, env };
  const shell = ["volume", "shell", "example", "--target", repo];
  assert.equal(await runBootstrap(shell, repo, io, host), 1);
  assert.equal(
    await runBootstrap(shell, repo, { ...io, conciergeTTY: true }, host),
    1,
  );
  assert.ok(output.includes(`next: mkdir -m 700 -p ${join(home, ".msb")}\n`));
  assert.equal(launches, 0);
  mkdirSync(join(home, ".msb"), { mode: 0o700 });
  assert.equal(
    await runBootstrap(shell, repo, { ...io, conciergeTTY: true }, host),
    0,
  );
  assert.equal(launches, 1);
});

test("a cached writable grant cannot launch after its registration is removed", async (t) => {
  const { root, env, definition } = fixture(t);
  const original = addProject(
    initConfigRepo(join(root, "original")),
    undefined,
    env,
  );
  const replacement = addProject(
    initConfigRepo(join(root, "replacement")),
    undefined,
    env,
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    volumes: { private: definition },
  });
  const writable = { ...mount, mode: "rw" } as const;
  const directory = projectConfigDirectory(original.name, env);
  writePrivateConfig(join(directory, "local.json"), configRoot(env), {
    version: 1,
    mounts: { example: writable },
  });
  const policy = createClaudePolicy(
    loadClaudeConfig(env, directory),
    userStateDirectory(env),
    () => {},
    original,
    env,
  );
  removeProject(original.name, env);
  writePrivateConfig(
    join(projectConfigDirectory(replacement.name, env), "local.json"),
    configRoot(env),
    {
      version: 1,
      mounts: { example: writable },
    },
  );
  await assert.rejects(
    policy.beginMount!(
      { ...writable, name: "example" },
      "Executor",
      audit,
      performance.now(),
    ),
    ConfigError,
  );
});

test("migration preserves project inheritance across an interrupted user publication", (t) => {
  const { root, env, definition } = fixture(t);
  const repo = initConfigRepo(join(root, "registered"));
  const project = addProject(repo, undefined, env);
  const local = join(projectConfigDirectory(project.name, env), "local.json");
  const existingMounts = Object.fromEntries(
    Array.from({ length: 800 }, (_, index) => {
      const name = `existing-${index}`;
      return [
        name,
        {
          volume: "private",
          dir: name,
          path: `/mnt/${name}`,
          actors: ["Reviewer"],
        },
      ];
    }),
  );
  const original = {
    version: 1,
    mounts: existingMounts,
    claude: {
      auth: "config-dir",
      configDir: { volume: definition, egress: ["models.example.test:443"] },
    },
  };
  const actors = ["Concierge", "Planner", "Executor", "Reviewer"];
  const legacyLocal = {
    version: 1,
    claude: { configDir: { groups: { shared: { actors } } } },
  };
  writePrivateConfig(userConfigPath(env), configRoot(env), original);
  const override = {
    ...legacyLocal,
    claude: {
      configDir: {
        ...legacyLocal.claude.configDir,
        egress: ["local.example.test:443"],
      },
    },
  };
  writePrivateConfig(local, configRoot(env), override);
  const published = {
    version: 1,
    mounts: existingMounts,
    volumes: { private: definition },
  };
  const planned = {
    version: 1,
    mounts: {
      shared: {
        volume: "private",
        dir: "shared",
        path: "/mnt/shared",
        actors,
        mode: "ro",
        env: "CLAUDE_CONFIG_DIR",
      },
    },
    egress: Object.fromEntries(
      actors.map((actor) => [actor, ["local.example.test:443"]]),
    ),
    claude: { auth: "external" },
  };
  const journal = join(configRoot(env), ".volume-migration.json");
  writePrivateConfig(journal, configRoot(env), {
    version: 1,
    before: original,
    after: published,
    legacyRoot: null,
    projects: {
      [project.name]: {
        id: project.id,
        digest: createHash("sha256")
          .update(JSON.stringify([project.identity, planned]))
          .digest("hex"),
      },
    },
  });
  assert.ok(readFileSync(journal).length > 256 * 1024);
  writePrivateConfig(userConfigPath(env), configRoot(env), published);
  const late = addProject(initConfigRepo(join(root, "late")), undefined, env);
  const lateDirectory = projectConfigDirectory(late.name, env);

  writePrivateConfig(local, configRoot(env), { version: 1 });
  assert.throws(
    () => migrate(repo, [], env, () => {}),
    /The project configuration changed during an incomplete migration/,
  );
  writePrivateConfig(local, configRoot(env), override);

  migrate(repo, [], env, () => {});
  const effective = loadConfig(env, projectConfigDirectory(project.name, env));
  for (const actor of ["Concierge", "Planner", "Executor", "Reviewer"] as const)
    assert.deepEqual(effective.config.egress?.[actor], [
      "local.example.test:443",
    ]);
  assert.deepEqual(effective.local.mounts?.shared?.actors, actors);
  assert.deepEqual(effective.local.claude, { auth: "external" });
  assert.deepEqual(effective.user, published);
  assert.equal(existsSync(join(lateDirectory, "local.json")), false);
  assert.equal(loadClaudeConfig(env, lateDirectory).auth, "api-key");
  assert.equal(existsSync(journal), false);
  assert.deepEqual(
    migrate(repo, [], env, () => {}),
    { projects: [], orphanedVolumes: [] },
  );
});

test("migration respects a local API-key override of user config-dir mode", (t) => {
  const { root, env, definition } = fixture(t);
  const repo = initConfigRepo(join(root, "active"));
  const active = addProject(repo, undefined, env);
  const inactive = addProject(
    initConfigRepo(join(root, "inactive")),
    undefined,
    env,
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    claude: {
      auth: "config-dir",
      configDir: {
        volume: definition,
        groups: { shared: { actors: ["Reviewer"] } },
        egress: ["models.example.test:443"],
        loginEgress: ["shell.example.test:443"],
      },
    },
  });
  const activeDirectory = projectConfigDirectory(active.name, env);
  const inactiveDirectory = projectConfigDirectory(inactive.name, env);
  const inactiveFile = join(inactiveDirectory, "local.json");
  writePrivateConfig(inactiveFile, configRoot(env), {
    version: 1,
    claude: { auth: "api-key" },
  });
  const before = readFileSync(inactiveFile, "utf8");
  writePrivateConfig(join(activeDirectory, "local.json"), configRoot(env), {
    version: 1,
    claude: { configDir: { groups: { worker: { actors: ["Executor"] } } } },
  });

  const result = migrate(repo, [], env, () => {});
  assert.deepEqual(loadConfig(env).user, {
    version: 1,
    volumes: { private: definition },
    egress: { shell: ["shell.example.test:443"] },
  });
  const { local } = loadConfig(env, activeDirectory);
  assert.deepEqual(local.claude, { auth: "external" });
  assert.deepEqual(Object.keys(local.mounts ?? {}), ["shared", "worker"]);
  assert.deepEqual(local.egress, {
    Reviewer: ["models.example.test:443"],
    Executor: ["models.example.test:443"],
  });
  assert.equal(readFileSync(inactiveFile, "utf8"), before);
  const effective = loadClaudeConfig(env, inactiveDirectory);
  assert.equal(effective.auth, "api-key");
  assert.equal(effective.config.mounts, undefined);
  assert.equal(effective.config.egress, undefined);
  assert.deepEqual(
    result.volumeMigration?.projects.find(
      ({ project }) => project === inactive.name,
    ),
    {
      project: inactive.name,
      addedMounts: 0,
      addedEgress: {},
      actorsLosingShellTools: [],
    },
  );
});

test("migration keeps project-selected mounts and egress in the selected project", (t) => {
  const { root, env, definition } = fixture(t);
  const repo = initConfigRepo(join(root, "selected"));
  const selected = addProject(repo, undefined, env);
  const other = addProject(initConfigRepo(join(root, "other")), undefined, env);
  const first = projectConfigDirectory(selected.name, env);
  const second = projectConfigDirectory(other.name, env);
  const sharedPatterns = Array.from(
    { length: 16 },
    (_, index) => `shared-fixture-${index}`,
  );
  const localPatterns = Array.from(
    { length: 16 },
    (_, index) => `local-fixture-${index}`,
  );
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    claude: {
      auth: "api-key",
      configDir: {
        volume: definition,
        groups: { shared: { actors: ["Reviewer"] } },
        egress: ["models.example.test:443"],
        loginEgress: ["shell.example.test:443"],
        leakPatterns: sharedPatterns,
      },
    },
  });
  writePrivateConfig(join(first, "local.json"), configRoot(env), {
    version: 1,
    claude: {
      auth: "config-dir",
      configDir: {
        groups: { worker: { actors: ["Executor"] } },
        leakPatterns: localPatterns,
      },
    },
  });
  const otherFile = join(second, "local.json");
  writePrivateConfig(otherFile, configRoot(env), {
    version: 1,
    mounts: { conflicting: { ...mount, dir: "shared", mode: "rw" } },
  });
  assert.throws(
    () => migrate(repo, [], env, () => {}),
    /A directory with a write grant is also claimed by another project/,
  );
  assert.equal(
    existsSync(join(configRoot(env), ".volume-migration.json")),
    false,
  );
  writePrivateConfig(otherFile, configRoot(env), {
    version: 1,
    claude: { configDir: { groups: { unused: { actors: ["Planner"] } } } },
  });
  const result = migrate(repo, [], env, () => {});
  const user = loadConfig(env);
  assert.deepEqual(user.user, {
    version: 1,
    claude: { auth: "api-key" },
    volumes: { private: definition },
    egress: { shell: ["shell.example.test:443"] },
  });
  const active = loadConfig(env, first);
  assert.deepEqual(active.local.claude, {
    auth: "external",
    leakPatterns: [...sharedPatterns, ...localPatterns],
  });
  assert.deepEqual(Object.keys(active.local.mounts ?? {}), [
    "shared",
    "worker",
  ]);
  assert.ok(
    Object.values(active.local.mounts ?? {}).every(({ mode }) => mode === "ro"),
  );
  assert.deepEqual(active.local.egress, {
    Reviewer: ["models.example.test:443"],
    Executor: ["models.example.test:443"],
  });
  assert.deepEqual(loadConfig(env, second).local, { version: 1 });
  assert.deepEqual(
    result.volumeMigration?.projects?.find(
      ({ project }) => project === selected.name,
    ),
    {
      project: selected.name,
      addedMounts: 2,
      addedEgress: { Reviewer: 1, Executor: 1 },
      actorsLosingShellTools: ["Reviewer", "Executor"],
    },
  );
  assert.deepEqual(
    result.volumeMigration?.projects?.find(
      ({ project }) => project === other.name,
    ),
    {
      project: other.name,
      addedMounts: 0,
      addedEgress: {},
      actorsLosingShellTools: [],
    },
  );
  assert.deepEqual(
    migrate(repo, [], env, () => {}),
    { projects: [], orphanedVolumes: [] },
  );
});

test("config validation and doctor reject mounts for a non-Claude harness", async (t) => {
  const { root, env, definition } = fixture(t);
  const repo = initConfigRepo(join(root, "project"));
  const project = addProject(repo, undefined, env);
  const directory = projectConfigDirectory(project.name, env);
  writePrivateConfig(userConfigPath(env), configRoot(env), {
    version: 1,
    volumes: { private: definition },
  });
  writePrivateConfig(join(directory, "local.json"), configRoot(env), {
    version: 1,
    mounts: { example: mount },
  });
  const actorHarnesses = { ...localActorHarnesses, Executor: "codex" } as const;
  assert.throws(() => loadConfig(env, directory, actorHarnesses), {
    message:
      /mounts\.example\.actors\. A mounted actor must use the Claude adapter/,
  });
  const report = await doctor(
    fileURLToPath(new URL("..", import.meta.url)),
    {
      ...systemHost,
      env,
      actorHarnesses,
      async command() {
        return { code: 1, stdout: "" };
      },
    },
    repo,
  );
  const check = report.checks.find(({ id }) => id === "configuration");
  assert.equal(check?.status, "wrong");
  assert.match(check?.detail ?? "", /mounts\.example\.actors/);
  assert.ok(check?.fix.length);
});

test("a waiting lease checks mount ownership when it can acquire the lock", async (t) => {
  const { volume: makeVolume, events } = fixture(t);
  const volume = makeVolume();
  volume.init();
  const writer = await volume.acquire("shared", "rw", "operator shell", audit);
  let ownershipChecks = 0;
  const revoked = new Error("mount grant changed");
  const pending = volume.acquire(
    "shared",
    "ro",
    "Executor",
    audit,
    performance.now() + 1_000,
    () => {
      ownershipChecks++;
      throw revoked;
    },
  );
  const rejected = assert.rejects(pending, (error) => error === revoked);
  assert.equal(ownershipChecks, 0);
  writer.release();
  await rejected;
  assert.equal(ownershipChecks, 1);
  assert.equal(events.filter(({ command }) => command === "attach").length, 2);
  assert.deepEqual(volume.status(), {
    mounted: false,
    active: 0,
    stale: false,
  });
});
