# Glossary

## App repository

A repository that holds an app this Mac runs, such as `~/code/hyperflow` (cloned with `gh repo clone nathanvale/hyperflow`). It is a kind of repository that `setup install` puts on desktop and server profiles only, never on the shell profile. `setup install` counts it present only after its dependencies install: it clones into a staging folder, runs `bun install --frozen-lockfile` there, and moves the folder into place only when both succeed. When `gh` is missing or signed out, or `bun` is missing from `PATH`, the step is skipped with a repair line naming the missing tool. An existing folder is left untouched. `setup check` reports a missing app command, such as `~/code/hyperflow/bin/hyperflow`, as drift. See also Instruction repository, which is a repository that instruction pointers reference rather than an app.

_Avoid_: tool repository (the install tools step means Homebrew and mise).

## Archive gate

The seven-day prerequisite enforced by `setup migration scan --archive-gate` before renaming the old checkout to the graveyard or archiving `dotfiles-private`. It passes only when the current scan is clean, each of the seven Australia/Melbourne calendar days ending today has at least one entry in the scan log, and every logged scan in that window is clean.

## Backup run

A dated folder created with mode `0700` under `$XDG_DATA_HOME/my-agent-dojo/setup/backups/<run>/` (defaulting to `~/.local/share/my-agent-dojo/setup/backups/<run>/` when `XDG_DATA_HOME` is unset, relative, or outside `HOME`) by `setup install --backup`. It stores each backed-up regular file from a conflicting link-map destination under its home-relative path alongside a `ledger.jsonl` (mode `0600`) in the Ledger shape. `setup restore` finds the latest unrestored backup run, checks that every `done` destination still holds the symlink `setup` created, moves each original file back byte for byte with its mode, and writes `restored.json` (mode `0600`).

## Boundary

One of the named intermediate filesystem states at which a migration ledger action (`link`, `move-link`, `move`, `real-folder`, `file`, `codex-key`, or `launch-agent`) can stop if interrupted between writing `started` and writing `done`. `setup migration revert` restores the prior state from every listed boundary and refuses any other state before changing anything.

## Config split

The first migration step (`setup migration plan|apply|revert config-split`). It replaces the whole-folder `~/.config` symlink into `~/code/dotfiles/config` with a real `~/.config` directory: pure-tracked subtrees become links, mixed folders become real folders recursively, relative runtime links rebase via `move-link`, and runtime entries (including secrets) move by same-volume rename without reading their contents.

## Delete safety

**Delete safety**:

The `PreToolUse` and `PostToolUse` hook at `bin/delete-safety/delete-safety.ts`, wired as an Owned hook in `owned-key/claude-settings.json`, `owned-key/codex-hooks.json`, and `owned-key/gemini-hooks.json` (`PreToolUse` only). On `PostToolUse`, it records directories created by `mktemp -d` under a Temp root into the Session ledger; on `PreToolUse`, it refuses deletes inside a Temp root unless the target is at or under a recorded folder or created in the same command, refuses globs, wildcards, and command substitutions inside a Temp root, and fails closed on unknown target locations. See also Fallow gate, Session ledger, Temp root.

## Drift

**Drift**:

A mismatch reported by `setup check` when an installed link, seed, instruction pointer, owned key, agent CLI, app repository, declared Codex marketplace, instruction override, or Pi skill path inside `~/code/dotfiles/` is missing or differs from the repository's declaration. Each drift kind carries its own cause code (`DOMAIN_SETUP_CHECK_DRIFT`, `DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT`, `DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT`, `DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE`, `DOMAIN_SETUP_CHECK_PI_SKILL_PATH`, `DOMAIN_SETUP_CHECK_PI_SKILL_PATH_UNRESOLVABLE`, `DOMAIN_SETUP_CHECK_PI_SETTINGS_UNREADABLE`) and repair text so the operator knows which action reconciles it.

## Fallow gate

The `PreToolUse` hook script carried at `bin/fallow-gate/fallow-gate.sh` and wired as an Owned hook in `owned-key/claude-settings.json` and `owned-key/codex-hooks.json`. Before `git commit` or `git push`, each harness sources `$HOME/.config/mise/bootstrap.sh` so `node` is on `PATH` and runs the gate; `verdict fail` from `fallow audit` (including merge-in-progress audits against the default branch) exits 2 to block the command.

## Fingerprint

A test snapshot of every entry under a root directory used to prove that read-only commands, refusals, and reverts leave the expected state behind. For each entry it records path, type, mode, owner, inode, size, and link target, plus a SHA-256 content hash for regular files. Secret-shaped paths (matched on both the original path and the resolved path) are never opened; they compare nanosecond modification and change times instead, or path, type, mode, and size only after a revert. All other allowances (scan-log appends, writes inside a named ledger folder, and inode changes after revert) are opt-in options rather than defaults.

## Gate

A read-only preflight check that must pass before a migration step makes its first change. `setup migration plan` evaluates every gate and writes nothing; `setup migration apply` re-runs every gate immediately before mutating anything and refuses with the Fingerprint unchanged when any gate fails.

## Gemini cutover

**Gemini cutover**:

The gated migration step (`setup migration plan|apply|revert gemini-cutover`) that writes only the Instruction block in `~/.gemini/GEMINI.md` and the Owned keys in `~/.gemini/config/hooks.json`, for a machine where `setup install` cannot run yet. `apply` keeps a copy of each changed file in its Ledger folder; `revert` removes only `setup`'s block and restores only the owned keys' earlier values.

## Git safety

**Git safety**:

The `PreToolUse` hook at `bin/git-safety/git-safety.ts` (with policy data in `bin/git-safety/git-policy.ts`, pull request policy matching in `bin/git-safety/pull-request-policy.ts`, and shell tokenization in `bin/git-safety/shell-tokenizer.ts`) that guards shell commands and file edits from coding agents across Claude Code, Codex, and Antigravity payloads. In addition to destructive git operations, its `gh pr` policy refuses draft pull requests (`gh pr create --draft` / `-d`) and rebase merges (`gh pr merge --rebase` / `-r`), whether called as `gh`, through `ghh exec --account <login> -- ...`, or through a shell-function wrapper, naming the rule and Repair. See also Delete safety, Fallow gate, Repair.

## Graveyard

The post-gate local rename target for the retired checkout at `$HOME/code/dotfiles-graveyard`. `setup migration scan` treats the graveyard path as an old-checkout root so nothing can silently depend on it after rename.

## Group check

**Group check**:

The read-only command (`setup migration check layer-cutover --group <name>`) that lists every path a Link group claims (and, once watched places are added, watches) that still resolves into the old checkout or graveyard. It writes nothing, scan log included, and exits non-zero with `DOMAIN_MIGRATION_GROUP_NOT_CLEAR` while any matching path remains.

## Harness

One of the four supported coding-agent clients whose global instruction pointer `setup` manages: Claude Code (`claude`), Codex (`codex`), Antigravity (`gemini`), and Pi (`pi`).

## Harness cutover

**Harness cutover**:

The gated migration step (`setup migration plan|apply|revert harness-cutover`) for the three whole-file Instruction pointers (Claude Code, Codex and Pi). `plan` writes nothing; `apply` writes a Ledger before its first change and atomically replaces each pointer symlink resolving into the old checkout or graveyard with `setup`'s real pointer file, while refusing links outside the old checkout or existing real files untouched; `revert` restores each original symlink target string byte for byte from any interruption boundary.

## Harness destination

Any file path that `setup` manages for an agent harness as a real file rather than a symlink: the four instruction pointer destinations (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.pi/agent/AGENTS.md`) and any owned-keys settings target. Before writing to a harness destination, `setup` checks the destination and every ancestor between `$HOME` and it with `lstat`, and refuses with nothing changed if any is a symlink.

## Instruction block

The lines from `<!-- setup:instructions -->` through `<!-- /setup:instructions -->` that `setup` owns inside a harness instruction file it shares with other writers, such as `~/.gemini/GEMINI.md` beside the Context7 installer's block. `setup` writes the block first in a new or block-free file, rewrites only the block when it drifts, leaves every other byte unchanged, and refuses a file holding a start or end marker without its partner, or two blocks.

## Instruction pointer

A small real file copied from `pointer/` into a harness's global instruction destination (`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, or `~/.pi/agent/AGENTS.md`), or, for Antigravity, an Instruction block in `~/.gemini/GEMINI.md`. Each pointer imports or directs its harness to read `$HOME/code/setup/pointer/global.md`, stopping with the exact path if it is missing or unreadable.

## Instruction repository

One of the two repositories that instruction pointers reference: `~/code/agent-home` (cloned from its public HTTPS URL with `git clone` when absent) and `~/code/wiki-personal` (cloned with `gh repo clone` when absent and `gh auth status` succeeds, or skipped with the `gh auth login` repair otherwise). Existing folders are left untouched. See also App repository, which is a repository that holds an app rather than instructions.

## Issue tracker

**Issue tracker**:

Where this repository's issues and specs live: GitHub Issues on `nathanvale/setup`, worked through the `gh` CLI. `docs/agents/issue-tracker.md` holds its conventions, including the Wayfinding operations that label issues `wayfinder:*` and `gap:*`.

_Avoid_: ticket system, backlog.

## Launchd job

**Launchd job**:

A per-user macOS LaunchAgent: a plist in `config/launchd/`, named by its Nathanvale label, that the Link map links into `~/Library/LaunchAgents/`. Only the Mini link watchdog's is allowed, for the `desktop` profile; `tests/link-map.test.ts` refuses any other.

## Layer cutover

**Layer cutover**:

The gated, group-scoped migration step (`setup migration plan|apply|revert layer-cutover --group <name>`) that re-points one Link group's symlinks from the old checkout or graveyard to the setup checkout. `plan` writes nothing; `apply` writes a per-group Ledger before its first change and re-points each link atomically via a temporary symlink and rename; `revert` undoes that group only from any interruption boundary.

## Ledger

A durable JSON Lines record (`ledger.jsonl`, mode `0600`) written under `$XDG_STATE_HOME/setup/migration/<step>-<run>/` for each migration apply run, or `$XDG_STATE_HOME/setup/migration/layer-cutover-<group>-<run>/` for each group-scoped Layer cutover run. Each row records the step, action, destination, pre-change and post-change entry metadata (never file contents), and row state (`planned`, `started`, `done`, `reverting`, or `reverted`). `setup install` checks that every Link group used by the active profile has a latest un-reverted `done` `layer-cutover` ledger before acting when an old checkout is present.

## Link group

**Link group**:

A named, closed set of Link map rows (`shell`, `app-config`, `vscode`, or `local-bin`) plus the Watched places for links the Link map does not yet claim. Every Link map row declares a required `group` from this closed list so each Layer cutover run moves one reviewable, independently revertible group at a time.

## Link map

The tracked manifest at `config/links.json` that maps repository source paths to home-directory symlink destinations for each profile, with a required `group` field naming its Link group from the closed list (`shell`, `app-config`, `vscode`, or `local-bin`). It owns Mac-layer and shell-layer links only and never targets `~/.config` as a whole or any agent harness folder.

## Mac bridge

The non-agent scripts, the one Launchd job, and credential helpers in this repository that connect macOS desktop tools and background services to the local shell environment.

## Mac layer

The machine-configuration portion of `nathanvale/setup`: shell startup files, Git configuration, Homebrew `Brewfile`, mise toolchain configuration, macOS application configs, credential wrappers, and personal global agent instructions (`pointer/global.md`, the four `pointer/` harness pointers, and the owned `docs/agents/` pages). Unowned agent content (skills, plugin manifests, hooks, sub-agents, and unowned `docs/agents/**` or `pointer/**` files) is excluded and refused by the repository guard.

## Marketplace

**Marketplace**:

A named plugin catalog registered with a harness, such as a Claude `extraKnownMarketplaces` entry in `owned-key/claude-settings.json` or a declared Codex marketplace entry in `config/codex-marketplaces.json`. `setup install` adds declared Codex marketplaces through `codex plugin marketplace add`, and removes a Codex `personal` marketplace whose realpath resolves inside `~/code/dotfiles/` through `codex plugin marketplace remove` once `codex plugin list --json -m personal` shows no enabled plugin from it. While any plugin stays enabled, `setup install` leaves `personal` untouched with a repair naming those plugins, and `setup check` stays ok with cause code `SUCCESS_SETUP_CHECK_CODEX_MARKETPLACE_RETIRE_BLOCKED` and `codexMarketplaces[].retireBlockedBy`. `setup check` reads Codex state through `codex plugin marketplace list --json` and `codex plugin list --json -m personal` without writing `~/.codex/config.toml`; other undeclared marketplaces belong to the harness.

## Migration

The gated, ledgered command group (`setup migration plan|apply|revert|scan`) that moves a live Mac off `~/code/dotfiles` one step at a time (`config-split`, `harness-cutover`, `layer-cutover`), with a tested revert path from every interruption boundary.

## Mini link watchdog

**Mini link watchdog**:

The laptop check `bin/system/mini_link_watchdog.sh` that looks once at the WireGuard service "Mini link": when the link reports Connected but the Mini at `192.168.1.100` answers neither SSH nor ping, it stops and starts that one service, with a backoff from 300 to 3600 seconds, and logs one line per run. It never starts a link that is not Connected and never touches another VPN service.

## Nathanvale label

**Nathanvale label**:

The reverse-DNS prefix `com.nathanvale.` that opens a Launchd job's `Label` and its plist file name, taken from the owner's GitHub account.

## Needs-zsh-host-layout gate

A test gate in `tests/support/zsh-host-layout-probe.ts` that checks the host zsh preconditions required by `zsh-startup-silence-test.sh` (the login-shell system `PATH` built from `/etc/paths` and `/etc/paths.d` does not expose `/opt/homebrew`, and `nice(5)` is permitted) and `zsh-effective-behavior-test.sh` (`nice(5)` is permitted). When a precondition is missing, it skips the test and prints one `needs-zsh-host-layout:` line naming the test and cause, and throws instead of skipping under `CI=true`.

## Old checkout

The retired `dotfiles-private` checkout at `$HOME/code/dotfiles` (or `$HOME/code/dotfiles-graveyard`). While `$HOME/code/dotfiles` exists without a `done` `layer-cutover` ledger, `setup install` refuses to act and directs the operator to the gated migration steps. `setup migration scan` checks symlinks, ledgers, startup files, harness configs, `PATH`, crontab, and route files for any remaining references into either path.

## Override

**Override**:

A harness-local instruction file such as `~/.codex/AGENTS.override.md` (or `$CODEX_HOME/AGENTS.override.md` when `CODEX_HOME` is set) or `~/.pi/agent/AGENTS.override.md` that a harness reads before `AGENTS.md`, silently shadowing setup's instruction pointer. `setup check` reports present overrides under `instructionOverrides` with cause code `DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE` and the repair to remove or rename the override file.

## Owned hook

A harness hook entry declared in an `owned-key/*.json` file by its event name, optional tool `matcher`, and command string, plus an optional `replaces` list of superseded commands. `setup install` keeps the owned hook present exactly once (scoped to `matcher` when declared) while leaving every other tool's hooks untouched; only `harness-cutover` acts on `replaces`.

## Owned key

A single JSON Pointer path declared in an `owned-key/*.json` file whose exact value `setup` manages in a harness settings file (such as an entry under `/extraKnownMarketplaces` or `/enabledPlugins`). Every unowned key-including `model`, which an owned-keys file may never name at any depth-is left untouched.

## Pi skill path

**Pi skill path**:

An entry in `~/.pi/agent/settings.json` under the `skills` string array. Relative entries resolve from `~/.pi/agent` and `~` expands against `$HOME`. `setup check` resolves each entry by real path and reports any entry inside `~/code/dotfiles/` under `piSkillPaths` with cause code `DOMAIN_SETUP_CHECK_PI_SKILL_PATH`, reports any unresolvable entry (such as a symlink loop or permission error) with status `unresolvable` and cause code `DOMAIN_SETUP_CHECK_PI_SKILL_PATH_UNRESOLVABLE`, or fails closed with `DOMAIN_SETUP_CHECK_PI_SETTINGS_UNREADABLE` when `~/.pi/agent/settings.json` is unreadable or malformed. Setup owns no Pi `skills` key and only reports.

## Profile

The machine target selected by `--profile` (`desktop`, `server`, or `shell`) that determines which tools and link-map entries `setup install`, `setup check`, and `setup plan` apply. Defaults to `desktop` on macOS and `shell` on Linux; `server` targets the Mac Mini.

## Repair

**Repair**:

The concrete next action reported alongside a refusal, skip, or drift finding so an operator or agent can reconcile the state without reading the source. Every station and refusal message in `setup` states its repair directly.

## Route file

A startup Markdown file listed in `migration.json` (such as `$HOME/code/wiki-personal/startup.md` or `$HOME/code/agent-home/startup.md`) whose backticked `$HOME/...` and `~/...` routes must resolve on disk and must not point into the old checkout or graveyard.

## Scan log

The append-only JSON Lines file at `$XDG_STATE_HOME/setup/scan-log.jsonl` (mode `0600`) written by `setup migration scan`. Each run appends one `{ date, clean, findings }` line dated by the Australia/Melbourne calendar day.

## Seed

A starter file or folder declared in `config/seeds.json` for an application that rewrites its own files on disk (such as SuperWhisper, seeded at `$XDG_DATA_HOME/superwhisper`, defaulting to `~/.local/share/superwhisper`). On `setup install`, missing parent folders are created with mode `0700` while existing folders keep their mode, and a missing seed is staged in a unique sibling temporary folder with modes preserved, verified against real parent directories and an absent destination, and published once-by a single `rename` for folders or an exclusive hard link for files-never overwriting, removing, or symlinking an existing destination. `setup check` reports each seed's resolved path as `present`, `missing`, or `linked` rather than drift, and `setup plan` lists what would be copied. Because Node/Bun exposes path-based `rename` rather than `renameat`, a residual folder-swap race remains if an ancestor (`~/.local` or `~/.local/share`, outside iCloud) is swapped between the final check and publish, which requires a deliberate process running as the same user.

## Session ledger

**Session ledger**:

A per-session JSON Lines file under `$XDG_STATE_HOME/my-agent-dojo/delete-safety/sessions/<session>.jsonl` (folders `0700`, files `0600`) that serves as the sole allow list for Delete safety. Each row records the host (`local` or an SSH host) and canonical path of a directory created by `mktemp -d` inside a Temp root during that harness session. Distinct from Ledger, which records migration and backup actions. See also Delete safety, Temp root.

## Shell layer

The cross-platform subset of the Mac layer selected by `--profile shell` (zsh startup files, Git configuration, Bun configuration, mise configuration with pinned agent CLIs, instruction pointers, owned keys, and instruction repositories). Used on Linux and Dev Containers via `install.sh` without calling Homebrew.

## Temp root

**Temp root**:

A system temporary directory root guarded by Delete safety (`$TMPDIR`, `/tmp`, `/private/tmp`, `/var/folders`, and `/private/var/folders`), compared after resolving real paths and macOS `/private` aliases so linked and canonical paths match as the same target. See also Delete safety, Session ledger.

## Triage

**Triage**:

Sorting a new issue into one of five roles by label: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human` or `wontfix`. `docs/agents/triage-labels.md` maps each role to its label in the Issue tracker.

## Unchanged row

**Unchanged row**:

A Layer cutover ledger row whose destination already resolves into the setup checkout or is missing on disk. Its `before` entry state equals its `after` entry state and its state starts as `done`, so `setup migration revert` skips modifying it on disk and a Link group with nothing left to re-point still records a non-empty done ledger.

## Untrusted

**Untrusted**:

The Codex hook state in which a user hook in `~/.codex/hooks.json` is ignored until reviewed in `/hooks` and recorded under `[hooks.state.*]` in `~/.codex/config.toml` with a matching `trusted_hash` and `enabled = true`.

## Watched place

**Watched place**:

A home-directory folder or path listed in code beside the Link group list (`~/.config`, `~/Documents/superwhisper`, `~/Library/Application Support/Code/User`, `~/.vscode/extensions`, or `~/.local/bin`) for links into the old checkout or graveyard that no Link map row yet claims. Ticket 02 makes the Group check read watched places; today the check reads only claimed rows.
