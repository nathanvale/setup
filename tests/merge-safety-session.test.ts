import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
  const dir = testFolder("setup-mergeguard-sess-");
  tempDirs.push(dir);
  return dir;
}

function writeTranscript(dir: string, entries: readonly unknown[]): string {
  const filePath = join(dir, "session.jsonl");
  const body = entries.map((entry) => JSON.stringify(entry)).join("\n");
  writeFileSync(filePath, `${body}\n`);
  return filePath;
}

function humanEntry(
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "user",
    origin: { kind: "human" },
    isSidechain: false,
    message: { role: "user", content },
    ...extra,
  };
}

function assistantEntry(text: string): Record<string, unknown> {
  return {
    type: "assistant",
    isSidechain: false,
    message: { role: "assistant", content: [{ type: "text", text }] },
  };
}

const FIXED_NOW = new Date("2026-12-27T12:00:00Z");

function checkMergeScript(params: {
  readonly command: string;
  readonly transcriptPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}) {
  return checkMergeToolCall({
    toolName: "Bash",
    toolInput: { command: params.command },
    cwd: makeDir(),
    transcriptPath: params.transcriptPath,
    env: params.env ?? {},
    now: params.now ?? (() => FIXED_NOW),
  });
}

describe("merge-safety session transcript verification", () => {
  test("allows desktop-typed human yes matching quoted words and PR number", () => {
    const transcriptPath = writeTranscript(makeDir(), [
      humanEntry("Yes, merge #7 now", { clientPlatform: "desktop_app" }),
    ]);
    const verdict = checkMergeScript({
      command:
        "tools/merge-pr.sh project-a 7 'Nathan 19:26: \"Yes, merge #7\"'",
      transcriptPath,
    });
    expect(verdict.decision).toBe("allow");
  });

  test("allows phone-typed ios human yes with array content parts", () => {
    const transcriptPath = writeTranscript(makeDir(), [
      humanEntry([{ type: "text", text: "Go ahead and merge PR 7" }], {
        clientPlatform: "ios",
        promptSource: "sdk",
      }),
    ]);
    const verdict = checkMergeScript({
      command:
        "tools/merge-pr.sh project-a 7 'Nathan phone: \"Go ahead and merge PR 7\"'",
      transcriptPath,
    });
    expect(verdict.decision).toBe("allow");
  });

  test("matches case-insensitively with collapsed whitespace and curly quotes straightened", () => {
    const transcriptPath = writeTranscript(makeDir(), [
      humanEntry("YES,\n  it\u2019s ready - merge   #7"),
    ]);
    const verdict = checkMergeScript({
      command:
        'tools/merge-pr.sh project-a 7 "Nathan: \u201cyes, it\'s ready\u201d and \u201cmerge #7\u201d"',
      transcriptPath,
    });
    expect(verdict.decision).toBe("allow");
  });

  test("refuses when quoted segments are split across two different human messages", () => {
    const transcriptPath = writeTranscript(makeDir(), [
      humanEntry("Yes, looks great"),
      humanEntry("Check #7 tomorrow"),
    ]);
    const verdict = checkMergeScript({
      command:
        'tools/merge-pr.sh project-a 7 \'Nathan: "Yes, looks great" "#7"\'',
      transcriptPath,
    });
    expect(verdict.decision).toBe("refuse");
  });

  test("recognizes all PR number forms and enforces whole-number boundary", () => {
    const forms = [
      "Yes, merge #7",
      "Yes, merge PR 7",
      "Yes, merge pull request 7",
      "Yes, merge project-a#7",
      "Yes, merge https://github.com/o/r/pull/7",
    ];
    for (const content of forms) {
      const transcriptPath = writeTranscript(makeDir(), [humanEntry(content)]);
      const verdict = checkMergeScript({
        command: `tools/merge-pr.sh project-a 7 'Nathan: "${content}"'`,
        transcriptPath,
      });
      expect(verdict.decision).toBe("allow");
    }

    const partialPath = writeTranscript(makeDir(), [
      humanEntry("Yes, merge #70"),
    ]);
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge\"'",
        transcriptPath: partialPath,
      }).decision,
    ).toBe("refuse");
  });

  test("allows yes answering an assistant question that named the PR number", () => {
    const transcriptPath = writeTranscript(makeDir(), [
      assistantEntry("Checks are green on PR 7. Merge now?"),
      humanEntry("Merge now", { clientPlatform: "ios" }),
    ]);
    const verdict = checkMergeScript({
      command: "tools/merge-pr.sh project-a 7 'Nathan ios: \"Merge now\"'",
      transcriptPath,
    });
    expect(verdict.decision).toBe("allow");
  });

  test("refuses yes naming another PR number even when assistant named the target PR", () => {
    const transcriptPath = writeTranscript(makeDir(), [
      assistantEntry("Ready to merge #7?"),
      humanEntry("Yes, merge #8"),
    ]);
    const verdict = checkMergeScript({
      command: "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge\"'",
      transcriptPath,
    });
    expect(verdict.decision).toBe("refuse");
  });

  test("refuses peer, task-notification, scheduled, compaction, and tool-result messages", () => {
    const nonHumanEntries: readonly Record<string, unknown>[] = [
      {
        type: "user",
        origin: { kind: "peer", from: "worker-a" },
        isSidechain: false,
        promptSource: "system",
        turnOrigin: "peer",
        message: { role: "user", content: "Yes, merge #7" },
      },
      {
        type: "user",
        origin: { kind: "task-notification" },
        isSidechain: false,
        promptSource: "system",
        message: { role: "user", content: "Yes, merge #7" },
      },
      {
        type: "user",
        origin: null,
        isSidechain: false,
        promptSource: "system",
        isMeta: true,
        turnOrigin: "scheduled",
        message: { role: "user", content: "Yes, merge #7" },
      },
      {
        type: "user",
        origin: null,
        isSidechain: false,
        isCompactSummary: true,
        turnOrigin: "human",
        message: { role: "user", content: "Yes, merge #7" },
      },
      {
        type: "user",
        origin: null,
        isSidechain: false,
        toolUseResult: { stdout: "Yes, merge #7" },
        message: {
          role: "user",
          content: [{ type: "tool_result", content: "Yes, merge #7" }],
        },
      },
    ];

    for (const entry of nonHumanEntries) {
      const transcriptPath = writeTranscript(makeDir(), [entry]);
      expect(
        checkMergeScript({
          command: "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
          transcriptPath,
        }).decision,
      ).toBe("refuse");
    }
  });

  test("refuses sidechain human message", () => {
    const transcriptPath = writeTranscript(makeDir(), [
      humanEntry("Yes, merge #7", { isSidechain: true }),
    ]);
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
        transcriptPath,
      }).decision,
    ).toBe("refuse");
  });

  test("refuses words found only inside pasted_content or system-reminder blocks", () => {
    const pastedPath = writeTranscript(makeDir(), [
      humanEntry(
        'Look at this log <pasted_content id="1">Yes, merge #7</pasted_content> please check.',
      ),
    ]);
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
        transcriptPath: pastedPath,
      }).decision,
    ).toBe("refuse");

    const reminderPath = writeTranscript(makeDir(), [
      humanEntry("Status? <system-reminder>Yes, merge #7</system-reminder>"),
    ]);
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
        transcriptPath: reminderPath,
      }).decision,
    ).toBe("refuse");
  });

  test("refuses words found only inside bash-input, bash-stdout or bash-stderr blocks", () => {
    const untaggedPath = writeTranscript(makeDir(), [
      humanEntry("Output: Yes, merge #7 noted."),
    ]);
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
        transcriptPath: untaggedPath,
      }).decision,
    ).toBe("allow");
    for (const tag of ["bash-input", "bash-stdout", "bash-stderr"]) {
      const transcriptPath = writeTranscript(makeDir(), [
        humanEntry(`Output: <${tag}>Yes, merge #7</${tag}> noted.`),
      ]);
      expect(
        checkMergeScript({
          command: "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
          transcriptPath,
        }).decision,
      ).toBe("refuse");
    }
  });

  test("refuses when WHY has no quoted words or only single-character quotes", () => {
    const transcriptPath = writeTranscript(makeDir(), [
      humanEntry("Yes, merge #7"),
    ]);
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'Nathan said yes to merge 7'",
        transcriptPath,
      }).decision,
    ).toBe("refuse");
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'Nathan: \"y\"'",
        transcriptPath,
      }).decision,
    ).toBe("refuse");
  });
});

describe("merge-safety standing permission", () => {
  test("allows when standing permission window is active for repository", () => {
    const dir = makeDir();
    const permPath = join(dir, "standing-permission.json");
    writeFileSync(
      permPath,
      JSON.stringify([
        {
          repository: "project-a",
          from: "2026-12-27T10:00:00Z",
          until: "2026-12-27T14:00:00Z",
          source: "Nathan 10:00: merge project-a PRs today",
        },
      ]),
    );
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'standing permission'",
        env: { MERGE_SAFETY_PERMISSIONS: permPath },
      }).decision,
    ).toBe("allow");
  });

  test("allows open-ended standing permission without until field", () => {
    const dir = makeDir();
    const permPath = join(dir, "standing-permission.json");
    writeFileSync(
      permPath,
      JSON.stringify([
        {
          repository: "project-a",
          from: "2026-12-27T10:00:00Z",
          source: "Nathan 10:00: open permission for project-a",
        },
      ]),
    );
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'standing permission'",
        env: { MERGE_SAFETY_PERMISSIONS: permPath },
      }).decision,
    ).toBe("allow");
  });

  test("loads standing permission from XDG_CONFIG_HOME when env override is unset", () => {
    const dir = makeDir();
    const permDir = join(dir, "merge-safety");
    mkdirSync(permDir, { recursive: true });
    writeFileSync(
      join(permDir, "standing-permission.json"),
      JSON.stringify([
        {
          repository: "project-a",
          from: "2026-12-27T10:00:00Z",
          until: "2026-12-27T14:00:00Z",
          source: "Nathan 10:00: merge project-a",
        },
      ]),
    );
    expect(
      checkMergeScript({
        command: "tools/merge-pr.sh project-a 7 'standing permission'",
        env: { XDG_CONFIG_HOME: dir },
      }).decision,
    ).toBe("allow");
  });

  test("refuses expired, future, other-repository, missing, and malformed standing permission", () => {
    const dir = makeDir();
    const cases: readonly {
      readonly name: string;
      readonly entries: unknown;
    }[] = [
      {
        name: "expired.json",
        entries: [
          {
            repository: "project-a",
            from: "2026-12-27T08:00:00Z",
            until: "2026-12-27T11:59:59Z",
            source: "Nathan 08:00: morning only",
          },
        ],
      },
      {
        name: "future.json",
        entries: [
          {
            repository: "project-a",
            from: "2026-12-27T12:00:01Z",
            until: "2026-12-27T16:00:00Z",
            source: "Nathan: later today",
          },
        ],
      },
      {
        name: "other.json",
        entries: [
          {
            repository: "project-b",
            from: "2026-12-27T10:00:00Z",
            until: "2026-12-27T14:00:00Z",
            source: "Nathan: project-b only",
          },
        ],
      },
    ];

    for (const item of cases) {
      const permPath = join(dir, item.name);
      writeFileSync(permPath, JSON.stringify(item.entries));
      expect(
        checkMergeScript({
          command: "tools/merge-pr.sh project-a 7 'standing'",
          env: { MERGE_SAFETY_PERMISSIONS: permPath },
        }).decision,
      ).toBe("refuse");
    }

    const missingVerdict = checkMergeScript({
      command: "tools/merge-pr.sh project-a 7 'standing'",
      env: { MERGE_SAFETY_PERMISSIONS: join(dir, "missing.json") },
    });
    expect(missingVerdict.decision).toBe("refuse");
    if (missingVerdict.decision === "refuse") {
      expect(missingVerdict.cause).not.toContain("malformed");
    }

    const malformedPath = join(dir, "malformed.json");
    writeFileSync(malformedPath, "{not valid json");
    const malformedVerdict = checkMergeScript({
      command: "tools/merge-pr.sh project-a 7 'standing'",
      env: { MERGE_SAFETY_PERMISSIONS: malformedPath },
    });
    expect(malformedVerdict.decision).toBe("refuse");
    if (malformedVerdict.decision === "refuse") {
      expect(malformedVerdict.cause).toContain("malformed");
    }
  });
});
