import { existsSync } from "node:fs";
import { join } from "node:path";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { BeforeTransactionHook } from "../split/apply.ts";
import {
  gateFailureFacts,
  type MigrationEffect,
} from "../split/command-shared.ts";
import type { ApplyProgressHook } from "../split/executor.ts";
import { finalizeMigrationApplyOutcome } from "../split/transaction-shared.ts";
import {
  executeHarnessCutoverApply,
  type HarnessApplyExecutionResult,
} from "./executor.ts";
import {
  type DeviceIdReader,
  type HarnessCutoverGateFailure,
  type PlannedHarnessCutover,
  prepareHarnessCutover,
} from "./gates.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type HarnessCutoverApplyOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly getDeviceId?: DeviceIdReader;
  readonly onProgress?: ApplyProgressHook;
  readonly onBeforeTransaction?: BeforeTransactionHook;
};

function formatApplyMessage(
  step: string,
  rowCount: number,
  codexHooksUpdated: boolean,
): string {
  const base = `Applied ${step} (${String(rowCount)} rows).`;
  if (!codexHooksUpdated) return base;
  return `${base} Codex shows the updated disk hygiene hook as Modified; approve it in Codex /hooks before it runs.`;
}

export async function runHarnessCutoverApply(
  step: "harness-cutover",
  options: HarnessCutoverApplyOptions,
  stateCapability: StateCapability<MigrationEffect>,
) {
  const readOptions = {
    repoRoot: options.repoRoot,
    home: options.home,
    stateRoot: options.stateRoot,
    ...(options.getDeviceId === undefined
      ? {}
      : { getDeviceId: options.getDeviceId }),
  };

  const initialPrepared = prepareHarnessCutover(readOptions);
  if (!initialPrepared.ok) {
    return {
      causeCode: initialPrepared.causeCode,
      facts: gateFailureFacts(step, initialPrepared),
    };
  }

  await options.onBeforeTransaction?.();
  const insideFailureBox: { value: HarnessCutoverGateFailure | null } = {
    value: null,
  };
  const activePlanBox: { value: PlannedHarnessCutover | null } = {
    value: null,
  };
  const applyResultBox: { value: HarnessApplyExecutionResult | null } = {
    value: null,
  };

  const outcome = await options.state.transaction(
    stateCapability,
    {
      command: "setup.migration",
      scope: {
        resources: [{ resource: "migration", key: step }],
      },
      facts: { action: "apply", step },
    },
    async (transaction) => {
      const preparedInside = prepareHarnessCutover(readOptions);
      if (!preparedInside.ok) {
        insideFailureBox.value = preparedInside;
        return;
      }
      activePlanBox.value = preparedInside.plan;
      await transaction.record(
        "migration.config-split",
        () => Promise.resolve(null),
        () => Promise.resolve(true),
      );
      if (preparedInside.plan.rows.length === 0) {
        await transaction.record(
          "migration.harness-cutover",
          () => Promise.resolve(null),
          () => Promise.resolve(true),
        );
        return;
      }
      applyResultBox.value = await transaction.record(
        "migration.harness-cutover",
        () =>
          executeHarnessCutoverApply(
            preparedInside.plan,
            options.stateRoot,
            options.onProgress,
          ),
        (result) =>
          Promise.resolve(existsSync(join(result.ledgerDir, "ledger.jsonl"))),
      );
    },
  );

  if (insideFailureBox.value !== null) {
    return {
      causeCode: insideFailureBox.value.causeCode,
      facts: gateFailureFacts(step, insideFailureBox.value),
    };
  }

  const finalPlan = activePlanBox.value;
  if (
    finalPlan !== null &&
    finalPlan.rows.length === 0 &&
    outcome.kind === "ran" &&
    outcome.proof.transactionState === "completed"
  ) {
    return {
      causeCode:
        "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
      facts: {
        message: `Nothing to change for ${step}.`,
        data: { step, rowCount: 0, counts: finalPlan.counts },
        transaction: outcome.proof,
      },
    };
  }

  return finalizeMigrationApplyOutcome({
    step,
    outcome,
    execution: applyResultBox.value,
    hasPlan: finalPlan !== null,
    formatSuccess: (
      execution: Extract<HarnessApplyExecutionResult, { readonly ok: true }>,
    ) => ({
      message: formatApplyMessage(
        step,
        execution.rows.length,
        execution.codexHooksUpdated,
      ),
      data: {
        step,
        ledgerDir: execution.ledgerDir,
        counts: finalPlan?.counts ?? {},
        rowCount: execution.rows.length,
      },
    }),
  });
}
