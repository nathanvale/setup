import { linkSync } from "node:fs";
import { join } from "node:path";
import { writeAtomicFile } from "../../shared/pointers.ts";
import { createLedgerDir, writeLedgerRows } from "../ledger/store.ts";
import {
  fsErrorCode,
  type LedgerHandle,
  type LedgerRow,
  missingEntryState,
  statEntryState,
} from "../ledger/types.ts";
import {
  type ApplyProgressHook,
  markApplyRowStarted,
} from "../split/executor.ts";
import type { PlannedHarnessCutover, PlannedHarnessFile } from "./gates.ts";

export type HarnessApplyExecutionResult =
  | {
      readonly ok: true;
      readonly ledgerDir: string;
      readonly rows: readonly LedgerRow[];
      readonly codexHooksUpdated: boolean;
    }
  | {
      readonly ok: false;
      readonly ledgerDir: string;
      readonly failedRowIndex: number;
      readonly failedDestination: string;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

function buildInitialLedgerRow(
  item: PlannedHarnessFile,
  index: number,
  ledgerDir: string,
): LedgerRow {
  const backupPath =
    item.priorKind === "file"
      ? join(ledgerDir, `backup-${String(index)}`)
      : undefined;
  return {
    step: "harness-cutover",
    action: "file",
    destination: item.destination,
    before: statEntryState(item.destination, backupPath),
    after: missingEntryState(),
    state: "planned",
  };
}

async function applySingleHarnessRow(
  current: LedgerRow,
  item: PlannedHarnessFile,
): Promise<LedgerRow> {
  if (current.before.kind === "file") {
    const backupPath = current.before.sourcePath;
    if (typeof backupPath !== "string" || backupPath.length === 0) {
      throw new Error(`Missing backup path for ${current.destination}`);
    }
    linkSync(current.destination, backupPath);
  }
  await writeAtomicFile(current.destination, item.content);
  return {
    ...current,
    after: statEntryState(current.destination),
    state: "done",
  };
}

function isCodexHookReplacement(item: PlannedHarnessFile): boolean {
  return (
    item.harness === "codex" && item.kind === "owned-key" && item.hooksReplaced
  );
}

export async function executeHarnessCutoverApply(
  plan: PlannedHarnessCutover,
  stateRoot: string,
  onProgress?: ApplyProgressHook,
): Promise<HarnessApplyExecutionResult> {
  const handle: LedgerHandle = createLedgerDir(stateRoot, "harness-cutover");
  const rows: LedgerRow[] = plan.items.map((item, index) =>
    buildInitialLedgerRow(item, index, handle.dir),
  );
  writeLedgerRows(handle, rows);

  let codexHooksUpdated = false;

  for (let index = 0; index < rows.length; index += 1) {
    const current = rows[index];
    const item = plan.items[index];
    if (current === undefined || item === undefined) continue;
    markApplyRowStarted(handle, rows, index, current, onProgress);
    try {
      rows[index] = await applySingleHarnessRow(current, item);
      if (isCodexHookReplacement(item)) codexHooksUpdated = true;
      writeLedgerRows(handle, rows);
      onProgress?.({
        phase: "row-done",
        rowIndex: index,
        action: current.action,
        destination: current.destination,
      });
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        ledgerDir: handle.dir,
        failedRowIndex: index,
        failedDestination: current.destination,
        errorCode: fsErrorCode(error),
        errorMessage,
      };
    }
  }

  return {
    ok: true,
    ledgerDir: handle.dir,
    rows,
    codexHooksUpdated,
  };
}
