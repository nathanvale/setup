import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  buildListWithStates,
  expectedDeclaredCodexMarketplaces,
  makeMarketplaceFixtureEnv,
  recordedCodexMarketplacePayload,
  writeFakeCodexBinary,
} from "./support/codex-marketplace-fixture.ts";
import { readStubCalls, runSetupCli } from "./support/install-fixture.ts";
import { runWithoutMutation } from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const skippedInstallMarketplaces = expectedDeclaredCodexMarketplaces.map(
  (spec) => ({
    name: spec.name,
    source: spec.source,
    status: "skipped",
    changed: false,
  }),
);

const skippedCheckMarketplaces = expectedDeclaredCodexMarketplaces.map(
  (spec) => ({
    name: spec.name,
    expectedSource: spec.source,
    actualSource: null,
    status: "skipped",
  }),
);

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
        "codex plugin marketplace add git@github.com:nathanvale/skills-vendored.git --json",
        "codex plugin marketplace add git@github.com:nathanvale/monash-plugins.git --json",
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
      expect(env.PATH.split(":")).toEqual([
        join(root, "stub-bin"),
        join(root, "system-command-bin"),
      ]);
      expect(Bun.which("codex", { PATH: env.PATH })).toBeNull();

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
          data: { codexMarketplaces: skippedInstallMarketplaces },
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
          data: { ok: true, codexMarketplaces: skippedCheckMarketplaces },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("for the shell profile with codex on PATH, install and check make no codex call and report marketplaces as skipped", () => {
    const root = testFolder("setup-71-shell-skip-");
    try {
      const { home, stateHome, logFile, env } = makeMarketplaceFixtureEnv(
        root,
        {
          listPayload: { marketplaces: [] },
          failAddSource: "git@github.com:nathanvale/skills.git",
          failAddExitCode: 1,
          failAddStderr: "Permission denied (publickey).",
        },
      );

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(installed.parsed).toMatchObject({
        result: {
          data: { codexMarketplaces: skippedInstallMarketplaces },
        },
      });
      expect(
        readStubCalls(logFile).filter((line) => line.startsWith("codex ")),
      ).toEqual([]);

      const checked = runWithoutMutation(
        ["check", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: { ok: true, codexMarketplaces: skippedCheckMarketplaces },
        },
      });
      expect(
        readStubCalls(logFile).filter((line) => line.startsWith("codex ")),
      ).toEqual([]);
    } finally {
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
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT",
          repairAction:
            "Run codex plugin marketplace remove <name>, then setup install",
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
      const driftMessage: unknown = Reflect.get(
        Object(driftedCheck.parsed),
        "message",
      );
      expect(String(driftMessage)).toContain(
        "codex plugin marketplace remove mattpocock",
      );
      expect(String(driftMessage)).toContain("setup install");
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
          .map((spec) => `codex plugin marketplace add ${spec.source} --json`);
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
        const hasDrifted = testCase.states.some((state) => state === "drifted");
        const expectedCauseCode = allMatching
          ? "SUCCESS_UNCHANGED"
          : hasDrifted
            ? "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT"
            : "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT";
        expect(checked.exitCode).toBe(allMatching ? 0 : 3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: expectedCauseCode,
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
