import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  codexPreToolCommand,
  countHookCommand,
  herdrHookCommand,
  makeOwnedKeyFixtureEnv,
  oldDotfilesDiskHygieneCommand,
  ownedDiskHygieneCommand,
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

function buildLiveShapedClaudeSettings(root: string) {
  return {
    model: "claude-opus-4-6",
    permissions: {
      allow: ["Bash(git status)", "Read"],
      deny: ["Bash(rm -rf /)"],
    },
    unknownPreference: { theme: "warm", tabs: 2 },
    extraKnownMarketplaces: {
      nathanvale: { source: { source: "github", repo: "stale/repo" } },
      "nathanvale-private": {
        source: { source: "directory", path: join(root, "old-private") },
      },
      mattpocock: { source: { source: "github", repo: "wrong/skills" } },
      personal: {
        source: { source: "directory", path: join(root, "fake-dotfiles") },
      },
      alpha: { source: { source: "github", repo: "org/alpha" } },
      beta: { source: { source: "github", repo: "org/beta" } },
      gamma: { source: { source: "github", repo: "org/gamma" } },
      delta: { source: { source: "github", repo: "org/delta" } },
      epsilon: { source: { source: "github", repo: "org/epsilon" } },
      zeta: { source: { source: "github", repo: "org/zeta" } },
      eta: { source: { source: "github", repo: "org/eta" } },
    },
    enabledPlugins: {
      "nathanvale-skills@nathanvale": false,
      "nathanvale-skills-private@nathanvale-private": true,
      "mattpocock-skills@mattpocock": false,
      "personal-kit@personal": true,
      "tool-1@alpha": true,
      "tool-2@beta": false,
      "tool-3@gamma": true,
      "tool-4@delta": true,
      "tool-5@epsilon": false,
      "tool-6@zeta": true,
      "tool-7@eta": true,
      "tool-8@alpha": false,
      "tool-9@beta": true,
      "tool-10@gamma": true,
    },
    hooks: {
      SessionStart: [
        {
          hooks: [
            { type: "command", command: herdrHookCommand },
            { type: "command", command: oldDotfilesDiskHygieneCommand },
          ],
        },
      ],
    },
  };
}

describe("owned settings keys and hooks (AC-05)", () => {
  test("merges only owned keys and hooks into live-shaped Claude settings and Codex hooks without touching unowned keys or duplicating hooks", () => {
    const root = testFolder("owned-keys-live-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
      const claudeSettingsPath = join(home, ".claude", "settings.json");
      const codexHooksPath = join(home, ".codex", "hooks.json");
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });

      const initialClaude = buildLiveShapedClaudeSettings(root);
      const initialCodex = {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [{ type: "command", command: codexPreToolCommand }],
            },
          ],
          SessionStart: [
            {
              hooks: [{ type: "command", command: herdrHookCommand }],
            },
          ],
        },
      };
      writeFileSync(
        claudeSettingsPath,
        `${JSON.stringify(initialClaude, null, 2)}\n`,
      );
      writeFileSync(
        codexHooksPath,
        `${JSON.stringify(initialCodex, null, 2)}\n`,
      );

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const mergedClaude = readJsonObject(claudeSettingsPath);
      expect(Reflect.get(mergedClaude, "model")).toBe("claude-opus-4-6");
      expect(Reflect.get(mergedClaude, "permissions")).toEqual(
        initialClaude.permissions,
      );
      expect(Reflect.get(mergedClaude, "unknownPreference")).toEqual(
        initialClaude.unknownPreference,
      );
      expect(Reflect.get(mergedClaude, "extraKnownMarketplaces")).toEqual({
        ...initialClaude.extraKnownMarketplaces,
        nathanvale: {
          source: { source: "github", repo: "nathanvale/skills" },
        },
        "nathanvale-private": {
          source: {
            source: "git",
            url: "git@github.com:nathanvale/skills-private.git",
          },
        },
        mattpocock: {
          source: { source: "github", repo: "mattpocock/skills" },
        },
        "nathanvale-vendored": {
          source: { source: "github", repo: "nathanvale/skills-vendored" },
        },
      });
      expect(Reflect.get(mergedClaude, "enabledPlugins")).toEqual({
        ...initialClaude.enabledPlugins,
        "nathanvale-skills@nathanvale": true,
        "nathanvale-skills-private@nathanvale-private": true,
        "mattpocock-skills@mattpocock": true,
        "nathanvale-skills-vendored@nathanvale-vendored": true,
      });
      expect(
        countHookCommand(mergedClaude, "SessionStart", ownedDiskHygieneCommand),
      ).toBe(1);
      expect(
        countHookCommand(
          mergedClaude,
          "SessionStart",
          oldDotfilesDiskHygieneCommand,
        ),
      ).toBe(1);
      expect(
        countHookCommand(mergedClaude, "SessionStart", herdrHookCommand),
      ).toBe(1);

      const mergedCodex = readJsonObject(codexHooksPath);
      expect(
        countHookCommand(mergedCodex, "SessionStart", ownedDiskHygieneCommand),
      ).toBe(1);
      expect(
        countHookCommand(mergedCodex, "SessionStart", herdrHookCommand),
      ).toBe(1);
      expect(
        countHookCommand(mergedCodex, "PreToolUse", codexPreToolCommand),
      ).toBe(1);

      const claudeBytesAfterFirst = readFileSync(claudeSettingsPath);
      const codexBytesAfterFirst = readFileSync(codexHooksPath);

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
      expect(
        readFileSync(claudeSettingsPath).equals(claudeBytesAfterFirst),
      ).toBe(true);
      expect(readFileSync(codexHooksPath).equals(codexBytesAfterFirst)).toBe(
        true,
      );

      const cleanCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(cleanCheck.exitCode).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("creates missing settings files holding only the owned items", () => {
    const root = testFolder("owned-keys-missing-");
    try {
      const { home, env } = makeOwnedKeyFixtureEnv(root);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const claudePath = join(home, ".claude", "settings.json");
      const codexPath = join(home, ".codex", "hooks.json");
      expect(lstatSync(claudePath).isFile()).toBe(true);
      expect(lstatSync(codexPath).isFile()).toBe(true);
      const claudeDoc = readJsonObject(claudePath);
      expect(Object.keys(claudeDoc).sort()).toEqual([
        "enabledPlugins",
        "env",
        "extraKnownMarketplaces",
        "hooks",
      ]);
      const codexDoc = readJsonObject(codexPath);
      expect(Object.keys(codexDoc).sort()).toEqual(["hooks"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("check detects a hand edit to an owned marketplace and names the key, while ignoring edits to model or unowned marketplaces", () => {
    const root = testFolder("owned-keys-check-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const claudePath = join(home, ".claude", "settings.json");
      const doc = readJsonObject(claudePath);
      Reflect.set(doc, "model", "claude-sonnet-4-6");
      const marketplaces: unknown = Reflect.get(doc, "extraKnownMarketplaces");
      if (typeof marketplaces !== "object" || marketplaces === null) {
        throw new Error("Expected extraKnownMarketplaces object.");
      }
      Reflect.set(marketplaces, "personal", {
        source: { source: "directory", path: join(root, "custom-marketplace") },
      });
      writeFileSync(claudePath, `${JSON.stringify(doc, null, 2)}\n`);

      const unownedEditCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(unownedEditCheck.exitCode).toBe(0);

      Reflect.set(marketplaces, "nathanvale", {
        source: { source: "github", repo: "someone/else" },
      });
      writeFileSync(claudePath, `${JSON.stringify(doc, null, 2)}\n`);

      const ownedEditCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(ownedEditCheck.exitCode).not.toBe(0);
      expect(ownedEditCheck.stdout).toContain(
        "/extraKnownMarketplaces/nathanvale",
      );
      expect(ownedEditCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            ownedKeys: [
              {
                destination: "~/.claude/settings.json",
                status: "different",
                driftedKeys: ["/extraKnownMarketplaces/nathanvale"],
              },
              {
                destination: "~/.codex/hooks.json",
                status: "in-place",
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

  for (const expectedMode of [0o600, 0o640, 0o644] as const) {
    test(`keeps existing settings.json permissions (${expectedMode.toString(8).padStart(4, "0")}) under umask 0022 when install changes an owned key`, () => {
      const root = testFolder("owned-keys-mode-");
      const previousUmask = process.umask(0o022);
      try {
        const { home, env } = makeOwnedKeyFixtureEnv(root);
        const claudeSettingsPath = join(home, ".claude", "settings.json");
        mkdirSync(join(home, ".claude"), { recursive: true });
        writeFileSync(
          claudeSettingsPath,
          `${JSON.stringify({ env: { SECRET_TOKEN: "demo" } }, null, 2)}\n`,
        );
        chmodSync(claudeSettingsPath, expectedMode);

        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect({
          exitCode: installed.exitCode,
          stderr: installed.stderr,
        }).toEqual({ exitCode: 0, stderr: "" });
        expect(lstatSync(claudeSettingsPath).mode & 0o777).toBe(expectedMode);
      } finally {
        process.umask(previousUmask);
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("creates missing settings.json with mode 0600 under umask 0022", () => {
    const root = testFolder("owned-keys-create-mode-");
    const previousUmask = process.umask(0o022);
    try {
      const { home, env } = makeOwnedKeyFixtureEnv(root);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const claudeSettingsPath = join(home, ".claude", "settings.json");
      expect(lstatSync(claudeSettingsPath).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previousUmask);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
