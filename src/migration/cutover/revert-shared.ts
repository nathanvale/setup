import { existsSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { LinkGroup } from "../../install/rules.ts";
import {
  inspectRegularFileStatus,
  isRealDirectoryPath,
  ledgerHandleForDir,
  markLedgerReverted,
  readLedgerFile,
  writeLedgerRows,
} from "../ledger/store.ts";
import {
  type LedgerAction,
  type LedgerHandle,
  type LedgerRow,
  type MigrationStep,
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
import { isUnchangedRow } from "./plan-shared.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type ValidatedCutoverRevert = {
  readonly ok: true;
  readonly handle: LedgerHandle;
  readonly rows: readonly LedgerRow[];
};

export function isSymlinkWithTarget(
  fullPath: string,
  expectedTarget: string,
): boolean {
  const entry = statEntryState(fullPath);
  return entry.kind === "symlink" && entry.linkTarget === expectedTarget;
}

function restoreSymlinkAtomically(
  destination: string,
  origTarget: string,
): void {
  const tempPath = `${destination}.setup-tmp`;
  if (isSymlinkWithTarget(destination, origTarget)) {
    if (!isMissingPath(tempPath)) unlinkSync(tempPath);
    return;
  }
  if (!isMissingPath(tempPath) && !isSymlinkWithTarget(tempPath, origTarget)) {
    unlinkSync(tempPath);
  }
  if (isMissingPath(tempPath)) {
    symlinkSync(origTarget, tempPath);
  }
  renameSync(tempPath, destination);
}

export function validateCutoverRowBase(params: {
  readonly row: LedgerRow;
  readonly expectedStep: MigrationStep;
  readonly expectedAction: LedgerAction;
  readonly validateActive: (row: LedgerRow) => RevertValidationFailure | null;
}): RevertValidationFailure | null {
  const { row, expectedStep, expectedAction, validateActive } = params;
  if (
    row.step !== expectedStep ||
    row.action !== expectedAction ||
    !isAbsolute(row.destination)
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Unsupported ${expectedStep} ledger row at ${row.destination}.`,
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
  return validateActive(row);
}

export function validateCutoverRevertLedger(params: {
  readonly dirs: readonly string[];
  readonly stateRoot: string;
  readonly label: string;
  readonly validateRow: (row: LedgerRow) => RevertValidationFailure | null;
}): ValidatedCutoverRevert | RevertValidationFailure {
  const latestDir = params.dirs[params.dirs.length - 1];
  if (latestDir === undefined) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_NO_LEDGER",
      `No ${params.label} ledger exists.`,
      params.stateRoot,
    );
  }
  if (
    !isRealDirectoryPath(dirname(latestDir)) ||
    !isRealDirectoryPath(latestDir)
  ) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `The ${params.label} ledger folder is not a real directory.`,
      latestDir,
    );
  }
  const handle = ledgerHandleForDir(latestDir);
  const revertedStatus = inspectRegularFileStatus(handle.revertedPath);
  if (revertedStatus === "invalid") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `The reverted marker for ${params.label} is not a regular file.`,
      handle.revertedPath,
    );
  }
  if (revertedStatus === "regular") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_ALREADY_REVERTED",
      `The latest ${params.label} ledger has already been reverted.`,
      handle.dir,
    );
  }
  const rows = readLedgerFile(handle.ledgerPath);
  if (rows === null || rows.length === 0) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `The ${params.label} ledger is missing or unreadable.`,
      handle.ledgerPath,
    );
  }
  for (const row of rows) {
    const err = params.validateRow(row);
    if (err !== null) return err;
  }
  return { ok: true, handle, rows };
}

type CutoverRowRevert = (
  row: LedgerRow,
  rowIndex: number,
  handle: LedgerHandle,
) => void;

function restoreRowSymlink(row: LedgerRow): void {
  const origTarget = row.before.linkTarget;
  if (origTarget !== null) {
    restoreSymlinkAtomically(row.destination, origTarget);
  }
}

function executeCutoverRowsRevert(params: {
  readonly handle: LedgerHandle;
  readonly rows: readonly LedgerRow[];
  readonly summary: Readonly<Record<string, unknown>>;
  readonly revertRow: CutoverRowRevert;
  readonly onProgress?: RevertProgressHook;
}): { readonly rowsUndone: number } {
  const rows: LedgerRow[] = [...params.rows];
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
      writeLedgerRows(params.handle, rows);
      continue;
    }
    if (row.state !== "reverting") {
      rows[index] = { ...row, state: "reverting" };
      writeLedgerRows(params.handle, rows);
    }
    params.revertRow(row, index, params.handle);
    rows[index] = { ...row, state: "reverted" };
    writeLedgerRows(params.handle, rows);
    rowsUndone += 1;
    params.onProgress?.({
      phase: "row-reverted",
      rowIndex: index,
      action: row.action,
      destination: row.destination,
    });
  }

  markLedgerReverted(params.handle, {
    ...params.summary,
    revertedAt: new Date().toISOString(),
    rowsUndone,
  });

  return { rowsUndone };
}

export async function runCutoverRevertTransaction(params: {
  readonly step: MigrationStep;
  readonly label: string;
  readonly scopeKeys: readonly [string, ...string[]];
  readonly facts: Readonly<Record<string, string>>;
  readonly summary: Readonly<Record<string, unknown>>;
  readonly formatSuccessMessage: (rowsUndone: number) => string;
  readonly group?: LinkGroup;
  readonly state: SetupStateAddon;
  readonly stateCapability: StateCapability<"migration.step">;
  readonly validate: () => ValidatedCutoverRevert | RevertValidationFailure;
  readonly revertRow?: CutoverRowRevert;
  readonly onBeforeTransaction?: BeforeTransactionHook;
  readonly onRevertProgress?: RevertProgressHook;
}) {
  const validated = params.validate();
  if (!validated.ok) {
    return revertFailureResult(params.step, validated, params.group);
  }

  await params.onBeforeTransaction?.();
  const recorded = await runRecordedMigrationStep({
    action: "revert",
    label: params.label,
    scopeKeys: params.scopeKeys,
    facts: params.facts,
    supersedeUnresolved: true,
    state: params.state,
    stateCapability: params.stateCapability,
    prepareInside: () => {
      const inside = params.validate();
      return Promise.resolve(
        inside.ok
          ? { ok: true as const, value: inside }
          : { ok: false as const, failure: inside },
      );
    },
    execute: (validatedInside) =>
      executeCutoverRowsRevert({
        handle: validatedInside.handle,
        rows: validatedInside.rows,
        summary: params.summary,
        revertRow: params.revertRow ?? restoreRowSymlink,
        ...(params.onRevertProgress === undefined
          ? {}
          : { onProgress: params.onRevertProgress }),
      }),
    confirm: (_result, validatedInside) =>
      existsSync(validatedInside.handle.revertedPath),
    formatFailure: (failure) =>
      revertFailureResult(params.step, failure, params.group),
  });

  if (recorded.status !== "completed") return recorded.result;

  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: params.formatSuccessMessage(recorded.executed.rowsUndone),
      data:
        params.group === undefined
          ? {
              step: params.step,
              ledgerDir: recorded.prepared.handle.dir,
              rowsUndone: recorded.executed.rowsUndone,
            }
          : {
              step: params.step,
              group: params.group,
              ledgerDir: recorded.prepared.handle.dir,
              rowsUndone: recorded.executed.rowsUndone,
            },
      transaction: recorded.proof,
    },
  };
}
