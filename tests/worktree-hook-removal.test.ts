import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { testFolder } from "./support/test-folder.ts";
import {
  git,
  remove,
  pathThatActsBefore,
  createdPath,
  makeRepo,
  expectRemoveRefusal,
  makeBareClone,
} from "./support/worktree-hook-fixture.ts";

setDefaultTimeout(30_000);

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
