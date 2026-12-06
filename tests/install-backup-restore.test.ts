import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import {
  gitconfigContent,
  listBackupRuns,
  makeBackupTestFixture,
  seedConflictingDotfiles,
  zprofileContent,
} from "./support/backup-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  makeMiseAgentStubHelpers,
  runSetupCli,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function readLedgerRows(
  ledgerPath: string,
): readonly { readonly state: unknown; readonly action: unknown }[] {
  return readFileSync(ledgerPath, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null) {
        return { state: undefined, action: undefined };
      }
      const state: unknown = Reflect.get(parsed, "state");
      const action: unknown = Reflect.get(parsed, "action");
      return { state, action };
    });
}

describe("setup install --backup and setup restore (issue 15)", () => {
  test("install without --backup refuses regular ~/.zprofile and ~/.gitconfig with nothing changed and repair naming setup install --backup", () => {
    const root = testFolder("backup-refuse-");
    try {
      const { home, stateHome, env } = makeBackupTestFixture(root);
      seedConflictingDotfiles(home);
      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const refused = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
        },
      });
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);

      const discovery = runSetupCli(
        ["--discover-command", "setup.install", "--json"],
        env,
      );
      expect(discovery.exitCode).toBe(0);
      expect(discovery.stdout).toContain("setup install --backup");

      const humanRefused = runSetupCli(["install", "--profile", "shell"], env);
      expect(humanRefused.exitCode).toBe(3);
      const expectedRepair = `cd "${repoRoot}" && PATH="$HOME/.local/bin:$PATH" mise exec -- bun run src/cli.ts install --profile shell --backup`;
      expect(`${humanRefused.stdout}\n${humanRefused.stderr}`).toContain(
        expectedRepair,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("running the printed --backup repair command verbatim from HOME with minimal PATH backs up conflicting files and completes install", () => {
    const root = testFolder("backup-repair-verbatim-");
    try {
      const { home, stateHome, env } = makeBackupTestFixture(root);
      const { zprofilePath, gitconfigPath } = seedConflictingDotfiles(home);
      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      mkdirSync(join(home, "code", "wiki-personal"), { recursive: true });
      const localBinDir = join(home, ".local", "bin");
      mkdirSync(localBinDir, { recursive: true });
      const fakeMisePath = join(localBinDir, "mise");
      const fakeMiseInstalls = join(root, "fake-repair-mise-installs");
      writeFileSync(
        fakeMisePath,
        `#!/bin/sh
if [ "$1" = "exec" ] && [ "$2" = "--" ] && [ "$3" = "bun" ]; then
  if [ ! -f "$PWD/mise.toml" ]; then
    printf 'mise ERROR "bun" could not exec process: mise.toml not in scope\\n' >&2
    exit 1
  fi
  shift 3
  exec "${process.execPath}" "$@"
fi
tool_slug() { printf '%s' "$1" | tr ':/' '--'; }
tool_bin() {
  case "$1" in
    aqua:anthropics/claude-code) printf 'claude' ;;
    aqua:openai/codex) printf 'codex' ;;
    aqua:google-antigravity/antigravity-cli) printf 'agy' ;;
  esac
}
${makeMiseAgentStubHelpers()}
case "$*" in
  "install "*)
    shift
    for spec in "$@"; do
      case "$spec" in
        aqua:*@*)
          tool="\${spec%@*}"; ver="\${spec#*@}"
          bin_name="$(tool_bin "$tool")"
          target_dir="${fakeMiseInstalls}/$(tool_slug "$tool")/$ver"
          mkdir -p "$target_dir"
          write_agent_cli_stub "$bin_name" "$target_dir/$bin_name"
          ;;
      esac
    done
    ;;
  "where "*)
    spec="\${2:-}"; tool="\${spec%@*}"; ver="\${spec#*@}"
    printf '%s\\n' "${fakeMiseInstalls}/$(tool_slug "$tool")/$ver"
    ;;
esac
exit 0
`,
      );
      chmodSync(fakeMisePath, 0o755);

      const refused = runSetupCli(["install", "--profile", "shell"], env);
      expect(refused.exitCode).toBe(3);
      const combined = `${refused.stdout}\n${refused.stderr}`;
      const match =
        /Run (.+?) to back up conflicting regular files before linking\./.exec(
          combined,
        );
      expect(match?.[1]).toBeDefined();
      const printedCommand = match?.[1] ?? "";

      const shBin = join(sep, "bin", "sh");
      const minimalPath = `${join(sep, "usr", "bin")}:${join(sep, "bin")}`;
      const repairRun = Bun.spawnSync([shBin, "-c", printedCommand], {
        cwd: home,
        env: {
          HOME: home,
          PATH: minimalPath,
          XDG_STATE_HOME: stateHome,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 20_000,
      });

      expect({
        exitCode: repairRun.exitCode,
        stderr: repairRun.stderr.toString(),
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(lstatSync(zprofilePath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(zprofilePath)).toBe(join(repoRoot, ".zprofile"));
      expect(lstatSync(gitconfigPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(gitconfigPath)).toBe(join(repoRoot, ".gitconfig"));

      const backupsRoot = join(
        home,
        ".local",
        "share",
        "my-agent-dojo",
        "setup",
        "backups",
      );
      expect(listBackupRuns(backupsRoot)).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("plan lists ~/.zprofile and ~/.gitconfig as files --backup would move and changes nothing", () => {
    const root = testFolder("backup-plan-");
    try {
      const { home, stateHome, env } = makeBackupTestFixture(root);
      seedConflictingDotfiles(home);
      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const planned = runSetupCli(
        ["plan", "--profile", "shell", "--json"],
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
            backups: [
              { destination: "~/.zprofile", source: ".zprofile" },
              { destination: "~/.gitconfig", source: ".gitconfig" },
            ],
          },
        },
      });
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

  test("install --backup moves both regular files into one 0700 backup run with done ledger rows, links both, and restore puts originals back byte-for-byte with mode then declines a second restore", () => {
    const root = testFolder("backup-roundtrip-");
    try {
      const { home, stateHome, env } = makeBackupTestFixture(root);
      const { zprofilePath, gitconfigPath } = seedConflictingDotfiles(home);
      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      mkdirSync(join(home, "code", "wiki-personal"), { recursive: true });

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      expect(lstatSync(zprofilePath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(zprofilePath)).toBe(join(repoRoot, ".zprofile"));
      expect(lstatSync(gitconfigPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(gitconfigPath)).toBe(join(repoRoot, ".gitconfig"));

      const backupsRoot = join(
        home,
        ".local",
        "share",
        "my-agent-dojo",
        "setup",
        "backups",
      );
      const runs = listBackupRuns(backupsRoot);
      expect(runs.length).toBe(1);
      const runName = runs[0] ?? "";
      const runDir = join(backupsRoot, runName);
      expect(lstatSync(backupsRoot).mode & 0o777).toBe(0o700);
      expect(lstatSync(runDir).mode & 0o777).toBe(0o700);

      const backedZprofile = join(runDir, ".zprofile");
      const backedGitconfig = join(runDir, ".gitconfig");
      expect(readFileSync(backedZprofile, "utf8")).toBe(zprofileContent);
      expect(lstatSync(backedZprofile).mode & 0o777).toBe(0o600);
      expect(readFileSync(backedGitconfig, "utf8")).toBe(gitconfigContent);
      expect(lstatSync(backedGitconfig).mode & 0o777).toBe(0o644);

      const ledgerPath = join(runDir, "ledger.jsonl");
      expect(lstatSync(ledgerPath).mode & 0o777).toBe(0o600);
      const rows = readLedgerRows(ledgerPath);
      expect(rows.length).toBe(2);
      for (const row of rows) {
        expect(row.state).toBe("done");
        expect(row.action).toBe("move");
      }

      const restored = runSetupCli(["restore", "--json"], env);
      expect({ exitCode: restored.exitCode, stderr: restored.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(restored.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.restore",
          causeCode: "SUCCESS_COMPLETED",
        },
      });

      expect(lstatSync(zprofilePath).isFile()).toBe(true);
      expect(lstatSync(zprofilePath).isSymbolicLink()).toBe(false);
      expect(readFileSync(zprofilePath, "utf8")).toBe(zprofileContent);
      expect(lstatSync(zprofilePath).mode & 0o777).toBe(0o600);

      expect(lstatSync(gitconfigPath).isFile()).toBe(true);
      expect(lstatSync(gitconfigPath).isSymbolicLink()).toBe(false);
      expect(readFileSync(gitconfigPath, "utf8")).toBe(gitconfigContent);
      expect(lstatSync(gitconfigPath).mode & 0o777).toBe(0o644);

      expect(existsSync(join(runDir, "restored.json"))).toBe(true);

      const beforeSecondHome = captureFingerprint(home);
      const beforeSecondState = captureFingerprint(stateHome);
      const secondRestore = runSetupCli(["restore", "--json"], env);
      expect(secondRestore.exitCode).toBe(3);
      expect(secondRestore.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.restore",
          causeCode: "DOMAIN_SETUP_RESTORE_NO_BACKUP",
        },
      });
      expect(
        compareFingerprints(beforeSecondHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeSecondState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("restore declines and names the row without touching the file when the user replaced a setup link with their own file", () => {
    const root = testFolder("backup-restore-conflict-");
    try {
      const { home, stateHome, env } = makeBackupTestFixture(root);
      const { zprofilePath } = seedConflictingDotfiles(home);

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      rmSync(zprofilePath);
      const userReplacement = "# user replaced this file\n";
      writeFileSync(zprofilePath, userReplacement, { mode: 0o640 });
      chmodSync(zprofilePath, 0o640);

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const refused = runSetupCli(["restore", "--json"], env);
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.restore",
          causeCode: "DOMAIN_SETUP_RESTORE_CONFLICT",
        },
      });
      expect(refused.stdout).toContain(zprofilePath);
      expect(readFileSync(zprofilePath, "utf8")).toBe(userReplacement);
      expect(lstatSync(zprofilePath).mode & 0o777).toBe(0o640);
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

  test("install --backup declines a directory at a link destination and never moves it", () => {
    const root = testFolder("backup-dir-conflict-");
    try {
      const { home, stateHome, env } = makeBackupTestFixture(root);
      const zshConfigDir = join(home, ".config", "zsh");
      mkdirSync(zshConfigDir, { recursive: true });
      writeFileSync(join(zshConfigDir, "custom.zsh"), "# keep\n", "utf8");

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const refused = runSetupCli(
        ["install", "--profile", "shell", "--backup", "--json"],
        env,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
        },
      });
      expect(lstatSync(zshConfigDir).isDirectory()).toBe(true);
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
});
