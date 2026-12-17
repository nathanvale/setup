import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  linkGroups,
  linkGroupWatchedPlaces,
  parseLinkMap,
  parseSeedMap,
  type LinkEntry,
} from "../src/install/rules.ts";

const repoRoot = join(import.meta.dir, "..");
const linksJsonPath = join(repoRoot, "config", "links.json");
const closedGroups = ["shell", "app-config", "vscode", "local-bin"] as const;
const expectedGroupCounts: Readonly<Record<string, number>> = {
  shell: 15,
  "app-config": 21,
  vscode: 4,
  "local-bin": 2,
};

const expectedMixedConfigRows = [
  '["~/.config/gh/config.yml","config/gh/config.yml",["desktop","server"]]',
  '["~/.config/herdr/config.toml","config/herdr/config.toml",["desktop","server"]]',
  '["~/.config/homebrew/trust.json","config/homebrew/trust.json",["desktop","server"]]',
  '["~/.config/hyperflow/workspaces.example.json","config/hyperflow/workspaces.example.json",["desktop","server"]]',
  '["~/.config/karabiner/karabiner.json","config/karabiner/karabiner.json",["desktop","server"]]',
  '["~/.config/karabiner/assets","config/karabiner/assets",["desktop","server"]]',
] as const;

const watchdogLaunchAgent =
  "~/Library/LaunchAgents/com.nathanvale.mini-link-watchdog.plist";
const watchdogLaunchAgentSource =
  "config/launchd/com.nathanvale.mini-link-watchdog.plist";

function isLaunchAgentDestination(destination: string): boolean {
  return (
    destination === "~/Library/LaunchAgents" ||
    destination.startsWith("~/Library/LaunchAgents/")
  );
}

function launchAgentProblems(
  links: readonly Pick<LinkEntry, "destination" | "profiles">[],
): readonly string[] {
  return links
    .filter((entry) => isLaunchAgentDestination(entry.destination))
    .flatMap((entry) => {
      if (entry.destination !== watchdogLaunchAgent) {
        return [`${entry.destination} is not the one allowed LaunchAgent`];
      }
      if (entry.profiles.length !== 1 || entry.profiles[0] !== "desktop") {
        return [
          `${entry.destination} must be linked for the desktop profile only`,
        ];
      }
      return [];
    });
}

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

  test("allows only the Mini link watchdog LaunchAgent, for the desktop profile only", () => {
    const parsedLinks = parseLinkMap(
      JSON.parse(readFileSync(linksJsonPath, "utf8")),
    );

    expect(
      parsedLinks
        .filter((entry) => isLaunchAgentDestination(entry.destination))
        .map((entry) => [entry.destination, entry.source, entry.profiles]),
    ).toEqual([[watchdogLaunchAgent, watchdogLaunchAgentSource, ["desktop"]]]);
    expect(launchAgentProblems(parsedLinks)).toEqual([]);
  });

  test("refuses any other LaunchAgent row and the watchdog row on another profile", () => {
    const parsedLinks = parseLinkMap(
      JSON.parse(readFileSync(linksJsonPath, "utf8")),
    );
    const watchdogRow = {
      profiles: ["desktop"],
      destination: watchdogLaunchAgent,
    } as const;
    expect(launchAgentProblems([watchdogRow])).toEqual([]);

    const extraRow = {
      ...watchdogRow,
      destination: "~/Library/LaunchAgents/com.nathanvale.disk-hygiene.plist",
    };
    expect(launchAgentProblems([...parsedLinks, extraRow])).toEqual([
      "~/Library/LaunchAgents/com.nathanvale.disk-hygiene.plist is not the one allowed LaunchAgent",
    ]);

    const folderRow = { ...watchdogRow, destination: "~/Library/LaunchAgents" };
    expect(launchAgentProblems([folderRow])).toEqual([
      "~/Library/LaunchAgents is not the one allowed LaunchAgent",
    ]);

    for (const profiles of [
      ["server"],
      ["desktop", "server"],
      ["shell", "desktop"],
    ] as const) {
      expect(launchAgentProblems([{ ...watchdogRow, profiles }])).toEqual([
        `${watchdogLaunchAgent} must be linked for the desktop profile only`,
      ]);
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

  test("every link-map row has a group from the closed list and jq reports zero null groups", () => {
    const nullGroupQuery = runJq([
      "[.links[] | select(.group == null)] | length",
      linksJsonPath,
    ]);
    expect({
      exitCode: nullGroupQuery.exitCode,
      stderr: nullGroupQuery.stderr,
      stdout: nullGroupQuery.stdout.trim(),
    }).toEqual({
      exitCode: 0,
      stderr: "",
      stdout: "0",
    });

    const parsedLinks = parseLinkMap(
      JSON.parse(readFileSync(linksJsonPath, "utf8")),
    );
    expect(parsedLinks.length).toBe(42);

    const counts: Record<string, number> = {
      shell: 0,
      "app-config": 0,
      vscode: 0,
      "local-bin": 0,
    };
    const closedSet = new Set<string>(closedGroups);
    for (const entry of parsedLinks) {
      const group: unknown = Reflect.get(entry, "group");
      expect(typeof group).toBe("string");
      expect(closedSet.has(String(group))).toBe(true);
      counts[String(group)] = (counts[String(group)] ?? 0) + 1;
    }
    expect(counts).toEqual(expectedGroupCounts);
  });

  test("parseLinkMap refuses a row without group or with an unknown group, while parseSeedMap keeps its shape", () => {
    expect(() =>
      parseLinkMap({
        version: 1,
        links: [
          {
            profiles: ["desktop"],
            destination: "~/.zshrc",
            source: ".zshrc",
          },
        ],
      }),
    ).toThrow(
      /Repair: set "group" to one of shell, app-config, vscode, local-bin for this row in config\/links\.json\./,
    );

    expect(() =>
      parseLinkMap({
        version: 1,
        links: [
          {
            profiles: ["desktop"],
            destination: "~/.claude/CLAUDE.md",
            source: "pointer/claude/CLAUDE.md",
            group: "harness",
          },
        ],
      }),
    ).toThrow(
      /Repair: set "group" to one of shell, app-config, vscode, local-bin for this row in config\/links\.json\./,
    );

    const parsedSeeds = parseSeedMap({
      version: 1,
      seeds: [
        {
          profiles: ["desktop"],
          destination: "~/.local/share/superwhisper",
          source: "config/superwhisper",
        },
      ],
    });
    expect(parsedSeeds).toHaveLength(1);
    expect([...linkGroups]).toEqual([...closedGroups]);
    for (const group of closedGroups) {
      expect(Array.isArray(linkGroupWatchedPlaces[group])).toBe(true);
    }
  });
});
