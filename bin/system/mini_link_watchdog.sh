#!/usr/bin/env bash
# Purpose: check the WireGuard service "Mini link" once and repair lost routes.
# When the link reports Connected but the Mini answers neither SSH nor ping, stop
# and start that one service, with a backoff, and log one line per run as evidence.
# Run by the desktop LaunchAgent config/launchd/com.nathanvale.mini-link-watchdog.plist.
# Contract: bin/test/mini-link-watchdog-test.sh
#
# Usage: mini_link_watchdog.sh [--dry-run]
#   --dry-run  decide and log, but never call scutil --nc stop or start.

set -euo pipefail

readonly SERVICE="${MINI_LINK_WATCHDOG_SERVICE:-018B4A32-F5DF-44D2-B1C8-96916C094B45}"
readonly MINI_HOST='192.168.1.100'
BASE_WAIT="${MINI_LINK_WATCHDOG_BASE_WAIT:-300}"
readonly MAX_WAIT=3600
SETTLE_SECONDS="${MINI_LINK_WATCHDOG_SETTLE_SECONDS:-2}"
LOG_MAX_BYTES="${MINI_LINK_WATCHDOG_LOG_MAX_BYTES:-1048576}"

refuse() {
  printf 'mini_link_watchdog: %s\n' "$1" >&2
  exit 2
}

DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) refuse "unknown argument \"$arg\". Repair: run with no argument, or with --dry-run." ;;
  esac
done

[[ "$SERVICE" =~ ^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$ ]] ||
  refuse "MINI_LINK_WATCHDOG_SERVICE \"$SERVICE\" is not a service id. Repair: unset it, or set it to an id from scutil --nc list."
for number in "$BASE_WAIT" "$SETTLE_SECONDS" "$LOG_MAX_BYTES" "${MINI_LINK_WATCHDOG_NOW:-0}"; do
  [[ "$number" =~ ^[0-9]+$ ]] ||
    refuse "\"$number\" is not a whole number of seconds or bytes. Repair: unset the MINI_LINK_WATCHDOG_ setting that holds it."
done
readonly BASE_WAIT=$((10#$BASE_WAIT)) SETTLE_SECONDS=$((10#$SETTLE_SECONDS)) LOG_MAX_BYTES=$((10#$LOG_MAX_BYTES))

NOW="${MINI_LINK_WATCHDOG_NOW:-$(date +%s)}"
NOW=$((10#$NOW))

resolve_state_dir() {
  local base="${XDG_STATE_HOME:-}"
  case "$base" in
    /*) ;;
    *) base="${HOME:?HOME is not set}/.local/state" ;;
  esac
  printf '%s/my-agent-dojo/mini-link-watchdog\n' "${base%/}"
}

STATE_DIR="$(resolve_state_dir)"
LOG_FILE="$STATE_DIR/watchdog.log"
STATE_FILE="$STATE_DIR/state"
umask 077
mkdir -p "$STATE_DIR"

iso_stamp() {
  local raw
  raw="$(date -r "$1" '+%Y-%m-%dT%H:%M:%S%z' 2>/dev/null || date -d "@$1" '+%Y-%m-%dT%H:%M:%S%z')"
  printf '%s:%s\n' "${raw:0:${#raw}-2}" "${raw: -2}"
}

link_status() {
  local first=''
  first="$(scutil --nc status "$SERVICE" 2>/dev/null | head -n 1)" || true
  printf '%s\n' "${first:-unknown}"
}

wifi_name() {
  local ssid=''
  ssid="$(ipconfig getsummary en0 2>/dev/null | awk -F ' : ' '$1 ~ /^ *SSID$/ { print $2; exit }')" || true
  case "$ssid" in
    '') echo none ;;
    '<redacted>') echo redacted ;;
    *) printf '%s\n' "${ssid//$'\t'/ }" ;;
  esac
}

route_interface() {
  local interface=''
  interface="$(route -n get "$MINI_HOST" 2>/dev/null | awk '$1 == "interface:" { print $2; exit }')" || true
  printf '%s\n' "${interface:-none}"
}

reachable_by() {
  if nc -z -G 3 "$MINI_HOST" 22 >/dev/null 2>&1; then
    echo tcp22
  elif ping -c 1 -t 3 "$MINI_HOST" >/dev/null 2>&1; then
    echo ping
  else
    echo none
  fi
}

wait_after() {
  local toggles="$1" wait="$BASE_WAIT" i
  for ((i = 1; i < toggles && wait < MAX_WAIT; i++)); do
    wait=$((wait * 2))
  done
  ((wait > MAX_WAIT)) && wait=$MAX_WAIT
  echo "$wait"
}

# State file: "<last toggle epoch> <toggles> <stop pending>"; pending is 1 between
# this watchdog's own stop and a start that succeeded.
STATE_VALID=1
read_backoff() {
  LAST_TOGGLE=0
  TOGGLES=0
  PENDING=0
  [[ -e "$STATE_FILE" ]] || return 0
  LAST_TOGGLE='' TOGGLES='' PENDING=''
  { read -r LAST_TOGGLE TOGGLES PENDING _ <"$STATE_FILE"; } 2>/dev/null || true
  [[ -n "$LAST_TOGGLE" ]] && PENDING="${PENDING:-0}"
  if [[ "$LAST_TOGGLE" =~ ^[0-9]+$ && "$TOGGLES" =~ ^[0-9]+$ && "$PENDING" =~ ^[01]$ ]]; then
    LAST_TOGGLE=$((10#$LAST_TOGGLE))
    TOGGLES=$((10#$TOGGLES))
  else
    STATE_VALID=0 LAST_TOGGLE=0 TOGGLES=0 PENDING=0
  fi
}

STATE_WRITE_REPORTED=0
write_state() {
  if { printf '%s %s %s\n' "$LAST_TOGGLE" "$TOGGLES" "$1" >"$STATE_FILE"; } 2>/dev/null; then
    return 0
  fi
  exit_code=2
  if ((!STATE_WRITE_REPORTED)); then
    STATE_WRITE_REPORTED=1
    printf 'mini_link_watchdog: could not write %s. Repair: check permissions on %s or delete it.\n' "$STATE_FILE" "$STATE_FILE" >&2
  fi
  return 1
}

seconds_left() {
  ((TOGGLES > 0)) || { echo 0 && return; }
  local left=$((LAST_TOGGLE + $(wait_after "$TOGGLES") - NOW))
  ((left > 0)) || left=0
  echo "$left"
}

trim_log() {
  local size
  size="$(wc -c <"$LOG_FILE" | tr -d ' ')"
  ((size > LOG_MAX_BYTES)) || return 0
  tail -c $((LOG_MAX_BYTES / 2)) "$LOG_FILE" | tail -n +2 >"$LOG_FILE.tmp"
  mv -f "$LOG_FILE.tmp" "$LOG_FILE"
}

status="$(link_status)"
wifi="$(wifi_name)"
interface="$(route_interface)"
by="$(reachable_by)"
reachable=yes
[[ "$by" == none ]] && reachable=no
read_backoff
left="$(seconds_left)"

exit_code=0
if [[ "$status" != Connected ]] && ((PENDING)); then
  if ((DRY_RUN)); then
    action=would-restart
  elif scutil --nc start "$SERVICE"; then
    action=restart
    write_state 0 || true
  else
    action=restart-failed
    printf 'mini_link_watchdog: scutil could not start %s after this watchdog stopped it. Repair: turn on "Mini link" in the WireGuard app.\n' "$SERVICE" >&2
  fi
elif [[ "$status" != Connected ]]; then
  action=skip-not-connected
elif [[ "$reachable" == yes ]]; then
  action=ok-direct
  [[ "$interface" == utun* ]] && action=ok
  ((DRY_RUN)) || rm -f "$STATE_FILE"
  left=0
elif ((!STATE_VALID)); then
  action=state-invalid
  exit_code=2
  printf 'mini_link_watchdog: %s is not "<epoch> <toggles> <0|1>", so the backoff is unknown and no toggle ran. Repair: delete that file.\n' "$STATE_FILE" >&2
elif ((left > 0)); then
  action=toggle-held
elif ((DRY_RUN)); then
  action=would-toggle
else
  action=toggle
  TOGGLES=$((TOGGLES + 1))
  LAST_TOGGLE=$NOW
  left="$(wait_after "$TOGGLES")"
  if ! scutil --nc stop "$SERVICE"; then
    write_state 0 || true
    action=toggle-failed
    printf 'mini_link_watchdog: scutil could not stop %s. Repair: toggle "Mini link" in the WireGuard app, then check scutil --nc status %s.\n' "$SERVICE" "$SERVICE" >&2
  else
    pending_saved=0
    if write_state 1; then
      pending_saved=1
    fi
    sleep "$SETTLE_SECONDS"
    if scutil --nc start "$SERVICE"; then
      write_state 0 || true
    else
      action=toggle-failed
      if ((pending_saved)); then
        printf 'mini_link_watchdog: scutil stopped %s but could not start it; the next run retries the start. Repair: turn on "Mini link" in the WireGuard app, then check scutil --nc status %s.\n' "$SERVICE" "$SERVICE" >&2
      else
        printf 'mini_link_watchdog: scutil stopped %s and could not start it, and the pending flag was not saved. Repair: turn on "Mini link" in the WireGuard app, check scutil --nc status %s, and fix or delete %s.\n' "$SERVICE" "$SERVICE" "$STATE_FILE" >&2
      fi
    fi
  fi
fi

line="$(printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s' "$(iso_stamp "$NOW")" "${status//$'\t'/ }" "$wifi" "$interface" "$reachable" "$by" "$action" "$left")"
printf '%s\n' "$line" >>"$LOG_FILE"
trim_log
printf '%s\n' "$line"
exit "$exit_code"
