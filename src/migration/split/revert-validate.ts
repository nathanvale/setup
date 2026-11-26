import { join, relative, resolve } from "node:path";
import {
  type EntryState,
  type LedgerHandle,
  type LedgerRow,
  statEntryState,
} from "../ledger/types.ts";
import {
  loadValidatedLedger,
  type RevertValidationFailure,
  revertValidationFail,
  validateChildRowAncestors,
  validateChildRowConfinement,
  validateRevertTreeEntries,
  validateRootRowConfinement,
} from "./revert-confinement.ts";

export type RealFolderBoundary =
  | "before"
  | "staging-aside-dest-absent"
  | "old-aside-dest-absent"
  | "new-in-place-old-aside"
  | "after";

export type ValidatedConfigSplitRevert = {
  readonly ok: true;
  readonly handle: LedgerHandle;
  readonly homeConfig: string;
  readonly stagingRoot: string;
  readonly oldLink: string;
  readonly checkoutConfig: string;
  readonly rows: readonly LedgerRow[];
  readonly rootRow: LedgerRow;
  readonly rootBoundary: RealFolderBoundary;
  readonly createdDirs: readonly string[];
  readonly carryPaths: readonly string[];
};

export type RevertValidationOutcome =
  | ValidatedConfigSplitRevert
  | RevertValidationFailure;

function isSymlinkWithTarget(
  fullPath: string,
  expectedTarget: string,
): boolean {
  const entry = statEntryState(fullPath);
  return entry.kind === "symlink" && entry.linkTarget === expectedTarget;
}

function isRealDir(fullPath: string): boolean {
  return statEntryState(fullPath).kind === "directory";
}

export function isMissingPath(fullPath: string): boolean {
  return statEntryState(fullPath).kind === "missing";
}

function matchesMovedEntry(actual: EntryState, expected: EntryState): boolean {
  return (
    actual.kind === expected.kind &&
    actual.inode === expected.inode &&
    actual.mode === expected.mode
  );
}

type RootPresence = {
  readonly cfgIsOrigLink: boolean;
  readonly cfgIsDir: boolean;
  readonly cfgMissing: boolean;
  readonly oldIsOrigLink: boolean;
  readonly oldMissing: boolean;
  readonly stagingIsDir: boolean;
  readonly stagingMissing: boolean;
};

function detectStartedRealFolderBoundary(
  presence: RootPresence,
): RealFolderBoundary | null {
  if (
    presence.cfgIsOrigLink &&
    presence.oldMissing &&
    (presence.stagingIsDir || presence.stagingMissing)
  ) {
    return "before";
  }
  if (presence.cfgMissing && presence.oldIsOrigLink && presence.stagingIsDir) {
    return "old-aside-dest-absent";
  }
  if (presence.cfgIsDir && presence.oldIsOrigLink && presence.stagingMissing) {
    return "new-in-place-old-aside";
  }
  if (presence.cfgIsDir && presence.oldMissing && presence.stagingMissing) {
    return "after";
  }
  return null;
}

function detectRevertingRealFolderBoundary(
  presence: RootPresence,
): RealFolderBoundary | null {
  const started = detectStartedRealFolderBoundary(presence);
  if (started !== null) return started;
  if (presence.cfgMissing && presence.oldMissing && presence.stagingIsDir) {
    return "staging-aside-dest-absent";
  }
  return null;
}

function detectRealFolderBoundary(
  rootRow: LedgerRow,
  homeConfig: string,
  stagingRoot: string,
  oldLink: string,
): RealFolderBoundary | null {
  const originalTarget = rootRow.before.linkTarget;
  if (originalTarget === null) return null;
  const presence: RootPresence = {
    cfgIsOrigLink: isSymlinkWithTarget(homeConfig, originalTarget),
    cfgIsDir: isRealDir(homeConfig),
    cfgMissing: isMissingPath(homeConfig),
    oldIsOrigLink: isSymlinkWithTarget(oldLink, originalTarget),
    oldMissing: isMissingPath(oldLink),
    stagingIsDir: isRealDir(stagingRoot),
    stagingMissing: isMissingPath(stagingRoot),
  };
  if (rootRow.state === "done") {
    return presence.cfgIsDir && presence.oldMissing && presence.stagingMissing
      ? "after"
      : null;
  }
  if (rootRow.state === "planned" || rootRow.state === "reverted") {
    return presence.cfgIsOrigLink &&
      presence.oldMissing &&
      (presence.stagingIsDir || presence.stagingMissing)
      ? "before"
      : null;
  }
  if (rootRow.state === "reverting") {
    return detectRevertingRealFolderBoundary(presence);
  }
  return detectStartedRealFolderBoundary(presence);
}

function collectCreatedDirs(
  childRows: readonly LedgerRow[],
  homeConfig: string,
): readonly string[] {
  const dirs = new Set<string>();
  for (const row of childRows) {
    const rel = relative(homeConfig, row.destination);
    const parts = rel.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current === "" ? part : `${current}/${part}`;
      dirs.add(current);
    }
  }
  return [...dirs].sort();
}

function validateLinkRow(
  row: LedgerRow,
  activeDest: string,
): RevertValidationFailure | null {
  const tempPath = `${activeDest}.setup-tmp`;
  const expectedTarget = row.after.linkTarget;
  if (expectedTarget === null) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "Link row is missing after.linkTarget.",
      row.destination,
    );
  }
  const destMissing = isMissingPath(activeDest);
  const tempMissing = isMissingPath(tempPath);
  const destMatches = isSymlinkWithTarget(activeDest, expectedTarget);
  const tempMatches = isSymlinkWithTarget(tempPath, expectedTarget);

  if (row.state === "planned" || row.state === "reverted") {
    return destMissing && tempMissing
      ? null
      : revertValidationFail(
          "DOMAIN_MIGRATION_REVERT_CONFLICT",
          `Planned link row was modified externally: ${row.destination}`,
          activeDest,
        );
  }
  if (row.state === "done") {
    return destMatches && tempMissing
      ? null
      : revertValidationFail(
          "DOMAIN_MIGRATION_REVERT_CONFLICT",
          `Installed link changed since apply: ${row.destination}`,
          activeDest,
        );
  }
  const validStarted =
    (destMissing && tempMissing) ||
    (destMissing && tempMatches) ||
    (destMatches && tempMissing);
  return validStarted
    ? null
    : revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `Started link row is outside valid boundaries: ${row.destination}`,
        activeDest,
      );
}

function isValidMoveLinkState(
  state: LedgerRow["state"],
  srcMatches: boolean,
  srcMissing: boolean,
  destMatches: boolean,
  destMissing: boolean,
): boolean {
  if (state === "planned" || state === "reverted") {
    return srcMatches && destMissing;
  }
  if (state === "done") return srcMissing && destMatches;
  return (
    (srcMatches && destMissing) ||
    (srcMatches && destMatches) ||
    (srcMissing && destMatches)
  );
}

function validateMoveLinkRow(
  row: LedgerRow,
  src: string,
  activeDest: string,
): RevertValidationFailure | null {
  const origTarget = row.before.linkTarget;
  const rebasedTarget = row.after.linkTarget;
  if (origTarget === null || rebasedTarget === null) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "move-link row is missing link target.",
      row.destination,
    );
  }
  const valid = isValidMoveLinkState(
    row.state,
    isSymlinkWithTarget(src, origTarget),
    isMissingPath(src),
    isSymlinkWithTarget(activeDest, rebasedTarget),
    isMissingPath(activeDest),
  );
  return valid
    ? null
    : revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `Relocated link is outside valid boundaries: ${row.destination}`,
        activeDest,
      );
}

function validateMoveRow(
  row: LedgerRow,
  src: string,
  activeDest: string,
): RevertValidationFailure | null {
  const srcStat = statEntryState(src);
  const destStat = statEntryState(activeDest);
  const srcMatches = matchesMovedEntry(srcStat, row.before);
  const destMatches = matchesMovedEntry(destStat, row.before);

  const valid =
    row.state === "planned" || row.state === "reverted"
      ? srcMatches && destStat.kind === "missing"
      : row.state === "done"
        ? srcStat.kind === "missing" && destMatches
        : (srcMatches && destStat.kind === "missing") ||
          (srcStat.kind === "missing" && destMatches);

  return valid
    ? null
    : revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `Moved entry changed or checkout path reoccupied: ${row.destination}`,
        activeDest,
      );
}

function validateSingleChildRow(
  row: LedgerRow,
  homeConfig: string,
  childRoot: string,
  checkoutConfig: string,
): RevertValidationFailure | null {
  const rel = relative(homeConfig, row.destination);
  const activeDest = join(childRoot, rel);
  const src = row.before.sourcePath ?? join(checkoutConfig, rel);
  if (row.action === "link") return validateLinkRow(row, activeDest);
  if (row.action === "move-link") {
    return validateMoveLinkRow(row, src, activeDest);
  }
  if (row.action === "move") return validateMoveRow(row, src, activeDest);
  return revertValidationFail(
    "DOMAIN_MIGRATION_LEDGER_INVALID",
    `Unsupported config-split action: ${row.action}`,
    row.destination,
  );
}

function validateChildRows(
  childRows: readonly LedgerRow[],
  home: string,
  homeConfig: string,
  childRoot: string,
  checkoutConfig: string,
  allowMissingDestAncestors: boolean,
): RevertValidationFailure | null {
  const ancestorError = validateChildRowAncestors(
    childRows,
    home,
    homeConfig,
    childRoot,
    checkoutConfig,
    allowMissingDestAncestors,
  );
  if (ancestorError !== null) return ancestorError;
  for (const row of childRows) {
    const err = validateSingleChildRow(
      row,
      homeConfig,
      childRoot,
      checkoutConfig,
    );
    if (err !== null) return err;
  }
  return null;
}

export function validateConfigSplitRevert(
  home: string,
  stateRoot: string,
): RevertValidationOutcome {
  const loaded = loadValidatedLedger(stateRoot);
  if (!loaded.ok) return loaded;

  const homeConfig = resolve(home, ".config");
  const checkoutConfig = resolve(home, "code", "dotfiles", "config");
  const rootConfinement = validateRootRowConfinement(
    loaded.rootRow,
    homeConfig,
    checkoutConfig,
  );
  if (rootConfinement !== null) return rootConfinement;

  const childRows = loaded.rows.slice(0, -1);
  for (const row of childRows) {
    const confinement = validateChildRowConfinement(
      row,
      homeConfig,
      checkoutConfig,
    );
    if (confinement !== null) return confinement;
  }

  const stagingRoot = `${homeConfig}.setup-new`;
  const oldLink = `${homeConfig}.setup-old`;
  const rootBoundary = detectRealFolderBoundary(
    loaded.rootRow,
    homeConfig,
    stagingRoot,
    oldLink,
  );
  if (rootBoundary === null) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      "~/.config is not in a valid state for this config-split ledger.",
      homeConfig,
    );
  }

  const childrenInHomeConfig =
    rootBoundary === "after" || rootBoundary === "new-in-place-old-aside";
  const childRoot = childrenInHomeConfig ? homeConfig : stagingRoot;

  const childError = validateChildRows(
    childRows,
    home,
    homeConfig,
    childRoot,
    checkoutConfig,
    !childrenInHomeConfig,
  );
  if (childError !== null) return childError;

  const createdDirs = collectCreatedDirs(childRows, homeConfig);
  const treeEntries = validateRevertTreeEntries(
    childrenInHomeConfig,
    childRoot,
    homeConfig,
    stagingRoot,
    checkoutConfig,
    childRows,
    createdDirs,
  );
  if (!treeEntries.ok) return treeEntries;

  return {
    ok: true,
    handle: loaded.handle,
    homeConfig,
    stagingRoot,
    oldLink,
    checkoutConfig,
    rows: loaded.rows,
    rootRow: loaded.rootRow,
    rootBoundary,
    createdDirs,
    carryPaths: treeEntries.carryPaths,
  };
}
