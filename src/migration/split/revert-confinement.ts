import { readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  findStepLedgerDirs,
  inspectRegularFileStatus,
  isRealDirectoryPath,
  ledgerHandleForDir,
  readLedgerFile,
} from "../ledger/store.ts";
import {
  type LedgerHandle,
  type LedgerRow,
  statEntryState,
} from "../ledger/types.ts";
import { findReachableSpecial } from "./gates.ts";

export type RevertValidationCause =
  | "DOMAIN_MIGRATION_NO_LEDGER"
  | "DOMAIN_MIGRATION_ALREADY_REVERTED"
  | "DOMAIN_MIGRATION_LEDGER_INVALID"
  | "DOMAIN_MIGRATION_REVERT_CONFLICT"
  | "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT";

export type RevertValidationFailure = {
  readonly ok: false;
  readonly causeCode: RevertValidationCause;
  readonly message: string;
  readonly detail: string;
};

export function revertValidationFail(
  causeCode: RevertValidationCause,
  message: string,
  detail: string,
): RevertValidationFailure {
  return { ok: false, causeCode, message, detail };
}

function isStrictlyInside(candidate: string, parentDir: string): boolean {
  if (!isAbsolute(candidate)) return false;
  const resolvedCandidate = resolve(candidate);
  if (resolvedCandidate !== candidate) return false;
  const rel = relative(resolve(parentDir), resolvedCandidate);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

export function validateRootRowConfinement(
  rootRow: LedgerRow,
  expectedHomeConfig: string,
  expectedCheckoutConfig: string,
): RevertValidationFailure | null {
  if (rootRow.step !== "config-split" || rootRow.action !== "real-folder") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The config-split ledger does not end with a valid real-folder row.",
      rootRow.destination,
    );
  }
  if (
    !isAbsolute(rootRow.destination) ||
    resolve(rootRow.destination) !== expectedHomeConfig ||
    rootRow.destination !== expectedHomeConfig
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The ledger root destination does not belong to this HOME.",
      rootRow.destination,
    );
  }
  const sourcePath = rootRow.before.sourcePath;
  if (
    typeof sourcePath !== "string" ||
    !isAbsolute(sourcePath) ||
    resolve(sourcePath) !== expectedCheckoutConfig ||
    sourcePath !== expectedCheckoutConfig
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The ledger root source does not match this HOME checkout config.",
      String(sourcePath ?? ""),
    );
  }
  const originalTarget = rootRow.before.linkTarget;
  if (
    originalTarget === null ||
    resolve(dirname(expectedHomeConfig), originalTarget) !==
      expectedCheckoutConfig
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The ledger root linkTarget does not resolve to this HOME checkout config.",
      String(originalTarget ?? ""),
    );
  }
  return null;
}

export function validateChildRowConfinement(
  row: LedgerRow,
  expectedHomeConfig: string,
  expectedCheckoutConfig: string,
): RevertValidationFailure | null {
  if (row.step !== "config-split") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Unexpected ledger step: ${row.step}`,
      row.destination,
    );
  }
  if (!isStrictlyInside(row.destination, expectedHomeConfig)) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Ledger destination escapes ~/.config: ${row.destination}`,
      row.destination,
    );
  }
  const rel = relative(expectedHomeConfig, row.destination);
  const expectedSource = join(expectedCheckoutConfig, rel);
  const sourcePath = row.before.sourcePath;
  if (sourcePath !== expectedSource) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Ledger sourcePath does not match expected checkout path: ${String(sourcePath ?? "")}`,
      String(sourcePath ?? ""),
    );
  }
  if (row.action === "link" && row.after.linkTarget !== null) {
    const resolvedTarget = resolve(
      dirname(row.destination),
      row.after.linkTarget,
    );
    const confinedTarget =
      row.after.linkTarget === expectedSource ||
      resolvedTarget === expectedHomeConfig ||
      isStrictlyInside(resolvedTarget, expectedHomeConfig);
    if (!confinedTarget) {
      return revertValidationFail(
        "DOMAIN_MIGRATION_LEDGER_INVALID",
        `Ledger link target escapes allowed roots: ${row.after.linkTarget}`,
        row.after.linkTarget,
      );
    }
  }
  return null;
}

function validateRealAncestorsUnder(
  rootDir: string,
  relPath: string,
  allowMissing: boolean,
  label: string,
): RevertValidationFailure | null {
  const rootKind = statEntryState(rootDir).kind;
  if (rootKind === "missing") {
    return allowMissing
      ? null
      : revertValidationFail(
          "DOMAIN_MIGRATION_REVERT_CONFLICT",
          `${label} root is missing: ${rootDir}`,
          rootDir,
        );
  }
  if (rootKind !== "directory") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      `${label} root is not a real folder: ${rootDir}`,
      rootDir,
    );
  }
  const parts = relPath.split("/").slice(0, -1);
  let current = rootDir;
  for (const part of parts) {
    current = join(current, part);
    const kind = statEntryState(current).kind;
    if (kind === "missing") {
      if (allowMissing) return null;
      return revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `${label} ancestor folder is missing: ${current}`,
        current,
      );
    }
    if (kind !== "directory") {
      return revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `${label} ancestor is not a real folder: ${current}`,
        current,
      );
    }
  }
  return null;
}

function validateRealPathFromHome(
  home: string,
  targetDir: string,
  label: string,
): RevertValidationFailure | null {
  const resolvedHome = resolve(home);
  if (statEntryState(resolvedHome).kind !== "directory") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      `${label} HOME root is not a real folder: ${resolvedHome}`,
      resolvedHome,
    );
  }
  const rel = relative(resolvedHome, targetDir);
  if (rel === "") return null;
  let current = resolvedHome;
  for (const part of rel.split("/")) {
    current = join(current, part);
    const kind = statEntryState(current).kind;
    if (kind !== "directory") {
      return revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `${label} ancestor is not a real folder: ${current}`,
        current,
      );
    }
  }
  return null;
}

export function validateChildRowAncestors(
  childRows: readonly LedgerRow[],
  home: string,
  homeConfig: string,
  childRoot: string,
  checkoutConfig: string,
  allowMissingDestAncestors: boolean,
): RevertValidationFailure | null {
  const homeToCheckoutErr = validateRealPathFromHome(
    home,
    checkoutConfig,
    "Checkout",
  );
  if (homeToCheckoutErr !== null) return homeToCheckoutErr;
  for (const row of childRows) {
    const rel = relative(homeConfig, row.destination);
    const checkoutErr = validateRealAncestorsUnder(
      checkoutConfig,
      rel,
      false,
      "Checkout",
    );
    if (checkoutErr !== null) return checkoutErr;
    const destErr = validateRealAncestorsUnder(
      childRoot,
      rel,
      allowMissingDestAncestors,
      "Destination",
    );
    if (destErr !== null) return destErr;
  }
  return null;
}

export function loadValidatedLedger(stateRoot: string):
  | {
      readonly ok: true;
      readonly handle: LedgerHandle;
      readonly rows: readonly LedgerRow[];
      readonly rootRow: LedgerRow;
    }
  | RevertValidationFailure {
  const dirs = findStepLedgerDirs(stateRoot, "config-split");
  const latestDir = dirs[dirs.length - 1];
  if (latestDir === undefined) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_NO_LEDGER",
      "No config-split ledger exists to revert.",
      stateRoot,
    );
  }
  if (
    !isRealDirectoryPath(dirname(latestDir)) ||
    !isRealDirectoryPath(latestDir)
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The config-split ledger folder is not a real directory.",
      latestDir,
    );
  }
  const handle = ledgerHandleForDir(latestDir);
  const revertedStatus = inspectRegularFileStatus(handle.revertedPath);
  if (revertedStatus === "invalid") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The config-split reverted marker is not a regular file.",
      handle.revertedPath,
    );
  }
  if (revertedStatus === "regular") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_ALREADY_REVERTED",
      "The config-split ledger has already been reverted.",
      handle.dir,
    );
  }
  const rows = readLedgerFile(handle.ledgerPath);
  if (rows === null || rows.length === 0) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The config-split ledger is missing or unreadable.",
      handle.ledgerPath,
    );
  }
  const rootRow = rows[rows.length - 1];
  if (rootRow === undefined || rootRow.action !== "real-folder") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "The config-split ledger does not end with a real-folder row.",
      handle.ledgerPath,
    );
  }
  return { ok: true, handle, rows, rootRow };
}

function collectKnownStagingPaths(
  homeConfig: string,
  childRows: readonly LedgerRow[],
  createdDirs: readonly string[],
): ReadonlySet<string> {
  const known = new Set<string>([...createdDirs]);
  for (const row of childRows) {
    const rel = relative(homeConfig, row.destination);
    known.add(rel);
    if (
      row.action === "link" &&
      (row.state === "started" || row.state === "reverting")
    ) {
      known.add(`${rel}.setup-tmp`);
    }
  }
  return known;
}

function inspectStagingDirectory(
  stagingRoot: string,
  dir: string,
  knownStagingPaths: ReadonlySet<string>,
): RevertValidationFailure | null {
  const fullDir = dir === "" ? stagingRoot : join(stagingRoot, dir);
  const kind = statEntryState(fullDir).kind;
  if (kind === "missing") return null;
  if (kind !== "directory") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      `Staging folder changed externally: ${dir || ".config.setup-new"}`,
      fullDir,
    );
  }
  for (const name of readdirSync(fullDir).sort()) {
    const rel = dir === "" ? name : `${dir}/${name}`;
    if (!knownStagingPaths.has(rel)) {
      return revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `Unknown entry in staging folder: ${rel}`,
        join(stagingRoot, rel),
      );
    }
  }
  return null;
}

function validateStagingEntries(
  stagingRoot: string,
  homeConfig: string,
  childRows: readonly LedgerRow[],
  createdDirs: readonly string[],
): RevertValidationFailure | null {
  const kind = statEntryState(stagingRoot).kind;
  if (kind === "missing") return null;
  if (kind !== "directory") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      "Staging path is not a directory.",
      stagingRoot,
    );
  }
  const knownStagingPaths = collectKnownStagingPaths(
    homeConfig,
    childRows,
    createdDirs,
  );
  for (const dir of ["", ...createdDirs]) {
    const err = inspectStagingDirectory(stagingRoot, dir, knownStagingPaths);
    if (err !== null) return err;
  }
  return null;
}

function inspectDirectoryPostApply(
  dir: string,
  homeConfig: string,
  checkoutConfig: string,
  knownPaths: ReadonlySet<string>,
  carryPaths: string[],
): RevertValidationFailure | null {
  const fullDir = dir === "" ? homeConfig : join(homeConfig, dir);
  if (statEntryState(fullDir).kind !== "directory") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
      `Created folder changed since apply: ${dir || ".config"}`,
      fullDir,
    );
  }
  for (const name of readdirSync(fullDir).sort()) {
    const rel = dir === "" ? name : `${dir}/${name}`;
    if (knownPaths.has(rel)) continue;
    if (statEntryState(join(checkoutConfig, rel)).kind !== "missing") {
      return revertValidationFail(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
        `Post-apply entry collides with checkout: ${rel}`,
        rel,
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

export function validateRevertTreeEntries(
  childrenInHomeConfig: boolean,
  childRoot: string,
  homeConfig: string,
  stagingRoot: string,
  checkoutConfig: string,
  childRows: readonly LedgerRow[],
  createdDirs: readonly string[],
):
  | { readonly ok: true; readonly carryPaths: readonly string[] }
  | RevertValidationFailure {
  if (statEntryState(childRoot).kind === "directory") {
    const special = findReachableSpecial(childRoot, childRoot);
    if (special !== null) {
      return revertValidationFail(
        "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
        `Live socket or pipe reachable at ${special}; stop its owner first.`,
        special,
      );
    }
  }
  if (childrenInHomeConfig) {
    const knownPaths = new Set<string>([
      ...createdDirs,
      ...childRows.map((row) => relative(homeConfig, row.destination)),
    ]);
    return validatePostApplyEntries(
      homeConfig,
      checkoutConfig,
      createdDirs,
      knownPaths,
    );
  }
  const stagingError = validateStagingEntries(
    stagingRoot,
    homeConfig,
    childRows,
    createdDirs,
  );
  if (stagingError !== null) return stagingError;
  return { ok: true, carryPaths: [] };
}
