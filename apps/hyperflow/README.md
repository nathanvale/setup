# HyperFlow

HyperFlow's code lives in its own private repository,
[`nathanvale/hyperflow`](https://github.com/nathanvale/hyperflow). It is an app
repository: on the desktop and server profiles, `setup install` clones it to
`~/code/hyperflow`, and `setup check` reports a missing
`~/code/hyperflow/bin/hyperflow` as drift.

- `bin/hyperflow <slot>` runs `~/code/hyperflow/bin/hyperflow slot focus <slot>`.
- The Raycast script commands in
  [`apps/raycast-script-commands`](../raycast-script-commands/README.md) call
  the same command, one script per slot shortcut.
- The slot map is `~/.config/hyperflow/workspaces.json`, seeded from
  [`config/hyperflow/workspaces.json`](../../config/hyperflow/workspaces.json)
  only when missing. The neutral
  [`workspaces.example.json`](../../config/hyperflow/workspaces.example.json)
  holds only generic application shortcuts; keep employer-specific workspace
  files in the private work repository.

## What stays here

- `superwhisper-mode-switch.sh <mode>` switches the SuperWhisper mode. AeroSpace
  runs it from `config/aerospace/aerospace.toml`.
- [`WINDOW_MANAGEMENT.md`](./WINDOW_MANAGEMENT.md) covers window management
  with Raycast.
