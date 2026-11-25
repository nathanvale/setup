#!/usr/bin/env bash
set -euo pipefail

# Disk hygiene and early-warning watchdog for macOS developer hosts.
# Modes:
#   --check  Read-only disk/tmp/worktree check + JSONL log + optional notification.
#   --sweep  Safe idempotent cleanup of disposable tmp/compile-cache + --check.
#   --hook   Fast (<0.3s) SessionStart warning check, always exits 0.

MODE="${1:---check}"
WARN_GIB="${DISK_HYGIENE_WARN_GIB:-30}"
URGENT_GIB="${DISK_HYGIENE_URGENT_GIB:-15}"
TMP_MAX_AGE_HOURS="${DISK_HYGIENE_TMP_AGE_HOURS:-48}"
TMPDIR_MAX_AGE_HOURS="${DISK_HYGIENE_TMPDIR_AGE_HOURS:-24}"
PRIVATE_TMP_RAW="${DISK_HYGIENE_PRIVATE_TMP:-/private/tmp}"
NOTIFY_COOLDOWN_SEC=7200
MAX_LOG_LINES=2000

case "$TMP_MAX_AGE_HOURS" in ''|*[!0-9]*) TMP_MAX_AGE_HOURS=48 ;; esac
case "$TMPDIR_MAX_AGE_HOURS" in ''|*[!0-9]*) TMPDIR_MAX_AGE_HOURS=24 ;; esac

case "$MODE" in
  --check|--sweep|--hook) ;;
  *)
    echo "Usage: $0 [--check|--sweep|--hook]" >&2
    exit 2
    ;;
esac

# Resolve a sweep root physically, refusing symlinks at the root or any ancestor
# (other than macOS's standard /var -> /private/var and /tmp -> /private/tmp links).
resolve_safe_root() {
  local raw="${1:-}"
  while [ "${#raw}" -gt 1 ] && [ "${raw%/}" != "$raw" ]; do
    raw="${raw%/}"
  done
  [ -n "$raw" ] && [ "$raw" != "/" ] || return 1
  [ ! -L "$raw" ] && [ -d "$raw" ] || return 1
  local normalized="$raw"
  case "$normalized" in
    /var/*) normalized="/private$normalized" ;;
    /tmp/*) normalized="/private$normalized" ;;
  esac
  local canon=""
  canon="$(realpath "$raw" 2>/dev/null)" || return 1
  [ "$canon" = "$normalized" ] || return 1
  printf '%s\n' "$canon"
}

resolve_tmpdir() {
  local raw="${TMPDIR:-}"
  if [ -z "$raw" ] && command -v getconf >/dev/null 2>&1; then
    raw="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"
  fi
  [ -n "$raw" ] || return 0
  local canon=""
  canon="$(resolve_safe_root "$raw" 2>/dev/null)" || return 0
  case "$canon" in
    /private/var/folders/*/*/T|/private/var/folders/*/*/T/*|/private/tmp/?*)
      printf '%s\n' "$canon"
      ;;
    *)
      printf ''
      ;;
  esac
}

resolve_private_tmp() {
  local raw="${PRIVATE_TMP_RAW:-/private/tmp}"
  local canon=""
  canon="$(resolve_safe_root "$raw" 2>/dev/null)" || return 0
  printf '%s\n' "$canon"
}

disk_stats() {
  local out=""
  out="$(df -k /System/Volumes/Data 2>/dev/null | awk 'NR==2 {
    if ($4 ~ /^[0-9]+$/ && $6 ~ /^[0-9]+$/) {
      printf "%s %s %.1f %d", $4, $6, $4/1048576, $5+0
    }
  }')"
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
  else
    printf '0 0 0.0 0\n'
  fi
}

# Measure compile-cache subdirectory index bytes in a single process using lstat
# (never following symlinks). An optional max_dirs bound keeps --hook fast.
compile_cache_dir_bytes() {
  local td="${1:-}"
  local max_dirs="${2:-0}"
  [ -n "$td" ] && [ -d "$td/node-compile-cache" ] && [ ! -L "$td/node-compile-cache" ] || {
    echo 0
    return 0
  }
  /usr/bin/perl -e '
    use strict;
    use warnings;
    my ($dir, $limit) = @ARGV;
    opendir(my $dh, $dir) or do { print "0\n"; exit 0 };
    my ($sum, $count) = (0, 0);
    while (defined(my $name = readdir($dh))) {
      next if $name eq "." || $name eq "..";
      my @st = lstat("$dir/$name");
      next unless @st && -d _;
      $sum += $st[7];
      $count++;
      last if $limit > 0 && $count >= $limit;
    }
    closedir($dh);
    print "$sum\n";
  ' -- "$td/node-compile-cache" "$max_dirs" 2>/dev/null || echo 0
}

# Early --hook path: bounded work (<0.3s), no state/HOME requirement, always exits 0.
if [ "$MODE" = "--hook" ]; then
  {
    set +e
    [ "$(uname -s)" = "Darwin" ] || exit 0
    [ -d /System/Volumes/Data ] || exit 0
    stats_line="$(disk_stats)"
    read -r free_kb _iused free_gib used_pct <<< "$stats_line"
    [ "${free_kb:-0}" -gt 0 ] || exit 0
    td="$(resolve_tmpdir)"
    ncc_bytes="$(compile_cache_dir_bytes "$td" 512)"
    alerts=()
    if awk -v kb="$free_kb" -v w="$WARN_GIB" 'BEGIN {exit !(kb < (w * 1048576))}'; then
      alerts+=("free space is ${free_gib} GiB (${used_pct}% used), below ${WARN_GIB} GiB")
    fi
    if [ "${ncc_bytes:-0}" -gt 327680 ]; then
      alerts+=("node-compile-cache index is $((ncc_bytes / 1024)) KiB (~$((ncc_bytes / 32)) files)")
    fi
    if [ "${#alerts[@]}" -gt 0 ]; then
      joined="${alerts[0]}"
      for ((i = 1; i < ${#alerts[@]}; i++)); do
        joined="${joined}; ${alerts[$i]}"
      done
      printf 'Disk warning: %s. Run disk_hygiene.sh --sweep or check ~/.local/state/my-agent-dojo/disk-hygiene/usage.jsonl.\n' "$joined"
    fi
  } || true
  exit 0
fi

resolve_state_dir() {
  local base="${XDG_STATE_HOME:-}"
  case "$base" in
    /*) ;;
    *)
      [ -n "${HOME:-}" ] || return 1
      base="${HOME}/.local/state"
      ;;
  esac
  while [ "${#base}" -gt 1 ] && [ "${base%/}" != "$base" ]; do
    base="${base%/}"
  done
  printf '%s/my-agent-dojo/disk-hygiene\n' "$base"
}

ensure_state_dir() {
  local dir="$1"
  if [ ! -d "$dir" ]; then
    local old_umask=""
    old_umask="$(umask)"
    umask 0077
    mkdir -p "$dir"
    umask "$old_umask"
  fi
}

STATE_DIR="$(resolve_state_dir)"
LOG_FILE="$STATE_DIR/usage.jsonl"
NOTIFY_STATE="$STATE_DIR/last-notify.state"
LOCK_FILE="$STATE_DIR/sweep.lock"
ensure_state_dir "$STATE_DIR"

USER_TMPDIR="$(resolve_tmpdir)"
PRIVATE_TMP_ROOT="$(resolve_private_tmp)"
UID_NUM="$(id -u)"

open_paths_file="$(mktemp "${USER_TMPDIR:-/tmp}/disk-hygiene-open.XXXXXX")"
OPEN_PATHS_READY=0
LOCK_FD_OPEN=0

cleanup_resources() {
  exec 8>&- 2>/dev/null || true
  rm -f -- "$open_paths_file" "${open_paths_file}.raw" "${open_paths_file}.recheck.out" "${open_paths_file}.recheck.err"
  if [ "$LOCK_FD_OPEN" -eq 1 ]; then
    exec 9>&- 2>/dev/null || true
    LOCK_FD_OPEN=0
  fi
}
trap 'cleanup_resources' EXIT
trap 'cleanup_resources; exit 129' HUP
trap 'cleanup_resources; exit 130' INT
trap 'cleanup_resources; exit 143' TERM

# Acquire an OS-held exclusive advisory lock (flock via lockf) on fd 9.
# The lock file is opened append-only (never truncated or unlinked) so ownership
# cannot be stolen between creation and publication, and the kernel releases it
# automatically on process exit.
acquire_sweep_lock() {
  [ ! -L "$LOCK_FILE" ] || return 1
  [ ! -d "$LOCK_FILE" ] || return 1
  exec 9>>"$LOCK_FILE" 2>/dev/null || return 1
  LOCK_FD_OPEN=1
  if /usr/bin/lockf -s -t 0 9 2>/dev/null; then
    return 0
  fi
  exec 9>&- 2>/dev/null || true
  LOCK_FD_OPEN=0
  return 1
}

# Returns 0 ONLY when the entry has a strictly numeric positive PID suffix
# and no live process owns that PID. Non-numeric or invalid suffixes return 1.
reclaim_pid_is_dead() {
  local base="${1##*/}"
  local suffix=""
  case "$base" in
    .disk-hygiene-quarantine.*.*)
      local rest="${base#.disk-hygiene-quarantine.}"
      suffix="${rest%%.*}"
      local rand="${rest#*.}"
      case "$rand" in
        ''|*.*) return 1 ;;
      esac
      ;;
    .node-compile-cache-reclaim.*)
      suffix="${base#.node-compile-cache-reclaim.}"
      ;;
    *.reclaim.*)
      suffix="${base##*.reclaim.}"
      ;;
    *)
      return 1
      ;;
  esac
  case "$suffix" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$suffix" -gt 0 ] 2>/dev/null || return 1
  if kill -0 "$suffix" 2>/dev/null; then
    return 1
  fi
  if ps -p "$suffix" >/dev/null 2>&1; then
    return 1
  fi
  return 0
}

# Snapshot all open file paths for UID_NUM using lsof -F n, decode lsof escapes
# into literal NUL-delimited paths, and fail closed if lsof or parsing fails.
collect_open_paths() {
  OPEN_PATHS_READY=0
  local raw_file="${open_paths_file}.raw"
  : > "$open_paths_file"
  if ! lsof -n -P -F n -u "$UID_NUM" > "$raw_file" 2>/dev/null; then
    rm -f -- "$raw_file"
    return 1
  fi
  if ! /usr/bin/perl -e '
    use strict;
    use warnings;
    my %seen;
    while (my $line = <STDIN>) {
      chomp $line;
      next unless $line =~ s/^n//;
      $line =~ s{\\(?:x([0-9a-fA-F]{2})|([\\nrtbf]))}{
        defined $1 ? chr(hex($1))
        : $2 eq "\\" ? "\\"
        : $2 eq "n"  ? "\n"
        : $2 eq "r"  ? "\r"
        : $2 eq "t"  ? "\t"
        : $2 eq "b"  ? "\b"
        :              "\f"
      }ge;
      $line =~ s|^/var/folders/|/private/var/folders/|;
      $line =~ s|^/tmp/|/private/tmp/|;
      next unless $line =~ m|^/|;
      $seen{$line} = 1;
    }
    for my $p (sort keys %seen) {
      print $p, "\0" or die "write failed: $!";
    }
  ' < "$raw_file" > "$open_paths_file" 2>/dev/null; then
    rm -f -- "$raw_file"
    return 1
  fi
  rm -f -- "$raw_file"
  OPEN_PATHS_READY=1
  return 0
}

# Returns 0 when target (or any descendant) is open, or on any error (fail closed).
# Returns 1 ONLY when the snapshot is valid and confirms target is not open.
path_is_open() {
  local target="$1"
  [ "$OPEN_PATHS_READY" -eq 1 ] || return 0
  [ -f "$open_paths_file" ] || return 0
  [ -s "$open_paths_file" ] || return 1
  local rc=0
  /usr/bin/perl -e '
    use strict;
    use warnings;
    my ($target, $file) = @ARGV;
    $target =~ s|^/var/folders/|/private/var/folders/|;
    $target =~ s|^/tmp/|/private/tmp/|;
    my $prefix = $target . "/";
    my $plen = length($prefix);
    open my $fh, "<:raw", $file or exit 2;
    local $/ = "\0";
    while (my $p = <$fh>) {
      chomp $p;
      if ($p eq $target || substr($p, 0, $plen) eq $prefix) {
        exit 0;
      }
    }
    exit 1;
  ' -- "$target" "$open_paths_file" || rc=$?
  if [ "$rc" -eq 1 ]; then
    return 1
  fi
  return 0
}

# Returns 0 if dir (or any physical descendant) is newer than or equal to mins,
# or if find fails (fail closed). Returns 1 only when every entry is older.
has_recent_descendant() {
  local dir="$1"
  local mins="$2"
  [ -d "$dir" ] && [ ! -L "$dir" ] || return 0
  local found=""
  if ! found="$(find -P "$dir" ! -mmin "+${mins}" -print -quit 2>/dev/null)"; then
    return 0
  fi
  [ -n "$found" ]
}

# Recheck a quarantined directory immediately before deletion using lsof +D.
# Holds a private sentinel file inside the quarantine directory so a working
# lsof run is positively distinguished from a failed lsof invocation.
# Returns 1 ONLY when lsof succeeded and confirmed only our sentinel is open.
# Returns 0 if anything else holds a path in quarantine, or on any error (fail closed).
quarantine_is_open_or_uncertain() {
  local quarantine="$1"
  local probe="${quarantine}/.lsof-probe"
  local recheck_out="${open_paths_file}.recheck.out"
  local recheck_err="${open_paths_file}.recheck.err"
  : > "$recheck_out"
  : > "$recheck_err"

  if [ -e "$probe" ] || [ -L "$probe" ]; then
    return 0
  fi

  if ! exec 8>"$probe" 2>/dev/null; then
    return 0
  fi

  local lsof_rc=0
  lsof -n -P -w -F pn +D "$quarantine" >"$recheck_out" 2>"$recheck_err" 8>&- || lsof_rc=$?
  exec 8>&- 2>/dev/null || true
  rm -f -- "$probe" 2>/dev/null || true

  local verdict=0
  if { [ "$lsof_rc" -eq 0 ] || [ "$lsof_rc" -eq 1 ]; } && [ ! -s "$recheck_err" ]; then
    local parse_rc=0
    /usr/bin/perl -e '
      use strict;
      use warnings;
      my ($my_pid, $probe_path, $out_file) = @ARGV;
      $probe_path =~ s|^/var/folders/|/private/var/folders/|;
      $probe_path =~ s|^/tmp/|/private/tmp/|;
      open my $fh, "<:raw", $out_file or exit 2;
      my $cur_pid = "";
      my $saw_probe = 0;
      while (my $line = <$fh>) {
        chomp $line;
        next if $line eq "";
        if ($line =~ /^p([0-9]+)$/) {
          $cur_pid = $1;
          exit 0 if $cur_pid ne $my_pid;
          next;
        }
        if ($line =~ /^f/) {
          next;
        }
        if ($line =~ s/^n//) {
          $line =~ s{\\(?:x([0-9a-fA-F]{2})|([\\nrtbf]))}{
            defined $1 ? chr(hex($1))
            : $2 eq "\\" ? "\\"
            : $2 eq "n"  ? "\n"
            : $2 eq "r"  ? "\r"
            : $2 eq "t"  ? "\t"
            : $2 eq "b"  ? "\b"
            :              "\f"
          }ge;
          $line =~ s|^/var/folders/|/private/var/folders/|;
          $line =~ s|^/tmp/|/private/tmp/|;
          if ($cur_pid eq $my_pid && $line eq $probe_path) {
            $saw_probe = 1;
            next;
          }
          exit 0;
        }
        exit 2;
      }
      exit($saw_probe ? 1 : 2);
    ' -- "$$" "$probe" "$recheck_out" || parse_rc=$?
    if [ "$parse_rc" -eq 1 ]; then
      verdict=1
    fi
  fi

  rm -f -- "$recheck_out" "$recheck_err" 2>/dev/null || true
  return "$verdict"
}

# Single deletion gate: every deletion goes through safe_remove <root> <path>.
# Refuses anything not physically contained in its canonical non-symlink root,
# any symlink at any level, or any open path. Moves the entry into an exclusive
# mktemp -d quarantine inside the same sweep root, rechecks open files with lsof
# immediately before deleting, and only ever rm -rf's that quarantine directory.
# Returns 0 only when removed.
safe_remove() {
  local root="${1:-}"
  local target="${2:-}"
  [ "$OPEN_PATHS_READY" -eq 1 ] || return 1
  [ -n "$root" ] && [ -n "$target" ] || return 1

  local canon_root=""
  canon_root="$(resolve_safe_root "$root" 2>/dev/null)" || return 1

  while [ "${#target}" -gt 1 ] && [ "${target%/}" != "$target" ]; do
    target="${target%/}"
  done

  [ ! -L "$target" ] || return 1
  [ -e "$target" ] || return 1

  case "$target" in
    "$canon_root"/?*) ;;
    *) return 1 ;;
  esac

  local canon_target=""
  canon_target="$(realpath "$target" 2>/dev/null && printf x)" || return 1
  local nl=$'\n'
  canon_target="${canon_target%"${nl}x"}"
  [ -n "$canon_target" ] || return 1
  [ "$canon_target" = "$target" ] || return 1
  case "$canon_target" in
    "$canon_root"/?*) ;;
    *) return 1 ;;
  esac

  if path_is_open "$canon_target"; then
    return 1
  fi

  local parent="${canon_target%/*}"
  if [ "$parent" != "$canon_root" ]; then
    case "$parent" in
      "$canon_root"/?*) ;;
      *) return 1 ;;
    esac
  fi

  local quarantine=""
  quarantine="$(mktemp -d "${canon_root}/.disk-hygiene-quarantine.$$.XXXXXX" 2>/dev/null)" || return 1
  if [ -z "$quarantine" ] || [ ! -d "$quarantine" ] || [ -L "$quarantine" ]; then
    return 1
  fi
  case "$quarantine" in
    "$canon_root"/.disk-hygiene-quarantine.*.*) ;;
    *) return 1 ;;
  esac

  local staged="${quarantine}/entry"
  if [ -e "$staged" ] || [ -L "$staged" ]; then
    rmdir -- "$quarantine" 2>/dev/null || true
    return 1
  fi

  if ! mv -n -- "$canon_target" "$staged" 2>/dev/null; then
    rmdir -- "$quarantine" 2>/dev/null || true
    return 1
  fi

  if [ -L "$staged" ]; then
    if [ ! -e "$canon_target" ] && [ ! -L "$canon_target" ]; then
      mv -n -- "$staged" "$canon_target" 2>/dev/null || true
    fi
    rmdir -- "$quarantine" 2>/dev/null || true
    return 1
  fi

  if [ ! -e "$staged" ]; then
    rmdir -- "$quarantine" 2>/dev/null || true
    return 1
  fi

  if quarantine_is_open_or_uncertain "$quarantine"; then
    if [ ! -e "$canon_target" ] && [ ! -L "$canon_target" ] &&
       mv -n -- "$staged" "$canon_target" 2>/dev/null &&
       [ ! -e "$staged" ] && [ ! -L "$staged" ]; then
      rmdir -- "$quarantine" 2>/dev/null || true
    else
      echo "disk_hygiene (--sweep): quarantined entry held or lsof failed; left in $quarantine (could not restore $canon_target)" >&2
    fi
    return 1
  fi

  rm -rf -- "$quarantine" 2>/dev/null || return 1
  [ ! -e "$quarantine" ] || return 1
  return 0
}

emit_metrics_and_notify() {
  local phase_mode="$1"
  local swept="$2"

  local free_kb iused free_gib used_pct
  read -r free_kb iused free_gib used_pct <<< "$(disk_stats)"
  local ncc_bytes
  ncc_bytes="$(compile_cache_dir_bytes "$USER_TMPDIR" 0)"
  local tmp_entries=0
  if [ -n "$PRIVATE_TMP_ROOT" ]; then
    tmp_entries="$(find -P "$PRIVATE_TMP_ROOT" -maxdepth 1 -mindepth 1 2>/dev/null | wc -l | tr -d ' ')"
    case "$tmp_entries" in ''|*[!0-9]*) tmp_entries=0 ;; esac
  fi

  local wt_total=0 gitdir repo cnt
  for gitdir in "${HOME:-}"/code/*/.git; do
    [ -e "$gitdir" ] || continue
    repo="$(dirname "$gitdir")"
    cnt="$(git -C "$repo" worktree list --porcelain 2>/dev/null | grep -c '^worktree ' || true)"
    case "$cnt" in ''|*[!0-9]*) cnt=0 ;; esac
    if [ "$cnt" -gt 1 ]; then
      wt_total=$((wt_total + cnt - 1))
    fi
  done

  local ts
  ts="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf '{"ts":"%s","mode":"%s","free_gib":%s,"used_pct":%s,"inodes_used":%s,"ncc_dir_bytes":%s,"tmp_entries":%s,"linked_worktrees":%s,"swept":%s}\n' \
    "$ts" "$phase_mode" "$free_gib" "$used_pct" "$iused" "$ncc_bytes" "$tmp_entries" "$wt_total" "$swept" >> "$LOG_FILE"

  local line_count tmp_log
  line_count="$(wc -l < "$LOG_FILE" | tr -d ' ')"
  if [ "$line_count" -gt "$MAX_LOG_LINES" ]; then
    tmp_log="$LOG_FILE.tmp.$$"
    tail -n "$MAX_LOG_LINES" "$LOG_FILE" > "$tmp_log" && mv -- "$tmp_log" "$LOG_FILE"
  fi

  # Notify on low disk. Always allow immediate escalation from warn -> urgent,
  # and only update the cooldown stamp when osascript succeeds.
  if [ "$free_kb" -gt 0 ] && awk -v kb="$free_kb" -v w="$WARN_GIB" 'BEGIN {exit !(kb < (w * 1048576))}'; then
    local severity="warn"
    local title="Low disk space"
    if awk -v kb="$free_kb" -v u="$URGENT_GIB" 'BEGIN {exit !(kb < (u * 1048576))}'; then
      severity="urgent"
      title="Urgent: disk almost full"
    fi
    local now last_epoch=0 last_severity=""
    now="$(date +%s)"
    if [ -f "$NOTIFY_STATE" ]; then
      read -r last_epoch last_severity < "$NOTIFY_STATE" || true
      case "$last_epoch" in ''|*[!0-9]*) last_epoch=0 ;; esac
    fi
    if [ $((now - last_epoch)) -ge "$NOTIFY_COOLDOWN_SEC" ] || { [ "$severity" = "urgent" ] && [ "$last_severity" != "urgent" ]; }; then
      if osascript -e "display notification \"${free_gib} GiB free (${used_pct}% used). Linked worktrees: ${wt_total}.\" with title \"${title}\"" 2>/dev/null; then
        printf '%s %s\n' "$now" "$severity" > "$NOTIFY_STATE"
      fi
    fi
  fi

  echo "disk_hygiene ($phase_mode): free=${free_gib}GiB (${used_pct}%), inodes=${iused}, ncc_index=${ncc_bytes}B, tmp_entries=${tmp_entries}, worktrees=${wt_total}, swept=${swept}"
}

swept_count=0
if [ "$MODE" = "--sweep" ]; then
  # Log and notify BEFORE slow deletes so urgent low-disk alerts are never delayed.
  emit_metrics_and_notify "--sweep-pre" 0 >/dev/null

  if ! acquire_sweep_lock; then
    echo "disk_hygiene (--sweep): skipped, another sweep is already running"
    exit 0
  fi

  # Take the open-files snapshot BEFORE any deletion branch. Fail closed if lsof or parsing fails.
  if collect_open_paths; then
    tmpdir_mins=$((TMPDIR_MAX_AGE_HOURS * 60))
    tmp_mins=$((TMP_MAX_AGE_HOURS * 60))

    # 1. Reclaim prior interrupted .reclaim.<pid> and .disk-hygiene-quarantine.<pid>.*
    #    entries only when the PID is numeric and dead, past the age limit, physically
    #    contained, and not open.
    if [ -n "$USER_TMPDIR" ]; then
      while IFS= read -r -d '' stale; do
        reclaim_pid_is_dead "$stale" || continue
        if [ -d "$stale" ]; then
          has_recent_descendant "$stale" "$tmpdir_mins" && continue
        fi
        if safe_remove "$USER_TMPDIR" "$stale"; then
          swept_count=$((swept_count + 1))
        fi
      done < <(find -P "$USER_TMPDIR" -maxdepth 1 -mindepth 1 ! -type l -mmin +"$tmpdir_mins" \
        \( -name '*.reclaim.*' -o -name '.node-compile-cache-reclaim.*' -o -name '.disk-hygiene-quarantine.*.*' \) -print0 2>/dev/null)
    fi

    if [ -n "$PRIVATE_TMP_ROOT" ]; then
      while IFS= read -r -d '' stale; do
        reclaim_pid_is_dead "$stale" || continue
        if [ -d "$stale" ]; then
          has_recent_descendant "$stale" "$tmp_mins" && continue
        fi
        if safe_remove "$PRIVATE_TMP_ROOT" "$stale"; then
          swept_count=$((swept_count + 1))
        fi
      done < <(find -P "$PRIVATE_TMP_ROOT" -maxdepth 1 -mindepth 1 ! -type l -mmin +"$tmp_mins" \
        \( -name '*.reclaim.*' -o -name '.disk-hygiene-quarantine.*.*' \) -print0 2>/dev/null)

      claude_root=""
      if [ -e "$PRIVATE_TMP_ROOT/claude-${UID_NUM}" ]; then
        claude_root="$(resolve_safe_root "$PRIVATE_TMP_ROOT/claude-${UID_NUM}" 2>/dev/null || true)"
      fi
      if [ -n "$claude_root" ]; then
        case "$claude_root" in
          "$PRIVATE_TMP_ROOT"/?*)
            while IFS= read -r -d '' stale; do
              reclaim_pid_is_dead "$stale" || continue
              if [ -d "$stale" ]; then
                has_recent_descendant "$stale" "$tmp_mins" && continue
              fi
              if safe_remove "$claude_root" "$stale"; then
                swept_count=$((swept_count + 1))
              fi
            done < <(find -P "$claude_root" -maxdepth 2 -mindepth 2 ! -type l -mmin +"$tmp_mins" \
              -name '*.reclaim.*' -print0 2>/dev/null)

            while IFS= read -r -d '' stale; do
              reclaim_pid_is_dead "$stale" || continue
              if [ -d "$stale" ]; then
                has_recent_descendant "$stale" "$tmp_mins" && continue
              fi
              if safe_remove "$claude_root" "$stale"; then
                swept_count=$((swept_count + 1))
              fi
            done < <(find -P "$claude_root" -maxdepth 1 -mindepth 1 ! -type l -mmin +"$tmp_mins" \
              -name '.disk-hygiene-quarantine.*.*' -print0 2>/dev/null)
            ;;
        esac
      fi
    fi

    # 2. Sweep $USER_TMPDIR/node-compile-cache only when past age limit with no recent descendants
    #    (no size-only eligibility), physically contained, and not open.
    if [ -n "$USER_TMPDIR" ] && [ -d "$USER_TMPDIR/node-compile-cache" ] && [ ! -L "$USER_TMPDIR/node-compile-cache" ]; then
      if ! has_recent_descendant "$USER_TMPDIR/node-compile-cache" "$tmpdir_mins"; then
        if safe_remove "$USER_TMPDIR" "$USER_TMPDIR/node-compile-cache"; then
          swept_count=$((swept_count + 1))
        fi
      fi
    fi

    # 3. Sweep disposable test/review scratch folders in $USER_TMPDIR older than TMPDIR_MAX_AGE_HOURS.
    if [ -n "$USER_TMPDIR" ]; then
      while IFS= read -r -d '' entry; do
        has_recent_descendant "$entry" "$tmpdir_mins" && continue
        if safe_remove "$USER_TMPDIR" "$entry"; then
          swept_count=$((swept_count + 1))
        fi
      done < <(find -P "$USER_TMPDIR" -maxdepth 1 -mindepth 1 -type d -mmin +"$tmpdir_mins" \
        ! -name '*.reclaim.*' ! -name '.node-compile-cache-reclaim.*' \
        \( -name 'fault-replay-*' -o -name 'fallow-audit-base-cache-*' -o -name 'kernel-t2-*' \
           -o -name 'template-*' -o -name 'verify-*' -o -name 'bun-cache-*' \
           -o -name 'bootstrap-cli-*' -o -name 'check-commits-*' -o -name 'kernel-lockfile-*' \
           -o -name 'kernel-trial-*' -o -name 'pinned-commit-*' \) -print0 2>/dev/null)
    fi

    # 4. Sweep disposable agent scratchpads in $PRIVATE_TMP_ROOT older than TMP_MAX_AGE_HOURS.
    if [ -n "$PRIVATE_TMP_ROOT" ]; then
      while IFS= read -r -d '' entry; do
        has_recent_descendant "$entry" "$tmp_mins" && continue
        if safe_remove "$PRIVATE_TMP_ROOT" "$entry"; then
          swept_count=$((swept_count + 1))
        fi
      done < <(find -P "$PRIVATE_TMP_ROOT" -maxdepth 1 -mindepth 1 -type d -mmin +"$tmp_mins" \
        ! -name '*.reclaim.*' \
        \( -name 'pr-*' -o -name 'pr[0-9]*' -o -name 'verify-*' -o -name 'kernel-trial-*' -o -name 'comments-*' \) -print0 2>/dev/null)

      claude_root=""
      if [ -e "$PRIVATE_TMP_ROOT/claude-${UID_NUM}" ]; then
        claude_root="$(resolve_safe_root "$PRIVATE_TMP_ROOT/claude-${UID_NUM}" 2>/dev/null || true)"
      fi
      if [ -n "$claude_root" ]; then
        case "$claude_root" in
          "$PRIVATE_TMP_ROOT"/?*)
            while IFS= read -r -d '' sess; do
              has_recent_descendant "$sess" "$tmp_mins" && continue
              if safe_remove "$claude_root" "$sess"; then
                swept_count=$((swept_count + 1))
              fi
            done < <(find -P "$claude_root" -maxdepth 2 -mindepth 2 -type d -mmin +"$tmp_mins" \
              ! -path "$claude_root/.disk-hygiene-quarantine.*/*" ! -name '*.reclaim.*' -print0 2>/dev/null)
            ;;
        esac
      fi
    fi
  else
    echo "disk_hygiene (--sweep): lsof failed; skipping all deletions to fail closed" >&2
  fi
fi

emit_metrics_and_notify "$MODE" "$swept_count"
