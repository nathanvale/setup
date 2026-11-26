import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  expandHomePath,
  type HarnessName,
  type OwnedKeyFileSpec,
  ownedKeyManifestsForProfile,
  type PointerEntry,
  pointersForProfile,
} from "../../install/rules.ts";
import { resolvePathSafely } from "../../shared/filesystem.ts";
import {
  isPlainObject,
  replaceSupersededHooksInDoc,
  validateDocStructureForSpec,
} from "../../shared/owned-key-doc.ts";
import { loadOwnedKeySpecs } from "../../shared/owned-keys.ts";
import { findLinkedPathInHome } from "../../shared/pointers.ts";
import { findStepLedgerDirs } from "../ledger/store.ts";
import {
  isMissingFsError,
  type LedgerRow,
  missingEntryState,
  statEntryState,
} from "../ledger/types.ts";
import { checkRouteFiles, computeOldCheckoutRoots } from "../route-check.ts";
import { isPathInsideRoots, parseMigrationConfig } from "../rules.ts";

export type HarnessCutoverGateCause =
  | "DOMAIN_MIGRATION_LEDGER_EXISTS"
  | "DOMAIN_MIGRATION_ROUTES_OLD"
  | "DOMAIN_SETUP_HARNESS_LINKED"
  | "DOMAIN_MIGRATION_LINK_FOREIGN"
  | "DOMAIN_SETUP_SETTINGS_INVALID_JSON"
  | "DOMAIN_MIGRATION_CROSS_DEVICE"
  | "DOMAIN_MIGRATION_PRECONDITION_FAILED";

export type HarnessCutoverGateFailure = {
  readonly ok: false;
  readonly causeCode: HarnessCutoverGateCause;
  readonly message: string;
  readonly detail: string;
};

export type PlannedHarnessFile = {
  readonly harness: HarnessName;
  readonly kind: "pointer" | "owned-key";
  readonly priorKind: "symlink" | "file";
  readonly destination: string;
  readonly content: Buffer;
  readonly hooksReplaced: boolean;
  readonly row: LedgerRow;
};

export type PlannedHarnessCutover = {
  readonly items: readonly PlannedHarnessFile[];
  readonly rows: readonly LedgerRow[];
  readonly counts: {
    readonly total: number;
    readonly pointers: number;
    readonly ownedKeys: number;
  };
};

export type PreparedHarnessCutover =
  | {
      readonly ok: true;
      readonly plan: PlannedHarnessCutover;
    }
  | HarnessCutoverGateFailure;

export type DeviceIdReader = (targetPath: string) => bigint;

export type HarnessCutoverReadOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly getDeviceId?: DeviceIdReader;
};

function defaultDeviceId(targetPath: string): bigint {
  return lstatSync(targetPath, { bigint: true }).dev;
}

function lstatOrNull(filePath: string) {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isMissingFsError(error)) return null;
    throw error;
  }
}

function findNearestExistingAncestor(targetPath: string): string {
  let current = targetPath;
  while (true) {
    try {
      statSync(current);
      return current;
    } catch (error) {
      if (!isMissingFsError(error)) throw error;
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
    }
  }
}

function checkLedgerGate(stateRoot: string): HarnessCutoverGateFailure | null {
  const existing = findStepLedgerDirs(stateRoot, "harness-cutover");
  if (existing.length === 0) return null;
  return {
    ok: false,
    causeCode: "DOMAIN_MIGRATION_LEDGER_EXISTS",
    message: "A harness-cutover ledger already exists.",
    detail: existing[0] ?? "",
  };
}

function checkRoutesGate(
  repoRoot: string,
  home: string,
): HarnessCutoverGateFailure | null {
  let routeFiles: readonly string[];
  try {
    const raw: unknown = JSON.parse(
      readFileSync(join(repoRoot, "migration.json"), "utf8"),
    );
    routeFiles = parseMigrationConfig(raw).routeFiles;
  } catch (error) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_ROUTES_OLD",
      message: "Failed to read migration.json route files.",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  const issues = checkRouteFiles(routeFiles, home, { requireExisting: true });
  if (issues.length === 0) return null;
  const first = issues[0];
  const detail =
    first === undefined
      ? "route issue"
      : `${first.file}:${first.line} (${first.route})`;
  return {
    ok: false,
    causeCode: "DOMAIN_MIGRATION_ROUTES_OLD",
    message: `Refused: ${String(issues.length)} route issue(s) remain in migration.json route files.`,
    detail,
  };
}

function checkAncestorsGate(
  destinations: readonly string[],
  home: string,
): HarnessCutoverGateFailure | null {
  for (const destination of destinations) {
    const linkedAncestor = findLinkedPathInHome(dirname(destination), home);
    if (linkedAncestor !== null) {
      return {
        ok: false,
        causeCode: "DOMAIN_SETUP_HARNESS_LINKED",
        message: `Refused: harness ancestor folder is a symlink: ${linkedAncestor}`,
        detail: linkedAncestor,
      };
    }
  }
  return null;
}

function checkLinkOwnerGate(
  destinations: readonly string[],
  oldRoots: readonly string[],
): HarnessCutoverGateFailure | null {
  for (const destination of destinations) {
    const stat = lstatOrNull(destination);
    if (stat === null || !stat.isSymbolicLink()) continue;
    const resolved = resolvePathSafely(destination);
    if (resolved === null || !isPathInsideRoots(resolved, oldRoots)) {
      return {
        ok: false,
        causeCode: "DOMAIN_MIGRATION_LINK_FOREIGN",
        message: `Refused: linked harness destination points outside the old checkout: ${destination}`,
        detail: resolved ?? destination,
      };
    }
  }
  return null;
}

type InspectedOwnedKeyTarget = {
  readonly spec: OwnedKeyFileSpec;
  readonly destination: string;
  readonly priorKind: "symlink" | "file";
  readonly rawBytes: Buffer;
  readonly doc: object;
};

function inspectOwnedKeyTarget(
  spec: OwnedKeyFileSpec,
  home: string,
):
  | { readonly ok: true; readonly target: InspectedOwnedKeyTarget | null }
  | HarnessCutoverGateFailure {
  const destination = expandHomePath(spec.file, home);
  const stat = lstatOrNull(destination);
  if (stat === null) return { ok: true, target: null };
  const priorKind: "symlink" | "file" = stat.isSymbolicLink()
    ? "symlink"
    : "file";

  let rawBytes: Buffer;
  try {
    rawBytes = readFileSync(destination);
  } catch (error) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
      message: `Refused: owned-key target is missing or unreadable: ${destination}`,
      detail: error instanceof Error ? error.message : destination,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
      message: `Refused: owned-key target is not valid JSON: ${destination}`,
      detail: destination,
    };
  }
  if (!isPlainObject(parsed) || typeof parsed !== "object" || parsed === null) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
      message: `Refused: owned-key target JSON root must be an object: ${destination}`,
      detail: destination,
    };
  }
  const structureIssue = validateDocStructureForSpec(parsed, spec);
  if (structureIssue !== null) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
      message: `Refused: ${structureIssue}`,
      detail: destination,
    };
  }
  return {
    ok: true,
    target: { spec, destination, priorKind, rawBytes, doc: parsed },
  };
}

function buildPointerPlanItems(
  pointers: readonly PointerEntry[],
  repoRoot: string,
  home: string,
): readonly PlannedHarnessFile[] {
  const items: PlannedHarnessFile[] = [];
  for (const entry of pointers) {
    const destination = expandHomePath(entry.destination, home);
    const stat = lstatOrNull(destination);
    if (stat === null || !stat.isSymbolicLink()) continue;
    const content = readFileSync(join(repoRoot, entry.source));
    const row: LedgerRow = {
      step: "harness-cutover",
      action: "file",
      destination,
      before: statEntryState(destination),
      after: missingEntryState(),
      state: "planned",
    };
    items.push({
      harness: entry.harness,
      kind: "pointer",
      priorKind: "symlink",
      destination,
      content,
      hooksReplaced: false,
      row,
    });
  }
  return items;
}

function buildOwnedKeyPlanItems(
  targets: readonly InspectedOwnedKeyTarget[],
): readonly PlannedHarnessFile[] {
  const items: PlannedHarnessFile[] = [];
  for (const target of targets) {
    const cloned: unknown = structuredClone(target.doc);
    if (typeof cloned !== "object" || cloned === null) continue;
    const hooksReplaced = replaceSupersededHooksInDoc(cloned, target.spec);
    if (target.priorKind === "file" && !hooksReplaced) continue;
    const content = hooksReplaced
      ? Buffer.from(`${JSON.stringify(cloned, null, 2)}\n`, "utf8")
      : target.rawBytes;
    const row: LedgerRow = {
      step: "harness-cutover",
      action: "file",
      destination: target.destination,
      before: statEntryState(target.destination),
      after: missingEntryState(),
      state: "planned",
    };
    items.push({
      harness: target.spec.harness,
      kind: "owned-key",
      priorKind: target.priorKind,
      destination: target.destination,
      content,
      hooksReplaced,
      row,
    });
  }
  return items;
}

function checkDeviceGate(
  stateRoot: string,
  items: readonly PlannedHarnessFile[],
  getDeviceId: DeviceIdReader,
): HarnessCutoverGateFailure | null {
  if (items.length === 0) return null;
  const ledgerAncestor = findNearestExistingAncestor(
    join(stateRoot, "migration"),
  );
  const ledgerDev = getDeviceId(ledgerAncestor);
  for (const item of items) {
    const destDev = getDeviceId(item.destination);
    if (destDev !== ledgerDev) {
      return {
        ok: false,
        causeCode: "DOMAIN_MIGRATION_CROSS_DEVICE",
        message:
          "The migration ledger folder and harness destination are on different devices.",
        detail: `${ledgerAncestor} != ${item.destination}`,
      };
    }
  }
  return null;
}

export function prepareHarnessCutover(
  options: HarnessCutoverReadOptions,
): PreparedHarnessCutover {
  const ledgerError = checkLedgerGate(options.stateRoot);
  if (ledgerError !== null) return ledgerError;

  const routesError = checkRoutesGate(options.repoRoot, options.home);
  if (routesError !== null) return routesError;

  const pointers = pointersForProfile("desktop");
  const loadedOwnedKeys = loadOwnedKeySpecs(
    options.repoRoot,
    ownedKeyManifestsForProfile("desktop"),
  );
  if (!loadedOwnedKeys.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      message: "Owned-key manifests are invalid.",
      detail: loadedOwnedKeys.errors[0]?.reason ?? "owned-key",
    };
  }

  const allDestinations = [
    ...pointers.map((entry) => expandHomePath(entry.destination, options.home)),
    ...loadedOwnedKeys.specs.map((spec) =>
      expandHomePath(spec.file, options.home),
    ),
  ];

  const ancestorError = checkAncestorsGate(allDestinations, options.home);
  if (ancestorError !== null) return ancestorError;

  const oldRoots = computeOldCheckoutRoots(options.home);
  const linkOwnerError = checkLinkOwnerGate(allDestinations, oldRoots);
  if (linkOwnerError !== null) return linkOwnerError;

  const ownedKeyTargets: InspectedOwnedKeyTarget[] = [];
  for (const spec of loadedOwnedKeys.specs) {
    const inspected = inspectOwnedKeyTarget(spec, options.home);
    if (!inspected.ok) return inspected;
    if (inspected.target !== null) ownedKeyTargets.push(inspected.target);
  }

  const pointerItems = buildPointerPlanItems(
    pointers,
    options.repoRoot,
    options.home,
  );
  const ownedKeyItems = buildOwnedKeyPlanItems(ownedKeyTargets);
  const items = [...pointerItems, ...ownedKeyItems];

  const deviceError = checkDeviceGate(
    options.stateRoot,
    items,
    options.getDeviceId ?? defaultDeviceId,
  );
  if (deviceError !== null) return deviceError;

  return {
    ok: true,
    plan: {
      items,
      rows: items.map((item) => item.row),
      counts: {
        total: items.length,
        pointers: pointerItems.length,
        ownedKeys: ownedKeyItems.length,
      },
    },
  };
}
