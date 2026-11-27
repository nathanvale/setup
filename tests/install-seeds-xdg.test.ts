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
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  type CliRun,
  makeInstallStubBin,
  readStubCalls,
  runSetupCli,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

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

describe("XDG data folder seeding and parent directory modes (MAG-227)", () => {
  test("preserves existing ~/.local/share mode 0755 when copying SuperWhisper", () => {
    const root = testFolder("seeds-existing-parent-mode-");
    try {
      const { home, env } = makeFixtureEnv(root);
      const localDir = join(home, ".local");
      const shareDir = join(localDir, "share");
      mkdirSync(shareDir, { recursive: true, mode: 0o755 });
      chmodSync(localDir, 0o755);
      chmodSync(shareDir, 0o755);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      expect(
        existsSync(join(shareDir, "superwhisper", "settings", "settings.json")),
      ).toBe(true);
      expect(lstatSync(localDir).mode & 0o777).toBe(0o755);
      expect(lstatSync(shareDir).mode & 0o777).toBe(0o755);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("uses absolute XDG_DATA_HOME inside HOME and reports the resolved path across plan, install, and check", () => {
    const root = testFolder("seeds-xdg-abs-inside-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const dataHome = join(home, "data");
      const destDir = join(dataHome, "superwhisper");
      const xdgEnv = { ...env, XDG_DATA_HOME: dataHome };

      const planned = runWithoutMutation(
        ["plan", "--profile", "desktop", "--json"],
        home,
        stateHome,
        xdgEnv,
      );
      expect(planned.exitCode).toBe(0);
      expect(planned.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.plan",
          data: {
            seeds: [
              {
                destination: destDir,
                source: "config/superwhisper",
                status: "missing",
              },
            ],
          },
        },
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        xdgEnv,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            seeds: [
              {
                destination: destDir,
                source: "config/superwhisper",
                status: "created",
                changed: true,
              },
            ],
          },
        },
      });
      expect(existsSync(join(destDir, "settings", "settings.json"))).toBe(true);
      expect(lstatSync(dataHome).mode & 0o777).toBe(0o700);

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        xdgEnv,
      );
      expect(checked.exitCode).toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.check",
          data: {
            seeds: [
              {
                destination: destDir,
                source: "config/superwhisper",
                status: "present",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("ignores relative XDG_DATA_HOME and falls back to ~/.local/share/superwhisper", () => {
    const root = testFolder("seeds-xdg-relative-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const destDir = join(home, ".local", "share", "superwhisper");
      const xdgEnv = { ...env, XDG_DATA_HOME: "relative/path" };

      const planned = runWithoutMutation(
        ["plan", "--profile", "desktop", "--json"],
        home,
        stateHome,
        xdgEnv,
      );
      expect(planned.exitCode).toBe(0);
      expect(planned.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.plan",
          data: {
            seeds: [
              {
                destination: destDir,
                source: "config/superwhisper",
                status: "missing",
              },
            ],
          },
        },
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        xdgEnv,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(existsSync(join(destDir, "settings", "settings.json"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses absolute XDG_DATA_HOME outside HOME at plan, check, and install, naming the destination before any change", () => {
    const root = testFolder("seeds-xdg-outside-");
    try {
      const { home, stateHome, logFile, env } = makeFixtureEnv(root);
      const outsideData = join(root, "outside-data");
      const outsideDest = join(outsideData, "superwhisper");
      const xdgEnv = { ...env, XDG_DATA_HOME: outsideData };

      for (const subcommand of ["plan", "check", "install"] as const) {
        const ran = runWithoutMutation(
          [subcommand, "--profile", "desktop", "--json"],
          home,
          stateHome,
          xdgEnv,
        );
        expect(ran.exitCode).toBe(3);
        expect(ran.parsed).toMatchObject({
          result: {
            commandIdentity: `setup.${subcommand}`,
            causeCode: "DOMAIN_PRECONDITION_UNMET",
          },
        });
        const message: unknown = Reflect.get(Object(ran.parsed), "message");
        expect(typeof message).toBe("string");
        expect(String(message)).toContain("$XDG_DATA_HOME/superwhisper");
        expect(String(message)).toContain(outsideDest);
        expect(existsSync(outsideData)).toBe(false);
        expect(readStubCalls(logFile)).toEqual([]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("leaves an existing ~/Documents/superwhisper untouched and does not report it as the seed", () => {
    const root = testFolder("seeds-legacy-documents-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const legacyDir = join(home, "Documents", "superwhisper");
      mkdirSync(legacyDir, { recursive: true });
      const legacyFile = join(legacyDir, "legacy.txt");
      writeFileSync(legacyFile, "keep legacy\n", "utf8");
      const xdgDest = join(home, ".local", "share", "superwhisper");

      const planned = runWithoutMutation(
        ["plan", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(planned.exitCode).toBe(0);
      expect(planned.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.plan",
          data: {
            seeds: [
              {
                destination: xdgDest,
                source: "config/superwhisper",
                status: "missing",
              },
            ],
          },
        },
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);
      expect(installed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            seeds: [
              {
                destination: xdgDest,
                source: "config/superwhisper",
                status: "created",
                changed: true,
              },
            ],
          },
        },
      });
      expect(readdirSync(legacyDir)).toEqual(["legacy.txt"]);
      expect(readFileSync(legacyFile, "utf8")).toBe("keep legacy\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
