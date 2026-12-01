# `setup`

A Bun command-line tool on the CLI kernel.

Source packet: `/Users/nathanvale/.local/state/my-agent-dojo/agent-coordination/super-coordinator/research/dotfiles-untangle/PLAN.md`

```sh
bun install --frozen-lockfile
bun run start -- --help
bun run start -- status
bun run check
```

## Adding a command

Declare it in `src/commands.ts` and add it to the `commands` list there.
`src/cli.ts` hands that list to the kernel, which parses input, routes, and
prints the result.

## The kernel

The kernel repository owns the kernel. `package.json` pins it to one kernel
commit, and an install places it under `node_modules/`. Do not edit it there:
change the kernel in the kernel repository.

A command gets an add-on's capability only when `installedAddons` in
`src/cli.ts` lists it. The add-ons ship under `agent-cli-kernel/addons/`.

## New Mac

Run these commands in order on an Apple Silicon Mac running macOS 15 or higher to reach a passing `setup check`.

1. Install Command Line Tools for Xcode. Wait for the installer dialog to finish before you continue.

```sh
xcode-select --install
```

2. Install [Homebrew](https://brew.sh). Then add Homebrew to `PATH` for this shell session.

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
eval "$(/opt/homebrew/bin/brew shellenv)"
```

3. Install the GitHub CLI with Homebrew. Sign in to GitHub and answer **No** to "Authenticate Git with your GitHub credentials?" so `gh` does not write `~/.gitconfig`. Then clone `setup` into `~/code/setup` and move into that folder.

```sh
brew install gh
gh auth login
mkdir -p ~/code
gh repo clone nathanvale/setup ~/code/setup
cd ~/code/setup
```

4. Run `./install.sh` to install the pinned `mise` binary, Bun, and the `shell` profile.

```sh
./install.sh
```

5. Because `setup` is not on `PATH` after `./install.sh`, run the `desktop` install through `mise` with `--backup`, then run `check` to verify the machine. `--backup` backs up the `~/.config/gh/config.yml` that `gh auth login` wrote so `setup`'s linked copy replaces it while leaving the sign-in token in `hosts.yml` untouched.

```sh
PATH="$HOME/.local/bin:$PATH" mise exec -- bun run src/cli.ts install --profile desktop --backup
PATH="$HOME/.local/bin:$PATH" mise exec -- bun run src/cli.ts check --profile desktop
```
