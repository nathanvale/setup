import { existsSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { LinkGroup } from "../../install/rules.ts";
import { createGroupLedgerDir } from "../ledger/store.ts";
import type { LedgerRow } from "../ledger/types.ts";
import type { BeforeTransactionHook } from "../split/apply.ts";
import {
  migrationNothingChanged,
  runRecordedMigrationStep,
} from "../split/command-shared.ts";
import type {
  ApplyExecutionResult,
  ApplyProgressHook,
} from "../split/executor.ts";
import {
  type LayerCutoverGateFailure,
  type PlannedLayerCutover,
  prepareLayerCutover,
} from "./plan.ts";
import {
  executeCutoverRowsApply,
  formatCutoverApplyFailedResult,
  type RowApplyOutcome,
  runAtomicRowWrite,
} from "./plan-shared.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type LayerCutoverApplyOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly repoRoot: string;
  readonly platform: string;
  readonly state: SetupStateAddon;
  readonly onProgress?: ApplyProgressHook;
  readonly onBeforeTransaction?: BeforeTransactionHook;
};

function layerCutoverGateFailureFacts(
  group: LinkGroup,
  failure: LayerCutoverGateFailure,
) {
  return {
    message: failure.message,
    data: { step: "layer-cutover", group, detail: failure.detail },
    effects: migrationNothingChanged,
  } as const;
}

function repointRowAtomically(row: LedgerRow): RowApplyOutcome {
  const target = row.after.linkTarget;
  if (target === null) {
    return {
      ok: false,
      errorCode: "EINVAL",
      errorMessage: `Missing link target for ${row.destination}`,
    };
  }
  return runAtomicRowWrite(row, (tempPath) => {
    symlinkSync(target, tempPath);
    renameSync(tempPath, row.destination);
  });
}

function executeLayerCutoverApply(
  plan: PlannedLayerCutover,
  stateRoot: string,
  onProgress?: ApplyProgressHook,
): ApplyExecutionResult {
  const handle = createGroupLedgerDir(stateRoot, plan.group);
  return executeCutoverRowsApply(
    handle,
    plan.rows,
    repointRowAtomically,
    onProgress,
  );
}

export async function runLayerCutoverApply(
  group: LinkGroup,
  options: LayerCutoverApplyOptions,
  stateCapability: StateCapability<"migration.step">,
) {
  const prepared = prepareLayerCutover({
    home: options.home,
    stateRoot: options.stateRoot,
    repoRoot: options.repoRoot,
    platform: options.platform,
    group,
  });
  if (!prepared.ok) {
    return {
      causeCode: prepared.causeCode,
      facts: layerCutoverGateFailureFacts(group, prepared),
    };
  }

  await options.onBeforeTransaction?.();
  const recorded = await runRecordedMigrationStep({
    action: "apply",
    label: `layer-cutover (${group})`,
    scopeKeys: [`layer-cutover-${group}`, "config-split"],
    facts: { action: "apply", step: "layer-cutover", group },
    state: options.state,
    stateCapability,
    prepareInside: () => {
      const inside = prepareLayerCutover({
        home: options.home,
        stateRoot: options.stateRoot,
        repoRoot: options.repoRoot,
        platform: options.platform,
        group,
      });
      return Promise.resolve(
        inside.ok
          ? { ok: true as const, value: inside }
          : { ok: false as const, failure: inside },
      );
    },
    execute: (plan) =>
      executeLayerCutoverApply(plan, options.stateRoot, options.onProgress),
    confirm: (result) => existsSync(join(result.ledgerDir, "ledger.jsonl")),
    formatFailure: (failure) => ({
      causeCode: failure.causeCode,
      facts: layerCutoverGateFailureFacts(group, failure),
    }),
  });

  if (recorded.status !== "completed") return recorded.result;

  const execution = recorded.executed;
  const plan = recorded.prepared;
  if (!execution.ok) {
    return formatCutoverApplyFailedResult(
      `Layer-cutover for ${group}`,
      execution,
      recorded.proof,
    );
  }

  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: `Applied layer-cutover for group ${group} (${String(plan.counts.repoint)} re-pointed, ${String(plan.counts.unchanged)} unchanged).`,
      data: {
        step: "layer-cutover",
        group,
        ledgerDir: execution.ledgerDir,
        counts: plan.counts,
        rowCount: execution.rows.length,
      },
      transaction: recorded.proof,
    },
  };
}
