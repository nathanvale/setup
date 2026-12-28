import { describe, expect, test } from "bun:test";
import { posix } from "node:path";
import { checkDeleteCommand } from "../bin/delete-safety/delete-command.ts";
import {
  DELETE_SAFETY_SCOPE_NOTE,
  runDeleteSafetyHook,
} from "../bin/delete-safety/delete-safety.ts";

function p(...parts: readonly string[]): string {
  return posix.join(posix.sep, ...parts);
}

const fakeHome = p("Users", "example");
const fakeTmp = p("workspace", "session-tmp");
const fakeCwd = p("Users", "example", "code", "project-a", "src");
const secretMarker = "SECRET_TOKEN_VALUE_DO_NOT_LEAK";
const baseEnv: Readonly<Record<string, string>> = {
  HOME: fakeHome,
  TMPDIR: fakeTmp,
  API_TOKEN: secretMarker,
};

function check(
  command: string,
  options: {
    readonly cwd?: string | null;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly recordedEntries?: readonly {
      readonly host: string;
      readonly path: string;
    }[];
  } = {},
) {
  return checkDeleteCommand({
    command,
    cwd: options.cwd === undefined ? fakeCwd : options.cwd,
    env: options.env ?? baseEnv,
    recordedEntries: options.recordedEntries ?? [],
    tempRoots: [fakeTmp],
  });
}

function expectRefused(
  command: string,
  causePattern: RegExp,
  options?: Parameters<typeof check>[1],
): void {
  const verdict = check(command, options);
  expect(verdict.decision, `expected refuse for: ${command}`).toBe("refuse");
  if (verdict.decision !== "refuse") return;
  expect(verdict.cause, `unexpected cause for: ${command}`).toMatch(
    causePattern,
  );
  expect(verdict.repair, `missing Repair line for: ${command}`).toContain(
    "Repair:",
  );
  expect(verdict.cause).not.toContain(secretMarker);
  expect(verdict.repair).not.toContain(secretMarker);
}

function expectAllowedCommand(
  command: string,
  options?: Parameters<typeof check>[1],
): void {
  const verdict = check(command, options);
  expect(verdict, `expected allow for: ${command}`).toEqual({
    decision: "allow",
  });
}

const deleteSpellings = [
  (target: string) => `rm -r ${target}`,
  (target: string) => `rm -R ${target}`,
  (target: string) => `rm -fr ${target}`,
  (target: string) => `rm --recursive --force ${target}`,
  (target: string) => `find ${target} -delete`,
  (target: string) => `find ${target} -exec rm -rf {} +`,
  (target: string) => `sudo rm -rf ${target}`,
  (target: string) => `env rm -rf ${target}`,
  (target: string) => `command rm -rf ${target}`,
];

describe("delete-safety root and top-level folder refusals", () => {
  test("refuses deleting / and every direct child of / across delete spellings", () => {
    const topLevelTargets = [
      "/",
      "//",
      p("usr"),
      `${p("usr")}/`,
      `${p("usr")}//`,
      p("Users"),
      p("home"),
      p("etc"),
      p("opt"),
      p("etc", "sub", ".."),
      `'${p("etc")}'`,
      `"${p("usr")}"`,
    ];

    for (const target of topLevelTargets) {
      for (const build of deleteSpellings) {
        expectRefused(build(target), /root|top-level/i);
      }
    }

    expectRefused(`cd ${p("etc")} && rm -rf .`, /top-level/i);
    expectRefused(`cd ${p("usr")}; rm -rf ./`, /top-level/i);
    expectRefused(`cd ${p("etc", "sub")} && rm -rf ..`, /top-level/i);
    expectRefused("cd / && rm -rf .", /root/i);
  });
});

describe("delete-safety macOS /private aliases of top-level folders", () => {
  test("refuses /etc, /var, /tmp and their /private real folders whether named directly, with a trailing slash, or after cd", () => {
    const aliasTargets = [
      p("etc"),
      `${p("etc")}/`,
      p("private", "etc"),
      `${p("private", "etc")}/`,
      p("var"),
      `${p("var")}/`,
      p("private", "var"),
      p("tmp"),
      `${p("tmp")}/`,
      p("private", "tmp"),
      `${p("home")}/`,
    ];

    for (const target of aliasTargets) {
      for (const build of deleteSpellings) {
        expectRefused(build(target), /top-level/i);
      }
    }

    for (const folder of ["etc", "var", "tmp", "home"]) {
      expectRefused(`cd ${p(folder)} && rm -rf .`, /top-level/i);
      expectRefused(`cd ${p(folder)}; rm -rf ./`, /top-level/i);
      expectRefused(`rm -rf "${p(folder)}/$folder"`, /top-level/i);
    }
    expectRefused(`cd ${p("private", "etc")} && rm -rf .`, /top-level/i);
  });
});

describe("delete-safety local home and home-child refusals", () => {
  test("refuses deleting the home folder and direct children across all spellings", () => {
    const homeTargets = [
      "~",
      "~/",
      "~//",
      "$HOME",
      "${HOME}",
      '"$HOME"',
      '"${HOME}"',
      '"$HOME/"',
      fakeHome,
      `${fakeHome}/`,
      `${fakeHome}//`,
      `${fakeHome}/code/..`,
      "~/code",
      "~/code/",
      "~//code",
      "~/Documents",
      "~/.ssh",
      "~/.config",
      '"$HOME/code"',
      '"${HOME}/Documents"',
      `"${fakeHome}/code/project-a/.."`,
      `'${fakeHome}/Documents'`,
    ];

    for (const target of homeTargets) {
      for (const build of deleteSpellings) {
        expectRefused(build(target), /home/i);
      }
    }

    expectRefused("cd ~ && rm -rf .", /home/i);
    expectRefused('cd "$HOME"; rm -rf ./', /home/i);
    expectRefused("cd ~/code && rm -rf .", /home/i);
    expectRefused("cd ~/code; rm -rf ./", /home/i);
    expectRefused("cd ~/code/project-a && rm -rf ..", /home/i);
  });
});

describe("delete-safety unresolvable target refusals", () => {
  test("refuses unset or empty variables leaving path empty, at /, or at a guarded folder", () => {
    const commands = [
      'rm -rf "$folder"',
      'rm -rf "${folder}"',
      'rm -rf "/$folder"',
      'rm -rf "/etc/$folder"',
      'rm -rf "$HOME/$folder"',
      'rm -rf "${HOME}/${folder}"',
      'rm -rf "$HOME/code/$folder"',
      'rm -rf "~/code/$(echo sub)"',
      `rm -rf ${fakeHome}/code/project-a/$(echo sub)`,
      `rm -rf ${fakeHome}/code/project-a/\`echo sub\``,
      'cd "$unknown_dir" && rm -rf .',
      'cd "$unknown_dir"; rm -rf ./',
      'cd "$unknown_dir" && rm -rf ..',
      'cd "$(unknown_cmd)" && rm -rf .',
    ];

    for (const command of commands) {
      expectRefused(
        command,
        /cannot be verified|unknown|unresolved|home|root|top-level/i,
      );
    }

    expectRefused(
      'rm -rf "$HOME/code/project-a"',
      /unknown|unresolved|empty/i,
      {
        env: { HOME: "", TMPDIR: fakeTmp },
      },
    );
  });
});

describe("delete-safety ssh remote refusals", () => {
  test("refuses root, top-level, remote home, remote home children, and unresolvable targets over ssh", () => {
    const remoteTargets = [
      "/",
      p("etc"),
      p("usr"),
      p("Users", "example"),
      p("Users", "example", "code"),
      p("home", "example"),
      p("home", "example", "Documents"),
      p("root"),
      p("root", ".ssh"),
      "~",
      "~/",
      "~/code",
      '"$HOME"',
      '"${HOME}/code"',
      '"$HOME/$folder"',
    ];

    for (const target of remoteTargets) {
      expectRefused(
        `ssh host-a 'rm -rf ${target}'`,
        /root|top-level|home|unknown|unresolved/i,
      );
      expectRefused(
        `ssh host-a -- rm -rf ${target}`,
        /root|top-level|home|unknown|unresolved/i,
      );
    }

    expectRefused(
      `ssh host-a 'cd ${p("Users", "example")} && rm -rf .'`,
      /home/i,
    );
    expectRefused(
      `ssh host-a 'cd ${p("home", "example", "code")}; rm -rf ./'`,
      /home/i,
    );
    expectRefused(
      "ssh host-a 'cd \"$unknown\" && rm -rf .'",
      /unknown|unresolved/i,
    );
    expectRefused("ssh host-a 'rm -rf .'", /unknown|unresolved/i);
  });
});

describe("delete-safety allowed ordinary deletes and hook contract", () => {
  test("allows ordinary deletes two or more levels under home, single files, git worktree remove, and recorded temp folders", () => {
    const allowedTargets = [
      `${fakeHome}/code/project-a/build`,
      `"${fakeHome}/code/project-a/build/"`,
      `"${fakeHome}/code/project-a//build"`,
      "~/code/project-a/scratch.log",
      '"$HOME/code/project-a/tmp-output"',
      '"${HOME}/code/project-a/tmp-output"',
    ];

    for (const target of allowedTargets) {
      for (const build of deleteSpellings) {
        expectAllowedCommand(build(target));
      }
    }

    expectAllowedCommand(
      `ssh host-a 'rm -rf ${p("Users", "example", "code", "project-a", "build")}'`,
    );
    expectAllowedCommand(
      `ssh host-a -- rm -rf ${p("home", "example", "code", "project-a", "build")}`,
    );
    expectAllowedCommand(
      `ssh host-a 'rm -rf ${p("root", "work", "project-a")}'`,
    );
    expectAllowedCommand("git worktree remove ~/code/project-a");
    expectAllowedCommand(
      `git worktree remove ${p("Users", "example", "code", "project-a")}`,
    );

    const recordedTemp = posix.join(fakeTmp, "setup-delguard.abc123");
    expectAllowedCommand(`rm -rf ${recordedTemp}`, {
      recordedEntries: [{ host: "local", path: recordedTemp }],
    });
    expectAllowedCommand(`rm -rf ${recordedTemp}/nested`, {
      recordedEntries: [{ host: "local", path: recordedTemp }],
    });
  });

  test("hook refusal prints cause and Repair without leaking environment secrets", async () => {
    let stdout = "";
    let stderr = "";
    const exitCode = await runDeleteSafetyHook({
      env: baseEnv,
      readStdin: () =>
        Promise.resolve(
          JSON.stringify({
            session_id: "sess-wide",
            cwd: fakeCwd,
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command: 'rm -rf "$HOME/$folder"' },
          }),
        ),
      writeStdout: (text) => {
        stdout += text;
      },
      writeStderr: (text) => {
        stderr += text;
      },
    });

    expect(exitCode).toBe(2);
    expect(stderr).toMatch(/home/i);
    expect(stderr).toContain("Repair:");
    expect(stderr).not.toContain(secretMarker);
    expect(stdout).not.toContain(secretMarker);
  });

  test("states plainly that program-made deletes (shutil.rmtree, fs.rm, find in a script file) are not seen", () => {
    expect(DELETE_SAFETY_SCOPE_NOTE).toContain("shutil.rmtree");
    expect(DELETE_SAFETY_SCOPE_NOTE).toContain("fs.rm");
    expect(DELETE_SAFETY_SCOPE_NOTE).toContain("script file");
  });
});
