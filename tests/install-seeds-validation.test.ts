import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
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
  readStubCalls,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function makeFixtureEnv(root: string) {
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

function makeSpawnableSeedFixtureRepo(
  root: string,
  seedsJson: unknown,
): string {
  const fixtureRepo = join(root, "fixture-repo");
  mkdirSync(join(fixtureRepo, "config", "brew"), { recursive: true });
  symlinkSync(
    join(repoRoot, "node_modules"),
    join(fixtureRepo, "node_modules"),
  );
  symlinkSync(
    join(repoRoot, "package.json"),
    join(fixtureRepo, "package.json"),
  );
  cpSync(join(repoRoot, "src"), join(fixtureRepo, "src"), { recursive: true });
  cpSync(join(repoRoot, "pointer"), join(fixtureRepo, "pointer"), {
    recursive: true,
  });
  cpSync(join(repoRoot, "owned-key"), join(fixtureRepo, "owned-key"), {
    recursive: true,
  });
  cpSync(
    join(repoRoot, "config", "superwhisper"),
    join(fixtureRepo, "config", "superwhisper"),
    { recursive: true },
  );
  writeFileSync(
    join(fixtureRepo, "config", "links.json"),
    JSON.stringify({ version: 1, links: [] }),
  );
  writeFileSync(join(fixtureRepo, "config", "brew", "Brewfile"), "\n");
  writeFileSync(
    join(fixtureRepo, "config", "seeds.json"),
    JSON.stringify(seedsJson, null, 2),
  );
  return fixtureRepo;
}

function runFixtureCli(
  fixtureRepo: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): CliRun {
  const spawnEnv: Record<string, string | undefined> = {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...env,
  };
  if (!Object.hasOwn(env, "XDG_DATA_HOME")) {
    delete spawnEnv.XDG_DATA_HOME;
  }
  const child = Bun.spawnSync(
    [process.execPath, "run", join(fixtureRepo, "src/cli.ts"), ...argv],
    {
      cwd: fixtureRepo,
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
  return {
    exitCode: child.exitCode,
    stdout,
    stderr: child.stderr.toString(),
    parsed,
  };
}

describe("seed path validation when seeds.json is read (MAG-227)", () => {
  test.each([
    {
      label: "relative parent escape ~/../escaped",
      makeDestination: (_root: string) => "~/../escaped",
      expectedEscapedPath: (root: string) => join(root, "escaped"),
    },
    {
      label: "absolute path outside HOME",
      makeDestination: (root: string) => join(root, "outside-abs"),
      expectedEscapedPath: (root: string) => join(root, "outside-abs"),
    },
    {
      label: "HOME root itself (~)",
      makeDestination: (_root: string) => "~",
      expectedEscapedPath: (root: string) => join(root, "never-created"),
    },
  ])(
    "refuses $label in seeds.json for plan, check, and install with nothing written and no program started",
    ({ makeDestination, expectedEscapedPath }) => {
      const root = testFolder("seeds-escape-dest-");
      try {
        const { home, stateHome, logFile, env } = makeFixtureEnv(root);
        const destination = makeDestination(root);
        const fixtureRepo = makeSpawnableSeedFixtureRepo(root, {
          version: 1,
          seeds: [
            {
              profiles: ["desktop"],
              destination,
              source: "config/superwhisper",
            },
          ],
        });

        for (const subcommand of ["plan", "check", "install"] as const) {
          const beforeHome = captureFingerprint(home);
          const beforeState = captureFingerprint(stateHome);
          const ran = runFixtureCli(
            fixtureRepo,
            [subcommand, "--profile", "desktop", "--json"],
            env,
          );
          expect(ran.exitCode).toBe(3);
          expect(ran.parsed).toMatchObject({
            result: {
              commandIdentity: `setup.${subcommand}`,
              causeCode: "DOMAIN_PRECONDITION_UNMET",
            },
          });
          expect(
            compareFingerprints(beforeHome, captureFingerprint(home)).equal,
          ).toBe(true);
          expect(
            compareFingerprints(beforeState, captureFingerprint(stateHome))
              .equal,
          ).toBe(true);
          expect(existsSync(expectedEscapedPath(root))).toBe(false);
          expect(readStubCalls(logFile)).toEqual([]);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test.each([
    {
      label: "missing seed source",
      source: "config/does-not-exist",
      setupRepo: (_fixtureRepo: string, _root: string) => {},
    },
    {
      label: "seed source escaping repository root",
      source: "../outside-source",
      setupRepo: (_fixtureRepo: string, root: string) => {
        writeFileSync(join(root, "outside-source"), "secret\n", "utf8");
      },
    },
    {
      label: "symlink seed source inside repository",
      source: "config/symlink-seed",
      setupRepo: (fixtureRepo: string, root: string) => {
        const target = join(root, "outside-target");
        writeFileSync(target, "secret\n", "utf8");
        symlinkSync(target, join(fixtureRepo, "config", "symlink-seed"));
      },
    },
  ])(
    "refuses $label in seeds.json for plan, check, and install before brew or mise runs",
    ({ source, setupRepo }) => {
      const root = testFolder("seeds-bad-source-");
      try {
        const { home, stateHome, logFile, env } = makeFixtureEnv(root);
        const fixtureRepo = makeSpawnableSeedFixtureRepo(root, {
          version: 1,
          seeds: [
            {
              profiles: ["desktop"],
              destination: "$XDG_DATA_HOME/superwhisper",
              source,
            },
          ],
        });
        setupRepo(fixtureRepo, root);

        for (const subcommand of ["plan", "check", "install"] as const) {
          const beforeHome = captureFingerprint(home);
          const beforeState = captureFingerprint(stateHome);
          const ran = runFixtureCli(
            fixtureRepo,
            [subcommand, "--profile", "desktop", "--json"],
            env,
          );
          expect(ran.exitCode).toBe(3);
          expect(ran.parsed).toMatchObject({
            result: {
              commandIdentity: `setup.${subcommand}`,
              causeCode: "DOMAIN_PRECONDITION_UNMET",
            },
          });
          expect(
            compareFingerprints(beforeHome, captureFingerprint(home)).equal,
          ).toBe(true);
          expect(
            compareFingerprints(beforeState, captureFingerprint(stateHome))
              .equal,
          ).toBe(true);
          expect(readStubCalls(logFile)).toEqual([]);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
