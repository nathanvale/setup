#!/usr/bin/env bash
# Contract tests for bin/system/mini_link_watchdog.sh. scutil, route, nc, ping and
# ipconfig are fakes first on PATH, replaying the laptop's outputs of 13 December
# 2026; the fake scutil records every call. The clock is injected; nothing sleeps.
# Unproved: the real WireGuard service, launchd, and how macOS hides SSIDs.

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd -P)"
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
  printf '  Rerun: bash bin/test/mini-link-watchdog-test.sh\n' >&2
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

# --- One case per decision-table row, each breaking one condition of the healthy case.

case_dir=$(new_case)
run_case "$case_dir" "$START_EPOCH"
[[ "$LAST_STATUS" == 0 ]] || fail 'healthy link is ok' "exit $LAST_STATUS: $(cat "$case_dir/stderr")"
expected="$(printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s' "$START_STAMP" Connected redacted utun4 yes tcp22 ok 0)"
[[ "$LAST_OUT" == "$expected" ]] || fail 'healthy link is ok' "line was [$LAST_OUT], expected [$expected]"
[[ -z "$(toggle_calls "$case_dir")" ]] || fail 'healthy link is ok' "toggled: $(toggle_calls "$case_dir")"
[[ "$(cat "$(state_dir_of "$case_dir")/watchdog.log")" == "$expected" ]] || fail 'log matches stdout' 'log differs'
pass 'Connected, via utun, Mini answers on TCP 22: ok, no toggle, the exact line printed and logged'

case_dir=$(new_case)
write_status "$case_dir" Disconnected
silence "$case_dir"
run_case "$case_dir" "$START_EPOCH"
expect_action skip-not-connected
[[ -z "$(toggle_calls "$case_dir")" ]] || fail 'not Connected skips' 'toggled a link Nathan turned off'
pass 'link not Connected and Mini silent: skip-not-connected, never starts the link'

case_dir=$(new_case)
write_route "$case_dir" en0
run_case "$case_dir" "$START_EPOCH"
expect_action ok-direct
[[ -z "$(toggle_calls "$case_dir")" ]] || fail 'direct route is ok-direct' 'toggled while reachable'
pass 'Connected, via en0, Mini answers: ok-direct, no toggle'

case_dir=$(new_case)
rm -f "$case_dir/nc.ok"
run_case "$case_dir" "$START_EPOCH"
expect_action ok
[[ "$(printf '%s\n' "$LAST_OUT" | cut -f5,6)" == "$(printf 'yes\tping')" ]] || fail 'ping fallback' "line was [$LAST_OUT]"
pass 'TCP 22 silent but ping answers: reachable by ping, ok'

case_dir=$(new_case)
silence "$case_dir"
run_case "$case_dir" "$START_EPOCH"
expect_action toggle 300
[[ "$(printf '%s\n' "$LAST_OUT" | cut -f5,6)" == "$(printf 'no\tnone')" ]] || fail 'unreachable' "line was [$LAST_OUT]"
[[ "$(toggle_calls "$case_dir")" == "$(printf -- '--nc stop %s\n--nc start %s' "$TEST_SERVICE" "$TEST_SERVICE")" ]] ||
  fail 'utun route, Mini silent toggles' "calls were [$(toggle_calls "$case_dir")]"
pass 'Connected, via utun, Mini silent: stop then start the one service, wait 300'

case_dir=$(new_case)
write_route "$case_dir" en0
silence "$case_dir"
run_case "$case_dir" "$START_EPOCH"
expect_action toggle
[[ -n "$(toggle_calls "$case_dir")" ]] || fail 'routes lost toggles' 'no stop or start'
pass 'Connected, via en0, Mini silent: toggle (routes lost)'

case_dir=$(new_case)
: >"$case_dir/route.fail"
silence "$case_dir"
run_case "$case_dir" "$START_EPOCH"
expect_action toggle
[[ "$(field 4)" == none ]] || fail 'route failure' "line was [$LAST_OUT]"
pass 'Connected, route lookup fails, Mini silent: route none, toggle'

case_dir=$(new_case)
write_ssid "$case_dir" 'Home Net'
run_case "$case_dir" "$START_EPOCH"
[[ "$(field 3)" == 'Home Net' ]] || fail 'Wi-Fi name' "field was [$(field 3)]"
write_ssid "$case_dir" '-'
run_case "$case_dir" "$START_EPOCH"
[[ "$(field 3)" == none ]] || fail 'Wi-Fi name' "field without SSID was [$(field 3)]"
pass 'Wi-Fi name is the SSID, none when absent, redacted when macOS hides it'

# --- Backoff.

case_dir=$(new_case)
silence "$case_dir"
run_case "$case_dir" "$START_EPOCH"
run_case "$case_dir" $((START_EPOCH + 299))
expect_action toggle-held 1
[[ "$(toggle_calls "$case_dir" | wc -l | tr -d ' ')" == 2 ]] || fail 'backoff holds' 'a held run called scutil'
run_case "$case_dir" $((START_EPOCH + 300))
expect_action toggle 600
[[ "$(toggle_calls "$case_dir" | wc -l | tr -d ' ')" == 4 ]] || fail 'backoff allows' 'no second stop and start'
pass 'backoff holds a toggle at 299 seconds with 1 left, allows it at 300'

case_dir=$(new_case)
silence "$case_dir"
now=$START_EPOCH
waits=''
for _ in 1 2 3 4 5 6 7; do
  run_case "$case_dir" "$now"
  expect_action toggle
  wait_seconds="$(field 8)"
  waits="$waits $wait_seconds"
  run_case "$case_dir" $((now + wait_seconds - 1))
  expect_action toggle-held 1
  now=$((now + wait_seconds))
done
[[ "$waits" == ' 300 600 1200 2400 3600 3600 3600' ]] || fail 'backoff doubles' "waits were [$waits]"
pass 'backoff doubles after each toggle that did not bring the Mini back, capped at 3600'

for answer in ok ok-direct; do
  case_dir=$(new_case)
  silence "$case_dir"
  run_case "$case_dir" "$START_EPOCH"
  run_case "$case_dir" $((START_EPOCH + 300))
  : >"$case_dir/nc.ok"
  [[ "$answer" == ok ]] || write_route "$case_dir" en0
  run_case "$case_dir" $((START_EPOCH + 400))
  expect_action "$answer" 0
  rm -f "$case_dir/nc.ok"
  run_case "$case_dir" $((START_EPOCH + 401))
  expect_action toggle 300
done
pass 'an ok or ok-direct run resets the backoff: the next silence toggles at once and waits 300'

# --- Dry run.

case_dir=$(new_case)
silence "$case_dir"
run_case "$case_dir" "$START_EPOCH" --dry-run
expect_action would-toggle
run_case "$case_dir" $((START_EPOCH + 1)) --dry-run
expect_action would-toggle
[[ -z "$(toggle_calls "$case_dir")" ]] || fail 'dry run' "dry run called: $(toggle_calls "$case_dir")"
run_case "$case_dir" $((START_EPOCH + 2))
expect_action toggle
[[ -n "$(toggle_calls "$case_dir")" ]] || fail 'dry run positive control' 'live run did not toggle'
pass '--dry-run logs would-toggle, starts no backoff, never calls stop or start; live does'

# --- Only the one service id.

all_calls="$(cat "$TEST_ROOT"/case-*/scutil-calls)"
[[ -n "$all_calls" ]] || fail 'one service id' 'no scutil calls were recorded'
foreign="$(printf '%s\n' "$all_calls" | grep -v -E "^--nc (status|stop|start) $TEST_SERVICE\$" || true)"
[[ -z "$foreign" ]] || fail 'one service id' "scutil saw [$foreign]"
printf '%s\n' "$all_calls" | grep -q "$TAILSCALE_SERVICE" && fail 'one service id' 'Tailscale was touched'
pass 'every scutil call across all cases names only the one service id'

case_dir=$(new_case)
EXTRA_ENV='MINI_LINK_WATCHDOG_SERVICE=not-a-service-id' run_case "$case_dir" "$START_EPOCH"
[[ "$LAST_STATUS" == 2 ]] || fail 'bad service id' "exit was $LAST_STATUS"
grep -q 'Repair:' "$case_dir/stderr" || fail 'bad service id' "no Repair line: $(cat "$case_dir/stderr")"
[[ ! -e "$case_dir/scutil-calls" ]] || fail 'bad service id' 'scutil was called'
pass 'a malformed service id is refused with a Repair line before scutil runs'

case_dir=$(new_case)
run_case "$case_dir" "$START_EPOCH" --live
[[ "$LAST_STATUS" == 2 ]] || fail 'unknown flag' "exit was $LAST_STATUS"
grep -q 'Repair:' "$case_dir/stderr" || fail 'unknown flag' "no Repair line: $(cat "$case_dir/stderr")"
[[ ! -e "$case_dir/scutil-calls" ]] || fail 'unknown flag' 'scutil was called'
pass 'an unknown flag is refused with a Repair line before scutil runs'

# --- State place.

case_dir=$(new_case)
EXTRA_ENV="XDG_STATE_HOME=$case_dir/xdg-state" run_case "$case_dir" "$START_EPOCH"
[[ -s "$case_dir/xdg-state/my-agent-dojo/mini-link-watchdog/watchdog.log" ]] ||
  fail 'XDG state home' 'no log under the absolute XDG_STATE_HOME'
case_dir=$(new_case)
EXTRA_ENV='XDG_STATE_HOME=relative/state' run_case "$case_dir" "$START_EPOCH"
[[ -s "$(state_dir_of "$case_dir")/watchdog.log" ]] || fail 'relative XDG state home' 'a relative XDG_STATE_HOME was not ignored'
[[ "$(ls -ld "$(state_dir_of "$case_dir")" | cut -c1-10)" == drwx------ ]] || fail 'state folder mode' 'not 0700'
pass 'state lives under an absolute XDG_STATE_HOME, a relative one is ignored, folder mode 0700'

# --- Log trimming.

case_dir=$(new_case)
state_dir="$(state_dir_of "$case_dir")"
mkdir -p "$state_dir"
for i in $(seq 1 400); do
  printf 'old-line-%04d\tpadding-to-make-the-line-longer\n' "$i"
done >"$state_dir/watchdog.log"
before_bytes="$(wc -c <"$state_dir/watchdog.log" | tr -d ' ')"
EXTRA_ENV='MINI_LINK_WATCHDOG_LOG_MAX_BYTES=8000' run_case "$case_dir" "$START_EPOCH"
after_bytes="$(wc -c <"$state_dir/watchdog.log" | tr -d ' ')"
[[ "$before_bytes" -gt 8000 ]] || fail 'log trim' "seed log was only $before_bytes bytes"
[[ "$after_bytes" -le 4000 ]] || fail 'log trim' "log kept $after_bytes bytes, expected at most 4000"
[[ "$(tail -n 1 "$state_dir/watchdog.log")" == "$LAST_OUT" ]] || fail 'log trim' 'the newest line is not the last'
grep -q 'old-line-0400' "$state_dir/watchdog.log" || fail 'log trim' 'dropped the newest old line'
! grep -q 'old-line-0001' "$state_dir/watchdog.log" || fail 'log trim' 'kept the oldest line'
head -n 1 "$state_dir/watchdog.log" | grep -Eq '^old-line-[0-9]{4}	padding' || fail 'log trim' 'first kept line is cut mid-line'
pass 'a log past its limit keeps the newest half, starting on a whole line'

case_dir=$(new_case)
state_dir="$(state_dir_of "$case_dir")"
mkdir -p "$state_dir"
for i in $(seq 1 100); do printf 'old-line-%04d\n' "$i"; done >"$state_dir/watchdog.log"
EXTRA_ENV='MINI_LINK_WATCHDOG_LOG_MAX_BYTES=8000' run_case "$case_dir" "$START_EPOCH"
[[ "$(wc -l <"$state_dir/watchdog.log" | tr -d ' ')" == 101 ]] || fail 'log under limit' 'a log under its limit was trimmed'
pass 'a log under its limit keeps every line'

# --- Generated: every combination of link status, route, TCP 22 and ping.

# Independent oracle: the brief's decision table, restated here.
expected_action() {
  local status="$1" interface="$2" tcp="$3" ping="$4"
  if [[ "$status" != Connected ]]; then echo skip-not-connected; return; fi
  if [[ "$tcp" == ok || "$ping" == ok ]]; then
    if [[ "$interface" == utun* ]]; then echo ok; else echo ok-direct; fi
    return
  fi
  echo toggle
}

combinations=0
for status in Connected Disconnected Connecting 'No Service'; do
  for interface in utun4 utun11 en0 bridge100 fail; do
    for tcp in ok silent; do
      for ping in ok silent; do
        case_dir=$(new_case)
        write_status "$case_dir" "$status"
        if [[ "$interface" == fail ]]; then : >"$case_dir/route.fail"; else write_route "$case_dir" "$interface"; fi
        [[ "$tcp" == ok ]] || rm -f "$case_dir/nc.ok"
        [[ "$ping" == ok ]] || rm -f "$case_dir/ping.ok"
        run_case "$case_dir" "$START_EPOCH"
        want="$(expected_action "$status" "$interface" "$tcp" "$ping")"
        expect_action "$want"
        if [[ "$want" == toggle ]]; then
          [[ -n "$(toggle_calls "$case_dir")" ]] || fail 'generated table' "toggle without scutil calls for $status/$interface"
        else
          [[ -z "$(toggle_calls "$case_dir")" ]] || fail 'generated table' "unexpected toggle for $status/$interface/$tcp/$ping"
        fi
        [[ "$(printf '%s\n' "$LAST_OUT" | awk -F '\t' '{ print NF }')" == 8 ]] ||
          fail 'generated table' "line has the wrong field count: [$LAST_OUT]"
        combinations=$((combinations + 1))
      done
    done
  done
done
[[ "$combinations" == 80 ]] || fail 'generated table' "ran $combinations combinations, expected 80"
pass 'all 80 combinations of status, route, TCP 22 and ping match the decision table'

printf '1..%d\n' "$PASSED"
