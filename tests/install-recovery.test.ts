import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = resolve(import.meta.dir, "..");
const repoBrewfilePath = join(repoRoot, "config", "brew", "Brewfile");

function writeKilledBrewStub(binDir: string): void {
  writeFileSync(join(binDir, "brew"), "#!/bin/sh\nkill -9 $$\n");
  chmodSync(join(binDir, "brew"), 0o755);
}

function writeWorkingBrewStub(binDir: string): void {
  writeFileSync(join(binDir, "brew"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(binDir, "brew"), 0o755);
}

function readUnfinishedEntry(parsed: unknown): {
  readonly operationId: string;
  readonly commandIdentity: string;
  readonly effects: readonly string[];
} {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Expected JSON object envelope.");
  }
  const result: unknown = Reflect.get(parsed, "result");
  if (typeof result !== "object" || result === null) {
    throw new Error("Expected result object.");
  }
  const data: unknown = Reflect.get(result, "data");
  if (typeof data !== "object" || data === null) {
    throw new Error("Expected data object.");
  }
  const unfinished: unknown = Reflect.get(data, "unfinished");
  if (!Array.isArray(unfinished) || unfinished.length === 0) {
    throw new Error("Expected at least one unfinished entry.");
  }
  const first: unknown = unfinished[0];
  if (typeof first !== "object" || first === null) {
    throw new Error("Expected unfinished entry object.");
  }
  const operationId: unknown = Reflect.get(first, "operationId");
  const commandIdentity: unknown = Reflect.get(first, "commandIdentity");
  const effects: unknown = Reflect.get(first, "effects");
  if (
    typeof operationId !== "string" ||
    typeof commandIdentity !== "string" ||
    !Array.isArray(effects)
  ) {
    throw new Error("Malformed unfinished entry.");
  }
  const effectNames: string[] = [];
  for (const entry of effects) {
    if (typeof entry === "string") effectNames.push(entry);
  }
  return {
    operationId,
    commandIdentity,
    effects: effectNames,
  };
}

function readMessageAndNextText(parsed: unknown): {
  readonly message: string;
  readonly nextText: string;
} {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Expected JSON object envelope.");
  }
  const message: unknown = Reflect.get(parsed, "message");
  const result: unknown = Reflect.get(parsed, "result");
  if (typeof result !== "object" || result === null) {
    throw new Error("Expected result object.");
  }
  const next: unknown = Reflect.get(result, "next");
  if (typeof next !== "object" || next === null) {
    throw new Error("Expected next object.");
  }
  const nextText: unknown = Reflect.get(next, "text");
  if (typeof message !== "string" || typeof nextText !== "string") {
    throw new Error("Expected string message and next.text.");
  }
  return { message, nextText };
}

describe("setup install recovery and status reporting", () => {
  test("fake brew exiting 1 reports a failed brew bundle step with exit 1 and a later clean install succeeds", () => {
    const root = testFolder("install-brew-exit-1-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      const failingEnv = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_BREW_FAIL: "1",
      };

      const failed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        failingEnv,
      );
      expect(failed.exitCode).toBe(3);
      expect(failed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "failed",
          causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
          transactionState: "partially-completed",
        },
      });
      expect(failed.stdout).not.toContain("DOMAIN_SETUP_INSTALL_UNCONFIRMED");
      expect(failed.stdout).toContain("brew bundle");
      expect(failed.stdout).toContain("exit 1");
      expect(failed.stdout).toContain("status");

      const workingEnv = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };
      const healed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        workingEnv,
      );
      expect({ exitCode: healed.exitCode, stderr: healed.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(healed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "SUCCESS_COMPLETED",
        },
      });

      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        workingEnv,
      );
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(second.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "SUCCESS_COMPLETED",
          data: { changedCount: 0 },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fake brew killed mid-run leaves an unresolved case named by status human output and healed on the next install", () => {
    const root = testFolder("install-brew-killed-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      writeKilledBrewStub(binDir);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const killed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(killed.exitCode).toBe(3);
      expect(killed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "failed",
          causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
          transactionState: "unknown",
        },
      });
      expect(killed.stdout).toContain("status");

      const statusJson = runSetupCli(["status", "--json"], env);
      expect(statusJson.exitCode).toBe(0);
      const entry = readUnfinishedEntry(statusJson.parsed);
      expect(entry.commandIdentity).toBe("setup.install");
      expect(entry.effects).toContain("install.tools");

      const statusHuman = runSetupCli(["status"], env);
      expect(statusHuman.exitCode).toBe(0);
      const firstLine = statusHuman.stdout.split("\n")[0] ?? "";
      expect(firstLine).not.toBe("The command-line tool runs.");
      expect(firstLine).toContain(entry.operationId);
      expect(firstLine).toContain("setup.install");
      expect(firstLine).toContain("install.tools");

      writeWorkingBrewStub(binDir);
      const healed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: healed.exitCode, stderr: healed.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const expectedBrewCheck = `brew bundle check --verbose --file=${repoBrewfilePath}`;
      expect(healed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "success",
          transactionState: "completed",
          causeCode: "SUCCESS_SETUP_INSTALL_SUPERSEDED_TOOLS",
          superseded: [entry.operationId],
          next: {
            kind: "instruction",
          },
        },
      });
      const healedText = readMessageAndNextText(healed.parsed);
      expect(healedText.message).toContain(entry.operationId);
      expect(healedText.message).toContain(expectedBrewCheck);
      expect(healedText.message).toContain("reinstall");
      expect(healedText.nextText).toContain(expectedBrewCheck);
      expect(healedText.nextText).toContain("reinstall");

      const statusAfter = runSetupCli(["status", "--json"], env);
      expect(statusAfter.parsed).toMatchObject({
        result: {
          data: { unfinished: [] },
        },
      });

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
          causeCode: "SUCCESS_COMPLETED",
          next: { kind: "done" },
          data: { changedCount: 0 },
        },
      });
      expect(second.stdout).not.toContain("brew bundle check --verbose");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an install that supersedes an unresolved case whose install.tools step had completed emits no tools warning", () => {
    const root = testFolder("install-supersede-after-tools-");
    const home = join(root, "home");
    const profileDir = join(home, ".dotfiles_state");
    try {
      const stateHome = join(root, "state");
      mkdirSync(profileDir, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      chmodSync(profileDir, 0o555);
      const { binDir } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const interrupted = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(interrupted.exitCode).toBe(3);
      expect(interrupted.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "failed",
          causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
          transactionState: "unknown",
        },
      });

      const statusJson = runSetupCli(["status", "--json"], env);
      const entry = readUnfinishedEntry(statusJson.parsed);

      chmodSync(profileDir, 0o755);
      const healed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: healed.exitCode, stderr: healed.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(healed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "success",
          transactionState: "completed",
          causeCode: "SUCCESS_COMPLETED",
          superseded: [entry.operationId],
          next: { kind: "done" },
        },
      });
      expect(healed.stdout).not.toContain("brew bundle check --verbose");
    } finally {
      chmodSync(profileDir, 0o755);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("an unresolved desktop install does not block an unrelated shell profile install", () => {
    const root = testFolder("install-scope-isolation-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      writeKilledBrewStub(binDir);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const killedDesktop = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(killedDesktop.exitCode).toBe(3);
      expect(killedDesktop.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
        },
      });

      const shellInstall = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: shellInstall.exitCode,
        stderr: shellInstall.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(shellInstall.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "SUCCESS_COMPLETED",
        },
      });

      const statusJson = runSetupCli(["status", "--json"], env);
      const entry = readUnfinishedEntry(statusJson.parsed);
      expect(entry.commandIdentity).toBe("setup.install");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("takeover warning and next text quote a Brewfile path containing spaces", async () => {
    const root = testFolder("install-brewfile-spaces-");
    const previousEnv = new Map<string, string | undefined>();
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const spacedRepoRoot = join(root, "setup repo");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      symlinkSync(repoRoot, spacedRepoRoot);
      const { binDir } = makeInstallStubBin(root);
      writeKilledBrewStub(binDir);
      const scoped: Record<string, string> = {
        HOME: home,
        CODEX_HOME: join(home, ".codex"),
        XDG_STATE_HOME: stateHome,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local", "share"),
        XDG_CACHE_HOME: join(home, ".cache"),
        PATH: `${binDir}:/usr/bin:/bin`,
      };
      for (const [key, value] of Object.entries(scoped)) {
        previousEnv.set(key, process.env[key]);
        process.env[key] = value;
      }

      const cliOptions = {
        repoRoot: spacedRepoRoot,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
      };
      const firstRun = setupCli(cliOptions);
      const killed = await runInProcess(
        firstRun.contract,
        firstRun.setup,
      )(["install", "--profile", "desktop", "--json"]);
      expect(killed).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
          },
        },
      });

      writeWorkingBrewStub(binDir);
      const secondRun = setupCli(cliOptions);
      const healed = await runInProcess(
        secondRun.contract,
        secondRun.setup,
      )(["install", "--profile", "desktop", "--json"]);

      const expectedBrewfilePath = join(
        spacedRepoRoot,
        "config",
        "brew",
        "Brewfile",
      );
      const expectedBrewCheck = `brew bundle check --verbose --file='${expectedBrewfilePath}'`;
      expect(healed).toMatchObject({
        kind: "envelope",
        exitCode: 0,
        envelope: {
          result: {
            causeCode: "SUCCESS_SETUP_INSTALL_SUPERSEDED_TOOLS",
            next: {
              kind: "instruction",
            },
          },
        },
      });
      if (healed.kind !== "envelope") {
        throw new Error("Expected envelope result.");
      }
      const healedText = readMessageAndNextText(healed.envelope);
      expect(healedText.message).toContain(expectedBrewCheck);
      expect(healedText.nextText).toContain(expectedBrewCheck);
    } finally {
      for (const [key, value] of previousEnv.entries()) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});
