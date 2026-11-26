import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  type EntryKind,
  type EntryState,
  entryKinds,
  fsErrorCode,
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

export type LedgerFs = {
  readonly mkdirSync: (
    path: string,
    options: { readonly recursive: boolean; readonly mode: number },
  ) => unknown;
  readonly chmodSync: (path: string, mode: number) => void;
  readonly openSync: (
    path: string,
    flags: string | number,
    mode?: number,
  ) => number;
  readonly writeSync: (
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ) => number;
  readonly fsyncSync: (fd: number) => void;
  readonly closeSync: (fd: number) => void;
  readonly renameSync: (oldPath: string, newPath: string) => void;
};

const defaultLedgerFs: LedgerFs = {
  mkdirSync,
  chmodSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  renameSync,
};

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

function fsyncDirectory(dirPath: string, fs: LedgerFs): void {
  const fd = fs.openSync(dirPath, constants.O_RDONLY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function isRealDirectoryPath(dirPath: string): boolean {
  try {
    const stat = lstatSync(dirPath);
    return !stat.isSymbolicLink() && stat.isDirectory();
  } catch {
    return false;
  }
}

export function inspectRegularFileStatus(
  filePath: string,
): "missing" | "regular" | "invalid" {
  try {
    const stat = lstatSync(filePath);
    return !stat.isSymbolicLink() && stat.isFile() ? "regular" : "invalid";
  } catch (error) {
    if (isMissingFsError(error)) return "missing";
    return "invalid";
  }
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

function ensureDirectoryDurable(
  targetDir: string,
  mode: number,
  fs: LedgerFs,
): void {
  const missing: string[] = [];
  let current = targetDir;
  while (!existsSync(current)) {
    missing.push(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (let index = missing.length - 1; index >= 0; index -= 1) {
    const dir = missing[index];
    if (dir === undefined) continue;
    try {
      fs.mkdirSync(dir, { recursive: false, mode });
    } catch (error) {
      if (fsErrorCode(error) === "EEXIST") continue;
      throw error;
    }
    fs.chmodSync(dir, mode);
    fsyncDirectory(dirname(dir), fs);
  }
}

export function createLedgerDir(
  stateRoot: string,
  step: MigrationStep,
  fs: LedgerFs = defaultLedgerFs,
): LedgerHandle {
  const parent = migrationStateDir(stateRoot);
  ensureDirectoryDurable(parent, 0o700, fs);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = randomBytes(4).toString("hex");
  const dir = join(parent, `${step}-${stamp}-${suffix}`);
  fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fsyncDirectory(dir, fs);
  fsyncDirectory(parent, fs);
  return ledgerHandleForDir(dir);
}

function writeAllBytes(
  fd: number,
  buffer: Uint8Array,
  tempPath: string,
  fs: LedgerFs,
): void {
  let offset = 0;
  while (offset < buffer.length) {
    const written = fs.writeSync(
      fd,
      buffer,
      offset,
      buffer.length - offset,
      null,
    );
    if (written <= 0) {
      throw new Error(
        `Short write to ${tempPath}: wrote ${String(offset)} of ${String(buffer.length)} bytes.`,
      );
    }
    offset += written;
  }
}

function writeFileDurable0600(
  filePath: string,
  content: string,
  fs: LedgerFs,
): void {
  const tempPath = `${filePath}.tmp`;
  const buffer = Buffer.from(content, "utf8");
  const fd = fs.openSync(tempPath, "w", 0o600);
  try {
    writeAllBytes(fd, buffer, tempPath, fs);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tempPath, 0o600);
  fs.renameSync(tempPath, filePath);
  fsyncDirectory(dirname(filePath), fs);
}

export function writeLedgerRows(
  handle: LedgerHandle,
  rows: readonly LedgerRow[],
  fs: LedgerFs = defaultLedgerFs,
): void {
  const content = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileDurable0600(handle.ledgerPath, content, fs);
}

export function markLedgerReverted(
  handle: LedgerHandle,
  summary: Readonly<Record<string, unknown>>,
  fs: LedgerFs = defaultLedgerFs,
): void {
  writeFileDurable0600(
    handle.revertedPath,
    `${JSON.stringify(summary, null, 2)}\n`,
    fs,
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

function readRegularLedgerContent(ledgerPath: string): string | null {
  const ledgerDir = dirname(ledgerPath);
  if (!isRealDirectoryPath(dirname(ledgerDir))) return null;
  if (!isRealDirectoryPath(ledgerDir)) return null;
  if (inspectRegularFileStatus(ledgerPath) !== "regular") return null;

  let fd: number;
  try {
    fd = openSync(ledgerPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    if (!fstatSync(fd).isFile()) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

export function readLedgerFile(
  ledgerPath: string,
): readonly LedgerRow[] | null {
  const content = readRegularLedgerContent(ledgerPath);
  if (content === null) return null;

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
