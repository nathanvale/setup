import type { ProgramsCapability } from "agent-cli-kernel";
import { station } from "agent-cli-kernel";
import {
  type LinkGroup,
  linkGroups,
  toLinkGroup,
} from "../../install/rules.ts";
import { causes } from "../../shared/causes.ts";
import type { PathValidator } from "../../shared/programs.ts";
import {
  type ConfigSplitGateFailure,
  type ConfigSplitPreflight,
  runConfigSplitGates,
} from "./gates.ts";
import { buildConfigSplitPlan, type PlannedConfigSplit } from "./planner.ts";

type PreparedConfigSplit =
  | {
      readonly ok: true;
      readonly gates: ConfigSplitPreflight;
      readonly plan: PlannedConfigSplit;
    }
  | ConfigSplitGateFailure;

export function gateFailureFacts(
  step: string,
  failure: ConfigSplitGateFailure,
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

export function unconfirmedMigrationResult(
  action: "apply" | "revert",
  label: string,
  outcome:
    | {
        readonly kind: "ran";
        readonly proof: { readonly transactionState: string };
      }
    | { readonly kind: string },
) {
  return {
    causeCode: "DOMAIN_MIGRATION_UNCONFIRMED" as const,
    facts: {
      message: `Migration ${action} for ${label} was not confirmed.`,
      data: null,
      ...(outcome.kind === "ran" && "proof" in outcome
        ? { transaction: outcome.proof }
        : {}),
    },
  };
}

type ConfigSplitReadOptions = {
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

export const migrationStepArgument = {
  name: "step",
  summary: "Migration step name.",
  required: true,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 32,
    choices: ["config-split", "layer-cutover"],
    pattern: null,
  },
} as const;

export const migrationGroupOption = {
  name: "--group",
  aliases: [],
  summary:
    "Link group name (required for layer-cutover, refused for config-split).",
  required: false,
  repeatable: false,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 32,
    choices: linkGroups,
    pattern: null,
  },
} as const;

export function resolveStepGroup(
  step: "config-split" | "layer-cutover",
  rawGroup: string | undefined,
):
  | { readonly ok: true; readonly group: LinkGroup | null }
  | { readonly ok: false; readonly message: string; readonly detail: string } {
  if (step === "config-split") {
    if (rawGroup !== undefined) {
      return {
        ok: false,
        message:
          "Refused: --group is only valid for layer-cutover, not config-split. Remove --group and run again.",
        detail: "--group",
      };
    }
    return { ok: true, group: null };
  }
  const group = toLinkGroup(rawGroup);
  if (group === null) {
    return {
      ok: false,
      message: `Refused: layer-cutover requires --group <name> (${linkGroups.join(", ")}). Pass --group and run again.`,
      detail: "--group",
    };
  }
  return { ok: true, group };
}

export function layerCutoverGateStations<Id extends string>(
  commandIdentity: Id,
) {
  return [
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_CONFIG_SPLIT_NOT_DONE",
      trigger:
        "No done, un-reverted config-split ledger exists before running layer-cutover.",
      repairAction:
        "Run setup migration apply config-split before running layer-cutover.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Run setup migration apply config-split, then run layer-cutover again.",
        },
      },
      independentObservable: `${commandIdentity}:config-split-not-done`,
    }),
    station(causes, {
      ...migrationStationWords,
      commandIdentity,
      causeCode: "DOMAIN_MIGRATION_DESTINATION_REAL",
      trigger:
        "A link-map destination is a real file or directory, or links outside the old checkout, graveyard, and setup checkout.",
      repairAction:
        "Inspect the reported destination path and reconcile it before running layer-cutover again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Inspect and reconcile the reported destination path, then run layer-cutover again.",
        },
      },
      independentObservable: `${commandIdentity}:destination-real`,
    }),
  ] as const;
}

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

export function configSplitGateStations<Id extends string>(
  commandIdentity: Id,
) {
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
      causeCode: "DOMAIN_MIGRATION_CROSS_DEVICE",
      trigger: "HOME and ~/code/dotfiles/config are on different devices.",
      repairAction:
        "Keep HOME and ~/code/dotfiles on the same filesystem so runtime entries move by rename.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Move ~/code/dotfiles onto the same filesystem as HOME, then retry.",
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
