import type { ProgramsCapability } from "agent-cli-kernel";
import { station } from "agent-cli-kernel";
import { causes } from "../../shared/causes.ts";
import type { PathValidator } from "../../shared/programs.ts";
import {
  type ConfigSplitGateFailure,
  type ConfigSplitPreflight,
  runConfigSplitGates,
} from "./gates.ts";
import { buildConfigSplitPlan, type PlannedConfigSplit } from "./planner.ts";

export type MigrationEffect =
  | "migration.config-split"
  | "migration.harness-cutover";

export function formatMigrationPlanData(
  step: string,
  counts: Readonly<Record<string, number>>,
  rows: readonly { readonly action: string; readonly destination: string }[],
) {
  return {
    step,
    counts,
    rowCount: rows.length,
    rows: rows.map((row) => ({
      action: row.action,
      destination: row.destination,
    })),
  };
}

export type PreparedConfigSplit =
  | {
      readonly ok: true;
      readonly gates: ConfigSplitPreflight;
      readonly plan: PlannedConfigSplit;
    }
  | ConfigSplitGateFailure;

export function gateFailureFacts(
  step: string,
  failure: { readonly message: string; readonly detail: string },
) {
  return {
    message: failure.message,
    data: { step, detail: failure.detail },
    effects: migrationNothingChanged,
  } as const;
}

export function nonCompletedTransactionResult(
  action: "apply" | "revert",
  step: string,
  outcome:
    | {
        readonly kind: "ran";
        readonly proof: { readonly transactionState: string };
      }
    | { readonly kind: string },
) {
  if (outcome.kind !== "ran") {
    const causeCode =
      outcome.kind === "held-lock"
        ? ("DOMAIN_MIGRATION_HELD" as const)
        : outcome.kind === "unresolved-case"
          ? ("DOMAIN_MIGRATION_UNRESOLVED" as const)
          : ("DOMAIN_MIGRATION_UNAVAILABLE" as const);
    return {
      causeCode,
      facts: {
        message: `Migration ${action} did not run: ${outcome.kind}.`,
        data: null,
        effects: migrationNothingChanged,
      },
    };
  }
  if ("proof" in outcome && outcome.proof.transactionState === "unchanged") {
    const verb = action === "apply" ? "applied" : "reverted";
    return {
      causeCode: "DOMAIN_MIGRATION_UNAVAILABLE" as const,
      facts: {
        message: `Nothing was ${verb} for ${step}.`,
        data: null,
        effects: migrationNothingChanged,
      },
    };
  }
  return null;
}

export type ConfigSplitReadOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly validatePath: PathValidator;
};

export async function prepareConfigSplit(
  options: ConfigSplitReadOptions,
  programs: ProgramsCapability,
): Promise<PreparedConfigSplit> {
  const gates = await runConfigSplitGates({
    home: options.home,
    stateRoot: options.stateRoot,
    programs,
    validatePath: options.validatePath,
  });
  if (!gates.ok) return gates;
  return { ok: true, gates, plan: buildConfigSplitPlan(gates) };
}

export const migrationStationWords = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

export const migrationNothingChanged = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const supportedMigrationSteps = ["config-split", "harness-cutover"] as const;

export const migrationStepArgument = {
  name: "step",
  summary: "Migration step name.",
  required: true,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 32,
    choices: supportedMigrationSteps,
    pattern: null,
  },
} as const;

export function migrationHandoffGuidance(reason: string) {
  return {
    handoff: {
      owner: "human",
      reason,
      inspect: [
        {
          kind: "command",
          command: "setup.status",
          args: [],
        },
      ],
    },
  } as const;
}

export function migrationGateStations<Id extends string>(commandIdentity: Id) {
  return [
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
      trigger:
        "~/.config is not the whole-folder link to ~/code/dotfiles/config.",
      repairAction:
        "Verify ~/.config points to ~/code/dotfiles/config before running config-split.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Verify ~/.config points to ~/code/dotfiles/config before running config-split.",
        },
      },
      independentObservable: `${commandIdentity}:config-not-linked`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_LEDGER_EXISTS",
      trigger: "A ledger for this migration step already exists.",
      repairAction:
        "Inspect the existing migration ledger or run revert before starting a new run.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Inspect the existing migration ledger or run revert before starting a new run.",
        },
      },
      independentObservable: `${commandIdentity}:ledger-exists`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_ROUTES_OLD",
      trigger:
        "A migration.json route file is missing, unreadable, unresolved, or points into the old checkout or graveyard.",
      repairAction:
        "Update the reported route file so every route resolves outside the old checkout and graveyard, then retry.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Resolve every route issue in the migration.json route files, then run the command again.",
        },
      },
      independentObservable: `${commandIdentity}:routes-old`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_SETUP_HARNESS_LINKED",
      trigger:
        "An ancestor folder between HOME and a harness destination is a symlink.",
      repairAction:
        "Replace the symlinked ancestor folder with a real folder before running harness-cutover.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Replace the symlinked harness ancestor folder with a real directory, then retry.",
        },
      },
      independentObservable: `${commandIdentity}:harness-linked`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_LINK_FOREIGN",
      trigger:
        "A linked harness destination points outside the old checkout and graveyard.",
      repairAction:
        "Inspect the reported symlink and move or remove it by hand before running harness-cutover.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Inspect the foreign symlink at the reported destination before retrying.",
        },
      },
      independentObservable: `${commandIdentity}:link-foreign`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
      trigger:
        "An owned-key settings target is missing, unreadable, not a JSON object, or has a malformed hooks structure.",
      repairAction:
        "Repair the reported harness settings file so it is valid JSON with a compatible hooks structure, then retry.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Repair the reported harness settings JSON file, then run the command again.",
        },
      },
      independentObservable: `${commandIdentity}:settings-invalid-json`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_CROSS_DEVICE",
      trigger:
        "The migration ledger ancestor or HOME and a migration target are on different devices.",
      repairAction:
        "Keep HOME, the migration state folder, and ~/code/dotfiles on the same filesystem, then retry.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Keep the migration state folder and targets on the same filesystem, then retry.",
        },
      },
      independentObservable: `${commandIdentity}:cross-device`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
      trigger:
        "A live socket or pipe is reachable under ~/code/dotfiles/config.",
      repairAction:
        "Stop the owner of the reported socket or pipe, then run the command again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Stop the owner of the reported socket or pipe, then run the command again.",
        },
      },
      independentObservable: `${commandIdentity}:special-file`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      trigger: "A migration prerequisite failed before acting.",
      repairAction:
        "Resolve the reported prerequisite issue, then run the command again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Resolve the reported prerequisite issue, then run the command again.",
        },
      },
      independentObservable: `${commandIdentity}:precondition-failed`,
    }),
  ] as const;
}
