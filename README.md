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

Run these commands in order on an Apple Silicon Mac (macOS 15 or higher) to reach a passing `setup check`.

1. Install Command Line Tools for Xcode and wait for the installer dialog to finish.

```sh
xcode-select --install
```

2. Install [Homebrew](https://brew.sh) and add it to `PATH` for this shell session.

```sh
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
eval "$(/opt/homebrew/bin/brew shellenv)"
```

3. Install the GitHub CLI, sign in to GitHub, and clone `setup` into `~/code/setup`.

```sh
brew install gh
gh auth login
mkdir -p ~/code
gh repo clone nathanvale/setup ~/code/setup
cd ~/code/setup
```

4. Run `./install.sh` to install the pinned `mise` binary, install Bun, and apply the `shell` profile.

```sh
./install.sh
```

5. Run the `desktop` profile install and verify the machine with `check`. Because `setup` is not on `PATH` after `./install.sh`, invoke the CLI through `mise`.

```sh
PATH="$HOME/.local/bin:$PATH" mise exec -- bun run src/cli.ts install --profile desktop
PATH="$HOME/.local/bin:$PATH" mise exec -- bun run src/cli.ts check --profile desktop
```
