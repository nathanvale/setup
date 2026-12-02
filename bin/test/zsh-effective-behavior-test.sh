#!/usr/bin/env bash

# Effective zsh behavior contract.
#
# Proves what a zsh process actually does after startup, not what a startup file
# says. Every assertion reads a real /bin/zsh child launched under a hermetic
# temporary HOME and ZDOTDIR holding copies of this repository's own startup
# owners, with a minimal PATH so optional integrations are genuinely absent.
#
# Optional snapshot replay lane:
#   ZSH_CONTRACT_SNAPSHOT=/path/to/snapshot-zsh-*.sh bin/test/zsh-effective-behavior-test.sh
# The path is supplied at run time. A mutable snapshot path is never committed.

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

# Counts every emitted TAP line, passes and skips alike, so the plan matches the
# stream. A skip is reported as a skip and never described as a pass.
assertion_count=0
skip_count=0

pass() {
  assertion_count=$((assertion_count + 1))
  printf 'ok %d - %s\n' "$assertion_count" "$1"
}

skip() {
  assertion_count=$((assertion_count + 1))
  skip_count=$((skip_count + 1))
  printf 'ok %d - # SKIP %s\n' "$assertion_count" "$1"
}

fail() {
  printf 'not ok - %s\n' "$1" >&2
  # A failure ends the stream early, so tell the TAP consumer the run stopped
  # deliberately rather than truncating; the diagnostic above stays on stderr.
  printf 'Bail out! %s\n' "$1"
  exit 1
}

assert_equals() {
  local actual="$1" expected="$2" label="$3"
  [[ "$actual" == "$expected" ]] || fail "$label (expected [$expected], got [$actual])"
  pass "$label"
}

# Startup may legitimately print a diagnostic for a missing optional tool; that
# noise is another slice's concern. What this contract refuses is disclosure:
# no fixture sentinel, no snapshot body, and no HOME path may reach either stream.
#
# SNAPSHOT_CONTENT_MARKER carries the snapshot-body half of that claim. It stays
# empty outside the replay lane, so the four-mode matrix reads exactly as before.
#
# The detector is a silent predicate so it can be exercised by its own negative
# control below. It returns non-zero on disclosure and prints nothing either way,
# so proving it rejects a marker never reproduces the marker.
# Returns 0 when the text is clean, 1 when it carries a protected value.
stream_is_clean() {
  local stream="$1"
  local marker
  for marker in "$DISCLOSURE_SENTINEL" "$home" "${ZSH_CONTRACT_SNAPSHOT:-}" \
    "${SNAPSHOT_CONTENT_MARKER:-}"; do
    [[ -n "$marker" ]] || continue
    [[ "$stream" != *"$marker"* ]] || return 1
  done
  return 0
}

# Both streams carry the claim. stdout is the probe's machine-readable channel
# and stderr is the startup diagnostic channel; a protected value reaching
# either one is a disclosure, so each is asserted separately and named.
assert_no_disclosure() {
  local out_stream="$1" err_stream="$2" label="$3"
  # Report the fact of disclosure, never the disclosed text.
  stream_is_clean "$out_stream" || fail "$label (stdout disclosed a protected value)"
  stream_is_clean "$err_stream" || fail "$label (stderr disclosed a protected value)"
  pass "$label"
}

# A value that must never appear in any captured stream.
DISCLOSURE_SENTINEL='zsh-contract-secret-sentinel-do-not-print'

# Stands for the body of a replayed snapshot. Empty until the replay lane plants
# it inside the snapshot it replays, so the detector gains a snapshot-content
# marker only on the run that actually has a snapshot to protect.
SNAPSHOT_CONTENT_MARKER=''

# Hermetic home carrying this repository's startup owners.
home="$TEST_ROOT/home"
mkdir -p "$home"
cp "$REPO_ROOT/.zshenv" "$home/.zshenv"
cp "$REPO_ROOT/.zprofile" "$home/.zprofile"
cp "$REPO_ROOT/.zshrc" "$home/.zshrc"

# User-command lookup fixture. The two locations have different owners: the
# repository's managed command tree is reachable through HOME/bin, while native
# installers publish commands under HOME/.local/bin. Both must be available
# before any startup mode reaches a command lookup.
managed_home_command="$home/bin/managed-home-command"
managed_local_command="$home/.local/bin/managed-local-command"
mkdir -p "${managed_home_command%/*}" "${managed_local_command%/*}"
printf '#!/bin/sh\nexit 0\n' >"$managed_home_command"
printf '#!/bin/sh\nexit 0\n' >"$managed_local_command"
printf 'print -r -- sourced > "$HOME/.local/bin/contract-local-env-sourced"\n' \
  >"$home/.local/bin/env"
chmod 755 "$managed_home_command" "$managed_local_command"

# Priority fixture. All three owners publish the same command name so a lookup
# assertion observes ordering rather than only availability. The managed
# HOME/bin copy is the independent expected winner for interactive startup;
# the local and Bun copies are harmless lower-priority fallbacks.
priority_home_command="$home/bin/priority-probe"
priority_local_command="$home/.local/bin/priority-probe"
priority_bun_command="$home/.bun/bin/priority-probe"
mkdir -p "${priority_bun_command%/*}"
printf '#!/bin/sh\nprintf managed-home\\n\n' >"$priority_home_command"
printf '#!/bin/sh\nprintf managed-local\\n\n' >"$priority_local_command"
printf '#!/bin/sh\nprintf bun-fallback\\n\n' >"$priority_bun_command"
chmod 755 "$priority_home_command" "$priority_local_command" "$priority_bun_command"

# Account-switch ownership fixture. The non-secret env file is the only startup
# input allowed to set this value; the startup owners not reading the retired
# secret route is the work-profile boundary contract's claim, proved there.
account_switch_dir="$home/.config/lll-account-switch"
account_switch_env="$account_switch_dir/env"
mkdir -p "$account_switch_dir"
printf 'export LLL_ACCOUNT_SWITCH_KNOWN_REPOS="/synthetic/repo-one:/synthetic/repo-two"\n' \
  >"$account_switch_env"

# Negative control for the disclosure detector.
#
# Without this, a detector that silently matched nothing would report every
# stream clean and the disclosure assertions would be vacuous. Each case feeds
# the predicate a stream that must be rejected, and reads only its exit status,
# so a protected value is never printed to prove that it is caught.
assert_detector_rejects() {
  local stream="$1" label="$2"
  if stream_is_clean "$stream"; then
    fail "$label (detector accepted a stream carrying a protected value)"
  fi
  pass "$label"
}

assert_detector_rejects \
  "startup noise ${DISCLOSURE_SENTINEL} more noise" \
  'disclosure detector rejects the fixture sentinel'

assert_detector_rejects \
  "cannot read ${home}/.config/example" \
  'disclosure detector rejects the hermetic HOME path'

if stream_is_clean 'ordinary diagnostic: optional tool not found'; then
  pass 'disclosure detector accepts a clean stream'
else
  fail 'disclosure detector rejected a clean stream'
fi

# Glob fixture: exactly one visible entry and one hidden entry.
work="$TEST_ROOT/work"
mkdir -p "$work"
: >"$work/visible.txt"
: >"$work/.hidden"

# Navigation fixture: a CDPATH trap.
#
# `trap_parent/target` exists, and the probe runs `cd target` from a *different*
# directory that has no `target` child. Conventionally that must fail. It can
# only succeed if some ambient directory search path carries trap_parent, so the
# oracle is a filesystem fact rather than a re-reading of the startup files.
#
# The probe also creates a `target` under its own cwd in a second case, proving
# the relative form still resolves normally when the child genuinely exists.
nav_trap_parent="$TEST_ROOT/nav/trap_parent"
nav_elsewhere="$TEST_ROOT/nav/elsewhere"
mkdir -p "$nav_trap_parent/target"
mkdir -p "$nav_elsewhere/present"

# Writable temporary root the probe's PATH is seeded with. Pinned explicitly so
# the assertion is about a genuine temp component and never about the hermetic
# HOME, which mktemp also places under a temporary root on macOS.
tmp_root="$TEST_ROOT/tmpdir"
mkdir -p "$tmp_root/evil"

# PATH seeded with exactly the components an agent must not trust: an empty
# entry, a bare current-directory entry, a `./`-prefixed current-directory
# entry, another relative entry, a duplicate, and two writable temporary
# directories. Startup must drop all of them and keep order.
#
# `.` and `./bin` are listed alongside `relative/bin` deliberately. A filter that
# only rejected non-absolute entries would catch all three, so the current
# directory would be excluded only as a side effect of a broader rule. Keeping
# all three seeded means the current-directory rows stay meaningful if that
# broader rule is ever narrowed.
hazard_path=":/usr/bin:.:./bin:relative/bin:/bin:/usr/bin:$tmp_root/evil:/tmp/contract-evil"

# Run one probe in a real zsh child for a named startup mode.
# Startup noise is captured separately so an empty-stderr claim stays meaningful.
# Usage: run_mode <mode> <probe>; sets probe_out, probe_err, probe_status.
#
# The child's inbound PATH defaults to a minimal pair so optional integrations
# are genuinely absent. Set `seed_path` before calling to hand startup a PATH
# carrying deliberate hazards instead; the PATH rows use that lane.
run_mode() {
  local mode="$1" probe="$2"
  local -a flags
  case "$mode" in
    noninteractive-nonlogin) flags=(-c) ;;
    noninteractive-login)    flags=(-l -c) ;;
    interactive-nonlogin)    flags=(-i -c) ;;
    interactive-login)       flags=(-i -l -c) ;;
    *) fail "unknown startup mode: $mode" ;;
  esac

  # Create the receipt before launching the child. If redirection or child setup
  # fails, the file still exists and reads as empty, so the run continues to an
  # ordinary assertion failure instead of aborting the harness under `set -e`
  # with no TAP line emitted.
  local err_file="$TEST_ROOT/stderr.$mode"
  : >"$err_file" || fail "$mode: could not create stderr receipt"

  set +e
  probe_out="$(
    env -i \
      HOME="$home" \
      ZDOTDIR="$home" \
      PATH="${seed_path:-/usr/bin:/bin}" \
      TMPDIR="$tmp_root" \
      TERM=dumb \
      CONTRACT_WORK="$work" \
      CONTRACT_NAV_TRAP_PARENT="$nav_trap_parent" \
      CONTRACT_NAV_ELSEWHERE="$nav_elsewhere" \
      CONTRACT_TMP_ROOT="$tmp_root" \
      CONTRACT_SNAPSHOT="${ZSH_CONTRACT_SNAPSHOT:-}" \
      CONTRACT_REPLAY_SNAPSHOT="${replay_snapshot:-}" \
      CONTRACT_SECRET="$DISCLOSURE_SENTINEL" \
      /bin/zsh "${flags[@]}" "$probe" 2>"$err_file"
  )"
  probe_status=$?
  set -e
  probe_err="$(<"$err_file")"
}

# Probe emitting effective option state. Reads the running process, never a file.
# The nested zsh evaluates these expressions.
# shellcheck disable=SC2016
options_probe='
  print -r -- "extendedglob=$options[extendedglob]"
  print -r -- "nullglob=$options[nullglob]"
  print -r -- "globdots=$options[globdots]"
  print -r -- "nomatch=$options[nomatch]"
'

# Probe emitting effective argument and glob behavior.
# The nested zsh evaluates these expressions.
# shellcheck disable=SC2016
behavior_probe='
  args=(HEAD^)
  print -r -- "headcaret_argc=${#args[@]}"
  print -r -- "headcaret_first=${args[1]}"
  cd -- "$CONTRACT_WORK"
  matches=(*)
  print -r -- "wildcard=${matches[*]}"
'

# An unmatched glob must fail visibly. Run it as its own command so the
# observable is the child exit status, not a swallowed empty expansion.
# The nested zsh evaluates these expressions.
# shellcheck disable=SC2016
unmatched_probe='
  print -r -- "before"
  : nosuchprefix-*
  print -r -- "after"
'

# Probe emitting effective navigation behavior.
#
# Reads the ambient search state directly, then exercises the behavior that
# state would change. Both relative forms run from CONTRACT_NAV_ELSEWHERE, which
# has a `present` child and no `target` child, while CONTRACT_NAV_TRAP_PARENT
# has a `target` child. Conventionally `cd target` fails there and `cd present`
# succeeds, regardless of what any search path contains.
# The nested zsh evaluates these expressions.
# shellcheck disable=SC2016
navigation_probe='
  print -r -- "cdpath_entries=${#cdpath[@]}"
  print -r -- "cdpath_var=${CDPATH:-}"
  builtin cd -- "$CONTRACT_NAV_ELSEWHERE"
  if cd target 2>/dev/null; then
    print -r -- "relative_absent=resolved:$PWD"
  else
    print -r -- "relative_absent=failed"
  fi
  builtin cd -- "$CONTRACT_NAV_ELSEWHERE"
  if cd present 2>/dev/null; then
    print -r -- "relative_present=resolved"
  else
    print -r -- "relative_present=failed"
  fi
'

# Probe emitting effective command identity.
#
# `whence -w` reports how the running shell would resolve each name, so an alias
# or function introduced by startup shows up here. `cd` must stay the builtin;
# the rest must resolve to an external command. The resolved path for `say` is
# emitted separately so a repository helper shadowing it is visible.
# The nested zsh evaluates these expressions.
# shellcheck disable=SC2016
identity_probe='
  for name in cd ls cat mv less say; do
    print -r -- "identity_${name}=${$(whence -w -- $name)##*: }"
  done
  print -r -- "saypath=$(whence -p -- say 2>/dev/null)"
'

# Probe public command lookup and the effective count of each user-owned path.
# The nested zsh evaluates these expressions. The fixture paths are independent
# from this probe and asserted below by the outer harness.
# shellcheck disable=SC2016
command_lookup_probe='
  local_bin_count=0
  home_bin_count=0
  for entry in $path; do
    [[ "$entry" == "$HOME/.local/bin" ]] && local_bin_count=$((local_bin_count + 1))
    [[ "$entry" == "$HOME/bin" ]] && home_bin_count=$((home_bin_count + 1))
  done
  print -r -- "home_command=$(command -v managed-home-command 2>/dev/null)"
  print -r -- "local_command=$(command -v managed-local-command 2>/dev/null)"
  print -r -- "priority_command=$(command -v priority-probe 2>/dev/null)"
  print -r -- "home_bin_count=$home_bin_count"
  print -r -- "local_bin_count=$local_bin_count"
  print -r -- "local_env_sourced=$([[ -e "$HOME/.local/bin/contract-local-env-sourced" ]] && print yes || print no)"
  print -r -- "known_repos=${LLL_ACCOUNT_SWITCH_KNOWN_REPOS:-}"
'

# Probe emitting the effective executable search path, one entry per line.
# The nested zsh evaluates these expressions.
# shellcheck disable=SC2016
path_probe='
  print -r -- "pathcount=${#path[@]}"
  for entry in $path; do
    print -r -- "pathentry=$entry"
  done
'

# All four effective startup modes are required by issue 48, but they carry
# different weight. .zshrc is read only by an interactive shell, so the two
# interactive modes are load-bearing for the glob repair: they are the rows that
# go RED if the removed `setopt` lines return. The two noninteractive modes are
# baseline canaries; they prove the same options stay off on a path that never
# reads .zshrc at all, so a later regression introduced in .zshenv or .zprofile
# is caught rather than attributed to the interactive file.
for mode in noninteractive-nonlogin noninteractive-login interactive-nonlogin interactive-login; do
  run_mode "$mode" "$options_probe"
  assert_equals "$probe_status" '0' "$mode: startup exits zero"
  # Scope note: general startup silence and optional-tool absence belong to a
  # separate slice. This contract only claims that startup output discloses no
  # environment value or snapshot content, which is issue 48's own criterion.
  assert_no_disclosure "$probe_out" "$probe_err" "$mode: startup output discloses no value"
  assert_equals "$(grep '^extendedglob=' <<<"$probe_out")" 'extendedglob=off' "$mode: EXTENDED_GLOB is off"
  assert_equals "$(grep '^nullglob=' <<<"$probe_out")" 'nullglob=off' "$mode: NULL_GLOB is off"
  assert_equals "$(grep '^globdots=' <<<"$probe_out")" 'globdots=off' "$mode: GLOB_DOTS is off"
  assert_equals "$(grep '^nomatch=' <<<"$probe_out")" 'nomatch=on' "$mode: default NOMATCH stays on"

  run_mode "$mode" "$behavior_probe"
  assert_equals "$probe_status" '0' "$mode: behavior probe exits zero"
  assert_equals "$(grep '^headcaret_argc=' <<<"$probe_out")" 'headcaret_argc=1' "$mode: unquoted HEAD^ stays one argument"
  assert_equals "$(grep '^headcaret_first=' <<<"$probe_out")" 'headcaret_first=HEAD^' "$mode: unquoted HEAD^ keeps its literal value"
  assert_equals "$(grep '^wildcard=' <<<"$probe_out")" 'wildcard=visible.txt' "$mode: ordinary wildcard excludes hidden files"

  run_mode "$mode" "$unmatched_probe"
  [[ "$probe_status" -ne 0 ]] || fail "$mode: unmatched glob must fail visibly"
  pass "$mode: unmatched glob fails visibly"
  assert_equals "$(grep -c '^after$' <<<"$probe_out" || true)" '0' "$mode: unmatched glob stops the command"

  # Navigation. The two relative rows are the behavioral claim; the two cdpath
  # rows name the ambient state that would produce the wrong behavior, so a
  # regression reports its cause rather than only its symptom.
  run_mode "$mode" "$navigation_probe"
  assert_equals "$probe_status" '0' "$mode: navigation probe exits zero"
  assert_equals "$(grep '^cdpath_entries=' <<<"$probe_out")" 'cdpath_entries=0' "$mode: no ambient directory search entries"
  assert_equals "$(grep '^cdpath_var=' <<<"$probe_out")" 'cdpath_var=' "$mode: CDPATH is unset or empty"
  assert_equals "$(grep '^relative_absent=' <<<"$probe_out")" 'relative_absent=failed' "$mode: relative cd does not resolve through a search path"
  assert_equals "$(grep '^relative_present=' <<<"$probe_out")" 'relative_present=resolved' "$mode: relative cd still resolves a real child"

  # Command identity. Aliases exist only in interactive shells, so the
  # interactive modes are the load-bearing rows here; the noninteractive modes
  # are canaries proving .zshenv and .zprofile introduce no replacement either.
  run_mode "$mode" "$identity_probe"
  assert_equals "$probe_status" '0' "$mode: identity probe exits zero"
  assert_equals "$(grep '^identity_cd=' <<<"$probe_out")" 'identity_cd=builtin' "$mode: cd is the shell builtin"
  for std_name in ls cat mv less; do
    assert_equals "$(grep "^identity_${std_name}=" <<<"$probe_out")" "identity_${std_name}=command" "$mode: $std_name is a standard command"
  done

  # The platform speech command is proved only where the platform provides it.
  say_identity="$(grep '^identity_say=' <<<"$probe_out")"
  say_path="$(grep '^saypath=' <<<"$probe_out" | sed 's/^saypath=//')"
  if [[ -x /usr/bin/say ]]; then
    assert_equals "$say_identity" 'identity_say=command' "$mode: say is a standard command"
    assert_equals "$say_path" '/usr/bin/say' "$mode: say resolves to the platform implementation"
  else
    skip "$mode: say identity (no /usr/bin/say on this platform)"
    skip "$mode: say resolution (no /usr/bin/say on this platform)"
  fi

  run_mode "$mode" "$command_lookup_probe"
  assert_equals "$probe_status" '0' "$mode: user-command lookup exits zero"
  assert_equals "$(grep '^home_command=' <<<"$probe_out")" "home_command=$managed_home_command" \
    "$mode: managed HOME/bin command resolves through the shell PATH"
  assert_equals "$(grep '^local_command=' <<<"$probe_out")" "local_command=$managed_local_command" \
    "$mode: native HOME/.local/bin command resolves through the shell PATH"
  assert_equals "$(grep '^priority_command=' <<<"$probe_out")" "priority_command=$priority_home_command" \
    "$mode: managed HOME/bin wins over HOME/.local/bin and Bun fallback"
  assert_equals "$(grep '^home_bin_count=' <<<"$probe_out")" 'home_bin_count=1' \
    "$mode: HOME/bin is present once"
  assert_equals "$(grep '^local_bin_count=' <<<"$probe_out")" 'local_bin_count=1' \
    "$mode: HOME/.local/bin is present once"
  assert_equals "$(grep '^local_env_sourced=' <<<"$probe_out")" 'local_env_sourced=no' \
    "$mode: absent HOME/.local/bin/env is not sourced during startup"
  case "$mode" in
    interactive-nonlogin|interactive-login)
      assert_equals "$(grep '^known_repos=' <<<"$probe_out")" 'known_repos=/synthetic/repo-one:/synthetic/repo-two' \
        "$mode: sourced non-secret account-switch repos survive startup"
      ;;
  esac
done

# Effective executable search path.
#
# Runs in its own lane because it is the one claim that needs a deliberately
# hostile inbound PATH: startup is handed an empty entry, a bare `.`, a relative
# entry, a duplicate, and two writable temporary directories, and must return a
# path carrying none of them. Seeding matters because a clean inbound PATH would
# let a startup that does no filtering at all pass every row.
#
# Both interactive modes are asserted. .zshrc owns the sanitizer, and pyenv
# re-prepends its shims later in that same file, so the interactive rows are
# where a missing re-application would show up.
for mode in interactive-nonlogin interactive-login; do
  seed_path="$hazard_path"
  run_mode "$mode" "$path_probe"
  unset seed_path

  assert_equals "$probe_status" '0' "$mode: path probe exits zero"

  # Read with a loop rather than `mapfile`: macOS ships bash 3.2, which has no
  # `mapfile` and no `${!array[@]}` on indexed arrays.
  path_entries=()
  while IFS= read -r path_line; do
    path_entries+=("$path_line")
  done < <(grep '^pathentry=' <<<"$probe_out" | sed 's/^pathentry=//')
  entry_count="$(grep '^pathcount=' <<<"$probe_out" | sed 's/^pathcount=//')"

  # A path that came back empty would satisfy every "contains no hazard" row
  # below without proving anything, so require a usable path first.
  [[ "$entry_count" -gt 0 ]] || fail "$mode: effective path is empty"
  pass "$mode: effective path is non-empty"

  # Under macOS bash 3.2 with nounset, expanding an empty array aborts the
  # harness with no TAP line, so the parsed entries must exist before any
  # "${path_entries[@]}" expansion. Independent of the pathcount row above:
  # that reads the probe's own counter, this reads what the harness parsed.
  [[ "${#path_entries[@]}" -gt 0 ]] || fail "$mode: no path entries were parsed from the probe"

  # The seeded hazards must be absent, each named separately so a failure
  # reports which class of unsafe entry survived.
  unsafe_empty=0 unsafe_cwd=0 unsafe_relative=0 unsafe_tmp=0
  for entry in "${path_entries[@]}"; do
    [[ -z "$entry" ]] && unsafe_empty=1
    [[ "$entry" == '.' || "$entry" == './'* ]] && unsafe_cwd=1
    [[ -n "$entry" && "$entry" != /* ]] && unsafe_relative=1
    case "$entry" in
      "$tmp_root"|"$tmp_root"/*|/tmp|/tmp/*|/private/tmp|/private/tmp/*|/var/tmp|/var/tmp/*)
        unsafe_tmp=1 ;;
    esac
  done
  assert_equals "$unsafe_empty" '0' "$mode: effective path has no empty component"
  assert_equals "$unsafe_cwd" '0' "$mode: effective path has no current-directory component"
  assert_equals "$unsafe_relative" '0' "$mode: effective path has no relative component"
  assert_equals "$unsafe_tmp" '0' "$mode: effective path has no writable temporary component"

  # Deduplicated: the seeded PATH repeats /usr/bin, and startup prepends
  # /opt/homebrew/bin twice, so a survivor here is a real regression.
  duplicate_count="$(printf '%s\n' "${path_entries[@]}" | sort | uniq -d | grep -c . || true)"
  assert_equals "$duplicate_count" '0' "$mode: effective path is deduplicated"

  # Ordered: deduplication must keep the first occurrence of each entry rather
  # than reordering the path, because priority is what makes a path trustworthy.
  # /usr/bin was seeded before /bin, so it must still precede it.
  usr_bin_index=-1 bin_index=-1 index=0
  for entry in "${path_entries[@]}"; do
    [[ "$entry" == '/usr/bin' && "$usr_bin_index" -lt 0 ]] && usr_bin_index="$index"
    [[ "$entry" == '/bin' && "$bin_index" -lt 0 ]] && bin_index="$index"
    index=$((index + 1))
  done
  if [[ "$usr_bin_index" -ge 0 && "$bin_index" -ge 0 ]]; then
    [[ "$usr_bin_index" -lt "$bin_index" ]] || fail "$mode: effective path lost its seeded order"
    pass "$mode: effective path preserves first-occurrence order"
  else
    skip "$mode: path order (seeded reference entries absent)"
  fi
done

# Hostile incoming option state.
#
# Every row above starts a shell whose options are already at zsh's defaults, so
# they prove startup ADDS no hazard. They cannot prove startup REMOVES one, and
# those are different claims: a startup that merely stopped calling `setopt`
# passes every row above while still handing an agent a hostile shell.
#
# That gap was not hypothetical. A fresh bound Claude lane reported EXTENDED_GLOB
# on after snapshot replay, and the argument, glob, navigation, and
# command-resolution probes all failed, because the harness had the option set
# before startup ran and startup left it alone.
#
# These rows start the same shells with the three hazards already enabled and
# NOMATCH already disabled, via `-o`/`+o` at launch so the state arrives the way
# a harness delivers it rather than through a file this contract also owns.
# Startup must actively normalise them.
#
# The behavioural row is the one that matters: with EXTENDED_GLOB and NULL_GLOB
# on, an unquoted `HEAD^` expands to a pattern and is then deleted entirely, so
# a revision argument disappears from the command with no error.
run_hostile_mode() {
  local mode="$1" probe="$2"
  local -a flags
  case "$mode" in
    noninteractive-nonlogin) flags=(-c) ;;
    noninteractive-login)    flags=(-l -c) ;;
    interactive-nonlogin)    flags=(-i -c) ;;
    interactive-login)       flags=(-i -l -c) ;;
    *) fail "unknown startup mode: $mode" ;;
  esac

  local err_file="$TEST_ROOT/stderr.hostile.$mode"
  : >"$err_file" || fail "$mode: could not create stderr receipt"

  set +e
  probe_out="$(
    env -i \
      HOME="$home" \
      ZDOTDIR="$home" \
      PATH=/usr/bin:/bin:/usr/sbin:/sbin \
      TMPDIR="$tmp_root" \
      TERM=dumb \
      CONTRACT_WORK="$work" \
      CONTRACT_SECRET="$DISCLOSURE_SENTINEL" \
      /bin/zsh -o extendedglob -o nullglob -o globdots +o nomatch "${flags[@]}" "$probe" 2>"$err_file"
  )"
  probe_status=$?
  set -e
  probe_err="$(<"$err_file")"
}

for mode in noninteractive-nonlogin noninteractive-login interactive-nonlogin interactive-login; do
  run_hostile_mode "$mode" "$options_probe"
  assert_equals "$probe_status" '0' "$mode: startup exits zero against hostile option state"
  assert_equals "$(grep '^extendedglob=' <<<"$probe_out")" 'extendedglob=off' \
    "$mode: startup clears inherited EXTENDED_GLOB"
  assert_equals "$(grep '^nullglob=' <<<"$probe_out")" 'nullglob=off' \
    "$mode: startup clears inherited NULL_GLOB"
  assert_equals "$(grep '^globdots=' <<<"$probe_out")" 'globdots=off' \
    "$mode: startup clears inherited GLOB_DOTS"
  assert_equals "$(grep '^nomatch=' <<<"$probe_out")" 'nomatch=on' \
    "$mode: startup restores NOMATCH against hostile option state"

  # The consequence, not just the flag. NULL_GLOB deletes the unmatched pattern
  # rather than failing, so this row distinguishes "the option is off" from "the
  # argument survived", which is the property an agent actually depends on.
  run_hostile_mode "$mode" "$behavior_probe"
  assert_equals "$probe_status" '0' "$mode: behavior probe exits zero against hostile option state"
  assert_equals "$(grep '^headcaret_argc=' <<<"$probe_out")" 'headcaret_argc=1' \
    "$mode: unquoted HEAD^ survives hostile inherited option state"
  assert_equals "$(grep '^headcaret_first=' <<<"$probe_out")" 'headcaret_first=HEAD^' \
    "$mode: unquoted HEAD^ keeps its literal value against hostile option state"
  assert_equals "$(grep '^wildcard=' <<<"$probe_out")" 'wildcard=visible.txt' \
    "$mode: ordinary wildcard excludes hidden files against hostile option state"
done

# Mise-first PATH order, fail-closed bootstrap gate, and Linux (no-Homebrew)
# startup contract.
#
# Proves that when the toolchain bootstrap is active (DOTFILES_MISE_ACTIVE=1),
# Mise's active install directories and verified shims come ahead of Homebrew
# across all four startup modes on macOS and Linux; that Linux fixtures with no
# Homebrew directory add no missing prefix and stay silent; that when the
# bootstrap is inactive (missing or invalid current), no shims entry survives on
# PATH (even if inherited), mise activate is not run, and Homebrew resolves; and
# that sanitize-path still drops unsafe entries.
test_root_canonical="$(CDPATH='' cd -P "$TEST_ROOT" && pwd)"
mise_home="$test_root_canonical/mise-home"
fake_brew="$test_root_canonical/fake-homebrew"
mise_calls_file="$test_root_canonical/mise-calls.log"
mise_shims="$mise_home/.local/share/mise/shims"
mise_node_bin="$mise_home/.local/share/mise/installs/node/26.9.0/bin"
mise_bun_bin="$mise_home/.local/share/mise/installs/bun/1.4.4/bin"
mise_python_bin="$mise_home/.local/share/mise/installs/python/3.11.9/bin"
mkdir -p "$mise_home/.config/mise" "$fake_brew/bin" "$mise_shims" \
  "$mise_node_bin" "$mise_bun_bin" "$mise_python_bin"
cp "$REPO_ROOT/config/mise/bootstrap.sh" "$mise_home/.config/mise/bootstrap.sh"
for owner in .zshenv .zprofile .zshrc; do
  sed "s#/opt/homebrew#${fake_brew}#g" "$REPO_ROOT/$owner" >"$mise_home/$owner"
done

cat >"$fake_brew/bin/mise" <<STUB
#!/bin/sh
printf '%s\n' "\$*" >>"$mise_calls_file"
if [ "\${1:-}" = activate ] && [ "\${2:-}" = zsh ]; then
  printf 'export MISE_SHELL=zsh\n'
  printf 'export PATH="%s:%s:%s:\$PATH"\n' "$mise_node_bin" "$mise_bun_bin" "$mise_python_bin"
fi
STUB
chmod 755 "$fake_brew/bin/mise"

for tool_path in \
  "$fake_brew/bin/node" "$fake_brew/bin/bun" "$fake_brew/bin/python3" \
  "$mise_shims/node" "$mise_shims/bun" "$mise_shims/python3" \
  "$mise_node_bin/node" "$mise_bun_bin/bun" "$mise_python_bin/python3"; do
  printf '#!/bin/sh\nexit 0\n' >"$tool_path"
  chmod 755 "$tool_path"
done

mise_shims_canonical="$mise_shims"
mise_node_bin_canonical="$mise_node_bin"
mise_bun_bin_canonical="$mise_bun_bin"
mise_python_bin_canonical="$mise_python_bin"
fake_brew_bin_canonical="$fake_brew/bin"

run_fixture_mode() {
  local fixture_home="$1" mode="$2" in_path="$3" probe="$4"
  shift 4
  local -a flags
  case "$mode" in
    noninteractive-nonlogin) flags=(-c) ;;
    noninteractive-login)    flags=(-l -c) ;;
    interactive-nonlogin)    flags=(-i -c) ;;
    interactive-login)       flags=(-i -l -c) ;;
    *) fail "unknown startup mode: $mode" ;;
  esac

  local err_file="$TEST_ROOT/stderr.fixture.$mode"
  : >"$err_file" || fail "fixture $mode: could not create stderr receipt"

  set +e
  probe_out="$(
    env -i \
      HOME="$fixture_home" \
      ZDOTDIR="$fixture_home" \
      PATH="$in_path" \
      TMPDIR="$tmp_root" \
      TERM=dumb \
      "$@" \
      /bin/zsh "${flags[@]}" "$probe" 2>"$err_file"
  )"
  probe_status=$?
  set -e
  probe_err="$(<"$err_file")"
}

# shellcheck disable=SC2016
mise_order_probe='
  print -r -- "node=$(command -v node 2>/dev/null || print missing)"
  print -r -- "bun=$(command -v bun 2>/dev/null || print missing)"
  print -r -- "python3=$(command -v python3 2>/dev/null || print missing)"
  print -r -- "mise_active=${DOTFILES_MISE_ACTIVE:-unset}"
  print -r -- "mise_shell=${MISE_SHELL:-unset}"
  print -r -- "path=$PATH"
  for entry in $path; do
    print -r -- "pathentry=$entry"
  done
'

path_index_of() {
  local target="$1" probe_text="$2" idx=0 line
  while IFS= read -r line; do
    if [[ "$line" == "$target" ]]; then
      printf '%d\n' "$idx"
      return 0
    fi
    idx=$((idx + 1))
  done < <(grep '^pathentry=' <<<"$probe_text" | sed 's/^pathentry=//')
  printf '%d\n' '-1'
}

assert_bootstrap_inactive_fails_closed() {
  local label_prefix="$1"
  local mode shims_idx node_idx bun_idx python_idx brew_idx
  local inherited_mise_path="$mise_node_bin_canonical:$mise_bun_bin_canonical:$mise_python_bin_canonical:$mise_shims_canonical:$fake_brew_bin_canonical:/usr/bin:/bin"

  for mode in noninteractive-nonlogin noninteractive-login interactive-nonlogin interactive-login; do
    rm -f "$mise_calls_file"
    run_fixture_mode "$mise_home" "$mode" "$inherited_mise_path" "$mise_order_probe"
    assert_equals "$probe_status" '0' "$label_prefix $mode: exits zero"
    assert_equals "$probe_err" '' "$label_prefix $mode: stderr is empty"
    assert_equals "$(grep '^mise_active=' <<<"$probe_out")" 'mise_active=unset' \
      "$label_prefix $mode: bootstrap stays inactive"
    assert_equals "$(grep '^mise_shell=' <<<"$probe_out")" 'mise_shell=unset' \
      "$label_prefix $mode: mise activate is not run"
    if [[ -e "$mise_calls_file" ]]; then
      fail "$label_prefix $mode: invoked mise while bootstrap was inactive"
    fi
    pass "$label_prefix $mode: makes no mise invocation"
    shims_idx="$(path_index_of "$mise_shims_canonical" "$probe_out")"
    assert_equals "$shims_idx" '-1' \
      "$label_prefix $mode: no Mise shims entry survives on PATH"
    node_idx="$(path_index_of "$mise_node_bin_canonical" "$probe_out")"
    bun_idx="$(path_index_of "$mise_bun_bin_canonical" "$probe_out")"
    python_idx="$(path_index_of "$mise_python_bin_canonical" "$probe_out")"
    assert_equals "$node_idx" '-1' \
      "$label_prefix $mode: no Mise node install entry survives on PATH"
    assert_equals "$bun_idx" '-1' \
      "$label_prefix $mode: no Mise bun install entry survives on PATH"
    assert_equals "$python_idx" '-1' \
      "$label_prefix $mode: no Mise python install entry survives on PATH"
    brew_idx="$(path_index_of "$fake_brew_bin_canonical" "$probe_out")"
    [[ "$brew_idx" -ge 0 ]] || fail "$label_prefix $mode: Homebrew missing from PATH"
    pass "$label_prefix $mode: Homebrew stays on PATH"
    if [[ -x /usr/libexec/path_helper && ( "$mode" == 'noninteractive-login' || "$mode" == 'interactive-login' ) ]]; then
      local resolved_node resolved_bun
      resolved_node="$(grep '^node=' <<<"$probe_out" | sed 's/^node=//')"
      resolved_bun="$(grep '^bun=' <<<"$probe_out" | sed 's/^bun=//')"
      [[ -n "$resolved_node" && "$resolved_node" != 'missing' && "$resolved_node" != "$mise_home/.local/share/mise"/* ]] ||
        fail "$label_prefix $mode: node resolved to missing or Mise path [$resolved_node]"
      pass "$label_prefix $mode: node resolves outside Mise (path_helper login)"
      [[ -n "$resolved_bun" && "$resolved_bun" != 'missing' && "$resolved_bun" != "$mise_home/.local/share/mise"/* ]] ||
        fail "$label_prefix $mode: bun resolved to missing or Mise path [$resolved_bun]"
      pass "$label_prefix $mode: bun resolves outside Mise (path_helper login)"
    else
      assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$fake_brew_bin_canonical/node" \
        "$label_prefix $mode: Homebrew node resolves"
      assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$fake_brew_bin_canonical/bun" \
        "$label_prefix $mode: Homebrew bun resolves"
    fi
    if [[ "$mode" == 'noninteractive-login' && -x /usr/bin/python3 && -x /usr/libexec/path_helper ]]; then
      local resolved_python3
      resolved_python3="$(grep '^python3=' <<<"$probe_out" | sed 's/^python3=//')"
      [[ -n "$resolved_python3" && "$resolved_python3" != 'missing' \
        && "$resolved_python3" != "$mise_home/.local/share/mise"/* \
        && "$resolved_python3" != "$fake_brew"/* ]] ||
        fail "$label_prefix $mode: python3 resolved to missing, Mise, or fake Homebrew path [$resolved_python3]"
      pass "$label_prefix $mode: system python3 resolves outside Mise and fake Homebrew (path_helper precedes fake Homebrew)"
    else
      assert_equals "$(grep '^python3=' <<<"$probe_out")" "python3=$fake_brew_bin_canonical/python3" \
        "$label_prefix $mode: Homebrew python3 resolves"
    fi
  done
}

assert_mise_before_brew() {
  local label_prefix="$1"
  local int_mode nonint_mode node_idx shims_idx brew_idx

  for int_mode in interactive-login interactive-nonlogin; do
    rm -f "$mise_calls_file"
    run_fixture_mode "$mise_home" "$int_mode" '/usr/bin:/bin' "$mise_order_probe"
    assert_equals "$probe_status" '0' "$label_prefix $int_mode: exits zero"
    assert_equals "$probe_err" '' "$label_prefix $int_mode: stderr is empty"
    assert_equals "$(grep '^mise_active=' <<<"$probe_out")" 'mise_active=1' \
      "$label_prefix $int_mode: bootstrap is active"
    assert_equals "$(grep '^mise_shell=' <<<"$probe_out")" 'mise_shell=zsh' \
      "$label_prefix $int_mode: activates mise"
    assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$mise_node_bin_canonical/node" \
      "$label_prefix $int_mode: node resolves to Mise install ahead of Homebrew"
    assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$mise_bun_bin_canonical/bun" \
      "$label_prefix $int_mode: bun resolves to Mise install ahead of Homebrew"
    assert_equals "$(grep '^python3=' <<<"$probe_out")" "python3=$mise_python_bin_canonical/python3" \
      "$label_prefix $int_mode: python3 resolves to Mise install ahead of Homebrew"

    node_idx="$(path_index_of "$mise_node_bin_canonical" "$probe_out")"
    shims_idx="$(path_index_of "$mise_shims_canonical" "$probe_out")"
    brew_idx="$(path_index_of "$fake_brew_bin_canonical" "$probe_out")"
    [[ "$brew_idx" -ge 0 ]] || fail "$label_prefix $int_mode: Homebrew was removed from PATH"
    pass "$label_prefix $int_mode: Homebrew remains on PATH"
    [[ "$node_idx" -ge 0 && "$node_idx" -lt "$brew_idx" ]] ||
      fail "$label_prefix $int_mode: Mise install dir ($node_idx) must precede Homebrew ($brew_idx)"
    pass "$label_prefix $int_mode: Mise install dir precedes Homebrew"
    [[ "$shims_idx" -ge 0 && "$shims_idx" -lt "$brew_idx" ]] ||
      fail "$label_prefix $int_mode: Mise shims ($shims_idx) must precede Homebrew ($brew_idx)"
    pass "$label_prefix $int_mode: Mise shims precede Homebrew"
  done

  for nonint_mode in noninteractive-login noninteractive-nonlogin; do
    rm -f "$mise_calls_file"
    run_fixture_mode "$mise_home" "$nonint_mode" '/usr/bin:/bin' "$mise_order_probe"
    assert_equals "$probe_status" '0' "$label_prefix $nonint_mode: exits zero"
    assert_equals "$probe_err" '' "$label_prefix $nonint_mode: stderr is empty"
    assert_equals "$(grep '^mise_active=' <<<"$probe_out")" 'mise_active=1' \
      "$label_prefix $nonint_mode: bootstrap is active"
    assert_equals "$(grep '^mise_shell=' <<<"$probe_out")" 'mise_shell=unset' \
      "$label_prefix $nonint_mode: does not run interactive mise activate"
    assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$mise_shims_canonical/node" \
      "$label_prefix $nonint_mode: node resolves to Mise shim ahead of Homebrew"
    assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$mise_shims_canonical/bun" \
      "$label_prefix $nonint_mode: bun resolves to Mise shim ahead of Homebrew"
    assert_equals "$(grep '^python3=' <<<"$probe_out")" "python3=$mise_shims_canonical/python3" \
      "$label_prefix $nonint_mode: python3 resolves to Mise shim ahead of Homebrew"
    shims_idx="$(path_index_of "$mise_shims_canonical" "$probe_out")"
    brew_idx="$(path_index_of "$fake_brew_bin_canonical" "$probe_out")"
    [[ "$shims_idx" -ge 0 && "$brew_idx" -ge 0 && "$shims_idx" -lt "$brew_idx" ]] ||
      fail "$label_prefix $nonint_mode: Mise shims ($shims_idx) must precede Homebrew ($brew_idx)"
    pass "$label_prefix $nonint_mode: Mise shims precede Homebrew on PATH"
  done
}

other_mise_home="$test_root_canonical/other-mise-home"
other_mise_data_dir="$other_mise_home/.local/share/mise"
other_mise_data_node_bin="$other_mise_data_dir/installs/node/20.0.0/bin"
other_mise_installs_dir="$other_mise_home/custom-installs"
other_mise_installs_bun_bin="$other_mise_installs_dir/bun/1.0.0/bin"
other_mise_shims="$other_mise_data_dir/shims"
mkdir -p "$other_mise_data_node_bin" "$other_mise_installs_bun_bin" "$other_mise_shims"
for tool_path in \
  "$other_mise_data_node_bin/node" "$other_mise_installs_bun_bin/bun" \
  "$other_mise_shims/node" "$other_mise_shims/bun" "$other_mise_shims/python3"; do
  printf '#!/bin/sh\nexit 0\n' >"$tool_path"
  chmod 755 "$tool_path"
done

assert_foreign_mise_dirs_scrubbed() {
  local label_prefix="$1" expect_active="$2"
  local mode foreign_path data_node_idx installs_bun_idx other_shims_idx
  foreign_path="$other_mise_data_node_bin:$other_mise_installs_bun_bin:$other_mise_shims:$fake_brew_bin_canonical:/usr/bin:/bin"

  for mode in noninteractive-nonlogin noninteractive-login interactive-nonlogin interactive-login; do
    run_fixture_mode "$mise_home" "$mode" "$foreign_path" "$mise_order_probe" \
      "MISE_DATA_DIR=$other_mise_data_dir" \
      "MISE_INSTALLS_DIR=$other_mise_installs_dir"
    assert_equals "$probe_status" '0' "$label_prefix $mode: exits zero"
    assert_equals "$probe_err" '' "$label_prefix $mode: stderr is empty"
    data_node_idx="$(path_index_of "$other_mise_data_node_bin" "$probe_out")"
    installs_bun_idx="$(path_index_of "$other_mise_installs_bun_bin" "$probe_out")"
    other_shims_idx="$(path_index_of "$other_mise_shims" "$probe_out")"
    assert_equals "$data_node_idx" '-1' \
      "$label_prefix $mode: foreign MISE_DATA_DIR/installs entry is dropped"
    assert_equals "$installs_bun_idx" '-1' \
      "$label_prefix $mode: foreign MISE_INSTALLS_DIR entry is dropped"
    assert_equals "$other_shims_idx" '-1' \
      "$label_prefix $mode: foreign MISE_DATA_DIR/shims entry is dropped"
    if [[ "$expect_active" == '1' ]]; then
      assert_equals "$(grep '^mise_active=' <<<"$probe_out")" 'mise_active=1' \
        "$label_prefix $mode: bootstrap is active"
      if [[ "$mode" == interactive-* ]]; then
        assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$mise_node_bin_canonical/node" \
          "$label_prefix $mode: verified Mise node wins"
        assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$mise_bun_bin_canonical/bun" \
          "$label_prefix $mode: verified Mise bun wins"
      else
        assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$mise_shims_canonical/node" \
          "$label_prefix $mode: verified Mise node shim wins"
        assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$mise_shims_canonical/bun" \
          "$label_prefix $mode: verified Mise bun shim wins"
      fi
    else
      assert_equals "$(grep '^mise_active=' <<<"$probe_out")" 'mise_active=unset' \
        "$label_prefix $mode: bootstrap stays inactive"
      if [[ -x /usr/libexec/path_helper && ( "$mode" == 'noninteractive-login' || "$mode" == 'interactive-login' ) ]]; then
        local resolved_node resolved_bun
        resolved_node="$(grep '^node=' <<<"$probe_out" | sed 's/^node=//')"
        resolved_bun="$(grep '^bun=' <<<"$probe_out" | sed 's/^bun=//')"
        [[ -n "$resolved_node" && "$resolved_node" != 'missing' \
          && "$resolved_node" != "$mise_home/.local/share/mise"/* \
          && "$resolved_node" != "$other_mise_data_dir"/* \
          && "$resolved_node" != "$other_mise_installs_dir"/* ]] ||
          fail "$label_prefix $mode: node resolved to missing or Mise path [$resolved_node]"
        pass "$label_prefix $mode: node resolves outside Mise (path_helper login)"
        [[ -n "$resolved_bun" && "$resolved_bun" != 'missing' \
          && "$resolved_bun" != "$mise_home/.local/share/mise"/* \
          && "$resolved_bun" != "$other_mise_data_dir"/* \
          && "$resolved_bun" != "$other_mise_installs_dir"/* ]] ||
          fail "$label_prefix $mode: bun resolved to missing or Mise path [$resolved_bun]"
        pass "$label_prefix $mode: bun resolves outside Mise (path_helper login)"
      else
        assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$fake_brew_bin_canonical/node" \
          "$label_prefix $mode: Homebrew node wins"
        assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$fake_brew_bin_canonical/bun" \
          "$label_prefix $mode: Homebrew bun wins"
      fi
      if [[ "$mode" == 'noninteractive-login' && -x /usr/bin/python3 && -x /usr/libexec/path_helper ]]; then
        local resolved_python3
        resolved_python3="$(grep '^python3=' <<<"$probe_out" | sed 's/^python3=//')"
        [[ -n "$resolved_python3" && "$resolved_python3" != 'missing' \
          && "$resolved_python3" != "$mise_home/.local/share/mise"/* \
          && "$resolved_python3" != "$other_mise_data_dir"/* \
          && "$resolved_python3" != "$other_mise_installs_dir"/* \
          && "$resolved_python3" != "$fake_brew"/* ]] ||
          fail "$label_prefix $mode: python3 resolved to missing, Mise, or fake Homebrew path [$resolved_python3]"
        pass "$label_prefix $mode: system python3 wins outside Mise and fake Homebrew (path_helper precedes fake Homebrew)"
      else
        assert_equals "$(grep '^python3=' <<<"$probe_out")" "python3=$fake_brew_bin_canonical/python3" \
          "$label_prefix $mode: Homebrew python3 wins"
      fi
    fi
  done
}

# Bootstrap inactive: missing .dotfiles_state/toolchain/current.
assert_bootstrap_inactive_fails_closed 'mise-missing-current'
assert_foreign_mise_dirs_scrubbed 'mise-foreign-inactive' '0'

# Bootstrap inactive: invalid current symlink target.
mkdir -p "$mise_home/.dotfiles_state/toolchain/revisions"
ln -s 'revisions/invalid' "$mise_home/.dotfiles_state/toolchain/current"
assert_bootstrap_inactive_fails_closed 'mise-invalid-current'
rm -rf "$mise_home/.dotfiles_state"

# With valid applied toolchain state (DOTFILES_MISE_ACTIVE=1).
mise_rev='bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
mkdir -p "$mise_home/.dotfiles_state/toolchain/revisions/$mise_rev"
printf '[tools]\nnode = "26.9.0"\nbun = "1.4.4"\npython = "3.11.9"\n' \
  >"$mise_home/.dotfiles_state/toolchain/revisions/$mise_rev/config.toml"
ln -s "revisions/$mise_rev" "$mise_home/.dotfiles_state/toolchain/current"
assert_mise_before_brew 'mise-applied'
assert_foreign_mise_dirs_scrubbed 'mise-foreign-active' '1'

# Hostile PATH with Mise + Homebrew: sanitize-path still drops unsafe entries
# while keeping Mise ahead of Homebrew.
run_fixture_mode "$mise_home" interactive-login "$hazard_path" "$mise_order_probe"
assert_equals "$probe_status" '0' 'mise+hazard interactive-login: exits zero'
mise_hazard_unsafe=0
while IFS= read -r entry; do
  [[ -z "$entry" || "$entry" == '.' || "$entry" == './'* || "$entry" != /* ]] && mise_hazard_unsafe=1
  case "$entry" in
    "$tmp_root"|"$tmp_root"/*|/tmp|/tmp/*|/private/tmp|/private/tmp/*|/var/tmp|/var/tmp/*)
      mise_hazard_unsafe=1 ;;
  esac
done < <(grep '^pathentry=' <<<"$probe_out" | sed 's/^pathentry=//')
assert_equals "$mise_hazard_unsafe" '0' 'mise+hazard interactive-login: unsafe PATH entries are still removed'
assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$mise_node_bin_canonical/node" \
  'mise+hazard interactive-login: Mise node still wins after sanitize-path'

# Inherited activated parent environment: parent PATH already carries Mise
# install folders and exports the five bootstrap variables, while a decoy
# Homebrew node/bun/python3 exists. Models real `mise activate zsh` (hook-env
# removes shims and only prepends install folders not already on PATH, so
# inherited install folders behind Homebrew stay behind Homebrew unless .zshrc
# removes them before activation).
inherited_home="$test_root_canonical/mise-inherited-home"
inherited_brew="$test_root_canonical/fake-homebrew-inherited"
inherited_data_dir="$inherited_home/.local/share/mise"
inherited_shims="$inherited_data_dir/shims"
inherited_installs_dir="$inherited_data_dir/installs"
inherited_node_bin="$inherited_installs_dir/node/26.9.0/bin"
inherited_bun_bin="$inherited_installs_dir/bun/1.4.4/bin"
inherited_python_bin="$inherited_installs_dir/python/3.11.9/bin"
inherited_config="$inherited_home/.dotfiles_state/toolchain/revisions/$mise_rev/config.toml"
mkdir -p "$inherited_home/.config/mise" "$inherited_brew/bin" \
  "$inherited_shims" "$inherited_node_bin" "$inherited_bun_bin" "$inherited_python_bin" \
  "$inherited_home/.dotfiles_state/toolchain/revisions/$mise_rev"
cp "$REPO_ROOT/config/mise/bootstrap.sh" "$inherited_home/.config/mise/bootstrap.sh"
printf '[tools]\nnode = "26.9.0"\nbun = "1.4.4"\npython = "3.11.9"\n' >"$inherited_config"
ln -s "revisions/$mise_rev" "$inherited_home/.dotfiles_state/toolchain/current"
for owner in .zshenv .zprofile .zshrc; do
  sed "s#/opt/homebrew#${inherited_brew}#g" "$REPO_ROOT/$owner" >"$inherited_home/$owner"
done
cat >"$inherited_brew/bin/mise" <<STUB
#!/bin/sh
if [ "\${1:-}" = activate ] && [ "\${2:-}" = zsh ]; then
  printf 'export MISE_SHELL=zsh\n'
  printf 'path=(\${path:#%s})\n' "$inherited_shims"
  printf 'for _mise_dir in %s %s %s; do\n' "$inherited_python_bin" "$inherited_bun_bin" "$inherited_node_bin"
  printf '  case ":\$PATH:" in\n'
  printf '    *":\$_mise_dir:"*) ;;\n'
  printf '    *) path=("\$_mise_dir" "\${path[@]}") ;;\n'
  printf '  esac\n'
  printf 'done\n'
  printf 'export PATH\n'
  printf 'unset _mise_dir\n'
fi
STUB
chmod 755 "$inherited_brew/bin/mise"
for tool_path in \
  "$inherited_brew/bin/node" "$inherited_brew/bin/bun" "$inherited_brew/bin/python3" \
  "$inherited_shims/node" "$inherited_shims/bun" "$inherited_shims/python3" \
  "$inherited_node_bin/node" "$inherited_bun_bin/bun" "$inherited_python_bin/python3"; do
  printf '#!/bin/sh\nexit 0\n' >"$tool_path"
  chmod 755 "$tool_path"
done

run_inherited_fixture_mode() {
  local mode="$1" probe="$2"
  local -a flags
  case "$mode" in
    noninteractive-nonlogin) flags=(-c) ;;
    noninteractive-login)    flags=(-l -c) ;;
    interactive-nonlogin)    flags=(-i -c) ;;
    interactive-login)       flags=(-i -l -c) ;;
    *) fail "unknown startup mode: $mode" ;;
  esac

  local err_file="$TEST_ROOT/stderr.inherited.$mode"
  : >"$err_file" || fail "inherited $mode: could not create stderr receipt"

  set +e
  probe_out="$(
    env -i \
      HOME="$inherited_home" \
      ZDOTDIR="$inherited_home" \
      PATH="$inherited_node_bin:$inherited_bun_bin:$inherited_python_bin:/usr/bin:/bin" \
      DOTFILES_MISE_ACTIVE=1 \
      MISE_SHIMS_DIR="$inherited_shims" \
      MISE_DATA_DIR="$inherited_data_dir" \
      MISE_INSTALLS_DIR="$inherited_installs_dir" \
      MISE_GLOBAL_CONFIG_FILE="$inherited_config" \
      TMPDIR="$tmp_root" \
      TERM=dumb \
      /bin/zsh "${flags[@]}" "$probe" 2>"$err_file"
  )"
  probe_status=$?
  set -e
  probe_err="$(<"$err_file")"
}

for int_mode in interactive-login interactive-nonlogin; do
  run_inherited_fixture_mode "$int_mode" "$mise_order_probe"
  assert_equals "$probe_status" '0' "mise-inherited $int_mode: exits zero"
  assert_equals "$probe_err" '' "mise-inherited $int_mode: stderr is empty"
  assert_equals "$(grep '^mise_active=' <<<"$probe_out")" 'mise_active=1' \
    "mise-inherited $int_mode: bootstrap is active"
  assert_equals "$(grep '^mise_shell=' <<<"$probe_out")" 'mise_shell=zsh' \
    "mise-inherited $int_mode: activates mise"
  assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$inherited_node_bin/node" \
    "mise-inherited $int_mode: node resolves to Mise install ahead of decoy Homebrew"
  assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$inherited_bun_bin/bun" \
    "mise-inherited $int_mode: bun resolves to Mise install ahead of decoy Homebrew"
  assert_equals "$(grep '^python3=' <<<"$probe_out")" "python3=$inherited_python_bin/python3" \
    "mise-inherited $int_mode: python3 resolves to Mise install ahead of decoy Homebrew"
  node_idx="$(path_index_of "$inherited_node_bin" "$probe_out")"
  brew_idx="$(path_index_of "$inherited_brew/bin" "$probe_out")"
  [[ "$node_idx" -ge 0 && "$brew_idx" -ge 0 && "$node_idx" -lt "$brew_idx" ]] ||
    fail "mise-inherited $int_mode: Mise install dir ($node_idx) must precede Homebrew ($brew_idx)"
  pass "mise-inherited $int_mode: Mise install dir precedes Homebrew"
done

for nonint_mode in noninteractive-login noninteractive-nonlogin; do
  run_inherited_fixture_mode "$nonint_mode" "$mise_order_probe"
  assert_equals "$probe_status" '0' "mise-inherited $nonint_mode: exits zero"
  assert_equals "$probe_err" '' "mise-inherited $nonint_mode: stderr is empty"
  assert_equals "$(grep '^mise_active=' <<<"$probe_out")" 'mise_active=1' \
    "mise-inherited $nonint_mode: bootstrap is active"
  assert_equals "$(grep '^mise_shell=' <<<"$probe_out")" 'mise_shell=unset' \
    "mise-inherited $nonint_mode: does not run interactive mise activate"
  assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$inherited_shims/node" \
    "mise-inherited $nonint_mode: node resolves to Mise shim ahead of decoy Homebrew"
  assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$inherited_shims/bun" \
    "mise-inherited $nonint_mode: bun resolves to Mise shim ahead of decoy Homebrew"
  assert_equals "$(grep '^python3=' <<<"$probe_out")" "python3=$inherited_shims/python3" \
    "mise-inherited $nonint_mode: python3 resolves to Mise shim ahead of decoy Homebrew"
  shims_idx="$(path_index_of "$inherited_shims" "$probe_out")"
  brew_idx="$(path_index_of "$inherited_brew/bin" "$probe_out")"
  [[ "$shims_idx" -ge 0 && "$brew_idx" -ge 0 && "$shims_idx" -lt "$brew_idx" ]] ||
    fail "mise-inherited $nonint_mode: Mise shims ($shims_idx) must precede Homebrew ($brew_idx)"
  pass "mise-inherited $nonint_mode: Mise shims precede Homebrew"
done

# Linux shape: verified toolchain, no /opt/homebrew folder exists.
linux_home="$test_root_canonical/linux-home"
absent_brew="$test_root_canonical/absent-homebrew"
linux_shims="$linux_home/.local/share/mise/shims"
linux_node_bin="$linux_home/.local/share/mise/installs/node/26.9.0/bin"
linux_bun_bin="$linux_home/.local/share/mise/installs/bun/1.4.4/bin"
linux_python_bin="$linux_home/.local/share/mise/installs/python/3.11.9/bin"
mkdir -p "$linux_home/.config/mise" "$linux_home/.local/bin" \
  "$linux_shims" "$linux_node_bin" "$linux_bun_bin" "$linux_python_bin" \
  "$linux_home/.dotfiles_state/toolchain/revisions/$mise_rev"
cp "$REPO_ROOT/config/mise/bootstrap.sh" "$linux_home/.config/mise/bootstrap.sh"
printf '[tools]\nnode = "26.9.0"\nbun = "1.4.4"\npython = "3.11.9"\n' \
  >"$linux_home/.dotfiles_state/toolchain/revisions/$mise_rev/config.toml"
ln -s "revisions/$mise_rev" "$linux_home/.dotfiles_state/toolchain/current"
for owner in .zshenv .zprofile .zshrc; do
  sed "s#/opt/homebrew#${absent_brew}#g" "$REPO_ROOT/$owner" >"$linux_home/$owner"
done
cat >"$linux_home/.local/bin/mise" <<STUB
#!/bin/sh
if [ "\${1:-}" = activate ] && [ "\${2:-}" = zsh ]; then
  printf 'export MISE_SHELL=zsh\n'
  printf 'export PATH="%s:%s:%s:\$PATH"\n' "$linux_node_bin" "$linux_bun_bin" "$linux_python_bin"
fi
STUB
chmod 755 "$linux_home/.local/bin/mise"
for tool_path in \
  "$linux_shims/node" "$linux_shims/bun" "$linux_shims/python3" \
  "$linux_node_bin/node" "$linux_bun_bin/bun" "$linux_python_bin/python3"; do
  printf '#!/bin/sh\nexit 0\n' >"$tool_path"
  chmod 755 "$tool_path"
done

linux_shims_canonical="$linux_shims"
linux_node_bin_canonical="$linux_node_bin"
linux_bun_bin_canonical="$linux_bun_bin"
linux_python_bin_canonical="$linux_python_bin"

for linux_mode in noninteractive-nonlogin noninteractive-login interactive-nonlogin interactive-login; do
  run_fixture_mode "$linux_home" "$linux_mode" '/usr/bin:/bin' 'print -r -- silent_ok'
  assert_equals "$probe_status" '0' "linux $linux_mode: startup exits zero without Homebrew"
  assert_equals "$probe_out" 'silent_ok' "linux $linux_mode: startup prints nothing to stdout"
  assert_equals "$probe_err" '' "linux $linux_mode: startup prints nothing to stderr"

  run_fixture_mode "$linux_home" "$linux_mode" '/usr/bin:/bin' "$mise_order_probe"
  assert_equals "$probe_status" '0' "linux $linux_mode: probe exits zero"
  assert_equals "$(grep '^mise_active=' <<<"$probe_out")" 'mise_active=1' \
    "linux $linux_mode: bootstrap is active"
  linux_brew_idx="$(path_index_of "$absent_brew/bin" "$probe_out")"
  assert_equals "$linux_brew_idx" '-1' "linux $linux_mode: missing Homebrew prefix is not added to PATH"
  if [[ "$linux_mode" == interactive-* ]]; then
    assert_equals "$(grep '^mise_shell=' <<<"$probe_out")" 'mise_shell=zsh' \
      "linux $linux_mode: activates mise"
    assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$linux_node_bin_canonical/node" \
      "linux $linux_mode: node resolves to Mise install"
    assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$linux_bun_bin_canonical/bun" \
      "linux $linux_mode: bun resolves to Mise install"
    assert_equals "$(grep '^python3=' <<<"$probe_out")" "python3=$linux_python_bin_canonical/python3" \
      "linux $linux_mode: python3 resolves to Mise install"
  else
    assert_equals "$(grep '^mise_shell=' <<<"$probe_out")" 'mise_shell=unset' \
      "linux $linux_mode: does not run interactive mise activate"
    assert_equals "$(grep '^node=' <<<"$probe_out")" "node=$linux_shims_canonical/node" \
      "linux $linux_mode: node resolves to Mise shim"
    assert_equals "$(grep '^bun=' <<<"$probe_out")" "bun=$linux_shims_canonical/bun" \
      "linux $linux_mode: bun resolves to Mise shim"
    assert_equals "$(grep '^python3=' <<<"$probe_out")" "python3=$linux_shims_canonical/python3" \
      "linux $linux_mode: python3 resolves to Mise shim"
  fi
done

# Empty PATH without Homebrew: .zshenv still initializes the system fallback so
# standard utilities resolve even when no /opt/homebrew directory exists.
empty_path_home="$test_root_canonical/empty-path-home"
mkdir -p "$empty_path_home"
sed "s#/opt/homebrew#${absent_brew}#g" "$REPO_ROOT/.zshenv" >"$empty_path_home/.zshenv"
run_fixture_mode "$empty_path_home" noninteractive-nonlogin '' 'command -v env'
assert_equals "$probe_status" '0' 'empty PATH without Homebrew: zsh -c command -v env exits zero'
assert_equals "$probe_err" '' 'empty PATH without Homebrew: stderr is empty'
[[ -n "$probe_out" && -x "$probe_out" ]] ||
  fail "empty PATH without Homebrew: command -v env did not resolve to an executable (got [$probe_out])"
pass 'empty PATH without Homebrew: command -v env resolves'

# pipx default Python from the applied toolchain revision (setup#51).
#
# With no PIPX_DEFAULT_PYTHON, pipx builds each venv on Homebrew's current
# versioned Python, and `brew autoremove` later deletes that Python once no
# formula declares it. When the applied revision is active, the bootstrap
# exports the absolute install path of the Python that revision pins, and only
# when that path is an executable regular file. Any inherited value is scrubbed
# first, so a parent shell can never hand pipx a stale interpreter.
#
# The fixture pins a version this repository never pins, so a value matching it
# can only have been read from the applied config. A second installed version,
# named by a .python-version folder, is what a shim-based value would follow.
pipx_home="$test_root_canonical/pipx-home"
pipx_current="$pipx_home/.dotfiles_state/toolchain/current"
pipx_revision_config="$pipx_home/.dotfiles_state/toolchain/revisions/$mise_rev/config.toml"
pipx_pinned_version='3.13.5'
pipx_folder_version='3.12.0'
pipx_pinned_python="$pipx_home/.local/share/mise/installs/python/$pipx_pinned_version/bin/python3"
pipx_folder_python="$pipx_home/.local/share/mise/installs/python/$pipx_folder_version/bin/python3"
pipx_inherited_python="$fake_brew_bin_canonical/python3"
pipx_plain_folder="$test_root_canonical/pipx-plain-folder"
pipx_python_version_folder="$test_root_canonical/pipx-python-version-folder"
harness_start_folder="$PWD"
mkdir -p "$pipx_home/.config/mise" "${pipx_revision_config%/*}" \
  "${pipx_pinned_python%/*}" "${pipx_folder_python%/*}" \
  "$pipx_plain_folder" "$pipx_python_version_folder"
cp "$REPO_ROOT/config/mise/bootstrap.sh" "$pipx_home/.config/mise/bootstrap.sh"
for owner in .zshenv .zprofile .zshrc; do
  sed "s#/opt/homebrew#${fake_brew}#g" "$REPO_ROOT/$owner" >"$pipx_home/$owner"
done
printf '%s\n' "$pipx_folder_version" >"$pipx_python_version_folder/.python-version"

write_stub_interpreter() {
  local interpreter_path="$1" file_mode="$2"
  printf '#!/bin/sh\nexit 0\n' >"$interpreter_path"
  chmod "$file_mode" "$interpreter_path"
}
write_stub_interpreter "$pipx_folder_python" 755

# pipx comes from the harness PATH, never the fixture's, so the pipx row reads
# the value through a real pipx when this host has one.
pipx_command="$(command -v pipx 2>/dev/null || true)"

# The [settings] table names python too, so a reader that ignored tables would
# count a second pin and fail closed where it should succeed.
write_pipx_revision_config() {
  local python_lines="$1"
  printf '[tools]\nnode = "26.9.0"\n%s\n[settings]\nidiomatic_version_file_enable_tools = ["node", "python"]\n' \
    "$python_lines" >"$pipx_revision_config"
}

set_pipx_toolchain_state() {
  local activity="$1" interpreter="$2"
  rm -f "$pipx_current" "$pipx_pinned_python" "${pipx_pinned_python%/*}/python3.real"
  if [[ "$activity" == 'active' ]]; then
    ln -s "revisions/$mise_rev" "$pipx_current"
  fi
  case "$interpreter" in
    present) write_stub_interpreter "$pipx_pinned_python" 755 ;;
    not-executable) write_stub_interpreter "$pipx_pinned_python" 644 ;;
    symlink)
      # A real Mise Python ships bin/python3 as a link to the versioned binary.
      write_stub_interpreter "${pipx_pinned_python%/*}/python3.real" 755
      ln -s python3.real "$pipx_pinned_python"
      ;;
    absent) ;;
    *) fail "unknown pipx interpreter state: $interpreter" ;;
  esac
}

# `printenv` reads the exported environment, which is what pipx itself reads,
# so a value set but never exported reads as unset here.
# shellcheck disable=SC2016
pipx_probe='
  print -r -- "start_folder=$PWD"
  print -r -- "pipx_default_python=$(printenv PIPX_DEFAULT_PYTHON || print unset)"
'

# Usage: run_pipx_mode <mode> <start folder> <inherited|none> <probe>
run_pipx_mode() {
  local mode="$1" start_folder="$2" inherited="$3" probe="$4"
  cd -- "$start_folder" || fail "pipx $mode: could not enter start folder"
  if [[ "$inherited" == 'inherited' ]]; then
    run_fixture_mode "$pipx_home" "$mode" '/usr/bin:/bin' "$probe" \
      "PIPX_DEFAULT_PYTHON=$pipx_inherited_python" "CONTRACT_PIPX=$pipx_command"
  else
    run_fixture_mode "$pipx_home" "$mode" '/usr/bin:/bin' "$probe" \
      "CONTRACT_PIPX=$pipx_command"
  fi
  cd -- "$harness_start_folder" || fail "pipx $mode: could not return to the harness folder"
}

pipx_value_of() {
  grep '^pipx_default_python=' <<<"$1" | sed 's/^pipx_default_python=//'
}

write_pipx_revision_config "python = \"$pipx_pinned_version\""

# setup#51 acceptance, active revision, pinned interpreter present.
set_pipx_toolchain_state active present
for mode in noninteractive-nonlogin noninteractive-login interactive-nonlogin interactive-login; do
  run_pipx_mode "$mode" "$pipx_plain_folder" none "$pipx_probe"
  assert_equals "$probe_status" '0' "pipx-default-python $mode: exits zero"
  assert_equals "$(pipx_value_of "$probe_out")" "$pipx_pinned_python" \
    "pipx-default-python $mode: PIPX_DEFAULT_PYTHON is the pinned Mise install path"
done

# setup#51 acceptance, started in a folder whose .python-version names another installed
# version. The start folder is asserted too, so the row cannot pass by running
# somewhere the folder version is invisible.
for mode in noninteractive-nonlogin interactive-login; do
  run_pipx_mode "$mode" "$pipx_python_version_folder" none "$pipx_probe"
  assert_equals "$probe_status" '0' "pipx-python-version-folder $mode: exits zero"
  assert_equals "$(grep '^start_folder=' <<<"$probe_out")" "start_folder=$pipx_python_version_folder" \
    "pipx-python-version-folder $mode: shell starts in the .python-version folder"
  assert_equals "$(pipx_value_of "$probe_out")" "$pipx_pinned_python" \
    "pipx-python-version-folder $mode: PIPX_DEFAULT_PYTHON ignores the folder version"
done

# setup#51 acceptance, pipx itself reads the value. The stub HOME keeps pipx's
# own state out of the real home.
if [[ -n "$pipx_command" ]]; then
  # shellcheck disable=SC2016
  pipx_environment_probe='print -r -- "pipx_default_python=$("$CONTRACT_PIPX" environment --value PIPX_DEFAULT_PYTHON)"'
  run_pipx_mode noninteractive-nonlogin "$pipx_plain_folder" none "$pipx_environment_probe"
  assert_equals "$probe_status" '0' 'pipx-environment: exits zero'
  assert_equals "$(pipx_value_of "$probe_out")" "$pipx_pinned_python" \
    'pipx-environment: pipx environment reports the pinned Mise install path'
else
  skip 'pipx-environment: pipx environment reports the pinned path (pipx is not on the test PATH)'
fi

# setup#51 acceptance, interpreter missing, or bootstrap inactive, leaves the variable unset
# even when a parent shell exported one.
for state in 'active absent' 'inactive present'; do
  read -r activity interpreter <<<"$state"
  set_pipx_toolchain_state "$activity" "$interpreter"
  for mode in noninteractive-nonlogin interactive-login; do
    for inherited in none inherited; do
      run_pipx_mode "$mode" "$pipx_plain_folder" "$inherited" "$pipx_probe"
      assert_equals "$probe_status" '0' "pipx-unset $activity/$interpreter/$inherited $mode: exits zero"
      assert_equals "$(pipx_value_of "$probe_out")" 'unset' \
        "pipx-unset $activity/$interpreter/$inherited $mode: PIPX_DEFAULT_PYTHON is unset"
    done
  done
done

# The applied config must pin exactly one python version; anything else leaves
# pipx on its own default rather than guessing.
set_pipx_toolchain_state active present
for config_case in 'no-pin' 'two-pins'; do
  case "$config_case" in
    no-pin) write_pipx_revision_config '' ;;
    two-pins) write_pipx_revision_config "python = \"$pipx_pinned_version\"
python = \"$pipx_folder_version\"" ;;
  esac
  run_pipx_mode noninteractive-nonlogin "$pipx_plain_folder" inherited "$pipx_probe"
  assert_equals "$probe_status" '0' "pipx-config $config_case: exits zero"
  assert_equals "$(pipx_value_of "$probe_out")" 'unset' \
    "pipx-config $config_case: PIPX_DEFAULT_PYTHON is unset"
done
write_pipx_revision_config "python = \"$pipx_pinned_version\""

# setup#51 generated test over every guard state: activity, interpreter, inherited value and
# start folder. The oracle is the contract itself: the pinned path exactly when
# the revision is active and the interpreter resolves to an executable file,
# otherwise unset.
for activity in active inactive; do
  for interpreter in present symlink absent not-executable; do
    set_pipx_toolchain_state "$activity" "$interpreter"
    for inherited in none inherited; do
      for start_folder in "$pipx_plain_folder" "$pipx_python_version_folder"; do
        for mode in noninteractive-nonlogin interactive-login; do
          if [[ "$activity" == 'active' && ( "$interpreter" == 'present' || "$interpreter" == 'symlink' ) ]]; then
            expected_pipx_python="$pipx_pinned_python"
          else
            expected_pipx_python='unset'
          fi
          state_label="pipx-states $activity/$interpreter/$inherited/${start_folder##*/} $mode"
          run_pipx_mode "$mode" "$start_folder" "$inherited" "$pipx_probe"
          assert_equals "$probe_status" '0' "$state_label: exits zero"
          assert_equals "$(pipx_value_of "$probe_out")" "$expected_pipx_python" \
            "$state_label: PIPX_DEFAULT_PYTHON follows the guard"
        done
      done
    done
  done
done

# setup#51 acceptance, the pinned version lives only in the toolchain config.
# The version is read from that config, so the check follows a future pin move.
# Returns 0 when no startup owner under the root names the version. A missing
# owner or unreadable file fails the run, so a renamed path cannot pass as clean.
startup_owners_omit_version() {
  local root="$1" version="$2" grep_status=0
  grep -rqF -- "$version" "$root/.zshenv" "$root/.zshrc" "$root/.zprofile" \
    "$root/config/zsh" "$root/config/mise/bootstrap.sh" || grep_status=$?
  case "$grep_status" in
    0) return 1 ;;
    1) return 0 ;;
    *) fail "pinned-version-owner: could not read the startup owners under $root" ;;
  esac
}
source_python_version="$(sed -n 's/^python = "\([^"]*\)"$/\1/p' "$REPO_ROOT/config/mise/source.toml")"
[[ -n "$source_python_version" ]] || fail 'pinned-version-owner: config/mise/source.toml pins no python version'
hardcoded_root="$TEST_ROOT/hardcoded-version-owners"
mkdir -p "$hardcoded_root/config/mise"
cp "$REPO_ROOT/.zshenv" "$REPO_ROOT/.zshrc" "$REPO_ROOT/.zprofile" "$hardcoded_root/"
cp -R "$REPO_ROOT/config/zsh" "$hardcoded_root/config/zsh"
{
  cat "$REPO_ROOT/config/mise/bootstrap.sh"
  printf 'dotfiles_mise_python_version=%s\n' "$source_python_version"
} >"$hardcoded_root/config/mise/bootstrap.sh"
if startup_owners_omit_version "$hardcoded_root" "$source_python_version"; then
  fail 'pinned-version-owner: detector accepted a hard-coded version'
fi
pass 'pinned-version-owner: detector rejects a hard-coded version'
startup_owners_omit_version "$REPO_ROOT" "$source_python_version" ||
  fail 'pinned-version-owner: a startup owner hard-codes the pinned python version'
pass 'pinned-version-owner: the pinned python version appears only in the toolchain config'

# Snapshot replay lane. The path is supplied at run time; absence is reported as
# a skip so a missing input can never be mistaken for proof.
if [[ -n "${ZSH_CONTRACT_SNAPSHOT:-}" ]]; then
  [[ -r "$ZSH_CONTRACT_SNAPSHOT" ]] || fail "supplied snapshot is not readable"

  # Replay a private copy rather than the supplied file, so the marker below is
  # planted without ever writing to the user's snapshot.
  #
  # The disclosure claim needs a snapshot-content value that is certainly present
  # and certainly distinctive. Grepping the supplied snapshot for a naturally
  # occurring string would make the claim only as strong as that file's contents,
  # and a snapshot that happened to lack the chosen string would pass vacuously.
  # Planting a marker the copy is guaranteed to carry removes that dependency.
  #
  # The marker is planted as two `print` statements, one per stream, so it is not
  # inert text: replaying this copy actively pushes it at both stdout and stderr,
  # and only the redirection on the `source` line keeps it out of the receipts.
  # Remove either half of that redirection and the assertion below goes RED.
  SNAPSHOT_CONTENT_MARKER='zsh-contract-snapshot-content-marker-do-not-print'
  replay_snapshot="$TEST_ROOT/replay-snapshot.sh"
  {
    printf 'print -r -- %s\n' "$SNAPSHOT_CONTENT_MARKER"
    printf 'print -r -- %s >&2\n' "$SNAPSHOT_CONTENT_MARKER"
    cat -- "$ZSH_CONTRACT_SNAPSHOT"
  } >"$replay_snapshot" || fail 'could not stage the replay snapshot copy'

  # Negative control for the snapshot-content half of the detector.
  #
  # Proves the marker is one the oracle actually rejects, so the disclosure
  # assertion below cannot pass merely because nothing is being looked for.
  # Only the exit status is read, so the marker is never reprinted.
  assert_detector_rejects \
    "replayed startup noise ${SNAPSHOT_CONTENT_MARKER} more noise" \
    'disclosure detector rejects planted snapshot content'

  # The nested zsh evaluates these expressions.
  # shellcheck disable=SC2016
  replay_probe='
    source -- "$CONTRACT_REPLAY_SNAPSHOT" >/dev/null 2>&1
    print -r -- "extendedglob=$options[extendedglob]"
    print -r -- "nullglob=$options[nullglob]"
    print -r -- "globdots=$options[globdots]"
    print -r -- "nomatch=$options[nomatch]"
    args=(HEAD^)
    print -r -- "headcaret_argc=${#args[@]}"
    print -r -- "headcaret_first=${args[1]}"
    cd -- "$CONTRACT_WORK"
    matches=(*)
    print -r -- "wildcard=${matches[*]}"
  '

  run_mode noninteractive-nonlogin "$replay_probe"
  assert_equals "$probe_status" '0' 'snapshot replay: probe exits zero'
  # The replayed body is pushed at both streams; the receipts must still be clean.
  assert_no_disclosure "$probe_out" "$probe_err" 'snapshot replay: receipts disclose no snapshot content'
  assert_equals "$(grep '^extendedglob=' <<<"$probe_out")" 'extendedglob=off' 'snapshot replay: EXTENDED_GLOB is off'
  assert_equals "$(grep '^nullglob=' <<<"$probe_out")" 'nullglob=off' 'snapshot replay: NULL_GLOB is off'
  assert_equals "$(grep '^globdots=' <<<"$probe_out")" 'globdots=off' 'snapshot replay: GLOB_DOTS is off'
  assert_equals "$(grep '^nomatch=' <<<"$probe_out")" 'nomatch=on' 'snapshot replay: default NOMATCH stays on'
  assert_equals "$(grep '^headcaret_argc=' <<<"$probe_out")" 'headcaret_argc=1' 'snapshot replay: unquoted HEAD^ stays one argument'
  assert_equals "$(grep '^headcaret_first=' <<<"$probe_out")" 'headcaret_first=HEAD^' 'snapshot replay: unquoted HEAD^ keeps its literal value'
  assert_equals "$(grep '^wildcard=' <<<"$probe_out")" 'wildcard=visible.txt' 'snapshot replay: ordinary wildcard excludes hidden files'
else
  skip 'snapshot replay: set ZSH_CONTRACT_SNAPSHOT to a fresh harness snapshot'
fi

# Receipts name behavior only. No environment value or snapshot content is printed.
printf '1..%d\n' "$assertion_count"
if [[ "$skip_count" -gt 0 ]]; then
  printf '# skipped %d\n' "$skip_count"
fi
