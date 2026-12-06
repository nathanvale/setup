import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { parseCodexMarketplaceOutput } from "../src/shared/codex-marketplaces.ts";
import {
  buildPersonalPluginListPayload,
  makeMarketplaceFixtureEnv,
  recordedCodexMarketplacePayload,
} from "./support/codex-marketplace-fixture.ts";
import {
  readStubCalls,
  runSetupCli,
  writeDoneLayerCutoverLedger,
} from "./support/install-fixture.ts";
import { runWithoutMutation } from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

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

function listWithPersonalEntry(
  marketplaceSource: Record<string, unknown>,
  root: string,
) {
  const rest = recordedCodexMarketplacePayload.marketplaces.filter(
    (entry) => entry.name !== "personal",
  );
  return {
    marketplaces: [
      ...rest,
      {
        name: "personal",
        root,
        marketplaceSource,
      },
    ],
  };
}

function setupHomeWithLedger(root: string): {
  readonly home: string;
  readonly stateHome: string;
  readonly dotfilesDir: string;
  readonly pluginsDir: string;
} {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const dotfilesDir = join(home, "code", "dotfiles");
  const pluginsDir = join(dotfilesDir, "config", "agents", "plugins");
  mkdirSync(pluginsDir, { recursive: true });
  writeDoneLayerCutoverLedger(stateHome, home);
  return { home, stateHome, dotfilesDir, pluginsDir };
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

function assertFailClosedUnresolvable(params: {
  readonly home: string;
  readonly stateHome: string;
  readonly logFile: string;
  readonly env: Readonly<Record<string, string>>;
  readonly expectedPath: string;
  readonly unreadableHome?: boolean;
}) {
  const installed = runInstallDesktop(params.env);
  expect(installed.exitCode).toBe(3);
  expect(installed.parsed).toMatchObject({ result: { outcome: "failed" } });
  const installMessage = envelopeMessage(installed.parsed);
  expect(installMessage).toContain(params.expectedPath);
  expect(installMessage).toContain("Repair:");
  expect(codexCallsOf(params.logFile)).toEqual([
    "codex plugin marketplace list --json",
  ]);

  const checked =
    params.unreadableHome === true
      ? runSetupCli(["check", "--profile", "desktop", "--json"], params.env)
      : runCheckDesktop(params.home, params.stateHome, params.env);
  expect(checked.exitCode).toBe(3);
  expect(checked.parsed).toMatchObject({
    result: {
      causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
      data: { ok: false, codexMarketplaces: [] },
    },
  });
  const checkMessage = envelopeMessage(checked.parsed);
  expect(checkMessage).toContain(params.expectedPath);
  expect(checkMessage).toContain("Repair:");
  expect(checkMessage).not.toContain("retire-ready");
  expect(
    codexCallsOf(params.logFile).some(
      (line) =>
        line.startsWith("codex plugin list ") ||
        line.startsWith("codex plugin marketplace remove "),
    ),
  ).toBe(false);
}

describe("Codex dotfiles personal marketplace gate safety", () => {
  test("permission-denied source path inside dotfiles fails closed in install and check with Repair and zero remove calls", () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      process.stderr.write(
        "setup-72-eacces-source: skipped, running as root where POSIX directory modes do not bind\n",
      );
      return;
    }
    const root = testFolder("setup-72-eacces-source-");
    const { home, stateHome, dotfilesDir } = setupHomeWithLedger(root);
    const lockedParent = join(dotfilesDir, "locked-parent");
    const lockedPlugins = join(lockedParent, "plugins");
    mkdirSync(lockedPlugins, { recursive: true });
    chmodSync(lockedParent, 0o000);
    try {
      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        rawListStdout: JSON.stringify(
          listWithPersonalEntry(
            { sourceType: "local", source: lockedPlugins },
            lockedPlugins,
          ),
        ),
        pluginListPayload: buildPersonalPluginListPayload(lockedPlugins, []),
      });
      assertFailClosedUnresolvable({
        home,
        stateHome,
        logFile,
        env,
        expectedPath: lockedPlugins,
        unreadableHome: true,
      });
    } finally {
      chmodSync(lockedParent, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("symlink loop source inside dotfiles fails closed in install and check with Repair and zero remove calls", () => {
    const root = testFolder("setup-72-eloop-source-");
    try {
      const { home, stateHome, dotfilesDir } = setupHomeWithLedger(root);
      const loopA = join(dotfilesDir, "loop-a");
      const loopB = join(dotfilesDir, "loop-b");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);

      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        rawListStdout: JSON.stringify(
          listWithPersonalEntry({ sourceType: "local", source: loopA }, loopA),
        ),
        pluginListPayload: buildPersonalPluginListPayload(loopA, []),
      });
      assertFailClosedUnresolvable({
        home,
        stateHome,
        logFile,
        env,
        expectedPath: loopA,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("symlink loop at ~/code/dotfiles root fails closed in install and check with Repair and zero remove calls", () => {
    const root = testFolder("setup-72-eloop-root-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const codeDir = join(home, "code");
      const otherPlugins = join(codeDir, "other-plugins");
      mkdirSync(otherPlugins, { recursive: true });
      writeDoneLayerCutoverLedger(stateHome, home);

      const dotfilesRoot = join(codeDir, "dotfiles");
      const dotfilesLoop = join(codeDir, "dotfiles-loop");
      symlinkSync(dotfilesLoop, dotfilesRoot);
      symlinkSync(dotfilesRoot, dotfilesLoop);

      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        rawListStdout: JSON.stringify(
          listWithPersonalEntry(
            { sourceType: "local", source: otherPlugins },
            otherPlugins,
          ),
        ),
        pluginListPayload: buildPersonalPluginListPayload(otherPlugins, []),
      });
      assertFailClosedUnresolvable({
        home,
        stateHome,
        logFile,
        env,
        expectedPath: dotfilesRoot,
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("missing source path under ~/code/dotfiles keeps ancestor walk and retires personal when unblocked", () => {
    const root = testFolder("setup-72-missing-ancestor-");
    try {
      const { home, stateHome, dotfilesDir } = setupHomeWithLedger(root);
      const missingPlugins = join(
        dotfilesDir,
        "config",
        "agents",
        "removed-plugins",
      );

      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        rawListStdout: JSON.stringify(
          listWithPersonalEntry(
            { sourceType: "local", source: missingPlugins },
            missingPlugins,
          ),
        ),
        pluginListPayload: buildPersonalPluginListPayload(missingPlugins, []),
      });

      const checked = runCheckDesktop(home, stateHome, env);
      expect(checked.exitCode).toBe(3);
      expect(codexMarketplacesOf(checked.parsed)).toContainEqual({
        name: "personal",
        expectedSource: null,
        actualSource: missingPlugins,
        status: "retire-ready",
      });

      const installed = runInstallDesktop(env);
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(codexCallsOf(logFile)).toContain(
        "codex plugin marketplace remove personal --json",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const nonLocalSourceTypeCases: readonly {
    readonly label: string;
    readonly buildSource: (pluginsDir: string) => Record<string, unknown>;
  }[] = [
    {
      label: "git sourceType with dotfiles path",
      buildSource: (pluginsDir) => ({
        sourceType: "git",
        source: pluginsDir,
      }),
    },
    {
      label: "github sourceType with dotfiles path",
      buildSource: (pluginsDir) => ({
        sourceType: "github",
        source: pluginsDir,
      }),
    },
    {
      label: "empty string sourceType with dotfiles path",
      buildSource: (pluginsDir) => ({
        sourceType: "",
        source: pluginsDir,
      }),
    },
    {
      label: "null sourceType with dotfiles path",
      buildSource: (pluginsDir) => ({
        sourceType: null,
        source: pluginsDir,
      }),
    },
    {
      label: "absent sourceType with dotfiles path",
      buildSource: (pluginsDir) => ({
        source: pluginsDir,
      }),
    },
  ];

  for (const testCase of nonLocalSourceTypeCases) {
    test(`personal with non-local sourceType (${testCase.label}) is untouched and unreported in install and check`, () => {
      const root = testFolder("setup-72-non-local-type-");
      try {
        const { home, stateHome, pluginsDir } = setupHomeWithLedger(root);
        const { logFile, env } = makeMarketplaceFixtureEnv(root, {
          rawListStdout: JSON.stringify(
            listWithPersonalEntry(testCase.buildSource(pluginsDir), pluginsDir),
          ),
          pluginListPayload: buildPersonalPluginListPayload(pluginsDir, []),
        });

        const installed = runInstallDesktop(env);
        expect({
          exitCode: installed.exitCode,
          stderr: installed.stderr,
        }).toEqual({ exitCode: 0, stderr: "" });
        expect(codexCallsOf(logFile)).toEqual([
          "codex plugin marketplace list --json",
        ]);
        expect(
          codexMarketplacesOf(installed.parsed).some(
            (item) => Reflect.get(Object(item), "name") === "personal",
          ),
        ).toBe(false);

        const checked = runCheckDesktop(home, stateHome, env);
        expect(checked.exitCode).toBe(0);
        expect(checked.parsed).toMatchObject({
          result: { causeCode: "SUCCESS_UNCHANGED", data: { ok: true } },
        });
        expect(
          codexMarketplacesOf(checked.parsed).some(
            (item) => Reflect.get(Object(item), "name") === "personal",
          ),
        ).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("parseCodexMarketplaceOutput preserves sourceType alongside source for local, git, and null entries", () => {
    const fixturePersonalPath = "/fixture/code/dotfiles/config/agents/plugins";
    const parsed = parseCodexMarketplaceOutput(
      JSON.stringify(
        listWithPersonalEntry(
          { sourceType: "local", source: fixturePersonalPath },
          fixturePersonalPath,
        ),
      ),
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.get("personal")).toEqual({
      sourceType: "local",
      source: fixturePersonalPath,
    });
    expect(parsed?.get("nathanvale")).toEqual({
      sourceType: "git",
      source: "git@github.com:nathanvale/skills.git",
    });
    expect(parsed?.get("openai-curated")).toEqual({
      sourceType: null,
      source: null,
    });
  });
});
