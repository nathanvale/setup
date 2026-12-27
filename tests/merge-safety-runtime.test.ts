import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runMergeSafetyHook } from "../bin/merge-safety/merge-safety.ts";
import { testFolder } from "./support/test-folder.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeDir(): string {
  const dir = testFolder("setup-mergeguard-rt-");
  tempDirs.push(dir);
  return dir;
}

const FIXED_NOW = new Date("2026-12-27T12:00:00Z");

async function runHook(params: {
  readonly payload: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  let stdout = "";
  let stderr = "";
  const raw =
    typeof params.payload === "string"
      ? params.payload
      : JSON.stringify(params.payload);
  const exitCode = await runMergeSafetyHook({
    readStdin: () => Promise.resolve(raw),
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: (text) => {
      stderr += text;
    },
    env: params.env ?? {},
    now: () => FIXED_NOW,
  });
  return { exitCode, stdout, stderr };
}

function claudeBashPayload(
  command: string,
  options: {
    readonly cwd?: string;
    readonly transcriptPath?: string | undefined;
  } = {},
): Record<string, unknown> {
  return {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_input: { command },
    cwd: options.cwd ?? makeDir(),
    ...(options.transcriptPath !== undefined
      ? { transcript_path: options.transcriptPath }
      : {}),
  };
}

describe("merge-safety hook runtime fail-closed and non-merge safety", () => {
  test("fails closed on missing transcript for merge-pr.sh while allowing non-merge commands", async () => {
    const mergeResult = await runHook({
      payload: claudeBashPayload(
        "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
      ),
    });
    expect(mergeResult.exitCode).toBe(2);
    expect(mergeResult.stderr).toContain("Repair:");
    const denyJson: unknown = JSON.parse(mergeResult.stdout);
    expect(denyJson).toMatchObject({
      hookSpecificOutput: { permissionDecision: "deny" },
    });

    const safeResult = await runHook({
      payload: claudeBashPayload("git status"),
    });
    expect(safeResult.exitCode).toBe(0);
    expect(safeResult.stdout).toBe("");
    expect(safeResult.stderr).toBe("");
  });

  test("fails closed on unreadable transcript path while allowing non-merge commands", async () => {
    const dir = makeDir();
    const missingFile = join(dir, "missing.jsonl");
    const unreadableDir = join(dir, "a-directory");
    mkdirSync(unreadableDir, { recursive: true });

    for (const transcriptPath of [missingFile, unreadableDir]) {
      const mergeResult = await runHook({
        payload: claudeBashPayload(
          "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
          { cwd: dir, transcriptPath },
        ),
      });
      expect(mergeResult.exitCode).toBe(2);
      expect(mergeResult.stderr).toContain("Repair:");

      const safeResult = await runHook({
        payload: claudeBashPayload("gh pr view 7", {
          cwd: dir,
          transcriptPath,
        }),
      });
      expect(safeResult.exitCode).toBe(0);
    }
  });

  test("skips malformed JSONL lines, allows when a valid matching line exists, refuses when none matches", async () => {
    const dir = makeDir();
    const mixedPath = join(dir, "mixed.jsonl");
    writeFileSync(
      mixedPath,
      [
        "{not json at all",
        JSON.stringify({
          type: "user",
          origin: { kind: "human" },
          isSidechain: false,
          message: { role: "user", content: "Yes, merge #7" },
        }),
        "truncated{",
      ].join("\n"),
    );

    const allowed = await runHook({
      payload: claudeBashPayload(
        "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
        { cwd: dir, transcriptPath: mixedPath },
      ),
    });
    expect(allowed.exitCode).toBe(0);

    const brokenOnlyPath = join(dir, "broken.jsonl");
    writeFileSync(brokenOnlyPath, "{bad line 1\n{bad line 2\n");

    const refused = await runHook({
      payload: claudeBashPayload(
        "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
        { cwd: dir, transcriptPath: brokenOnlyPath },
      ),
    });
    expect(refused.exitCode).toBe(2);

    const safeOnBroken = await runHook({
      payload: claudeBashPayload("echo hello", {
        cwd: dir,
        transcriptPath: brokenOnlyPath,
      }),
    });
    expect(safeOnBroken.exitCode).toBe(0);
  });

  test("refusal never prints unrelated transcript content", async () => {
    const dir = makeDir();
    const privateMarker = "PRIVATE_UNRELATED_SESSION_NOTE_98412";
    const transcriptPath = join(dir, "session.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "user",
        origin: { kind: "human" },
        isSidechain: false,
        message: { role: "user", content: `${privateMarker} check later` },
      })}\n`,
    );

    const result = await runHook({
      payload: claudeBashPayload(
        "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
        { cwd: dir, transcriptPath },
      ),
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr).not.toContain(privateMarker);
    expect(result.stdout).not.toContain(privateMarker);
    expect(result.stderr).toContain("project-a#7");
    expect(result.stderr).toContain("Repair:");
  });

  test("checks other segments in the same command as merge-pr.sh under A", async () => {
    const dir = makeDir();
    const transcriptPath = join(dir, "session.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        type: "user",
        origin: { kind: "human" },
        isSidechain: false,
        message: { role: "user", content: "Yes, merge #7" },
      })}\n`,
    );

    const allowedWithSafeChain = await runHook({
      payload: claudeBashPayload(
        "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"' && echo done",
        { cwd: dir, transcriptPath },
      ),
    });
    expect(allowedWithSafeChain.exitCode).toBe(0);

    const refusedWithGhMerge = await runHook({
      payload: claudeBashPayload(
        "tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"' && gh pr merge 8",
        { cwd: dir, transcriptPath },
      ),
    });
    expect(refusedWithGhMerge.exitCode).toBe(2);
  });

  test("checks merge-pr.sh invoked through bash or sh without -c", async () => {
    const result = await runHook({
      payload: claudeBashPayload(
        "bash tools/merge-pr.sh project-a 7 'Nathan: \"Yes, merge #7\"'",
      ),
    });
    expect(result.exitCode).toBe(2);
  });

  test("emits antigravity deny JSON with exit 0 and fails closed on malformed hook JSON", async () => {
    const agResult = await runHook({
      payload: {
        hookEventName: "PreToolUse",
        toolCall: {
          name: "run_command",
          args: { CommandLine: "gh pr merge 7" },
        },
        cwd: makeDir(),
      },
    });
    expect(agResult.exitCode).toBe(0);
    const parsed: unknown = JSON.parse(agResult.stdout);
    expect(parsed).toMatchObject({ decision: "deny" });
    expect(agResult.stdout).toContain("Repair:");

    const badPayload = await runHook({ payload: "{not-json" });
    expect(badPayload.exitCode).toBe(2);
    expect(badPayload.stderr).toContain("Repair:");
  });

  test("every refusal states that the hook guards against mistakes, not against an agent that sets out to cheat", async () => {
    const result = await runHook({
      payload: claudeBashPayload("gh pr merge 7 --squash"),
    });
    expect(result.exitCode).toBe(2);
    expect(result.stderr.trim()).toEndWith(
      "This hook guards against mistakes, not against an agent that sets out to cheat.",
    );
    expect(result.stdout).toContain(
      "This hook guards against mistakes, not against an agent that sets out to cheat.",
    );
  });
});
