import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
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
const reviewedHookHash = "sha256:reviewed-hook-hash-round5";
const repoPinnedCommit = "70f29004fdcc211f9b41047cb58fdca7a295064e";
const trackedSymlinkPath = ".claude/skills/agent-cli-kernel";

function createRound5Fixture(root: string) {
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

function makeRound5Harness(
  root: string,
  fx: ReturnType<typeof createRound5Fixture>,
  fixtureCommit = fx.commit,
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
  installPinnedGitShim(binDir, fixtureCommit, repoPinnedCommit);
  const env = {
    HOME: fx.home,
    CODEX_HOME: fx.codexHome,
    XDG_STATE_HOME: fx.stateHome,
    PATH: `${binDir}:/usr/bin:/bin`,
    CODEX_STUB_LOG: codexLogFile,
    CODEX_STUB_FIXTURE: codexFixtureFile,
  };
  return { binDir, env };
}

function commitSubmoduleEntry(marketplaceDir: string, relPath: string): string {
  const realGit = Bun.which("git");
  if (realGit === null) {
    throw new Error("git is required on PATH for Codex tests.");
  }
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const subDir = join(marketplaceDir, relPath);
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(subDir, "README.md"), "# sub\n");
  for (const args of [
    ["-C", subDir, "init", "--quiet", "--initial-branch=main"],
    ["-C", subDir, "add", "README.md"],
    ["-C", subDir, "commit", "--quiet", "-m", "sub initial"],
  ]) {
    const res = Bun.spawnSync([realGit, ...args], {
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  }
  const subHead = Bun.spawnSync([realGit, "-C", subDir, "rev-parse", "HEAD"], {
    env: gitEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (subHead.exitCode !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${subHead.stderr.toString()}`);
  }
  const subSha = subHead.stdout.toString().trim();
  for (const args of [
    [
      "-C",
      marketplaceDir,
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${subSha},${relPath}`,
    ],
    ["-C", marketplaceDir, "commit", "--quiet", "-m", "add submodule"],
  ]) {
    const res = Bun.spawnSync([realGit, ...args], {
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  }
  const head = Bun.spawnSync(
    [realGit, "-C", marketplaceDir, "rev-parse", "HEAD"],
    {
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (head.exitCode !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${head.stderr.toString()}`);
  }
  return head.stdout.toString().trim();
}

describe("Codex round 5 fixes: compare installed copy the way Codex installs it", () => {
  test("clean case with a tracked symlink and a root .git directory is trusted", () => {
    const root = testFolder("codex-r5-clean-");
    try {
      const fx = createRound5Fixture(root);
      expect(existsSync(join(fx.installedDir, ".git"))).toBe(true);
      expect(existsSync(join(fx.installedDir, trackedSymlinkPath))).toBe(false);

      const { env } = makeRound5Harness(root, fx);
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

  test("installed copy containing a regular file at a tracked symlink path is refused and named", () => {
    const root = testFolder("codex-r5-symlink-file-");
    try {
      const fx = createRound5Fixture(root);
      const entryPath = join(fx.installedDir, trackedSymlinkPath);
      mkdirSync(dirname(entryPath), { recursive: true });
      writeFileSync(entryPath, "unexpected regular file\n");

      const { env } = makeRound5Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain(trackedSymlinkPath);
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("installed copy containing a symlink at a tracked symlink path is refused and named", () => {
    const root = testFolder("codex-r5-symlink-link-");
    try {
      const fx = createRound5Fixture(root);
      const entryPath = join(fx.installedDir, trackedSymlinkPath);
      mkdirSync(dirname(entryPath), { recursive: true });
      symlinkSync("../../.agents/skills/agent-cli-kernel", entryPath);

      const { env } = makeRound5Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain(trackedSymlinkPath);
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("installed copy containing a directory at a tracked symlink path is refused and named", () => {
    const root = testFolder("codex-r5-symlink-dir-");
    try {
      const fx = createRound5Fixture(root);
      const entryPath = join(fx.installedDir, trackedSymlinkPath);
      mkdirSync(entryPath, { recursive: true });

      const { env } = makeRound5Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain(trackedSymlinkPath);
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("extra non-.git file in the installed copy is refused and named", () => {
    const root = testFolder("codex-r5-extra-file-");
    try {
      const fx = createRound5Fixture(root);
      writeFileSync(join(fx.installedDir, "extra.txt"), "stray\n");

      const { env } = makeRound5Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain("extra.txt");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("extra empty directory in the installed copy is refused and named", () => {
    const root = testFolder("codex-r5-extra-dir-");
    try {
      const fx = createRound5Fixture(root);
      mkdirSync(join(fx.installedDir, "extra-dir"), { recursive: true });

      const { env } = makeRound5Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain("extra-dir");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("root .git replaced by a symlink is refused and named", () => {
    const root = testFolder("codex-r5-git-link-");
    try {
      const fx = createRound5Fixture(root);
      const externalDir = join(root, "external-git");
      mkdirSync(externalDir, { recursive: true });
      rmSync(join(fx.installedDir, ".git"), { recursive: true, force: true });
      symlinkSync(externalDir, join(fx.installedDir, ".git"));

      const { env } = makeRound5Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain(".git");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("root .git replaced by a regular file is refused and named", () => {
    const root = testFolder("codex-r5-git-file-");
    try {
      const fx = createRound5Fixture(root);
      rmSync(join(fx.installedDir, ".git"), { recursive: true, force: true });
      writeFileSync(join(fx.installedDir, ".git"), "gitdir: /tmp/other\n");

      const { env } = makeRound5Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain(".git");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test(".git directory anywhere other than root is refused and named", () => {
    const root = testFolder("codex-r5-nested-git-");
    try {
      const fx = createRound5Fixture(root);
      mkdirSync(join(fx.installedDir, "hooks", ".git"), { recursive: true });

      const { env } = makeRound5Harness(root, fx);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain("hooks/.git");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("tracked submodule (mode 160000) in the pinned plugin tree is refused and named", () => {
    const root = testFolder("codex-r5-submodule-");
    try {
      const fx = createRound5Fixture(root);
      const commitWithSubmodule = commitSubmoduleEntry(
        fx.marketplaceDir,
        "vendor/sub",
      );

      const { env } = makeRound5Harness(root, fx, commitWithSubmodule);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain("vendor/sub");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
