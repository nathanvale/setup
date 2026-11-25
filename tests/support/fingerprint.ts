import { dirname, isAbsolute, join, relative } from "node:path";
import {
  captureFingerprint,
  compareCodePoints,
  type Fingerprint,
  type FingerprintEntry,
  hashFilePrefix,
  secretPathPattern,
} from "./fingerprint-capture.ts";

export { captureFingerprint, secretPathPattern, type Fingerprint };

export type FingerprintDifferenceField =
  | "entry"
  | "type"
  | "mode"
  | "owner"
  | "inode"
  | "size"
  | "linkTarget"
  | "unreadable"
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
  if (after.secret || before?.secret === true) return false;
  if (before === undefined) return true;
  if (
    before.type !== "file" ||
    before.mode !== after.mode ||
    before.owner !== after.owner ||
    before.inode !== after.inode ||
    before.sha256 === null ||
    after.sha256 === null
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

function isSecretPathInSnapshots(
  before: Fingerprint,
  after: Fingerprint,
  path: string,
): boolean {
  return (
    before.entries.get(path)?.secret === true ||
    after.entries.get(path)?.secret === true
  );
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
  if (
    scanLogPath !== null &&
    !isSecretPathInSnapshots(before, after, scanLogPath)
  ) {
    addParentIfPresenceChanged(scanLogPath);
  }
  addParentIfPresenceChanged(ledgerFolder);
  return parents;
}

function allowsInodeChangeAfterRevert(
  before: FingerprintEntry,
  after: FingerprintEntry,
): boolean {
  return (
    before.type === after.type &&
    (before.type === "file" || before.type === "symlink")
  );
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
  if (before.unreadable || after.unreadable) {
    differences.push({
      path: before.path,
      field: "unreadable",
      before: before.unreadable ? "unreadable" : "readable",
      after: after.unreadable ? "unreadable" : "readable",
    });
  }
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
  if (!(afterRevert && allowsInodeChangeAfterRevert(before, after))) {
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
