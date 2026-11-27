import { describe, expect, test } from "bun:test";
import {
  checkCommand,
  hasImplicitProtectedBranchForceLeasePush,
  hasProtectedBranchCommitAction,
} from "../bin/git-safety/git-safety.ts";

describe("git-safety worktree patterns", () => {
  describe("git worktree remove --force", () => {
    test.each([
      ["git worktree remove foo --force"],
      ["git worktree remove foo -f"],
      ["git -C /repo worktree remove foo --force"],
      ["git -C /repo worktree remove foo -f"],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("Force-removing a worktree");
    });

    test.each([
      ["git worktree remove foo"],
      ["git worktree list"],
      ['echo "git worktree remove foo --force"'],
      ["echo git worktree remove foo --force"],
    ])("allows: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(false);
    });
  });

  describe("rm -rf .worktrees/", () => {
    test.each([
      ["rm -rf /path/.worktrees/"],
      ["/bin/rm -rf /path/.worktrees/"],
      ["rm -rf .worktrees"],
      ["rm -fr .worktrees/feat-branch"],
      ["rm -r -f .worktrees"],
      ["rm -f -r .worktrees/"],
      ["rm -rf -- .worktrees"],
      ["rm -r -f -- .worktrees/foo"],
      ["rm --recursive --force .worktrees/foo"],
      ["rm --recursive -f .worktrees/"],
      ["rm -r --force .worktrees/bar"],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("Deleting .worktrees/ directly bypasses");
    });

    test.each([
      ["rm -rf /tmp/test.worktrees-backup"],
      ["rm -r .worktrees"],
      ["rm .worktrees"],
      ["echo rm -rf .worktrees"],
      ['echo "rm -rf .worktrees"'],
    ])("allows: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(false);
    });
  });
});

describe("git stash destructive operations", () => {
  describe("git stash drop", () => {
    test.each([
      ["git stash drop"],
      ["git stash drop stash@{0}"],
      ["git stash drop stash@{2}"],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("stash drop");
    });
  });

  describe("git stash clear", () => {
    test.each([["git stash clear"]])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("stash clear");
    });
  });

  describe("safe stash operations", () => {
    test.each([
      ["git stash"],
      ["git stash list"],
      ["git stash show"],
      ["git stash show stash@{0}"],
      ["git stash pop"],
      ["git stash apply"],
      ["git stash apply stash@{1}"],
      ['git stash push -m "work in progress"'],
    ])("allows: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(false);
    });
  });
});

describe("git branch force delete variants", () => {
  test.each([
    ["git branch -D feature/foo"],
    ["git branch --delete --force feature/foo"],
    ["git branch -d -f feature/foo"],
    ["git branch -df feature/foo"],
  ])("blocks: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
  });
});

describe("mixed-quote flag bypass attempts", () => {
  test.each([
    ['git push --fo"rce" origin main'],
    ["git reset --ha'rd'"],
    ['git clean -f"d"'],
  ])("blocks mixed-quote flag bypass: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
  });
});

describe("git push --force-with-lease on protected branches", () => {
  test.each([
    ["git push --force-with-lease origin main"],
    ["git push --force-with-lease origin master"],
    ["git push --force-if-includes origin main"],
    ["git push --force-with-lease=origin/main origin main"],
    ["git push --force-with-lease=refs/heads/main"],
    ["git push --force-with-lease=main"],
    ["git push --force-with-lease origin HEAD:refs/heads/main"],
    ["git push --force-if-includes origin HEAD:refs/heads/master"],
    ["git push --force-with-lease HEAD:refs/heads/main"],
    ["git push --force-if-includes refs/heads/master"],
  ])("blocks on protected branch: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("protected branch");
  });

  test.each([
    ["git push --force-with-lease origin feat/my-feature"],
    ["git push --force-with-lease origin dev"],
    ["git push --force-if-includes origin feat/auth"],
    ["git push --force-with-lease=origin/feat/my-feature"],
  ])("allows on feature branch: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(false);
  });

  test.each([
    ["git push --force-with-lease"],
    ["git push --force-if-includes"],
    ["git push origin --force-with-lease"],
    ["git push upstream --force-if-includes"],
    ["env FOO=1 git push --force-with-lease"],
    ['sh -c "git push --force-if-includes"'],
  ])(
    "detects implicit lease-force push targeting upstream branch: %s",
    (command) => {
      expect(hasImplicitProtectedBranchForceLeasePush(command)).toBe(true);
    },
  );

  test.each([
    ["git push --force-with-lease origin feat/my-feature"],
    ["git push --force-if-includes origin HEAD:feat/my-feature"],
    ["git push --force-with-lease origin main"],
    ["git push --force-with-lease refs/heads/main"],
  ])("does not mark explicit refspec pushes as implicit: %s", (command) => {
    expect(hasImplicitProtectedBranchForceLeasePush(command)).toBe(false);
  });
});

describe("git push protected branch deletion", () => {
  test.each([
    ["git push origin --delete main"],
    ["git push origin --delete master"],
    ["git push origin --delete refs/heads/main"],
    ["git push origin --delete refs/heads/master"],
    ["git push --delete main"],
    ["git push --delete refs/heads/main"],
    ["git push --delete=main"],
    ["git push --delete=refs/heads/main"],
    ["git push -d main"],
    ["git push -d refs/heads/main"],
    ["git push -d origin main"],
    ["git push -d origin refs/heads/main"],
    ["git push origin :main"],
    ["git push origin :refs/heads/main"],
    ["git push upstream :refs/heads/master"],
    ["git push :main"],
    ["git push :refs/heads/main"],
  ])("blocks protected branch deletion: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("Deleting protected remote branches");
  });

  test.each([
    ["git push origin --delete feat/my-feature"],
    ["git push origin --delete refs/heads/feat/my-feature"],
    ["git push --delete=feat/my-feature"],
    ["git push -d feat/my-feature"],
    ["git push -d origin feat/my-feature"],
    ["git push origin :feat/my-feature"],
  ])("allows non-protected branch deletion: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(false);
  });
});

describe("git push force by +refspec", () => {
  test.each([
    ["git push +HEAD:refs/heads/main"],
    ["git push origin +HEAD:refs/heads/main"],
    ["git push +main"],
  ])("blocks force push via +refspec: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("Force push");
  });
});

describe("git push mirror/prune protections", () => {
  test.each([
    ["git push --mirror origin"],
    ["git push --mirror"],
    ["git push --prune origin"],
    ["git push --prune"],
  ])("blocks destructive push mode: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toMatch(/--mirror|--prune/);
  });
});

describe("protected-branch commit action detection", () => {
  test.each([
    ['git commit -m "feat: x"'],
    ['env FOO=1 git commit -m "feat: x"'],
    ["sh -c \"git commit -m 'feat: x'\""],
    ["git cherry-pick abc123"],
    ["env FOO=1 git cherry-pick abc123"],
    ["git revert abc123"],
    ["git merge feature/foo"],
    ["git merge --no-ff feature/foo"],
    ["git merge --commit feature/foo"],
  ])("detects commit-creating action: %s", (command) => {
    expect(hasProtectedBranchCommitAction(command)).toBe(true);
  });

  test.each([
    ["git cherry-pick -n abc123"],
    ["git cherry-pick --no-commit abc123"],
    ["git cherry-pick --abort"],
    ["git cherry-pick --continue"],
    ["git revert --abort"],
    ["git revert --continue"],
    ["git revert -n abc123"],
    ["git revert --no-commit abc123"],
    ["git merge --squash feature/foo"],
    ["git merge --no-commit feature/foo"],
    ["git merge --ff-only feature/foo"],
    ["git merge --abort"],
    ["git merge --continue"],
    ["git status"],
  ])("does not detect non-commit action: %s", (command) => {
    expect(hasProtectedBranchCommitAction(command)).toBe(false);
  });

  test("commit-creation table: control-flow, suppression, compound commands", () => {
    const cases: ReadonlyArray<readonly [string, boolean]> = [
      ["git commit", true],
      ["git commit --no-commit", true],
      ["git cherry-pick abc123", true],
      ["git cherry-pick --abort", false],
      ["git cherry-pick --quit", false],
      ["git cherry-pick --skip", false],
      ["git cherry-pick -n abc123", false],
      ["git cherry-pick -xn abc123", false],
      ["git cherry-pick -x abc123", true],
      ["git revert --no-commit abc123", false],
      ["git revert --quit", false],
      ["git revert --skip", false],
      ["git revert abc123", true],
      ["git merge feature/foo", true],
      ["git merge --squash feature/foo", false],
      ["git merge --ff-only feature/foo", false],
      ["git merge --no-commit feature/foo", false],
      ["git merge --continue", false],
      ["git merge --quit", false],
      ["git merge -n feature/foo", true],
      ["git merge --skip feature/foo", true],
      ["git fetch && git merge --no-commit feature/foo", false],
      ["git fetch && git merge feature/foo", true],
      ["git cherry-pick --abort; git cherry-pick abc123", true],
      ["git status | cat; git revert -n abc123", false],
      ["git fetch origin && git status", false],
    ];
    for (const [command, expected] of cases) {
      expect(hasProtectedBranchCommitAction(command), command).toBe(expected);
    }
  });
});

describe("git history/ref destructive operations", () => {
  describe("git filter-branch", () => {
    test.each([
      ['git filter-branch --tree-filter "rm -rf secrets" -- --all'],
      ['git filter-branch --env-filter "export GIT_AUTHOR_NAME=x" HEAD'],
      ["git -C /repo filter-branch --subdirectory-filter dir -- --all"],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("filter-branch");
    });
  });

  describe("git reflog expire", () => {
    test.each([
      ["git reflog expire --expire=now --all"],
      ["git reflog expire --expire=all"],
      ["git reflog expire --expire=now refs/heads/main"],
      ["git -C /repo reflog expire --expire=now"],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("reflog expire");
    });

    test.each([["git reflog"], ["git reflog show"], ["git reflog show HEAD"]])(
      "allows: %s",
      (command) => {
        const result = checkCommand(command);
        expect(result.blocked).toBe(false);
      },
    );
  });

  describe("git update-ref -d/--delete", () => {
    test.each([
      ["git update-ref -d refs/heads/feature/foo"],
      ["git update-ref --delete refs/tags/v1"],
      ["git -C /repo update-ref -d HEAD"],
      ["git update-ref --delete refs/heads/main"],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("update-ref");
    });

    test.each([
      ["git update-ref refs/heads/main abc123"],
      ["git update-ref refs/tags/v2 abc123"],
    ])("allows: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(false);
    });
  });

  describe("git gc --prune=now/all", () => {
    test.each([
      ["git gc --prune=now"],
      ["git gc --prune=all"],
      ["git gc --aggressive --prune=now"],
      ["git -C /repo gc --prune=now"],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("gc --prune=now");
    });

    test.each([
      ["git gc"],
      ["git gc --aggressive"],
      ["git gc --auto"],
      ["git gc --prune=2weeks"],
    ])("allows: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(false);
    });
  });
});

describe("git reset --merge", () => {
  test.each([
    ["git reset --merge"],
    ["git reset --merge HEAD~1"],
    ["git reset --merge abc123"],
    ["git -C /repo reset --merge"],
  ])("blocks: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("reset --merge");
  });

  test.each([
    ["git reset --soft HEAD~1"],
    ["git reset --mixed HEAD~1"],
    ["git reset HEAD~1"],
    ["git reset"],
  ])("allows: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(false);
  });
});
