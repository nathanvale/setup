import type { Stats } from "node:fs";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

export function describeVerificationError(error: unknown): string {
  const code: unknown = Reflect.get(Object(error), "code");
  const message = error instanceof Error ? error.message : String(error);
  if (typeof code === "string" && code.length > 0 && !message.includes(code)) {
    return `${code}: ${message}`;
  }
  return message;
}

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

export function lstatSafely(
  filePath: string,
  label: string,
):
  | { readonly ok: true; readonly stat: Stats | null }
  | { readonly ok: false; readonly reason: string } {
  try {
    return { ok: true, stat: lstatSync(filePath) };
  } catch (error) {
    if (isMissingError(error)) return { ok: true, stat: null };
    return {
      ok: false,
      reason: `Refused ${label}: cannot inspect ${filePath} (${describeVerificationError(error)}).`,
    };
  }
}

function checkSymlinkSegment(
  root: string,
  target: string,
  label: string,
):
  | { readonly ok: true; readonly hasSymlink: boolean }
  | { readonly ok: false; readonly reason: string } {
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return { ok: true, hasSymlink: false };
  }
  let current = root;
  const rootStat = lstatSafely(current, label);
  if (!rootStat.ok) return rootStat;
  if (rootStat.stat?.isSymbolicLink()) return { ok: true, hasSymlink: true };
  if (rel === "") return { ok: true, hasSymlink: false };
  for (const segment of rel.split(sep).filter((part) => part.length > 0)) {
    current = join(current, segment);
    const stat = lstatSafely(current, label);
    if (!stat.ok) return stat;
    if (stat.stat === null) return { ok: true, hasSymlink: false };
    if (stat.stat.isSymbolicLink()) return { ok: true, hasSymlink: true };
  }
  return { ok: true, hasSymlink: false };
}

function verifyRealDirectory(
  codexHome: string,
  dirPath: string,
  label: string,
  missingMessage: string,
  notDirMessage: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const linkCheck = checkSymlinkSegment(codexHome, dirPath, label);
  if (!linkCheck.ok) return linkCheck;
  if (linkCheck.hasSymlink) {
    return {
      ok: false,
      reason: `Refused ${label}: symlink detected (${dirPath}).`,
    };
  }
  const stat = lstatSafely(dirPath, label);
  if (!stat.ok) return stat;
  if (stat.stat === null) return { ok: false, reason: missingMessage };
  if (stat.stat.isSymbolicLink() || !stat.stat.isDirectory()) {
    return { ok: false, reason: notDirMessage };
  }
  return { ok: true };
}

function isStrictlyInside(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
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
  if (!isStrictlyInside(rootDir, targetPath)) {
    return {
      ok: false,
      reason: `Refused ${label} path: ${targetPath} is outside ${rootDir}.`,
    };
  }
  const rootCheck = verifyRealDirectory(
    codexHome,
    rootDir,
    `${label} root`,
    `Refused ${label} root: missing folder (${rootDir}).`,
    `Refused ${label} root: missing folder (${rootDir}).`,
  );
  if (!rootCheck.ok) return rootCheck;
  const targetCheck = verifyRealDirectory(
    codexHome,
    targetPath,
    `${label} path`,
    `Refused ${label} path: missing folder (${targetPath}).`,
    `Refused ${label} path: not a real directory (${targetPath}).`,
  );
  if (!targetCheck.ok) return targetCheck;
  try {
    const realRoot = realpathSync(rootDir);
    const realTarget = realpathSync(targetPath);
    if (!realTarget.startsWith(`${realRoot}${sep}`)) {
      return {
        ok: false,
        reason: `Refused ${label} path: ${targetPath} resolves outside ${realRoot}.`,
      };
    }
    return { ok: true, realPath: realTarget };
  } catch (error) {
    return {
      ok: false,
      reason: `Refused ${label} path: cannot resolve ${targetPath} (${describeVerificationError(error)}).`,
    };
  }
}

function verifyRegularFileInsideRoot(params: {
  readonly realRoot: string;
  readonly rootAlias?: string | undefined;
  readonly targetPath: string;
  readonly label: string;
  readonly outsideDescription: string;
}):
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly reason: string } {
  const { realRoot, rootAlias, targetPath, label, outsideDescription } = params;
  if (!isAbsolute(targetPath)) {
    return {
      ok: false,
      reason: `Refused ${label}: not absolute (${targetPath}).`,
    };
  }
  if (targetPath.split(sep).includes("..")) {
    return {
      ok: false,
      reason: `Refused ${label}: parent traversal not allowed (${targetPath}).`,
    };
  }
  const matchedRoot = isStrictlyInside(realRoot, targetPath)
    ? realRoot
    : rootAlias !== undefined && isStrictlyInside(rootAlias, targetPath)
      ? rootAlias
      : null;
  if (matchedRoot === null) {
    return {
      ok: false,
      reason: `Refused ${label}: ${targetPath} is outside ${outsideDescription}.`,
    };
  }
  const linkCheck = checkSymlinkSegment(matchedRoot, targetPath, label);
  if (!linkCheck.ok) return linkCheck;
  if (linkCheck.hasSymlink) {
    return {
      ok: false,
      reason: `Refused ${label}: symlink detected (${targetPath}).`,
    };
  }
  const stat = lstatSafely(targetPath, label);
  if (!stat.ok) return stat;
  if (stat.stat === null) {
    return {
      ok: false,
      reason: `Refused ${label}: missing file (${targetPath}).`,
    };
  }
  if (stat.stat.isSymbolicLink() || !stat.stat.isFile()) {
    return {
      ok: false,
      reason: `Refused ${label}: not a regular file (${targetPath}).`,
    };
  }
  try {
    const realTarget = realpathSync(targetPath);
    if (!realTarget.startsWith(`${realRoot}${sep}`)) {
      return {
        ok: false,
        reason: `Refused ${label}: ${targetPath} resolves outside ${outsideDescription}.`,
      };
    }
    return { ok: true, realPath: realTarget };
  } catch (error) {
    return {
      ok: false,
      reason: `Refused ${label}: cannot resolve ${targetPath} (${describeVerificationError(error)}).`,
    };
  }
}

export function verifyConfinedFile(params: {
  readonly codexHome: string;
  readonly rootDir: string;
  readonly targetPath: string;
  readonly label: string;
}):
  | { readonly ok: true; readonly realPath: string }
  | { readonly ok: false; readonly reason: string } {
  const { codexHome, rootDir, targetPath, label } = params;
  const rootCheck = verifyRealDirectory(
    codexHome,
    rootDir,
    `${label} root`,
    `Refused ${label} root: missing folder (${rootDir}).`,
    `Refused ${label} root: not a real directory (${rootDir}).`,
  );
  if (!rootCheck.ok) return rootCheck;
  let realRoot: string;
  try {
    realRoot = realpathSync(rootDir);
  } catch (error) {
    return {
      ok: false,
      reason: `Refused ${label} root: cannot resolve ${rootDir} (${describeVerificationError(error)}).`,
    };
  }
  return verifyRegularFileInsideRoot({
    realRoot,
    rootAlias: rootDir,
    targetPath,
    label: `${label} path`,
    outsideDescription: rootDir,
  });
}

export function verifyHookSourcePath(params: {
  readonly installedRealPath: string;
  readonly installedPath?: string;
  readonly sourcePath: string;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const verified = verifyRegularFileInsideRoot({
    realRoot: params.installedRealPath,
    rootAlias: params.installedPath,
    targetPath: params.sourcePath,
    label: "hook source path",
    outsideDescription: `verified installed copy (${params.installedRealPath})`,
  });
  return verified.ok ? { ok: true } : verified;
}
