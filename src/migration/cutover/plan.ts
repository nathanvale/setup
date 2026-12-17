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
  isMissingFsError,
  type LedgerRow,
  missingEntryState,
} from "../ledger/types.ts";
import { computeOldCheckoutRoots } from "../route-check.ts";
import { isPathInsideRoots } from "../rules.ts";
import {
  collectPlannedCutoverRows,
  findActiveLedgerDir,
  inspectCutoverDestinationBeforeSymlink,
  isPathPresent,
  type PlanTargetOutcome,
} from "./plan-shared.ts";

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
  const latestDir = findActiveLedgerDir(findGroupLedgerDirs(stateRoot, group));
  if (latestDir === null) return null;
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

function planSingleTarget(
  target: GroupLinkTarget,
  oldRoots: readonly string[],
  setupRoots: readonly string[],
): PlanTargetOutcome {
  if (!isPathPresent(target.source)) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      path: target.source,
      reason: `missing setup source ${target.source}`,
    };
  }
  const tempPath = `${target.destination}.setup-tmp`;
  if (isPathPresent(tempPath)) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      path: tempPath,
      reason: `leftover temporary path ${tempPath}`,
    };
  }

  const inspected = inspectCutoverDestinationBeforeSymlink(
    target.destination,
    "layer-cutover",
    "link",
  );
  if (inspected.kind === "outcome") return inspected.outcome;
  const { before } = inspected;
  if (isSymlinkInsideRoots(target.destination, oldRoots)) {
    return {
      ok: true,
      active: true,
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
      active: false,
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

  const collected = collectPlannedCutoverRows(targets, (target) =>
    planSingleTarget(target, oldRoots, setupRoots),
  );
  if (!collected.ok) {
    return gateFail(collected.causeCode, collected.message, collected.detail);
  }

  return {
    ok: true,
    group: options.group,
    rows: collected.rows,
    counts: {
      repoint: collected.activeCount,
      unchanged: collected.unchangedCount,
    },
  };
}
