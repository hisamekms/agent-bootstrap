// Real-VM probe: does a read-only directory mount show host-side changes
// (new commit directories, an atomic `current` symlink swap by rename and
// removal of an old directory) inside a running Microsandbox VM? One VM,
// no credentials and no network grant.
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { systemHost } from "../../src/onboarding/prerequisites.ts";
import {
  parseSandboxShell,
  runSandboxShell,
  sandboxShellPlan,
} from "../../src/onboarding/sandbox-shell.ts";

// The guest polls for up to 180 seconds and prints each observed state change.
const guest = `
root=$1
start=$(date +%s)
last=
seen_new=0
while :; do
  now=$(( $(date +%s) - start ))
  target=$(readlink "$root/current" 2>/dev/null || echo none)
  marker=$(cat "$root/current/marker" 2>/dev/null || echo none)
  dirs=$(ls "$root" 2>/dev/null | tr '\\n' ' ')
  state="target=$target marker=$marker dirs=$dirs"
  if test "$state" != "$last"; then
    printf 't=%ss %s\\n' "$now" "$state"
    last=$state
  fi
  case "$state" in
    *"target=c3 marker=c3"*) case "$dirs" in *c1*) ;; *) echo PROBE-LIVE-OK; exit 0 ;; esac ;;
  esac
  if test "$now" -ge 180; then echo PROBE-TIMEOUT; exit 3; fi
  sleep 1
done
`;

async function commitDir(root: string, name: string) {
  await mkdir(join(root, name), { mode: 0o700 });
  await writeFile(join(root, name, "marker"), name, { mode: 0o600 });
}

async function swap(root: string, name: string) {
  const next = join(root, `.current-${name}`);
  await symlink(name, next);
  await rename(next, join(root, "current"));
}

if (import.meta.main) {
  if (
    process.argv.length !== 3 ||
    process.argv[2] !== "--run" ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY
  ) {
    console.error(
      "Run bun run spike/local-orchestrator/live-mount-probe.ts --run from a terminal.",
    );
    process.exitCode = 1;
  } else {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "live-mount-probe-"),
    );
    let stop = false;
    try {
      await commitDir(root, "c1");
      await symlink("c1", join(root, "current"));
      const options = parseSandboxShell([
        "shell",
        "--run",
        "--mount-dir",
        `${root}:/mnt/probe:ro`,
      ]);
      const plan = await sandboxShellPlan(
        resolve(import.meta.dirname, "../.."),
        systemHost.env,
        options,
      );
      // Host mutations run on a timer while the guest is attached.
      const mutate = (async () => {
        await delay(30_000);
        if (stop) return;
        await commitDir(root, "c2");
        await swap(root, "c2");
        console.error("host: swapped current -> c2");
        await delay(20_000);
        if (stop) return;
        await commitDir(root, "c3");
        await swap(root, "c3");
        await rm(join(root, "c1"), { recursive: true, force: true });
        console.error("host: swapped current -> c3 and removed c1");
      })();
      const result = await runSandboxShell(systemHost, plan, {
        argv: ["/bin/sh", "-ec", guest, "live-mount-probe", "/mnt/probe"],
        workdir: "/",
      });
      stop = true;
      await mutate.catch(() => undefined);
      console.error(`outcome: ${result.outcome}`);
      if (result.outcome !== "ok") process.exitCode = 1;
    } catch (error) {
      console.error("The live mount probe failed to complete.", error);
      process.exitCode = 1;
    } finally {
      stop = true;
      await rm(root, { force: true, recursive: true });
    }
  }
}
