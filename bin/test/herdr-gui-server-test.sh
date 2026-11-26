#!/usr/bin/env bash
# Contract tests for the GUI-session Herdr server launcher.
#
# launchctl and herdr are recording stubs placed where the launcher looks
# first ($HOME/.local/bin). The tests prove which context the launcher accepts,
# that it never starts a second server while one runs, and that it starts the
# replacement once the running server exits. They do not prove the Keychain
# outcome; that needs a real launchd job (see the pane-keychain report).

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd -P)"
SUBJECT="$REPO_ROOT/bin/system/herdr_gui_server.sh"
PLIST="$REPO_ROOT/config/launchd/com.nathanvale.herdr-gui-server.plist"
TEST_ROOT="$(mktemp -d)"
PASSED=0
SUBJECT_PID=''

cleanup() {
  [[ -n "$SUBJECT_PID" ]] && kill "$SUBJECT_PID" 2>/dev/null || true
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
  exit 1
}

# Wait up to five seconds for a file to contain a fixed string.
wait_for() {
  local file="$1" expected="$2"
  for _ in $(seq 1 50); do
    grep -Fq -- "$expected" "$file" 2>/dev/null && return 0
    sleep 0.1
  done
  return 1
}

# A fresh fake home whose ~/.local/bin holds the two stubs.
# $1: launchd manager name to report; $2: "running" or "stopped".
make_home() {
  local home="$TEST_ROOT/home-$PASSED-$RANDOM"
  mkdir -p "$home/.local/bin"
  printf '%s\n' "$1" >"$home/manager"
  printf '%s\n' "$2" >"$home/server-state"
  cat >"$home/.local/bin/launchctl" <<'STUB'
#!/bin/bash
[[ "$1" == managername ]] && cat "$HOME/manager"
STUB
  cat >"$home/.local/bin/herdr" <<'STUB'
#!/bin/bash
if [[ " $* " == *" status server --json "* ]]; then
  if [[ "$(cat "$HOME/server-state")" == running ]]; then echo '{"running":true}'; else echo '{"running":false}'; fi
  exit 0
fi
printf '%s\n' "$*" >>"$HOME/server-started"
STUB
  chmod +x "$home/.local/bin/launchctl" "$home/.local/bin/herdr"
  printf '%s\n' "$home"
}

/usr/bin/plutil -lint -s "$PLIST" || fail 'agent plist is valid' "plutil rejected $PLIST"
[[ "$(/usr/bin/plutil -extract LimitLoadToSessionType raw -o - "$PLIST")" == Aqua ]] ||
  fail 'agent loads only in the GUI session' 'LimitLoadToSessionType is not Aqua'
pass 'agent plist is valid and loads only in the GUI session'

# Outside the GUI session the launcher refuses and starts nothing.
home=$(make_home Background stopped)
status=0
HOME="$home" /bin/bash "$SUBJECT" >"$home/log" 2>&1 || status=$?
[[ "$status" == 78 ]] || fail 'refuses outside Aqua' "exit status was $status, expected 78"
[[ ! -e "$home/server-started" ]] || fail 'refuses outside Aqua' 'a server was started'
grep -Fq "not Aqua" "$home/log" || fail 'refuses outside Aqua' 'log does not name the reason'
pass 'refuses with EX_CONFIG outside the Aqua session and starts no server'

# In the GUI session with no server, it starts the named session's server.
home=$(make_home Aqua stopped)
HOME="$home" HERDR_GUI_SERVER_SESSION=probe /bin/bash "$SUBJECT" >"$home/log" 2>&1 ||
  fail 'starts a missing server' "launcher exited non-zero: $(cat "$home/log")"
[[ "$(cat "$home/server-started")" == "--session probe server" ]] ||
  fail 'starts a missing server' "started with: $(cat "$home/server-started" 2>/dev/null)"
pass 'starts the selected session server when none is running'

# With a server already running it waits, then starts the replacement after that server exits.
home=$(make_home Aqua running)
HOME="$home" HERDR_GUI_SERVER_POLL_SECONDS=0.1 /bin/bash "$SUBJECT" >"$home/log" 2>&1 &
SUBJECT_PID=$!
wait_for "$home/log" 'already running' || fail 'waits for a running server' "no waiting line: $(cat "$home/log")"
[[ ! -e "$home/server-started" ]] || fail 'waits for a running server' 'started a second server while one runs'
printf 'stopped\n' >"$home/server-state"
wait_for "$home/server-started" 'server' || fail 'replaces an exited server' 'no server started after the running one exited'
wait "$SUBJECT_PID"
SUBJECT_PID=''
[[ "$(cat "$home/server-started")" == "server" ]] || fail 'replaces an exited server' "started with: $(cat "$home/server-started")"
[[ "$(grep -c 'already running' "$home/log")" == 1 ]] || fail 'waits quietly' 'waiting line logged more than once'
pass 'leaves a running server alone, then starts the default server once it exits'

printf '1..%d\n' "$PASSED"
