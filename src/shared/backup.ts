import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { expandHomePath, type LinkEntry } from "../install/rules.ts";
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

export type BackupProgressStage = "after-planned" | "after-move";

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

const backupDirPrefix = "backup-";

export function resolveBackupsRoot(home: string, xdgDataHome?: string): string {
  const resolvedHome = resolve(home);
  if (xdgDataHome !== undefined && isAbsolute(xdgDataHome)) {
    const resolvedXdg = resolve(xdgDataHome);
    if (isStrictlyInside(resolvedXdg, resolvedHome)) {
      return join(resolvedXdg, "my-agent-dojo", "setup", "backups");
    }
  }
  return join(
    resolvedHome,
    ".local",
    "share",
    "my-agent-dojo",
    "setup",
    "backups",
  );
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
      if (stat.isFile() && isStrictlyInside(resolvedDest, resolvedHome)) {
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

export function listBackupRunDirsDescending(
  backupsRoot: string,
): readonly string[] {
  try {
    return readdirSync(backupsRoot)
      .filter((name) => name.startsWith(backupDirPrefix))
      .sort()
      .reverse()
      .map((name) => join(backupsRoot, name));
  } catch (error) {
    if (isMissingFsError(error)) return [];
    throw error;
  }
}

function findUnfinishedBackupRun(backupsRoot: string): {
  readonly runDir: string;
  readonly ledgerPath: string;
  readonly rows: BackupLedgerRow[];
} | null {
  for (const runDir of listBackupRunDirsDescending(backupsRoot)) {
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
  return (
    findUnfinishedBackupRun(resolveBackupsRoot(home, xdgDataHome)) !== null
  );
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

function settleRowMove(row: BackupLedgerRow, backupPath: string): void {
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
  settleRowMove(row, backupPath);
  await params.onBackupProgress?.({
    stage: "after-move",
    runDir: params.runDir,
    destination: row.destination,
    backupPath,
  });
  params.rows[params.index] = { ...row, state: "done" };
  writeBackupLedgerRows(params.ledgerPath, params.rows);
  return { destination: row.destination, backupPath };
}

export async function applyBackupRun(params: {
  readonly candidates: readonly BackupCandidate[];
  readonly home: string;
  readonly xdgDataHome?: string;
  readonly onBackupProgress?: BackupProgressHook;
}): Promise<BackupRunResult | null> {
  const backupsRoot = resolveBackupsRoot(params.home, params.xdgDataHome);
  const unfinished = findUnfinishedBackupRun(backupsRoot);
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
