import { describe, expect, test } from "bun:test";
import { PROTECTED_BRANCHES } from "../bin/git-safety/git-policy.ts";
import {
  checkCommand,
  checkFileEdit,
  checkNarrowCommand,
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

describe("narrow mode", () => {
  test.each([
    ["git push --force", "force-push"],
    ["git push -f origin feat/x", "force-push"],
    ["git push -uf origin feat/x", "force-push"],
    ["git push --force-with-lease", "force-push"],
    ["git push --force-with-lease=feat/x:abc123 origin feat/x", "force-push"],
    ["git push --force-if-includes origin feat/x", "force-push"],
    ["git push origin +feat/x", "force-push"],
    ["cd repo && git push --force-with-lease", "force-push"],
    ['sh -c "git push --force origin feat/x"', "force-push"],
    ["echo $(git push -f)", "force-push"],
    ["git push --mirror origin", "force-push"],
    ["git push origin --mirror", "force-push"],
    ["git reset --hard", "hard-reset"],
    ["git reset --hard origin/main", "hard-reset"],
    ["git -C /x reset --hard HEAD~1", "hard-reset"],
    ["bash -c 'git reset --hard'", "hard-reset"],
    ["git clean -f", "forced-clean"],
    ["git clean -fd", "forced-clean"],
    ["git clean -xdf", "forced-clean"],
    ["git clean --force -d", "forced-clean"],
    ["git -C /x clean -fdx", "forced-clean"],
    ["git restore .", "whole-tree-discard"],
    ["git restore -- .", "whole-tree-discard"],
    ["git restore :/", "whole-tree-discard"],
    ["git restore ':(top)'", "whole-tree-discard"],
    ["git checkout -- ':(top)'", "whole-tree-discard"],
    ['git rebase --exec "git clean -fd" main', "forced-clean"],
    ["git rebase -x 'git reset --hard' main", "hard-reset"],
    ['git rebase --exec="git push --force" main', "force-push"],
    ["git rebase -x'git clean -fd' main", "forced-clean"],
    ["git restore --staged --worktree .", "whole-tree-discard"],
    ["git restore -SW .", "whole-tree-discard"],
    ["git restore -W :/", "whole-tree-discard"],
    ["git checkout .", "whole-tree-discard"],
    ["git checkout -- .", "whole-tree-discard"],
    ["cd repo && git checkout -- .", "whole-tree-discard"],
    ["git restore -- . --staged", "whole-tree-discard"],
    ["git checkout -f main", "forced-switch"],
    ["git checkout --force feat/x", "forced-switch"],
    ["git checkout -fb feat/y", "forced-switch"],
    ["git switch -f main", "forced-switch"],
    ["git switch --discard-changes main", "forced-switch"],
    ["git add .", "stage-everything"],
    ["git add -A", "stage-everything"],
    ["git add --all", "stage-everything"],
    ["git add :/", "stage-everything"],
    ["git add ':(top)'", "stage-everything"],
    ["git add -- .", "stage-everything"],
    ["git -C /x add -A", "stage-everything"],
    ['git status && git add -A && git commit -m "x"', "stage-everything"],
    ["git worktree remove wt --force", "forced-worktree-remove"],
    ["git worktree remove -f wt", "forced-worktree-remove"],
    ["git worktree remove -f -f wt", "forced-worktree-remove"],
    ["git worktree remove -ff wt", "forced-worktree-remove"],
    ["git -C /x worktree remove --force wt", "forced-worktree-remove"],
    [
      "cd repo && git worktree remove .worktrees/wt --force",
      "forced-worktree-remove",
    ],
    ["git branch -D old", "forced-branch-delete"],
    ["git branch -D -r origin/old", "forced-branch-delete"],
    ["git branch --delete --force old", "forced-branch-delete"],
    ["git branch -d --force old", "forced-branch-delete"],
    ["git branch -df old", "forced-branch-delete"],
    ["git branch --delete -f old", "forced-branch-delete"],
    ["git -C /x branch -D old", "forced-branch-delete"],
  ])("refuses %s as %s", (command, ruleId) => {
    const verdict = checkNarrowCommand(command);
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision !== "refuse") return;
    expect<string>(verdict.ruleId).toBe(ruleId);
    expect(verdict.reason.length).toBeGreaterThan(0);
    expect(verdict.saferWay.length).toBeGreaterThan(0);
  });

  test("git add . carries its reason and safer way", () => {
    const verdict = checkNarrowCommand("git add .");
    expect(verdict).toMatchObject({
      decision: "refuse",
      reason: "Stages every file, including ones you did not mean to commit.",
      saferWay: "Stage named paths: git add <path> <path>",
    });
  });

  test.each([
    ["git add src/a.ts"],
    ["git add src/a.ts src/b.ts"],
    ['git commit -am "x"'],
    ['git commit -a -m "x"'],
    ["git push"],
    ["git push -u origin feat/x"],
    ["git push --no-force-with-lease origin feat/x"],
    ["git branch -d old"],
    ["git branch --delete old"],
    ["git branch -f feat/x main"],
    ["git worktree remove wt"],
    ["git worktree add -f wt main"],
    ["git stash drop"],
    ["rm -rf dist"],
    ["git reset --soft HEAD~1"],
    ["git reset HEAD src/a.ts"],
    ["git restore src/a.ts"],
    ["git restore --staged src/a.ts"],
    ["git restore --staged ."],
    ["git restore -S :/"],
    ["git checkout feat/x"],
    ["git checkout -b feat/y"],
    ["git switch main"],
    ["git switch -c feat/z"],
    ['git rebase -x "bun test" main'],
    ["git rebase -x'bun test' main"],
    ["git clean -n"],
    ['echo "git push --force"'],
    [
      `git commit -F - <<'EOF'
feat: x

Never run git push --force, git add . or git reset --hard here.
EOF`,
    ],
    [
      `git commit -m "$(cat <<'EOF'
feat: x

Never run git push --force, git add . or git reset --hard here.
EOF
)"`,
    ],
  ])("allows %s", (command) => {
    expect(checkNarrowCommand(command).decision).toBe("allow");
  });

  test("git worktree remove --force carries its reason and safer way", () => {
    expect(checkNarrowCommand("git worktree remove wt --force")).toMatchObject({
      decision: "refuse",
      reason:
        "Deletes the worktree folder with its uncommitted and untracked files, which git cannot restore.",
      saferWay:
        "Check it is clean with git -C <path> status --short, then remove it: git worktree remove <path>",
    });
  });

  test("git branch -D carries its reason and safer way", () => {
    expect(checkNarrowCommand("git branch -D old")).toMatchObject({
      decision: "refuse",
      reason: "Deletes the branch even when its commits are merged nowhere.",
      saferWay:
        "Delete it only once merged: git branch -d <branch> (after a squash merge, git fetch --no-prune first)",
    });
  });

  test.each([
    ["git stash drop", "stash drop"],
    ["git checkout main -- src/a.ts", "overwrites files without backup"],
    ['python3 -c "print(1)"', "Inline interpreter execution"],
  ])("allows %s with the strict reason as a warning", (command, fragment) => {
    const verdict = checkNarrowCommand(command);
    expect(verdict.decision).toBe("allow");
    if (verdict.decision !== "allow") return;
    expect(verdict.warnings.join("\n")).toContain(fragment);
  });

  test("allows unbalanced input with a warning", () => {
    const verdict = checkNarrowCommand('git commit -m "unterminated');
    expect(verdict.decision).toBe("allow");
    if (verdict.decision !== "allow") return;
    expect(verdict.warnings.join("\n")).toContain("Unbalanced shell input");
  });

  test("ordinary commands carry no warnings", () => {
    expect(checkNarrowCommand("git add src/a.ts")).toEqual({
      decision: "allow",
      warnings: [],
    });
  });
});

describe("strict mode is unchanged by narrow mode", () => {
  test.each([
    ["git add ."],
    ["git add -A"],
    ["git push --force-with-lease origin feat/x"],
  ])("still allows %s", (command) => {
    expect(checkCommand(command).blocked).toBe(false);
  });

  test.each([
    ["git branch -D old"],
    ["git stash drop"],
    ['git commit -m "unterminated'],
    ["git reset --hard"],
  ])("still blocks %s", (command) => {
    expect(checkCommand(command).blocked).toBe(true);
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
