import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { backupCrashWorkerPath } from "./support/backup-crash-worker.ts";
import {
  gitconfigContent,
  listBackupRuns,
  makeBackupTestFixture,
  seedConflictingDotfiles,
  zprofileContent,
} from "./support/backup-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

type LinkedComponentCase = {
  readonly label: string;
  readonly setup: (
    home: string,
    outsideTarget: string,
    baseEnv: Readonly<Record<string, string>>,
  ) => Readonly<Record<string, string>>;
  readonly expected: "fallback" | "declined";
};

function makeParentAndSymlink(linkPath: string, targetPath: string): void {
  mkdirSync(dirname(linkPath), { recursive: true });
  symlinkSync(targetPath, linkPath);
}

const linkedComponentCases: readonly LinkedComponentCase[] = [
  {
    label: "XDG_DATA_HOME symlink pointing outside HOME (default link-free)",
    setup: (home, outsideTarget, baseEnv) => {
      const xdgLink = join(home, "xdg-link");
      symlinkSync(outsideTarget, xdgLink);
      return { ...baseEnv, XDG_DATA_HOME: xdgLink };
    },
    expected: "fallback",
  },
  {
    label: "XDG_DATA_HOME symlink pointing inside HOME (default link-free)",
    setup: (home, _outsideTarget, baseEnv) => {
      const actualData = join(home, "actual-data");
      mkdirSync(actualData, { recursive: true });
      const xdgLink = join(home, "xdg-link");
      symlinkSync(actualData, xdgLink);
      return { ...baseEnv, XDG_DATA_HOME: xdgLink };
    },
    expected: "fallback",
  },
  {
    label: "XDG_DATA_HOME symlink with linked ~/.local/share",
    setup: (home, outsideTarget, baseEnv) => {
      const xdgLink = join(home, "xdg-link");
      symlinkSync(outsideTarget, xdgLink);
      makeParentAndSymlink(join(home, ".local", "share"), outsideTarget);
      return { ...baseEnv, XDG_DATA_HOME: xdgLink };
    },
    expected: "declined",
  },
  {
    label: "linked ~/.local",
    setup: (home, outsideTarget, baseEnv) => {
      symlinkSync(outsideTarget, join(home, ".local"));
      return baseEnv;
    },
    expected: "declined",
  },
  {
    label: "linked ~/.local/share",
    setup: (home, outsideTarget, baseEnv) => {
      makeParentAndSymlink(join(home, ".local", "share"), outsideTarget);
      return baseEnv;
    },
    expected: "declined",
  },
  {
    label: "linked my-agent-dojo folder",
    setup: (home, outsideTarget, baseEnv) => {
      makeParentAndSymlink(
        join(home, ".local", "share", "my-agent-dojo"),
        outsideTarget,
      );
      return baseEnv;
    },
    expected: "declined",
  },
  {
    label: "linked setup folder",
    setup: (home, outsideTarget, baseEnv) => {
      makeParentAndSymlink(
        join(home, ".local", "share", "my-agent-dojo", "setup"),
        outsideTarget,
      );
      return baseEnv;
    },
    expected: "declined",
  },
  {
    label: "linked backups folder",
    setup: (home, outsideTarget, baseEnv) => {
      makeParentAndSymlink(
        join(home, ".local", "share", "my-agent-dojo", "setup", "backups"),
        outsideTarget,
      );
      return baseEnv;
    },
    expected: "declined",
  },
  {
    label: "linked backup run folder",
    setup: (home, outsideTarget, baseEnv) => {
      makeParentAndSymlink(
        join(
          home,
          ".local",
          "share",
          "my-agent-dojo",
          "setup",
          "backups",
          "backup-2026-11-27T00-00-00-000Z-deadbeef",
        ),
        outsideTarget,
      );
      return baseEnv;
    },
    expected: "declined",
  },
];

describe("backup path link safety and read-back confirmation (issue 15)", () => {
  test.each(linkedComponentCases)(
    "linked backup component: $label",
    ({ setup, expected }) => {
      const root = testFolder("backup-link-safety-");
      try {
        const { home, stateHome, env: baseEnv } = makeBackupTestFixture(root);
        seedConflictingDotfiles(home);
        const outsideTarget = join(root, "outside-target");
        mkdirSync(outsideTarget, { recursive: true });
        const env = setup(home, outsideTarget, baseEnv);

        const defaultBackupsRoot = join(
          home,
          ".local",
          "share",
          "my-agent-dojo",
          "setup",
          "backups",
        );

        if (expected === "fallback") {
          const planned = runSetupCli(
            ["plan", "--profile", "shell", "--json"],
            env,
          );
          expect({
            exitCode: planned.exitCode,
            stderr: planned.stderr,
          }).toEqual({
            exitCode: 0,
            stderr: "",
          });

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
          expect(listBackupRuns(defaultBackupsRoot).length).toBe(1);
          expect(readdirSync(outsideTarget)).toEqual([]);
          if (existsSync(join(home, "actual-data"))) {
            expect(readdirSync(join(home, "actual-data"))).toEqual([]);
          }

          const restored = runSetupCli(["restore", "--json"], env);
          expect({
            exitCode: restored.exitCode,
            stderr: restored.stderr,
          }).toEqual({
            exitCode: 0,
            stderr: "",
          });
          expect(readFileSync(join(home, ".zprofile"), "utf8")).toBe(
            zprofileContent,
          );
          expect(readdirSync(outsideTarget)).toEqual([]);
          return;
        }

        const beforeHome = captureFingerprint(home);
        const beforeState = captureFingerprint(stateHome);

        const planned = runSetupCli(
          ["plan", "--profile", "shell", "--json"],
          env,
        );
        expect(planned.exitCode).toBe(3);
        expect(planned.parsed).toMatchObject({
          result: {
            commandIdentity: "setup.plan",
            causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
          },
        });
        expect(readdirSync(outsideTarget)).toEqual([]);

        const installed = runSetupCli(
          ["install", "--profile", "shell", "--backup", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(3);
        expect(installed.parsed).toMatchObject({
          result: {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
          },
        });
        expect(readdirSync(outsideTarget)).toEqual([]);

        const restored = runSetupCli(["restore", "--json"], env);
        expect(restored.exitCode).toBe(3);
        expect(restored.parsed).toMatchObject({
          result: {
            commandIdentity: "setup.restore",
            causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
          },
        });
        expect(readdirSync(outsideTarget)).toEqual([]);

        expect(
          compareFingerprints(beforeHome, captureFingerprint(home)).equal,
        ).toBe(true);
        expect(
          compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
        ).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("failed backup read-back stops before links.apply so ~/.zprofile and ~/.gitconfig are not replaced and originals remain safe", () => {
    const root = testFolder("backup-readback-fail-");
    try {
      const { home, env } = makeBackupTestFixture(root);
      const { zprofilePath, gitconfigPath } = seedConflictingDotfiles(home);

      const spawnEnv: Record<string, string | undefined> = {
        ...process.env,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        ...env,
        BACKUP_CORRUPT_LEDGER: "1",
      };
      delete spawnEnv.XDG_DATA_HOME;

      const child = Bun.spawnSync(
        [process.execPath, "run", backupCrashWorkerPath],
        {
          cwd: repoRoot,
          env: spawnEnv,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 20_000,
        },
      );
      const stdout = child.stdout.toString();
      const parsed: unknown = stdout.trim().startsWith("{")
        ? JSON.parse(stdout)
        : null;

      expect(child.exitCode).toBe(3);
      expect(parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
        },
      });

      expect(
        lstatSync(zprofilePath, { throwIfNoEntry: false }),
      ).toBeUndefined();
      expect(
        lstatSync(gitconfigPath, { throwIfNoEntry: false }),
      ).toBeUndefined();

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
      const runDir = join(backupsRoot, runs[0] ?? "");
      const backedZprofile = join(runDir, ".zprofile");
      const backedGitconfig = join(runDir, ".gitconfig");

      expect(readFileSync(backedZprofile, "utf8")).toBe(zprofileContent);
      expect(lstatSync(backedZprofile).mode & 0o777).toBe(0o600);
      expect(readFileSync(backedGitconfig, "utf8")).toBe(gitconfigContent);
      expect(lstatSync(backedGitconfig).mode & 0o777).toBe(0o644);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("conflicting regular file under a linked ancestor directory is excluded from plan backups and refused by install --backup with nothing moved", () => {
    const root = testFolder("backup-linked-ancestor-");
    try {
      const { home, stateHome, env } = makeBackupTestFixture(root);
      const outsideVscodeUser = join(root, "outside-vscode-user");
      mkdirSync(outsideVscodeUser, { recursive: true });
      const originalContent = '{"editor.tabSize": 4}\n';
      const outsideSettingsFile = join(outsideVscodeUser, "settings.json");
      writeFileSync(outsideSettingsFile, originalContent, { mode: 0o640 });
      chmodSync(outsideSettingsFile, 0o640);
      mkdirSync(join(home, "Library", "Application Support", "Code"), {
        recursive: true,
      });
      symlinkSync(
        outsideVscodeUser,
        join(home, "Library", "Application Support", "Code", "User"),
      );

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const beforeOutside = captureFingerprint(outsideVscodeUser);

      const planned = runSetupCli(
        ["plan", "--profile", "desktop", "--json"],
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
            backups: [],
          },
        },
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--backup", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
        },
      });

      expect(lstatSync(outsideSettingsFile).isFile()).toBe(true);
      expect(lstatSync(outsideSettingsFile).isSymbolicLink()).toBe(false);
      expect(readFileSync(outsideSettingsFile, "utf8")).toBe(originalContent);
      expect(lstatSync(outsideSettingsFile).mode & 0o777).toBe(0o640);
      expect(
        listBackupRuns(
          join(home, ".local", "share", "my-agent-dojo", "setup", "backups"),
        ),
      ).toEqual([]);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(
          beforeOutside,
          captureFingerprint(outsideVscodeUser),
        ).equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
