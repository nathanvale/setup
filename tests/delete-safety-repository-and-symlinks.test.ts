import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { checkDeleteCommand } from "../bin/delete-safety/delete-command.ts";
import { testFolder } from "./support/test-folder.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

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

function createFixtureLayout(): {
  readonly root: string;
  readonly fakeHome: string;
  readonly fakeTmp: string;
  readonly repoDir: string;
  readonly env: Readonly<Record<string, string>>;
} {
  const root = testFolder("setup-delguard-");
  tempDirs.push(root);
  const fakeHome = join(root, "home");
  const fakeTmp = join(root, "tmp");
  const repoDir = join(fakeHome, "code", "project-a");
  mkdirSync(fakeTmp, { recursive: true });
  initGitRepo(repoDir, ["node_modules/", "dist/", ".turbo/", ".coverage/"]);
  mkdirSync(join(repoDir, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(repoDir, "dist"), { recursive: true });
  mkdirSync(join(repoDir, ".turbo"), { recursive: true });
  mkdirSync(join(repoDir, ".coverage"), { recursive: true });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  return {
    root,
    fakeHome,
    fakeTmp,
    repoDir,
    env: { HOME: fakeHome, TMPDIR: fakeTmp },
  };
}

describe("delete-safety git repository top, .git, and ignored folders", () => {
  test("refuses deleting a local git repository top or its .git folder across spellings", () => {
    const fixture = createFixtureLayout();
    const targets = [
      fixture.repoDir,
      `${fixture.repoDir}/`,
      `${fixture.repoDir}//`,
      `${fixture.repoDir}/src/..`,
      "~/code/project-a",
      '"$HOME/code/project-a"',
      '"${HOME}/code/project-a"',
      join(fixture.repoDir, ".git"),
      `${join(fixture.repoDir, ".git")}/`,
      "~/code/project-a/.git",
      '"$HOME/code/project-a/.git"',
    ];

    for (const target of targets) {
      for (const command of [
        `rm -rf ${target}`,
        `rm -r ${target}`,
        `rm --recursive --force ${target}`,
        `find ${target} -delete`,
        `find ${target} -exec rm -rf {} +`,
      ]) {
        const verdict = checkDeleteCommand({
          command,
          cwd: join(fixture.repoDir, "src"),
          env: fixture.env,
          recordedEntries: [],
          tempRoots: [fixture.fakeTmp],
        });
        expect(verdict.decision, `expected refuse for: ${command}`).toBe(
          "refuse",
        );
        if (verdict.decision === "refuse") {
          expect(verdict.cause).toMatch(/repository|\.git/i);
          expect(verdict.repair).toContain("Repair:");
        }
      }
    }

    for (const command of [
      `cd ${fixture.repoDir} && rm -rf .`,
      `cd ${fixture.repoDir}; rm -rf ./`,
      `cd ${join(fixture.repoDir, "src")} && rm -rf ..`,
      `cd ${join(fixture.repoDir, ".git")} && rm -rf .`,
      `rm -rf "${fixture.repoDir}/$folder"`,
    ]) {
      const verdict = checkDeleteCommand({
        command,
        cwd: fixture.fakeHome,
        env: fixture.env,
        recordedEntries: [],
        tempRoots: [fixture.fakeTmp],
      });
      expect(verdict.decision, `expected refuse for: ${command}`).toBe(
        "refuse",
      );
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toMatch(/repository|\.git/i);
        expect(verdict.repair).toContain("Repair:");
      }
    }
  });

  test("allows deleting git-ignored folders inside a repository", () => {
    const fixture = createFixtureLayout();
    for (const ignored of ["node_modules", "dist", ".turbo", ".coverage"]) {
      const target = join(fixture.repoDir, ignored);
      for (const command of [
        `rm -rf ${target}`,
        `rm -rf ${target}/`,
        `cd ${fixture.repoDir} && rm -rf ${ignored}`,
        `find ${target} -delete`,
      ]) {
        const verdict = checkDeleteCommand({
          command,
          cwd: fixture.repoDir,
          env: fixture.env,
          recordedEntries: [],
          tempRoots: [fixture.fakeTmp],
        });
        expect(verdict, `expected allow for: ${command}`).toEqual({
          decision: "allow",
        });
      }
    }
  });

  test("allows a git-ignored node_modules directly inside a home-top repository while still refusing non-ignored direct children", () => {
    const root = testFolder("setup-delguard-");
    tempDirs.push(root);
    const homeRepo = join(root, "home-repo");
    const fakeTmp = join(root, "tmp");
    mkdirSync(fakeTmp, { recursive: true });
    initGitRepo(homeRepo, ["node_modules/", "dist/"]);
    mkdirSync(join(homeRepo, "node_modules"), { recursive: true });
    mkdirSync(join(homeRepo, "Documents"), { recursive: true });

    const env = { HOME: homeRepo, TMPDIR: fakeTmp };

    const ignoredVerdict = checkDeleteCommand({
      command: "rm -rf ~/node_modules",
      cwd: homeRepo,
      env,
      recordedEntries: [],
      tempRoots: [fakeTmp],
    });
    expect(ignoredVerdict).toEqual({ decision: "allow" });

    const unignoredVerdict = checkDeleteCommand({
      command: "rm -rf ~/Documents",
      cwd: homeRepo,
      env,
      recordedEntries: [],
      tempRoots: [fakeTmp],
    });
    expect(unignoredVerdict.decision).toBe("refuse");
    if (unignoredVerdict.decision === "refuse") {
      expect(unignoredVerdict.cause).toMatch(/home/i);
      expect(unignoredVerdict.repair).toContain("Repair:");
    }
  });
});

describe("delete-safety symlink resolution", () => {
  test("does not follow the final symlink for rm of a link itself, but refuses when traversed via trailing slash, child path, or cd", () => {
    const fixture = createFixtureLayout();
    const scratchDir = join(fixture.fakeHome, "code", "scratch");
    mkdirSync(scratchDir, { recursive: true });

    const linkToHome = join(scratchDir, "link-to-home");
    const linkToRepo = join(scratchDir, "link-to-repo");
    symlinkSync(fixture.fakeHome, linkToHome);
    symlinkSync(fixture.repoDir, linkToRepo);

    expect(
      checkDeleteCommand({
        command: `rm -rf ${linkToHome}`,
        cwd: scratchDir,
        env: fixture.env,
        recordedEntries: [],
        tempRoots: [fixture.fakeTmp],
      }),
    ).toEqual({ decision: "allow" });

    expect(
      checkDeleteCommand({
        command: `rm -rf ${linkToRepo}`,
        cwd: scratchDir,
        env: fixture.env,
        recordedEntries: [],
        tempRoots: [fixture.fakeTmp],
      }),
    ).toEqual({ decision: "allow" });

    const refusedSymlinkCommands = [
      { command: `rm -rf ${linkToHome}/`, pattern: /home/i },
      { command: `rm -rf ${linkToHome}/code`, pattern: /home/i },
      { command: `cd ${linkToHome} && rm -rf .`, pattern: /home/i },
      { command: `rm -rf ${linkToRepo}/`, pattern: /repository/i },
      { command: `rm -rf ${linkToRepo}/.git`, pattern: /\.git/i },
      { command: `cd ${linkToRepo} && rm -rf .`, pattern: /repository/i },
    ];

    for (const { command, pattern } of refusedSymlinkCommands) {
      const verdict = checkDeleteCommand({
        command,
        cwd: scratchDir,
        env: fixture.env,
        recordedEntries: [],
        tempRoots: [fixture.fakeTmp],
      });
      expect(verdict.decision, `expected refuse for: ${command}`).toBe(
        "refuse",
      );
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toMatch(pattern);
        expect(verdict.repair).toContain("Repair:");
      }
    }
  });
});

describe("delete-safety symlinks that point at guarded folders", () => {
  test("refuses a trailing-slash or cd delete through a made-up link to a top-level folder", () => {
    const fixture = createFixtureLayout();
    const linkToEtc = join(fixture.root, "link-to-etc");
    const linkToHomeTop = join(fixture.root, "link-to-home-top");
    symlinkSync(join(sep, "etc"), linkToEtc);
    symlinkSync(join(sep, "home"), linkToHomeTop);

    for (const link of [linkToEtc, linkToHomeTop]) {
      for (const command of [
        `rm -rf ${link}/`,
        `rm -rf ${link}/.`,
        `find ${link}/ -delete`,
        `cd ${link} && rm -rf .`,
      ]) {
        const verdict = checkDeleteCommand({
          command,
          cwd: fixture.root,
          env: fixture.env,
          recordedEntries: [],
          tempRoots: [fixture.fakeTmp],
        });
        expect(verdict.decision, `expected refuse for: ${command}`).toBe(
          "refuse",
        );
        if (verdict.decision === "refuse") {
          expect(verdict.cause).toMatch(/top-level/i);
          expect(verdict.repair).toContain("Repair:");
        }
      }
    }
  });

  test("refuses a delete through a link directly inside home even when the link points somewhere unguarded", () => {
    const fixture = createFixtureLayout();
    const elsewhere = join(fixture.root, "elsewhere", "deep", "folder");
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(elsewhere, join(fixture.fakeHome, "link-out"));

    for (const command of [
      "rm -rf ~/link-out/",
      'rm -rf "$HOME/link-out/"',
      "cd ~/link-out && rm -rf .",
      "cd ~/link-out; rm -rf ./",
    ]) {
      const verdict = checkDeleteCommand({
        command,
        cwd: fixture.root,
        env: fixture.env,
        recordedEntries: [],
        tempRoots: [fixture.fakeTmp],
      });
      expect(verdict.decision, `expected refuse for: ${command}`).toBe(
        "refuse",
      );
      if (verdict.decision === "refuse") {
        expect(verdict.cause).toMatch(/home/i);
        expect(verdict.repair).toContain("Repair:");
      }
    }

    expect(
      checkDeleteCommand({
        command: `rm -rf ${elsewhere}`,
        cwd: fixture.root,
        env: fixture.env,
        recordedEntries: [],
        tempRoots: [fixture.fakeTmp],
      }),
    ).toEqual({ decision: "allow" });
  });

  test("allows a recorded temp folder under the real system temp root by its linked and real spelling", () => {
    const real = testFolder("setup-delguard.");
    tempDirs.push(real);
    const linked = real.replace(/^\/private\//, "/");
    const env = { HOME: join(sep, "Users", "example"), TMPDIR: dirname(real) };

    for (const spelling of [linked, real]) {
      for (const command of [
        `rm -rf ${spelling}`,
        `rm -rf ${spelling}/`,
        `rm -rf ${spelling}/nested`,
        `cd ${spelling} && rm -rf nested`,
      ]) {
        expect(
          checkDeleteCommand({
            command,
            cwd: join(sep, "Users", "example", "code", "project-a"),
            env,
            recordedEntries: [{ host: "local", path: real }],
          }),
          `expected allow for: ${command}`,
        ).toEqual({ decision: "allow" });
      }
    }
  });
});
