import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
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
  writeDoneLayerCutoverLedger,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

const superwhisperFiles = [
  "modes/local.json",
  "modes/message.json",
  "modes/system-meeting.json",
  "settings/settings.json",
] as const;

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

function collectRelativeFiles(rootDir: string, currentDir = rootDir): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      found.push(...collectRelativeFiles(rootDir, fullPath));
    } else {
      found.push(fullPath.slice(rootDir.length + 1));
    }
  }
  return found.sort();
}

describe("copy-when-missing seeds (MAG-227)", () => {
  test("link map no longer lists ~/Documents/superwhisper", () => {
    const raw: unknown = JSON.parse(
      readFileSync(join(repoRoot, "config", "links.json"), "utf8"),
    );
    expect(typeof raw).toBe("object");
    expect(raw).not.toBeNull();
    const links: unknown = Reflect.get(Object(raw), "links");
    expect(Array.isArray(links)).toBe(true);
    const destinations: unknown[] = [];
    if (Array.isArray(links)) {
      for (const entry of links) {
        destinations.push(Reflect.get(Object(entry), "destination"));
      }
    }
    expect(destinations).not.toContain("~/Documents/superwhisper");
  });

  test("install --profile desktop copies SuperWhisper into ~/.local/share/superwhisper with 0700 missing parents, check passes after app edits, second install leaves edits untouched, and repo starter copy stays clean", () => {
    const root = testFolder("seeds-desktop-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const destDir = join(home, ".local", "share", "superwhisper");

      const planned = runWithoutMutation(
        ["plan", "--profile", "desktop", "--json"],
        home,
        stateHome,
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
            steps: [
              "brew bundle",
              "mise install",
              "link-map",
              "seeds",
              "pointers",
              "owned-keys",
              "codex-marketplaces",
              "instruction-repos",
              "app-repos",
            ],
          },
        },
      });
      expect(seedResultsOf(planned.parsed)).toContainEqual({
        destination: destDir,
        source: "config/superwhisper",
        status: "missing",
      });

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
        destination: destDir,
        source: "config/superwhisper",
        status: "created",
        changed: true,
      });

      expect(lstatSync(join(home, ".local")).mode & 0o777).toBe(0o700);
      expect(lstatSync(join(home, ".local", "share")).mode & 0o777).toBe(0o700);

      const sourceDir = join(repoRoot, "config", "superwhisper");
      const destStat = lstatSync(destDir);
      expect(destStat.isDirectory()).toBe(true);
      expect(destStat.isSymbolicLink()).toBe(false);
      expect(destStat.mode & 0o777).toBe(lstatSync(sourceDir).mode & 0o777);
      expect(collectRelativeFiles(destDir)).toEqual(
        collectRelativeFiles(sourceDir),
      );

      for (const rel of superwhisperFiles) {
        const destFile = join(destDir, rel);
        const sourceFile = join(sourceDir, rel);
        const fileStat = lstatSync(destFile);
        const sourceStat = lstatSync(sourceFile);
        expect(fileStat.isFile()).toBe(true);
        expect(fileStat.isSymbolicLink()).toBe(false);
        expect(fileStat.ino).not.toBe(sourceStat.ino);
        expect(fileStat.mode & 0o777).toBe(sourceStat.mode & 0o777);
        expect(readFileSync(destFile).equals(readFileSync(sourceFile))).toBe(
          true,
        );
      }

      const repoSettingsBefore = readFileSync(
        join(sourceDir, "settings", "settings.json"),
      );
      const editedContent = '{"editedByApp":true}\n';
      const liveSettingsPath = join(destDir, "settings", "settings.json");
      writeFileSync(liveSettingsPath, editedContent, "utf8");

      expect(
        readFileSync(join(sourceDir, "settings", "settings.json")).equals(
          repoSettingsBefore,
        ),
      ).toBe(true);

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect({ exitCode: checked.exitCode, stderr: checked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(checked.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.check",
          causeCode: "SUCCESS_UNCHANGED",
        },
      });
      expect(seedResultsOf(checked.parsed)).toContainEqual({
        destination: destDir,
        source: "config/superwhisper",
        status: "present",
      });

      const secondInstall = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: secondInstall.exitCode,
        stderr: secondInstall.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(secondInstall.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            changedCount: 0,
          },
        },
      });
      expect(seedResultsOf(secondInstall.parsed)).toContainEqual({
        destination: destDir,
        source: "config/superwhisper",
        status: "present",
        changed: false,
      });
      expect(readFileSync(liveSettingsPath, "utf8")).toBe(editedContent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("existing ~/.local/share/superwhisper with different content is left untouched and reported present", () => {
    const root = testFolder("seeds-existing-");
    try {
      const { home, env } = makeFixtureEnv(root);
      const existingDir = join(home, ".local", "share", "superwhisper");
      mkdirSync(existingDir, { recursive: true });
      const customFile = join(existingDir, "custom.json");
      writeFileSync(customFile, '{"mine":1}\n', "utf8");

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
        destination: existingDir,
        source: "config/superwhisper",
        status: "present",
        changed: false,
      });
      expect(collectRelativeFiles(existingDir)).toEqual(["custom.json"]);
      expect(readFileSync(customFile, "utf8")).toBe('{"mine":1}\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses when ~/.local/share/superwhisper is a symlink and leaves everything unchanged", () => {
    const root = testFolder("seeds-leaf-link-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const destDir = join(home, ".local", "share", "superwhisper");
      const externalTarget = join(home, "external-superwhisper");
      mkdirSync(externalTarget, { recursive: true });
      writeFileSync(join(externalTarget, "keep.txt"), "keep\n", "utf8");
      mkdirSync(join(home, ".local", "share"), { recursive: true });
      symlinkSync(externalTarget, destDir);
      writeDoneLayerCutoverLedger(stateHome, home);

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_SEED_LINKED",
        },
      });

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
        },
      });
      expect(seedResultsOf(checked.parsed)).toContainEqual({
        destination: destDir,
        source: "config/superwhisper",
        status: "linked",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses when ~/.local/share ancestor is a symlink and leaves everything unchanged", () => {
    const root = testFolder("seeds-ancestor-link-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const destDir = join(home, ".local", "share", "superwhisper");
      const externalShare = join(home, "external-share");
      mkdirSync(externalShare, { recursive: true });
      mkdirSync(join(home, ".local"), { recursive: true });
      symlinkSync(externalShare, join(home, ".local", "share"));
      writeDoneLayerCutoverLedger(stateHome, home);

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_SEED_LINKED",
        },
      });

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
        },
      });
      expect(seedResultsOf(checked.parsed)).toContainEqual({
        destination: destDir,
        source: "config/superwhisper",
        status: "linked",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install --profile shell does not copy SuperWhisper", () => {
    const root = testFolder("seeds-shell-");
    try {
      const { home, env } = makeFixtureEnv(root);
      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(existsSync(join(home, ".local", "share", "superwhisper"))).toBe(
        false,
      );
      expect(existsSync(join(home, "Documents", "superwhisper"))).toBe(false);
      expect(installed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            seeds: [
              {
                destination: join(home, ".config", "qmd", "index.yml"),
                source: "config/qmd/index.yml",
                status: "created",
                changed: true,
              },
            ],
          },
        },
      });
      expect(
        existsSync(
          join(home, ".local", "state", "gogcli", "config", "config.json"),
        ),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
