import { existsSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { LinkGroup } from "../../install/rules.ts";
import { createGroupLedgerDir, writeLedgerRows } from "../ledger/store.ts";
import {
  fsErrorCode,
  type LedgerHandle,
  type LedgerRow,
  statEntryState,
} from "../ledger/types.ts";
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
  isUnchangedRow,
  type LayerCutoverGateFailure,
  type PlannedLayerCutover,
  prepareLayerCutover,
} from "./plan.ts";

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

function repointRowAtomically(
  row: LedgerRow,
  target: string,
):
  | { readonly ok: true; readonly updated: LedgerRow }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly errorMessage: string;
    } {
  try {
    const tempPath = `${row.destination}.setup-tmp`;
    symlinkSync(target, tempPath);
    renameSync(tempPath, row.destination);
    return {
      ok: true,
      updated: {
        ...row,
        after: statEntryState(row.destination),
        state: "done",
      },
    };
  } catch (error) {
    return {
      ok: false,
      errorCode: fsErrorCode(error),
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
}

function executeLayerCutoverApply(
  plan: PlannedLayerCutover,
  stateRoot: string,
  onProgress?: ApplyProgressHook,
): ApplyExecutionResult {
  const handle: LedgerHandle = createGroupLedgerDir(stateRoot, plan.group);
  const rows: LedgerRow[] = [...plan.rows];
  writeLedgerRows(handle, rows);

  for (let index = 0; index < rows.length; index += 1) {
    const current = rows[index];
    if (current === undefined || isUnchangedRow(current)) continue;
    const target = current.after.linkTarget;
    if (target === null) {
      return {
        ok: false,
        ledgerDir: handle.dir,
        failedRowIndex: index,
        failedDestination: current.destination,
        errorCode: "EINVAL",
        errorMessage: `Missing link target for ${current.destination}`,
      };
    }

    rows[index] = { ...current, state: "started" };
    writeLedgerRows(handle, rows);
    onProgress?.({
      phase: "row-started",
      rowIndex: index,
      action: current.action,
      destination: current.destination,
    });
    const repointed = repointRowAtomically(current, target);
    if (!repointed.ok) {
      return {
        ok: false,
        ledgerDir: handle.dir,
        failedRowIndex: index,
        failedDestination: current.destination,
        errorCode: repointed.errorCode,
        errorMessage: repointed.errorMessage,
      };
    }
    rows[index] = repointed.updated;
    writeLedgerRows(handle, rows);
    onProgress?.({
      phase: "row-done",
      rowIndex: index,
      action: current.action,
      destination: current.destination,
    });
  }

  return {
    ok: true,
    ledgerDir: handle.dir,
    rows,
  };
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
    return {
      causeCode: "DOMAIN_MIGRATION_APPLY_FAILED" as const,
      facts: {
        message: `Layer-cutover apply for ${group} failed at ${execution.failedDestination} (${execution.errorCode}): ${execution.errorMessage}`,
        data: null,
        transaction: recorded.proof,
      },
    };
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
