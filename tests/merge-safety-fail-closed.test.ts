import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkMergeToolCall,
  runMergeSafetyHook,
} from "../bin/merge-safety/merge-safety.ts";
import { testFolder } from "./support/test-folder.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = testFolder("setup-mergeguard-closed-");
  tempDirs.push(dir);
  return dir;
}

const FIXED_NOW = new Date("2026-12-27T12:00:00Z");

function humanLine(content: string): string {
  return JSON.stringify({
    type: "user",
    origin: { kind: "human" },
    isSidechain: false,
    message: { role: "user", content },
  });
}

function assistantLine(text: string): string {
  return JSON.stringify({
    type: "assistant",
    isSidechain: false,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
}

function writeFile(dir: string, name: string, body: string): string {
  const filePath = join(dir, name);
  writeFileSync(filePath, body);
  return filePath;
}

function check(params: {
  readonly toolName?: string;
  readonly toolInput: Record<string, unknown> | undefined;
  readonly transcriptPath?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}) {
  return checkMergeToolCall({
    toolName: params.toolName ?? "Bash",
    toolInput: params.toolInput,
    cwd: makeDir(),
    transcriptPath: params.transcriptPath,
    env: params.env ?? {},
    now: () => FIXED_NOW,
  });
}

function checkCommand(command: string) {
  return check({ toolInput: { command } });
}

function expectRefusedWithRepair(
  verdict: ReturnType<typeof checkMergeToolCall>,
  causePart: string,
): void {
  expect(verdict.decision).toBe("refuse");
  if (verdict.decision === "refuse") {
    expect(verdict.cause).toContain(causePart);
    expect(verdict.repair.length).toBeGreaterThan(0);
  }
}

const MERGE_SEVEN = "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'";

const ACTIVE_ENTRY = {
  repository: "project-a",
  from: "2026-12-27T10:00:00Z",
  until: "2026-12-27T14:00:00Z",
  source: 'Nathan 10:00: "merge project-a today"',
};

describe("merge-safety standing permission file that is malformed refuses without falling back", () => {
  test("bad JSON, a non-array and a bad entry each refuse even when the transcript holds a matching yes", () => {
    const dir = makeDir();
    const transcriptPath = writeFile(
      dir,
      "session.jsonl",
      `${humanLine("Yes, merge #7")}\n`,
    );
    const missing = check({
      toolInput: { command: MERGE_SEVEN },
      transcriptPath,
      env: { MERGE_SAFETY_PERMISSIONS: join(dir, "missing.json") },
    });
    expect(missing.decision).toBe("allow");

    const files: readonly (readonly [string, string, string])[] = [
      ["bad-json.json", "{not valid json", "malformed JSON"],
      ["object.json", JSON.stringify({ entries: [] }), "must be a JSON array"],
      [
        "bad-entry.json",
        JSON.stringify([{ repository: "project-a" }]),
        "malformed entry",
      ],
    ];
    for (const [name, body, causePart] of files) {
      const permPath = writeFile(dir, name, body);
      const verdict = check({
        toolInput: { command: MERGE_SEVEN },
        transcriptPath,
        env: { MERGE_SAFETY_PERMISSIONS: permPath },
      });
      expectRefusedWithRepair(verdict, causePart);
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toContain(permPath);
        expect(verdict.repair).toContain(permPath);
      }
    }
  });

  test("a bad entry after a matching entry is malformed regardless of order", () => {
    const dir = makeDir();
    const active = writeFile(
      dir,
      "active.json",
      JSON.stringify([ACTIVE_ENTRY]),
    );
    expect(
      check({
        toolInput: { command: "tools/merge-pr.sh project-a 7 'standing'" },
        env: { MERGE_SAFETY_PERMISSIONS: active },
      }).decision,
    ).toBe("allow");

    for (const entries of [
      [ACTIVE_ENTRY, null],
      [null, ACTIVE_ENTRY],
    ]) {
      const permPath = writeFile(dir, "mixed.json", JSON.stringify(entries));
      expectRefusedWithRepair(
        check({
          toolInput: { command: "tools/merge-pr.sh project-a 7 'standing'" },
          env: { MERGE_SAFETY_PERMISSIONS: permPath },
        }),
        "malformed entry",
      );
    }
  });
});

describe("merge-safety Bash input without a string command refuses", () => {
  test("missing, non-string and absent Bash input each refuse with a cause and repair", () => {
    expect(checkCommand("git status").decision).toBe("allow");
    for (const toolInput of [
      {},
      { command: 7 },
      { command: null },
      undefined,
    ]) {
      expectRefusedWithRepair(check({ toolInput }), "command");
    }
  });

  test("run_command arguments without a string CommandLine refuse", async () => {
    async function runRunCommand(args: unknown): Promise<string> {
      let stderr = "";
      await runMergeSafetyHook({
        readStdin: () =>
          Promise.resolve(
            JSON.stringify({
              toolCall: { name: "run_command", args },
              cwd: makeDir(),
            }),
          ),
        writeStdout: () => undefined,
        writeStderr: (text) => {
          stderr += text;
        },
        env: {},
        now: () => FIXED_NOW,
      });
      return stderr;
    }
    expect(await runRunCommand({ CommandLine: "git status" })).toBe("");
    for (const args of [{}, { CommandLine: 7 }, { command: "git status" }]) {
      const stderr = await runRunCommand(args);
      expect(stderr).toContain("refused:");
      expect(stderr).toContain("Repair:");
    }
  });
});

describe("merge-safety transcript with a malformed line", () => {
  test("a malformed line before the last line refuses with a cause and repair", () => {
    const dir = makeDir();
    const transcriptPath = writeFile(
      dir,
      "session.jsonl",
      ["{not json", humanLine("Yes, merge #7"), assistantLine("Merging.")].join(
        "\n",
      ),
    );
    expectRefusedWithRepair(
      check({ toolInput: { command: MERGE_SEVEN }, transcriptPath }),
      "line 1",
    );
  });

  test("a malformed last line still being written is ignored, and a valid transcript allows", () => {
    const dir = makeDir();
    const partial = writeFile(
      dir,
      "partial.jsonl",
      `${humanLine("Yes, merge #7")}\n{"type":"assist`,
    );
    expect(
      check({ toolInput: { command: MERGE_SEVEN }, transcriptPath: partial })
        .decision,
    ).toBe("allow");
    const valid = writeFile(
      dir,
      "valid.jsonl",
      `${humanLine("Yes, merge #7")}\n`,
    );
    expect(
      check({ toolInput: { command: MERGE_SEVEN }, transcriptPath: valid })
        .decision,
    ).toBe("allow");
  });
});

describe("merge-safety repository-qualified pull request references", () => {
  function verdictFor(
    humanText: string,
    repository: string,
    assistantText?: string,
  ) {
    const dir = makeDir();
    const lines =
      assistantText === undefined ? [] : [assistantLine(assistantText)];
    const transcriptPath = writeFile(
      dir,
      "session.jsonl",
      `${[...lines, humanLine(humanText)].join("\n")}\n`,
    );
    return check({
      toolInput: {
        command: `tools/merge-pr.sh ${repository} 7 'Nathan: "${humanText}"'`,
      },
      transcriptPath,
    }).decision;
  }

  test("a reference qualified with the requested repository matches", () => {
    expect(verdictFor("Yes, merge alpha#7", "alpha")).toBe("allow");
    expect(verdictFor("Yes, merge owner/alpha#7", "alpha")).toBe("allow");
    expect(verdictFor("Yes, merge alpha#7", "owner/alpha")).toBe("allow");
  });

  test("a reference qualified with another repository does not match", () => {
    expect(verdictFor("Yes, merge beta#7", "alpha")).toBe("refuse");
    expect(verdictFor("Yes, merge owner/beta#7", "alpha")).toBe("refuse");
    expect(verdictFor("Yes, merge it", "alpha", "Shall I merge beta#7?")).toBe(
      "refuse",
    );
  });

  test("an unqualified #7 keeps matching any requested repository", () => {
    expect(verdictFor("Yes, merge PR#7", "alpha")).toBe("allow");
    expect(verdictFor("Yes, merge #7", "alpha")).toBe("allow");
    expect(verdictFor("Yes, merge it", "alpha", "Shall I merge #7?")).toBe(
      "allow",
    );
  });
});

describe("merge-safety heredoc ends only on its exact delimiter", () => {
  test("a body line with a trailing space after the delimiter word does not end the heredoc", () => {
    expect(
      checkCommand("cat > notes.md <<'EOF'\nEOF \ngh pr merge 7\nEOF").decision,
    ).toBe("allow");
    expect(
      checkCommand("cat > notes.md <<-'EOF'\n  EOF\ngh pr merge 7\nEOF")
        .decision,
    ).toBe("allow");
  });

  test("a command after the exact delimiter is still checked, and <<- strips leading tabs", () => {
    expect(
      checkCommand("cat > notes.md <<'EOF'\nnotes\nEOF\ngh pr merge 7")
        .decision,
    ).toBe("refuse");
    expect(
      checkCommand("cat > notes.md <<-'EOF'\n\tnotes\n\tEOF\ngh pr merge 7")
        .decision,
    ).toBe("refuse");
  });
});

describe("merge-safety command substitutions inside expanding heredocs and here-strings", () => {
  test("an unquoted-delimiter heredoc body runs its $(...) and backtick substitutions", () => {
    expect(
      checkCommand("cat > notes.md <<EOF\n$(gh pr merge 7)\nEOF").decision,
    ).toBe("refuse");
    expect(
      checkCommand("cat > notes.md <<EOF\nsaid '`gh pr merge 7`'\nEOF")
        .decision,
    ).toBe("refuse");
  });

  test("a double-quoted here-string runs its substitution", () => {
    expect(checkCommand('cat > notes.md <<<"$(gh pr merge 7)"').decision).toBe(
      "refuse",
    );
  });

  test("a quoted-delimiter heredoc, an escaped $ and a single-quoted here-string stay text", () => {
    expect(
      checkCommand("cat > notes.md <<'EOF'\n$(gh pr merge 7)\nEOF").decision,
    ).toBe("allow");
    expect(
      checkCommand("cat > notes.md <<EOF\n\\$(gh pr merge 7)\nEOF").decision,
    ).toBe("allow");
    expect(checkCommand("cat > notes.md <<<'$(gh pr merge 7)'").decision).toBe(
      "allow",
    );
  });
});

describe("merge-safety function body containing a parameter expansion", () => {
  test("the } of ${STATUS} does not end the function body", () => {
    expectRefusedWithRepair(
      checkCommand("g(){ printf '%s\\n' ${STATUS}; gh \"$@\"; }; g pr merge 7"),
      "direct `gh pr merge`",
    );
    expect(
      checkCommand(
        "g(){ printf '%s\\n' ${STATUS}; gh \"$@\"; }; g pr merge --disable-auto 7",
      ).decision,
    ).toBe("allow");
  });
});

describe("merge-safety gh api stdin request", () => {
  test("a -F field other than query reading stdin is not a request body", () => {
    expect(
      checkCommand(
        "printf '%s' 'Avoid gh pr merge 7' | gh api repos/o/r/issues/7/comments -F body=@-",
      ).decision,
    ).toBe("allow");
  });

  test("query=@- and --input - still read stdin as the request", () => {
    expect(
      checkCommand(
        "echo 'mutation{mergePullRequest(input:{}){clientMutationId}}' | gh api graphql -F query=@-",
      ).decision,
    ).toBe("refuse");
    expect(
      checkCommand(
        'echo \'{"query":"mutation{mergePullRequest(input:{}){clientMutationId}}"}\' | gh api graphql --input -',
      ).decision,
    ).toBe("refuse");
  });
});
