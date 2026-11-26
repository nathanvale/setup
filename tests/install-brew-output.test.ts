import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function readEnvelopeMessage(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("Expected JSON object envelope.");
  }
  const message: unknown = Reflect.get(parsed, "message");
  if (typeof message !== "string") {
    throw new Error("Expected string message in envelope.");
  }
  return message;
}

function listBrewLogs(stateHome: string): readonly string[] {
  const logsDir = join(stateHome, "setup", "logs");
  if (!existsSync(logsDir)) return [];
  return readdirSync(logsDir).map((name) => join(logsDir, name));
}

function writeTimedOutBrewStub(binDir: string): void {
  writeFileSync(
    join(binDir, "brew"),
    [
      "#!/bin/sh",
      "printf 'Using git\\n'",
      "printf 'Installing slow-cask has failed!\\n' >&2",
      "sleep 2",
      "exit 0",
      "",
    ].join("\n"),
  );
  chmodSync(join(binDir, "brew"), 0o755);
}

describe("setup install brew bundle output logging (#16)", () => {
  test("failed brew bundle saves full stdout and stderr with mode 0600 in a 0700 folder and names the log and both failing entries", () => {
    const root = testFolder("install-brew-log-fail-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      const stubStdout = [
        "Using git",
        "Installing ripgrep has failed!",
        "Installing ghostty has failed!",
      ].join("\n");
      const stubStderr = "Error: Brewfile entry failed during install";
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_BREW_FAIL: "1",
        STUB_BREW_STDOUT: stubStdout,
        STUB_BREW_STDERR: stubStderr,
      };

      const failed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(failed.exitCode).toBe(3);
      expect(failed.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          outcome: "failed",
          causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
        },
      });

      const logsDir = join(stateHome, "setup", "logs");
      expect(statSync(logsDir).mode & 0o777).toBe(0o700);

      const logs = listBrewLogs(stateHome);
      expect(logs.length).toBe(1);
      const logPath = logs[0];
      if (logPath === undefined) {
        throw new Error("Expected one brew bundle log file.");
      }
      expect(lstatSync(logPath).mode & 0o777).toBe(0o600);

      const logContent = readFileSync(logPath, "utf8");
      expect(logContent).toContain("Using git");
      expect(logContent).toContain("Installing ripgrep has failed!");
      expect(logContent).toContain("Installing ghostty has failed!");
      expect(logContent).toContain(stubStderr);

      const message = readEnvelopeMessage(failed.parsed);
      expect(message).toContain("brew bundle");
      expect(message).toContain("exit 1");
      expect(message).toContain(logPath);
      expect(message).toContain("ripgrep");
      expect(message).toContain("ghostty");
      expect(message.indexOf("ripgrep")).toBeLessThan(
        message.indexOf("ghostty"),
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("failed brew bundle caps reported entries at ten in order and says how many more, including failed to install lines", () => {
    const root = testFolder("install-brew-log-cap-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      const stubStdout = [
        "Installing pkg-01 has failed!",
        "pkg-02 failed to install",
        "Installing pkg-03 has failed!",
        "Installing pkg-04 has failed!",
        "Installing pkg-05 has failed!",
        "Installing pkg-06 has failed!",
        "Installing pkg-07 has failed!",
        "Installing pkg-08 has failed!",
        "Installing pkg-09 has failed!",
        "Installing pkg-10 has failed!",
        "Installing pkg-11 has failed!",
        "pkg-12 failed to install",
      ].join("\n");
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_BREW_FAIL: "1",
        STUB_BREW_STDOUT: stubStdout,
      };

      const failed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(failed.exitCode).toBe(3);

      const logs = listBrewLogs(stateHome);
      expect(logs.length).toBe(1);
      const logPath = logs[0];
      if (logPath === undefined) {
        throw new Error("Expected one brew bundle log file.");
      }

      const message = readEnvelopeMessage(failed.parsed);
      expect(message).toContain(logPath);
      expect(message).toContain(
        "pkg-01, pkg-02, pkg-03, pkg-04, pkg-05, pkg-06, pkg-07, pkg-08, pkg-09, pkg-10",
      );
      expect(message).toContain("2 more");
      expect(message).not.toContain("pkg-11");
      expect(message).not.toContain("pkg-12");

      const logContent = readFileSync(logPath, "utf8");
      expect(logContent).toContain("pkg-11");
      expect(logContent).toContain("pkg-12");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("timed out brew bundle saves output so far with mode 0600 and names the log and timeout", async () => {
    const root = testFolder("install-brew-log-timeout-");
    const previousPath = process.env.PATH;
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      writeTimedOutBrewStub(binDir);
      process.env.PATH = `${binDir}:/usr/bin:/bin`;

      const { contract, setup } = setupCli({
        repoRoot,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
        installToolsTimeoutMilliseconds: 500,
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
            commandIdentity: "setup.install",
            outcome: "failed",
            causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
          },
        },
      });
      if (timedOut.kind !== "envelope") {
        throw new Error("Expected envelope result.");
      }

      const logs = listBrewLogs(stateHome);
      expect(logs.length).toBe(1);
      const logPath = logs[0];
      if (logPath === undefined) {
        throw new Error("Expected one brew bundle log file.");
      }
      expect(lstatSync(logPath).mode & 0o777).toBe(0o600);

      const logContent = readFileSync(logPath, "utf8");
      expect(logContent).toContain("Using git");
      expect(logContent).toContain("Installing slow-cask has failed!");

      expect(timedOut.envelope.message).toContain("timed out");
      expect(timedOut.envelope.message).toContain("brew bundle");
      expect(timedOut.envelope.message).toContain(logPath);
      expect(timedOut.envelope.message).toContain("slow-cask");
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("successful brew bundle, check, and plan write no brew bundle log", () => {
    const root = testFolder("install-brew-log-none-");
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

      const planned = runSetupCli(
        ["plan", "--profile", "desktop", "--json"],
        env,
      );
      expect(planned.exitCode).toBe(0);
      expect(listBrewLogs(stateHome)).toEqual([]);

      const checkedBefore = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checkedBefore.exitCode).not.toBe(0);
      expect(listBrewLogs(stateHome)).toEqual([]);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);
      expect(listBrewLogs(stateHome)).toEqual([]);

      const checkedAfter = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checkedAfter.exitCode).toBe(0);
      expect(listBrewLogs(stateHome)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
