import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, relative, sep } from "node:path";

export const ledgerActions = [
  "link",
  "move-link",
  "move",
  "rename",
  "real-folder",
  "file",
  "codex-key",
  "launch-agent",
  "instruction-block",
  "owned-keys",
] as const;

export type LedgerAction = (typeof ledgerActions)[number];

const ledgerRowStates = [
  "planned",
  "started",
  "done",
  "reverting",
  "reverted",
] as const;

export type LedgerRowState = (typeof ledgerRowStates)[number];

const entryKinds = [
  "missing",
  "file",
  "directory",
  "symlink",
  "fifo",
  "socket",
  "block-device",
  "character-device",
  "other",
] as const;

type EntryKind = (typeof entryKinds)[number];

export type EntryState = {
  readonly kind: EntryKind;
  readonly linkTarget: string | null;
  readonly mode: number | null;
  readonly owner: string | null;
  readonly inode: string | null;
  readonly size: string | null;
  readonly loaded: boolean;
  readonly sourcePath?: string | null;
};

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

export const defaultLedgerFs: LedgerFs = {
  mkdirSync,
  chmodSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
  renameSync,
};

const kindMap = new Map<string, EntryKind>(
  entryKinds.map((kind) => [kind, kind]),
);

export function isMissingFsError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const code: unknown = Object.hasOwn(error, "code")
    ? Reflect.get(error, "code")
    : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

export function fsErrorCode(error: unknown): string {
  if (typeof error !== "object" || error === null) return "UNKNOWN";
  const code: unknown = Object.hasOwn(error, "code")
    ? Reflect.get(error, "code")
    : undefined;
  return typeof code === "string" ? code : "UNKNOWN";
}

const statKindChecks: readonly (readonly [
  EntryKind,
  (stat: BigIntStats) => boolean,
])[] = [
  ["file", (s) => s.isFile()],
  ["directory", (s) => s.isDirectory()],
  ["symlink", (s) => s.isSymbolicLink()],
  ["fifo", (s) => s.isFIFO()],
  ["socket", (s) => s.isSocket()],
  ["block-device", (s) => s.isBlockDevice()],
  ["character-device", (s) => s.isCharacterDevice()],
];

function detectEntryKind(stat: BigIntStats): EntryKind {
  for (const [kind, check] of statKindChecks) {
    if (check(stat)) return kind;
  }
  return "other";
}

export function missingEntryState(sourcePath?: string | null): EntryState {
  const base: EntryState = {
    kind: "missing",
    linkTarget: null,
    mode: null,
    owner: null,
    inode: null,
    size: null,
    loaded: false,
  };
  return sourcePath === undefined ? base : { ...base, sourcePath };
}

export function statEntryState(
  fullPath: string,
  sourcePath?: string | null,
): EntryState {
  try {
    const stat = lstatSync(fullPath, { bigint: true });
    const kind = detectEntryKind(stat);
    const linkTarget = kind === "symlink" ? readlinkSync(fullPath) : null;
    const base: EntryState = {
      kind,
      linkTarget,
      mode: Number(stat.mode & 0o7777n),
      owner: `${stat.uid}:${stat.gid}`,
      inode: stat.ino.toString(),
      size: stat.size.toString(),
      loaded: false,
    };
    return sourcePath === undefined ? base : { ...base, sourcePath };
  } catch (error) {
    if (isMissingFsError(error)) return missingEntryState(sourcePath);
    throw error;
  }
}

export function fsyncDirectory(
  dirPath: string,
  fs: LedgerFs = defaultLedgerFs,
): void {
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

export function ensureDirectoryDurable(
  targetDir: string,
  mode: number,
  fs: LedgerFs = defaultLedgerFs,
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

export function writeAllBytes(
  fd: number,
  buffer: Uint8Array,
  tempPath: string,
  fs: LedgerFs = defaultLedgerFs,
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

export function writeFileDurable0600(
  filePath: string,
  content: string,
  fs: LedgerFs = defaultLedgerFs,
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

export function isStrictlyInside(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel.length > 0 &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

const rowStateMap = new Map<string, LedgerRowState>(
  ledgerRowStates.map((state) => [state, state]),
);

type RawLedgerRowBase = {
  readonly step: string;
  readonly action: string;
  readonly destination: string;
  readonly before: EntryState;
  readonly after: EntryState;
  readonly state: LedgerRowState;
};

export function parseLedgerRowBase(raw: unknown): RawLedgerRowBase | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const step: unknown = Reflect.get(raw, "step");
  const action: unknown = Reflect.get(raw, "action");
  const rawState: unknown = Reflect.get(raw, "state");
  const destination: unknown = Reflect.get(raw, "destination");
  const state =
    typeof rawState === "string" ? rowStateMap.get(rawState) : undefined;
  const before = parseEntryState(Reflect.get(raw, "before"));
  const after = parseEntryState(Reflect.get(raw, "after"));
  if (
    typeof step !== "string" ||
    typeof action !== "string" ||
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

export function readJsonlLedgerRows<Row>(
  ledgerPath: string,
  parseRow: (raw: unknown) => Row | null,
): readonly Row[] | null {
  const content = readRegularLedgerContent(ledgerPath);
  if (content === null) return null;
  const rows: Row[] = [];
  for (const rawLine of content.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    const row = parseRow(parsed);
    if (row === null) return null;
    rows.push(row);
  }
  return rows.length === 0 ? null : rows;
}
