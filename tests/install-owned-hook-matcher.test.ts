import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  countHookCommand,
  makeOwnedKeyFixtureEnv,
  ownedCodexFallowGateCommand,
  ownedDeleteSafetyCommand,
  ownedDiskHygieneCommand,
  ownedWorkerHistoryGateCommand,
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";
import {
  countHookMatches,
  mergeSpecIntoDoc,
} from "../src/shared/owned-key-doc.ts";
import { loadOwnedKeySpecs } from "../src/shared/owned-keys.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const ownedGitSafetyCommand =
  'CLAUDE_GIT_SAFETY_MODE=narrow MISE_GLOBAL_CONFIG_FILE="$HOME/code/setup/mise.toml" "$HOME/.local/share/mise/shims/bun" run "$HOME/code/setup/bin/git-safety/git-safety.ts"';
const previousBareBunGitSafetyCommand =
  'CLAUDE_GIT_SAFETY_MODE=narrow bun run "$HOME/code/setup/bin/git-safety/git-safety.ts"';
const oldGitSafetyCommand =
  'CLAUDE_GIT_SAFETY_MODE=narrow bun run "$HOME/.claude/hooks/git/git-safety.ts"';

describe("owned hook matcher and git-safety wiring across all three harnesses", () => {
  test("install writes git-safety once in Claude, Codex, and Antigravity with no replaces command left, and check exits 3 when missing from any file", () => {
    const root = testFolder("owned-git-safety-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const claudePath = join(home, ".claude", "settings.json");
      const codexPath = join(home, ".codex", "hooks.json");
      const geminiPath = join(home, ".gemini", "config", "hooks.json");

      const claudeDoc = readJsonObject(claudePath);
      const codexDoc = readJsonObject(codexPath);
      const geminiDoc = readJsonObject(geminiPath);

      expect(
        countHookCommand(claudeDoc, "PreToolUse", ownedGitSafetyCommand),
      ).toBe(1);
      expect(
        countHookCommand(claudeDoc, "PreToolUse", oldGitSafetyCommand),
      ).toBe(0);
      expect(
        countHookCommand(codexDoc, "PreToolUse", ownedGitSafetyCommand),
      ).toBe(1);
      expect(
        countHookCommand(codexDoc, "PreToolUse", oldGitSafetyCommand),
      ).toBe(0);
      expect(
        countHookCommand(claudeDoc, "PreToolUse", ownedDeleteSafetyCommand),
      ).toBe(1);
      expect(
        countHookCommand(claudeDoc, "PostToolUse", ownedDeleteSafetyCommand),
      ).toBe(1);
      expect(
        countHookCommand(codexDoc, "PreToolUse", ownedDeleteSafetyCommand),
      ).toBe(1);
      expect(
        countHookCommand(codexDoc, "PostToolUse", ownedDeleteSafetyCommand),
      ).toBe(1);
      expect(geminiDoc).toEqual({
        "git-safety": {
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: ownedGitSafetyCommand }],
            },
          ],
        },
        "delete-safety": {
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: ownedDeleteSafetyCommand }],
            },
          ],
        },
        "disk-hygiene": {
          SessionStart: [
            {
              type: "command",
              command: ownedDiskHygieneCommand,
            },
          ],
        },
      });

      const cleanCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(cleanCheck.exitCode).toBe(0);

      Reflect.deleteProperty(geminiDoc, "git-safety");
      writeFileSync(geminiPath, `${JSON.stringify(geminiDoc, null, 2)}\n`);

      const missingGemini = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(missingGemini.exitCode).toBe(3);
      expect(missingGemini.stdout).toContain("~/.gemini/config/hooks.json");
      expect(missingGemini.stdout).toContain("/git-safety");

      const reinstall = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(reinstall.exitCode).toBe(0);

      const codexHooks: unknown = Reflect.get(codexDoc, "hooks");
      if (typeof codexHooks !== "object" || codexHooks === null) {
        throw new Error("Expected hooks object in codex hooks.json");
      }
      Reflect.set(codexHooks, "PreToolUse", []);
      writeFileSync(codexPath, `${JSON.stringify(codexDoc, null, 2)}\n`);

      const missingCodex = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(missingCodex.exitCode).toBe(3);
      expect(missingCodex.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            ownedKeys: [
              { destination: "~/.claude/settings.json", status: "in-place" },
              {
                destination: "~/.codex/hooks.json",
                status: "different",
                driftedHooks: [
                  `PreToolUse: ${ownedGitSafetyCommand}`,
                  `PreToolUse: ${ownedCodexFallowGateCommand}`,
                  `PreToolUse: ${ownedDeleteSafetyCommand}`,
                  `PreToolUse: ${ownedWorkerHistoryGateCommand}`,
                ],
              },
              {
                destination: "~/.gemini/config/hooks.json",
                status: "in-place",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("matcher-scoped owned hook matches only its matcher, inserts with matcher, and deduplicates matching groups only", () => {
    const hook = {
      event: "PreToolUse",
      matcher: "Bash",
      command: ownedGitSafetyCommand,
      replaces: [],
    };
    const spec = {
      harness: "claude" as const,
      source: "owned-key/claude-settings.json",
      file: "~/.claude/settings.json",
      keys: {},
      hooks: [hook],
    };

    const doc: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit",
            hooks: [{ type: "command", command: ownedGitSafetyCommand }],
          },
        ],
      },
    };
    expect(countHookMatches(doc, hook)).toBe(0);
    expect(mergeSpecIntoDoc(doc, spec)).toBe(true);
    expect(countHookMatches(doc, hook)).toBe(1);
    expect(mergeSpecIntoDoc(doc, spec)).toBe(false);

    const duplicatedDoc: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit",
            hooks: [{ type: "command", command: ownedGitSafetyCommand }],
          },
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: ownedGitSafetyCommand },
              { type: "command", command: ownedGitSafetyCommand },
            ],
          },
        ],
      },
    };
    expect(countHookMatches(duplicatedDoc, hook)).toBe(2);
    expect(mergeSpecIntoDoc(duplicatedDoc, spec)).toBe(true);
    expect(countHookMatches(duplicatedDoc, hook)).toBe(1);
    expect(
      countHookCommand(duplicatedDoc, "PreToolUse", ownedGitSafetyCommand),
    ).toBe(2);
  });

  test("rejects an empty or non-string matcher in owned-key hook specs", () => {
    const root = testFolder("owned-hook-bad-matcher-");
    try {
      mkdirSync(join(root, "owned-key"), { recursive: true });
      writeFileSync(
        join(root, "owned-key", "bad.json"),
        JSON.stringify({
          file: "~/.claude/settings.json",
          keys: {},
          hooks: [
            {
              event: "PreToolUse",
              matcher: "",
              command: ownedGitSafetyCommand,
            },
          ],
        }),
      );
      const loaded = loadOwnedKeySpecs(root, [
        { harness: "claude", source: "owned-key/bad.json" },
      ]);
      expect(loaded.ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("wired git-safety command includes bare-bun command in replaces and refuses git push --force origin main with PATH=/usr/bin:/bin", () => {
    const loaded = loadOwnedKeySpecs(repoRoot, [
      { harness: "claude", source: "owned-key/claude-settings.json" },
      { harness: "codex", source: "owned-key/codex-hooks.json" },
    ]);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    for (const spec of loaded.specs) {
      const preTool = spec.hooks.find(
        (hook) =>
          hook.event === "PreToolUse" && hook.command === ownedGitSafetyCommand,
      );
      expect(preTool?.command).toBe(ownedGitSafetyCommand);
      expect(preTool?.replaces).toContain(previousBareBunGitSafetyCommand);
    }

    const root = testFolder("owned-git-safety-min-path-");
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
      const miseBunBinDir = join(
        home,
        ".local",
        "share",
        "mise",
        "installs",
        "bun",
        "1.4.5",
        "bin",
      );
      mkdirSync(miseBunBinDir, { recursive: true });
      symlinkSync(process.execPath, join(miseBunBinDir, "bun"));

      const minimalPath = `${join(sep, "usr", "bin")}:${join(sep, "bin")}`;
      const miseBin = Bun.which("mise");
      if (miseBin !== null) {
        const reshim = Bun.spawnSync([miseBin, "reshim"], {
          cwd: root,
          env: { HOME: home, PATH: minimalPath },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        });
        expect(reshim.exitCode).toBe(0);
      } else {
        const shimsDir = join(home, ".local", "share", "mise", "shims");
        mkdirSync(shimsDir, { recursive: true });
        symlinkSync(process.execPath, join(shimsDir, "bun"));
      }

      const claudeDoc = readJsonObject(join(home, ".claude", "settings.json"));
      const hooks: unknown = Reflect.get(claudeDoc, "hooks");
      const preToolGroups: unknown =
        typeof hooks === "object" && hooks !== null
          ? Reflect.get(hooks, "PreToolUse")
          : undefined;
      const firstGroup: unknown = Array.isArray(preToolGroups)
        ? preToolGroups[0]
        : undefined;
      const groupHooks: unknown =
        typeof firstGroup === "object" && firstGroup !== null
          ? Reflect.get(firstGroup, "hooks")
          : undefined;
      const firstHook: unknown = Array.isArray(groupHooks)
        ? groupHooks[0]
        : undefined;
      const wiredCommand: unknown =
        typeof firstHook === "object" && firstHook !== null
          ? Reflect.get(firstHook, "command")
          : undefined;
      expect(typeof wiredCommand).toBe("string");
      if (typeof wiredCommand !== "string") return;

      const payload = JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "git push --force origin main" },
      });
      const shBin = join(sep, "bin", "sh");
      for (const pathValue of [minimalPath, ""]) {
        const denied = Bun.spawnSync([shBin, "-c", wiredCommand], {
          cwd: root,
          env: { HOME: home, PATH: pathValue },
          stdin: Buffer.from(payload),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        });
        expect(denied.exitCode).toBe(2);
        expect(
          `${denied.stdout.toString()}\n${denied.stderr.toString()}`,
        ).toContain("deny");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
