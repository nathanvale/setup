# shellcheck shell=bash disable=SC2034
# Shared fixture for the Mini link watchdog tests, sourced after REPO_ROOT is set.
# scutil, route, nc, ping and ipconfig are fakes first on PATH, replaying the
# laptop's outputs of 13 December 2026; the fake scutil records every call.

SUBJECT="$REPO_ROOT/bin/system/mini_link_watchdog.sh"
TEST_ROOT="$(mktemp -d)"
PASSED=0

readonly TEST_SERVICE='11111111-2222-3333-4444-555555555555'
readonly TAILSCALE_SERVICE='EEEDC895-D219-45BD-8B85-6D9F50CCD3CA'
readonly START_EPOCH=1797119880
readonly START_STAMP='2026-12-13T10:58:00+11:00'

cleanup() {
  rm -rf "$TEST_ROOT"
}
trap cleanup EXIT

pass() {
  PASSED=$((PASSED + 1))
  printf 'ok %d - %s\n' "$PASSED" "$1"
}

fail() {
  printf 'not ok - %s\n' "$1" >&2
  printf '  %s\n' "$2" >&2
  printf '  Rerun: bash %s\n' "${0#"$REPO_ROOT"/}" >&2
  exit 1
}

make_fakes() {
  mkdir -p "$TEST_ROOT/bin"
  cat >"$TEST_ROOT/bin/fake" <<'FAKE'
#!/bin/bash
c="$FAKE_CASE"
case "${0##*/}" in
  scutil)
    printf '%s\n' "$*" >>"$c/scutil-calls"
    [[ "$1 $2" == '--nc status' ]] && exec cat "$c/nc-status.txt"
    [[ "$1 $2" == '--nc start' && -e "$c/start.fail" ]] && exit 1
    [[ "$1 $2" == '--nc stop' && -e "$c/stop.fail" ]] && exit 1
    [[ "$1 $2" == '--nc stop' || "$1 $2" == '--nc start' ]] ;;
  route)
    [[ -e "$c/route.fail" ]] && { echo 'route: writing to routing socket: not in table' >&2; exit 1; }
    cat "$c/route-mini.txt" ;;
  nc) [[ -e "$c/nc.ok" ]] && echo 'Connection to 192.168.1.100 port 22 [tcp/ssh] succeeded!' >&2 && exit 0; exit 1 ;;
  ping)
    [[ -e "$c/ping.ok" ]] && printf '64 bytes from 192.168.1.100: icmp_seq=0 ttl=63 time=4.996 ms\n' && exit 0
    printf '1 packets transmitted, 0 packets received, 100.0%% packet loss\n'; exit 2 ;;
  ipconfig) [[ "$*" == 'getsummary en0' ]] && cat "$c/ssid.txt" ;;
esac
FAKE
  chmod +x "$TEST_ROOT/bin/fake"
  for name in scutil route nc ping ipconfig; do ln -s fake "$TEST_ROOT/bin/$name"; done
}

write_status() {
  printf '%s\n%s\n' "$2" 'Extended Status <dictionary> {
  IPv4 : <dictionary> {
    InterfaceName : utun4
    Router : 192.168.2.5
  }
  Status : 2
}' >"$1/nc-status.txt"
}

write_route() {
  printf '   route to: 192.168.1.100\ndestination: 192.168.1.100\n  interface: %s\n      flags: <UP,HOST,DONE,WASCLONED,IFSCOPE,IFREF>\n' "$2" >"$1/route-mini.txt"
}

write_ssid() {
  local case_dir="$1" ssid="$2"
  if [[ "$ssid" == '-' ]]; then
    printf '  InterfaceType : WiFi\n' >"$case_dir/ssid.txt"
  else
    printf '  InterfaceType : WiFi\n  SSID : %s\n' "$ssid" >"$case_dir/ssid.txt"
  fi
}

# The healthy case from 13 December: Connected, routed via utun4, SSH answers.
new_case() {
  local case_dir="$TEST_ROOT/case-$RANDOM-$RANDOM"
  mkdir -p "$case_dir/home"
  write_status "$case_dir" Connected
  write_route "$case_dir" utun4
  write_ssid "$case_dir" '<redacted>'
  : >"$case_dir/nc.ok"
  : >"$case_dir/ping.ok"
  printf '%s\n' "$case_dir"
}

state_dir_of() {
  printf '%s/home/.local/state/my-agent-dojo/mini-link-watchdog\n' "$1"
}

# Runs one watchdog check for a case. $2 is the injected clock; the rest are flags.
LAST_OUT=''
LAST_STATUS=0
run_case() {
  local case_dir="$1" now="$2"
  shift 2
  LAST_STATUS=0
  LAST_OUT="$(env -i \
    PATH="$TEST_ROOT/bin:/usr/bin:/bin" \
    HOME="$case_dir/home" \
    TZ=Australia/Melbourne \
    FAKE_CASE="$case_dir" \
    MINI_LINK_WATCHDOG_SERVICE="$TEST_SERVICE" \
    MINI_LINK_WATCHDOG_NOW="$now" \
    MINI_LINK_WATCHDOG_BASE_WAIT=300 \
    MINI_LINK_WATCHDOG_SETTLE_SECONDS=0 \
    ${EXTRA_ENV:+$EXTRA_ENV} \
    /bin/bash "$SUBJECT" "$@" 2>"$case_dir/stderr")" || LAST_STATUS=$?
}

field() {
  printf '%s\n' "$LAST_OUT" | awk -F '\t' -v n="$1" '{ print $n }'
}

toggle_calls() {
  grep -E '^--nc (stop|start) ' "$1/scutil-calls" 2>/dev/null || true
}

silence() {
  rm -f "$1/nc.ok" "$1/ping.ok"
}

expect_action() {
  [[ "$(field 7)" == "$1" && ( -z "${2:-}" || "$(field 8)" == "$2" ) ]] ||
    fail "expected $1 ${2:+with $2 seconds left}" "line was [$LAST_OUT]"
}

make_fakes
