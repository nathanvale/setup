import type { StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { BeforeTransactionHook } from "../split/apply.ts";
import type { MigrationEffect } from "../split/command-shared.ts";
import {
  confirmRevertedPath,
  runMigrationRevertTransaction,
} from "../split/transaction-shared.ts";
import { validateHarnessCutoverRevert } from "./revert-validate.ts";
import {
  executeHarnessCutoverRevert,
  type HarnessRevertStepHook,
} from "./reverter.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type HarnessCutoverRevertOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly onBeforeTransaction?: BeforeTransactionHook;
  readonly onHarnessRevertStep?: HarnessRevertStepHook;
};

export function runHarnessCutoverRevert(
  step: "harness-cutover",
  options: HarnessCutoverRevertOptions,
  stateCapability: StateCapability<MigrationEffect>,
) {
  return runMigrationRevertTransaction({
    step,
    state: options.state,
    stateCapability,
    validate: () =>
      validateHarnessCutoverRevert(
        options.repoRoot,
        options.home,
        options.stateRoot,
      ),
    recordEffect: async (transaction, validated) => {
      await transaction.record(
        "migration.config-split",
        () => Promise.resolve(null),
        () => Promise.resolve(true),
      );
      return transaction.record(
        "migration.harness-cutover",
        () =>
          Promise.resolve(
            executeHarnessCutoverRevert(validated, options.onHarnessRevertStep),
          ),
        () => confirmRevertedPath(validated.handle.revertedPath),
      );
    },
    ...(options.onBeforeTransaction === undefined
      ? {}
      : { onBeforeTransaction: options.onBeforeTransaction }),
    formatSuccess: (validated, summary) => ({
      message: `Reverted ${step}: ${String(summary.rowsUndone)} ledger rows undone.`,
      data: {
        step,
        ledgerDir: validated.handle.dir,
        rowsUndone: summary.rowsUndone,
      },
    }),
  });
}
