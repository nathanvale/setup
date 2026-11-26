import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import {
  type CodexStubConfig,
  commitCloneChange,
  createCodexMarketplaceClone,
  installCodexStub,
  installPinnedGitShim,
  populateInstalledPluginCopy,
} from "./support/codex-stub-fixture.ts";
import { git } from "./support/git-fixture.ts";
import { makeInstallStubBin, runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const reviewedPluginKey = "nathanvale-skills@nathanvale";
const reviewedHookKey =
  "nathanvale-skills@nathanvale:hooks/claude/hooks.json:session_start:0:0";
const reviewedHookHash = "sha256:reviewed-hook-hash-git-env-isolation";
const repoPinnedCommit = "70f29004fdcc211f9b41047cb58fdca7a295064e";

const allowedGitProgramFile = "src/shared/programs.ts";

const forbiddenGitSpawnPatterns: readonly {
  readonly label: string;
  readonly pattern: RegExp;
}[] = [
  {
    label: "runInspectProgram with git",
    pattern: /runInspectProgram\s*\([^)]*git/is,
  },
  {
    label: "runDomainProgram with git",
    pattern: /runDomainProgram\s*\([^)]*git/is,
  },
  {
    label: "direct programs.inspect with git",
    pattern: /programs\.inspect\s*\([^)]*git/is,
  },
  {
    label: "direct programs.domain with git",
    pattern: /programs\.domain\s*\([^)]*git/is,
  },
  {
    label: "Bun.spawn or Bun.spawnSync with git",
    pattern: /Bun\.spawn(?:Sync)?\s*\([^)]*["'`][^"'`]*git["'`]/is,
  },
  {
    label: "child_process spawn or exec with git",
    pattern:
      /(?:^|[^.\w])(?:execFile|exec|spawn)(?:Sync)?\s*\([^)]*["'`][^"'`]*git["'`]/is,
  },
];

function walkSourceFiles(root: string, current: string, out: string[]): void {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(root, full, out);
      continue;
    }
    if (entry.name.endsWith(".ts")) {
      out.push(relative(root, full).replaceAll("\\", "/"));
    }
  }
}

function findGitSpawnViolations(root: string): string[] {
  const srcRoot = join(root, "src");
  const files: string[] = [];
  walkSourceFiles(root, srcRoot, files);
  const violations: string[] = [];

  for (const relPath of files) {
    if (relPath === allowedGitProgramFile) continue;
    const content = readFileSync(join(root, relPath), "utf8");
    for (const rule of forbiddenGitSpawnPatterns) {
      if (rule.pattern.test(content)) {
        violations.push(`${relPath}: ${rule.label}`);
      }
    }
    if (
      /resolveExecutable\s*\(\s*["']git["']\s*\)/.test(content) &&
      !/\brunGitInspect\b/.test(content)
    ) {
      violations.push(
        `${relPath}: resolves git without invoking runGitInspect`,
      );
    }
  }
  return violations.sort();
}

function extractResultMessage(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) return "";
  const message: unknown = Reflect.get(parsed, "message");
  return typeof message === "string" ? message : "";
}

describe("git environment isolation", () => {
  test("every git invocation in src routes through runGitInspect", () => {
    expect(findGitSpawnViolations(repoRoot)).toEqual([]);
  });

  test("guard catches rogue git spawns outside src/shared/programs.ts", () => {
    const fixture = testFolder("git-guard-rogue-");
    try {
      mkdirSync(join(fixture, "src", "shared"), { recursive: true });
      writeFileSync(
        join(fixture, "src", "shared", "rogue-inspect.ts"),
        'const gitPath = resolveExecutable("git");\nawait runInspectProgram(programs, validatePath(gitPath), ["status"]);\n',
      );
      writeFileSync(
        join(fixture, "src", "shared", "rogue-bun.ts"),
        'Bun.spawnSync(["git", "status"]);\n',
      );
      expect(findGitSpawnViolations(fixture)).toEqual([
        "src/shared/rogue-bun.ts: Bun.spawn or Bun.spawnSync with git",
        "src/shared/rogue-inspect.ts: resolves git without invoking runGitInspect",
        "src/shared/rogue-inspect.ts: runInspectProgram with git",
      ]);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("setup install refuses a dirty different-commit marketplace clone even when all six GIT_* repository-location vars point at a clean pinned repo", () => {
    const root = testFolder("codex-git-env-isolation-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const codexHome = join(home, ".codex");
      const outerRepo = join(root, "outer-pinned-repo");
      const marketplaceDir = join(
        codexHome,
        ".tmp",
        "marketplaces",
        "nathanvale",
      );
      mkdirSync(stateHome, { recursive: true });

      const baseFiles = {
        "README.md": "# skills\n",
        "hooks/claude/hooks.json": '{"hooks":[]}\n',
      };
      const { commit: outerPinnedCommit } = createCodexMarketplaceClone(
        outerRepo,
        baseFiles,
      );
      const outerHeadBefore = git(outerRepo, "rev-parse", "HEAD");
      const outerStatusBefore = git(outerRepo, "status", "--porcelain");

      const { manifestPath } = createCodexMarketplaceClone(
        marketplaceDir,
        baseFiles,
      );
      commitCloneChange(marketplaceDir, "README.md", "# unreviewed commit\n");
      writeFileSync(join(marketplaceDir, "untracked-dirty.txt"), "dirty\n");

      const installedDir = populateInstalledPluginCopy(
        codexHome,
        "nathanvale",
        "nathanvale-skills",
        outerRepo,
      );
      const hookSourcePath = join(
        installedDir,
        "hooks",
        "claude",
        "hooks.json",
      );

      const { binDir } = makeInstallStubBin(root);
      const stubConfig: CodexStubConfig = {
        hooks: [
          {
            key: reviewedHookKey,
            sourcePath: hookSourcePath,
            enabled: true,
            currentHash: reviewedHookHash,
          },
        ],
        plugins: {
          "nathanvale-skills": {
            ok: true,
            marketplaceName: "nathanvale",
            marketplacePath: manifestPath,
            sourceType: "local",
            sourcePath: marketplaceDir,
          },
        },
      };
      const { codexLogFile, codexFixtureFile } = installCodexStub(
        root,
        binDir,
        stubConfig,
      );
      installPinnedGitShim(binDir, outerPinnedCommit, repoPinnedCommit);

      const env = {
        HOME: home,
        CODEX_HOME: codexHome,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        CODEX_STUB_LOG: codexLogFile,
        CODEX_STUB_FIXTURE: codexFixtureFile,
        GIT_DIR: join(outerRepo, ".git"),
        GIT_WORK_TREE: outerRepo,
        GIT_INDEX_FILE: join(outerRepo, ".git", "index"),
        GIT_OBJECT_DIRECTORY: join(outerRepo, ".git", "objects"),
        GIT_ALTERNATE_OBJECT_DIRECTORIES: join(outerRepo, ".git", "objects"),
        GIT_COMMON_DIR: join(outerRepo, ".git"),
      };

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      const summaryMessage = extractResultMessage(installed.parsed);
      expect(summaryMessage).toContain(reviewedPluginKey);
      expect(summaryMessage).not.toContain("\n");
      const configToml = readFileSync(join(codexHome, "config.toml"), "utf8");
      expect(configToml).not.toContain(reviewedHookHash);

      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(3);

      expect(git(outerRepo, "rev-parse", "HEAD")).toBe(outerHeadBefore);
      expect(git(outerRepo, "status", "--porcelain")).toBe(outerStatusBefore);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
