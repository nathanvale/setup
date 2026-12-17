import { lstatSync } from "node:fs";
import { writeLedgerRows } from "../ledger/store.ts";
import {
  type EntryState,
  fsErrorCode,
  isMissingFsError,
  type LedgerAction,
  type LedgerHandle,
  type LedgerRow,
  type MigrationStep,
  statEntryState,
} from "../ledger/types.ts";
import {
  inspectRegularFileStatus,
  ledgerHandleForDir,
} from "../ledger/store.ts";
import type {
  ApplyExecutionResult,
  ApplyProgressHook,
} from "../split/executor.ts";

export type RowApplyOutcome =
  | { readonly ok: true; readonly updated: LedgerRow }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

export type PlanTargetOutcome =
  | { readonly ok: true; readonly row: LedgerRow; readonly active: boolean }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_MIGRATION_PRECONDITION_FAILED"
        | "DOMAIN_MIGRATION_DESTINATION_REAL";
      readonly path: string;
      readonly reason: string;
    };

function entryStatesEqual(left: EntryState, right: EntryState): boolean {
  return (
    left.kind === right.kind &&
    left.linkTarget === right.linkTarget &&
    left.mode === right.mode &&
    left.owner === right.owner &&
    left.inode === right.inode &&
    left.size === right.size &&
    left.loaded === right.loaded
  );
}

export function isUnchangedRow(row: LedgerRow): boolean {
  return entryStatesEqual(row.before, row.after);
}

export function isPathPresent(fullPath: string): boolean {
  try {
    lstatSync(fullPath);
    return true;
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
}

export function findActiveLedgerDir(dirs: readonly string[]): string | null {
  const latestDir = dirs[dirs.length - 1];
  if (latestDir === undefined) return null;
  const handle = ledgerHandleForDir(latestDir);
  if (inspectRegularFileStatus(handle.revertedPath) === "regular") {
    return null;
  }
  return latestDir;
}

export function runAtomicRowWrite(
  row: LedgerRow,
  writeToDestination: (tempPath: string) => void,
): RowApplyOutcome {
  try {
    const tempPath = `${row.destination}.setup-tmp`;
    writeToDestination(tempPath);
    return {
      ok: true,
      updated: {
        ...row,
        after: statEntryState(row.destination),
        state: "done",
      },
    };
  } catch (error) {
    return {
      ok: false,
      errorCode: fsErrorCode(error),
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

export function formatCutoverApplyFailedResult<Proof>(
  label: string,
  execution: Extract<ApplyExecutionResult, { readonly ok: false }>,
  proof: Proof,
) {
  return {
    causeCode: "DOMAIN_MIGRATION_APPLY_FAILED" as const,
    facts: {
      message: `${label} apply failed at ${execution.failedDestination} (${execution.errorCode}): ${execution.errorMessage}`,
      data: null,
      transaction: proof,
    },
  };
}

export function executeCutoverRowsApply(
  handle: LedgerHandle,
  plannedRows: readonly LedgerRow[],
  applyRow: (row: LedgerRow) => RowApplyOutcome,
  onProgress?: ApplyProgressHook,
): ApplyExecutionResult {
  const rows: LedgerRow[] = [...plannedRows];
  writeLedgerRows(handle, rows);

  for (let index = 0; index < rows.length; index += 1) {
    const current = rows[index];
    if (current === undefined || isUnchangedRow(current)) continue;

    rows[index] = { ...current, state: "started" };
    writeLedgerRows(handle, rows);
    onProgress?.({
      phase: "row-started",
      rowIndex: index,
      action: current.action,
      destination: current.destination,
    });
    const applied = applyRow(current);
    if (!applied.ok) {
      return {
        ok: false,
        ledgerDir: handle.dir,
        failedRowIndex: index,
        failedDestination: current.destination,
        errorCode: applied.errorCode,
        errorMessage: applied.errorMessage,
      };
    }
    rows[index] = applied.updated;
    writeLedgerRows(handle, rows);
    onProgress?.({
      phase: "row-done",
      rowIndex: index,
      action: current.action,
      destination: current.destination,
    });
  }

  return {
    ok: true,
    ledgerDir: handle.dir,
    rows,
  };
}

export function inspectCutoverDestinationBeforeSymlink(
  destination: string,
  step: MigrationStep,
  action: LedgerAction,
):
  | { readonly kind: "symlink"; readonly before: EntryState }
  | { readonly kind: "outcome"; readonly outcome: PlanTargetOutcome } {
  const before = statEntryState(destination);
  if (before.kind === "missing") {
    return {
      kind: "outcome",
      outcome: {
        ok: true,
        active: false,
        row: {
          step,
          action,
          destination,
          before,
          after: before,
          state: "done",
        },
      },
    };
  }
  if (before.kind !== "symlink") {
    return {
      kind: "outcome",
      outcome: {
        ok: false,
        causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL",
        path: destination,
        reason: `${destination} is a real ${before.kind}`,
      },
    };
  }
  return { kind: "symlink", before };
}

export function collectPlannedCutoverRows<Target>(
  targets: readonly Target[],
  planOne: (target: Target) => PlanTargetOutcome,
  onPlanned?: (target: Target, row: LedgerRow) => void,
):
  | {
      readonly ok: true;
      readonly rows: readonly LedgerRow[];
      readonly activeCount: number;
      readonly unchangedCount: number;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_MIGRATION_PRECONDITION_FAILED"
        | "DOMAIN_MIGRATION_DESTINATION_REAL";
      readonly message: string;
      readonly detail: string;
    } {
  const rows: LedgerRow[] = [];
  const preconditionFailures: {
    readonly path: string;
    readonly reason: string;
  }[] = [];
  const realFailures: { readonly path: string; readonly reason: string }[] = [];
  let activeCount = 0;
  let unchangedCount = 0;

  for (const target of targets) {
    const outcome = planOne(target);
    if (!outcome.ok) {
      if (outcome.causeCode === "DOMAIN_MIGRATION_PRECONDITION_FAILED") {
        preconditionFailures.push({
          path: outcome.path,
          reason: outcome.reason,
        });
      } else {
        realFailures.push({ path: outcome.path, reason: outcome.reason });
      }
      continue;
    }
    rows.push(outcome.row);
    onPlanned?.(target, outcome.row);
    if (outcome.active) {
      activeCount += 1;
    } else {
      unchangedCount += 1;
    }
  }

  if (preconditionFailures.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      message: `Refused: ${preconditionFailures.map((item) => item.reason).join("; ")}.`,
      detail: preconditionFailures.map((item) => item.path).join(", "),
    };
  }
  if (realFailures.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL",
      message: `Refused: ${realFailures.map((item) => item.reason).join("; ")}.`,
      detail: realFailures.map((item) => item.path).join(", "),
    };
  }
  return { ok: true, rows, activeCount, unchangedCount };
}
