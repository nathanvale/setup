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

  test("contains no LaunchAgent destination for any profile", () => {
    const parsedLinks = parseLinkMap(
      JSON.parse(readFileSync(linksJsonPath, "utf8")),
    );
    expect(parsedLinks.length).toBeGreaterThan(0);

    const launchAgentDestinations = parsedLinks
      .filter(
        (entry) =>
          entry.destination === "~/Library/LaunchAgents" ||
          entry.destination.startsWith("~/Library/LaunchAgents/"),
      )
      .map((entry) => entry.destination);

    expect(launchAgentDestinations).toEqual([]);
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
