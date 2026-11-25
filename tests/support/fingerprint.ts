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
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from "node:path";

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
  readonly sha256: string | null;
  readonly mtimeNs: string | null;
  readonly ctimeNs: string | null;
};

export type Fingerprint = {
  readonly root: string;
  readonly entries: ReadonlyMap<string, FingerprintEntry>;
};

export type FingerprintDifferenceField =
  | "entry"
  | "type"
  | "mode"
  | "owner"
  | "inode"
  | "size"
  | "linkTarget"
  | "sha256"
  | "mtimeNs"
  | "ctimeNs";

export type FingerprintDifference = {
  readonly path: string;
  readonly field: FingerprintDifferenceField;
  readonly before: string | null;
  readonly after: string | null;
};

export type FingerprintComparison = {
  readonly equal: boolean;
  readonly differences: readonly FingerprintDifference[];
};

export type FingerprintCompareOptions = {
  readonly allowScanLogAppend?: string;
  readonly allowLedgerFolder?: string;
  readonly afterRevert?: boolean;
};

function compareCodePoints(left: string, right: string): number {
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

function hashFilePrefix(fullPath: string, byteLength: number): string {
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

function readEntry(fullPath: string, relativePath: string): FingerprintEntry {
  const stat = lstatSync(fullPath, { bigint: true });
  const type = entryKindFromStat(stat);
  const linkTarget = type === "symlink" ? readlinkSync(fullPath) : null;
  const secret = isSecretEntryPath(relativePath, fullPath, linkTarget);
  const sha256 = type === "file" && !secret ? hashFile(fullPath) : null;
  return {
    path: relativePath,
    type,
    mode: Number(stat.mode & 0o7777n),
    owner: `${stat.uid}:${stat.gid}`,
    inode: stat.ino.toString(),
    size: stat.size.toString(),
    linkTarget,
    secret,
    sha256,
    mtimeNs: secret ? stat.mtimeNs.toString() : null,
    ctimeNs: secret ? stat.ctimeNs.toString() : null,
  };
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
    if (
      entry.type === "directory" &&
      (!entry.secret || (entry.mode & 0o400) !== 0)
    ) {
      collectDirectory(root, relativePath, entries);
    }
  }
}

export function captureFingerprint(root: string): Fingerprint {
  const entries = new Map<string, FingerprintEntry>();
  collectDirectory(root, "", entries);
  return { root, entries };
}

function normalizeOptionPath(root: string, optionPath: string): string {
  const rel = isAbsolute(optionPath) ? relative(root, optionPath) : optionPath;
  return rel.replace(/^\.\//, "").replace(/\/+$/, "");
}

function isInsideFolder(entryPath: string, folderPath: string): boolean {
  return entryPath === folderPath || entryPath.startsWith(`${folderPath}/`);
}

function isScanLogAppendValid(
  before: FingerprintEntry | undefined,
  after: FingerprintEntry | undefined,
  afterRoot: string,
): boolean {
  if (after === undefined || after.type !== "file") return false;
  if (before === undefined) return true;
  if (
    before.type !== "file" ||
    before.mode !== after.mode ||
    before.owner !== after.owner
  ) {
    return false;
  }
  const beforeSize = BigInt(before.size);
  const afterSize = BigInt(after.size);
  if (afterSize < beforeSize) return false;
  if (afterSize === beforeSize) return before.sha256 === after.sha256;
  const prefixHash = hashFilePrefix(
    join(afterRoot, after.path),
    Number(beforeSize),
  );
  return prefixHash === before.sha256;
}

function collectAllowedParentSizeDirs(
  before: Fingerprint,
  after: Fingerprint,
  scanLogPath: string | null,
  ledgerFolder: string | null,
): ReadonlySet<string> {
  const parents = new Set<string>();
  const addParentIfPresenceChanged = (target: string | null): void => {
    if (target === null) return;
    const existedBefore = before.entries.has(target);
    const existsAfter = after.entries.has(target);
    if (existedBefore === existsAfter) return;
    const parent = dirname(target);
    if (parent !== ".") parents.add(parent);
  };
  addParentIfPresenceChanged(scanLogPath);
  addParentIfPresenceChanged(ledgerFolder);
  return parents;
}

function pushIfDifferent(
  differences: FingerprintDifference[],
  path: string,
  field: FingerprintDifferenceField,
  before: string | null,
  after: string | null,
): void {
  if (before !== after) {
    differences.push({ path, field, before, after });
  }
}

function compareEntries(
  before: FingerprintEntry,
  after: FingerprintEntry,
  differences: FingerprintDifference[],
  afterRevert: boolean,
  ignoreDirSize: boolean,
): void {
  const isSecret = before.secret || after.secret;
  pushIfDifferent(differences, before.path, "type", before.type, after.type);
  pushIfDifferent(
    differences,
    before.path,
    "mode",
    before.mode.toString(8),
    after.mode.toString(8),
  );
  if (afterRevert && isSecret) {
    pushIfDifferent(differences, before.path, "size", before.size, after.size);
    return;
  }
  pushIfDifferent(differences, before.path, "owner", before.owner, after.owner);
  if (!afterRevert) {
    pushIfDifferent(
      differences,
      before.path,
      "inode",
      before.inode,
      after.inode,
    );
  }
  if (
    !(
      ignoreDirSize &&
      before.type === "directory" &&
      after.type === "directory"
    )
  ) {
    pushIfDifferent(differences, before.path, "size", before.size, after.size);
  }
  pushIfDifferent(
    differences,
    before.path,
    "linkTarget",
    before.linkTarget,
    after.linkTarget,
  );
  pushIfDifferent(
    differences,
    before.path,
    "sha256",
    before.sha256,
    after.sha256,
  );
  if (isSecret) {
    pushIfDifferent(
      differences,
      before.path,
      "mtimeNs",
      before.mtimeNs,
      after.mtimeNs,
    );
    pushIfDifferent(
      differences,
      before.path,
      "ctimeNs",
      before.ctimeNs,
      after.ctimeNs,
    );
  }
}

type NormalizedCompareContext = {
  readonly afterRoot: string;
  readonly scanLogPath: string | null;
  readonly ledgerFolder: string | null;
  readonly afterRevert: boolean;
  readonly allowedSizeDirs: ReadonlySet<string>;
};

function comparePath(
  path: string,
  beforeEntry: FingerprintEntry | undefined,
  afterEntry: FingerprintEntry | undefined,
  context: NormalizedCompareContext,
  differences: FingerprintDifference[],
): void {
  if (
    context.ledgerFolder !== null &&
    isInsideFolder(path, context.ledgerFolder)
  ) {
    return;
  }
  if (
    context.scanLogPath !== null &&
    path === context.scanLogPath &&
    isScanLogAppendValid(beforeEntry, afterEntry, context.afterRoot)
  ) {
    return;
  }
  if (beforeEntry === undefined && afterEntry !== undefined) {
    differences.push({
      path,
      field: "entry",
      before: null,
      after: afterEntry.type,
    });
    return;
  }
  if (beforeEntry !== undefined && afterEntry === undefined) {
    differences.push({
      path,
      field: "entry",
      before: beforeEntry.type,
      after: null,
    });
    return;
  }
  if (beforeEntry !== undefined && afterEntry !== undefined) {
    compareEntries(
      beforeEntry,
      afterEntry,
      differences,
      context.afterRevert,
      context.allowedSizeDirs.has(path),
    );
  }
}

export function compareFingerprints(
  before: Fingerprint,
  after: Fingerprint,
  options: FingerprintCompareOptions = {},
): FingerprintComparison {
  const scanLogPath =
    options.allowScanLogAppend === undefined
      ? null
      : normalizeOptionPath(after.root, options.allowScanLogAppend);
  const ledgerFolder =
    options.allowLedgerFolder === undefined
      ? null
      : normalizeOptionPath(after.root, options.allowLedgerFolder);
  const context: NormalizedCompareContext = {
    afterRoot: after.root,
    scanLogPath,
    ledgerFolder,
    afterRevert: options.afterRevert === true,
    allowedSizeDirs: collectAllowedParentSizeDirs(
      before,
      after,
      scanLogPath,
      ledgerFolder,
    ),
  };

  const allPaths = Array.from(
    new Set([...before.entries.keys(), ...after.entries.keys()]),
  ).sort(compareCodePoints);
  const differences: FingerprintDifference[] = [];

  for (const path of allPaths) {
    comparePath(
      path,
      before.entries.get(path),
      after.entries.get(path),
      context,
      differences,
    );
  }

  return { equal: differences.length === 0, differences };
}
