# Glossary

## Archive gate

The seven-day prerequisite enforced by `setup migration scan --archive-gate` before renaming the old checkout to the graveyard or archiving `dotfiles-private`. It passes only when the current scan is clean, each of the seven Australia/Melbourne calendar days ending today has at least one entry in the scan log, and every logged scan in that window is clean.

## Boundary

One of the named intermediate filesystem states at which a migration ledger action (`link`, `move-link`, `move`, `real-folder`, `file`, `codex-key`, or `launch-agent`) can stop if interrupted between writing `started` and writing `done`. `setup migration revert` restores the prior state from every listed boundary and refuses any other state before changing anything.

## Config split

The first migration step (`setup migration plan|apply|revert config-split`). It replaces the whole-folder `~/.config` symlink into `~/code/dotfiles/config` with a real `~/.config` directory: pure-tracked subtrees become links, mixed folders become real folders recursively, relative runtime links rebase via `move-link`, and runtime entries (including secrets) move by same-volume rename without reading their contents.

## Fingerprint

A test snapshot of every entry under a root directory used to prove that read-only commands, refusals, and reverts leave the expected state behind. For each entry it records path, type, mode, owner, inode, size, and link target, plus a SHA-256 content hash for regular files. Secret-shaped paths (matched on both the original path and the resolved path) are never opened; they compare nanosecond modification and change times instead, or path, type, mode, and size only after a revert. All other allowances (scan-log appends, writes inside a named ledger folder, and inode changes after revert) are opt-in options rather than defaults.

## Gate

A read-only preflight check that must pass before a migration step makes its first change. `setup migration plan` evaluates every gate and writes nothing; `setup migration apply` re-runs every gate immediately before mutating anything and refuses with the Fingerprint unchanged when any gate fails.

## Graveyard

The post-gate local rename target for the retired checkout at `$HOME/code/dotfiles-graveyard`. `setup migration scan` treats the graveyard path as an old-checkout root so nothing can silently depend on it after rename.

## Harness

One of the four supported coding-agent clients whose global instruction pointer `setup` manages: Claude Code (`claude`), Codex (`codex`), Antigravity (`gemini`), and Pi (`pi`).

## Harness destination

Any file path that `setup` manages for an agent harness as a real file rather than a symlink: the four instruction pointer destinations (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/AGENTS.md`, `~/.pi/agent/AGENTS.md`) and any owned-keys settings target. Before writing to a harness destination, `setup` checks the destination and every ancestor between `$HOME` and it with `lstat`, and refuses with nothing changed if any is a symlink.

## Instruction pointer

A small real file copied from `pointer/` into a harness's global instruction destination (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/AGENTS.md`, or `~/.pi/agent/AGENTS.md`). Each pointer instructs its harness to read `$HOME/code/agent-home/startup.md` and then `$HOME/code/wiki-personal/startup.md`, stopping with the exact path if either is missing or unreadable.

## Ledger

A durable JSON Lines record (`ledger.jsonl`, mode `0600`) written under `$XDG_STATE_HOME/setup/migration/<step>-<run>/` for each migration apply run. Each row records the step, action, destination, pre-change and post-change entry metadata (never file contents), and row state (`planned`, `started`, or `done`). `setup install` checks for a `done` `layer-cutover` ledger before acting when an old checkout is present.

## Link map

The tracked manifest at `config/links.json` that maps repository source paths to home-directory symlink destinations for each profile. It owns Mac-layer and shell-layer links only and never targets `~/.config` as a whole or any agent harness folder.

## Mac bridge

The non-agent scripts, LaunchAgents, and credential helpers in this repository that connect macOS desktop tools and background services to the local shell environment.

## Mac layer

The machine-configuration portion of `nathanvale/setup`: shell startup files, Git configuration, Homebrew `Brewfile`, mise toolchain configuration, macOS application configs, LaunchAgents, and credential wrappers. Agent content (skills, plugin manifests, hooks, sub-agents, and `docs/agents/**`) is excluded and refused by the repository guard.

## Migration

The gated, ledgered command group (`setup migration plan|apply|revert|scan`) that moves a live Mac off `~/code/dotfiles` one step at a time (`config-split`, `harness-cutover`, `layer-cutover`), with a tested revert path from every interruption boundary.

## Old checkout

The retired `dotfiles-private` checkout at `$HOME/code/dotfiles` (or `$HOME/code/dotfiles-graveyard`). While `$HOME/code/dotfiles` exists without a `done` `layer-cutover` ledger, `setup install` refuses to act and directs the operator to the gated migration steps. `setup migration scan` checks symlinks, ledgers, startup files, harness configs, `PATH`, crontab, and route files for any remaining references into either path.

## Owned hook

A harness hook entry declared in an `owned-key/*.json` file by its event name and command string, plus an optional `replaces` list of superseded commands. `setup install` keeps the owned hook present exactly once while leaving every other tool's hooks untouched; only `harness-cutover` acts on `replaces`.

## Owned key

A single JSON Pointer path declared in an `owned-key/*.json` file whose exact value `setup` manages in a harness settings file (such as an entry under `/extraKnownMarketplaces` or `/enabledPlugins`). Every unowned key—including `model`, which an owned-keys file may never name at any depth—is left untouched.

## Profile

The machine target selected by `--profile` (`desktop`, `server`, or `shell`) that determines which tools and link-map entries `setup install`, `setup check`, and `setup plan` apply. Defaults to `desktop` on macOS and `shell` on Linux; `server` targets the Mac Mini.

## Reviewed plugin

A Codex plugin pinned to a reviewed commit SHA in `reviewed-plugin.json` (mapping `<plugin>@<marketplace>` to a 40-character commit hash). `setup install` trusts a hook from `codex app-server` `hooks/list` only when its key begins `<plugin>@<marketplace>:`, `plugin/read` resolves a local marketplace clone inside `$CODEX_HOME/.tmp/marketplaces/` without traversing a symlink, `git --no-optional-locks rev-parse HEAD` equals the pinned commit, `git --no-optional-locks status --porcelain` is empty, and the installed copy under `$CODEX_HOME/plugins/cache/` matches the pinned checkout the way Codex installs it: every tracked regular file (mode `100644` or `100755`) is present as a byte-identical regular file, every tracked symlink (mode `120000`) is absent (its ancestor directories may remain empty), tracked submodules or other modes are refused, at most one `.git` directory at the installed copy's root is ignored without reading or following it, and no other extra file, folder, or link exists. When verification fails for a previously trusted hook of a reviewed plugin, `setup install` removes its `trusted_hash` and reports `untrusted-now`; any other hook stays untrusted and fails closed.

## Route file

A startup Markdown file listed in `migration.json` (such as `$HOME/code/wiki-personal/startup.md` or `$HOME/code/agent-home/startup.md`) whose backticked `$HOME/...` and `~/...` routes must resolve on disk and must not point into the old checkout or graveyard.

## Scan log

The append-only JSON Lines file at `$XDG_STATE_HOME/setup/scan-log.jsonl` (mode `0600`) written by `setup migration scan`. Each run appends one `{ date, clean, findings }` line dated by the Australia/Melbourne calendar day.

## Seed

A starter file or folder declared in `config/seeds.json` for an application that rewrites its own files on disk (such as SuperWhisper, seeded at `$XDG_DATA_HOME/superwhisper`, defaulting to `~/.local/share/superwhisper`). On `setup install`, missing parent folders are created with mode `0700` while existing folders keep their mode, and a missing seed is staged in a unique sibling temporary folder with modes preserved, verified against real parent directories and an absent destination, and published once—by a single `rename` for folders or an exclusive hard link for files—never overwriting, removing, or symlinking an existing destination. `setup check` reports each seed's resolved path as `present`, `missing`, or `linked` rather than drift, and `setup plan` lists what would be copied. Because Node/Bun exposes path-based `rename` rather than `renameat`, a residual folder-swap race remains if an ancestor (`~/.local` or `~/.local/share`, outside iCloud) is swapped between the final check and publish, which requires a deliberate process running as the same user.

## Shell layer

The cross-platform subset of the Mac layer selected by `--profile shell` (zsh startup files, Git configuration, Bun configuration, and mise configuration). Used on Linux and Dev Containers via `install.sh` without calling Homebrew.
