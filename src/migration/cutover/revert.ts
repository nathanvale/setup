import type { StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { LinkGroup } from "../../install/rules.ts";
import { findGroupLedgerDirs } from "../ledger/store.ts";
import type { LedgerRow } from "../ledger/types.ts";
import type { BeforeTransactionHook } from "../split/apply.ts";
import type { RevertValidationFailure } from "../split/revert-confinement.ts";
import { revertValidationFail } from "../split/revert-confinement.ts";
import { isMissingPath } from "../split/revert-validate.ts";
import type { RevertProgressHook } from "../split/reverter.ts";
import {
  isSymlinkWithTarget,
  runCutoverRevertTransaction,
  type ValidatedCutoverRevert,
  validateCutoverRevertLedger,
  validateCutoverRowBase,
} from "./revert-shared.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type LayerCutoverRevertOptions = {
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly onBeforeTransaction?: BeforeTransactionHook;
  readonly onRevertProgress?: RevertProgressHook;
};

type RepointPresence = {
  readonly destIsOrig: boolean;
  readonly destIsNew: boolean;
  readonly tempMissing: boolean;
  readonly tempIsNew: boolean;
  readonly tempIsOrig: boolean;
};

function isValidStartedBoundary(p: RepointPresence): boolean {
  return (
    (p.destIsOrig && (p.tempMissing || p.tempIsNew)) ||
    (p.destIsNew && p.tempMissing)
  );
}

function isValidRevertingBoundary(p: RepointPresence): boolean {
  return (
    (p.destIsOrig && (p.tempMissing || p.tempIsNew || p.tempIsOrig)) ||
    (p.destIsNew && (p.tempMissing || p.tempIsOrig))
  );
}

function isRepointBoundaryValid(
  state: LedgerRow["state"],
  presence: RepointPresence,
): boolean {
  if (state === "planned" || state === "reverted") {
    return presence.destIsOrig && presence.tempMissing;
  }
  if (state === "done") {
    return presence.destIsNew && presence.tempMissing;
  }
  if (state === "started") {
    return isValidStartedBoundary(presence);
  }
  return isValidRevertingBoundary(presence);
}

function validateRepointRow(row: LedgerRow): RevertValidationFailure | null {
  const origTarget = row.before.linkTarget;
  const newTarget = row.after.linkTarget;
  if (origTarget === null || newTarget === null) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "Layer-cutover link row is missing before or after linkTarget.",
      row.destination,
    );
  }
  const tempPath = `${row.destination}.setup-tmp`;
  const presence: RepointPresence = {
    destIsOrig: isSymlinkWithTarget(row.destination, origTarget),
    destIsNew: isSymlinkWithTarget(row.destination, newTarget),
    tempMissing: isMissingPath(tempPath),
    tempIsNew: isSymlinkWithTarget(tempPath, newTarget),
    tempIsOrig: isSymlinkWithTarget(tempPath, origTarget),
  };
  if (isRepointBoundaryValid(row.state, presence)) return null;
  return revertValidationFail(
    "DOMAIN_MIGRATION_REVERT_CONFLICT",
    `Link row is outside valid ${row.state} boundaries: ${row.destination}`,
    row.destination,
  );
}

function validateSingleRow(row: LedgerRow): RevertValidationFailure | null {
  return validateCutoverRowBase({
    row,
    expectedStep: "layer-cutover",
    expectedAction: "link",
    validateActive: validateRepointRow,
  });
}

function validateLayerCutoverRevert(
  stateRoot: string,
  group: LinkGroup,
): ValidatedCutoverRevert | RevertValidationFailure {
  return validateCutoverRevertLedger({
    dirs: findGroupLedgerDirs(stateRoot, group),
    stateRoot,
    label: `layer-cutover (group ${group})`,
    validateRow: validateSingleRow,
  });
}

export function runLayerCutoverRevert(
  group: LinkGroup,
  options: LayerCutoverRevertOptions,
  stateCapability: StateCapability<"migration.step">,
) {
  return runCutoverRevertTransaction({
    step: "layer-cutover",
    label: `layer-cutover (${group})`,
    scopeKeys: [`layer-cutover-${group}`, "config-split"],
    facts: { action: "revert", step: "layer-cutover", group },
    summary: { step: "layer-cutover", group },
    formatSuccessMessage: (rowsUndone) =>
      `Reverted layer-cutover for group ${group}: ${String(rowsUndone)} link(s) restored.`,
    group,
    state: options.state,
    stateCapability,
    validate: () => validateLayerCutoverRevert(options.stateRoot, group),
    ...(options.onBeforeTransaction === undefined
      ? {}
      : { onBeforeTransaction: options.onBeforeTransaction }),
    ...(options.onRevertProgress === undefined
      ? {}
      : { onRevertProgress: options.onRevertProgress }),
  });
}
