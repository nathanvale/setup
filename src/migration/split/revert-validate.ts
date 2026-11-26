import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  type EntryState,
  type LedgerHandle,
  type LedgerRow,
  statEntryState,
} from "../ledger/types.ts";
import { findReachableSpecial } from "./gates.ts";
import {
  loadValidatedLedger,
  type RevertValidationFailure,
  revertValidationFail,
  validateChildRowAncestors,
  validateChildRowConfinement,
  validateRootRowConfinement,
  validateStagingEntries,
} from "./revert-confinement.ts";

export type RealFolderBoundary =
  | "before"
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
  if (rootRow.state === "planned") {
    return presence.cfgIsOrigLink &&
      presence.oldMissing &&
      (presence.stagingIsDir || presence.stagingMissing)
      ? "before"
      : null;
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

  if (row.state === "planned") {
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
  if (state === "planned") return srcMatches && destMissing;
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
    row.state === "planned"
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

function inspectDirectoryPostApply(
  dir: string,
  homeConfig: string,
  checkoutConfig: string,
  knownPaths: ReadonlySet<string>,
  carryPaths: string[],
): RevertValidationFailure | null {
  const fullDir = dir === "" ? homeConfig : join(homeConfig, dir);
  if (!isRealDir(fullDir)) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      `Created folder changed since apply: ${dir || ".config"}`,
      fullDir,
    );
  }
  for (const name of readdirSync(fullDir).sort()) {
    const rel = dir === "" ? name : `${dir}/${name}`;
    if (knownPaths.has(rel)) continue;
    if (!isMissingPath(join(checkoutConfig, rel))) {
      return revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `Post-apply entry collides with checkout: ${rel}`,
        rel,
      );
    }
    const special = findReachableSpecial(join(homeConfig, rel), homeConfig);
    if (special !== null) {
      return revertValidationFail(
        "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
        `Post-apply live socket or pipe at ${special}; stop its owner first.`,
        special,
      );
    }
    carryPaths.push(rel);
  }
  return null;
}

function validatePostApplyEntries(
  homeConfig: string,
  checkoutConfig: string,
  createdDirs: readonly string[],
  knownPaths: ReadonlySet<string>,
):
  | { readonly ok: true; readonly carryPaths: readonly string[] }
  | RevertValidationFailure {
  const carryPaths: string[] = [];
  for (const dir of ["", ...createdDirs]) {
    const err = inspectDirectoryPostApply(
      dir,
      homeConfig,
      checkoutConfig,
      knownPaths,
      carryPaths,
    );
    if (err !== null) return err;
  }
  return { ok: true, carryPaths };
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
  homeConfig: string,
  childRoot: string,
  checkoutConfig: string,
  allowMissingDestAncestors: boolean,
): RevertValidationFailure | null {
  const ancestorError = validateChildRowAncestors(
    childRows,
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
    homeConfig,
    childRoot,
    checkoutConfig,
    !childrenInHomeConfig,
  );
  if (childError !== null) return childError;

  const createdDirs = collectCreatedDirs(childRows, homeConfig);
  let carryPaths: readonly string[] = [];
  if (childrenInHomeConfig) {
    const knownPaths = new Set<string>([
      ...createdDirs,
      ...childRows.map((row) => relative(homeConfig, row.destination)),
    ]);
    const postApply = validatePostApplyEntries(
      homeConfig,
      checkoutConfig,
      createdDirs,
      knownPaths,
    );
    if (!postApply.ok) return postApply;
    carryPaths = postApply.carryPaths;
  } else {
    const stagingError = validateStagingEntries(
      stagingRoot,
      homeConfig,
      childRows,
      createdDirs,
    );
    if (stagingError !== null) return stagingError;
  }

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
    carryPaths,
  };
}
