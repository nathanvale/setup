import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import {
  claudePostPayload,
  claudePrePayload,
  createSandbox,
  expectAllowed,
  expectClaudeOrCodexDeny,
  runDeleteSafety,
  systemTmpRoot,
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

  test("refuses a relative delete after cd to the home folder, since it targets a folder directly inside home", () => {
    const sandbox = createSandbox(tempDirs);
    for (const command of [
      'cd "$HOME" && rm -rf build',
      "cd ~ && rm -rf build",
    ]) {
      const result = runDeleteSafety({
        sandbox,
        payload: claudePrePayload(command, sandbox.workspaceCwd),
      });
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain("directly inside the home folder");
      expect(result.stderr).toContain("Repair:");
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

describe("delete-safety find action operands", () => {
  test("refuses unrecorded temp targets passed as operands to find delete actions", () => {
    const sandbox = createSandbox(tempDirs);
    const unrecorded = join(sandbox.tmpDir, "unrecorded-find-target");
    mkdirSync(unrecorded, { recursive: true });
    const actions = [
      `find /usr -maxdepth 0 -exec rm -rf ${unrecorded} \\;`,
      `find /usr -maxdepth 0 -execdir rm -rf ${unrecorded} \\;`,
      `find /usr -maxdepth 0 -ok rmdir ${unrecorded} \\;`,
      `find /usr -maxdepth 0 -okdir trash ${unrecorded} +`,
      `find /usr -maxdepth 0 -exec rm -f {} ${unrecorded} +`,
    ];
    for (const command of actions) {
      expectClaudeOrCodexDeny(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(command, sandbox.workspaceCwd),
        }),
        "did not record",
      );
    }
  });

  test("allows find delete actions outside temp roots when operands only reference {}", () => {
    const sandbox = createSandbox(tempDirs);
    const outsideDir = join(sep, "workspace", "fake-repo");
    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `find ${outsideDir} -name '*.o' -exec rm -f {} +`,
          sandbox.workspaceCwd,
        ),
      }),
    );
  });
});

describe("delete-safety positional and special shell parameters", () => {
  test("refuses positional and special shell parameters under a recorded temp folder", () => {
    const sandbox = createSandbox(tempDirs);
    const recorded = join(sandbox.tmpDir, "setup-ds.param1");
    mkdirSync(recorded, { recursive: true });
    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          "mktemp -d -t setup-ds.XXXXXX",
          `${recorded}\n`,
          sandbox.workspaceCwd,
          "param-sess",
        ),
      }),
    );

    const parameters = [
      "$0",
      "$1",
      "$2",
      "$9",
      "${10}",
      "$@",
      "$*",
      "$#",
      "$?",
      "$$",
      "$!",
      "$-",
      "$X",
    ];
    for (const param of parameters) {
      expectClaudeOrCodexDeny(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(
            `rm -rf "${recorded}/${param}"`,
            sandbox.workspaceCwd,
            "param-sess",
          ),
        }),
        "unknown",
      );
    }

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `bash -c 'rm -rf "$1"' _ x`,
          sandbox.workspaceCwd,
          "param-sess",
        ),
      }),
      "unknown",
    );

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `rm -rf "${recorded}/sub"`,
          sandbox.workspaceCwd,
          "param-sess",
        ),
      }),
    );
  });
});

describe("delete-safety targets at or above temp roots", () => {
  test("refuses delete targets and find search roots at or above any temp root", () => {
    const sandbox = createSandbox(tempDirs);
    const commands = [
      "rm -rf /t*/victim",
      "find / -name 'tmp.*' -delete",
      "find /private/var -name 'tmp.*' -delete",
      "rm -rf /var",
    ];
    for (const command of commands) {
      expectClaudeOrCodexDeny(
        runDeleteSafety({
          sandbox,
          payload: claudePrePayload(command, sandbox.workspaceCwd),
        }),
        "at or above a temp root",
      );
    }
  });

  test("allows deletes in repositories and paths unrelated to temp roots", () => {
    const sandbox = createSandbox(tempDirs);
    const commands = [
      `rm -rf ${sandbox.workspaceCwd}/build/*`,
      `find ${sandbox.workspaceCwd} -name '*.tmp' -delete`,
      "rm -rf /usr/local/nothing-here",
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

describe("delete-safety dot-dot prefixed entry names", () => {
  test("refuses unrecorded ..hidden directly under a temp root and allows ..hidden inside a recorded folder", () => {
    const sandbox = createSandbox(tempDirs);
    const unrecordedDotDot = join(systemTmpRoot, "..hidden");
    const recorded = join(sandbox.tmpDir, "setup-ds.dotdot");
    const recordedDotDot = join(recorded, "..hidden");
    mkdirSync(recordedDotDot, { recursive: true });

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePostPayload(
          "mktemp -d -t setup-ds.XXXXXX",
          `${recorded}\n`,
          sandbox.workspaceCwd,
          "dotdot-sess",
        ),
      }),
    );

    expectClaudeOrCodexDeny(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `rm -rf ${unrecordedDotDot}`,
          sandbox.workspaceCwd,
          "dotdot-sess",
        ),
      }),
      "did not record",
    );

    expectAllowed(
      runDeleteSafety({
        sandbox,
        payload: claudePrePayload(
          `rm -rf ${recordedDotDot}`,
          sandbox.workspaceCwd,
          "dotdot-sess",
        ),
      }),
    );
  });
});
