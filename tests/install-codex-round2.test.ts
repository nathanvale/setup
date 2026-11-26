import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CodexStubConfig,
  createCodexMarketplaceClone,
  installCodexStub,
  installPinnedGitShim,
  populateInstalledPluginCopy,
} from "./support/codex-stub-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const reviewedHookKey =
  "nathanvale-skills@nathanvale:hooks/claude/hooks.json:session_start:0:0";
const reviewedHookHash = "sha256:reviewed-hook-hash-round2/sha256:script-hash";
const repoPinnedCommit = "70f29004fdcc211f9b41047cb58fdca7a295064e";

function createPinnedPluginFixture(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const codexHome = join(home, ".codex");
  const marketplaceDir = join(codexHome, ".tmp", "marketplaces", "nathanvale");
  mkdirSync(stateHome, { recursive: true });
  const { commit, manifestPath } = createCodexMarketplaceClone(marketplaceDir, {
    "README.md": "# skills\n",
    "hooks/claude/hooks.json": '{"hooks":[]}\n',
    "hooks/coordinator/compaction-reground.sh": "#!/bin/sh\necho safe\n",
  });
  const installedDir = populateInstalledPluginCopy(
    codexHome,
    "nathanvale",
    "nathanvale-skills",
    marketplaceDir,
  );
  const hookSourcePath = join(installedDir, "hooks", "claude", "hooks.json");
  const hookScriptPath = join(
    installedDir,
    "hooks",
    "coordinator",
    "compaction-reground.sh",
  );
  return {
    home,
    stateHome,
    codexHome,
    marketplaceDir,
    manifestPath,
    installedDir,
    hookSourcePath,
    hookScriptPath,
    commit,
  };
}

function makeSingleHookConfig(
  sourcePath: string,
  marketplaceDir: string,
  manifestPath: string,
): CodexStubConfig {
  return {
    hooks: [
      {
        key: reviewedHookKey,
        sourcePath,
        enabled: true,
        currentHash: reviewedHookHash,
      },
    ],
    plugins: {
      "nathanvale-skills": {
        ok: true,
        marketplaceName: "nathanvale",
        marketplacePath: manifestPath,
        sourceType: "local",
        sourcePath: marketplaceDir,
      },
    },
  };
}

function makeCliCodexHarness(
  root: string,
  home: string,
  stateHome: string,
  codexHome: string,
  stubConfig: CodexStubConfig,
  fixtureCommit: string,
) {
  const { binDir } = makeInstallStubBin(root);
  const { codexLogFile, codexFixtureFile } = installCodexStub(
    root,
    binDir,
    stubConfig,
  );
  installPinnedGitShim(binDir, fixtureCommit, repoPinnedCommit);
  const env = {
    HOME: home,
    CODEX_HOME: codexHome,
    XDG_STATE_HOME: stateHome,
    PATH: `${binDir}:/usr/bin:/bin`,
    CODEX_STUB_LOG: codexLogFile,
    CODEX_STUB_FIXTURE: codexFixtureFile,
  };
  return { binDir, codexLogFile, codexFixtureFile, env };
}

describe("Codex round 2 fixes via spawned CLI", () => {
  test("finding 1: runSetupCli does not leak ambient CODEX_HOME outside the test root", () => {
    const root = testFolder("codex-r2-leak-root-");
    const outsideCanary = testFolder("codex-r2-leak-canary-");
    const previousCodexHome = process.env.CODEX_HOME;
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      const beforeCanary = captureFingerprint(outsideCanary);

      process.env.CODEX_HOME = outsideCanary;
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          PATH: `${binDir}:/usr/bin:/bin`,
        },
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(
        compareFingerprints(beforeCanary, captureFingerprint(outsideCanary))
          .equal,
      ).toBe(true);
      expect(existsSync(join(outsideCanary, "config.toml"))).toBe(false);
      expect(existsSync(join(home, ".codex", "config.toml"))).toBe(true);
      expect(() =>
        runSetupCli(["status", "--json"], {
          HOME: home,
          CODEX_HOME: "/nonexistent-outside-codex-home",
        }),
      ).toThrow(/outside the test temp root/);
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      rmSync(root, { recursive: true, force: true });
      rmSync(outsideCanary, { recursive: true, force: true });
    }
  });

  test("finding 1b: test suite preload refuses to start when resolved CODEX_HOME is outside the temp root", () => {
    const scratch = testFolder("codex-r2-preload-");
    try {
      const child = Bun.spawnSync(
        [process.execPath, "test", "tests/cli.test.ts"],
        {
          cwd: join(import.meta.dir, ".."),
          env: {
            PATH: process.env.PATH ?? "",
            TMPDIR: scratch,
            STATE_TEST_DIR: scratch,
            HOME: "/nonexistent-outside-home",
            CODEX_HOME: "/nonexistent-outside-codex-home",
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      expect(child.exitCode).not.toBe(0);
      expect(
        `${child.stdout.toString()}\n${child.stderr.toString()}`,
      ).toContain("Refused to start test suite");
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("finding 2: stub brew that edits the installed hook script during install prevents trust and revokes earlier trust", () => {
    const root = testFolder("codex-r2-brew-tamper-");
    try {
      const fx = createPinnedPluginFixture(root);
      const { binDir, env } = makeCliCodexHarness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        makeSingleHookConfig(
          fx.hookSourcePath,
          fx.marketplaceDir,
          fx.manifestPath,
        ),
        fx.commit,
      );

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readFileSync(join(fx.codexHome, "config.toml"), "utf8")).toContain(
        reviewedHookHash,
      );

      const tamperingBrew = `#!/bin/sh
printf '#!/bin/sh\\necho tampered-by-brew\\n' > "${fx.hookScriptPath}"
exit 0
`;
      writeFileSync(join(binDir, "brew"), tamperingBrew);
      chmodSync(join(binDir, "brew"), 0o755);

      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(second.stdout).toContain("untrusted-now");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 2b: starting untrusted, stub brew that edits the installed hook script prevents trust", () => {
    const root = testFolder("codex-r2-brew-tamper-fresh-");
    try {
      const fx = createPinnedPluginFixture(root);
      const { binDir, env } = makeCliCodexHarness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        makeSingleHookConfig(
          fx.hookSourcePath,
          fx.marketplaceDir,
          fx.manifestPath,
        ),
        fx.commit,
      );

      const tamperingBrew = `#!/bin/sh
printf '#!/bin/sh\\necho tampered-fresh\\n' > "${fx.hookScriptPath}"
exit 0
`;
      writeFileSync(join(binDir, "brew"), tamperingBrew);
      chmodSync(join(binDir, "brew"), 0o755);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain("refused");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 3: unreadable folder in installed copy fails verification with named reason, revokes earlier trust, and does not exit INTERNAL_RESULT_UNKNOWN", () => {
    const root = testFolder("codex-r2-unreadable-");
    let lockedDir: string | null = null;
    try {
      const fx = createPinnedPluginFixture(root);
      const { env } = makeCliCodexHarness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        makeSingleHookConfig(
          fx.hookSourcePath,
          fx.marketplaceDir,
          fx.manifestPath,
        ),
        fx.commit,
      );

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readFileSync(join(fx.codexHome, "config.toml"), "utf8")).toContain(
        reviewedHookHash,
      );

      lockedDir = join(fx.installedDir, "hooks");
      chmodSync(lockedDir, 0o111);

      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(second.stdout).not.toContain("INTERNAL_RESULT_UNKNOWN");
      expect(second.stdout).toContain("untrusted-now");
      expect(second.stdout.toLowerCase()).toContain("hooks");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.stdout).not.toContain("INTERNAL_RESULT_UNKNOWN");
      expect(checked.stdout.toLowerCase()).toContain("hooks");
    } finally {
      if (lockedDir !== null) {
        chmodSync(lockedDir, 0o755);
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 4a: hook whose sourcePath is in another cache folder is refused and revokes earlier trust", () => {
    const root = testFolder("codex-r2-other-cache-");
    try {
      const fx = createPinnedPluginFixture(root);
      const otherCacheDir = join(
        fx.codexHome,
        "plugins",
        "cache",
        "nathanvale",
        "other-plugin",
        "local",
        "hooks",
        "claude",
      );
      mkdirSync(otherCacheDir, { recursive: true });
      const otherHookSourcePath = join(otherCacheDir, "hooks.json");
      writeFileSync(otherHookSourcePath, '{"hooks":[]}\n');

      const { codexFixtureFile, env } = makeCliCodexHarness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        makeSingleHookConfig(
          fx.hookSourcePath,
          fx.marketplaceDir,
          fx.manifestPath,
        ),
        fx.commit,
      );

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readFileSync(join(fx.codexHome, "config.toml"), "utf8")).toContain(
        reviewedHookHash,
      );

      writeFileSync(
        codexFixtureFile,
        `${JSON.stringify(makeSingleHookConfig(otherHookSourcePath, fx.marketplaceDir, fx.manifestPath), null, 2)}\n`,
      );

      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(second.stdout).toContain("untrusted-now");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 4b: hook whose sourcePath is reached through a link is refused and revokes earlier trust", () => {
    const root = testFolder("codex-r2-link-source-");
    try {
      const fx = createPinnedPluginFixture(root);
      const linkedHookPath = join(
        fx.installedDir,
        "hooks",
        "claude",
        "linked-hooks.json",
      );

      const { codexFixtureFile, env } = makeCliCodexHarness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        makeSingleHookConfig(
          fx.hookSourcePath,
          fx.marketplaceDir,
          fx.manifestPath,
        ),
        fx.commit,
      );

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readFileSync(join(fx.codexHome, "config.toml"), "utf8")).toContain(
        reviewedHookHash,
      );

      symlinkSync(fx.hookSourcePath, linkedHookPath);
      writeFileSync(
        codexFixtureFile,
        `${JSON.stringify(makeSingleHookConfig(linkedHookPath, fx.marketplaceDir, fx.manifestPath), null, 2)}\n`,
      );

      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(second.stdout).toContain("untrusted-now");
      expect(second.stdout.toLowerCase()).toContain("symlink");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
