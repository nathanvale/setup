import { readFileSync, unlinkSync } from "node:fs";
import type { StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  readInstructionBlock,
  withInstructionBlock,
} from "../../shared/instruction-block.ts";
import { inspectRegularFileStatus } from "../../shared/ledger-io.ts";
import {
  deepJsonEqual,
  getAtPointer,
  isPlainObject,
  parseJsonPointer,
  setAtPointer,
} from "../../shared/owned-key-doc.ts";
import { findLinkedPathInHome } from "../../shared/pointers.ts";
import { isUnchangedRow } from "../cutover/plan-shared.ts";
import {
  runCutoverRevertTransaction,
  type ValidatedCutoverRevert,
  validateCutoverRevertLedger,
  validateCutoverRowBase,
} from "../cutover/revert-shared.ts";
import { findStepLedgerDirs } from "../ledger/store.ts";
import {
  type LedgerHandle,
  type LedgerRow,
  statEntryState,
} from "../ledger/types.ts";
import type { BeforeTransactionHook } from "../split/apply.ts";
import {
  type RevertValidationFailure,
  revertValidationFail,
} from "../split/revert-confinement.ts";
import type { RevertProgressHook } from "../split/reverter.ts";
import { beforeCopyPath, ownedKeysRecordPath, writeTextFile } from "./apply.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type GeminiCutoverRevertOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly onBeforeTransaction?: BeforeTransactionHook;
  readonly onRevertProgress?: RevertProgressHook;
};

const conflictRepair =
  "Repair: make the file a readable regular file again (its content before apply is kept in the ledger folder as before-<row>), then run setup migration revert gemini-cutover again.";

function readTextOrNull(path: string): string | null {
  return statEntryState(path).kind === "file"
    ? readFileSync(path, "utf8")
    : null;
}

function parseJsonObject(text: string | null): object | null {
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function currentContentProblem(row: LedgerRow): string | null {
  const current = readTextOrNull(row.destination);
  if (current === null) return null;
  if (row.action === "instruction-block") {
    const reading = readInstructionBlock(current);
    return reading.kind === "malformed" ? reading.reason : null;
  }
  return parseJsonObject(current) === null
    ? "the file is not a JSON object"
    : null;
}

function validateActiveRow(
  row: LedgerRow,
  home: string,
): RevertValidationFailure | null {
  const linked = findLinkedPathInHome(row.destination, home);
  const entry = statEntryState(row.destination);
  const problem =
    linked !== null
      ? `${linked} is a symlink`
      : entry.kind === "missing" && row.before.kind === "file"
        ? "the file is missing"
        : entry.kind !== "missing" && entry.kind !== "file"
          ? `the path is a ${entry.kind}`
          : currentContentProblem(row);
  if (problem === null) return null;
  return revertValidationFail(
    "DOMAIN_MIGRATION_REVERT_CONFLICT",
    `Refused: cannot revert gemini-cutover at ${row.destination}: ${problem}. ${conflictRepair}`,
    row.destination,
  );
}

function validateRow(
  row: LedgerRow,
  home: string,
): RevertValidationFailure | null {
  if (row.action !== "instruction-block" && row.action !== "owned-keys") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Unsupported gemini-cutover ledger row at ${row.destination}.`,
      row.destination,
    );
  }
  return validateCutoverRowBase({
    row,
    expectedStep: "gemini-cutover",
    expectedAction: row.action,
    validateActive: (active) => validateActiveRow(active, home),
  });
}

function rowRecordPaths(
  handle: LedgerHandle,
  index: number,
  row: LedgerRow,
): readonly string[] {
  return [
    ...(row.before.kind === "file" ? [beforeCopyPath(handle, index)] : []),
    ...(row.action === "owned-keys"
      ? [ownedKeysRecordPath(handle, index)]
      : []),
  ];
}

function hasRowRecords(
  handle: LedgerHandle,
  index: number,
  row: LedgerRow,
): boolean {
  return rowRecordPaths(handle, index, row).every(
    (path) => inspectRegularFileStatus(path) === "regular",
  );
}

function validateRowRecords(
  validated: ValidatedCutoverRevert,
): RevertValidationFailure | null {
  for (const [index, row] of validated.rows.entries()) {
    if (isUnchangedRow(row)) continue;
    if (row.state !== "done" && row.state !== "reverting") continue;
    const missing = rowRecordPaths(validated.handle, index, row).find(
      (path) => inspectRegularFileStatus(path) !== "regular",
    );
    if (missing !== undefined) {
      return revertValidationFail(
        "DOMAIN_MIGRATION_LEDGER_INVALID",
        `The gemini-cutover ledger is missing ${missing} for ${row.destination}. Repair: restore ${missing} from a backup, or reconcile ${row.destination} by hand.`,
        missing,
      );
    }
  }
  return null;
}

function validateGeminiCutoverRevert(
  options: GeminiCutoverRevertOptions,
): ValidatedCutoverRevert | RevertValidationFailure {
  const validated = validateCutoverRevertLedger({
    dirs: findStepLedgerDirs(options.stateRoot, "gemini-cutover"),
    stateRoot: options.stateRoot,
    label: "gemini-cutover",
    validateRow: (row) => validateRow(row, options.home),
  });
  if (!validated.ok) return validated;
  return validateRowRecords(validated) ?? validated;
}

function stripInstructionBlock(
  current: string,
):
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string } {
  const reading = readInstructionBlock(current);
  if (reading.kind === "malformed") {
    return { ok: false, reason: reading.reason };
  }
  if (reading.kind === "absent") return { ok: true, text: current };
  const tail = reading.after.startsWith("\n")
    ? reading.after.slice(1)
    : reading.after;
  return { ok: true, text: `${reading.before}${tail}` };
}

function revertedBlockText(current: string, prior: string | null): string {
  const stripped = stripInstructionBlock(current);
  if (!stripped.ok) throw new Error(stripped.reason);
  if (prior === null) return stripped.text;
  const priorStripped = stripInstructionBlock(prior);
  if (priorStripped.ok && priorStripped.text === stripped.text) return prior;
  const priorReading = readInstructionBlock(prior);
  if (priorReading.kind !== "present") return stripped.text;
  const restored = withInstructionBlock(stripped.text, priorReading.block);
  if (!restored.ok) throw new Error(restored.reason);
  return restored.text;
}

function deleteAtPointer(doc: object, tokens: readonly string[]): void {
  const leaf = tokens[tokens.length - 1];
  const parent = getAtPointer(doc, tokens.slice(0, -1));
  const value: unknown = parent.value;
  if (leaf === undefined || typeof value !== "object" || value === null) {
    return;
  }
  Reflect.deleteProperty(value, leaf);
}

function revertedOwnedKeysText(
  current: string,
  prior: string | null,
  ownedPointers: readonly string[],
): string {
  const doc = parseJsonObject(current);
  if (doc === null) throw new Error("The file is not a JSON object.");
  const priorDoc = parseJsonObject(prior);
  for (const pointer of ownedPointers) {
    const tokens = parseJsonPointer(pointer);
    if (tokens === null) continue;
    const priorValue =
      priorDoc === null ? { found: false } : getAtPointer(priorDoc, tokens);
    if (priorValue.found && "value" in priorValue) {
      setAtPointer(doc, tokens, priorValue.value);
    } else {
      deleteAtPointer(doc, tokens);
    }
  }
  if (prior !== null && priorDoc !== null && deepJsonEqual(doc, priorDoc)) {
    return prior;
  }
  return Object.keys(doc).length === 0 && prior === null
    ? ""
    : `${JSON.stringify(doc, null, 2)}\n`;
}

function recordedOwnedPointers(
  handle: LedgerHandle,
  index: number,
): readonly string[] {
  const recorded = parseJsonObject(
    readFileSync(ownedKeysRecordPath(handle, index), "utf8"),
  );
  if (recorded === null) {
    throw new Error(
      `The owned-keys record ${ownedKeysRecordPath(handle, index)} is not a JSON object.`,
    );
  }
  return Object.keys(recorded);
}

function revertRow(row: LedgerRow, index: number, handle: LedgerHandle): void {
  const tempPath = `${row.destination}.setup-tmp`;
  if (statEntryState(tempPath).kind === "file") unlinkSync(tempPath);
  if (row.state === "started" && !hasRowRecords(handle, index, row)) return;
  const current = readTextOrNull(row.destination);
  if (current === null) return;
  const prior =
    row.before.kind === "file"
      ? readFileSync(beforeCopyPath(handle, index), "utf8")
      : null;
  const next =
    row.action === "instruction-block"
      ? revertedBlockText(current, prior)
      : revertedOwnedKeysText(
          current,
          prior,
          recordedOwnedPointers(handle, index),
        );
  if (next === current) return;
  if (next.length === 0 && prior === null) {
    unlinkSync(row.destination);
    return;
  }
  writeTextFile(
    row.destination,
    next,
    statEntryState(row.destination).mode ?? 0o600,
  );
}

export function runGeminiCutoverRevert(
  options: GeminiCutoverRevertOptions,
  stateCapability: StateCapability<"migration.step">,
) {
  return runCutoverRevertTransaction({
    step: "gemini-cutover",
    label: "gemini-cutover",
    scopeKeys: ["gemini-cutover"],
    facts: { action: "revert", step: "gemini-cutover" },
    summary: { step: "gemini-cutover" },
    formatSuccessMessage: (rowsUndone) =>
      `Reverted gemini-cutover: ${String(rowsUndone)} file(s) restored.`,
    state: options.state,
    stateCapability,
    validate: () => validateGeminiCutoverRevert(options),
    revertRow,
    ...(options.onBeforeTransaction === undefined
      ? {}
      : { onBeforeTransaction: options.onBeforeTransaction }),
    ...(options.onRevertProgress === undefined
      ? {}
      : { onRevertProgress: options.onRevertProgress }),
  });
}
