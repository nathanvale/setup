import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import type { PathValidator } from "./programs.ts";
import { runInspectProgram } from "./programs.ts";

export const gitNoOptionalLocksEnv = { GIT_OPTIONAL_LOCKS: "0" } as const;

const hashBatchSize = 100;

function isMissingError(error: unknown): boolean {
  const code: unknown = Reflect.get(Object(error), "code");
  return code === "ENOENT" || code === "ENOTDIR";
}

export function lstatOrNull(filePath: string) {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hasSymlinkSegment(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel.startsWith("..")) return false;
  let current = root;
  if (lstatOrNull(current)?.isSymbolicLink()) return true;
  if (rel === "") return false;
  for (const segment of rel.split(sep).filter((part) => part.length > 0)) {
    current = join(current, segment);
    const stat = lstatOrNull(current);
    if (stat === null) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

export function verifyConfinedDirectory(params: {
  readonly codexHome: string;
  readonly rootDir: string;
  readonly targetPath: string;
  readonly label: string;
}):
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly reason: string } {
  const { codexHome, rootDir, targetPath, label } = params;
  if (!isAbsolute(targetPath)) {
    return {
      ok: false,
      reason: `Refused ${label} path: not absolute (${targetPath}).`,
    };
  }
  const relToRoot = relative(rootDir, targetPath);
  if (relToRoot === "" || relToRoot.startsWith("..") || isAbsolute(relToRoot)) {
    return {
      ok: false,
      reason: `Refused ${label} path: ${targetPath} is outside ${rootDir}.`,
    };
  }
  if (hasSymlinkSegment(codexHome, rootDir)) {
    return {
      ok: false,
      reason: `Refused ${label} root: symlink detected under ${codexHome}.`,
    };
  }
  const rootStat = lstatOrNull(rootDir);
  if (rootStat === null || !rootStat.isDirectory()) {
    return {
      ok: false,
      reason: `Refused ${label} root: missing folder (${rootDir}).`,
    };
  }
  if (hasSymlinkSegment(codexHome, targetPath)) {
    return {
      ok: false,
      reason: `Refused ${label} path: symlink detected (${targetPath}).`,
    };
  }
  const targetStat = lstatOrNull(targetPath);
  if (targetStat === null) {
    return {
      ok: false,
      reason: `Refused ${label} path: missing folder (${targetPath}).`,
    };
  }
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    return {
      ok: false,
      reason: `Refused ${label} path: not a real directory (${targetPath}).`,
    };
  }
  const realRoot = realpathSync(rootDir);
  const realTarget = realpathSync(targetPath);
  if (!realTarget.startsWith(`${realRoot}${sep}`)) {
    return {
      ok: false,
      reason: `Refused ${label} path: ${targetPath} resolves outside ${realRoot}.`,
    };
  }
  return { ok: true, realPath: realTarget };
}

function parseLsTreeEntries(
  stdout: string,
):
  | { readonly ok: true; readonly blobs: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly reason: string } {
  const blobs = new Map<string, string>();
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
    if (
      mode === undefined ||
      type !== "blob" ||
      mode === "120000" ||
      sha === undefined
    ) {
      return {
        ok: false,
        reason: `Refused pinned plugin tree: non-regular entry (${relPath}).`,
      };
    }
    blobs.set(relPath, sha);
  }
  return { ok: true, blobs };
}

async function readTrackedBlobs(params: {
  readonly programs: ProgramsCapability;
  readonly gitPath: string;
  readonly realClonePath: string;
  readonly validatePath: PathValidator;
}): Promise<
  | { readonly ok: true; readonly blobs: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly reason: string }
> {
  const listed = await runInspectProgram(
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
  if (listed.exitCode !== 0) {
    return {
      ok: false,
      reason: `Failed to list tracked files in ${params.realClonePath}: ${listed.stderr.trim()}`,
    };
  }
  return parseLsTreeEntries(listed.stdout);
}

function walkInstalledDirectory(
  rootDir: string,
  currentDir: string,
  files: string[],
): string | null {
  const entries = readdirSync(currentDir).sort(compareStrings);
  for (const name of entries) {
    const fullPath = join(currentDir, name);
    const relPath = relative(rootDir, fullPath).split(sep).join("/");
    const stat = lstatOrNull(fullPath);
    if (stat === null) {
      return `Refused installed plugin copy: unreadable entry (${relPath}).`;
    }
    if (stat.isSymbolicLink()) {
      return `Refused installed plugin copy: symlink detected (${relPath}).`;
    }
    if (stat.isDirectory()) {
      const nestedError = walkInstalledDirectory(rootDir, fullPath, files);
      if (nestedError !== null) return nestedError;
      continue;
    }
    if (!stat.isFile()) {
      return `Refused installed plugin copy: unsupported file type (${relPath}).`;
    }
    files.push(relPath);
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
    const hashed = await runInspectProgram(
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
  | { readonly ok: true; readonly commit: string }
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

  const tracked = await readTrackedBlobs({
    programs: params.programs,
    gitPath: params.gitPath,
    realClonePath: params.realClonePath,
    validatePath: params.validatePath,
  });
  if (!tracked.ok) return tracked;

  const installedFiles: string[] = [];
  const walkError = walkInstalledDirectory(
    confined.realPath,
    confined.realPath,
    installedFiles,
  );
  if (walkError !== null) return { ok: false, reason: walkError };

  const listMismatch = findFileListMismatch(tracked.blobs, installedFiles);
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
    const expectedBlob = tracked.blobs.get(relPath);
    const actualBlob = hashed.hashes.get(relPath);
    if (expectedBlob !== actualBlob) {
      return {
        ok: false,
        reason: `Refused installed plugin copy: ${relPath} does not match pinned commit ${params.expectedCommit}.`,
      };
    }
  }
  return { ok: true, commit: params.expectedCommit };
}
