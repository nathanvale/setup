import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { backupCrashWorkerPath } from "./support/backup-crash-worker.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const zprofileContent = 'eval "$(/opt/homebrew/bin/brew shellenv)"\n';
const gitconfigContent = "[user]\n\tname = Ada Lovelace\n";

function setupRecoveryHome(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const { binDir } = makeInstallStubBin(root);
  const zprofilePath = join(home, ".zprofile");
  const gitconfigPath = join(home, ".gitconfig");
  writeFileSync(zprofilePath, zprofileContent, { mode: 0o600 });
  chmodSync(zprofilePath, 0o600);
  writeFileSync(gitconfigPath, gitconfigContent, { mode: 0o644 });
  chmodSync(gitconfigPath, 0o644);
  return {
    home,
    zprofilePath,
    gitconfigPath,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}

function listRunDirs(backupsRoot: string): string[] {
  if (!existsSync(backupsRoot)) return [];
  return readdirSync(backupsRoot)
    .filter((name) => name.startsWith("backup-"))
    .sort();
}

function runCrashWorker(
  env: Readonly<Record<string, string>>,
  stage: "after-planned" | "after-move",
) {
  const spawnEnv: Record<string, string | undefined> = {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...env,
    BACKUP_CRASH_STAGE: stage,
  };
  if (!Object.hasOwn(env, "XDG_DATA_HOME")) {
    delete spawnEnv.XDG_DATA_HOME;
  }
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
  return {
    exitCode: child.exitCode,
    stderr: child.stderr.toString(),
  };
}

describe("setup install --backup XDG and crash recovery (issue 15)", () => {
  test("relative or outside-HOME XDG_DATA_HOME falls back to ~/.local/share/my-agent-dojo/setup/backups", () => {
    for (const mode of ["relative", "outside"] as const) {
      const root = testFolder(`backup-xdg-${mode}-`);
      try {
        const { home, env } = setupRecoveryHome(root);
        const outsideData = join(root, "outside-data");
        const xdgDataHome = mode === "relative" ? "relative/data" : outsideData;
        const xdgEnv = { ...env, XDG_DATA_HOME: xdgDataHome };

        const installed = runSetupCli(
          ["install", "--profile", "shell", "--backup", "--json"],
          xdgEnv,
        );
        expect({
          exitCode: installed.exitCode,
          stderr: installed.stderr,
        }).toEqual({
          exitCode: 0,
          stderr: "",
        });

        const defaultBackupsRoot = join(
          home,
          ".local",
          "share",
          "my-agent-dojo",
          "setup",
          "backups",
        );
        expect(listRunDirs(defaultBackupsRoot).length).toBe(1);
        expect(existsSync(outsideData)).toBe(false);

        const restored = runSetupCli(["restore", "--json"], xdgEnv);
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
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("absolute XDG_DATA_HOME inside HOME stores backups under XDG_DATA_HOME and restore uses that folder", () => {
    const root = testFolder("backup-xdg-inside-");
    try {
      const { home, zprofilePath, env } = setupRecoveryHome(root);
      const customDataHome = join(home, "custom-data");
      const xdgEnv = { ...env, XDG_DATA_HOME: customDataHome };

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        xdgEnv,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const customBackupsRoot = join(
        customDataHome,
        "my-agent-dojo",
        "setup",
        "backups",
      );
      expect(listRunDirs(customBackupsRoot).length).toBe(1);
      expect(lstatSync(customBackupsRoot).mode & 0o777).toBe(0o700);

      const restored = runSetupCli(["restore", "--json"], xdgEnv);
      expect({
        exitCode: restored.exitCode,
        stderr: restored.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readFileSync(zprofilePath, "utf8")).toBe(zprofileContent);
      expect(lstatSync(zprofilePath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(["after-planned", "after-move"] as const)(
    "crash injected %s loses no original and rerun finishes cleanly",
    (stage) => {
      const root = testFolder(`backup-crash-${stage}-`);
      try {
        const { home, zprofilePath, gitconfigPath, env } =
          setupRecoveryHome(root);

        const crashed = runCrashWorker(env, stage);
        expect(crashed.exitCode).toBe(99);
        expect(crashed.stderr).toContain(`CRASHED ${stage}`);

        const backupsRoot = join(
          home,
          ".local",
          "share",
          "my-agent-dojo",
          "setup",
          "backups",
        );
        const runsAfterCrash = listRunDirs(backupsRoot);
        expect(runsAfterCrash.length).toBe(1);
        const runDir = join(backupsRoot, runsAfterCrash[0] ?? "");

        const zprofileSafe =
          (existsSync(zprofilePath) &&
            lstatSync(zprofilePath).isFile() &&
            readFileSync(zprofilePath, "utf8") === zprofileContent) ||
          (existsSync(join(runDir, ".zprofile")) &&
            readFileSync(join(runDir, ".zprofile"), "utf8") ===
              zprofileContent);
        expect(zprofileSafe).toBe(true);

        const gitconfigSafe =
          (existsSync(gitconfigPath) &&
            lstatSync(gitconfigPath).isFile() &&
            readFileSync(gitconfigPath, "utf8") === gitconfigContent) ||
          (existsSync(join(runDir, ".gitconfig")) &&
            readFileSync(join(runDir, ".gitconfig"), "utf8") ===
              gitconfigContent);
        expect(gitconfigSafe).toBe(true);

        const rerun = runSetupCli(
          ["install", "--profile", "shell", "--backup", "--json"],
          env,
        );
        expect({ exitCode: rerun.exitCode, stderr: rerun.stderr }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        expect(lstatSync(zprofilePath).isSymbolicLink()).toBe(true);
        expect(lstatSync(gitconfigPath).isSymbolicLink()).toBe(true);
        expect(listRunDirs(backupsRoot).length).toBe(1);

        const restored = runSetupCli(["restore", "--json"], env);
        expect({
          exitCode: restored.exitCode,
          stderr: restored.stderr,
        }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        expect(readFileSync(zprofilePath, "utf8")).toBe(zprofileContent);
        expect(lstatSync(zprofilePath).mode & 0o777).toBe(0o600);
        expect(readFileSync(gitconfigPath, "utf8")).toBe(gitconfigContent);
        expect(lstatSync(gitconfigPath).mode & 0o777).toBe(0o644);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
