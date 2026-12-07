import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
  type LinkGroup,
  parseLayerCutoverLedgerGroup,
} from "../../install/rules.ts";
import {
  defaultLedgerFs,
  ensureDirectoryDurable,
  fsyncDirectory,
  inspectRegularFileStatus,
  isRealDirectoryPath,
  type LedgerFs,
  parseLedgerRowBase,
  readJsonlLedgerRows,
  writeFileDurable0600,
} from "../../shared/ledger-io.ts";
import {
  isMissingFsError,
  type LedgerAction,
  type LedgerHandle,
  type LedgerRow,
  ledgerActions,
  type MigrationStep,
  migrationSteps,
} from "./types.ts";

export { inspectRegularFileStatus, isRealDirectoryPath, type LedgerFs };

const stepMap = new Map<string, MigrationStep>(
  migrationSteps.map((step) => [step, step]),
);

const actionMap = new Map<string, LedgerAction>(
  ledgerActions.map((action) => [action, action]),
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

export function findGroupLedgerDirs(
  stateRoot: string,
  group: LinkGroup,
): readonly string[] {
  return findStepLedgerDirs(stateRoot, "layer-cutover").filter(
    (dir) => parseLayerCutoverLedgerGroup(basename(dir)) === group,
  );
}

export function createLedgerDir(
  stateRoot: string,
  step: MigrationStep,
  fs: LedgerFs = defaultLedgerFs,
): LedgerHandle {
  return createNamedLedgerDir(stateRoot, step, fs);
}

export function createGroupLedgerDir(
  stateRoot: string,
  group: LinkGroup,
  fs: LedgerFs = defaultLedgerFs,
): LedgerHandle {
  return createNamedLedgerDir(stateRoot, `layer-cutover-${group}`, fs);
}

function createNamedLedgerDir(
  stateRoot: string,
  prefix: string,
  fs: LedgerFs = defaultLedgerFs,
): LedgerHandle {
  const parent = migrationStateDir(stateRoot);
  ensureDirectoryDurable(parent, 0o700, fs);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const suffix = randomBytes(4).toString("hex");
  const dir = join(parent, `${prefix}-${stamp}-${suffix}`);
  fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fsyncDirectory(dir, fs);
  fsyncDirectory(parent, fs);
  return ledgerHandleForDir(dir);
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

function parseLedgerRow(raw: unknown): LedgerRow | null {
  const base = parseLedgerRowBase(raw);
  if (base === null) return null;
  const step = stepMap.get(base.step);
  const action = actionMap.get(base.action);
  if (step === undefined || action === undefined) return null;
  return {
    step,
    action,
    destination: base.destination,
    before: base.before,
    after: base.after,
    state: base.state,
  };
}

export function readLedgerFile(
  ledgerPath: string,
): readonly LedgerRow[] | null {
  return readJsonlLedgerRows(ledgerPath, parseLedgerRow);
}
