import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import {
  expectedDeclaredCodexMarketplaces,
  type FakeCodexOptions,
  type RecordedCodexMarketplaceEntry,
  type RecordedCodexMarketplacePayload,
  recordedCodexMarketplacePayload,
  writeFakeCodexBinary,
} from "./support/codex-marketplace-fixture.ts";
import {
  makeInstallStubBin,
  readStubCalls,
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import {
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function makeMarketplaceFixtureEnv(
  root: string,
  codexOptions?: FakeCodexOptions | null,
) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  seedPointerTargets(home);
  seedAppRepoCommands(home);
  const { binDir, logFile } = makeInstallStubBin(root);
  if (codexOptions !== null) {
    writeFakeCodexBinary(binDir, logFile, codexOptions);
  }
  return {
    home,
    stateHome,
    logFile,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}

function buildListWithStates(
  home: string,
  states: readonly ("absent" | "matching" | "drifted")[],
  extraEntries: readonly RecordedCodexMarketplaceEntry[] = [],
): RecordedCodexMarketplacePayload {
  const entries: RecordedCodexMarketplaceEntry[] = [...extraEntries];
  for (const [index, spec] of expectedDeclaredCodexMarketplaces.entries()) {
    const state = states[index] ?? "absent";
    if (state === "absent") continue;
    entries.push({
      name: spec.name,
      root: join(home, ".codex", ".tmp", "marketplaces", spec.name),
      marketplaceSource: {
        sourceType: "git",
        source:
          state === "matching"
            ? spec.source
            : `https://example.invalid/${spec.name}.git`,
      },
    });
  }
  return { marketplaces: entries };
}

describe("Claude vendored marketplace and plugin owned keys (AC-1)", () => {
  test("install adds nathanvale-vendored marketplace and enabled plugin with only source owned, and second install changes no byte", () => {
    const root = testFolder("setup-71-ac1-");
    try {
      const { home, env } = makeMarketplaceFixtureEnv(root, null);
      const claudeDir = join(home, ".claude");
      const claudeSettingsPath = join(claudeDir, "settings.json");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        claudeSettingsPath,
        `${JSON.stringify(
          {
            extraKnownMarketplaces: {
              "nathanvale-vendored": {
                source: { source: "github", repo: "old/wrong" },
                autoUpdate: true,
              },
            },
          },
          null,
          2,
        )}\n`,
      );

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const merged = readJsonObject(claudeSettingsPath);
      const marketplaces: unknown = Reflect.get(
        merged,
        "extraKnownMarketplaces",
      );
      if (typeof marketplaces !== "object" || marketplaces === null) {
        throw new Error("Expected extraKnownMarketplaces object.");
      }
      expect(Reflect.get(marketplaces, "nathanvale-vendored")).toEqual({
        source: {
          source: "github",
          repo: "nathanvale/skills-vendored",
        },
      });
      const enabledPlugins: unknown = Reflect.get(merged, "enabledPlugins");
      expect(enabledPlugins).toMatchObject({
        "nathanvale-skills-vendored@nathanvale-vendored": true,
      });

      const bytesAfterFirst = readFileSync(claudeSettingsPath);
      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(second.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: { changedCount: 0 },
        },
      });
      expect(readFileSync(claudeSettingsPath).equals(bytesAfterFirst)).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("negative control: fixture with wrong repo for nathanvale-vendored is reported as drift by setup check", () => {
    const root = testFolder("setup-71-ac1-control-");
    try {
      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, null);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const claudeSettingsPath = join(home, ".claude", "settings.json");
      const doc = readJsonObject(claudeSettingsPath);
      const marketplaces: unknown = Reflect.get(doc, "extraKnownMarketplaces");
      if (typeof marketplaces !== "object" || marketplaces === null) {
        throw new Error("Expected extraKnownMarketplaces object.");
      }
      Reflect.set(marketplaces, "nathanvale-vendored", {
        source: { source: "github", repo: "someone/wrong-vendored" },
      });
      writeFileSync(claudeSettingsPath, `${JSON.stringify(doc, null, 2)}\n`);

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            ownedKeys: [
              {
                destination: "~/.claude/settings.json",
                status: "different",
                driftedKeys: ["/extraKnownMarketplaces/nathanvale-vendored"],
              },
              {
                destination: "~/.codex/hooks.json",
                status: "in-place",
              },
              {
                destination: "~/.gemini/config/hooks.json",
                status: "in-place",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("Codex marketplaces install and check (AC-2, AC-3)", () => {
  test("install adds each declared unlisted marketplace once after tools, skips listed names, and never writes config.toml", () => {
    const root = testFolder("setup-71-ac2-");
    try {
      const unlistedNames = new Set(["nathanvale-vendored", "monash-plugins"]);
      const partialList = {
        marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
          (entry) => !unlistedNames.has(entry.name),
        ),
      };
      const { home, logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: partialList,
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const calls = readStubCalls(logFile);
      const codexCalls = calls.filter((line) => line.startsWith("codex "));
      expect(codexCalls).toEqual([
        "codex plugin marketplace list --json",
        "codex plugin marketplace add git@github.com:nathanvale/skills-vendored.git",
        "codex plugin marketplace add git@github.com:nathanvale/monash-plugins.git",
      ]);

      const lastToolCallIndex = Math.max(
        calls.findIndex((line) => line.startsWith("brew bundle")),
        calls.findIndex((line) => line.startsWith("mise install")),
      );
      const firstCodexCallIndex = calls.findIndex((line) =>
        line.startsWith("codex "),
      );
      expect(lastToolCallIndex).toBeGreaterThanOrEqual(0);
      expect(firstCodexCallIndex).toBeGreaterThan(lastToolCallIndex);

      expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("negative control: already-listed declared marketplaces receive zero add calls", () => {
    const root = testFolder("setup-71-ac2-control-");
    try {
      const { home, logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const codexCalls = readStubCalls(logFile).filter((line) =>
        line.startsWith("codex "),
      );
      expect(codexCalls).toEqual(["codex plugin marketplace list --json"]);
      expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("when codex is absent from PATH, install skips marketplace calls and check reports marketplaces as skipped without drift", () => {
    const root = testFolder("setup-71-codex-absent-");
    try {
      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, null);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.parsed).toMatchObject({
        result: {
          data: {
            codexMarketplaces: expectedDeclaredCodexMarketplaces.map(
              (spec) => ({
                name: spec.name,
                source: spec.source,
                status: "skipped",
                changed: false,
              }),
            ),
          },
        },
      });

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            ok: true,
            codexMarketplaces: expectedDeclaredCodexMarketplaces.map(
              (spec) => ({
                name: spec.name,
                expectedSource: spec.source,
                actualSource: null,
                status: "skipped",
              }),
            ),
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("failed marketplace add reports exit code and stderr and sets install result to failed", () => {
    const root = testFolder("setup-71-add-fail-");
    try {
      const partialList = {
        marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
          (entry) => entry.name !== "nathanvale-vendored",
        ),
      };
      const { env } = makeMarketplaceFixtureEnv(root, {
        listPayload: partialList,
        failAddSource: "git@github.com:nathanvale/skills-vendored.git",
        failAddExitCode: 42,
        failAddStderr: "permission denied adding marketplace",
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: {
          outcome: "failed",
        },
      });
      const message: unknown = Reflect.get(Object(installed.parsed), "message");
      expect(typeof message).toBe("string");
      expect(String(message)).toContain("42");
      expect(String(message)).toContain("permission denied adding marketplace");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("timed-out marketplace add reports timeout and stderr and sets install result to failed", async () => {
    const root = testFolder("setup-71-add-timeout-");
    const previousPath = process.env.PATH;
    try {
      const partialList = {
        marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
          (entry) => entry.name !== "nathanvale-vendored",
        ),
      };
      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: partialList,
        sleepAddSeconds: 2,
        sleepAddStderr: "network stalled adding marketplace",
      });
      process.env.PATH = env.PATH;

      const { contract, setup } = setupCli({
        repoRoot,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
        codexMarketplaceTimeoutMilliseconds: 200,
      });
      const run = runInProcess(contract, setup);
      const timedOut = await run(["install", "--profile", "desktop", "--json"]);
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
      expect(timedOut.envelope.message).toContain(
        "network stalled adding marketplace",
      );
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("AC-3: setup check reports a declared marketplace with a different source as drift with its own cause code and repair, and clean when matching", () => {
    const root = testFolder("setup-71-ac3-");
    try {
      const cleanEnv = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        cleanEnv.env,
      );
      expect(installed.exitCode).toBe(0);

      const cleanCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        cleanEnv.home,
        cleanEnv.stateHome,
        cleanEnv.env,
      );
      expect(cleanCheck.exitCode).toBe(0);
      expect(cleanCheck.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            ok: true,
            codexMarketplaces: expectedDeclaredCodexMarketplaces.map(
              (spec) => ({
                name: spec.name,
                expectedSource: spec.source,
                actualSource: spec.source,
                status: "in-place",
              }),
            ),
          },
        },
      });

      const driftedList = {
        marketplaces: recordedCodexMarketplacePayload.marketplaces.map(
          (entry) =>
            entry.name === "mattpocock"
              ? {
                  ...entry,
                  marketplaceSource: {
                    sourceType: "git",
                    source: "https://github.com/other/skills.git",
                  },
                }
              : entry,
        ),
      };
      const binDir = join(root, "stub-bin");
      writeFakeCodexBinary(binDir, cleanEnv.logFile, {
        listPayload: driftedList,
      });

      const driftedCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        cleanEnv.home,
        cleanEnv.stateHome,
        cleanEnv.env,
      );
      expect(driftedCheck.exitCode).toBe(3);
      expect(driftedCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT",
          repairAction: "Run setup install",
          data: {
            ok: false,
            codexMarketplaces: expectedDeclaredCodexMarketplaces.map((spec) =>
              spec.name === "mattpocock"
                ? {
                    name: "mattpocock",
                    expectedSource: "https://github.com/mattpocock/skills.git",
                    actualSource: "https://github.com/other/skills.git",
                    status: "different",
                  }
                : {
                    name: spec.name,
                    expectedSource: spec.source,
                    actualSource: spec.source,
                    status: "in-place",
                  },
            ),
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const generatedClassCases: readonly {
    readonly label: string;
    readonly states: readonly ("absent" | "matching" | "drifted")[];
  }[] = [
    {
      label: "all declared absent",
      states: ["absent", "absent", "absent", "absent", "absent"],
    },
    {
      label: "all declared matching",
      states: ["matching", "matching", "matching", "matching", "matching"],
    },
    {
      label: "first missing and last drifted",
      states: ["absent", "matching", "matching", "matching", "drifted"],
    },
    {
      label: "middle missing and second drifted",
      states: ["matching", "drifted", "absent", "matching", "matching"],
    },
  ];

  for (const testCase of generatedClassCases) {
    test(`class property: ${testCase.label} reconciles only absent names on install and classifies every state on check`, () => {
      const root = testFolder("setup-71-class-");
      try {
        const home = join(root, "home");
        const listPayload = buildListWithStates(home, testCase.states, [
          {
            name: "openai-curated",
            root: join(home, ".codex", ".tmp", "plugins"),
          },
          {
            name: "null-source-harness",
            root: join(home, ".codex", ".tmp", "null-source"),
            marketplaceSource: { sourceType: null, source: null },
          },
        ]);
        const { stateHome, logFile, env } = makeMarketplaceFixtureEnv(root, {
          listPayload,
        });

        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(0);
        expect(existsSync(join(home, ".codex", "config.toml"))).toBe(false);

        const expectedAddCalls = expectedDeclaredCodexMarketplaces
          .filter((_spec, index) => testCase.states[index] === "absent")
          .map((spec) => `codex plugin marketplace add ${spec.source}`);
        const actualAddCalls = readStubCalls(logFile).filter((line) =>
          line.startsWith("codex plugin marketplace add "),
        );
        expect(actualAddCalls).toEqual(expectedAddCalls);

        const checked = runWithoutMutation(
          ["check", "--profile", "desktop", "--json"],
          home,
          stateHome,
          env,
        );
        const allMatching = testCase.states.every(
          (state) => state === "matching",
        );
        expect(checked.exitCode).toBe(allMatching ? 0 : 3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: allMatching
              ? "SUCCESS_UNCHANGED"
              : "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT",
            data: {
              ok: allMatching,
              codexMarketplaces: expectedDeclaredCodexMarketplaces.map(
                (spec, index) => {
                  const state = testCase.states[index];
                  if (state === "absent") {
                    return {
                      name: spec.name,
                      expectedSource: spec.source,
                      actualSource: null,
                      status: "missing",
                    };
                  }
                  if (state === "drifted") {
                    return {
                      name: spec.name,
                      expectedSource: spec.source,
                      actualSource: `https://example.invalid/${spec.name}.git`,
                      status: "different",
                    };
                  }
                  return {
                    name: spec.name,
                    expectedSource: spec.source,
                    actualSource: spec.source,
                    status: "in-place",
                  };
                },
              ),
            },
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
