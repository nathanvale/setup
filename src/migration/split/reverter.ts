import {
  lstatSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join, relative } from "node:path";
import { markLedgerReverted } from "../ledger/store.ts";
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
  if (row.state === "planned") return false;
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

export function executeConfigSplitRevert(
  validated: ValidatedConfigSplitRevert,
): { readonly rowsUndone: number; readonly carriedBack: number } {
  for (const rel of validated.carryPaths) {
    renameSync(
      join(validated.homeConfig, rel),
      join(validated.checkoutConfig, rel),
    );
  }

  const originalTarget = validated.rootRow.before.linkTarget;
  if (validated.rootBoundary === "after") {
    renameSync(validated.homeConfig, validated.stagingRoot);
    if (originalTarget !== null) {
      symlinkSync(originalTarget, validated.homeConfig);
    }
  } else if (validated.rootBoundary === "new-in-place-old-aside") {
    renameSync(validated.homeConfig, validated.stagingRoot);
    renameSync(validated.oldLink, validated.homeConfig);
  } else if (validated.rootBoundary === "old-aside-dest-absent") {
    renameSync(validated.oldLink, validated.homeConfig);
  }

  let rowsUndone = validated.rootRow.state === "planned" ? 0 : 1;
  const childRows = validated.rows.slice(0, -1);
  for (let index = childRows.length - 1; index >= 0; index -= 1) {
    const row = childRows[index];
    if (row === undefined) continue;
    if (
      undoChildRow(
        row,
        validated.homeConfig,
        validated.stagingRoot,
        validated.checkoutConfig,
      )
    ) {
      rowsUndone += 1;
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
