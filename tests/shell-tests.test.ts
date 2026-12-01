import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { testFolder } from "./support/test-folder.ts";
import {
  probeZshNicePermission,
  probeZshSystemPath,
  zshHostLayoutSkipReason,
  type ZshHostLayoutOptions,
} from "./support/zsh-host-layout-probe.ts";

const shellTestTimeoutMs = 300_000;
const bunTestTimeoutHeadroomMs = 15_000;
const bunTestTimeoutMs = shellTestTimeoutMs + bunTestTimeoutHeadroomMs;

setDefaultTimeout(bunTestTimeoutMs);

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

function hasCleanCompaudit(): boolean {
  if (!hasZsh()) return false;
  try {
    const probe = Bun.spawnSync(
      [
        "/bin/zsh",
        "-f",
        "-c",
        "autoload -Uz compaudit && [[ -z $(compaudit 2>/dev/null) ]]",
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
const plutilAvailable = Bun.which("plutil") !== null;
const lockfAvailable = Bun.which("lockf") !== null;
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
  if (name === "zsh-startup-silence-test.sh" && !hasCleanCompaudit()) {
    return "requires clean zsh compaudit for silent compinit";
  }
  return null;
}

const shellTests = readdirSync(shellTestDir)
  .filter((name) => name.endsWith("-test.sh"))
  .sort();

const pythonTests = readdirSync(shellTestDir)
  .filter((name) => name.startsWith("test_") && name.endsWith(".py"))
  .sort();

function runTestCommand(
  command: readonly string[],
  name: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const child = Bun.spawnSync([...command], {
    cwd: repoRoot,
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
  });
  if (child.exitedDueToTimeout) {
    const stderr = child.stderr.toString().slice(-500);
    const stderrSuffix = stderr === "" ? "" : `\nstderr:\n${stderr}`;
    throw new Error(
      `${name} ran past the ${timeoutMs} ms time limit (signal: ${String(child.signalCode)}).${stderrSuffix}`,
    );
  }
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
}

function runShellTestScript(
  name: string,
  scriptPath: string,
  timeoutMs: number,
): void {
  runTestCommand(["bash", scriptPath], name, timeoutMs);
}

function runPythonTestScript(
  name: string,
  scriptPath: string,
  timeoutMs: number,
): void {
  const home = testFolder("python-test-home-");
  try {
    runTestCommand(["python3", scriptPath], name, timeoutMs, {
      ...process.env,
      HOME: home,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function runGatedShellTest(
  name: string,
  scriptPath: string,
  timeoutMs: number,
  options?: ZshHostLayoutOptions,
): "skipped" | "passed" {
  const hostLayoutSkip = zshHostLayoutSkipReason(name, options);
  if (hostLayoutSkip !== null) return "skipped";
  runShellTestScript(name, scriptPath, timeoutMs);
  return "passed";
}

describe("needs-zsh-host-layout gate", () => {
  test("skips and prints one line naming the gate and reason when the host layout is missing and CI is unset", () => {
    const folder = testFolder("zsh-host-layout-skip-");
    try {
      const scriptPath = join(folder, "planted-failing-test.sh");
      writeFileSync(scriptPath, "#!/usr/bin/env bash\nexit 1\n", {
        mode: 0o755,
      });
      const notices: string[] = [];
      const report = (line: string) => {
        notices.push(line);
      };
      const pathReason =
        "paths.d/homebrew puts homebrew/bin on the login-shell system PATH";
      const niceReason = "nice(5) refused in this environment";

      const silenceOutcome = runGatedShellTest(
        "zsh-startup-silence-test.sh",
        scriptPath,
        shellTestTimeoutMs,
        {
          probeSystemPath: () => pathReason,
          probeNicePermission: () => null,
          env: {},
          report,
        },
      );
      expect(silenceOutcome).toBe("skipped");

      const behaviorOutcome = runGatedShellTest(
        "zsh-effective-behavior-test.sh",
        scriptPath,
        shellTestTimeoutMs,
        {
          probeSystemPath: () => pathReason,
          probeNicePermission: () => niceReason,
          env: {},
          report,
        },
      );
      expect(behaviorOutcome).toBe("skipped");

      expect(notices).toEqual([
        `needs-zsh-host-layout: skipped zsh-startup-silence-test.sh, ${pathReason}`,
        `needs-zsh-host-layout: skipped zsh-effective-behavior-test.sh, ${niceReason}`,
      ]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("fails with a message naming the gate when the host layout is missing under CI=true", () => {
    const notices: string[] = [];
    const report = (line: string) => {
      notices.push(line);
    };
    const pathReason =
      "paths.d/homebrew puts homebrew/bin on the login-shell system PATH";
    const niceReason = "nice(5) refused in this environment";

    expect(() =>
      zshHostLayoutSkipReason("zsh-startup-silence-test.sh", {
        probeSystemPath: () => pathReason,
        probeNicePermission: () => null,
        env: { CI: "true" },
        report,
      }),
    ).toThrow("needs-zsh-host-layout");

    expect(() =>
      zshHostLayoutSkipReason("zsh-effective-behavior-test.sh", {
        probeSystemPath: () => null,
        probeNicePermission: () => niceReason,
        env: { CI: "true" },
        report,
      }),
    ).toThrow("needs-zsh-host-layout");

    expect(notices).toEqual([]);
  });

  test("fails when the host layout is present and the shell script fails", () => {
    const folder = testFolder("zsh-host-layout-fail-");
    try {
      const scriptPath = join(folder, "planted-failing-test.sh");
      writeFileSync(
        scriptPath,
        "#!/usr/bin/env bash\nprintf 'planted failure\\n' >&2\nexit 1\n",
        { mode: 0o755 },
      );
      const notices: string[] = [];
      expect(() =>
        runGatedShellTest(
          "zsh-startup-silence-test.sh",
          scriptPath,
          shellTestTimeoutMs,
          {
            probeSystemPath: () => null,
            probeNicePermission: () => null,
            env: {},
            report: (line) => {
              notices.push(line);
            },
          },
        ),
      ).toThrow("planted failure");
      expect(notices).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("passes when the host layout is present and the shell script passes", () => {
    const folder = testFolder("zsh-host-layout-pass-");
    try {
      const scriptPath = join(folder, "planted-passing-test.sh");
      writeFileSync(scriptPath, "#!/usr/bin/env bash\nexit 0\n", {
        mode: 0o755,
      });
      const notices: string[] = [];
      const outcome = runGatedShellTest(
        "zsh-effective-behavior-test.sh",
        scriptPath,
        shellTestTimeoutMs,
        {
          probeSystemPath: () => "ignored for effective-behavior test",
          probeNicePermission: () => null,
          env: {},
          report: (line) => {
            notices.push(line);
          },
        },
      );
      expect(outcome).toBe("passed");
      expect(notices).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("probeZshSystemPath detects a Homebrew entry in paths.d and accepts clean files", () => {
    const folder = testFolder("zsh-system-path-probe-");
    try {
      const pathsFile = join(folder, "paths");
      const pathsDir = join(folder, "paths.d");
      const fakePrefix = join(folder, "fake-homebrew");
      mkdirSync(pathsDir);
      writeFileSync(pathsFile, `${join(folder, "bin")}\n`);
      writeFileSync(
        join(pathsDir, "10-other"),
        `${join(folder, "other", "bin")}\n`,
      );

      expect(
        probeZshSystemPath({
          pathsFile,
          pathsDir,
          homebrewPrefix: fakePrefix,
        }),
      ).toBeNull();

      const homebrewEntryFile = join(pathsDir, "homebrew");
      const homebrewBin = join(fakePrefix, "bin");
      writeFileSync(homebrewEntryFile, `${homebrewBin}\n`);

      const detected = probeZshSystemPath({
        pathsFile,
        pathsDir,
        homebrewPrefix: fakePrefix,
      });
      expect(detected).toContain(homebrewEntryFile);
      expect(detected).toContain(homebrewBin);

      rmSync(homebrewEntryFile);
      writeFileSync(pathsFile, `${fakePrefix}-other/bin\n`);
      expect(
        probeZshSystemPath({
          pathsFile,
          pathsDir,
          homebrewPrefix: fakePrefix,
        }),
      ).toBeNull();

      writeFileSync(pathsFile, `${homebrewBin}\n`);
      const detectedInPaths = probeZshSystemPath({
        pathsFile,
        pathsDir,
        homebrewPrefix: fakePrefix,
      });
      expect(detectedInPaths).toContain(pathsFile);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test("ignores unrelated shell test names without running probes", () => {
    let called = false;
    const result = zshHostLayoutSkipReason("ghh-test.sh", {
      probeSystemPath: () => {
        called = true;
        return "unexpected";
      },
      probeNicePermission: () => {
        called = true;
        return "unexpected";
      },
      env: { CI: "true" },
    });
    expect(result).toBeNull();
    expect(called).toBe(false);
  });

  test("probeZshNicePermission returns either null or the refusal reason", () => {
    const result = probeZshNicePermission();
    expect(
      result === null || result === "nice(5) refused in this environment",
    ).toBe(true);
  });
});

describe("kept dotfiles shell tests", () => {
  test("reports the script name and time limit when a shell test runs past its timeout", () => {
    const folder = testFolder("shell-test-timeout-");
    try {
      const scriptName = "planted-slow-test.sh";
      const scriptPath = join(folder, scriptName);
      writeFileSync(scriptPath, "#!/usr/bin/env bash\nexec sleep 5\n", {
        mode: 0o755,
      });
      const shortLimitMs = 100;
      expect(() =>
        runShellTestScript(scriptName, scriptPath, shortLimitMs),
      ).toThrow("planted-slow-test.sh ran past the 100 ms time limit");
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  for (const name of shellTests) {
    const reason = skipReasonFor(name);
    if (reason !== null) {
      test.skip(`${name} (skipped: ${reason})`, () => {});
      continue;
    }
    const hostLayoutSkip = zshHostLayoutSkipReason(name);
    if (hostLayoutSkip !== null) {
      test.skip(`${name} (skipped: ${hostLayoutSkip})`, () => {});
      continue;
    }
    test(
      name,
      () => {
        const scriptPath = join(shellTestDir, name);
        runShellTestScript(name, scriptPath, shellTestTimeoutMs);
      },
      bunTestTimeoutMs,
    );
  }

  for (const name of pythonTests) {
    test(
      name,
      () => {
        const scriptPath = join(shellTestDir, name);
        runPythonTestScript(name, scriptPath, shellTestTimeoutMs);
      },
      bunTestTimeoutMs,
    );
  }
});
