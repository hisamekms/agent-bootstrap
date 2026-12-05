export const CONCIERGE_EVENTS_GUEST = "/lo-events";
export const CONCIERGE_WATCH_COMMAND = "/usr/local/libexec/lo-watch";
export const CONCIERGE_MONITOR_TIMEOUT_MS = 1_800_000;

export const conciergeWatchScript = `#!/bin/sh
start=$(date +%s)
token=$(head -c 64 /lo-events/token 2>/dev/null)
if ! printf "%s\\n" "$token" | grep -Eqx "[a-p]{32}" || [ "\${#token}" -ne 32 ]; then
  printf "%s\\n" "lo-watch unavailable"
  exit 1
fi
printf "lo-watch ready %s-%s\\n" "$token" "$start"
prev=
while :; do
  line=$(head -c 201 /lo-events/latest 2>/dev/null)
  if [ "\${#line}" -le 200 ] && [ "$line" != "$prev" ] &&
    case "$line" in *"
"*) false ;; *) true ;; esac &&
    printf "%s\\n" "$line" | grep -Eqx "^task-failure [a-p]{32}( G[0-9]{1,9}-[0-9]{1,9})*$"; then
    printf "%s\\n" "$line"
  fi
  prev=$line
  sleep 2
done
`;

export function conciergeWatchInstall(): string {
  // The launcher runs under umask 077, so set the directory modes explicitly.
  return `mkdir -p /usr/local/libexec
chown root:root /usr/local/libexec
chmod 0755 /usr/local/libexec
cat > ${CONCIERGE_WATCH_COMMAND} <<'LO_WATCH'
${conciergeWatchScript}LO_WATCH
chown root:root ${CONCIERGE_WATCH_COMMAND}
chmod 0555 ${CONCIERGE_WATCH_COMMAND}`;
}
