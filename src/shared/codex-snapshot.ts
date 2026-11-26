import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import type { CodexAppServerReadResult } from "./codex-app-server.ts";
import { readCodexAppServerState } from "./codex-app-server.ts";
import type { PathValidator } from "./programs.ts";

export type CodexReadOnlySnapshot = {
  readonly liveCodexHome: string;
  readonly scratchCodexHome: string;
};

function safeLstat(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch {
    return null;
  }
}

function copyFileIgnoringErrors(sourcePath: string, targetPath: string): void {
  try {
    copyFileSync(sourcePath, targetPath);
  } catch {
    return;
  }
}

function copyRegularFileSafely(sourcePath: string, targetPath: string): void {
  const stat = safeLstat(sourcePath);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile()) return;
  copyFileIgnoringErrors(sourcePath, targetPath);
}

function copyRequiredConfigFile(sourcePath: string, targetPath: string): void {
  const stat = safeLstat(sourcePath);
  if (stat === null || stat.isSymbolicLink() || !stat.isFile()) return;
  copyFileSync(sourcePath, targetPath);
}

function copyDirectoryEntrySafely(srcChild: string, dstChild: string): void {
  const childStat = safeLstat(srcChild);
  if (childStat === null || childStat.isSymbolicLink()) return;
  if (childStat.isDirectory()) {
    copyDirectoryTreeSafely(srcChild, dstChild);
    return;
  }
  if (childStat.isFile()) {
    copyFileIgnoringErrors(srcChild, dstChild);
  }
}

function copyDirectoryTreeSafely(sourceDir: string, targetDir: string): void {
  const stat = safeLstat(sourceDir);
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return;
  let entries: string[];
  try {
    entries = readdirSync(sourceDir);
  } catch {
    return;
  }
  mkdirSync(targetDir, { recursive: true });
  for (const name of entries) {
    if (name === ".git") continue;
    copyDirectoryEntrySafely(join(sourceDir, name), join(targetDir, name));
  }
}

function copyCodexHomeSnapshot(
  liveCodexHome: string,
  scratchCodexHome: string,
): void {
  const rootStat = safeLstat(liveCodexHome);
  if (
    rootStat === null ||
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory()
  ) {
    return;
  }
  copyRequiredConfigFile(
    join(liveCodexHome, "config.toml"),
    join(scratchCodexHome, "config.toml"),
  );
  copyRegularFileSafely(
    join(liveCodexHome, "hooks.json"),
    join(scratchCodexHome, "hooks.json"),
  );
  copyDirectoryTreeSafely(
    join(liveCodexHome, "plugins"),
    join(scratchCodexHome, "plugins"),
  );
  const tmpDir = join(liveCodexHome, ".tmp");
  const tmpStat = safeLstat(tmpDir);
  if (tmpStat !== null && !tmpStat.isSymbolicLink() && tmpStat.isDirectory()) {
    copyDirectoryTreeSafely(
      join(tmpDir, "marketplaces"),
      join(scratchCodexHome, ".tmp", "marketplaces"),
    );
  }
}

function remapUnderRoot(
  fromRoot: string,
  toRoot: string,
  targetPath: string,
): string {
  const rel = relative(fromRoot, targetPath);
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
    return join(toRoot, rel);
  }
  return targetPath;
}

export function remapScratchPathToLive(
  targetPath: string,
  snapshot: CodexReadOnlySnapshot,
): string {
  if (!isAbsolute(targetPath) || targetPath.split(sep).includes("..")) {
    return targetPath;
  }
  return remapUnderRoot(
    snapshot.scratchCodexHome,
    snapshot.liveCodexHome,
    targetPath,
  );
}

export function remapLivePathToScratch(
  liveRealPath: string,
  snapshot: CodexReadOnlySnapshot,
): string {
  try {
    const realLiveHome = realpathSync.native(snapshot.liveCodexHome);
    return remapUnderRoot(
      realLiveHome,
      snapshot.scratchCodexHome,
      liveRealPath,
    );
  } catch {
    return liveRealPath;
  }
}

export async function withCodexReadOnlySnapshot<T>(
  liveCodexHome: string,
  run: (snapshot: CodexReadOnlySnapshot) => Promise<T>,
): Promise<T> {
  const rawScratch = mkdtempSync(join(tmpdir(), "setup-codex-check-"));
  try {
    const scratchCodexHome = realpathSync.native(rawScratch);
    copyCodexHomeSnapshot(liveCodexHome, scratchCodexHome);
    return await run({ liveCodexHome, scratchCodexHome });
  } finally {
    rmSync(rawScratch, { recursive: true, force: true });
  }
}

export async function readCodexStateInSnapshot(params: {
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly snapshot: CodexReadOnlySnapshot;
  readonly validatePath: PathValidator;
}): Promise<CodexAppServerReadResult> {
  const read = await readCodexAppServerState({
    programs: params.programs,
    codexPath: params.codexPath,
    codexHome: params.snapshot.scratchCodexHome,
    validatePath: params.validatePath,
  });
  if (!read.ok) return read;
  return {
    ok: true,
    config: read.config,
    hooks: read.hooks.map((hook) => ({
      ...hook,
      sourcePath: remapScratchPathToLive(hook.sourcePath, params.snapshot),
    })),
  };
}
