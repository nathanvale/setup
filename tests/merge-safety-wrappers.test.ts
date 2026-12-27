import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  const dir = testFolder("setup-mergeguard-wrap-");
  tempDirs.push(dir);
  return dir;
}

const FIXED_NOW = new Date("2026-12-27T10:00:00Z");

function checkBash(
  command: string,
  options: {
    readonly cwd?: string;
    readonly env?: Record<string, string>;
  } = {},
) {
  return checkMergeToolCall({
    toolName: "Bash",
    toolInput: { command },
    cwd: options.cwd ?? makeDir(),
    transcriptPath: undefined,
    env: options.env ?? {},
    now: () => FIXED_NOW,
  });
}

describe("merge-safety finding 1: shell functions wrapping gh or ghh", () => {
  test("refuses lowercase function g wrapping ghh exec as direct gh pr merge", () => {
    const verdict = checkBash(
      'g(){ ghh exec --account a -- "$@"; }; g pr merge 7 -R o/r --squash',
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.cause).toContain("gh pr merge");
      expect(verdict.repair).toContain("merge-pr.sh");
    }
  });

  test("refuses uppercase function G and keyword function forms", () => {
    const cases: readonly string[] = [
      'G(){ ghh exec --account a -- "$@"; }; G pr merge 7 --squash',
      'function g { ghh exec --account a -- "$@"; }; g pr merge 7',
      'function G() {\n  gh -R o/r "$@"\n}\nG pr merge 7 --auto',
      'a(){ ghh exec --account a -- "$@"; }; b(){ a "$@"; }; b pr merge 7',
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toContain("gh pr merge");
      }
    }
  });

  test("refuses graphql file query invoked through a tracked shell function", () => {
    const dir = makeDir();
    const queryFile = join(dir, "merge.graphql");
    writeFileSync(
      queryFile,
      'mutation { mergePullRequest(input: { pullRequestId: "PR_1" }) { clientMutationId } }\n',
    );
    const verdict = checkBash(
      `g(){ ghh exec --account a -- "$@"; }; g api graphql -F query=@${queryFile}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.cause).toContain("GraphQL merge mutation");
    }
  });

  test("refuses merges through functions whose body pipes, redirects, or lists the wrapped call", () => {
    const cases: readonly string[] = [
      'G() { ghh exec --account a -- "$@" 2>&1 | grep -v "^x"; }; G pr view 7; G pr merge 7 --squash --match-head-commit abc',
      'g() { ghh exec --account a -- "$@" 2>&1 | grep -v "^x:"; }; g pr merge 7 --repo o/r --squash | tail -1',
      'g() { ghh exec --account a -- "$@" >/dev/null; }; g pr merge 7',
      'g() { ghh exec --account a -- "$@" > /dev/null; }; g pr merge 7',
      'g() { ghh exec --account a -- "$@" | tee log; }; g pr merge 7',
      'g() { ghh exec --account a -- "$@" || true; }; g pr merge 7',
      'g() { ghh exec --account a -- "$@"; echo done; }; g pr merge 7',
      'a() { ghh exec --account a -- "$@" 2>&1 | grep -v "^x"; }; b() { a "$@" | tee log; }; b pr merge 7',
      "G='ghh exec --account a -- 2>&1 | grep -v x'; $G pr merge 7",
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toContain("gh pr merge");
        expect(verdict.repair).toContain("merge-pr.sh");
      }
    }
  });

  test("refuses graphql file query through a piped function body without relying on backstop", () => {
    const dir = makeDir();
    const queryFile = join(dir, "merge.graphql");
    writeFileSync(
      queryFile,
      'mutation { mergePullRequest(input: { pullRequestId: "PR_1" }) { clientMutationId } }\n',
    );
    const verdict = checkBash(
      `g() { ghh exec --account a -- "$@" 2>&1 | grep -v "^x"; }; g api graphql -F query=@${queryFile}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.cause).toContain("GraphQL merge mutation");
    }
  });

  test("allows non-merge calls through a piped or redirected function body", () => {
    const cases: readonly string[] = [
      'G() { ghh exec --account a -- "$@" 2>&1 | grep -v "^x"; }; G pr view 7',
      'g() { ghh exec --account a -- "$@" >/dev/null; }; g pr checks 7',
      'g() { ghh exec --account a -- "$@" | tee log; }; g pr merge --disable-auto 7',
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("allow");
    }
  });
});

describe("merge-safety finding 2: arrays and scalar variables holding gh or ghh", () => {
  test("refuses array variable holding ghh exec as direct gh pr merge", () => {
    const verdict = checkBash(
      'G=(ghh exec --account a --); "${G[@]}" pr merge 7 --squash',
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.cause).toContain("gh pr merge");
      expect(verdict.repair).toContain("merge-pr.sh");
    }
  });

  test("refuses scalar variable and chained array forms", () => {
    const cases: readonly string[] = [
      'GH="gh"; $GH pr merge 7',
      'GH="gh"; "${GH}" pr merge 7 --squash',
      'GH="ghh exec --account a --"; $GH pr merge 7',
      'declare -a G=(gh -R o/r); "${G[@]}" pr merge 7',
      'A=(ghh exec --account a --); B=("${A[@]}" pr); "${B[@]}" merge 7',
      "A=gh; B=$A; $B pr merge 7",
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toContain("gh pr merge");
      }
    }
  });

  test("refuses graphql file query invoked through a tracked array variable", () => {
    const dir = makeDir();
    const queryFile = join(dir, "merge.graphql");
    writeFileSync(
      queryFile,
      'mutation { mergePullRequest(input: { pullRequestId: "PR_1" }) { clientMutationId } }\n',
    );
    const verdict = checkBash(
      `G=(ghh exec --account a --); "\${G[@]}" api graphql -F query=@${queryFile}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.cause).toContain("GraphQL merge mutation");
    }
  });
});

describe("merge-safety finding 3: combined shell flag clusters containing c", () => {
  test("refuses merges inside bash -lc, sh -ec, zsh -lic, and bash -l -c", () => {
    const cases: readonly string[] = [
      "bash -lc 'gh pr merge 7'",
      'sh -ec "gh pr merge 7 --squash"',
      "zsh -lic 'gh pr merge 7'",
      "bash -l -c 'gh pr merge 7'",
      "bash -o pipefail -lc 'gh pr merge 7'",
      "bash -lc -- 'gh pr merge 7'",
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toContain("gh pr merge");
      }
    }
  });

  test("refuses graphql file query inside bash -lc", () => {
    const dir = makeDir();
    const queryFile = join(dir, "merge.graphql");
    writeFileSync(
      queryFile,
      'mutation { mergePullRequest(input: { pullRequestId: "PR_1" }) { clientMutationId } }\n',
    );
    const verdict = checkBash(
      `bash -lc 'gh api graphql -F query=@${queryFile}'`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.cause).toContain("GraphQL merge mutation");
    }
  });
});

describe("merge-safety finding 4: merges after cd, set -e, assignments, or comments", () => {
  test("refuses multi-line merge after cd, set -e, assignment, or comment with apostrophe", () => {
    const cases: readonly string[] = [
      "cd /Users/example/repo\ngh pr merge 7",
      "set -e\ngh pr merge 7 --squash",
      "REPO=o/r\ngh -R $REPO pr merge 7",
      "# don't skip this step\ngh pr merge 7",
      "# don't skip\ngh pr merge 7\n# won't fail",
      'cd /Users/example/repo\nset -euo pipefail\n# it\'s ready\nG=(ghh exec --account a --)\n"${G[@]}" pr merge 7',
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toContain("gh pr merge");
      }
    }
  });
});

describe("merge-safety finding 5: gh api graphql non-query fields", () => {
  test("allows gh api graphql reply when non-query body=@file cannot be read", () => {
    const verdict = checkBash(
      "gh api graphql -f query='mutation{addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:\"T_1\",body:$body}){comment{id}}}' -F body=@$S/reply.txt",
    );
    expect(verdict.decision).toBe("allow");
  });

  test("allows gh api graphql when non-query field text mentions a merge mutation name", () => {
    const verdict = checkBash(
      "gh api graphql -f query='mutation{addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:\"T_1\",body:$body}){comment{id}}}' -f body='Do not call mergePullRequest directly'",
    );
    expect(verdict.decision).toBe("allow");
  });

  test("still refuses gh api graphql when query=@file is unreadable alongside body=@file", () => {
    const verdict = checkBash(
      "gh api graphql -F body=@$S/reply.txt -F query=@$S/missing.graphql",
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.repair.toLowerCase()).toContain("pass the query inline");
    }
  });
});

describe("merge-safety finding 6: unbalanced syntax without a merge signature", () => {
  test("allows unbalanced non-merge commands even when gh or ghh appears", () => {
    const cases: readonly string[] = [
      'gh pr view 7 --json title --jq ".title',
      "ghh exec --account a -- pr list --search 'open",
      "cat <<'EOF' > /Users/example/notes.md\nUse gh pr view to inspect.\nIt's safe.\n",
      'python3 -c \'print("hello from gh")',
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("allow");
    }
  });

  test("refuses unbalanced commands that hold a merge signature", () => {
    const cases: readonly string[] = [
      "gh pr merge 7 --body 'unclosed",
      "gh api repos/o/r/pulls/7/merge -f commit_title='unclosed",
      "gh api graphql -f query='mutation { mergePullRequest(input:{}) { id }",
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
    }
  });
});

describe("merge-safety raw-text backstop", () => {
  test("refuses unattributed and split-variable or piped merge spellings", () => {
    const cases: readonly string[] = [
      "a=g; b=h; ${a}${b} pr merge 7",
      "a=g; b=h; ${a}${b} pr -R o/r merge 7",
      "a=g; b=h; ${a}${b} pr --repo o/r merge 7",
      "a=g; b=h; ${a}${b} pr --repo=o/r merge 7",
      "alias g=gh; g pr merge 7",
      "echo 'gh pr merge 7' | sh",
      'printf "gh api repos/o/r/pulls/7/merge\\n" | bash',
    ];
    for (const command of cases) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
      if (verdict.decision === "refuse") {
        expect(verdict.repair).toContain("merge-pr.sh");
        if (command.startsWith("alias ")) {
          expect(verdict.cause).toContain("a merge could not be ruled out");
        }
      }
    }
  });

  test("refuses variable-held gh pr merge", () => {
    const verdict = checkBash("x=gh; $x pr merge 7");
    expect(verdict.decision).toBe("refuse");
  });

  test("allows ordinary prose commands mentioning pr and merge outside the narrow signature", () => {
    const proseCommands: readonly string[] = [
      'log.sh decisions.tsv merged "PR 104 ready to merge"',
      'mytool "PR #12, merge after review"',
      'mytool "PR 104 merged"',
      'mytool "PR w w merge"',
      'mytool "PR #99, merge"',
      'mytool "the pr is ready; merge later"',
      'mytool "check pr\nthen merge"',
      'mytool "the pr will merge once checks pass"',
      'mytool "PR merge status: pending"',
      'mytool "pr Merge checklist"',
      'mytool "pr 104 merge"',
      'mytool "pr -R o/r extra merge"',
      'mytool "pr --repo=o/r extra merge"',
      'mytool "pr --draft merge"',
      'mytool "see expr merge notes"',
      'mytool "run pr merge-pr.sh helper"',
      'mytool "pr review done, ready to merge tomorrow"',
      'log.sh notes.tsv "PR 42 approved and ready to merge"',
    ];
    expect(proseCommands.length).toBeGreaterThanOrEqual(14);
    for (const command of proseCommands) {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("allow");
    }
  });
});

describe("merge-safety generated class tests through function, array, and bash -lc", () => {
  const ghSubcommandSpellings: readonly {
    readonly label: string;
    readonly ghArgs: string;
  }[] = [
    { label: "pr merge plain", ghArgs: "pr merge 7" },
    { label: "pr merge squash", ghArgs: "pr merge 7 --squash" },
    { label: "pr merge auto", ghArgs: "pr merge 7 --auto" },
    {
      label: "global -R before pr merge",
      ghArgs: "-R o/r pr merge 7 --squash",
    },
    { label: "global --repo before pr merge", ghArgs: "--repo o/r pr merge 7" },
    { label: "pr flag before merge", ghArgs: "pr -R o/r merge 7" },
    {
      label: "pr merge disable-auto=false",
      ghArgs: "pr merge 7 --disable-auto=false",
    },
    {
      label: "api REST pulls merge PUT",
      ghArgs: "api -X PUT repos/o/r/pulls/7/merge",
    },
    {
      label: "api REST pulls merge default",
      ghArgs: "api repos/o/r/pulls/7/merge",
    },
    {
      label: "api graphql mergePullRequest",
      ghArgs:
        'api graphql -f query="mutation { mergePullRequest(input: {}) { clientMutationId } }"',
    },
    {
      label: "api graphql enablePullRequestAutoMerge",
      ghArgs:
        'api graphql -f query="mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }"',
    },
    {
      label: "api graphql enqueuePullRequest",
      ghArgs:
        'api graphql -f query="mutation { enqueuePullRequest(input: {}) { clientMutationId } }"',
    },
  ];

  const indirectForms: readonly {
    readonly label: string;
    readonly build: (ghArgs: string) => string;
  }[] = [
    {
      label: "shell function",
      build: (ghArgs) => `g(){ ghh exec --account a -- "$@"; }; g ${ghArgs}`,
    },
    {
      label: "piped shell function",
      build: (ghArgs) =>
        `g() { ghh exec --account a -- "$@" 2>&1 | grep -v "^x"; }; g ${ghArgs}`,
    },
    {
      label: "array variable",
      build: (ghArgs) => `G=(ghh exec --account a --); "\${G[@]}" ${ghArgs}`,
    },
    {
      label: "bash -lc",
      build: (ghArgs) => `bash -lc 'gh ${ghArgs}'`,
    },
  ];

  for (const spelling of ghSubcommandSpellings) {
    for (const form of indirectForms) {
      test(`refuses ${spelling.label} via ${form.label}`, () => {
        const verdict = checkBash(form.build(spelling.ghArgs));
        expect(verdict.decision).toBe("refuse");
        if (verdict.decision === "refuse") {
          expect(verdict.cause).not.toContain("a merge could not be ruled out");
          expect(verdict.repair).toContain("merge-pr.sh");
        }
      });
    }
  }
});

describe("merge-safety additional ordinary commands (over-match protection)", () => {
  const additionalOrdinaryCommands: readonly string[] = [
    "cat <<'EOF' > /Users/example/notes.md\n# Release notes\nIt's ready for review.\nEOF",
    'git commit -m "feat: document merge guard rules"',
    'git -C /Users/example/repo commit -am "fix: explain gh pr merge policy"',
    "gh api graphql -f query='mutation{addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:\"T_1\",body:$body}){comment{id}}}' -F body=@$S/reply.txt",
    "cd /Users/example/repo\ngh pr view 7",
    "cd /Users/example/repo\nset -e\n# check status\ngh pr checks 7",
    'g(){ ghh exec --account a -- "$@"; }; g pr view 7',
    'G=(ghh exec --account a --); "${G[@]}" pr checks 7',
    'G=(ghh exec --account a --); "${G[@]}" pr merge --disable-auto 7',
    "bash -lc 'gh pr view 7'",
    "bash -lc 'gh pr merge --disable-auto 7'",
    "git log --grep='pr merge' -n 5",
    "cat <<'EOF' > /Users/example/reply.txt\nLooks good to me, thanks!\nEOF",
  ];

  test("additional ordinary command corpus has at least 10 commands", () => {
    expect(additionalOrdinaryCommands.length).toBeGreaterThanOrEqual(10);
  });

  for (const command of additionalOrdinaryCommands) {
    test(`allows additional ordinary command: ${command.replace(/\n/g, "\\n")}`, () => {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("allow");
    });
  }
});
