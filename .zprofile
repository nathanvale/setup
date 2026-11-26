# User command paths are owned by .zshenv for every zsh startup mode.

# Re-select the verified Mise shims after this login file changes PATH.
[ -f "$HOME/.config/mise/bootstrap.sh" ] && source "$HOME/.config/mise/bootstrap.sh"
if [[ "${DOTFILES_MISE_ACTIVE:-0}" != 1 && -d "${MISE_SHIMS_DIR:-$HOME/.local/share/mise/shims}" ]] && command -v mise >/dev/null 2>&1; then
  typeset -U path PATH
  path=("${MISE_SHIMS_DIR:-$HOME/.local/share/mise/shims}" "${path[@]}")
  export PATH
fi

# OrbStack is installed by the server profile. Use capability detection so this
# shared login-shell file remains harmless on desktops.
[[ -r "$HOME/.orbstack/shell/init.zsh" ]] && source "$HOME/.orbstack/shell/init.zsh"
