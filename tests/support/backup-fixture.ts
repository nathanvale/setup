import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { makeInstallStubBin } from "./install-fixture.ts";

export const zprofileContent = 'eval "$(/opt/homebrew/bin/brew shellenv)"\n';
export const gitconfigContent = "[user]\n\tname = Ada Lovelace\n";

export function makeBackupTestFixture(root: string) {
  const { binDir, logFile } = makeInstallStubBin(root);
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  return {
    home,
    stateHome,
    logFile,
    env: {
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: home,
      XDG_STATE_HOME: stateHome,
    },
  };
}

export function seedConflictingDotfiles(home: string) {
  const zprofilePath = join(home, ".zprofile");
  const gitconfigPath = join(home, ".gitconfig");
  writeFileSync(zprofilePath, zprofileContent, { mode: 0o600 });
  chmodSync(zprofilePath, 0o600);
  writeFileSync(gitconfigPath, gitconfigContent, { mode: 0o644 });
  chmodSync(gitconfigPath, 0o644);
  return { zprofilePath, gitconfigPath };
}

export function listBackupRuns(backupsRoot: string): string[] {
  if (!existsSync(backupsRoot)) return [];
  return readdirSync(backupsRoot)
    .filter((name) => name.startsWith("backup-"))
    .sort();
}
