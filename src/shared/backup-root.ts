import { lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isMissingFsError, isStrictlyInside } from "./ledger-io.ts";

export type BackupRootResolution =
  | {
      readonly ok: true;
      readonly backupsRoot: string;
      readonly runDirs: readonly string[];
    }
  | {
      readonly ok: false;
      readonly linkedPath: string;
      readonly reason: string;
    };

export const backupDirPrefix = "backup-";

function findUnsafeDirectoryComponent(
  targetDir: string,
  home: string,
): { readonly path: string; readonly reason: string } | null {
  const resolvedHome = resolve(home);
  const resolvedTarget = resolve(targetDir);
  const rel = relative(resolvedHome, resolvedTarget);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    return {
      path: resolvedTarget,
      reason: "Backup path resolves outside HOME.",
    };
  }
  let current = resolvedHome;
  for (const segment of rel.split(sep).filter((part) => part.length > 0)) {
    current = join(current, segment);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        return {
          path: current,
          reason: "Backup path component is a symlink.",
        };
      }
      if (!stat.isDirectory()) {
        return {
          path: current,
          reason: "Backup path component is not a real directory.",
        };
      }
    } catch (error) {
      if (isMissingFsError(error)) return null;
      throw error;
    }
  }
  return null;
}

function inspectBackupRunDirs(backupsRoot: string):
  | { readonly ok: true; readonly runDirs: readonly string[] }
  | {
      readonly ok: false;
      readonly linkedPath: string;
      readonly reason: string;
    } {
  let names: string[];
  try {
    names = readdirSync(backupsRoot);
  } catch (error) {
    if (isMissingFsError(error)) return { ok: true, runDirs: [] };
    throw error;
  }
  const runDirs: string[] = [];
  for (const name of names
    .filter((entry) => entry.startsWith(backupDirPrefix))
    .sort()
    .reverse()) {
    const runDir = join(backupsRoot, name);
    const stat = lstatSync(runDir);
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        linkedPath: runDir,
        reason: "Backup run folder is a symlink.",
      };
    }
    if (!stat.isDirectory()) {
      return {
        ok: false,
        linkedPath: runDir,
        reason: "Backup run entry is not a real directory.",
      };
    }
    runDirs.push(runDir);
  }
  return { ok: true, runDirs };
}

export function resolveSafeBackupsRoot(
  home: string,
  xdgDataHome?: string,
): BackupRootResolution {
  const resolvedHome = resolve(home);
  const defaultDataHome = join(resolvedHome, ".local", "share");
  let dataHome = defaultDataHome;
  if (xdgDataHome !== undefined && isAbsolute(xdgDataHome)) {
    const resolvedXdg = resolve(xdgDataHome);
    if (
      isStrictlyInside(resolvedXdg, resolvedHome) &&
      findUnsafeDirectoryComponent(resolvedXdg, resolvedHome) === null
    ) {
      dataHome = resolvedXdg;
    }
  }
  const backupsRoot = join(dataHome, "my-agent-dojo", "setup", "backups");
  const unsafeRoot = findUnsafeDirectoryComponent(backupsRoot, resolvedHome);
  if (unsafeRoot !== null) {
    return {
      ok: false,
      linkedPath: unsafeRoot.path,
      reason: unsafeRoot.reason,
    };
  }
  const inspected = inspectBackupRunDirs(backupsRoot);
  if (!inspected.ok) return inspected;
  return {
    ok: true,
    backupsRoot,
    runDirs: inspected.runDirs,
  };
}
