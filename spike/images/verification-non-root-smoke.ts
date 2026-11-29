import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { configuredVerification } from "../../src/local-orchestrator/verification.ts";
import { MicrosandboxRuntime } from "../../src/microsandbox.ts";
import { writeWorkspaceTar, type TarEntryView } from "../../src/oci-image.ts";
import { parseProfileLock, profileCatalog } from "../../src/profile-lock.ts";
import { isBunProfile, ROLE_PROFILES } from "../../src/sandbox-profiles.ts";
import {
  VERIFICATION_FAILURE_VERDICT,
  VERIFICATION_TAIL_PATH,
} from "../../src/sandbox-runtime.ts";
import { verificationSetupScript } from "../../src/verification-output.ts";

const bytes = Buffer.from("fixture\n");
const empty = new Uint8Array();
const entries: TarEntryView[] = [
  {
    path: "existing.txt",
    type: "file",
    mode: 0o644,
    linkname: "",
    data: bytes,
  },
  {
    path: "existing-link",
    type: "symlink",
    mode: 0o777,
    linkname: "existing.txt",
    data: empty,
  },
];
const environment = {
  archive: writeWorkspaceTar([
    {
      path: "node_modules",
      type: "directory",
      mode: 0o755,
      linkname: "",
      data: empty,
    },
    {
      path: "node_modules/.bin",
      type: "directory",
      mode: 0o755,
      linkname: "",
      data: empty,
    },
    {
      path: "node_modules/.bin/fixture",
      type: "file",
      mode: 0o755,
      linkname: "",
      data: Buffer.from("#!/bin/sh\ncat /workspace/existing.txt\n"),
    },
  ]),
  outputs: ["node_modules"],
  linkTargets: [],
  pathEntries: ["node_modules/.bin"],
};

const identityChecks = String.raw`
expect() {
  if ! "$@"; then printf 'check failed: %s\n' "$*" >&2; exit 1; fi
}
expect test "$(id -u):$(id -g)" = 1000:1000
expect test "$HOME" = /home/verify
expect test -w "$HOME"
printf '%s\n' '{"check":"identity","uid":1000,"gid":1000,"home":"/home/verify"}'
groups=$(id -G)
for group in $groups; do expect test "$group" != 0; done
wheel=$(awk -F: '$1 == "wheel" { print $3 }' /etc/group)
if [ -n "$wheel" ]; then
  for group in $groups; do expect test "$group" != "$wheel"; done
fi
printf '{"check":"groups","groups":"%s"}\n' "$groups"
# Listing /proc/self/fd gives ls an extra fd for the directory it reads.
ls -l /proc/self/fd >&2
# The glob itself opens /proc/$$/fd; that descriptor is closed afterwards.
open=
for fd in /proc/$$/fd/*; do
  if readlink "$fd" >/dev/null 2>&1; then open="$open $fd"; fi
done
set -- $open
expect test "$#" = 3
expect test "$1" = /proc/$$/fd/0
expect test "$2" = /proc/$$/fd/1
expect test "$3" = /proc/$$/fd/2
expect test "$(readlink "$1")" = /dev/null
printf '%s\n' '{"check":"descriptors","open":[0,1,2],"stdin":"/dev/null"}'
nnp=$(awk '$1 == "NoNewPrivs:" { print $2 }' /proc/self/status)
if [ -x /usr/bin/setpriv ] || [ -x /bin/setpriv ] ||
   { [ -x /bin/busybox ] && /bin/busybox setpriv --help >/dev/null 2>&1; }; then
  expect test "$nnp" = 1
fi
printf '{"check":"noNewPrivileges","value":%s}\n' "$nnp"
`;

const repositoryChecks = String.raw`
refuse() {
  if "$@" 2>/dev/null; then printf 'unexpected success: %s\n' "$*" >&2; exit 1; fi
}
expect test -p /proc/self/fd/1
expect test "$(cat /review/suite/input.txt)" = fixture
refuse touch /review/suite/forged
printf '%s\n' '{"check":"readOnlyReview"}'
tail=${VERIFICATION_TAIL_PATH}
for path in "$tail" "$tail.full" "$tail.pipe" "$(dirname "$tail")/forged"; do
  refuse touch "$path"
done
printf '%s\n' '{"check":"privateDiagnostics"}'
mkdir protected
chmod 0555 protected
refuse touch protected/forged
printf '%s\n' '{"check":"protectedDirectory"}'
expect test -d .git
expect test "$(stat -c %u existing.txt)" = 1000
expect test "$(stat -c %u existing-link)" = 1000
expect test "$(cat existing-link)" = fixture
printf updated > existing.txt
touch workspace-writable
printf '%s\n' '{"check":"repositoryTree"}'
`;

const environmentChecks = String.raw`
expect test "$(stat -c %u node_modules/.bin/fixture)" = 1000
expect test "$(fixture)" = updated
touch node_modules/writable
printf '%s\n' '{"check":"environmentArchive"}'
`;

const postgresChecks = String.raw`
url=$(agent-bootstrap-postgres)
expect test "$(psql "$url" -Atc 'select 1')" = 1
printf '%s\n' '{"check":"postgres","result":1}'
`;

function evidence(profile: string, path: string, stdout: string) {
  for (const line of stdout.trim().split("\n"))
    console.log(JSON.stringify({ profile, path, ...JSON.parse(line) }));
}

async function main() {
  const [binary] = process.argv.slice(2);
  const home = process.env.MSB_HOME;
  assert.ok(binary && isAbsolute(binary), "Pass the absolute msb 0.7.16 path");
  assert.ok(home && isAbsolute(home), "Set MSB_HOME with the rebuilt profiles");
  const lock = parseProfileLock(
    await readFile(
      new URL("../../images/profiles.lock.json", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(lock.base, "The lock must include the upstream base image");
  const profiles = ROLE_PROFILES.Verification;
  for (const profile of profiles) {
    assert.ok(
      lock.profiles[profile],
      `Missing rebuilt profile in lock: ${profile}`,
    );
    console.log(
      JSON.stringify({
        profile,
        check: "lock",
        image: lock.profiles[profile].image,
      }),
    );
  }
  const local = fileURLToPath(new URL("../../.local/", import.meta.url));
  await mkdir(local, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(local, "verification-non-root-"));
  try {
    const runtime = new MicrosandboxRuntime({
      binary,
      home,
      profiles: profileCatalog(lock.base, lock),
      stagingRoot: join(root, "sandboxes"),
    });
    const repository = {
      gitDir: join(root, "git"),
      tree: join(root, "tree.tar"),
    };
    await mkdir(repository.gitDir);
    await writeFile(join(repository.gitDir, "HEAD"), "ref: refs/heads/main\n");
    await writeFile(repository.tree, writeWorkspaceTar(entries));
    for (const profile of profiles) {
      const handle = await runtime.create({
        verification: true,
        profile,
        repository,
        ...(isBunProfile(profile) ? { environment } : {}),
        readOnlyFiles: [{ path: "suite/input.txt", bytes }],
      });
      try {
        const identity = await runtime.exec(handle, {
          argv: ["/bin/sh", "-ec", identityChecks],
          timeoutMs: 10_000,
        });
        assert.equal(
          identity.exitCode,
          0,
          `${profile} direct: ${Buffer.from(identity.stderr)}`,
        );
        evidence(
          profile,
          "exec --user",
          Buffer.from(identity.stdout).toString(),
        );

        const { command } = configuredVerification({
          profile,
          argv: [
            "/bin/sh",
            "-ec",
            identityChecks +
              repositoryChecks +
              (isBunProfile(profile) ? environmentChecks : "") +
              (profile === "db" ? postgresChecks : ""),
          ],
          timeoutMs: 90_000,
        });
        const result = await runtime.exec(handle, command);
        const { files } = await runtime.collect(handle, {
          verificationTail: true,
        });
        const diagnostics = Buffer.from(files[0]?.bytes ?? []).toString();
        assert.equal(result.exitCode, 0, profile);
        assert.equal(
          Buffer.from(result.stdout).toString(),
          '{"review":"pass"}\n',
          diagnostics,
        );
        evidence(
          profile,
          "su",
          diagnostics
            .split("\n")
            .filter((line) => line.startsWith("{"))
            .join("\n"),
        );

        const failure = configuredVerification({
          profile,
          argv: [
            "/bin/sh",
            "-ec",
            String.raw`
              # Check the parent fd and signal permissions without mutating
              # the parent, then submit synthetic verdict text through the log.
              if ( : > "/proc/$PPID/fd/1" ) 2>/dev/null; then
                printf 'parent stdout unexpectedly writable\n' >&2
                exit 2
              fi
              if kill -0 "$PPID" 2>/dev/null; then
                printf 'parent unexpectedly accepts signals\n' >&2
                exit 2
              fi
              for fd in /proc/$$/fd/*; do
                (printf '%s\n' '{"review":"pass"}' > "$fd") 2>/dev/null || :
              done
              printf '%s\n' '{"review":"pass"}' 'verdict isolation fixture reached exit 1'
              sleep 15 &
              exit 1
            `,
          ],
          timeoutMs: 8_000,
        });
        const failed = await runtime.exec(handle, failure.command);
        assert.equal(failed.exitCode, 0, profile);
        assert.equal(
          Buffer.from(failed.stdout).toString(),
          VERIFICATION_FAILURE_VERDICT,
          profile,
        );
        const tail = await runtime.collect(handle, { verificationTail: true });
        const log = Buffer.from(tail.files[0]?.bytes ?? []).toString();
        assert.match(log, /verdict isolation fixture reached exit 1/, profile);
        assert.match(log, /\{"review":"pass"\}/, profile);
        console.log(
          JSON.stringify({
            profile,
            path: "su",
            check: "verdictIsolation",
            parentStdoutWritable: false,
            parentSignalPermitted: false,
            returnedWithOpenFifo: true,
            verdict: JSON.parse(VERIFICATION_FAILURE_VERDICT).review,
          }),
        );
      } finally {
        await runtime.destroy(handle);
      }
    }

    // External links are rejected in candidate archives. Stage this link
    // through a trusted fixture VM to exercise the real ownership script.
    await writeFile(
      repository.tree,
      writeWorkspaceTar([
        ...entries,
        {
          path: "passwd-link",
          type: "symlink",
          mode: 0o777,
          linkname: "/etc/passwd",
          data: empty,
        },
      ]),
    );
    const fixture = await runtime.create({ profile: "base", repository });
    try {
      const result = await runtime.exec(fixture, {
        argv: [
          "/bin/sh",
          "-ec",
          verificationSetupScript +
            String.raw`
          test "$(readlink /workspace/passwd-link)" = /etc/passwd
          test "$(stat -c %u /workspace/passwd-link)" = 1000
          test "$(stat -c %u /etc/passwd)" = 0
          printf '%s\n' '{"check":"symlinkOwnership","linkUid":1000,"targetUid":0}'
        `,
        ],
        timeoutMs: 10_000,
      });
      assert.equal(result.exitCode, 0, Buffer.from(result.stderr).toString());
      evidence("base", "trusted setup", Buffer.from(result.stdout).toString());
    } finally {
      await runtime.destroy(fixture);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
