import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  makeInstallStubBin,
  readStubCalls,
  runSetupCli,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

function makeStubBinWithout(
  root: string,
  omittedTool: "brew" | "mise",
): {
  readonly binDir: string;
  readonly logFile: string;
} {
  const { binDir, logFile } = makeInstallStubBin(root);
  rmSync(join(binDir, omittedTool), { force: true });
  return { binDir, logFile };
}

function readEnvelopeStringField(parsed: unknown, field: "message"): string {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Expected JSON object envelope.");
  }
  const value: unknown = Reflect.get(parsed, field);
  if (typeof value !== "string") {
    throw new Error(`Expected string ${field} in envelope.`);
  }
  return value;
}

function readResultRepairAction(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Expected JSON object envelope.");
  }
  const result: unknown = Reflect.get(parsed, "result");
  if (typeof result !== "object" || result === null) {
    throw new Error("Expected result object in envelope.");
  }
  const repairAction: unknown = Reflect.get(result, "repairAction");
  if (typeof repairAction !== "string") {
    throw new Error("Expected string repairAction in result.");
  }
  return repairAction;
}

describe("new Mac missing brew handling (#22)", () => {
  test("setup install --profile desktop with no brew on PATH declines before any change and names Homebrew and https://brew.sh", () => {
    const root = testFolder("install-desktop-no-brew-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      const { binDir, logFile } = makeStubBinWithout(root, "brew");
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const refused = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );

      expect({ exitCode: refused.exitCode, stderr: refused.stderr }).toEqual({
        exitCode: 3,
        stderr: "",
      });
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "refused",
          causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
          data: {
            profile: "desktop",
            missingTools: ["brew"],
          },
        },
      });
      const message = readEnvelopeStringField(refused.parsed, "message");
      expect(message).toContain("Homebrew");
      expect(message).toContain("https://brew.sh");

      const repairAction = readResultRepairAction(refused.parsed);
      expect(repairAction).toContain("Homebrew");
      expect(repairAction).toContain("https://brew.sh");

      expect(readStubCalls(logFile)).toEqual([]);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("setup plan --profile desktop with no brew on PATH reports the missing Homebrew step and writes nothing", () => {
    const root = testFolder("plan-desktop-no-brew-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      const { binDir, logFile } = makeStubBinWithout(root, "brew");
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const planned = runSetupCli(
        ["plan", "--profile", "desktop", "--json"],
        env,
      );

      expect({ exitCode: planned.exitCode, stderr: planned.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(planned.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.plan",
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            profile: "desktop",
            missingTools: ["brew"],
          },
        },
      });
      const message = readEnvelopeStringField(planned.parsed, "message");
      expect(message).toContain("Homebrew");
      expect(message).toContain("https://brew.sh");

      expect(readStubCalls(logFile)).toEqual([]);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("setup install --profile shell with no brew on PATH is unaffected", () => {
    const root = testFolder("install-shell-no-brew-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      const { binDir, logFile } = makeStubBinWithout(root, "brew");
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );

      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(installed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "success",
          causeCode: "SUCCESS_COMPLETED",
        },
      });
      const calls = readStubCalls(logFile);
      expect(calls.some((line) => line.startsWith("brew "))).toBe(false);
      expect(calls.some((line) => line.startsWith("mise "))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("setup install --profile shell with no mise on PATH declines with mise wording and does not ask for Homebrew", () => {
    const root = testFolder("install-shell-no-mise-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      const { binDir } = makeStubBinWithout(root, "mise");
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const refused = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );

      expect({ exitCode: refused.exitCode, stderr: refused.stderr }).toEqual({
        exitCode: 3,
        stderr: "",
      });
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "refused",
          causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
          data: {
            profile: "shell",
            missingTools: ["mise"],
          },
        },
      });
      const message = readEnvelopeStringField(refused.parsed, "message");
      expect(message).toContain("mise");
      expect(message).not.toContain("Homebrew");
      expect(message).not.toContain("https://brew.sh");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
