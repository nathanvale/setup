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
  DOMAIN_SETUP_OLD_CHECKOUT_PRESENT: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_SETUP_HARNESS_LINKED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_SETUP_OWNED_KEY_INVALID: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_SETUP_SETTINGS_INVALID_JSON: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_SETUP_CHECK_DRIFT: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_SETUP_INSTALL_CONFLICT: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_SETUP_INSTALL_TOOL_MISSING: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_SETUP_SCAN_LOG_UNSAFE: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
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
} as const satisfies CauseTable;
