#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd -- "$(dirname -- "$0")" && pwd)"
MISE_VERSION="v2026.11.13"

install_pinned_mise() {
  local os arch platform archive base_url tmp_dir expected_sha256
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
  case "$platform" in
    linux-x64)
      expected_sha256="22a2c32160a152d170261586dc124644d2ac2ab36c0afb48ef2b5d275c485a60"
      ;;
    linux-arm64)
      expected_sha256="31361f75c9b4ad38bfd4f8ca1a9e1cd8e8f40c5cdba432cc552adb48ac21a683"
      ;;
    macos-arm64)
      expected_sha256="a0e14cc11a63fe2ace99eefdcab05cbe526b28d92a7c80fe66bbac2d52482cfd"
      ;;
    macos-x64)
      expected_sha256="73337cbd363a567036ed77374f83b506c1c31a7aca65b957353d29686656f30b"
      ;;
    *)
      printf 'Unsupported platform for pinned mise %s: %s\n' "$MISE_VERSION" "$platform" >&2
      return 1
      ;;
  esac

  archive="mise-${MISE_VERSION}-${platform}.tar.gz"
  base_url="https://github.com/jdx/mise/releases/download/${MISE_VERSION}"
  tmp_dir="$(mktemp -d)"
  trap 'rm -rf "$tmp_dir"' RETURN

  curl -fsSL "${base_url}/${archive}" -o "${tmp_dir}/${archive}"
  printf '%s  %s\n' "$expected_sha256" "${tmp_dir}/${archive}" > "${tmp_dir}/check.sha256"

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
