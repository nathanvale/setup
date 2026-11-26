import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  type BackupFileSummary,
  type BackupLedgerRow,
  moveRegularFileDurable,
  readBackupLedgerFile,
  writeBackupLedgerRows,
} from "./backup.ts";
import { resolveSafeBackupsRoot } from "./backup-root.ts";
import {
  inspectRegularFileStatus,
  isMissingFsError,
  isStrictlyInside,
  writeFileDurable0600,
} from "./ledger-io.ts";
import { findLinkedPathInHome } from "./pointers.ts";

export type BackupRestoreConflict = {
  readonly destination: string;
  readonly reason: string;
};

export type ValidatedBackupRestoreRow = {
  readonly rowIndex: number;
  readonly destination: string;
  readonly backupPath: string;
  readonly expectedLinkTarget: string;
  readonly originalMode: number | null;
};

export type ValidatedBackupRestore = {
  readonly ok: true;
  readonly runDir: string;
  readonly ledgerPath: string;
  readonly restoredPath: string;
  readonly rows: readonly BackupLedgerRow[];
  readonly targets: readonly ValidatedBackupRestoreRow[];
};

export type BackupRestoreValidationFailure = {
  readonly ok: false;
  readonly causeCode:
    | "DOMAIN_SETUP_BACKUP_LINKED"
    | "DOMAIN_SETUP_RESTORE_NO_BACKUP"
    | "DOMAIN_SETUP_RESTORE_INVALID"
    | "DOMAIN_SETUP_RESTORE_CONFLICT";
  readonly message: string;
  readonly data:
    | { readonly linkedPath: string; readonly reason: string }
    | { readonly backupsRoot: string }
    | { readonly runDir: string; readonly reason: string }
    | {
        readonly runDir: string;
        readonly conflicts: readonly BackupRestoreConflict[];
      };
};

export type BackupRestoreValidation =
  | ValidatedBackupRestore
  | BackupRestoreValidationFailure;

export type BackupRestoreExecution = {
  readonly runDir: string;
  readonly restoredFiles: readonly BackupFileSummary[];
};

function validateDestinationLink(
  destination: string,
  expectedTarget: string,
): BackupRestoreConflict | null {
  try {
    const stat = lstatSync(destination);
    if (!stat.isSymbolicLink()) {
      return {
        destination,
        reason: "Destination is no longer the symlink created by setup.",
      };
    }
    const actualTarget = readlinkSync(destination);
    if (actualTarget !== expectedTarget) {
      return {
        destination,
        reason: `Destination symlink points to ${actualTarget} instead of ${expectedTarget}.`,
      };
    }
    return null;
  } catch (error) {
    if (isMissingFsError(error)) {
      return {
        destination,
        reason: "Destination symlink is missing.",
      };
    }
    throw error;
  }
}

function validateRestoreRow(
  row: BackupLedgerRow,
  rowIndex: number,
  home: string,
  runDir: string,
):
  | { readonly ok: true; readonly target: ValidatedBackupRestoreRow }
  | { readonly ok: false; readonly conflict: BackupRestoreConflict } {
  const resolvedHome = resolve(home);
  const resolvedRunDir = resolve(runDir);
  if (!isStrictlyInside(resolve(row.destination), resolvedHome)) {
    return {
      ok: false,
      conflict: {
        destination: row.destination,
        reason: "Destination resolves outside HOME.",
      },
    };
  }
  if (findLinkedPathInHome(dirname(row.destination), home) !== null) {
    return {
      ok: false,
      conflict: {
        destination: row.destination,
        reason:
          "An ancestor directory between HOME and destination is a symlink.",
      },
    };
  }
  const backupPath = row.after.sourcePath;
  if (
    typeof backupPath !== "string" ||
    !isStrictlyInside(resolve(backupPath), resolvedRunDir) ||
    findLinkedPathInHome(backupPath, runDir) !== null ||
    inspectRegularFileStatus(backupPath) !== "regular"
  ) {
    return {
      ok: false,
      conflict: {
        destination: row.destination,
        reason:
          "Backup copy is missing or not a regular file inside the backup run.",
      },
    };
  }
  const expectedTarget = row.after.linkTarget;
  if (expectedTarget === null) {
    return {
      ok: false,
      conflict: {
        destination: row.destination,
        reason: "Backup ledger row has no recorded setup link target.",
      },
    };
  }
  const linkConflict = validateDestinationLink(row.destination, expectedTarget);
  if (linkConflict !== null) {
    return { ok: false, conflict: linkConflict };
  }

  return {
    ok: true,
    target: {
      rowIndex,
      destination: row.destination,
      backupPath,
      expectedLinkTarget: expectedTarget,
      originalMode: row.before.mode,
    },
  };
}

export function validateLatestBackupRestore(
  home: string,
  xdgDataHome?: string,
): BackupRestoreValidation {
  const resolved = resolveSafeBackupsRoot(home, xdgDataHome);
  if (!resolved.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
      message: `Refused: backup path ${resolved.linkedPath} is unsafe (${resolved.reason})`,
      data: { linkedPath: resolved.linkedPath, reason: resolved.reason },
    };
  }
  const { backupsRoot, runDirs } = resolved;
  const latestUnrestored = runDirs.find(
    (dir) => !existsSync(join(dir, "restored.json")),
  );
  if (latestUnrestored === undefined) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_RESTORE_NO_BACKUP",
      message: "Refused: no unrestored backup run was found.",
      data: { backupsRoot },
    };
  }

  const ledgerPath = join(latestUnrestored, "ledger.jsonl");
  const rows = readBackupLedgerFile(ledgerPath);
  if (rows === null) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_RESTORE_INVALID",
      message: `Refused: backup ledger at ${ledgerPath} is missing or invalid.`,
      data: {
        runDir: latestUnrestored,
        reason: "Invalid or missing ledger.jsonl.",
      },
    };
  }

  const targets: ValidatedBackupRestoreRow[] = [];
  const conflicts: BackupRestoreConflict[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (row === undefined || row.state !== "done") continue;
    const checked = validateRestoreRow(row, index, home, latestUnrestored);
    if (checked.ok) {
      targets.push(checked.target);
    } else {
      conflicts.push(checked.conflict);
    }
  }

  if (conflicts.length > 0) {
    const names = conflicts.map((entry) => entry.destination).join(", ");
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_RESTORE_CONFLICT",
      message: `Refused: cannot restore ${String(conflicts.length)} path(s) because they are no longer the setup link: ${names}.`,
      data: { runDir: latestUnrestored, conflicts },
    };
  }

  if (targets.length === 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_RESTORE_INVALID",
      message: `Refused: backup run ${latestUnrestored} has no done rows to restore.`,
      data: {
        runDir: latestUnrestored,
        reason: "No done rows in ledger.jsonl.",
      },
    };
  }

  return {
    ok: true,
    runDir: latestUnrestored,
    ledgerPath,
    restoredPath: join(latestUnrestored, "restored.json"),
    rows,
    targets,
  };
}

export function executeBackupRestore(
  validated: ValidatedBackupRestore,
): BackupRestoreExecution {
  const updatedRows: BackupLedgerRow[] = [...validated.rows];
  const restoredFiles: BackupFileSummary[] = [];

  for (const target of validated.targets) {
    const stat = lstatSync(target.destination);
    if (
      !stat.isSymbolicLink() ||
      readlinkSync(target.destination) !== target.expectedLinkTarget
    ) {
      throw new Error(
        `Restore aborted: ${target.destination} changed before restore.`,
      );
    }
    moveRegularFileDurable(
      target.backupPath,
      target.destination,
      target.originalMode,
    );
    const existingRow = updatedRows[target.rowIndex];
    if (existingRow !== undefined) {
      updatedRows[target.rowIndex] = { ...existingRow, state: "reverted" };
    }
    restoredFiles.push({
      destination: target.destination,
      backupPath: target.backupPath,
    });
  }

  writeBackupLedgerRows(validated.ledgerPath, updatedRows);
  writeFileDurable0600(
    validated.restoredPath,
    `${JSON.stringify(
      {
        restoredAt: new Date().toISOString(),
        runDir: validated.runDir,
        restoredCount: restoredFiles.length,
      },
      null,
      2,
    )}\n`,
  );

  return { runDir: validated.runDir, restoredFiles };
}
