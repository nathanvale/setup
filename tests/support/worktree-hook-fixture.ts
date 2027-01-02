import { expect } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testFolder } from "./test-folder.ts";

const hook = join(import.meta.dir, "../../bin/worktree-hook/worktree-hook.ts");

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

export function git(cwd: string, ...args: readonly string[]): string {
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

export function runHookText(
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

export function create(
  cwd: string,
  name: string,
  env: Readonly<Record<string, string>> = {},
): HookRun {
  return runHookText("create", JSON.stringify({ cwd, name }), env);
}

export function remove(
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

export function pathThatActsBefore(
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

export function createdPath(cwd: string, name: string): string {
  const run = create(cwd, name);
  expect(run.stderr).toBe("");
  expect(run.exitCode).toBe(0);
  return run.stdout.trim();
}

export function makeRepo(defaultBranch = "main"): string {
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

export function expectRemoveRefusal(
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

export function makeBareClone(): string {
  const origin = makeRepo();
  const bare = join(testFolder("worktree-hook-bare-"), "bare.git");
  git(origin, "clone", "--bare", origin, bare);
  return bare;
}
