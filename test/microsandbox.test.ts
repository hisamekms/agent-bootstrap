import { spawn, spawnSync } from "node:child_process";
import {
  readTar,
  writeWorkspaceTar,
  type TarEntryView,
} from "../src/oci-image.ts";
import { workspaceFiles } from "../src/workspace-tree.ts";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
  chmod,
  link,
  utimes,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { symlink } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  digestNetworkArgs,
  MICROSANDBOX_LIMITS,
  type MicrosandboxConfig,
  MicrosandboxRuntime,
  networkArgs,
} from "../src/microsandbox.ts";
import { RoutingSandboxRuntime } from "../src/routing-runtime.ts";
import { SECRET_FILE_PORT } from "../src/secret-file.ts";
import { configuredVerification } from "../src/local-orchestrator/verification.ts";
import {
  selectVerificationSteps,
  verificationStepCommand,
} from "../src/local-orchestrator/verification-steps.ts";
import {
  verificationDirectScript,
  verificationSetupScript,
  verificationShellScript,
} from "../src/verification-output.ts";
import { ProfileCatalog } from "../src/sandbox-profiles.ts";
import { RESEARCH_MCP_CONFIG_FILE } from "../src/research-tool.ts";
import { parseConfig } from "../src/config/layers.ts";
import {
  lockEntry,
  parseProfileLock,
  profileCatalog,
} from "../src/profile-lock.ts";
import {
  RESEARCH_STANDBY_LIFETIME_MS,
  SANDBOX_COMMAND_INPUT_LIMIT,
  SandboxRuntimeError,
  TASK_EXECUTION_LIMIT_MS,
  TASK_LIFETIME_GRACE_MS,
  VERIFICATION_LIFETIME_GRACE_MS,
  VERIFICATION_TAIL_LIMIT,
  VERIFICATION_TAIL_PATH,
  VERIFICATION_TIMEOUT_LIMIT_MS,
  WORKER_SCOPE_REQUEST_PATH,
  WORK_SESSION_HEADER_BYTES,
  WORK_SESSION_MAX_BYTES,
  type SandboxSpec,
  type TerminalCommand,
} from "../src/sandbox-runtime.ts";

const image = `fixture.invalid/alpine@sha256:${"a".repeat(64)}`;
const profiles = new ProfileCatalog({ base: { image } });
const diagnostic = "synthetic-backend-diagnostic-do-not-propagate";
const gatewayPassword = "synthetic-gateway-password";
const gateway = {
  socksPort: 18190,
  dnsPort: 18153,
  username: "fixture-sandbox",
  passwordEnv: "GATEWAY_FIXTURE_SECRET",
};

async function createBound(runtime: MicrosandboxRuntime, spec: SandboxSpec) {
  return runtime.createBound(
    { ...spec, expectedNetRuleDigest: runtime.netRuleDigest(spec) },
    `bootstrap-${randomUUID()}`,
  );
}

type Event = {
  args: string[];
  pid?: number;
  envKeys: string[];
  env: { PATH: string; MSB_HOME: string; MSB_BACKEND: string };
  workspace?: string;
  stagedPaths?: string[];
  stagedBytes?: number;
  copyFiles?: string[];
  gatewayPasswordMatches?: boolean;
};

// This executable simulates only CLI responses and copied fixture directories.
// It never starts a VM or executes caller-provided commands on the host. These
// tests establish adapter behavior, not real guest isolation or network denial.
async function fixture(
  t: TestContext,
  directory = new URL("../.local/", import.meta.url).pathname,
) {
  await mkdir(directory, { recursive: true });
  const root = await mkdtemp(join(directory, "runtime-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const stagingRoot = join(root, "staging");
  const guests = join(root, "fake-guests");
  const log = join(root, "events.jsonl");
  const mode = join(root, "mode");
  const binary = join(root, "fake-msb.mjs");
  await Promise.all([
    mkdir(home, { mode: 0o700 }),
    mkdir(guests),
    writeFile(mode, "normal"),
  ]);
  await writeFile(
    binary,
    `#!${process.execPath}
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { truncateSync } from 'node:fs';
const require_truncate = (p) => truncateSync(p, 512 * 1024 * 1024 + 1);
const guests = ${JSON.stringify(guests)};
const mode = readFileSync(${JSON.stringify(mode)}, 'utf8');
const args = process.argv.slice(2);
const event = { args, envKeys: Object.keys(process.env).sort(), env: Object.fromEntries(['PATH', 'HOME', 'MSB_HOME', 'MSB_BACKEND'].map(k => [k, process.env[k]])) };
const log = () => appendFileSync(${JSON.stringify(log)}, JSON.stringify(event) + '\\n');
const fail = () => { process.stderr.write(${JSON.stringify(diagnostic)}); process.exit(2); };
if (args[0] === '--version') {
  log(); console.log(mode === 'wrong-version' ? 'msb 0.0.0' : 'msb 0.7.16');
} else if (args[0] === 'image') {
  log();
  const ref = args[args.length - 1];
  const digest = 'sha256:' + ref.slice(-64);
  if (mode === 'inspect-fail') fail();
  else if (mode === 'inspect-mismatch') console.log(JSON.stringify({ digest: 'sha256:' + 'b'.repeat(64) }));
  else if (mode === 'inspect-malformed') console.log('{not json');
  else if (mode === 'inspect-missing') console.log(JSON.stringify({ architecture: 'arm64' }));
  else if (mode === 'inspect-array') console.log(JSON.stringify([{ digest }]));
  else if (mode === 'inspect-null') console.log('null');
  else console.log(JSON.stringify({ digest, architecture: 'arm64', layers: [] }));
} else if (args[0] === 'list') {
  log();
  if (args[1] !== '--format' || args[2] !== 'json') fail();
  if (mode === 'list-malformed') console.log('{"name":"unknown"}');
  else console.log(JSON.stringify(readdirSync(guests, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(({ name }) => ({ name, status: mode === 'listed-stopped' ? 'Stopped' : 'Running' }))));
} else if (args[0] === 'create') {
  const passwordIndex = args.indexOf('--socks5-password-env');
  if (passwordIndex !== -1) {
    const password = process.env[args[passwordIndex + 1]];
    event.gatewayPasswordMatches = password === ${JSON.stringify(gatewayPassword)};
  }
  const name = args[args.indexOf('--name') + 1];
  const copy = args[args.indexOf('--copy-dir') + 1];
  const [source, destination] = copy.split(':');
  if (destination !== '/workspace') fail();
  event.workspace = source;
  const walk = (dir, prefix = '') => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path, prefix + name + '/') : [{ path: prefix + name, bytes: statSync(path).size }];
  });
  const files = walk(source);
  event.stagedPaths = files.map(f => f.path).sort();
  event.stagedBytes = files.reduce((n, f) => n + f.bytes, 0);
  event.copyFiles = args.flatMap((a, i) => args[i - 1] === '--copy-file' ? [a] : []);
  log();
  if (mode === 'create-pending') {
    while (readFileSync(${JSON.stringify(mode)}, 'utf8') === 'create-pending')
      await new Promise(resolve => setTimeout(resolve, 10));
  }
  if (mode === 'label-no-match') fail();
  if (mode === 'late-name-collision') mkdirSync(join(guests, name));
  if (existsSync(join(guests, name))) fail();
  for (const c of event.copyFiles) if (c.endsWith(':/tmp/agent-bootstrap-tree.tar')) cpSync(c.split(':')[0], join(guests, name + '.tree'));
  cpSync(source, join(guests, name), { recursive: true });
  const labels = args.filter((a, i) => args[i - 1] === '--label');
  if (labels.length) writeFileSync(join(guests, name, '.fixture-labels'), JSON.stringify(labels));
  if (mode === 'gateway-create-failure') {
    process.stderr.write(process.env[args[passwordIndex + 1]] ?? '');
    process.exit(2);
  }
  if (mode === 'partial-create-failure' || mode === 'create-and-cleanup-failure') fail();
} else if (args[0] === 'exec') {
  event.pid = process.pid;
  log();
  const separator = args.indexOf('--');
  const name = args[separator - 1];
  let command = args.slice(separator + 1);
  if (command[2] === ${JSON.stringify(verificationShellScript)}) {
    command = command[4] === ${JSON.stringify(verificationDirectScript)}
      ? command.slice(6)
      : ['/bin/sh', '-c', ...command.slice(4)];
  }
  const workspace = join(guests, name);
  if (!existsSync(workspace)) fail();
  if (args[1] === '-t') {
    if (mode === 'terminal-sleep') await new Promise(resolve => setTimeout(resolve, 30000));
    else process.exitCode = mode === 'terminal-fail' ? 7 : 0;
  }
  else if (command[0] === 'fixture-write') writeFileSync(join(workspace, command[1]), command[2]);
  else if (command[0] === 'fixture-cat') process.stdout.write(readFileSync(join(workspace, command[1])));
  else if (command[0] === 'fixture-stdin') {
    if (args.includes('--no-stdin')) process.stdout.write('stdin disabled');
    else for await (const chunk of process.stdin) process.stdout.write(chunk);
  }
  else if (command.at(-1) === 'fixture-work-session') {
    if (mode === 'work-session-fail') fail();
    if (mode === 'work-session-timeout') await new Promise(resolve => setTimeout(resolve, 30000));
    if (mode === 'work-session-oversize') process.stdout.write(Buffer.alloc(${WORK_SESSION_MAX_BYTES + WORK_SESSION_HEADER_BYTES + 1}));
    else process.stdout.write('session-state-missing\\n');
  }
  else if (command[0] === 'fixture-fail') { process.stderr.write('synthetic guest failure'); process.exitCode = 7; }
  else if (command[0] === 'fixture-sleep') await new Promise(resolve => setTimeout(resolve, 30000));
  else if (command[0] === 'fixture-held-pipes' || command[0] === 'fixture-exited-with-pipes') {
    process.on('SIGTERM', () => {});
    spawn('/bin/sleep', ['3'], { stdio: 'inherit' }).unref();
    process.stdout.write('pipe is open\\n');
    if (command[0] === 'fixture-held-pipes') await new Promise(resolve => setTimeout(resolve, 3000));
  }
  else if (command[0] === 'fixture-echo') { for await (const line of createInterface({ input: process.stdin })) process.stdout.write('echo:' + line + '\\n'); }
  else if (command[0] === 'fixture-long-line') process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 120));
  else if (command[0] === 'fixture-output-limit') process.stdout.write(Buffer.alloc(2 * 1024 * 1024, 120));
  else if (command[2] === ${JSON.stringify(verificationSetupScript)}) {
    if (mode === 'verification-setup-fail') process.exitCode = 1;
  }
  else if (command[3] === 'verify' || command[3] === 'verify-root') { /* capture wrapper argv only */ }
  else if (command[0] === '/bin/sh' && String(command[2]).includes('tar -xf')) {
    if (mode === 'extract-fail') { process.exitCode = 1; }
    else cpSync(join(guests, name + '.tree'), join(workspace, 'extracted.tar'));
  }
  else if (command[0] === '/usr/local/bin/bun' || command[3] === 'environment') { /* capture only */ }
  else if (command[0] === '/bin/sh' && String(command[2]).includes('tar -cf')) { if (mode === 'pack-fail') process.exitCode = 1; }
  else if (command[0] === '/bin/sh' && String(command[2]).includes('for file in "$p.full" "$p";')) {
    if (mode === 'verification-timeout-tail-stalled') {
      if (String(command[2]).includes('mode=excerpt;')) await new Promise(resolve => setTimeout(resolve, 30000));
      else if (!String(command[2]).includes('mode=plain;')) fail();
    } else if (mode !== 'verification-timeout-tail') fail();
    process.stdout.write(Buffer.alloc(${VERIFICATION_TAIL_LIMIT}, 't'));
  }
  else if (command[0] === '/bin/sh' && String(command[2]).includes('p=${WORKER_SCOPE_REQUEST_PATH};')) {
    const limit = Number(command[2].match(/head -c ([0-9]+)/)?.[1]);
    if (!limit) fail();
    if (mode === 'scope-symlink' || mode === 'scope-directory') process.exitCode = 4;
    else if (mode === 'scope-found') console.log(Buffer.from('scope request').toString('base64'));
    else if (mode === 'scope-oversize') console.log(Buffer.alloc(limit).toString('base64'));
    else if (mode === 'scope-unreadable') console.error('head: cannot open needs-scope.json');
    else if (mode === 'scope-open-error') process.exitCode = 2;
    else process.exitCode = 3;
  }
  else if (command[0] === '/bin/sh' && (String(command[2]).includes('p=/tmp/agent-bootstrap/commit-message;') || String(command[2]).includes('p=${VERIFICATION_TAIL_PATH};'))) {
    const limit = Number(command[2].match(/head -c ([0-9]+)/)?.[1]);
    if (!limit) fail();
    // The swap yields zeros after the checks, like a link to a character device.
    const contents = {
      'message': Buffer.from('Improve greeting\\n'),
      'max-message': Buffer.alloc(4096, 'a'),
      'big-message': Buffer.alloc(4097, 'a'),
      'message-swapped': Buffer.alloc(limit),
      'verification-tail': Buffer.alloc(${VERIFICATION_TAIL_LIMIT}, 'v'),
    }[mode];
    if (contents) console.log(contents.subarray(0, limit).toString('base64').match(/.{1,76}/g).join('\\n'));
    else process.exitCode = 3; // Missing path, directory or symlink at check time.
  }
  else if (command[0] === '/bin/sh' && command[3] === 'collect') {
    const bytes = readFileSync(join(workspace, command[4]));
    console.log(String(mode === 'oversized-collection' ? 999999999 : bytes.length));
    console.log(bytes.toString('base64'));
  } else fail();
} else if (args[0] === 'volume') {
  log();
  if (mode === 'volume-fail') fail();
  if (mode === 'volume-exists') {
    process.stderr.write('volume already exists');
    process.exitCode = 1;
  }
} else if (args[0] === 'copy') {
  log();
  const [name, guestPath] = args[1].split(':');
  if (!existsSync(join(guests, name))) fail();
  if (guestPath !== '/tmp/agent-bootstrap-collect.tar') fail();
  else if (mode === 'big-tree') { writeFileSync(args[2], ''); require_truncate(args[2]); }
  else writeFileSync(args[2], 'TREE-BYTES');
} else if (args[0] === 'stop') {
  log(); if (mode === 'create-and-cleanup-failure') fail();
} else if (args[0] === 'metrics') {
  log();
  if (!existsSync(join(guests, args[1])) || mode === 'metrics-failure') fail();
  if (mode === 'metrics-malformed') console.log('{bad json');
  else if (mode === 'metrics-oversized') process.stdout.write(' '.repeat(20 * 1024));
  else console.log(JSON.stringify({ vcpu_time_ns: 123, memory_bytes: 456, net_rx_bytes: null }));
} else if (args[0] === 'rm') {
  log(); if (args[1] !== '--force' || mode === 'create-and-cleanup-failure') fail();
  if (mode === 'slow-removal') await new Promise(resolve => setTimeout(resolve, 4000));
  if (mode === 'retry-removal' || mode === 'verification-slow-removal') {
    writeFileSync(${JSON.stringify(mode)}, mode === 'retry-removal' ? 'normal' : 'slow-removal');
    if (mode === 'retry-removal') fail();
    await new Promise(resolve => setTimeout(resolve, 10_000));
  }
  const names = args[2] === '--label'
    ? readdirSync(guests, { withFileTypes: true }).filter(entry => {
        if (!entry.isDirectory()) return false;
        const marker = join(guests, entry.name, '.fixture-labels');
        return existsSync(marker) && JSON.parse(readFileSync(marker, 'utf8')).includes(args[3]);
      }).map(entry => entry.name)
    : [args[2]];
  if (mode === 'label-no-match' && args[2] === '--label' && names.length === 0) {
    process.stderr.write('no sandboxes matched the given labels');
    process.exit(1);
  }
  for (const name of names) {
    rmSync(join(guests, name), { recursive: true, force: true });
    rmSync(join(guests, name + '.tree'), { force: true });
  }
} else { log(); fail(); }
`,
    { mode: 0o700 },
  );
  const config = {
    binary,
    home,
    stagingRoot,
    profiles,
  };
  const runtime = new MicrosandboxRuntime(config);
  return {
    config,
    runtime,
    withCredentials: (
      token: string,
      resolvePassword?: MicrosandboxConfig["gatewayPassword"],
    ) =>
      new MicrosandboxRuntime({
        ...config,
        gatewayHosts: ["api.openai.com"],
        ...(resolvePassword ? { gatewayPassword: resolvePassword } : {}),
        providers: [
          { host: "api.openai.com", secretEnv: "AGENT_BOOTSTRAP_TOKEN" },
        ],
        credentials: {
          async withAccessToken(consume) {
            if (token === "throw")
              throw new Error("fixture-credential-failure");
            return consume(token);
          },
        },
      }),
    home,
    stagingRoot,
    guests,
    setMode: (value: string) => writeFile(mode, value),
    async events(): Promise<Event[]> {
      const text = await readFile(log, "utf8").catch(() => "");
      return text.trim()
        ? text
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Event)
        : [];
    },
  };
}

async function assertCleanup(
  f: Awaited<ReturnType<typeof fixture>>,
  count = 1,
) {
  const events = await f.events();
  assert.equal(events.filter(({ args }) => args[0] === "stop").length, 0);
  assert.equal(events.filter(({ args }) => args[0] === "rm").length, count);
  for (const { args } of events.filter(({ args }) => args[0] === "rm"))
    assert.equal(args[1], "--force");
  assert.deepEqual(await readdir(f.stagingRoot), []);
  assert.deepEqual(await readdir(f.guests), []);
}

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (value: Uint8Array) => new TextDecoder().decode(value);

test("fake lifecycle uses a clean local backend, pinned cached image, copied workspace and bounded collection", async (t) => {
  const f = await fixture(t);
  const source = Buffer.from("original");
  const creating = f.runtime.create({
    files: [{ path: "input.txt", bytes: source }],
  });
  source.fill(0);
  const handle = await creating;
  const read = await f.runtime.exec(handle, {
    argv: ["fixture-cat", "input.txt"],
    timeoutMs: 1000,
  });
  assert.equal(read.status, "exited");
  assert.equal(read.exitCode, 0);
  assert.equal(text(read.stdout), "original");
  await f.runtime.exec(handle, {
    argv: ["fixture-write", "result.txt", "result"],
    timeoutMs: 1000,
  });
  const artifacts = await f.runtime.collect(handle, { paths: ["result.txt"] });
  assert.deepEqual(
    artifacts.files.map((file) => ({
      path: file.path,
      text: text(file.bytes),
    })),
    [{ path: "result.txt", text: "result" }],
  );
  const events = await f.events();
  for (const event of events) {
    assert.deepEqual(event.envKeys, ["MSB_BACKEND", "MSB_HOME", "PATH"]);
    assert.deepEqual(event.env, {
      PATH: "/usr/bin:/bin",
      MSB_HOME: f.home,
      MSB_BACKEND: "local",
    });
    assert.equal(
      event.args.some(
        (arg) =>
          arg.startsWith("--mount") ||
          arg.startsWith("--secret") ||
          arg === "--net-rule",
      ),
      false,
    );
  }
  const create = events.find(({ args }) => args[0] === "create");
  assert.ok(create);
  assert.equal(create.args[create.args.indexOf("--pull") + 1], "never");
  assert.ok(create.args.includes("--no-net"));
  assert.equal(create.args.at(-1), image);
  assert.ok(create.args.includes("--max-duration"));
  assert.deepEqual(create.stagedPaths, ["input.txt"]);
  assert.equal(create.stagedBytes, 8);
  assert.ok(create.workspace?.startsWith(f.stagingRoot + "/"));
  for (const { args } of events.filter(({ args }) => args[0] === "exec")) {
    assert.equal(args[args.indexOf("--workdir") + 1], "/workspace");
    assert.ok(args.includes("--no-stdin"));
    assert.ok(args.includes("--no-tty"));
  }
  await Promise.all([f.runtime.destroy(handle), f.runtime.destroy(handle)]);
  await f.runtime.destroy(handle);
  await assertCleanup(f);
});

test("readOnlyFiles stage regular files only under the /review mount", async (t) => {
  const f = await fixture(t);
  const target = join(f.home, "target");
  const link = join(f.home, "review.txt");
  await writeFile(target, "outside review");
  await symlink(target, link);
  for (const path of [link, "nested/../escape", "/review/absolute.txt"]) {
    await assert.rejects(
      f.runtime.create({ readOnlyFiles: [{ path, bytes: bytes("review") }] }),
      /invalid-input/,
    );
  }
  assert.deepEqual(await f.events(), []);

  let pathReads = 0;
  const handle = await f.runtime.create({
    readOnlyFiles: [
      {
        get path() {
          return pathReads++ === 0 ? "nested/review.txt" : "../escape";
        },
        bytes: bytes(target),
      },
    ],
  });
  try {
    const create = (await f.events()).find(({ args }) => args[0] === "create");
    assert.ok(create?.workspace);
    const staging = dirname(create.workspace);
    const review = join(staging, "review");
    assert.deepEqual(
      create.args.flatMap((arg, index) =>
        create.args[index - 1] === "--mount-dir" ? [arg] : [],
      ),
      [`${review}:/review:ro`],
    );
    assert.deepEqual((await readdir(staging)).sort(), ["review", "workspace"]);
    assert.deepEqual(await readdir(review), ["nested"]);
    assert.deepEqual(await readdir(join(review, "nested")), ["review.txt"]);
    const staged = join(review, "nested", "review.txt");
    assert.ok((await lstat(staged)).isFile());
    assert.equal(await readFile(staged, "utf8"), target);
    assert.ok((await lstat(link)).isSymbolicLink());
    assert.equal(await readFile(target, "utf8"), "outside review");
  } finally {
    await f.runtime.destroy(handle);
  }
  await assertCleanup(f);
});

test("standby Researcher stages managed settings and an empty review directory without host mounts", async (t) => {
  const f = await fixture(t);
  const managed = join(dirname(f.config.home), "managed.json");
  await writeFile(managed, "{}", { mode: 0o600 });
  const spec = {
    researcher: true,
    claude: true,
    maxLifetimeMs: RESEARCH_STANDBY_LIFETIME_MS,
    claudeManagedSettings: managed,
    claudeManagedSettingsDigest: createHash("sha256")
      .update("{}")
      .digest("hex"),
  } as const;
  await assert.rejects(
    f.runtime.create({
      ...spec,
      readOnlyFiles: [{ path: "question.json", bytes: bytes("{}") }],
    }),
    /invalid-input/,
  );
  await assert.rejects(
    f.runtime.create({ maxLifetimeMs: RESEARCH_STANDBY_LIFETIME_MS }),
    /invalid-input/,
  );
  const handle = await f.runtime.create(spec);
  try {
    const create = (await f.events()).find(({ args }) => args[0] === "create");
    assert.ok(create?.workspace);
    const duration = create.args[create.args.indexOf("--max-duration") + 1];
    assert.equal(duration, `${RESEARCH_STANDBY_LIFETIME_MS / 1000}s`);
    assert.ok(!create.args.includes("--mount-dir"));
    assert.ok(!create.args.includes("--mount-file"));
    const staging = dirname(create.workspace);
    const review = join(staging, "review");
    assert.ok(create.args.includes(`${review}:/review`));
    assert.ok(
      create.args.includes(
        `${join(staging, "claude-managed-settings.json")}:/tmp/claude-managed-settings.json`,
      ),
    );
    assert.deepEqual(await readdir(review), []);
  } finally {
    await f.runtime.destroy(handle);
  }
  await assertCleanup(f);
});

function researcherLauncher(
  f: Awaited<ReturnType<typeof fixture>>,
  id: string,
  stopAfterCreate = false,
): string[] {
  const spec = { researcher: true, claude: true };
  return [
    "-e",
    `
      import { MicrosandboxRuntime } from ${JSON.stringify(new URL("../src/microsandbox.ts", import.meta.url).href)};
      import { ProfileCatalog } from ${JSON.stringify(new URL("../src/sandbox-profiles.ts", import.meta.url).href)};
      const runtime = new MicrosandboxRuntime({
        ...${JSON.stringify({ binary: f.config.binary, home: f.home, stagingRoot: f.stagingRoot })},
        profiles: new ProfileCatalog({ base: { image: ${JSON.stringify(image)} } }),
      });
      const spec = ${JSON.stringify(spec)};
      await runtime.createBound({ ...spec, expectedNetRuleDigest: runtime.netRuleDigest(spec) }, ${JSON.stringify(id)});
      if (${stopAfterCreate}) process.kill(process.pid, "SIGKILL");
  `,
  ];
}

test("startup honors a live Researcher owner and reaps only a crashed create's exact label", async (t) => {
  const f = await fixture(t);
  const runtime = f.runtime;
  const restarted = new MicrosandboxRuntime(f.config);
  const spec = { researcher: true, claude: true } as const;
  const live = await runtime.create(spec);
  const orphanId = `bootstrap-${randomUUID()}`;
  try {
    assert.equal(await runtime.researcherAvailable(live), true);
    await f.setMode("listed-stopped");
    assert.equal(await runtime.researcherAvailable(live), false);
    await f.setMode("normal");
    await assert.rejects(restarted.reapResearcher("--all"), /invalid-input/);
    await assert.rejects(
      restarted.reapResearcher(live.id),
      /researcher-owner-live/,
    );

    const child = spawnSync(
      process.execPath,
      researcherLauncher(f, orphanId, true),
      { encoding: "utf8", timeout: 8000 },
    );
    assert.equal(child.signal, "SIGKILL", child.stderr);
    assert.deepEqual(
      (await readdir(f.guests)).sort(),
      [orphanId, live.id].sort(),
    );
    await restarted.reapResearcher(orphanId);
    await assert.rejects(
      lstat(join(f.home, `.agent-bootstrap-create-${orphanId}`)),
      { code: "ENOENT" },
    );
    assert.deepEqual(await readdir(f.guests), [live.id]);
    const events = await f.events();
    const orphanCreate = events.find(
      ({ args }) => args[0] === "create" && args.includes(orphanId),
    )!;
    const label = orphanCreate.args.find((arg) =>
      arg.startsWith("agent-bootstrap-create="),
    );
    assert.ok(label);
    assert.deepEqual(
      events.filter(({ args }) => args[0] === "rm").map(({ args }) => args),
      [["rm", "--force", "--label", label]],
    );
  } finally {
    await runtime.destroy(live);
  }
});

test("recovery keeps an in-flight create unresolved after the launcher dies", async (t) => {
  const f = await fixture(t);
  const live = await f.runtime.create({});
  const id = `bootstrap-${randomUUID()}`;
  await f.setMode("create-pending");
  const child = spawn(process.execPath, researcherLauncher(f, id), {
    stdio: "ignore",
  });
  const closed = once(child, "close");
  const waitUntil = async (ready: () => Promise<boolean>) => {
    const deadline = performance.now() + 6000;
    while (!(await ready())) {
      assert.ok(
        performance.now() < deadline,
        "backend fixture did not reach its next step",
      );
      await delay(10);
    }
  };
  try {
    await waitUntil(async () =>
      (await f.events()).some(
        ({ args }) => args[0] === "create" && args.includes(id),
      ),
    );
    child.kill("SIGKILL");
    await closed;
    const restarted = new MicrosandboxRuntime(f.config);
    await assert.rejects(
      restarted.reapResearcher(id),
      /researcher-create-uncertain/,
    );
    assert.deepEqual(await readdir(f.guests), [live.id]);
    await f.setMode("normal");
    await waitUntil(
      async () =>
        !!(await lstat(join(f.guests, id, ".fixture-labels")).catch(
          () => null,
        )),
    );
    await assert.rejects(
      restarted.reapResearcher(id),
      /researcher-create-uncertain/,
    );
    assert.deepEqual(await readdir(f.guests), [live.id]);
    const path = join(f.home, `.agent-bootstrap-create-${id}`);
    const record = JSON.parse(await readFile(path, "utf8"));
    record.recordedAt = Date.now() - RESEARCH_STANDBY_LIFETIME_MS - 1;
    await writeFile(path, JSON.stringify(record));
    await f.setMode("label-no-match");
    await restarted.reapResearcher(id);
    await assert.rejects(lstat(path), { code: "ENOENT" });
  } finally {
    child.kill("SIGKILL");
    await closed;
    await f.setMode("normal");
    await f.runtime.destroy(live);
  }
});

test("a timed-out create retains its name and reports cleanup as uncertain", async (t) => {
  const f = await fixture(t);
  await f.setMode("create-pending");
  const id = `bootstrap-${randomUUID()}`;
  const spec = {
    researcher: true,
    claude: true,
    researcherDeadline: performance.now() + 1500,
  } as const;
  const bound = {
    ...spec,
    expectedNetRuleDigest: f.runtime.netRuleDigest(spec),
  };
  await assert.rejects(f.runtime.createBound(bound, id), {
    code: "timed-out",
    sandboxId: id,
    cleanupFailed: true,
  });
  const events = await f.events();
  const create = events.find(({ args }) => args[0] === "create")!;
  assert.ok(create.args.includes(id));
  assert.deepEqual(events.at(-1)?.args, [
    "rm",
    "--force",
    "--label",
    create.args.find((arg) => arg.startsWith("agent-bootstrap-create=")),
  ]);
  await assert.rejects(
    new MicrosandboxRuntime(f.config).createBound(bound, id),
    /name-collision/,
  );
});

test("absent VMs are reconciled after a nonzero exact-label removal", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  await rm(join(f.guests, handle.id), { recursive: true });
  await f.setMode("label-no-match");
  await f.runtime.destroy(handle);
  await assert.rejects(f.runtime.create({}), {
    code: "backend-failure",
    cleanupFailed: false,
  });
  assert.deepEqual(
    (await readdir(f.home)).filter((file) =>
      file.startsWith(".agent-bootstrap-create-"),
    ),
    [],
  );
  assert.deepEqual(
    (await f.events()).slice(-3).map(({ args }) => args[0]),
    ["metrics", "rm", "list"],
  );
});

test("same-process Researcher orphans can be reconciled and expired EPERM owners stay live", async (t) => {
  const f = await fixture(t);
  const record = async (pid: number) => {
    const id = `bootstrap-${randomUUID()}`;
    const path = join(f.home, `.agent-bootstrap-create-${id}`);
    await writeFile(
      path,
      JSON.stringify({
        kind: "researcher",
        pid,
        label: `agent-bootstrap-create=${randomUUID()}`,
        created: true,
        recordedAt: Date.now() - RESEARCH_STANDBY_LIFETIME_MS - 1,
      }),
      { mode: 0o600 },
    );
    return { id, path };
  };
  const own = await record(process.pid);
  await f.runtime.reapResearcher(own.id);
  await assert.rejects(lstat(own.path), { code: "ENOENT" });
  const other = await record(23456);
  const originalKill = process.kill;
  t.mock.method(
    process,
    "kill",
    (pid: number, signal?: number | NodeJS.Signals) => {
      if (pid === 23456 && signal === 0)
        throw Object.assign(new Error("fixture EPERM"), { code: "EPERM" });
      return originalKill(pid, signal);
    },
  );
  await assert.rejects(
    f.runtime.reapResearcher(other.id),
    /researcher-owner-live/,
  );
  assert.ok(await lstat(other.path));
});

test("unsafe homes and owner records fail closed before a backend call", async (t) => {
  const f = await fixture(t);
  const id = `bootstrap-${randomUUID()}`;
  const path = join(f.home, `.agent-bootstrap-create-${id}`);
  for (const mode of [0o775, 0o757]) {
    await chmod(f.home, mode);
    await assert.rejects(f.runtime.create({}), /MSB_HOME.*chmod go-w/);
    await assert.rejects(f.runtime.reapResearcher(id), /MSB_HOME.*chmod go-w/);
  }
  await chmod(f.home, 0o755);
  const target = join(f.home, "canary");
  await writeFile(target, "private", { mode: 0o600 });
  await symlink(target, path);
  await assert.rejects(
    f.runtime.reapResearcher(id),
    /unsafe-microsandbox-owner-record/,
  );
  await rm(path);
  await link(target, path);
  await assert.rejects(
    f.runtime.reapResearcher(id),
    /unsafe-microsandbox-owner-record/,
  );
  await rm(path);
  await writeFile(path, "private", { mode: 0o644 });
  await assert.rejects(
    f.runtime.reapResearcher(id),
    /unsafe-microsandbox-owner-record/,
  );
  assert.deepEqual(await f.events(), []);
});

test("reservation staging sweep keeps fresh and live-owner directories", async (t) => {
  const f = await fixture(t);
  const unknown = await mkdtemp(join(f.home, ".agent-bootstrap-reserve-"));
  const old = await mkdtemp(
    join(f.home, ".agent-bootstrap-reserve-2147483647-"),
  );
  const live = await mkdtemp(
    join(f.home, `.agent-bootstrap-reserve-${process.pid}-`),
  );
  const fresh = await mkdtemp(join(f.home, ".agent-bootstrap-reserve-"));
  const past = new Date(Date.now() - 6 * 60_000);
  for (const path of [old, live, unknown]) await utimes(path, past, past);
  const handle = await f.runtime.create({});
  try {
    assert.deepEqual(
      (await readdir(f.home))
        .filter((name) => name.startsWith(".agent-bootstrap-reserve-"))
        .sort(),
      [live, fresh].map((path) => path.slice(f.home.length + 1)).sort(),
    );
  } finally {
    await f.runtime.destroy(handle);
  }
});

test("Researcher recovery sweeps a crashed publisher's stale hard link before reading its owner", async (t) => {
  const f = await fixture(t);
  await chmod(f.home, 0o755);
  const id = `bootstrap-${randomUUID()}`;
  const pid = 2147483647;
  const label = `agent-bootstrap-create=${randomUUID()}`;
  const path = join(f.home, `.agent-bootstrap-create-${id}`);
  const stage = await mkdtemp(join(f.home, `.agent-bootstrap-reserve-${pid}-`));
  const stagedOwner = join(stage, "owner");
  const past = new Date(Date.now() - RESEARCH_STANDBY_LIFETIME_MS - 1);
  await writeFile(
    stagedOwner,
    JSON.stringify({
      kind: "researcher",
      pid,
      label,
      created: false,
      recordedAt: past.getTime(),
    }),
    { mode: 0o600 },
  );
  await link(stagedOwner, path);
  await utimes(stage, past, past);
  assert.equal((await lstat(path)).nlink, 2);
  await mkdir(join(f.guests, id));
  await writeFile(
    join(f.guests, id, ".fixture-labels"),
    JSON.stringify([label]),
  );

  await f.runtime.reapResearcher(id);

  await assert.rejects(lstat(stage), { code: "ENOENT" });
  await assert.rejects(lstat(path), { code: "ENOENT" });
  assert.deepEqual(await readdir(f.guests), []);
  assert.deepEqual(
    (await f.events()).map(({ args }) => args),
    [
      ["rm", "--force", "--label", label],
      ["list", "--format", "json"],
    ],
  );
});

test("a legacy Researcher reservation stays fenced without owner evidence", async (t) => {
  const f = await fixture(t);
  const id = `bootstrap-${randomUUID()}`;
  await mkdir(join(f.home, `.agent-bootstrap-create-${id}`), { mode: 0o700 });
  await assert.rejects(
    f.runtime.reapResearcher(id),
    /researcher-legacy-reservation/,
  );
  assert.deepEqual(await f.events(), []);
});

test("Researcher recovery removes an older launcher's VM by its legacy label only", async (t) => {
  const f = await fixture(t);
  const other = await f.runtime.create({});
  const id = `bootstrap-${randomUUID()}`;
  try {
    // An older launcher left a labelled VM and no owner record.
    await mkdir(join(f.guests, id));
    await writeFile(
      join(f.guests, id, ".fixture-labels"),
      JSON.stringify([`agent-bootstrap-researcher=${id}`]),
    );
    await f.runtime.reapResearcher(id);
    assert.deepEqual(await readdir(f.guests), [other.id]);
    assert.deepEqual(
      (await f.events())
        .filter(({ args }) => args[0] === "rm")
        .map(({ args }) => args),
      [["rm", "--force", "--label", `agent-bootstrap-researcher=${id}`]],
    );
  } finally {
    await f.runtime.destroy(other);
  }
});

test("Researcher recovery fences a delayed create before reconciling an absent VM", async (t) => {
  const f = await fixture(t);
  const id = `bootstrap-${randomUUID()}`;
  await f.runtime.reapResearcher(id);
  const spec = { researcher: true, claude: true } as const;
  await assert.rejects(
    f.runtime.createBound(
      { ...spec, expectedNetRuleDigest: f.runtime.netRuleDigest(spec) },
      id,
    ),
    /name-collision/,
  );
  assert.deepEqual(
    (await f.events()).map(({ args }) => args[0]),
    ["list"],
  );
});

test("invalid paths and workspace bounds reject before backend invocation", async (t) => {
  const f = await fixture(t);
  for (const path of [
    "../escape",
    "/absolute",
    "nested/../escape",
    "nested\\escape",
    "file:alias",
    ".",
    "a//b",
  ]) {
    await assert.rejects(
      f.runtime.create({ files: [{ path, bytes: bytes("data") }] }),
      /invalid-input/,
    );
  }
  await assert.rejects(
    f.runtime.create({
      files: [
        {
          path: "big",
          bytes: new Uint8Array(MICROSANDBOX_LIMITS.fileBytes + 1),
        },
      ],
    }),
    /invalid-input/,
  );
  await assert.rejects(
    f.runtime.create({
      files: Array.from({ length: 5 }, (_, index) => ({
        path: `part-${index}`,
        bytes: new Uint8Array(MICROSANDBOX_LIMITS.fileBytes),
      })),
    }),
    /invalid-input/,
  );
  await assert.rejects(
    f.runtime.create({
      files: Array.from(
        { length: MICROSANDBOX_LIMITS.files + 1 },
        (_, index) => ({ path: `file-${index}`, bytes: bytes("") }),
      ),
    }),
    /invalid-input/,
  );
  assert.deepEqual(await f.events(), []);
});

test("adapter rejects mutable images and incompatible backend versions", async (t) => {
  const f = await fixture(t);
  const config = {
    binary: "/fixture/msb",
    home: f.home,
    stagingRoot: f.stagingRoot,
    profiles,
  };
  assert.throws(
    () =>
      new MicrosandboxRuntime({
        ...config,
        profiles: { base: { image } } as unknown as ProfileCatalog,
      }),
    /invalid-input/,
  );
  assert.throws(
    () => new MicrosandboxRuntime({ ...config, binary: "msb" }),
    /invalid-input/,
  );
  await f.setMode("wrong-version");
  await assert.rejects(f.runtime.create({}), /unsupported-version/);
  assert.deepEqual(
    (await f.events()).map(({ args }) => args),
    [["--version"]],
  );
});

test("partial create failure cleans backend and staging without exposing diagnostics", async (t) => {
  const f = await fixture(t);
  await f.setMode("partial-create-failure");
  await assert.rejects(f.runtime.create({}), (error) => {
    assert.ok(error instanceof SandboxRuntimeError);
    assert.equal(error.cleanupFailed, false);
    assert.equal(error.message.includes(diagnostic), false);
    assert.equal(String(error.stack).includes(f.home), false);
    return true;
  });
  await assertCleanup(f);
});

test("cleanup failures remain explicit while backend diagnostics remain sanitized", async (t) => {
  const f = await fixture(t);
  await f.setMode("create-and-cleanup-failure");
  await assert.rejects(f.runtime.create({}), (error) => {
    assert.ok(error instanceof SandboxRuntimeError);
    assert.equal(error.cleanupFailed, true);
    assert.match(error.sandboxId ?? "", /^bootstrap-[0-9a-f-]+$/);
    assert.equal(JSON.stringify(error).includes(diagnostic), false);
    assert.equal(error.message.includes(diagnostic), false);
    return true;
  });
  assert.deepEqual(await readdir(f.stagingRoot), []);
});

test("destroy can retry forced removal after failure and rejects further exec", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  await f.setMode("create-and-cleanup-failure");
  await assert.rejects(f.runtime.destroy(handle), /cleanup-failed/);
  await assert.rejects(
    f.runtime.exec(handle, { argv: ["fixture-sleep"], timeoutMs: 1_000 }),
    /unknown-handle/,
  );
  await f.setMode("normal");
  await f.runtime.destroy(handle);
  await assertCleanup(f, 2);
});

test("nonzero guest command triggers cleanup and preserves guest exit status", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  const result = await f.runtime.exec(handle, {
    argv: ["fixture-fail"],
    timeoutMs: 1000,
  });
  assert.equal(result.status, "exited");
  assert.equal(result.exitCode, 7);
  assert.equal(text(result.stderr), "synthetic guest failure");
  await assertCleanup(f);
  await assert.rejects(
    f.runtime.exec(handle, {
      argv: ["fixture-cat", "missing"],
      timeoutMs: 1000,
    }),
    /unknown-handle/,
  );
});

test("exec forwards bounded stdin bytes and closes the pipe only when input is supplied", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  const command = { argv: ["fixture-stdin"], timeoutMs: 1000 };
  const input = Uint8Array.from(
    { length: SANDBOX_COMMAND_INPUT_LIMIT },
    (_, index) => index % 256,
  );
  try {
    await assert.rejects(
      f.runtime.exec(handle, {
        ...command,
        input: new Uint8Array(SANDBOX_COMMAND_INPUT_LIMIT + 1),
      }),
      /invalid-input/,
    );
    const withoutInput = await f.runtime.exec(handle, command);
    const withInput = await f.runtime.exec(handle, { ...command, input });
    const withEmptyInput = await f.runtime.exec(handle, {
      ...command,
      input: new Uint8Array(),
    });
    assert.equal(text(withoutInput.stdout), "stdin disabled");
    assert.deepEqual(withInput.stdout, Buffer.from(input));
    assert.equal(withEmptyInput.stdout.byteLength, 0);
    for (const result of [withoutInput, withInput, withEmptyInput])
      assert.equal(result.exitCode, 0);
    const execs = (await f.events()).filter(({ args }) => args[0] === "exec");
    assert.deepEqual(
      execs.map(({ args }) => args.includes("--no-stdin")),
      [true, false, false],
    );
    assert.deepEqual(
      execs[0]!.args.filter((arg) => arg !== "--no-stdin"),
      execs[1]!.args,
    );
    assert.deepEqual(execs[1]!.args, execs[2]!.args);
  } finally {
    await f.runtime.destroy(handle);
  }
});

test("WorkSession uses exec pipes and capture failure leaves the Worker result intact", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  try {
    const restore = Buffer.alloc(SANDBOX_COMMAND_INPUT_LIMIT + 1, 120);
    const command = {
      argv: ["fixture-stdin"],
      timeoutMs: 1000,
      workSession: { restore, capture: "fixture-work-session" },
    };
    await assert.rejects(
      f.runtime.exec(handle, { ...command, input: Buffer.alloc(1) }),
      /invalid-input/,
    );
    await assert.rejects(
      f.runtime.exec(handle, {
        ...command,
        workSession: {
          ...command.workSession,
          restore: Buffer.alloc(WORK_SESSION_MAX_BYTES + 1),
        },
      }),
      /invalid-input/,
    );
    for (const [mode, reason] of [
      ["normal", "session-state-missing"],
      ["work-session-fail", undefined],
      ["work-session-oversize", "session-state-too-large"],
    ] as const) {
      await f.setMode(mode);
      const result = await f.runtime.exec(handle, command);
      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.stdout, restore);
      assert.equal(
        result.workSession && Buffer.from(result.workSession).toString(),
        reason && reason + "\n",
      );
    }
    const accepted = await f.runtime.exec(handle, {
      ...command,
      workSession: {
        ...command.workSession,
        captureWhen(stdout) {
          assert.deepEqual(stdout, restore);
          return false;
        },
      },
    });
    assert.equal(accepted.exitCode, 0);
    assert.equal(accepted.workSession, undefined);
    const events = await f.events();
    const create = events.find(({ args }) => args[0] === "create");
    assert.ok(create);
    assert.ok(!create.args.some((arg) => arg.startsWith("--mount")));
    const execs = events.filter(({ args }) => args[0] === "exec");
    for (const { args } of execs.filter(
      ({ args }) => args.at(-1) === "fixture-work-session",
    )) {
      const wrapper = args.at(-3)!;
      const kill = wrapper.indexOf("kill -KILL");
      assert.ok(kill >= 0 && kill < wrapper.indexOf('exec /bin/sh -ec "$1"'));
      assert.match(wrapper, /\^Uid:.*1000/);
    }
    assert.deepEqual(
      execs.map(({ args }) => args.includes("--no-stdin")),
      [false, true, false, true, false, true, false],
    );
  } finally {
    await f.runtime.destroy(handle);
  }
});

test("nonzero exec captures a WorkSession only when the host opts in", async (t) => {
  // Use the OS temporary directory so this fixture does not need repo-local state.
  const f = await fixture(t, await realpath(tmpdir()));
  for (const capture of [false, true]) {
    const handle = await f.runtime.create({});
    try {
      const result = await f.runtime.exec(handle, {
        argv: ["fixture-fail"],
        timeoutMs: 1000,
        workSession: {
          capture: "fixture-work-session",
          captureOnNonzeroExit(stdout) {
            assert.equal(stdout.byteLength, 0);
            return capture;
          },
        },
      });
      assert.equal(result.exitCode, 7);
      assert.equal(
        result.workSession && text(result.workSession),
        capture ? "session-state-missing\n" : undefined,
      );
    } finally {
      await f.runtime.destroy(handle);
    }
  }
  await assertCleanup(f, 2);
});

test("command timeout terminates its subprocess and cleans the sandbox", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  const result = await f.runtime.exec(handle, {
    argv: ["fixture-sleep"],
    timeoutMs: 100,
  });
  assert.equal(result.status, "timed-out");
  assert.equal(result.exitCode, null);
  await assertCleanup(f);
});

for (const command of ["fixture-held-pipes", "fixture-exited-with-pipes"]) {
  test(`command timeout returns while a descendant holds the backend pipes (${command})`, async (t) => {
    const f = await fixture(t);
    const handle = await f.runtime.create({});
    const started = performance.now();
    const result = await f.runtime.exec(handle, {
      argv: [command],
      timeoutMs: 300,
    });
    const elapsed = performance.now() - started;
    assert.equal(result.status, "timed-out");
    assert.equal(text(result.stdout), "pipe is open\n");
    assert.ok(elapsed < 2000, `Timed-out exec took ${elapsed} ms`);
    const pid = (await f.events()).find(({ args }) =>
      args.includes(command),
    )!.pid!;
    const killDeadline = performance.now() + 500;
    while (true) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
        break;
      }
      assert.ok(
        performance.now() < killDeadline,
        "Fixture msb exec survived timeout",
      );
      await delay(5);
    }
    await assertCleanup(f);
  });
}

for (const mode of ["slow-removal", "retry-removal"]) {
  test(`Worker timeout cleans up with the normal removal budget (${mode})`, async (t) => {
    const f = await fixture(t);
    const handle = await f.runtime.create({});
    await f.setMode(mode);
    const result = await f.runtime.exec(handle, {
      argv: ["fixture-sleep"],
      timeoutMs: 100,
    });
    assert.equal(result.status, "timed-out");
    await assertCleanup(f, mode === "slow-removal" ? 1 : 2);
  });
}

test(
  "Verification retries removal with the normal budget after the short deadline",
  { timeout: 12_000 },
  async (t) => {
    const f = await fixture(t);
    const handle = await f.runtime.create({ verification: true });
    const result = await f.runtime.exec(handle, {
      argv: ["fixture-sleep"],
      timeoutMs: 100,
    });
    assert.equal(result.status, "timed-out");
    await f.setMode("verification-slow-removal");
    const started = performance.now();
    await f.runtime.destroy(handle);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 11_000, `Sandbox removal took ${elapsed} ms`);
    await assertCleanup(f, 2);
  },
);

test("Verification timeout leaves only the fixed tail collection available before removal", async (t) => {
  const f = await fixture(t);
  const handle = await createBound(f.runtime, { verification: true });
  const command = { argv: ["fixture-sleep"], timeoutMs: 100 };
  assert.equal((await f.runtime.exec(handle, command)).status, "timed-out");
  await assert.rejects(f.runtime.exec(handle, command), /unknown-handle/);
  await assert.rejects(
    f.runtime.collect(handle, { tree: true }),
    /unknown-handle/,
  );
  const disguisedTree = Object.assign(
    Object.create({ verificationTail: true }),
    {
      tree: true,
    },
  );
  await assert.rejects(
    f.runtime.collect(handle, disguisedTree),
    /unknown-handle/,
  );
  assert.equal(
    (await f.events()).some(({ args }) => args[0] === "rm"),
    false,
  );
  await f.setMode("verification-timeout-tail");
  assert.deepEqual(
    (await f.runtime.collect(handle, { verificationTail: true })).files,
    [
      {
        path: VERIFICATION_TAIL_PATH,
        bytes: Buffer.alloc(VERIFICATION_TAIL_LIMIT, "t"),
      },
    ],
  );
  const execs = (await f.events()).filter(({ args }) => args[0] === "exec");
  assert.equal(execs.length, 3);
  const args = execs[2]!.args;
  assert.ok(!args.includes("--user"));
  assert.equal(args[args.indexOf("--timeout") + 1], "5s");
  // Exercise the fixed shell command against local fixture files only.
  const tail = join(f.guests, handle.id, "tail");
  const script = args
    .at(-1)!
    .replace(VERIFICATION_TAIL_PATH, '"$FIXTURE_TAIL"');
  const readTail = (setup = "") => {
    const result = spawnSync("/bin/sh", ["-ec", setup + script], {
      env: { PATH: "/usr/bin:/bin", FIXTURE_TAIL: tail },
      timeout: 1000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, text(result.stderr));
    return result.stdout;
  };
  const lastBytes = Buffer.alloc(VERIFICATION_TAIL_LIMIT, 0xff);
  await writeFile(
    `${tail}.full`,
    Buffer.concat([Buffer.from("discard"), lastBytes]),
  );
  await writeFile(tail, "finished tail");
  assert.deepEqual(
    readTail(),
    Buffer.concat([Buffer.from("\0T"), lastBytes.subarray(2)]),
  );
  await writeFile(
    `${tail}.full`,
    `setup\nError: timeout context\n${"pending work\n".repeat(1700)}still running\n`,
  );
  const excerpt = readTail();
  assert.ok(excerpt.byteLength <= VERIFICATION_TAIL_LIMIT);
  assert.match(
    text(excerpt),
    /^\0E== failure excerpt ==\nsetup\nError: timeout context\n/,
  );
  assert.match(
    text(excerpt),
    /== tail ==\npending work\n[\s\S]*still running\n$/,
  );
  assert.equal(
    text(
      readTail(
        'timeout() { [ "$1" = 2 ] && [ -f "${FIXTURE_TAIL%/*}/snapshot" ] || exit 99; touch "$FIXTURE_TAIL.snapshotted"; printf "partial"; return 124; }; ',
      ),
    ),
    "\0T" +
      text(
        (await readFile(`${tail}.full`)).subarray(
          -(VERIFICATION_TAIL_LIMIT - 2),
        ),
      ),
  );
  assert.ok((await lstat(`${tail}.snapshotted`)).isFile());
  assert.equal(
    await lstat(join(dirname(tail), "snapshot")).catch(() => null),
    null,
  );
  await rm(`${tail}.full`);
  await writeFile(tail, excerpt);
  assert.deepEqual(
    readTail('timeout() { touch "$FIXTURE_TAIL.parsed"; return 124; }; '),
    excerpt,
  );
  assert.equal(await lstat(`${tail}.parsed`).catch(() => null), null);
  await writeFile(`${tail}.replacement`, "replacement");
  assert.equal(
    text(
      readTail(
        'tail() { mv "$FIXTURE_TAIL.replacement" "$FIXTURE_TAIL"; command tail "$@"; }; ',
      ),
    ),
    text(excerpt),
  );
  await f.setMode("verification-timeout-tail-stalled");
  assert.deepEqual(
    (await f.runtime.collect(handle, { verificationTail: true })).files,
    [
      {
        path: VERIFICATION_TAIL_PATH,
        bytes: Buffer.alloc(VERIFICATION_TAIL_LIMIT, "t"),
      },
    ],
  );
  await f.runtime.destroy(handle);
  await assertCleanup(f);
});

test("active cancellation cleans the sandbox and concurrent operations fail closed while busy", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  const controller = new AbortController();
  const pending = f.runtime.exec(handle, {
    argv: ["fixture-sleep"],
    timeoutMs: 5000,
    signal: controller.signal,
  });
  await assert.rejects(f.runtime.collect(handle, { paths: [] }), /busy/);
  await assert.rejects(f.runtime.destroy(handle), /busy/);
  const deadline = Date.now() + 2000;
  while (!(await f.events()).some(({ args }) => args[0] === "exec")) {
    assert.ok(Date.now() < deadline, "Fixture command did not start");
    await delay(5);
  }
  controller.abort();
  const result = await pending;
  assert.equal(result.status, "cancelled");
  await assertCleanup(f);
});

test("output overflow fails safely and destroys the sandbox", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  await assert.rejects(
    f.runtime.exec(handle, { argv: ["fixture-output-limit"], timeoutMs: 1000 }),
    /output-limit/,
  );
  await assertCleanup(f);
});

test("collection rejects traversal before invocation and rejects oversized response with cleanup", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({
    files: [{ path: "input.txt", bytes: bytes("data") }],
  });
  await assert.rejects(
    f.runtime.collect(handle, { paths: ["../outside"] }),
    /invalid-input/,
  );
  assert.equal(
    (await f.events()).filter(({ args }) => args[0] === "exec").length,
    0,
  );
  await f.setMode("oversized-collection");
  await assert.rejects(
    f.runtime.collect(handle, { paths: ["input.txt"] }),
    /collection/,
  );
  await assertCleanup(f);
});

test("Verification adapter refuses tools and host channels before invoking the backend", async (t) => {
  const f = await fixture(t);
  const extras: Partial<SandboxSpec>[] = [
    { tools: [] },
    { claude: true },
    { claudeSecretSocket: "/fixture/secret.sock" },
    { claudeManagedSettings: "/fixture/settings.json" },
    { mounts: [] },
    { hostTcpPort: 4242 },
  ];
  for (const extra of extras) {
    await assert.rejects(
      f.runtime.create({ verification: true, ...extra }),
      { code: "invalid-input" },
      Object.keys(extra).join(", "),
    );
  }
  assert.deepEqual(await f.events(), []);
});

test("Verification adapter allows one hour and collects a bounded diagnostic", async (t) => {
  const f = await fixture(t);
  const timeoutMs = VERIFICATION_TIMEOUT_LIMIT_MS;
  const maxLifetimeMs = timeoutMs + VERIFICATION_LIFETIME_GRACE_MS;
  await assert.rejects(f.runtime.create({ maxLifetimeMs }), /invalid-input/);
  const ordinary = await f.runtime.create({});
  const command = {
    argv: ["fixture-write", "result.txt", "fixture"],
    timeoutMs,
  };
  await assert.rejects(f.runtime.exec(ordinary, command), /invalid-input/);
  await assert.rejects(
    f.runtime.collect(ordinary, { verificationTail: true }),
    /invalid-input/,
  );
  await f.runtime.destroy(ordinary);
  const handle = await createBound(f.runtime, {
    verification: true,
    maxLifetimeMs,
  });
  await assert.rejects(
    f.runtime.exec(handle, { ...command, timeoutMs: timeoutMs + 1 }),
    /invalid-input/,
  );
  const extraKeys = { verificationTail: true, paths: [] } as const;
  await assert.rejects(f.runtime.collect(handle, extraKeys), {
    code: "invalid-input",
  });
  const pending = f.runtime.exec(handle, command);
  await assert.rejects(f.runtime.collect(handle, { verificationTail: true }), {
    code: "busy",
  });
  assert.equal((await pending).exitCode, 0);
  await f.setMode("verification-tail");
  let treeProbes = 0;
  const tailRequest = new Proxy({ verificationTail: true } as const, {
    has(target, key) {
      return key === "tree" ? treeProbes++ > 0 : Reflect.has(target, key);
    },
  });
  assert.deepEqual((await f.runtime.collect(handle, tailRequest)).files, [
    {
      path: VERIFICATION_TAIL_PATH,
      bytes: Buffer.alloc(VERIFICATION_TAIL_LIMIT, "v"),
    },
  ]);
  await f.setMode("message-swapped");
  assert.equal(treeProbes, 1);
  assert.deepEqual(
    (await f.runtime.collect(handle, { verificationTail: true })).files,
    [],
  );
  const events = await f.events();
  assert.ok(
    events.some(
      ({ args }) =>
        args[0] === "create" &&
        args[args.indexOf("--max-duration") + 1] === "3750s",
    ),
  );
  const exec = events.find(({ args }) => args.includes("fixture-write"))!.args;
  assert.equal(exec[exec.indexOf("--timeout") + 1], "3602s");
  await f.runtime.destroy(handle);
  await assertCleanup(f, 2);
});

test("Task execution sandboxes allow the Task ceiling while other sandboxes keep model-role limits", async (t) => {
  const f = await fixture(t);
  assert.equal(MICROSANDBOX_LIMITS.commandTimeoutMs, 900_000);
  assert.equal(MICROSANDBOX_LIMITS.maxLifetimeMs, 1_200_000);
  assert.equal(MICROSANDBOX_LIMITS.taskCommandTimeoutMs, 3_600_000);
  const maxLifetimeMs = TASK_EXECUTION_LIMIT_MS + TASK_LIFETIME_GRACE_MS;
  assert.equal(MICROSANDBOX_LIMITS.taskMaxLifetimeMs, maxLifetimeMs);
  await assert.rejects(f.runtime.create({ maxLifetimeMs }), /invalid-input/);
  for (const spec of [
    { taskExecution: true, maxLifetimeMs: maxLifetimeMs + 1 },
    { taskExecution: false },
    { taskExecution: true, verification: true },
    { taskExecution: true, debugMounts: [] },
    {
      taskExecution: true,
      interactive: { socketPath: "/fixture/interactive.sock" },
    },
  ])
    await assert.rejects(
      f.runtime.create(spec as unknown as SandboxSpec),
      { code: "invalid-input" },
      JSON.stringify(spec),
    );
  const ordinary = await f.runtime.create({});
  const command = {
    argv: ["fixture-write", "result.txt", "fixture"],
    timeoutMs: MICROSANDBOX_LIMITS.commandTimeoutMs + 1,
  };
  await assert.rejects(f.runtime.exec(ordinary, command), /invalid-input/);
  await f.runtime.destroy(ordinary);
  const handle = await f.runtime.create({ taskExecution: true, maxLifetimeMs });
  await assert.rejects(
    f.runtime.exec(handle, {
      ...command,
      timeoutMs: TASK_EXECUTION_LIMIT_MS + 1,
    }),
    /invalid-input/,
  );
  const result = await f.runtime.exec(handle, {
    ...command,
    timeoutMs: TASK_EXECUTION_LIMIT_MS,
  });
  assert.equal(result.exitCode, 0);
  const events = await f.events();
  assert.ok(
    events.some(
      ({ args }) =>
        args[0] === "create" &&
        args[args.indexOf("--max-duration") + 1] === "3900s",
    ),
  );
  const exec = events.find(({ args }) => args.includes("fixture-write"))!.args;
  assert.equal(exec[exec.indexOf("--timeout") + 1], "3602s");
  // A streamed session keeps the model-role command limit.
  await assert.rejects(
    f.runtime.openSession!(handle, {
      argv: ["fixture-session"],
      timeoutMs: MICROSANDBOX_LIMITS.commandTimeoutMs + 1,
    }),
    /invalid-input/,
  );
  await f.runtime.destroy(handle);
  await assertCleanup(f, 2);
});

test("a Task execution timeout still terminates and cleans the sandbox", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({
    taskExecution: true,
    maxLifetimeMs: 1_000_000,
  });
  const result = await f.runtime.exec(handle, {
    argv: ["fixture-sleep"],
    timeoutMs: 100,
  });
  assert.equal(result.status, "timed-out");
  assert.equal(result.exitCode, null);
  await assertCleanup(f);
});

test("two concurrent fake sandboxes have distinct copies with no cross-worker writes", async (t) => {
  const f = await fixture(t);
  const [first, second] = await Promise.all([
    f.runtime.create({ files: [{ path: "input.txt", bytes: bytes("one") }] }),
    f.runtime.create({ files: [{ path: "input.txt", bytes: bytes("two") }] }),
  ]);
  assert.notEqual(first.id, second.id);
  await f.runtime.exec(first, {
    argv: ["fixture-write", "input.txt", "changed"],
    timeoutMs: 1000,
  });
  const results = await Promise.all(
    [first, second].map((handle) =>
      f.runtime.exec(handle, {
        argv: ["fixture-cat", "input.txt"],
        timeoutMs: 1000,
      }),
    ),
  );
  assert.deepEqual(
    results.map((result) => text(result.stdout)),
    ["changed", "two"],
  );
  const copies = (await f.events())
    .filter(({ args }) => args[0] === "create")
    .map((event) => event.workspace);
  assert.equal(new Set(copies).size, 2);
  await Promise.all([f.runtime.destroy(first), f.runtime.destroy(second)]);
  await assertCleanup(f, 2);
});

test("tools reach the offline backend after a host digest check, and direct ports are refused", async (t) => {
  const f = await fixture(t);
  const tool = join(f.home, "..", "tool.bin");
  await writeFile(tool, "fixture tool");
  const { createHash } = await import("node:crypto");
  const sha256 = createHash("sha256").update("fixture tool").digest("hex");
  const handle = await f.runtime.create({
    tools: [{ hostPath: tool, guestPath: "/tmp/tool", sha256 }],
  });
  const create = (await f.events()).find(({ args }) => args[0] === "create");
  assert.ok(create);
  const args = create.args.join(" ");
  assert.match(args, /--no-net /);
  assert.ok(!create.args.includes("--net-rule"));
  // The backend copies the verified staging copy, not the caller's path.
  const copy = create.args[create.args.indexOf("--copy-file") + 1] ?? "";
  assert.ok(copy.startsWith(f.stagingRoot) && copy.endsWith(":/tmp/tool"));
  assert.ok(!create.args.includes(`${tool}:/tmp/tool`));
  await f.runtime.destroy(handle);
  const before = (await f.events()).length;
  await assert.rejects(
    f.runtime.create({
      tools: [
        { hostPath: tool, guestPath: "/tmp/tool", sha256: "0".repeat(64) },
      ],
    }),
    (error: SandboxRuntimeError) => error.code === "tool-digest",
  );
  const { symlink } = await import("node:fs/promises");
  const link = join(f.home, "..", "tool.link");
  await symlink(tool, link);
  await assert.rejects(
    f.runtime.create({
      tools: [{ hostPath: link, guestPath: "/tmp/tool", sha256 }],
    }),
    (error: SandboxRuntimeError) => error.code === "tool-digest",
  );
  for (const tools of [
    [{ hostPath: tool, guestPath: "/etc/tool", sha256 }],
    [{ hostPath: "relative", guestPath: "/tmp/tool", sha256 }],
    [{ hostPath: `${tool}:x`, guestPath: "/tmp/tool", sha256 }],
    [
      { hostPath: tool, guestPath: "/tmp/tool", sha256 },
      { hostPath: tool, guestPath: "/tmp/tool", sha256 },
    ],
  ])
    await assert.rejects(
      f.runtime.create({ tools }),
      (error: SandboxRuntimeError) => error.code === "invalid-input",
    );
  await assert.rejects(
    f.runtime.create({ hostTcpPort: 4242 }),
    (error: SandboxRuntimeError) => error.code === "invalid-input",
  );
  // Only the version probe for the digest mismatch reached the backend.
  assert.equal(
    (await f.events()).slice(before).filter(({ args }) => args[0] === "create")
      .length,
    0,
  );
});

test("a session streams bounded lines, holds the handle busy and stops on close", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  const session = await f.runtime.openSession(handle, {
    argv: ["fixture-echo"],
    timeoutMs: 5000,
  });
  await assert.rejects(
    f.runtime.exec(handle, { argv: ["fixture-cat", "x"], timeoutMs: 1000 }),
    (error: SandboxRuntimeError) => error.code === "busy",
  );
  session.send("one");
  session.send("two");
  const seen: string[] = [];
  for await (const line of session.lines) {
    seen.push(line);
    if (seen.length === 2) session.close();
  }
  assert.deepEqual(seen, ["echo:one", "echo:two"]);
  assert.equal(await session.finished, "cancelled");
  const streamed = (await f.events()).find(
    ({ args }) => args[0] === "exec" && args.includes("--stream"),
  );
  assert.ok(streamed);
  await f.runtime.destroy(handle);
  await assertCleanup(f);

  const long = await f.runtime.create({});
  const flood = await f.runtime.openSession(long, {
    argv: ["fixture-long-line"],
    timeoutMs: 5000,
  });
  await assert.rejects(
    (async () => {
      for await (const _line of flood.lines);
    })(),
    /limit/,
  );
  flood.close();
  await flood.finished;
  await f.runtime.destroy(long);
});

test("provider egress passes the credential only to the create process", async (t) => {
  const f = await fixture(t);
  const token = "fixture-provider-token-value";
  const runtime = f.withCredentials(token, () => gatewayPassword);
  const env = "AGENT_BOOTSTRAP_TOKEN";
  const provider = { host: "api.openai.com", secretEnv: env };
  for (const spec of [{ provider }, { provider, egressGateway: gateway }])
    await assert.rejects(runtime.create(spec), /invalid-input/);
  assert.deepEqual(await f.events(), []);
  const handle = await createBound(runtime, {
    provider,
    egressGateway: gateway,
  });
  await runtime
    .exec(handle, { argv: ["fixture-cat", "missing"], timeoutMs: 1000 })
    .catch(() => {});
  const events = await f.events();
  const create = events.find(({ args }) => args[0] === "create");
  assert.ok(create);
  assert.match(
    create.args.join(" "),
    /--proxy socks5:\/\/127\.0\.0\.1:18190 .* --tls-intercept --secret AGENT_BOOTSTRAP_TOKEN:headers=authorization@api\.openai\.com --secret-violation-action block /,
  );
  assert.ok(create.envKeys.includes(env));
  for (const event of events.filter(({ args }) => args[0] !== "create"))
    assert.ok(!event.envKeys.includes(env));
  assert.doesNotMatch(JSON.stringify(events), /fixture-provider-token-value/);
  await runtime.destroy(handle).catch(() => {});
  // Without credentials and a host allowlist, provider egress is refused.
  await assert.rejects(
    f.runtime.create({ provider }),
    (error: SandboxRuntimeError) => error.code === "invalid-input",
  );
  // A failing credential provider stops create with a fixed diagnostic.
  await assert.rejects(
    createBound(
      f.withCredentials("throw", () => gatewayPassword),
      { provider, egressGateway: gateway },
    ),
    (error: Error) =>
      error instanceof SandboxRuntimeError &&
      !error.message.includes("fixture-credential-failure"),
  );
  for (const bad of [
    { host: "api.openai.com:443", secretEnv: env },
    { host: "localhost", secretEnv: env },
    { host: "metadata.internal", secretEnv: env },
    { host: "chatgpt.com", secretEnv: env },
    { host: "api.openai.com", secretEnv: "PATH" },
    { host: "api.openai.com", secretEnv: "HTTPS_PROXY" },
    { host: "api.openai.com", secretEnv: "AGENT_BOOTSTRAP_" },
    { host: "api.openai.com", secretEnv: "agent_bootstrap_token" },
  ])
    await assert.rejects(
      createBound(runtime, { provider: bad, egressGateway: gateway }),
      (error: SandboxRuntimeError) => error.code === "invalid-input",
    );
  await assert.rejects(
    runtime.create({ provider, hostTcpPort: 4242 }),
    (error: SandboxRuntimeError) => error.code === "invalid-input",
  );
  // A spec cannot rebind the configured credential to another header, port
  // or upstream CA for the same host.
  for (const rebind of [
    { ...provider, header: "x-api-key" as const },
    { ...provider, port: 8443 },
    { ...provider, upstreamCaCertPath: "/tmp/other-ca.pem" },
  ])
    await assert.rejects(
      createBound(runtime, { provider: rebind, egressGateway: gateway }),
      (error: SandboxRuntimeError) => error.code === "invalid-input",
    );
});

test("Anthropic-style provider egress uses x-api-key, a custom port and an upstream CA", async (t) => {
  const f = await fixture(t);
  const runtime = new MicrosandboxRuntime({
    binary: join(f.home, "..", "fake-msb.mjs"),
    home: f.home,
    stagingRoot: f.stagingRoot,
    profiles,
    gatewayPassword: () => gatewayPassword,
    providers: [
      {
        host: "host.microsandbox.internal",
        secretEnv: "ANTHROPIC_API_KEY",
        header: "x-api-key",
        port: 8443,
        upstreamCaCertPath: "/tmp/fixture-ca.pem",
      },
    ],
    credentials: {
      async withAccessToken(consume) {
        return consume("fixture-anthropic-key");
      },
    },
  });
  const handle = await createBound(runtime, {
    egressGateway: gateway,
    provider: {
      host: "host.microsandbox.internal",
      secretEnv: "ANTHROPIC_API_KEY",
      header: "x-api-key",
      port: 8443,
      upstreamCaCertPath: "/tmp/fixture-ca.pem",
    },
  });
  const create = (await f.events()).find(({ args }) => args[0] === "create");
  assert.ok(create);
  assert.match(
    create.args.join(" "),
    /--proxy socks5:\/\/127\.0\.0\.1:18190 .* --tls-intercept --tls-intercept-port 8443 --tls-upstream-ca-cert-for host\.microsandbox\.internal=\/tmp\/fixture-ca\.pem --secret ANTHROPIC_API_KEY:headers=x-api-key@host\.microsandbox\.internal --secret-violation-action block /,
  );
  assert.ok(create.envKeys.includes("ANTHROPIC_API_KEY"));
  assert.doesNotMatch(
    JSON.stringify(await f.events()),
    /fixture-anthropic-key/,
  );
  await runtime.destroy(handle);
  for (const provider of [
    { header: "cookie" },
    { port: 0 },
    { upstreamCaCertPath: "relative.pem" },
    { upstreamCaCertPath: "/tmp/a=b.pem" },
  ])
    await assert.rejects(
      createBound(runtime, {
        egressGateway: gateway,
        provider: {
          host: "host.microsandbox.internal",
          secretEnv: "ANTHROPIC_API_KEY",
          ...provider,
        } as never,
      }),
      (error: SandboxRuntimeError) => error.code === "invalid-input",
    );
});

test("research MCP configuration travels in private staging outside the task file budget", async (t) => {
  const f = await fixture(t);
  const runtime = new MicrosandboxRuntime({
    ...f.config,
    gatewayPassword: () => gatewayPassword,
  });
  const researchMcpConfig = "http://192.0.2.11:8080/mcp/private-fixture";
  await assert.rejects(
    createBound(runtime, { researchMcpConfig }),
    /invalid-input/,
  );
  const handle = await createBound(runtime, {
    egressGateway: gateway,
    researchMcpConfig,
    readOnlyFiles: Array.from(
      { length: MICROSANDBOX_LIMITS.files },
      (_, index) => ({
        path: `evidence-${index}.txt`,
        bytes: bytes("fixture"),
      }),
    ),
  });
  try {
    const create = (await f.events()).find(({ args }) => args[0] === "create");
    assert.ok(create?.workspace);
    const review = join(dirname(create.workspace), "review");
    assert.ok(create.args.includes(`${review}:/review:ro`));
    assert.ok(!create.args.some((arg) => arg.includes(researchMcpConfig)));
    const path = join(review, RESEARCH_MCP_CONFIG_FILE);
    assert.equal(await readFile(path, "utf8"), researchMcpConfig);
    assert.equal((await lstat(path)).mode & 0o777, 0o600);
    const restore = Buffer.from('{"text":"earlier turn"}\n');
    const run = await runtime.exec(handle, {
      argv: ["fixture-stdin"],
      timeoutMs: 1000,
      workSession: { restore, capture: "fixture-work-session" },
    });
    assert.deepEqual(run.stdout, restore);
    assert.equal(
      Buffer.from(run.workSession!).toString(),
      "session-state-missing\n",
    );
  } finally {
    await runtime.destroy(handle);
  }
  await assertCleanup(f);
});

test("gateway mode binds exact argv and passes passwords only to create, with and without a provider", async (t) => {
  const f = await fixture(t);
  const provider = {
    host: "api.openai.com",
    secretEnv: "AGENT_BOOTSTRAP_TOKEN",
  };
  const resolvePassword: NonNullable<MicrosandboxConfig["gatewayPassword"]> = (
    binding,
  ) => {
    assert.deepEqual(binding, gateway);
    return gatewayPassword;
  };
  const runtime = new RoutingSandboxRuntime([
    {
      runtime: new MicrosandboxRuntime({
        ...f.config,
        gatewayPassword: resolvePassword,
      }),
    },
    {
      provider,
      runtime: f.withCredentials("fixture-token", resolvePassword),
    },
  ]);
  for (const binding of [undefined, provider]) {
    const spec = {
      egressGateway: gateway,
      ...(binding ? { provider: binding } : {}),
    };
    const expectedNetworkArgs = [
      "--no-net",
      "--net-rule",
      "allow@dns,deny@host,deny@0.0.0.0/0:tcp:53,deny@[::/0]:tcp:53,deny@0.0.0.0/0:tcp:853,deny@[::/0]:tcp:853,allow@0.0.0.0/0:tcp,allow@[::/0]:tcp",
      "--dns-nameserver",
      "127.0.0.1:18153",
      "--proxy",
      "socks5://127.0.0.1:18190",
      "--socks5-username",
      "fixture-sandbox",
      "--socks5-password-env",
      "GATEWAY_FIXTURE_SECRET",
      ...(binding
        ? [
            "--tls-intercept",
            "--secret",
            "AGENT_BOOTSTRAP_TOKEN:headers=authorization@api.openai.com",
            "--secret-violation-action",
            "block",
          ]
        : []),
    ];
    const expectedDigest = createHash("sha256")
      .update(JSON.stringify(expectedNetworkArgs))
      .digest("hex");
    assert.equal(runtime.netRuleDigest(spec), expectedDigest);
    const sandboxId = `bootstrap-${randomUUID()}`;
    const handle = await runtime.createBound(
      { ...spec, expectedNetRuleDigest: expectedDigest },
      sandboxId,
    );
    assert.deepEqual(handle, { id: sandboxId, netRuleDigest: expectedDigest });
    const creates = (await f.events()).filter(
      ({ args }) => args[0] === "create",
    );
    const create = creates.at(-1)!;
    const cleanupLabel = create.args[create.args.indexOf("--label") + 1]!;
    assert.match(cleanupLabel, /^agent-bootstrap-create=[0-9a-f-]{36}$/);
    assert.deepEqual(create.args, [
      "create",
      "--name",
      sandboxId,
      "--label",
      cleanupLabel,
      "--pull",
      "never",
      ...expectedNetworkArgs,
      "--max-duration",
      "120s",
      "--copy-dir",
      `${create.workspace}:/workspace`,
      image,
    ]);
    assert.equal(create.gatewayPasswordMatches, true);
    assert.equal(create.envKeys.includes(provider.secretEnv), !!binding);
    assert.equal(create.envKeys.includes(gateway.passwordEnv), true);
    const sample = { vcpuTimeNs: 123, memoryBytes: 456 };
    assert.deepEqual(await runtime.sampleResources(handle), sample);
    await runtime.destroy(handle);
    assert.deepEqual((await f.events()).at(-2)?.args, [
      "rm",
      "--force",
      "--label",
      cleanupLabel,
    ]);
    assert.deepEqual(runtime.finalResourceSample(handle), sample);
    assert.equal(runtime.finalResourceSample(handle), null);
  }
  const events = await f.events();
  for (const { envKeys } of events.filter(({ args }) => args[0] !== "create")) {
    assert.equal(envKeys.includes(gateway.passwordEnv), false);
    assert.equal(envKeys.includes(provider.secretEnv), false);
  }
  assert.equal(JSON.stringify(events).includes(gatewayPassword), false);
});

test("bound create refuses invalid IDs and missing or mismatched digests before invoking the backend", async (t) => {
  const f = await fixture(t);
  const sandboxId = `bootstrap-${randomUUID()}`;
  const spec = { expectedNetRuleDigest: f.runtime.netRuleDigest({}) };
  for (const bad of ["", "--name", "../guest", randomUUID(), sandboxId + "\n"])
    await assert.rejects(f.runtime.createBound(spec, bad), /invalid-input/);
  await assert.rejects(f.runtime.createBound({}, sandboxId), /invalid-input/);
  await assert.rejects(
    f.runtime.createBound({ expectedNetRuleDigest: "0".repeat(64) }, sandboxId),
    /invalid-input/,
  );
  assert.deepEqual(await f.events(), []);
});

test("parallel fake VMs under one home have independent staging, labels, and cleanup", async (t) => {
  const f = await fixture(t);
  const other = new MicrosandboxRuntime(f.config);
  const [first, second] = await Promise.all([
    f.runtime.create({}),
    other.create({}),
  ]);
  try {
    assert.notEqual(first.id, second.id);
    assert.deepEqual(
      (await readdir(f.guests)).sort(),
      [first.id, second.id].sort(),
    );
    const creates = (await f.events()).filter(
      ({ args }) => args[0] === "create",
    );
    assert.equal(new Set(creates.map(({ workspace }) => workspace)).size, 2);
    const labels = creates.map(({ args }) => args[args.indexOf("--label") + 1]);
    assert.equal(new Set(labels).size, 2);
    await f.runtime.destroy(first);
    assert.deepEqual(await readdir(f.guests), [second.id]);
    assert.equal((await readdir(f.stagingRoot)).length, 1);
    assert.equal((await readdir(f.home)).length, 1);
  } finally {
    await Promise.all([f.runtime.destroy(first), other.destroy(second)]);
  }
  await assertCleanup(f, 2);
  assert.deepEqual(await readdir(f.home), []);
});

test("bound create refuses concurrent and existing names without removing the owner", async (t) => {
  const f = await fixture(t);
  const sandboxId = `bootstrap-${randomUUID()}`;
  const other = new MicrosandboxRuntime(f.config);
  const spec = { expectedNetRuleDigest: f.runtime.netRuleDigest({}) };
  const results = await Promise.allSettled([
    f.runtime.createBound(spec, sandboxId),
    other.createBound(spec, sandboxId),
  ]);
  const [winner] = results.flatMap((result, index) =>
    result.status === "fulfilled" ? [{ handle: result.value, index }] : [],
  );
  assert.ok(winner);
  const loser = results[1 - winner.index];
  assert.ok(loser?.status === "rejected");
  assert.match(String(loser.reason), /name-collision/);
  const [owner, contender] =
    winner.index === 0 ? [f.runtime, other] : [other, f.runtime];
  await assert.rejects(
    contender.createBound(spec, sandboxId),
    /name-collision/,
  );
  assert.deepEqual(await readdir(f.guests), [sandboxId]);
  const ops = (await f.events()).map(({ args }) => args[0]);
  assert.equal(ops.filter((op) => op === "create").length, 1);
  assert.equal(ops.includes("rm"), false);
  await owner.destroy(winner.handle);
  await assertCleanup(f);
  assert.deepEqual(await readdir(f.home), []);
});

test("failed bound create removes only its own partial sandbox", async (t) => {
  const f = await fixture(t);
  const sandboxId = `bootstrap-${randomUUID()}`;
  const spec = { expectedNetRuleDigest: f.runtime.netRuleDigest({}) };
  await f.setMode("partial-create-failure");
  await assert.rejects(
    f.runtime.createBound(spec, sandboxId),
    /backend-failure/,
  );
  await assertCleanup(f);

  await f.setMode("late-name-collision");
  await assert.rejects(
    f.runtime.createBound(spec, sandboxId),
    /backend-failure/,
  );
  assert.deepEqual(await readdir(f.guests), [sandboxId]);
  assert.deepEqual(await readdir(f.stagingRoot), []);
  assert.deepEqual(await readdir(f.home), [
    `.agent-bootstrap-create-${sandboxId}`,
  ]);
  const removals = (await f.events()).filter(({ args }) => args[0] === "rm");
  for (const { args } of removals)
    assert.deepEqual(args.slice(0, 3), ["rm", "--force", "--label"]);
  assert.notEqual(removals[0]?.args[3], removals[1]?.args[3]);
});

test("bound create fails closed if the backend cannot list sandbox names", async (t) => {
  const f = await fixture(t);
  await f.setMode("list-malformed");
  const spec = { expectedNetRuleDigest: f.runtime.netRuleDigest({}) };
  await assert.rejects(
    f.runtime.createBound(spec, `bootstrap-${randomUUID()}`),
    /backend-failure/,
  );
  assert.deepEqual(
    (await f.events()).map(({ args }) => args[0]),
    ["--version", "image", "list"],
  );
});

test("unsafe gateway bindings are refused before the backend", async (t) => {
  const f = await fixture(t);
  const provider = {
    host: "api.openai.com",
    secretEnv: "AGENT_BOOTSTRAP_TOKEN",
  };
  const runtime = f.withCredentials("fixture-token", () => gatewayPassword);
  for (const spec of [
    { egressGateway: gateway, hostTcpPort: 8080 },
    {
      egressGateway: { ...gateway, passwordEnv: provider.secretEnv },
      provider,
    },
    { egressGateway: { ...gateway, passwordEnv: "MSB_CONFIG_SECRET" } },
    { egressGateway: { ...gateway, passwordEnv: "PATH" } },
    { egressGateway: { ...gateway, socksPort: 0 } },
    { egressGateway: { ...gateway, dnsPort: 65536 } },
    { egressGateway: { ...gateway, dnsPort: gateway.socksPort } },
    { egressGateway: { ...gateway, username: "--no-net" } },
  ]) {
    assert.throws(() => runtime.netRuleDigest(spec), /invalid-input/);
    await assert.rejects(runtime.create(spec), /invalid-input/);
  }
  await assert.rejects(
    f.runtime.create({ egressGateway: gateway }),
    /invalid-input/,
  );
  await assert.rejects(
    runtime.create({
      egressGateway: { ...gateway, dnsPort: gateway.dnsPort + 1 },
      expectedNetRuleDigest: runtime.netRuleDigest({ egressGateway: gateway }),
    }),
    /invalid-input/,
  );
  assert.deepEqual(await f.events(), []);
});

test("gateway password and backend diagnostics stay out of errors", async (t) => {
  const f = await fixture(t);
  const spec = { egressGateway: gateway };
  const failure = (error: unknown) => {
    assert.ok(error instanceof SandboxRuntimeError);
    assert.equal(error.code, "backend-failure");
    assert.equal(error.stack?.includes(gatewayPassword), false);
    assert.equal(JSON.stringify(error).includes(gatewayPassword), false);
    return true;
  };
  const unavailable = new MicrosandboxRuntime({
    ...f.config,
    gatewayPassword() {
      throw new SandboxRuntimeError(gatewayPassword);
    },
  });
  await assert.rejects(createBound(unavailable, spec), failure);
  const invalidPassword = new MicrosandboxRuntime({
    ...f.config,
    gatewayPassword: () => "",
  });
  await assert.rejects(createBound(invalidPassword, spec), /invalid-input/);
  assert.equal(
    (await f.events()).some(({ args }) => args[0] === "create"),
    false,
  );

  const runtime = new MicrosandboxRuntime({
    ...f.config,
    gatewayPassword: () => gatewayPassword,
  });
  await f.setMode("gateway-create-failure");
  await assert.rejects(createBound(runtime, spec), failure);
  await assertCleanup(f);
});

test("destroy samples before removal and continues after CLI or parser failure", async (t) => {
  const f = await fixture(t);
  for (const mode of [
    "normal",
    "metrics-failure",
    "metrics-malformed",
    "metrics-oversized",
  ]) {
    const handle = await f.runtime.create({});
    await f.setMode(mode);
    assert.equal(f.runtime.finalResourceSample(handle), null);
    await Promise.all([f.runtime.destroy(handle), f.runtime.destroy(handle)]);
    assert.deepEqual(
      (await f.events()).slice(-3).map(({ args }) => args),
      [
        ["metrics", handle.id, "--format", "json"],
        [
          "rm",
          "--force",
          "--label",
          (await f.events())
            .find(
              ({ args }) => args[0] === "create" && args.includes(handle.id),
            )!
            .args.find((arg) => arg.startsWith("agent-bootstrap-create="))!,
        ],
        ["list", "--format", "json"],
      ],
    );
    assert.deepEqual(
      f.runtime.finalResourceSample(handle),
      mode === "normal" ? { vcpuTimeNs: 123, memoryBytes: 456 } : null,
    );
    assert.equal(f.runtime.finalResourceSample(handle), null);
    assert.equal(await f.runtime.sampleResources(handle), null);
    await f.setMode("normal");
  }
  await assertCleanup(f, 4);
});

test("one runtime binds its single credential to at most one provider", () => {
  const provider = {
    host: "api.anthropic.com",
    secretEnv: "ANTHROPIC_API_KEY",
    header: "x-api-key" as const,
  };
  assert.throws(
    () =>
      new MicrosandboxRuntime({
        binary: "/fixture/msb",
        home: "/fixture/home",
        stagingRoot: "/fixture/staging",
        profiles,
        providers: [
          provider,
          { host: "api.openai.com", secretEnv: "AGENT_BOOTSTRAP_TOKEN" },
        ],
      }),
    (error: SandboxRuntimeError) => error.code === "invalid-input",
  );
});

test("profiles select the image and resources; unconfigured or malformed profiles fail before any backend call", async (t) => {
  const f = await fixture(t);
  const dbImage = `fixture.invalid/db@sha256:${"b".repeat(64)}`;
  const runtime = new MicrosandboxRuntime({
    binary: join(f.home, "..", "fake-msb.mjs"),
    home: f.home,
    stagingRoot: f.stagingRoot,
    profiles: new ProfileCatalog({
      base: { image },
      db: { image: dbImage, memoryMiB: 2048, cpus: 2 },
    }),
  });
  const base = await runtime.create({});
  await runtime.destroy(base);
  let create = (await f.events()).find(({ args }) => args[0] === "create")!;
  assert.equal(create.args.at(-1), image);
  assert.ok(!create.args.includes("--memory"));
  assert.ok(!create.args.includes("--cpus"));
  const db = await runtime.create({ profile: "db" });
  await runtime.destroy(db);
  create = (await f.events()).filter(({ args }) => args[0] === "create")[1]!;
  assert.equal(create.args.at(-1), dbImage);
  assert.equal(create.args[create.args.indexOf("--memory") + 1], "2048M");
  assert.equal(create.args[create.args.indexOf("--cpus") + 1], "2");
  assert.ok(create.args.indexOf("--cpus") < create.args.length - 1);
  const before = (await f.events()).length;
  for (const profile of ["browser", "nope", 1, null, {}]) {
    await assert.rejects(
      runtime.create({ profile } as never),
      (error: SandboxRuntimeError) => error.code === "invalid-input",
    );
  }
  // The digest the host audited must be the image this adapter boots.
  for (const imageDigest of ["c".repeat(64), "a".repeat(64), 1])
    await assert.rejects(
      runtime.create({ profile: "db", imageDigest } as never),
      (error: SandboxRuntimeError) => error.code === "invalid-input",
    );
  assert.equal((await f.events()).length, before);
  const matched = await runtime.create({
    profile: "db",
    imageDigest: "b".repeat(64),
  });
  await runtime.destroy(matched);
});

test("private resources reach Microsandbox create without changing the profile lock", async (t) => {
  const f = await fixture(t);
  const lockText = JSON.stringify({
    version: 1,
    profiles: {
      base: lockEntry("base", "a".repeat(64)),
      "bun-glibc": lockEntry("bun-glibc", "b".repeat(64)),
    },
  });
  const lock = parseProfileLock(lockText);
  const { profileResources } = parseConfig(
    {
      version: 1,
      profileResources: { "bun-glibc": { memoryMiB: 768, cpus: 1 } },
    },
    "local",
  );
  const profiles = profileCatalog(image, lock, profileResources);
  const runtime = new MicrosandboxRuntime({
    binary: join(f.home, "..", "fake-msb.mjs"),
    home: f.home,
    stagingRoot: f.stagingRoot,
    profiles,
  });
  const handle = await runtime.create({
    profile: "bun-glibc",
    imageDigest: "b".repeat(64),
  });
  await runtime.destroy(handle);
  const create = (await f.events()).find(({ args }) => args[0] === "create")!;
  assert.equal(create.args.at(-1), lock.profiles["bun-glibc"]?.image);
  assert.equal(create.args[create.args.indexOf("--memory") + 1], "768M");
  assert.equal(create.args[create.args.indexOf("--cpus") + 1], "1");
  assert.deepEqual(lock, parseProfileLock(lockText));
  assert.equal(profileCatalog(image, lock).get("bun-glibc").memoryMiB, 2048);
  assert.equal(profileCatalog(image, lock).get("bun-glibc").cpus, 2);
});

test("create inspects the image digest before create and rejects any mismatch", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  const events = await f.events();
  assert.deepEqual(
    events.map(({ args }) => args[0]),
    ["--version", "image", "create"],
  );
  assert.deepEqual(events[1]?.args, [
    "image",
    "inspect",
    "--format",
    "json",
    image,
  ]);
  await f.runtime.destroy(handle);
  // No caching: a second create inspects again.
  const again = await f.runtime.create({});
  await f.runtime.destroy(again);
  assert.equal(
    (await f.events()).filter(({ args }) => args[0] === "image").length,
    2,
  );
});

for (const mode of [
  "inspect-mismatch",
  "inspect-malformed",
  "inspect-missing",
  "inspect-array",
  "inspect-null",
  "inspect-fail",
]) {
  test(`create refuses before staging when ${mode}`, async (t) => {
    const f = await fixture(t);
    await f.setMode(mode);
    await assert.rejects(
      f.runtime.create({}),
      (error: unknown) =>
        error instanceof SandboxRuntimeError &&
        error.code ===
          (mode === "inspect-fail" ? "backend-failure" : "invalid-input") &&
        !String(error.message).includes(diagnostic),
    );
    const events = await f.events();
    assert.equal(events.filter(({ args }) => args[0] === "create").length, 0);
    assert.deepEqual(await readdir(f.stagingRoot).catch(() => []), []);
  });
}

async function repoFixture(f: Awaited<ReturnType<typeof fixture>>) {
  const base = join(f.stagingRoot, "..", "repo-input");
  await mkdir(join(base, "git", "objects"), { recursive: true });
  await writeFile(join(base, "git", "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(base, "git", "objects", "x"), "obj");
  await writeFile(join(base, "tree.tar"), "TARDATA");
  return { gitDir: join(base, "git"), tree: join(base, "tree.tar") };
}

test("Verification prepares the workspace and keeps root exec limited to the fixed wrapper", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({
    verification: true,
    readOnlyFiles: [{ path: "suite/check.sh", bytes: bytes("suite") }],
  });
  try {
    const literal = "quote' space\n$(echo injection)";
    const direct = ["fixture-write", "result.txt", literal];
    await assert.rejects(
      f.runtime.openSession(handle, { argv: direct, timeoutMs: 1000 }),
      /unsupported/,
    );
    await assert.rejects(
      f.runtime.collect(handle, { tree: true }),
      /unsupported/,
    );
    await assert.rejects(
      f.runtime.collect(handle, { paths: ["result.txt"] }),
      /unsupported/,
    );
    await f.runtime.exec(handle, { argv: direct, timeoutMs: 1000 });
    const wrapped = configuredVerification({ profile: "base", argv: direct });
    const captureArgv = [...wrapped.command.argv];
    let scriptReads = 0;
    Object.defineProperty(captureArgv, 2, {
      get: () =>
        scriptReads++ === 0
          ? wrapped.command.argv[2]
          : "unexpected root script",
    });
    await f.runtime.exec(handle, { ...wrapped.command, argv: captureArgv });
    assert.equal(scriptReads, 1);
    const root = configuredVerification({
      profile: "base",
      user: "root",
      argv: direct,
    });
    await f.runtime.exec(handle, root.command);
    const mismatch = [...root.command.argv];
    mismatch[3] = "verify";
    await f.runtime.exec(handle, { ...root.command, argv: mismatch });
    const steps = [{ name: "verify", argv: direct }];
    const stepped = configuredVerification({ profile: "base", steps });
    const { command: steppedCommand } = verificationStepCommand(
      stepped.command,
      steps,
      selectVerificationSteps(steps, []),
    );
    await f.runtime.exec(handle, steppedCommand);
    const changedScript = [...steppedCommand.argv];
    changedScript[2] += "\n";
    await assert.rejects(
      f.runtime.exec(handle, { ...steppedCommand, argv: changedScript }),
    );
    changedScript[2] = "printf 'forged'";
    await f.runtime.exec(handle, { ...steppedCommand, argv: changedScript });
    const events = await f.events();
    const review = join(
      dirname(events.find(({ workspace }) => workspace)!.workspace!),
      "review",
    );
    assert.equal((await lstat(review)).mode & 0o777, 0o755);
    assert.equal((await lstat(join(review, "suite"))).mode & 0o777, 0o755);
    assert.equal(
      (await lstat(join(review, "suite", "check.sh"))).mode & 0o777,
      0o644,
    );
    const [
      setup,
      raw,
      capture,
      rootCapture,
      rejectedRoot,
      stepCapture,
      rejectedSteps,
    ] = events.filter(({ args }) => args[0] === "exec").map(({ args }) => args);
    assert.ok(!setup!.includes("--user"));
    assert.ok(setup!.includes("/bin/sh") && setup!.includes("-ec"));
    assert.match(
      setup!.at(-1)!,
      /test -d \/workspace && test ! -L \/workspace/,
    );
    assert.match(setup!.at(-1)!, /chown -hR 1000:1000 -- \/workspace$/);
    assert.match(
      setup!.at(-1)!,
      /mkdir -m 0700 -- \/tmp\/agent-bootstrap-verification/,
    );
    assert.equal(raw![raw!.indexOf("--user") + 1], "verify");
    const shell = [
      "/bin/sh",
      "-c",
      verificationShellScript,
      "verification-shell",
    ];
    assert.deepEqual(raw!.slice(raw!.indexOf("--") + 1), [
      ...shell,
      verificationDirectScript,
      "verification-direct",
      ...direct,
    ]);
    assert.ok(!capture!.includes("--user"));
    assert.deepEqual(capture!.slice(capture!.indexOf("--") + 1), [
      ...shell,
      ...wrapped.command.argv.slice(2),
    ]);
    assert.ok(!rootCapture!.includes("--user"));
    assert.deepEqual(rootCapture!.slice(rootCapture!.indexOf("--") + 1), [
      ...shell,
      ...root.command.argv.slice(2),
    ]);
    assert.equal(rejectedRoot![rejectedRoot!.indexOf("--user") + 1], "verify");
    assert.ok(!stepCapture!.includes("--user"));
    assert.deepEqual(stepCapture!.slice(stepCapture!.indexOf("--") + 1), [
      ...shell,
      ...steppedCommand.argv.slice(2),
    ]);
    assert.equal(
      rejectedSteps![rejectedSteps!.indexOf("--user") + 1],
      "verify",
    );
  } finally {
    await f.runtime.destroy(handle);
  }
});

test("Non-Verification exec passes the command directly without --user", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  try {
    const argv = ["fixture-write", "result.txt", "plain guest"];
    await f.runtime.exec(handle, { argv, timeoutMs: 1000 });
    const { args } = (await f.events()).find(({ args }) => args[0] === "exec")!;
    const separator = args.indexOf("--");
    assert.ok(!args.slice(0, separator).includes("--user"));
    assert.deepEqual(args.slice(separator + 1), argv);
  } finally {
    await f.runtime.destroy(handle);
  }
});

test("Verification and Reviewer refuse escaping candidate links before backend create", async (t) => {
  const f = await fixture(t);
  const repository = await repoFixture(f);
  for (const linkname of ["/tmp/outside", "../outside"]) {
    await writeFile(
      repository.tree,
      writeWorkspaceTar([
        {
          path: "escape",
          type: "symlink",
          mode: 0o777,
          linkname,
          data: new Uint8Array(),
        },
      ]),
    );
    for (const role of [
      { verification: true },
      { reviewerRepository: true },
    ] as const)
      await assert.rejects(
        f.runtime.create({ ...role, repository }),
        /invalid-input/,
      );
  }
  assert.ok(!(await f.events()).some(({ args }) => args[0] === "create"));
});

test("Reviewer alone stages and validates the base archive before extracting both trees", async (t) => {
  const f = await fixture(t);
  const candidate = await repoFixture(f);
  const baseTree = join(dirname(candidate.tree), "base-tree.tar");
  const repository = { ...candidate, baseTree };
  const safe = writeWorkspaceTar([
    {
      path: "file.txt",
      type: "file",
      mode: 0o644,
      linkname: "",
      data: bytes("safe"),
    },
  ]);
  await writeFile(repository.tree, safe);
  await writeFile(baseTree, safe);
  for (const role of [{}, { verification: true }] as const) {
    await assert.rejects(
      f.runtime.create({ ...role, repository }),
      /invalid-input/,
    );
  }
  const reviewer = { reviewerRepository: true } as const;
  await assert.rejects(
    f.runtime.create({
      ...reviewer,
      repository: { ...repository, baseTree: "base-tree.tar" },
    }),
    /invalid-input/,
  );
  await writeFile(
    baseTree,
    writeWorkspaceTar([
      {
        path: "escape",
        type: "symlink",
        mode: 0o777,
        linkname: "../outside",
        data: bytes(""),
      },
    ]),
  );
  await assert.rejects(
    f.runtime.create({ ...reviewer, repository }),
    /invalid-input/,
  );
  assert.ok(!(await f.events()).some(({ args }) => args[0] === "create"));
  await writeFile(baseTree, safe);
  const handle = await f.runtime.create({ ...reviewer, repository });
  try {
    const events = await f.events();
    const create = events.find(({ args }) => args[0] === "create");
    assert.ok(create);
    assert.deepEqual(create.stagedPaths, [".git/HEAD", ".git/objects/x"]);
    assert.equal(create.copyFiles?.length, 2);
    assert.match(
      create.copyFiles![1]!,
      /\/base-tree\.tar:\/tmp\/agent-bootstrap-base-tree\.tar$/,
    );
    const extraction = events.filter(({ args }) => args[0] === "exec");
    assert.equal(extraction.length, 1);
    const script = extraction[0]!.args.join(" ");
    assert.match(
      script,
      /tar -xf \/tmp\/agent-bootstrap-tree\.tar -C \/workspace/,
    );
    assert.match(
      script,
      /mkdir \/workspace-base && tar -xf \/tmp\/agent-bootstrap-base-tree\.tar -C \/workspace-base/,
    );
    assert.doesNotMatch(script, /chmod 1777 \/workspace-base/);
  } finally {
    await f.runtime.destroy(handle);
  }
  await assertCleanup(f);
});

test("Verification destroys the guest when user or workspace setup fails", async (t) => {
  const f = await fixture(t);
  await f.setMode("verification-setup-fail");
  await assert.rejects(
    f.runtime.create({ verification: true }),
    /backend-failure/,
  );
  await assertCleanup(f);
});

test("repository staging copies .git and maps the tree tar, then extracts before returning", async (t) => {
  const f = await fixture(t);
  const repository = await repoFixture(f);
  const handle = await f.runtime.create({ repository });
  const events = await f.events();
  const create = events.find(({ args }) => args[0] === "create");
  assert.ok(create);
  assert.deepEqual(create.stagedPaths, [".git/HEAD", ".git/objects/x"]);
  assert.equal(create.copyFiles?.length, 1);
  assert.match(
    create.copyFiles![0]!,
    /\/tree\.tar:\/tmp\/agent-bootstrap-tree\.tar$/,
  );
  const last = events.at(-1)!;
  assert.equal(last.args[0], "exec");
  assert.ok(
    last.args
      .join(" ")
      .includes("tar -xf /tmp/agent-bootstrap-tree.tar -C /workspace"),
  );
  assert.ok(last.args.includes("--no-stdin"));
  assert.equal(last.args[last.args.indexOf("--workdir") + 1], "/workspace");
  await f.runtime.destroy(handle);
  await assertCleanup(f);
});

test("failed extraction destroys the sandbox and reports backend-failure", async (t) => {
  const f = await fixture(t);
  const repository = await repoFixture(f);
  await f.setMode("extract-fail");
  await assert.rejects(f.runtime.create({ repository }), /backend-failure/);
  await assertCleanup(f);
});

test("repository with files, symlinks, relative paths or missing parts is refused before the backend", async (t) => {
  const f = await fixture(t);
  const repository = await repoFixture(f);
  await assert.rejects(
    f.runtime.create({
      repository,
      files: [{ path: "a.txt", bytes: bytes("x") }],
    }),
    /invalid-input/,
  );
  await assert.rejects(
    f.runtime.create({ repository: { ...repository, tree: "tree.tar" } }),
    /invalid-input/,
  );
  await assert.rejects(
    f.runtime.create({
      repository: { ...repository, tree: repository.tree + ".missing" },
    }),
    /invalid-input/,
  );
  await symlink("/etc/passwd", join(repository.gitDir, "link"));
  await assert.rejects(f.runtime.create({ repository }), /invalid-input/);
  await rm(join(repository.gitDir, "link"));
  await symlink(repository.tree, repository.tree + ".lnk");
  await assert.rejects(
    f.runtime.create({
      repository: { ...repository, tree: repository.tree + ".lnk" },
    }),
    /invalid-input/,
  );
  assert.deepEqual(await f.events(), []);
});

test("tree collection tars in the guest, copies the tar out and returns its bytes", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({
    files: [{ path: "a.txt", bytes: bytes("x") }],
  });
  const result = await f.runtime.collect(handle, { tree: true });
  assert.deepEqual(result.files, []);
  assert.equal(text(result.tree!), "TREE-BYTES");
  assert.equal(result.message, undefined);
  const events = await f.events();
  const exec = events.find(({ args }) => args.at(-1)?.includes("tar -cf"))!;
  const script = exec.args.at(-1)!;
  assert.ok(script.includes("tar -cf /tmp/agent-bootstrap-collect.tar"));
  assert.ok(script.includes("--exclude ./.git"));
  const copy = events.find(({ args }) => args[0] === "copy")!;
  assert.equal(copy.args[0], "copy");
  assert.match(
    copy.args[1]!,
    /^bootstrap-[^:]+:\/tmp\/agent-bootstrap-collect\.tar$/,
  );
  await f.runtime.destroy(handle);
  await assertCleanup(f);
});

test("tree collection bounds message reads and ignores oversized, swapped and non-regular messages", async (t) => {
  for (const [mode, expected] of [
    ["message", "Improve greeting\n"],
    ["max-message", "a".repeat(4096)],
    ["big-message", undefined],
    ["message-swapped", undefined],
    ["message-directory", undefined],
    ["message-symlink", undefined],
  ] as const) {
    const f = await fixture(t);
    const handle = await f.runtime.create({});
    await f.setMode(mode);
    const result = await f.runtime.collect(handle, { tree: true });
    assert.equal(result.message && text(result.message), expected);
    assert.equal(text(result.tree!), "TREE-BYTES");
    const events = await f.events();
    const reads = events.filter(({ args }) =>
      args.some((arg) => arg.includes("/tmp/agent-bootstrap/commit-message")),
    );
    assert.equal(reads.length, 1, mode);
    assert.equal(reads[0]?.args[0], "exec", mode);
    const script = reads[0]?.args.at(-1) ?? "";
    assert.match(script, /\[ ! -L "\$p" \] && \[ -f "\$p" \] \|\| exit 3/);
    assert.match(script, /head -c 4097 -- "\$p" \| base64/);
    await f.runtime.destroy(handle);
    await assertCleanup(f);
  }
});

test("tree collection reports missing, collected and unavailable scope requests", async (t) => {
  const f = await fixture(t);
  const handle = await f.runtime.create({});
  for (const mode of [
    "scope-missing",
    "scope-found",
    "scope-oversize",
    "scope-symlink",
    "scope-directory",
    "scope-unreadable",
    "scope-open-error",
  ]) {
    await f.setMode(mode);
    const result = await f.runtime.collect(handle, { tree: true });
    assert.equal(
      result.scopeRequest && text(result.scopeRequest),
      mode === "scope-found" ? "scope request" : undefined,
      mode,
    );
    assert.equal(
      result.scopeRequestUnavailable,
      mode === "scope-missing" || mode === "scope-found" ? undefined : true,
      mode,
    );
    assert.equal(text(result.tree!), "TREE-BYTES");
  }
  const scopeReads = (await f.events()).filter(({ args }) =>
    args.at(-1)?.includes(WORKER_SCOPE_REQUEST_PATH),
  );
  assert.equal(scopeReads.length, 7);
  const script = scopeReads[0]!.args.at(-1)!;
  assert.match(script, /\[ ! -L "\$\{p%\/\*\}" \] \|\| exit 4/);
  assert.match(script, /\[ ! -L "\$p" \] \|\| exit 4/);
  assert.match(script, /exec 3<"\$p"/);
  assert.match(script, /readlink \/proc\/\$\$\/fd\/3/);
  assert.match(script, /head -c 4097 <&3 \| base64/);
  await f.runtime.destroy(handle);
  await assertCleanup(f);
});

test("tree collection failures and oversized tars clean up", async (t) => {
  for (const [mode, pattern] of [
    ["pack-fail", /collection-failed/],
    ["big-tree", /output-limit/],
  ] as const) {
    const f = await fixture(t);
    const handle = await f.runtime.create({});
    await f.setMode(mode);
    await assert.rejects(f.runtime.collect(handle, { tree: true }), pattern);
    await assertCleanup(f);
  }
});

async function interactiveFixture(t: TestContext, bindSocket = true) {
  const f = await fixture(t);
  // A Unix-domain socket needs a much shorter pathname than the worktree.
  const root = await mkdtemp(join(await realpath("/tmp"), "lo-msb-"));
  const socketDir = join(root, "socket");
  const hostPath = join(socketDir, "api.sock");
  const snapshotDir = join(root, "snapshot");
  const server = createServer();
  t.after(async () => {
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(snapshotDir, { mode: 0o700 });
  await mkdir(socketDir, { mode: 0o700 });
  const socketAvailable =
    bindSocket &&
    (await new Promise<boolean>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EPERM") resolve(false);
        else reject(error);
      });
      server.listen(hostPath, () => resolve(true));
    }));
  if (socketAvailable) await chmod(hostPath, 0o600);
  const provider = {
    host: "api.anthropic.com",
    secretEnv: "ANTHROPIC_API_KEY",
    header: "x-api-key" as const,
  };
  const runtime = new MicrosandboxRuntime({
    ...f.config,
    profiles: new ProfileCatalog({ base: { image }, concierge: { image } }),
    providers: [provider],
    credentials: { withAccessToken: (consume) => consume("fixture-token") },
    gatewayPassword: () => gatewayPassword,
  });
  const interactive = {
    vsock: { hostPath, port: 5000 },
    stateVolume: "lo-session-1",
    snapshotDir,
  };
  const spec = {
    profile: "concierge",
    interactive,
    provider,
    egressGateway: gateway,
  } as const;
  return { ...f, runtime, root, spec, interactive, socketAvailable };
}

test("standby Researcher can use a bound secret socket without host mounts", async (t) => {
  const { runtime, root, interactive, events, socketAvailable } =
    await interactiveFixture(t);
  const managed = join(root, "managed.json");
  await writeFile(managed, "{}", { mode: 0o600 });
  const spec = {
    researcher: true,
    claude: true,
    claudeManagedSettings: managed,
    claudeManagedSettingsDigest: createHash("sha256")
      .update("{}")
      .digest("hex"),
    claudeSecretSocket: interactive.vsock.hostPath,
  } as const;
  await assert.rejects(runtime.create(spec), /invalid-input/);
  if (!socketAvailable)
    return t.skip("Unix socket bind is blocked by the execution sandbox");
  const handle = await createBound(runtime, {
    ...spec,
    egressGateway: gateway,
  });
  try {
    const create = (await events()).find(({ args }) => args[0] === "create");
    assert.ok(create);
    assert.ok(
      create.args.includes(`${spec.claudeSecretSocket}:${SECRET_FILE_PORT}`),
    );
    assert.ok(!create.args.includes("--mount-dir"));
    assert.ok(create.args.some((arg) => arg.endsWith(":/review")));
  } finally {
    await runtime.destroy(handle);
  }
});

test("non-interactive digest still hashes the original network argv", async (t) => {
  const { runtime } = await fixture(t);
  assert.equal(
    runtime.netRuleDigest({}),
    createHash("sha256").update('["--no-net"]').digest("hex"),
  );
});

async function secretInteractiveFixture(t: TestContext, bindSocket = true) {
  const fixture = await interactiveFixture(t, bindSocket);
  const { root, interactive } = fixture;
  const snapshotDir = join(interactive.snapshotDir, "export");
  const eventsDir = join(interactive.snapshotDir, "events");
  const config = join(root, "config");
  const managed = join(root, "managed.json");
  const secretSocket = join(root, "secret.sock");
  const spec = {
    profile: "concierge",
    interactive: {
      vsock: interactive.vsock,
      snapshotDir,
      eventsDir,
      secretFile: true,
    },
    claude: true,
    claudeSecretSocket: secretSocket,
    claudeManagedSettings: managed,
    claudeManagedSettingsDigest: createHash("sha256")
      .update("{}")
      .digest("hex"),
    egressGateway: gateway,
    mounts: [{ hostPath: config, guestPath: "/mnt/claude", readOnly: false }],
  } as const;
  return {
    ...fixture,
    snapshotDir,
    eventsDir,
    config,
    managed,
    secretSocket,
    spec,
  };
}

test("secret Concierge digest covers the read-only event mount and validates its path", async (t) => {
  const {
    runtime,
    root,
    interactive,
    snapshotDir,
    eventsDir,
    config,
    secretSocket,
    spec,
  } = await secretInteractiveFixture(t, false);
  for (const candidate of [
    { ...spec, interactive: { ...spec.interactive, eventsDir: undefined } },
    {
      ...spec,
      interactive: { ...spec.interactive, eventsDir: join(root, "events") },
    },
    { ...spec, interactive: { ...spec.interactive, eventsDir: snapshotDir } },
    {
      ...spec,
      claudeSecretSocket: undefined,
      interactive: { ...interactive, eventsDir },
    },
    { ...spec, egressGateway: undefined },
    {
      ...spec,
      provider: { host: "api.anthropic.com", secretEnv: "FIXTURE_TOKEN" },
    },
    { ...spec, claudeSecretSocket: interactive.vsock.hostPath },
    { ...spec, claudeManagedSettingsDigest: "invalid" },
    {
      ...spec,
      claude: undefined,
      claudeSecretSocket: undefined,
      claudeManagedSettings: undefined,
      interactive: { volumeShell: true, secretFile: true },
    },
    { ...spec, interactive: { ...spec.interactive, stateVolume: "lo-legacy" } },
    {
      ...spec,
      interactive: {
        ...spec.interactive,
        vsock: { ...interactive.vsock, port: SECRET_FILE_PORT },
      },
    },
    { ...spec, mounts: [] },
    { ...spec, mounts: [{ ...spec.mounts[0], readOnly: true }] },
    {
      ...spec,
      mounts: [...spec.mounts, { ...spec.mounts[0], guestPath: "/mnt/extra" }],
    },
  ])
    assert.throws(
      () => runtime.netRuleDigest(candidate as SandboxSpec),
      /invalid-input/,
    );

  assert.equal(
    runtime.netRuleDigest(spec),
    digestNetworkArgs([
      ...networkArgs(gateway),
      "--vsock",
      `${interactive.vsock.hostPath}:5000`,
      "--mount-dir",
      `${snapshotDir}:/repo:ro`,
      "--mount-dir",
      `${eventsDir}:/lo-events:ro`,
      "--mount-dir",
      `${config}:/mnt/claude`,
      "--vsock",
      `${secretSocket}:${SECRET_FILE_PORT}`,
    ]),
  );
  const { eventsDir: _eventsDir, ...pasteOnly } = spec.interactive;
  assert.equal(
    runtime.netRuleDigest({ ...spec, interactive: pasteOnly }),
    digestNetworkArgs([
      ...networkArgs(gateway),
      "--vsock",
      `${interactive.vsock.hostPath}:5000`,
      "--mount-dir",
      `${snapshotDir}:/repo:ro`,
      "--mount-dir",
      `${config}:/mnt/claude`,
      "--vsock",
      `${secretSocket}:${SECRET_FILE_PORT}`,
    ]),
  );
});

test("secret Concierge opens only the audited interactive mount and socket channels", async (t) => {
  const {
    runtime,
    interactive,
    events,
    socketAvailable,
    snapshotDir,
    eventsDir,
    config,
    managed,
    secretSocket,
    spec,
  } = await secretInteractiveFixture(t);
  if (!socketAvailable)
    return t.skip("Unix socket bind is blocked by the execution sandbox");
  await mkdir(snapshotDir, { mode: 0o755 });
  await mkdir(eventsDir, { mode: 0o755 });
  await mkdir(config, { mode: 0o700 });
  await writeFile(managed, "{}", { mode: 0o600 });
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(secretSocket, resolve);
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await chmod(secretSocket, 0o600);
  await assert.rejects(
    createBound(runtime, {
      ...spec,
      claudeManagedSettingsDigest: "0".repeat(64),
    }),
    /invalid-input/,
  );
  await chmod(interactive.snapshotDir, 0o755);
  await assert.rejects(createBound(runtime, spec), /invalid-input/);
  await chmod(interactive.snapshotDir, 0o700);
  assert.equal(
    (await events()).filter(({ args }) => args[0] === "create").length,
    0,
  );
  const handle = await createBound(runtime, spec);
  try {
    const create = (await events()).find(({ args }) => args[0] === "create");
    assert.ok(create);
    const values = (flag: string) =>
      create.args.flatMap((arg, index) =>
        arg === flag ? [create.args[index + 1]] : [],
      );
    assert.deepEqual(values("--vsock"), [
      `${interactive.vsock.hostPath}:5000`,
      `${secretSocket}:${SECRET_FILE_PORT}`,
    ]);
    assert.deepEqual(values("--mount-dir"), [
      `${snapshotDir}:/repo:ro`,
      `${eventsDir}:/lo-events:ro`,
      `${config}:/mnt/claude`,
    ]);
    assert.deepEqual(values("--mount-named"), []);
    assert.deepEqual(values("--mount-file"), []);
    assert.ok(
      values("--copy-file").some((arg) =>
        arg?.endsWith(":/tmp/claude-managed-settings.json"),
      ),
    );
    assert.ok(!create.args.includes("--secret"));
  } finally {
    await runtime.destroy(handle);
  }
});

test("interactive create hashes exact host channels without changing non-interactive digests", async (t) => {
  const { runtime, spec, interactive, events, setMode, socketAvailable } =
    await interactiveFixture(t);
  if (!socketAvailable)
    return t.skip("Unix socket bind is blocked by the execution sandbox");
  const plain = { provider: spec.provider, egressGateway: gateway };
  const channels = [
    "--vsock",
    `${interactive.vsock.hostPath}:5000`,
    "--mount-named",
    "lo-session-1:/state",
    "--mount-dir",
    `${interactive.snapshotDir}:/repo:ro`,
  ];
  const handle = await createBound(runtime, {
    ...spec,
    maxLifetimeMs: MICROSANDBOX_LIMITS.interactiveMaxLifetimeMs,
  });
  try {
    const create = (await events()).find(
      (event) => event.args[0] === "create",
    )!;
    const network = create.args.slice(
      create.args.indexOf("--no-net"),
      create.args.indexOf("--vsock"),
    );
    const digest = (args: string[]) =>
      createHash("sha256").update(JSON.stringify(args)).digest("hex");
    assert.equal(runtime.netRuleDigest(plain), digest(network));
    assert.equal(handle.netRuleDigest, digest([...network, ...channels]));
    assert.deepEqual(
      create.args.slice(
        create.args.indexOf("--vsock"),
        create.args.indexOf("--copy-dir"),
      ),
      [...channels, "--max-duration", "43200s"],
    );
    assert.notEqual(
      runtime.netRuleDigest({
        ...spec,
        interactive: { ...interactive, stateVolume: "lo-other" },
      }),
      handle.netRuleDigest,
    );

    await setMode("terminal-fail");
    assert.deepEqual(
      await runtime.attachTerminal(handle, {
        argv: ["claude", "--continue"],
        env: { TERM: "xterm-256color", LO_SESSION: "session-1" },
        workdir: "/state",
      }),
      { exitCode: 7 },
    );
    const attach = (await events()).at(-1)!;
    assert.deepEqual(attach.args, [
      "exec",
      "-t",
      "--workdir",
      "/state",
      handle.id,
      "--",
      "/usr/bin/env",
      "--",
      "TERM=xterm-256color",
      "LO_SESSION=session-1",
      "claude",
      "--continue",
    ]);
    assert.deepEqual(attach.envKeys, ["MSB_BACKEND", "MSB_HOME", "PATH"]);
  } finally {
    await runtime.destroy(handle);
  }
});

test("interactive specs reject conflicting channels, invalid names and unsafe host paths before launch", async (t) => {
  const { runtime, root, spec, interactive, events, socketAvailable } =
    await interactiveFixture(t);
  const { vsock, snapshotDir } = interactive;
  const linkedSnapshot = join(root, "snapshot-link");
  const linkedSocket = join(root, "socket-link");
  const linkedRoot = `${root}-link`;
  t.after(() => rm(linkedRoot, { force: true }));
  await symlink(snapshotDir, linkedSnapshot);
  await symlink(vsock.hostPath, linkedSocket);
  await symlink(root, linkedRoot);
  const invalidSpecs: SandboxSpec[] = [
    { profile: "concierge" },
    { ...spec, profile: "base" },
    // A Concierge without a provider is valid: external auth supplies no credential.
    {
      ...spec,
      interactive,
      egressGateway: undefined,
    } as unknown as SandboxSpec,
    { ...spec, files: [] },
    { ...spec, readOnlyFiles: [] },
    { ...spec, repository: { gitDir: "/fixture", tree: "/fixture" } },
    { ...spec, hostTcpPort: 8000 },
    {
      ...spec,
      maxLifetimeMs: MICROSANDBOX_LIMITS.interactiveMaxLifetimeMs + 1,
    },
    { maxLifetimeMs: MICROSANDBOX_LIMITS.maxLifetimeMs + 1 },
    ...[0, 1023, 1024.5, 65536].map((port) => ({
      ...spec,
      interactive: { ...interactive, vsock: { ...vsock, port } },
    })),
    ...[
      "relative",
      linkedSocket,
      join(linkedRoot, "socket", "api.sock"),
      snapshotDir,
      ...[":", ",", "=", "\0", "\n"].map((c) => vsock.hostPath + c),
      "/" + "é".repeat(50),
    ].map((hostPath) => ({
      ...spec,
      interactive: { ...interactive, vsock: { ...vsock, hostPath } },
    })),
    ...[
      "no-prefix",
      "lo-",
      "lo--a",
      "lo-A",
      "lo-a/b",
      "lo-" + "a".repeat(64),
    ].map((stateVolume) => ({
      ...spec,
      interactive: { ...interactive, stateVolume },
    })),
    ...[
      "relative",
      vsock.hostPath,
      linkedSnapshot,
      join(linkedRoot, "snapshot"),
      linkedSnapshot + "/",
      ...[":", ",", "="].map((c) => snapshotDir + c),
    ].map((snapshotDir) => ({
      ...spec,
      interactive: { ...interactive, snapshotDir },
    })),
  ];
  for (const invalidSpec of invalidSpecs)
    await assert.rejects(createBound(runtime, invalidSpec), /invalid-input/);
  const unsafe = join(root, "unsafe");
  const nested = join(unsafe, "nested");
  await mkdir(nested, { recursive: true, mode: 0o700 });
  await chmod(unsafe, 0o777);
  await assert.rejects(
    createBound(runtime, {
      ...spec,
      interactive: { ...interactive, snapshotDir: nested },
    }),
    /invalid-input/,
  );
  for (const mode of [0o500, 0o710, 0o740, 0o701, 0o1700]) {
    await chmod(snapshotDir, mode);
    await assert.rejects(createBound(runtime, spec), /invalid-input/);
  }
  await chmod(snapshotDir, 0o700);
  if (socketAvailable) {
    await chmod(vsock.hostPath, 0o660);
    await assert.rejects(createBound(runtime, spec), /invalid-input/);
    await chmod(vsock.hostPath, 0o600);
    await chmod(root, 0o720);
    await assert.rejects(createBound(runtime, spec), /invalid-input/);
  } else {
    await assert.rejects(createBound(runtime, spec), /invalid-input/);
  }
  assert.deepEqual(await events(), []);
});

test("interactive create rechecks host paths after asynchronous credential and gateway setup", async (t) => {
  const { config, spec, interactive, events, socketAvailable } =
    await interactiveFixture(t);
  if (!socketAvailable)
    return t.skip("Unix socket bind is blocked by the execution sandbox");
  let passwordRequested = false;
  const runtime = new MicrosandboxRuntime({
    ...config,
    profiles: new ProfileCatalog({ base: { image }, concierge: { image } }),
    providers: [spec.provider],
    credentials: { withAccessToken: (consume) => consume("fixture-token") },
    gatewayPassword: async () => {
      passwordRequested = true;
      await chmod(interactive.snapshotDir, 0o755);
      return gatewayPassword;
    },
  });
  await assert.rejects(createBound(runtime, spec), /invalid-input/);
  assert.equal(passwordRequested, true);
  assert.equal(
    (await events()).some(({ args }) => args[0] === "create"),
    false,
  );
});

test("terminal validation, exclusive attach and deadline use the existing handle", async (t) => {
  const { runtime, spec, setMode, events, socketAvailable } =
    await interactiveFixture(t);
  if (!socketAvailable)
    return t.skip("Unix socket bind is blocked by the execution sandbox");
  const plain = await runtime.create({});
  await assert.rejects(
    runtime.attachTerminal(plain, { argv: ["claude"] }),
    /unsupported/,
  );
  await runtime.destroy(plain);
  const handle = await createBound(runtime, { ...spec, maxLifetimeMs: 1500 });
  const invalid: TerminalCommand[] = [
    { argv: [] },
    { argv: Array<string>(65).fill("x") },
    { argv: ["claude", "x\0y"] },
    { argv: ["claude"], workdir: "/workspace" } as unknown as TerminalCommand,
    { argv: ["claude"], env: { lowercase: "x" } },
    { argv: ["claude"], env: { ANTHROPIC_API_KEY: "fixture" } },
    { argv: ["claude"], env: { DATABASE_PASSWORD: "fixture" } },
    { argv: ["claude"], env: { HOME: "/state" } },
    { argv: ["claude"], env: { PATH: "/bin" } },
    { argv: ["claude"], env: { LO_: "fixture" } },
    { argv: ["claude"], env: { LO_lowercase: "fixture" } },
    { argv: ["claude"], env: { ["LO_" + "X".repeat(41)]: "fixture" } },
    { argv: ["claude"], env: { TERM: "x\0y" } },
    { argv: ["claude"], env: { TERM: "x\ny" } },
    { argv: ["claude"], env: { TERM: "x\ry" } },
    { argv: ["claude"], env: { TERM: "é".repeat(513) } },
    { argv: ["ANTHROPIC_API_KEY=fixture", "claude"], env: { TERM: "x" } },
  ];
  for (const command of invalid)
    await assert.rejects(
      runtime.attachTerminal(handle, command),
      /invalid-input/,
    );
  await setMode("terminal-sleep");
  const hanging = runtime.attachTerminal(handle, { argv: ["claude"] });
  await assert.rejects(
    runtime.attachTerminal(handle, { argv: ["claude"] }),
    /busy/,
  );
  await assert.rejects(hanging, /lifetime-expired/);
  assert.deepEqual((await events()).at(-1)?.args, [
    "exec",
    "-t",
    "--workdir",
    "/repo",
    handle.id,
    "--",
    "claude",
  ]);
  await assert.rejects(
    runtime.attachTerminal(handle, { argv: ["claude"] }),
    /lifetime-expired/,
  );
  await runtime.destroy(handle);
});

test("volume create tolerates existing volumes and rejects other failures and invalid names", async (t) => {
  const { runtime, events, setMode } = await fixture(t);
  await assert.rejects(runtime.createVolume("-o"), /invalid-input/);
  await assert.rejects(runtime.removeVolume("lo-../../"), /invalid-input/);
  assert.deepEqual(await runtime.createVolume("lo-session"), { reused: false });
  await setMode("volume-exists");
  assert.deepEqual(await runtime.createVolume("lo-session"), { reused: true });
  await setMode("volume-fail");
  await assert.rejects(runtime.createVolume("lo-session"), /backend-failure/);
  await assert.rejects(runtime.removeVolume("lo-session"), /backend-failure/);
  await setMode("normal");
  await runtime.removeVolume("lo-session");
  assert.deepEqual(
    (await events()).map(({ args }) => args),
    [
      ["volume", "create", "lo-session"],
      ["volume", "create", "lo-session"],
      ["volume", "create", "lo-session"],
      ["volume", "remove", "lo-session"],
      ["volume", "remove", "lo-session"],
    ],
  );
});

test("create checks gateway availability after asynchronous provider credential acquisition", async (t) => {
  const { config, events } = await fixture(t);
  const provider = {
    host: "api.anthropic.com",
    secretEnv: "ANTHROPIC_API_KEY",
    header: "x-api-key" as const,
  };
  let grant = true;
  const runtime = new MicrosandboxRuntime({
    ...config,
    providers: [provider],
    gatewayPassword() {
      if (!grant) throw new Error("gateway unavailable");
      return gatewayPassword;
    },
    credentials: {
      async withAccessToken(consume) {
        await Promise.resolve();
        grant = false;
        return consume("fixture-token");
      },
    },
  });
  await assert.rejects(
    createBound(runtime, { provider, egressGateway: gateway }),
    /backend-failure/,
  );
  assert.equal(
    (await events()).some(({ args }) => args[0] === "create"),
    false,
  );
});

test("Microsandbox emits both declared mount modes and keeps managed settings read-only", async (t) => {
  const { config, events } = await fixture(t);
  const root = dirname(config.home);
  const managed = join(root, "managed.json");
  const volume = join(root, "volume");
  const directory = join(volume, "fixture");
  await writeFile(managed, "{}", { mode: 0o600 });
  await mkdir(volume, { mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  const runtime = new MicrosandboxRuntime({
    ...config,
    profiles: new ProfileCatalog({ base: { image }, concierge: { image } }),
    gatewayPassword: () => gatewayPassword,
  });
  for (const readOnly of [true, false]) {
    const spec: SandboxSpec = {
      ...(readOnly
        ? {
            claude: true,
            claudeManagedSettings: managed,
            egressGateway: gateway,
          }
        : { profile: "concierge", interactive: { volumeShell: true } }),
      mounts: [{ hostPath: directory, guestPath: "/mnt/fixture", readOnly }],
    };
    const handle = await createBound(runtime, spec);
    try {
      const { args, envKeys } = (await events())
        .filter(({ args }) => args[0] === "create")
        .at(-1)!;
      assert.equal(
        args[args.indexOf("--mount-dir") + 1],
        `${directory}:/mnt/fixture${readOnly ? ":ro" : ""}`,
      );
      if (readOnly)
        assert.equal(
          args[args.indexOf("--mount-file") + 1],
          `${managed}:/etc/claude-code/managed-settings.json:ro`,
        );
      assert.ok(!args.includes("--secret"));
      assert.ok(!args.includes("--tls-intercept"));
      assert.deepEqual(
        envKeys.filter((key) => key.startsWith("ANTHROPIC")),
        [],
      );
    } finally {
      await runtime.destroy(handle);
    }
  }
  const aliased = join(volume, "alias");
  await symlink(directory, aliased);
  await assert.rejects(
    createBound(runtime, {
      claude: true,
      claudeManagedSettings: managed,
      egressGateway: gateway,
      mounts: [
        { hostPath: aliased, guestPath: "/mnt/fixture", readOnly: true },
      ],
    }),
    /invalid-input/,
  );
  assert.equal(
    (await events()).filter(({ args }) => args[0] === "create").length,
    2,
  );
});

test("Microsandbox stages packages after the tree and selects only non-environment collection members", async (t) => {
  const f = await fixture(t);
  const repository = await repoFixture(f);
  const runtime = new MicrosandboxRuntime({
    ...f.config,
    profiles: new ProfileCatalog({
      base: { image },
      bun: { image },
      "bun-glibc": { image },
    }),
  });
  const directory = (path: string): TarEntryView => ({
    path,
    type: "directory",
    mode: 0o755,
    linkname: "",
    data: new Uint8Array(),
  });
  const environment = {
    archive: writeWorkspaceTar([
      directory("node_modules"),
      directory("packages/a/node_modules"),
    ]),
    outputs: ["node_modules", "packages/a/node_modules"],
    linkTargets: [],
    pathEntries: ["node_modules/.bin", "packages/a/node_modules/.bin"],
  };
  const plan = { profile: "bun", repository, environment } as const;
  // A hostile same-size archive and a case alias both fail before backend create.
  await writeFile(
    repository.tree,
    writeWorkspaceTar([directory("Node_Modules")]),
  );
  await assert.rejects(runtime.create(plan), { code: "env-output-collision" });
  await assert.rejects(
    runtime.create({
      ...plan,
      environment: {
        ...environment,
        archive: writeWorkspaceTar([
          directory("outside"),
          directory("packages/a/node_modules"),
        ]),
      },
    }),
    { code: "env-build-failed" },
  );
  assert.ok(!(await f.events()).some(({ args }) => args[0] === "create"));

  await writeFile(
    repository.tree,
    writeWorkspaceTar([directory("packages/a")]),
  );
  const handle = await runtime.create(plan);
  await runtime.exec(handle, { argv: ["bun", "test"], timeoutMs: 10_000 });
  await runtime.collect(handle, { tree: true });
  await runtime.destroy(handle);

  const events = await f.events();
  const create = events.find(({ args }) => args[0] === "create")!;
  assert.match(
    create.copyFiles?.at(-1) ?? "",
    /\/environment\.tar:\/tmp\/agent-bootstrap-environment\.tar$/,
  );
  const commands = events
    .filter(({ args }) => args[0] === "exec")
    .map(({ args }) => args.slice(args.indexOf("--") + 1));
  assert.match(
    commands[0]![2]!,
    /tar -xf .*tree\.tar .* && tar -xf .*environment\.tar -C \/workspace && rm -f .*environment\.tar/,
  );
  assert.match(commands[1]![2]!, /export PATH=/);
  assert.equal(commands[1]![4], "");
  assert.equal(
    commands[1]![5],
    "/workspace/node_modules/.bin:/workspace/packages/a/node_modules/.bin",
  );
  assert.deepEqual(commands[1]!.slice(-2), ["bun", "test"]);
  const javaBin = "/opt/agent-bootstrap-tools/tools/java/temurin-27.0.1/bin";
  const wrapped = spawnSync(
    "/bin/sh",
    [
      ...commands[1]!.slice(1, 4),
      javaBin,
      commands[1]![5]!,
      "/bin/sh",
      "-c",
      'printf "%s" "$PATH"',
    ],
    { encoding: "utf8" },
  );
  assert.equal(wrapped.status, 0, wrapped.stderr);
  assert.equal(
    wrapped.stdout,
    `/usr/local/bin:${javaBin}:/usr/bin:/bin:/usr/sbin:/sbin:${commands[1]![5]}`,
  );
  const pack = commands[2]!;
  assert.deepEqual(pack.slice(-2), [
    "./node_modules",
    "./packages/a/node_modules",
  ]);

  const verification = await runtime.create({
    ...plan,
    profile: "bun-glibc",
    verification: true,
  });
  try {
    const { command } = configuredVerification({
      profile: "bun-glibc",
      argv: ["bun", "test"],
    });
    await runtime.exec(verification, command);
    const [extract, prepare, capture] = (await f.events())
      .filter(
        ({ args }) => args[0] === "exec" && args.includes(verification.id),
      )
      .map(({ args }) => args.slice(args.indexOf("--") + 1));
    assert.match(extract![2]!, /tar -xf .*environment\.tar -C \/workspace/);
    assert.match(prepare![2]!, /chown -hR 1000:1000 -- \/workspace$/);
    assert.match(
      capture![2]!,
      /AGENT_BOOTSTRAP_ENV_PATH="\$2"; shift 2; exec "\$@"$/,
    );
    assert.doesNotMatch(capture![2]!, /export PATH=/);
    assert.equal(capture![5], commands[1]![5]);
    assert.deepEqual(capture!.slice(6), [
      "/bin/sh",
      "-c",
      verificationShellScript,
      "verification-shell",
      ...command.argv.slice(2),
    ]);
  } finally {
    await runtime.destroy(verification);
  }

  const workspace = join(f.home, "collection-fixture");
  const collection = join(f.home, "collection.tar");
  for (const path of [
    "node_modules",
    "packages/a/node_modules",
    "packages/a/nested/node_modules",
  ]) {
    await mkdir(join(workspace, path), { recursive: true });
    await writeFile(join(workspace, path, "fixture"), "fixture");
  }
  await writeFile(join(workspace, "packages/a/source"), "source");
  const script = pack[4]!
    .replace('"/workspace"', JSON.stringify(workspace))
    .replace('"/bin/tar"', '"/usr/bin/tar"')
    .replace("128 * 1024", "35")
    .replaceAll(
      '"/tmp/agent-bootstrap-collect.tar"',
      JSON.stringify(collection),
    );
  const packed = spawnSync(
    process.execPath,
    ["--cwd", f.home, "-e", script, ...pack.slice(5)],
    { env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  assert.equal(packed.status, 0);
  const bytes = await readFile(collection);
  const directories = readTar(bytes)
    .filter(({ type }) => type === "directory")
    .map(({ path }) => path)
    .sort();
  assert.deepEqual(directories, [
    "packages",
    "packages/a",
    "packages/a/nested",
    "packages/a/nested/node_modules",
  ]);
  const files = workspaceFiles(bytes, environment.outputs);
  assert.deepEqual([...files.keys()].sort(), [
    "packages/a/nested/node_modules/fixture",
    "packages/a/source",
  ]);
});

test(
  "a timed-out WorkSession capture preserves a successful command result",
  { timeout: 10_000 },
  async (t) => {
    const f = await fixture(t);
    const handle = await f.runtime.create({ maxLifetimeMs: 4000 });
    try {
      await f.setMode("work-session-timeout");
      const result = await f.runtime.exec(handle, {
        argv: ["fixture-stdin"],
        timeoutMs: 1000,
        workSession: { capture: "fixture-work-session" },
      });
      assert.equal(result.status, "exited");
      assert.equal(result.exitCode, 0);
      assert.equal(
        Buffer.from(result.workSession!).toString(),
        "session-state-capture-timeout\n",
      );
    } finally {
      await f.runtime.destroy(handle);
    }
  },
);
