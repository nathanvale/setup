import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  type CliRun,
  makeInstallStubBin,
  runSetupCli,
  seedAppRepoCommands,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const expectedPointers = [
  { harness: "claude", destination: "~/.claude/CLAUDE.md" },
  { harness: "codex", destination: "~/.codex/AGENTS.md" },
  { harness: "gemini", destination: "~/.gemini/GEMINI.md" },
  { harness: "pi", destination: "~/.pi/agent/AGENTS.md" },
] as const;

function runWithoutMutation(
  argv: readonly string[],
  home: string,
  stateHome: string,
  env: Readonly<Record<string, string>>,
): CliRun {
  const beforeHome = captureFingerprint(home);
  const beforeState = captureFingerprint(stateHome);
  const ran = runSetupCli(argv, env);
  expect(compareFingerprints(beforeHome, captureFingerprint(home)).equal).toBe(
    true,
  );
  expect(
    compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
  ).toBe(true);
  return ran;
}

describe("instruction pointer target checks", () => {
  test("check reports missing pointer targets as drift with missing paths and exits 3 while install succeeds unchanged", () => {
    const root = testFolder("pointers-missing-targets-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const missingGlobal = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(missingGlobal.exitCode).toBe(3);
      expect(missingGlobal.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            pointers: expectedPointers.map((entry) => ({
              harness: entry.harness,
              destination: entry.destination,
              status: "missing-target",
              missingTargets: ["~/code/setup/pointer/global.md"],
            })),
          },
        },
      });
      expect(missingGlobal.stdout).toContain("~/code/setup/pointer/global.md");

      const missingHuman = runWithoutMutation(
        ["check", "--profile", "desktop"],
        home,
        stateHome,
        env,
      );
      expect(missingHuman.exitCode).toBe(3);
      expect(`${missingHuman.stdout}\n${missingHuman.stderr}`).toContain(
        "~/code/setup/pointer/global.md",
      );

      mkdirSync(join(home, "code", "setup", "pointer"), { recursive: true });
      writeFileSync(
        join(home, "code", "setup", "pointer", "global.md"),
        "# ok\n",
      );
      seedAppRepoCommands(home);

      const cleanCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect({
        exitCode: cleanCheck.exitCode,
        stderr: cleanCheck.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
