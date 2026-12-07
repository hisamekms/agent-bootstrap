import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import {
  mkdir,
  mkdtemp,
  lstat,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteAudit } from "../src/audit.ts";
import {
  claudeCodeCommand,
  claudeCodeGuestSetup,
  claudeCodeProvider,
  claudeCodeTools,
  secretFileLauncherTemplate,
  secretFilePlaceholderCleanup,
} from "../src/claude-code.ts";
import { managedClaudeSettings } from "../src/local-orchestrator/claude-policy.ts";
import { withActorSecret } from "../src/local-orchestrator/secret-launch.ts";
import { CLAUDE_ENVIRONMENT_SETUP } from "../src/sandbox-runtime.ts";
import {
  createSecretFileSender,
  createSecretScreen,
  openSecretFileDelivery,
  SECRET_TOOL_DIRS,
} from "../src/secret-file.ts";
import { checkSecretWorkspace } from "../src/workspace-tree.ts";
import { type TarEntryView, writeWorkspaceTar } from "../src/oci-image.ts";

const auth = { mode: "secret-file", variable: "TOOL_TOKEN" } as const;

test("actor launch refuses an untested variable before reading Keychain or opening a channel", async () => {
  const config = {
    secrets: { tool: { keychainService: "fixture-private-service" } },
    secretEnv: { TOOL_TOKEN: { secret: "tool", actors: ["Executor"] } },
  } as const;
  await assert.rejects(
    withActorSecret(
      config,
      "/missing-fixture-state",
      auth.variable,
      "fixture-image",
      "/fixture-target",
      async () => assert.fail("actor launched before passing the self-test"),
      async () => assert.fail("Keychain read before passing the self-test"),
    ),
    {
      next: "agent-bootstrap secrets test TOOL_TOKEN --target /fixture-target",
    },
  );
});

test("secret-file Claude command stages a restricted launcher and drops privileges", () => {
  const task = {
    role: "Worker",
    model: "fixture",
    prompt: "Treat this as data: $1",
    shell: true,
    maxTurns: 1,
    timeoutMs: 1000,
  } as const;
  const command = claudeCodeCommand(task, auth);
  const script = command.argv[2]!;
  assert.equal(command.claudeSecretVariable, auth.variable);
  assert.equal(command.argv[4], task.prompt);
  const bootstrap = command.argv[6]!;
  assert.ok(
    bootstrap.startsWith(claudeCodeGuestSetup(undefined, "alpine", true)),
  );
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", bootstrap]).status, 0);
  assert.match(script, /\/bin\/sh -ec "\$3"/);
  for (const part of [
    "--bare",
    "--allowedTools",
    "MSB_",
    "LO_MOUNT_CONFIG_DIR",
  ])
    assert.ok(!script.includes(part), part);
  for (const part of [
    "env -i",
    "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1",
    "CLAUDE_CODE_DISABLE_AUTO_MEMORY=1",
    "CLAUDE_CODE_SKIP_PROMPT_HISTORY=1",
    'test "$verify_uid" = 1000 && test "$(id -g verify)" = 1000',
    "deluser verify",
    "rm -rf -- /home/verify",
    "adduser -D -H -u 1000 -s /bin/sh agent",
    "claude_config=/home/agent/run/config",
    'TMPDIR="$claude_tmp"',
    "ulimit -Sc 0",
    "ulimit -Hc 0",
    "GIT_CONFIG_NOSYSTEM=1",
    "GIT_CONFIG_GLOBAL=/dev/null",
    "GIT_CONFIG_KEY_0=core.fsmonitor",
    "GIT_CONFIG_VALUE_0=false",
    "GIT_CONFIG_KEY_1=core.hooksPath",
    "GIT_CONFIG_VALUE_1=/dev/null",
    "GIT_CONFIG_KEY_2=core.pager",
    "GIT_CONFIG_VALUE_2=cat",
    "GIT_CONFIG_KEY_3=core.sshCommand",
    "GIT_CONFIG_VALUE_3=false",
    "chown -hR agent:agent /workspace",
    "mount -t tmpfs",
    "file=/run/secrets/TOOL_TOKEN",
    'chmod 400 "$file"',
    "socat -t 5",
    "agent-bootstrap-bwrap-failed",
    "bwrap --ro-bind / / --unshare-all --proc /proc --dev /dev",
    "--tools 'Read,Glob,Grep,Edit,Write,Bash'",
  ])
    assert.ok(script.includes(part) || bootstrap.includes(part), part);
  const remove = script.indexOf('rm "$file"');
  const unset = script.indexOf("unset secret");
  const drop = script.indexOf('/bin/busybox su -p -s /bin/sh -c "IFS=');
  assert.ok(
    remove >= 0 &&
      script.indexOf("ulimit -Sc 0") < script.indexOf("socat -t 5") &&
      script.indexOf("ulimit -Hc 0") < script.indexOf("socat -t 5") &&
      remove < drop &&
      drop < unset &&
      unset < script.indexOf("/tmp/claude -p"),
  );
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", script]).status, 0);

  const probe = claudeCodeCommand({ ...task, secretFileProbe: true }, auth)
    .argv[2]!;
  for (const part of [
    "agent-bootstrap-bwrap-ok",
    "agent-observer",
    "agent-crash-status",
  ]) {
    assert.ok(!script.includes(part), part);
    assert.ok(probe.includes(part), part);
  }
  const baseUrl = "https://" + "a".repeat(253) + ":65535";
  for (const environment of [false, true]) {
    const largestProbe = claudeCodeCommand(
      {
        ...task,
        model: "m".repeat(81),
        maxTurns: 50,
        secretFileProbe: true,
        baseUrl,
        environment,
        commitMessageRequired: true,
      },
      { ...auth, variable: "V".repeat(58) + "_TOKEN" },
    );
    assert.ok(largestProbe.argv.every((arg) => arg.length <= 8192));
    const largestScript = largestProbe.argv[2]!;
    const saveBaseUrl = largestScript.indexOf('tool_base_url="$3"');
    assert.ok(
      saveBaseUrl >= 0 && saveBaseUrl < largestScript.indexOf("set --"),
    );
    assert.ok(largestScript.includes('BASE_URL="$tool_base_url"'));
    assert.equal(largestProbe.argv[6], baseUrl);
    assert.equal(largestProbe.argv[7], command.argv[6]);
    assert.match(largestScript, /\/bin\/sh -ec "\$4"/);
    assert.equal(spawnSync("/bin/sh", ["-n", "-c", largestScript]).status, 0);
    if (environment) {
      const check = largestScript.indexOf(
        `test ! -L ${CLAUDE_ENVIRONMENT_SETUP}`,
      );
      const setup = largestScript.indexOf(
        `/bin/sh ${CLAUDE_ENVIRONMENT_SETUP} "$claude_home"`,
      );
      const cleanup = largestScript.indexOf(
        `rm -f ${CLAUDE_ENVIRONMENT_SETUP}`,
      );
      assert.ok(check >= 0 && check < setup && setup < cleanup);
      assert.ok(cleanup < largestScript.indexOf("env -i"));
    }
  }
  assert.ok(probe.length <= 8192);
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", probe]).status, 0);
  const launch = /\/bin\/sh -ec '([\s\S]+)' tool-secret/.exec(probe)?.[1];
  assert.ok(launch);
  assert.equal(spawnSync("/bin/sh", ["-n", "-c", launch]).status, 0);

  const install = { binary: "/fixture/claude", packageDir: "/fixture/apks" };
  const names = claudeCodeTools(install, "alpine", auth).map(
    ({ hostPath }) => hostPath,
  );
  for (const name of [
    "bubblewrap-0.12.0-r0.apk",
    "libcap2-2.78-r0.apk",
    "socat-1.8.1.3-r0.apk",
  ])
    assert.ok(names.includes("/fixture/apks/" + name), name);
  assert.equal(claudeCodeTools(install).length, 5);
  assert.throws(() => claudeCodeCommand(task, auth, "debian"));
  assert.throws(() =>
    claudeCodeCommand(task, { ...auth, variable: "LD_UNSAFE_SECRET" }),
  );
  assert.throws(() => claudeCodeProvider(auth));
});

test("secret-file Worker scans and cleans placeholders in the root launcher", () => {
  const task = {
    model: "fixture",
    prompt: "Fixture",
    maxTurns: 1,
    timeoutMs: 1000,
  } as const;
  const snippet = secretFilePlaceholderCleanup();
  const templates = secretFileLauncherTemplate();
  assert.ok(templates.includes(snippet));
  for (const secretFileProbe of [false, true]) {
    const { argv } = claudeCodeCommand(
      { ...task, role: "Worker", secretFileProbe },
      auth,
    );
    assert.equal(argv[5], snippet);
    const script = argv[2]!;
    const save = script.indexOf('placeholder_cleanup="$2"');
    assert.ok(save >= 0 && save < script.indexOf("set --"));
    const root =
      /\/bin\/sh -ec '([\s\S]+)' tool-secret "\$placeholder_cleanup"/.exec(
        script,
      )?.[1];
    assert.ok(root);
    const scan = root.indexOf('eval "$1"; shift; snapshot_placeholders');
    const drop = root.indexOf('/bin/busybox su -p -s /bin/sh -c "IFS=');
    const wait = root.indexOf('wait "$tool" || status=$?');
    const cleanup = root.indexOf("clean_placeholders ||");
    assert.ok(scan >= 0 && scan < drop && drop < wait && wait < cleanup);
    assert.ok(cleanup < root.indexOf('exit "$status"'));
    if (secretFileProbe) {
      assert.ok(scan < root.indexOf("samples=$(mktemp"));
      assert.ok(root.indexOf('wait "$observer"') < cleanup);
    }
  }
  for (const role of ["Planner", "Reviewer"] as const) {
    const { argv } = claudeCodeCommand({ ...task, role }, auth);
    assert.equal(argv.length, 5);
    assert.doesNotMatch(argv[2]!, /snapshot_placeholders|clean_placeholders/);
  }
});

test("placeholder cleanup removes only new empty regular files outside root .git", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "ab-placeholder-")));
  try {
    const root = join(temp, "work ' tree");
    const subdir = join(root, "sub\nline");
    const git = join(root, ".git");
    const target = join(temp, "target");
    const manifest = join(temp, "manifest");
    await mkdir(subdir, { recursive: true });
    await mkdir(git);
    await mkdir(target);
    await writeFile(join(target, ".env"), "");
    await writeFile(join(subdir, ".env.local"), "");
    const script = `${secretFilePlaceholderCleanup(root)}
snapshot_placeholders
stat_path="$placeholders/before"
test -f "$stat_path"
ls -ld "$stat_path" > "$1"
: > "${root}/.env"
: > "${subdir}/.npmrc"
printf data > "${root}/yarn.lock"
ln -s "${target}/.env" "${root}/bunfig.toml"
ln -s "${target}" "${root}/linked"
: > "${git}/.yarnrc"
: > "${root}/unrelated"
: > "${root}/.env.test"
bash() {
  rm "${root}/.env.test"
  mkdir "${root}/.env.test"
  : > "${root}/.env.test/unrelated"
  command bash "$@"
}
clean_placeholders`;
    const result = spawnSync("/bin/sh", ["-ec", script, "fixture", manifest]);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.match(await readFile(manifest, "utf8"), /^-rw-------[ @+]/);
    for (const path of [join(root, ".env"), join(subdir, ".npmrc")]) {
      await assert.rejects(lstat(path), { code: "ENOENT" });
    }
    for (const path of [
      join(subdir, ".env.local"),
      join(git, ".yarnrc"),
      join(root, "unrelated"),
      join(root, ".env.test", "unrelated"),
      join(target, ".env"),
    ]) {
      assert.equal((await lstat(path)).size, 0, path);
    }
    assert.equal(await readFile(join(root, "yarn.lock"), "utf8"), "data");
    assert.ok((await lstat(join(root, "bunfig.toml"))).isSymbolicLink());
    assert.ok((await lstat(join(root, "linked"))).isSymbolicLink());
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("secret-file managed settings require the Bash sandbox and constrain file tools", () => {
  const settings = managedClaudeSettings("Executor", true, [], auth.mode);
  assert.deepEqual(settings.sandbox, {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    network: { allowManagedDomainsOnly: true, allowedDomains: [] },
    filesystem: {
      denyRead: [
        "/run/secrets",
        "/etc/claude-code",
        SECRET_TOOL_DIRS.home,
        SECRET_TOOL_DIRS.config,
      ],
      allowWrite: [SECRET_TOOL_DIRS.tmp],
      denyWrite: ["/workspace/.git/config", "/workspace/.git/hooks"],
    },
  });
  assert.equal(settings.disableAllHooks, true);
  assert.equal(settings.allowManagedPermissionRulesOnly, true);
  assert.ok(settings.permissions.allow.includes("Bash"));
  assert.ok(
    !managedClaudeSettings("Executor").permissions.allow.includes("Bash"),
  );
  for (const deny of [
    "WebFetch",
    "WebSearch",
    "Agent",
    "Skill",
    "Read(//proc/**)",
    "Glob(//home/agent/run/config/**)",
    "Write(//workspace/.git/config)",
    "Edit(//workspace/.git/hooks/**)",
  ])
    assert.ok(settings.permissions.deny.includes(deny), deny);
  assert.ok(
    !managedClaudeSettings(
      "Reviewer",
      false,
      [],
      auth.mode,
    ).permissions.allow.includes("Bash"),
  );
  assert.ok(!Object.hasOwn(managedClaudeSettings("Executor", true), "sandbox"));
});

test("secret-file sender awaits delivery audit and reserves the armed channel", async () => {
  const value = Buffer.from("fixture-value-once");
  const sender = createSecretFileSender(value);
  const order: string[] = [];
  const gate = Promise.withResolvers<void>();
  const sent: Buffer[] = [];
  const write = async (bytes: Buffer) => {
    order.push("write");
    sent.push(Buffer.from(bytes));
    return "acknowledged" as const;
  };
  try {
    assert.equal(await sender.send(write), false);
    sender.authorize({
      async beforeSend() {
        order.push("audit-start");
        await gate.promise;
        order.push("audit-committed");
      },
      async afterSend(result) {
        order.push(result);
      },
    });
    const first = sender.send(write);
    assert.equal(await sender.send(write), false);
    assert.deepEqual(order, ["audit-start"]);
    gate.resolve();
    assert.equal(await first, true);
    assert.equal(await sender.send(write), false);
    assert.deepEqual(order, [
      "audit-start",
      "audit-committed",
      "write",
      "acknowledged",
    ]);
    assert.deepEqual(sent, [value]);
    assert.ok(!JSON.stringify(sender).includes(value.toString()));
  } finally {
    sender.close();
  }
});

test("secret-file sender refuses after audit failure and records unknown on write failure", async () => {
  const failed = createSecretFileSender(Buffer.from("fixture"));
  const incomplete = createSecretFileSender(Buffer.from("fixture"));
  try {
    failed.authorize({
      async beforeSend() {
        throw new Error("Audit unavailable");
      },
      async afterSend() {
        assert.fail("Unexpected delivery outcome");
      },
    });
    await assert.rejects(
      failed.send(async () => {
        assert.fail("Unexpected write");
      }),
      /Audit unavailable/,
    );
    assert.equal(
      await failed.send(async () => {
        assert.fail("Unexpected retry");
      }),
      false,
    );
    const reports: string[] = [];
    incomplete.authorize({
      async beforeSend() {},
      async afterSend(outcome) {
        reports.push(outcome);
      },
    });
    await assert.rejects(
      incomplete.send(async () => {
        throw new Error("Interrupted");
      }),
      /Interrupted/,
    );
    assert.deepEqual(reports, ["unknown"]);
  } finally {
    failed.close();
    incomplete.close();
  }
});

test("secret-file Unix channel refuses pre-arm connections and requires peer acknowledgment", async () => {
  const dir = await mkdtemp("/tmp/secret-socket-");
  try {
    for (const acknowledge of [true, false]) {
      const value = Buffer.from("socket-fixture");
      const channel = await openSecretFileDelivery(dir, auth.variable, value);
      const outcome = Promise.withResolvers<string>();
      const read = (ack: boolean) =>
        new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const socket = createConnection({
            path: channel.hostPath,
            allowHalfOpen: true,
          });
          // Length-prefixed frame: 8 ASCII digits, then the value. The
          // client acknowledges with "A" only after the whole frame.
          let answered = false;
          socket.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
            const data = Buffer.concat(chunks);
            if (answered || data.length < 8) return;
            const length = Number(data.subarray(0, 8).toString());
            if (data.length < 8 + length) return;
            answered = true;
            if (ack) socket.end("A");
            else socket.end();
          });
          socket.on("end", () => {
            if (!answered) socket.end();
          });
          socket.on("close", () => {
            const data = Buffer.concat(chunks);
            resolve(data.length >= 8 ? data.subarray(8) : data);
          });
          socket.on("error", reject);
        });
      try {
        assert.equal((await read(false)).length, 0);
        let committed = false;
        channel.authorize({
          async beforeSend() {
            committed = true;
          },
          async afterSend(result) {
            assert.ok(committed);
            outcome.resolve(result);
          },
        });
        assert.deepEqual(await read(acknowledge), value);
        assert.equal(
          await outcome.promise,
          acknowledge ? "acknowledged" : "unknown",
        );
        await channel.close();
        assert.equal(channel.acknowledged, acknowledge);
      } finally {
        channel.clearScreen();
        await channel.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("secret scanner catches every overlapping window at every alignment", () => {
  const value = Buffer.from(
    "あいうえお-0123456789-middle-fixture-abcdefghijklmnopqrst",
  );
  const screen = createSecretScreen(value);
  try {
    for (let offset = 0; offset <= value.length - 16; offset++)
      for (let padding = 0; padding < 15; padding++)
        assert.ok(
          screen.matches(
            Buffer.concat([
              Buffer.alloc(padding, 42),
              value.subarray(offset, offset + 16),
              Buffer.from("!"),
            ]),
          ),
          `offset=${offset}, padding=${padding}`,
        );
    assert.ok(!screen.matches(value.subarray(0, 15)));
    assert.ok(!screen.matches("unrelated output"));
  } finally {
    screen.close();
  }
  assert.ok(!screen.matches(value));
  const short = createSecretScreen(Buffer.from("fixture"));
  assert.ok(short.matches("a fixture response"));
  assert.ok(!short.matches("fixtur"));
  short.close();
});

test("secret workspace rejects absolute and escaping repository symlinks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "secret-tree-"));
  try {
    const workspace = join(dir, "work");
    const archive = join(dir, "tree.tar");
    await mkdir(join(workspace, "sub"), { recursive: true });
    await writeFile(join(workspace, "file"), "fixture");
    await symlink("../file", join(workspace, "sub", "safe"));
    const tar = async (path = ".") => {
      const process = spawnSync(
        "/usr/bin/tar",
        ["-cf", archive, "-C", workspace, path],
        {
          env: { PATH: "/usr/bin:/bin", COPYFILE_DISABLE: "1" },
        },
      );
      assert.equal(process.status, 0);
      return readFile(archive);
    };
    checkSecretWorkspace(await tar(), 64 * 1024);
    checkSecretWorkspace(await tar("sub/safe"), 64 * 1024);
    for (const target of ["/outside-fixture", "../../outside-fixture"]) {
      const unsafe = join(workspace, "sub", "unsafe");
      await symlink(target, unsafe);
      const data = await tar();
      assert.throws(
        () => checkSecretWorkspace(data, 64 * 1024),
        /Unsafe secret-run workspace entry|absolute workspace entry name/,
      );
      await rm(unsafe);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Root runs chown over the Verification tree, so hard links must stay inside it.
test("secret workspace keeps hard links inside the tree", () => {
  const entry = (
    path: string,
    type: TarEntryView["type"],
    linkname = "",
  ): TarEntryView => ({
    path,
    type,
    mode: 0o644,
    data: Buffer.from(type === "file" ? "fixture" : ""),
    linkname,
  });
  checkSecretWorkspace(
    writeWorkspaceTar([
      entry("file", "file"),
      entry("link", "hardlink", "file"),
    ]),
    64 * 1024,
  );
  for (const target of ["/etc/shadow", "../etc/passwd", "sub/../../x"])
    assert.throws(
      () =>
        checkSecretWorkspace(
          writeWorkspaceTar([entry("link", "hardlink", target)]),
          64 * 1024,
        ),
      /absolute workspace entry name|path contains '\.\.'/,
    );
});

test("secret-file audit evidence accepts the variable name as delivery metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "secret-audit-"));
  const audit = new SqliteAudit(join(dir, "audit.sqlite"));
  try {
    const invocationId = randomUUID();
    const event = {
      invocationId,
      role: "Worker",
      kind: "operation.requested",
      operation: "sandbox.exec",
    } as const;
    assert.throws(() =>
      audit.append({
        ...event,
        detail: { event: "secret.served", variable: "fixture-value-once" },
      }),
    );
    audit.append({
      ...event,
      detail: { event: "secret.served", variable: auth.variable },
    });
    assert.deepEqual(audit.readExecution(invocationId).auditEvents[0]?.detail, {
      event: "secret.served",
      variable: auth.variable,
    });
  } finally {
    audit.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("exact WorkSession screen finds encoded values at any offset", () => {
  const value = Buffer.from("fictional/+ opaque-marker".repeat(4) + "¾");
  const screen = createSecretScreen(value);
  for (let prefix = 0; prefix < 3; prefix++) {
    const wrapped = Buffer.concat([
      Buffer.from("xyz".slice(0, prefix)),
      value,
      Buffer.from(" tail"),
    ]);
    for (const encoding of ["base64", "base64url"] as const) {
      const text = JSON.stringify({ text: wrapped.toString(encoding) });
      assert.equal(screen.matchesExact(Buffer.from(text)), true);
      assert.equal(
        screen.matchesExact(Buffer.from(text.replaceAll("/", "\\/"))),
        true,
      );
      const encoded = wrapped.toString(encoding);
      for (const newline of ["\r\n", "\n", " \t ", "\\r\\n"]) {
        const lines = encoded.slice(0, 76) + newline + encoded.slice(76);
        const data = Buffer.from(
          newline.includes("\\")
            ? '{"text":"' + lines + '"}'
            : JSON.stringify({ text: lines }),
        );
        assert.equal(screen.matchesExact(data), true);
        data.fill(0);
      }
      assert.equal(
        screen.matchesExact(
          Buffer.from(encoded.slice(0, 76) + "\n" + encoded.slice(76)),
        ),
        true,
      );
    }
    const hex = value.toString("hex");
    for (const encoded of [
      hex,
      hex.toUpperCase(),
      hex.slice(0, 13).toUpperCase() + hex.slice(13),
    ]) {
      const data = Buffer.from("x".repeat(prefix) + encoded + " tail");
      assert.equal(screen.matchesExact(data), true);
      data.fill(0);
    }
    const window = value.subarray(4, 20);
    const escaped = Array.from(
      window,
      (byte) => "\\u" + byte.toString(16).padStart(4, "0"),
    ).join("");
    assert.equal(
      screen.matchesExact(
        Buffer.from('{"text":"' + "x".repeat(prefix) + escaped + '"}'),
      ),
      true,
    );
    assert.equal(
      screen.matchesExact(
        Buffer.from(JSON.stringify({ text: "x".repeat(prefix) + escaped })),
      ),
      true,
    );
  }
  assert.equal(
    screen.matchesExact(Buffer.from('{"text":"ordinary transcript"}\n')),
    false,
  );
  screen.close();
  assert.throws(() => screen.matchesExact(Buffer.from("x")), {
    message: "Secret screen is unavailable",
  });
  value.fill(0);
});
