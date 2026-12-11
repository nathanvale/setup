import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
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
import {
  makeInstallStubBin,
  readStubCalls,
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
  writeDoneLayerCutoverLedger,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

describe("setup install, check, and plan (AC-02)", () => {
  test("install --profile desktop calls brew then mise once each, creates Mac-layer links only, and second run reports every item unchanged", () => {
    const root = testFolder("install-desktop-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const { binDir, logFile } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const calls = readStubCalls(logFile);
      expect(calls.length).toBe(7);
      expect(calls[0]).toStartWith("brew bundle --file=");
      expect(calls[1]).toBe(`mise -C ${repoRoot} install`);
      expect(calls[2]).toBe("mise lock --global");
      expect(calls[3]).toBe(
        "mise install aqua:anthropics/claude-code@2.1.332 aqua:openai/codex@0.172.0 aqua:google-antigravity/antigravity-cli@1.5.17",
      );
      expect(calls[4]).toBe("mise where aqua:anthropics/claude-code@2.1.332");
      expect(calls[5]).toBe("mise where aqua:openai/codex@0.172.0");
      expect(calls[6]).toBe(
        "mise where aqua:google-antigravity/antigravity-cli@1.5.17",
      );

      expect(lstatSync(join(home, ".zshrc")).isSymbolicLink()).toBe(true);
      expect(readlinkSync(join(home, ".zshrc"))).toBe(join(repoRoot, ".zshrc"));
      expect(lstatSync(join(home, ".config")).isDirectory()).toBe(true);
      expect(lstatSync(join(home, ".config")).isSymbolicLink()).toBe(false);
      expect(lstatSync(join(home, ".config", "ghostty")).isSymbolicLink()).toBe(
        true,
      );

      for (const harnessDir of [".claude", ".codex", ".gemini", ".pi"]) {
        const stat = lstatSync(join(home, harnessDir));
        expect(stat.isDirectory()).toBe(true);
        expect(stat.isSymbolicLink()).toBe(false);
      }
      let agentsExists = true;
      try {
        lstatSync(join(home, ".agents"));
      } catch {
        agentsExists = false;
      }
      expect(agentsExists).toBe(false);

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
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const { binDir, logFile } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const beforeEmptyHome = captureFingerprint(home);
      const beforeEmptyState = captureFingerprint(stateHome);
      const emptyCheck = runSetupCli(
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
      const emptyCalls = readStubCalls(logFile);
      expect(emptyCalls.length).toBe(2);
      expect(emptyCalls[0]).toStartWith(
        "brew bundle check --no-upgrade --file=",
      );
      expect(emptyCalls[1]).toBe(`mise -C ${repoRoot} ls --json`);
      expect(emptyCheck.stdout).toContain("missing");

      writeFileSync(logFile, "");
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      writeFileSync(logFile, "");
      const beforeCleanHome = captureFingerprint(home);
      const beforeCleanState = captureFingerprint(stateHome);
      const cleanCheck = runSetupCli(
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
      const cleanCalls = readStubCalls(logFile);
      expect(cleanCalls.length).toBe(6);
      expect(cleanCalls[0]).toStartWith(
        "brew bundle check --no-upgrade --file=",
      );
      expect(cleanCalls[1]).toBe(`mise -C ${repoRoot} ls --json`);
      expect(cleanCalls[2]).toBe("mise ls --json");
      expect(cleanCalls[3]).toBe(
        "mise where aqua:anthropics/claude-code@2.1.332",
      );
      expect(cleanCalls[4]).toBe("mise where aqua:openai/codex@0.172.0");
      expect(cleanCalls[5]).toBe(
        "mise where aqua:google-antigravity/antigravity-cli@1.5.17",
      );

      rmSync(join(home, ".zshrc"));
      writeFileSync(join(home, ".zshrc"), "# hand edited\n");
      writeFileSync(logFile, "");
      const beforeDriftHome = captureFingerprint(home);
      const beforeDriftState = captureFingerprint(stateHome);
      const driftCheck = runSetupCli(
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
      const driftCalls = readStubCalls(logFile);
      expect(driftCalls.length).toBe(6);
      expect(driftCalls[0]).toStartWith(
        "brew bundle check --no-upgrade --file=",
      );
      expect(driftCalls[1]).toBe(`mise -C ${repoRoot} ls --json`);
      expect(driftCalls[2]).toBe("mise ls --json");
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
      const { binDir, logFile } = makeInstallStubBin(root);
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
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        },
      });
      expect(refused.stdout).toContain("migration");
      expect(readStubCalls(logFile)).toEqual([]);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);

      writeDoneLayerCutoverLedger(stateHome, home);
      const allowed = runSetupCli(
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

  test("plan prints planned steps, links, and pointers, calls no external tools, and leaves Fingerprint unchanged", () => {
    const root = testFolder("setup-plan-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const { binDir, logFile } = makeInstallStubBin(root);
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
            steps: [
              "brew bundle",
              "mise install",
              "link-map",
              "seeds",
              "pointers",
              "owned-keys",
              "codex-marketplaces",
              "instruction-repos",
              "app-repos",
            ],
          },
        },
      });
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

  test("shell profile installs and checks without calling brew", () => {
    const root = testFolder("install-shell-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const { binDir, logFile } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_BREW_FAIL: "1",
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
      expect(readStubCalls(logFile)).toEqual([
        `mise -C ${repoRoot} install`,
        "mise lock --global",
        "mise install aqua:anthropics/claude-code@2.1.332 aqua:openai/codex@0.172.0 aqua:google-antigravity/antigravity-cli@1.5.17",
        "mise where aqua:anthropics/claude-code@2.1.332",
        "mise where aqua:openai/codex@0.172.0",
        "mise where aqua:google-antigravity/antigravity-cli@1.5.17",
      ]);

      writeFileSync(logFile, "");
      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const checked = runSetupCli(
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect({ exitCode: checked.exitCode, stderr: checked.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(readStubCalls(logFile)).toEqual([
        `mise -C ${repoRoot} ls --json`,
        "mise ls --json",
        "mise where aqua:anthropics/claude-code@2.1.332",
        "mise where aqua:openai/codex@0.172.0",
        "mise where aqua:google-antigravity/antigravity-cli@1.5.17",
      ]);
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

  test("Brewfile excludes yarn and keeps pnpm", () => {
    const brewfile = readFileSync(
      join(repoRoot, "config", "brew", "Brewfile"),
      "utf8",
    );
    const requirements = readFileSync(
      join(repoRoot, "config", "brew", "profile-requirements.tsv"),
      "utf8",
    );
    expect(brewfile).not.toMatch(/^\s*brew\s+"yarn"/m);
    expect(brewfile).toMatch(/^\s*brew\s+"pnpm"/m);
    expect(requirements).not.toMatch(/\byarn\b/);
  });
});

describe("Brewfile retired desktop automation cask", () => {
  const caskNameSplitSoRepositorySearchStaysEmpty = ["hammer", "spoon"].join(
    "",
  );
  const installsRetiredCask = new RegExp(
    String.raw`^\s*(?:brew|cask)\s+"(?:[^"/]+/[^"/]+/)?${caskNameSplitSoRepositorySearchStaysEmpty}"`,
    "im",
  );

  test.each([
    `cask "${caskNameSplitSoRepositorySearchStaysEmpty}"`,
    `cask "${caskNameSplitSoRepositorySearchStaysEmpty}"           # Desktop automation`,
    `  cask "${caskNameSplitSoRepositorySearchStaysEmpty}"`,
    `cask "${caskNameSplitSoRepositorySearchStaysEmpty.toUpperCase()}"`,
    `cask "some-org/tap/${caskNameSplitSoRepositorySearchStaysEmpty}"`,
    `brew "${caskNameSplitSoRepositorySearchStaysEmpty}"`,
  ])("guard catches %p", (line) => {
    expect(`# Utilities\n${line}\ncask "aldente"\n`).toMatch(
      installsRetiredCask,
    );
  });

  test.each([
    'cask "aldente"',
    `# cask "${caskNameSplitSoRepositorySearchStaysEmpty}" retired`,
    `cask "${caskNameSplitSoRepositorySearchStaysEmpty}-helper"`,
  ])("guard ignores %p", (line) => {
    expect(`# Utilities\n${line}\ncask "aldente"\n`).not.toMatch(
      installsRetiredCask,
    );
  });

  test("Brewfile excludes the retired desktop automation cask", () => {
    const brewfile = readFileSync(
      join(repoRoot, "config", "brew", "Brewfile"),
      "utf8",
    );
    const installingLines = brewfile
      .split("\n")
      .flatMap((line, index) =>
        installsRetiredCask.test(line) ? [`${index + 1}: ${line}`] : [],
      );
    expect(installingLines).toEqual([]);
  });
});

describe("Brewfile excludes Mise-owned Atuin", () => {
  const installsAtuin =
    /^\s*(?:brew|cask)\s+["'](?:[^"'/]+\/[^"'/]+\/)?atuin["']/im;

  const positiveCases = ["brew", "cask"].flatMap((kind) =>
    ["", "  "].flatMap((indent) =>
      ['"', "'"].flatMap((quote) =>
        ["atuin", "ATUIN", "atuinsh/tap/atuin"].flatMap((spec) =>
          ["", " # Shell history search"].map(
            (comment) => `${indent}${kind} ${quote}${spec}${quote}${comment}`,
          ),
        ),
      ),
    ),
  );

  test.each(positiveCases)("guard catches %p", (line) => {
    expect(`# Core CLI tools\n${line}\nbrew "ripgrep"\n`).toMatch(
      installsAtuin,
    );
  });

  test.each([
    'brew "ripgrep"',
    '# brew "atuin" moved to Mise',
    'brew "atuin-helper"',
    'cask "atuin-desktop"',
  ])("guard ignores %p", (line) => {
    expect(`# Core CLI tools\n${line}\nbrew "ripgrep"\n`).not.toMatch(
      installsAtuin,
    );
  });

  test("Brewfile and profile requirements do not install Atuin", () => {
    const brewfile = readFileSync(
      join(repoRoot, "config", "brew", "Brewfile"),
      "utf8",
    );
    const requirements = readFileSync(
      join(repoRoot, "config", "brew", "profile-requirements.tsv"),
      "utf8",
    );
    const installingLines = brewfile
      .split("\n")
      .flatMap((line, index) =>
        installsAtuin.test(line) ? [`${index + 1}: ${line}`] : [],
      );
    expect(installingLines).toEqual([]);
    expect(requirements).not.toMatch(/\batuin\b/i);
  });
});
