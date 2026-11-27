import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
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

const repoRoot = join(import.meta.dir, "..");

describe("agent CLIs check drift, atomic clones, named clone failures, and preflight", () => {
  test("setup check reports drift (exit 3, naming the tool) when an agent CLI is missing, wrong version, or its link drifts, and passes when all three match", () => {
    const root = testFolder("check-agent-clis-drift-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      const { binDir } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const clean = runSetupCli(["check", "--profile", "shell", "--json"], env);
      expect({ exitCode: clean.exitCode, stderr: clean.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const codexLink = join(home, ".local", "bin", "codex");
      const originalCodexTarget = readlinkSync(codexLink);
      const wrongBinary = join(root, "wrong-codex");
      writeFileSync(wrongBinary, "#!/bin/sh\nexit 0\n");
      chmodSync(wrongBinary, 0o755);
      rmSync(codexLink);
      symlinkSync(wrongBinary, codexLink);

      const driftedLink = runSetupCli(
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(driftedLink.exitCode).toBe(3);
      expect(driftedLink.stdout).toContain("DOMAIN_SETUP_CHECK_DRIFT");
      expect(driftedLink.stdout).toContain("codex");

      rmSync(codexLink);
      symlinkSync(originalCodexTarget, codexLink);

      const codexInstallDir = join(
        root,
        "fake-mise-installs",
        "aqua-openai-codex",
      );
      rmSync(codexInstallDir, { recursive: true, force: true });
      const wrongVersionDir = join(codexInstallDir, "0.171.0");
      mkdirSync(wrongVersionDir, { recursive: true });
      writeFileSync(join(wrongVersionDir, "codex"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(wrongVersionDir, "codex"), 0o755);

      const wrongVersion = runSetupCli(
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(wrongVersion.exitCode).toBe(3);
      expect(wrongVersion.stdout).toContain("DOMAIN_SETUP_CHECK_DRIFT");
      expect(wrongVersion.stdout).toContain("codex");

      rmSync(codexInstallDir, { recursive: true, force: true });
      const missingInstall = runSetupCli(
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(missingInstall.exitCode).toBe(3);
      expect(missingInstall.stdout).toContain("DOMAIN_SETUP_CHECK_DRIFT");
      expect(missingInstall.stdout).toContain("codex");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("failed git clone or gh repo clone leaves no half-made folder and a rerun clones again", () => {
    const root = testFolder("install-clone-atomic-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeInstallStubBin(root);
      const baseEnv = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const gitFailed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        {
          ...baseEnv,
          STUB_GIT_FAIL_AFTER_MKDIR: "1",
          STUB_GIT_EXIT_CODE: "128",
        },
      );
      expect(gitFailed.exitCode).toBe(3);
      expect(existsSync(join(home, "code", "agent-home"))).toBe(false);
      expect(
        readdirSync(join(home, "code")).filter((entry) =>
          entry.includes("setup-clone"),
        ),
      ).toEqual([]);

      writeFileSync(logFile, "");
      const ghFailed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        {
          ...baseEnv,
          STUB_GIT_SEED_STARTUP: "1",
          STUB_GH_AUTH_OK: "1",
          STUB_GH_FAIL_AFTER_MKDIR: "1",
          STUB_GH_EXIT_CODE: "1",
        },
      );
      expect(ghFailed.exitCode).toBe(3);
      expect(existsSync(join(home, "code", "agent-home", "startup.md"))).toBe(
        true,
      );
      expect(existsSync(join(home, "code", "wiki-personal"))).toBe(false);
      expect(
        readdirSync(join(home, "code")).filter((entry) =>
          entry.includes("setup-clone"),
        ),
      ).toEqual([]);

      writeFileSync(logFile, "");
      const rerun = runSetupCli(["install", "--profile", "shell", "--json"], {
        ...baseEnv,
        STUB_GH_AUTH_OK: "1",
        STUB_GH_SEED_STARTUP: "1",
      });
      expect({ exitCode: rerun.exitCode, stderr: rerun.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(
        existsSync(join(home, "code", "wiki-personal", "startup.md")),
      ).toBe(true);
      expect(
        readStubCalls(logFile).some((line) =>
          line.startsWith("gh repo clone nathanvale/wiki-personal "),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("failed git clone, failed gh repo clone, and missing git report a named partial cause instead of unconfirmed", () => {
    const root = testFolder("install-clone-named-cause-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir } = makeInstallStubBin(root);
      const baseEnv = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const gitFail = runSetupCli(["install", "--profile", "shell", "--json"], {
        ...baseEnv,
        STUB_GIT_FAIL: "1",
        STUB_GIT_EXIT_CODE: "128",
      });
      expect(gitFail.exitCode).toBe(3);
      expect(gitFail.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
        },
      });
      expect(gitFail.stdout).toContain("agent-home");
      expect(gitFail.stdout).toContain("128");
      expect(gitFail.stdout).not.toContain("was not confirmed");

      const ghFail = runSetupCli(["install", "--profile", "shell", "--json"], {
        ...baseEnv,
        STUB_GIT_SEED_STARTUP: "1",
        STUB_GH_AUTH_OK: "1",
        STUB_GH_FAIL: "1",
        STUB_GH_EXIT_CODE: "1",
      });
      expect(ghFail.exitCode).toBe(3);
      expect(ghFail.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
        },
      });
      expect(ghFail.stdout).toContain("wiki-personal");
      expect(ghFail.stdout).toContain("exit 1");
      expect(ghFail.stdout).toContain("gh auth login");
      expect(ghFail.stdout).not.toContain("was not confirmed");

      const noGitHome = join(root, "home-no-git");
      const noGitState = join(root, "state-no-git");
      const noGitBin = join(root, "no-git-bin");
      mkdirSync(noGitHome, { recursive: true });
      mkdirSync(noGitState, { recursive: true });
      mkdirSync(noGitBin, { recursive: true });
      cpSync(join(binDir, "mise"), join(noGitBin, "mise"));
      chmodSync(join(noGitBin, "mise"), 0o755);
      for (const util of [
        "sh",
        "env",
        "dirname",
        "basename",
        "mkdir",
        "chmod",
        "tr",
      ]) {
        const found = Bun.which(util);
        if (found !== null) {
          symlinkSync(found, join(noGitBin, util));
        }
      }

      const missingGit = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        {
          HOME: noGitHome,
          XDG_STATE_HOME: noGitState,
          PATH: noGitBin,
        },
      );
      expect(missingGit.exitCode).toBe(3);
      expect(missingGit.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
        },
      });
      expect(missingGit.stdout).toContain("agent-home");
      expect(missingGit.stdout).toContain("git");
      expect(missingGit.stdout).not.toContain("was not confirmed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("removed pin in config/mise/source.toml or symlinked agent-clis.toml is refused in preflight with nothing changed", async () => {
    const root = testFolder("install-preflight-agent-clis-");
    const previousPath = process.env.PATH;
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const repoCopy = join(root, "repo-copy");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      cpSync(join(repoRoot, "config"), join(repoCopy, "config"), {
        recursive: true,
      });
      cpSync(join(repoRoot, "pointer"), join(repoCopy, "pointer"), {
        recursive: true,
      });
      cpSync(join(repoRoot, "owned-key"), join(repoCopy, "owned-key"), {
        recursive: true,
      });
      const { binDir, logFile } = makeInstallStubBin(root);
      process.env.PATH = `${binDir}:/usr/bin:/bin`;

      const sourceTomlPath = join(repoCopy, "config", "mise", "source.toml");
      const withoutCodex = readFileSync(sourceTomlPath, "utf8")
        .split("\n")
        .filter((line) => !line.includes("aqua:openai/codex"))
        .join("\n");
      writeFileSync(sourceTomlPath, withoutCodex);

      const beforeHomePin = captureFingerprint(home);
      const { contract: pinContract, setup: pinSetup } = setupCli({
        repoRoot: repoCopy,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "linux",
      });
      const missingPinResult = await runInProcess(
        pinContract,
        pinSetup,
      )(["install", "--profile", "shell", "--json"]);
      expect(missingPinResult).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            outcome: "refused",
            causeCode: "DOMAIN_SETUP_AGENT_CLI_PIN_INVALID",
            transactionState: "unchanged",
          },
        },
      });
      expect(readStubCalls(logFile)).toEqual([]);
      expect(
        compareFingerprints(beforeHomePin, captureFingerprint(home)).equal,
      ).toBe(true);

      const stateDir = join(home, ".local", "state", "setup");
      mkdirSync(stateDir, { recursive: true });
      const externalFile = join(root, "external-agent-clis.toml");
      writeFileSync(externalFile, "# external\n");
      symlinkSync(externalFile, join(stateDir, "agent-clis.toml"));

      const beforeHomeLink = captureFingerprint(home);
      const { contract: linkContract, setup: linkSetup } = setupCli({
        repoRoot,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "linux",
      });
      const linkedStateResult = await runInProcess(
        linkContract,
        linkSetup,
      )(["install", "--profile", "shell", "--json"]);
      expect(linkedStateResult).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            outcome: "refused",
            causeCode: "DOMAIN_SETUP_AGENT_CLI_STATE_LINKED",
            transactionState: "unchanged",
          },
        },
      });
      expect(readStubCalls(logFile)).toEqual([]);
      expect(
        compareFingerprints(beforeHomeLink, captureFingerprint(home)).equal,
      ).toBe(true);
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("existing real file or directory at ~/.local/bin/claude is refused in preflight without --backup, and a real file is backed up and linked with --backup", () => {
    const root = testFolder("install-agent-cli-conflict-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(join(home, ".local", "bin"), { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      const { binDir, logFile } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const claudeDest = join(home, ".local", "bin", "claude");
      writeFileSync(claudeDest, "#!/bin/sh\necho native-claude\n");
      chmodSync(claudeDest, 0o755);

      const beforeRefuse = captureFingerprint(home);
      const refused = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
          transactionState: "unchanged",
        },
      });
      expect(readStubCalls(logFile)).toEqual([]);
      expect(
        compareFingerprints(beforeRefuse, captureFingerprint(home)).equal,
      ).toBe(true);

      const backedUp = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        env,
      );
      expect({ exitCode: backedUp.exitCode, stderr: backedUp.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readlinkSync(claudeDest)).toBe(
        join(
          root,
          "fake-mise-installs",
          "aqua-anthropics-claude-code",
          "2.1.332",
          "claude",
        ),
      );
      const backupsDir = join(
        home,
        ".local",
        "share",
        "my-agent-dojo",
        "setup",
        "backups",
      );
      const runs = readdirSync(backupsDir);
      expect(runs.length).toBe(1);
      const runDir = runs[0] ?? "";
      expect(
        readFileSync(
          join(backupsDir, runDir, ".local", "bin", "claude"),
          "utf8",
        ),
      ).toBe("#!/bin/sh\necho native-claude\n");

      const dirHome = join(root, "home-dir");
      const dirState = join(root, "state-dir");
      mkdirSync(join(dirHome, ".local", "bin", "claude"), { recursive: true });
      mkdirSync(dirState, { recursive: true });
      seedPointerTargets(dirHome);
      const dirRefused = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        {
          HOME: dirHome,
          XDG_STATE_HOME: dirState,
          PATH: `${binDir}:/usr/bin:/bin`,
        },
      );
      expect(dirRefused.exitCode).toBe(3);
      expect(dirRefused.parsed).toMatchObject({
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
          transactionState: "unchanged",
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
