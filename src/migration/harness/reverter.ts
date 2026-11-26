import { renameSync, symlinkSync, unlinkSync } from "node:fs";
import { markLedgerReverted, writeLedgerRows } from "../ledger/store.ts";
import type { LedgerRow } from "../ledger/types.ts";
import type {
  HarnessFileBoundary,
  HarnessLinkBoundary,
  ValidatedHarnessCutoverRevert,
} from "./revert-validate.ts";

export type HarnessRevertStepEvent = {
  readonly priorKind: "symlink" | "file";
  readonly step:
    | "after-tmp-unlink"
    | "after-link-tmp"
    | "after-link-rename"
    | "after-backup-unlink"
    | "after-backup-rename";
  readonly destination: string;
};

export type HarnessRevertStepHook = (event: HarnessRevertStepEvent) => void;

function revertPriorLinkRow(
  row: LedgerRow,
  boundary: HarnessLinkBoundary,
  onStep?: HarnessRevertStepHook,
): void {
  const tmpPath = `${row.destination}.setup-tmp`;
  const origTarget = row.before.linkTarget;
  if (boundary === "link") return;
  if (boundary === "link+tmp") {
    unlinkSync(tmpPath);
    onStep?.({
      priorKind: "symlink",
      step: "after-tmp-unlink",
      destination: row.destination,
    });
    return;
  }
  if (boundary === "new-file") {
    if (origTarget === null) {
      throw new Error(`Missing before.linkTarget for ${row.destination}`);
    }
    symlinkSync(origTarget, tmpPath);
    onStep?.({
      priorKind: "symlink",
      step: "after-link-tmp",
      destination: row.destination,
    });
    renameSync(tmpPath, row.destination);
    onStep?.({
      priorKind: "symlink",
      step: "after-link-rename",
      destination: row.destination,
    });
    return;
  }
  renameSync(tmpPath, row.destination);
  onStep?.({
    priorKind: "symlink",
    step: "after-link-rename",
    destination: row.destination,
  });
}

function revertPriorFileRow(
  row: LedgerRow,
  boundary: HarnessFileBoundary,
  onStep?: HarnessRevertStepHook,
): void {
  const tmpPath = `${row.destination}.setup-tmp`;
  const backupPath = row.before.sourcePath;
  if (boundary === "file") return;
  if (typeof backupPath !== "string" || backupPath.length === 0) {
    throw new Error(`Missing before.sourcePath for ${row.destination}`);
  }
  if (boundary === "file+backup+tmp") {
    unlinkSync(tmpPath);
    onStep?.({
      priorKind: "file",
      step: "after-tmp-unlink",
      destination: row.destination,
    });
    unlinkSync(backupPath);
    onStep?.({
      priorKind: "file",
      step: "after-backup-unlink",
      destination: row.destination,
    });
    return;
  }
  if (boundary === "file+backup") {
    unlinkSync(backupPath);
    onStep?.({
      priorKind: "file",
      step: "after-backup-unlink",
      destination: row.destination,
    });
    return;
  }
  renameSync(backupPath, row.destination);
  onStep?.({
    priorKind: "file",
    step: "after-backup-rename",
    destination: row.destination,
  });
}

export function executeHarnessCutoverRevert(
  validated: ValidatedHarnessCutoverRevert,
  onStep?: HarnessRevertStepHook,
): { readonly rowsUndone: number } {
  const rows: LedgerRow[] = [...validated.rows];
  let rowsUndone = 0;

  const reverseIndices = rows.map((_, idx) => idx).reverse();
  for (const index of reverseIndices) {
    const row = rows[index];
    const rowBoundary = validated.boundaries[index];
    if (row === undefined || rowBoundary === undefined) continue;
    const isActive =
      row.state === "started" ||
      row.state === "done" ||
      row.state === "reverting";
    if (!isActive) continue;
    if (row.state !== "reverting") {
      rows[index] = { ...row, state: "reverting" };
      writeLedgerRows(validated.handle, rows);
    }
    if (rowBoundary.priorKind === "symlink") {
      revertPriorLinkRow(row, rowBoundary.boundary, onStep);
    } else {
      revertPriorFileRow(row, rowBoundary.boundary, onStep);
    }
    rows[index] = { ...row, state: "reverted" };
    writeLedgerRows(validated.handle, rows);
    rowsUndone += 1;
  }

  markLedgerReverted(validated.handle, {
    step: "harness-cutover",
    revertedAt: new Date().toISOString(),
    rowsUndone,
  });

  return { rowsUndone };
}
