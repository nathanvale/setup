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
  const dir = testFolder("setup-mergeguard-cmd-");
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

describe("merge-safety command recognition (class tests)", () => {
  const baseMergeCommands: readonly {
    readonly label: string;
    readonly command: string;
  }[] = [
    { label: "gh pr merge plain", command: "gh pr merge 7" },
    { label: "gh pr merge squash", command: "gh pr merge 7 --squash" },
    { label: "gh pr merge auto", command: "gh pr merge 7 --auto" },
    {
      label: "gh with global -R before pr",
      command: "gh -R o/r pr merge 7 --squash",
    },
    {
      label: "gh with global --repo before pr",
      command: "gh --repo o/r pr merge 7",
    },
    {
      label: "gh pr with flag before merge",
      command: "gh pr -R o/r merge 7",
    },
    {
      label: "gh pr merge disable-auto=false",
      command: "gh pr merge 7 --disable-auto=false",
    },
    {
      label: "ghh exec pr merge",
      command: "ghh exec --account example -- pr merge 7 --squash",
    },
    {
      label: "ghh exec with global -R",
      command: "ghh exec --account example -- -R o/r pr merge 7 --auto",
    },
    {
      label: "gh api REST pulls merge",
      command: "gh api -X PUT repos/o/r/pulls/7/merge",
    },
    {
      label: "gh api REST pulls merge any method",
      command: "gh api repos/o/r/pulls/7/merge",
    },
    {
      label: "ghh exec api REST pulls merge",
      command:
        "ghh exec --account example -- api -X PUT repos/o/r/pulls/7/merge",
    },
    {
      label: "gh api graphql mergePullRequest",
      command:
        "gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: \"PR_1\"}) { clientMutationId } }'",
    },
    {
      label: "gh api graphql enablePullRequestAutoMerge",
      command:
        "gh api graphql -f query='mutation { enablePullRequestAutoMerge(input: {pullRequestId: \"PR_1\"}) { clientMutationId } }'",
    },
    {
      label: "gh api graphql enqueuePullRequest",
      command:
        "gh api graphql -f query='mutation { enqueuePullRequest(input: {pullRequestId: \"PR_1\"}) { clientMutationId } }'",
    },
    {
      label: "ghh exec api graphql mergePullRequest",
      command:
        "ghh exec --account example -- api graphql -f query='mutation { mergePullRequest(input: {}) { clientMutationId } }'",
    },
    {
      label: "curl REST pulls merge",
      command:
        "curl -X PUT https://api.github.com/repos/o/r/pulls/7/merge -d '{}'",
    },
    {
      label: "wget REST pulls merge",
      command:
        "wget --method=PUT https://api.github.com/repos/o/r/pulls/7/merge",
    },
    {
      label: "http REST pulls merge",
      command: "http PUT https://api.github.com/repos/o/r/pulls/7/merge",
    },
    {
      label: "curl graphql mergePullRequest",
      command:
        'curl -X POST https://api.github.com/graphql -d \'{"query":"mutation { mergePullRequest(input:{}) { clientMutationId } }"}\'',
    },
    {
      label: "wget graphql enablePullRequestAutoMerge",
      command:
        'wget --post-data=\'{"query":"mutation { enablePullRequestAutoMerge(input:{}) { clientMutationId } }"}\' https://api.github.com/graphql',
    },
    {
      label: "http graphql enqueuePullRequest",
      command:
        "http POST https://api.github.com/graphql query='mutation { enqueuePullRequest(input:{}) { clientMutationId } }'",
    },
  ];

  for (const entry of baseMergeCommands) {
    test(`refuses top-level merge: ${entry.label}`, () => {
      const verdict = checkBash(entry.command);
      expect(verdict.decision).toBe("refuse");
      if (verdict.decision === "refuse") {
        expect(verdict.repair).toContain("merge-pr.sh");
      }
    });
  }

  const wrappers: readonly {
    readonly label: string;
    readonly wrap: (inner: string) => string;
  }[] = [
    { label: "bash -c", wrap: (inner) => `bash -c '${inner}'` },
    { label: "sh -c", wrap: (inner) => `sh -c '${inner}'` },
    { label: "zsh -c", wrap: (inner) => `zsh -c '${inner}'` },
    { label: "eval", wrap: (inner) => `eval "${inner}"` },
    { label: "env", wrap: (inner) => `env FOO=1 ${inner}` },
    { label: "sudo", wrap: (inner) => `sudo ${inner}` },
    { label: "command", wrap: (inner) => `command ${inner}` },
    { label: "xargs", wrap: (inner) => `echo 7 | xargs ${inner}` },
    { label: "ssh host", wrap: (inner) => `ssh host-a '${inner}'` },
    { label: "&& chain", wrap: (inner) => `echo ready && ${inner}` },
    { label: "; chain", wrap: (inner) => `echo ready; ${inner}` },
    { label: "| chain", wrap: (inner) => `echo ready | ${inner}` },
  ];

  for (const wrapper of wrappers) {
    test(`refuses gh pr merge wrapped via ${wrapper.label}`, () => {
      const command = wrapper.wrap("gh pr merge 7 --squash");
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
    });

    test(`refuses ghh exec pr merge wrapped via ${wrapper.label}`, () => {
      const command = wrapper.wrap("ghh exec --account example -- pr merge 7");
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("refuse");
    });
  }

  test("refuses gh api graphql query from readable file containing merge mutation", () => {
    const dir = makeDir();
    const queryFile = join(dir, "merge.graphql");
    writeFileSync(
      queryFile,
      'mutation { mergePullRequest(input: { pullRequestId: "PR_1" }) { clientMutationId } }\n',
    );

    const viaField = checkBash(`gh api graphql -F query=@${queryFile}`, {
      cwd: dir,
    });
    expect(viaField.decision).toBe("refuse");

    const viaInput = checkBash(`gh api graphql --input ${queryFile}`, {
      cwd: dir,
    });
    expect(viaInput.decision).toBe("refuse");
  });

  test("allows gh api graphql query from readable file without merge mutation", () => {
    const dir = makeDir();
    const queryFile = join(dir, "read.graphql");
    writeFileSync(queryFile, "query { viewer { login } }\n");

    const viaField = checkBash(`gh api graphql -F query=@${queryFile}`, {
      cwd: dir,
    });
    expect(viaField.decision).toBe("allow");

    const viaInput = checkBash(`gh api graphql --input ${queryFile}`, {
      cwd: dir,
    });
    expect(viaInput.decision).toBe("allow");
  });

  test("refuses gh api graphql query from unreadable file with inline repair", () => {
    const dir = makeDir();
    const missingFile = join(dir, "missing.graphql");

    const viaField = checkBash(`gh api graphql -F query=@${missingFile}`, {
      cwd: dir,
    });
    expect(viaField.decision).toBe("refuse");
    if (viaField.decision === "refuse") {
      expect(viaField.repair.toLowerCase()).toContain("pass the query inline");
    }

    const viaInput = checkBash(`gh api graphql --input ${missingFile}`, {
      cwd: dir,
    });
    expect(viaInput.decision).toBe("refuse");
    if (viaInput.decision === "refuse") {
      expect(viaInput.repair.toLowerCase()).toContain("pass the query inline");
    }
  });

  test("refuses gh api graphql mutation passed via heredoc or piped stdin", () => {
    const heredoc = checkBash(
      "gh api graphql -F query=@- <<'EOF'\nmutation { mergePullRequest(input: {}) { clientMutationId } }\nEOF",
    );
    expect(heredoc.decision).toBe("refuse");

    const piped = checkBash(
      'echo \'{"query":"mutation { enablePullRequestAutoMerge(input: {}) { clientMutationId } }"}\' | gh api graphql --input -',
    );
    expect(piped.decision).toBe("refuse");
  });

  test("refuses curl graphql with unreadable @file body with inline repair", () => {
    const dir = makeDir();
    const missing = join(dir, "missing.json");
    const verdict = checkBash(
      `curl -X POST https://api.github.com/graphql -d @${missing}`,
      { cwd: dir },
    );
    expect(verdict.decision).toBe("refuse");
    if (verdict.decision === "refuse") {
      expect(verdict.repair.toLowerCase()).toContain("pass the query inline");
    }
  });
});

describe("merge-safety MCP connector tools", () => {
  const refusedTools: readonly {
    readonly toolName: string;
    readonly toolInput: Record<string, unknown>;
  }[] = [
    {
      toolName: "mcp__github__MergePullRequest",
      toolInput: { pull_number: 7 },
    },
    {
      toolName: "mcp__github__EnablePullRequestAutoMerge",
      toolInput: { pull_number: 7 },
    },
    {
      toolName: "mcp__github__merge_pull_request",
      toolInput: { pull_number: 7 },
    },
    {
      toolName: "mcp__github__enable_pull_request_auto_merge",
      toolInput: { pull_number: 7 },
    },
    {
      toolName: "mcp__github__set_auto_merge",
      toolInput: { pull_number: 7, enabled: true },
    },
    { toolName: "mcp__github__set_auto_merge", toolInput: { pull_number: 7 } },
  ];

  for (const item of refusedTools) {
    test(`refuses connector tool ${item.toolName}`, () => {
      const verdict = checkMergeToolCall({
        toolName: item.toolName,
        toolInput: item.toolInput,
        cwd: makeDir(),
        transcriptPath: undefined,
        env: {},
        now: () => FIXED_NOW,
      });
      expect(verdict.decision).toBe("refuse");
      if (verdict.decision === "refuse") {
        expect(verdict.repair).toContain("tools/merge-pr.sh REPO NUMBER WHY");
      }
    });
  }

  test("allows set_auto_merge when turning auto-merge off", () => {
    const offInputs: readonly Record<string, unknown>[] = [
      { pull_number: 7, enabled: false },
      { pull_number: 7, auto_merge: false },
      { pull_number: 7, disable: true },
      { pull_number: 7, state: "off" },
    ];
    for (const toolInput of offInputs) {
      const verdict = checkMergeToolCall({
        toolName: "mcp__github__set_auto_merge",
        toolInput,
        cwd: makeDir(),
        transcriptPath: undefined,
        env: {},
        now: () => FIXED_NOW,
      });
      expect(verdict.decision).toBe("allow");
    }
  });

  test("allows non-merge tools", () => {
    const safeTools = [
      "Read",
      "Edit",
      "Write",
      "mcp__github__get_pull_request",
      "mcp__github__list_pull_requests",
    ];
    for (const toolName of safeTools) {
      const verdict = checkMergeToolCall({
        toolName,
        toolInput: {},
        cwd: makeDir(),
        transcriptPath: undefined,
        env: {},
        now: () => FIXED_NOW,
      });
      expect(verdict.decision).toBe("allow");
    }
  });
});

describe("merge-safety allows ordinary non-merge commands", () => {
  const ordinaryCommands: readonly string[] = [
    "gh pr view 7",
    "gh pr view 7 --json state,mergeable",
    "gh pr create --title 'feat: add guard' --body 'body'",
    "gh pr checks 7",
    "gh pr checks 7 --watch",
    "gh pr list",
    "gh pr list --state open",
    "gh pr comment 7 --body 'looks good'",
    "gh pr edit 7 --title 'fix: rename'",
    "gh pr diff 7",
    "gh pr status",
    "gh pr ready 7",
    "gh pr close 7",
    "gh pr reopen 7",
    "gh pr review 7 --approve",
    "gh pr checkout 7",
    "gh pr merge --disable-auto 7",
    "gh pr merge 7 --disable-auto",
    "gh -R o/r pr merge --disable-auto 7",
    "ghh exec --account example -- pr view 7",
    "ghh exec --account example -- pr checks 7",
    "ghh exec --account example -- pr merge --disable-auto 7",
    "gh api repos/o/r/pulls/7",
    "gh api repos/o/r/pulls/7/reviews",
    "gh api repos/o/r/pulls/7/comments",
    "gh api repos/o/r/pulls/7/files",
    "gh api repos/o/r/issues/7",
    "gh api graphql -f query='query { viewer { login } }'",
    "gh api graphql -f query='mutation { addComment(input: {}) { clientMutationId } }'",
    "ghh exec --account example -- api repos/o/r/pulls/7",
    "git merge origin/main",
    "git merge --no-ff feature-branch",
    'git log --grep "pr merge"',
    "git log -n 5 --oneline",
    'git commit -m "docs: explain gh pr merge guard"',
    "git status",
    "git diff main",
    "git fetch origin",
    'echo "gh pr merge"',
    'echo "gh pr merge 7 --squash"',
    "echo 'ghh exec --account example -- pr merge 7'",
    "printf '%s\\n' mergePullRequest",
    "grep -r mergePullRequest src",
    'rg "gh pr merge" docs',
    "curl https://api.github.com/repos/o/r/pulls/7",
    'curl -X POST https://api.github.com/graphql -d \'{"query":"query { viewer { login } }"}\'',
    "wget -qO- https://api.github.com/repos/o/r/pulls/7",
    "http GET https://api.github.com/repos/o/r/pulls/7",
    "bun test",
    "bun run check",
  ];

  test("ordinary command corpus has at least 40 commands", () => {
    expect(ordinaryCommands.length).toBeGreaterThanOrEqual(40);
  });

  for (const command of ordinaryCommands) {
    test(`allows ordinary command: ${command}`, () => {
      const verdict = checkBash(command);
      expect(verdict.decision).toBe("allow");
    });
  }
});
