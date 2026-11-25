import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

setDefaultTimeout(60_000);

const repoRoot = join(import.meta.dir, "..");
const shellTestDir = join(repoRoot, "bin", "test");

const retiredScriptReasons: Readonly<Record<string, string>> = {
  "toolchain-bootstrap-test.sh":
    "requires retired verify_install.sh (replaced by setup install)",
  "toolchain-status-test.sh":
    "requires retired verify_install.sh (replaced by setup install)",
  "zsh-work-profile-boundary-test.sh":
    "requires retired setup.sh (replaced by setup install)",
};

const psDependentTests = new Set<string>([
  "toolchain-apply-test.sh",
  "with-one-password-token-test.sh",
]);

const zshDependentTests = new Set<string>([
  "codex-ambient-credential-boundary-test.sh",
  "generic-credential-consumer-test.sh",
  "husky-toolchain-guard-test.sh",
  "zsh-effective-behavior-test.sh",
  "zsh-ssh-config-home-test.sh",
  "zsh-startup-silence-test.sh",
]);

const macOnlyTests = new Set<string>([
  "disk-hygiene-test.sh",
  "herdr-gui-server-test.sh",
  "herdr-report-forward-test.sh",
  "lm-studio-ensure-test.sh",
  "with-one-password-token-test.sh",
  "zsh-startup-silence-test.sh",
]);

const plutilDependentTests = new Set<string>(["husky-direct-pins-test.sh"]);

const lockfDependentTests = new Set<string>(["toolchain-apply-test.sh"]);

function canRunProcessList(): boolean {
  try {
    const probe = Bun.spawnSync(["ps", "-p", String(process.pid)], {
      stdout: "ignore",
      stderr: "ignore",
    });
    return probe.exitCode === 0;
  } catch {
    return false;
  }
}

function hasZsh(): boolean {
  return Bun.which("zsh") !== null && existsSync("/bin/zsh");
}

function hasSilentCompinit(): boolean {
  if (!hasZsh()) return false;
  try {
    const probe = Bun.spawnSync(
      [
        "/bin/zsh",
        "-f",
        "-c",
        "autoload -Uz compaudit && [[ -z $(compaudit 2>/dev/null) ]] && nice -n 5 true",
      ],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return (
      probe.exitCode === 0 &&
      probe.stdout.toString() === "" &&
      probe.stderr.toString() === ""
    );
  } catch {
    return false;
  }
}

const psAvailable = canRunProcessList();
const zshAvailable = hasZsh();
const compinitSilent = hasSilentCompinit();
const plutilAvailable = existsSync("/usr/bin/plutil");
const lockfAvailable = existsSync("/usr/bin/lockf");
const isDarwin = process.platform === "darwin";

function skipReasonFor(name: string): string | null {
  const retired = retiredScriptReasons[name];
  if (retired !== undefined) return retired;
  if (psDependentTests.has(name) && !psAvailable) {
    return "requires process listing (ps unavailable in this environment)";
  }
  if (zshDependentTests.has(name) && !zshAvailable) {
    return "requires /bin/zsh (not installed in this environment)";
  }
  if (plutilDependentTests.has(name) && !plutilAvailable) {
    return "requires macOS /usr/bin/plutil (not installed in this environment)";
  }
  if (lockfDependentTests.has(name) && !lockfAvailable) {
    return "requires macOS /usr/bin/lockf and BSD stat (not installed in this environment)";
  }
  if (macOnlyTests.has(name) && !isDarwin) {
    return "requires macOS host environment";
  }
  if (name === "zsh-startup-silence-test.sh" && !compinitSilent) {
    return "requires clean zsh compaudit and nice(5) permission for silent compinit";
  }
  return null;
}

const shellTests = readdirSync(shellTestDir)
  .filter((name) => name.endsWith("-test.sh"))
  .sort();

describe("kept dotfiles shell tests", () => {
  for (const name of shellTests) {
    const reason = skipReasonFor(name);
    if (reason !== null) {
      test.skip(`${name} (skipped: ${reason})`, () => {});
      continue;
    }
    test(name, () => {
      const scriptPath = join(shellTestDir, name);
      const child = Bun.spawnSync(["bash", scriptPath], {
        cwd: repoRoot,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 45_000,
      });
      if (child.exitCode !== 0) {
        expect({
          exitCode: child.exitCode,
          stderr: child.stderr.toString().slice(-500),
        }).toEqual({
          exitCode: 0,
          stderr: "",
        });
      }
      expect(child.exitCode).toBe(0);
    });
  }
});
