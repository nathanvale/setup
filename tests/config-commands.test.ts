import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const repoRoot = join(import.meta.dir, "..");

const namedSystemTools = new Set([
  "bash",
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

const homePrefixSource =
  "(?:\\$HOME|~|/Users/nathanvale|\\$\\{userHome\\}|\\$\\{HOME\\}|\\$\\{env:HOME\\})";

const homePrefixPattern = new RegExp(homePrefixSource);

const repoPathPattern = new RegExp(
  `${homePrefixSource}/((?:code/setup|\\.config)/[A-Za-z0-9_./-]+)`,
  "g",
);

const homePathPattern = new RegExp(
  `${homePrefixSource}/([A-Za-z0-9_./-]+)`,
  "g",
);

const harnessPathPattern = new RegExp(
  `${homePrefixSource}/\\.(?:claude|codex)/([A-Za-z0-9_./-]+)`,
  "g",
);

function resolveRepoTargetFromHomeSubPath(subPath: string): string | null {
  if (subPath.startsWith("code/setup/")) {
    return join(repoRoot, subPath.slice("code/setup/".length));
  }
  if (subPath.startsWith(".config/")) {
    return join(repoRoot, "config", subPath.slice(".config/".length));
  }
  if (subPath.startsWith("bin/")) {
    return join(repoRoot, subPath);
  }
  return null;
}

function checkRepoPathsInLine(
  filePath: string,
  lineNumber: number,
  line: string,
): string[] {
  if (line.trim().startsWith("#")) return [];
  const missing: string[] = [];
  for (const match of line.matchAll(repoPathPattern)) {
    const subPath = match[1];
    if (subPath === undefined) continue;
    const target = resolveRepoTargetFromHomeSubPath(subPath);
    if (target === null || !existsSync(target)) {
      missing.push(`${filePath}:${String(lineNumber)} -> ${match[0]}`);
    }
  }
  for (const match of line.matchAll(harnessPathPattern)) {
    missing.push(`${filePath}:${String(lineNumber)} -> ${match[0]}`);
  }
  return missing;
}

function checkRepoPathsInText(filePath: string, text: string): string[] {
  const missing: string[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    missing.push(
      ...checkRepoPathsInLine(filePath, index + 1, lines[index] ?? ""),
    );
  }
  return missing;
}

function findMissingHomePaths(text: string, label: string): string[] {
  const missing: string[] = [];
  for (const match of text.matchAll(homePathPattern)) {
    const subPath = match[1];
    if (subPath === undefined) continue;
    const target = resolveRepoTargetFromHomeSubPath(subPath);
    if (target === null || !existsSync(target)) {
      missing.push(`config/vscode/tasks.json (${label}) -> ${match[0]}`);
    }
  }
  return missing;
}

function checkVscodeTaskArgs(label: string, rawArgs: unknown): string[] {
  if (!Array.isArray(rawArgs)) return [];
  const missing: string[] = [];
  for (const arg of rawArgs) {
    if (typeof arg !== "string") continue;
    missing.push(...findMissingHomePaths(arg, label));
  }
  return missing;
}

function checkVscodeTaskCommand(label: string, rawCommand: unknown): string[] {
  if (typeof rawCommand !== "string") return [];
  if (homePrefixPattern.test(rawCommand)) {
    return findMissingHomePaths(rawCommand, label);
  }
  if (
    namedSystemTools.has(rawCommand) ||
    existsSync(join(repoRoot, "bin", rawCommand))
  ) {
    return [];
  }
  return [`config/vscode/tasks.json (${label}) -> ${rawCommand}`];
}

function checkVscodeTasks(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null) return [];
  const rawTasks: unknown = Reflect.get(parsed, "tasks");
  if (!Array.isArray(rawTasks)) return [];
  const missing: string[] = [];
  for (const item of rawTasks) {
    if (typeof item !== "object" || item === null) continue;
    const rawLabel: unknown = Reflect.get(item, "label");
    const label = typeof rawLabel === "string" ? rawLabel : "unnamed";
    missing.push(
      ...checkVscodeTaskCommand(label, Reflect.get(item, "command")),
    );
    missing.push(...checkVscodeTaskArgs(label, Reflect.get(item, "args")));
  }
  return missing;
}

function isMissingAerospaceCommand(command: string): boolean {
  if (namedSystemTools.has(command)) return false;
  if (
    command.startsWith("~/code/setup/") ||
    command.startsWith("$HOME/code/setup/")
  ) {
    const rel = command.replace(/^(?:~|\$HOME)\/code\/setup\//, "");
    return !existsSync(join(repoRoot, rel));
  }
  return !existsSync(join(repoRoot, "bin", command));
}

function checkAerospaceCommands(text: string): string[] {
  const missing: string[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] ?? "").trim();
    if (line.startsWith("#")) continue;
    const command = /exec-and-forget\s+([^\s'"]+)/.exec(line)?.[1];
    if (command !== undefined && isMissingAerospaceCommand(command)) {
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
      "config/ghostty/config",
      "config/herdr/config.toml",
      "config/karabiner/karabiner.json",
      "config/lazygit/config.yml",
      "config/macrowhisper/macrowhisper.json",
      "config/vscode/keybindings.json",
      "config/vscode/mcp.json",
      "config/vscode/settings.json",
      "config/vscode/tasks.json",
      "config/yazi/keymap.toml",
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
      if (relPath === "config/vscode/tasks.json") {
        missing.push(...checkVscodeTasks(text));
      }
    }

    expect([...new Set(missing)].sort()).toEqual([]);
  });

  test("resolves ${env:HOME}, ~ and $HOME references in tasks.json", () => {
    const sample = JSON.stringify({
      tasks: [
        {
          label: "Env Home Missing",
          command: "${env:HOME}/.claude/scripts/worktree-status.sh",
        },
        {
          label: "Tilde Missing",
          command: "bash",
          args: ["-c", "~/.claude/scripts/merge-pr.sh"],
        },
        {
          label: "Dollar Home Missing",
          command: "$HOME/code/setup/bin/does-not-exist.sh",
        },
        {
          label: "Inline Args Missing",
          command: "${env:HOME}/bin/does-not-exist.sh --flag",
        },
        {
          label: "Env Home Existing",
          command: "${env:HOME}/code/setup/bin/hyperflow",
        },
        {
          label: "Tilde Existing",
          command: "~/bin/hyperflow",
        },
        {
          label: "Dollar Home Existing",
          command: "$HOME/code/setup/bin/ddc-switch",
        },
      ],
    });

    expect(checkVscodeTasks(sample)).toEqual([
      "config/vscode/tasks.json (Env Home Missing) -> ${env:HOME}/.claude/scripts/worktree-status.sh",
      "config/vscode/tasks.json (Tilde Missing) -> ~/.claude/scripts/merge-pr.sh",
      "config/vscode/tasks.json (Dollar Home Missing) -> $HOME/code/setup/bin/does-not-exist.sh",
      "config/vscode/tasks.json (Inline Args Missing) -> ${env:HOME}/bin/does-not-exist.sh",
    ]);
  });
});
