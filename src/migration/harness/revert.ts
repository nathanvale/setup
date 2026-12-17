import type { StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  isSymlinkWithTarget,
  runCutoverRevertTransaction,
  type ValidatedCutoverRevert,
  validateCutoverRevertLedger,
  validateCutoverRowBase,
} from "../cutover/revert-shared.ts";
import { findStepLedgerDirs } from "../ledger/store.ts";
import { type LedgerRow, statEntryState } from "../ledger/types.ts";
import type { BeforeTransactionHook } from "../split/apply.ts";
import type { RevertValidationFailure } from "../split/revert-confinement.ts";
import { revertValidationFail } from "../split/revert-confinement.ts";
import { isMissingPath } from "../split/revert-validate.ts";
import type { RevertProgressHook } from "../split/reverter.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type HarnessCutoverRevertOptions = {
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly onBeforeTransaction?: BeforeTransactionHook;
  readonly onRevertProgress?: RevertProgressHook;
};

function isRegularFileMatchingAfter(row: LedgerRow): boolean {
  const entry = statEntryState(row.destination);
  if (entry.kind !== "file") return false;
  if (row.after.inode !== null && entry.inode !== row.after.inode) return false;
  if (row.after.size !== null && entry.size !== row.after.size) return false;
  return true;
}

type PointerReplacePresence = {
  readonly destIsOrig: boolean;
  readonly destIsFile: boolean;
  readonly destMatchesDoneFile: boolean;
  readonly tempMissing: boolean;
  readonly tempIsFile: boolean;
  readonly tempIsOrig: boolean;
};

function isValidBoundary(
  state: LedgerRow["state"],
  p: PointerReplacePresence,
): boolean {
  if (state === "planned" || state === "reverted") {
    return p.destIsOrig && p.tempMissing;
  }
  if (state === "done") {
    return p.destMatchesDoneFile && p.tempMissing;
  }
  if (state === "started") {
    return (
      (p.destIsOrig && (p.tempMissing || p.tempIsFile)) ||
      (p.destIsFile && p.tempMissing)
    );
  }
  return (
    (p.destIsOrig && (p.tempMissing || p.tempIsFile || p.tempIsOrig)) ||
    (p.destIsFile && (p.tempMissing || p.tempIsOrig))
  );
}

function validatePointerRow(row: LedgerRow): RevertValidationFailure | null {
  const origTarget = row.before.linkTarget;
  if (origTarget === null) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      "Harness-cutover file row is missing before linkTarget.",
      row.destination,
    );
  }
  const tempPath = `${row.destination}.setup-tmp`;
  const tempState = statEntryState(tempPath);
  const presence: PointerReplacePresence = {
    destIsOrig: isSymlinkWithTarget(row.destination, origTarget),
    destIsFile: statEntryState(row.destination).kind === "file",
    destMatchesDoneFile: isRegularFileMatchingAfter(row),
    tempMissing: isMissingPath(tempPath),
    tempIsFile: tempState.kind === "file",
    tempIsOrig:
      tempState.kind === "symlink" && tempState.linkTarget === origTarget,
  };
  if (isValidBoundary(row.state, presence)) return null;
  return revertValidationFail(
    "DOMAIN_MIGRATION_REVERT_CONFLICT",
    `Harness-cutover row is outside valid ${row.state} boundaries: ${row.destination}`,
    row.destination,
  );
}

function validateSingleRow(row: LedgerRow): RevertValidationFailure | null {
  return validateCutoverRowBase({
    row,
    expectedStep: "harness-cutover",
    expectedAction: "file",
    validateActive: validatePointerRow,
  });
}

function validateHarnessCutoverRevert(
  stateRoot: string,
): ValidatedCutoverRevert | RevertValidationFailure {
  return validateCutoverRevertLedger({
    dirs: findStepLedgerDirs(stateRoot, "harness-cutover"),
    stateRoot,
    label: "harness-cutover",
    validateRow: validateSingleRow,
  });
}

export function runHarnessCutoverRevert(
  options: HarnessCutoverRevertOptions,
  stateCapability: StateCapability<"migration.step">,
) {
  return runCutoverRevertTransaction({
    step: "harness-cutover",
    label: "harness-cutover",
    scopeKeys: ["harness-cutover"],
    facts: { action: "revert", step: "harness-cutover" },
    summary: { step: "harness-cutover" },
    formatSuccessMessage: (rowsUndone) =>
      `Reverted harness-cutover: ${String(rowsUndone)} pointer link(s) restored.`,
    state: options.state,
    stateCapability,
    validate: () => validateHarnessCutoverRevert(options.stateRoot),
    ...(options.onBeforeTransaction === undefined
      ? {}
      : { onBeforeTransaction: options.onBeforeTransaction }),
    ...(options.onRevertProgress === undefined
      ? {}
      : { onRevertProgress: options.onRevertProgress }),
  });
}
