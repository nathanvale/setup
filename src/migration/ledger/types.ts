import type {
  EntryState,
  LedgerAction,
  LedgerRowState,
} from "../../shared/ledger-io.ts";

export {
  type EntryState,
  fsErrorCode,
  isMissingFsError,
  type LedgerAction,
  type LedgerRowState,
  ledgerActions,
  missingEntryState,
  statEntryState,
} from "../../shared/ledger-io.ts";

export const migrationSteps = [
  "config-split",
  "harness-cutover",
  "layer-cutover",
] as const;

export type MigrationStep = (typeof migrationSteps)[number];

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
