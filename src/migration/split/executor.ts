import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join, relative } from "node:path";
import { createLedgerDir, writeLedgerRows } from "../ledger/store.ts";
import {
  fsErrorCode,
  type LedgerHandle,
  type LedgerRow,
  statEntryState,
} from "../ledger/types.ts";
import type { ConfigSplitPreflight } from "./gates.ts";
import type { PlannedConfigSplit } from "./planner.ts";

export type ApplyExecutionResult =
  | {
      readonly ok: true;
      readonly ledgerDir: string;
      readonly rows: readonly LedgerRow[];
    }
  | {
      readonly ok: false;
      readonly ledgerDir: string;
      readonly failedRowIndex: number;
      readonly failedDestination: string;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

function ensureStagedAncestors(
  stagingRoot: string,
  relPath: string,
  mixedModes: ReadonlyMap<string, number>,
): void {
  const parts = relPath.split("/").slice(0, -1);
  let current = "";
  for (const part of parts) {
    current = current === "" ? part : `${current}/${part}`;
    const full = join(stagingRoot, current);
    if (!existsSync(full)) {
      mkdirSync(full, { recursive: false });
      const mode = mixedModes.get(current);
      if (mode !== undefined) {
        chmodSync(full, mode);
      }
    }
  }
}

function executeChildRow(
  row: LedgerRow,
  preflight: ConfigSplitPreflight,
  stagingRoot: string,
  mixedModes: ReadonlyMap<string, number>,
): LedgerRow {
  const rel = relative(preflight.homeConfig, row.destination);
  const stagedDest = join(stagingRoot, rel);
  const src = row.before.sourcePath ?? join(preflight.checkoutConfig, rel);
  ensureStagedAncestors(stagingRoot, rel, mixedModes);

  if (row.action === "link") {
    const target = row.after.linkTarget ?? src;
    const tempPath = `${stagedDest}.setup-tmp`;
    symlinkSync(target, tempPath);
    renameSync(tempPath, stagedDest);
    return {
      ...row,
      after: statEntryState(stagedDest),
      state: "done",
    };
  }

  if (row.action === "move-link") {
    const target = row.after.linkTarget;
    if (target === null) {
      throw new Error(
        `Missing rebased target for move-link ${row.destination}`,
      );
    }
    symlinkSync(target, stagedDest);
    unlinkSync(src);
    return {
      ...row,
      after: statEntryState(stagedDest),
      state: "done",
    };
  }

  renameSync(src, stagedDest);
  return {
    ...row,
    after: statEntryState(stagedDest),
    state: "done",
  };
}

function executeRealFolderRow(
  row: LedgerRow,
  preflight: ConfigSplitPreflight,
  stagingRoot: string,
): LedgerRow {
  const oldLink = `${preflight.homeConfig}.setup-old`;
  renameSync(preflight.homeConfig, oldLink);
  renameSync(stagingRoot, preflight.homeConfig);
  unlinkSync(oldLink);
  return {
    ...row,
    after: statEntryState(preflight.homeConfig),
    state: "done",
  };
}

export type ApplyProgressEvent = {
  readonly phase: "row-started" | "row-done";
  readonly rowIndex: number;
  readonly action: LedgerRow["action"];
  readonly destination: string;
};

export type ApplyProgressHook = (event: ApplyProgressEvent) => void;

export function markApplyRowStarted(
  handle: LedgerHandle,
  rows: LedgerRow[],
  index: number,
  current: LedgerRow,
  onProgress?: ApplyProgressHook,
): void {
  rows[index] = { ...current, state: "started" };
  writeLedgerRows(handle, rows);
  onProgress?.({
    phase: "row-started",
    rowIndex: index,
    action: current.action,
    destination: current.destination,
  });
}

export function executeConfigSplitApply(
  preflight: ConfigSplitPreflight,
  plan: PlannedConfigSplit,
  stateRoot: string,
  onProgress?: ApplyProgressHook,
): ApplyExecutionResult {
  const handle: LedgerHandle = createLedgerDir(stateRoot, "config-split");
  const rows: LedgerRow[] = [...plan.rows];
  writeLedgerRows(handle, rows);

  const stagingRoot = `${preflight.homeConfig}.setup-new`;
  const mixedModes = new Map<string, number>(
    plan.mixedDirs.map((dir) => [dir.rel, dir.mode]),
  );

  mkdirSync(stagingRoot, { recursive: false, mode: 0o700 });
  chmodSync(stagingRoot, 0o700);

  for (let index = 0; index < rows.length; index += 1) {
    const current = rows[index];
    if (current === undefined) continue;
    markApplyRowStarted(handle, rows, index, current, onProgress);
    try {
      rows[index] =
        current.action === "real-folder"
          ? executeRealFolderRow(current, preflight, stagingRoot)
          : executeChildRow(current, preflight, stagingRoot, mixedModes);
      writeLedgerRows(handle, rows);
      onProgress?.({
        phase: "row-done",
        rowIndex: index,
        action: current.action,
        destination: current.destination,
      });
    } catch (error) {
      return {
        ok: false,
        ledgerDir: handle.dir,
        failedRowIndex: index,
        failedDestination: current.destination,
        errorCode: fsErrorCode(error),
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    ok: true,
    ledgerDir: handle.dir,
    rows,
  };
}
