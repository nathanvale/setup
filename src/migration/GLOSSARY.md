# Migration Glossary

## Config split

The first migration step (`setup migration plan|apply|revert config-split`). It replaces the whole-folder `~/.config` symlink into `~/code/dotfiles/config` with a real `~/.config` directory: pure-tracked subtrees become links, except that a tracked folder becomes a real folder when `config/links.json` links something inside it; mixed folders become real folders recursively, relative runtime links rebase via `move-link`, and runtime entries (including secrets) move by same-volume rename without reading their contents.

## Gemini cutover

**Gemini cutover**:

The gated migration step (`setup migration plan|apply|revert gemini-cutover`) that writes only the Instruction block in `~/.gemini/GEMINI.md` and the Owned keys in `~/.gemini/config/hooks.json`, for a machine where `setup install` cannot run yet. `apply` keeps a copy of each changed file in its Ledger folder; `revert` removes only `setup`'s block and restores only the owned keys' earlier values.

## Harness cutover

**Harness cutover**:

The gated migration step (`setup migration plan|apply|revert harness-cutover`) for the three whole-file Instruction pointers (Claude Code, Codex and Pi). `plan` writes nothing; `apply` writes a Ledger before its first change and atomically replaces each pointer symlink resolving into the old checkout or graveyard with `setup`'s real pointer file, while refusing links outside the old checkout or existing real files untouched; `revert` restores each original symlink target string byte for byte from any interruption boundary.

## Layer cutover

**Layer cutover**:

The gated, group-scoped migration step (`setup migration plan|apply|revert layer-cutover --group <name>`) that re-points one Link group's symlinks from the old checkout or graveyard to the setup checkout. `plan` writes nothing; `apply` writes a per-group Ledger before its first change and re-points each link atomically via a temporary symlink and rename; `revert` undoes that group only from any interruption boundary.

## Ledger

A durable JSON Lines record (`ledger.jsonl`, mode `0600`) written under `$XDG_STATE_HOME/setup/migration/<step>-<run>/` for each migration apply run, or `$XDG_STATE_HOME/setup/migration/layer-cutover-<group>-<run>/` for each group-scoped Layer cutover run. Each row records the step, action, destination, pre-change and post-change entry metadata (never file contents), and row state (`planned`, `started`, `done`, `reverting`, or `reverted`). `setup install` checks that every Link group used by the active profile has a latest un-reverted `done` `layer-cutover` ledger before acting when an old checkout is present.

## Migration

The gated, ledgered command group (`setup migration plan|apply|revert|scan`) that moves a live Mac off `~/code/dotfiles` one step at a time (`config-split`, `harness-cutover`, `layer-cutover`), with a tested revert path from every interruption boundary.

## Unchanged row

**Unchanged row**:

A Layer cutover ledger row whose destination already resolves into the setup checkout or is missing on disk. Its `before` entry state equals its `after` entry state and its state starts as `done`, so `setup migration revert` skips modifying it on disk and a Link group with nothing left to re-point still records a non-empty done ledger.
