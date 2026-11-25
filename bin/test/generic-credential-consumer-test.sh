#!/usr/bin/env bash

set -euo pipefail

REPO_ROOT="$(CDPATH='' cd "$(dirname "$0")/../.." && pwd)"
TEST_ROOT="$(mktemp -d)"
trap 'rm -rf "$TEST_ROOT"' EXIT

pass_count=0

pass() {
  pass_count=$((pass_count + 1))
  printf 'ok %d - %s\n' "$pass_count" "$1"
}

fail() {
  printf 'not ok - %s\n' "$1" >&2
  exit 1
}

scan_unexpected_consumers() {
  local root="$1"
  local matched_path
  local search_paths=(
    "$root/.zshenv"
    "$root/.zprofile"
    "$root/.zshrc"
    "$root/.zlogin"
    "$root/bin"
    "$root/config"
  )
  # BSD grep is the scanner because the CI runner carries no ripgrep. It does
  # not honour .gitignore, so third-party node_modules trees are excluded
  # explicitly and the suite's own directory is filtered below.
  while IFS= read -r matched_path; do
    matched_path="${matched_path#"$root/"}"
    [[ "$matched_path" != bin/test/* ]] || continue
    printf '%s\n' "$matched_path"
  done < <(grep -rlIE 'with-env|\.env\.1password' "${search_paths[@]}" --exclude-dir=node_modules 2>/dev/null | LC_ALL=C sort)
}

# A wrapper that delegates to the launcher is the supported shape. The defect is
# a bin that reaches `op` on its own, so a match only counts when the file never
# routes through the launcher.
scan_provider_auth_bins() {
  local root="$1"
  local matched_path
  while IFS= read -r matched_path; do
    matched_path="${matched_path#"$root/"}"
    [[ "$matched_path" != 'bin/with-one-password-token' ]] || continue
    grep -Eq 'with-one-password-token|CREDENTIAL_WRAPPER' "$root/$matched_path" 2>/dev/null && continue
    printf '%s\n' "$matched_path"
  done < <(grep -rlIE '(^|[^-[:alnum:]])op (item get|read|run)' "$root/bin" --exclude-dir=test 2>/dev/null | LC_ALL=C sort)
}

unexpected_consumers="$(scan_unexpected_consumers "$REPO_ROOT")"
[[ -z "$unexpected_consumers" ]] || fail "unexpected generic credential consumers: $unexpected_consumers"
pass 'source contains no unowned generic credential consumer'

unexpected_auth_bins="$(scan_provider_auth_bins "$REPO_ROOT")"
[[ -z "$unexpected_auth_bins" ]] || fail "bins read a secret without the credential owner: $unexpected_auth_bins"
pass 'no bin reads a secret outside with-one-password-token'

fixture="$TEST_ROOT/fixture"
mkdir -p "$fixture/bin/env" "$fixture/config"
printf '# retired owner: with-env\n' >"$fixture/bin/with-env"
printf '# retired owner: .env.1password\n' >"$fixture/bin/env/add-api-key"
printf '{"command":"with-env"}\n' >"$fixture/config/unowned-client.json"
printf 'source .env.1password\n' >"$fixture/.zprofile"
printf 'exec with-one-password-token inject TOKEN op://vault/item/credential -- provider\n' >"$fixture/bin/provider-login"
printf 'TOKEN="$(op item get PROVIDER --reveal)"\n' >"$fixture/bin/provider-direct"
fixture_result="$(scan_unexpected_consumers "$fixture")"
[[ "$fixture_result" == $'.zprofile\nbin/env/add-api-key\nbin/with-env\nconfig/unowned-client.json' ]] ||
  fail "fixture detects unowned startup, client, and re-created retired consumers, got: $fixture_result"
pass 'fixture detects unowned startup, client, and re-created retired consumers'

fixture_auth_bins="$(scan_provider_auth_bins "$fixture")"
[[ "$fixture_auth_bins" == 'bin/provider-direct' ]] || fail "fixture detects a direct op reader, got: $fixture_auth_bins"
pass 'fixture flags a direct op reader and clears a delegating wrapper'

context7_command="$(jq -r '.servers.context7.command' "$REPO_ROOT/config/vscode/mcp.json")"
[[ "$context7_command" == "\${userHome}/code/setup/bin/with-one-password-token" ]] || fail 'VS Code Context7 uses the single credential owner'
pass 'VS Code Context7 uses the single credential owner'

context7_args="$(jq -c '.servers.context7.args' "$REPO_ROOT/config/vscode/mcp.json")"
expected_context7_args='["inject","CONTEXT7_API_KEY","op://API Credentials/CONTEXT7_API_KEY/credential","--","npx","-y","@upstash/context7-mcp"]'
[[ "$context7_args" == "$expected_context7_args" ]] || fail 'VS Code Context7 launches the real provider command through generic injection'
pass 'VS Code Context7 launches the real provider command through generic injection'

printf '1..%d\n' "$pass_count"
