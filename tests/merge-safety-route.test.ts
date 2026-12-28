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
  const dir = testFolder("setup-mergeguard-route-");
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

describe("merge-safety merge words that nothing in the command sends to GitHub", () => {
  const unsentShapes: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    {
      label: "heredoc piped into gh pr comment --body-file -",
      command:
        "cat <<'EOF' | gh pr comment 7 --body-file -\nrun gh pr merge 7 after review\nEOF",
    },
    {
      label: "echo piped into gh pr comment --body-file -",
      command: "echo 'see mergePullRequest' | gh pr comment 7 --body-file -",
    },
    {
      label: "echo piped into gh pr comment beside a gh api read",
      command:
        "echo 'see mergePullRequest' | gh pr comment 7 --body-file - && gh api repos/o/r/pulls/7",
    },
    {
      label:
        "unquoted echo words piped into gh pr comment beside a gh api read",
      command:
        "echo see mergePullRequest | gh pr comment 7 --body-file - && gh api repos/o/r/pulls/7",
    },
    {
      label:
        "quoted cat argument piped into gh pr comment beside a gh api read",
      command:
        "cat notes.txt 'see mergePullRequest' | gh pr comment 7 --body-file - && gh api repos/o/r/pulls/7",
    },
    {
      label: "git log -S mutation name",
      command: "git log -S mergePullRequest",
    },
    {
      label: "bun test -t mutation name",
      command: "bun test -t mergePullRequest",
    },
    {
      label: "jq reading a file named after the mutation",
      command: "jq -r '.query' mergePullRequest.json",
    },
    { label: "cat a source file", command: "cat src/mergePullRequest.ts" },
    {
      label: "git diff of a source file",
      command: "git diff -- src/enablePullRequestAutoMerge.ts",
    },
    { label: "ls a docs path", command: "ls docs/pulls/7/merge" },
  ];

  for (const item of unsentShapes) {
    test(`allows merge words sent nowhere: ${item.label}`, () => {
      expect(checkBash(item.command)).toEqual({ decision: "allow" });
    });
  }
});

describe("merge-safety merge words beside a program that could send them", () => {
  const sentShapes: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    {
      label: "echo piped into gh api graphql --input -",
      command:
        'echo \'{"query":"mutation{mergePullRequest(input:{}){clientMutationId}}"}\' | gh api graphql --input -',
    },
    {
      label: "echo piped into gh api graphql -F query=@-",
      command:
        "echo 'mutation{mergePullRequest(input:{}){clientMutationId}}' | gh api graphql -F query=@-",
    },
    { label: "gh held in a variable", command: "x=gh; $x pr merge 7" },
    {
      label: "curl PUT to the REST merge path",
      command: "curl -X PUT https://api.github.com/repos/o/r/pulls/7/merge",
    },
    {
      label: "mutation name beside a gh api call",
      command: "cat src/mergePullRequest.ts && gh api graphql -f query=@x",
    },
  ];

  for (const item of sentShapes) {
    test(`refuses merge words a sender could reach: ${item.label}`, () => {
      expect(checkBash(item.command).decision).toBe("refuse");
    });
  }

  test("a backstop refusal names the merge words and does not assume a merge was meant", () => {
    const verdict = checkBash("unknown-tool mergePullRequest");
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision !== "refuse") return;
    expect(verdict.cause).toContain("merge words");
    expect(verdict.repair).toContain("write the merge words differently");
    expect(verdict.repair).toContain("only if a merge was meant");
  });
});
