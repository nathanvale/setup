import { existsSync } from "node:fs";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { BeforeTransactionHook } from "./apply.ts";
import {
  revertFailureResult,
  runRecordedMigrationStep,
} from "./command-shared.ts";
import { validateConfigSplitRevert } from "./revert-validate.ts";
import {
  executeConfigSplitRevert,
  type RevertProgressHook,
} from "./reverter.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type MigrationRevertRunOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly onBeforeTransaction?: BeforeTransactionHook;
  readonly onRevertProgress?: RevertProgressHook;
};

export async function runMigrationRevert(
  step: string,
  options: MigrationRevertRunOptions,
  stateCapability: StateCapability<"migration.step">,
) {
  const validated = validateConfigSplitRevert(options.home, options.stateRoot);
  if (!validated.ok) {
    return revertFailureResult(step, validated);
  }

  await options.onBeforeTransaction?.();
  const recorded = await runRecordedMigrationStep({
    action: "revert",
    label: step,
    scopeKeys: [step],
    facts: { action: "revert", step },
    supersedeUnresolved: true,
    state: options.state,
    stateCapability,
    prepareInside: () => {
      const inside = validateConfigSplitRevert(options.home, options.stateRoot);
      return Promise.resolve(
        inside.ok
          ? { ok: true as const, value: inside }
          : { ok: false as const, failure: inside },
      );
    },
    execute: (validatedInside) =>
      executeConfigSplitRevert(validatedInside, options.onRevertProgress),
    confirm: (_result, validatedInside) =>
      existsSync(validatedInside.handle.revertedPath),
    formatFailure: (failure) => revertFailureResult(step, failure),
  });

  if (recorded.status !== "completed") return recorded.result;

  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: `Reverted ${step}: ${String(recorded.executed.rowsUndone)} ledger rows undone, ${String(recorded.executed.carriedBack)} post-apply entries carried back.`,
      data: {
        step,
        ledgerDir: recorded.prepared.handle.dir,
        rowsUndone: recorded.executed.rowsUndone,
        carriedBack: recorded.executed.carriedBack,
      },
      transaction: recorded.proof,
    },
  };
}
