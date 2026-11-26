import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stubServerScript } from "./codex-stub-server-script.ts";

export type StubHookFixture = {
  readonly key: string;
  readonly sourcePath: string;
  readonly enabled: boolean;
  readonly currentHash: string;
};

export type StubMarketplaceFixture = {
  readonly name: string;
  readonly path: string;
};

export type StubPluginFixture =
  | {
      readonly ok: true;
      readonly marketplaceName: string;
      readonly marketplacePath: string;
      readonly sourceType: string;
      readonly sourcePath: string;
      readonly installedPath?: string;
    }
  | {
      readonly ok: false;
      readonly marketplaceName: string;
      readonly marketplacePath: string;
      readonly error: string;
    };

export type StubSwapLinkConfig = {
  readonly method: string;
  readonly linkPath: string;
  readonly targetPath: string;
};

export type CodexStubConfig = {
  readonly hooks: readonly StubHookFixture[];
  readonly plugins: Readonly<Record<string, StubPluginFixture>>;
  readonly marketplaces?: readonly StubMarketplaceFixture[];
  readonly pluginListError?: string;
  readonly hooksListError?: string;
  readonly configReadError?: string;
  readonly dropBatchWrite?: boolean;
  readonly swapLinkOnMethod?: StubSwapLinkConfig;
  readonly hangOnMethod?: string;
  readonly exitEarlyOnMethod?: string;
};

export function makeLocalPluginFixture(
  marketplaceName: string,
  marketplacePath: string,
  sourcePath: string,
): StubPluginFixture {
  return {
    ok: true,
    marketplaceName,
    marketplacePath,
    sourceType: "local",
    sourcePath,
  };
}

export function installCodexStub(
  root: string,
  binDir: string,
  config: CodexStubConfig,
): {
  readonly codexLogFile: string;
  readonly codexFixtureFile: string;
} {
  const codexLogFile = join(root, "codex-requests.jsonl");
  const codexFixtureFile = join(root, "codex-fixture.json");
  const serverScriptPath = join(root, "codex-stub-server.ts");
  writeFileSync(codexLogFile, "");
  writeFileSync(codexFixtureFile, `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(serverScriptPath, stubServerScript);

  const realRoot = realpathSync.native(root);
  const wrapper = `#!/bin/sh
if [ "$1" = "app-server" ]; then
  CODEX_STUB_ROOT="${realRoot}" CODEX_STUB_LOG="${codexLogFile}" CODEX_STUB_FIXTURE="${codexFixtureFile}" exec "${process.execPath}" run "${serverScriptPath}"
fi
printf 'unexpected codex args: %s\\n' "$*" >&2
exit 2
`;
  const codexBin = join(binDir, "codex");
  writeFileSync(codexBin, wrapper);
  chmodSync(codexBin, 0o755);

  return { codexLogFile, codexFixtureFile };
}

export type RecordedCodexRequest = {
  readonly method: string;
  readonly params: unknown;
};

export function readCodexRequests(
  codexLogFile: string,
): readonly RecordedCodexRequest[] {
  const raw = readFileSync(codexLogFile, "utf8").trim();
  if (raw === "") return [];
  return raw.split("\n").map((line) => {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== "object" || parsed === null) {
      throw new Error(`Invalid recorded codex request: ${line}`);
    }
    const method: unknown = Reflect.get(parsed, "method");
    const params: unknown = Reflect.get(parsed, "params");
    return {
      method: typeof method === "string" ? method : "",
      params,
    };
  });
}

const defaultFixtureTrackedSymlinks: Readonly<Record<string, string>> = {
  ".claude/skills/agent-cli-kernel": "../../.agents/skills/agent-cli-kernel",
};

export function createCodexMarketplaceClone(
  marketplaceDir: string,
  files: Readonly<Record<string, string>> = { "README.md": "# skills\n" },
  manifestRelPath = ".claude-plugin/marketplace.json",
  symlinks: Readonly<Record<string, string>> = defaultFixtureTrackedSymlinks,
): {
  readonly commit: string;
  readonly manifestPath: string;
} {
  mkdirSync(marketplaceDir, { recursive: true });
  const allFiles: Record<string, string> = {
    [manifestRelPath]: '{"name":"nathanvale"}\n',
    ...files,
  };
  const trackedPaths = [...Object.keys(allFiles), ...Object.keys(symlinks)];
  for (const [relPath, content] of Object.entries(allFiles)) {
    const fullPath = join(marketplaceDir, relPath);
    mkdirSync(join(fullPath, ".."), { recursive: true });
    writeFileSync(fullPath, content);
  }
  for (const [relPath, target] of Object.entries(symlinks)) {
    const fullPath = join(marketplaceDir, relPath);
    mkdirSync(join(fullPath, ".."), { recursive: true });
    symlinkSync(target, fullPath);
  }
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  for (const args of [
    ["init", "--quiet", "--initial-branch=main"],
    ["add", ...trackedPaths],
    ["commit", "--quiet", "-m", "initial"],
  ]) {
    const res = Bun.spawnSync(["git", ...args], {
      cwd: marketplaceDir,
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  }
  const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: marketplaceDir,
    env: gitEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (head.exitCode !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${head.stderr.toString()}`);
  }
  return {
    commit: head.stdout.toString().trim(),
    manifestPath: join(marketplaceDir, manifestRelPath),
  };
}

function copyRegularTreeWithoutSymlinks(
  sourceDir: string,
  targetDir: string,
): void {
  for (const entry of readdirSync(sourceDir)) {
    if (entry === ".git") continue;
    const srcPath = join(sourceDir, entry);
    const destPath = join(targetDir, entry);
    const stat = lstatSync(srcPath);
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      mkdirSync(destPath, { recursive: true });
      copyRegularTreeWithoutSymlinks(srcPath, destPath);
      continue;
    }
    if (stat.isFile()) {
      mkdirSync(dirname(destPath), { recursive: true });
      copyFileSync(srcPath, destPath);
    }
  }
}

export function populateInstalledPluginCopy(
  codexHome: string,
  marketplaceName: string,
  pluginName: string,
  sourceDir: string,
): string {
  const installedDir = join(
    codexHome,
    "plugins",
    "cache",
    marketplaceName,
    pluginName,
    "local",
  );
  mkdirSync(installedDir, { recursive: true });
  const sourceGitDir = join(sourceDir, ".git");
  if (existsSync(sourceGitDir)) {
    cpSync(sourceGitDir, join(installedDir, ".git"), { recursive: true });
  }
  copyRegularTreeWithoutSymlinks(sourceDir, installedDir);
  return installedDir;
}

function resolveRealGit(): string {
  const realGit = Bun.which("git");
  if (realGit === null) {
    throw new Error("git is required on PATH for Codex tests.");
  }
  return realGit;
}

export function installPinnedGitShim(
  binDir: string,
  fixtureCommit: string,
  repoPinnedCommit: string,
): void {
  const realGit = resolveRealGit();
  const script = `#!/bin/sh
case "$*" in
  *"rev-parse HEAD"*)
    out=$("${realGit}" "$@")
    status=$?
    if [ "$status" -eq 0 ] && [ "$out" = "${fixtureCommit}" ]; then
      printf '%s\\n' "${repoPinnedCommit}"
      exit 0
    fi
    printf '%s\\n' "$out"
    exit "$status"
    ;;
esac
exec "${realGit}" "$@"
`;
  const gitShim = join(binDir, "git");
  writeFileSync(gitShim, script);
  chmodSync(gitShim, 0o755);
}

export function commitCloneChange(
  marketplaceDir: string,
  relPath: string,
  content: string,
): void {
  writeFileSync(join(marketplaceDir, relPath), content);
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const realGit = resolveRealGit();
  for (const args of [
    ["-C", marketplaceDir, "add", relPath],
    ["-C", marketplaceDir, "commit", "--quiet", "-m", "advance"],
  ]) {
    const res = Bun.spawnSync([realGit, ...args], {
      env: gitEnv,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (res.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
    }
  }
}
