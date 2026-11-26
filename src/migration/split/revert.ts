import { existsSync } from "node:fs";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  migrationNothingChanged,
  nonCompletedTransactionResult,
} from "./command-shared.ts";
import { validateConfigSplitRevert } from "./revert-validate.ts";
import { executeConfigSplitRevert } from "./reverter.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type MigrationRevertRunOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
};

export async function runMigrationRevert(
  step: string,
  options: MigrationRevertRunOptions,
  stateCapability: StateCapability<"migration.config-split">,
) {
  const validated = validateConfigSplitRevert(options.home, options.stateRoot);
  if (!validated.ok) {
    return {
      causeCode: validated.causeCode,
      facts: {
        message: validated.message,
        data: { step, detail: validated.detail },
        effects: migrationNothingChanged,
      },
    };
  }

  const summaryBox: {
    value: {
      readonly rowsUndone: number;
      readonly carriedBack: number;
    } | null;
  } = { value: null };

  const outcome = await options.state.transaction(
    stateCapability,
    {
      command: "setup.migration",
      scope: {
        resources: [{ resource: "migration", key: step }],
      },
      facts: { action: "revert", step },
      supersedeUnresolved: true,
    },
    async (transaction) => {
      summaryBox.value = await transaction.record(
        "migration.config-split",
        () => Promise.resolve(executeConfigSplitRevert(validated)),
        () => Promise.resolve(existsSync(validated.handle.revertedPath)),
      );
    },
  );

  const nonCompleted = nonCompletedTransactionResult("revert", step, outcome);
  if (nonCompleted !== null) return nonCompleted;

  const completedSummary = summaryBox.value;
  if (
    outcome.kind !== "ran" ||
    outcome.proof.transactionState !== "completed" ||
    completedSummary === null
  ) {
    return {
      causeCode: "DOMAIN_MIGRATION_UNCONFIRMED" as const,
      facts: {
        message: `Migration revert for ${step} was not confirmed.`,
        data: null,
        ...(outcome.kind === "ran" ? { transaction: outcome.proof } : {}),
      },
    };
  }

  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: `Reverted ${step}: ${String(completedSummary.rowsUndone)} ledger rows undone, ${String(completedSummary.carriedBack)} post-apply entries carried back.`,
      data: {
        step,
        ledgerDir: validated.handle.dir,
        rowsUndone: completedSummary.rowsUndone,
        carriedBack: completedSummary.carriedBack,
      },
      transaction: outcome.proof,
    },
  };
}
