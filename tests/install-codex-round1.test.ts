import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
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
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const reviewedHookKey = "nathanvale-skills@nathanvale:session_start:0:0";
const reviewedHookHash = "sha256:reviewed-hook-hash-round1";
const repoPinnedCommit = "70f29004fdcc211f9b41047cb58fdca7a295064e";

function makeCliCodexHarness(
  root: string,
  stubConfig: CodexStubConfig,
  codexHomeOverride?: string,
) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const codexHome = codexHomeOverride ?? join(home, ".codex");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  if (codexHomeOverride === undefined) {
    mkdirSync(codexHome, { recursive: true });
  }
  const { binDir } = makeInstallStubBin(root);
  const { codexLogFile, codexFixtureFile } = installCodexStub(
    root,
    binDir,
    stubConfig,
  );
  const env = {
    HOME: home,
    CODEX_HOME: codexHome,
    XDG_STATE_HOME: stateHome,
    PATH: `${binDir}:/usr/bin:/bin`,
    CODEX_STUB_LOG: codexLogFile,
    CODEX_STUB_FIXTURE: codexFixtureFile,
  };
  return { home, stateHome, codexHome, binDir, codexLogFile, env };
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

describe("Codex round 1 fixes via spawned CLI", () => {
  test("finding 1: preserves unowned ref and last_revision in marketplaces.nathanvale when fixing a wrong source", () => {
    const root = testFolder("codex-r1-owned-leaf-");
    try {
      const { codexHome, env } = makeCliCodexHarness(root, {
        hooks: [],
        plugins: {},
      });
      writeFileSync(
        join(codexHome, "config.toml"),
        [
          "[marketplaces.nathanvale]",
          'source_type = "git"',
          'source = "https://example.invalid/wrong.git"',
          'ref = "main"',
          'last_revision = "abc123def456"',
          "",
        ].join("\n"),
      );

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const parsed: unknown = Bun.TOML.parse(
        readFileSync(join(codexHome, "config.toml"), "utf8"),
      );
      expect(parsed).toMatchObject({
        marketplaces: {
          nathanvale: {
            source_type: "git",
            source: "git@github.com:nathanvale/skills.git",
            ref: "main",
            last_revision: "abc123def456",
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 2: refuses trust naming the changed file when the installed copy differs from the pinned checkout", () => {
    const root = testFolder("codex-r1-installed-copy-");
    try {
      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const marketplaceDir = join(
        codexHome,
        ".tmp",
        "marketplaces",
        "nathanvale",
      );
      const { commit } = createCodexMarketplaceClone(marketplaceDir, {
        "README.md": "# skills\n",
        "hooks/hooks.json": '{"command":"echo safe"}\n',
      });
      const installedDir = populateInstalledPluginCopy(
        codexHome,
        "nathanvale",
        "nathanvale-skills",
        marketplaceDir,
      );
      writeFileSync(
        join(installedDir, "hooks", "hooks.json"),
        '{"command":"echo tampered"}\n',
      );

      const { binDir, env } = makeCliCodexHarness(root, {
        hooks: [
          {
            key: reviewedHookKey,
            sourcePath: join(installedDir, "hooks", "hooks.json"),
            enabled: true,
            currentHash: reviewedHookHash,
          },
        ],
        plugins: {
          "nathanvale-skills": {
            ok: true,
            sourceType: "local",
            sourcePath: marketplaceDir,
          },
        },
      });
      installPinnedGitShim(binDir, commit, repoPinnedCommit);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain("hooks/hooks.json");
      expect(
        readFileSync(join(codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 3: removes earlier trust when checkout moves off the pin and reports untrusted-now", () => {
    const root = testFolder("codex-r1-untrust-on-refusal-");
    try {
      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const marketplaceDir = join(
        codexHome,
        ".tmp",
        "marketplaces",
        "nathanvale",
      );
      const { commit } = createCodexMarketplaceClone(marketplaceDir, {
        "README.md": "# skills\n",
        "hooks/hooks.json": '{"command":"echo safe"}\n',
      });
      const installedDir = populateInstalledPluginCopy(
        codexHome,
        "nathanvale",
        "nathanvale-skills",
        marketplaceDir,
      );

      const { binDir, env } = makeCliCodexHarness(root, {
        hooks: [
          {
            key: reviewedHookKey,
            sourcePath: join(installedDir, "hooks", "hooks.json"),
            enabled: true,
            currentHash: reviewedHookHash,
          },
        ],
        plugins: {
          "nathanvale-skills": {
            ok: true,
            sourceType: "local",
            sourcePath: marketplaceDir,
          },
        },
      });
      installPinnedGitShim(binDir, commit, repoPinnedCommit);

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readFileSync(join(codexHome, "config.toml"), "utf8")).toContain(
        reviewedHookHash,
      );

      commitCloneChange(marketplaceDir, "README.md", "# moved commit\n");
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
        readFileSync(join(codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          data: {
            codex: {
              hooks: [
                {
                  key: reviewedHookKey,
                  trustStatus: "untrusted",
                  trusted: false,
                },
              ],
            },
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 4a: refuses custom CODEX_HOME whose ancestor is a symlink before any write", () => {
    const root = testFolder("codex-r1-custom-ancestor-link-");
    try {
      const realParent = join(root, "real-parent");
      const realCodexHome = join(realParent, "nested-codex");
      mkdirSync(realCodexHome, { recursive: true });
      const targetConfig = join(realCodexHome, "config.toml");
      const originalContent = 'model = "keep-me"\n';
      writeFileSync(targetConfig, originalContent);

      const linkedAncestor = join(root, "linked-parent");
      symlinkSync(realParent, linkedAncestor);
      const customCodexHome = join(linkedAncestor, "nested-codex");

      const { codexLogFile, env } = makeCliCodexHarness(
        root,
        { hooks: [], plugins: {} },
        customCodexHome,
      );

      const refused = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
      });
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(false);
      expect(readFileSync(targetConfig, "utf8")).toBe(originalContent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 4b: refuses with link cause before write when a link is swapped in between read and write", () => {
    const root = testFolder("codex-r1-swap-link-");
    try {
      const outsideTarget = join(root, "outside-config.toml");
      const originalTargetContent = 'model = "untouched-target"\n';
      writeFileSync(outsideTarget, originalTargetContent);

      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const configPath = join(codexHome, "config.toml");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(configPath, 'model = "initial"\n');

      const { codexLogFile, env } = makeCliCodexHarness(root, {
        hooks: [],
        plugins: {},
        swapLinkOnMethod: {
          method: "hooks/list",
          linkPath: configPath,
          targetPath: outsideTarget,
        },
      });

      const refused = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
      });
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(false);
      expect(readFileSync(outsideTarget, "utf8")).toBe(originalTargetContent);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 5: check on a checkout with a touched tracked file leaves .git/index inode and hash unchanged", () => {
    const root = testFolder("codex-r1-git-index-");
    try {
      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const marketplaceDir = join(
        codexHome,
        ".tmp",
        "marketplaces",
        "nathanvale",
      );
      const { commit } = createCodexMarketplaceClone(marketplaceDir, {
        "README.md": "# skills\n",
      });
      const installedDir = populateInstalledPluginCopy(
        codexHome,
        "nathanvale",
        "nathanvale-skills",
        marketplaceDir,
      );

      const { binDir, env } = makeCliCodexHarness(root, {
        hooks: [
          {
            key: reviewedHookKey,
            sourcePath: join(installedDir, "README.md"),
            enabled: true,
            currentHash: reviewedHookHash,
          },
        ],
        plugins: {
          "nathanvale-skills": {
            ok: true,
            sourceType: "local",
            sourcePath: marketplaceDir,
          },
        },
      });
      installPinnedGitShim(binDir, commit, repoPinnedCommit);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const trackedFile = join(marketplaceDir, "README.md");
      const future = new Date(Date.now() + 60_000);
      utimesSync(trackedFile, future, future);

      const indexPath = join(marketplaceDir, ".git", "index");
      const beforeInode = lstatSync(indexPath).ino;
      const beforeHash = sha256File(indexPath);

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: checked.exitCode, stderr: checked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(lstatSync(indexPath).ino).toBe(beforeInode);
      expect(sha256File(indexPath)).toBe(beforeHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 6: missing codex on desktop profile fails install and reports missing in check, both named", () => {
    const root = testFolder("codex-r1-missing-codex-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      rmSync(join(binDir, "codex"), { force: true });
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).not.toBe(0);
      expect(installed.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
          data: { missingTools: ["codex"] },
        },
      });
      expect(installed.stdout).toContain("codex");

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            codex: {
              status: "missing",
            },
          },
        },
      });
      expect(checked.stdout).toContain("codex");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 7: stub that acknowledges config/batchWrite without persisting fails install as unconfirmed naming the key", () => {
    const root = testFolder("codex-r1-readback-unconfirmed-");
    try {
      const { env } = makeCliCodexHarness(root, {
        hooks: [],
        plugins: {},
        dropBatchWrite: true,
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "failed",
          causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
          transactionState: "unknown",
        },
      });
      expect(installed.stdout).toContain("marketplaces.nathanvale");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
