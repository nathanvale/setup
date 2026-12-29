import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import {
  buildPersonalPluginListPayload,
  makeMarketplaceFixtureEnv,
  recordedCodexMarketplacePayload,
  stalledStepTimeoutMilliseconds,
} from "./support/codex-marketplace-fixture.ts";
import {
  readStubCalls,
  runSetupCli,
  writeDoneLayerCutoverLedger,
} from "./support/install-fixture.ts";
import { runWithoutMutation } from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const expectedRetireBlockedRepair =
  "Move or disable the named plugins, then run setup install";

function envelopeMessage(parsed: unknown): string {
  return String(Reflect.get(Object(parsed), "message"));
}

function codexCallsOf(logFile: string): readonly string[] {
  return readStubCalls(logFile).filter((line) => line.startsWith("codex "));
}

function codexMarketplacesOf(parsed: unknown): readonly unknown[] {
  const result: unknown = Reflect.get(Object(parsed), "result");
  const data: unknown = Reflect.get(Object(result), "data");
  const list: unknown = Reflect.get(Object(data), "codexMarketplaces");
  return Array.isArray(list) ? list : [];
}

function listWithPersonalSource(source: string, sourceType = "local") {
  const rest = recordedCodexMarketplacePayload.marketplaces.filter(
    (entry) => entry.name !== "personal",
  );
  return {
    marketplaces: [
      ...rest,
      {
        name: "personal",
        root: source,
        marketplaceSource: { sourceType, source },
      },
    ],
  };
}

function setupDotfilesPluginsDir(root: string): {
  readonly home: string;
  readonly stateHome: string;
  readonly pluginsDir: string;
} {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const pluginsDir = join(
    home,
    "code",
    "dotfiles",
    "config",
    "agents",
    "plugins",
  );
  mkdirSync(pluginsDir, { recursive: true });
  writeDoneLayerCutoverLedger(stateHome, home);
  return { home, stateHome, pluginsDir };
}

function runInstallDesktop(env: Readonly<Record<string, string>>) {
  return runSetupCli(["install", "--profile", "desktop", "--json"], env);
}

function runCheckDesktop(
  home: string,
  stateHome: string,
  env: Readonly<Record<string, string>>,
) {
  return runWithoutMutation(
    ["check", "--profile", "desktop", "--json"],
    home,
    stateHome,
    env,
  );
}

describe("Codex dotfiles personal marketplace gated retirement (AC-4)", () => {
  test("install removes dotfiles personal marketplace when no plugin is enabled and ignores disabled plugins", () => {
    const root = testFolder("setup-72-remove-ok-");
    try {
      const { home, pluginsDir } = setupDotfilesPluginsDir(root);
      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithPersonalSource(pluginsDir),
        pluginListPayload: buildPersonalPluginListPayload(pluginsDir, [
          { name: "personal", enabled: false },
        ]),
      });

      const installed = runInstallDesktop(env);
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(codexCallsOf(logFile)).toEqual([
        "codex plugin marketplace list --json",
        "codex plugin list --json -m personal",
        "codex plugin marketplace remove personal --json",
      ]);
      expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);
      expect(codexMarketplacesOf(installed.parsed)).toContainEqual({
        name: "personal",
        source: pluginsDir,
        status: "removed",
        changed: true,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install compares real paths so a symlink pointing inside ~/code/dotfiles/ is removed", () => {
    const root = testFolder("setup-72-symlink-in-dotfiles-");
    try {
      const { home, pluginsDir } = setupDotfilesPluginsDir(root);
      const linkParent = join(home, "links");
      mkdirSync(linkParent, { recursive: true });
      const symlinkSource = join(linkParent, "personal-plugins");
      symlinkSync(pluginsDir, symlinkSource);

      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithPersonalSource(symlinkSource),
        pluginListPayload: buildPersonalPluginListPayload(symlinkSource, []),
      });

      const installed = runInstallDesktop(env);
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(codexCallsOf(logFile)).toEqual([
        "codex plugin marketplace list --json",
        "codex plugin list --json -m personal",
        "codex plugin marketplace remove personal --json",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("enabled plugins block removal in install with a repair naming each plugin and check stays ok with its own cause code and field", () => {
    const root = testFolder("setup-72-blocked-");
    try {
      const { home, stateHome, pluginsDir } = setupDotfilesPluginsDir(root);
      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithPersonalSource(pluginsDir),
        pluginListPayload: buildPersonalPluginListPayload(pluginsDir, [
          { name: "proof", enabled: true },
          { name: "personal", enabled: false },
          { name: "connectors", enabled: true },
          { name: "monash", enabled: true },
        ]),
      });

      const installed = runInstallDesktop(env);
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(codexCallsOf(logFile)).toEqual([
        "codex plugin marketplace list --json",
        "codex plugin list --json -m personal",
      ]);
      expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);

      const installMessage = envelopeMessage(installed.parsed);
      expect(installMessage).toContain("Repair:");
      for (const name of ["proof", "connectors", "monash"]) {
        expect(installMessage).toContain(name);
      }
      expect(codexMarketplacesOf(installed.parsed)).toContainEqual({
        name: "personal",
        source: pluginsDir,
        status: "retire-blocked",
        changed: false,
        retireBlockedBy: ["proof", "connectors", "monash"],
      });

      const checked = runCheckDesktop(home, stateHome, env);
      expect(checked.exitCode).toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_SETUP_CHECK_CODEX_MARKETPLACE_RETIRE_BLOCKED",
          next: { kind: "instruction", text: expectedRetireBlockedRepair },
          data: { ok: true },
        },
      });
      expect(codexMarketplacesOf(checked.parsed)).toContainEqual({
        name: "personal",
        expectedSource: null,
        actualSource: pluginsDir,
        status: "retire-blocked",
        retireBlockedBy: ["proof", "connectors", "monash"],
      });
      const checkMessage = envelopeMessage(checked.parsed);
      expect(checkMessage).toContain(expectedRetireBlockedRepair);
      for (const name of ["proof", "connectors", "monash"]) {
        expect(checkMessage).toContain(name);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const outsideDotfilesCases: readonly {
    readonly label: string;
    readonly makeSource: (home: string) => {
      readonly source: string;
      readonly sourceType: string;
    };
  }[] = [
    {
      label: "sibling dotfiles-graveyard folder",
      makeSource: (home) => {
        const dir = join(
          home,
          "code",
          "dotfiles-graveyard",
          "config",
          "agents",
          "plugins",
        );
        mkdirSync(dir, { recursive: true });
        return { source: dir, sourceType: "local" };
      },
    },
    {
      label: "unrelated local folder",
      makeSource: (home) => {
        const dir = join(home, "code", "other-plugins");
        mkdirSync(dir, { recursive: true });
        return { source: dir, sourceType: "local" };
      },
    },
    {
      label: "dotdot traversal out of dotfiles",
      makeSource: (home) => {
        const graveyard = join(
          home,
          "code",
          "dotfiles-graveyard",
          "config",
          "agents",
          "plugins",
        );
        mkdirSync(graveyard, { recursive: true });
        return {
          source: join(
            home,
            "code",
            "dotfiles",
            "..",
            "dotfiles-graveyard",
            "config",
            "agents",
            "plugins",
          ),
          sourceType: "local",
        };
      },
    },
    {
      label: "symlink inside dotfiles resolving outside",
      makeSource: (home) => {
        const outside = join(home, "code", "other-plugins");
        mkdirSync(outside, { recursive: true });
        const linkPath = join(home, "code", "dotfiles", "external-link");
        symlinkSync(outside, linkPath);
        return { source: linkPath, sourceType: "local" };
      },
    },
    {
      label: "git source URL",
      makeSource: () => ({
        source: "git@github.com:nathanvale/personal.git",
        sourceType: "git",
      }),
    },
  ];

  for (const testCase of outsideDotfilesCases) {
    test(`negative control class: personal outside ~/code/dotfiles/ (${testCase.label}) is untouched`, () => {
      const root = testFolder("setup-72-outside-");
      try {
        const { home, stateHome } = setupDotfilesPluginsDir(root);
        const { source, sourceType } = testCase.makeSource(home);
        const { logFile, env } = makeMarketplaceFixtureEnv(root, {
          listPayload: listWithPersonalSource(source, sourceType),
          pluginListPayload: buildPersonalPluginListPayload(source, []),
        });

        const installed = runInstallDesktop(env);
        expect({
          exitCode: installed.exitCode,
          stderr: installed.stderr,
        }).toEqual({ exitCode: 0, stderr: "" });
        expect(codexCallsOf(logFile)).toEqual([
          "codex plugin marketplace list --json",
        ]);

        const checked = runCheckDesktop(home, stateHome, env);
        expect(checked.exitCode).toBe(0);
        expect(checked.parsed).toMatchObject({
          result: { causeCode: "SUCCESS_UNCHANGED", data: { ok: true } },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("failed marketplace remove reports exit code, stderr, and Repair and sets install outcome to failed", () => {
    const root = testFolder("setup-72-remove-fail-");
    try {
      const { pluginsDir } = setupDotfilesPluginsDir(root);
      const { env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithPersonalSource(pluginsDir),
        pluginListPayload: buildPersonalPluginListPayload(pluginsDir, []),
        failRemoveName: "personal",
        failRemoveExitCode: 19,
        failRemoveStderr: "marketplace remove permission denied",
      });

      const installed = runInstallDesktop(env);
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({ result: { outcome: "failed" } });
      const message = envelopeMessage(installed.parsed);
      expect(message).toContain("19");
      expect(message).toContain("marketplace remove permission denied");
      expect(message).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("timed-out marketplace remove reports timeout, exit detail, stderr, and Repair and sets install outcome to failed", async () => {
    const root = testFolder("setup-72-remove-timeout-");
    const previousPath = process.env.PATH;
    try {
      const { home, stateHome, pluginsDir } = setupDotfilesPluginsDir(root);
      const { env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithPersonalSource(pluginsDir),
        pluginListPayload: buildPersonalPluginListPayload(pluginsDir, []),
        sleepRemoveSeconds: 60,
        sleepRemoveStderr: "remove stalled on lock",
      });
      process.env.PATH = env.PATH;

      const { contract, setup } = setupCli({
        repoRoot,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
        codexMarketplaceTimeoutMilliseconds: stalledStepTimeoutMilliseconds,
      });
      const timedOut = await runInProcess(
        contract,
        setup,
      )(["install", "--profile", "desktop", "--json"]);
      expect(timedOut).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
            outcome: "failed",
          },
        },
      });
      if (timedOut.kind !== "envelope") {
        throw new Error(`Unexpected result kind: ${timedOut.kind}`);
      }
      expect(timedOut.envelope.message).toContain("timed out");
      expect(timedOut.envelope.message).toMatch(
        /\(personal: (?:exit \d+|no exit code)\)/,
      );
      expect(timedOut.envelope.message).toContain("remove stalled on lock");
      expect(timedOut.envelope.message).toContain("Repair:");
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("shell profile and absent codex skip retirement without calling codex", () => {
    const root = testFolder("setup-72-skip-");
    try {
      const shellRoot = join(root, "shell");
      const { pluginsDir: shellPlugins } = setupDotfilesPluginsDir(shellRoot);
      const shellFixture = makeMarketplaceFixtureEnv(shellRoot, {
        listPayload: listWithPersonalSource(shellPlugins),
        pluginListPayload: buildPersonalPluginListPayload(shellPlugins, []),
      });
      const shellInstall = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        shellFixture.env,
      );
      expect(shellInstall.exitCode).toBe(0);
      expect(codexCallsOf(shellFixture.logFile)).toEqual([]);

      const noCodexRoot = join(root, "no-codex");
      const { home: noCodexHome, stateHome: noCodexState } =
        setupDotfilesPluginsDir(noCodexRoot);
      const noCodexFixture = makeMarketplaceFixtureEnv(noCodexRoot, null);
      expect(runInstallDesktop(noCodexFixture.env).exitCode).toBe(0);
      const noCodexCheck = runCheckDesktop(
        noCodexHome,
        noCodexState,
        noCodexFixture.env,
      );
      expect(noCodexCheck.exitCode).toBe(0);
      expect(noCodexCheck.parsed).toMatchObject({
        result: { causeCode: "SUCCESS_UNCHANGED", data: { ok: true } },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("malformed plugin list or marketplace remove JSON fails closed with Repair and zero remove calls on bad list", () => {
    const root = testFolder("setup-72-malformed-");
    try {
      const { home, stateHome, pluginsDir } = setupDotfilesPluginsDir(root);
      const badListFixture = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithPersonalSource(pluginsDir),
        rawPluginListStdout: '{"installed":[{"name":"proof","enabled":"yes"}]}',
      });

      const badListInstall = runInstallDesktop(badListFixture.env);
      expect(badListInstall.exitCode).toBe(3);
      expect(badListInstall.parsed).toMatchObject({
        result: { outcome: "failed" },
      });
      expect(envelopeMessage(badListInstall.parsed)).toContain("Repair:");
      expect(
        codexCallsOf(badListFixture.logFile).some((line) =>
          line.startsWith("codex plugin marketplace remove "),
        ),
      ).toBe(false);

      const badListCheck = runCheckDesktop(home, stateHome, badListFixture.env);
      expect(badListCheck.exitCode).toBe(3);
      expect(badListCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
          data: { ok: false, codexMarketplaces: [] },
        },
      });
      expect(envelopeMessage(badListCheck.parsed)).toContain("Repair:");

      const badRemoveRoot = join(root, "bad-remove");
      const { pluginsDir: badRemovePlugins } =
        setupDotfilesPluginsDir(badRemoveRoot);
      const badRemoveFixture = makeMarketplaceFixtureEnv(badRemoveRoot, {
        listPayload: listWithPersonalSource(badRemovePlugins),
        pluginListPayload: buildPersonalPluginListPayload(badRemovePlugins, []),
        rawRemoveStdout: '{"marketplaceName":"personal"',
      });
      const badRemoveInstall = runInstallDesktop(badRemoveFixture.env);
      expect(badRemoveInstall.exitCode).toBe(3);
      expect(badRemoveInstall.parsed).toMatchObject({
        result: { outcome: "failed" },
      });
      expect(envelopeMessage(badRemoveInstall.parsed)).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
