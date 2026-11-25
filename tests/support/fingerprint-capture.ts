import { createHash } from "node:crypto";
import {
  type BigIntStats,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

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

const maxSymlinkHops = 40;
const capturedFileBytes = new WeakMap<FingerprintEntry, Buffer>();

function pushPathComponents(stack: string[], pathValue: string): void {
  const parts = pathValue.split("/");
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part !== undefined && part.length > 0) {
      stack.push(part);
    }
  }
}

function resolvePathSafely(fullPath: string): string {
  const absoluteStart = isAbsolute(fullPath)
    ? fullPath
    : `${process.cwd()}/${fullPath}`;
  const resolvedParts: string[] = [];
  const pending: string[] = [];
  pushPathComponents(pending, absoluteStart);
  let hops = 0;

  while (pending.length > 0) {
    const part = pending.pop();
    if (part === undefined || part === ".") continue;
    if (part === "..") {
      resolvedParts.pop();
      continue;
    }
    const candidate = `/${[...resolvedParts, part].join("/")}`;
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink() && hops < maxSymlinkHops) {
        hops += 1;
        const target = readlinkSync(candidate);
        if (target.startsWith("/")) {
          resolvedParts.length = 0;
        }
        pushPathComponents(pending, target);
        continue;
      }
    } catch {
      resolvedParts.push(part);
      continue;
    }
    resolvedParts.push(part);
  }

  return `/${resolvedParts.join("/")}`;
}

function isSecretEntryPath(relativePath: string, fullPath: string): boolean {
  if (
    secretPathPattern.test(relativePath) ||
    secretPathPattern.test(fullPath)
  ) {
    return true;
  }
  return secretPathPattern.test(resolvePathSafely(fullPath));
}

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function hashCapturedPrefix(
  entry: FingerprintEntry,
  byteLength: number,
): string | null {
  const content = capturedFileBytes.get(entry);
  if (content === undefined) return null;
  if (
    !Number.isSafeInteger(byteLength) ||
    byteLength < 0 ||
    byteLength > content.byteLength
  ) {
    return null;
  }
  return hashBytes(content.subarray(0, byteLength));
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
  const linkTarget =
    type === "symlink"
      ? readlinkSync(fullPath, "buffer").toString("hex")
      : null;
  const secret = isSecretEntryPath(relativePath, fullPath);
  const mode = Number(stat.mode & 0o7777n);
  const unreadable = type === "directory" && secret && (mode & 0o500) !== 0o500;
  const content = type === "file" && !secret ? readFileSync(fullPath) : null;
  const sha256 = content === null ? null : hashBytes(content);
  const recordTimes = secret || unreadable;
  const entry: FingerprintEntry = {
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
  if (content !== null) {
    capturedFileBytes.set(entry, content);
  }
  return entry;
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

function hasParentTraversalComponent(root: string): boolean {
  return root.split(/[\\/]/).includes("..");
}

export function captureFingerprint(root: string): Fingerprint {
  if (hasParentTraversalComponent(root)) {
    throw new Error(
      "capture root contains ..; pass a resolved root, for example from realpathSync.native",
    );
  }
  const entries = new Map<string, FingerprintEntry>();
  collectDirectory(root, "", entries);
  return { root, entries };
}
