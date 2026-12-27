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
  const dir = testFolder("setup-mergeguard-input-");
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

function writeGraphqlFixtures(dir: string): {
  readonly mergeGraphql: string;
  readonly mergeJson: string;
  readonly missingGraphql: string;
} {
  const mergeGraphql = join(dir, "merge-query.graphql");
  const mergeJson = join(dir, "merge-query.json");
  const missingGraphql = join(dir, "missing.graphql");
  writeFileSync(
    mergeGraphql,
    'mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}\n',
  );
  writeFileSync(
    mergeJson,
    '{"query":"mutation{mergePullRequest(input:{pullRequestId:\\"x\\"}){clientMutationId}}"}\n',
  );
  return { mergeGraphql, mergeJson, missingGraphql };
}

describe("merge-safety finding 1: backslash-newline line continuations", () => {
  const continuationCases: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    { label: "gh pr continued before merge", command: "gh pr \\\nmerge 7" },
    {
      label: "gh pr continued with indented merge and squash",
      command: "gh pr \\\n  merge 7 --squash",
    },
    { label: "gh continued before pr merge", command: "gh \\\n  pr merge 7" },
    {
      label: "gh api continued before REST merge path",
      command: "gh api \\\n  -X PUT repos/o/r/pulls/7/merge",
    },
    {
      label: "ghh exec continued before pr merge",
      command: "ghh exec --account a -- \\\n  pr merge 7",
    },
    {
      label: "bash heredoc with line continuation",
      command: "bash <<'EOF'\ngh pr \\\nmerge 7\nEOF",
    },
  ];

  for (const item of continuationCases) {
    test(`refuses ${item.label}`, () => {
      expect(checkBash(item.command).decision).toBe("refuse");
    });
  }
});

describe("merge-safety finding 2: here-strings are text unless consumer runs stdin", () => {
  const allowedHereStrings: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    {
      label: "grep with quoted pr merge and here-string",
      command: 'grep -q "pr merge" <<< "hello"',
    },
    {
      label: "jq reading here-string containing mergePullRequest",
      command: `jq . <<< '{"note":"mergePullRequest"}'`,
    },
    {
      label: "cat reading here-string mentioning gh pr merge",
      command: 'cat <<< "do not run gh pr merge 7"',
    },
    {
      label: "read consuming here-string with mergePullRequest",
      command: 'read -r x <<< "mergePullRequest"',
    },
  ];

  for (const item of allowedHereStrings) {
    test(`allows ${item.label}`, () => {
      expect(checkBash(item.command)).toEqual({ decision: "allow" });
    });
  }

  test("refuses merge-pr.sh after a here-string command", () => {
    const verdict = checkBash("cat <<< ok; tools/merge-pr.sh setup 7 'no yes'");
    expect(verdict.decision).toBe("refuse");
  });

  test("refuses gh api graphql file after a here-string command", () => {
    const dir = makeDir();
    const { mergeGraphql } = writeGraphqlFixtures(dir);
    const verdict = checkBash(
      `cat <<< ok; gh api graphql -F query=@${mergeGraphql}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
  });

  test("refuses here-string body fed into a shell runner", () => {
    const verdict = checkBash(`bash <<< "tools/merge-pr.sh setup 7 'no yes'"`);
    expect(verdict.decision).toBe("refuse");
  });

  test("refuses here-string body piped into a shell runner", () => {
    const verdict = checkBash(`cat <<< "gh pr merge 7" | tr -d '\\r' | bash`);
    expect(verdict.decision).toBe("refuse");
  });
});

describe("merge-safety finding 3: single ampersand and pipe-ampersand separators", () => {
  const separatorCases: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    { label: "echo & gh pr merge", command: "echo ok & gh pr merge 7" },
    {
      label: "gh pr view & gh pr merge",
      command: "gh pr view 7 & gh pr merge 7",
    },
    {
      label: "gh pr merge --disable-auto & gh pr merge",
      command: "gh pr merge 7 --disable-auto & gh pr merge 8",
    },
    {
      label: "cat & gh api REST merge",
      command: "cat /dev/null & gh api -X PUT repos/o/r/pulls/7/merge",
    },
    {
      label: "echo & merge-pr.sh without typed yes",
      command: "echo ok & tools/merge-pr.sh setup 7 'no yes'",
    },
    {
      label: "echo |& merge-pr.sh without typed yes",
      command: "echo ok |& tools/merge-pr.sh setup 7 'no yes'",
    },
  ];

  for (const item of separatorCases) {
    test(`refuses ${item.label}`, () => {
      expect(checkBash(item.command).decision).toBe("refuse");
    });
  }
});

describe("merge-safety finding 4: curl and httpie GraphQL file and stdin bodies", () => {
  test("refuses curl -d@file with merge mutation", () => {
    const dir = makeDir();
    const { mergeJson } = writeGraphqlFixtures(dir);
    const verdict = checkBash(
      `curl -X POST https://api.github.com/graphql -d@${mergeJson}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
  });

  test("refuses curl -d@missing file with inline query repair", () => {
    const dir = makeDir();
    const { missingGraphql } = writeGraphqlFixtures(dir);
    const verdict = checkBash(
      `curl -X POST https://api.github.com/graphql -d@${missingGraphql}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.repair).toContain("pass the query inline");
    }
  });

  test("refuses curl --data-ascii=@file, --data-urlencode=@file, and --data-binary=@file", () => {
    const dir = makeDir();
    const { mergeJson } = writeGraphqlFixtures(dir);
    for (const flag of [
      "--data-ascii=@",
      "--data-urlencode=@",
      "--data-binary=@",
    ]) {
      const verdict = checkBash(
        `curl -X POST https://api.github.com/graphql ${flag}${mergeJson}`,
        { cwd: dir },
      );
      expect(verdict.decision).toBe("refuse");
    }
  });

  test("refuses httpie field=@file GraphQL merge query", () => {
    const dir = makeDir();
    const { mergeGraphql } = writeGraphqlFixtures(dir);
    const verdict = checkBash(
      `http POST https://api.github.com/graphql query=@${mergeGraphql}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
  });

  test("refuses httpie receiving GraphQL merge file on stdin", () => {
    const dir = makeDir();
    const { mergeJson } = writeGraphqlFixtures(dir);
    const verdict = checkBash(
      `cat ${mergeJson} | http POST https://api.github.com/graphql`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
  });
});

describe("merge-safety finding 5: same-command scalar variables and xargs placeholders", () => {
  const variableCases: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    {
      label: "gh api REST merge path with scalar variable",
      command: 'N=7; gh api -X PUT "repos/o/r/pulls/$N/merge"',
    },
    {
      label: "curl REST merge URL with scalar variable",
      command:
        'N=7; curl -X PUT "https://api.github.com/repos/o/r/pulls/$N/merge"',
    },
    {
      label: "gh api REST merge path with unknown variable",
      command: 'gh api -X PUT "repos/o/r/pulls/$PR_NUM/merge"',
    },
    {
      label: "xargs -I{} gh api REST merge path",
      command: "echo 7 | xargs -I{} gh api -X PUT repos/o/r/pulls/{}/merge",
    },
    {
      label: "xargs -I{} curl REST merge URL",
      command:
        "echo 7 | xargs -I{} curl -X PUT https://api.github.com/repos/o/r/pulls/{}/merge",
    },
    {
      label: "gh api graphql query passed via scalar variable",
      command:
        'Q=\'mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}\'; gh api graphql -f query="$Q"',
    },
    {
      label: "curl graphql body passed via scalar variable",
      command:
        'Q=\'{"query":"mutation{mergePullRequest(input:{pullRequestId:\\"x\\"}){clientMutationId}}"}\'; curl -X POST https://api.github.com/graphql -d "$Q"',
    },
    {
      label: "echo scalar variable piped into gh api graphql -F query=@-",
      command:
        'Q=\'mutation{mergePullRequest(input:{pullRequestId:"x"}){clientMutationId}}\'; echo "$Q" | gh api graphql -F query=@-',
    },
    {
      label: "curl REST merge URL held in scalar variable",
      command:
        'URL="https://api.github.com/repos/o/r/pulls/7/merge"; curl -X PUT "$URL"',
    },
  ];

  for (const item of variableCases) {
    test(`refuses ${item.label}`, () => {
      expect(checkBash(item.command).decision).toBe("refuse");
    });
  }
});

describe("merge-safety finding 6: wrapper functions, shell input, redirections, and runners", () => {
  const wrapperCases: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    {
      label: "function wrapping gh with trailing flag",
      command: 'g(){ gh "$@" --squash; }; g pr merge 7',
    },
    {
      label: "function wrapping ghh exec with trailing repo flag",
      command: 'g(){ ghh exec --account a -- "$@" -R o/r; }; g pr merge 7',
    },
    {
      label: "function wrapping curl",
      command:
        'c(){ curl -X PUT "$@"; }; c "https://api.github.com/repos/o/r/pulls/7/merge"',
    },
    {
      label: "bash heredoc calling merge-pr.sh without typed yes",
      command: "bash <<'EOF'\ntools/merge-pr.sh setup 7 'no yes'\nEOF",
    },
    {
      label: "cat heredoc piped through tr into bash",
      command: "cat <<'EOF' | tr -d '\\r' | bash\ngh pr merge 7\nEOF",
    },
    {
      label: "leading redirection before merge-pr.sh",
      command: "2>/dev/null tools/merge-pr.sh setup 7 'no yes'",
    },
    {
      label: "leading redirection before gh pr merge",
      command: '2>/dev/null gh "pr" "merge" 7',
    },
    {
      label: "leading input redirection before curl REST merge",
      command:
        '</dev/null curl -X PUT "https://api.github.com/repos/o/r/pulls/7/merge"',
    },
    {
      label: "trailing redirection on merge-pr.sh",
      command: "tools/merge-pr.sh setup 7 'no yes' 2>/dev/null",
    },
    {
      label: "source merge-pr.sh",
      command: "source tools/merge-pr.sh setup 7 'no yes'",
    },
    {
      label: "dot-source merge-pr.sh",
      command: ". tools/merge-pr.sh setup 7 'no yes'",
    },
    {
      label: "bash -o errexit running merge-pr.sh",
      command: "bash -o errexit tools/merge-pr.sh setup 7 'no yes'",
    },
    {
      label: "env -S running merge-pr.sh",
      command: `env -S "tools/merge-pr.sh setup 7 'no yes'"`,
    },
    {
      label: "echo merge 7 piped into xargs gh pr",
      command: 'echo "merge 7" | xargs gh pr',
    },
  ];

  for (const item of wrapperCases) {
    test(`refuses ${item.label}`, () => {
      expect(checkBash(item.command).decision).toBe("refuse");
    });
  }

  test("refuses bash heredoc running gh api graphql with missing query file", () => {
    const dir = makeDir();
    const { missingGraphql } = writeGraphqlFixtures(dir);
    const verdict = checkBash(
      `bash <<'EOF'\ngh api graphql -F query=@${missingGraphql}\nEOF`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
  });

  test("refuses env -S running gh api graphql with missing query file", () => {
    const dir = makeDir();
    const { missingGraphql } = writeGraphqlFixtures(dir);
    const verdict = checkBash(
      `env -S "gh api graphql -F query=@${missingGraphql}"`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
  });

  test("refuses ghh exec without double dash before api graphql file", () => {
    const dir = makeDir();
    const { mergeGraphql } = writeGraphqlFixtures(dir);
    const verdict = checkBash(
      `ghh exec --account a api graphql -F query=@${mergeGraphql}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
  });

  test("treats ghh exec without double dash and xargs gh pr as GitHub calls", () => {
    expect(
      checkBash(
        "cat src/mergePullRequest.ts && ghh exec --account a api repos/o/r/pulls/7",
      ).decision,
    ).toBe("refuse");
    expect(
      checkBash("cat src/mergePullRequest.ts && xargs gh pr").decision,
    ).toBe("refuse");
    expect(checkBash('echo "view 7" | xargs gh pr')).toEqual({
      decision: "allow",
    });
  });
});

describe("merge-safety finding 7: ordinary test, search, and GraphQL string-literal commands", () => {
  const allowedCases: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    {
      label: "bun run test filtering on mergePullRequest",
      command: "bun run test -t mergePullRequest",
    },
    {
      label: "ag searching for mergePullRequest",
      command: "ag mergePullRequest bin/",
    },
    {
      label: "ack searching for mergePullRequest",
      command: "ack mergePullRequest bin/",
    },
    {
      label: "bunx vitest filtering on mergePullRequest",
      command: "bunx vitest -t mergePullRequest",
    },
    {
      label: "GraphQL review reply with mergePullRequest inside string body",
      command:
        'gh api graphql -f query=\'mutation{addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:"t",body:"guarded mergePullRequest"}){clientMutationId}}\'',
    },
    {
      label: "GraphQL review reply with mergePullRequest inside block string",
      command:
        'gh api graphql -f query=\'mutation{addPullRequestReviewThreadReply(input:{body:"""guarded mergePullRequest"""}){clientMutationId}}\'',
    },
    {
      label: "curl GraphQL JSON body with mergePullRequest inside string value",
      command:
        'curl -X POST https://api.github.com/graphql -d \'{"query":"mutation{addPullRequestReviewThreadReply(input:{body:\\"guarded mergePullRequest\\"}){clientMutationId}}"}\'',
    },
  ];

  for (const item of allowedCases) {
    test(`allows ${item.label}`, () => {
      expect(checkBash(item.command)).toEqual({ decision: "allow" });
    });
  }
});
