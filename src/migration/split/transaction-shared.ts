import { existsSync } from "node:fs";
import type {
  commonCauses,
  JsonValue,
  StateCapability,
} from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  type MigrationEffect,
  migrationNothingChanged,
  nonCompletedTransactionResult,
} from "./command-shared.ts";
import type { RevertValidationFailure } from "./revert-confinement.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type ApplyFailureResult = {
  readonly ok: false;
  readonly failedDestination: string;
  readonly errorCode: string;
  readonly errorMessage: string;
};

type TransactionOutcome<Proof extends { readonly transactionState: string }> =
  | { readonly kind: "ran"; readonly proof: Proof }
  | { readonly kind: string; readonly proof?: Proof };

export function finalizeMigrationApplyOutcome<
  SuccessExec extends { readonly ok: true; readonly ledgerDir: string },
  Proof extends { readonly transactionState: string },
>(params: {
  readonly step: string;
  readonly outcome: TransactionOutcome<Proof>;
  readonly execution: SuccessExec | ApplyFailureResult | null;
  readonly hasPlan: boolean;
  readonly formatSuccess: (execution: SuccessExec) => {
    readonly message: string;
    readonly data: JsonValue;
  };
}) {
  const nonCompleted = nonCompletedTransactionResult(
    "apply",
    params.step,
    params.outcome,
  );
  if (nonCompleted !== null) return nonCompleted;

  if (
    params.outcome.kind !== "ran" ||
    params.outcome.proof === undefined ||
    params.outcome.proof.transactionState !== "completed" ||
    params.execution === null ||
    !params.hasPlan
  ) {
    return {
      causeCode: "DOMAIN_MIGRATION_UNCONFIRMED" as const,
      facts: {
        message: `Migration apply for ${params.step} was not confirmed.`,
        data: null,
        ...(params.outcome.kind === "ran" && params.outcome.proof !== undefined
          ? { transaction: params.outcome.proof }
          : {}),
      },
    };
  }

  if (!params.execution.ok) {
    return {
      causeCode: "DOMAIN_MIGRATION_APPLY_FAILED" as const,
      facts: {
        message: `Migration apply failed at ${params.execution.failedDestination} (${params.execution.errorCode}): ${params.execution.errorMessage}`,
        data: null,
        transaction: params.outcome.proof,
      },
    };
  }

  const success = params.formatSuccess(params.execution);
  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: success.message,
      data: success.data,
      transaction: params.outcome.proof,
    },
  };
}

export async function runMigrationRevertTransaction<
  Validated extends {
    readonly ok: true;
    readonly handle: { readonly dir: string; readonly revertedPath: string };
  },
  Summary,
>(params: {
  readonly step: string;
  readonly state: SetupStateAddon;
  readonly stateCapability: StateCapability<MigrationEffect>;
  readonly validate: () => Validated | RevertValidationFailure;
  readonly recordEffect: (
    transaction: {
      readonly record: <T>(
        effect: MigrationEffect,
        op: () => Promise<T>,
        confirm: (value: T) => Promise<boolean>,
      ) => Promise<T>;
    },
    validated: Validated,
  ) => Promise<Summary>;
  readonly onBeforeTransaction?: () => void | Promise<void>;
  readonly formatSuccess: (
    validated: Validated,
    summary: Summary,
  ) => {
    readonly message: string;
    readonly data: JsonValue;
  };
}) {
  const validated = params.validate();
  if (!validated.ok) {
    return {
      causeCode: validated.causeCode,
      facts: {
        message: validated.message,
        data: { step: params.step, detail: validated.detail },
        effects: migrationNothingChanged,
      },
    };
  }

  await params.onBeforeTransaction?.();

  const validationFailureBox: { value: RevertValidationFailure | null } = {
    value: null,
  };
  const validatedBox: { value: Validated | null } = { value: null };
  const summaryBox: { value: Summary | null } = { value: null };

  const outcome = await params.state.transaction(
    params.stateCapability,
    {
      command: "setup.migration",
      scope: {
        resources: [{ resource: "migration", key: params.step }],
      },
      facts: { action: "revert", step: params.step },
      supersedeUnresolved: true,
    },
    async (transaction) => {
      const validatedInside = params.validate();
      if (!validatedInside.ok) {
        validationFailureBox.value = validatedInside;
        return;
      }
      validatedBox.value = validatedInside;
      summaryBox.value = await params.recordEffect(
        transaction,
        validatedInside,
      );
    },
  );

  if (validationFailureBox.value !== null) {
    return {
      causeCode: validationFailureBox.value.causeCode,
      facts: {
        message: validationFailureBox.value.message,
        data: {
          step: params.step,
          detail: validationFailureBox.value.detail,
        },
        effects: migrationNothingChanged,
      },
    };
  }

  const nonCompleted = nonCompletedTransactionResult(
    "revert",
    params.step,
    outcome,
  );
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
        message: `Migration revert for ${params.step} was not confirmed.`,
        data: null,
        ...(outcome.kind === "ran" ? { transaction: outcome.proof } : {}),
      },
    };
  }

  const success = params.formatSuccess(validatedInside, completedSummary);
  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: success.message,
      data: success.data,
      transaction: outcome.proof,
    },
  };
}

export function confirmRevertedPath(revertedPath: string): Promise<boolean> {
  return Promise.resolve(existsSync(revertedPath));
}
