import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  type EntryKind,
  type EntryState,
  entryKinds,
  isMissingFsError,
  type LedgerAction,
  type LedgerHandle,
  type LedgerRow,
  type LedgerRowState,
  ledgerActions,
  ledgerRowStates,
  type MigrationStep,
  migrationSteps,
} from "./types.ts";

const stepMap = new Map<string, MigrationStep>(
  migrationSteps.map((step) => [step, step]),
);

const actionMap = new Map<string, LedgerAction>(
  ledgerActions.map((action) => [action, action]),
);

const stateMap = new Map<string, LedgerRowState>(
  ledgerRowStates.map((state) => [state, state]),
);

const kindMap = new Map<string, EntryKind>(
  entryKinds.map((kind) => [kind, kind]),
);

function migrationStateDir(stateRoot: string): string {
  return join(stateRoot, "migration");
}

export function ledgerHandleForDir(dir: string): LedgerHandle {
  return {
    dir,
    ledgerPath: join(dir, "ledger.jsonl"),
    revertedPath: join(dir, "reverted.json"),
  };
}

export function findStepLedgerDirs(
  stateRoot: string,
  step: MigrationStep,
): readonly string[] {
  const dir = migrationStateDir(stateRoot);
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith(`${step}-`))
      .sort()
      .map((name) => join(dir, name));
  } catch (error) {
    if (isMissingFsError(error)) return [];
    throw error;
  }
}

export function createLedgerDir(
  stateRoot: string,
  step: MigrationStep,
): LedgerHandle {
  const parent = migrationStateDir(stateRoot);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = randomBytes(4).toString("hex");
  const dir = join(parent, `${step}-${stamp}-${suffix}`);
  mkdirSync(dir, { recursive: false, mode: 0o700 });
  chmodSync(dir, 0o700);
  return ledgerHandleForDir(dir);
}

function writeFileDurable0600(filePath: string, content: string): void {
  const tempPath = `${filePath}.tmp`;
  const fd = openSync(tempPath, "w", 0o600);
  try {
    writeSync(fd, content, null, "utf8");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tempPath, 0o600);
  renameSync(tempPath, filePath);
}

export function writeLedgerRows(
  handle: LedgerHandle,
  rows: readonly LedgerRow[],
): void {
  const content = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileDurable0600(handle.ledgerPath, content);
}

export function isLedgerReverted(handle: LedgerHandle): boolean {
  return existsSync(handle.revertedPath);
}

export function markLedgerReverted(
  handle: LedgerHandle,
  summary: Readonly<Record<string, unknown>>,
): void {
  writeFileDurable0600(
    handle.revertedPath,
    `${JSON.stringify(summary, null, 2)}\n`,
  );
}

function readNullableString(
  raw: object,
  key: string,
):
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false } {
  const value: unknown = Reflect.get(raw, key);
  if (value === null || typeof value === "string") {
    return { ok: true, value };
  }
  return { ok: false };
}

function readNullableNumber(
  raw: object,
  key: string,
):
  | { readonly ok: true; readonly value: number | null }
  | { readonly ok: false } {
  const value: unknown = Reflect.get(raw, key);
  if (value === null || typeof value === "number") {
    return { ok: true, value };
  }
  return { ok: false };
}

function readOptionalSourcePath(
  raw: object,
):
  | { readonly ok: true; readonly value: string | null | undefined }
  | { readonly ok: false } {
  const value: unknown = Reflect.get(raw, "sourcePath");
  if (value === undefined || value === null || typeof value === "string") {
    return { ok: true, value };
  }
  return { ok: false };
}

function parseEntryState(raw: unknown): EntryState | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const rawKind: unknown = Reflect.get(raw, "kind");
  const kind = typeof rawKind === "string" ? kindMap.get(rawKind) : undefined;
  const loaded: unknown = Reflect.get(raw, "loaded");
  if (kind === undefined || typeof loaded !== "boolean") return null;

  const linkTarget = readNullableString(raw, "linkTarget");
  const mode = readNullableNumber(raw, "mode");
  const owner = readNullableString(raw, "owner");
  const inode = readNullableString(raw, "inode");
  const size = readNullableString(raw, "size");
  const sourcePath = readOptionalSourcePath(raw);
  if (
    !linkTarget.ok ||
    !mode.ok ||
    !owner.ok ||
    !inode.ok ||
    !size.ok ||
    !sourcePath.ok
  ) {
    return null;
  }

  const base: EntryState = {
    kind,
    linkTarget: linkTarget.value,
    mode: mode.value,
    owner: owner.value,
    inode: inode.value,
    size: size.value,
    loaded,
  };
  return sourcePath.value === undefined
    ? base
    : { ...base, sourcePath: sourcePath.value };
}

function parseLedgerRow(raw: unknown): LedgerRow | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const rawStep: unknown = Reflect.get(raw, "step");
  const rawAction: unknown = Reflect.get(raw, "action");
  const rawState: unknown = Reflect.get(raw, "state");
  const destination: unknown = Reflect.get(raw, "destination");
  const step = typeof rawStep === "string" ? stepMap.get(rawStep) : undefined;
  const action =
    typeof rawAction === "string" ? actionMap.get(rawAction) : undefined;
  const state =
    typeof rawState === "string" ? stateMap.get(rawState) : undefined;
  const before = parseEntryState(Reflect.get(raw, "before"));
  const after = parseEntryState(Reflect.get(raw, "after"));
  if (
    step === undefined ||
    action === undefined ||
    state === undefined ||
    typeof destination !== "string" ||
    destination.length === 0 ||
    before === null ||
    after === null
  ) {
    return null;
  }
  return { step, action, destination, before, after, state };
}

export function readLedgerFile(
  ledgerPath: string,
): readonly LedgerRow[] | null {
  let content: string;
  try {
    content = readFileSync(ledgerPath, "utf8");
  } catch {
    return null;
  }
  const rows: LedgerRow[] = [];
  for (const rawLine of content.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    const row = parseLedgerRow(parsed);
    if (row === null) return null;
    rows.push(row);
  }
  return rows.length === 0 ? null : rows;
}
