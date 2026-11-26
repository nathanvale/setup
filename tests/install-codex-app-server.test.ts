import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import {
  type CodexStubConfig,
  createCodexMarketplaceClone,
  installCodexStub,
  readCodexRequests,
} from "./support/codex-stub-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { makeInstallStubBin } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const reviewedHookKey = "nathanvale-skills@nathanvale:session_start:0:0";
const reviewedHookHash = "sha256:reviewed-hook-hash-1";

function createFixtureRepoWithPin(root: string, pinnedCommit: string): string {
  const fixtureRepo = join(root, "fixture-repo");
  mkdirSync(join(fixtureRepo, "config", "brew"), { recursive: true });
  mkdirSync(join(fixtureRepo, "owned-key"), { recursive: true });
  writeFileSync(
    join(fixtureRepo, "config", "links.json"),
    JSON.stringify({ version: 1, links: [] }),
  );
  writeFileSync(join(fixtureRepo, "config", "brew", "Brewfile"), "\n");
  cpSync(join(repoRoot, "pointer"), join(fixtureRepo, "pointer"), {
    recursive: true,
  });
  cpSync(
    join(repoRoot, "owned-key", "claude-settings.json"),
    join(fixtureRepo, "owned-key", "claude-settings.json"),
  );
  cpSync(
    join(repoRoot, "owned-key", "codex-hooks.json"),
    join(fixtureRepo, "owned-key", "codex-hooks.json"),
  );
  cpSync(
    join(repoRoot, "owned-key", "codex-config.json"),
    join(fixtureRepo, "owned-key", "codex-config.json"),
  );
  writeFileSync(
    join(fixtureRepo, "reviewed-plugin.json"),
    `${JSON.stringify({ "nathanvale-skills@nathanvale": pinnedCommit }, null, 2)}\n`,
  );
  return fixtureRepo;
}

function withScopedEnv<T>(
  overrides: Readonly<Record<string, string>>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

function makeFixtureHarness(root: string, stubConfig: CodexStubConfig) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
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

describe("Codex settings and reviewed plugin hook trust (AC-06)", () => {
  test("clean clone at the pin: owned keys round trip and reviewed plugin hook is trusted; second run sends no config/batchWrite", async () => {
    const root = testFolder("codex-clean-pin-");
    try {
      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const marketplaceDir = join(
        codexHome,
        ".tmp",
        "marketplaces",
        "nathanvale",
      );
      const { commit } = createCodexMarketplaceClone(marketplaceDir);
      const fixtureRepo = createFixtureRepoWithPin(root, commit);
      const { stateHome, codexLogFile, env } = makeFixtureHarness(root, {
        hooks: [
          {
            key: reviewedHookKey,
            sourcePath: join(marketplaceDir, "hooks.json"),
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

      await withScopedEnv(env, async () => {
        const { contract, setup } = setupCli({
          repoRoot: fixtureRepo,
          home,
          stateRoot: join(stateHome, "setup"),
          platform: "darwin",
        });

        const first = await runInProcess(
          contract,
          setup,
        )(["install", "--profile", "desktop", "--json"]);
        expect(first).toMatchObject({ kind: "envelope", exitCode: 0 });

        const configToml = readFileSync(join(codexHome, "config.toml"), "utf8");
        const parsedToml: unknown = Bun.TOML.parse(configToml);
        expect(parsedToml).toMatchObject({
          marketplaces: {
            nathanvale: {
              source_type: "git",
              source: "git@github.com:nathanvale/skills.git",
            },
            "nathanvale-private": {
              source_type: "git",
              source: "git@github.com:nathanvale/skills-private.git",
            },
          },
          plugins: {
            "nathanvale-skills@nathanvale": { enabled: true },
            "nathanvale-skills-private@nathanvale-private": { enabled: true },
          },
          hooks: {
            state: {
              [reviewedHookKey]: { trusted_hash: reviewedHookHash },
            },
          },
        });

        const firstRequests = readCodexRequests(codexLogFile);
        expect(
          firstRequests.some((req) => req.method === "config/batchWrite"),
        ).toBe(true);

        writeFileSync(codexLogFile, "");
        const beforeCheckHome = captureFingerprint(home);
        const beforeCheckState = captureFingerprint(stateHome);
        const checked = await runInProcess(
          contract,
          setup,
        )(["check", "--profile", "desktop", "--json"]);
        expect(checked).toMatchObject({ kind: "envelope", exitCode: 0 });
        expect(
          readCodexRequests(codexLogFile).some(
            (req) => req.method === "config/batchWrite",
          ),
        ).toBe(false);
        expect(
          compareFingerprints(beforeCheckHome, captureFingerprint(home)).equal,
        ).toBe(true);
        expect(
          compareFingerprints(beforeCheckState, captureFingerprint(stateHome))
            .equal,
        ).toBe(true);

        writeFileSync(codexLogFile, "");
        const second = await runInProcess(
          contract,
          setup,
        )(["install", "--profile", "desktop", "--json"]);
        expect(second).toMatchObject({ kind: "envelope", exitCode: 0 });
        expect(
          readCodexRequests(codexLogFile).some(
            (req) => req.method === "config/batchWrite",
          ),
        ).toBe(false);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("clone at another commit: refuses hook trust naming expected and actual commits, and check names it without config/batchWrite", async () => {
    const root = testFolder("codex-wrong-commit-");
    try {
      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const marketplaceDir = join(
        codexHome,
        ".tmp",
        "marketplaces",
        "nathanvale",
      );
      const { commit: actualCommit } =
        createCodexMarketplaceClone(marketplaceDir);
      const expectedCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const fixtureRepo = createFixtureRepoWithPin(root, expectedCommit);
      const { stateHome, codexLogFile, env } = makeFixtureHarness(root, {
        hooks: [
          {
            key: reviewedHookKey,
            sourcePath: join(marketplaceDir, "hooks.json"),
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

      await withScopedEnv(env, async () => {
        const { contract, setup } = setupCli({
          repoRoot: fixtureRepo,
          home,
          stateRoot: join(stateHome, "setup"),
          platform: "darwin",
        });

        const installed = await runInProcess(
          contract,
          setup,
        )(["install", "--profile", "desktop", "--json"]);
        expect(installed).toMatchObject({ kind: "envelope", exitCode: 0 });
        const configToml = readFileSync(join(codexHome, "config.toml"), "utf8");
        expect(configToml).not.toContain(reviewedHookHash);
        const installText = JSON.stringify(installed);
        expect(installText).toContain(expectedCommit);
        expect(installText).toContain(actualCommit);

        writeFileSync(codexLogFile, "");
        const beforeHome = captureFingerprint(home);
        const beforeState = captureFingerprint(stateHome);
        const checked = await runInProcess(
          contract,
          setup,
        )(["check", "--profile", "desktop", "--json"]);
        expect(checked).toMatchObject({ kind: "envelope", exitCode: 3 });
        const checkText = JSON.stringify(checked);
        expect(checkText).toContain(reviewedHookKey);
        expect(checkText).toContain(expectedCommit);
        expect(checkText).toContain(actualCommit);
        expect(
          readCodexRequests(codexLogFile).some(
            (req) => req.method === "config/batchWrite",
          ),
        ).toBe(false);
        expect(
          compareFingerprints(beforeHome, captureFingerprint(home)).equal,
        ).toBe(true);
        expect(
          compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
        ).toBe(true);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("clone at the pin with an edited file: refuses hook trust as dirty", async () => {
    const root = testFolder("codex-dirty-clone-");
    try {
      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const marketplaceDir = join(
        codexHome,
        ".tmp",
        "marketplaces",
        "nathanvale",
      );
      const { commit } = createCodexMarketplaceClone(marketplaceDir);
      writeFileSync(join(marketplaceDir, "README.md"), "# dirty edit\n");
      const fixtureRepo = createFixtureRepoWithPin(root, commit);
      const { stateHome, codexLogFile, env } = makeFixtureHarness(root, {
        hooks: [
          {
            key: reviewedHookKey,
            sourcePath: join(marketplaceDir, "hooks.json"),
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

      await withScopedEnv(env, async () => {
        const { contract, setup } = setupCli({
          repoRoot: fixtureRepo,
          home,
          stateRoot: join(stateHome, "setup"),
          platform: "darwin",
        });

        const installed = await runInProcess(
          contract,
          setup,
        )(["install", "--profile", "desktop", "--json"]);
        expect(installed).toMatchObject({ kind: "envelope", exitCode: 0 });
        const configToml = readFileSync(join(codexHome, "config.toml"), "utf8");
        expect(configToml).not.toContain(reviewedHookHash);
        expect(JSON.stringify(installed).toLowerCase()).toContain("dirty");

        writeFileSync(codexLogFile, "");
        const checked = await runInProcess(
          contract,
          setup,
        )(["check", "--profile", "desktop", "--json"]);
        expect(checked).toMatchObject({ kind: "envelope", exitCode: 3 });
        expect(JSON.stringify(checked).toLowerCase()).toContain("dirty");
        expect(
          readCodexRequests(codexLogFile).some(
            (req) => req.method === "config/batchWrite",
          ),
        ).toBe(false);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("path outside the marketplace folder or through a link: refuses hook trust", async () => {
    const root = testFolder("codex-escape-link-");
    try {
      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const outsideDir = join(root, "outside-marketplace");
      const { commit } = createCodexMarketplaceClone(outsideDir);
      const marketplacesRoot = join(codexHome, ".tmp", "marketplaces");
      mkdirSync(marketplacesRoot, { recursive: true });
      const linkedMarketplace = join(marketplacesRoot, "nathanvale");
      symlinkSync(outsideDir, linkedMarketplace);

      const fixtureRepo = createFixtureRepoWithPin(root, commit);
      for (const candidatePath of [outsideDir, linkedMarketplace]) {
        const { stateHome, codexLogFile, env } = makeFixtureHarness(root, {
          hooks: [
            {
              key: reviewedHookKey,
              sourcePath: join(candidatePath, "hooks.json"),
              enabled: true,
              currentHash: reviewedHookHash,
            },
          ],
          plugins: {
            "nathanvale-skills": {
              ok: true,
              sourceType: "local",
              sourcePath: candidatePath,
            },
          },
        });

        await withScopedEnv(env, async () => {
          const { contract, setup } = setupCli({
            repoRoot: fixtureRepo,
            home,
            stateRoot: join(stateHome, "setup"),
            platform: "darwin",
          });

          const installed = await runInProcess(
            contract,
            setup,
          )(["install", "--profile", "desktop", "--json"]);
          expect(installed).toMatchObject({ kind: "envelope", exitCode: 0 });
          const configToml = readFileSync(
            join(codexHome, "config.toml"),
            "utf8",
          );
          expect(configToml).not.toContain(reviewedHookHash);

          writeFileSync(codexLogFile, "");
          const checked = await runInProcess(
            contract,
            setup,
          )(["check", "--profile", "desktop", "--json"]);
          expect(checked).toMatchObject({ kind: "envelope", exitCode: 3 });
          expect(
            readCodexRequests(codexLogFile).some(
              (req) => req.method === "config/batchWrite",
            ),
          ).toBe(false);
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("plugin/read error: fails closed and trusts nothing", async () => {
    const root = testFolder("codex-plugin-read-err-");
    try {
      const home = join(root, "home");
      const codexHome = join(home, ".codex");
      const fixtureRepo = createFixtureRepoWithPin(
        root,
        "70f29004fdcc211f9b41047cb58fdca7a295064e",
      );
      const { stateHome, codexLogFile, env } = makeFixtureHarness(root, {
        hooks: [
          {
            key: reviewedHookKey,
            sourcePath: join(codexHome, "hooks.json"),
            enabled: true,
            currentHash: reviewedHookHash,
          },
        ],
        plugins: {
          "nathanvale-skills": {
            ok: false,
            error: "plugin metadata unavailable",
          },
        },
      });

      await withScopedEnv(env, async () => {
        const { contract, setup } = setupCli({
          repoRoot: fixtureRepo,
          home,
          stateRoot: join(stateHome, "setup"),
          platform: "darwin",
        });

        const installed = await runInProcess(
          contract,
          setup,
        )(["install", "--profile", "desktop", "--json"]);
        expect(installed).toMatchObject({ kind: "envelope", exitCode: 0 });
        const configToml = readFileSync(join(codexHome, "config.toml"), "utf8");
        expect(configToml).not.toContain(reviewedHookHash);

        writeFileSync(codexLogFile, "");
        const checked = await runInProcess(
          contract,
          setup,
        )(["check", "--profile", "desktop", "--json"]);
        expect(checked).toMatchObject({ kind: "envelope", exitCode: 3 });
        expect(JSON.stringify(checked)).toContain(
          "plugin metadata unavailable",
        );
        expect(
          readCodexRequests(codexLogFile).some(
            (req) => req.method === "config/batchWrite",
          ),
        ).toBe(false);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
