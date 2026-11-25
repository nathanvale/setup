import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const cliPath = join(repoRoot, "src/cli.ts");

function makeStubBin(root: string): {
  readonly binDir: string;
  readonly logFile: string;
} {
  const binDir = join(root, "stub-bin");
  const logFile = join(root, "stub-calls.log");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(logFile, "");

  const brewStub = `#!/bin/sh
printf 'brew %s\\n' "$*" >> "${logFile}"
if [ -n "\${STUB_BREW_FAIL:-}" ]; then
  exit 1
fi
exit 0
`;
  const miseStub = `#!/bin/sh
printf 'mise %s\\n' "$*" >> "${logFile}"
if [ -n "\${STUB_MISE_FAIL:-}" ]; then
  exit 1
fi
case "$*" in
  *--json*)
    printf '{"bun":[{"version":"1.4.4","installed":true,"active":true}]}\\n'
    ;;
esac
exit 0
`;
  writeFileSync(join(binDir, "brew"), brewStub);
  writeFileSync(join(binDir, "mise"), miseStub);
  chmodSync(join(binDir, "brew"), 0o755);
  chmodSync(join(binDir, "mise"), 0o755);

  return { binDir, logFile };
}

function readCalls(logFile: string): string[] {
  const raw = readFileSync(logFile, "utf8").trim();
  return raw === "" ? [] : raw.split("\n");
}

function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: unknown;
} {
  const child = Bun.spawnSync([process.execPath, "run", cliPath, ...argv], {
    cwd: repoRoot,
    env: {
      ...process.env,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const stdout = child.stdout.toString();
  const stderr = child.stderr.toString();
  let parsed: unknown = null;
  if (stdout.trim().startsWith("{")) {
    parsed = JSON.parse(stdout);
  }
  return {
    exitCode: child.exitCode,
    stdout,
    stderr,
    parsed,
  };
}

function writeDoneLayerCutoverLedger(stateRoot: string, home: string): void {
  const ledgerDir = join(
    stateRoot,
    "setup",
    "migration",
    "layer-cutover-fixture",
  );
  mkdirSync(ledgerDir, { recursive: true });
  const row = {
    step: "layer-cutover",
    action: "link",
    destination: join(home, ".zshrc"),
    before: {
      kind: "symlink",
      linkTarget: join(home, "code", "dotfiles", ".zshrc"),
      mode: 0o777,
      owner: "0:0",
      inode: "1",
      size: "0",
      loaded: false,
    },
    after: {
      kind: "symlink",
      linkTarget: join(repoRoot, ".zshrc"),
      mode: 0o777,
      owner: "0:0",
      inode: "2",
      size: "0",
      loaded: false,
    },
    state: "done",
  };
  writeFileSync(join(ledgerDir, "ledger.jsonl"), `${JSON.stringify(row)}\n`, {
    mode: 0o600,
  });
}

describe("setup install, check, and plan (AC-02)", () => {
  test("install --profile desktop calls brew then mise once each, creates Mac-layer links only, and second run reports every item unchanged", () => {
    const root = testFolder("install-desktop-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const first = runCli(["install", "--profile", "desktop", "--json"], env);
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const calls = readCalls(logFile);
      expect(calls.length).toBe(2);
      expect(calls[0]).toStartWith("brew bundle --file=");
      expect(calls[1]).toBe(`mise -C ${repoRoot} install`);

      expect(lstatSync(join(home, ".zshrc")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(home, ".zshrc"))).toBe(join(repoRoot, ".zshrc"));
      expect(lstatSync(join(home, ".config")).isDirectory()).toBe(true);
      expect(lstatSync(join(home, ".config")).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(home, ".config", "ghostty")).isSymbolicLink()).toBe(
        true,
      );

      for (const forbidden of [
        ".claude",
        ".codex",
        ".gemini",
        ".pi",
        ".agents",
      ]) {
        let exists = true;
        try {
          lstatSync(join(home, forbidden));
        } catch {
          exists = false;
        }
        expect(exists).toBe(false);
      }

      const second = runCli(["install", "--profile", "desktop", "--json"], env);
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(second.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            changedCount: 0,
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("check is read-only across empty, clean, and drifted homes and logs only brew bundle check and mise ls", () => {
    const root = testFolder("setup-check-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const beforeEmptyHome = captureFingerprint(home);
      const beforeEmptyState = captureFingerprint(stateHome);
      const emptyCheck = runCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(emptyCheck.exitCode).not.toBe(0);
      expect(
        compareFingerprints(beforeEmptyHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeEmptyState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);
      const emptyCalls = readCalls(logFile);
      expect(emptyCalls.length).toBe(2);
      expect(emptyCalls[0]).toStartWith("brew bundle check --file=");
      expect(emptyCalls[1]).toBe(`mise -C ${repoRoot} ls --json`);
      expect(emptyCheck.stdout).toContain("missing");

      writeFileSync(logFile, "");
      const installed = runCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      writeFileSync(logFile, "");
      const beforeCleanHome = captureFingerprint(home);
      const beforeCleanState = captureFingerprint(stateHome);
      const cleanCheck = runCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(cleanCheck.exitCode).toBe(0);
      expect(
        compareFingerprints(beforeCleanHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeCleanState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);
      const cleanCalls = readCalls(logFile);
      expect(cleanCalls.length).toBe(2);
      expect(cleanCalls[0]).toStartWith("brew bundle check --file=");
      expect(cleanCalls[1]).toBe(`mise -C ${repoRoot} ls --json`);

      rmSync(join(home, ".zshrc"));
      writeFileSync(join(home, ".zshrc"), "# hand edited\n");
      writeFileSync(logFile, "");
      const beforeDriftHome = captureFingerprint(home);
      const beforeDriftState = captureFingerprint(stateHome);
      const driftCheck = runCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(driftCheck.exitCode).not.toBe(0);
      expect(driftCheck.stdout).toContain("different");
      expect(
        compareFingerprints(beforeDriftHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeDriftState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);
      const driftCalls = readCalls(logFile);
      expect(driftCalls.length).toBe(2);
      expect(driftCalls[0]).toStartWith("brew bundle check --file=");
      expect(driftCalls[1]).toBe(`mise -C ${repoRoot} ls --json`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install refuses when the old dotfiles checkout exists without a done layer-cutover ledger, and runs once one exists", () => {
    const root = testFolder("install-refusal-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(join(home, "code", "dotfiles"), { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const refused = runCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        },
      });
      expect(refused.stdout).toContain("migration");
      expect(readCalls(logFile)).toEqual([]);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);

      writeDoneLayerCutoverLedger(stateHome, home);
      const allowed = runCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: allowed.exitCode, stderr: allowed.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("plan prints Mac-layer destinations only, calls no external tools, and leaves Fingerprint unchanged", () => {
    const root = testFolder("setup-plan-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const planned = runCli(["plan", "--profile", "desktop", "--json"], env);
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
            steps: ["brew bundle", "mise install", "link-map"],
          },
        },
      });
      expect(readCalls(logFile)).toEqual([]);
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

  test("shell profile installs and checks without calling brew", () => {
    const root = testFolder("install-shell-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_BREW_FAIL: "1",
      };

      const installed = runCli(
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
      expect(readCalls(logFile)).toEqual([`mise -C ${repoRoot} install`]);

      writeFileSync(logFile, "");
      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const checked = runCli(["check", "--profile", "shell", "--json"], env);
      expect({ exitCode: checked.exitCode, stderr: checked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readCalls(logFile)).toEqual([`mise -C ${repoRoot} ls --json`]);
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
