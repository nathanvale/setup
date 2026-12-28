import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { commonCauses, StateCapability } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { writeAllBytes, writeFileDurable0600 } from "../../shared/ledger-io.ts";
import { readPointerFileText } from "../../shared/pointer-block.ts";
import {
  executeCutoverRowsApply,
  formatCutoverApplyFailedResult,
  type RowApplyOutcome,
  runAtomicRowWrite,
} from "../cutover/plan-shared.ts";
import { createLedgerDir } from "../ledger/store.ts";
import {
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

export function ownedKeysRecordPath(
  handle: LedgerHandle,
  rowIndex: number,
): string {
  return join(handle.dir, `owned-keys-${String(rowIndex)}.json`);
}

const applyFailedRepair =
  "Repair: run setup migration revert gemini-cutover, then run setup migration apply gemini-cutover again.";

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

type LiveDestinationRead =
  | { readonly ok: true; readonly text: string | null }
  | { readonly ok: false; readonly reason: string };

function readLiveDestination(destination: string): LiveDestinationRead {
  const entry = statEntryState(destination);
  if (entry.kind === "missing") return { ok: true, text: null };
  if (entry.kind !== "file") {
    return {
      ok: false,
      reason: `${destination} is now a ${entry.kind}, not a regular file`,
    };
  }
  const read = readPointerFileText(destination);
  if (read.kind === "absent") {
    return {
      ok: false,
      reason: `${destination} is no longer a regular file`,
    };
  }
  if (read.kind === "not-utf8") {
    return {
      ok: false,
      reason: `${destination} is no longer UTF-8 text`,
    };
  }
  return { ok: true, text: read.text };
}

function keepRowRecords(
  handle: LedgerHandle,
  rowIndex: number,
  row: LedgerRow,
  liveText: string | null,
  ownedKeys: Readonly<Record<string, unknown>>,
): void {
  if (row.before.kind === "file" && liveText !== null) {
    writeFileDurable0600(beforeCopyPath(handle, rowIndex), liveText);
  }
  if (row.action === "owned-keys") {
    writeFileDurable0600(
      ownedKeysRecordPath(handle, rowIndex),
      `${JSON.stringify(ownedKeys, null, 2)}\n`,
    );
  }
}

function writeRow(
  handle: LedgerHandle,
  plan: PlannedGeminiCutover,
  row: LedgerRow,
): RowApplyOutcome {
  const planned = plan.plannedByDestination.get(row.destination);
  const rowIndex = plan.rows.findIndex(
    (item) => item.destination === row.destination,
  );
  if (planned === undefined || rowIndex < 0) {
    return {
      ok: false,
      errorCode: "EINVAL",
      errorMessage: `Missing planned content for ${row.destination}`,
    };
  }
  const live = readLiveDestination(row.destination);
  if (!live.ok) {
    return {
      ok: false,
      errorCode: "EAGAIN",
      errorMessage: `${live.reason} since planning.`,
    };
  }
  if (live.text !== planned.beforeText) {
    const change =
      planned.beforeText === null
        ? "appeared"
        : live.text === null
          ? "disappeared"
          : "changed";
    return {
      ok: false,
      errorCode: "EAGAIN",
      errorMessage: `${row.destination} ${change} after planning.`,
    };
  }
  return runAtomicRowWrite(row, () => {
    keepRowRecords(handle, rowIndex, row, live.text, plan.ownedKeySpec.keys);
    writeTextFile(row.destination, planned.content, row.after.mode ?? 0o600);
  });
}

function executeGeminiCutoverApply(
  plan: PlannedGeminiCutover,
  stateRoot: string,
  onProgress?: ApplyProgressHook,
): ApplyExecutionResult {
  const handle = createLedgerDir(stateRoot, "gemini-cutover");
  return executeCutoverRowsApply(
    handle,
    plan.rows,
    (row) => writeRow(handle, plan, row),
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
    const failed = formatCutoverApplyFailedResult(
      "Gemini-cutover",
      execution,
      recorded.proof,
    );
    return {
      ...failed,
      facts: {
        ...failed.facts,
        message: `${failed.facts.message} ${applyFailedRepair}`,
      },
    };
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
