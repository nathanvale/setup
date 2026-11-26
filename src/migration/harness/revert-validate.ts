import { dirname, isAbsolute, resolve } from "node:path";
import {
  expandHomePath,
  ownedKeyManifestsForProfile,
  pointersForProfile,
} from "../../install/rules.ts";
import { isStrictlyInside } from "../../shared/ledger-io.ts";
import { loadOwnedKeySpecs } from "../../shared/owned-keys.ts";
import { findLinkedPathInHome } from "../../shared/pointers.ts";
import {
  findStepLedgerDirs,
  inspectRegularFileStatus,
  isRealDirectoryPath,
  ledgerHandleForDir,
  readLedgerFile,
} from "../ledger/store.ts";
import {
  type EntryState,
  type LedgerHandle,
  type LedgerRow,
  statEntryState,
} from "../ledger/types.ts";
import {
  type RevertValidationFailure,
  revertValidationFail,
} from "../split/revert-confinement.ts";

export type HarnessLinkBoundary =
  | "link"
  | "link+tmp"
  | "new-file"
  | "new-file+tmp";

export type HarnessFileBoundary =
  | "file"
  | "file+backup"
  | "file+backup+tmp"
  | "new-file+backup";

export type HarnessRowBoundary =
  | { readonly priorKind: "symlink"; readonly boundary: HarnessLinkBoundary }
  | { readonly priorKind: "file"; readonly boundary: HarnessFileBoundary };

export type ValidatedHarnessCutoverRevert = {
  readonly ok: true;
  readonly handle: LedgerHandle;
  readonly rows: readonly LedgerRow[];
  readonly boundaries: readonly HarnessRowBoundary[];
};

export type HarnessRevertValidationOutcome =
  | ValidatedHarnessCutoverRevert
  | RevertValidationFailure;

function matchesFileEntry(actual: EntryState, expected: EntryState): boolean {
  return (
    actual.kind === "file" &&
    expected.kind === "file" &&
    actual.inode === expected.inode &&
    actual.mode === expected.mode &&
    actual.owner === expected.owner &&
    actual.size === expected.size
  );
}

function loadHarnessCutoverLedger(stateRoot: string):
  | {
      readonly ok: true;
      readonly handle: LedgerHandle;
      readonly rows: readonly LedgerRow[];
    }
  | RevertValidationFailure {
  const dirs = findStepLedgerDirs(stateRoot, "harness-cutover");
  const latestDir = dirs[dirs.length - 1];
  if (latestDir === undefined) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_NO_LEDGER",
      "No harness-cutover ledger exists to revert.",
      stateRoot,
    );
  }
  if (
    !isRealDirectoryPath(dirname(latestDir)) ||
    !isRealDirectoryPath(latestDir)
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The harness-cutover ledger folder is not a real directory.",
      latestDir,
    );
  }
  const handle = ledgerHandleForDir(latestDir);
  const revertedStatus = inspectRegularFileStatus(handle.revertedPath);
  if (revertedStatus === "invalid") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The harness-cutover reverted marker is not a regular file.",
      handle.revertedPath,
    );
  }
  if (revertedStatus === "regular") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_ALREADY_REVERTED",
      "The harness-cutover ledger has already been reverted.",
      handle.dir,
    );
  }
  const rows = readLedgerFile(handle.ledgerPath);
  if (rows === null || rows.length === 0) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The harness-cutover ledger is missing or unreadable.",
      handle.ledgerPath,
    );
  }
  return { ok: true, handle, rows };
}

function allowedHarnessDestinations(
  repoRoot: string,
  home: string,
): ReadonlySet<string> | null {
  const pointers = pointersForProfile("desktop");
  const owned = loadOwnedKeySpecs(
    repoRoot,
    ownedKeyManifestsForProfile("desktop"),
  );
  if (!owned.ok) return null;
  const destinations = new Set<string>();
  for (const entry of pointers) {
    destinations.add(resolve(expandHomePath(entry.destination, home)));
  }
  for (const spec of owned.specs) {
    destinations.add(resolve(expandHomePath(spec.file, home)));
  }
  return destinations;
}

type LinkSnapshot = {
  readonly isOrigLink: boolean;
  readonly isNewFile: boolean;
  readonly isTmpMissing: boolean;
  readonly isTmpFile: boolean;
  readonly isTmpOrigLink: boolean;
};

function snapshotLinkState(row: LedgerRow, origTarget: string): LinkSnapshot {
  const dest = statEntryState(row.destination);
  const tmp = statEntryState(`${row.destination}.setup-tmp`);
  return {
    isOrigLink: dest.kind === "symlink" && dest.linkTarget === origTarget,
    isNewFile:
      dest.kind === "file" &&
      (row.after.kind === "file" ? matchesFileEntry(dest, row.after) : true),
    isTmpMissing: tmp.kind === "missing",
    isTmpFile: tmp.kind === "file",
    isTmpOrigLink: tmp.kind === "symlink" && tmp.linkTarget === origTarget,
  };
}

function classifyActiveLinkBoundary(
  snap: LinkSnapshot,
  allowRevertTmp: boolean,
): HarnessLinkBoundary | null {
  if (snap.isOrigLink && snap.isTmpMissing) return "link";
  if (snap.isOrigLink && snap.isTmpFile) return "link+tmp";
  if (snap.isNewFile && snap.isTmpMissing) return "new-file";
  if (allowRevertTmp && snap.isNewFile && snap.isTmpOrigLink) {
    return "new-file+tmp";
  }
  return null;
}

function resolveLinkBoundaryForState(
  state: LedgerRow["state"],
  snap: LinkSnapshot,
): HarnessLinkBoundary | null {
  if (state === "planned" || state === "reverted") {
    return snap.isOrigLink && snap.isTmpMissing ? "link" : null;
  }
  if (state === "done") {
    return snap.isNewFile && snap.isTmpMissing ? "new-file" : null;
  }
  return classifyActiveLinkBoundary(snap, state === "reverting");
}

function detectLinkBoundary(
  row: LedgerRow,
): HarnessLinkBoundary | RevertValidationFailure {
  const origTarget = row.before.linkTarget;
  if (origTarget === null || origTarget.length === 0) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "Prior-link row is missing before.linkTarget.",
      row.destination,
    );
  }
  if (row.state === "done" && row.after.kind !== "file") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "Completed row is missing after file metadata.",
      row.destination,
    );
  }
  const snap = snapshotLinkState(row, origTarget);
  const boundary = resolveLinkBoundaryForState(row.state, snap);
  return (
    boundary ??
    revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      `Destination changed outside valid revert boundaries: ${row.destination}`,
      row.destination,
    )
  );
}

type FileSnapshot = {
  readonly isOrigFile: boolean;
  readonly isBackupOrig: boolean;
  readonly isBackupMissing: boolean;
  readonly isTmpMissing: boolean;
  readonly isTmpFile: boolean;
  readonly isNewFile: boolean;
};

function snapshotFileState(row: LedgerRow, backupPath: string): FileSnapshot {
  const dest = statEntryState(row.destination);
  const backup = statEntryState(backupPath);
  const tmp = statEntryState(`${row.destination}.setup-tmp`);
  return {
    isOrigFile: matchesFileEntry(dest, row.before),
    isBackupOrig: matchesFileEntry(backup, row.before),
    isBackupMissing: backup.kind === "missing",
    isTmpMissing: tmp.kind === "missing",
    isTmpFile: tmp.kind === "file",
    isNewFile:
      dest.kind === "file" &&
      (row.after.kind === "file"
        ? matchesFileEntry(dest, row.after)
        : dest.inode !== row.before.inode),
  };
}

function classifyActiveFileBoundary(
  snap: FileSnapshot,
): HarnessFileBoundary | null {
  if (snap.isOrigFile && snap.isBackupMissing && snap.isTmpMissing) {
    return "file";
  }
  if (snap.isOrigFile && snap.isBackupOrig && snap.isTmpMissing) {
    return "file+backup";
  }
  if (snap.isOrigFile && snap.isBackupOrig && snap.isTmpFile) {
    return "file+backup+tmp";
  }
  if (snap.isNewFile && snap.isBackupOrig && snap.isTmpMissing) {
    return "new-file+backup";
  }
  return null;
}

function resolveValidBackupPath(
  backupPath: string | null | undefined,
  ledgerDir: string,
): string | null {
  if (
    typeof backupPath !== "string" ||
    !isAbsolute(backupPath) ||
    resolve(backupPath) !== backupPath ||
    !isStrictlyInside(backupPath, ledgerDir)
  ) {
    return null;
  }
  return backupPath;
}

function resolveFileBoundaryForState(
  state: LedgerRow["state"],
  snap: FileSnapshot,
): HarnessFileBoundary | null {
  if (state === "planned" || state === "reverted") {
    return snap.isOrigFile && snap.isBackupMissing && snap.isTmpMissing
      ? "file"
      : null;
  }
  if (state === "done") {
    return snap.isNewFile && snap.isBackupOrig && snap.isTmpMissing
      ? "new-file+backup"
      : null;
  }
  return classifyActiveFileBoundary(snap);
}

function detectFileBoundary(
  row: LedgerRow,
  ledgerDir: string,
): HarnessFileBoundary | RevertValidationFailure {
  const backupPath = resolveValidBackupPath(row.before.sourcePath, ledgerDir);
  if (backupPath === null) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "Prior-file row has an invalid or unconfined backup path.",
      row.destination,
    );
  }
  if (row.state === "done" && row.after.kind !== "file") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "Completed row is missing after file metadata.",
      row.destination,
    );
  }
  const snap = snapshotFileState(row, backupPath);
  const boundary = resolveFileBoundaryForState(row.state, snap);
  return (
    boundary ??
    revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      `Destination changed outside valid revert boundaries: ${row.destination}`,
      row.destination,
    )
  );
}

function validateHarnessRow(
  row: LedgerRow,
  home: string,
  ledgerDir: string,
  allowed: ReadonlySet<string>,
): HarnessRowBoundary | RevertValidationFailure {
  if (row.step !== "harness-cutover" || row.action !== "file") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Unexpected harness-cutover ledger row: ${row.step}/${row.action}`,
      row.destination,
    );
  }
  if (
    !isAbsolute(row.destination) ||
    resolve(row.destination) !== row.destination ||
    !allowed.has(row.destination)
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Ledger destination is not a known harness destination: ${row.destination}`,
      row.destination,
    );
  }
  const parentDir = dirname(row.destination);
  if (
    findLinkedPathInHome(parentDir, home) !== null ||
    !isRealDirectoryPath(parentDir)
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      `Harness destination ancestor is missing or symlinked: ${parentDir}`,
      parentDir,
    );
  }
  if (row.before.kind === "symlink") {
    const boundary = detectLinkBoundary(row);
    if (typeof boundary !== "string") return boundary;
    return { priorKind: "symlink", boundary };
  }
  if (row.before.kind === "file") {
    const boundary = detectFileBoundary(row, ledgerDir);
    if (typeof boundary !== "string") return boundary;
    return { priorKind: "file", boundary };
  }
  return revertValidationFail(
    "DOMAIN_MIGRATION_LEDGER_INVALID",
    `Unsupported prior entry kind in harness-cutover ledger: ${row.before.kind}`,
    row.destination,
  );
}

export function validateHarnessCutoverRevert(
  repoRoot: string,
  home: string,
  stateRoot: string,
): HarnessRevertValidationOutcome {
  const loaded = loadHarnessCutoverLedger(stateRoot);
  if (!loaded.ok) return loaded;

  const allowed = allowedHarnessDestinations(repoRoot, home);
  if (allowed === null) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "Owned-key manifests could not be loaded for revert validation.",
      repoRoot,
    );
  }

  const boundaries: HarnessRowBoundary[] = [];
  for (const row of loaded.rows) {
    const result = validateHarnessRow(row, home, loaded.handle.dir, allowed);
    if ("ok" in result) return result;
    boundaries.push(result);
  }

  return {
    ok: true,
    handle: loaded.handle,
    rows: loaded.rows,
    boundaries,
  };
}
