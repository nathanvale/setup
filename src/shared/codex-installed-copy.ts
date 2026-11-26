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

function inspectInstalledEntry(
  rootDir: string,
  fullPath: string,
  files: string[],
): string | null {
  const relPath = relative(rootDir, fullPath).split(sep).join("/");
  const statResult = lstatSafely(fullPath, "installed plugin copy");
  if (!statResult.ok) return statResult.reason;
  const stat = statResult.stat;
  if (stat === null) {
    return `Refused installed plugin copy: unreadable entry (${relPath}).`;
  }
  if (stat.isSymbolicLink()) {
    return `Refused installed plugin copy: symlink detected (${relPath}).`;
  }
  if (stat.isDirectory()) {
    return walkInstalledDirectory(rootDir, fullPath, files);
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
  return {
    ok: true,
    commit: params.expectedCommit,
    installedRealPath: confined.realPath,
    installedPath: params.installedPath,
  };
}
