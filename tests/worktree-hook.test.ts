import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const hook = join(import.meta.dir, "../bin/worktree-hook/worktree-hook.ts");

const gitEnv = {
  PATH: process.env.PATH ?? "",
  HOME: testFolder("worktree-hook-home-"),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "worktree hook test",
  GIT_AUTHOR_EMAIL: "worktree-hook@example.test",
  GIT_COMMITTER_NAME: "worktree hook test",
  GIT_COMMITTER_EMAIL: "worktree-hook@example.test",
};

type HookRun = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

function git(cwd: string, ...args: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: gitEnv,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

function runHookText(
  event: string,
  input: string,
  env: Readonly<Record<string, string>> = {},
): HookRun {
  const result = Bun.spawnSync([process.execPath, hook, event], {
    env: { ...gitEnv, ...env },
    stdin: new TextEncoder().encode(input),
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function create(
  cwd: string,
  name: string,
  env: Readonly<Record<string, string>> = {},
): HookRun {
  return runHookText("create", JSON.stringify({ cwd, name }), env);
}

function remove(
  cwd: string,
  path: string,
  env: Readonly<Record<string, string>> = {},
): HookRun {
  return runHookText(
    "remove",
    JSON.stringify({ cwd, worktree_path: path }),
    env,
  );
}

function pathThatActsBefore(
  gitCommand: string,
  folderToActIn: string,
  action: string,
): Readonly<Record<string, string>> {
  const realGit = Bun.which("git");
  if (realGit === null) throw new Error("git is not on PATH");
  const folder = testFolder("worktree-hook-git-");
  const wrapper = join(folder, "git");
  writeFileSync(
    wrapper,
    `#!/bin/sh\ncase "$*" in "${gitCommand}"*) (cd "${folderToActIn}" && ${action}) >/dev/null 2>&1 ;; esac\nexec "${realGit}" "$@"\n`,
  );
  chmodSync(wrapper, 0o755);
  return { PATH: `${folder}:${gitEnv.PATH}`, REAL_GIT: realGit };
}

function createdPath(cwd: string, name: string): string {
  const run = create(cwd, name);
  expect(run.stderr).toBe("");
  expect(run.exitCode).toBe(0);
  return run.stdout.trim();
}

function makeRepo(defaultBranch = "main"): string {
  const repo = join(testFolder("worktree-hook-"), "repo");
  mkdirSync(repo);
  git(repo, "init", `--initial-branch=${defaultBranch}`);
  git(repo, "commit", "--allow-empty", "-m", "chore: seed");
  git(repo, "update-ref", `refs/remotes/origin/${defaultBranch}`, "HEAD");
  git(
    repo,
    "symbolic-ref",
    "refs/remotes/origin/HEAD",
    `refs/remotes/origin/${defaultBranch}`,
  );
  return repo;
}

function repoState(repo: string): string {
  return [
    git(repo, "worktree", "list", "--porcelain"),
    git(repo, "for-each-ref"),
  ].join("\n");
}

function expectRemoveRefusal(
  repo: string,
  path: string,
  cause: string,
): HookRun {
  const before = repoState(repo);
  const run = remove(repo, path);
  expect(run.exitCode).toBe(1);
  expect(run.stdout).toBe("");
  expect(run.stderr).toContain(cause);
  expect(run.stderr).toContain("Repair: ");
  expect(repoState(repo)).toBe(before);
  return run;
}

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

function makeBareClone(): string {
  const origin = makeRepo();
  const bare = join(testFolder("worktree-hook-bare-"), "bare.git");
  git(origin, "clone", "--bare", origin, bare);
  return bare;
}

describe("worktree hook: remove", () => {
  for (const moment of [
    "worktree remove",
    "update-ref refs/agent-worktree",
    "merge-base --is-ancestor",
    "rev-parse --verify refs/heads/race",
  ]) {
    test(`keeps the branch when a commit lands just before git ${moment}`, () => {
      const repo = makeRepo();
      const path = createdPath(repo, "race");
      const run = remove(
        repo,
        path,
        pathThatActsBefore(
          moment,
          path,
          '"$REAL_GIT" commit --allow-empty -m "feat: late work"',
        ),
      );
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain("Repair: ");
      expect(git(repo, "log", "-1", "--format=%s", "race")).toBe(
        "feat: late work",
      );
    });
  }

  test("keeps a file written during the removal", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "late-file");
    const run = remove(
      repo,
      path,
      pathThatActsBefore("worktree remove", path, "echo keep > late.txt"),
    );
    expect(run.exitCode).toBe(1);
    expect(readFileSync(join(path, "late.txt"), "utf8")).toBe("keep\n");
  });

  test("refuses a branch that a second worktree has checked out", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "twice");
    const second = join(repo, ".worktrees", "second");
    git(repo, "worktree", "add", "--force", second, "twice");
    expectRemoveRefusal(repo, path, "checked_out_elsewhere");
    expect(existsSync(path)).toBe(true);
  });

  test("refuses a worktree that holds another worktree", () => {
    const repo = makeRepo();
    writeFileSync(join(repo, ".git", "info", "exclude"), "nested\n");
    const path = createdPath(repo, "holder");
    const nested = join(path, "nested");
    git(repo, "worktree", "add", "-b", "nested", nested);
    writeFileSync(join(nested, "draft.txt"), "keep me\n");
    expectRemoveRefusal(repo, path, "holds another worktree");
    expect(existsSync(join(nested, "draft.txt"))).toBe(true);
  });

  test("refuses in a bare repository", () => {
    const bare = makeBareClone();
    const path = join(bare, "..", "linked");
    git(bare, "worktree", "add", "-b", "linked", path);
    expectRemoveRefusal(bare, path, "bare repository");
  });

  test("refuses unmerged commits when a tag is named like the default branch", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "tagged");
    git(path, "commit", "--allow-empty", "-m", "feat: unpushed work");
    git(repo, "tag", "main", "tagged");
    expectRemoveRefusal(repo, path, "evidence_unreliable");
  });

  test("refuses the default branch whatever its name", () => {
    const repo = makeRepo("trunk");
    git(repo, "checkout", "-b", "work");
    const path = join(repo, ".worktrees", "trunk");
    git(repo, "worktree", "add", path, "trunk");
    expectRemoveRefusal(repo, path, "protected_branch");
  });

  test("accepts the worktree path through a linked folder", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "via-link");
    const link = join(testFolder("worktree-hook-link-"), "repo");
    symlinkSync(repo, link);
    expect(remove(repo, join(link, ".worktrees", "via-link")).exitCode).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  test("names the cause and Repair when the session folder is a file", () => {
    const file = join(testFolder("worktree-hook-file-"), "file");
    writeFileSync(file, "");
    const run = remove(file, file);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("is not a folder");
    expect(run.stderr).toContain("Repair: ");
  });

  test("names the cause and Repair when the session folder is gone", () => {
    const missing = join(testFolder("worktree-hook-gone-"), "gone");
    const run = remove(missing, missing);
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toContain("does not exist");
    expect(run.stderr).toContain("Repair: ");
  });

  test("names the cause and Repair when the worktree folder is gone", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "vanished");
    renameSync(path, join(repo, "..", "vanished-away"));
    expectRemoveRefusal(repo, path, "does not exist");
  });

  test("removes a clean merged checkout and its branch, and keeps a backup ref", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "clean");
    const head = git(path, "rev-parse", "HEAD");
    expect(remove(repo, path)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(existsSync(path)).toBe(false);
    expect(git(repo, "branch", "--list", "clean")).toBe("");
    expect(
      git(repo, "rev-parse", `refs/agent-worktree/backups/clean/${head}`),
    ).toBe(head);
  });

  test("removes the worktree the session is standing in", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "inside");
    expect(remove(path, path).exitCode).toBe(0);
    expect(existsSync(path)).toBe(false);
  });

  test("refuses untracked files and keeps them", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "untracked");
    writeFileSync(join(path, "draft.txt"), "keep me\n");
    expectRemoveRefusal(repo, path, "dirty");
    expect(readFileSync(join(path, "draft.txt"), "utf8")).toBe("keep me\n");
  });

  test("refuses untracked files even when Git is set to hide them", () => {
    const repo = makeRepo();
    git(repo, "config", "status.showUntrackedFiles", "no");
    const path = createdPath(repo, "hidden");
    writeFileSync(join(path, "draft.txt"), "keep me\n");
    expectRemoveRefusal(repo, path, "dirty");
    expect(existsSync(join(path, "draft.txt"))).toBe(true);
  });

  test("refuses staged changes", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "staged");
    writeFileSync(join(path, "draft.txt"), "keep me\n");
    git(path, "add", "draft.txt");
    expectRemoveRefusal(repo, path, "dirty");
  });

  test("refuses commits the default branch lacks", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "unmerged");
    git(path, "commit", "--allow-empty", "-m", "feat: unpushed work");
    expectRemoveRefusal(repo, path, "evidence_unreliable");
  });

  test("refuses when a tag hides the branch's unmerged commits", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "shadowed");
    git(repo, "tag", "shadowed", "main");
    git(path, "commit", "--allow-empty", "-m", "feat: unpushed work");
    expectRemoveRefusal(repo, path, "evidence_unreliable");
  });

  test("refuses in a shallow clone, where history proves nothing", () => {
    const origin = makeRepo();
    git(origin, "commit", "--allow-empty", "-m", "chore: second");
    const clone = join(testFolder("worktree-hook-shallow-"), "clone");
    git(origin, "clone", "--depth=1", `file://${origin}`, clone);
    expectRemoveRefusal(
      clone,
      createdPath(clone, "shallow"),
      "evidence_unreliable",
    );
  });

  test("refuses when origin names no default branch", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "unknown");
    git(repo, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD");
    expectRemoveRefusal(repo, path, "evidence_unreliable");
  });

  for (const branch of ["release/1", "prod/live", "master"]) {
    test(`refuses the protected branch ${branch}`, () => {
      const repo = makeRepo();
      expectRemoveRefusal(repo, createdPath(repo, branch), "protected_branch");
    });
  }

  test("refuses the main checkout", () => {
    const repo = makeRepo();
    expectRemoveRefusal(repo, repo, "protected_branch");
  });

  test("refuses a detached checkout", () => {
    const repo = makeRepo();
    const path = join(repo, ".worktrees", "detached");
    git(repo, "worktree", "add", "--detach", path);
    expectRemoveRefusal(repo, path, "detached");
  });

  test("refuses a path Git does not register", () => {
    const repo = makeRepo();
    expectRemoveRefusal(
      repo,
      join(repo, ".worktrees", "ghost"),
      "not a registered worktree",
    );
  });

  test("refuses a locked worktree and keeps its branch", () => {
    const repo = makeRepo();
    const path = createdPath(repo, "locked");
    git(repo, "worktree", "lock", path);
    expectRemoveRefusal(repo, path, "locked");
    expect(existsSync(path)).toBe(true);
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
