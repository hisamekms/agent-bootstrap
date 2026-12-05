export const CONCIERGE_EVENTS_GUEST = "/lo-events";
export const CONCIERGE_WATCH_COMMAND = "/usr/local/libexec/lo-watch";
export const CONCIERGE_MONITOR_TIMEOUT_MS = 1_800_000;

export const conciergeWatchScript = `#!/bin/sh
token=$(head -c 64 /lo-events/token 2>/dev/null)
if ! printf "%s\\n" "$token" | grep -Eqx "[a-p]{32}" || [ "\${#token}" -ne 32 ]; then
  printf "%s\\n" "lo-watch unavailable"
  exit 1
fi
printf "lo-watch ready %s\\n" "$token"
prev=$(head -c 200 /lo-events/latest 2>/dev/null)
while :; do
  sleep 2
  line=$(head -c 200 /lo-events/latest 2>/dev/null)
  case "$line" in
    *"
"*) prev=$line; continue ;;
  esac
  if [ -n "$line" ] && [ "$line" != "$prev" ] &&
    printf "%s\\n" "$line" | grep -Eqx "^task-failure [a-p]{32}( G[0-9]{1,9}-[0-9]{1,9}){0,8}$"; then
    printf "%s\\n" "$line"
  fi
  prev=$line
done
`;

export function conciergeWatchInstall(): string {
  return `mkdir -p /usr/local/libexec
cat > ${CONCIERGE_WATCH_COMMAND} <<'LO_WATCH'
${conciergeWatchScript}LO_WATCH
chown root:root ${CONCIERGE_WATCH_COMMAND}
chmod 0555 ${CONCIERGE_WATCH_COMMAND}`;
}
