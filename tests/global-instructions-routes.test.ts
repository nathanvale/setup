import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

const repoRoot = join(import.meta.dir, "..");
const dotfilesRoutePattern = /code\/dotfiles(?:\/|$|[^\w-])/g;
const setupRoutePattern = /(?:\$HOME|~)\/code\/setup\/([A-Za-z0-9._/-]+)/g;

function extractSetupRoutes(markdown: string): readonly string[] {
  const routes = new Set<string>();
  for (const match of markdown.matchAll(setupRoutePattern)) {
    const rel = match[1];
    if (rel !== undefined) {
      routes.add(rel.replace(/[.,;:)`]+$/, ""));
    }
  }
  return [...routes].sort();
}

function collectLineDotfilesHits(
  relPath: string,
  content: string,
  hits: string[],
): void {
  const lines = content.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    dotfilesRoutePattern.lastIndex = 0;
    if (dotfilesRoutePattern.test(line)) {
      hits.push(`${relPath}:${String(index + 1)}:${line.trim()}`);
    }
  }
}

function findDotfilesRoutesInTree(
  root: string,
  entryRelPath: string,
): {
  readonly dotfilesHits: readonly string[];
  readonly missingSetupRoutes: readonly string[];
} {
  const queue: string[] = [entryRelPath];
  const visited = new Set<string>();
  const dotfilesHits: string[] = [];
  const missingSetupRoutes: string[] = [];

  while (queue.length > 0) {
    const relPath = queue.shift();
    if (relPath === undefined || visited.has(relPath)) continue;
    visited.add(relPath);

    const fullPath = join(root, relPath);
    if (!existsSync(fullPath)) {
      missingSetupRoutes.push(relPath);
      continue;
    }

    const content = readFileSync(fullPath, "utf8");
    collectLineDotfilesHits(relPath, content, dotfilesHits);
    for (const routedRel of extractSetupRoutes(content)) {
      if (!visited.has(routedRel)) queue.push(routedRel);
    }
  }

  return {
    dotfilesHits: dotfilesHits.sort(),
    missingSetupRoutes: missingSetupRoutes.sort(),
  };
}

describe("global instruction routes", () => {
  test("pointer/global.md and every setup page it routes to exist and contain no code/dotfiles routes", () => {
    const result = findDotfilesRoutesInTree(repoRoot, "pointer/global.md");
    expect(result).toEqual({
      dotfilesHits: [],
      missingSetupRoutes: [],
    });
  });

  test("fails when a code/dotfiles route is planted in global.md or in a routed page", () => {
    const fixture = testFolder("global-routes-planted-");
    try {
      mkdirSync(join(fixture, "pointer"), { recursive: true });
      mkdirSync(join(fixture, "docs", "agents"), { recursive: true });
      writeFileSync(
        join(fixture, "pointer", "global.md"),
        [
          "# Personal Agent Instructions",
          "- Read `$HOME/code/setup/docs/agents/sample.md`.",
          "- Planted `$HOME/code/dotfiles/docs/agents/old.md`.",
        ].join("\n"),
      );
      writeFileSync(
        join(fixture, "docs", "agents", "sample.md"),
        "Planted `$HOME/code/dotfiles/CODING_STANDARDS.md`.\n",
      );

      const result = findDotfilesRoutesInTree(fixture, "pointer/global.md");
      expect(result.missingSetupRoutes).toEqual([]);
      expect(result.dotfilesHits).toEqual([
        "docs/agents/sample.md:1:Planted `$HOME/code/dotfiles/CODING_STANDARDS.md`.",
        "pointer/global.md:3:- Planted `$HOME/code/dotfiles/docs/agents/old.md`.",
      ]);

      const nestedDir = dirname(join(fixture, "docs", "agents", "sample.md"));
      expect(existsSync(nestedDir)).toBe(true);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
