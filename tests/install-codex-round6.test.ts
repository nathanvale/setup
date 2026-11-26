import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CodexStubConfig,
  createCodexMarketplaceClone,
  installCodexStub,
  installPinnedGitShim,
  populateInstalledPluginCopy,
} from "./support/codex-stub-fixture.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const reviewedHookKey =
  "nathanvale-skills@nathanvale:hooks/claude/hooks.json:session_start:0:0";
const reviewedHookHash = "sha256:reviewed-hook-hash-round6";
const repoPinnedCommit = "70f29004fdcc211f9b41047cb58fdca7a295064e";
const trackedSymlinkPath = ".claude/skills/agent-cli-kernel";

function createRound6Fixture(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const codexHome = join(home, ".codex");
  const marketplaceDir = join(codexHome, ".tmp", "marketplaces", "nathanvale");
  mkdirSync(stateHome, { recursive: true });
  const { commit, manifestPath } = createCodexMarketplaceClone(
    marketplaceDir,
    {
      "README.md": "# skills\n",
      "hooks/claude/hooks.json": '{"hooks":[]}\n',
    },
    ".claude-plugin/marketplace.json",
    {
      [trackedSymlinkPath]: "../../.agents/skills/agent-cli-kernel",
    },
  );
  const installedDir = populateInstalledPluginCopy(
    codexHome,
    "nathanvale",
    "nathanvale-skills",
    marketplaceDir,
  );
  const hookSourcePath = join(installedDir, "hooks", "claude", "hooks.json");
  return {
    home,
    stateHome,
    codexHome,
    marketplaceDir,
    manifestPath,
    installedDir,
    hookSourcePath,
    commit,
  };
}

function makeRound6Harness(
  root: string,
  fx: ReturnType<typeof createRound6Fixture>,
) {
  const { binDir } = makeInstallStubBin(root);
  const stubConfig: CodexStubConfig = {
    hooks: [
      {
        key: reviewedHookKey,
        sourcePath: fx.hookSourcePath,
        enabled: true,
        currentHash: reviewedHookHash,
      },
    ],
    plugins: {
      "nathanvale-skills": {
        ok: true,
        marketplaceName: "nathanvale",
        marketplacePath: fx.manifestPath,
        sourceType: "local",
        sourcePath: fx.marketplaceDir,
      },
    },
  };
  const { codexLogFile, codexFixtureFile } = installCodexStub(
    root,
    binDir,
    stubConfig,
  );
  installPinnedGitShim(binDir, fx.commit, repoPinnedCommit);
  const env = {
    HOME: fx.home,
    CODEX_HOME: fx.codexHome,
    XDG_STATE_HOME: fx.stateHome,
    PATH: `${binDir}:/usr/bin:/bin`,
    CODEX_STUB_LOG: codexLogFile,
    CODEX_STUB_FIXTURE: codexFixtureFile,
  };
  return { env };
}

describe("Codex round 6 fixes: allow empty parent folders of omitted tracked symlinks", () => {
  test("clean case with an empty parent folder of an omitted symlink is trusted", () => {
    const root = testFolder("codex-r6-clean-");
    try {
      const fx = createRound6Fixture(root);
      const emptyParent = join(fx.installedDir, ".claude", "skills");
      expect(existsSync(emptyParent)).toBe(true);
      expect(readdirSync(emptyParent)).toEqual([]);
      expect(existsSync(join(fx.installedDir, trackedSymlinkPath))).toBe(false);

      const { env } = makeRound6Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(readFileSync(join(fx.codexHome, "config.toml"), "utf8")).toContain(
        reviewedHookHash,
      );

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: checked.exitCode, stderr: checked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("extra empty folder that is no tracked path ancestor is refused and named", () => {
    const root = testFolder("codex-r6-extra-empty-");
    try {
      const fx = createRound6Fixture(root);
      mkdirSync(join(fx.installedDir, ".claude", "extra-dir"), {
        recursive: true,
      });

      const { env } = makeRound6Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain(".claude/extra-dir");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
