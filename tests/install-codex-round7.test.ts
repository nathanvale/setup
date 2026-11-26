import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type CodexStubConfig,
  commitCloneChange,
  createCodexMarketplaceClone,
  installCodexStub,
  installPinnedGitShim,
  populateInstalledPluginCopy,
  readCodexRequests,
} from "./support/codex-stub-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { git, gitFixture } from "./support/git-fixture.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const reviewedPluginKey = "nathanvale-skills@nathanvale";
const reviewedHookKey =
  "nathanvale-skills@nathanvale:hooks/claude/hooks.json:session_start:0:0";
const reviewedHookHash = "sha256:reviewed-hook-hash-round7";
const repoPinnedCommit = "70f29004fdcc211f9b41047cb58fdca7a295064e";

function createRound7Fixture(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const codexHome = join(home, ".codex");
  const marketplaceDir = join(codexHome, ".tmp", "marketplaces", "nathanvale");
  mkdirSync(stateHome, { recursive: true });
  const { commit, manifestPath } = createCodexMarketplaceClone(marketplaceDir, {
    "README.md": "# skills\n",
    "hooks/claude/hooks.json": '{"hooks":[]}\n',
  });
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

function makeRound7Harness(
  root: string,
  fx: ReturnType<typeof createRound7Fixture>,
  extraConfig: Partial<CodexStubConfig> = {},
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
    ...extraConfig,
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
  return { binDir, codexLogFile, env };
}

function extractResultMessage(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) return "";
  const message: unknown = Reflect.get(parsed, "message");
  return typeof message === "string" ? message : "";
}

describe("Codex round 7 fixes", () => {
  test("fix 1: setup check leaves live CODEX_HOME completely unchanged even when codex app-server writes .hook-trust and .tmp/.staging", () => {
    const root = testFolder("codex-r7-check-readonly-");
    try {
      const fx = createRound7Fixture(root);
      const { codexLogFile, env } = makeRound7Harness(root, fx, {
        simulateCodexHomeWrites: true,
        rewritePathsFromCodexHome: fx.codexHome,
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      rmSync(join(fx.codexHome, ".hook-trust"), {
        recursive: true,
        force: true,
      });
      rmSync(join(fx.codexHome, ".tmp", ".staging"), {
        recursive: true,
        force: true,
      });

      writeFileSync(codexLogFile, "");
      const beforeCheck = captureFingerprint(fx.codexHome);
      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: checked.exitCode, stderr: checked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(
        compareFingerprints(beforeCheck, captureFingerprint(fx.codexHome))
          .equal,
      ).toBe(true);
      expect(existsSync(join(fx.codexHome, ".hook-trust"))).toBe(false);
      expect(existsSync(join(fx.codexHome, ".tmp", ".staging"))).toBe(false);
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fix 2: installed at pin and initially disabled enables plugin and trusts hook in one install so check exits 0 and second install writes nothing", () => {
    const root = testFolder("codex-r7-two-phase-");
    try {
      const fx = createRound7Fixture(root);
      writeFileSync(
        join(fx.codexHome, "config.toml"),
        `[plugins."${reviewedPluginKey}"]\nenabled = false\n`,
      );
      const { codexLogFile, env } = makeRound7Harness(root, fx);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      const configToml = readFileSync(
        join(fx.codexHome, "config.toml"),
        "utf8",
      );
      expect(configToml).toContain(reviewedHookHash);

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: checked.exitCode, stderr: checked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      writeFileSync(codexLogFile, "");
      const secondInstall = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: secondInstall.exitCode,
        stderr: secondInstall.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fix 3: codex marketplace fixture git helpers ignore exported GIT_DIR and GIT_INDEX_FILE without touching an outer repo", () => {
    const root = testFolder("codex-r7-git-env-");
    const outerRepo = gitFixture("codex-r7-outer-");
    const previousGitDir = process.env.GIT_DIR;
    const previousGitIndex = process.env.GIT_INDEX_FILE;
    try {
      writeFileSync(join(outerRepo, "outer.txt"), "outer\n");
      git(outerRepo, "add", "--", "outer.txt");
      git(outerRepo, "commit", "--quiet", "-m", "outer initial");
      const outerHeadBefore = git(outerRepo, "rev-parse", "HEAD");
      const outerStatusBefore = git(outerRepo, "status", "--porcelain");

      process.env.GIT_DIR = join(outerRepo, ".git");
      process.env.GIT_INDEX_FILE = join(outerRepo, ".git", "index");

      const marketplaceDir = join(root, "marketplace");
      const { commit: firstCommit } = createCodexMarketplaceClone(
        marketplaceDir,
        { "README.md": "# v1\n" },
      );
      expect(firstCommit).toMatch(/^[0-9a-f]{40}$/);

      commitCloneChange(marketplaceDir, "README.md", "# v2\n");
      const secondCommit = git(marketplaceDir, "rev-parse", "HEAD");
      expect(secondCommit).not.toBe(firstCommit);

      expect(git(outerRepo, "rev-parse", "HEAD")).toBe(outerHeadBefore);
      expect(git(outerRepo, "status", "--porcelain")).toBe(outerStatusBefore);
    } finally {
      if (previousGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previousGitDir;
      if (previousGitIndex === undefined) delete process.env.GIT_INDEX_FILE;
      else process.env.GIT_INDEX_FILE = previousGitIndex;
      rmSync(root, { recursive: true, force: true });
      rmSync(outerRepo, { recursive: true, force: true });
    }
  });

  test("fix 4: setup install names refused reviewed plugin in its one-line summary while exiting 0 and setup check exits 3", () => {
    const root = testFolder("codex-r7-refused-summary-");
    try {
      const fx = createRound7Fixture(root);
      writeFileSync(
        join(fx.installedDir, "hooks", "claude", "hooks.json"),
        '{"hooks":["tampered"]}\n',
      );
      const { env } = makeRound7Harness(root, fx);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      const summaryMessage = extractResultMessage(installed.parsed);
      expect(summaryMessage).toContain(reviewedPluginKey);
      expect(summaryMessage).not.toContain("\n");

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fix 2b: single config/batchWrite when owned keys change and no newly enabled hooks need trust edits", () => {
    const root = testFolder("codex-r7-single-write-");
    try {
      const fx = createRound7Fixture(root);
      const { codexLogFile, env } = makeRound7Harness(root, fx, {
        hooks: [],
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      const batchWrites = readCodexRequests(codexLogFile).filter(
        (req) => req.method === "config/batchWrite",
      );
      expect(batchWrites.length).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fix 4b: previously trusted plugin that gets tampered is revoked and named in setup install one-line summary", () => {
    const root = testFolder("codex-r7-untrusted-now-summary-");
    try {
      const fx = createRound7Fixture(root);
      const { env } = makeRound7Harness(root, fx);

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(extractResultMessage(first.parsed)).not.toContain(
        reviewedPluginKey,
      );

      writeFileSync(
        join(fx.installedDir, "hooks", "claude", "hooks.json"),
        '{"hooks":["tampered-after-trust"]}\n',
      );
      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const summaryMessage = extractResultMessage(second.parsed);
      expect(summaryMessage).toContain(reviewedPluginKey);
      expect(summaryMessage).not.toContain("\n");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
