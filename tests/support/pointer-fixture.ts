import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeInstallStubBin } from "./install-fixture.ts";

export { runWithoutMutation } from "./owned-key-fixture.ts";

export const repoRoot = join(import.meta.dir, "..", "..");

export const expectedPointers = [
  {
    harness: "claude",
    destination: "~/.claude/CLAUDE.md",
    relDest: ".claude/CLAUDE.md",
    source: "pointer/claude/CLAUDE.md",
  },
  {
    harness: "codex",
    destination: "~/.codex/AGENTS.md",
    relDest: ".codex/AGENTS.md",
    source: "pointer/codex/AGENTS.md",
  },
  {
    harness: "gemini",
    destination: "~/.gemini/GEMINI.md",
    relDest: ".gemini/GEMINI.md",
    source: "pointer/gemini/GEMINI.md",
  },
  {
    harness: "pi",
    destination: "~/.pi/agent/AGENTS.md",
    relDest: ".pi/agent/AGENTS.md",
    source: "pointer/pi/AGENTS.md",
  },
] as const;

export const blockStart = "<!-- setup:instructions -->";
export const blockEnd = "<!-- /setup:instructions -->";

export function expectedPointerText(
  entry: (typeof expectedPointers)[number],
): string {
  const source = readFileSync(join(repoRoot, entry.source), "utf8");
  return entry.harness === "gemini"
    ? `${blockStart}\n${source}${blockEnd}\n`
    : source;
}

export function makeFixtureEnv(root: string) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const { binDir } = makeInstallStubBin(root);
  return {
    home,
    stateHome,
    env: {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PATH: `${binDir}:/usr/bin:/bin`,
    },
  };
}
