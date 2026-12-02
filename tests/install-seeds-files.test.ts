import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  type CliRun,
  makeInstallStubBin,
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
  seedResultsOf,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function runWithoutMutation(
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

function makeFixtureEnv(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  seedPointerTargets(home);
  seedAppRepoCommands(home);
  const { binDir } = makeInstallStubBin(root);
  return {
    home,
    stateHome,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}

describe("file seeds for qmd and gogcli", () => {
  test("install --profile desktop seeds qmd and gogcli configs byte-for-byte, preserves edits across reinstall, and check reports present with no drift before and after edits", () => {
    const root = testFolder("seeds-qmd-gogcli-desktop-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const qmdSource = join(repoRoot, "config", "qmd", "index.yml");
      const gogSource = join(repoRoot, "config", "gogcli", "config.json");
      const qmdDest = join(home, ".config", "qmd", "index.yml");
      const gogDest = join(
        home,
        ".local",
        "state",
        "gogcli",
        "config",
        "config.json",
      );

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
        },
      });
      expect(seedResultsOf(installed.parsed)).toContainEqual({
        destination: qmdDest,
        source: "config/qmd/index.yml",
        status: "created",
        changed: true,
      });
      expect(seedResultsOf(installed.parsed)).toContainEqual({
        destination: gogDest,
        source: "config/gogcli/config.json",
        status: "created",
        changed: true,
      });

      const qmdExpected = readFileSync(qmdSource);
      const gogExpected = readFileSync(gogSource);
      for (const [dest, source, expected] of [
        [qmdDest, qmdSource, qmdExpected],
        [gogDest, gogSource, gogExpected],
      ] as const) {
        const destStat = lstatSync(dest);
        const sourceStat = lstatSync(source);
        expect(destStat.isFile()).toBe(true);
        expect(destStat.isSymbolicLink()).toBe(false);
        expect(destStat.ino).not.toBe(sourceStat.ino);
        expect(readFileSync(dest).equals(expected)).toBe(true);
      }

      const checkedBeforeEdit = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect({
        exitCode: checkedBeforeEdit.exitCode,
        stderr: checkedBeforeEdit.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(checkedBeforeEdit.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.check",
          causeCode: "SUCCESS_UNCHANGED",
        },
      });
      expect(seedResultsOf(checkedBeforeEdit.parsed)).toContainEqual({
        destination: qmdDest,
        source: "config/qmd/index.yml",
        status: "present",
      });
      expect(seedResultsOf(checkedBeforeEdit.parsed)).toContainEqual({
        destination: gogDest,
        source: "config/gogcli/config.json",
        status: "present",
      });

      const editedQmd = "collections:\n  notes:\n    path: ~/notes\n";
      const editedGog = '{"client_domains":{"example.org":"custom"}}\n';
      writeFileSync(qmdDest, editedQmd, "utf8");
      writeFileSync(gogDest, editedGog, "utf8");

      const checkedAfterEdit = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect({
        exitCode: checkedAfterEdit.exitCode,
        stderr: checkedAfterEdit.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(checkedAfterEdit.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.check",
          causeCode: "SUCCESS_UNCHANGED",
        },
      });
      expect(seedResultsOf(checkedAfterEdit.parsed)).toContainEqual({
        destination: qmdDest,
        source: "config/qmd/index.yml",
        status: "present",
      });
      expect(seedResultsOf(checkedAfterEdit.parsed)).toContainEqual({
        destination: gogDest,
        source: "config/gogcli/config.json",
        status: "present",
      });

      const reinstalled = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: reinstalled.exitCode,
        stderr: reinstalled.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(reinstalled.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            changedCount: 0,
          },
        },
      });
      expect(seedResultsOf(reinstalled.parsed)).toContainEqual({
        destination: qmdDest,
        source: "config/qmd/index.yml",
        status: "present",
        changed: false,
      });
      expect(seedResultsOf(reinstalled.parsed)).toContainEqual({
        destination: gogDest,
        source: "config/gogcli/config.json",
        status: "present",
        changed: false,
      });

      expect(readFileSync(qmdDest, "utf8")).toBe(editedQmd);
      expect(readFileSync(gogDest, "utf8")).toBe(editedGog);
      expect(readFileSync(qmdSource).equals(qmdExpected)).toBe(true);
      expect(readFileSync(gogSource).equals(gogExpected)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install --profile shell seeds qmd byte-for-byte and skips gogcli, while plan --profile server includes both", () => {
    const root = testFolder("seeds-qmd-gogcli-profiles-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const qmdSource = join(repoRoot, "config", "qmd", "index.yml");
      const qmdDest = join(home, ".config", "qmd", "index.yml");
      const gogDest = join(
        home,
        ".local",
        "state",
        "gogcli",
        "config",
        "config.json",
      );

      const installedShell = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: installedShell.exitCode,
        stderr: installedShell.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(lstatSync(qmdDest).isFile()).toBe(true);
      expect(lstatSync(qmdDest).isSymbolicLink()).toBe(false);
      expect(readFileSync(qmdDest).equals(readFileSync(qmdSource))).toBe(true);
      expect(existsSync(gogDest)).toBe(false);

      const plannedServer = runWithoutMutation(
        ["plan", "--profile", "server", "--json"],
        home,
        stateHome,
        env,
      );
      expect({
        exitCode: plannedServer.exitCode,
        stderr: plannedServer.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(plannedServer.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.plan",
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            seeds: [
              {
                destination: qmdDest,
                source: "config/qmd/index.yml",
                status: "present",
              },
              {
                destination: gogDest,
                source: "config/gogcli/config.json",
                status: "missing",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
