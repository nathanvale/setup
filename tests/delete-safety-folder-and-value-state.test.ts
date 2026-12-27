import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join, posix } from "node:path";
import { checkDeleteCommand } from "../bin/delete-safety/delete-command.ts";
import { initDeleteFixtureRepo } from "./support/delete-safety-fixture.ts";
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
const projectSrc = p("home", "example", "code", "project-a", "src");
const env: Readonly<Record<string, string>> = {
  HOME: fakeHome,
  TMPDIR: p("workspace", "session-tmp"),
};

function verdictFor(command: string, cwd: string) {
  return checkDeleteCommand({
    command,
    cwd,
    env,
    recordedEntries: [],
    tempRoots: [p("workspace", "session-tmp")],
  });
}

function expectRefused(command: string, cwd: string, cause: RegExp): void {
  const verdict = verdictFor(command, cwd);
  expect(verdict.decision, `expected refuse for: ${command}`).toBe("refuse");
  if (verdict.decision === "refuse") {
    expect(verdict.cause, `cause for: ${command}`).toMatch(cause);
    expect(verdict.repair, `repair for: ${command}`).toContain("Repair:");
  }
}

function expectAllowed(command: string, cwd: string): void {
  expect(verdictFor(command, cwd), `expected allow for: ${command}`).toEqual({
    decision: "allow",
  });
}

describe("delete-safety folder after a cd whose success is not guarded", () => {
  test("refuses a relative delete that is guarded in the folder before a cd joined by anything but &&", () => {
    for (const joiner of ["; ", "\n", " | ", " & "]) {
      expectRefused(
        `cd /missing/project/src${joiner}rm -rf Documents`,
        fakeHome,
        /directly inside the home folder/,
      );
    }
  });

  test("refuses a relative delete that is guarded in the folder the unguarded cd moves to", () => {
    expectRefused(
      "cd ~; rm -rf Documents",
      projectSrc,
      /directly inside the home folder/,
    );
  });

  test("allows a relative delete after an unguarded cd when both folders are safe", () => {
    expectAllowed(
      `cd ${p("home", "example", "code", "project-b", "src")}; rm -rf build`,
      projectSrc,
    );
    expectAllowed(
      `cd /missing/project/src; rm -rf ${projectSrc}/old`,
      fakeHome,
    );
  });

  test("allows a relative delete after a cd joined by && to a safe folder", () => {
    expectAllowed(`cd ${projectSrc} && rm -rf build`, fakeHome);
  });
});

describe("delete-safety folder after an OR list rejoins", () => {
  test("refuses a delete after cd || true that is guarded in the folder the cd reaches", () => {
    for (const command of [
      'cd "$HOME" || true; rm -rf Documents',
      'cd "$HOME" || echo failed\nrm -rf Documents',
      'cd "$HOME" || true && rm -rf Documents',
    ]) {
      expectRefused(command, projectSrc, /directly inside the home folder/);
    }
  });

  test("still checks the delete on the failure path of cd || rm against the folder before the cd", () => {
    expectRefused(
      `cd ${projectSrc} || rm -rf Documents`,
      fakeHome,
      /directly inside the home folder/,
    );
  });

  test("allows a delete after cd || true when both folders are safe", () => {
    expectAllowed(
      `cd ${p("home", "example", "code", "project-b")} || true; rm -rf build`,
      projectSrc,
    );
  });
});

describe("delete-safety variables assigned earlier in the same command", () => {
  test("refuses a delete whose known variable value climbs to a guarded folder", () => {
    for (const command of [
      'folder=../../../Documents; rm -rf "$HOME/code/project-a/src/$folder"',
      "folder='../../../Documents'; rm -rf \"$HOME/code/project-a/src/$folder\"",
      'export folder=../../../Documents && rm -rf "$HOME/code/project-a/src/${folder}"',
      'local folder="../../../Documents"\nrm -rf $HOME/code/project-a/src/$folder',
      'folder=../../../Documents; find "$HOME/code/project-a/src/$folder" -delete',
    ]) {
      expectRefused(command, projectSrc, /home folder/);
    }
  });

  test("allows a delete whose known variable value stays inside a safe folder", () => {
    expectAllowed(
      'folder=old; rm -rf "$HOME/code/project-a/src/$folder"',
      projectSrc,
    );
  });

  test("keeps today's verdict for a variable the command never assigns, or unsets", () => {
    expectAllowed('rm -rf "$HOME/code/project-a/src/$folder"', projectSrc);
    expectAllowed(
      'folder=../../../Documents; unset folder; rm -rf "$HOME/code/project-a/src/$folder"',
      projectSrc,
    );
    expectAllowed(
      'folder=$(pick-one); rm -rf "$HOME/code/project-a/src/$folder"',
      projectSrc,
    );
  });
});

describe("delete-safety git calls ignore repository overrides in the hook's environment", () => {
  test("reads the ignore rules of the repository the target is in when GIT_DIR and GIT_WORK_TREE point elsewhere", () => {
    const root = testFolder("setup-delguard-");
    tempDirs.push(root);
    const homeRepo = join(root, "home-repo");
    const otherRepo = join(root, "other-repo");
    const tmpDir = join(root, "tmp");
    mkdirSync(tmpDir, { recursive: true });
    initDeleteFixtureRepo(homeRepo, ["node_modules/"]);
    initDeleteFixtureRepo(otherRepo, []);
    mkdirSync(join(homeRepo, "node_modules"), { recursive: true });

    const overrides = {
      GIT_DIR: join(otherRepo, ".git"),
      GIT_WORK_TREE: otherRepo,
      GIT_CEILING_DIRECTORIES: root,
    };
    const saved = Object.fromEntries(
      Object.keys(overrides).map((name) => [name, process.env[name]]),
    );
    for (const [name, value] of Object.entries(overrides)) {
      process.env[name] = value;
    }
    try {
      expect(
        checkDeleteCommand({
          command: "rm -rf ~/node_modules",
          cwd: homeRepo,
          env: { HOME: homeRepo, TMPDIR: tmpDir },
          recordedEntries: [],
          tempRoots: [tmpDir],
        }),
      ).toEqual({ decision: "allow" });
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
