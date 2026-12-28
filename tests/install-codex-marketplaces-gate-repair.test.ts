import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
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
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const expectedPluginListRepair =
  "Repair: run codex plugin list --json -m personal to inspect the Codex error, fix Codex, then run setup install.";
const expectedRemoveRepair =
  "Repair: inspect the Codex error or run codex plugin marketplace remove personal, then run setup install.";

function envelopeMessage(parsed: unknown): string {
  return String(Reflect.get(Object(parsed), "message"));
}

function codexCallsOf(logFile: string): readonly string[] {
  return readStubCalls(logFile).filter((line) => line.startsWith("codex "));
}

function listWithPersonalSource(source: string) {
  const rest = recordedCodexMarketplacePayload.marketplaces.filter(
    (entry) => entry.name !== "personal",
  );
  return {
    marketplaces: [
      ...rest,
      {
        name: "personal",
        root: source,
        marketplaceSource: { sourceType: "local", source },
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

function runInstallWithMarketplaceTimeout(params: {
  readonly home: string;
  readonly stateHome: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMilliseconds: number;
}): {
  readonly exitCode: number;
  readonly parsed: unknown;
  readonly stderr: string;
} {
  const script = [
    'import { join } from "node:path";',
    'import { runInProcess } from "agent-cli-kernel";',
    'import { setupCli } from "./src/commands.ts";',
    "const { contract, setup } = setupCli({",
    `  repoRoot: ${JSON.stringify(repoRoot)},`,
    `  home: ${JSON.stringify(params.home)},`,
    `  stateRoot: join(${JSON.stringify(params.stateHome)}, "setup"),`,
    '  platform: "darwin",',
    `  codexMarketplaceTimeoutMilliseconds: ${String(params.timeoutMilliseconds)},`,
    "});",
    'const result = await runInProcess(contract, setup)(["install", "--profile", "desktop", "--json"]);',
    "console.log(JSON.stringify(result));",
  ].join("\n");
  const spawnEnv: Record<string, string | undefined> = {
    ...process.env,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    ...params.env,
  };
  if (!Object.hasOwn(params.env, "XDG_DATA_HOME")) {
    delete spawnEnv.XDG_DATA_HOME;
  }
  const child = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: repoRoot,
    env: spawnEnv,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const stdout = child.stdout.toString();
  return {
    exitCode: child.exitCode,
    parsed: stdout.trim().startsWith("{") ? JSON.parse(stdout) : null,
    stderr: child.stderr.toString(),
  };
}

describe("Codex plugin list failure repairs in install", () => {
  const pluginListFailureCases: readonly {
    readonly label: string;
    readonly makeOptions: (pluginsDir: string) => {
      readonly pluginListPayload?: ReturnType<
        typeof buildPersonalPluginListPayload
      >;
      readonly rawPluginListStdout?: string;
      readonly pluginListExitCode?: number;
      readonly pluginListStderr?: string;
      readonly pluginListPadStderr?: boolean;
    };
    readonly expectedDetails: readonly string[];
  }[] = [
    {
      label: "non-zero exit",
      makeOptions: () => ({
        pluginListExitCode: 23,
        pluginListStderr: "codex plugin list failed on lock",
        rawPluginListStdout: "",
      }),
      expectedDetails: ["exit 23", "codex plugin list failed on lock"],
    },
    {
      label: "malformed output",
      makeOptions: () => ({
        rawPluginListStdout: '{"installed":[{"name":"proof","enabled":"yes"}]}',
      }),
      expectedDetails: ["invalid JSON or duplicate plugin names"],
    },
    {
      label: "duplicate plugin names",
      makeOptions: (pluginsDir) => ({
        pluginListPayload: buildPersonalPluginListPayload(pluginsDir, [
          { name: "proof", enabled: true },
          { name: "proof", enabled: false },
        ]),
      }),
      expectedDetails: ["invalid JSON or duplicate plugin names"],
    },
    {
      label: "truncated output",
      makeOptions: (pluginsDir) => ({
        pluginListPayload: buildPersonalPluginListPayload(pluginsDir, []),
        pluginListPadStderr: true,
      }),
      expectedDetails: ["output truncated"],
    },
  ];

  for (const testCase of pluginListFailureCases) {
    test(`plugin list failure (${testCase.label}) uses plugin-list repair without suggesting or calling remove`, () => {
      const root = testFolder("setup-72-plugin-list-repair-");
      try {
        const { pluginsDir } = setupDotfilesPluginsDir(root);
        const { logFile, env } = makeMarketplaceFixtureEnv(root, {
          listPayload: listWithPersonalSource(pluginsDir),
          ...testCase.makeOptions(pluginsDir),
        });

        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(3);
        expect(installed.parsed).toMatchObject({
          result: { outcome: "failed" },
        });
        const message = envelopeMessage(installed.parsed);
        for (const detail of testCase.expectedDetails) {
          expect(message).toContain(detail);
        }
        expect(message).toContain(expectedPluginListRepair);
        expect(message).not.toContain("marketplace remove");
        expect(
          codexCallsOf(logFile).some((line) =>
            line.startsWith("codex plugin marketplace remove "),
          ),
        ).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("plugin list timeout uses plugin-list repair without suggesting or calling remove", () => {
    const root = testFolder("setup-72-plugin-list-timeout-");
    try {
      const { home, stateHome, pluginsDir } = setupDotfilesPluginsDir(root);
      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithPersonalSource(pluginsDir),
        sleepPluginListSeconds: 60,
        sleepPluginListStderr: "plugin list stalled on lock",
      });

      const timedOut = runInstallWithMarketplaceTimeout({
        home,
        stateHome,
        env,
        timeoutMilliseconds: stalledStepTimeoutMilliseconds,
      });
      expect({ exitCode: timedOut.exitCode, stderr: timedOut.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(timedOut.parsed).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
            outcome: "failed",
          },
        },
      });
      const envelope: unknown = Reflect.get(
        Object(timedOut.parsed),
        "envelope",
      );
      const message = envelopeMessage(envelope);
      expect(message).toContain("timed out");
      expect(message).toContain("plugin list stalled on lock");
      expect(message).toContain(expectedPluginListRepair);
      expect(message).not.toContain("marketplace remove");
      expect(
        codexCallsOf(logFile).some((line) =>
          line.startsWith("codex plugin marketplace remove "),
        ),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("failed marketplace remove keeps its own remove repair", () => {
    const root = testFolder("setup-72-remove-repair-");
    try {
      const { pluginsDir } = setupDotfilesPluginsDir(root);
      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithPersonalSource(pluginsDir),
        pluginListPayload: buildPersonalPluginListPayload(pluginsDir, []),
        failRemoveName: "personal",
        failRemoveExitCode: 19,
        failRemoveStderr: "marketplace remove permission denied",
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: { outcome: "failed" },
      });
      const message = envelopeMessage(installed.parsed);
      expect(message).toContain("exit 19");
      expect(message).toContain("marketplace remove permission denied");
      expect(message).toContain(expectedRemoveRepair);
      expect(codexCallsOf(logFile)).toContain(
        "codex plugin marketplace remove personal --json",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
