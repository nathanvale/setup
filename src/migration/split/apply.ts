import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  commonCauses,
  ProgramsCapability,
  StateCapability,
} from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { PathValidator } from "../../shared/programs.ts";
import {
  gateFailureFacts,
  nonCompletedTransactionResult,
  prepareConfigSplit,
} from "./command-shared.ts";
import {
  type ApplyExecutionResult,
  type ApplyProgressHook,
  executeConfigSplitApply,
} from "./executor.ts";
import type { ConfigSplitGateFailure } from "./gates.ts";
import type { PlannedConfigSplit } from "./planner.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type BeforeTransactionHook = () => void | Promise<void>;

export type MigrationApplyRunOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly validatePath: PathValidator;
  readonly onProgress?: ApplyProgressHook;
  readonly onBeforeTransaction?: BeforeTransactionHook;
};

export async function runMigrationApply(
  step: string,
  options: MigrationApplyRunOptions,
  capabilities: {
    readonly programs: ProgramsCapability;
    readonly state: StateCapability<"migration.config-split">;
  },
) {
  const prepared = await prepareConfigSplit(options, capabilities.programs);
  if (!prepared.ok) {
    return {
      causeCode: prepared.causeCode,
      facts: gateFailureFacts(step, prepared),
    };
  }

  await options.onBeforeTransaction?.();
  const gateFailureBox: { value: ConfigSplitGateFailure | null } = {
    value: null,
  };
  const planBox: { value: PlannedConfigSplit | null } = { value: null };
  const executionBox: { value: ApplyExecutionResult | null } = {
    value: null,
  };

  const outcome = await options.state.transaction(
    capabilities.state,
    {
      command: "setup.migration",
      scope: {
        resources: [{ resource: "migration", key: step }],
      },
      facts: { action: "apply", step },
    },
    async (transaction) => {
      const preparedInside = await prepareConfigSplit(
        options,
        capabilities.programs,
      );
      if (!preparedInside.ok) {
        gateFailureBox.value = preparedInside;
        return;
      }
      planBox.value = preparedInside.plan;
      executionBox.value = await transaction.record(
        "migration.config-split",
        () =>
          Promise.resolve(
            executeConfigSplitApply(
              preparedInside.gates,
              preparedInside.plan,
              options.stateRoot,
              options.onProgress,
            ),
          ),
        (result) =>
          Promise.resolve(existsSync(join(result.ledgerDir, "ledger.jsonl"))),
      );
    },
  );

  if (gateFailureBox.value !== null) {
    return {
      causeCode: gateFailureBox.value.causeCode,
      facts: gateFailureFacts(step, gateFailureBox.value),
    };
  }

  const nonCompleted = nonCompletedTransactionResult("apply", step, outcome);
  if (nonCompleted !== null) return nonCompleted;

  const execution = executionBox.value;
  const plan = planBox.value;
  if (
    outcome.kind !== "ran" ||
    outcome.proof.transactionState !== "completed" ||
    execution === null ||
    plan === null
  ) {
    return {
      causeCode: "DOMAIN_MIGRATION_UNCONFIRMED" as const,
      facts: {
        message: `Migration apply for ${step} was not confirmed.`,
        data: null,
        ...(outcome.kind === "ran" ? { transaction: outcome.proof } : {}),
      },
    };
  }

  if (!execution.ok) {
    return {
      causeCode: "DOMAIN_MIGRATION_APPLY_FAILED" as const,
      facts: {
        message: `Migration apply failed at ${execution.failedDestination} (${execution.errorCode}): ${execution.errorMessage}`,
        data: null,
        transaction: outcome.proof,
      },
    };
  }

  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: `Applied ${step} (${String(execution.rows.length)} rows).`,
      data: {
        step,
        ledgerDir: execution.ledgerDir,
        counts: plan.counts,
        rowCount: execution.rows.length,
      },
      transaction: outcome.proof,
    },
  };
}
