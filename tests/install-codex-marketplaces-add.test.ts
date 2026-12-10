import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ProgramRequest, ProgramsCapability } from "agent-cli-kernel";
import { runInProcess } from "agent-cli-kernel";
import {
  gitHardening as runnerGitHardening,
  repositoryLocation as runnerRepositoryLocation,
} from "../scripts/git-environment.ts";
import { setupCli } from "../src/commands.ts";
import {
  gitProgramEnvOverrides,
  isConfirmedProgramResult,
  runInspectProgram,
} from "../src/shared/programs.ts";
import {
  makeMarketplaceFixtureEnv,
  recordedCodexMarketplacePayload,
} from "./support/codex-marketplace-fixture.ts";
import {
  makeSystemCommandBin,
  readStubCalls,
  runSetupCli,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function envelopeMessage(parsed: unknown): string {
  return String(Reflect.get(Object(parsed), "message"));
}

function listWithout(names: readonly string[]) {
  const excluded = new Set(names);
  return {
    marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
      (entry) => !excluded.has(entry.name),
    ),
  };
}

describe("Codex marketplace add registered-name verification and Git environment", () => {
  test("install runs codex plugin marketplace add <source> --json and succeeds when marketplaceName matches", () => {
    const root = testFolder("setup-71-add-json-ok-");
    try {
      const { logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithout(["nathanvale-vendored"]),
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
      expect(codexCalls).toEqual([
        "codex plugin marketplace list --json",
        "codex plugin marketplace add git@github.com:nathanvale/skills-vendored.git --json",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install fails and stops later steps without removing when Codex registers a different marketplaceName", () => {
    const root = testFolder("setup-71-add-mismatch-");
    try {
      const source = "git@github.com:nathanvale/skills-vendored.git";
      const { home, logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithout(["nathanvale-vendored", "monash-plugins"]),
        addNameOverrides: { [source]: "skills-vendored-other" },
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
      expect(message).toContain("nathanvale-vendored");
      expect(message).toContain("skills-vendored-other");
      expect(message).toContain(source);
      expect(message).toContain("Repair:");
      expect(message).toContain("config/codex-marketplaces.json");
      expect(message).toContain(
        "codex plugin marketplace remove skills-vendored-other",
      );
      expect(message).toContain("setup install");

      const calls = readStubCalls(logFile);
      const codexCalls = calls.filter((line) => line.startsWith("codex "));
      expect(codexCalls).toEqual([
        "codex plugin marketplace list --json",
        `codex plugin marketplace add ${source} --json`,
      ]);
      expect(
        calls.some((line) =>
          line.startsWith("codex plugin marketplace remove"),
        ),
      ).toBe(false);
      expect(
        calls.some((line) => line.startsWith("git ") || line.startsWith("gh ")),
      ).toBe(false);
      expect(existsSync(join(home, ".config", "setup", "profile"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const malformedAddPayloads: readonly {
    readonly label: string;
    readonly rawAddStdout: string;
  }[] = [
    { label: "truncated JSON", rawAddStdout: '{"marketplaceName":"nathanvale' },
    { label: "empty output", rawAddStdout: "" },
    { label: "JSON array", rawAddStdout: '["nathanvale-vendored"]' },
    {
      label: "missing marketplaceName",
      rawAddStdout: JSON.stringify({
        installedRoot: "/fixture/marketplaces/nathanvale-vendored",
        alreadyAdded: false,
      }),
    },
    {
      label: "non-string marketplaceName",
      rawAddStdout: JSON.stringify({
        marketplaceName: 42,
        installedRoot: "/fixture/marketplaces/nathanvale-vendored",
        alreadyAdded: false,
      }),
    },
    {
      label: "blank marketplaceName",
      rawAddStdout: JSON.stringify({
        marketplaceName: "   ",
        installedRoot: "/fixture/marketplaces/nathanvale-vendored",
        alreadyAdded: false,
      }),
    },
    {
      label: "missing installedRoot",
      rawAddStdout: JSON.stringify({
        marketplaceName: "nathanvale-vendored",
        alreadyAdded: false,
      }),
    },
    {
      label: "non-boolean alreadyAdded",
      rawAddStdout: JSON.stringify({
        marketplaceName: "nathanvale-vendored",
        installedRoot: "/fixture/marketplaces/nathanvale-vendored",
        alreadyAdded: "false",
      }),
    },
  ];

  for (const testCase of malformedAddPayloads) {
    test(`install refuses malformed add --json output (${testCase.label}) with Repair and stops later steps`, () => {
      const root = testFolder("setup-71-add-malformed-");
      try {
        const { logFile, env } = makeMarketplaceFixtureEnv(root, {
          listPayload: listWithout(["nathanvale-vendored", "monash-plugins"]),
          rawAddStdout: testCase.rawAddStdout,
        });

        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(3);
        expect(installed.parsed).toMatchObject({
          result: { outcome: "failed" },
        });
        expect(envelopeMessage(installed.parsed)).toContain("Repair:");

        const codexCalls = readStubCalls(logFile).filter((line) =>
          line.startsWith("codex "),
        );
        expect(codexCalls).toEqual([
          "codex plugin marketplace list --json",
          "codex plugin marketplace add git@github.com:nathanvale/skills-vendored.git --json",
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("install strips caller Git repository location variables and sets Git hardening for marketplace add", () => {
    const root = testFolder("setup-71-add-git-env-");
    try {
      const addEnvLogFile = join(root, "codex-add-env.log");
      const { env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithout(["nathanvale-vendored"]),
        addEnvLogFile,
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        {
          ...env,
          GIT_DIR: join(root, "caller-repo", ".git"),
          GIT_WORK_TREE: join(root, "caller-repo"),
          GIT_INDEX_FILE: join(root, "caller-repo", ".git", "index"),
          GIT_OBJECT_DIRECTORY: join(root, "caller-repo", ".git", "objects"),
          GIT_ALTERNATE_OBJECT_DIRECTORIES: join(root, "caller-repo", "alt"),
          GIT_COMMON_DIR: join(root, "caller-repo", ".git"),
        },
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const envLines = readFileSync(addEnvLogFile, "utf8").trim().split("\n");
      expect(envLines).toEqual([
        [
          "GIT_DIR=<unset>",
          "GIT_WORK_TREE=<unset>",
          "GIT_INDEX_FILE=<unset>",
          "GIT_OBJECT_DIRECTORY=<unset>",
          "GIT_ALTERNATE_OBJECT_DIRECTORIES=<unset>",
          "GIT_COMMON_DIR=<unset>",
          "GIT_OPTIONAL_LOCKS=0",
          "GIT_NO_LAZY_FETCH=1",
          "GIT_TERMINAL_PROMPT=0",
          "GIT_NO_REPLACE_OBJECTS=1",
        ].join(" "),
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("src/shared/programs.ts gitProgramEnvOverrides matches scripts/git-environment.ts repositoryLocation and gitHardening", () => {
    const expected: Record<string, string | undefined> = {
      ...Object.fromEntries(
        runnerRepositoryLocation.map((name) => [name, undefined]),
      ),
      ...runnerGitHardening,
    };
    expect(gitProgramEnvOverrides).toEqual(expected);
  });

  test("runInspectProgram fails closed without invoking the program when env is absent or validatePath is omitted", async () => {
    const root = testFolder("setup-71-env-wrapper-guard-");
    const previousPath = process.env.PATH;
    try {
      const { home, stateHome } = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });
      const { contract } = setupCli({
        repoRoot,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
      });
      const validatePath = (value: string) => contract.boundary.path(value);
      const codexExecutable = validatePath(join(root, "stub-bin", "codex"));

      const invoked: ProgramRequest[] = [];
      const programs: ProgramsCapability = {
        inspect: (request) => {
          invoked.push(request);
          return Promise.resolve({
            stdout: "",
            stderr: "",
            exitCode: 0,
            terminationConfirmed: true,
            outputTruncated: false,
          });
        },
        supplied: () => {
          throw new Error("unexpected supplied call");
        },
        domain: () => {
          throw new Error("unexpected domain call");
        },
      };

      const omittedValidatorResult = await runInspectProgram(
        programs,
        codexExecutable,
        ["plugin", "marketplace", "list", "--json"],
        gitProgramEnvOverrides,
      );
      expect(invoked).toEqual([]);
      expect(omittedValidatorResult.exitCode).toBeNull();
      expect(isConfirmedProgramResult(omittedValidatorResult, false)).toBe(
        false,
      );
      expect(omittedValidatorResult.stderr.toLowerCase()).toContain(
        "environment",
      );

      process.env.PATH = join(root, "stub-bin");
      expect(Bun.which("codex", { PATH: process.env.PATH })).not.toBeNull();
      expect(Bun.which("env", { PATH: process.env.PATH })).toBeNull();

      const missingEnvResult = await runInspectProgram(
        programs,
        codexExecutable,
        ["plugin", "marketplace", "list", "--json"],
        gitProgramEnvOverrides,
        validatePath,
      );
      expect(invoked).toEqual([]);
      expect(missingEnvResult.exitCode).toBeNull();
      expect(isConfirmedProgramResult(missingEnvResult, false)).toBe(false);
      expect(missingEnvResult.stderr).toContain("env");
      expect(missingEnvResult.stderr).toContain("PATH");
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install fails closed at codex-marketplaces with Repair and stops later steps when PATH holds codex but no env", async () => {
    const root = testFolder("setup-71-codex-no-env-");
    const previousPath = process.env.PATH;
    try {
      const { home, stateHome, logFile } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithout(["nathanvale-vendored", "monash-plugins"]),
      });
      const { binDir: systemBinDir } = makeSystemCommandBin(root);
      const stubBinDir = join(root, "stub-bin");
      process.env.PATH = `${stubBinDir}:${systemBinDir}`;

      const { contract, setup } = setupCli({
        repoRoot,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
        onBeforeSeedPublish: () => {
          rmSync(join(systemBinDir, "env"), { force: true });
        },
      });
      const run = runInProcess(contract, setup);
      const installed = await run([
        "install",
        "--profile",
        "desktop",
        "--json",
      ]);

      expect(Bun.which("codex", { PATH: process.env.PATH })).not.toBeNull();
      expect(Bun.which("env", { PATH: process.env.PATH })).toBeNull();
      expect(installed).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
            outcome: "failed",
          },
        },
      });
      if (installed.kind !== "envelope") {
        throw new Error(`Unexpected result kind: ${installed.kind}`);
      }
      expect(installed.envelope.message).toContain("nathanvale-vendored");
      expect(installed.envelope.message).toContain("env");
      expect(installed.envelope.message).toContain("PATH");
      expect(installed.envelope.message).toContain(
        "Repair: put env on PATH, then run setup install.",
      );

      const calls = readStubCalls(logFile);
      const codexCalls = calls.filter((line) => line.startsWith("codex "));
      expect(codexCalls).toEqual(["codex plugin marketplace list --json"]);
      expect(
        calls.some((line) => line.startsWith("git ") || line.startsWith("gh ")),
      ).toBe(false);
      expect(existsSync(join(home, ".config", "setup", "profile"))).toBe(false);
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install fails closed before running brew or codex add when PATH holds codex but no env from the start", () => {
    const root = testFolder("setup-71-no-env-start-");
    try {
      const { home, logFile, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: listWithout(["nathanvale-vendored"]),
      });
      const { binDir: systemBinDir } = makeSystemCommandBin(root, [
        "basename",
        "chmod",
        "dirname",
        "mkdir",
        "sleep",
        "tr",
      ]);
      const pathWithoutEnv = `${join(root, "stub-bin")}:${systemBinDir}`;
      expect(Bun.which("codex", { PATH: pathWithoutEnv })).not.toBeNull();
      expect(Bun.which("env", { PATH: pathWithoutEnv })).toBeNull();

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        { ...env, PATH: pathWithoutEnv },
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: { outcome: "failed" },
      });

      const calls = readStubCalls(logFile);
      expect(calls.some((line) => line.startsWith("brew "))).toBe(false);
      expect(
        calls.some((line) => line.startsWith("codex plugin marketplace add ")),
      ).toBe(false);
      expect(
        calls.some((line) => line.startsWith("git ") || line.startsWith("gh ")),
      ).toBe(false);
      expect(existsSync(join(home, ".config", "setup", "profile"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
