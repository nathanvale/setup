import { afterEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";
import { checkDeleteCommand } from "../bin/delete-safety/delete-command.ts";
import { testFolder } from "./support/test-folder.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function p(...parts: readonly string[]): string {
  return posix.join(posix.sep, ...parts);
}

const fakeHome = p("home", "example");
const fakeTmp = p("workspace", "session-tmp");
const fakeCwd = p("home", "example", "code", "project-a", "src");
const baseEnv: Readonly<Record<string, string>> = {
  HOME: fakeHome,
  TMPDIR: fakeTmp,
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
    readonly tempRoots?: readonly string[];
  } = {},
) {
  return checkDeleteCommand({
    command,
    cwd: options.cwd === undefined ? fakeCwd : options.cwd,
    env: options.env ?? baseEnv,
    recordedEntries: options.recordedEntries ?? [],
    tempRoots: options.tempRoots ?? [fakeTmp],
  });
}

function expectRefused(
  command: string,
  options?: Parameters<typeof check>[1],
): void {
  const verdict = check(command, options);
  expect(verdict.decision, `expected refuse for: ${command}`).toBe("refuse");
  if (verdict.decision === "refuse") {
    expect(verdict.repair, `missing Repair line for: ${command}`).toContain(
      "Repair:",
    );
  }
}

function expectAllowed(
  command: string,
  options?: Parameters<typeof check>[1],
): void {
  const verdict = check(command, options);
  expect(verdict, `expected allow for: ${command}`).toEqual({
    decision: "allow",
  });
}

function initGitRepo(repoDir: string, gitignoreLines: readonly string[]): void {
  mkdirSync(repoDir, { recursive: true });
  const init = Bun.spawnSync(["git", "init", "-q", repoDir], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5_000,
    killSignal: "SIGKILL",
  });
  if (init.exitCode !== 0) {
    throw new Error(`git init failed: ${init.stderr.toString()}`);
  }
  writeFileSync(join(repoDir, ".gitignore"), `${gitignoreLines.join("\n")}\n`);
}

function createDiskFixture(): {
  readonly root: string;
  readonly homeDir: string;
  readonly tmpDir: string;
  readonly repoDir: string;
  readonly scratchDir: string;
  readonly env: Readonly<Record<string, string>>;
} {
  const root = testFolder("setup-delguard-");
  tempDirs.push(root);
  const homeDir = join(root, "home");
  const tmpDir = join(root, "tmp");
  const repoDir = join(homeDir, "code", "project-a");
  const scratchDir = join(root, "scratch");
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(scratchDir, { recursive: true });
  initGitRepo(repoDir, ["node_modules/"]);
  mkdirSync(join(repoDir, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  return {
    root,
    homeDir,
    tmpDir,
    repoDir,
    scratchDir,
    env: { HOME: homeDir, TMPDIR: tmpDir },
  };
}

describe("delete-safety unknown target bypasses", () => {
  test("refuses dynamic paths followed by .. segments", () => {
    const fixture = createDiskFixture();
    const cases = [
      'rm -rf "$HOME/code/project-a/src/$folder/../../.."',
      'rm -rf "/home/example/code/project-a/src/$folder/../../../../.."',
      "rm -rf /home/example/code/project-a/src/*/../../../..",
      'rm -rf "$HOME/code/project-a/src/a/$x/../../../.."',
    ];
    for (const command of cases) {
      expectRefused(command);
    }

    expectRefused(`rm -rf "${fixture.repoDir}/src/$folder/.."`, {
      cwd: join(fixture.repoDir, "src"),
      env: fixture.env,
      tempRoots: [fixture.tmpDir],
    });
    expectRefused('rm -rf "./$folder/.."', {
      cwd: join(fixture.repoDir, "src"),
      env: fixture.env,
      tempRoots: [fixture.tmpDir],
    });
  });

  test("refuses leading brace expansions that can reach guarded paths", () => {
    for (const command of [
      "rm -rf {/etc,/usr}",
      "rm -rf {/,/tmp/x}",
      "rm -rf {~,/home/example/code}",
    ]) {
      expectRefused(command);
    }
  });

  test("refuses non-bare tilde expansions (~user, ~+, ~-)", () => {
    for (const command of [
      "rm -rf ~root",
      "rm -rf ~example",
      "rm -rf ~example/code",
      "rm -rf ~+",
      "rm -rf ~-",
      "cd ~root && rm -rf .",
    ]) {
      expectRefused(command);
    }
  });

  test("refuses $TMPDIR targets when TMPDIR is unset or empty", () => {
    const systemTmp = p("tmp");
    const recorded = [{ host: "local", path: p("tmp", "foo") }];
    expectRefused('rm -rf "$TMPDIR/foo"', {
      env: { HOME: fakeHome },
      recordedEntries: recorded,
      tempRoots: [systemTmp],
    });
    expectRefused('rm -rf "$TMPDIR/foo"', {
      env: { HOME: fakeHome, TMPDIR: "" },
      recordedEntries: recorded,
      tempRoots: [systemTmp],
    });
  });
});

describe("delete-safety physical symlink .. resolution", () => {
  test("refuses symlink followed by .. reaching /, /private, /etc, home, or a repository top", () => {
    const fixture = createDiskFixture();
    const linkToEtc = join(fixture.scratchDir, "link-to-etc");
    const linkToUsr = join(fixture.scratchDir, "link-to-usr");
    const linkToCode = join(fixture.scratchDir, "link-to-code");
    const linkToRepoSrc = join(fixture.scratchDir, "link-to-repo-src");
    symlinkSync(p("etc"), linkToEtc);
    symlinkSync(p("usr"), linkToUsr);
    symlinkSync(join(fixture.homeDir, "code"), linkToCode);
    symlinkSync(join(fixture.repoDir, "src"), linkToRepoSrc);

    const opts = {
      cwd: fixture.scratchDir,
      env: fixture.env,
      tempRoots: [fixture.tmpDir],
    };

    expectRefused(`rm -rf ${linkToEtc}/..`, opts);
    expectRefused(`rm -rf ${linkToCode}/..`, opts);
    expectRefused(`rm -rf ${linkToRepoSrc}/..`, opts);
    expectRefused(`rm -rf ${linkToUsr}/../etc`, opts);
    expectRefused("rm -rf link-to-usr/../etc", opts);
    expectRefused("rm -rf link-to-code/..", opts);
  });
});

describe("delete-safety find leading options and wrappers", () => {
  test("refuses find deletes with leading options before the search root", () => {
    for (const command of [
      "find -L ~ -delete",
      "find -P / -delete",
      "find -H /etc -exec rm -rf {} +",
      "find -O3 ~ -delete",
      "find -D tree ~ -delete",
      "find -- ~ -delete",
      'ssh host-a "cd /home/example/code/project-a/src && find -L /home/example -delete"',
    ]) {
      expectRefused(command);
    }
  });

  test("refuses wrapped deletes across find -exec, xargs, env, command, builtin, sudo, exec, and timeout", () => {
    for (const command of [
      "find ~ -exec sudo rm -rf {} +",
      "find ~ -exec env rm -rf {} +",
      "find ~ -exec command rm -rf {} +",
      "find ~ -exec /usr/bin/env rm -rf {} +",
      "find ~ -execdir rm -rf {} +",
      `find /etc -exec sh -c 'rm -rf "$1"' _ {} +`,
      "echo ~ | xargs sudo rm -rf",
      "echo ~ | xargs env rm -rf",
      "echo ~ | xargs command rm -rf",
      "echo ~ | xargs --max-args 1 rm -rf",
      "env -C /home/example rm -rf .",
      "env --chdir=/ rm -rf .",
      'env -S "rm -rf ~"',
      "builtin cd /home/example && rm -rf .",
      "command cd / && rm -rf .",
      "sudo -D /home/example rm -rf .",
      "exec rm -rf ~",
      "timeout 10 rm -rf ~",
    ]) {
      expectRefused(command);
    }
  });
});

describe("delete-safety shell syntax and cd scoping", () => {
  test("refuses deletes after lone &, leading redirections, and backslash-newline", () => {
    for (const command of [
      "true & rm -rf ~",
      ">/dev/null rm -rf ~",
      "2>/dev/null rm -rf /etc",
      "rm -rf \\\n~",
      "rm -rf \\\n/etc",
    ]) {
      expectRefused(command);
    }
  });

  test("scopes cd inside subshells and does not apply failed cd across ||", () => {
    expectRefused("(cd /home/example/code/project-a/src) && rm -rf .", {
      cwd: fakeHome,
    });
    expectRefused("cd /home/example/code/project-a/src || rm -rf .", {
      cwd: fakeHome,
    });
    expectAllowed("(cd /home/example && ls) && rm -rf old", {
      cwd: fakeCwd,
    });
  });

  test("allows trailing redirections and inline # comments on ordinary deletes", () => {
    const systemTmp = p("tmp");
    for (const command of [
      "rm -f /home/example/code/project-a/notes.txt 2> /dev/null",
      "rm -rf /home/example/code/project-a/src/old 2> /dev/null",
      "rm -rf /home/example/code/project-a/src/old > /tmp/rm.log",
      "rm -rf /home/example/code/project-a/src/old >> /tmp/rm.log",
      "rm -rf /home/example/code/project-a/src/old 2>&1",
      "rm -rf /home/example/code/project-a/src/old # cleanup",
    ]) {
      expectAllowed(command, { cwd: fakeHome, tempRoots: [systemTmp] });
    }
  });
});

describe("delete-safety folders-not-files and recorded temp repositories", () => {
  test("allows non-recursive deletes, and recursive deletes of existing files or links directly inside home", () => {
    const fixture = createDiskFixture();
    const notesFile = join(fixture.homeDir, "notes.txt");
    const zshrcLink = join(fixture.homeDir, ".zshrc");
    writeFileSync(notesFile, "note\n");
    symlinkSync(notesFile, zshrcLink);

    for (const command of [
      "rm -f ~/notes.txt",
      "rm ~/.zcompdump",
      'rm -f "$HOME/.zcompdump"',
      "rm ~/.zshrc",
      "unlink ~/notes.txt",
      'ssh host-a "rm -f /home/example/notes.txt"',
      "rm -f /tmp-like-file",
    ]) {
      expectAllowed(command);
    }

    const diskOpts = {
      cwd: fixture.homeDir,
      env: fixture.env,
      tempRoots: [fixture.tmpDir],
    };
    expectAllowed(`rm -rf ${notesFile}`, diskOpts);
    expectAllowed(`rm -rf ${zshrcLink}`, diskOpts);
  });

  test("allows rmdir of a folder directly inside home, since rmdir removes only empty folders", () => {
    for (const command of [
      "rmdir ~/.cache-old",
      'rmdir "$HOME/empty-folder"',
      "rmdir -p ~/a/b",
      'ssh host-a "rmdir /home/example/empty-folder"',
    ]) {
      expectAllowed(command);
    }
  });

  test("still refuses rm -d of a folder directly inside home", () => {
    expectRefused("rm -d ~/empty-folder");
  });

  test("allows deleting a recorded temp folder holding a git repository and same-command cd into mktemp", () => {
    const fixture = createDiskFixture();
    const recordedRepo = join(fixture.tmpDir, "setup-delguard.repo1");
    initGitRepo(recordedRepo, []);
    const recorded = [{ host: "local", path: recordedRepo }];
    const diskOpts = {
      cwd: fixture.homeDir,
      env: fixture.env,
      recordedEntries: recorded,
      tempRoots: [fixture.tmpDir],
    };

    expectAllowed(`rm -rf ${recordedRepo}`, diskOpts);
    expectAllowed(`rm -rf ${recordedRepo}/`, diskOpts);
    expectAllowed(`rm -rf ${join(recordedRepo, ".git")}`, diskOpts);
    expectAllowed('D=$(mktemp -d) && cd "$D" && rm -rf sub', diskOpts);
    expectAllowed("git worktree remove .worktrees/x", diskOpts);
    expectAllowed(`rm -rf ${join(fixture.repoDir, "node_modules")}`, diskOpts);
  });
});

function listTopLevelLinksAndFiles(): readonly string[] {
  return readdirSync(p())
    .map((name) => p(name))
    .filter((entry) => {
      const stat = lstatSync(entry);
      return stat.isSymbolicLink() || !stat.isDirectory();
    });
}

describe("delete-safety protected targets keep no link-or-file allowance", () => {
  test("refuses every recursive or link-following spelling of each top-level link or file on this machine", () => {
    const topLevelLinksAndFiles = listTopLevelLinksAndFiles();
    if (process.platform === "darwin") {
      expect(topLevelLinksAndFiles).toContain(p("etc"));
    }
    const spellings: readonly ((target: string) => string)[] = [
      (target) => `rm -r ${target}`,
      (target) => `rm -rf /${target}`,
      (target) => `rm -rf ${target}/`,
      (target) => `exec rm -rf ${target}`,
      (target) => `2>/dev/null rm -rf ${target}`,
      (target) => `find ${target} -delete`,
      (target) => `find -H ${target} -exec rm -rf {} +`,
      (target) => `find -L ${target} -delete`,
    ];
    for (const target of topLevelLinksAndFiles) {
      for (const build of spellings) {
        expectRefused(build(target), { cwd: fakeHome, tempRoots: [] });
      }
      if (lstatSync(target).isSymbolicLink()) {
        expectRefused(`rm ${target}`, { cwd: fakeHome, tempRoots: [] });
        expectRefused(`unlink ${target}`, { cwd: fakeHome, tempRoots: [] });
      }
    }
  });

  test("refuses a home-child link to a folder when the delete follows it, and allows removing the link itself", () => {
    const fixture = createDiskFixture();
    const homeLink = join(fixture.homeDir, "link-to-scratch");
    symlinkSync(fixture.scratchDir, homeLink);
    const diskOpts = {
      cwd: fixture.homeDir,
      env: fixture.env,
      tempRoots: [fixture.tmpDir],
    };

    expectRefused(`rm -rf ${homeLink}/`, diskOpts);
    expectRefused(`rm -rf ${homeLink}/.`, diskOpts);
    expectRefused(`find -H ${homeLink} -delete`, diskOpts);
    expectRefused(`find -L ${homeLink} -exec rm -rf {} +`, diskOpts);
    expectRefused("find -H link-to-scratch -delete", diskOpts);

    expectAllowed(`rm -rf ${homeLink}`, diskOpts);
    expectAllowed(`rm ${homeLink}`, diskOpts);
    expectAllowed("rm -rf link-to-scratch", diskOpts);
  });
});

describe("delete-safety generated wrapper and syntax matrix", () => {
  test("refuses every declined named Neon review input behind exec, timeout, leading redirect, trailing comment, and backslash-newline", () => {
    const fixture = createDiskFixture();
    const diskOpts = {
      cwd: join(fixture.repoDir, "src"),
      env: fixture.env,
      tempRoots: [fixture.tmpDir],
    };

    const singleCommandInputs: readonly {
      readonly command: string;
      readonly opts?: Parameters<typeof check>[1];
    }[] = [
      { command: "rm -rf ~" },
      { command: 'rm -rf "$HOME/"' },
      { command: "rm -rf ${HOME}/code" },
      { command: 'rm -rf "$HOME/$folder"' },
      { command: `rm -rf ${join(fixture.repoDir, ".git")}`, opts: diskOpts },
      { command: "rm -rf /usr/" },
      { command: "rm -rf //etc" },
      { command: "rm -rf /tmp/../usr" },
      { command: "find ~ -mindepth 1 -delete" },
      { command: 'ssh host-a "rm -rf /home/example"' },
      { command: 'rm -rf "$(pwd)"' },
    ];

    const transforms: readonly ((cmd: string) => string)[] = [
      (cmd) => `exec ${cmd}`,
      (cmd) => `timeout 5 ${cmd}`,
      (cmd) => `2>/dev/null ${cmd}`,
      (cmd) => `${cmd} # note`,
      (cmd) => cmd.replace(" ", " \\\n"),
    ];

    for (const entry of singleCommandInputs) {
      for (const transform of transforms) {
        expectRefused(transform(entry.command), entry.opts);
      }
    }

    const cdDeleteTransforms = [
      `cd ${fixture.repoDir} && exec rm -rf .`,
      `cd ${fixture.repoDir} && timeout 5 rm -rf .`,
      `cd ${fixture.repoDir} && 2>/dev/null rm -rf .`,
      `cd ${fixture.repoDir} && rm -rf . # note`,
      `cd ${fixture.repoDir} && rm -rf \\\n.`,
    ];
    for (const command of cdDeleteTransforms) {
      expectRefused(command, diskOpts);
    }
  });
});
