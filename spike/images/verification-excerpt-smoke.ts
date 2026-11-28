import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configuredVerification } from "../../src/local-orchestrator/verification.ts";
import { MicrosandboxRuntime } from "../../src/microsandbox.ts";
import { parseProfileLock, profileCatalog } from "../../src/profile-lock.ts";
import {
  VERIFICATION_FAILURE_VERDICT,
  VERIFICATION_TAIL_LIMIT,
  VERIFICATION_TAIL_PATH,
  type SandboxHandle,
} from "../../src/sandbox-runtime.ts";
import {
  verificationExcerptFrame,
  verificationExcerptHeader,
  verificationTailHeader,
} from "../../src/verification-output.ts";

const oversizedLine = Buffer.alloc(VERIFICATION_TAIL_LIMIT, "x");
const fixture = Buffer.concat([
  Buffer.from("failsafe\n"),
  oversizedLine,
  Buffer.from("\nexpected 1\n"),
  oversizedLine,
  Buffer.from("\nsetup\nError: left\0right "),
  Uint8Array.of(0xff),
  Buffer.from("\n"),
  Buffer.alloc(200_000, "x"),
  Buffer.from("\n✗ second case\nfooter\n"),
]);

async function collectTail(
  runtime: MicrosandboxRuntime,
  handle: SandboxHandle,
) {
  const { files } = await runtime.collect(handle, { verificationTail: true });
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(file?.path, VERIFICATION_TAIL_PATH);
  assert.ok(file && file.bytes.byteLength <= VERIFICATION_TAIL_LIMIT);
  return Buffer.from(file.bytes);
}

async function main() {
  const [binary] = process.argv.slice(2);
  const home = process.env.MSB_HOME;
  assert.ok(binary && isAbsolute(binary), "Pass the absolute msb executable");
  assert.ok(home && isAbsolute(home), "Set MSB_HOME with the cached profiles");
  const lock = parseProfileLock(
    await readFile(
      new URL("../../images/profiles.lock.json", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(lock.base && lock.profiles.bun && lock.profiles.browser);
  const local = fileURLToPath(new URL("../../.local/", import.meta.url));
  await mkdir(local, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(local, "verification-excerpt-"));
  try {
    const runtime = new MicrosandboxRuntime({
      binary,
      home,
      profiles: profileCatalog(lock.base, lock),
      stagingRoot: join(root, "sandboxes"),
    });
    for (const profile of ["bun", "browser"] as const) {
      const timeoutHandle = await runtime.create({
        profile,
        verification: true,
      });
      let timeoutExcerptBytes: number;
      try {
        const { command } = configuredVerification({
          profile,
          argv: [
            "/bin/sh",
            "-c",
            "printf 'Error: deadline fixture\\n'; sleep 30",
          ],
          timeoutMs: 2_000,
        });
        const result = await runtime.exec(timeoutHandle, command);
        assert.equal(result.status, "timed-out", profile);
        const excerpt = await collectTail(runtime, timeoutHandle);
        assert.equal(
          excerpt.toString(),
          verificationExcerptFrame +
            verificationExcerptHeader +
            "Error: deadline fixture\n" +
            verificationTailHeader +
            "Error: deadline fixture\n",
        );
        timeoutExcerptBytes = excerpt.byteLength;
      } finally {
        await runtime.destroy(timeoutHandle);
      }

      const handle = await runtime.create({
        profile,
        verification: true,
        files: [{ path: "diagnostic.log", bytes: fixture }],
      });
      try {
        const tools = await runtime.exec(handle, {
          argv: [
            "/bin/sh",
            "-ec",
            `awk_command=$(command -v awk)
            awk_path=$(readlink -f "$(command -v awk)" 2>/dev/null) || awk_path=$awk_command
            awk_version=$(awk --version 2>&1 | head -1) || awk_version=
            printf '%s\\n' "$awk_path" "$awk_version"
            for utility in timeout mktemp tr; do
              command -v "$utility" || exit 1
            done`,
          ],
          timeoutMs: 5_000,
        });
        assert.equal(tools.status, "exited", profile);
        assert.equal(tools.exitCode, 0, "Expected awk, timeout, mktemp and tr");
        const [awkPath, awkVersion, timeoutPath, mktempPath, trPath] =
          Buffer.from(tools.stdout).toString().split("\n");
        assert.ok(awkPath && timeoutPath && mktempPath && trPath);

        const timeout = await runtime.exec(handle, {
          argv: [
            "/bin/sh",
            "-c",
            `LC_ALL=C timeout 2 awk 'BEGIN { for (;;) {} }'; printf '%s' "$?"`,
          ],
          timeoutMs: 5_000,
        });
        assert.equal(timeout.status, "exited", profile);
        assert.equal(timeout.exitCode, 0);
        const timeoutCode = Buffer.from(timeout.stdout).toString();
        if (profile === "browser") assert.equal(timeoutCode, "124");
        else assert.match(timeoutCode, /^(124|143)$/);

        const { command } = configuredVerification({
          profile,
          argv: ["/bin/sh", "-c", "cat diagnostic.log; exit 1"],
          timeoutMs: 10_000,
        });
        const result = await runtime.exec(handle, command);
        assert.equal(result.status, "exited", profile);
        assert.equal(result.exitCode, 0);
        assert.equal(
          Buffer.from(result.stdout).toString(),
          VERIFICATION_FAILURE_VERDICT,
        );
        assert.equal(result.stderr.byteLength, 0);

        const excerpt = await collectTail(runtime, handle);
        assert.deepEqual(
          excerpt,
          Buffer.concat([
            Buffer.from(
              verificationExcerptFrame +
                verificationExcerptHeader +
                "…\nexpected 1\n…\nsetup\nError: leftright ",
            ),
            Uint8Array.of(0xff),
            Buffer.from(
              "\n…\n✗ second case\nfooter\n" +
                verificationTailHeader +
                "✗ second case\nfooter\n",
            ),
          ]),
        );
        console.log(
          JSON.stringify({
            profile,
            awkPath,
            awkVersion,
            tools: { timeout: timeoutPath, mktemp: mktempPath, tr: trPath },
            timeoutCode,
            excerptBytes: excerpt.byteLength,
            timeoutExcerptBytes,
          }),
        );
      } finally {
        await runtime.destroy(handle);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
