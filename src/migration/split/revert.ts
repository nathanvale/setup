import type { StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { BeforeTransactionHook } from "./apply.ts";
import type { MigrationEffect } from "./command-shared.ts";
import {
  confirmRevertedPath,
  runMigrationRevertTransaction,
} from "./transaction-shared.ts";
import { validateConfigSplitRevert } from "./revert-validate.ts";
import {
  executeConfigSplitRevert,
  type RevertProgressHook,
} from "./reverter.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type MigrationRevertRunOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly onBeforeTransaction?: BeforeTransactionHook;
  readonly onRevertProgress?: RevertProgressHook;
};

export function runMigrationRevert(
  step: string,
  options: MigrationRevertRunOptions,
  stateCapability: StateCapability<MigrationEffect>,
) {
  return runMigrationRevertTransaction({
    step,
    state: options.state,
    stateCapability,
    validate: () => validateConfigSplitRevert(options.home, options.stateRoot),
    recordEffect: async (transaction, validated) => {
      const summary = await transaction.record(
        "migration.config-split",
        () =>
          Promise.resolve(
            executeConfigSplitRevert(validated, options.onRevertProgress),
          ),
        () => confirmRevertedPath(validated.handle.revertedPath),
      );
      await transaction.record(
        "migration.harness-cutover",
        () => Promise.resolve(null),
        () => Promise.resolve(true),
      );
      return summary;
    },
    ...(options.onBeforeTransaction === undefined
      ? {}
      : { onBeforeTransaction: options.onBeforeTransaction }),
    formatSuccess: (validated, summary) => ({
      message: `Reverted ${step}: ${String(summary.rowsUndone)} ledger rows undone, ${String(summary.carriedBack)} post-apply entries carried back.`,
      data: {
        step,
        ledgerDir: validated.handle.dir,
        rowsUndone: summary.rowsUndone,
        carriedBack: summary.carriedBack,
      },
    }),
  });
}
