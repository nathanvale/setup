import { describe, expect, test } from "bun:test";
import { PROTECTED_BRANCHES } from "../bin/git-safety/git-policy.ts";
import {
  checkCommand,
  checkFileEdit,
  getGitSafetyMode,
  hasImplicitProtectedBranchForceLeasePush,
  hasProtectedBranchCommitAction,
  isCommitCommand,
} from "../bin/git-safety/git-safety.ts";
import {
  extractCommandHead,
  splitShellSegments,
  tokenizeShell,
} from "../bin/git-safety/shell-tokenizer.ts";

describe("unbalanced shell input", () => {
  test("unterminated double quote is unbalanced", () => {
    const result = splitShellSegments('git commit -m "unterminated');
    expect(result.unbalanced).toBe(true);
  });

  test("unterminated single quote is unbalanced", () => {
    const result = splitShellSegments("git commit -m 'unterminated");
    expect(result.unbalanced).toBe(true);
  });

  test("balanced quotes are not unbalanced", () => {
    const result = splitShellSegments('git commit -m "balanced"');
    expect(result.unbalanced).toBe(false);
  });
});

describe("tokenizeShell", () => {
  test("splits simple chained commands", () => {
    const { tokens, unbalanced } = tokenizeShell("git add . && git commit");
    expect(unbalanced).toBe(false);
    const ops = tokens.filter((t) => t.type === "operator");
    expect(ops).toHaveLength(1);
    expect(ops[0]?.value).toBe("&&");
  });

  test("recognizes || operator", () => {
    const { tokens } = tokenizeShell("test -f x || echo fallback");
    const ops = tokens.filter((t) => t.type === "operator");
    expect(ops).toHaveLength(1);
    expect(ops[0]?.value).toBe("||");
  });

  test("recognizes ; operator", () => {
    const { tokens } = tokenizeShell("echo a; echo b");
    const ops = tokens.filter((t) => t.type === "operator");
    expect(ops).toHaveLength(1);
    expect(ops[0]?.value).toBe(";");
  });

  test("operators inside double quotes are not operators", () => {
    const { tokens } = tokenizeShell('echo "a && b || c; d"');
    const ops = tokens.filter((t) => t.type === "operator");
    expect(ops).toHaveLength(0);
  });

  test("operators inside single quotes are not operators", () => {
    const { tokens } = tokenizeShell("echo 'a && b'");
    const ops = tokens.filter((t) => t.type === "operator");
    expect(ops).toHaveLength(0);
  });

  test("heredoc body is emitted as heredoc-body token", () => {
    const { tokens, unbalanced } = tokenizeShell("cat <<EOF\nhello world\nEOF");
    expect(unbalanced).toBe(false);
    const heredocs = tokens.filter((t) => t.type === "heredoc-body");
    expect(heredocs).toHaveLength(1);
    expect(heredocs[0]?.value).toContain("hello world");
  });

  test("quoted heredoc delimiter works", () => {
    const { tokens, unbalanced } = tokenizeShell(
      "cat <<'EOF'\nsome $variable\nEOF",
    );
    expect(unbalanced).toBe(false);
    const heredocs = tokens.filter((t) => t.type === "heredoc-body");
    expect(heredocs).toHaveLength(1);
    expect(heredocs[0]?.value).toContain("some $variable");
  });

  test("pipe is recognized as operator", () => {
    const { tokens } = tokenizeShell("cat file | grep pattern");
    const ops = tokens.filter((t) => t.type === "operator");
    expect(ops).toHaveLength(1);
    expect(ops[0]?.value).toBe("|");
  });
});

describe("splitShellSegments", () => {
  test("single command returns one segment", () => {
    const { segments } = splitShellSegments("git status");
    expect(segments).toEqual(["git status"]);
  });

  test("&& splits into two segments", () => {
    const { segments } = splitShellSegments('git add . && git commit -m "x"');
    expect(segments).toHaveLength(2);
    expect(segments[0]).toBe("git add .");
    expect(segments[1]).toBe('git commit -m "x"');
  });

  test("|| splits into two segments", () => {
    const { segments } = splitShellSegments('test -f x || git commit -m "y"');
    expect(segments).toHaveLength(2);
  });

  test("; splits into two segments", () => {
    const { segments } = splitShellSegments("echo a; echo b");
    expect(segments).toHaveLength(2);
  });

  test("heredoc body excluded from segments", () => {
    const { segments } = splitShellSegments(
      "git commit -F - <<'EOF'\n--no-verify in body\nEOF",
    );

    for (const seg of segments) {
      expect(seg).not.toContain("--no-verify in body");
    }
  });
});

describe("extractCommandHead", () => {
  test("extracts git from git commit", () => {
    expect(extractCommandHead('git commit -m "test"')).toBe("git");
  });

  test("extracts echo from echo command", () => {
    expect(extractCommandHead('echo "hello"')).toBe("echo");
  });

  test("skips env var assignments", () => {
    expect(extractCommandHead("FOO=bar git commit")).toBe("git");
  });

  test("skips multiple env vars", () => {
    expect(extractCommandHead("HOME=/tmp PATH=/bin git status")).toBe("git");
  });

  test("returns null for empty string", () => {
    expect(extractCommandHead("")).toBe(null);
  });
});

describe("checkFileEdit .env pattern", () => {
  test.each([
    [".env"],
    [".env.local"],
    [".env.production"],
    ["config/.env"],
    ["config/.env.local"],
    [".env/secrets"],
    ["config\\.env"],
    ["config\\.env.local"],
  ])("blocks: %s", (filePath) => {
    const result = checkFileEdit(filePath);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain(".env");
  });
});

describe("checkFileEdit .git pattern", () => {
  test.each([
    [".git/config"],
    ["repo/.git/hooks/pre-commit"],
    ["C:\\repo\\.git\\config"],
  ])("blocks: %s", (filePath) => {
    const result = checkFileEdit(filePath);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain(".git");
  });
});

describe("getGitSafetyMode", () => {
  test("defaults to strict", () => {
    expect(getGitSafetyMode({})).toBe("strict");
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: undefined })).toBe(
      "strict",
    );
  });

  test("parses commit-guard", () => {
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: "commit-guard" })).toBe(
      "commit-guard",
    );
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: " COMMIT-GUARD " })).toBe(
      "commit-guard",
    );
  });

  test("parses advisory", () => {
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: "advisory" })).toBe(
      "advisory",
    );
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: " Advisory " })).toBe(
      "advisory",
    );
  });

  test("parses narrow", () => {
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: "narrow" })).toBe(
      "narrow",
    );
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: " NARROW " })).toBe(
      "narrow",
    );
  });

  test("falls back to strict on unknown values", () => {
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: "off" })).toBe("strict");
    expect(getGitSafetyMode({ CLAUDE_GIT_SAFETY_MODE: "permissive" })).toBe(
      "strict",
    );
  });
});

function simulateModeDecision(
  command: string,
  mode: "strict" | "commit-guard" | "advisory",
  branch: string | null,
): { denied: boolean; warned: boolean } {
  const commandResult = checkCommand(command);
  const commitCheck = isCommitCommand(command, commandResult.segments);
  const hasCommitAction = hasProtectedBranchCommitAction(
    command,
    commandResult.segments,
  );
  const hasImplicitForceLeasePush = hasImplicitProtectedBranchForceLeasePush(
    command,
    commandResult.segments,
  );
  const isProtected = branch ? PROTECTED_BRANCHES.includes(branch) : false;

  if (mode === "strict" && commandResult.blocked) {
    return { denied: true, warned: false };
  }

  if (
    mode !== "advisory" &&
    isProtected &&
    (hasCommitAction || hasImplicitForceLeasePush)
  ) {
    return { denied: true, warned: false };
  }

  if (mode !== "advisory" && commitCheck.isCommit) {
    const isLegitimateWip =
      commitCheck.hasNoVerify && commitCheck.hasWipMessage;
    if (commitCheck.hasNoVerify && !isLegitimateWip) {
      return { denied: true, warned: false };
    }
  }

  return { denied: false, warned: commandResult.blocked };
}

describe("runtime mode behavior", () => {
  test("strict denies destructive commands", () => {
    const result = simulateModeDecision(
      "git reset --hard",
      "strict",
      "feature/foo",
    );
    expect(result.denied).toBe(true);
    expect(result.warned).toBe(false);
  });

  test("commit-guard allows destructive commands but warns", () => {
    const result = simulateModeDecision(
      "git reset --hard",
      "commit-guard",
      "feature/foo",
    );
    expect(result.denied).toBe(false);
    expect(result.warned).toBe(true);
  });

  test("commit-guard blocks commits on protected branches", () => {
    const result = simulateModeDecision(
      'git commit -m "feat: x"',
      "commit-guard",
      "main",
    );
    expect(result.denied).toBe(true);
  });

  test("commit-guard blocks non-WIP --no-verify commits", () => {
    const result = simulateModeDecision(
      'git commit --no-verify -m "feat: x"',
      "commit-guard",
      "feature/foo",
    );
    expect(result.denied).toBe(true);
  });

  test("advisory never denies protected-branch commit attempts", () => {
    const result = simulateModeDecision(
      'git commit -m "feat: x"',
      "advisory",
      "main",
    );
    expect(result.denied).toBe(false);
  });

  test("advisory allows destructive commands with warnings", () => {
    const result = simulateModeDecision("git clean -fd", "advisory", "main");
    expect(result.denied).toBe(false);
    expect(result.warned).toBe(true);
  });
});
