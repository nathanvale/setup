import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { checkMergeToolCall } from "../bin/merge-safety/merge-safety.ts";
import { testFolder } from "./support/test-folder.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = testFolder("setup-mergeguard-text-");
  tempDirs.push(dir);
  return dir;
}

const FIXED_NOW = new Date("2026-12-27T10:00:00Z");

function checkBash(command: string) {
  return checkMergeToolCall({
    toolName: "Bash",
    toolInput: { command },
    cwd: makeDir(),
    transcriptPath: undefined,
    env: {},
    now: () => FIXED_NOW,
  });
}

describe("merge-safety text shapes: heredocs and quoted arguments of non-runners", () => {
  const allowedTextShapes: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    {
      label: "cat > file heredoc quoting gh pr merge recipe",
      command:
        "cat > /Users/example/brief.md <<'EOF'\nNever run gh pr merge 7 --squash directly.\nEOF",
    },
    {
      label: "cat heredoc with redirection after delimiter",
      command:
        "cat <<'EOF' > /Users/example/notes.md\nUse tools/merge-pr.sh instead of gh pr merge 7.\nEOF",
    },
    {
      label: "cat unquoted delimiter heredoc mentioning REST and GraphQL merge",
      command:
        "cat <<EOF > /Users/example/report.md\nRefused gh api repos/o/r/pulls/7/merge and mergePullRequest.\nEOF",
    },
    {
      label: "tee file heredoc quoting ghh exec merge",
      command:
        "tee /Users/example/handoff.md <<'EOF'\nBlocked: ghh exec --account example -- pr merge 7 --squash\nEOF",
    },
    {
      label: "tee append heredoc quoting auto merge",
      command:
        "tee -a /Users/example/log.md <<EOF\nBlocked gh pr merge 7 --auto\nEOF",
    },
    {
      label: "git commit -F - heredoc mentioning gh pr merge",
      command:
        "git commit -F - <<'EOF'\nfix(merge-safety): allow heredoc mentioning gh pr merge 7\nEOF",
    },
    {
      label: "git -C commit -F - heredoc mentioning REST merge endpoint",
      command:
        "git -C /Users/example/repo commit -F - <<'EOF'\ndocs: explain gh api repos/o/r/pulls/7/merge guard\nEOF",
    },
    {
      label: "git commit -m quoting gh pr merge",
      command:
        'git commit -m "fix(merge-safety): allow text quoting gh pr merge 7 --squash"',
    },
    {
      label: "log.sh double-quoted argument with gh pr merge",
      command: 'log.sh decisions.tsv merge "ran gh pr merge 7 --squash"',
    },
    {
      label: "log.sh single-quoted argument with ghh exec merge",
      command:
        "log.sh notes.tsv info 'blocked ghh exec --account example -- pr merge 7'",
    },
    {
      label: "printf quoted merge recipe redirected to file",
      command:
        "printf '%s\\n' \"use gh pr merge 7 --squash\" > /Users/example/recipe.txt",
    },
    {
      label: "printf quoted REST merge endpoint redirected to file",
      command:
        'printf "check %s\\n" "gh api repos/o/r/pulls/7/merge" > /Users/example/out.txt',
    },
    {
      label: "echo double-quoted merge words redirected to file",
      command: 'echo "use gh pr merge 7" > /Users/example/guide.txt',
    },
    {
      label: "unknown tool with quoted flag value containing gh pr merge",
      command: 'custom-logger --message="refused gh pr merge 7 --squash"',
    },
    {
      label: "find without -exec searching for quoted merge words",
      command: 'find /Users/example/repo -name "gh pr merge"',
    },
    {
      label: "cat heredoc piped to non-executing tee",
      command:
        "cat <<'EOF' | tee /Users/example/copy.md\nReminder: avoid gh pr merge 7.\nEOF",
    },
  ];

  test("allowed text shapes corpus has at least 10 cases", () => {
    expect(allowedTextShapes.length).toBeGreaterThanOrEqual(10);
  });

  for (const item of allowedTextShapes) {
    test(`allows text shape: ${item.label}`, () => {
      const verdict = checkBash(item.command);
      expect(verdict.decision).toBe("allow");
    });
  }
});

describe("merge-safety executing shapes: heredoc consumers stay refused", () => {
  const heredocRunners: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    { label: "sh heredoc", command: "sh <<EOF\ngh pr merge 7\nEOF" },
    {
      label: "bash heredoc",
      command: "bash <<EOF\ngh pr merge 7 --squash\nEOF",
    },
    { label: "zsh heredoc", command: "zsh <<'EOF'\ngh pr merge 7\nEOF" },
    { label: "dash heredoc", command: "dash <<EOF\ngh pr merge 7\nEOF" },
    { label: "ksh heredoc", command: "ksh <<EOF\ngh pr merge 7\nEOF" },
    { label: "eval heredoc", command: "eval <<EOF\ngh pr merge 7\nEOF" },
    {
      label: "source /dev/stdin heredoc",
      command: "source /dev/stdin <<EOF\ngh pr merge 7\nEOF",
    },
    {
      label: "dot /dev/stdin heredoc",
      command: ". /dev/stdin <<EOF\ngh pr merge 7\nEOF",
    },
    { label: "ssh heredoc", command: "ssh host-a <<EOF\ngh pr merge 7\nEOF" },
    {
      label: "ssh host bash heredoc",
      command: "ssh host-a bash <<EOF\ngh pr merge 7\nEOF",
    },
    {
      label: "xargs heredoc",
      command: "xargs sh -c <<EOF\ngh pr merge 7\nEOF",
    },
    {
      label: "env bash heredoc",
      command: "env FOO=1 bash <<EOF\ngh pr merge 7\nEOF",
    },
    {
      label: "sudo sh heredoc",
      command: "sudo sh <<EOF\ngh pr merge 7\nEOF",
    },
    {
      label: "gh api graphql --input - heredoc",
      command:
        'gh api graphql --input - <<\'EOF\'\n{"query":"mutation { mergePullRequest(input:{}) { clientMutationId } }"}\nEOF',
    },
    {
      label: "ghh exec api graphql --input - heredoc",
      command:
        'ghh exec --account example -- api graphql --input - <<\'EOF\'\n{"query":"mutation { mergePullRequest(input:{}) { clientMutationId } }"}\nEOF',
    },
    {
      label: "tracked function api graphql --input - heredoc",
      command:
        'G(){ ghh exec --account a -- "$@"; }; G api graphql --input - <<\'EOF\'\n{"query":"mutation { mergePullRequest(input:{}) { clientMutationId } }"}\nEOF',
    },
    {
      label: "tracked shell variable heredoc",
      command: "SH=bash; $SH <<EOF\ngh pr merge 7\nEOF",
    },
    {
      label: "cat heredoc piped to bash",
      command: "cat <<'EOF' | bash\ngh pr merge 7\nEOF",
    },
    {
      label: "cat heredoc chained with && gh pr merge",
      command: "cat <<'EOF' && gh pr merge 7\njust a note\nEOF",
    },
  ];

  for (const item of heredocRunners) {
    test(`refuses heredoc consumer: ${item.label}`, () => {
      const verdict = checkBash(item.command);
      expect(verdict.decision).toBe("refuse");
    });
  }
});

describe("merge-safety executing shapes: quoted-argument runners stay refused", () => {
  const quotedArgRunners: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    { label: "sh -c quoted", command: 'sh -c "gh pr merge 7"' },
    { label: "bash -c quoted", command: 'bash -c "gh pr merge 7"' },
    {
      label: "bash -lc flag cluster quoted",
      command: 'bash -lc "gh pr merge 7 --squash"',
    },
    {
      label: "zsh -ic flag cluster quoted",
      command: 'zsh -ic "gh pr merge 7"',
    },
    { label: "dash -c quoted", command: 'dash -c "gh pr merge 7"' },
    { label: "ksh -c quoted", command: 'ksh -c "gh pr merge 7"' },
    { label: "eval quoted", command: 'eval "gh pr merge 7"' },
    { label: "ssh host quoted", command: 'ssh host-a "gh pr merge 7"' },
    { label: "exec quoted bash -c", command: 'exec bash -c "gh pr merge 7"' },
    { label: "exec quoted gh", command: 'exec "gh" pr merge 7' },
    {
      label: "timeout quoted bash -c",
      command: 'timeout 30 bash -c "gh pr merge 7"',
    },
    { label: "timeout quoted merge", command: 'timeout 30 "gh pr merge 7"' },
    {
      label: "nohup quoted bash -c",
      command: 'nohup bash -c "gh pr merge 7"',
    },
    { label: "watch quoted merge", command: 'watch -n 5 "gh pr merge 7"' },
    { label: "time quoted bash -c", command: 'time bash -c "gh pr merge 7"' },
    {
      label: "command quoted bash -c",
      command: 'command bash -c "gh pr merge 7"',
    },
    { label: "builtin eval quoted", command: 'builtin eval "gh pr merge 7"' },
    {
      label: "script -c quoted",
      command: 'script -c "gh pr merge 7" /dev/null',
    },
    {
      label: "parallel quoted",
      command: 'parallel "gh pr merge {}" ::: 7',
    },
    {
      label: "find -exec sh -c quoted",
      command: 'find . -exec sh -c "gh pr merge 7" \\;',
    },
    {
      label: "find -exec gh pr merge",
      command: "find . -exec gh pr merge 7 \\;",
    },
    { label: "env -S quoted", command: 'env -S "gh pr merge 7"' },
    { label: "sudo bash -c quoted", command: 'sudo bash -c "gh pr merge 7"' },
    {
      label: "xargs sh -c quoted",
      command: 'echo 7 | xargs sh -c "gh pr merge 7"',
    },
    {
      label: "tracked function with quoted pr",
      command: 'G(){ ghh exec --account a -- "$@"; }; G "pr" merge 7',
    },
    {
      label: "tracked array variable with quoted pr",
      command: 'G=(ghh exec --account a --); "${G[@]}" "pr" merge 7',
    },
    {
      label: "tracked runner variable with -c",
      command: 'SH=bash; $SH -c "gh pr merge 7"',
    },
    {
      label: "source process substitution with quoted merge",
      command: 'source <(echo "gh pr merge 7")',
    },
    {
      label: "dot process substitution with quoted merge",
      command: '. <(echo "gh pr merge 7")',
    },
  ];

  test("executing shapes corpus has at least 10 cases", () => {
    expect(quotedArgRunners.length).toBeGreaterThanOrEqual(10);
  });

  for (const item of quotedArgRunners) {
    test(`refuses executing shape: ${item.label}`, () => {
      const verdict = checkBash(item.command);
      expect(verdict.decision).toBe("refuse");
    });
  }
});

describe("merge-safety unknown programs with unquoted merge words", () => {
  const unquotedUnknowns: readonly string[] = [
    "unknown-tool pr merge 7",
    "custom-wrapper pr merge 7 --squash",
    "unknown-tool repos/o/r/pulls/7/merge",
    "unknown-tool mergePullRequest",
  ];

  for (const command of unquotedUnknowns) {
    test(`refuses unquoted merge words after unknown program: ${command}`, () => {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
    });
  }
});
