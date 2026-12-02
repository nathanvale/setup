import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  listBackupRuns,
  makeBackupTestFixture,
} from "./support/backup-fixture.ts";
import {
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const ghConfigContent = 'git_protocol: https\nversion: "1"\n';
const ghHostsContent =
  "github.com:\n    git_protocol: https\n    user: octocat\n";

function seedGhLoginFiles(home: string): {
  readonly ghConfigPath: string;
  readonly ghHostsPath: string;
} {
  const ghDir = join(home, ".config", "gh");
  mkdirSync(ghDir, { recursive: true });
  const ghConfigPath = join(ghDir, "config.yml");
  const ghHostsPath = join(ghDir, "hosts.yml");
  writeFileSync(ghConfigPath, ghConfigContent);
  writeFileSync(ghHostsPath, ghHostsContent);
  return { ghConfigPath, ghHostsPath };
}

describe("new Mac gh config conflict handling (#22)", () => {
  test("setup install --profile desktop --backup moves existing ~/.config/gh/config.yml into backup, links setup copy, leaves hosts.yml untouched, and check passes", () => {
    const root = testFolder("install-desktop-gh-backup-");
    try {
      const { home, env } = makeBackupTestFixture(root);
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const { ghConfigPath, ghHostsPath } = seedGhLoginFiles(home);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--backup", "--json"],
        env,
      );

      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(installed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "success",
          causeCode: "SUCCESS_COMPLETED",
        },
      });

      expect(lstatSync(ghConfigPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(ghConfigPath)).toBe(
        join(repoRoot, "config", "gh", "config.yml"),
      );
      expect(lstatSync(ghHostsPath).isFile()).toBe(true);
      expect(lstatSync(ghHostsPath).isSymbolicLink()).toBe(false);
      expect(readFileSync(ghHostsPath, "utf8")).toBe(ghHostsContent);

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
      const backedGhConfig = join(
        backupsRoot,
        runName,
        ".config",
        "gh",
        "config.yml",
      );
      expect(readFileSync(backedGhConfig, "utf8")).toBe(ghConfigContent);

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: checked.exitCode, stderr: checked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(checked.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.check",
          outcome: "success",
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("setup install --profile desktop without --backup refuses existing ~/.config/gh/config.yml with DOMAIN_SETUP_INSTALL_CONFLICT", () => {
    const root = testFolder("install-desktop-gh-conflict-");
    try {
      const { home, env } = makeBackupTestFixture(root);
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const { ghConfigPath } = seedGhLoginFiles(home);

      const refused = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );

      expect({ exitCode: refused.exitCode, stderr: refused.stderr }).toEqual({
        exitCode: 3,
        stderr: "",
      });
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "refused",
          causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
          data: {
            conflicts: [ghConfigPath],
          },
        },
      });
      expect(lstatSync(ghConfigPath).isFile()).toBe(true);
      expect(lstatSync(ghConfigPath).isSymbolicLink()).toBe(false);
      expect(readFileSync(ghConfigPath, "utf8")).toBe(ghConfigContent);

      const backupsRoot = join(
        home,
        ".local",
        "share",
        "my-agent-dojo",
        "setup",
        "backups",
      );
      expect(listBackupRuns(backupsRoot)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
