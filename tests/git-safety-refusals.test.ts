import { describe, expect, test } from "bun:test";
import {
  checkCommand,
  checkNarrowCommand,
} from "../bin/git-safety/git-safety.ts";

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
    ["git worktree add remove -f main"],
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
        "Check it is clean with git -C <path> status --short --ignored, then remove it: git worktree remove <path>",
    });
  });

  test("git branch -D carries its reason and safer way", () => {
    expect(checkNarrowCommand("git branch -D old")).toMatchObject({
      decision: "refuse",
      reason: "Deletes the branch even when its commits are merged nowhere.",
      saferWay:
        "Delete it only once merged: git branch -d <branch> (after a squash merge, run it while origin/<branch> still exists, before any pruning fetch)",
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
