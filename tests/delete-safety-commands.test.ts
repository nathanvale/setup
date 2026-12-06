import { afterEach, describe, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  claudePrePayload,
  createSandbox,
  expectAllowed,
  expectClaudeOrCodexDeny,
  runDeleteSafety,
} from "./support/delete-safety-fixture.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("delete-safety cd and pushd target resolution", () => {
  test("refuses relative deletes after cd to TMPDIR, unknown variables, or command substitutions", () => {
    const sandbox = createSandbox(tempDirs);
    const commands = [
      "cd $TMPDIR && rm -rf ./*",
      'cd "$TMPDIR"; find . -mindepth 1 -delete',
      'cd "${TMPDIR}" && rm -rf setup-ds.abc',
      'cd "$X" && rm -rf foo',
      'cd "$(mktemp -d)" && cd .. && rm -rf tmp.x',
      'pushd "$TMPDIR" && rm -rf setup-ds.abc',
      'pushd "$X" && rm -rf foo',
      "cd /tmp/* && rm -rf foo",
      "cd - && rm -rf foo",
      "cd /tmp && rm -rf x",
    ];
    for (const command of commands) {
      expectClaudeOrCodexDeny(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(command, sandbox.workspaceCwd),
        }),
        "Refused delete",
      );
    }
  });

  test("allows relative deletes after cd or pushd to a known directory outside temp roots", () => {
    const sandbox = createSandbox(tempDirs);
    const commands = [
      `cd ${sandbox.workspaceCwd} && rm -rf build`,
      `pushd ${sandbox.workspaceCwd} && rm -rf build`,
      'cd "$HOME" && rm -rf build',
      "cd ~ && rm -rf build",
    ];
    for (const command of commands) {
      expectAllowed(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(command, sandbox.workspaceCwd),
        }),
      );
    }
  });
});

describe("delete-safety relative globs without a slash", () => {
  test("allows relative globs without a slash when cwd is outside temp roots", () => {
    const sandbox = createSandbox(tempDirs);
    const commands = [
      "rm -f *.log",
      "rm -rf build/*",
      "rm -f item-?",
      "rm -f item-[0-9]",
      "rm -f {a,b}.log",
    ];
    for (const command of commands) {
      expectAllowed(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(command, sandbox.workspaceCwd),
        }),
      );
    }
  });

  test("refuses relative globs without a slash when cwd is in a temp root or unknown", () => {
    const sandbox = createSandbox(tempDirs);
    const tempSub = join(sandbox.tmpDir, "work");
    mkdirSync(tempSub, { recursive: true });

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload("rm -f *.log", sandbox.tmpDir),
      }),
      "wildcard",
    );
    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload("rm -f *.log", tempSub),
      }),
      "wildcard",
    );
    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          'cd "$X" && rm -f *.log',
          sandbox.workspaceCwd,
        ),
      }),
      "unknown",
    );
  });
});
