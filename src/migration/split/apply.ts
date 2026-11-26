import { existsSync } from "node:fs";
import { join } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { causes } from "../../shared/causes.ts";
import type { PathValidator } from "../../shared/programs.ts";
import {
  configSplitGateStations,
  configSplitStepArgument,
  gateFailureFacts,
  migrationHandoffGuidance,
  migrationNothingChanged,
  migrationStationWords,
  prepareConfigSplit,
} from "./command-shared.ts";
import {
  type ApplyExecutionResult,
  executeConfigSplitApply,
} from "./executor.ts";

const unresolvedRepair =
  "Run status to inspect unfinished setup operations, then run setup migration revert config-split to restore the prior state.";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type MigrationApplyCommandOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly validatePath: PathValidator;
};

function nonRanApplyCause(kind: string) {
  if (kind === "held-lock") return "DOMAIN_MIGRATION_APPLY_HELD" as const;
  if (kind === "unresolved-case") {
    return "DOMAIN_MIGRATION_APPLY_UNRESOLVED" as const;
  }
  return "DOMAIN_MIGRATION_APPLY_UNAVAILABLE" as const;
}

export function createMigrationApplyCommand(
  options: MigrationApplyCommandOptions,
) {
  return changing({
    identity: "setup.migration.apply",
    route: ["migration", "apply"],
    summary: "Apply a gated migration step with a durable ledger.",
    input: {
      arguments: [configSplitStepArgument],
      options: [],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { programs: true },
    effectClass: "external",
    effects: ["migration.config-split.apply"],
    ifNoResult: options.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_MIGRATION_APPLY_HELD",
    unresolvedCaseCause: "DOMAIN_MIGRATION_APPLY_UNRESOLVED",
    stations: [
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.apply",
        causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        trigger: "The migration step completed and every ledger row is done.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.migration.apply:completed",
      }),
      ...configSplitGateStations("setup.migration.apply"),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.apply",
        causeCode: "DOMAIN_MIGRATION_APPLY_FAILED",
        trigger:
          "A filesystem operation failed during apply after writing the ledger.",
        repairAction:
          "Run setup migration revert config-split to restore the prior state from the ledger.",
        guidance: migrationHandoffGuidance(
          "Apply stopped on a filesystem error after recording its ledger.",
        ),
        independentObservable: "setup.migration.apply:failed",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.apply",
        causeCode: "DOMAIN_MIGRATION_APPLY_HELD",
        trigger: "Another migration apply is running for this step.",
        repairAction: "Wait for that run to finish, then check status.",
        guidance: migrationHandoffGuidance(
          "Another migration apply is running for this step.",
        ),
        independentObservable: "setup.migration.apply:held",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.apply",
        causeCode: "DOMAIN_MIGRATION_APPLY_UNRESOLVED",
        trigger: "An earlier migration apply for this step never finished.",
        repairAction: unresolvedRepair,
        guidance: migrationHandoffGuidance(
          "An earlier migration apply for this step never finished.",
        ),
        independentObservable: "setup.migration.apply:unresolved",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.apply",
        causeCode: "DOMAIN_MIGRATION_APPLY_UNAVAILABLE",
        trigger: "The setup state folder cannot accept a new transaction.",
        repairAction:
          "Inspect the state folder permissions and run status before retrying.",
        guidance: migrationHandoffGuidance(
          "The setup state folder cannot accept a new transaction.",
        ),
        independentObservable: "setup.migration.apply:unavailable",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.apply",
        causeCode: "DOMAIN_MIGRATION_APPLY_UNCONFIRMED",
        trigger: "The migration apply started and was not confirmed.",
        repairAction: unresolvedRepair,
        guidance: migrationHandoffGuidance(
          "The migration apply started and was not confirmed.",
        ),
        independentObservable: "setup.migration.apply:unconfirmed",
      }),
    ],
    run: async (input, context) => {
      const prepared = await prepareConfigSplit(options, context.programs);
      if (!prepared.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration.apply",
            causeCode: prepared.causeCode,
          },
          gateFailureFacts(input.step, prepared),
        );
      }

      const { gates, plan } = prepared;
      const executionBox: { value: ApplyExecutionResult | null } = {
        value: null,
      };

      const outcome = await options.state.transaction(
        context.state,
        {
          command: "setup.migration.apply",
          scope: {
            resources: [{ resource: "migration-apply", key: input.step }],
          },
          facts: { step: input.step },
        },
        async (transaction) => {
          executionBox.value = await transaction.record(
            "migration.config-split.apply",
            () =>
              Promise.resolve(
                executeConfigSplitApply(gates, plan, options.stateRoot),
              ),
            (result) =>
              Promise.resolve(
                existsSync(join(result.ledgerDir, "ledger.jsonl")),
              ),
          );
        },
      );

      if (outcome.kind !== "ran") {
        return context.result(
          {
            commandIdentity: "setup.migration.apply",
            causeCode: nonRanApplyCause(outcome.kind),
          },
          {
            message: `Migration apply did not run: ${outcome.kind}.`,
            data: null,
            effects: migrationNothingChanged,
          },
        );
      }

      if (outcome.proof.transactionState === "unchanged") {
        return context.result(
          {
            commandIdentity: "setup.migration.apply",
            causeCode: "DOMAIN_MIGRATION_APPLY_UNAVAILABLE",
          },
          {
            message: `Nothing was applied for ${input.step}.`,
            data: null,
            effects: migrationNothingChanged,
          },
        );
      }

      const execution = executionBox.value;
      if (
        outcome.proof.transactionState !== "completed" ||
        execution === null
      ) {
        return context.result(
          {
            commandIdentity: "setup.migration.apply",
            causeCode: "DOMAIN_MIGRATION_APPLY_UNCONFIRMED",
          },
          {
            message: `Migration apply for ${input.step} was not confirmed.`,
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      if (!execution.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration.apply",
            causeCode: "DOMAIN_MIGRATION_APPLY_FAILED",
          },
          {
            message: `Migration apply failed at ${execution.failedDestination} (${execution.errorCode}): ${execution.errorMessage}`,
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      return context.result(
        {
          commandIdentity: "setup.migration.apply",
          causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        },
        {
          message: `Applied ${input.step} (${String(execution.rows.length)} rows).`,
          data: {
            step: input.step,
            ledgerDir: execution.ledgerDir,
            counts: plan.counts,
            rowCount: execution.rows.length,
          },
          transaction: outcome.proof,
        },
      );
    },
  });
}
