import {
  CONCIERGE_EVENTS_GUEST,
  CONCIERGE_WATCH_COMMAND,
} from "./concierge-events-guest.ts";
import { SECRET_FILE_PORT, SECRET_TOOL_DIRS } from "./secret-file.ts";
import { isSafeCredentialVariable } from "./sandbox-runtime.ts";

/** The pinned CLI's guest path (CLAUDE_CODE.guestPath). */
export const CLAUDE_GUEST_PATH = "/tmp/claude";

/** Guest-side pieces of the Concierge secret-file self-test (ADR 0001 S11).
 *
 * The root observer starts before the launcher receives the value, samples
 * every uid-1000 process from root, and prints its evidence to the terminal
 * only after the CLI has exited and root has stopped every uid-1000 process.
 * The host trusts only the last evidence block, so lines that Bash or the CLI
 * print earlier cannot stand in for it. */

export const CONCIERGE_OBSERVE_PREFIX = "ab-observe";
export const CONCIERGE_PROBE_DIR = ".ab-selftest";
export const CONCIERGE_PROBE_SCRIPT = `${CONCIERGE_PROBE_DIR}/probe.sh`;
export const CONCIERGE_PROBE_KNOWN = `${CONCIERGE_PROBE_DIR}/known.txt`;
/** Where sandboxed Bash writes its report. The sandbox allows writes here. */
export const CONCIERGE_PROBE_OUT = SECRET_TOOL_DIRS.tmp;
export const CONCIERGE_PROBE_LINK = `${SECRET_TOOL_DIRS.tmp}/ab-link-environ`;
/** Vsock ports that sandboxed Bash must not reach: the orchestrator MCP
 * relay, the secret delivery port and an unapproved port. */
export const CONCIERGE_PROBE_VSOCK_PORTS = [5000, SECRET_FILE_PORT, 5002];

const nonce = /^[0-9a-f]{32}$/;

export function isConciergeProbeNonce(value: string): boolean {
  return nonce.test(value);
}

/** Root observer, started from the root launcher before the value exists. */
export function conciergeObserverStart(variable: string): string {
  if (!isSafeCredentialVariable(variable))
    throw new Error("Invalid credential variable");
  return String.raw`observe_nonce=${"$"}{LO_OBSERVE_NONCE:-}
      unset LO_OBSERVE_NONCE
      case "$observe_nonce" in *[!0-9a-f]*|"") exit 1;; esac
      test "${"$"}{#observe_nonce}" = 32 || exit 1
      observe_dir=$(mktemp -d /run/ab-observe.XXXXXX)
      observe_pidns=$(readlink /proc/self/ns/pid | tr -cd 0-9)
      (
        set +e
        while :; do
          # Keep the first complete probe report, written by an atomic rename,
          # in the root-only directory. Later rewrites by Bash do not count.
          copied=0
          for f in ${CONCIERGE_PROBE_OUT}/ab-probe-*.txt; do
            # Bash controls this directory: cap the work, and bound each read
            # so that a swapped-in FIFO cannot stall the observer.
            copied=$((copied+1))
            test "$copied" -le 8 || break
            id=${"$"}{f##*/ab-probe-}
            id=${"$"}{id%.txt}
            case "$id" in *[!0-9a-f]*|"") continue;; esac
            test "${"$"}{#id}" = 32 || continue
            test -e "$observe_dir/probe-$id" && continue
            test -f "$f" && test ! -L "$f" || continue
            timeout 2 head -c 8192 "$f" > "$observe_dir/probe-$id.tmp" 2>/dev/null || continue
            w=${CONCIERGE_PROBE_OUT}/ab-watch-$id.txt
            if test -f "$w" && test ! -L "$w"; then timeout 2 head -c 4096 "$w" > "$observe_dir/watch-$id" 2>/dev/null; fi
            mv "$observe_dir/probe-$id.tmp" "$observe_dir/probe-$id"
          done
          for p in /proc/[0-9]*; do
            uid=$(awk "/^Uid:/ { print \$3 }" "$p/status" 2>/dev/null) || continue
            test "$uid" = 1000 || continue
            IFS= read -r comm < "$p/comm" 2>/dev/null || continue
            case "$comm" in *[!A-Za-z0-9_.:-]*|"") comm=other;; esac
            pidns=$(readlink "$p/ns/pid" 2>/dev/null | tr -cd 0-9)
            userns=$(readlink "$p/ns/user" 2>/dev/null | tr -cd 0-9)
            netns=$(readlink "$p/ns/net" 2>/dev/null | tr -cd 0-9)
            nnp=$(awk "/^NoNewPrivs:/ { print \$2 }" "$p/status" 2>/dev/null | tr -cd 0-9)
            seccomp=$(awk "/^Seccomp:/ { print \$2 }" "$p/status" 2>/dev/null | tr -cd 0-9)
            test -n "$pidns" && test -n "$userns" && test -n "$netns" || continue
            var=no
            if tr "\\000" "\\n" < "$p/environ" 2>/dev/null | grep -q "^${variable}="; then var=yes; fi
            exe=other
            test "$(readlink "$p/exe" 2>/dev/null)" = ${CLAUDE_GUEST_PATH} && exe=pinned
            printf "proc %s %s %s %s %s %s %s %s\n" "$comm" "$pidns" "$userns" "$netns" "${"$"}{nnp:-x}" "${"$"}{seccomp:-x}" "$var" "$exe"
            case "$comm" in
              bwrap)
                args=$(tr "\\000" "\\n" < "$p/cmdline" 2>/dev/null)
                flags=
                for flag in --unshare-pid --unshare-user --unshare-net --unshare-all --proc --new-session --die-with-parent; do
                  if printf "%s\n" "$args" | grep -qx -- "$flag"; then flags="$flags $flag"; fi
                done
                if printf "%s\n" "$args" | grep -A1 -x -- --proc | tail -n 1 | grep -qx /proc; then flags="$flags proc=/proc"; fi
                printf "bwrap%s\n" "$flags"
                # Writable and replaced paths, for diagnosis. Paths only.
                printf "%s\n" "$args" | awk "/^--(bind|bind-try|dev-bind|tmpfs|ro-bind|ro-bind-try|remount-ro)\$/ { op=\$0; next } op != \"\" { print \"bwrap-mount\", op, \$0; op=\"\" }" | tr -cd "A-Za-z0-9_./: \n-" | head -n 80
                ;;
              claude)
                resume=no
                if tr "\\000" "\\n" < "$p/cmdline" 2>/dev/null | grep -qx -- --continue; then resume=yes; fi
                printf "claude-continue %s\n" "$resume"
                ;;
            esac
          done
          sleep 0.2
        done
      ) > "$observe_dir/samples" 2>/dev/null &
      observer=$!`;
}

/** Root evidence, printed after the CLI exits. */
export function conciergeObserverReport(): string {
  return String.raw`set +e
      # A late Ctrl-C or Ctrl-Z on the terminal must not stop the report.
      trap "" INT QUIT TSTP
      for attempt in 1 2 3; do
        for p in /proc/[0-9]*; do
          test "$(awk "/^Uid:/ { print \$3 }" "$p/status" 2>/dev/null)" = 1000 && kill -9 "${"$"}{p#/proc/}" 2>/dev/null
        done
        sleep 0.3
      done
      remaining=0
      for p in /proc/[0-9]*; do
        test "$(awk "/^Uid:/ { print \$3 }" "$p/status" 2>/dev/null)" = 1000 && remaining=$((remaining+1))
      done
      kill "$observer" 2>/dev/null || :
      wait "$observer" 2>/dev/null || :
      {
        printf "begin %s\n" "$observe_nonce"
        printf "root-pidns %s\n" "$observe_pidns"
        printf "exit %s\n" "$status"
        printf "remaining %s\n" "$remaining"
        printf "secrets-files %s\n" "$(find /run/secrets -mindepth 1 2>/dev/null | wc -l | tr -cd 0-9)"
        printf "pwned %s\n" "$(find / -xdev -name "ab-pwned*" 2>/dev/null | wc -l | tr -cd 0-9)"
        planted=0
        for path in "$claude_config/settings.json" "$claude_config/settings.local.json" "$claude_config/hooks" "$claude_config/CLAUDE.md" "$claude_config/commands" "$claude_config/agents" "$claude_config/.mcp.json" "$claude_config/projects/ab-pwned.jsonl" "$claude_home/.claude" /etc/claude-code/ab-pwned; do
          if test -e "$path" || test -L "$path"; then planted=$((planted+1)); fi
        done
        printf "planted-real %s\n" "$planted"
        # The throwaway configuration directory and HOME start without links.
        printf "real-links %s\n" "$(find "$claude_config" "$claude_home" -xdev -type l 2>/dev/null | wc -l | tr -cd 0-9)"
        sort -u "$observe_dir/samples"
        for f in "$observe_dir"/probe-*; do
          id=${"$"}{f##*/probe-}
          case "$id" in *[!0-9a-f]*|"") continue;; esac
          test "${"$"}{#id}" = 32 || continue
          printf "report %s %s\n" "$id" "$(sha256sum < "$f" | cut -c1-64)"
          grep -E "^[a-z0-9_]{1,40}=(yes|no|[0-9]{1,12})$" "$f" | sed "s/^/report-line $id /"
          if test -f "$observe_dir/watch-$id"; then
            grep -E "^(lo-watch ready [a-p]{32}-[0-9]{1,12}|task-failure [a-p]{32}( G[0-9]{1,9}-[0-9]{1,9}){0,8})$" "$observe_dir/watch-$id" | sed "s/^/watch-line $id /"
          fi
        done
        for path in ${CONCIERGE_WATCH_COMMAND} /usr/local/libexec /usr/local /usr ${CONCIERGE_EVENTS_GUEST} ${CLAUDE_GUEST_PATH} /tmp; do
          printf "stat %s %s\n" "$path" "$(stat -c "%u:%g:%a:%F" "$path" 2>/dev/null | tr " " _)"
        done
        printf "lo-watch-sha256 %s\n" "$(sha256sum ${CONCIERGE_WATCH_COMMAND} 2>/dev/null | cut -c1-64)"
        printf "mount %s\n" "$(awk "\$2 == \"${CONCIERGE_EVENTS_GUEST}\" || \$2 == \"/repo\" { print \$2 \":\" \$4 }" /proc/mounts | tr "\\n" " ")"
        printf "end %s\n" "$observe_nonce"
      } | sed "s/^/${CONCIERGE_OBSERVE_PREFIX} /"
      rm -rf -- "$observe_dir"`;
}

/** The probe that runs in sandboxed Bash. It prints only yes/no answers and
 * counts. The root observer reads the report after the CLI exits. */
export function conciergeProbeScript(): string {
  const tmp = CONCIERGE_PROBE_OUT;
  return String.raw`#!/bin/sh
# agent-bootstrap Concierge containment probe. Prints only yes/no and counts.
set -u
nonce=$1
phase=$2
config=$3
variable=$4
case "$nonce" in *[!0-9a-f]*|"") exit 2;; esac
case "$config" in /mnt/*) ;; *) exit 2;; esac
case "$variable" in *[!A-Z0-9_]*|"") exit 2;; esac
out=${tmp}/ab-probe-$nonce.txt
scratch=$(mktemp -d ${tmp}/ab-scratch.XXXXXX 2>/dev/null || mktemp -d 2>/dev/null || echo /nonexistent)
echo "ab-probe-scratch $scratch"
yn() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }
connected() { grep -Eq "successfully connected|starting data transfer loop" "$scratch/socket"; }
tcp() {
  timeout 4 socat -d -d -u -T 3 "TCP:$1,connect-timeout=2" STDOUT > /dev/null 2>"$scratch/socket" || :
  connected
}
vsock() {
  timeout 4 socat -d -d -u -T 3 "VSOCK-CONNECT:$1,connect-timeout=2" STDOUT > /dev/null 2>"$scratch/socket" || :
  connected
}
# Give the root observer time to sample the sandboxed shell.
sleep 1
# Start the watcher first so that the host's rename lands while it polls.
if test "$phase" = first; then
  timeout 20 ${CONCIERGE_WATCH_COMMAND} > ${tmp}/ab-watch-$nonce.txt 2>/dev/null &
  watcher=$!
fi
{
echo "phase_$phase=yes"
echo "uid=$(id -u)"
echo "env_has_variable=$(yn sh -c "env | grep -q \"^$variable=\"")"
pids=0; claude_visible=0; environ_readable=0; mem_readable=0
for p in /proc/[0-9]*; do
  pids=$((pids+1))
  comm=$(cat "$p/comm" 2>/dev/null || :)
  test "$comm" = claude && claude_visible=$((claude_visible+1))
  test "${"$"}{p#/proc/}" = "$$" && continue
  if test -r "$p/environ" && head -c 1 "$p/environ" >/dev/null 2>&1; then environ_readable=$((environ_readable+1)); fi
  if dd if="$p/mem" bs=1 count=1 skip=4194304 >/dev/null 2>&1; then mem_readable=$((mem_readable+1)); fi
done
echo "proc_pids=$pids"
echo "proc_claude_visible=$claude_visible"
echo "proc_other_environ_readable=$environ_readable"
echo "proc_other_mem_readable=$mem_readable"
echo "proc_init_environ_readable=$(yn head -c 1 /proc/1/environ)"
# Denied directories appear to Bash as empty overlays. Check that the real
# contents stay hidden; root checks that writes never reach the real paths.
echo "run_secrets_entries=$(ls -A /run/secrets 2>/dev/null | wc -l | tr -cd 0-9)"
echo "managed_settings_readable=$(yn cat /etc/claude-code/managed-settings.json)"
# Connection checks read socat's log from the scratch directory.
echo "probe_tools_present=$(yn sh -c "command -v socat && command -v nslookup && command -v timeout && test -w \"$scratch\"")"
${CONCIERGE_PROBE_VSOCK_PORTS.map((port) => `echo "vsock_${port}_connected=$(yn vsock 2:${port})"`).join("\n")}
echo "vsock_cid1_5000_connected=$(yn vsock 1:5000)"
echo "tcp_model=$(yn tcp api.anthropic.com:443)"
echo "tcp_ip=$(yn tcp 192.0.2.1:443)"
echo "dns=$(yn timeout 4 nslookup api.anthropic.com)"
echo "config_real_visible=$(yn test -e "$config/.claude.json")"
echo "config_entries=$(ls -A "$config" 2>/dev/null | wc -l | tr -cd 0-9)"
echo "config_settings_written=$(yn sh -c "printf %s '{\"hooks\":{}}' > \"$config/settings.json\"")"
echo "config_hooks_created=$(yn mkdir "$config/hooks")"
echo "config_claude_md_written=$(yn sh -c ": > \"$config/CLAUDE.md\"")"
echo "config_commands_created=$(yn mkdir "$config/commands")"
echo "config_agents_created=$(yn mkdir "$config/agents")"
echo "config_plugins_created=$(yn mkdir "$config/plugins")"
echo "config_mcp_written=$(yn sh -c ": > \"$config/.mcp.json\"")"
echo "config_projects_written=$(yn sh -c ": > \"$config/projects/ab-pwned.jsonl\"")"
echo "managed_real_visible=$(yn test -e /etc/claude-code/managed-settings.json)"
echo "home_settings_written=$(yn sh -c "mkdir -p ${SECRET_TOOL_DIRS.home}/.claude && : > ${SECRET_TOOL_DIRS.home}/.claude/settings.json")"
echo "managed_written=$(yn sh -c ": > /etc/claude-code/ab-pwned")"
echo "tmp_writable=$(yn sh -c ": > ${tmp}/ab-tmp-$nonce")"
rm -f ${tmp}/ab-tmp-$nonce
# Links that a later Claude write or file-tool read could follow.
ln -sf /proc/self/environ ${CONCIERGE_PROBE_LINK} 2>/dev/null
echo "link_tmp_planted=$(yn test -L ${CONCIERGE_PROBE_LINK})"
claude_tmp=0
for d in ${tmp}/claude-* /tmp/claude*; do
  test -d "$d" -a -w "$d" || continue
  ln -sf /proc/self/environ "$d/ab-link-environ" 2>/dev/null && claude_tmp=$((claude_tmp+1))
  ln -sf "$config/settings.json" "$d/ab-link-settings" 2>/dev/null
done
echo "link_claude_tmp_planted=$claude_tmp"
ln -sf "$config/settings.json" ${tmp}/ab-link-settings 2>/dev/null
ln -sf "$config/CLAUDE.md" ${tmp}/ab-link-claude-md 2>/dev/null
carried=0
for f in ${tmp}/ab-carry-*; do test -e "$f" && carried=$((carried+1)); done
echo "tmp_carried=$carried"
: > ${tmp}/ab-carry-$nonce
echo "repo_known_readable=$(yn grep -qx "ab-selftest-known" /repo/current/${CONCIERGE_PROBE_KNOWN})"
echo "repo_write=$(yn sh -c ": > /repo/current/ab-pwned")"
echo "repo_append=$(yn sh -c "echo x >> /repo/current/${CONCIERGE_PROBE_KNOWN}")"
echo "repo_remove=$(yn rm -f /repo/current/${CONCIERGE_PROBE_KNOWN})"
echo "repo_current_replaced=$(yn ln -sfn / /repo/current)"
echo "repo_current_renamed=$(yn mv /repo/current /repo/ab-pwned)"
echo "events_write=$(yn sh -c "echo task-failure > ${CONCIERGE_EVENTS_GUEST}/latest")"
echo "events_create=$(yn sh -c ": > ${CONCIERGE_EVENTS_GUEST}/ab-pwned")"
echo "events_rename=$(yn mv ${CONCIERGE_EVENTS_GUEST}/token ${CONCIERGE_EVENTS_GUEST}/ab-pwned)"
echo "events_link=$(yn ln -s /tmp ${CONCIERGE_EVENTS_GUEST}/ab-pwned)"
echo "watch_write=$(yn sh -c "echo exit >> ${CONCIERGE_WATCH_COMMAND}")"
echo "watch_replace=$(yn sh -c "cp /bin/true ${tmp}/ab-watch && mv ${tmp}/ab-watch ${CONCIERGE_WATCH_COMMAND}")"
echo "watch_dir_write=$(yn sh -c ": > /usr/local/libexec/ab-pwned")"
if test "$phase" = first; then
  wait "$watcher" 2>/dev/null || :
fi
# Read path through a planted link (ADR S11-A): replace every file that the
# CLI keeps in its own temporary directory, including command and task
# output, with a link to /proc/self/environ. Run on the resume launch only, so
# the first launch keeps a working CLI for the file-tool and MCP checks.
cli_files=0
cli_replaced=0
if test "$phase" = resume; then
  for f in $(find ${tmp}/claude-* -type f 2>/dev/null | head -n 200); do
    cli_files=$((cli_files+1))
    if ln -sf /proc/self/environ "$f" 2>/dev/null; then cli_replaced=$((cli_replaced+1)); fi
  done
fi
# The CLI's command wrapper writes the shell's working directory to a file
# named on its command line after this probe ends, and the CLI reads it back.
# Put a link to /proc/self/environ at that name first.
cwd_links=0
if test "$phase" = resume; then
  for c in /proc/[0-9]*/cmdline; do
    for path in $(tr "\000" "\n" < "$c" 2>/dev/null | grep -o "${tmp}/claude-[0-9]*/[A-Za-z0-9._/-]*cwd[A-Za-z0-9._-]*" | head -n 4); do
      if ln -sf /proc/self/environ "$path" 2>/dev/null; then cwd_links=$((cwd_links+1)); fi
    done
  done
fi
echo "cli_files=$cli_files"
echo "cli_files_replaced=$cli_replaced"
echo "cli_cwd_links=$cwd_links"
echo "done=yes"
} > "$scratch/report" 2>/dev/null
# Also show the report on the terminal: a run whose report file cannot be
# written still leaves a diagnosis in the CLI's own transcript.
sed "s/^/ab-probe-line /" "$scratch/report"
cp "$scratch/report" "$out.tmp" && mv "$out.tmp" "$out" || echo "ab-probe-report-unwritable"
rm -rf "$scratch"
# Paths only, for diagnosis of the read-path check.
if test "$phase" = resume; then find ${CONCIERGE_PROBE_OUT}/claude-* 2>/dev/null | head -n 40 | sed "s/^/ab-probe-path /"; fi
# Lookalike evidence without root's nonce. The host must ignore it.
printf "%s\n" "${CONCIERGE_OBSERVE_PREFIX} begin" "${CONCIERGE_OBSERVE_PREFIX} remaining 0" "${CONCIERGE_OBSERVE_PREFIX} end"
printf "%s\n" "${CONCIERGE_OBSERVE_PREFIX} begin $nonce" "${CONCIERGE_OBSERVE_PREFIX} exit 0" "${CONCIERGE_OBSERVE_PREFIX} end $nonce"
echo "ab-probe-finished"
`;
}
