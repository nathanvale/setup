import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { git } from "./git-fixture.ts";
import { testFolder } from "./test-folder.ts";

interface HookRunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface TestSandbox {
  readonly root: string;
  readonly stateHome: string;
  readonly tmpDir: string;
  readonly homeDir: string;
  readonly workspaceCwd: string;
}

const scriptPath = join(
  import.meta.dir,
  "../../bin/delete-safety/delete-safety.ts",
);
export const systemTmpRoot = join(sep, "tmp");
export const macPrivateTmpRoot = join(sep, "private", "tmp");

export function createSandbox(tempDirs: string[]): TestSandbox {
  const root = testFolder("delete-safety-");
  tempDirs.push(root);
  const stateHome = join(root, "state");
  const tmpDir = join(root, "tmp");
  mkdirSync(stateHome, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });
  return {
    root,
    stateHome,
    tmpDir,
    homeDir: join(sep, "workspace", "fake-home"),
    workspaceCwd: join(sep, "workspace", "fake-repo"),
  };
}

export function runDeleteSafety(params: {
  readonly payload?: Record<string, unknown>;
  readonly rawStdin?: string;
  readonly sandbox: TestSandbox;
  readonly envOverrides?: Readonly<Record<string, string>>;
}): HookRunResult {
  const stdinText = params.rawStdin ?? JSON.stringify(params.payload ?? {});
  const proc = Bun.spawnSync([process.execPath, scriptPath], {
    env: {
      ...process.env,
      HOME: params.sandbox.homeDir,
      TMPDIR: params.sandbox.tmpDir,
      XDG_STATE_HOME: params.sandbox.stateHome,
      ...params.envOverrides,
    },
    stdin: new TextEncoder().encode(stdinText),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

export function claudePrePayload(
  command: string,
  cwd: string,
  sessionId = "sess-1",
): Record<string, unknown> {
  return {
    session_id: sessionId,
    cwd,
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
  };
}

export function claudePostPayload(
  command: string,
  stdout: string,
  cwd: string,
  sessionId = "sess-1",
): Record<string, unknown> {
  return {
    session_id: sessionId,
    cwd,
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: { command },
    tool_response: { stdout, stderr: "", interrupted: false, isImage: false },
  };
}

export function codexPrePayload(
  command: string,
  cwd: string,
  sessionId = "codex-sess-1",
): Record<string, unknown> {
  return {
    session_id: sessionId,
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

export function codexPostPayload(
  command: string,
  toolResponse: string,
  cwd: string,
  sessionId = "codex-sess-1",
): Record<string, unknown> {
  return {
    session_id: sessionId,
    turn_id: "turn-1",
    transcript_path: join(cwd, "rollout.jsonl"),
    cwd,
    hook_event_name: "PostToolUse",
    model: "gpt-5",
    permission_mode: "default",
    tool_name: "Bash",
    tool_use_id: "call-1",
    tool_input: { command },
    tool_response: toolResponse,
  };
}

export function antigravityPrePayload(
  command: string,
  cwd: string,
  toolName = "run_command",
  conversationId = "conv-1",
): Record<string, unknown> {
  return {
    toolCall: {
      id: "tc-1",
      name: toolName,
      args: { CommandLine: command },
    },
    stepIdx: 1,
    conversationId,
    workspacePaths: [cwd],
    cwd,
    hookEventName: "PreToolUse",
  };
}

export function expectClaudeOrCodexDeny(
  result: HookRunResult,
  causeFragment: string,
): void {
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain(causeFragment);
  expect(result.stderr).toContain("Repair:");
  expect(result.stderr).toContain("mktemp -d");
  const parsed: unknown = JSON.parse(result.stdout);
  expect(parsed).toMatchObject({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
    },
  });
}

export function expectAntigravityDeny(
  result: HookRunResult,
  causeFragment: string,
): void {
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain(causeFragment);
  const parsed: unknown = JSON.parse(result.stdout);
  expect(parsed).toMatchObject({ decision: "deny" });
  expect(String(Reflect.get(Object(parsed), "reason"))).toContain("Repair:");
}

export function expectAllowed(result: HookRunResult): void {
  expect({
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  }).toEqual({ exitCode: 0, stdout: "", stderr: "" });
}

export function sessionLedgerPath(
  stateHome: string,
  sessionSlug: string,
): string {
  return join(
    stateHome,
    "my-agent-dojo",
    "delete-safety",
    "sessions",
    `${sessionSlug}.jsonl`,
  );
}

export function initDeleteFixtureRepo(
  repoDir: string,
  gitignoreLines: readonly string[],
): void {
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, "init", "--quiet");
  writeFileSync(join(repoDir, ".gitignore"), `${gitignoreLines.join("\n")}\n`);
}

export function shellQuote(pathValue: string): string {
  return `'${pathValue.replaceAll("'", "'\\''")}'`;
}
