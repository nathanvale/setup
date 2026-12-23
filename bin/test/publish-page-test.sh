#!/usr/bin/env bash
# Fixture proof for bin/publish-page.
#
# Fake ssh and scp on PATH run against a temporary "Mini home" directory, so no
# network, SSH key or real Mac Mini is involved.

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)"
COMMAND="$REPO_ROOT/bin/publish-page"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

MINI_HOME="$TEST_ROOT/mini-home"
FAKE_BIN="$TEST_ROOT/fake-bin"
mkdir -p "$MINI_HOME" "$FAKE_BIN"

cat >"$FAKE_BIN/ssh" <<EOF
#!/usr/bin/env bash
while [[ "\$1" == -o ]]; do shift 2; done
shift
[[ -n "\${FAKE_SSH_FAIL_EXISTS_CHECK:-}" && "\$1" == 'test -e '* ]] && exit 255
if [[ -n "\${FAKE_RACE_PAGE:-}" && "\$1" == *'ln '* ]]; then
  printf 'claimed first' >'$MINI_HOME'/"\$FAKE_RACE_PAGE"
fi
cd '$MINI_HOME' && /bin/bash -c "\$1"
EOF
cat >"$FAKE_BIN/scp" <<EOF
#!/usr/bin/env bash
while [[ "\$1" == -* ]]; do [[ "\$1" == -o ]] && shift; shift; done
/bin/cp "\$1" '$MINI_HOME'/"\${2#*:}"
EOF
chmod +x "$FAKE_BIN/ssh" "$FAKE_BIN/scp"

pass_count=0
pass() {
  pass_count=$((pass_count + 1))
  printf 'ok %d - %s\n' "$pass_count" "$1"
}
fail() {
  printf 'not ok - %s\n' "$1" >&2
  exit 1
}

PROGRAM_STDERR_LOG="$TEST_ROOT/all-stderr"
: >"$PROGRAM_STDERR_LOG"
run_command() {
  local status=0
  PATH="$FAKE_BIN:$PATH" "$COMMAND" "$@" 2>"$TEST_ROOT/stderr" || status=$?
  cat "$TEST_ROOT/stderr" >>"$PROGRAM_STDERR_LOG"
  return "$status"
}

printf '<html><body>first</body></html>' >"$TEST_ROOT/Cork Wall Manual.html"
printf '<html><body>second</body></html>' >"$TEST_ROOT/second.html"
printf 'plain text' >"$TEST_ROOT/notes.txt"

output="$(run_command "$TEST_ROOT/Cork Wall Manual.html")" || fail 'first publish exited non-zero'
[[ "$output" == 'https://pages.nathanvale.com/cork-wall-manual/' ]] || fail "unexpected URL: $output"
pass 'derives a lower-case hyphenated name from the file name and prints its URL'

cmp -s "$TEST_ROOT/Cork Wall Manual.html" "$MINI_HOME/Sites/pages/cork-wall-manual/index.html" \
  || fail 'published file does not match the source'
[[ -z "$(find "$MINI_HOME/Sites/pages/cork-wall-manual" -name '.index.html.publishing*')" ]] || fail 'staging file left behind'
pass 'copies the file to pages/NAME/index.html with no staging file left'

if run_command "$TEST_ROOT/second.html" cork-wall-manual >/dev/null; then
  fail 'overwrote an existing page without --replace'
fi
grep -q 'page-exists' "$TEST_ROOT/stderr" || fail 'missing page-exists error'
cmp -s "$TEST_ROOT/Cork Wall Manual.html" "$MINI_HOME/Sites/pages/cork-wall-manual/index.html" \
  || fail 'refused publish still changed the page'
pass 'refuses to overwrite an existing page without --replace'

output="$(run_command --replace "$TEST_ROOT/second.html" cork-wall-manual)" || fail '--replace exited non-zero'
cmp -s "$TEST_ROOT/second.html" "$MINI_HOME/Sites/pages/cork-wall-manual/index.html" \
  || fail '--replace did not overwrite the page'
pass 'overwrites with --replace'

if run_command "$TEST_ROOT/second.html" '../escape' >/dev/null; then
  fail 'accepted a name with a path separator'
fi
grep -q 'name-invalid' "$TEST_ROOT/stderr" || fail 'missing name-invalid error'
[[ ! -e "$MINI_HOME/Sites/escape" ]] || fail 'wrote outside the pages folder'
pass 'rejects a name that is not a-z, 0-9 and hyphens'

if run_command "$TEST_ROOT/notes.txt" >/dev/null; then
  fail 'accepted a non-HTML file'
fi
grep -q 'file-not-html' "$TEST_ROOT/stderr" || fail 'missing file-not-html error'
pass 'rejects a file that is not .html'

if FAKE_SSH_FAIL_EXISTS_CHECK=1 run_command "$TEST_ROOT/second.html" ssh-check-fails >/dev/null; then
  fail 'published after the existence check failed over SSH'
fi
grep -q 'mini-unreachable' "$TEST_ROOT/stderr" || fail 'missing mini-unreachable error'
[[ ! -e "$MINI_HOME/Sites/pages/ssh-check-fails" ]] || fail 'created the page folder after a failed check'
pass 'refuses when the existence check fails over SSH'

status=0
FAKE_RACE_PAGE='Sites/pages/raced/index.html' run_command "$TEST_ROOT/second.html" raced >/dev/null || status=$?
[[ "$status" -eq 3 ]] || fail "expected exit 3 when another publish claims the name first, got $status"
grep -q 'claimed' "$TEST_ROOT/stderr" || fail 'missing claimed-first message'
[[ "$(cat "$MINI_HOME/Sites/pages/raced/index.html")" == 'claimed first' ]] || fail 'overwrote the page another publish claimed'
[[ -z "$(find "$MINI_HOME/Sites/pages/raced" -name '.index.html.publishing*')" ]] || fail 'staging file left after a lost race'
pass 'does not overwrite a page another publish claimed first'

for code in page-exists name-invalid file-not-html mini-unreachable; do
  grep -q "$code" "$PROGRAM_STDERR_LOG" || fail "no $code refusal was logged"
done
grep -v 'Repair: ' "$PROGRAM_STDERR_LOG" | grep -q ':error:' && fail 'a refusal has no Repair'
pass 'every refusal names a Repair'

run_command --help | grep -q 'Usage: publish-page' || fail '--help did not print usage'
pass 'prints usage with --help'

printf '1..%d\n' "$pass_count"
