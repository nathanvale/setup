#!/usr/bin/env bash
# Contract tests for the repairs to bin/system/mini_link_watchdog.sh found in review:
# restart after its own failed start, an unreadable state file, leading zeros, and
# a dry run that keeps the backoff. Fakes and helpers: fixtures/mini-link-watchdog.

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd -P)"
# shellcheck source=bin/test/fixtures/mini-link-watchdog/fixture.sh
source "$REPO_ROOT/bin/test/fixtures/mini-link-watchdog/fixture.sh"

case_dir=$(new_case)
silence "$case_dir"
: >"$case_dir/start.fail"
run_case "$case_dir" "$START_EPOCH"
expect_action toggle-failed
write_status "$case_dir" Disconnected
rm -f "$case_dir/start.fail"
run_case "$case_dir" $((START_EPOCH + 60)) --dry-run
expect_action would-restart
run_case "$case_dir" $((START_EPOCH + 120))
expect_action restart
[[ "$(toggle_calls "$case_dir" | tail -n 1)" == "--nc start $TEST_SERVICE" ]] || fail 'restart after own stop' "calls were [$(toggle_calls "$case_dir")]"
run_case "$case_dir" $((START_EPOCH + 180))
expect_action skip-not-connected
pass 'a stop whose start failed is restarted on the next live run, once; dry run only says would-restart'

case_dir=$(new_case)
silence "$case_dir"
write_status "$case_dir" Disconnected
run_case "$case_dir" "$START_EPOCH"
expect_action skip-not-connected
[[ -z "$(toggle_calls "$case_dir")" ]] || fail 'Nathan turned it off' 'started a link the watchdog never stopped'
pass 'a link the watchdog never stopped stays off'

case_dir=$(new_case)
silence "$case_dir"
mkdir -p "$(state_dir_of "$case_dir")"
printf 'garbage here\n' >"$(state_dir_of "$case_dir")/state"
run_case "$case_dir" "$START_EPOCH"
[[ "$LAST_STATUS" == 2 ]] || fail 'invalid state' "exit was $LAST_STATUS"
expect_action state-invalid
grep -q 'Repair:' "$case_dir/stderr" || fail 'invalid state' "no Repair line: $(cat "$case_dir/stderr")"
[[ -z "$(toggle_calls "$case_dir")" ]] || fail 'invalid state' 'toggled with an unreadable backoff'
pass 'an unreadable state file refuses to toggle, logs state-invalid and names the repair'

case_dir=$(new_case)
silence "$case_dir"
mkdir -p "$(state_dir_of "$case_dir")"
printf '0%s 01 0\n' "$START_EPOCH" >"$(state_dir_of "$case_dir")/state"
run_case "$case_dir" $((START_EPOCH + 299))
[[ "$LAST_STATUS" == 0 ]] || fail 'leading zeros in state' "exit $LAST_STATUS: $(cat "$case_dir/stderr")"
expect_action toggle-held 1
case_dir=$(new_case)
silence "$case_dir"
EXTRA_ENV='MINI_LINK_WATCHDOG_BASE_WAIT=0300' run_case "$case_dir" "$START_EPOCH"
expect_action toggle 300
pass 'numbers with leading zeros are read as decimal, in the state file and in settings'

case_dir=$(new_case)
silence "$case_dir"
run_case "$case_dir" "$START_EPOCH"
: >"$case_dir/nc.ok"
run_case "$case_dir" $((START_EPOCH + 10)) --dry-run
expect_action ok
rm -f "$case_dir/nc.ok"
run_case "$case_dir" $((START_EPOCH + 20))
expect_action toggle-held 280
pass 'a healthy --dry-run keeps the backoff state; only a live run clears it'

case_dir=$(new_case)
silence "$case_dir"
: >"$case_dir/stop.fail"
run_case "$case_dir" "$START_EPOCH"
expect_action toggle-failed
[[ "$(toggle_calls "$case_dir")" == "--nc stop $TEST_SERVICE" ]] || fail 'failed stop' "calls were [$(toggle_calls "$case_dir")]"
write_status "$case_dir" Disconnected
run_case "$case_dir" $((START_EPOCH + 60))
expect_action skip-not-connected
[[ "$(toggle_calls "$case_dir")" == "--nc stop $TEST_SERVICE" ]] || fail 'failed stop' 'started a link its own stop never stopped'
pass 'a stop that failed claims no restart: a link turned off later stays off'

case_dir=$(new_case)
silence "$case_dir"
mkdir -p "$(state_dir_of "$case_dir")"
printf '%s 1 0\n' "$START_EPOCH" >"$(state_dir_of "$case_dir")/state"
chmod 000 "$(state_dir_of "$case_dir")/state"
run_case "$case_dir" $((START_EPOCH + 400))
chmod 600 "$(state_dir_of "$case_dir")/state"
[[ "$LAST_STATUS" == 2 ]] || fail 'unreadable state' "exit was $LAST_STATUS"
expect_action state-invalid
[[ -z "$(toggle_calls "$case_dir")" ]] || fail 'unreadable state' 'toggled without reading the backoff'
pass 'a state file that cannot be read refuses like an invalid one'

for storage_mode in readonly-file readonly-dir; do
  case_dir=$(new_case)
  silence "$case_dir"
  state_dir="$(state_dir_of "$case_dir")"
  state_file="$state_dir/state"
  mkdir -p "$state_dir"
  if [[ "$storage_mode" == readonly-file ]]; then
    printf '%s 1 0\n' "$START_EPOCH" >"$state_file"
    chmod 400 "$state_file"
    want_wait=600
  else
    : >"$state_dir/watchdog.log"
    chmod 500 "$state_dir"
    want_wait=300
  fi
  run_case "$case_dir" $((START_EPOCH + 400))
  chmod 700 "$state_dir"
  [[ ! -e "$state_file" ]] || chmod 600 "$state_file"
  [[ "$(toggle_calls "$case_dir")" == "$(printf -- '--nc stop %s\n--nc start %s' "$TEST_SERVICE" "$TEST_SERVICE")" ]] ||
    fail "unwritable state ($storage_mode)" "calls were [$(toggle_calls "$case_dir")]"
  expect_action toggle "$want_wait"
  [[ "$LAST_STATUS" == 2 ]] || fail "unwritable state ($storage_mode)" "exit was $LAST_STATUS"
  grep -Fq "$state_file" "$case_dir/stderr" || fail "unwritable state ($storage_mode)" "state file missing: $(cat "$case_dir/stderr")"
  grep -q 'Repair:' "$case_dir/stderr" || fail "unwritable state ($storage_mode)" "no Repair line: $(cat "$case_dir/stderr")"
done
pass 'an unwritable state still stops and starts the link, logs toggle, names the state file and repair, and exits 2'

for storage_mode in readonly-file readonly-dir; do
  case_dir=$(new_case)
  silence "$case_dir"
  : >"$case_dir/start.fail"
  state_dir="$(state_dir_of "$case_dir")"
  state_file="$state_dir/state"
  mkdir -p "$state_dir"
  if [[ "$storage_mode" == readonly-file ]]; then
    printf '%s 1 0\n' "$START_EPOCH" >"$state_file"
    chmod 400 "$state_file"
    want_wait=600
  else
    : >"$state_dir/watchdog.log"
    chmod 500 "$state_dir"
    want_wait=300
  fi
  run_case "$case_dir" $((START_EPOCH + 400))
  chmod 700 "$state_dir"
  [[ ! -e "$state_file" ]] || chmod 600 "$state_file"
  [[ "$(toggle_calls "$case_dir")" == "$(printf -- '--nc stop %s\n--nc start %s' "$TEST_SERVICE" "$TEST_SERVICE")" ]] ||
    fail "unwritable state failed start ($storage_mode)" "calls were [$(toggle_calls "$case_dir")]"
  expect_action toggle-failed "$want_wait"
  [[ "$LAST_STATUS" == 2 ]] || fail "unwritable state failed start ($storage_mode)" "exit was $LAST_STATUS"
  grep -Fq "$state_file" "$case_dir/stderr" || fail "unwritable state failed start ($storage_mode)" "state file missing: $(cat "$case_dir/stderr")"
  grep -q 'Repair:' "$case_dir/stderr" || fail "unwritable state failed start ($storage_mode)" "no Repair line: $(cat "$case_dir/stderr")"
  ! grep -Fq 'the next run retries the start' "$case_dir/stderr" ||
    fail "unwritable state failed start ($storage_mode)" "claimed retry without saved pending flag: $(cat "$case_dir/stderr")"
done
pass 'an unwritable state with a failed start logs toggle-failed, exits 2, gives a repair and does not claim retry'

all_calls="$(cat "$TEST_ROOT"/case-*/scutil-calls)"
foreign="$(printf '%s\n' "$all_calls" | grep -v -E "^--nc (status|stop|start) $TEST_SERVICE\$" || true)"
[[ -z "$foreign" ]] || fail 'one service id' "scutil saw [$foreign]"
pass 'every scutil call in these cases names only the one service id'

printf '1..%d\n' "$PASSED"
