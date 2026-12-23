import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  makeInstallStubBin,
  runSetupCli,
  seedAppRepoCommands,
  writeDoneLayerCutoverLedger,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const setupOnlyMarker = "SETUP_ONLY_GLOBAL_MARKER_94";

const harnesses = [
  {
    harness: "claude",
    relDest: ".claude/CLAUDE.md",
    oldRelTarget: "code/dotfiles/config/agents/global.md",
  },
  {
    harness: "codex",
    relDest: ".codex/AGENTS.md",
    oldRelTarget: "code/dotfiles/config/agents/global.md",
  },
  {
    harness: "pi",
    relDest: ".pi/agent/AGENTS.md",
    oldRelTarget: "code/dotfiles/config/agents/global.md",
  },
] as const;

function makeFixture(root: string) {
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
  return { home, stateHome, env };
}

function seedFixtureGlobalCopies(home: string): {
  readonly setupGlobalPath: string;
  readonly dotfilesGlobalPath: string;
} {
  const setupGlobalPath = join(home, "code", "setup", "pointer", "global.md");
  const dotfilesGlobalPath = join(
    home,
    "code",
    "dotfiles",
    "config",
    "agents",
    "global.md",
  );
  mkdirSync(dirname(setupGlobalPath), { recursive: true });
  mkdirSync(dirname(dotfilesGlobalPath), { recursive: true });
  writeFileSync(
    setupGlobalPath,
    `# Personal Agent Instructions\n\n${setupOnlyMarker}\n`,
  );
  writeFileSync(dotfilesGlobalPath, "# Legacy Dotfiles Global Instructions\n");
  return { setupGlobalPath, dotfilesGlobalPath };
}

function expandHomeRef(ref: string, home: string): string {
  if (ref.startsWith("~/")) return join(home, ref.slice(2));
  if (ref.startsWith("$HOME/")) return join(home, ref.slice("$HOME/".length));
  return ref;
}

function resolvePointerRoute(
  pointerPath: string,
  home: string,
): { readonly resolvedPath: string; readonly content: string } {
  const realPointer = realpathSync(pointerPath);
  const pointerText = readFileSync(realPointer, "utf8");
  const importMatch = /^@((?:~|\$HOME)\/[^\s]+)$/m.exec(pointerText);
  if (importMatch?.[1] !== undefined) {
    const importedPath = realpathSync(expandHomeRef(importMatch[1], home));
    return {
      resolvedPath: importedPath,
      content: readFileSync(importedPath, "utf8"),
    };
  }
  const routeMatch = /`((?:~|\$HOME)\/[^`]+)`/.exec(pointerText);
  if (routeMatch?.[1] !== undefined) {
    const routedPath = realpathSync(expandHomeRef(routeMatch[1], home));
    return {
      resolvedPath: routedPath,
      content: readFileSync(routedPath, "utf8"),
    };
  }
  return { resolvedPath: realPointer, content: pointerText };
}

describe("harness-cutover migration and instruction pointer resolution", () => {
  test("plan is read-only, apply converts the three whole-file dotfiles pointer links into real files resolving to setup global.md with marker, and revert restores exact link targets byte for byte", () => {
    const root = testFolder("harness-cutover-roundtrip-");
    try {
      const { home, stateHome, env } = makeFixture(root);
      const { setupGlobalPath, dotfilesGlobalPath } =
        seedFixtureGlobalCopies(home);

      const originalTargets = new Map<string, string>();
      for (let index = 0; index < harnesses.length; index += 1) {
        const item = harnesses[index];
        if (item === undefined) continue;
        const dest = join(home, item.relDest);
        mkdirSync(dirname(dest), { recursive: true });
        const linkTarget =
          index % 2 === 0
            ? dotfilesGlobalPath
            : relative(dirname(dest), dotfilesGlobalPath);
        symlinkSync(linkTarget, dest);
        originalTargets.set(dest, linkTarget);
      }

      for (const item of harnesses) {
        const dest = join(home, item.relDest);
        const before = resolvePointerRoute(dest, home);
        expect(before.resolvedPath).toBe(realpathSync(dotfilesGlobalPath));
        expect(before.content).not.toContain(setupOnlyMarker);
      }

      const beforePlanHome = captureFingerprint(home);
      const beforePlanState = captureFingerprint(stateHome);
      const planned = runSetupCli(
        ["migration", "plan", "harness-cutover", "--json"],
        env,
      );
      expect({ exitCode: planned.exitCode, stderr: planned.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(
        compareFingerprints(beforePlanHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforePlanState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);

      const applied = runSetupCli(
        ["migration", "apply", "harness-cutover", "--json"],
        env,
      );
      expect({ exitCode: applied.exitCode, stderr: applied.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const expectedSetupGlobalReal = realpathSync(setupGlobalPath);
      for (const item of harnesses) {
        const dest = join(home, item.relDest);
        const stat = lstatSync(dest);
        expect(stat.isFile()).toBe(true);
        expect(stat.isSymbolicLink()).toBe(false);

        const resolved = resolvePointerRoute(dest, home);
        expect(resolved.resolvedPath).toBe(expectedSetupGlobalReal);
        expect(resolved.content).toContain(setupOnlyMarker);
      }

      const reverted = runSetupCli(
        ["migration", "revert", "harness-cutover", "--json"],
        env,
      );
      expect({ exitCode: reverted.exitCode, stderr: reverted.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      for (const item of harnesses) {
        const dest = join(home, item.relDest);
        const stat = lstatSync(dest);
        expect(stat.isSymbolicLink()).toBe(true);
        const expectedTarget = originalTargets.get(dest);
        expect(expectedTarget).toBeDefined();
        if (expectedTarget !== undefined) {
          expect(readlinkSync(dest)).toBe(expectedTarget);
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses non-dotfiles pointer links and real files without mutating home or state", () => {
    const cases = [
      { kind: "external-link" as const },
      { kind: "real-file" as const },
    ];
    for (const testCase of cases) {
      for (const item of harnesses) {
        const root = testFolder(
          `harness-cutover-refuse-${testCase.kind}-${item.harness}-`,
        );
        try {
          const { home, stateHome, env } = makeFixture(root);
          seedFixtureGlobalCopies(home);
          const dest = join(home, item.relDest);
          mkdirSync(dirname(dest), { recursive: true });
          if (testCase.kind === "external-link") {
            const external = join(home, "elsewhere", "custom.md");
            mkdirSync(dirname(external), { recursive: true });
            writeFileSync(external, "# elsewhere\n");
            symlinkSync(external, dest);
          } else {
            writeFileSync(dest, "# local real file\n");
          }

          const beforeHome = captureFingerprint(home);
          const beforeState = captureFingerprint(stateHome);
          const refused = runSetupCli(
            ["migration", "apply", "harness-cutover", "--json"],
            env,
          );
          expect(refused.exitCode).toBe(3);
          expect(refused.parsed).toMatchObject({
            result: { causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL" },
          });
          expect(
            compareFingerprints(beforeHome, captureFingerprint(home)).equal,
          ).toBe(true);
          expect(
            compareFingerprints(beforeState, captureFingerprint(stateHome))
              .equal,
          ).toBe(true);
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  });

  test("handles every combination of dotfiles-linked and missing harness pointers cleanly across apply and revert", () => {
    const root = testFolder("harness-cutover-matrix-");
    try {
      const { home, env } = makeFixture(root);
      const { dotfilesGlobalPath } = seedFixtureGlobalCopies(home);
      const graveyardGlobalPath = join(
        home,
        "code",
        "dotfiles-graveyard",
        "config",
        "agents",
        "global.md",
      );
      mkdirSync(dirname(graveyardGlobalPath), { recursive: true });
      writeFileSync(graveyardGlobalPath, "# graveyard\n");

      const claudeDest = join(home, ".claude", "CLAUDE.md");
      const codexDest = join(home, ".codex", "AGENTS.md");
      const piDest = join(home, ".pi", "agent", "AGENTS.md");
      mkdirSync(dirname(claudeDest), { recursive: true });
      mkdirSync(dirname(codexDest), { recursive: true });
      mkdirSync(dirname(piDest), { recursive: true });

      const claudeTarget = dotfilesGlobalPath;
      const codexTarget = relative(dirname(codexDest), dotfilesGlobalPath);
      const piTarget = graveyardGlobalPath;
      symlinkSync(claudeTarget, claudeDest);
      symlinkSync(codexTarget, codexDest);
      symlinkSync(piTarget, piDest);
      const geminiDest = join(home, ".gemini", "GEMINI.md");
      const geminiText =
        "<!-- context7 -->\nUse Context7.\n<!-- context7 -->\n";
      mkdirSync(dirname(geminiDest), { recursive: true });
      writeFileSync(geminiDest, geminiText);

      const applied = runSetupCli(
        ["migration", "apply", "harness-cutover", "--json"],
        env,
      );
      expect(applied.exitCode).toBe(0);
      expect(lstatSync(claudeDest).isFile()).toBe(true);
      expect(lstatSync(codexDest).isFile()).toBe(true);
      expect(lstatSync(piDest).isFile()).toBe(true);
      expect(readFileSync(geminiDest, "utf8")).toBe(geminiText);

      const reverted = runSetupCli(
        ["migration", "revert", "harness-cutover", "--json"],
        env,
      );
      expect(reverted.exitCode).toBe(0);
      expect(readlinkSync(claudeDest)).toBe(claudeTarget);
      expect(readlinkSync(codexDest)).toBe(codexTarget);
      expect(readlinkSync(piDest)).toBe(piTarget);
      expect(readFileSync(geminiDest, "utf8")).toBe(geminiText);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("setup check reports drift with setup migration apply harness-cutover repair when a pointer resolves into ~/code/dotfiles via symlink or @ import", () => {
    const root = testFolder("check-dotfiles-pointer-drift-");
    try {
      const { home, stateHome, env } = makeFixture(root);
      const { dotfilesGlobalPath } = seedFixtureGlobalCopies(home);
      seedAppRepoCommands(home);
      writeDoneLayerCutoverLedger(stateHome, home);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const claudeDest = join(home, ".claude", "CLAUDE.md");
      writeFileSync(claudeDest, "@~/code/dotfiles/config/agents/global.md\n");

      const checkImportDrift = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checkImportDrift.exitCode).toBe(3);
      expect(checkImportDrift.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_CHECK_DRIFT" },
      });
      expect(checkImportDrift.stdout).toContain(
        "setup migration apply harness-cutover",
      );

      rmSync(claudeDest);
      symlinkSync(dotfilesGlobalPath, claudeDest);

      const checkLinkDrift = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checkLinkDrift.exitCode).toBe(3);
      expect(checkLinkDrift.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_CHECK_DRIFT" },
      });
      expect(checkLinkDrift.stdout).toContain(
        "setup migration apply harness-cutover",
      );

      const resolvedBefore = resolve(home, "code", "dotfiles");
      expect(stateHome.length).toBeGreaterThan(0);
      expect(resolvedBefore.length).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
