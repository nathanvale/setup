import { unlinkSync } from "node:fs";
import type { StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  instructionBlockRepair,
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
import { readPointerFileText } from "../../shared/pointer-block.ts";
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
import {
  beforeCopyPath,
  beforeMissingRecordPath,
  ownedKeysRecordPath,
  writeBytesFile,
} from "./apply.ts";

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

type StrictFileContent = {
  readonly text: string;
  readonly bytes: Buffer;
};

function readStrictFile(path: string): StrictFileContent {
  const read = readPointerFileText(path);
  if (read.kind !== "text") {
    throw new Error(
      read.kind === "not-utf8"
        ? `${path} is not UTF-8 text.`
        : `${path} is missing or not a regular file.`,
    );
  }
  return { text: read.text, bytes: read.bytes };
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
  const read = readPointerFileText(row.destination);
  if (read.kind === "absent") return null;
  if (read.kind === "not-utf8") return "the file is not UTF-8 text";
  if (row.action === "instruction-block") {
    const reading = readInstructionBlock(read.text);
    return reading.kind === "malformed" ? reading.reason : null;
  }
  return parseJsonObject(read.text) === null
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

function validateRow(row: LedgerRow): RevertValidationFailure | null {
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
    validateActive: () => null,
  });
}

function rowRecordPaths(
  handle: LedgerHandle,
  index: number,
  row: LedgerRow,
): readonly string[] {
  return [
    row.before.kind === "file"
      ? beforeCopyPath(handle, index)
      : beforeMissingRecordPath(handle, index),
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

function shouldRestoreRow(
  handle: LedgerHandle,
  index: number,
  row: LedgerRow,
): boolean {
  if (isUnchangedRow(row)) return false;
  switch (row.state) {
    case "planned":
    case "reverted":
      return false;
    case "done":
    case "reverting":
      return true;
    case "started":
      return hasRowRecords(handle, index, row);
    default: {
      const unhandled: never = row.state;
      return unhandled;
    }
  }
}

function readStrictRecordText(
  path: string,
  destination: string,
):
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly failure: RevertValidationFailure } {
  const read = readPointerFileText(path);
  if (read.kind === "text") return { ok: true, text: read.text };
  const reason =
    read.kind === "not-utf8"
      ? `${path} is not UTF-8 text`
      : `${path} is missing or not a regular file`;
  return {
    ok: false,
    failure: revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Refused: cannot revert gemini-cutover at ${destination}: ${reason}. Repair: restore ${path} from a backup, or reconcile ${destination} by hand.`,
      path,
    ),
  };
}

function parseRecordedOwnedPointers(
  text: string,
  recordPath: string,
):
  | { readonly ok: true; readonly pointers: readonly string[] }
  | { readonly ok: false; readonly reason: string } {
  const recorded = parseJsonObject(text);
  if (recorded === null) {
    return {
      ok: false,
      reason: `owned-keys record ${recordPath} is not a JSON object`,
    };
  }
  const pointers = Object.keys(recorded);
  const invalidPointer = pointers.find(
    (pointer) => parseJsonPointer(pointer) === null,
  );
  if (invalidPointer !== undefined) {
    return {
      ok: false,
      reason: `owned-keys record ${recordPath} has invalid JSON pointer ${JSON.stringify(invalidPointer)}`,
    };
  }
  return { ok: true, pointers };
}

function validatePriorCopy(
  handle: LedgerHandle,
  index: number,
  row: LedgerRow,
): RevertValidationFailure | null {
  if (row.before.kind !== "file") return null;
  const path = beforeCopyPath(handle, index);
  const read = readStrictRecordText(path, row.destination);
  if (!read.ok) return read.failure;
  if (row.action === "owned-keys") {
    if (parseJsonObject(read.text) === null) {
      return revertValidationFail(
        "DOMAIN_MIGRATION_LEDGER_INVALID",
        `Refused: cannot revert gemini-cutover at ${row.destination}: prior copy ${path} is not a JSON object. Repair: restore ${path} from a backup, or reconcile ${row.destination} by hand.`,
        path,
      );
    }
    return null;
  }
  const reading = readInstructionBlock(read.text);
  if (reading.kind === "malformed") {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Refused: cannot revert gemini-cutover at ${row.destination}: prior copy ${path}: ${reading.reason} Repair: restore ${path} from a backup, or ${instructionBlockRepair}.`,
      path,
    );
  }
  return null;
}

function validateOwnedKeysRecord(
  handle: LedgerHandle,
  index: number,
  row: LedgerRow,
): RevertValidationFailure | null {
  if (row.action !== "owned-keys") return null;
  const path = ownedKeysRecordPath(handle, index);
  const read = readStrictRecordText(path, row.destination);
  if (!read.ok) return read.failure;
  const parsed = parseRecordedOwnedPointers(read.text, path);
  if (!parsed.ok) {
    return revertValidationFail(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
      `Refused: cannot revert gemini-cutover at ${row.destination}: ${parsed.reason}. Repair: restore ${path} from a backup, or reconcile ${row.destination} by hand.`,
      path,
    );
  }
  return null;
}

function missingRecordPath(
  handle: LedgerHandle,
  index: number,
  row: LedgerRow,
): RevertValidationFailure | null {
  const missing = rowRecordPaths(handle, index, row).find(
    (path) => inspectRegularFileStatus(path) !== "regular",
  );
  if (missing === undefined) return null;
  return revertValidationFail(
    "DOMAIN_MIGRATION_LEDGER_INVALID",
    `The gemini-cutover ledger is missing ${missing} for ${row.destination}. Repair: restore ${missing} from a backup, or reconcile ${row.destination} by hand.`,
    missing,
  );
}

function validateSingleRowRecords(
  handle: LedgerHandle,
  index: number,
  row: LedgerRow,
): RevertValidationFailure | null {
  if (!shouldRestoreRow(handle, index, row)) return null;
  if (row.state === "done" || row.state === "reverting") {
    const missingFailure = missingRecordPath(handle, index, row);
    if (missingFailure !== null) return missingFailure;
  }
  return (
    validatePriorCopy(handle, index, row) ??
    validateOwnedKeysRecord(handle, index, row)
  );
}

function validateRestoredRows(
  validated: ValidatedCutoverRevert,
  home: string,
): RevertValidationFailure | null {
  for (const [index, row] of validated.rows.entries()) {
    if (!shouldRestoreRow(validated.handle, index, row)) continue;
    const failure =
      validateActiveRow(row, home) ??
      validateSingleRowRecords(validated.handle, index, row);
    if (failure !== null) return failure;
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
    validateRow,
  });
  if (!validated.ok) return validated;
  return validateRestoredRows(validated, options.home) ?? validated;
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

function revertedBlockBytes(
  current: string,
  prior: StrictFileContent | null,
): Buffer {
  const stripped = stripInstructionBlock(current);
  if (!stripped.ok) throw new Error(stripped.reason);
  if (prior === null) return Buffer.from(stripped.text, "utf8");
  const priorReading = readInstructionBlock(prior.text);
  if (priorReading.kind === "malformed") throw new Error(priorReading.reason);
  const priorStripped = stripInstructionBlock(prior.text);
  if (priorStripped.ok && priorStripped.text === stripped.text) {
    return prior.bytes;
  }
  if (priorReading.kind !== "present") {
    return Buffer.from(stripped.text, "utf8");
  }
  const restored = withInstructionBlock(stripped.text, priorReading.block);
  if (!restored.ok) throw new Error(restored.reason);
  return Buffer.from(restored.text, "utf8");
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

function restoreOwnedPointer(
  doc: object,
  priorDoc: object | null,
  pointer: string,
): void {
  const tokens = parseJsonPointer(pointer);
  if (tokens === null) {
    throw new Error(`Invalid JSON pointer ${JSON.stringify(pointer)}.`);
  }
  const priorValue =
    priorDoc === null ? { found: false } : getAtPointer(priorDoc, tokens);
  if (priorValue.found && "value" in priorValue) {
    setAtPointer(doc, tokens, priorValue.value);
    return;
  }
  deleteAtPointer(doc, tokens);
}

function revertedOwnedKeysBytes(
  current: string,
  prior: StrictFileContent | null,
  ownedPointers: readonly string[],
): Buffer {
  const doc = parseJsonObject(current);
  if (doc === null) throw new Error("The file is not a JSON object.");
  const priorDoc = prior === null ? null : parseJsonObject(prior.text);
  if (prior !== null && priorDoc === null) {
    throw new Error("The prior copy is not a JSON object.");
  }
  for (const pointer of ownedPointers) {
    restoreOwnedPointer(doc, priorDoc, pointer);
  }
  if (prior !== null && priorDoc !== null && deepJsonEqual(doc, priorDoc)) {
    return prior.bytes;
  }
  const nextText =
    Object.keys(doc).length === 0 && prior === null
      ? ""
      : `${JSON.stringify(doc, null, 2)}\n`;
  return Buffer.from(nextText, "utf8");
}

function recordedOwnedPointers(
  handle: LedgerHandle,
  index: number,
): readonly string[] {
  const path = ownedKeysRecordPath(handle, index);
  const parsed = parseRecordedOwnedPointers(readStrictFile(path).text, path);
  if (!parsed.ok) throw new Error(`${parsed.reason}.`);
  return parsed.pointers;
}

function revertRow(row: LedgerRow, index: number, handle: LedgerHandle): void {
  const tempPath = `${row.destination}.setup-tmp`;
  if (statEntryState(tempPath).kind === "file") unlinkSync(tempPath);
  if (!shouldRestoreRow(handle, index, row)) return;
  const currentRead = readPointerFileText(row.destination);
  if (currentRead.kind === "absent") return;
  if (currentRead.kind === "not-utf8") {
    throw new Error(`${row.destination} is not UTF-8 text.`);
  }
  const prior =
    row.before.kind === "file"
      ? readStrictFile(beforeCopyPath(handle, index))
      : null;
  const next =
    row.action === "instruction-block"
      ? revertedBlockBytes(currentRead.text, prior)
      : revertedOwnedKeysBytes(
          currentRead.text,
          prior,
          recordedOwnedPointers(handle, index),
        );
  if (next.equals(currentRead.bytes)) return;
  if (next.length === 0 && prior === null) {
    unlinkSync(row.destination);
    return;
  }
  writeBytesFile(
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
