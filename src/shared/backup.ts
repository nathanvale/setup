import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { expandHomePath, type LinkEntry } from "../install/rules.ts";
import { backupDirPrefix, resolveSafeBackupsRoot } from "./backup-root.ts";
import {
  defaultLedgerFs,
  type EntryState,
  ensureDirectoryDurable,
  fsErrorCode,
  fsyncDirectory,
  inspectRegularFileStatus,
  isMissingFsError,
  isStrictlyInside,
  type LedgerRowState,
  parseLedgerRowBase,
  readJsonlLedgerRows,
  statEntryState,
  writeAllBytes,
  writeFileDurable0600,
} from "./ledger-io.ts";

export type BackupCandidate = {
  readonly destination: string;
  readonly templateDestination: string;
  readonly source: string;
  readonly expectedSource: string;
  readonly homeRelativePath: string;
};

export type BackupProgressStage = "after-planned" | "after-move" | "after-done";

export type BackupProgressEvent = {
  readonly stage: BackupProgressStage;
  readonly runDir: string;
  readonly destination: string;
  readonly backupPath: string;
};

export type BackupProgressHook = (
  event: BackupProgressEvent,
) => void | Promise<void>;

export type BackupLedgerRow = {
  readonly step: "install-backup";
  readonly action: "move";
  readonly destination: string;
  readonly before: EntryState;
  readonly after: EntryState;
  readonly state: LedgerRowState;
};

export type BackupFileSummary = {
  readonly destination: string;
  readonly backupPath: string;
};

export type BackupRunResult = {
  readonly runDir: string;
  readonly ledgerPath: string;
  readonly files: readonly BackupFileSummary[];
};

export type DestinationAncestorsCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

function checkAncestorDirectory(dirPath: string): string | null {
  try {
    const stat = lstatSync(dirPath);
    if (stat.isSymbolicLink()) {
      return "An ancestor directory between HOME and destination is a symlink.";
    }
    if (!stat.isDirectory()) {
      return "An ancestor path between HOME and destination is not a real directory.";
    }
    return null;
  } catch (error) {
    if (isMissingFsError(error)) {
      return "An ancestor directory between HOME and destination is missing.";
    }
    throw error;
  }
}

export function validateDestinationAncestorsInHome(
  destination: string,
  home: string,
): DestinationAncestorsCheck {
  const resolvedHome = resolve(home);
  const resolvedDest = resolve(destination);
  if (!isStrictlyInside(resolvedDest, resolvedHome)) {
    return { ok: false, reason: "Destination resolves outside HOME." };
  }
  const parentDir = dirname(resolvedDest);
  if (parentDir === resolvedHome) return { ok: true };
  const relParent = relative(resolvedHome, parentDir);
  let current = resolvedHome;
  for (const segment of relParent
    .split(sep)
    .filter((part) => part.length > 0)) {
    current = join(current, segment);
    const reason = checkAncestorDirectory(current);
    if (reason !== null) {
      return { ok: false, reason };
    }
  }
  return { ok: true };
}

export function findBackupableLinkConflicts(
  entries: readonly LinkEntry[],
  home: string,
  repoRoot: string,
): {
  readonly regularFiles: readonly BackupCandidate[];
  readonly nonRegularPaths: readonly string[];
} {
  const resolvedHome = resolve(home);
  const regularFiles: BackupCandidate[] = [];
  const nonRegularPaths: string[] = [];
  for (const entry of entries) {
    const destination = expandHomePath(entry.destination, home);
    try {
      const stat = lstatSync(destination);
      if (stat.isSymbolicLink()) continue;
      const resolvedDest = resolve(destination);
      if (
        stat.isFile() &&
        validateDestinationAncestorsInHome(destination, home).ok
      ) {
        regularFiles.push({
          destination,
          templateDestination: entry.destination,
          source: entry.source,
          expectedSource: join(repoRoot, entry.source),
          homeRelativePath: relative(resolvedHome, resolvedDest),
        });
      } else {
        nonRegularPaths.push(destination);
      }
    } catch (error) {
      if (!isMissingFsError(error)) throw error;
    }
  }
  return { regularFiles, nonRegularPaths };
}

function parseBackupLedgerRow(raw: unknown): BackupLedgerRow | null {
  const base = parseLedgerRowBase(raw);
  if (base === null) return null;
  if (base.step !== "install-backup" || base.action !== "move") return null;
  return {
    step: "install-backup",
    action: "move",
    destination: base.destination,
    before: base.before,
    after: base.after,
    state: base.state,
  };
}

export function readBackupLedgerFile(
  ledgerPath: string,
): readonly BackupLedgerRow[] | null {
  return readJsonlLedgerRows(ledgerPath, parseBackupLedgerRow);
}

export function writeBackupLedgerRows(
  ledgerPath: string,
  rows: readonly BackupLedgerRow[],
): void {
  const content = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileDurable0600(ledgerPath, content);
}

function findUnfinishedBackupRun(runDirs: readonly string[]): {
  readonly runDir: string;
  readonly ledgerPath: string;
  readonly rows: BackupLedgerRow[];
} | null {
  for (const runDir of runDirs) {
    if (existsSync(join(runDir, "restored.json"))) continue;
    const ledgerPath = join(runDir, "ledger.jsonl");
    const rows = readBackupLedgerFile(ledgerPath);
    if (rows === null) continue;
    if (rows.some((row) => row.state !== "done")) {
      return { runDir, ledgerPath, rows: [...rows] };
    }
  }
  return null;
}

export function hasUnfinishedBackupRun(
  home: string,
  xdgDataHome?: string,
): boolean {
  const resolved = resolveSafeBackupsRoot(home, xdgDataHome);
  if (!resolved.ok) {
    throw new Error(
      `Refused: backup path ${resolved.linkedPath} is unsafe (${resolved.reason})`,
    );
  }
  return findUnfinishedBackupRun(resolved.runDirs) !== null;
}

export function allBackupRowsDone(ledgerPath: string): boolean {
  const rows = readBackupLedgerFile(ledgerPath);
  return rows !== null && rows.every((row) => row.state === "done");
}

function createBackupRunDir(backupsRoot: string): string {
  ensureDirectoryDurable(backupsRoot, 0o700);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = randomBytes(4).toString("hex");
  const runDir = join(backupsRoot, `${backupDirPrefix}${stamp}-${suffix}`);
  mkdirSync(runDir, { recursive: false, mode: 0o700 });
  chmodSync(runDir, 0o700);
  fsyncDirectory(runDir);
  fsyncDirectory(backupsRoot);
  return runDir;
}

function buildPlannedBackupRow(
  candidate: BackupCandidate,
  runDir: string,
): BackupLedgerRow {
  const backupPath = join(runDir, candidate.homeRelativePath);
  return {
    step: "install-backup",
    action: "move",
    destination: candidate.destination,
    before: statEntryState(candidate.destination),
    after: {
      kind: "symlink",
      linkTarget: candidate.expectedSource,
      mode: null,
      owner: null,
      inode: null,
      size: null,
      loaded: false,
      sourcePath: backupPath,
    },
    state: "planned",
  };
}

function copyVerifyAndRemove(
  sourcePath: string,
  targetPath: string,
  mode: number,
  atime: Date,
  mtime: Date,
): void {
  const sourceBytes = readFileSync(sourcePath);
  const tempPath = `${targetPath}.setup-move-tmp`;
  const fd = openSync(tempPath, "w", mode);
  try {
    writeAllBytes(fd, sourceBytes, tempPath, defaultLedgerFs);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tempPath, mode);
  utimesSync(tempPath, atime, mtime);
  const copiedBytes = readFileSync(tempPath);
  if (!copiedBytes.equals(sourceBytes)) {
    unlinkSync(tempPath);
    throw new Error(`Backup copy verification failed for ${sourcePath}.`);
  }
  renameSync(tempPath, targetPath);
  fsyncDirectory(dirname(targetPath));
  unlinkSync(sourcePath);
  fsyncDirectory(dirname(sourcePath));
}

export function moveRegularFileDurable(
  sourcePath: string,
  targetPath: string,
  explicitMode: number | null,
): void {
  const sourceStat = lstatSync(sourcePath);
  const mode = explicitMode ?? sourceStat.mode & 0o7777;
  ensureDirectoryDurable(dirname(targetPath), 0o700);
  try {
    renameSync(sourcePath, targetPath);
    if (explicitMode !== null) {
      chmodSync(targetPath, explicitMode);
    }
    fsyncDirectory(dirname(targetPath));
    fsyncDirectory(dirname(sourcePath));
  } catch (error) {
    if (fsErrorCode(error) !== "EXDEV") throw error;
    copyVerifyAndRemove(
      sourcePath,
      targetPath,
      mode,
      sourceStat.atime,
      sourceStat.mtime,
    );
  }
}

function settleRowMove(
  row: BackupLedgerRow,
  backupPath: string,
  home: string,
): void {
  const ancestors = validateDestinationAncestorsInHome(row.destination, home);
  if (!ancestors.ok) {
    throw new Error(
      `Backup refused for ${row.destination}: ${ancestors.reason}`,
    );
  }
  const destStatus = inspectRegularFileStatus(row.destination);
  const backupStatus = inspectRegularFileStatus(backupPath);
  if (destStatus === "regular" && backupStatus === "missing") {
    moveRegularFileDurable(row.destination, backupPath, null);
    return;
  }
  if (backupStatus === "regular" && destStatus !== "regular") {
    return;
  }
  if (destStatus === "regular" && backupStatus === "regular") {
    const destBytes = readFileSync(row.destination);
    const backupBytes = readFileSync(backupPath);
    if (!destBytes.equals(backupBytes)) {
      throw new Error(
        `Backup recovery conflict: ${row.destination} and ${backupPath} both exist with different bytes.`,
      );
    }
    unlinkSync(row.destination);
    fsyncDirectory(dirname(row.destination));
    return;
  }
  throw new Error(
    `Backup recovery failed: neither ${row.destination} nor ${backupPath} holds a regular file.`,
  );
}

function appendMissingCandidates(
  rows: BackupLedgerRow[],
  candidates: readonly BackupCandidate[],
  runDir: string,
): boolean {
  const existing = new Set(rows.map((row) => row.destination));
  let added = false;
  for (const candidate of candidates) {
    if (existing.has(candidate.destination)) continue;
    rows.push(buildPlannedBackupRow(candidate, runDir));
    added = true;
  }
  return added;
}

async function processBackupRow(params: {
  readonly rows: BackupLedgerRow[];
  readonly index: number;
  readonly home: string;
  readonly runDir: string;
  readonly ledgerPath: string;
  readonly onBackupProgress?: BackupProgressHook;
}): Promise<BackupFileSummary> {
  const row = params.rows[params.index];
  if (row === undefined) {
    throw new Error("Backup ledger row index out of range.");
  }
  const backupPath = row.after.sourcePath;
  if (typeof backupPath !== "string" || backupPath.length === 0) {
    throw new Error(
      `Backup ledger row missing backup path: ${row.destination}`,
    );
  }
  if (row.state === "done") {
    return { destination: row.destination, backupPath };
  }
  await params.onBackupProgress?.({
    stage: "after-planned",
    runDir: params.runDir,
    destination: row.destination,
    backupPath,
  });
  settleRowMove(row, backupPath, params.home);
  await params.onBackupProgress?.({
    stage: "after-move",
    runDir: params.runDir,
    destination: row.destination,
    backupPath,
  });
  params.rows[params.index] = { ...row, state: "done" };
  writeBackupLedgerRows(params.ledgerPath, params.rows);
  await params.onBackupProgress?.({
    stage: "after-done",
    runDir: params.runDir,
    destination: row.destination,
    backupPath,
  });
  return { destination: row.destination, backupPath };
}

export async function applyBackupRun(params: {
  readonly candidates: readonly BackupCandidate[];
  readonly home: string;
  readonly xdgDataHome?: string;
  readonly onBackupProgress?: BackupProgressHook;
}): Promise<BackupRunResult | null> {
  const resolved = resolveSafeBackupsRoot(params.home, params.xdgDataHome);
  if (!resolved.ok) {
    throw new Error(
      `Refused: backup path ${resolved.linkedPath} is unsafe (${resolved.reason})`,
    );
  }
  const { backupsRoot, runDirs } = resolved;
  for (const candidate of params.candidates) {
    const ancestors = validateDestinationAncestorsInHome(
      candidate.destination,
      params.home,
    );
    if (!ancestors.ok) {
      throw new Error(
        `Backup refused for ${candidate.destination}: ${ancestors.reason}`,
      );
    }
  }
  const unfinished = findUnfinishedBackupRun(runDirs);
  if (unfinished === null && params.candidates.length === 0) {
    return null;
  }

  const runDir = unfinished?.runDir ?? createBackupRunDir(backupsRoot);
  const ledgerPath = unfinished?.ledgerPath ?? join(runDir, "ledger.jsonl");
  const rows: BackupLedgerRow[] = unfinished ? [...unfinished.rows] : [];
  const added = appendMissingCandidates(rows, params.candidates, runDir);
  if (added || unfinished === null) {
    writeBackupLedgerRows(ledgerPath, rows);
  }

  const files: BackupFileSummary[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const summary = await processBackupRow({
      rows,
      index,
      home: params.home,
      runDir,
      ledgerPath,
      ...(params.onBackupProgress === undefined
        ? {}
        : { onBackupProgress: params.onBackupProgress }),
    });
    files.push(summary);
  }

  return { runDir, ledgerPath, files };
}
