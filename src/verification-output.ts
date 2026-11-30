import {
  VERIFICATION_FAILURE_VERDICT,
  VERIFICATION_TAIL_LIMIT,
  VERIFICATION_TAIL_PATH,
  VERIFICATION_TIMEOUT_LIMIT_MS,
} from "./sandbox-runtime.ts";

const scanBytes = 4 * 1024 * 1024;
const before = 20;
const after = 5;
export const verificationGapMarker = "…";
const crossMarker = "✗";
export const verificationExcerptHeader = "== failure excerpt ==\n";
export const verificationTailHeader = "== tail ==\n";
// Mark the output format before guest text so a plain log cannot pose as an excerpt.
export const verificationExcerptFrame = "\0E";
export const verificationPlainFrame = "\0T";
export const verificationSectionTailBytes = 6 * 1024;
const excerptBytes =
  VERIFICATION_TAIL_LIMIT -
  128 -
  verificationSectionTailBytes -
  verificationExcerptFrame.length -
  verificationExcerptHeader.length -
  verificationTailHeader.length;

// Snapshot the bounded input through the opened descriptor. On systems where
// /dev/fd duplicates the descriptor, both reads would otherwise share its offset.
export const verificationOutputScript = String.raw`
verification_output() (
  file=$1
  exec 3<"$file" || exit 3
  if [ -f /proc/self/fd/3 ]; then
    file=/proc/self/fd/3
  elif [ -f /dev/fd/3 ]; then
    file=/dev/fd/3
  else
    exit 3
  fi
  case "${"${2:-excerpt}"}" in
    saved) tail -c ${VERIFICATION_TAIL_LIMIT} <"$file"; exit $? ;;
    plain) printf '\000T'; tail -c ${VERIFICATION_TAIL_LIMIT - verificationPlainFrame.length} <"$file"; exit $? ;;
  esac

  snapshot="${"${p%/*}"}/snapshot"
  rm -f -- "$snapshot" || exit 3
  trap 'rm -f -- "$snapshot"' 0
  (umask 077; set -C; tail -c ${scanBytes} <"$file" >"$snapshot") || exit 3
  if diagnostic=$(
    exec 2>/dev/null
    clipped=0
    if [ "$(wc -c <"$snapshot")" -eq ${scanBytes} ]; then clipped=1; fi
    # Time out awk itself so both the parser and its bounded input pipe finish
    # before falling back. The dot preserves trailing newlines in the substitution.
    LC_ALL=C tr -d '\000' <"$snapshot" | LC_ALL=C timeout 2 awk -v clipped="$clipped" '
      BEGIN { gap = "${verificationGapMarker}\n"; oldest = 1 }

      function emit(line, number, separator) {
        if (number <= emitted || length(line) > ${excerptBytes}) return
        if (number > emitted + 1) separator = gap
        if (length(excerpt) + length(separator) + length(line) > ${excerptBytes}) {
          full = 1
          return
        }
        excerpt = excerpt separator line
        emitted = number
      }

      # The first record may start in the middle of a credential.
      NR == 1 && clipped { oldest = 2; next }

      {
        line = $0 "\n"
        if (line == "${verificationExcerptHeader.trimEnd()}\n" || line == "${verificationTailHeader.trimEnd()}\n")
          line = "> " line

        # Keep complete lines and evict each stored line at most once.
        size = length(line)
        while (oldest < NR && tailSize + size > ${verificationSectionTailBytes}) {
          tailSize -= length(tail[oldest])
          delete tail[oldest++]
        }
        if (size <= ${verificationSectionTailBytes}) {
          tail[NR] = line
          tailSize += size
        } else oldest = NR + 1

        if (full) next
        if (size <= ${excerptBytes}) {
          lower = tolower($0)
          if (lower ~ /\(fail\)|error:|expect\(|${crossMarker}/ ||
              lower ~ /(^|[^a-z0-9_])(fail|failed|assertionerror|expected|received|panic|traceback|exception)([^a-z0-9_]|$)/) {
            # Reserve space for the match before choosing its preceding lines.
            available = ${excerptBytes} - length(excerpt) - size
            if (NR > emitted + 1) available -= length(gap)
            if (available < 0) full = 1
            else {
              first = NR
              for (i = NR - 1; i > emitted && i >= NR - ${before}; i--) {
                previous = context[i % ${before}]
                if (previous == "" || length(previous) > available) break
                first = i
                available -= length(previous)
              }
              for (i = first; i < NR; i++) emit(context[i % ${before}], i)
              through = NR + ${after}
            }
          }
        }
        if (NR <= through && !full) emit(line, NR)
        context[NR % ${before}] = size <= ${excerptBytes} ? line : ""
      }

      END {
        if (excerpt == "") exit 1
        printf "%s%s%s", "${verificationExcerptHeader.trimEnd()}\n", excerpt, "${verificationTailHeader.trimEnd()}\n"
        if (tailSize == 0) printf "%s", gap
        else for (i = oldest; i <= NR; i++) printf "%s", tail[i]
      }
    ' && printf '.'
  ); then
    printf '\000E%s' "${"${diagnostic%.}"}"
  else
    printf '\000T'
    tail -c ${VERIFICATION_TAIL_LIMIT - verificationPlainFrame.length} "$snapshot"
  fi
)
`;

// This script runs before any Verification command, after archive extraction.
export const verificationSetupScript = [
  'test "$(id -u)" = 0',
  'test "$(id -u verify)" = 1000',
  'test "$(id -g verify)" = 1000',
  "test -d /home/verify",
  "test -d /workspace && test ! -L /workspace || exit 1",
  "test -d /tmp && test ! -L /tmp || exit 1",
  'test "$(stat -c %u /tmp)" = 0',
  "chmod 1777 /tmp",
  "mkdir -m 0700 -- " + VERIFICATION_TAIL_PATH.slice(0, -"/tail".length),
  "chown -hR 1000:1000 -- /workspace",
].join("\n");

// Alpine's ash and Debian's bash support the multi-digit redirections below.
export const verificationShellScript = `
if [ -x /bin/busybox ]; then
  exec /bin/busybox sh -c "$@"
fi
exec /bin/bash -c "$@"
`;

const closeVerificationDescriptors = `
exec </dev/null
fd=3
while [ "$fd" -le 63 ]; do
  eval "exec $fd>&-"
  fd=$((fd + 1))
done
`;

const execVerificationSuite = `
for setpriv in /usr/bin/setpriv /bin/setpriv; do
  if [ -x "$setpriv" ]; then
    exec "$setpriv" --no-new-privs -- "$@"
  fi
done
if [ -x /bin/busybox ] && /bin/busybox setpriv --help >/dev/null 2>&1; then
  exec /bin/busybox setpriv --no-new-privs -- "$@"
fi
exec "$@"
`;

export const verificationDirectScript =
  closeVerificationDescriptors + execVerificationSuite;

const verificationEnvironmentPath = `
export PATH="/usr/local/bin:\${AGENT_BOOTSTRAP_TOOL_PATH:+$AGENT_BOOTSTRAP_TOOL_PATH:}/usr/bin:/bin:/usr/sbin:/sbin\${AGENT_BOOTSTRAP_ENV_PATH:+:$AGENT_BOOTSTRAP_ENV_PATH}"
`;

// Root opens the FIFO and owns the sink. The suite inherits a pipe writer,
// so it can emit log bytes without gaining a file descriptor for the log.
const verificationCaptureScript = (suite: string) => `
${verificationOutputScript}
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
p=${VERIFICATION_TAIL_PATH}
test -d "\${p%/*}" && test ! -L "\${p%/*}" || exit 1
fifo="$p.pipe"
output="$p.full"
rm -f -- "$p" "$output" "$fifo" || exit 1
mkfifo -m 0600 -- "$fifo" || exit 1
( umask 077; exec cat <"$fifo" >"$output" ) &
reader=$!
(
  ${closeVerificationDescriptors}
  ${suite}
) >"$fifo" 2>&1
status=$?
# An orphan can keep the FIFO open. Give the reader a bounded drain window.
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  kill -0 "$reader" 2>/dev/null || break
  sleep 0.2
done
kill "$reader" 2>/dev/null || :
wait "$reader" 2>/dev/null || :
rm -f -- "$fifo"
if [ -f "$output" ]; then
  if [ "$status" = 0 ]; then
    verification_output "$output" plain >"$p"
  else
    verification_output "$output" >"$p"
  fi
fi
rm -f -- "$output"
if [ "$status" = 0 ]; then
  printf '%s\\n' '{"review":"pass"}'
else
  printf '%s' '${VERIFICATION_FAILURE_VERDICT}'
fi
`;

// BusyBox and util-linux su forward the arguments after the user to sh -c.
export const verificationCommandScript = verificationCaptureScript(`
su -s /bin/sh -c '
  export HOME=/home/verify
  ${verificationEnvironmentPath}
  ${execVerificationSuite}
' -- verify verification-suite "$@"
`);

export const verificationRootCommandScript = verificationCaptureScript(
  verificationEnvironmentPath + execVerificationSuite,
);

export const verificationStepsVersion = "verification-steps-v2";
export const verificationStepFilePrefix = "verification-step-";

export function shellQuote(value: string): string {
  return '"' + value.replace(/["\\$`]/g, (character) => "\\" + character) + '"';
}

function verificationStepsScript(suite: string, root = false): string {
  const runner = `
status_path=$1
shift
(
  exec 2>&1
  ${closeVerificationDescriptors}
  ${suite}
)
suite_status=$?
printf '%s\\n' "$suite_status" >"$status_path" || exit 125
# Preserve the real status in the marker when the suite itself returns 137.
[ "$suite_status" = 137 ] && exit 125
exit "$suite_status"
`;
  const cleanup = root
    ? ""
    : `
# A process may have escaped the session. Inspect all four UID fields so a
# remaining verifier cannot write to the shared workspace during the next step.
verifiers() {
  found=1
  for entry in /proc/[0-9]*/status; do
    if {
      while read -r field a b c d rest; do
        case "$field" in
          State:) [ "$a" != Z ] || break ;;
          Uid:)
            for uid in "$a" "$b" "$c" "$d"; do
              [ "$uid" = 1000 ] || continue
              if [ "$1" = kill ]; then
                pid=\${entry#/proc/}
                kill -KILL "\${pid%/status}" 2>/dev/null || :
              fi
              found=0
              break
            done
            break ;;
        esac
      done
    } 2>/dev/null <"$entry"; then :; fi
  done
  return "$found"
}
`;
  return `
${verificationOutputScript}
${cleanup}
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
p=${VERIFICATION_TAIL_PATH}
test -d "\${p%/*}" && test ! -L "\${p%/*}" || exit 1
${root ? '[ "$2" = 1 ] || exit 1' : ""}
fifo="$p.pipe"
output="$p.full"
status_path="$p.status"
fired="$p.timeout"
rm -f -- "$p" "$output" "$fifo" "$status_path" "$fired" || exit 1
fractional=no
sleep 0.001 2>/dev/null && fractional=yes

# Linux uptime is monotonic. Normalize its decimal fraction before arithmetic.
clock_ms() {
  read -r uptime idle </proc/uptime || return 1
  case "$uptime" in *.*) ;; *) return 1 ;; esac
  whole=\${uptime%.*}
  fraction=\${uptime#*.}
  case "$whole" in ''|*[!0-9]*) return 1 ;; esac
  case "$fraction" in
    [0-9]) fraction="\${fraction}00" ;;
    [0-9][0-9]) fraction="\${fraction}0" ;;
    [0-9][0-9][0-9]) ;;
    *) return 1 ;;
  esac
  printf '%s\\n' "$((whole * 1000 + 1$fraction - 1000))"
}

run_step() {
  # Each argument occupies one base64 line, including an empty line for an
  # empty argument. The dot preserves trailing newlines during substitution.
  {
    IFS= read -r step_limit || exit 1
    set --
    while IFS= read -r encoded; do
      [ "$#" -lt 32 ] || exit 1
      arg=$(printf '%s' "$encoded" | base64 -d && printf '.') || exit 1
      set -- "$@" "\${arg%.}"
    done
    [ -z "$encoded" ] || exit 1
  } <"/review/${verificationStepFilePrefix}$index" || exit 1
  case "$step_limit" in ''|0*|*[!0-9]*) exit 1 ;; esac
  [ "$step_limit" -le ${VERIFICATION_TIMEOUT_LIMIT_MS} ] && [ -n "$1" ] || exit 1
  started=$(clock_ms) || exit 1
  remaining=$((deadline - started))
  [ "$step_limit" -ge "$remaining" ] || remaining=$step_limit
  if [ -x /bin/busybox ] && [ "$fractional" = no ]; then
    # Without fractional sleep, only whole seconds can be enforced.
    remaining=$((remaining / 1000 * 1000))
  fi
  if [ "$remaining" -le 0 ]; then
    printf 'Verification budget exhausted before step started.\\n' >"$p" || exit 1
    printf '%s:137:0:t\\n' "$index"
    return 1
  fi
  seconds=$(printf '%s.%03d' "$((remaining / 1000))" "$((remaining % 1000))")
  timeout_seconds=$seconds
  if [ -x /bin/busybox ]; then
    timeout_seconds=$(((remaining + 999) / 1000))
    if [ "$((remaining % 1000))" -ne 0 ]; then
      # The integer timeout backs up the millisecond watchdog.
      [ "$fractional" = yes ] || exit 1
      timeout_seconds=$((timeout_seconds + 1))
    fi
  fi
  mkfifo -m 0600 -- "$fifo" || exit 1
  ( umask 077; exec cat <"$fifo" >"$output" ) &
  reader=$!
  setsid timeout -s KILL "$timeout_seconds" /bin/sh -c ${shellQuote(verificationShellScript)} \\
    verification-shell ${shellQuote(runner)} verification-step "$status_path" "$@" >"$fifo" 2>/dev/null &
  supervisor=$!
  watchdog=
  if [ "$timeout_seconds" != "$seconds" ] && [ "$((remaining % 1000))" -ne 0 ]; then
    setsid /bin/sh -c 'sleep "$1" && : >"$3" && kill -KILL "$2"' verification-watchdog \\
      "$seconds" "-$supervisor" "$fired" </dev/null >/dev/null 2>&1 &
    watchdog=$!
  fi
  wait "$supervisor" 2>/dev/null
  supervisor_status=$?
  finished=$(clock_ms) || exit 1
  if [ -n "$watchdog" ]; then
    kill -KILL "-$watchdog" 2>/dev/null || kill -KILL "$watchdog" 2>/dev/null || :
    wait "$watchdog" 2>/dev/null || :
  fi
  kill -KILL "-$supervisor" 2>/dev/null || :
  ${root ? "" : "verifiers kill || :"}
  attempt=0
  while kill -0 "$reader" 2>/dev/null${root ? "" : " || verifiers check"}; do
    [ "$attempt" -lt 50 ] || break
    ${root ? "" : "verifiers kill || :"}
    if [ "$fractional" = yes ]; then sleep 0.02; else sleep 1; break; fi
    attempt=$((attempt + 1))
  done
  kill "$reader" 2>/dev/null || :
  wait "$reader" 2>/dev/null || :
  rm -f -- "$fifo" || exit 1
  ${root ? "" : "verifiers check && exit 0"}

  elapsed=$((finished - started))
  kind=e
  status=$supervisor_status
  if [ -f "$status_path" ] && [ ! -L "$status_path" ] &&
      read -r reported <"$status_path" &&
      { [ "$reported" = "$status" ] || { [ "$reported" = 137 ] && [ "$status" = 125 ]; }; }; then
    status=$reported
  # /proc/uptime has 10 ms resolution, so allow one tick of slack.
  elif [ "$status" = 137 ] &&
      { [ -f "$fired" ] || [ "$((elapsed + 10))" -ge "$remaining" ]; }; then
    kind=t
  elif [ "$status" = 0 ]; then
    # A missing or inconsistent marker cannot authorize a passing step.
    status=125
  fi
  rm -f -- "$status_path" "$fired" || exit 1
  if [ "$status" != 0 ] && [ -f "$output" ]; then
    verification_output "$output" >"$p" || exit 1
  fi
  rm -f -- "$output" || exit 1
  printf '%s:%s:%s:%s\\n' "$index" "$status" "$elapsed" "$kind"
  [ "$status" = 0 ]
}

started=$(clock_ms) || exit 1
deadline=$((started + $1))
index=0
printf '%s\\n' '${verificationStepsVersion}'
while [ "$index" -lt "$2" ]; do
  run_step || break
  index=$((index + 1))
done
`;
}

export const verificationStepsCommandScript = verificationStepsScript(`
if [ -x /usr/bin/setpriv ] && [ ! -x /bin/busybox ]; then
  export HOME=/home/verify USER=verify LOGNAME=verify SHELL=/bin/sh
  ${verificationEnvironmentPath}
  exec /usr/bin/setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs -- "$@"
fi
exec su -s /bin/sh -c '
  export HOME=/home/verify
  ${verificationEnvironmentPath}
  ${execVerificationSuite}
' -- verify verification-suite "$@"
`);

export const verificationStepsRootCommandScript = verificationStepsScript(
  verificationEnvironmentPath + execVerificationSuite,
  true,
);

export function verificationStepCount(argv: readonly string[]): number {
  if (
    argv.length !== 6 ||
    argv[0] !== "/bin/sh" ||
    argv[1] !== "-c" ||
    !(
      (argv[2] === verificationStepsCommandScript && argv[3] === "verify") ||
      (argv[2] === verificationStepsRootCommandScript &&
        argv[3] === "verify-root")
    ) ||
    !/^[1-9][0-9]{0,6}$/.test(argv[4]!) ||
    Number(argv[4]) > VERIFICATION_TIMEOUT_LIMIT_MS ||
    (argv[3] === "verify-root" && argv[5] !== "1") ||
    !/^([1-9]|1[0-6])$/.test(argv[5]!)
  )
    return 0;
  return Number(argv[5]);
}

export type VerificationStepExit = {
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
};

/** Each row describes the next selected step. A failure ends the stream. */
export function parseVerificationStepVerdict(
  bytes: Uint8Array,
  selectedCount: number,
  partial = false,
): VerificationStepExit[] | undefined {
  if (
    bytes.length > 4096 ||
    !Number.isInteger(selectedCount) ||
    selectedCount < 1 ||
    selectedCount > 16
  )
    return;
  const lines = Buffer.from(bytes).toString("latin1").split("\n");
  if (lines.length < 2 || lines.shift() !== verificationStepsVersion) return;
  const trailing = lines.pop();
  if (
    (!partial && (trailing !== "" || lines.length === 0)) ||
    lines.length > selectedCount
  )
    return;
  // A host timeout can cut off a row mid-write. Only complete rows are evidence.
  const steps: VerificationStepExit[] = [];
  for (const [index, line] of lines.entries()) {
    const match =
      /^(0|[1-9][0-9]?):(0|[1-9][0-9]{0,2}):(0|[1-9][0-9]{0,6}):(e|t)$/.exec(
        line,
      );
    if (!match || match[0] !== line || Number(match[1]) !== index) return;
    const exitCode = Number(match[2]);
    const durationMs = Number(match[3]);
    const timedOut = match[4] === "t";
    const last = index === lines.length - 1;
    if (
      exitCode > 255 ||
      durationMs > VERIFICATION_TIMEOUT_LIMIT_MS ||
      (timedOut && exitCode !== 137) ||
      (exitCode !== 0 && !last) ||
      (!partial && last && exitCode === 0 && lines.length !== selectedCount)
    )
      return;
    steps.push({ exitCode, durationMs, timedOut });
  }
  return steps;
}
