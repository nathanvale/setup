#!/bin/bash
# Run this user's Herdr server inside the GUI login session.
#
# Herdr panes inherit the server's macOS security session. macOS unlocks the
# login Keychain per security session, so a server first started over SSH (for
# example by the other Mac's saved-machine attach) gives every pane a locked
# Keychain that cannot prompt: "User interaction is not allowed". launchd starts
# this script in the gui/<uid> domain (Aqua), so the server it execs, and every
# pane, shares the session the user unlocked at login. Upstream reference:
# Herdr troubleshooting, "Keychain-backed tools fail inside Herdr on macOS".
#
# It never stops or replaces a running server: stopping one ends its pane
# processes. When a server is already running it waits for it to exit, then
# starts the replacement here before an SSH client can auto-start one.
#
# HERDR_GUI_SERVER_SESSION selects a named session; unset means the default.
# Agent: config/launchd/com.nathanvale.herdr-gui-server.plist
# Contract: bin/test/herdr-gui-server-test.sh
set -u

PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH
POLL_SECONDS="${HERDR_GUI_SERVER_POLL_SECONDS:-5}"

log() { printf '%s herdr-gui-server: %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*"; }

session_args=()
if [[ -n "${HERDR_GUI_SERVER_SESSION:-}" ]]; then
	session_args=(--session "$HERDR_GUI_SERVER_SESSION")
fi

# 78 is EX_CONFIG: the job cannot do its work in this context.
manager=$(launchctl managername 2>/dev/null)
if [[ "$manager" != "Aqua" ]]; then
	log "refusing to start: launchd manager is '${manager:-unknown}', not Aqua; panes would not reach the login Keychain"
	exit 78
fi
if ! herdr=$(command -v herdr); then
	log "refusing to start: herdr is not on PATH"
	exit 78
fi

server_running() {
	"$herdr" ${session_args[@]+"${session_args[@]}"} status server --json 2>/dev/null | grep -q '"running":true'
}

waiting_logged=false
while server_running; do
	if [[ "$waiting_logged" == false ]]; then
		log "a server is already running; leaving it and its panes alone, waiting for it to exit"
		waiting_logged=true
	fi
	sleep "$POLL_SECONDS"
done

log "starting herdr server in the GUI session (${session_args[*]:-default session})"
exec "$herdr" ${session_args[@]+"${session_args[@]}"} server
