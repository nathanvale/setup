import { existsSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { LinkGroup } from "../../install/rules.ts";
import {
  findGroupLedgerDirs,
  inspectRegularFileStatus,
  isRealDirectoryPath,
  ledgerHandleForDir,
  markLedgerReverted,
  readLedgerFile,
  writeLedgerRows,
} from "../ledger/store.ts";
import {
  type LedgerHandle,
  type LedgerRow,
  statEntryState,
} from "../ledger/types.ts";
import type { BeforeTransactionHook } from "../split/apply.ts";
import {
  revertFailureResult,
  runRecordedMigrationStep,
} from "../split/command-shared.ts";
import type { RevertValidationFailure } from "../split/revert-confinement.ts";
import { revertValidationFail } from "../split/revert-confinement.ts";
import { isMissingPath } from "../split/revert-validate.ts";
import type { RevertProgressHook } from "../split/reverter.ts";
import { isUnchangedRow } from "./plan.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type LayerCutoverRevertOptions = {
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly onBeforeTransaction?: BeforeTransactionHook;
  readonly onRevertProgress?: RevertProgressHook;
};

type ValidatedLayerCutoverRevert = {
  readonly ok: true;
  readonly group: LinkGroup;
  readonly handle: LedgerHandle;
  readonly rows: readonly LedgerRow[];
};

function isSymlinkWithTarget(
  fullPath: string,
  expectedTarget: string,
): boolean {
  const entry = statEntryState(fullPath);
  return entry.kind === "symlink" && entry.linkTarget === expectedTarget;
}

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
  if (
    row.step !== "layer-cutover" ||
    row.action !== "link" ||
    !isAbsolute(row.destination)
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Unsupported layer-cutover ledger row at ${row.destination}.`,
      row.destination,
    );
  }
  if (isUnchangedRow(row)) {
    if (row.state === "done" || row.state === "reverted") return null;
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Unchanged row has invalid state ${row.state}: ${row.destination}`,
      row.destination,
    );
  }
  return validateRepointRow(row);
}

function validateLayerCutoverRevert(
  stateRoot: string,
  group: LinkGroup,
): ValidatedLayerCutoverRevert | RevertValidationFailure {
  const dirs = findGroupLedgerDirs(stateRoot, group);
  const latestDir = dirs[dirs.length - 1];
  if (latestDir === undefined) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_NO_LEDGER",
      `No layer-cutover ledger exists for group ${group}.`,
      stateRoot,
    );
  }
  if (
    !isRealDirectoryPath(dirname(latestDir)) ||
    !isRealDirectoryPath(latestDir)
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `The layer-cutover ledger folder for ${group} is not a real directory.`,
      latestDir,
    );
  }
  const handle = ledgerHandleForDir(latestDir);
  const revertedStatus = inspectRegularFileStatus(handle.revertedPath);
  if (revertedStatus === "invalid") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `The reverted marker for ${group} is not a regular file.`,
      handle.revertedPath,
    );
  }
  if (revertedStatus === "regular") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_ALREADY_REVERTED",
      `The latest layer-cutover ledger for group ${group} has already been reverted.`,
      handle.dir,
    );
  }
  const rows = readLedgerFile(handle.ledgerPath);
  if (rows === null || rows.length === 0) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `The layer-cutover ledger for ${group} is missing or unreadable.`,
      handle.ledgerPath,
    );
  }
  for (const row of rows) {
    const err = validateSingleRow(row);
    if (err !== null) return err;
  }
  return { ok: true, group, handle, rows };
}

function undoRepointRow(row: LedgerRow): void {
  const origTarget = row.before.linkTarget;
  if (origTarget === null) return;
  const tempPath = `${row.destination}.setup-tmp`;
  if (isSymlinkWithTarget(row.destination, origTarget)) {
    if (!isMissingPath(tempPath)) unlinkSync(tempPath);
    return;
  }
  if (!isMissingPath(tempPath) && !isSymlinkWithTarget(tempPath, origTarget)) {
    unlinkSync(tempPath);
  }
  if (isMissingPath(tempPath)) {
    symlinkSync(origTarget, tempPath);
  }
  renameSync(tempPath, row.destination);
}

function executeLayerCutoverRevert(
  validated: ValidatedLayerCutoverRevert,
  onProgress?: RevertProgressHook,
): { readonly rowsUndone: number } {
  const rows: LedgerRow[] = [...validated.rows];
  let rowsUndone = 0;

  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (
      row === undefined ||
      row.state === "planned" ||
      row.state === "reverted"
    ) {
      continue;
    }
    if (isUnchangedRow(row)) {
      rows[index] = { ...row, state: "reverted" };
      writeLedgerRows(validated.handle, rows);
      continue;
    }
    if (row.state !== "reverting") {
      rows[index] = { ...row, state: "reverting" };
      writeLedgerRows(validated.handle, rows);
    }
    undoRepointRow(row);
    rows[index] = { ...row, state: "reverted" };
    writeLedgerRows(validated.handle, rows);
    rowsUndone += 1;
    onProgress?.({
      phase: "row-reverted",
      rowIndex: index,
      action: row.action,
      destination: row.destination,
    });
  }

  markLedgerReverted(validated.handle, {
    step: "layer-cutover",
    group: validated.group,
    revertedAt: new Date().toISOString(),
    rowsUndone,
  });

  return { rowsUndone };
}

export async function runLayerCutoverRevert(
  group: LinkGroup,
  options: LayerCutoverRevertOptions,
  stateCapability: StateCapability<"migration.step">,
) {
  const validated = validateLayerCutoverRevert(options.stateRoot, group);
  if (!validated.ok) {
    return revertFailureResult("layer-cutover", validated, group);
  }

  await options.onBeforeTransaction?.();
  const recorded = await runRecordedMigrationStep({
    action: "revert",
    label: `layer-cutover (${group})`,
    scopeKeys: [`layer-cutover-${group}`, "config-split"],
    facts: { action: "revert", step: "layer-cutover", group },
    supersedeUnresolved: true,
    state: options.state,
    stateCapability,
    prepareInside: () => {
      const inside = validateLayerCutoverRevert(options.stateRoot, group);
      return Promise.resolve(
        inside.ok
          ? { ok: true as const, value: inside }
          : { ok: false as const, failure: inside },
      );
    },
    execute: (validatedInside) =>
      executeLayerCutoverRevert(validatedInside, options.onRevertProgress),
    confirm: (_result, validatedInside) =>
      existsSync(validatedInside.handle.revertedPath),
    formatFailure: (failure) =>
      revertFailureResult("layer-cutover", failure, group),
  });

  if (recorded.status !== "completed") return recorded.result;

  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: `Reverted layer-cutover for group ${group}: ${String(recorded.executed.rowsUndone)} link(s) restored.`,
      data: {
        step: "layer-cutover",
        group,
        ledgerDir: recorded.prepared.handle.dir,
        rowsUndone: recorded.executed.rowsUndone,
      },
      transaction: recorded.proof,
    },
  };
}
