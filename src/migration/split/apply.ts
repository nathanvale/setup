import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ProgramsCapability, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { PathValidator } from "../../shared/programs.ts";
import {
  gateFailureFacts,
  type MigrationEffect,
  prepareConfigSplit,
} from "./command-shared.ts";
import { finalizeMigrationApplyOutcome } from "./transaction-shared.ts";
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
    readonly state: StateCapability<MigrationEffect>;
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
      await transaction.record(
        "migration.harness-cutover",
        () => Promise.resolve(null),
        () => Promise.resolve(true),
      );
    },
  );

  if (gateFailureBox.value !== null) {
    return {
      causeCode: gateFailureBox.value.causeCode,
      facts: gateFailureFacts(step, gateFailureBox.value),
    };
  }

  const plan = planBox.value;
  return finalizeMigrationApplyOutcome({
    step,
    outcome,
    execution: executionBox.value,
    hasPlan: plan !== null,
    formatSuccess: (
      execution: Extract<ApplyExecutionResult, { readonly ok: true }>,
    ) => ({
      message: `Applied ${step} (${String(execution.rows.length)} rows).`,
      data: {
        step,
        ledgerDir: execution.ledgerDir,
        counts: plan?.counts ?? {},
        rowCount: execution.rows.length,
      },
    }),
  });
}
