import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  git,
  runHookText,
  create,
  createdPath,
  makeRepo,
  makeBareClone,
} from "./support/worktree-hook-fixture.ts";

setDefaultTimeout(30_000);

describe("worktree hook: create", () => {
  test("puts the checkout in .worktrees/<name> and prints only that path", () => {
    const repo = makeRepo();
    const expected = join(repo, ".worktrees", "probe");
    expect(create(repo, "probe")).toEqual({
      exitCode: 0,
      stdout: `${expected}\n`,
      stderr: "",
    });
    expect(git(expected, "branch", "--show-current")).toBe("probe");
  });

  test("keeps a slash in the branch name but not in the folder name", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "feat/probe");
    expect(path).toBe(join(repo, ".worktrees", "feat-probe"));
    expect(git(path, "branch", "--show-current")).toBe("feat/probe");
  });

  test("starts from the remote default branch, not local commits", () => {
    const repo = makeRepo();
    const remoteHead = git(repo, "rev-parse", "refs/remotes/origin/main");
    git(repo, "commit", "--allow-empty", "-m", "chore: local only");
    expect(git(createdPath(repo, "fresh"), "rev-parse", "HEAD")).toBe(
      remoteHead,
    );
  });

  test("starts from HEAD when origin/HEAD names a deleted branch", () => {
    const repo = makeRepo();
    git(repo, "update-ref", "-d", "refs/remotes/origin/main");
    const path = createdPath(repo, "stale");
    expect(git(path, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "HEAD"));
  });

  test("lands under the main checkout when run inside a linked worktree", () => {
    const repo = makeRepo();
    const outer = createdPath(repo, "outer");
    expect(createdPath(outer, "inner")).toBe(join(repo, ".worktrees", "inner"));
  });

  test("reopens the same name and keeps its files", () => {
    const repo = makeRepo();
    const first = createdPath(repo, "reuse");
    writeFileSync(join(first, "draft.txt"), "keep me\n");
    expect(createdPath(repo, "reuse")).toBe(first);
    expect(readFileSync(join(first, "draft.txt"), "utf8")).toBe("keep me\n");
  });

  test("ignores Git location variables left in the environment", () => {
    const repo = makeRepo();
    const other = makeRepo();
    const run = create(repo, "probe", { GIT_DIR: join(other, ".git") });
    expect(run.stdout).toBe(`${join(repo, ".worktrees", "probe")}\n`);
    expect(git(other, "worktree", "list")).not.toContain("probe");
  });

  test("refuses a branch checked out outside .worktrees", () => {
    const repo = makeRepo();
    git(repo, "worktree", "add", "-b", "away", join(repo, "..", "away"));
    const run = create(repo, "away");
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("outside .worktrees/");
  });

  test("refuses to take over an existing branch", () => {
    const repo = makeRepo();
    git(repo, "branch", "taken");
    const run = create(repo, "taken");
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("already exists");
    expect(existsSync(join(repo, ".worktrees", "taken"))).toBe(false);
  });

  test("refuses to reopen an unfinished checkout whatever language Git wrote", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "partiel");
    git(repo, "worktree", "lock", "--reason", "initialisation", path);
    const index = git(
      path,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index",
    );
    renameSync(index, `${index}.lock`);
    const run = create(repo, "partiel");
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("never finished");
  });

  test("reopens a finished checkout that someone locked", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "kept");
    git(repo, "worktree", "lock", "--reason", "in use", path);
    expect(createdPath(repo, "kept")).toBe(path);
  });

  test("refuses to reopen a checkout Git never finished", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "partial");
    git(repo, "worktree", "lock", "--reason", "initializing", path);
    const run = create(repo, "partial");
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("never finished");
  });

  test("refuses in a bare repository", () => {
    const bare = makeBareClone();
    const run = create(bare, "probe");
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("bare repository");
    expect(existsSync(join(bare, ".worktrees"))).toBe(false);
  });

  test("refuses a registered checkout whose folder is gone", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "moved");
    renameSync(path, join(repo, "..", "moved-away"));
    const run = create(repo, "moved");
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("git worktree prune");
  });
});

describe("worktree hook: payload", () => {
  const cases = [
    { event: "create", input: "{", cause: "not valid JSON" },
    { event: "create", input: "{}", cause: "no cwd text" },
    { event: "create", input: '{"cwd":"/"}', cause: "no name text" },
    { event: "remove", input: '{"cwd":"/"}', cause: "no worktree_path text" },
    { event: "other", input: "{}", cause: "which event it serves" },
  ] as const;
  for (const { event, input, cause } of cases) {
    test(`${event} refuses ${input}`, () => {
      const run = runHookText(event, input);
      expect(run.exitCode).toBe(1);
      expect(run.stdout).toBe("");
      expect(run.stderr).toContain(cause);
      expect(run.stderr).toContain("Repair: ");
    });
  }
});
