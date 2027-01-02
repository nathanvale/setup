import { createHash } from "node:crypto";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  ownedCodexFallowGateCommand,
  ownedDeleteSafetyCommand,
  ownedDiskHygieneCommand,
  ownedWorkerHistoryGateCommand,
  readJsonObject,
} from "./owned-key-fixture.ts";

const repoRoot = join(import.meta.dir, "..", "..");

const ownedGitSafetyCommand =
  'CLAUDE_GIT_SAFETY_MODE=narrow MISE_GLOBAL_CONFIG_FILE="$HOME/code/setup/mise.toml" "$HOME/.local/share/mise/shims/bun" run "$HOME/code/setup/bin/git-safety/git-safety.ts"';
export const expectedRepairText =
  "Open codex, run /hooks and review the setup hooks";
export const canonicalVectorCommand =
  'bash "$HOME/.codex/herdr-agent-state.sh" session';
export const canonicalVectorExpectedHash =
  "sha256:341f095eb06db5b52fa3c919f6e3ba2ada4c63883b73a18707a760623a7fc589";

type HookStateMode = "trusted" | "absent" | "stale-hash" | "disabled";

function independentSha256(canonicalJson: string): string {
  return `sha256:${createHash("sha256").update(canonicalJson, "utf8").digest("hex")}`;
}

function expectedCanonicalHashForSetupHook(spec: {
  readonly eventLabel: string;
  readonly matcher?: string;
  readonly command: string;
  readonly timeout?: number;
}): string {
  const handler = {
    async: false,
    command: spec.command,
    timeout: spec.timeout ?? 600,
    type: "command",
  };
  const payload =
    spec.matcher !== undefined
      ? {
          event_name: spec.eventLabel,
          hooks: [handler],
          matcher: spec.matcher,
        }
      : {
          event_name: spec.eventLabel,
          hooks: [handler],
        };
  return independentSha256(JSON.stringify(payload));
}

export function expectedSetupHookEntries(home: string) {
  const hooksFile = join(home, ".codex", "hooks.json");
  return [
    {
      event: "SessionStart",
      eventLabel: "session_start",
      command: ownedDiskHygieneCommand,
      key: `${hooksFile}:session_start:0:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "session_start",
        command: ownedDiskHygieneCommand,
      }),
    },
    {
      event: "PreToolUse",
      eventLabel: "pre_tool_use",
      matcher: "Bash",
      command: ownedGitSafetyCommand,
      key: `${hooksFile}:pre_tool_use:0:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "pre_tool_use",
        matcher: "Bash",
        command: ownedGitSafetyCommand,
      }),
    },
    {
      event: "PreToolUse",
      eventLabel: "pre_tool_use",
      matcher: "Bash",
      command: ownedCodexFallowGateCommand,
      key: `${hooksFile}:pre_tool_use:1:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "pre_tool_use",
        matcher: "Bash",
        command: ownedCodexFallowGateCommand,
      }),
    },
    {
      event: "PreToolUse",
      eventLabel: "pre_tool_use",
      matcher: "Bash",
      command: ownedDeleteSafetyCommand,
      key: `${hooksFile}:pre_tool_use:2:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "pre_tool_use",
        matcher: "Bash",
        command: ownedDeleteSafetyCommand,
      }),
    },
    {
      event: "PreToolUse",
      eventLabel: "pre_tool_use",
      matcher: "spawn_agent|collaborationspawn_agent",
      command: ownedWorkerHistoryGateCommand,
      key: `${hooksFile}:pre_tool_use:3:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "pre_tool_use",
        matcher: "spawn_agent|collaborationspawn_agent",
        command: ownedWorkerHistoryGateCommand,
      }),
    },
    {
      event: "PostToolUse",
      eventLabel: "post_tool_use",
      matcher: "Bash",
      command: ownedDeleteSafetyCommand,
      key: `${hooksFile}:post_tool_use:0:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "post_tool_use",
        matcher: "Bash",
        command: ownedDeleteSafetyCommand,
      }),
    },
  ] as const;
}

export function buildConfigToml(
  home: string,
  modes: readonly [
    HookStateMode,
    HookStateMode,
    HookStateMode,
    HookStateMode,
    HookStateMode,
    HookStateMode,
  ],
): string {
  const entries = expectedSetupHookEntries(home);
  const blocks: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const mode = modes[index];
    if (entry === undefined || mode === undefined || mode === "absent") {
      continue;
    }
    const hash =
      mode === "stale-hash"
        ? "sha256:0000000000000000000000000000000000000000000000000000000000000000"
        : entry.hash;
    const enabled = mode === "disabled" ? "false" : "true";
    blocks.push(
      `[hooks.state.${JSON.stringify(entry.key)}]\ntrusted_hash = ${JSON.stringify(hash)}\nenabled = ${enabled}\n`,
    );
  }
  return blocks.length === 0 ? 'model = "gpt-5"\n' : blocks.join("\n");
}

export function createCanonicalVectorFixtureRepo(root: string): string {
  const fixtureRepo = join(root, "fixture-repo");
  mkdirSync(join(fixtureRepo, "config", "brew"), { recursive: true });
  mkdirSync(join(fixtureRepo, "config", "mise"), { recursive: true });
  mkdirSync(join(fixtureRepo, "owned-key"), { recursive: true });
  const writeJson = (rel: string, value: unknown) =>
    writeFileSync(join(fixtureRepo, rel), JSON.stringify(value));
  writeJson("config/links.json", { version: 1, links: [] });
  writeJson("config/seeds.json", { version: 1, seeds: [] });
  writeJson("config/codex-marketplaces.json", { version: 1, marketplaces: [] });
  writeFileSync(join(fixtureRepo, "config", "brew", "Brewfile"), "\n");
  cpSync(
    join(repoRoot, "config", "mise", "source.toml"),
    join(fixtureRepo, "config", "mise", "source.toml"),
  );
  cpSync(join(repoRoot, "pointer"), join(fixtureRepo, "pointer"), {
    recursive: true,
  });
  writeJson("owned-key/claude-settings.json", {
    file: "~/.claude/settings.json",
    keys: {},
    hooks: [],
  });
  writeJson("owned-key/codex-hooks.json", {
    file: "~/.codex/hooks.json",
    keys: {},
    hooks: [
      { event: "SessionStart", command: canonicalVectorCommand, replaces: [] },
    ],
  });
  writeJson("owned-key/gemini-hooks.json", {
    file: "~/.gemini/config/hooks.json",
    keys: {},
    hooks: [],
  });
  return fixtureRepo;
}

export function replaceSessionStartHookEntry(
  home: string,
  entry: Readonly<Record<string, unknown>>,
): void {
  const hooksPath = join(home, ".codex", "hooks.json");
  const hooksDoc = readJsonObject(hooksPath);
  const hooksSection: unknown = Reflect.get(hooksDoc, "hooks");
  Reflect.set(Object(hooksSection), "SessionStart", [{ hooks: [entry] }]);
  writeFileSync(hooksPath, `${JSON.stringify(hooksDoc, null, 2)}\n`);
}

export const allTrustedModes = [
  "trusted",
  "trusted",
  "trusted",
  "trusted",
  "trusted",
  "trusted",
] as const;

export const absentFirstModes = [
  "absent",
  "trusted",
  "trusted",
  "trusted",
  "trusted",
  "trusted",
] as const;

export const hookTrustClassCases: readonly {
  readonly label: string;
  readonly modes: readonly [
    HookStateMode,
    HookStateMode,
    HookStateMode,
    HookStateMode,
    HookStateMode,
    HookStateMode,
  ];
}[] = [
  {
    label: "all absent",
    modes: ["absent", "absent", "absent", "absent", "absent", "absent"],
  },
  {
    label: "all trusted",
    modes: ["trusted", "trusted", "trusted", "trusted", "trusted", "trusted"],
  },
  {
    label: "single disabled among trusted",
    modes: ["trusted", "disabled", "trusted", "trusted", "trusted", "trusted"],
  },
  {
    label: "single stale hash among trusted",
    modes: [
      "trusted",
      "trusted",
      "stale-hash",
      "trusted",
      "trusted",
      "trusted",
    ],
  },
  {
    label: "mixed absent and trusted",
    modes: ["absent", "trusted", "trusted", "trusted", "trusted", "trusted"],
  },
];

export const malformedHookFieldCases = [
  { label: "non-string type", field: "type", value: 123 },
  { label: "null type", field: "type", value: null },
  { label: "non-number timeout", field: "timeout", value: "600" },
  { label: "null timeout", field: "timeout", value: null },
  { label: "non-boolean async", field: "async", value: "false" },
  { label: "null async", field: "async", value: null },
  { label: "non-string statusMessage", field: "statusMessage", value: 42 },
] as const;
