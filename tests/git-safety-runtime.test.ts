import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

interface HookRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const tempDirs: string[] = [];

function runGit(cwd: string, args: string[]): HookRunResult {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout).trim(),
    stderr: new TextDecoder().decode(proc.stderr).trim(),
  };
}

function createTempRepo(): { cwd: string; branch: string } {
  const cwd = testFolder("git-safety-runtime-");
  tempDirs.push(cwd);
  const init = runGit(cwd, ["init", "-b", "main"]);
  if (init.exitCode !== 0) {
    const fallback = runGit(cwd, ["init"]);
    if (fallback.exitCode !== 0) {
      throw new Error(`git init failed: ${init.stderr} ${fallback.stderr}`);
    }
  }

  runGit(cwd, ["config", "user.email", "test@example.com"]);
  runGit(cwd, ["config", "user.name", "Test User"]);

  writeFileSync(join(cwd, "README.md"), "test\n");
  runGit(cwd, ["add", "README.md"]);
  runGit(cwd, ["commit", "-m", "chore: init"]);

  const branch =
    runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).stdout || "main";
  return { cwd, branch };
}

function runSafetyHook(params: {
  command?: string;
  filePath?: string;
  toolName?: "Bash" | "Write" | "Edit";
  cwd: string;
  mode: "strict" | "commit-guard" | "advisory" | "narrow";
  protectedBranches?: string;
  payload?: Record<string, unknown>;
  envOverrides?: Record<string, string>;
}): HookRunResult {
  const payload = JSON.stringify(
    params.payload ??
      (params.toolName === "Write" || params.toolName === "Edit"
        ? {
            tool_name: params.toolName,
            tool_input: { file_path: params.filePath ?? ".env" },
            cwd: params.cwd,
          }
        : {
            tool_name: params.toolName ?? "Bash",
            tool_input: { command: params.command ?? "" },
            cwd: params.cwd,
          }),
  );
  const scriptPath = join(import.meta.dir, "../bin/git-safety/git-safety.ts");
  const proc = Bun.spawnSync([process.execPath, scriptPath], {
    env: {
      ...process.env,
      CLAUDE_GIT_SAFETY_MODE: params.mode,
      CLAUDE_PROTECTED_BRANCHES:
        params.protectedBranches ?? process.env.CLAUDE_PROTECTED_BRANCHES ?? "",
      ...params.envOverrides,
    },
    stdin: new TextEncoder().encode(payload),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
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
  toolName = "run_command",
): Record<string, unknown> {
  return {
    toolCall: {
      id: "tc-1",
      name: toolName,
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

function assertWarningOutput(stdout: string, fragment: string): void {
  const output = parseJsonRecord(stdout);
  expect(String(output.systemMessage)).toContain(fragment);
  const hookOutput = parseJsonRecord(JSON.stringify(output.hookSpecificOutput));
  expect(hookOutput.hookEventName).toBe("PreToolUse");
  expect(String(hookOutput.additionalContext)).toContain(fragment);
}

const NARROW_ADD_ALL_MESSAGE = [
  "Stages every file, including ones you did not mean to commit.",
  "Safer: Stage named paths: git add <path> <path>",
].join("\n");

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("git-safety runtime mode behavior", () => {
  test("strict denies an ordinary file edit in a main checkout", () => {
    const { cwd } = createTempRepo();
    const result = runSafetyHook({
      cwd,
      mode: "strict",
      toolName: "Edit",
      filePath: join(cwd, "README.md"),
    });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain("MAIN CHECKOUT");
    expect(result.stderr.trim().length).toBeGreaterThan(0);
  });

  test("strict allows an ordinary file edit in a linked worktree", () => {
    const { cwd } = createTempRepo();
    const worktreeRoot = testFolder("git-safety-linked-");
    tempDirs.push(worktreeRoot);
    const worktree = join(worktreeRoot, "worktree");
    const add = runGit(cwd, ["worktree", "add", "-b", "feat/test", worktree]);
    expect(add.exitCode).toBe(0);

    const result = runSafetyHook({
      cwd: worktree,
      mode: "strict",
      toolName: "Edit",
      filePath: join(worktree, "README.md"),
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('"permissionDecision":"deny"');
  });

  test("strict denies destructive commands with non-empty stderr", () => {
    const { cwd } = createTempRepo();
    const result = runSafetyHook({
      command: "git reset --hard",
      cwd,
      mode: "strict",
    });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain('"permissionDecision":"deny"');
    expect(result.stderr.trim().length).toBeGreaterThan(0);
  });

  test("commit-guard allows destructive command that strict would deny", () => {
    const { cwd } = createTempRepo();
    const result = runSafetyHook({
      command: "git reset --hard",
      cwd,
      mode: "commit-guard",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('"permissionDecision":"deny"');
  });

  test("commit-guard still denies commit on protected branch", () => {
    const { cwd, branch } = createTempRepo();
    const result = runSafetyHook({
      command: 'git commit -m "feat: test"',
      cwd,
      mode: "commit-guard",
      protectedBranches: branch,
    });
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain('"permissionDecision":"deny"');
    expect(result.stdout).toContain("Cannot commit directly");
    expect(result.stderr.trim().length).toBeGreaterThan(0);
  });

  test("advisory does not deny protected-branch commit attempts", () => {
    const { cwd, branch } = createTempRepo();
    const result = runSafetyHook({
      command: 'git commit -m "feat: test"',
      cwd,
      mode: "advisory",
      protectedBranches: branch,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).not.toContain('"permissionDecision":"deny"');
  });

  test("protected file edits are denied in strict and allowed in commit-guard and advisory", () => {
    const { cwd } = createTempRepo();
    const strict = runSafetyHook({
      cwd,
      mode: "strict",
      toolName: "Write",
      filePath: ".env",
    });
    expect(strict.exitCode).toBe(2);
    expect(strict.stdout).toContain('"permissionDecision":"deny"');
    expect(strict.stderr.trim().length).toBeGreaterThan(0);

    for (const mode of ["commit-guard", "advisory"] as const) {
      const allowed = runSafetyHook({
        cwd,
        mode,
        toolName: "Write",
        filePath: ".env",
      });
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stdout).not.toContain('"permissionDecision":"deny"');
    }
  });
});

describe("git-safety runtime narrow mode across Claude, Codex, and Antigravity", () => {
  test("refuses git add . from Claude, Codex, and Antigravity payloads", () => {
    const { cwd } = createTempRepo();
    const claude = runSafetyHook({ command: "git add .", cwd, mode: "narrow" });
    const codex = runSafetyHook({
      cwd,
      mode: "narrow",
      payload: codexPayload("git add .", cwd),
    });
    const agy = runSafetyHook({
      cwd,
      mode: "narrow",
      payload: antigravityPayload("git add .", cwd),
    });

    for (const result of [claude, codex]) {
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe(`${NARROW_ADD_ALL_MESSAGE}\n`);
      const output: unknown = JSON.parse(result.stdout);
      expect(output).toMatchObject({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: NARROW_ADD_ALL_MESSAGE,
        },
      });
    }

    expect(agy.exitCode).toBe(0);
    expect(JSON.parse(agy.stdout)).toEqual({
      decision: "deny",
      reason: NARROW_ADD_ALL_MESSAGE,
    });
  });

  test("allows staging a named path from Claude, Codex, and Antigravity payloads", () => {
    const { cwd } = createTempRepo();
    const claude = runSafetyHook({
      command: "git add src/a.ts",
      cwd,
      mode: "narrow",
    });
    const codex = runSafetyHook({
      cwd,
      mode: "narrow",
      payload: codexPayload("git add src/a.ts", cwd),
    });
    const agy = runSafetyHook({
      cwd,
      mode: "narrow",
      payload: antigravityPayload("git add src/a.ts", cwd),
    });

    for (const result of [claude, codex, agy]) {
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe("");
    }
  });

  test("passes through non-shell tools untouched in Claude and Antigravity shapes", () => {
    const cwd = "/workspace/repo";
    const payloads = [
      { tool_name: "Read", tool_input: { file_path: "README.md" }, cwd },
      antigravityPayload("git reset --hard", cwd, "read_file"),
    ];
    for (const payload of payloads) {
      const result = runSafetyHook({ cwd, mode: "narrow", payload });
      expect({
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      }).toEqual({
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
    }
  });

  test("routes narrow warnings to stdout JSON in Claude, Codex, and Antigravity", () => {
    const { cwd } = createTempRepo();
    const claude = runSafetyHook({
      command: "git branch -D old",
      cwd,
      mode: "narrow",
    });
    const codex = runSafetyHook({
      cwd,
      mode: "narrow",
      payload: codexPayload("git branch -D old", cwd),
    });
    const agy = runSafetyHook({
      cwd,
      mode: "narrow",
      payload: antigravityPayload("git branch -D old", cwd),
    });

    for (const result of [claude, codex]) {
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain("force-deletes a branch");
      assertWarningOutput(result.stdout, "force-deletes a branch");
    }

    expect(agy.exitCode).toBe(0);
    const agyOutput = parseJsonRecord(agy.stdout);
    expect(agyOutput.decision).toBe("allow");
    expect(String(agyOutput.reason)).toContain("force-deletes a branch");
  });

  test("allows unbalanced input and protected-branch commit with stdout JSON warning", () => {
    const { cwd, branch } = createTempRepo();
    const unbalanced = runSafetyHook({
      command: 'git commit -m "unterminated',
      cwd,
      mode: "narrow",
    });
    expect(unbalanced.exitCode).toBe(0);
    expect(unbalanced.stderr).toContain("Unbalanced shell input");
    assertWarningOutput(unbalanced.stdout, "Unbalanced shell input");

    const protectedCommit = runSafetyHook({
      command: 'git commit -m "feat: test"',
      cwd,
      mode: "narrow",
      protectedBranches: branch,
    });
    expect(protectedCommit.exitCode).toBe(0);
    expect(protectedCommit.stderr).toContain(branch);
    assertWarningOutput(protectedCommit.stdout, branch);
  });

  test("warns on clone and worktree add targets outside temp and worktree homes, and stays silent inside them", () => {
    const cwd = "/workspace/repo";
    const realTemp = "/tmp-real-temp";
    const fakeHome = "/workspace/home";
    const envOverrides = { TMPDIR: realTemp, HOME: fakeHome };

    const safeCommands = [
      `git clone https://x/y.git ${join(realTemp, "y")}`,
      `git worktree add ${join(cwd, ".worktrees", "b")}`,
      `git worktree add ${join(cwd, ".claude", "worktrees", "b")}`,
      `git worktree add ${join(fakeHome, ".codex", "worktrees", "b")}`,
      `git worktree add ${join(fakeHome, ".gemini", "antigravity-cli", "worktrees", "b")}`,
      'T=$(mktemp -d) && git clone https://x/y.git "$T/y"',
    ];
    for (const command of safeCommands) {
      const claude = runSafetyHook({
        command,
        cwd,
        mode: "narrow",
        envOverrides,
      });
      const agy = runSafetyHook({
        cwd,
        mode: "narrow",
        payload: antigravityPayload(command, cwd),
        envOverrides,
      });
      expect({
        command,
        exitCode: claude.exitCode,
        stdout: claude.stdout,
      }).toEqual({
        command,
        exitCode: 0,
        stdout: "",
      });
      expect({ command, exitCode: agy.exitCode, stdout: agy.stdout }).toEqual({
        command,
        exitCode: 0,
        stdout: "",
      });
    }

    const warnedCommands = [
      "git clone https://x/y.git ~/code/y",
      "gh repo clone a/b ./b",
      "git worktree add ../b",
    ];
    for (const command of warnedCommands) {
      const claude = runSafetyHook({
        command,
        cwd,
        mode: "narrow",
        envOverrides,
      });
      expect(claude.exitCode).toBe(0);
      assertWarningOutput(claude.stdout, "mktemp -d");
      assertWarningOutput(claude.stdout, "delete it when the job ends");

      const agy = runSafetyHook({
        cwd,
        mode: "narrow",
        payload: antigravityPayload(command, cwd),
        envOverrides,
      });
      expect(agy.exitCode).toBe(0);
      const agyJson = parseJsonRecord(agy.stdout);
      expect(agyJson.decision).toBe("allow");
      expect(String(agyJson.reason)).toContain("mktemp -d");
      expect(String(agyJson.reason)).toContain("delete it when the job ends");
    }
  });
});

describe("cross-repo branch resolution", () => {
  test("git -C and cd resolve against the target repo rather than session cwd", () => {
    const mainRepo = createTempRepo();
    const featureRepo = createTempRepo();
    runGit(featureRepo.cwd, ["checkout", "-b", "feat/test"]);

    for (const command of [
      `git -C ${featureRepo.cwd} commit -m "feat: cross-repo"`,
      `cd ${featureRepo.cwd} && git commit -m "feat: cross-repo"`,
    ]) {
      const allowed = runSafetyHook({
        command,
        cwd: mainRepo.cwd,
        mode: "commit-guard",
        protectedBranches: "main",
      });
      expect(allowed.exitCode).toBe(0);
      expect(allowed.stdout).not.toContain('"permissionDecision":"deny"');
    }

    const blocked = runSafetyHook({
      command: `git -C ${mainRepo.cwd} commit -m "feat: bad"`,
      cwd: featureRepo.cwd,
      mode: "commit-guard",
      protectedBranches: "main",
    });
    expect(blocked.exitCode).toBe(2);
    expect(blocked.stdout).toContain('"permissionDecision":"deny"');
    expect(blocked.stdout).toContain("Cannot commit directly");
    expect(blocked.stderr.trim().length).toBeGreaterThan(0);
  });
});
