import { join } from "node:path";
import type { ProgramsCapability, StateCapability } from "agent-cli-kernel";
import { station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  type LinkGroup,
  linkGroups,
  toLinkGroup,
} from "../../install/rules.ts";
import { causes } from "../../shared/causes.ts";
import { readLinkMapFile } from "../../shared/filesystem.ts";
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

export function revertFailureResult<CauseCode extends string>(
  step: string,
  failure: {
    readonly causeCode: CauseCode;
    readonly message: string;
    readonly detail: string;
  },
  group?: LinkGroup,
) {
  return {
    causeCode: failure.causeCode,
    facts: {
      message: failure.message,
      data:
        group === undefined
          ? { step, detail: failure.detail }
          : { step, group, detail: failure.detail },
      effects: migrationNothingChanged,
    },
  };
}

function nonCompletedTransactionResult(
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

function unconfirmedMigrationResult<Proof>(
  action: "apply" | "revert",
  label: string,
  outcome:
    | {
        readonly kind: "ran";
        readonly proof: Proof;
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

type SetupStateAddon = ReturnType<typeof stateAddon>;

type PreparedStepResult<Prepared, Failure> =
  | { readonly ok: true; readonly value: Prepared }
  | { readonly ok: false; readonly failure: Failure };

export async function runRecordedMigrationStep<
  Prepared,
  Failure,
  Executed,
  FailureResult,
>(params: {
  readonly action: "apply" | "revert";
  readonly label: string;
  readonly scopeKeys: readonly [string, ...string[]];
  readonly facts: Readonly<Record<string, string>>;
  readonly supersedeUnresolved?: boolean;
  readonly state: SetupStateAddon;
  readonly stateCapability: StateCapability<"migration.step">;
  readonly prepareInside: () => Promise<PreparedStepResult<Prepared, Failure>>;
  readonly execute: (prepared: Prepared) => Executed;
  readonly confirm: (executed: Executed, prepared: Prepared) => boolean;
  readonly formatFailure: (failure: Failure) => FailureResult;
}) {
  const failureBox: { value: Failure | null } = { value: null };
  const preparedBox: { value: Prepared | null } = { value: null };
  const executedBox: { value: Executed | null } = { value: null };

  const outcome = await params.state.transaction(
    params.stateCapability,
    {
      command: "setup.migration",
      scope: {
        resources: params.scopeKeys.map((key) => ({
          resource: "migration",
          key,
        })),
      },
      facts: params.facts,
      ...(params.supersedeUnresolved === true
        ? { supersedeUnresolved: true }
        : {}),
    },
    async (transaction) => {
      const checked = await params.prepareInside();
      if (!checked.ok) {
        failureBox.value = checked.failure;
        return;
      }
      preparedBox.value = checked.value;
      executedBox.value = await transaction.record(
        "migration.step",
        () => Promise.resolve(params.execute(checked.value)),
        (result) => Promise.resolve(params.confirm(result, checked.value)),
      );
    },
  );

  if (failureBox.value !== null) {
    return {
      status: "non-completed" as const,
      result: params.formatFailure(failureBox.value),
    };
  }

  const nonCompleted = nonCompletedTransactionResult(
    params.action,
    params.label,
    outcome,
  );
  if (nonCompleted !== null) {
    return { status: "non-completed" as const, result: nonCompleted };
  }

  if (
    outcome.kind !== "ran" ||
    outcome.proof.transactionState !== "completed" ||
    executedBox.value === null ||
    preparedBox.value === null
  ) {
    return {
      status: "unconfirmed" as const,
      result: unconfirmedMigrationResult(params.action, params.label, outcome),
    };
  }

  return {
    status: "completed" as const,
    prepared: preparedBox.value,
    executed: executedBox.value,
    proof: outcome.proof,
  };
}

type ConfigSplitReadOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly validatePath: PathValidator;
};

function readLinkMapDestinations(
  repoRoot: string,
):
  | { readonly ok: true; readonly destinations: readonly string[] }
  | ConfigSplitGateFailure {
  try {
    return {
      ok: true,
      destinations: readLinkMapFile(repoRoot).map((entry) => entry.destination),
    };
  } catch (error) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      message: `Could not read the link map. Repair: restore ${join(repoRoot, "config", "links.json")}, then run the command again.`,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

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
  const linkMap = readLinkMapDestinations(options.repoRoot);
  if (!linkMap.ok) return linkMap;
  return {
    ok: true,
    gates,
    plan: buildConfigSplitPlan(gates, linkMap.destinations),
  };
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
    choices: [
      "config-split",
      "gemini-cutover",
      "harness-cutover",
      "layer-cutover",
    ],
    pattern: null,
  },
} as const;

export const migrationGroupOption = {
  name: "--group",
  aliases: [],
  summary:
    "Link group name (required for layer-cutover, refused for every other step).",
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
  step: string,
  rawGroup: string | undefined,
):
  | { readonly ok: true; readonly group: LinkGroup | null }
  | { readonly ok: false; readonly message: string; readonly detail: string } {
  if (step !== "layer-cutover") {
    if (rawGroup !== undefined) {
      return {
        ok: false,
        message: `Refused: --group is only valid for layer-cutover, not ${step}. Repair: remove --group and run again.`,
        detail: "--group",
      };
    }
    return { ok: true, group: null };
  }
  const group = toLinkGroup(rawGroup);
  if (group === null) {
    return {
      ok: false,
      message: `Refused: layer-cutover requires --group <name> (${linkGroups.join(", ")}). Repair: pass --group <name> and run again.`,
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
