import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { findStepLedgerDir, writeFixtureFile } from "./config-split-fixture.ts";
import { type CliRun, runSetupCli } from "./install-fixture.ts";
import { testFolder } from "./test-folder.ts";

export type HarnessCutoverFixture = {
  readonly root: string;
  readonly home: string;
  readonly stateHome: string;
  readonly checkout: string;
  readonly env: Readonly<Record<string, string>>;
};

export const oldDiskHygieneCommand =
  'bash "$HOME/code/dotfiles/bin/system/disk_hygiene.sh" --hook';
export const ownedDiskHygieneCommand =
  'bash "$HOME/code/setup/bin/system/disk_hygiene.sh" --hook';

export function createHarnessCutoverFixture(
  prefix = "setup-harness-cutover-",
): HarnessCutoverFixture {
  const root = testFolder(prefix);
  const home = join(root, "home");
  const stateHome = join(home, ".local", "state");
  const checkout = join(home, "code", "dotfiles");

  mkdirSync(stateHome, { recursive: true });
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });

  const claudeOldPointer = join(
    checkout,
    "config",
    "agents",
    "claude",
    "CLAUDE.md",
  );
  const sharedOldPointer = join(checkout, "config", "agents", "AGENTS.md");
  const codexOldHooks = join(
    checkout,
    "config",
    "agents",
    "codex",
    "hooks.json",
  );

  writeFixtureFile(claudeOldPointer, "# Old Claude pointer\n");
  writeFixtureFile(sharedOldPointer, "# Old shared pointer\n");
  writeFixtureFile(
    codexOldHooks,
    `${JSON.stringify(
      {
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: "command", command: oldDiskHygieneCommand },
                { type: "command", command: "echo keep-codex" },
              ],
            },
          ],
          Stop: [
            {
              hooks: [{ type: "command", command: "echo codex-stop" }],
            },
          ],
        },
        otherSetting: { preserved: true },
      },
      null,
      2,
    )}\n`,
  );

  symlinkSync(claudeOldPointer, join(home, ".claude", "CLAUDE.md"));
  symlinkSync(sharedOldPointer, join(home, ".codex", "AGENTS.md"));
  symlinkSync(sharedOldPointer, join(home, ".pi", "agent", "AGENTS.md"));
  symlinkSync(codexOldHooks, join(home, ".codex", "hooks.json"));

  writeFixtureFile(
    join(home, ".claude", "settings.json"),
    `${JSON.stringify(
      {
        model: "opus",
        customFlag: 42,
        hooks: {
          SessionStart: [
            {
              matcher: "startup",
              hooks: [
                { type: "command", command: oldDiskHygieneCommand },
                { type: "command", command: "echo keep-claude" },
              ],
            },
          ],
          Notification: [
            {
              hooks: [{ type: "command", command: "echo notify" }],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
    0o644,
  );

  writeFixtureFile(join(home, "code", "agent-home", "guide.md"), "# Guide\n");
  writeFixtureFile(
    join(home, "code", "agent-home", "startup.md"),
    "# Agent Home\nSee `$HOME/code/agent-home/guide.md`.\n",
  );
  writeFixtureFile(
    join(home, "code", "wiki-personal", "notes.md"),
    "# Notes\n",
  );
  writeFixtureFile(
    join(home, "code", "wiki-personal", "startup.md"),
    "# Wiki\nSee `~/code/wiki-personal/notes.md`.\n",
  );

  return {
    root,
    home,
    stateHome,
    checkout,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
    },
  };
}

export function runHarnessMigration(
  fixture: HarnessCutoverFixture,
  subcommand: "plan" | "apply" | "revert",
): CliRun {
  return runSetupCli(
    ["migration", subcommand, "harness-cutover", "--json"],
    fixture.env,
  );
}

export function findHarnessCutoverLedgerDir(stateHome: string): string | null {
  return findStepLedgerDir(stateHome, "harness-cutover-");
}
