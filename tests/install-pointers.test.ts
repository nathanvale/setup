import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  type CliRun,
  makeInstallStubBin,
  runSetupCli,
  seedAppRepoCommands,
  seedPointerTargets,
  writeDoneLayerCutoverLedger,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

const expectedPointers = [
  {
    harness: "claude",
    destination: "~/.claude/CLAUDE.md",
    relDest: ".claude/CLAUDE.md",
    source: "pointer/claude/CLAUDE.md",
  },
  {
    harness: "codex",
    destination: "~/.codex/AGENTS.md",
    relDest: ".codex/AGENTS.md",
    source: "pointer/codex/AGENTS.md",
  },
  {
    harness: "gemini",
    destination: "~/.gemini/GEMINI.md",
    relDest: ".gemini/GEMINI.md",
    source: "pointer/gemini/GEMINI.md",
  },
  {
    harness: "pi",
    destination: "~/.pi/agent/AGENTS.md",
    relDest: ".pi/agent/AGENTS.md",
    source: "pointer/pi/AGENTS.md",
  },
] as const;

const blockStart = "<!-- setup:instructions -->";
const blockEnd = "<!-- /setup:instructions -->";

function expectedPointerText(entry: (typeof expectedPointers)[number]): string {
  const source = readFileSync(join(repoRoot, entry.source), "utf8");
  return entry.harness === "gemini"
    ? `${blockStart}\n${source}${blockEnd}\n`
    : source;
}

function runWithoutMutation(
  argv: readonly string[],
  home: string,
  stateHome: string,
  env: Readonly<Record<string, string>>,
): CliRun {
  const beforeHome = captureFingerprint(home);
  const beforeState = captureFingerprint(stateHome);
  const ran = runSetupCli(argv, env);
  expect(compareFingerprints(beforeHome, captureFingerprint(home)).equal).toBe(
    true,
  );
  expect(
    compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
  ).toBe(true);
  return ran;
}

function makeFixtureEnv(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const { binDir } = makeInstallStubBin(root);
  return {
    home,
    stateHome,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}

describe("harness instruction pointers (AC-04)", () => {
  test("install creates all four pointers as regular files matching sources, detects drift, replaces on reinstall, and reports unchanged on repeat", () => {
    const root = testFolder("pointers-install-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      seedPointerTargets(home);
      seedAppRepoCommands(home);

      const planned = runWithoutMutation(
        ["plan", "--profile", "desktop", "--json"],
        home,
        stateHome,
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
            pointers: expectedPointers.map((entry) => ({
              harness: entry.harness,
              destination: entry.destination,
              source: entry.source,
              status: "missing",
            })),
          },
        },
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      for (const entry of expectedPointers) {
        const destPath = join(home, entry.relDest);
        const stat = lstatSync(destPath);
        expect(stat.isFile()).toBe(true);
        expect(stat.isSymbolicLink()).toBe(false);
        expect(readFileSync(destPath, "utf8")).toBe(expectedPointerText(entry));
      }

      const secondInstall = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: secondInstall.exitCode,
        stderr: secondInstall.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(secondInstall.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            changedCount: 0,
            pointers: expectedPointers.map((entry) => ({
              harness: entry.harness,
              destination: entry.destination,
              status: "unchanged",
              changed: false,
            })),
          },
        },
      });

      appendFileSync(join(home, ".codex", "AGENTS.md"), "x");
      const driftedCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(driftedCheck.exitCode).not.toBe(0);
      expect(driftedCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            pointers: [
              { harness: "claude", status: "in-place" },
              {
                harness: "codex",
                destination: "~/.codex/AGENTS.md",
                status: "different",
              },
              { harness: "gemini", status: "in-place" },
              { harness: "pi", status: "in-place" },
            ],
          },
        },
      });

      const restored = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: restored.exitCode, stderr: restored.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(restored.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.install",
          data: {
            pointers: [
              { harness: "claude", status: "unchanged", changed: false },
              {
                harness: "codex",
                destination: "~/.codex/AGENTS.md",
                status: "replaced",
                changed: true,
              },
              { harness: "gemini", status: "unchanged", changed: false },
              { harness: "pi", status: "unchanged", changed: false },
            ],
          },
        },
      });

      const cleanCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect({
        exitCode: cleanCheck.exitCode,
        stderr: cleanCheck.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses when a pointer leaf destination is a symlink and check reports linked", () => {
    const root = testFolder("pointers-leaf-link-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const externalTarget = join(home, "external-claude.md");
      writeFileSync(externalTarget, "# external target\n");
      mkdirSync(join(home, ".claude"), { recursive: true });
      symlinkSync(externalTarget, join(home, ".claude", "CLAUDE.md"));

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
      });
      expect(readFileSync(externalTarget, "utf8")).toBe("# external target\n");

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            pointers: [
              {
                harness: "claude",
                destination: "~/.claude/CLAUDE.md",
                status: "linked",
              },
              { harness: "codex", status: "missing" },
              { harness: "gemini", status: "missing" },
              { harness: "pi", status: "missing" },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses under the link cause code when an ancestor folder is linked into the old checkout with a done layer-cutover ledger, and installs when regular", () => {
    const root = testFolder("pointers-ancestor-link-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const oldCodexDir = join(home, "code", "dotfiles", "codex");
      mkdirSync(oldCodexDir, { recursive: true });
      const oldAgentsFile = join(oldCodexDir, "AGENTS.md");
      writeFileSync(oldAgentsFile, "# old codex agents\n");
      symlinkSync(oldCodexDir, join(home, ".codex"));
      writeDoneLayerCutoverLedger(stateHome, home);

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
      });
      expect(readFileSync(oldAgentsFile, "utf8")).toBe("# old codex agents\n");

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            pointers: [
              { harness: "claude", status: "missing" },
              {
                harness: "codex",
                destination: "~/.codex/AGENTS.md",
                status: "linked",
              },
              { harness: "gemini", status: "missing" },
              { harness: "pi", status: "missing" },
            ],
          },
        },
      });

      rmSync(join(home, ".codex"));
      mkdirSync(join(home, ".codex"), { recursive: true });
      const control = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: control.exitCode, stderr: control.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const codexDest = join(home, ".codex", "AGENTS.md");
      expect(lstatSync(codexDest).isFile()).toBe(true);
      expect(lstatSync(codexDest).isSymbolicLink()).toBe(false);
      expect(
        readFileSync(codexDest).equals(
          readFileSync(join(repoRoot, "pointer/codex/AGENTS.md")),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses under the link cause code when ~/.pi is a regular folder and ~/.pi/agent is a symlink", () => {
    const root = testFolder("pointers-nested-ancestor-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const externalPiAgent = join(home, "external-pi-agent");
      mkdirSync(externalPiAgent, { recursive: true });
      writeFileSync(join(externalPiAgent, "AGENTS.md"), "# external pi\n");
      mkdirSync(join(home, ".pi"), { recursive: true });
      symlinkSync(externalPiAgent, join(home, ".pi", "agent"));

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
      });

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            pointers: [
              { harness: "claude", status: "missing" },
              { harness: "codex", status: "missing" },
              { harness: "gemini", status: "missing" },
              {
                harness: "pi",
                destination: "~/.pi/agent/AGENTS.md",
                status: "linked",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps mode 0600 when install replaces a drifted ~/.codex/AGENTS.md pointer under umask 0022", () => {
    const root = testFolder("pointers-mode-");
    const previousUmask = process.umask(0o022);
    try {
      const { home, env } = makeFixtureEnv(root);
      const codexPointerPath = join(home, ".codex", "AGENTS.md");
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(codexPointerPath, "# drifted codex pointer\n");
      chmodSync(codexPointerPath, 0o600);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(lstatSync(codexPointerPath).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
      rmSync(root, { recursive: true, force: true });
    }
  });
  test("install puts setup's block first in an existing GEMINI.md, keeps the rest byte for byte, and a second install changes nothing", () => {
    const root = testFolder("pointers-gemini-block-");
    try {
      const { home, env } = makeFixtureEnv(root);
      seedPointerTargets(home);
      seedAppRepoCommands(home);
      const context7Text =
        "<!-- context7 -->\nUse Context7 for library docs.\n<!-- context7 -->\n";
      const geminiPath = join(home, ".gemini", "GEMINI.md");
      mkdirSync(join(home, ".gemini"), { recursive: true });
      writeFileSync(geminiPath, context7Text);
      const gemini = expectedPointers.find((item) => item.harness === "gemini");
      if (gemini === undefined) throw new Error("gemini pointer missing");

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(readFileSync(geminiPath, "utf8")).toBe(
        `${expectedPointerText(gemini)}\n${context7Text}`,
      );

      const again = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(again.parsed).toMatchObject({
        result: { data: { changedCount: 0 } },
      });
      expect(readFileSync(geminiPath, "utf8")).toBe(
        `${expectedPointerText(gemini)}\n${context7Text}`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install refuses a GEMINI.md holding two setup blocks with a cause and a Repair line, changing nothing", () => {
    const root = testFolder("pointers-gemini-malformed-");
    try {
      const { home, stateHome, env } = makeFixtureEnv(root);
      const block = `${blockStart}\nold\n${blockEnd}\n`;
      mkdirSync(join(home, ".gemini"), { recursive: true });
      writeFileSync(join(home, ".gemini", "GEMINI.md"), `${block}${block}`);

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).toBe(3);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_INSTRUCTION_BLOCK_INVALID" },
      });
      expect(refused.stdout).toContain("~/.gemini/GEMINI.md");
      expect(refused.stdout).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
