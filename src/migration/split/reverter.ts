import {
  lstatSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join, relative } from "node:path";
import { markLedgerReverted, writeLedgerRows } from "../ledger/store.ts";
import { isMissingFsError, type LedgerRow } from "../ledger/types.ts";
import {
  isMissingPath,
  type ValidatedConfigSplitRevert,
} from "./revert-validate.ts";

function undoChildRow(
  row: LedgerRow,
  homeConfig: string,
  stagingRoot: string,
  checkoutConfig: string,
): boolean {
  if (row.state === "planned" || row.state === "reverted") return false;
  const rel = relative(homeConfig, row.destination);
  const stagedDest = join(stagingRoot, rel);
  const src = row.before.sourcePath ?? join(checkoutConfig, rel);

  if (row.action === "link") {
    const tempPath = `${stagedDest}.setup-tmp`;
    if (!isMissingPath(tempPath)) unlinkSync(tempPath);
    if (!isMissingPath(stagedDest)) unlinkSync(stagedDest);
    return true;
  }
  if (row.action === "move-link") {
    const origTarget = row.before.linkTarget;
    if (origTarget !== null && isMissingPath(src)) {
      symlinkSync(origTarget, src);
    }
    if (!isMissingPath(stagedDest)) unlinkSync(stagedDest);
    return true;
  }
  if (!isMissingPath(stagedDest)) {
    renameSync(stagedDest, src);
  }
  return true;
}

function removeEmptyDirIfPresent(dirPath: string): void {
  try {
    const stat = lstatSync(dirPath);
    if (stat.isDirectory()) {
      rmdirSync(dirPath);
    }
  } catch (error) {
    if (!isMissingFsError(error)) throw error;
  }
}

export type RevertProgressEvent = {
  readonly phase: "root-after-rename" | "root-reverted" | "row-reverted";
  readonly rowIndex: number;
  readonly action: LedgerRow["action"];
  readonly destination: string;
};

export type RevertProgressHook = (event: RevertProgressEvent) => void;

function undoRootRow(
  validated: ValidatedConfigSplitRevert,
  rows: LedgerRow[],
  onProgress?: RevertProgressHook,
): number {
  const rootIndex = rows.length - 1;
  const rootRow = rows[rootIndex];
  if (
    rootRow === undefined ||
    rootRow.state === "planned" ||
    rootRow.state === "reverted"
  ) {
    return 0;
  }
  if (rootRow.state !== "reverting") {
    rows[rootIndex] = { ...rootRow, state: "reverting" };
    writeLedgerRows(validated.handle, rows);
  }
  const originalTarget = rootRow.before.linkTarget;
  if (validated.rootBoundary === "after") {
    renameSync(validated.homeConfig, validated.stagingRoot);
    onProgress?.({
      phase: "root-after-rename",
      rowIndex: rootIndex,
      action: rootRow.action,
      destination: rootRow.destination,
    });
    if (originalTarget !== null) {
      symlinkSync(originalTarget, validated.homeConfig);
    }
  } else if (validated.rootBoundary === "staging-aside-dest-absent") {
    if (originalTarget !== null) {
      symlinkSync(originalTarget, validated.homeConfig);
    }
  } else if (validated.rootBoundary === "new-in-place-old-aside") {
    renameSync(validated.homeConfig, validated.stagingRoot);
    onProgress?.({
      phase: "root-after-rename",
      rowIndex: rootIndex,
      action: rootRow.action,
      destination: rootRow.destination,
    });
    renameSync(validated.oldLink, validated.homeConfig);
  } else if (validated.rootBoundary === "old-aside-dest-absent") {
    renameSync(validated.oldLink, validated.homeConfig);
  }
  rows[rootIndex] = { ...rootRow, state: "reverted" };
  writeLedgerRows(validated.handle, rows);
  onProgress?.({
    phase: "root-reverted",
    rowIndex: rootIndex,
    action: rootRow.action,
    destination: rootRow.destination,
  });
  return 1;
}

export function executeConfigSplitRevert(
  validated: ValidatedConfigSplitRevert,
  onProgress?: RevertProgressHook,
): { readonly rowsUndone: number; readonly carriedBack: number } {
  for (const rel of validated.carryPaths) {
    renameSync(
      join(validated.homeConfig, rel),
      join(validated.checkoutConfig, rel),
    );
  }

  const rows: LedgerRow[] = [...validated.rows];
  let rowsUndone = undoRootRow(validated, rows, onProgress);

  for (let index = rows.length - 2; index >= 0; index -= 1) {
    const row = rows[index];
    if (
      row === undefined ||
      row.state === "planned" ||
      row.state === "reverted"
    ) {
      continue;
    }
    if (row.state !== "reverting") {
      rows[index] = { ...row, state: "reverting" };
      writeLedgerRows(validated.handle, rows);
    }
    if (
      undoChildRow(
        row,
        validated.homeConfig,
        validated.stagingRoot,
        validated.checkoutConfig,
      )
    ) {
      rows[index] = { ...row, state: "reverted" };
      writeLedgerRows(validated.handle, rows);
      rowsUndone += 1;
      onProgress?.({
        phase: "row-reverted",
        rowIndex: index,
        action: row.action,
        destination: row.destination,
      });
    }
  }

  const deepestFirst = [...validated.createdDirs].sort(
    (left, right) => right.split("/").length - left.split("/").length,
  );
  for (const dir of deepestFirst) {
    removeEmptyDirIfPresent(join(validated.stagingRoot, dir));
  }
  removeEmptyDirIfPresent(validated.stagingRoot);

  markLedgerReverted(validated.handle, {
    step: "config-split",
    revertedAt: new Date().toISOString(),
    rowsUndone,
    carriedBack: validated.carryPaths.length,
    rootLink: readlinkSync(validated.homeConfig),
  });

  return {
    rowsUndone,
    carriedBack: validated.carryPaths.length,
  };
}
