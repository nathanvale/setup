# Homebrew packages

- Edit `config/brew/profile-requirements.tsv` for profile-owned package requirements; `config/brew/Brewfile` is the derived Homebrew entrypoint.
- Set `dotfiles_profile=desktop` (or `server`), then apply and verify:

```sh
HOMEBREW_DOTFILES_PROFILE="$dotfiles_profile" brew bundle --file=config/brew/Brewfile
HOMEBREW_DOTFILES_PROFILE="$dotfiles_profile" brew bundle check --file=config/brew/Brewfile
```
