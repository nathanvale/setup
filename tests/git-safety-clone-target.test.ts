import { describe, expect, test } from "bun:test";
import { join } from "node:path";

interface HookRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runNarrowHook(
  payload: Record<string, unknown>,
  envOverrides: Record<string, string>,
): HookRunResult {
  const scriptPath = join(import.meta.dir, "../bin/git-safety/git-safety.ts");
  const proc = Bun.spawnSync([process.execPath, scriptPath], {
    env: {
      ...process.env,
      CLAUDE_GIT_SAFETY_MODE: "narrow",
      ...envOverrides,
    },
    stdin: new TextEncoder().encode(JSON.stringify(payload)),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function claudePayload(command: string, cwd: string): Record<string, unknown> {
  return {
    tool_name: "Bash",
    tool_input: { command },
    cwd,
  };
}

function codexPayload(command: string, cwd: string): Record<string, unknown> {
  return {
    session_id: "codex-session",
    turn_id: "turn-1",
    transcript_path: join(cwd, "rollout.jsonl"),
    cwd,
    hook_event_name: "PreToolUse",
    model: "gpt-5",
    permission_mode: "default",
    tool_name: "Bash",
    tool_use_id: "call-1",
    tool_input: { command },
  };
}

function antigravityPayload(
  command: string,
  cwd: string,
): Record<string, unknown> {
  return {
    toolCall: {
      id: "tc-1",
      name: "run_command",
      args: { CommandLine: command },
    },
    stepIdx: 1,
    conversationId: "conv-1",
    workspacePaths: [cwd],
    cwd,
    hookEventName: "PreToolUse",
  };
}

function parseJsonRecord(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object, got: ${text}`);
  }
  return Object.fromEntries(Object.entries(parsed));
}

describe("git-safety clone target warnings across Claude, Codex, and Antigravity", () => {
  const cwd = "/workspace/repo";
  const envOverrides = { TMPDIR: "/tmp-real-temp", HOME: "/workspace/home" };

  test("recommended repair line and mktemp/TMPDIR targets produce no warning in all three payload shapes", () => {
    const initial = runNarrowHook(
      claudePayload("git clone https://x/y.git", cwd),
      envOverrides,
    );
    const warningText = String(parseJsonRecord(initial.stdout).systemMessage);
    const repairMatch = warningText.match(/T=\$\(mktemp -d\) && git clone .+$/);
    expect(repairMatch).not.toBeNull();
    const repairCommand = repairMatch?.[0] ?? "";

    const safeCommands = [
      repairCommand,
      'T=$(mktemp -d) && cd "$T" && git clone https://x/y.git',
      'T=$(mktemp -d) && git -C "$T" clone https://x/y.git',
      'T=$(mktemp -d) && T=$(cd "$T" && pwd -P) && git clone https://x/y.git "$T/y"',
      'git clone https://x/y.git "$TMPDIR/y"',
    ];

    for (const command of safeCommands) {
      const payloads = [
        claudePayload(command, cwd),
        codexPayload(command, cwd),
        antigravityPayload(command, cwd),
      ];
      for (const payload of payloads) {
        const result = runNarrowHook(payload, envOverrides);
        expect({
          command,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        }).toEqual({
          command,
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      }
    }
  });

  test("unknown shell variable target still warns in all three payload shapes", () => {
    const command = 'git clone https://x/y.git "$X/y"';
    const claude = runNarrowHook(claudePayload(command, cwd), envOverrides);
    const codex = runNarrowHook(codexPayload(command, cwd), envOverrides);
    const agy = runNarrowHook(antigravityPayload(command, cwd), envOverrides);

    for (const result of [claude, codex]) {
      expect(result.exitCode).toBe(0);
      const output = parseJsonRecord(result.stdout);
      const message = String(output.systemMessage);
      expect(message).toContain("mktemp -d");
      expect(message).toContain("delete it when the job ends");
      const hookOutput = parseJsonRecord(
        JSON.stringify(output.hookSpecificOutput),
      );
      expect(hookOutput.hookEventName).toBe("PreToolUse");
      expect(String(hookOutput.additionalContext)).toContain("mktemp -d");
      expect(String(hookOutput.additionalContext)).toContain(
        "delete it when the job ends",
      );
    }

    expect(agy.exitCode).toBe(0);
    const agyJson = parseJsonRecord(agy.stdout);
    expect(agyJson.decision).toBe("allow");
    expect(String(agyJson.reason)).toContain("mktemp -d");
    expect(String(agyJson.reason)).toContain("delete it when the job ends");
  });

  test("stays silent for git clone and git worktree add inside each harness default worktree folder and warns on sibling folders", () => {
    const harnessCases = [
      {
        name: "repo .worktrees",
        payload: claudePayload,
        inside: join(cwd, ".worktrees"),
        sibling: join(cwd, ".worktrees-other"),
      },
      {
        name: "Claude Code .claude/worktrees",
        payload: claudePayload,
        inside: join(cwd, ".claude", "worktrees"),
        sibling: join(cwd, ".claude", "worktrees-other"),
      },
      {
        name: "Codex ~/.codex/worktrees",
        payload: codexPayload,
        inside: "~/.codex/worktrees",
        sibling: "~/.codex/worktrees-other",
      },
      {
        name: "Antigravity ~/.gemini/antigravity-cli/worktrees",
        payload: antigravityPayload,
        inside: "~/.gemini/antigravity-cli/worktrees",
        sibling: "~/.gemini/antigravity-cli/worktrees-other",
      },
    ];

    for (const entry of harnessCases) {
      const quietCommands = [
        `git clone https://x/y.git ${entry.inside}/y`,
        `git worktree add ${entry.inside}/wt`,
      ];
      for (const command of quietCommands) {
        const result = runNarrowHook(entry.payload(command, cwd), envOverrides);
        expect({
          harness: entry.name,
          command,
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
        }).toEqual({
          harness: entry.name,
          command,
          exitCode: 0,
          stdout: "",
          stderr: "",
        });
      }

      const siblingCommands = [
        `git clone https://x/y.git ${entry.sibling}/y`,
        `git worktree add ${entry.sibling}/wt`,
      ];
      for (const command of siblingCommands) {
        const result = runNarrowHook(entry.payload(command, cwd), envOverrides);
        expect(result.exitCode).toBe(0);
        const output = parseJsonRecord(result.stdout);
        if (entry.payload === antigravityPayload) {
          expect(output.decision).toBe("allow");
          expect(String(output.reason)).toContain("mktemp -d");
        } else {
          expect(String(output.systemMessage)).toContain("mktemp -d");
          const hookOutput = parseJsonRecord(
            JSON.stringify(output.hookSpecificOutput),
          );
          expect(hookOutput.hookEventName).toBe("PreToolUse");
          expect(String(hookOutput.additionalContext)).toContain("mktemp -d");
        }
      }
    }
  });
});
