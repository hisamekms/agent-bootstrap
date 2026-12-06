import {
  WORK_SESSION_HEADER_BYTES,
  WORK_SESSION_MAX_BYTES,
  type SandboxCommand,
} from "./sandbox-runtime.ts";
import {
  workSessionResume,
  type WorkSessionHarness,
  type WorkSessionLaunch,
} from "./work-session.ts";

export const codexSessionRoot = "/tmp/agent-bootstrap-codex-session";
export const claudeSessionRoot = "/tmp/agent-bootstrap-claude-session";

export function guestWorkSession(
  harness: WorkSessionHarness,
  launch: WorkSessionLaunch,
  root: string,
  freshClaudeId?: string,
) {
  const resume = workSessionResume(harness, launch);
  const sessionId = resume?.sessionId ?? freshClaudeId;
  const selector =
    harness === "claude"
      ? `projects/-workspace/${sessionId}.jsonl`
      : "sessions/????/??/??/rollout-*.jsonl";
  const capture = `
    reason() { printf '%s\\n' "session-state-$1"; exit 0; }
    root='${root}'
    # Check every parent of the harness root and the file itself.
    parent=$root
    while test -n "$parent"; do
      test ! -L "$parent" || reason invalid
      parent=\${parent%/*}
    done
    cd "$root" 2>/dev/null || reason missing
    root=$(pwd -P)
    set -- ${selector}
    test "$#" -eq 1 || reason invalid
    path=$1
    test "\${#path}" -lt ${WORK_SESSION_HEADER_BYTES} || reason invalid
    case "$path" in *[!A-Za-z0-9_./*-]*) reason invalid ;; esac
    parent=$path
    while test "$parent" != "."; do
      test ! -L "$parent" || reason invalid
      case "$parent" in */*) parent=\${parent%/*} ;; *) parent=. ;; esac
    done
    test -e "$path" || reason missing
    test -f "$path" || reason invalid
    ${resume ? `test "$path" = '${resume.path}' || reason invalid` : ""}
    exec 3<"$path"
    test -f /proc/$$/fd/3 || reason invalid
    test "$(readlink /proc/$$/fd/3)" = "$root/$path" || reason invalid
    printf '%s\\n' "$path"
    head -c ${WORK_SESSION_MAX_BYTES + 1} <&3
  `;
  const transport: NonNullable<SandboxCommand["workSession"]> = {
    capture,
    ...(resume && { restore: resume.bytes }),
  };
  return {
    transport,
    sessionId,
    restore: resume
      ? `
    (
      umask 077
      mkdir -p '${root}/${resume.path.slice(0, resume.path.lastIndexOf("/"))}'
      cat > '${root}/${resume.path}'
    )
  `
      : "",
  };
}
