import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runHookMain } from "../bin/git-safety/git-safety.ts";

interface HookRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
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

function runRawHook(rawStdin: string): HookRunResult {
  const scriptPath = join(import.meta.dir, "../bin/git-safety/git-safety.ts");
  const proc = Bun.spawnSync([process.execPath, scriptPath], {
    env: {
      ...process.env,
      CLAUDE_GIT_SAFETY_MODE: "narrow",
    },
    stdin: new TextEncoder().encode(rawStdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

async function runInProcess(
  payload: Record<string, unknown>,
  overrides: {
    timeoutMs?: number;
    getBranch: (branchCwd: string) => Promise<string | null>;
  },
): Promise<HookRunResult> {
  let stdout = "";
  let stderr = "";
  const exitCode = await runHookMain({
    readStdin: () => Promise.resolve(JSON.stringify(payload)),
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: (text) => {
      stderr += text;
    },
    env: { ...process.env, CLAUDE_GIT_SAFETY_MODE: "narrow" },
    ...overrides,
  });
  return { exitCode, stdout, stderr };
}

describe("git-safety fail-closed deny paths across Antigravity, Claude Code, and Codex", () => {
  const cwd = "/workspace/repo";

  test("rule refusal exits 0 with deny JSON for Antigravity and exit 2 with stderr for Claude/Codex", () => {
    const agy = runRawHook(
      JSON.stringify(antigravityPayload("git push --force origin main", cwd)),
    );
    expect(agy.exitCode).toBe(0);
    expect(JSON.parse(agy.stdout)).toMatchObject({
      decision: "deny",
    });

    const codex = runRawHook(
      JSON.stringify(codexPayload("git push --force origin main", cwd)),
    );
    expect(codex.exitCode).toBe(2);
    expect(codex.stderr.trim().length).toBeGreaterThan(0);
  });

  test("malformed input exits 0 with deny JSON for Antigravity and exit 2 with stderr for Claude/Codex", () => {
    for (const raw of [
      JSON.stringify({ toolCall: "not-an-object" }),
      JSON.stringify({ toolCall: { name: 42 } }),
      '{"toolCall":{"name":"run_command"',
    ]) {
      const result = runRawHook(raw);
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        decision: "deny",
        reason: "Malformed hook input. Safety hook is failing closed.",
      });
    }

    for (const raw of [JSON.stringify({ tool_name: 42 }), '{"tool_name":']) {
      const result = runRawHook(raw);
      expect(result.exitCode).toBe(2);
      expect(result.stderr.trim().length).toBeGreaterThan(0);
    }
  });

  test("timeout exits 0 with deny JSON for Antigravity and exit 2 with stderr for Claude/Codex", async () => {
    const neverResolve = () => new Promise<string | null>(() => {});

    const agyTimeout = await runInProcess(
      antigravityPayload('git commit -m "feat: test"', cwd),
      { timeoutMs: 25, getBranch: neverResolve },
    );
    expect(agyTimeout.exitCode).toBe(0);
    expect(JSON.parse(agyTimeout.stdout)).toEqual({
      decision: "deny",
      reason: "Safety hook timed out. Please retry the command.",
    });

    const codexTimeout = await runInProcess(
      codexPayload('git commit -m "feat: test"', cwd),
      { timeoutMs: 25, getBranch: neverResolve },
    );
    expect(codexTimeout.exitCode).toBe(2);
    expect(codexTimeout.stderr).toContain("Safety hook timed out.");
  });

  test("internal error exits 0 with deny JSON for Antigravity and exit 2 with stderr for Claude/Codex", async () => {
    const rejectBoom = () => Promise.reject(new Error("boom"));

    const agyError = await runInProcess(
      antigravityPayload('git commit -m "feat: test"', cwd),
      { getBranch: rejectBoom },
    );
    expect(agyError.exitCode).toBe(0);
    expect(JSON.parse(agyError.stdout)).toEqual({
      decision: "deny",
      reason:
        "Safety hook internal error (boom). Failing closed; please retry.",
    });

    const codexError = await runInProcess(
      codexPayload('git commit -m "feat: test"', cwd),
      { getBranch: rejectBoom },
    );
    expect(codexError.exitCode).toBe(2);
    expect(codexError.stderr).toContain("Safety hook internal error (boom).");
  });
});
