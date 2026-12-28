import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  claudePostPayload,
  claudePrePayload,
  createSandbox,
  expectClaudeOrCodexDeny,
  runDeleteSafety,
  sessionLedgerPath,
} from "./support/delete-safety-fixture.ts";

const tempDirs: string[] = [];
const sessionId = "message";
const folderName = "job.XXXXXX.a1b2c3d4e5";
const formThatWorks =
  "run mktemp -d as its own command, so the path is alone on its line";
type Sandbox = ReturnType<typeof createSandbox>;

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeFolder(sandbox: Sandbox): string {
  const folder = join(sandbox.tmpDir, folderName);
  mkdirSync(folder, { recursive: true });
  return folder;
}

function finishCommand(sandbox: Sandbox, command: string, stdout: string) {
  const finished = runDeleteSafety({
    sandbox,
    payload: claudePostPayload(
      command,
      stdout,
      sandbox.workspaceCwd,
      sessionId,
    ),
  });
  expect(finished.exitCode).toBe(0);
  expect(finished.stderr).toBe("");
  return finished.stdout;
}

function expectMessage(stdout: string): void {
  const parsed: unknown = JSON.parse(stdout);
  expect(parsed).toMatchObject({
    hookSpecificOutput: { hookEventName: "PostToolUse" },
  });
  const output: unknown = Reflect.get(Object(parsed), "hookSpecificOutput");
  expect(String(Reflect.get(Object(output), "additionalContext"))).toContain(
    formThatWorks,
  );
}

function expectStillRefused(sandbox: Sandbox, folder: string): void {
  expect(existsSync(sessionLedgerPath(sandbox.stateHome, sessionId))).toBe(
    false,
  );
  const refused = runDeleteSafety({
    sandbox,
    payload: claudePrePayload(
      `rm -rf ${folder}`,
      sandbox.workspaceCwd,
      sessionId,
    ),
  });
  expectClaudeOrCodexDeny(refused, "did not record");
  expect(refused.stderr).toContain(formThatWorks);
}

const make = "$(mktemp -d -t job.XXXXXX)";

describe("a folder printed with a label stays refused and the session is told how to print it", () => {
  const refusedOn28December: readonly {
    readonly title: string;
    readonly command: string;
    readonly printed: (folder: string) => string;
  }[] = [
    {
      title: "kernel coordinator",
      command: `U=/units\nT=${make} || exit 1; echo "created $T"\ncp "$U/a.ts" "$T/a.ts" || exit 1`,
      printed: (folder) => `created ${folder}\n== before source\n`,
    },
    {
      title: "kernel reviewer",
      command: `T=${make}; echo "TEMP $T"; echo $T > scratch/tmp1; bun probe.ts $(cd $T && pwd -P)`,
      printed: (folder) => `TEMP ${folder}\nfifo ok\n`,
    },
    {
      title: "skills coordinator",
      command: `D=${make}; echo "clone root: $D"; git clone -q . $D/skills && git -C $D/skills log -1`,
      printed: (folder) => `clone root: ${folder}\n028681c\n`,
    },
    {
      title: "skills reviewer",
      command: `W=${make} || exit 1; echo "W=$W"\ncp -cR $R $W/skills || exit 1`,
      printed: (folder) => `W=${folder}\n=== RED\n`,
    },
    {
      title: "wiki core reviewer",
      command: `cd "$R"\nD=${make}; echo "TMP $D"\ngit clone -q . "$D/c" && cd "$D/c"`,
      printed: (folder) => `TMP ${folder}\n## calendar only\n`,
    },
    {
      title: "setup coordinator",
      command: `K=${make}; R=${make}; echo "$K" > k.txt; echo "K=$K R=$R H=$H"`,
      printed: (folder) => `K=${folder} R=${folder}2 H=6a68de2\n`,
    },
    {
      title: "template coordinator",
      command: `R=${make} && echo "review folder $R" && git clone -q $W $R/template`,
      printed: (folder) => `review folder ${folder}\n761b5a4\n`,
    },
  ];

  for (const shape of refusedOn28December) {
    test(shape.title, () => {
      const sandbox = createSandbox(tempDirs);
      const folder = makeFolder(sandbox);
      expectMessage(
        finishCommand(sandbox, shape.command, shape.printed(folder)),
      );
      expectStillRefused(sandbox, folder);
    });
  }
});

describe("another session's folder stays refused", () => {
  const commands = [
    `D=$(cat other.path) || D=${make}; echo "TMP $D"`,
    `D=${make}; [ -n "$V" ] && echo "TMP $D"; cat other.log`,
  ];
  for (const command of commands) {
    test(command, () => {
      const sandbox = createSandbox(tempDirs);
      const other = makeFolder(sandbox);
      expectMessage(finishCommand(sandbox, command, `TMP ${other}\n`));
      expectStillRefused(sandbox, other);
    });
  }
});

describe("when the session is told", () => {
  test("one folder of two was recorded", () => {
    const sandbox = createSandbox(tempDirs);
    const folder = makeFolder(sandbox);
    expectMessage(
      finishCommand(
        sandbox,
        `mktemp -d -t job.XXXXXX; D=${make}; echo "TMP $D"`,
        `${folder}\nTMP ${folder}2\n`,
      ),
    );
  });

  test("the path was alone but its parent could not be worked out", () => {
    const sandbox = createSandbox(tempDirs);
    const folder = makeFolder(sandbox);
    const stdout = finishCommand(
      sandbox,
      `mktemp -d "\${TMPDIR:-/tmp}/job.XXXXXX"`,
      `${folder}\n`,
    );
    expectMessage(stdout);
    expect(stdout).toContain("could not work out the folder's parent or name");
    expectStillRefused(sandbox, folder);
  });

  test("not when the path was alone on its line", () => {
    const sandbox = createSandbox(tempDirs);
    const folder = makeFolder(sandbox);
    expect(
      finishCommand(sandbox, "mktemp -d -t job.XXXXXX", `${folder}\n`),
    ).toBe("");
  });

  const commandsThatLeaveNoFolder = [
    "git status",
    "mktemp -t job.XXXXXX",
    "grep -rn 'mktemp -d' rules",
    "cat > make.sh <<'END'\nD=$(mktemp -d)\nEND",
    "# mktemp -d\nls",
    `D=${make} && cp a "$D" && rm -rf "$D"`,
    `D=${make}; rm -rf \${D}`,
    `D=${make}; rmdir "$D"`,
    `D=${make}; trap 'rm -rf "$D"' EXIT; cp a "$D"`,
  ];
  for (const command of commandsThatLeaveNoFolder) {
    test(`not after ${JSON.stringify(command)}`, () => {
      const sandbox = createSandbox(tempDirs);
      expect(finishCommand(sandbox, command, "done\n")).toBe("");
    });
  }

  test("still told when only part of the folder is deleted", () => {
    const sandbox = createSandbox(tempDirs);
    expectMessage(
      finishCommand(sandbox, `D=${make}; rm -rf "$D/sub"`, "done\n"),
    );
  });
});
