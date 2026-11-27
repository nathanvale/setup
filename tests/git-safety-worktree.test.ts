import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  checkCloneOrWorktreeTargetWarnings,
  checkWorktreeIsolation,
  resolveEffectiveGitCwd,
} from "../bin/git-safety/git-safety.ts";
import { testFolder } from "./support/test-folder.ts";

describe("checkWorktreeIsolation", () => {
  let root: string;
  let mainRepo: string;
  let worktree: string;

  beforeAll(async () => {
    root = testFolder("wt-isolation-");
    mainRepo = join(root, "repo");
    worktree = join(root, "wt");

    const git = async (args: string[], cwd: string) => {
      const proc = Bun.spawn(["git", ...args], {
        cwd,
        stdout: "ignore",
        stderr: "ignore",
      });
      await proc.exited;
    };

    await git(["init", "-b", "main", "repo"], root);
    await git(["config", "user.email", "test@example.com"], mainRepo);
    await git(["config", "user.name", "Test"], mainRepo);
    await Bun.write(join(mainRepo, "seed.txt"), "seed\n");
    await git(["add", "seed.txt"], mainRepo);
    await git(["commit", "-m", "seed"], mainRepo);
    await git(["worktree", "add", "-b", "feature", worktree], mainRepo);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("blocks an edit to an existing file in the main checkout", async () => {
    const result = await checkWorktreeIsolation(join(mainRepo, "seed.txt"));
    expect(result.blocked).toBe(true);
    expect(result.branch).toBe("main");
  });

  test("blocks a new file in a not-yet-existing dir in the main checkout", async () => {
    const result = await checkWorktreeIsolation(
      join(mainRepo, "brand", "new", "dir", "file.txt"),
    );
    expect(result.blocked).toBe(true);
  });

  test("allows an edit inside a linked worktree", async () => {
    const result = await checkWorktreeIsolation(join(worktree, "seed.txt"));
    expect(result.blocked).toBe(false);
  });

  test("allows a new file in a not-yet-existing dir inside a worktree", async () => {
    const result = await checkWorktreeIsolation(
      join(worktree, "brand", "new", "dir", "file.txt"),
    );
    expect(result.blocked).toBe(false);
  });

  test("allows a path outside any git repository", async () => {
    const result = await checkWorktreeIsolation(join(root, "loose.txt"));
    expect(result.blocked).toBe(false);
  });

  test("allows a nonexistent path outside any repository", async () => {
    const result = await checkWorktreeIsolation(
      join(root, "no", "such", "dir", "file.txt"),
    );
    expect(result.blocked).toBe(false);
  });

  test("reason names the repo and the isolation remedy", async () => {
    const result = await checkWorktreeIsolation(join(mainRepo, "seed.txt"));
    expect(result.reason).toContain("MAIN CHECKOUT");
    expect(result.reason).toContain("worktree");
  });
});

describe("resolveEffectiveGitCwd", () => {
  const FALLBACK = "/session/cwd";

  test("returns fallback when no cd or -C is present", () => {
    expect(resolveEffectiveGitCwd('git commit -m "test"', FALLBACK)).toBe(
      FALLBACK,
    );
  });

  test("extracts -C path from git invocation", () => {
    expect(
      resolveEffectiveGitCwd('git -C /other/repo commit -m "test"', FALLBACK),
    ).toBe("/other/repo");
  });

  test("resolves relative -C path against fallback cwd", () => {
    expect(
      resolveEffectiveGitCwd('git -C ../sibling commit -m "test"', FALLBACK),
    ).toBe("/session/sibling");
  });

  test("chains multiple -C flags left-to-right", () => {
    expect(
      resolveEffectiveGitCwd('git -C /base -C sub commit -m "test"', FALLBACK),
    ).toBe("/base/sub");
  });

  test("extracts cd path from preceding segment", () => {
    expect(
      resolveEffectiveGitCwd(
        'cd /other/repo && git commit -m "test"',
        FALLBACK,
      ),
    ).toBe("/other/repo");
  });

  test("resolves relative cd path against fallback cwd", () => {
    expect(
      resolveEffectiveGitCwd('cd ../sibling && git commit -m "test"', FALLBACK),
    ).toBe("/session/sibling");
  });

  test("-C takes priority over cd", () => {
    expect(
      resolveEffectiveGitCwd(
        'cd /wrong/repo && git -C /right/repo commit -m "test"',
        FALLBACK,
      ),
    ).toBe("/right/repo");
  });

  test("ignores cd that is not followed by a git segment", () => {
    expect(resolveEffectiveGitCwd("cd /tmp && echo hello", FALLBACK)).toBe(
      FALLBACK,
    );
  });

  test("handles env -C prefix with git -C", () => {
    expect(
      resolveEffectiveGitCwd('git -C /target commit -m "test"', FALLBACK),
    ).toBe("/target");
  });

  test("handles quoted paths in -C", () => {
    expect(
      resolveEffectiveGitCwd(
        'git -C "/path with spaces" commit -m "test"',
        FALLBACK,
      ),
    ).toBe("/path with spaces");
  });
});

describe("checkCloneOrWorktreeTargetWarnings", () => {
  const env = {
    TMPDIR: "/tmp-real-temp",
    HOME: "/fake-home",
  };

  test.each([
    ["git clone https://x/y.git /tmp-real-temp/y"],
    ["git worktree add /repo/.worktrees/b"],
    ["git clone https://x/y.git /repo/.worktrees/y"],
    ["git worktree add /repo/.claude/worktrees/b"],
    ["git clone https://x/y.git /repo/.claude/worktrees/y"],
    ["git worktree add ~/.codex/worktrees/b"],
    ["git clone https://x/y.git ~/.codex/worktrees/y"],
    ["git worktree add ~/.gemini/antigravity-cli/worktrees/b"],
    ["git clone https://x/y.git ~/.gemini/antigravity-cli/worktrees/y"],
    ["gh repo clone a/b /tmp-real-temp/b"],
    ['T=$(mktemp -d) && git clone https://x/y.git "$T/y"'],
    ['T=$(mktemp -d) && git clone https://x/y.git "${T}/y"'],
    ['T=$(mktemp -d) && git clone https://x/y.git "$T"'],
    ['T=$(mktemp -d -t repo-check) && git clone https://x/y.git "$T/y"'],
    [
      'T=$(mktemp -d "${TMPDIR:-/tmp}/repo.XXXXXX") && git clone https://x/y.git "$T/y"',
    ],
    [
      'T=$(mktemp -d) && T=$(cd "$T" && pwd -P) && git clone https://x/y.git "$T/y"',
    ],
    ['T=$(mktemp -d) && cd "$T" && git clone https://x/y.git'],
    ['T=$(mktemp -d) && cd "${T}" && git clone https://x/y.git'],
    [
      'T=$(mktemp -d) && T=$(cd "$T" && pwd -P) && cd "$T" && git clone https://x/y.git',
    ],
    ['T=$(mktemp -d) && git -C "$T" clone https://x/y.git'],
    ['T=$(mktemp -d) && git -C "${T}" clone https://x/y.git'],
    [
      'T=$(mktemp -d) && T=$(cd "$T" && pwd -P) && git -C "$T" clone https://x/y.git',
    ],
    ['git clone https://x/y.git "$TMPDIR/y"'],
    ['git clone https://x/y.git "${TMPDIR}/y"'],
    ['cd "$TMPDIR" && git clone https://x/y.git'],
    ['git -C "$TMPDIR" clone https://x/y.git'],
    ['T=$(mktemp -d) && cd "$T" && gh repo clone a/b'],
    ['T=$(mktemp -d) && git -C "$T" worktree add ./wt'],
  ])("produces no warning for allowed target: %s", (command) => {
    expect(checkCloneOrWorktreeTargetWarnings(command, "/repo", env)).toEqual(
      [],
    );
  });

  test.each([
    ["git clone https://x/y.git ~/code/y", "git clone"],
    ["gh repo clone a/b ./b", "gh repo clone"],
    ["git worktree add ../b", "git worktree add"],
    ["git worktree add /repo/.worktrees-other/b", "git worktree add"],
    ["git worktree add /repo/.claude/worktrees-other/b", "git worktree add"],
    ["git worktree add ~/.codex/worktrees-other/b", "git worktree add"],
    [
      "git worktree add ~/.gemini/antigravity-cli/worktrees-other/b",
      "git worktree add",
    ],
    [
      "git clone https://x/y.git ~/.gemini/antigravity-cli/worktrees-other/y",
      "git clone",
    ],
    ["git clone https://x/y.git", "git clone"],
    ['git clone https://x/y.git "$X/y"', "git clone"],
    ['cd "$X" && git clone https://x/y.git', "git clone"],
    ['git -C "$X" clone https://x/y.git', "git clone"],
    [
      'T=$(mktemp -d) && T=/outside && git clone https://x/y.git "$T/y"',
      "git clone",
    ],
    ['T=$(mktemp) && git clone https://x/y.git "$T/y"', "git clone"],
    ['T=$(mktemp -d) && git clone https://x/y.git "$X/y"', "git clone"],
    [
      'T=$(mktemp -d) && cd "$T" && git clone https://x/y.git "$X/y"',
      "git clone",
    ],
    [
      'T=$(mktemp -d) && git clone https://x/y.git "$T/../../outside"',
      "git clone",
    ],
    ['T="$TMPDIR" && git clone https://x/y.git "$T/../outside"', "git clone"],
  ])(
    "warns with mktemp -d repair for outside target: %s",
    (command, fragment) => {
      const warnings = checkCloneOrWorktreeTargetWarnings(
        command,
        "/repo",
        env,
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("mktemp -d");
      expect(warnings[0]).toContain("delete it when the job ends");
      expect(warnings[0]).toContain(fragment);
    },
  );
});
