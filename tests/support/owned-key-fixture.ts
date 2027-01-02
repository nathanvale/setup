import { expect } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { captureFingerprint, compareFingerprints } from "./fingerprint.ts";
import {
  type CliRun,
  makeInstallStubBin,
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
} from "./install-fixture.ts";

export const ownedDiskHygieneCommand =
  'bash "$HOME/code/setup/bin/system/disk_hygiene.sh" --hook';
export const oldDotfilesDiskHygieneCommand =
  'bash "$HOME/code/dotfiles/bin/system/disk_hygiene.sh" --hook';
export const ownedClaudeFallowGateCommand =
  'PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; [ -r "$HOME/.config/mise/bootstrap.sh" ] && . "$HOME/.config/mise/bootstrap.sh"; "$HOME/code/setup/bin/fallow-gate/fallow-gate.sh"';
export const ownedCodexFallowGateCommand =
  'PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; [ -r "$HOME/.config/mise/bootstrap.sh" ] && . "$HOME/.config/mise/bootstrap.sh"; cd "./$(git rev-parse --show-cdup 2>/dev/null)" && "$HOME/code/setup/bin/fallow-gate/fallow-gate.sh"';
export const ownedDeleteSafetyCommand =
  'MISE_GLOBAL_CONFIG_FILE="$HOME/code/setup/mise.toml" "$HOME/.local/share/mise/shims/bun" run "$HOME/code/setup/bin/delete-safety/delete-safety.ts"';
export const ownedWorkerHistoryGateCommand =
  'gate="$HOME/code/setup/bin/worker-history-gate/worker-history-gate.sh"; [ -r "$gate" ] || { echo "Worker history gate refused the launch: $gate is missing. Repair: restore the setup checkout at $HOME/code/setup." >&2; exit 2; }; PATH="$HOME/.local/share/mise/shims:$PATH" MISE_GLOBAL_CONFIG_FILE="$HOME/code/setup/mise.toml" bash "$gate" || exit 2';
export const herdrHookCommand = 'bash "$HOME/.local/bin/herdr-agent-state.sh"';
export const codexPreToolCommand = 'bash "$HOME/.local/bin/codex-pre-tool.sh"';

export function makeOwnedKeyFixtureEnv(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  seedPointerTargets(home);
  seedAppRepoCommands(home);
  const { binDir, logFile } = makeInstallStubBin(root);
  return {
    home,
    stateHome,
    binDir,
    logFile,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}

export function runWithoutMutation(
  argv: readonly string[],
  home: string,
  stateHome: string,
  env: Readonly<Record<string, string>>,
): CliRun {
  const beforeHome = captureFingerprint(home);
  const beforeState = captureFingerprint(stateHome);
  const ran = runSetupCli(argv, env);
  expect(compareFingerprints(beforeHome, captureFingerprint(home)).equal).toBe(
    true,
  );
  expect(
    compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
  ).toBe(true);
  return ran;
}

export function readJsonObject(filePath: string): object {
  const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}

function countGroupCommand(group: unknown, command: string): number {
  if (typeof group !== "object" || group === null) return 0;
  const entries: unknown = Reflect.get(group, "hooks");
  if (!Array.isArray(entries)) return 0;
  return entries.filter(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      Reflect.get(entry, "command") === command,
  ).length;
}

export function countHookCommand(
  doc: unknown,
  event: string,
  command: string,
): number {
  if (typeof doc !== "object" || doc === null) return 0;
  const hooks: unknown = Reflect.get(doc, "hooks");
  if (typeof hooks !== "object" || hooks === null) return 0;
  const groups: unknown = Reflect.get(hooks, event);
  if (!Array.isArray(groups)) return 0;
  let total = 0;
  for (const group of groups) {
    total += countGroupCommand(group, command);
  }
  return total;
}
