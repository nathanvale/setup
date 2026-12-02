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
  { harness: "gemini", destination: "~/.gemini/AGENTS.md" },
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

      const missingBoth = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(missingBoth.exitCode).toBe(3);
      expect(missingBoth.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            pointers: expectedPointers.map((entry) => ({
              harness: entry.harness,
              destination: entry.destination,
              status: "missing-target",
              missingTargets: [
                "~/code/agent-home/startup.md",
                "~/code/wiki-personal/startup.md",
              ],
            })),
          },
        },
      });
      expect(missingBoth.stdout).toContain("~/code/agent-home/startup.md");
      expect(missingBoth.stdout).toContain("~/code/wiki-personal/startup.md");

      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      writeFileSync(join(home, "code", "agent-home", "startup.md"), "# ok\n");

      const missingOne = runWithoutMutation(
        ["check", "--profile", "desktop"],
        home,
        stateHome,
        env,
      );
      expect(missingOne.exitCode).toBe(3);
      expect(`${missingOne.stdout}\n${missingOne.stderr}`).toContain(
        "~/code/wiki-personal/startup.md",
      );

      mkdirSync(join(home, "code", "wiki-personal"), { recursive: true });
      writeFileSync(
        join(home, "code", "wiki-personal", "startup.md"),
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
