import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeSpecIntoDoc } from "../src/shared/owned-key-doc.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  herdrHookCommand,
  makeOwnedKeyFixtureEnv,
  ownedCodexFallowGateCommand,
  ownedDeleteSafetyCommand,
  ownedDiskHygieneCommand,
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const ownedGitSafetyCommand =
  'CLAUDE_GIT_SAFETY_MODE=narrow MISE_GLOBAL_CONFIG_FILE="$HOME/code/setup/mise.toml" "$HOME/.local/share/mise/shims/bun" run "$HOME/code/setup/bin/git-safety/git-safety.ts"';

const eventLabels: Readonly<Record<string, string>> = {
  SessionStart: "session_start",
  PreToolUse: "pre_tool_use",
  PostToolUse: "post_tool_use",
  PermissionRequest: "permission_request",
  UserPromptSubmit: "user_prompt_submit",
  Stop: "stop",
};

function findHookKeyInGroups(
  groups: readonly unknown[],
  hooksFilePath: string,
  label: string,
  command: string,
): string | null {
  let foundKey: string | null = null;
  for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
    const group = groups[groupIndex];
    if (typeof group !== "object" || group === null) continue;
    const entries: unknown = Reflect.get(group, "hooks");
    if (!Array.isArray(entries)) continue;
    const entryList: readonly unknown[] = entries;
    for (let hookIndex = 0; hookIndex < entryList.length; hookIndex += 1) {
      const entry = entryList[hookIndex];
      if (
        typeof entry === "object" &&
        entry !== null &&
        Reflect.get(entry, "command") === command
      ) {
        foundKey = `${hooksFilePath}:${label}:${String(groupIndex)}:${String(hookIndex)}`;
      }
    }
  }
  return foundKey;
}

function computeCodexStateKeysFromDisk(
  hooksFilePath: string,
  commands: readonly { readonly event: string; readonly command: string }[],
): readonly string[] {
  const doc = readJsonObject(hooksFilePath);
  const hooksObj: unknown = Reflect.get(doc, "hooks");
  if (typeof hooksObj !== "object" || hooksObj === null) {
    throw new Error("Expected hooks object in hooks.json");
  }
  return commands.map((target) => {
    const groups: unknown = Reflect.get(hooksObj, target.event);
    const label = eventLabels[target.event];
    if (!Array.isArray(groups) || label === undefined) {
      throw new Error(`Missing event ${target.event} in hooks.json`);
    }
    const foundKey = findHookKeyInGroups(
      groups,
      hooksFilePath,
      label,
      target.command,
    );
    if (foundKey === null) {
      throw new Error(`Hook not found: ${target.event} ${target.command}`);
    }
    return foundKey;
  });
}

const trackedSetupCodexHooks = [
  { event: "SessionStart", command: ownedDiskHygieneCommand },
  { event: "PreToolUse", command: ownedGitSafetyCommand },
  { event: "PreToolUse", command: ownedCodexFallowGateCommand },
] as const;

describe("Codex hook group order stability (AC-6)", () => {
  test("install twice with no change keeps every setup hook state key identical, while reordering setup groups changes a key", () => {
    const root = testFolder("setup-73-ac6-");
    try {
      const { home, env } = makeOwnedKeyFixtureEnv(root);
      const codexHooksPath = join(home, ".codex", "hooks.json");
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(
        codexHooksPath,
        `${JSON.stringify(
          {
            hooks: {
              SessionStart: [
                {
                  hooks: [{ type: "command", command: herdrHookCommand }],
                },
              ],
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

      const keysAfterFirst = computeCodexStateKeysFromDisk(
        codexHooksPath,
        trackedSetupCodexHooks,
      );
      expect(keysAfterFirst).toEqual([
        `${codexHooksPath}:session_start:1:0`,
        `${codexHooksPath}:pre_tool_use:0:0`,
        `${codexHooksPath}:pre_tool_use:1:0`,
      ]);

      const second = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(second.parsed).toMatchObject({
        result: { data: { changedCount: 0 } },
      });

      const keysAfterSecond = computeCodexStateKeysFromDisk(
        codexHooksPath,
        trackedSetupCodexHooks,
      );
      expect(keysAfterSecond).toEqual(keysAfterFirst);

      const doc = readJsonObject(codexHooksPath);
      const hooksObj: unknown = Reflect.get(doc, "hooks");
      if (typeof hooksObj !== "object" || hooksObj === null) {
        throw new Error("Expected hooks object.");
      }
      const preTool: unknown = Reflect.get(hooksObj, "PreToolUse");
      if (!Array.isArray(preTool) || preTool.length < 2) {
        throw new Error("Expected at least two PreToolUse groups.");
      }
      const preToolItems: readonly unknown[] = preTool;
      Reflect.set(hooksObj, "PreToolUse", [
        preToolItems[1],
        preToolItems[0],
        ...preToolItems.slice(2),
      ]);
      writeFileSync(codexHooksPath, `${JSON.stringify(doc, null, 2)}\n`);

      const keysAfterReorder = computeCodexStateKeysFromDisk(
        codexHooksPath,
        trackedSetupCodexHooks,
      );
      expect(keysAfterReorder).not.toEqual(keysAfterFirst);
      expect(keysAfterReorder).toEqual([
        `${codexHooksPath}:session_start:1:0`,
        `${codexHooksPath}:pre_tool_use:1:0`,
        `${codexHooksPath}:pre_tool_use:0:0`,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("deduplicating a setup hook chooses the copy that avoids shifting another tool's group index", () => {
    const otherToolBefore = 'bash "$HOME/.local/bin/other-before.sh"';
    const otherToolAfter = 'bash "$HOME/.local/bin/other-after.sh"';
    const spec = {
      harness: "codex" as const,
      source: "owned-key/codex-hooks.json",
      file: "~/.codex/hooks.json",
      keys: {},
      hooks: [
        {
          event: "PreToolUse",
          matcher: "Bash",
          command: ownedGitSafetyCommand,
          replaces: [],
        },
      ],
    };
    const doc: Record<string, unknown> = {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [
              { type: "command", command: otherToolBefore },
              { type: "command", command: ownedGitSafetyCommand },
            ],
          },
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: ownedGitSafetyCommand }],
          },
          {
            matcher: "Edit",
            hooks: [{ type: "command", command: otherToolAfter }],
          },
        ],
      },
    };

    expect(mergeSpecIntoDoc(doc, spec)).toBe(true);
    expect(doc).toEqual({
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: otherToolBefore }],
          },
          {
            matcher: "Bash",
            hooks: [{ type: "command", command: ownedGitSafetyCommand }],
          },
          {
            matcher: "Edit",
            hooks: [{ type: "command", command: otherToolAfter }],
          },
        ],
      },
    });
  });
});

describe("Antigravity disk-hygiene hook (AC-7)", () => {
  test("owned-key/gemini-hooks.json declares a flat SessionStart disk-hygiene group, preserves herdr on install, and rejects nested SessionStart on check", () => {
    const declaredGemini = readJsonObject(
      join(repoRoot, "owned-key", "gemini-hooks.json"),
    );
    const declaredKeys: unknown = Reflect.get(declaredGemini, "keys");
    expect(typeof declaredKeys === "object" && declaredKeys !== null).toBe(
      true,
    );
    const diskHygieneSpec: unknown = Reflect.get(
      Object(declaredKeys),
      "/disk-hygiene",
    );
    expect(diskHygieneSpec).toEqual({
      SessionStart: [
        {
          type: "command",
          command: ownedDiskHygieneCommand,
        },
      ],
    });
    const sessionEntries: unknown = Reflect.get(
      Object(diskHygieneSpec),
      "SessionStart",
    );
    expect(Array.isArray(sessionEntries)).toBe(true);
    const entriesList: readonly unknown[] = Array.isArray(sessionEntries)
      ? sessionEntries
      : [];
    for (const entry of entriesList) {
      expect(typeof entry === "object" && entry !== null).toBe(true);
      if (typeof entry !== "object" || entry === null) continue;
      expect(Object.hasOwn(entry, "type")).toBe(true);
      expect(Object.hasOwn(entry, "command")).toBe(true);
      expect(Object.hasOwn(entry, "matcher")).toBe(false);
      expect(Object.hasOwn(entry, "hooks")).toBe(false);
    }

    const root = testFolder("setup-73-ac7-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
      const geminiHooksPath = join(home, ".gemini", "config", "hooks.json");
      mkdirSync(join(home, ".gemini", "config"), { recursive: true });
      const herdrGroup = {
        PreInvocation: [
          {
            command: `bash '${join(home, ".gemini", "config", "hooks", "herdr-agent-state.sh")}' session`,
            timeout: 10,
            type: "command",
          },
        ],
      };
      writeFileSync(
        geminiHooksPath,
        `${JSON.stringify({ herdr: herdrGroup }, null, 2)}\n`,
      );

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const writtenDoc = readJsonObject(geminiHooksPath);
      expect(writtenDoc).toEqual({
        herdr: herdrGroup,
        "git-safety": {
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: ownedGitSafetyCommand }],
            },
          ],
        },
        "delete-safety": {
          PreToolUse: [
            {
              matcher: "run_command",
              hooks: [{ type: "command", command: ownedDeleteSafetyCommand }],
            },
          ],
        },
        "disk-hygiene": {
          SessionStart: [
            {
              type: "command",
              command: ownedDiskHygieneCommand,
            },
          ],
        },
      });

      const cleanCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(cleanCheck.exitCode).toBe(0);

      Reflect.set(writtenDoc, "disk-hygiene", {
        SessionStart: [
          {
            matcher: "",
            hooks: [{ type: "command", command: ownedDiskHygieneCommand }],
          },
        ],
      });
      writeFileSync(
        geminiHooksPath,
        `${JSON.stringify(writtenDoc, null, 2)}\n`,
      );

      const nestedCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(nestedCheck.exitCode).toBe(3);
      expect(nestedCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            ownedKeys: [
              { destination: "~/.claude/settings.json", status: "in-place" },
              { destination: "~/.codex/hooks.json", status: "in-place" },
              {
                destination: "~/.gemini/config/hooks.json",
                status: "different",
                driftedKeys: ["/disk-hygiene"],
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
