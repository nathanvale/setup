#!/usr/bin/env bash

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
CLI="$REPO_ROOT/bin/dotfiles/toolchain"
LOCK_V4_MULTILINE_ARRAY_ORACLE="$REPO_ROOT/bin/test/fixtures/toolchain/mise-format-4-atuin.lock"
TEST_ROOT="$(mktemp -d)"
assertion_count=0

cleanup() { rm -rf "$TEST_ROOT"; }
trap cleanup EXIT
pass() { assertion_count=$((assertion_count + 1)); printf 'ok %d - %s\n' "$assertion_count" "$1"; }
fail() { printf 'not ok - %s\n' "$1" >&2; exit 1; }
assert_equals() { [[ "$1" == "$2" ]] || fail "$3 (expected [$1], got [$2])"; pass "$3"; }
toml_reader="$TEST_ROOT/toml-reader.bash"
sed -n '/^toml_records() {$/,/^}$/p' "$CLI" >"$toml_reader"
source "$toml_reader"
assert_equals 'toml_records' "$(declare -F toml_records)" 'the strict TOML reader is extracted from the CLI for layout checks'
multiline_array_fixture_records="$(toml_records "$LOCK_V4_MULTILINE_ARRAY_ORACLE")" || fail "the real Mise multi-line array lock is refused: $multiline_array_fixture_records (rerun: bash bin/test/toolchain-toml-test.sh)"
multiline_array_fixture_items="$(awk -F '\t' '$1 == "item" && $3 == "unsupported_platforms" { print $4 "|" $5 "|" $6 }' <<<"$multiline_array_fixture_records")"
assert_equals "$(printf '%s\n' '1|string|macos-x64' '2|string|macos-x64-baseline')" "$multiline_array_fixture_items" 'the real Mise atuin entry reads its multi-line unsupported platforms in order'
array_layout_elements=('"macos-x64"' "'macos-x64-baseline'" '"a, b]"' '"has # hash"' '42' 'true' '-1.5e3' '0x1F')
array_layout_gap() {
  local count=$((RANDOM % 4)) k
  ARRAY_LAYOUT_GAP=''
  for ((k = 0; k < count; k++)); do
    case $((RANDOM % 5)) in
      0) ARRAY_LAYOUT_GAP+=' ' ;;
      1) ARRAY_LAYOUT_GAP+=$'\t' ;;
      2) ARRAY_LAYOUT_GAP+=$'\n' ;;
      3) ARRAY_LAYOUT_GAP+=$'\n\n' ;;
      4) ARRAY_LAYOUT_GAP+=$'  # aside\n' ;;
    esac
  done
}
RANDOM=20261223
array_layout_cases=40
array_layout_matches=0
for ((layout = 1; layout <= array_layout_cases; layout++)); do
  element_count=$((RANDOM % ${#array_layout_elements[@]} + 1))
  one_line='' spread=$'[\n'
  for ((e = 0; e < element_count; e++)); do
    element="${array_layout_elements[RANDOM % ${#array_layout_elements[@]}]}"
    one_line+="${one_line:+, }$element"
    array_layout_gap; spread+="$ARRAY_LAYOUT_GAP    $element"
    if ((e + 1 < element_count)) || ((RANDOM % 2)); then
      array_layout_gap; spread+="$ARRAY_LAYOUT_GAP,"
    fi
    spread+=$'\n'
  done
  array_layout_gap; spread+="$ARRAY_LAYOUT_GAP]"
  printf '%s\n' '[[tools.atuin]]' "unsupported_platforms = [$one_line]" 'backend = "aqua:atuinsh/atuin"' >"$TEST_ROOT/layout-one-line.toml"
  printf '%s\n' '[[tools.atuin]]' "unsupported_platforms = $spread" 'backend = "aqua:atuinsh/atuin"' >"$TEST_ROOT/layout-spread.toml"
  one_line_records="$(toml_records "$TEST_ROOT/layout-one-line.toml")" || fail "layout $layout one-line form is refused: $one_line_records"
  spread_records="$(toml_records "$TEST_ROOT/layout-spread.toml")" || fail "layout $layout multi-line form is refused: $spread_records (rerun: bash bin/test/toolchain-toml-test.sh)"
  [[ "$(grep -c '^item' <<<"$one_line_records")" == "$element_count" ]] || fail "layout $layout one-line form reads $element_count items"
  [[ "$spread_records" == "$one_line_records" ]] || fail "layout $layout multi-line records differ from the one-line form (expected [$one_line_records], got [$spread_records])"
  array_layout_matches=$((array_layout_matches + 1))
done
assert_equals "$array_layout_cases" "$array_layout_matches" 'every generated multi-line array layout reads as the same records as its one-line form'
toml_reads() {
  printf '%b' "$2" >"$TEST_ROOT/$1.toml"
  toml_records "$TEST_ROOT/$1.toml" | tr '\t' '|'
}
assert_toml_refusal() {
  assert_equals "$3" "$(toml_reads "$1" "$2")" "$1 is refused as [$3] (rerun: bash bin/test/toolchain-toml-test.sh)"
}
assert_toml_refusal 'duplicate key after a multi-line array' '[[tools.a]]\nx = [\n"a",\n]\nx = "b"\n' 'error|5|duplicate key'
assert_toml_refusal 'duplicate multi-line array key' '[[tools.a]]\nx = [\n"a",\n]\nx = [\n"b",\n]\n' 'error|5|duplicate key'
assert_toml_refusal 'bare scalars on separate lines with no separator' 'x = [\n1\n2\n]\n' 'error|1|invalid array separator'
assert_toml_refusal 'table header inside an open array' 'x = [\n"a",\n[tools.b]\n]\n' 'error|1|nested array or inline table unsupported'
assert_toml_refusal 'array table header inside an open array' 'x = [\n"a",\n[[tools.b]]\n]\n' 'error|1|nested array or inline table unsupported'
assert_toml_refusal 'key line inside an open array' 'x = [\n"a",\nb = "c"\n]\n' 'error|1|invalid array element'
assert_toml_refusal 'multi-line basic string inside an array' 'x = [\n"""a\nb""",\n]\n' 'error|1|unterminated string'
assert_toml_refusal 'multi-line literal string inside an array' "x = [\n'''a\nb''',\n]\n" 'error|1|unterminated string'
crlf_records="$(toml_reads 'crlf-spread' 'x = [\r\n"a",\r\n  2,\r\n]\r\n')"
assert_equals 'key||x|array|2' "$(head -n 1 <<<"$crlf_records")" 'a CRLF multi-line array reads its two items'
assert_equals "$(toml_reads 'lf-one-line' 'x = ["a", 2]\n')" "$crlf_records" 'a CRLF multi-line array reads as the same records as its LF one-line form'
printf '1..%d\n' "$assertion_count"
