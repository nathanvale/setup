import { existsSync } from "node:fs";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { BeforeTransactionHook } from "./apply.ts";
import {
  migrationNothingChanged,
  nonCompletedTransactionResult,
} from "./command-shared.ts";
import type { RevertValidationFailure } from "./revert-confinement.ts";
import {
  type ValidatedConfigSplitRevert,
  validateConfigSplitRevert,
} from "./revert-validate.ts";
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

  await options.onBeforeTransaction?.();

  const validationFailureBox: { value: RevertValidationFailure | null } = {
    value: null,
  };
  const validatedBox: { value: ValidatedConfigSplitRevert | null } = {
    value: null,
  };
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
      const validatedInside = validateConfigSplitRevert(
        options.home,
        options.stateRoot,
      );
      if (!validatedInside.ok) {
        validationFailureBox.value = validatedInside;
        return;
      }
      validatedBox.value = validatedInside;
      summaryBox.value = await transaction.record(
        "migration.config-split",
        () =>
          Promise.resolve(
            executeConfigSplitRevert(validatedInside, options.onRevertProgress),
          ),
        () => Promise.resolve(existsSync(validatedInside.handle.revertedPath)),
      );
    },
  );

  if (validationFailureBox.value !== null) {
    return {
      causeCode: validationFailureBox.value.causeCode,
      facts: {
        message: validationFailureBox.value.message,
        data: { step, detail: validationFailureBox.value.detail },
        effects: migrationNothingChanged,
      },
    };
  }

  const nonCompleted = nonCompletedTransactionResult("revert", step, outcome);
  if (nonCompleted !== null) return nonCompleted;

  const completedSummary = summaryBox.value;
  const validatedInside = validatedBox.value;
  if (
    outcome.kind !== "ran" ||
    outcome.proof.transactionState !== "completed" ||
    completedSummary === null ||
    validatedInside === null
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
        ledgerDir: validatedInside.handle.dir,
        rowsUndone: completedSummary.rowsUndone,
        carriedBack: completedSummary.carriedBack,
      },
      transaction: outcome.proof,
    },
  };
}
