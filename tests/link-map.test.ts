import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLinkMap } from "../src/install/rules.ts";

const repoRoot = join(import.meta.dir, "..");
const linksJsonPath = join(repoRoot, "config", "links.json");

const expectedMixedConfigRows = [
  '["~/.config/gh/config.yml","config/gh/config.yml",["desktop","server"]]',
  '["~/.config/herdr/config.toml","config/herdr/config.toml",["desktop","server"]]',
  '["~/.config/homebrew/trust.json","config/homebrew/trust.json",["desktop","server"]]',
  '["~/.config/hyperflow/workspaces.example.json","config/hyperflow/workspaces.example.json",["desktop","server"]]',
  '["~/.config/karabiner/karabiner.json","config/karabiner/karabiner.json",["desktop","server"]]',
  '["~/.config/karabiner/assets","config/karabiner/assets",["desktop","server"]]',
] as const;

const expectedDesktopLaunchAgents = [
  {
    destination: "~/Library/LaunchAgents/com.nathanvale.disk-hygiene.plist",
    source: "config/launchd/com.nathanvale.disk-hygiene.plist",
    scriptPath: "bin/system/disk_hygiene.sh",
  },
  {
    destination:
      "~/Library/LaunchAgents/com.nathanvale.herdr-report-forward.plist",
    source: "config/launchd/com.nathanvale.herdr-report-forward.plist",
    scriptPath: "bin/system/herdr_report_forward.sh",
  },
] as const;

function runJq(args: readonly string[]): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
} {
  const child = Bun.spawnSync(["jq", ...args], {
    cwd: repoRoot,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  return {
    exitCode: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
}

describe("link map rows for layer-cutover (AC-01)", () => {
  test("replaces the five mixed ~/.config folder rows with the six per-file rows", () => {
    const query = runJq([
      "-c",
      '.links[] | select(.destination|test("^~/\\\\.config/(gh|herdr|homebrew|hyperflow|karabiner)(/|$)")) | [.destination,.source,.profiles]',
      linksJsonPath,
    ]);

    expect({ exitCode: query.exitCode, stderr: query.stderr }).toEqual({
      exitCode: 0,
      stderr: "",
    });

    const lines = query.stdout
      .trim()
      .split("\n")
      .filter((line) => line !== "");
    expect(lines).toEqual([...expectedMixedConfigRows]);
  });

  test("includes desktop LaunchAgent rows for disk-hygiene and herdr-report-forward pointing at setup plists and scripts", () => {
    const query = runJq([
      "-r",
      '.links[] | select(.profiles|index("desktop")) | .destination',
      linksJsonPath,
    ]);

    expect({ exitCode: query.exitCode, stderr: query.stderr }).toEqual({
      exitCode: 0,
      stderr: "",
    });

    const desktopDestinations = query.stdout
      .trim()
      .split("\n")
      .filter((line) => line !== "");

    const parsedLinks = parseLinkMap(
      JSON.parse(readFileSync(linksJsonPath, "utf8")),
    );

    for (const expected of expectedDesktopLaunchAgents) {
      expect(desktopDestinations).toContain(expected.destination);

      const matched = parsedLinks.filter(
        (entry) => entry.destination === expected.destination,
      );
      expect(matched).toEqual([
        {
          profiles: ["desktop"],
          destination: expected.destination,
          source: expected.source,
        },
      ]);

      const plistPath = join(repoRoot, expected.source);
      expect(existsSync(plistPath)).toBe(true);
      const plistText = readFileSync(plistPath, "utf8");
      expect(plistText).toContain(`/code/setup/${expected.scriptPath}`);
      expect(existsSync(join(repoRoot, expected.scriptPath))).toBe(true);
    }
  });

  test("every link-map source path exists in the setup checkout", () => {
    const parsedLinks = parseLinkMap(
      JSON.parse(readFileSync(linksJsonPath, "utf8")),
    );
    expect(parsedLinks.length).toBeGreaterThan(0);

    const missingSources = parsedLinks
      .map((entry) => entry.source)
      .filter((source) => !existsSync(join(repoRoot, source)));

    expect(missingSources).toEqual([]);
  });
});
