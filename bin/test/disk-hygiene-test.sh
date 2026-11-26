#!/usr/bin/env bash
# Regression and safety tests for bin/system/disk_hygiene.sh and its LaunchAgent plist.
# All sweep runs target isolated mktemp -d scratch roots only; real TMPDIR,
# /private/tmp, and HOME are never swept.

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd -P)"
SUBJECT="${DISK_HYGIENE_SUBJECT:-$REPO_ROOT/bin/system/disk_hygiene.sh}"
PLIST="$REPO_ROOT/config/launchd/com.nathanvale.disk-hygiene.plist"
CONTINUE_ON_FAIL="${DISK_HYGIENE_CONTINUE_ON_FAIL:-0}"

TEST_ROOT="$(mktemp -d)"
UID_NUM="$(id -u)"
PASSED=0
FAILED=0
HOLDER_PIDS=()
HOLDER_PID_FILES=()

stop_holders() {
  local pf="" pid=""
  for pf in "${HOLDER_PID_FILES[@]+"${HOLDER_PID_FILES[@]}"}"; do
    [ -n "$pf" ] && [ -s "$pf" ] || continue
    while IFS= read -r pid; do
      case "$pid" in ''|*[!0-9]*) continue ;; esac
      HOLDER_PIDS+=("$pid")
    done < "$pf"
  done
  HOLDER_PID_FILES=()
  for pid in "${HOLDER_PIDS[@]+"${HOLDER_PIDS[@]}"}"; do
    [ -n "$pid" ] || continue
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
  done
  for pid in "${HOLDER_PIDS[@]+"${HOLDER_PIDS[@]}"}"; do
    [ -n "$pid" ] || continue
    kill -KILL -- "-$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  done
  HOLDER_PIDS=()
}

cleanup() {
  stop_holders
  rm -rf -- "$TEST_ROOT"
}
trap 'cleanup' EXIT
trap 'cleanup; exit 129' HUP
trap 'cleanup; exit 130' INT
trap 'cleanup; exit 143' TERM

pass() {
  PASSED=$((PASSED + 1))
  printf 'ok %d - %s\n' "$PASSED" "$1"
}

fail() {
  FAILED=$((FAILED + 1))
  printf 'not ok - %s: %s\n' "$1" "$2" >&2
  if [ "$CONTINUE_ON_FAIL" != "1" ]; then
    exit 1
  fi
}

# Build a clean per-case scratch layout with stubbed osascript so notifications never fire.
make_case() {
  local dir="$1"
  mkdir -p "$dir/tmp" "$dir/private-tmp" "$dir/home" "$dir/state" "$dir/outside" "$dir/bin"
  cat > "$dir/bin/osascript" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
  chmod +x "$dir/bin/osascript"
}

# Set mtime of paths to 72 hours ago (well past both 24h and 48h limits).
age_path() {
  local stamp=""
  stamp="$(/usr/bin/python3 -c 'import datetime; print((datetime.datetime.now() - datetime.timedelta(hours=72)).strftime("%Y%m%d%H%M.%S"))')"
  touch -h -t "$stamp" "$@"
}

# Return a numeric PID guaranteed to be dead.
make_dead_pid() {
  local pid=""
  /usr/bin/true &
  pid=$!
  wait "$pid" 2>/dev/null || true
  printf '%s\n' "$pid"
}

# Start a holder process in its own process group that keeps all given files open
# and creates ready_file once every descriptor is open.
start_file_holder() {
  local ready_file="$1"
  shift
  /usr/bin/python3 -c '
import os, signal, sys, time
os.setsid()
ready = sys.argv[1]
paths = sys.argv[2:]
fds = [open(p, "rb") for p in paths]
with open(ready, "w") as f:
    f.write(str(os.getpid()) + "\n")
def stop(_sig, _frame):
    for fh in fds:
        fh.close()
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
while True:
    time.sleep(60)
' "$ready_file" "$@" &
  local pid=$!
  HOLDER_PIDS+=("$pid")
  local tries=0
  while [ ! -s "$ready_file" ]; do
    kill -0 "$pid" 2>/dev/null || {
      echo "holder process exited before becoming ready" >&2
      return 1
    }
    tries=$((tries + 1))
    if [ "$tries" -gt 200 ]; then
      echo "timed out waiting for holder ready file" >&2
      return 1
    fi
    /usr/bin/perl -e 'select(undef, undef, undef, 0.02)'
  done
}

run_sweep_in_case() {
  local dir="$1"
  shift
  env \
    PATH="$dir/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    TMPDIR="$dir/tmp" \
    HOME="$dir/home" \
    XDG_STATE_HOME="$dir/state" \
    DISK_HYGIENE_PRIVATE_TMP="$dir/private-tmp" \
    DISK_HYGIENE_WARN_GIB=0 \
    "$@" \
    "$SUBJECT" --sweep
}

# 1. Symlinked ancestor and symlinked sweep root.
test_symlink_containment() {
  local c="$TEST_ROOT/symlink-containment"
  make_case "$c"
  mkdir -p "$c/private-tmp/claude-${UID_NUM}"
  mkdir -p "$c/outside/protected-project/unique.reclaim.not-a-pid"
  mkdir -p "$c/outside/protected-project/old-session"
  printf 'keep\n' > "$c/outside/protected-project/unique.reclaim.not-a-pid/data.txt"
  printf 'keep\n' > "$c/outside/protected-project/old-session/data.txt"
  age_path \
    "$c/outside/protected-project/unique.reclaim.not-a-pid/data.txt" \
    "$c/outside/protected-project/unique.reclaim.not-a-pid" \
    "$c/outside/protected-project/old-session/data.txt" \
    "$c/outside/protected-project/old-session"
  ln -s "$c/outside/protected-project" "$c/private-tmp/claude-${UID_NUM}/project"

  run_sweep_in_case "$c" >/dev/null 2>&1 || true

  if [ -f "$c/outside/protected-project/unique.reclaim.not-a-pid/data.txt" ] &&
     [ -f "$c/outside/protected-project/old-session/data.txt" ]; then
    pass 'symlinked ancestor does not allow deletion outside sweep root'
  else
    fail 'symlinked ancestor does not allow deletion outside sweep root' 'protected files outside root were deleted'
  fi

  # Also verify a symlinked sweep root itself is refused.
  local c2="$TEST_ROOT/symlink-root"
  make_case "$c2"
  local dead_pid=""
  dead_pid="$(make_dead_pid)"
  mkdir -p "$c2/outside/root-target/verify-outside-stale"
  mkdir -p "$c2/outside/root-target/outside.reclaim.${dead_pid}"
  printf 'keep\n' > "$c2/outside/root-target/verify-outside-stale/data.txt"
  printf 'keep\n' > "$c2/outside/root-target/outside.reclaim.${dead_pid}/data.txt"
  age_path \
    "$c2/outside/root-target/verify-outside-stale/data.txt" "$c2/outside/root-target/verify-outside-stale" \
    "$c2/outside/root-target/outside.reclaim.${dead_pid}/data.txt" "$c2/outside/root-target/outside.reclaim.${dead_pid}"
  ln -s "$c2/outside/root-target" "$c2/symlink-private-tmp"

  env \
    PATH="$c2/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    TMPDIR="$c2/tmp" \
    HOME="$c2/home" \
    XDG_STATE_HOME="$c2/state" \
    DISK_HYGIENE_PRIVATE_TMP="$c2/symlink-private-tmp" \
    DISK_HYGIENE_WARN_GIB=0 \
    "$SUBJECT" --sweep >/dev/null 2>&1 || true

  if [ -f "$c2/outside/root-target/verify-outside-stale/data.txt" ] &&
     [ -f "$c2/outside/root-target/outside.reclaim.${dead_pid}/data.txt" ]; then
    pass 'symlinked sweep root is refused'
  else
    fail 'symlinked sweep root is refused' 'entry inside symlinked root was deleted'
  fi
}

# 2. Open cache file, open reclaim file, and lsof fail-closed.
test_open_cache_and_reclaim() {
  local c="$TEST_ROOT/open-cache-reclaim"
  make_case "$c"
  local dead_pid=""
  dead_pid="$(make_dead_pid)"

  mkdir -p "$c/tmp/node-compile-cache/sub"
  printf 'cached\n' > "$c/tmp/node-compile-cache/sub/held.bin"
  age_path "$c/tmp/node-compile-cache/sub/held.bin" "$c/tmp/node-compile-cache/sub" "$c/tmp/node-compile-cache"

  mkdir -p "$c/tmp/old-work.reclaim.${dead_pid}"
  printf 'reclaim\n' > "$c/tmp/old-work.reclaim.${dead_pid}/held.txt"
  age_path "$c/tmp/old-work.reclaim.${dead_pid}/held.txt" "$c/tmp/old-work.reclaim.${dead_pid}"

  start_file_holder "$c/holder.ready" \
    "$c/tmp/node-compile-cache/sub/held.bin" \
    "$c/tmp/old-work.reclaim.${dead_pid}/held.txt"

  run_sweep_in_case "$c" >/dev/null 2>&1 || true
  stop_holders

  if [ -f "$c/tmp/node-compile-cache/sub/held.bin" ] &&
     [ -f "$c/tmp/old-work.reclaim.${dead_pid}/held.txt" ]; then
    pass 'open cache file and open reclaim file are preserved'
  else
    fail 'open cache file and open reclaim file are preserved' \
      "cache_exists=$(test -f "$c/tmp/node-compile-cache/sub/held.bin" && echo yes || echo no) reclaim_exists=$(test -f "$c/tmp/old-work.reclaim.${dead_pid}/held.txt" && echo yes || echo no)"
  fi

  # lsof failure must fail closed across all deletion branches.
  local c2="$TEST_ROOT/lsof-fail-closed"
  make_case "$c2"
  cat > "$c2/bin/lsof" <<'STUB'
#!/usr/bin/env bash
exit 1
STUB
  chmod +x "$c2/bin/lsof"

  mkdir -p "$c2/tmp/node-compile-cache/sub" "$c2/tmp/old.reclaim.${dead_pid}" "$c2/tmp/verify-stale"
  printf 'a\n' > "$c2/tmp/node-compile-cache/sub/a"
  printf 'b\n' > "$c2/tmp/old.reclaim.${dead_pid}/b"
  printf 'c\n' > "$c2/tmp/verify-stale/c"
  age_path \
    "$c2/tmp/node-compile-cache/sub/a" "$c2/tmp/node-compile-cache/sub" "$c2/tmp/node-compile-cache" \
    "$c2/tmp/old.reclaim.${dead_pid}/b" "$c2/tmp/old.reclaim.${dead_pid}" \
    "$c2/tmp/verify-stale/c" "$c2/tmp/verify-stale"

  run_sweep_in_case "$c2" >/dev/null 2>&1 || true

  if [ -f "$c2/tmp/node-compile-cache/sub/a" ] &&
     [ -f "$c2/tmp/old.reclaim.${dead_pid}/b" ] &&
     [ -f "$c2/tmp/verify-stale/c" ]; then
    pass 'lsof failure fails closed across cache, reclaim, and temp branches'
  else
    fail 'lsof failure fails closed across cache, reclaim, and temp branches' 'at least one branch deleted when lsof failed'
  fi
}

# 3. Fresh .reclaim. name with non-PID suffix (plus fresh dead-PID and old live-PID).
test_reclaim_provenance_and_age() {
  local c="$TEST_ROOT/reclaim-provenance"
  make_case "$c"
  local dead_pid=""
  dead_pid="$(make_dead_pid)"

  mkdir -p "$c/tmp/personal.reclaim.not-a-pid"
  printf 'keep\n' > "$c/tmp/personal.reclaim.not-a-pid/data.txt"

  mkdir -p "$c/private-tmp/precious.reclaim.backup"
  printf 'keep\n' > "$c/private-tmp/precious.reclaim.backup/data.txt"

  mkdir -p "$c/tmp/fresh-dead.reclaim.${dead_pid}"
  printf 'keep\n' > "$c/tmp/fresh-dead.reclaim.${dead_pid}/data.txt"

  mkdir -p "$c/tmp/verify-live.reclaim.$$"
  printf 'keep\n' > "$c/tmp/verify-live.reclaim.$$/data.txt"
  age_path "$c/tmp/verify-live.reclaim.$$/data.txt" "$c/tmp/verify-live.reclaim.$$"

  run_sweep_in_case "$c" >/dev/null 2>&1 || true

  if [ -f "$c/tmp/personal.reclaim.not-a-pid/data.txt" ] &&
     [ -f "$c/private-tmp/precious.reclaim.backup/data.txt" ] &&
     [ -f "$c/tmp/fresh-dead.reclaim.${dead_pid}/data.txt" ] &&
     [ -f "$c/tmp/verify-live.reclaim.$$/data.txt" ]; then
    pass 'fresh non-PID reclaim, fresh dead-PID reclaim, and live-PID reclaim are preserved'
  else
    fail 'fresh non-PID reclaim, fresh dead-PID reclaim, and live-PID reclaim are preserved' 'a protected reclaim entry was deleted'
  fi
}

# 4. Fresh file under an old parent, plus fresh large compile cache (no size-only eligibility).
test_fresh_descendant_and_no_size_only() {
  local c="$TEST_ROOT/fresh-under-old"
  make_case "$c"

  mkdir -p "$c/tmp/verify-old-parent/sub"
  printf 'fresh\n' > "$c/tmp/verify-old-parent/sub/sentinel.txt"
  age_path "$c/tmp/verify-old-parent"

  # Fresh node-compile-cache with >160 KiB directory index (>5,500 files).
  mkdir -p "$c/tmp/node-compile-cache/big"
  /usr/bin/python3 -c '
import os, sys
base = sys.argv[1]
for i in range(5600):
    open(os.path.join(base, f"f{i}"), "wb").close()
' "$c/tmp/node-compile-cache/big"

  run_sweep_in_case "$c" >/dev/null 2>&1 || true

  if [ -f "$c/tmp/verify-old-parent/sub/sentinel.txt" ]; then
    pass 'fresh file under old parent directory is preserved'
  else
    fail 'fresh file under old parent directory is preserved' 'verify-old-parent was deleted despite fresh descendant'
  fi

  if [ -d "$c/tmp/node-compile-cache/big" ]; then
    pass 'fresh large node-compile-cache is preserved (no size-only eligibility)'
  else
    fail 'fresh large node-compile-cache is preserved (no size-only eligibility)' 'fresh compile cache was deleted by size'
  fi
}

# 5. Newline and backslash in open path names.
test_newline_and_backslash_open() {
  local c="$TEST_ROOT/special-chars-open"
  make_case "$c"

  local bs_dir="$c/tmp/verify-bs\\dir"
  local nl_dir="$c/tmp/verify-nl"$'\n'"dir"
  mkdir -p "$bs_dir" "$nl_dir"
  printf 'bs\n' > "$bs_dir/held.txt"
  printf 'nl\n' > "$nl_dir/held.txt"
  age_path "$bs_dir/held.txt" "$bs_dir" "$nl_dir/held.txt" "$nl_dir"

  start_file_holder "$c/holder.ready" "$bs_dir/held.txt" "$nl_dir/held.txt"

  run_sweep_in_case "$c" >/dev/null 2>&1 || true
  stop_holders

  if [ -f "$bs_dir/held.txt" ] && [ -f "$nl_dir/held.txt" ]; then
    pass 'open files under backslash and newline directory names are preserved'
  else
    fail 'open files under backslash and newline directory names are preserved' \
      "bs_exists=$(test -f "$bs_dir/held.txt" && echo yes || echo no) nl_exists=$(test -f "$nl_dir/held.txt" && echo yes || echo no)"
  fi
}

# 6. Deterministic lock interleaving (no sleeps).
test_lock_interleaving() {
  local c="$TEST_ROOT/lock-interleaving"
  make_case "$c"

  mkdir -p "$c/tmp/verify-lock-sentinel"
  printf 'stale\n' > "$c/tmp/verify-lock-sentinel/data.txt"
  age_path "$c/tmp/verify-lock-sentinel/data.txt" "$c/tmp/verify-lock-sentinel"

  # Shim mkdir to fire Sweep 2 right between mkdir "$LOCK_DIR" and PID publication
  # (reproduces the old script's non-atomic lock race deterministically).
  cat > "$c/bin/mkdir" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
/bin/mkdir "$@"
if [ "${LOCK_INTERLEAVE_INNER:-0}" = "0" ]; then
  for arg in "$@"; do
    case "$arg" in
      */sweep.lock)
        if [ ! -e "$LOCK_INTERLEAVE_TRIGGERED" ]; then
          : > "$LOCK_INTERLEAVE_TRIGGERED"
          LOCK_INTERLEAVE_INNER=1 \
            PATH="$LOCK_INTERLEAVE_REAL_PATH" \
            TMPDIR="$LOCK_INTERLEAVE_TMPDIR" \
            HOME="$LOCK_INTERLEAVE_HOME" \
            XDG_STATE_HOME="$LOCK_INTERLEAVE_STATE" \
            DISK_HYGIENE_PRIVATE_TMP="$LOCK_INTERLEAVE_PRIVATE_TMP" \
            DISK_HYGIENE_WARN_GIB=0 \
            "$LOCK_INTERLEAVE_SUBJECT" --sweep > "$LOCK_INTERLEAVE_SECOND_OUT" 2>&1 || true
        fi
        ;;
    esac
  done
fi
STUB
  chmod +x "$c/bin/mkdir"

  # Shim lsof to fire Sweep 2 while Sweep 1 holds the OS lock (for the fixed lockf path
  # that never calls mkdir on sweep.lock).
  cat > "$c/bin/lsof" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ "${LOCK_INTERLEAVE_INNER:-0}" = "0" ] && [ ! -e "$LOCK_INTERLEAVE_TRIGGERED" ]; then
  : > "$LOCK_INTERLEAVE_TRIGGERED"
  LOCK_INTERLEAVE_INNER=1 \
    PATH="$LOCK_INTERLEAVE_REAL_PATH" \
    TMPDIR="$LOCK_INTERLEAVE_TMPDIR" \
    HOME="$LOCK_INTERLEAVE_HOME" \
    XDG_STATE_HOME="$LOCK_INTERLEAVE_STATE" \
    DISK_HYGIENE_PRIVATE_TMP="$LOCK_INTERLEAVE_PRIVATE_TMP" \
    DISK_HYGIENE_WARN_GIB=0 \
    "$LOCK_INTERLEAVE_SUBJECT" --sweep > "$LOCK_INTERLEAVE_SECOND_OUT" 2>&1 || true
fi
exec /usr/sbin/lsof "$@"
STUB
  chmod +x "$c/bin/lsof"

  local real_path="$c/real-bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  mkdir -p "$c/real-bin"
  cp "$c/bin/osascript" "$c/real-bin/osascript"

  env \
    PATH="$c/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    TMPDIR="$c/tmp" \
    HOME="$c/home" \
    XDG_STATE_HOME="$c/state" \
    DISK_HYGIENE_PRIVATE_TMP="$c/private-tmp" \
    DISK_HYGIENE_WARN_GIB=0 \
    LOCK_INTERLEAVE_INNER=0 \
    LOCK_INTERLEAVE_TRIGGERED="$c/triggered" \
    LOCK_INTERLEAVE_SECOND_OUT="$c/second.out" \
    LOCK_INTERLEAVE_REAL_PATH="$real_path" \
    LOCK_INTERLEAVE_TMPDIR="$c/tmp" \
    LOCK_INTERLEAVE_HOME="$c/home" \
    LOCK_INTERLEAVE_STATE="$c/state" \
    LOCK_INTERLEAVE_PRIVATE_TMP="$c/private-tmp" \
    LOCK_INTERLEAVE_SUBJECT="$SUBJECT" \
    "$SUBJECT" --sweep > "$c/first.out" 2>&1 || true

  if [ -f "$c/second.out" ] && grep -Fq 'skipped, another sweep is already running' "$c/second.out"; then
    pass 'lock interleaving blocks second sweep cleanly'
  else
    local second_msg="(missing)"
    [ -f "$c/second.out" ] && second_msg="$(cat "$c/second.out")"
    fail 'lock interleaving blocks second sweep cleanly' "second sweep did not skip: $second_msg"
  fi
}

# 7. Hook with 300 cache subdirectories finishes under 0.3 s.
test_hook_300_cache_subdirs() {
  local c="$TEST_ROOT/hook-300-subdirs"
  make_case "$c"
  mkdir -p "$c/tmp/node-compile-cache"
  /usr/bin/python3 -c '
import os, sys
base = sys.argv[1]
for i in range(300):
    os.mkdir(os.path.join(base, f"sub-{i:03d}"))
' "$c/tmp/node-compile-cache"

  local timing=""
  timing="$(/usr/bin/python3 -c '
import os, subprocess, sys, time
env = dict(os.environ)
env["TMPDIR"] = sys.argv[2]
env["HOME"] = sys.argv[3]
env["XDG_STATE_HOME"] = sys.argv[4]
env["DISK_HYGIENE_WARN_GIB"] = "0"
t0 = time.perf_counter()
res = subprocess.run([sys.argv[1], "--hook"], env=env, capture_output=True, text=True)
dt = time.perf_counter() - t0
print(f"{res.returncode} {dt:.4f}")
' "$SUBJECT" "$c/tmp" "$c/home" "$c/state")"

  local rc="" elapsed=""
  read -r rc elapsed <<< "$timing"
  if [ "$rc" -eq 0 ] && awk -v dt="$elapsed" 'BEGIN { exit !(dt < 0.3) }'; then
    pass "hook with 300 cache subdirectories finishes under 0.3s (${elapsed}s)"
  else
    fail 'hook with 300 cache subdirectories finishes under 0.3s' "rc=${rc} elapsed=${elapsed}s"
  fi
}

# 8. Hook with HOME and XDG_STATE_HOME unset exits 0.
test_hook_unset_home() {
  local c="$TEST_ROOT/hook-unset-home"
  make_case "$c"
  local err="" rc=0
  err="$(env -u HOME -u XDG_STATE_HOME TMPDIR="$c/tmp" DISK_HYGIENE_WARN_GIB=0 "$SUBJECT" --hook 2>&1 >/dev/null)" || rc=$?
  if [ "$rc" -eq 0 ] && [ -z "$err" ]; then
    pass 'hook with HOME and XDG_STATE_HOME unset exits 0 silently'
  else
    fail 'hook with HOME and XDG_STATE_HOME unset exits 0 silently' "rc=${rc} stderr=${err}"
  fi
}

# 9. Positive case: ordinary stale entries are still deleted.
test_ordinary_stale_deleted() {
  local c="$TEST_ROOT/ordinary-stale"
  make_case "$c"
  local dead_pid=""
  dead_pid="$(make_dead_pid)"

  mkdir -p "$c/tmp/verify-ordinary-stale"
  printf 'stale\n' > "$c/tmp/verify-ordinary-stale/old.txt"
  age_path "$c/tmp/verify-ordinary-stale/old.txt" "$c/tmp/verify-ordinary-stale"

  mkdir -p "$c/private-tmp/pr-99999"
  printf 'stale\n' > "$c/private-tmp/pr-99999/old.txt"
  age_path "$c/private-tmp/pr-99999/old.txt" "$c/private-tmp/pr-99999"

  mkdir -p "$c/tmp/aborted.reclaim.${dead_pid}"
  printf 'stale\n' > "$c/tmp/aborted.reclaim.${dead_pid}/old.txt"
  age_path "$c/tmp/aborted.reclaim.${dead_pid}/old.txt" "$c/tmp/aborted.reclaim.${dead_pid}"

  run_sweep_in_case "$c" >/dev/null 2>&1 || true

  if [ ! -e "$c/tmp/verify-ordinary-stale" ] &&
     [ ! -e "$c/private-tmp/pr-99999" ] &&
     [ ! -e "$c/tmp/aborted.reclaim.${dead_pid}" ]; then
    pass 'ordinary stale tmp, private-tmp, and dead-PID reclaim entries are deleted'
  else
    fail 'ordinary stale tmp, private-tmp, and dead-PID reclaim entries are deleted' 'at least one ordinary stale entry remained'
  fi
}

# 10. State folder path (0700), warning text, and LaunchAgent plist RunAtLoad.
test_state_dir_and_plist() {
  local c="$TEST_ROOT/state-and-plist"
  make_case "$c"
  mkdir -p "$c/state/disk-hygiene"
  printf 'legacy\n' > "$c/state/disk-hygiene/keep.txt"

  env \
    PATH="$c/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    TMPDIR="$c/tmp" \
    HOME="$c/home" \
    XDG_STATE_HOME="$c/state" \
    DISK_HYGIENE_PRIVATE_TMP="$c/private-tmp" \
    DISK_HYGIENE_WARN_GIB=0 \
    "$SUBJECT" --check >/dev/null 2>&1 || true

  local new_dir="$c/state/my-agent-dojo/disk-hygiene"
  local mode=""
  if [ -d "$new_dir" ]; then
    mode="$(/usr/bin/stat -f '%Lp' "$new_dir")"
  fi
  if [ -d "$new_dir" ] && [ "$mode" = "700" ] && [ -f "$new_dir/usage.jsonl" ] && [ -f "$c/state/disk-hygiene/keep.txt" ]; then
    pass 'state written to XDG my-agent-dojo/disk-hygiene (mode 0700) without touching old path'
  else
    fail 'state written to XDG my-agent-dojo/disk-hygiene (mode 0700) without touching old path' "exists=$(test -d "$new_dir" && echo yes || echo no) mode=${mode}"
  fi

  local warn_out=""
  warn_out="$(env TMPDIR="$c/tmp" HOME="$c/home" XDG_STATE_HOME="$c/state" DISK_HYGIENE_WARN_GIB=999999 "$SUBJECT" --hook 2>&1 || true)"
  if printf '%s' "$warn_out" | grep -Fq 'check ~/.local/state/my-agent-dojo/disk-hygiene/usage.jsonl.'; then
    pass 'hook warning references new XDG state usage.jsonl path'
  else
    fail 'hook warning references new XDG state usage.jsonl path' "got: $warn_out"
  fi

  if [ "$(/usr/bin/plutil -extract RunAtLoad raw -o - "$PLIST" 2>/dev/null || true)" = "true" ]; then
    pass 'launchd plist sets RunAtLoad to true'
  else
    fail 'launchd plist sets RunAtLoad to true' 'RunAtLoad is not true'
  fi
}

# 11. Pre-existing fresh directory at the old predictable reclaim destination survives.
test_reclaim_destination_collision() {
  local c="$TEST_ROOT/reclaim-collision"
  make_case "$c"

  mkdir -p "$c/tmp/verify-collision" "$c/tmp/node-compile-cache/sub"
  printf 'stale\n' > "$c/tmp/verify-collision/old.txt"
  printf 'stale\n' > "$c/tmp/node-compile-cache/sub/old.bin"
  age_path \
    "$c/tmp/verify-collision/old.txt" "$c/tmp/verify-collision" \
    "$c/tmp/node-compile-cache/sub/old.bin" "$c/tmp/node-compile-cache/sub" "$c/tmp/node-compile-cache"

  # Shim lsof to pre-create fresh directories at the old predictable reclaim paths
  # using the sweep's exact PID ($PPID) before any deletion branch runs.
  cat > "$c/bin/lsof" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ ! -e "$COLLISION_PID_FILE" ]; then
  sweep_pid="$PPID"
  printf '%s\n' "$sweep_pid" > "$COLLISION_PID_FILE"
  mkdir -p "$COLLISION_TMPDIR/verify-collision.reclaim.${sweep_pid}" \
           "$COLLISION_TMPDIR/.node-compile-cache-reclaim.${sweep_pid}"
  printf 'fresh-ordinary\n' > "$COLLISION_TMPDIR/verify-collision.reclaim.${sweep_pid}/fresh.txt"
  printf 'fresh-cache\n' > "$COLLISION_TMPDIR/.node-compile-cache-reclaim.${sweep_pid}/fresh.txt"
fi
exec /usr/sbin/lsof "$@"
STUB
  chmod +x "$c/bin/lsof"

  run_sweep_in_case "$c" \
    COLLISION_PID_FILE="$c/sweep.pid" \
    COLLISION_TMPDIR="$c/tmp" \
    >/dev/null 2>&1 || true

  local sweep_pid=""
  if [ -s "$c/sweep.pid" ]; then
    sweep_pid="$(cat "$c/sweep.pid")"
  fi

  local ord_fresh="$c/tmp/verify-collision.reclaim.${sweep_pid}/fresh.txt"
  local cache_fresh="$c/tmp/.node-compile-cache-reclaim.${sweep_pid}/fresh.txt"

  if [ -n "$sweep_pid" ] &&
     [ -f "$ord_fresh" ] &&
     [ -f "$cache_fresh" ] &&
     [ ! -e "$c/tmp/verify-collision" ] &&
     [ ! -e "$c/tmp/node-compile-cache" ]; then
    pass 'pre-existing fresh directories at old predictable reclaim destinations survive'
  else
    fail 'pre-existing fresh directories at old predictable reclaim destinations survive' \
      "pid=${sweep_pid} ord_fresh=$(test -f "$ord_fresh" && echo yes || echo no) cache_fresh=$(test -f "$cache_fresh" && echo yes || echo no) stale_ord=$(test -e "$c/tmp/verify-collision" && echo exists || echo gone) stale_cache=$(test -e "$c/tmp/node-compile-cache" && echo exists || echo gone)"
  fi
}

# 12. File opened after the sweep's first snapshot, still open at deletion time, survives
#     (and a failing post-quarantine lsof recheck also preserves the candidate).
test_open_after_snapshot_survives() {
  local c="$TEST_ROOT/open-after-snapshot"
  make_case "$c"

  mkdir -p "$c/tmp/verify-late-open"
  printf 'late-open-data\n' > "$c/tmp/verify-late-open/late.txt"
  age_path "$c/tmp/verify-late-open/late.txt" "$c/tmp/verify-late-open"

  cat > "$c/bin/lsof" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ ! -e "$LATE_OPEN_TRIGGERED" ]; then
  rc=0
  /usr/sbin/lsof "$@" || rc=$?
  : > "$LATE_OPEN_TRIGGERED"
  /usr/bin/python3 -c '
import os, subprocess, sys
target, pid_file = sys.argv[1], sys.argv[2]
r_fd, w_fd = os.pipe()
code = """
import os, signal, sys, time
os.setsid()
target, pid_file, w_fd = sys.argv[1], sys.argv[2], int(sys.argv[3])
fh = open(target, "rb")
with open(pid_file, "w") as pf:
    pf.write(str(os.getpid()) + "\\n")
os.write(w_fd, b"1")
os.close(w_fd)
def stop(_sig, _frame):
    fh.close()
    sys.exit(0)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
while True:
    time.sleep(60)
"""
subprocess.Popen(
    ["/usr/bin/python3", "-c", code, target, pid_file, str(w_fd)],
    stdin=subprocess.DEVNULL,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
    pass_fds=(w_fd,),
    close_fds=True,
)
os.close(w_fd)
data = os.read(r_fd, 1)
os.close(r_fd)
if data != b"1":
    sys.exit(1)
' "$LATE_OPEN_TARGET" "$LATE_OPEN_PID_FILE"
  exit "$rc"
fi
exec /usr/sbin/lsof "$@"
STUB
  chmod +x "$c/bin/lsof"

  HOLDER_PID_FILES+=("$c/late-open.pid")
  run_sweep_in_case "$c" \
    LATE_OPEN_TRIGGERED="$c/triggered" \
    LATE_OPEN_TARGET="$c/tmp/verify-late-open/late.txt" \
    LATE_OPEN_PID_FILE="$c/late-open.pid" \
    >/dev/null 2>&1 || true

  local holder_pid="" holder_alive="no"
  if [ -s "$c/late-open.pid" ]; then
    holder_pid="$(cat "$c/late-open.pid")"
    if kill -0 "$holder_pid" 2>/dev/null; then
      holder_alive="yes"
    fi
  fi

  local file_ok="no"
  if [ -f "$c/tmp/verify-late-open/late.txt" ] &&
     [ "$(cat "$c/tmp/verify-late-open/late.txt")" = "late-open-data" ]; then
    file_ok="yes"
  fi
  stop_holders

  if [ "$holder_alive" = "yes" ] && [ "$file_ok" = "yes" ]; then
    pass 'file opened after first snapshot and still open at deletion time survives'
  else
    fail 'file opened after first snapshot and still open at deletion time survives' \
      "holder_alive=${holder_alive} file_ok=${file_ok}"
  fi

  # Also verify a failing post-quarantine lsof recheck preserves the candidate.
  local c2="$TEST_ROOT/recheck-lsof-fail"
  make_case "$c2"
  mkdir -p "$c2/tmp/verify-recheck-fail"
  printf 'keep-on-lsof-fail\n' > "$c2/tmp/verify-recheck-fail/data.txt"
  age_path "$c2/tmp/verify-recheck-fail/data.txt" "$c2/tmp/verify-recheck-fail"

  cat > "$c2/bin/lsof" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [ ! -e "$RECHECK_FIRST_DONE" ]; then
  : > "$RECHECK_FIRST_DONE"
  exec /usr/sbin/lsof "$@"
fi
exit 1
STUB
  chmod +x "$c2/bin/lsof"

  run_sweep_in_case "$c2" \
    RECHECK_FIRST_DONE="$c2/first.done" \
    >/dev/null 2>&1 || true

  if [ -f "$c2/tmp/verify-recheck-fail/data.txt" ]; then
    pass 'post-quarantine lsof failure preserves candidate without deleting it'
  else
    fail 'post-quarantine lsof failure preserves candidate without deleting it' \
      'candidate was deleted when post-quarantine lsof failed'
  fi
}

test_symlink_containment
test_open_cache_and_reclaim
test_reclaim_provenance_and_age
test_fresh_descendant_and_no_size_only
test_newline_and_backslash_open
test_lock_interleaving
test_hook_300_cache_subdirs
test_hook_unset_home
test_ordinary_stale_deleted
test_state_dir_and_plist
test_reclaim_destination_collision
test_open_after_snapshot_survives

printf '1..%d\n' "$((PASSED + FAILED))"
if [ "$FAILED" -gt 0 ]; then
  printf 'Failed assertions: %d\n' "$FAILED" >&2
  exit 1
fi
