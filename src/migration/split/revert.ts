import { existsSync } from "node:fs";
import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { causes } from "../../shared/causes.ts";
import {
  configSplitStepArgument,
  migrationHandoffGuidance,
  migrationNothingChanged,
  migrationStationWords,
} from "./command-shared.ts";
import { validateConfigSplitRevert } from "./revert-validate.ts";
import { executeConfigSplitRevert } from "./reverter.ts";

const unresolvedRepair =
  "Run status to inspect unfinished setup operations, then inspect ~/.config and the ledger folder by hand.";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type MigrationRevertCommandOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
};

function nonRanRevertCause(kind: string) {
  if (kind === "held-lock") return "DOMAIN_MIGRATION_REVERT_HELD" as const;
  if (kind === "unresolved-case") {
    return "DOMAIN_MIGRATION_REVERT_UNRESOLVED" as const;
  }
  return "DOMAIN_MIGRATION_REVERT_UNAVAILABLE" as const;
}

export function createMigrationRevertCommand(
  options: MigrationRevertCommandOptions,
) {
  return changing({
    identity: "setup.migration.revert",
    route: ["migration", "revert"],
    summary: "Revert a migration step from its durable ledger.",
    input: {
      arguments: [configSplitStepArgument],
      options: [],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    effectClass: "external",
    effects: ["migration.config-split.revert"],
    ifNoResult: options.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_MIGRATION_REVERT_HELD",
    unresolvedCaseCause: "DOMAIN_MIGRATION_REVERT_UNRESOLVED",
    stations: [
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        trigger:
          "The migration step was reverted and the original link restored.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.migration.revert:completed",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_NO_LEDGER",
        trigger: "No ledger exists for this migration step.",
        repairAction: "Run setup migration apply before attempting a revert.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Nothing to revert; no ledger exists for this step.",
          },
        },
        independentObservable: "setup.migration.revert:no-ledger",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_ALREADY_REVERTED",
        trigger: "The latest ledger for this step has already been reverted.",
        repairAction:
          "Inspect the ledger folder; this step was already reverted.",
        guidance: {
          next: {
            kind: "instruction",
            text: "This migration ledger has already been reverted.",
          },
        },
        independentObservable: "setup.migration.revert:already-reverted",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_LEDGER_INVALID",
        trigger: "The migration ledger is missing, empty, or malformed.",
        repairAction:
          "Inspect the ledger file under XDG_STATE_HOME/setup/migration.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect the ledger file before making further changes.",
          },
        },
        independentObservable: "setup.migration.revert:ledger-invalid",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_REVERT_CONFLICT",
        trigger:
          "A destination or checkout path changed externally outside valid recovery boundaries.",
        repairAction:
          "Reconcile the reported path by hand so it matches the ledger, then run revert again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Reconcile the reported external change, then run revert again.",
          },
        },
        independentObservable: "setup.migration.revert:conflict",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
        trigger: "A live socket or pipe is reachable in a post-apply entry.",
        repairAction:
          "Stop the owner of the reported socket or pipe, then run revert again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Stop the owner of the reported socket or pipe, then run revert again.",
          },
        },
        independentObservable: "setup.migration.revert:special-file",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_REVERT_HELD",
        trigger: "Another migration revert is running for this step.",
        repairAction: "Wait for that run to finish, then check status.",
        guidance: migrationHandoffGuidance(
          "Another migration revert is running for this step.",
        ),
        independentObservable: "setup.migration.revert:held",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_REVERT_UNRESOLVED",
        trigger: "An earlier migration revert for this step never finished.",
        repairAction: unresolvedRepair,
        guidance: migrationHandoffGuidance(
          "An earlier migration revert for this step never finished.",
        ),
        independentObservable: "setup.migration.revert:unresolved",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_REVERT_UNAVAILABLE",
        trigger: "The setup state folder cannot accept a new transaction.",
        repairAction:
          "Inspect the state folder permissions and run status before retrying.",
        guidance: migrationHandoffGuidance(
          "The setup state folder cannot accept a new transaction.",
        ),
        independentObservable: "setup.migration.revert:unavailable",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.revert",
        causeCode: "DOMAIN_MIGRATION_REVERT_UNCONFIRMED",
        trigger: "The migration revert started and was not confirmed.",
        repairAction: unresolvedRepair,
        guidance: migrationHandoffGuidance(
          "The migration revert started and was not confirmed.",
        ),
        independentObservable: "setup.migration.revert:unconfirmed",
      }),
    ],
    run: async (input, context) => {
      const validated = validateConfigSplitRevert(
        options.home,
        options.stateRoot,
      );
      if (!validated.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration.revert",
            causeCode: validated.causeCode,
          },
          {
            message: validated.message,
            data: { step: input.step, detail: validated.detail },
            effects: migrationNothingChanged,
          },
        );
      }

      const summaryBox: {
        value: {
          readonly rowsUndone: number;
          readonly carriedBack: number;
        } | null;
      } = { value: null };

      const outcome = await options.state.transaction(
        context.state,
        {
          command: "setup.migration.revert",
          scope: {
            resources: [{ resource: "migration-revert", key: input.step }],
          },
          facts: { step: input.step },
        },
        async (transaction) => {
          summaryBox.value = await transaction.record(
            "migration.config-split.revert",
            () => Promise.resolve(executeConfigSplitRevert(validated)),
            () => Promise.resolve(existsSync(validated.handle.revertedPath)),
          );
        },
      );

      if (outcome.kind !== "ran") {
        return context.result(
          {
            commandIdentity: "setup.migration.revert",
            causeCode: nonRanRevertCause(outcome.kind),
          },
          {
            message: `Migration revert did not run: ${outcome.kind}.`,
            data: null,
            effects: migrationNothingChanged,
          },
        );
      }

      if (outcome.proof.transactionState === "unchanged") {
        return context.result(
          {
            commandIdentity: "setup.migration.revert",
            causeCode: "DOMAIN_MIGRATION_REVERT_UNAVAILABLE",
          },
          {
            message: `Nothing was reverted for ${input.step}.`,
            data: null,
            effects: migrationNothingChanged,
          },
        );
      }

      const completedSummary = summaryBox.value;
      if (
        outcome.proof.transactionState !== "completed" ||
        completedSummary === null
      ) {
        return context.result(
          {
            commandIdentity: "setup.migration.revert",
            causeCode: "DOMAIN_MIGRATION_REVERT_UNCONFIRMED",
          },
          {
            message: `Migration revert for ${input.step} was not confirmed.`,
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      return context.result(
        {
          commandIdentity: "setup.migration.revert",
          causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        },
        {
          message: `Reverted ${input.step}: ${String(completedSummary.rowsUndone)} ledger rows undone, ${String(completedSummary.carriedBack)} post-apply entries carried back.`,
          data: {
            step: input.step,
            ledgerDir: validated.handle.dir,
            rowsUndone: completedSummary.rowsUndone,
            carriedBack: completedSummary.carriedBack,
          },
          transaction: outcome.proof,
        },
      );
    },
  });
}
