import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");

const namedSystemTools = new Set([
  "cat",
  "gh",
  "glow",
  "less",
  "open",
  "pbcopy",
  "perl",
  "rm",
  "tail",
  "tmux",
  "wc",
]);

const repoPathPattern =
  /(?:\$HOME|~|\/Users\/nathanvale|\$\{userHome\}|\$\{HOME\})\/(?:code\/setup\/|\.config\/)([A-Za-z0-9_./-]+)/g;

function checkRepoPathsInText(filePath: string, text: string): string[] {
  const missing: string[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    for (const match of line.matchAll(repoPathPattern)) {
      const raw = match[0];
      const subPath = match[1];
      if (subPath === undefined) continue;
      const target = raw.includes("/.config/")
        ? join(repoRoot, "config", subPath)
        : join(repoRoot, subPath);
      if (!existsSync(target)) {
        missing.push(`${filePath}:${String(index + 1)} -> ${raw}`);
      }
    }
  }
  return missing;
}

function checkAerospaceCommands(text: string): string[] {
  const missing: string[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;
    const match = /exec-and-forget\s+([^\s'"]+)/.exec(line);
    if (match === null) continue;
    const command = match[1];
    if (command === undefined) continue;
    if (namedSystemTools.has(command)) continue;
    if (
      command.startsWith("~/code/setup/") ||
      command.startsWith("$HOME/code/setup/")
    ) {
      const rel = command.replace(/^(?:~|\$HOME)\/code\/setup\//, "");
      if (!existsSync(join(repoRoot, rel))) {
        missing.push(
          `config/aerospace/aerospace.toml:${String(index + 1)} -> ${command}`,
        );
      }
      continue;
    }
    if (!existsSync(join(repoRoot, "bin", command))) {
      missing.push(
        `config/aerospace/aerospace.toml:${String(index + 1)} -> ${command}`,
      );
    }
  }
  return missing;
}

describe("kept config command references", () => {
  test("every command referenced in kept config files exists in this repository or is a named system tool", () => {
    const configFiles = [
      "config/tmux/tmux.conf",
      "config/aerospace/aerospace.toml",
      "config/karabiner/karabiner.json",
      "config/macrowhisper/macrowhisper.json",
      "config/vscode/mcp.json",
    ];
    for (const name of readdirSync(join(repoRoot, "config/launchd"))) {
      if (name.endsWith(".plist")) {
        configFiles.push(`config/launchd/${name}`);
      }
    }

    const missing: string[] = [];
    for (const relPath of configFiles) {
      const text = readFileSync(join(repoRoot, relPath), "utf8");
      missing.push(...checkRepoPathsInText(relPath, text));
      if (relPath === "config/aerospace/aerospace.toml") {
        missing.push(...checkAerospaceCommands(text));
      }
    }

    expect([...new Set(missing)].sort()).toEqual([]);
  });
});
