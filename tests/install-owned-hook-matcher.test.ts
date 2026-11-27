import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  countHookCommand,
  makeOwnedKeyFixtureEnv,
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

const ownedGitSafetyCommand =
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
      expect(geminiDoc).toEqual({
        "git-safety": {
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: ownedGitSafetyCommand }],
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
                driftedHooks: [`PreToolUse: ${ownedGitSafetyCommand}`],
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
});
