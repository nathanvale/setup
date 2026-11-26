import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const zprofileContent = 'eval "$(/opt/homebrew/bin/brew shellenv)"\n';
const gitconfigContent = "[user]\n\tname = Ada Lovelace\n";

function makeFixture(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const { binDir, logFile } = makeInstallStubBin(root);
  return {
    home,
    stateHome,
    logFile,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}

function seedConflictingDotfiles(home: string) {
  const zprofilePath = join(home, ".zprofile");
  const gitconfigPath = join(home, ".gitconfig");
  writeFileSync(zprofilePath, zprofileContent, { mode: 0o600 });
  chmodSync(zprofilePath, 0o600);
  writeFileSync(gitconfigPath, gitconfigContent, { mode: 0o644 });
  chmodSync(gitconfigPath, 0o644);
  return { zprofilePath, gitconfigPath };
}

function listBackupRuns(backupsRoot: string): string[] {
  if (!existsSync(backupsRoot)) return [];
  return readdirSync(backupsRoot)
    .filter((name) => name.startsWith("backup-"))
    .sort();
}

function readLedgerRows(
  ledgerPath: string,
): readonly { readonly state: unknown; readonly action: unknown }[] {
  return readFileSync(ledgerPath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null) {
        return { state: undefined, action: undefined };
      }
      const state: unknown = Reflect.get(parsed, "state");
      const action: unknown = Reflect.get(parsed, "action");
      return { state, action };
    });
}

describe("setup install --backup and setup restore (issue 15)", () => {
  test("install without --backup refuses regular ~/.zprofile and ~/.gitconfig with nothing changed and repair naming setup install --backup", () => {
    const root = testFolder("backup-refuse-");
    try {
      const { home, stateHome, env } = makeFixture(root);
      seedConflictingDotfiles(home);
      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const refused = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
        },
      });
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);

      const discovery = runSetupCli(
        ["--discover-command", "setup.install", "--json"],
        env,
      );
      expect(discovery.exitCode).toBe(0);
      expect(discovery.stdout).toContain("setup install --backup");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("plan lists ~/.zprofile and ~/.gitconfig as files --backup would move and changes nothing", () => {
    const root = testFolder("backup-plan-");
    try {
      const { home, stateHome, env } = makeFixture(root);
      seedConflictingDotfiles(home);
      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const planned = runSetupCli(
        ["plan", "--profile", "shell", "--json"],
        env,
      );
      expect({ exitCode: planned.exitCode, stderr: planned.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(planned.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.plan",
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            backups: [
              { destination: "~/.zprofile", source: ".zprofile" },
              { destination: "~/.gitconfig", source: ".gitconfig" },
            ],
          },
        },
      });
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install --backup moves both regular files into one 0700 backup run with done ledger rows, links both, and restore puts originals back byte-for-byte with mode then declines a second restore", () => {
    const root = testFolder("backup-roundtrip-");
    try {
      const { home, stateHome, env } = makeFixture(root);
      const { zprofilePath, gitconfigPath } = seedConflictingDotfiles(home);

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      expect(lstatSync(zprofilePath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(zprofilePath)).toBe(join(repoRoot, ".zprofile"));
      expect(lstatSync(gitconfigPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(gitconfigPath)).toBe(join(repoRoot, ".gitconfig"));

      const backupsRoot = join(
        home,
        ".local",
        "share",
        "my-agent-dojo",
        "setup",
        "backups",
      );
      const runs = listBackupRuns(backupsRoot);
      expect(runs.length).toBe(1);
      const runName = runs[0] ?? "";
      const runDir = join(backupsRoot, runName);
      expect(lstatSync(backupsRoot).mode & 0o777).toBe(0o700);
      expect(lstatSync(runDir).mode & 0o777).toBe(0o700);

      const backedZprofile = join(runDir, ".zprofile");
      const backedGitconfig = join(runDir, ".gitconfig");
      expect(readFileSync(backedZprofile, "utf8")).toBe(zprofileContent);
      expect(lstatSync(backedZprofile).mode & 0o777).toBe(0o600);
      expect(readFileSync(backedGitconfig, "utf8")).toBe(gitconfigContent);
      expect(lstatSync(backedGitconfig).mode & 0o777).toBe(0o644);

      const ledgerPath = join(runDir, "ledger.jsonl");
      expect(lstatSync(ledgerPath).mode & 0o777).toBe(0o600);
      const rows = readLedgerRows(ledgerPath);
      expect(rows.length).toBe(2);
      for (const row of rows) {
        expect(row.state).toBe("done");
        expect(row.action).toBe("move");
      }

      const restored = runSetupCli(["restore", "--json"], env);
      expect({ exitCode: restored.exitCode, stderr: restored.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(restored.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.restore",
          causeCode: "SUCCESS_COMPLETED",
        },
      });

      expect(lstatSync(zprofilePath).isFile()).toBe(true);
      expect(lstatSync(zprofilePath).isSymbolicLink()).toBe(false);
      expect(readFileSync(zprofilePath, "utf8")).toBe(zprofileContent);
      expect(lstatSync(zprofilePath).mode & 0o777).toBe(0o600);

      expect(lstatSync(gitconfigPath).isFile()).toBe(true);
      expect(lstatSync(gitconfigPath).isSymbolicLink()).toBe(false);
      expect(readFileSync(gitconfigPath, "utf8")).toBe(gitconfigContent);
      expect(lstatSync(gitconfigPath).mode & 0o777).toBe(0o644);

      expect(existsSync(join(runDir, "restored.json"))).toBe(true);

      const beforeSecondHome = captureFingerprint(home);
      const beforeSecondState = captureFingerprint(stateHome);
      const secondRestore = runSetupCli(["restore", "--json"], env);
      expect(secondRestore.exitCode).toBe(3);
      expect(secondRestore.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.restore",
          causeCode: "DOMAIN_SETUP_RESTORE_NO_BACKUP",
        },
      });
      expect(
        compareFingerprints(beforeSecondHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeSecondState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("restore declines and names the row without touching the file when the user replaced a setup link with their own file", () => {
    const root = testFolder("backup-restore-conflict-");
    try {
      const { home, stateHome, env } = makeFixture(root);
      const { zprofilePath } = seedConflictingDotfiles(home);

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      rmSync(zprofilePath);
      const userReplacement = "# user replaced this file\n";
      writeFileSync(zprofilePath, userReplacement, { mode: 0o640 });
      chmodSync(zprofilePath, 0o640);

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const refused = runSetupCli(["restore", "--json"], env);
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.restore",
          causeCode: "DOMAIN_SETUP_RESTORE_CONFLICT",
        },
      });
      expect(refused.stdout).toContain(zprofilePath);
      expect(readFileSync(zprofilePath, "utf8")).toBe(userReplacement);
      expect(lstatSync(zprofilePath).mode & 0o777).toBe(0o640);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install --backup declines a directory at a link destination and never moves it", () => {
    const root = testFolder("backup-dir-conflict-");
    try {
      const { home, stateHome, env } = makeFixture(root);
      const zshConfigDir = join(home, ".config", "zsh");
      mkdirSync(zshConfigDir, { recursive: true });
      writeFileSync(join(zshConfigDir, "custom.zsh"), "# keep\n", "utf8");

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const refused = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        env,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
        },
      });
      expect(lstatSync(zshConfigDir).isDirectory()).toBe(true);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
