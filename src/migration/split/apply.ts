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
  prepareConfigSplit,
  runRecordedMigrationStep,
} from "./command-shared.ts";
import { type ApplyProgressHook, executeConfigSplitApply } from "./executor.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type BeforeTransactionHook = () => void | Promise<void>;

type MigrationApplyRunOptions = {
  readonly repoRoot: string;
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
    readonly state: StateCapability<"migration.step">;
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
  const recorded = await runRecordedMigrationStep({
    action: "apply",
    label: step,
    scopeKeys: [step],
    facts: { action: "apply", step },
    state: options.state,
    stateCapability: capabilities.state,
    prepareInside: async () => {
      const inside = await prepareConfigSplit(options, capabilities.programs);
      return inside.ok
        ? { ok: true as const, value: inside }
        : { ok: false as const, failure: inside };
    },
    execute: (preparedInside) =>
      executeConfigSplitApply(
        preparedInside.gates,
        preparedInside.plan,
        options.stateRoot,
        options.onProgress,
      ),
    confirm: (result) => existsSync(join(result.ledgerDir, "ledger.jsonl")),
    formatFailure: (failure) => ({
      causeCode: failure.causeCode,
      facts: gateFailureFacts(step, failure),
    }),
  });

  if (recorded.status !== "completed") return recorded.result;

  const execution = recorded.executed;
  const plan = recorded.prepared.plan;
  if (!execution.ok) {
    return {
      causeCode: "DOMAIN_MIGRATION_APPLY_FAILED" as const,
      facts: {
        message: `Migration apply failed at ${execution.failedDestination} (${execution.errorCode}): ${execution.errorMessage}`,
        data: null,
        transaction: recorded.proof,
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
      transaction: recorded.proof,
    },
  };
}
