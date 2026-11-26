import { type BigIntStats, lstatSync, readlinkSync } from "node:fs";

export const migrationSteps = [
  "config-split",
  "harness-cutover",
  "layer-cutover",
] as const;

export type MigrationStep = (typeof migrationSteps)[number];

export const ledgerActions = [
  "link",
  "move-link",
  "move",
  "rename",
  "real-folder",
  "file",
  "codex-key",
  "launch-agent",
] as const;

export type LedgerAction = (typeof ledgerActions)[number];

export const ledgerRowStates = [
  "planned",
  "started",
  "done",
  "reverting",
  "reverted",
] as const;

export type LedgerRowState = (typeof ledgerRowStates)[number];

export const entryKinds = [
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

export type EntryKind = (typeof entryKinds)[number];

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

export type LedgerRow = {
  readonly step: MigrationStep;
  readonly action: LedgerAction;
  readonly destination: string;
  readonly before: EntryState;
  readonly after: EntryState;
  readonly state: LedgerRowState;
};

export type LedgerHandle = {
  readonly dir: string;
  readonly ledgerPath: string;
  readonly revertedPath: string;
};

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
