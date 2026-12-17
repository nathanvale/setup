import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  executeCutoverRowsApply,
  formatCutoverApplyFailedResult,
  type RowApplyOutcome,
  runAtomicRowWrite,
} from "../cutover/plan-shared.ts";
import { createLedgerDir } from "../ledger/store.ts";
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
  type HarnessCutoverGateFailure,
  type PlannedHarnessCutover,
  prepareHarnessCutover,
} from "./plan.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type HarnessCutoverApplyOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly repoRoot: string;
  readonly platform: string;
  readonly state: SetupStateAddon;
  readonly onProgress?: ApplyProgressHook;
  readonly onBeforeTransaction?: BeforeTransactionHook;
};

function harnessCutoverGateFailureFacts(failure: HarnessCutoverGateFailure) {
  return {
    message: failure.message,
    data: { step: "harness-cutover", detail: failure.detail },
    effects: migrationNothingChanged,
  } as const;
}

function writePointerFileAtomically(
  row: LedgerRow,
  sourcePath: string | undefined,
): RowApplyOutcome {
  if (sourcePath === undefined) {
    return {
      ok: false,
      errorCode: "EINVAL",
      errorMessage: `Missing pointer source for ${row.destination}`,
    };
  }
  return runAtomicRowWrite(row, (tempPath) => {
    const content = readFileSync(sourcePath);
    const fd = openSync(tempPath, "wx", 0o600);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, row.destination);
  });
}

function executeHarnessCutoverApply(
  plan: PlannedHarnessCutover,
  stateRoot: string,
  onProgress?: ApplyProgressHook,
): ApplyExecutionResult {
  const handle = createLedgerDir(stateRoot, "harness-cutover");
  return executeCutoverRowsApply(
    handle,
    plan.rows,
    (row) =>
      writePointerFileAtomically(
        row,
        plan.sourcesByDestination.get(row.destination),
      ),
    onProgress,
  );
}

export async function runHarnessCutoverApply(
  options: HarnessCutoverApplyOptions,
  stateCapability: StateCapability<"migration.step">,
) {
  const prepared = prepareHarnessCutover({
    home: options.home,
    stateRoot: options.stateRoot,
    repoRoot: options.repoRoot,
    platform: options.platform,
  });
  if (!prepared.ok) {
    return {
      causeCode: prepared.causeCode,
      facts: harnessCutoverGateFailureFacts(prepared),
    };
  }

  await options.onBeforeTransaction?.();
  const recorded = await runRecordedMigrationStep({
    action: "apply",
    label: "harness-cutover",
    scopeKeys: ["harness-cutover"],
    facts: { action: "apply", step: "harness-cutover" },
    state: options.state,
    stateCapability,
    prepareInside: () => {
      const inside = prepareHarnessCutover({
        home: options.home,
        stateRoot: options.stateRoot,
        repoRoot: options.repoRoot,
        platform: options.platform,
      });
      return Promise.resolve(
        inside.ok
          ? { ok: true as const, value: inside }
          : { ok: false as const, failure: inside },
      );
    },
    execute: (plan) =>
      executeHarnessCutoverApply(plan, options.stateRoot, options.onProgress),
    confirm: (result) => existsSync(join(result.ledgerDir, "ledger.jsonl")),
    formatFailure: (failure) => ({
      causeCode: failure.causeCode,
      facts: harnessCutoverGateFailureFacts(failure),
    }),
  });

  if (recorded.status !== "completed") return recorded.result;

  const execution = recorded.executed;
  const plan = recorded.prepared;
  if (!execution.ok) {
    return formatCutoverApplyFailedResult(
      "Harness-cutover",
      execution,
      recorded.proof,
    );
  }

  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: `Applied harness-cutover (${String(plan.counts.convert)} converted, ${String(plan.counts.unchanged)} unchanged).`,
      data: {
        step: "harness-cutover",
        ledgerDir: execution.ledgerDir,
        counts: plan.counts,
        rowCount: execution.rows.length,
      },
      transaction: recorded.proof,
    },
  };
}
