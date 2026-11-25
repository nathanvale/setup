#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "$0")" && pwd)"
MISE_VERSION="v2026.9.10"

install_pinned_mise() {
  local os arch platform archive base_url tmp_dir expected_line
  case "$(uname -s)" in
    Linux) os="linux" ;;
    Darwin) os="macos" ;;
    *)
      printf 'Unsupported operating system: %s\n' "$(uname -s)" >&2
      return 1
      ;;
  esac
  case "$(uname -m)" in
    x86_64 | amd64) arch="x64" ;;
    aarch64 | arm64) arch="arm64" ;;
    *)
      printf 'Unsupported architecture: %s\n' "$(uname -m)" >&2
      return 1
      ;;
  esac

  platform="${os}-${arch}"
  archive="mise-${MISE_VERSION}-${platform}.tar.gz"
  base_url="https://github.com/jdx/mise/releases/download/${MISE_VERSION}"
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' RETURN

  curl -fsSL "${base_url}/${archive}" -o "${tmp_dir}/${archive}"
  curl -fsSL "${base_url}/SHASUMS256.txt" -o "${tmp_dir}/SHASUMS256.txt"

  expected_line="$(grep -E "[[:space:]](\./)?${archive}$" "${tmp_dir}/SHASUMS256.txt" | head -n 1 || true)"
  if [ -z "$expected_line" ]; then
    printf 'Checksum entry for %s not found in SHASUMS256.txt\n' "$archive" >&2
    return 1
  fi
  printf '%s  %s\n' "${expected_line%% *}" "${tmp_dir}/${archive}" > "${tmp_dir}/check.sha256"

  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum -c --strict "${tmp_dir}/check.sha256" >/dev/null
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 -c "${tmp_dir}/check.sha256" >/dev/null
  else
    printf 'Neither sha256sum nor shasum is available to verify %s\n' "$archive" >&2
    return 1
  fi

  tar -xzf "${tmp_dir}/${archive}" -C "$tmp_dir"
  mkdir -p "${HOME}/.local/bin"
  install -m 0755 "${tmp_dir}/mise/bin/mise" "${HOME}/.local/bin/mise"
}

if command -v mise >/dev/null 2>&1; then
  MISE_BIN="$(command -v mise)"
elif [ -x "${HOME}/.local/bin/mise" ]; then
  MISE_BIN="${HOME}/.local/bin/mise"
else
  install_pinned_mise
  MISE_BIN="${HOME}/.local/bin/mise"
fi

export PATH="${HOME}/.local/bin:${PATH}"

cd "$REPO_ROOT"
"$MISE_BIN" trust "$REPO_ROOT/mise.toml" >/dev/null 2>&1 || true
"$MISE_BIN" install

if [ ! -d "${REPO_ROOT}/node_modules" ]; then
  "$MISE_BIN" exec -- bun install --frozen-lockfile
fi

exec "$MISE_BIN" exec -- bun run "${REPO_ROOT}/src/cli.ts" install --profile shell
