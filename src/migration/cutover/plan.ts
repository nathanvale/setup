import { lstatSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  expandHomePath,
  type LinkEntry,
  type LinkGroup,
  linksForProfile,
  resolveProfile,
} from "../../install/rules.ts";
import { readLinkMapFile, resolvePathSafely } from "../../shared/filesystem.ts";
import {
  findGroupLedgerDirs,
  findStepLedgerDirs,
  inspectRegularFileStatus,
  ledgerHandleForDir,
  readLedgerFile,
} from "../ledger/store.ts";
import {
  type EntryState,
  isMissingFsError,
  type LedgerRow,
  missingEntryState,
  statEntryState,
} from "../ledger/types.ts";
import { computeOldCheckoutRoots } from "../route-check.ts";
import { isPathInsideRoots } from "../rules.ts";

type LayerCutoverGateCause =
  | "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE"
  | "DOMAIN_MIGRATION_LEDGER_EXISTS"
  | "DOMAIN_MIGRATION_DESTINATION_REAL"
  | "DOMAIN_MIGRATION_PRECONDITION_FAILED";

export type LayerCutoverGateFailure = {
  readonly ok: false;
  readonly causeCode: LayerCutoverGateCause;
  readonly message: string;
  readonly detail: string;
};

type LayerCutoverCounts = {
  readonly repoint: number;
  readonly unchanged: number;
};

export type PlannedLayerCutover = {
  readonly ok: true;
  readonly group: LinkGroup;
  readonly rows: readonly LedgerRow[];
  readonly counts: LayerCutoverCounts;
};

type PrepareLayerCutoverOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly repoRoot: string;
  readonly platform: string;
  readonly group: LinkGroup;
};

function gateFail(
  causeCode: LayerCutoverGateCause,
  message: string,
  detail: string,
): LayerCutoverGateFailure {
  return { ok: false, causeCode, message, detail };
}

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

function pathExists(fullPath: string): boolean {
  try {
    lstatSync(fullPath);
    return true;
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
}

function computeSetupCheckoutRoots(repoRoot: string): readonly string[] {
  const roots = new Set<string>([resolve(repoRoot)]);
  const resolved = resolvePathSafely(repoRoot);
  if (resolved !== null) roots.add(resolved);
  return [...roots];
}

export function isSymlinkInsideRoots(
  linkPath: string,
  roots: readonly string[],
): boolean {
  let raw: string;
  try {
    const stat = lstatSync(linkPath);
    if (!stat.isSymbolicLink()) return false;
    raw = readlinkSync(linkPath);
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
  const absRaw = isAbsolute(raw)
    ? resolve(raw)
    : resolve(dirname(linkPath), raw);
  const resolved = resolvePathSafely(linkPath);
  return (
    (resolved !== null && isPathInsideRoots(resolved, roots)) ||
    isPathInsideRoots(absRaw, roots)
  );
}

function readDoneConfigSplitRows(
  stateRoot: string,
):
  | { readonly ok: true; readonly rows: readonly LedgerRow[] }
  | LayerCutoverGateFailure {
  const dirs = findStepLedgerDirs(stateRoot, "config-split");
  const latestDir = dirs[dirs.length - 1];
  if (latestDir === undefined) {
    return gateFail(
      "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE",
      "Refused: config-split has not completed. Run setup migration apply config-split first.",
      stateRoot,
    );
  }
  const handle = ledgerHandleForDir(latestDir);
  if (inspectRegularFileStatus(handle.revertedPath) !== "missing") {
    return gateFail(
      "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE",
      "Refused: the latest config-split ledger was reverted. Run setup migration apply config-split first.",
      latestDir,
    );
  }
  const rows = readLedgerFile(handle.ledgerPath);
  if (
    rows === null ||
    rows.length === 0 ||
    rows.some((row) => row.step !== "config-split" || row.state !== "done")
  ) {
    return gateFail(
      "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE",
      "Refused: the latest config-split ledger is not done. Run setup migration apply config-split first.",
      handle.ledgerPath,
    );
  }
  return { ok: true, rows };
}

function checkGroupLedgerGate(
  stateRoot: string,
  group: LinkGroup,
): LayerCutoverGateFailure | null {
  const dirs = findGroupLedgerDirs(stateRoot, group);
  const latestDir = dirs[dirs.length - 1];
  if (latestDir === undefined) return null;
  const handle = ledgerHandleForDir(latestDir);
  if (inspectRegularFileStatus(handle.revertedPath) === "regular") {
    return null;
  }
  return gateFail(
    "DOMAIN_MIGRATION_LEDGER_EXISTS",
    `Refused: an un-reverted layer-cutover ledger already exists for group ${group} at ${latestDir}. Revert it before applying again.`,
    latestDir,
  );
}

type GroupLinkTarget = {
  readonly destination: string;
  readonly source: string;
};

function collectGroupLinkTargets(
  entries: readonly LinkEntry[],
  configSplitRows: readonly LedgerRow[],
  home: string,
  repoRoot: string,
): readonly GroupLinkTarget[] {
  const byDestination = new Map<string, GroupLinkTarget>();
  for (const entry of entries) {
    const destination = resolve(expandHomePath(entry.destination, home));
    const source = resolve(repoRoot, entry.source);
    byDestination.set(destination, { destination, source });
  }
  for (const row of configSplitRows) {
    if (row.action !== "link") continue;
    const normalizedDest = resolve(row.destination);
    const matched = byDestination.get(normalizedDest);
    if (matched !== undefined) {
      byDestination.set(normalizedDest, matched);
    }
  }
  return [...byDestination.values()];
}

type RowPlanOutcome =
  | { readonly ok: true; readonly row: LedgerRow; readonly repoint: boolean }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_MIGRATION_PRECONDITION_FAILED"
        | "DOMAIN_MIGRATION_DESTINATION_REAL";
      readonly path: string;
      readonly reason: string;
    };

function planSingleTarget(
  target: GroupLinkTarget,
  oldRoots: readonly string[],
  setupRoots: readonly string[],
): RowPlanOutcome {
  if (!pathExists(target.source)) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      path: target.source,
      reason: `missing setup source ${target.source}`,
    };
  }
  const tempPath = `${target.destination}.setup-tmp`;
  if (pathExists(tempPath)) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      path: tempPath,
      reason: `leftover temporary path ${tempPath}`,
    };
  }

  const before = statEntryState(target.destination);
  if (before.kind === "missing") {
    return {
      ok: true,
      repoint: false,
      row: {
        step: "layer-cutover",
        action: "link",
        destination: target.destination,
        before,
        after: before,
        state: "done",
      },
    };
  }
  if (before.kind !== "symlink") {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL",
      path: target.destination,
      reason: `${target.destination} is a real ${before.kind}`,
    };
  }
  if (isSymlinkInsideRoots(target.destination, oldRoots)) {
    return {
      ok: true,
      repoint: true,
      row: {
        step: "layer-cutover",
        action: "link",
        destination: target.destination,
        before,
        after: {
          ...missingEntryState(),
          kind: "symlink",
          linkTarget: target.source,
        },
        state: "planned",
      },
    };
  }
  if (isSymlinkInsideRoots(target.destination, setupRoots)) {
    return {
      ok: true,
      repoint: false,
      row: {
        step: "layer-cutover",
        action: "link",
        destination: target.destination,
        before,
        after: before,
        state: "done",
      },
    };
  }
  return {
    ok: false,
    causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL",
    path: target.destination,
    reason: `${target.destination} links outside old checkout, graveyard, and setup`,
  };
}

export function prepareLayerCutover(
  options: PrepareLayerCutoverOptions,
): PlannedLayerCutover | LayerCutoverGateFailure {
  const split = readDoneConfigSplitRows(options.stateRoot);
  if (!split.ok) return split;

  const ledgerFailure = checkGroupLedgerGate(options.stateRoot, options.group);
  if (ledgerFailure !== null) return ledgerFailure;

  const profile = resolveProfile(undefined, options.platform);
  const groupEntries = linksForProfile(
    readLinkMapFile(options.repoRoot),
    profile,
  ).filter((entry) => entry.group === options.group);
  if (groupEntries.length === 0) {
    return gateFail(
      "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      `Refused: link group ${options.group} has no rows for profile ${profile}.`,
      options.group,
    );
  }

  const targets = collectGroupLinkTargets(
    groupEntries,
    split.rows,
    options.home,
    options.repoRoot,
  );
  const oldRoots = computeOldCheckoutRoots(options.home);
  const setupRoots = computeSetupCheckoutRoots(options.repoRoot);

  const rows: LedgerRow[] = [];
  const preconditionFailures: {
    readonly path: string;
    readonly reason: string;
  }[] = [];
  const realFailures: { readonly path: string; readonly reason: string }[] = [];
  let repoint = 0;
  let unchanged = 0;

  for (const target of targets) {
    const outcome = planSingleTarget(target, oldRoots, setupRoots);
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
    if (outcome.repoint) {
      repoint += 1;
    } else {
      unchanged += 1;
    }
  }

  if (preconditionFailures.length > 0) {
    return gateFail(
      "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      `Refused: ${preconditionFailures.map((item) => item.reason).join("; ")}.`,
      preconditionFailures.map((item) => item.path).join(", "),
    );
  }
  if (realFailures.length > 0) {
    return gateFail(
      "DOMAIN_MIGRATION_DESTINATION_REAL",
      `Refused: ${realFailures.map((item) => item.reason).join("; ")}.`,
      realFailures.map((item) => item.path).join(", "),
    );
  }

  return {
    ok: true,
    group: options.group,
    rows,
    counts: { repoint, unchanged },
  };
}
