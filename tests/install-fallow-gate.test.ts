import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, sep } from "node:path";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  countHookCommand,
  makeOwnedKeyFixtureEnv,
  ownedClaudeFallowGateCommand,
  ownedCodexFallowGateCommand,
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const oldClaudeFallowGateCommand = '"$HOME"/.claude/hooks/fallow-gate.sh';
const oldCodexFallowGateCommand =
  'cd "./$(git rev-parse --show-cdup 2>/dev/null)" && "$HOME"/.codex/hooks/fallow-gate.sh';

type HarnessStateCase = {
  readonly name: string;
  readonly initialClaude?: Record<string, unknown>;
  readonly initialCodex?: Record<string, unknown>;
  readonly expectOldClaudeCount: number;
  readonly expectOldCodexCount: number;
  readonly expectUnownedModel?: string;
};

const ownedKeyStateCases: readonly HarnessStateCase[] = [
  {
    name: "no entry in a fresh HOME",
    expectOldClaudeCount: 0,
    expectOldCodexCount: 0,
  },
  {
    name: "old Claude entry present alongside unowned keys",
    initialClaude: {
      model: "claude-opus-4-6",
      unknownPreference: { theme: "warm" },
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: oldClaudeFallowGateCommand }],
          },
        ],
      },
    },
    expectOldClaudeCount: 1,
    expectOldCodexCount: 0,
    expectUnownedModel: "claude-opus-4-6",
  },
  {
    name: "old Codex entry present",
    initialCodex: {
      hooks: {
        PreToolUse: [
          {
            matcher: "^Bash$",
            hooks: [{ type: "command", command: oldCodexFallowGateCommand }],
          },
        ],
      },
    },
    expectOldClaudeCount: 0,
    expectOldCodexCount: 1,
  },
  {
    name: "already installed in both harnesses",
    initialClaude: {
      model: "claude-sonnet-4-6",
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: ownedClaudeFallowGateCommand }],
          },
        ],
      },
    },
    initialCodex: {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: ownedCodexFallowGateCommand }],
          },
        ],
      },
    },
    expectOldClaudeCount: 0,
    expectOldCodexCount: 0,
    expectUnownedModel: "claude-sonnet-4-6",
  },
];

function findMatchingCommandInGroup(
  group: unknown,
  matcher: string,
  substring: string,
): string | null {
  if (typeof group !== "object" || group === null) return null;
  if (Reflect.get(group, "matcher") !== matcher) return null;
  const entries: unknown = Reflect.get(group, "hooks");
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    if (typeof entry !== "object" || entry === null) continue;
    const command: unknown = Reflect.get(entry, "command");
    if (typeof command === "string" && command.includes(substring)) {
      return command;
    }
  }
  return null;
}

function findPreToolUseCommand(
  doc: object,
  matcher: string,
  substring: string,
): string | null {
  const hooks: unknown = Reflect.get(doc, "hooks");
  if (typeof hooks !== "object" || hooks === null) return null;
  const groups: unknown = Reflect.get(hooks, "PreToolUse");
  if (!Array.isArray(groups)) return null;
  for (const group of groups) {
    const command = findMatchingCommandInGroup(group, matcher, substring);
    if (command !== null) return command;
  }
  return null;
}

function createFixtureGitRepoWithStubFallow(root: string): {
  readonly repoDir: string;
  readonly nestedDir: string;
} {
  const repoDir = join(root, "fixture-repo");
  const nestedDir = join(repoDir, "nested");
  const nodeModulesBin = join(repoDir, "node_modules", ".bin");
  mkdirSync(nestedDir, { recursive: true });
  mkdirSync(nodeModulesBin, { recursive: true });

  const gitInit = Bun.spawnSync(["git", "-C", repoDir, "init", "-q"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(gitInit.exitCode).toBe(0);

  const fallowStubPath = join(nodeModulesBin, "fallow");
  writeFileSync(
    fallowStubPath,
    [
      "#!/usr/bin/env node",
      'if (process.env.STUB_MISE_NODE_USED !== "1") {',
      '  process.stderr.write("env: node: No such file or directory\\n");',
      "  process.exit(127);",
      "}",
      "const args = process.argv.slice(2);",
      'if (args.includes("--version")) {',
      '  process.stdout.write("fallow 3.43.2\\n");',
      "  process.exit(0);",
      "}",
      'process.stdout.write(JSON.stringify({ verdict: "fail", summary: "stub finding" }) + "\\n");',
      "process.exit(2);",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(fallowStubPath, 0o755);

  return { repoDir, nestedDir };
}

function setupStubMiseBootstrap(
  home: string,
  root: string,
): { readonly shimsDir: string; readonly homebrewBinDir: string } {
  const realNode = Bun.which("node");
  if (realNode === null) {
    throw new Error("node must be available on PATH to run this test.");
  }
  const homebrewBinDir = join(root, "fake-homebrew", "bin");
  mkdirSync(homebrewBinDir, { recursive: true });
  const miseStubPath = join(homebrewBinDir, "mise");
  writeFileSync(miseStubPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  chmodSync(miseStubPath, 0o755);

  const shimsDir = join(home, ".local", "share", "mise", "shims");
  mkdirSync(shimsDir, { recursive: true });

  const nodeShimPath = join(shimsDir, "node");
  writeFileSync(
    nodeShimPath,
    [
      "#!/bin/sh",
      'if [ -z "${MISE_GLOBAL_CONFIG_FILE:-}" ]; then',
      '  echo "No version is set for shim: node" >&2',
      "  exit 1",
      "fi",
      "export STUB_MISE_NODE_USED=1",
      `exec "${realNode}" "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  chmodSync(nodeShimPath, 0o755);

  const miseConfigDir = join(home, ".config", "mise");
  const stat = lstatSync(miseConfigDir, { throwIfNoEntry: false });
  if (stat !== undefined) {
    rmSync(miseConfigDir, { recursive: true, force: true });
  }
  mkdirSync(miseConfigDir, { recursive: true });
  writeFileSync(
    join(miseConfigDir, "bootstrap.sh"),
    [
      "if command -v mise >/dev/null 2>&1; then",
      '  MISE_GLOBAL_CONFIG_FILE="$HOME/.dotfiles_state/toolchain/current/config.toml"',
      '  PATH="$HOME/.local/share/mise/shims:$PATH"',
      "  export MISE_GLOBAL_CONFIG_FILE PATH",
      "fi",
      "",
    ].join("\n"),
    { mode: 0o644 },
  );

  return { shimsDir, homebrewBinDir };
}

describe("fallow-gate owned hook installation and minimal PATH execution", () => {
  for (const stateCase of ownedKeyStateCases) {
    test(`install writes one fallow-gate entry per harness and is idempotent when starting from: ${stateCase.name}`, () => {
      const root = testFolder("fallow-gate-state-");
      try {
        const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
        const claudePath = join(home, ".claude", "settings.json");
        const codexPath = join(home, ".codex", "hooks.json");

        if (stateCase.initialClaude !== undefined) {
          mkdirSync(join(home, ".claude"), { recursive: true });
          writeFileSync(
            claudePath,
            `${JSON.stringify(stateCase.initialClaude, null, 2)}\n`,
          );
        }
        if (stateCase.initialCodex !== undefined) {
          mkdirSync(join(home, ".codex"), { recursive: true });
          writeFileSync(
            codexPath,
            `${JSON.stringify(stateCase.initialCodex, null, 2)}\n`,
          );
        }

        const first = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
          exitCode: 0,
          stderr: "",
        });

        const claudeDoc = readJsonObject(claudePath);
        const codexDoc = readJsonObject(codexPath);

        expect(
          countHookCommand(
            claudeDoc,
            "PreToolUse",
            ownedClaudeFallowGateCommand,
          ),
        ).toBe(1);
        expect(
          countHookCommand(codexDoc, "PreToolUse", ownedCodexFallowGateCommand),
        ).toBe(1);
        expect(
          findPreToolUseCommand(
            claudeDoc,
            "Bash",
            "bin/fallow-gate/fallow-gate.sh",
          ),
        ).toBe(ownedClaudeFallowGateCommand);
        expect(
          findPreToolUseCommand(
            codexDoc,
            "Bash",
            "bin/fallow-gate/fallow-gate.sh",
          ),
        ).toBe(ownedCodexFallowGateCommand);
        expect(
          countHookCommand(claudeDoc, "PreToolUse", oldClaudeFallowGateCommand),
        ).toBe(stateCase.expectOldClaudeCount);
        expect(
          countHookCommand(codexDoc, "PreToolUse", oldCodexFallowGateCommand),
        ).toBe(stateCase.expectOldCodexCount);
        if (stateCase.expectUnownedModel !== undefined) {
          expect(Reflect.get(claudeDoc, "model")).toBe(
            stateCase.expectUnownedModel,
          );
        }

        const claudeBytes = readFileSync(claudePath);
        const codexBytes = readFileSync(codexPath);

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
            data: { changedCount: 0 },
          },
        });
        expect(readFileSync(claudePath).equals(claudeBytes)).toBe(true);
        expect(readFileSync(codexPath).equals(codexBytes)).toBe(true);

        const checked = runWithoutMutation(
          ["check", "--profile", "desktop", "--json"],
          home,
          stateHome,
          env,
        );
        expect(checked.exitCode).toBe(0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("installed Claude and Codex commands exit 2 under PATH=/usr/bin:/bin with stub bootstrap and fail open without bootstrap", () => {
    const root = testFolder("fallow-gate-min-path-");
    try {
      const { home, env } = makeOwnedKeyFixtureEnv(root);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      mkdirSync(join(home, "code"), { recursive: true });
      rmSync(join(home, "code", "setup"), { recursive: true, force: true });
      symlinkSync(repoRoot, join(home, "code", "setup"));

      const claudeDoc = readJsonObject(join(home, ".claude", "settings.json"));
      const codexDoc = readJsonObject(join(home, ".codex", "hooks.json"));
      const claudeCommand = findPreToolUseCommand(
        claudeDoc,
        "Bash",
        "fallow-gate.sh",
      );
      const codexCommand = findPreToolUseCommand(
        codexDoc,
        "Bash",
        "fallow-gate.sh",
      );
      expect(claudeCommand).toBe(ownedClaudeFallowGateCommand);
      expect(codexCommand).toBe(ownedCodexFallowGateCommand);
      if (claudeCommand === null || codexCommand === null) return;

      const { repoDir, nestedDir } = createFixtureGitRepoWithStubFallow(root);
      const { shimsDir, homebrewBinDir } = setupStubMiseBootstrap(home, root);

      const minimalPath = `${join(sep, "usr", "bin")}:${join(sep, "bin")}`;
      const shBin = join(sep, "bin", "sh");
      const appleSiliconHomebrewBin = join(sep, "opt", "homebrew", "bin");

      const claudePayload = JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git commit -m test" },
        cwd: repoDir,
      });
      const codexPayload = JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git push origin main" },
        cwd: nestedDir,
      });

      const claudeRun = Bun.spawnSync(
        [
          shBin,
          "-c",
          claudeCommand.replace(appleSiliconHomebrewBin, homebrewBinDir),
        ],
        {
          cwd: repoDir,
          env: { HOME: home, PATH: minimalPath, TMPDIR: root },
          stdin: Buffer.from(claudePayload),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      expect(claudeRun.exitCode).toBe(2);
      expect(claudeRun.stderr.toString()).toContain(
        "fallow-gate: blocked by fallow",
      );

      const codexRun = Bun.spawnSync(
        [
          shBin,
          "-c",
          codexCommand.replace(appleSiliconHomebrewBin, homebrewBinDir),
        ],
        {
          cwd: nestedDir,
          env: { HOME: home, PATH: minimalPath, TMPDIR: root },
          stdin: Buffer.from(codexPayload),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      expect(codexRun.exitCode).toBe(2);
      expect(codexRun.stderr.toString()).toContain(
        "fallow-gate: blocked by fallow",
      );

      const commandWithoutBootstrap =
        '"$HOME/code/setup/bin/fallow-gate/fallow-gate.sh"';
      const unbootstrappedRun = Bun.spawnSync(
        [shBin, "-c", commandWithoutBootstrap],
        {
          cwd: repoDir,
          env: {
            HOME: home,
            PATH: `${shimsDir}:${minimalPath}`,
            TMPDIR: root,
          },
          stdin: Buffer.from(claudePayload),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      expect(unbootstrappedRun.exitCode).toBe(0);
      expect(unbootstrappedRun.stderr.toString()).toContain(
        "No version is set for shim: node",
      );

      const commandWithoutHomebrewPath =
        '[ -r "$HOME/.config/mise/bootstrap.sh" ] && . "$HOME/.config/mise/bootstrap.sh"; "$HOME/code/setup/bin/fallow-gate/fallow-gate.sh"';
      const withoutHomebrewRun = Bun.spawnSync(
        [shBin, "-c", commandWithoutHomebrewPath],
        {
          cwd: repoDir,
          env: {
            HOME: home,
            PATH: minimalPath,
            TMPDIR: root,
          },
          stdin: Buffer.from(claudePayload),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      expect(withoutHomebrewRun.exitCode).toBe(0);
      expect(withoutHomebrewRun.stderr.toString()).toMatch(
        /env: '?node'?: No such file or directory/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
