import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import {
  type CodexStubConfig,
  createCodexMarketplaceClone,
  installCodexStub,
  installPinnedGitShim,
  populateInstalledPluginCopy,
  readCodexRequests,
} from "./support/codex-stub-fixture.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const reviewedHookKey =
  "nathanvale-skills@nathanvale:hooks/claude/hooks.json:session_start:0:0";
const reviewedHookHash = "sha256:reviewed-hook-hash-round3";
const repoPinnedCommit = "70f29004fdcc211f9b41047cb58fdca7a295064e";

function createRound3Fixture(
  root: string,
  manifestRelPath = ".claude-plugin/marketplace.json",
) {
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
    manifestRelPath,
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

function makeRound3Harness(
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

describe("Codex round 3 fixes: real Codex 0.171.0 plugin/list and plugin/read shapes", () => {
  test("clean case at the pin is trusted using plugin/list manifest path and plugin.summary.source", () => {
    const root = testFolder("codex-r3-clean-pin-");
    try {
      const fx = createRound3Fixture(root, "custom/marketplace.json");
      const { codexLogFile, env } = makeRound3Harness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        {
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
        },
        fx.commit,
      );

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

      const requests = readCodexRequests(codexLogFile);
      expect(requests.some((req) => req.method === "plugin/list")).toBe(true);
      const pluginReadReq = requests.find(
        (req) => req.method === "plugin/read",
      );
      expect(pluginReadReq).toBeDefined();
      expect(pluginReadReq?.params).toEqual({
        pluginName: "nathanvale-skills",
        marketplacePath: fx.manifestPath,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("stub refuses plugin/read when marketplacePath is the clone folder instead of the listed manifest file", () => {
    const root = testFolder("codex-r3-stub-refuses-dir-");
    try {
      const fx = createRound3Fixture(root);
      const { binDir, env } = makeRound3Harness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        {
          hooks: [],
          plugins: {
            "nathanvale-skills": {
              ok: true,
              marketplaceName: "nathanvale",
              marketplacePath: fx.manifestPath,
              sourceType: "local",
              sourcePath: fx.marketplaceDir,
            },
          },
        },
        fx.commit,
      );

      const rpcLines = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { clientInfo: { name: "test", version: "0" } },
        },
        { jsonrpc: "2.0", method: "initialized" },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "plugin/read",
          params: {
            pluginName: "nathanvale-skills",
            marketplacePath: fx.marketplaceDir,
          },
        },
      ]
        .map((msg) => JSON.stringify(msg))
        .join("\n");

      const child = Bun.spawnSync([join(binDir, "codex"), "app-server"], {
        env,
        stdin: new TextEncoder().encode(`${rpcLines}\n`),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 15_000,
      });
      expect(child.exitCode).toBe(0);
      const responses: unknown[] = child.stdout
        .toString()
        .trim()
        .split("\n")
        .map((line) => {
          const parsed: unknown = JSON.parse(line);
          return parsed;
        });
      const readResponse = responses.find(
        (resp) =>
          typeof resp === "object" &&
          resp !== null &&
          Reflect.get(resp, "id") === 2,
      );
      expect(readResponse).toMatchObject({
        error: { code: -32600 },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("marketplace missing from plugin/list fails closed with a named reason", () => {
    const root = testFolder("codex-r3-missing-marketplace-");
    try {
      const fx = createRound3Fixture(root);
      const { env } = makeRound3Harness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        {
          hooks: [
            {
              key: reviewedHookKey,
              sourcePath: fx.hookSourcePath,
              enabled: true,
              currentHash: reviewedHookHash,
            },
          ],
          marketplaces: [],
          plugins: {
            "nathanvale-skills": {
              ok: true,
              marketplaceName: "nathanvale",
              marketplacePath: fx.manifestPath,
              sourceType: "local",
              sourcePath: fx.marketplaceDir,
            },
          },
        },
        fx.commit,
      );

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout).toContain("nathanvale");
      expect(installed.stdout).toContain("plugin/list");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.stdout).toContain("nathanvale");
      expect(checked.stdout).toContain("plugin/list");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("listed marketplace manifest reached through a symlink fails closed with a named reason", () => {
    const root = testFolder("codex-r3-linked-manifest-");
    try {
      const fx = createRound3Fixture(root);
      const linkedManifest = join(
        fx.marketplaceDir,
        ".claude-plugin",
        "linked-marketplace.json",
      );
      symlinkSync(fx.manifestPath, linkedManifest);

      const { env } = makeRound3Harness(
        root,
        fx.home,
        fx.stateHome,
        fx.codexHome,
        {
          hooks: [
            {
              key: reviewedHookKey,
              sourcePath: fx.hookSourcePath,
              enabled: true,
              currentHash: reviewedHookHash,
            },
          ],
          marketplaces: [
            {
              name: "nathanvale",
              path: linkedManifest,
            },
          ],
          plugins: {
            "nathanvale-skills": {
              ok: true,
              marketplaceName: "nathanvale",
              marketplacePath: linkedManifest,
              sourceType: "local",
              sourcePath: fx.marketplaceDir,
            },
          },
        },
        fx.commit,
      );

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.stdout.toLowerCase()).toContain("symlink");
      expect(
        readFileSync(join(fx.codexHome, "config.toml"), "utf8"),
      ).not.toContain(reviewedHookHash);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
