import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import {
  describeVerificationError,
  lstatSafely,
  verifyConfinedDirectory,
} from "./codex-path-confinement.ts";
import type { PathValidator } from "./programs.ts";
import { runInspectProgram } from "./programs.ts";

export const gitNoOptionalLocksEnv = { GIT_OPTIONAL_LOCKS: "0" } as const;

const hashBatchSize = 100;

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

type TrackedTree = {
  readonly blobs: ReadonlyMap<string, string>;
  readonly symlinks: readonly string[];
};

function parseLsTreeEntries(
  stdout: string,
):
  | { readonly ok: true; readonly tree: TrackedTree }
  | { readonly ok: false; readonly reason: string } {
  const blobs = new Map<string, string>();
  const symlinks: string[] = [];
  const records = stdout.split("\0").filter((entry) => entry.length > 0);
  for (const record of records) {
    const tabIndex = record.indexOf("\t");
    if (tabIndex === -1) {
      return {
        ok: false,
        reason: `Malformed git ls-tree output: ${record}`,
      };
    }
    const meta = record.slice(0, tabIndex).split(" ");
    const relPath = record.slice(tabIndex + 1);
    const mode = meta[0];
    const type = meta[1];
    const sha = meta[2];
    if (mode === undefined || type === undefined || sha === undefined) {
      return {
        ok: false,
        reason: `Malformed git ls-tree output: ${record}`,
      };
    }
    if ((mode === "100644" || mode === "100755") && type === "blob") {
      blobs.set(relPath, sha);
      continue;
    }
    if (mode === "120000" && type === "blob") {
      symlinks.push(relPath);
      continue;
    }
    return {
      ok: false,
      reason: `Refused pinned plugin tree: unsupported entry mode ${mode} (${relPath}).`,
    };
  }
  symlinks.sort(compareStrings);
  return { ok: true, tree: { blobs, symlinks } };
}

async function readTrackedTree(params: {
  readonly programs: ProgramsCapability;
  readonly gitPath: string;
  readonly realClonePath: string;
  readonly validatePath: PathValidator;
}): Promise<
  | { readonly ok: true; readonly tree: TrackedTree }
  | { readonly ok: false; readonly reason: string }
> {
  let listed: Awaited<ReturnType<typeof runInspectProgram>>;
  try {
    listed = await runInspectProgram(
      params.programs,
      params.validatePath(params.gitPath),
      [
        "--no-optional-locks",
        "-C",
        params.realClonePath,
        "ls-tree",
        "-r",
        "-z",
        "HEAD",
        "--",
        ".",
      ],
      gitNoOptionalLocksEnv,
      params.validatePath,
    );
  } catch (error) {
    return {
      ok: false,
      reason: `Failed to list tracked files in ${params.realClonePath}: ${describeVerificationError(error)}`,
    };
  }
  if (listed.exitCode !== 0) {
    return {
      ok: false,
      reason: `Failed to list tracked files in ${params.realClonePath}: ${listed.stderr.trim()}`,
    };
  }
  return parseLsTreeEntries(listed.stdout);
}

function collectExpectedDirectories(
  trackedTree: TrackedTree,
): ReadonlySet<string> {
  const dirs = new Set<string>();
  for (const relPath of [
    ...trackedTree.blobs.keys(),
    ...trackedTree.symlinks,
  ]) {
    const parts = relPath.split("/");
    for (let index = 1; index < parts.length; index += 1) {
      dirs.add(parts.slice(0, index).join("/"));
    }
  }
  return dirs;
}

function checkTrackedSymlinkAbsent(
  rootDir: string,
  relPath: string,
): string | null {
  const parts = relPath.split("/");
  let currentPath = rootDir;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (part === undefined) continue;
    currentPath = join(currentPath, part);
    const ancestorStat = lstatSafely(currentPath, "installed plugin copy");
    if (!ancestorStat.ok) return ancestorStat.reason;
    if (ancestorStat.stat === null) return null;
    if (ancestorStat.stat.isSymbolicLink()) {
      const ancestorRel = parts.slice(0, index + 1).join("/");
      return `Refused installed plugin copy: symlink detected (${ancestorRel}).`;
    }
    if (!ancestorStat.stat.isDirectory()) return null;
  }
  const targetPath = join(rootDir, ...parts);
  const targetStat = lstatSafely(targetPath, "installed plugin copy");
  if (!targetStat.ok) return targetStat.reason;
  if (targetStat.stat !== null) {
    return `Refused installed plugin copy: tracked symlink must be absent (${relPath}).`;
  }
  return null;
}

function inspectInstalledEntry(
  rootDir: string,
  fullPath: string,
  expectedDirs: ReadonlySet<string>,
  files: string[],
): string | null {
  const relPath = relative(rootDir, fullPath).split(sep).join("/");
  const statResult = lstatSafely(fullPath, "installed plugin copy");
  if (!statResult.ok) return statResult.reason;
  const stat = statResult.stat;
  if (stat === null) {
    return `Refused installed plugin copy: unreadable entry (${relPath}).`;
  }
  if (relPath === ".git") {
    if (stat.isSymbolicLink()) {
      return "Refused installed plugin copy: symlink detected (.git).";
    }
    if (!stat.isDirectory()) {
      return "Refused installed plugin copy: unexpected entry (.git).";
    }
    return null;
  }
  if (stat.isSymbolicLink()) {
    return `Refused installed plugin copy: symlink detected (${relPath}).`;
  }
  if (stat.isDirectory()) {
    if (!expectedDirs.has(relPath)) {
      return `Refused installed plugin copy: unexpected directory (${relPath}).`;
    }
    return walkInstalledDirectory(rootDir, fullPath, expectedDirs, files);
  }
  if (!stat.isFile()) {
    return `Refused installed plugin copy: unsupported file type (${relPath}).`;
  }
  files.push(relPath);
  return null;
}

function walkInstalledDirectory(
  rootDir: string,
  currentDir: string,
  expectedDirs: ReadonlySet<string>,
  files: string[],
): string | null {
  let entries: string[];
  try {
    entries = readdirSync(currentDir).sort(compareStrings);
  } catch (error) {
    const relDir =
      currentDir === rootDir
        ? "."
        : relative(rootDir, currentDir).split(sep).join("/");
    return `Refused installed plugin copy: cannot read directory ${relDir} (${describeVerificationError(error)}).`;
  }
  for (const name of entries) {
    const entryError = inspectInstalledEntry(
      rootDir,
      join(currentDir, name),
      expectedDirs,
      files,
    );
    if (entryError !== null) return entryError;
  }
  return null;
}

async function hashInstalledFiles(params: {
  readonly programs: ProgramsCapability;
  readonly gitPath: string;
  readonly realClonePath: string;
  readonly realInstalledPath: string;
  readonly files: readonly string[];
  readonly validatePath: PathValidator;
}): Promise<
  | { readonly ok: true; readonly hashes: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly reason: string }
> {
  const hashes = new Map<string, string>();
  for (let start = 0; start < params.files.length; start += hashBatchSize) {
    const chunk = params.files.slice(start, start + hashBatchSize);
    const fullPaths = chunk.map((relPath) =>
      join(params.realInstalledPath, ...relPath.split("/")),
    );
    let hashed: Awaited<ReturnType<typeof runInspectProgram>>;
    try {
      hashed = await runInspectProgram(
        params.programs,
        params.validatePath(params.gitPath),
        [
          "--no-optional-locks",
          "-C",
          params.realClonePath,
          "hash-object",
          "--no-filters",
          "--",
          ...fullPaths,
        ],
        gitNoOptionalLocksEnv,
        params.validatePath,
      );
    } catch (error) {
      return {
        ok: false,
        reason: `Failed to hash installed plugin files: ${describeVerificationError(error)}`,
      };
    }
    if (hashed.exitCode !== 0) {
      return {
        ok: false,
        reason: `Failed to hash installed plugin files: ${hashed.stderr.trim()}`,
      };
    }
    const lines = hashed.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    if (lines.length !== chunk.length) {
      return {
        ok: false,
        reason: "git hash-object returned unexpected line count.",
      };
    }
    for (let index = 0; index < chunk.length; index += 1) {
      const relPath = chunk[index];
      const sha = lines[index];
      if (relPath !== undefined && sha !== undefined) {
        hashes.set(relPath, sha);
      }
    }
  }
  return { ok: true, hashes };
}

function findFileListMismatch(
  trackedBlobs: ReadonlyMap<string, string>,
  installedFiles: readonly string[],
): string | null {
  const installedSet = new Set(installedFiles);
  const allPaths = Array.from(
    new Set([...trackedBlobs.keys(), ...installedFiles]),
  ).sort(compareStrings);
  for (const relPath of allPaths) {
    if (!trackedBlobs.has(relPath)) {
      return `Refused installed plugin copy: unexpected file ${relPath}.`;
    }
    if (!installedSet.has(relPath)) {
      return `Refused installed plugin copy: missing file ${relPath}.`;
    }
  }
  return null;
}

export async function verifyInstalledPluginCopy(params: {
  readonly programs: ProgramsCapability;
  readonly gitPath: string;
  readonly codexHome: string;
  readonly realClonePath: string;
  readonly installedPath: string;
  readonly expectedCommit: string;
  readonly validatePath: PathValidator;
}): Promise<
  | {
      readonly ok: true;
      readonly commit: string;
      readonly installedRealPath: string;
      readonly installedPath: string;
    }
  | { readonly ok: false; readonly reason: string }
> {
  const cacheRoot = join(params.codexHome, "plugins", "cache");
  const confined = verifyConfinedDirectory({
    codexHome: params.codexHome,
    rootDir: cacheRoot,
    targetPath: params.installedPath,
    label: "installed plugin copy",
  });
  if (!confined.ok) return confined;

  const tracked = await readTrackedTree({
    programs: params.programs,
    gitPath: params.gitPath,
    realClonePath: params.realClonePath,
    validatePath: params.validatePath,
  });
  if (!tracked.ok) return tracked;

  for (const symlinkPath of tracked.tree.symlinks) {
    const symlinkError = checkTrackedSymlinkAbsent(
      confined.realPath,
      symlinkPath,
    );
    if (symlinkError !== null) return { ok: false, reason: symlinkError };
  }

  const expectedDirs = collectExpectedDirectories(tracked.tree);
  const installedFiles: string[] = [];
  const walkError = walkInstalledDirectory(
    confined.realPath,
    confined.realPath,
    expectedDirs,
    installedFiles,
  );
  if (walkError !== null) return { ok: false, reason: walkError };

  const listMismatch = findFileListMismatch(tracked.tree.blobs, installedFiles);
  if (listMismatch !== null) return { ok: false, reason: listMismatch };

  const sortedFiles = [...installedFiles].sort(compareStrings);
  const hashed = await hashInstalledFiles({
    programs: params.programs,
    gitPath: params.gitPath,
    realClonePath: params.realClonePath,
    realInstalledPath: confined.realPath,
    files: sortedFiles,
    validatePath: params.validatePath,
  });
  if (!hashed.ok) return hashed;

  for (const relPath of sortedFiles) {
    const expectedBlob = tracked.tree.blobs.get(relPath);
    const actualBlob = hashed.hashes.get(relPath);
    if (expectedBlob !== actualBlob) {
      return {
        ok: false,
        reason: `Refused installed plugin copy: ${relPath} does not match pinned commit ${params.expectedCommit}.`,
      };
    }
  }
  return {
    ok: true,
    commit: params.expectedCommit,
    installedRealPath: confined.realPath,
    installedPath: params.installedPath,
  };
}
