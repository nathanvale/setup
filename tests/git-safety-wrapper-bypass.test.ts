import { describe, expect, test } from "bun:test";
import { join } from "node:path";

interface HookRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

type HarnessShape = "claude" | "codex" | "antigravity";

type ExpectedOutcome = "refuse" | "warn-clone" | "allow-silent";

interface BypassCase {
  label: string;
  command: string;
  expected: ExpectedOutcome;
}

const HARNESSES: readonly HarnessShape[] = ["claude", "codex", "antigravity"];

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

function buildPayload(
  harness: HarnessShape,
  command: string,
  cwd: string,
): Record<string, unknown> {
  if (harness === "claude") {
    return {
      tool_name: "Bash",
      tool_input: { command },
      cwd,
    };
  }
  if (harness === "codex") {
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

function assertOutcome(
  harness: HarnessShape,
  result: HookRunResult,
  expected: ExpectedOutcome,
): void {
  if (expected === "allow-silent") {
    expect(result).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    return;
  }

  if (expected === "refuse") {
    const json = parseJsonRecord(result.stdout);
    if (harness === "antigravity") {
      expect(result.exitCode).toBe(0);
      expect(json.decision).toBe("deny");
      expect(String(json.reason).length).toBeGreaterThan(0);
    } else {
      expect(result.exitCode).toBe(2);
      expect(result.stderr.trim().length).toBeGreaterThan(0);
      const hookOutput = parseJsonRecord(
        JSON.stringify(json.hookSpecificOutput),
      );
      expect(hookOutput.permissionDecision).toBe("deny");
      expect(
        String(hookOutput.permissionDecisionReason).length,
      ).toBeGreaterThan(0);
    }
    return;
  }

  expect(result.exitCode).toBe(0);
  const json = parseJsonRecord(result.stdout);
  if (harness === "antigravity") {
    expect(json.decision).toBe("allow");
    const reason = String(json.reason);
    expect(reason).toContain("mktemp -d");
    expect(reason).toContain("delete it when the job ends");
  } else {
    const message = String(json.systemMessage);
    expect(message).toContain("mktemp -d");
    expect(message).toContain("delete it when the job ends");
    const hookOutput = parseJsonRecord(JSON.stringify(json.hookSpecificOutput));
    expect(hookOutput.hookEventName).toBe("PreToolUse");
    expect(String(hookOutput.additionalContext)).toContain("mktemp -d");
    expect(String(hookOutput.additionalContext)).toContain(
      "delete it when the job ends",
    );
  }
}

const GROUPING_AND_CONTROL_FLOW_CASES: readonly BypassCase[] = [
  {
    label: "tight subshell force push",
    command: "(git push --force origin main)",
    expected: "refuse",
  },
  {
    label: "spaced subshell force push",
    command: "( git push --force origin main )",
    expected: "refuse",
  },
  {
    label: "brace group force push",
    command: "{ git push --force origin main; }",
    expected: "refuse",
  },
  {
    label: "if-then force push",
    command: "if true; then git push --force origin main; fi",
    expected: "refuse",
  },
  {
    label: "if condition force push",
    command: "if git push --force origin main; then echo ok; fi",
    expected: "refuse",
  },
  {
    label: "elif hard reset",
    command: "if false; then echo a; elif git reset --hard; then echo b; fi",
    expected: "refuse",
  },
  {
    label: "else hard reset",
    command: "if false; then echo a; else git reset --hard; fi",
    expected: "refuse",
  },
  {
    label: "while-do force push",
    command: "while true; do git push --force origin main; done",
    expected: "refuse",
  },
  {
    label: "until-do hard reset",
    command: "until false; do git reset --hard; done",
    expected: "refuse",
  },
  {
    label: "for-in-do force push",
    command: "for x in a b; do git push --force origin main; done",
    expected: "refuse",
  },
  {
    label: "case branch force push",
    command: "case $x in a) git push --force origin main ;; esac",
    expected: "refuse",
  },
  {
    label: "negated force push",
    command: "! git push --force origin main",
    expected: "refuse",
  },
  {
    label: "two-deep nested subshell env bash brace force push",
    command: "( env A=1 bash -c '{ git push --force origin main; }' )",
    expected: "refuse",
  },
  {
    label: "tight subshell clone outside temp",
    command: "(git clone https://x/y.git ~/code/y)",
    expected: "warn-clone",
  },
  {
    label: "spaced subshell clone outside temp",
    command: "( git clone https://x/y.git ~/code/y )",
    expected: "warn-clone",
  },
  {
    label: "brace group clone outside temp",
    command: "{ git clone https://x/y.git ~/code/y; }",
    expected: "warn-clone",
  },
  {
    label: "if-then clone outside temp",
    command: "if true; then git clone https://x/y.git ~/code/y; fi",
    expected: "warn-clone",
  },
  {
    label: "while-do clone outside temp",
    command: "while true; do git clone https://x/y.git ~/code/y; done",
    expected: "warn-clone",
  },
  {
    label: "for-in-do clone outside temp",
    command: "for x in a; do git clone https://x/y.git ~/code/y; done",
    expected: "warn-clone",
  },
  {
    label: "case branch clone outside temp",
    command: "case $x in a) git clone https://x/y.git ~/code/y ;; esac",
    expected: "warn-clone",
  },
  {
    label: "negated clone outside temp",
    command: "! git clone https://x/y.git ~/code/y",
    expected: "warn-clone",
  },
  {
    label: "two-deep nested subshell env bash brace clone outside temp",
    command: "( env A=1 bash -c '{ git clone https://x/y.git ~/code/y; }' )",
    expected: "warn-clone",
  },
  {
    label: "subshell mktemp clone does not warn",
    command: '(T=$(mktemp -d) && git clone https://x/y.git "$T/y")',
    expected: "allow-silent",
  },
  {
    label: "subshell cd TMPDIR clone does not warn",
    command: '(cd "$TMPDIR" && git clone https://x/y.git)',
    expected: "allow-silent",
  },
];

const WRAPPED_SHELL_CASES: readonly BypassCase[] = [
  {
    label: "env assignment wrapping bash -c force push",
    command: "env VAR=1 bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "env multiple assignments wrapping sh -c force push",
    command: 'env A=1 B=2 sh -c "git push --force origin main"',
    expected: "refuse",
  },
  {
    label: "time wrapping bash -c force push",
    command: "time bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "sudo wrapping bash -c hard reset",
    command: "sudo bash -c 'git reset --hard'",
    expected: "refuse",
  },
  {
    label: "command wrapping bash -c force push",
    command: "command bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "nice wrapping bash -c hard reset",
    command: "nice -n 10 bash -c 'git reset --hard'",
    expected: "refuse",
  },
  {
    label: "nohup wrapping bash -c force push",
    command: "nohup bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "xargs wrapping bash -c force push",
    command: "xargs bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "eval wrapping bash -c force push",
    command: `eval "bash -c 'git push --force origin main'"`,
    expected: "refuse",
  },
  {
    label: "stdbuf wrapping bash -c force push",
    command: "stdbuf -o0 bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "setsid wrapping bash -c hard reset",
    command: "setsid bash -c 'git reset --hard'",
    expected: "refuse",
  },
  {
    label: "chronic wrapping bash -c force push",
    command: "chronic bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "chrt wrapping bash -c force push",
    command: "chrt 10 bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "ionice wrapping bash -c force push",
    command: "ionice -c 3 bash -c 'git push --force origin main'",
    expected: "refuse",
  },
  {
    label: "two-deep nested subshell env bash brace force push",
    command: "( env A=1 bash -c '{ git push --force origin main; }' )",
    expected: "refuse",
  },
  {
    label: "env assignment wrapping bash -c clone outside temp",
    command: "env VAR=1 bash -c 'git clone https://x/y.git ~/code/y'",
    expected: "warn-clone",
  },
  {
    label: "command wrapping bash -c clone outside temp",
    command: "command bash -c 'git clone https://x/y.git ~/code/y'",
    expected: "warn-clone",
  },
  {
    label: "time wrapping bash -c clone outside temp",
    command: "time bash -c 'git clone https://x/y.git ~/code/y'",
    expected: "warn-clone",
  },
  {
    label: "sudo wrapping bash -c clone outside temp",
    command: "sudo bash -c 'git clone https://x/y.git ~/code/y'",
    expected: "warn-clone",
  },
  {
    label: "nice wrapping bash -c clone outside temp",
    command: "nice bash -c 'git clone https://x/y.git ~/code/y'",
    expected: "warn-clone",
  },
  {
    label: "nohup wrapping bash -c clone outside temp",
    command: "nohup bash -c 'git clone https://x/y.git ~/code/y'",
    expected: "warn-clone",
  },
  {
    label: "xargs wrapping bash -c clone outside temp",
    command: "xargs bash -c 'git clone https://x/y.git ~/code/y'",
    expected: "warn-clone",
  },
  {
    label: "eval wrapping bash -c clone outside temp",
    command: `eval "bash -c 'git clone https://x/y.git ~/code/y'"`,
    expected: "warn-clone",
  },
];

describe("git-safety shell grouping and control flow across all three payload shapes", () => {
  const cwd = "/workspace/repo";
  const envOverrides = { TMPDIR: "/tmp-real-temp", HOME: "/workspace/home" };

  test.each(GROUPING_AND_CONTROL_FLOW_CASES)(
    "$label ($expected)",
    ({ command, expected }) => {
      for (const harness of HARNESSES) {
        const result = runNarrowHook(
          buildPayload(harness, command, cwd),
          envOverrides,
        );
        assertOutcome(harness, result, expected);
      }
    },
  );
});

describe("git-safety wrapped shells across all three payload shapes", () => {
  const cwd = "/workspace/repo";
  const envOverrides = { TMPDIR: "/tmp-real-temp", HOME: "/workspace/home" };

  test.each(WRAPPED_SHELL_CASES)(
    "$label ($expected)",
    ({ command, expected }) => {
      for (const harness of HARNESSES) {
        const result = runNarrowHook(
          buildPayload(harness, command, cwd),
          envOverrides,
        );
        assertOutcome(harness, result, expected);
      }
    },
  );
});
