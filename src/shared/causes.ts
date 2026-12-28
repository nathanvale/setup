import type { CauseTable } from "agent-cli-kernel";
import { commonCauses } from "agent-cli-kernel";

const handoffRow = {
  outcome: "refused",
  transactionState: "unchanged",
  failureClass: "domain",
  exitCode: 3,
  retryable: false,
  guidance: "handoff",
} as const;

const refusalWithDataRow = {
  outcome: "refused",
  transactionState: "unchanged",
  failureClass: "domain",
  exitCode: 3,
  retryable: false,
  guidance: "next",
  carriesData: true,
} as const;

export const stationWords = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

export const nothingChanged = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const statusStep = {
  kind: "command",
  command: "setup.status",
  args: [],
} as const;

export function handoffGuidance(reason: string) {
  return {
    handoff: {
      owner: "human",
      reason,
      inspect: [statusStep],
    },
  } as const;
}

export function instructionGuidance(text: string) {
  return { next: { kind: "instruction", text } } as const;
}

export const causes = {
  ...commonCauses,
  SUCCESS_SETUP_INSTALL_SUPERSEDED_TOOLS: {
    outcome: "success",
    transactionState: "completed",
    failureClass: null,
    exitCode: 0,
    retryable: false,
    guidance: "next",
  },
  SUCCESS_SETUP_CHECK_CODEX_MARKETPLACE_RETIRE_BLOCKED: {
    outcome: "success",
    transactionState: "unchanged",
    failureClass: null,
    exitCode: 0,
    retryable: false,
    guidance: "next",
  },
  DOMAIN_SETUP_OLD_CHECKOUT_PRESENT: refusalWithDataRow,
  DOMAIN_SETUP_AGENT_CLI_PIN_INVALID: refusalWithDataRow,
  DOMAIN_SETUP_AGENT_CLI_STATE_LINKED: refusalWithDataRow,
  DOMAIN_SETUP_HARNESS_LINKED: refusalWithDataRow,
  DOMAIN_SETUP_SEED_LINKED: refusalWithDataRow,
  DOMAIN_SETUP_BACKUP_LINKED: refusalWithDataRow,
  DOMAIN_SETUP_OWNED_KEY_INVALID: refusalWithDataRow,
  DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID: refusalWithDataRow,
  DOMAIN_SETUP_SETTINGS_INVALID_JSON: refusalWithDataRow,
  DOMAIN_SETUP_INSTRUCTION_BLOCK_INVALID: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_DRIFT: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_CODEX_HOOK_TRUST_UNREADABLE: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_PI_SKILL_PATH: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_PI_SKILL_PATH_UNRESOLVABLE: refusalWithDataRow,
  DOMAIN_SETUP_CHECK_PI_SETTINGS_UNREADABLE: refusalWithDataRow,
  DOMAIN_SETUP_INSTALL_CONFLICT: refusalWithDataRow,
  DOMAIN_SETUP_INSTALL_TOOL_MISSING: refusalWithDataRow,
  DOMAIN_SETUP_SCAN_LOG_UNSAFE: refusalWithDataRow,
  DOMAIN_SETUP_SCAN_HELD: handoffRow,
  DOMAIN_SETUP_SCAN_UNRESOLVED: handoffRow,
  DOMAIN_SETUP_SCAN_UNAVAILABLE: handoffRow,
  DOMAIN_SETUP_SCAN_UNCONFIRMED: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "unknown",
  },
  DOMAIN_SETUP_SCAN_FINDINGS: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "completed",
  },
  DOMAIN_SETUP_ARCHIVE_GATE_DECLINED: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "completed",
  },
  DOMAIN_SETUP_INSTALL_HELD: handoffRow,
  DOMAIN_SETUP_INSTALL_UNRESOLVED: handoffRow,
  DOMAIN_SETUP_INSTALL_UNAVAILABLE: handoffRow,
  DOMAIN_SETUP_INSTALL_PARTIAL: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "partially-completed",
  },
  DOMAIN_SETUP_INSTALL_UNCONFIRMED: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "unknown",
  },
  DOMAIN_SETUP_RESTORE_NO_BACKUP: refusalWithDataRow,
  DOMAIN_SETUP_RESTORE_CONFLICT: refusalWithDataRow,
  DOMAIN_SETUP_RESTORE_INVALID: refusalWithDataRow,
  DOMAIN_SETUP_RESTORE_HELD: handoffRow,
  DOMAIN_SETUP_RESTORE_UNRESOLVED: handoffRow,
  DOMAIN_SETUP_RESTORE_UNAVAILABLE: handoffRow,
  DOMAIN_SETUP_RESTORE_UNCONFIRMED: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "unknown",
  },
  DOMAIN_MIGRATION_CONFIG_NOT_LINKED: refusalWithDataRow,
  DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE: refusalWithDataRow,
  DOMAIN_MIGRATION_LEDGER_EXISTS: refusalWithDataRow,
  DOMAIN_MIGRATION_DESTINATION_REAL: refusalWithDataRow,
  DOMAIN_MIGRATION_GROUP_NOT_CLEAR: refusalWithDataRow,
  DOMAIN_MIGRATION_CROSS_DEVICE: refusalWithDataRow,
  DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT: refusalWithDataRow,
  DOMAIN_MIGRATION_PRECONDITION_FAILED: refusalWithDataRow,
  DOMAIN_MIGRATION_NO_LEDGER: refusalWithDataRow,
  DOMAIN_MIGRATION_ALREADY_REVERTED: refusalWithDataRow,
  DOMAIN_MIGRATION_LEDGER_INVALID: refusalWithDataRow,
  DOMAIN_MIGRATION_REVERT_CONFLICT: refusalWithDataRow,
  DOMAIN_MIGRATION_APPLY_FAILED: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "completed",
  },
  DOMAIN_MIGRATION_HELD: handoffRow,
  DOMAIN_MIGRATION_UNRESOLVED: handoffRow,
  DOMAIN_MIGRATION_UNAVAILABLE: handoffRow,
  DOMAIN_MIGRATION_UNCONFIRMED: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "unknown",
  },
} as const satisfies CauseTable;
