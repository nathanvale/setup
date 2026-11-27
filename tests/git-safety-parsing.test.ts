import { describe, expect, test } from "bun:test";
import { checkCommand, isCommitCommand } from "../bin/git-safety/git-safety.ts";

describe("git checkout <ref> -- <path>", () => {
  test.each([
    ["git checkout HEAD -- file.txt"],
    ["git checkout abc123 -- src/"],
    ["git checkout main -- package.json"],
    ["git checkout HEAD -- src/index.ts"],
    ["git checkout -- file.txt"],
  ])("blocks: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("checkout");
  });

  test.each([
    ["git checkout HEAD file.txt"],
    ["git checkout main src/"],
    ["git checkout abc123 lib/utils.ts"],
  ])("blocks ref + path without --: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("checkout");
  });

  test.each([
    ["git checkout feature-branch"],
    ["git checkout -b new-branch"],
    ["git checkout -b feat/auth main"],
    ["git checkout -b new-branch base-branch"],
  ])("allows: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(false);
  });
});

describe("git rebase --exec with destructive commands", () => {
  test.each([
    ['git rebase --exec "git reset --hard" HEAD~3'],
    ['git rebase -x "git clean -f" HEAD~2'],
    ['git rebase --exec="git push --force" main'],
  ])("blocks: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("rebase --exec");
  });

  test.each([
    ['git rebase --exec "echo test" HEAD~3'],
    ["git rebase main"],
    ["git rebase --continue"],
    ["git rebase --abort"],
  ])("allows: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(false);
  });
});

describe("git restore destructive operations", () => {
  test.each([
    ["git restore file.txt"],
    ["git restore src/index.ts"],
    ["git restore src/"],
  ])("blocks restore <path> without --staged: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("restore");
  });

  test.each([
    ["git restore --source=HEAD file.txt"],
    ["git restore --source=main src/index.ts"],
    ["git restore --source HEAD -- file.txt"],
  ])("blocks restore --source with paths: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("restore");
  });

  test.each([
    ["git restore --staged file.txt"],
    ["git restore --staged src/index.ts"],
    ["git restore -S file.txt"],
  ])("allows restore --staged: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(false);
  });
});

describe("find destructive operations", () => {
  describe("find -delete", () => {
    test.each([
      ['find . -name "*.log" -delete'],
      ['/custom/bin/find . -name "*.log" -delete'],
      ["find /tmp -type f -delete"],
      ["find . -empty -delete"],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("find");
    });
  });

  describe("find -exec rm", () => {
    test.each([
      ["find /tmp -exec rm {} \\;"],
      ["/custom/bin/find /tmp -exec /bin/rm {} \\;"],
      ["find . -exec rm -f {} +"],
      ['find . -name "*.tmp" -exec rm -rf {} \\;'],
    ])("blocks: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(true);
      expect(result.reason).toContain("find");
    });
  });

  describe("safe find operations", () => {
    test.each([
      ['find . -name "*.ts"'],
      ["find . -type f -print"],
      ['find . -name "*.log" -print0'],
      ["find . -maxdepth 1 -type d"],
    ])("allows: %s", (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(false);
    });
  });
});

describe("isCommitCommand", () => {
  test.each([
    ['git commit -m "feat: test"', true],
    ["git status", false],
    ['echo git commit -m "feat: test"', false],
    ['git add . && git commit -m "feat: test"', true],
  ])("detects commit command: %s", (command, expected) => {
    const result = isCommitCommand(command);
    expect(result.isCommit).toBe(expected);
  });

  test.each([
    ['git commit --no-verify -m "feat: test"', true],
    ['git commit -n -m "feat: test"', true],
    ['git commit -m "feat: test"', false],
  ])("detects no-verify flags: %s", (command, expected) => {
    const result = isCommitCommand(command);
    expect(result.hasNoVerify).toBe(expected);
  });

  test.each([
    ['git commit --no-verify -m "chore(wip): checkpoint"', true],
    ['git commit -n -m "wip: checkpoint"', true],
    ['git commit -n -m "feat: checkpoint"', false],
  ])("detects WIP messages: %s", (command, expected) => {
    const result = isCommitCommand(command);
    expect(result.hasWipMessage).toBe(expected);
  });
});

describe("issue 1: heredoc body excluded from flag scanning", () => {
  test("heredoc mentioning --no-verify does not trigger hasNoVerify", () => {
    const cmd = `git commit -F - <<'EOF'\nThis mentions --no-verify\nEOF`;
    const result = isCommitCommand(cmd);
    expect(result.isCommit).toBe(true);
    expect(result.hasNoVerify).toBe(false);
  });

  test("heredoc inside $() does not trigger false positive on --no-verify text", () => {
    const cmd = `git commit -m "$(cat <<'EOF'\n--no-verify text\nEOF\n)"`;
    const result = isCommitCommand(cmd);
    expect(result.isCommit).toBe(true);
    expect(result.hasNoVerify).toBe(false);
  });

  test("heredoc mentioning blocked pattern does not trigger block", () => {
    const cmd = `cat <<'EOF'\ngit reset --hard HEAD\nEOF`;
    const result = checkCommand(cmd);
    expect(result.blocked).toBe(false);
  });

  test("heredoc inside $() inside double quotes is not reported as unbalanced", () => {
    const cmd = `git commit -m "$(cat <<'EOF'\nCommit message here.\nEOF\n)"`;
    const result = checkCommand(cmd);
    expect(result.blocked).toBe(false);
  });

  test("blocked patterns in heredoc commit message body are not incorrectly blocked", () => {
    const cmd = `git commit -m "$(cat <<'EOF'\nfix(hooks): prevent false positives\n\nThe --no-verify flag should only be used for WIP commits.\nNever use git push --force on shared branches.\nEOF\n)"`;
    const result = checkCommand(cmd);
    expect(result.blocked).toBe(false);
    const commit = isCommitCommand(cmd);
    expect(commit.isCommit).toBe(true);
    expect(commit.hasNoVerify).toBe(false);
  });

  test("heredoc commit via $() with unquoted delimiter also works", () => {
    const cmd = `git commit -m "$(cat <<EOF\nSome message with --force text.\nEOF\n)"`;
    const result = checkCommand(cmd);
    expect(result.blocked).toBe(false);
  });
});

describe("issue 2: || recognized as segment boundary", () => {
  test("git diff --quiet || git commit detects commit", () => {
    const result = isCommitCommand('git diff --quiet || git commit -m "auto"');
    expect(result.isCommit).toBe(true);
  });

  test("test -f lock || git commit detects commit", () => {
    const result = isCommitCommand('test -f lock || git commit -m "safe"');
    expect(result.isCommit).toBe(true);
  });

  test("|| chained destructive command is still blocked", () => {
    const result = checkCommand("echo ok || git reset --hard");
    expect(result.blocked).toBe(true);
  });

  test("scans all chained commit segments for --no-verify usage", () => {
    const result = isCommitCommand(
      'git commit -m "ok" && git commit --no-verify -m "feat: skip hooks"',
    );
    expect(result.isCommit).toBe(true);
    expect(result.hasNoVerify).toBe(true);
    expect(result.hasWipMessage).toBe(false);
  });

  test("all --no-verify commits must be WIP to be considered legitimate", () => {
    const result = isCommitCommand(
      'git commit -n -m "wip: checkpoint" && git commit --no-verify -m "feat: real change"',
    );
    expect(result.isCommit).toBe(true);
    expect(result.hasNoVerify).toBe(true);
    expect(result.hasWipMessage).toBe(false);
  });
});

describe("issue 3: quoted content does not trigger false positives", () => {
  test.each([
    ['echo "git reset --hard HEAD"'],
    ['echo "git stash drop"'],
    ['echo "git clean -f ."'],
    ['echo "find . -delete"'],
    ['echo "git push --force"'],
    ['echo "git branch -D feature"'],
    ["printf git reset --hard"],
  ])("allows: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(false);
  });

  test("unquoted destructive commands are still blocked", () => {
    expect(checkCommand("git reset --hard").blocked).toBe(true);
    expect(checkCommand("git stash drop").blocked).toBe(true);
    expect(checkCommand("git clean -f .").blocked).toBe(true);
  });
});

describe("issue 4: git global options do not bypass safety checks", () => {
  test.each([
    ["git -C /repo reset --hard"],
    ["/custom/bin/git reset --hard"],
    ['git reset "--hard"'],
    ["git -c core.autocrlf=false clean -fd"],
    ["/custom/homebrew/bin/git push --force origin main"],
    ['git push "--force" origin main'],
    ["git --git-dir=.git --work-tree=. stash drop"],
  ])("blocks destructive git command with globals: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
  });

  test.each([
    ['git -C /repo commit -m "feat: test"', true],
    ['/custom/bin/git commit -m "feat: test"', true],
    ['git -c core.editor=true commit -n -m "wip: checkpoint"', true],
    ['git diff --quiet || git -C /repo commit -m "feat: test"', true],
    ['env FOO=1 git commit -m "feat: test"', true],
    ['env -u CI git commit --no-verify -m "chore(wip): checkpoint"', true],
    ['command git commit -m "feat: test"', true],
    ['time git commit -m "feat: test"', true],
    ['time -f %E git commit -m "feat: test"', true],
    ['time -o /tmp/t.log git commit -m "feat: test"', true],
    ['nice -n 10 git commit -m "feat: test"', true],
    ['nohup git commit -m "feat: test"', true],
    ['sudo git commit -m "feat: test"', true],
    ['sudo -u root git commit -m "feat: test"', true],
    ['sudo --user root git commit -m "feat: test"', true],
    ['sudo --user=root git commit -m "feat: test"', true],
    ['stdbuf -o0 git commit -m "feat: test"', true],
  ])(
    "detects commit command with globals/chaining: %s",
    (command, expected) => {
      const result = isCommitCommand(command);
      expect(result.isCommit).toBe(expected);
    },
  );

  test("commit message mentioning --no-verify does not count as bypass flag", () => {
    const result = isCommitCommand(
      'git commit -m "docs: explain when to use --no-verify"',
    );
    expect(result.isCommit).toBe(true);
    expect(result.hasNoVerify).toBe(false);
  });

  test("quoted --no-verify flag is still detected", () => {
    const result = isCommitCommand('git commit "--no-verify" -m "feat: x"');
    expect(result.isCommit).toBe(true);
    expect(result.hasNoVerify).toBe(true);
  });

  test("wip text in unrelated args does not allow --no-verify", () => {
    const result = isCommitCommand(
      'git commit --no-verify --author "wip: bot <bot@example.com>" -m "feat: real change"',
    );
    expect(result.isCommit).toBe(true);
    expect(result.hasNoVerify).toBe(true);
    expect(result.hasWipMessage).toBe(false);
  });
});

describe("issue 4b: ANSI-C quoting does not bypass safety checks", () => {
  test.each([
    ["git reset $'--hard'"],
    ["git push $'--force'"],
    ["git clean $'-f'"],
    ["git clean $'-fd'"],

    ["git reset $'--ha\\x72d'"],
    ["git push $'--fo\\x72ce'"],
    ["git reset $'--ha\\162d'"],
    ["git clean $'-\\x66d'"],
  ])("blocks: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
  });
});

describe("issue 055: backslash escapes do not bypass safety checks", () => {
  test.each([
    ["git reset \\--hard"],
    ["git push \\--force origin main"],
    ["git clean \\-f"],
    ["git clean \\-fd"],
    ["git checkout \\-- ."],
  ])("blocks: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
  });

  test.each([['git commit -m "escaped \\n newline"'], ["git log --oneline"]])(
    "allows: %s",
    (command) => {
      const result = checkCommand(command);
      expect(result.blocked).toBe(false);
    },
  );
});

describe("issue 5: shell indirection does not bypass safety checks", () => {
  test.each([
    ['sh -c "git reset --hard"'],
    ['bash -lc "git clean -fd"'],
    ['dash -c "git push --force origin main"'],
    ['ksh -c "git reset --hard"'],
    ["env git reset --hard"],
    ["env --chdir /tmp git reset --hard"],
    ["env -C /tmp git reset --hard"],
    ["env -a myname git reset --hard"],
    ["env --argv0=myname git reset --hard"],
    ["command git reset --hard"],
    ["time git clean -fd"],
    ["time -f %E git clean -fd"],
    ["nice -n 5 git push --force origin main"],
    ["nohup git reset --hard"],
    ["sudo git reset --hard"],
    ["sudo -u root git reset --hard"],
    ["sudo --user root git reset --hard"],
    ["stdbuf -o0 git reset --hard"],
    ["chrt -r 1 git reset --hard"],
    ["ionice -c3 git reset --hard"],
    ["setsid git reset --hard"],
    ["bash <<'EOF'\ngit reset --hard\nEOF"],
    ["ksh <<EOF\ngit push --force origin main\nEOF"],
    ['fish -c "git reset --hard"'],
    ['pwsh -c "git reset --hard"'],
    ["python - <<'PY'\nimport os\nos.system(\"git reset --hard\")\nPY"],
    ['eval "git push --force origin main"'],
    ["python -c \"import os; os.system('git push --force origin main')\""],
    ["node -e \"require('child_process').execSync('git reset --hard')\""],
    ["ruby -e \"system('git clean -fd')\""],
    ['printf "%s\\n" "git push --delete=main" | sh'],
    ['printf "%s\\n" "git push --delete=main" | bash -s'],
    ['printf "%s\\n" "git push --delete=main" | xargs -I{} sh -c "{}"'],
    ['printf "%s\\n" "git push --delete=main" | xargs -I{} bash -lc "{}"'],
    ['printf "%s\\n" "foo" | xargs git reset --hard'],
    ['echo "$(git reset --hard)"'],
    ["echo `git clean -fd`"],
  ])("blocks destructive command via indirection: %s", (command) => {
    const result = checkCommand(command);
    expect(result.blocked).toBe(true);
  });

  test("unbalanced shell input fails closed", () => {
    const result = checkCommand('git reset --hard "unterminated');
    expect(result.blocked).toBe(true);
    expect(result.reason).toContain("Unbalanced shell input");
  });

  test("excessive shell nesting fails closed", () => {
    const result = checkCommand(
      'sh -c "sh -c \\"sh -c \\\\\\"sh -c \\\\\\\\\\\\\\"sh -c \\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"git reset --hard\\\\\\\\\\\\\\\\\\\\\\\\\\\\\\"\\\\\\\\\\\\\\"\\\\\\\\"\\\\""',
    );
    expect(result.blocked).toBe(true);
    expect(result.reason ?? "").toMatch(
      /nesting too deep|Unbalanced shell input/i,
    );
  });
});

describe("git subcommand dispatch is immune to prototype pollution", () => {
  test("blocks: git toString; git push --force origin main", () => {
    const result = checkCommand("git toString; git push --force origin main");
    expect(result.blocked).toBe(true);
  });

  test("blocks: git constructor && git reset --hard", () => {
    const result = checkCommand("git constructor && git reset --hard");
    expect(result.blocked).toBe(true);
  });

  test("pins current behavior: nice -n git reset --hard is not blocked (no crash)", () => {
    const result = checkCommand("nice -n git reset --hard");
    expect(result.blocked).toBe(false);
  });
});
