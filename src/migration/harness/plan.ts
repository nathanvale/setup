import { lstatSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  expandHomePath,
  type HarnessName,
  type PointerEntry,
  pointersForProfile,
  resolveProfile,
} from "../../install/rules.ts";
import { findLinkedPathInHome } from "../../shared/pointers.ts";
import { isSymlinkInsideRoots } from "../cutover/plan.ts";
import {
  collectPlannedCutoverRows,
  findActiveLedgerDir,
  inspectCutoverDestinationBeforeSymlink,
  isPathPresent,
  type PlanTargetOutcome,
} from "../cutover/plan-shared.ts";
import { findStepLedgerDirs } from "../ledger/store.ts";
import {
  isMissingFsError,
  type LedgerRow,
  missingEntryState,
} from "../ledger/types.ts";
import { computeOldCheckoutRoots } from "../route-check.ts";

type HarnessCutoverGateCause =
  | "DOMAIN_MIGRATION_LEDGER_EXISTS"
  | "DOMAIN_MIGRATION_DESTINATION_REAL"
  | "DOMAIN_MIGRATION_PRECONDITION_FAILED";

export type HarnessCutoverGateFailure = {
  readonly ok: false;
  readonly causeCode: HarnessCutoverGateCause;
  readonly message: string;
  readonly detail: string;
};

type HarnessCutoverCounts = {
  readonly convert: number;
  readonly unchanged: number;
};

type HarnessCutoverTarget = {
  readonly harness: HarnessName;
  readonly destination: string;
  readonly source: string;
};

export type PlannedHarnessCutover = {
  readonly ok: true;
  readonly rows: readonly LedgerRow[];
  readonly sourcesByDestination: ReadonlyMap<string, string>;
  readonly counts: HarnessCutoverCounts;
};

type PrepareHarnessCutoverOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly repoRoot: string;
  readonly platform: string;
};

function gateFail(
  causeCode: HarnessCutoverGateCause,
  message: string,
  detail: string,
): HarnessCutoverGateFailure {
  return { ok: false, causeCode, message, detail };
}

function isRegularFile(fullPath: string): boolean {
  try {
    return lstatSync(fullPath).isFile();
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
}

function checkHarnessLedgerGate(
  stateRoot: string,
): HarnessCutoverGateFailure | null {
  const latestDir = findActiveLedgerDir(
    findStepLedgerDirs(stateRoot, "harness-cutover"),
  );
  if (latestDir === null) return null;
  return gateFail(
    "DOMAIN_MIGRATION_LEDGER_EXISTS",
    `Refused: an un-reverted harness-cutover ledger already exists at ${latestDir}. Repair: run setup migration revert harness-cutover before applying again.`,
    latestDir,
  );
}

function collectPointerTargets(
  entries: readonly PointerEntry[],
  home: string,
  repoRoot: string,
): readonly HarnessCutoverTarget[] {
  return entries.map((entry) => ({
    harness: entry.harness,
    destination: resolve(expandHomePath(entry.destination, home)),
    source: resolve(repoRoot, entry.source),
  }));
}

function planSinglePointerTarget(
  target: HarnessCutoverTarget,
  home: string,
  oldRoots: readonly string[],
): PlanTargetOutcome {
  if (!isRegularFile(target.source)) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      path: target.source,
      reason: `missing setup pointer source ${target.source}`,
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
  const linkedAncestor = findLinkedPathInHome(
    dirname(target.destination),
    home,
  );
  if (linkedAncestor !== null) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL",
      path: linkedAncestor,
      reason: `ancestor ${linkedAncestor} of ${target.destination} is a symlink`,
    };
  }

  const inspected = inspectCutoverDestinationBeforeSymlink(
    target.destination,
    "harness-cutover",
    "file",
  );
  if (inspected.kind === "outcome") return inspected.outcome;
  const { before } = inspected;
  if (isSymlinkInsideRoots(target.destination, oldRoots)) {
    return {
      ok: true,
      active: true,
      row: {
        step: "harness-cutover",
        action: "file",
        destination: target.destination,
        before,
        after: {
          ...missingEntryState(),
          kind: "file",
          mode: 0o600,
        },
        state: "planned",
      },
    };
  }
  return {
    ok: false,
    causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL",
    path: target.destination,
    reason: `${target.destination} links outside old checkout and graveyard`,
  };
}

export function prepareHarnessCutover(
  options: PrepareHarnessCutoverOptions,
): PlannedHarnessCutover | HarnessCutoverGateFailure {
  const ledgerFailure = checkHarnessLedgerGate(options.stateRoot);
  if (ledgerFailure !== null) return ledgerFailure;

  const profile = resolveProfile(undefined, options.platform);
  const targets = collectPointerTargets(
    pointersForProfile(profile).filter((entry) => entry.placement === "file"),
    options.home,
    options.repoRoot,
  );
  const oldRoots = computeOldCheckoutRoots(options.home);
  const sourcesByDestination = new Map<string, string>();

  const collected = collectPlannedCutoverRows(
    targets,
    (target) => planSinglePointerTarget(target, options.home, oldRoots),
    (target) => {
      sourcesByDestination.set(target.destination, target.source);
    },
  );
  if (!collected.ok) {
    return gateFail(collected.causeCode, collected.message, collected.detail);
  }

  return {
    ok: true,
    rows: collected.rows,
    sourcesByDestination,
    counts: {
      convert: collected.activeCount,
      unchanged: collected.unchangedCount,
    },
  };
}
