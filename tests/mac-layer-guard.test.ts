import { describe, expect, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";
import { testFolder } from "./support/test-folder.ts";

const repoRoot = join(import.meta.dir, "..");

const ignoredRoots = new Set([
  ".git",
  ".neon-inputs",
  "node_modules",
  "dist",
  "coverage",
  ".fallow",
  ".worktrees",
]);

const harnessDestinationPrefixes = [
  "~/.claude",
  "~/.codex",
  "~/.gemini",
  "~/.pi",
  "~/.agents",
  "$HOME/.claude",
  "$HOME/.codex",
  "$HOME/.gemini",
  "$HOME/.pi",
  "$HOME/.agents",
];

const allowedPointerSkillPaths = new Set([
  ".agents/skills/agent-cli-kernel/SKILL.md",
  ".agents/skills/verify-cli/SKILL.md",
  ".claude/skills/agent-cli-kernel/SKILL.md",
  ".claude/skills/verify-cli/SKILL.md",
]);

const allowedInstructionPointerPaths = new Set([
  "pointer/global.md",
  "pointer/claude/CLAUDE.md",
  "pointer/codex/AGENTS.md",
  "pointer/gemini/GEMINI.md",
  "pointer/pi/AGENTS.md",
]);

const allowedAgentDocPaths = new Set([
  "docs/agents/beads.md",
  "docs/agents/browser-authorization.md",
  "docs/agents/chrome-profiles.md",
  "docs/agents/domain.md",
  "docs/agents/herdr-cast.md",
  "docs/agents/herdr-control.md",
  "docs/agents/herdr-projects.md",
  "docs/agents/herdr-terminal.md",
  "docs/agents/issue-tracker.md",
  "docs/agents/mac-storage.md",
  "docs/agents/model-selection.md",
  "docs/agents/personal-bills.md",
  "docs/agents/triage-labels.md",
]);

function isAllowedAgentDocPath(relPath: string): boolean {
  return allowedAgentDocPaths.has(relPath);
}

function isAllowedPointerSkillPath(relPath: string): boolean {
  return allowedPointerSkillPaths.has(relPath);
}

function isAllowedInstructionPointerPath(relPath: string): boolean {
  return allowedInstructionPointerPaths.has(relPath);
}

function isClaudeSubAgentPath(relPath: string): boolean {
  const segments = relPath.split("/");
  const claudeIndex = segments.indexOf(".claude");
  if (claudeIndex >= 0 && segments[claudeIndex + 1] === "agents") {
    return true;
  }
  return (
    relPath.startsWith("agents/") &&
    (relPath.endsWith(".md") || relPath.endsWith(".toml"))
  );
}

function walkFiles(root: string, current: string, out: string[]): void {
  const entries = readdirSync(current, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(current, entry.name);
    const rel = relative(root, full).replaceAll("\\", "/");
    const top = rel.split("/")[0] ?? "";
    if (ignoredRoots.has(top)) continue;
    if (entry.isDirectory()) {
      walkFiles(root, full, out);
    } else {
      out.push(rel);
    }
  }
}

function parseLinkMapDestinations(root: string): string[] {
  const linkMapPath = join(root, "config/links.json");
  const raw: unknown = JSON.parse(readFileSync(linkMapPath, "utf8"));
  if (typeof raw !== "object" || raw === null) return [];
  const links: unknown = Reflect.get(raw, "links");
  if (!Array.isArray(links)) return [];
  const destinations: string[] = [];
  for (const item of links) {
    if (typeof item === "object" && item !== null) {
      const dest: unknown = Reflect.get(item, "destination");
      if (typeof dest === "string") destinations.push(dest);
    }
  }
  return destinations;
}

function fileViolation(rel: string): string | null {
  const name = basename(rel);
  const segments = rel.split("/");
  if (name === "SKILL.md" && !isAllowedPointerSkillPath(rel)) {
    return `forbidden SKILL.md: ${rel}`;
  }
  if (
    segments.includes(".claude-plugin") ||
    segments.includes(".codex-plugin")
  ) {
    return `forbidden plugin manifest: ${rel}`;
  }
  if (name === "hooks.json") {
    return `forbidden hooks.json: ${rel}`;
  }
  if (isClaudeSubAgentPath(rel)) {
    return `forbidden sub-agent file: ${rel}`;
  }
  if (rel.startsWith("docs/agents/") && !isAllowedAgentDocPath(rel)) {
    return `forbidden docs/agents file: ${rel}`;
  }
  if (rel.startsWith("pointer/") && !isAllowedInstructionPointerPath(rel)) {
    return `forbidden pointer file: ${rel}`;
  }
  return null;
}

function linkRowViolation(destination: string): string | null {
  const normalized = destination.replace(/\/+$/, "");
  if (normalized === "~/.config" || normalized === "$HOME/.config") {
    return `forbidden whole-config link-map row: ${destination}`;
  }
  for (const prefix of harnessDestinationPrefixes) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return `forbidden harness link-map row: ${destination}`;
    }
  }
  return null;
}

function findAgentContentViolations(root: string): string[] {
  const violations: string[] = [];
  const files: string[] = [];
  walkFiles(root, root, files);

  for (const rel of files) {
    const issue = fileViolation(rel);
    if (issue !== null) violations.push(issue);
  }
  for (const destination of parseLinkMapDestinations(root)) {
    const issue = linkRowViolation(destination);
    if (issue !== null) violations.push(issue);
  }
  return violations.sort();
}

describe("mac-layer repository guard", () => {
  test("repository contains no forbidden agent content or harness link-map rows", () => {
    expect(findAgentContentViolations(repoRoot)).toEqual([]);
  });

  test("fails when a SKILL.md is planted outside the template pointer skills", () => {
    const fixture = testFolder("guard-skill-");
    try {
      mkdirSync(join(fixture, "config"), { recursive: true });
      writeFileSync(
        join(fixture, "config/links.json"),
        JSON.stringify({ version: 1, links: [] }),
      );
      mkdirSync(join(fixture, "skills/rogue"), { recursive: true });
      writeFileSync(join(fixture, "skills/rogue/SKILL.md"), "# rogue\n");
      mkdirSync(join(fixture, ".agents/skills/rogue"), { recursive: true });
      writeFileSync(
        join(fixture, ".agents/skills/rogue/SKILL.md"),
        "# rogue\n",
      );

      const violations = findAgentContentViolations(fixture);
      expect(violations).toEqual([
        "forbidden SKILL.md: .agents/skills/rogue/SKILL.md",
        "forbidden SKILL.md: skills/rogue/SKILL.md",
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("fails when a harness folder or ~/.config root link-map row is planted", () => {
    const fixture = testFolder("guard-link-");
    try {
      mkdirSync(join(fixture, "config"), { recursive: true });
      writeFileSync(
        join(fixture, "config/links.json"),
        JSON.stringify({
          version: 1,
          links: [
            {
              profiles: ["desktop"],
              destination: "~/.claude/settings.json",
              source: "config/claude/settings.json",
            },
            {
              profiles: ["desktop"],
              destination: "~/.config",
              source: "config",
            },
          ],
        }),
      );

      const violations = findAgentContentViolations(fixture);
      expect(violations).toEqual([
        "forbidden harness link-map row: ~/.claude/settings.json",
        "forbidden whole-config link-map row: ~/.config",
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("fails on plugin manifests, hooks.json, Claude sub-agents, and docs/agents files other than the issue tracker docs", () => {
    const fixture = testFolder("guard-other-");
    try {
      mkdirSync(join(fixture, "config"), { recursive: true });
      writeFileSync(
        join(fixture, "config/links.json"),
        JSON.stringify({ version: 1, links: [] }),
      );
      mkdirSync(join(fixture, ".claude-plugin"), { recursive: true });
      writeFileSync(join(fixture, ".claude-plugin/plugin.json"), "{}\n");
      mkdirSync(join(fixture, "hooks"), { recursive: true });
      writeFileSync(join(fixture, "hooks/hooks.json"), "{}\n");
      mkdirSync(join(fixture, ".claude/agents"), { recursive: true });
      writeFileSync(join(fixture, ".claude/agents/reviewer.md"), "# agent\n");
      mkdirSync(join(fixture, "docs/agents"), { recursive: true });
      writeFileSync(join(fixture, "docs/agents/rules.md"), "# rules\n");
      writeFileSync(
        join(fixture, "docs/agents/issue-tracker.md"),
        "# tracker\n",
      );
      writeFileSync(
        join(fixture, "docs/agents/triage-labels.md"),
        "# labels\n",
      );
      writeFileSync(join(fixture, "docs/agents/domain.md"), "# domain\n");

      const violations = findAgentContentViolations(fixture);
      expect(violations).toEqual([
        "forbidden docs/agents file: docs/agents/rules.md",
        "forbidden hooks.json: hooks/hooks.json",
        "forbidden plugin manifest: .claude-plugin/plugin.json",
        "forbidden sub-agent file: .claude/agents/reviewer.md",
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("admits the four instruction pointers under pointer/ and refuses any extra file there", () => {
    const fixture = testFolder("guard-pointer-");
    try {
      mkdirSync(join(fixture, "config"), { recursive: true });
      writeFileSync(
        join(fixture, "config/links.json"),
        JSON.stringify({ version: 1, links: [] }),
      );
      for (const rel of [
        "pointer/global.md",
        "pointer/claude/CLAUDE.md",
        "pointer/codex/AGENTS.md",
        "pointer/gemini/GEMINI.md",
        "pointer/pi/AGENTS.md",
      ]) {
        const full = join(fixture, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, "# pointer\n");
      }
      expect(findAgentContentViolations(fixture)).toEqual([]);

      mkdirSync(join(fixture, "pointer/extra"), { recursive: true });
      writeFileSync(join(fixture, "pointer/extra/AGENTS.md"), "# rogue\n");
      writeFileSync(join(fixture, "pointer/rogue.md"), "# rogue\n");

      expect(findAgentContentViolations(fixture)).toEqual([
        "forbidden pointer file: pointer/extra/AGENTS.md",
        "forbidden pointer file: pointer/rogue.md",
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});
