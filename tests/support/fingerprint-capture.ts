import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const secretPathPattern =
  /(^|\/)(\.env[^/]*|op|hosts\.yml|gcloud|.*\.keychain(-db)?)(\/|$)/;

export type FingerprintEntryKind =
  | "file"
  | "directory"
  | "symlink"
  | "fifo"
  | "socket"
  | "block-device"
  | "character-device"
  | "other";

export type FingerprintEntry = {
  readonly path: string;
  readonly type: FingerprintEntryKind;
  readonly mode: number;
  readonly owner: string;
  readonly inode: string;
  readonly size: string;
  readonly linkTarget: string | null;
  readonly secret: boolean;
  readonly unreadable: boolean;
  readonly sha256: string | null;
  readonly mtimeNs: string | null;
  readonly ctimeNs: string | null;
};

export type Fingerprint = {
  readonly root: string;
  readonly entries: ReadonlyMap<string, FingerprintEntry>;
};

export function compareCodePoints(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function entryKindFromStat(stat: BigIntStats): FingerprintEntryKind {
  if (stat.isFile()) return "file";
  if (stat.isDirectory()) return "directory";
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isFIFO()) return "fifo";
  if (stat.isSocket()) return "socket";
  if (stat.isBlockDevice()) return "block-device";
  if (stat.isCharacterDevice()) return "character-device";
  return "other";
}

function resolveWithoutOpeningLeaf(targetPath: string): string {
  const parent = dirname(targetPath);
  const name = basename(targetPath);
  try {
    return join(realpathSync.native(parent), name);
  } catch {
    return targetPath;
  }
}

const maxSymlinkHops = 40;

function resolvePathSafely(
  fullPath: string,
  linkTarget: string | null,
): string {
  let current = resolveWithoutOpeningLeaf(fullPath);
  let target = linkTarget;
  for (let hop = 0; hop < maxSymlinkHops && target !== null; hop += 1) {
    current = resolveWithoutOpeningLeaf(resolve(dirname(current), target));
    try {
      const stat = lstatSync(current);
      target = stat.isSymbolicLink() ? readlinkSync(current) : null;
    } catch {
      target = null;
    }
  }
  return current;
}

function isSecretEntryPath(
  relativePath: string,
  fullPath: string,
  linkTarget: string | null,
): boolean {
  if (
    secretPathPattern.test(relativePath) ||
    secretPathPattern.test(fullPath)
  ) {
    return true;
  }
  return secretPathPattern.test(resolvePathSafely(fullPath, linkTarget));
}

function hashFile(fullPath: string): string {
  return createHash("sha256").update(readFileSync(fullPath)).digest("hex");
}

export function hashFilePrefix(fullPath: string, byteLength: number): string {
  const buffer = Buffer.alloc(byteLength);
  const descriptor = openSync(fullPath, "r");
  try {
    let offset = 0;
    while (offset < byteLength) {
      const bytesRead = readSync(
        descriptor,
        buffer,
        offset,
        byteLength - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return createHash("sha256")
      .update(buffer.subarray(0, offset))
      .digest("hex");
  } finally {
    closeSync(descriptor);
  }
}

function isPermissionError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code: unknown = Object.hasOwn(error, "code")
    ? Reflect.get(error, "code")
    : undefined;
  return code === "EACCES" || code === "EPERM";
}

function readEntry(fullPath: string, relativePath: string): FingerprintEntry {
  const stat = lstatSync(fullPath, { bigint: true });
  const type = entryKindFromStat(stat);
  const linkTarget = type === "symlink" ? readlinkSync(fullPath) : null;
  const secret = isSecretEntryPath(relativePath, fullPath, linkTarget);
  const mode = Number(stat.mode & 0o7777n);
  const unreadable = type === "directory" && secret && (mode & 0o500) !== 0o500;
  const sha256 = type === "file" && !secret ? hashFile(fullPath) : null;
  const recordTimes = secret || unreadable;
  return {
    path: relativePath,
    type,
    mode,
    owner: `${stat.uid}:${stat.gid}`,
    inode: stat.ino.toString(),
    size: stat.size.toString(),
    linkTarget,
    secret,
    unreadable,
    sha256,
    mtimeNs: recordTimes ? stat.mtimeNs.toString() : null,
    ctimeNs: recordTimes ? stat.ctimeNs.toString() : null,
  };
}

function markEntryUnreadable(
  entries: Map<string, FingerprintEntry>,
  relativePath: string,
  fullPath: string,
  entry: FingerprintEntry,
): void {
  const stat = lstatSync(fullPath, { bigint: true });
  entries.set(relativePath, {
    ...entry,
    unreadable: true,
    mtimeNs: entry.mtimeNs ?? stat.mtimeNs.toString(),
    ctimeNs: entry.ctimeNs ?? stat.ctimeNs.toString(),
  });
}

function collectDirectory(
  root: string,
  relativeDir: string,
  entries: Map<string, FingerprintEntry>,
): void {
  const currentDir = relativeDir === "" ? root : join(root, relativeDir);
  const names = readdirSync(currentDir).sort(compareCodePoints);
  for (const name of names) {
    const relativePath = relativeDir === "" ? name : `${relativeDir}/${name}`;
    const fullPath = join(root, relativePath);
    const entry = readEntry(fullPath, relativePath);
    entries.set(relativePath, entry);
    if (entry.type === "directory" && !entry.unreadable) {
      try {
        collectDirectory(root, relativePath, entries);
      } catch (error) {
        if (!isPermissionError(error)) throw error;
        markEntryUnreadable(entries, relativePath, fullPath, entry);
      }
    }
  }
}

export function captureFingerprint(root: string): Fingerprint {
  const entries = new Map<string, FingerprintEntry>();
  collectDirectory(root, "", entries);
  return { root, entries };
}
