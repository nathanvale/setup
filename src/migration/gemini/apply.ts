import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { writeAllBytes, writeFileDurable0600 } from "../../shared/ledger-io.ts";
import {
  executeCutoverRowsApply,
  formatCutoverApplyFailedResult,
  isUnchangedRow,
  type RowApplyOutcome,
  runAtomicRowWrite,
} from "../cutover/plan-shared.ts";
import { createLedgerDir } from "../ledger/store.ts";
import type { LedgerHandle, LedgerRow } from "../ledger/types.ts";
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
  type GeminiCutoverGateFailure,
  type PlannedGeminiCutover,
  prepareGeminiCutover,
} from "./plan.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type GeminiCutoverApplyOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly repoRoot: string;
  readonly state: SetupStateAddon;
  readonly onProgress?: ApplyProgressHook;
  readonly onBeforeTransaction?: BeforeTransactionHook;
};

export function beforeCopyPath(handle: LedgerHandle, rowIndex: number): string {
  return join(handle.dir, `before-${String(rowIndex)}`);
}

function gateFailureFacts(failure: GeminiCutoverGateFailure) {
  return {
    message: failure.message,
    data: { step: "gemini-cutover", detail: failure.detail },
    effects: migrationNothingChanged,
  } as const;
}

export function writeTextFile(
  destination: string,
  content: string,
  mode: number,
): void {
  mkdirSync(dirname(destination), { recursive: true });
  const tempPath = `${destination}.setup-tmp`;
  const fd = openSync(tempPath, "wx", 0o600);
  try {
    writeAllBytes(fd, Buffer.from(content, "utf8"), tempPath);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tempPath, mode);
  renameSync(tempPath, destination);
}

function writeRow(
  row: LedgerRow,
  content: string | undefined,
): RowApplyOutcome {
  if (content === undefined) {
    return {
      ok: false,
      errorCode: "EINVAL",
      errorMessage: `Missing planned content for ${row.destination}`,
    };
  }
  return runAtomicRowWrite(row, () => {
    writeTextFile(row.destination, content, row.after.mode ?? 0o600);
  });
}

function keepPriorCopies(
  handle: LedgerHandle,
  rows: readonly LedgerRow[],
): void {
  rows.forEach((row, index) => {
    if (isUnchangedRow(row) || row.before.kind !== "file") return;
    writeFileDurable0600(
      beforeCopyPath(handle, index),
      readFileSync(row.destination, "utf8"),
    );
  });
}

function executeGeminiCutoverApply(
  plan: PlannedGeminiCutover,
  stateRoot: string,
  onProgress?: ApplyProgressHook,
): ApplyExecutionResult {
  const handle = createLedgerDir(stateRoot, "gemini-cutover");
  keepPriorCopies(handle, plan.rows);
  return executeCutoverRowsApply(
    handle,
    plan.rows,
    (row) => writeRow(row, plan.contentByDestination.get(row.destination)),
    onProgress,
  );
}

export async function runGeminiCutoverApply(
  options: GeminiCutoverApplyOptions,
  stateCapability: StateCapability<"migration.step">,
) {
  const planOptions = {
    home: options.home,
    stateRoot: options.stateRoot,
    repoRoot: options.repoRoot,
  };
  const prepared = prepareGeminiCutover(planOptions);
  if (!prepared.ok) {
    return {
      causeCode: prepared.causeCode,
      facts: gateFailureFacts(prepared),
    };
  }

  await options.onBeforeTransaction?.();
  const recorded = await runRecordedMigrationStep({
    action: "apply",
    label: "gemini-cutover",
    scopeKeys: ["gemini-cutover"],
    facts: { action: "apply", step: "gemini-cutover" },
    state: options.state,
    stateCapability,
    prepareInside: () => {
      const inside = prepareGeminiCutover(planOptions);
      return Promise.resolve(
        inside.ok
          ? { ok: true as const, value: inside }
          : { ok: false as const, failure: inside },
      );
    },
    execute: (plan) =>
      executeGeminiCutoverApply(plan, options.stateRoot, options.onProgress),
    confirm: (result) => existsSync(join(result.ledgerDir, "ledger.jsonl")),
    formatFailure: (failure) => ({
      causeCode: failure.causeCode,
      facts: gateFailureFacts(failure),
    }),
  });

  if (recorded.status !== "completed") return recorded.result;

  const execution = recorded.executed;
  const plan = recorded.prepared;
  if (!execution.ok) {
    return formatCutoverApplyFailedResult(
      "Gemini-cutover",
      execution,
      recorded.proof,
    );
  }

  return {
    causeCode: "SUCCESS_COMPLETED" as const satisfies keyof typeof commonCauses,
    facts: {
      message: `Applied gemini-cutover (${String(plan.counts.write)} written, ${String(plan.counts.unchanged)} unchanged).`,
      data: {
        step: "gemini-cutover",
        ledgerDir: execution.ledgerDir,
        counts: plan.counts,
        rowCount: execution.rows.length,
      },
      transaction: recorded.proof,
    },
  };
}
