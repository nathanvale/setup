import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeMarketplaceFixtureEnv } from "./support/codex-marketplace-fixture.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

describe("Claude vendored marketplace and plugin owned keys (AC-1)", () => {
  test("install adds nathanvale-vendored marketplace and enabled plugin with only source owned, and second install changes no byte", () => {
    const root = testFolder("setup-71-ac1-");
    try {
      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, null);
      const claudeDir = join(home, ".claude");
      const claudeSettingsPath = join(claudeDir, "settings.json");
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        claudeSettingsPath,
        `${JSON.stringify(
          {
            extraKnownMarketplaces: {
              "nathanvale-vendored": {
                source: { source: "github", repo: "old/wrong" },
                autoUpdate: true,
              },
            },
          },
          null,
          2,
        )}\n`,
      );

      const first = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const merged = readJsonObject(claudeSettingsPath);
      const marketplaces: unknown = Reflect.get(
        merged,
        "extraKnownMarketplaces",
      );
      if (typeof marketplaces !== "object" || marketplaces === null) {
        throw new Error("Expected extraKnownMarketplaces object.");
      }
      expect(Reflect.get(marketplaces, "nathanvale-vendored")).toEqual({
        source: {
          source: "github",
          repo: "nathanvale/skills-vendored",
        },
        autoUpdate: true,
      });
      const enabledPlugins: unknown = Reflect.get(merged, "enabledPlugins");
      expect(enabledPlugins).toMatchObject({
        "nathanvale-skills-vendored@nathanvale-vendored": true,
      });

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: { ok: true },
        },
      });

      const bytesAfterFirst = readFileSync(claudeSettingsPath);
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
      expect(readFileSync(claudeSettingsPath).equals(bytesAfterFirst)).toBe(
        true,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("negative control: fixture with wrong repo for nathanvale-vendored is reported as drift by setup check", () => {
    const root = testFolder("setup-71-ac1-control-");
    try {
      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, null);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const claudeSettingsPath = join(home, ".claude", "settings.json");
      const doc = readJsonObject(claudeSettingsPath);
      const marketplaces: unknown = Reflect.get(doc, "extraKnownMarketplaces");
      if (typeof marketplaces !== "object" || marketplaces === null) {
        throw new Error("Expected extraKnownMarketplaces object.");
      }
      Reflect.set(marketplaces, "nathanvale-vendored", {
        source: { source: "github", repo: "someone/wrong-vendored" },
      });
      writeFileSync(claudeSettingsPath, `${JSON.stringify(doc, null, 2)}\n`);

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
            ownedKeys: [
              {
                destination: "~/.claude/settings.json",
                status: "different",
                driftedKeys: [
                  "/extraKnownMarketplaces/nathanvale-vendored/source",
                ],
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
});
