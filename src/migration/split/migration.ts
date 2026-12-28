import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { causes } from "../../shared/causes.ts";
import type { PathValidator } from "../../shared/programs.ts";
import { runLayerCutoverApply } from "../cutover/apply.ts";
import { runLayerCutoverRevert } from "../cutover/revert.ts";
import { runGeminiCutoverApply } from "../gemini/apply.ts";
import { runGeminiCutoverRevert } from "../gemini/revert.ts";
import { runHarnessCutoverApply } from "../harness/apply.ts";
import { runHarnessCutoverRevert } from "../harness/revert.ts";
import { type BeforeTransactionHook, runMigrationApply } from "./apply.ts";
import {
  configSplitGateStations,
  layerCutoverGateStations,
  migrationGroupOption,
  migrationHandoffGuidance,
  migrationNothingChanged,
  migrationStationWords,
  migrationStepArgument,
  resolveStepGroup,
} from "./command-shared.ts";
import type { ApplyProgressHook } from "./executor.ts";
import { runMigrationRevert } from "./revert.ts";
import type { RevertProgressHook } from "./reverter.ts";

const unresolvedRepair =
  "Run status to inspect unfinished setup operations, then run setup migration revert <step> (with --group <name> for layer-cutover) to restore the prior state.";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type MigrationCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly platform: string;
  readonly state: SetupStateAddon;
  readonly validatePath: PathValidator;
  readonly onProgress?: ApplyProgressHook;
  readonly onRevertProgress?: RevertProgressHook;
  readonly onBeforeTransaction?: BeforeTransactionHook;
};

const migrationActionArgument = {
  name: "action",
  summary: "Migration action to perform.",
  required: true,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 16,
    choices: ["apply", "revert"],
    pattern: null,
  },
} as const;

export function createMigrationCommand(options: MigrationCommandOptions) {
  return changing({
    identity: "setup.migration",
    route: ["migration"],
    summary: "Apply or revert a gated migration step with a durable ledger.",
    input: {
      arguments: [migrationActionArgument, migrationStepArgument],
      options: [migrationGroupOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { programs: true },
    effectClass: "external",
    effects: ["migration.step"],
    ifNoResult: options.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_MIGRATION_HELD",
    unresolvedCaseCause: "DOMAIN_MIGRATION_UNRESOLVED",
    stations: [
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
        causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        trigger: "The migration action completed and was confirmed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.migration:completed",
      }),
      ...configSplitGateStations("setup.migration"),
      ...layerCutoverGateStations("setup.migration"),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
        causeCode: "DOMAIN_MIGRATION_APPLY_FAILED",
        trigger:
          "A filesystem operation failed during apply after writing the ledger.",
        repairAction:
          "Run setup migration revert <step> (with --group <name> for layer-cutover) to restore the prior state from the ledger.",
        guidance: migrationHandoffGuidance(
          "Apply stopped on a filesystem error after recording its ledger.",
        ),
        independentObservable: "setup.migration:apply-failed",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
        causeCode: "DOMAIN_MIGRATION_NO_LEDGER",
        trigger: "No ledger exists for this migration step.",
        repairAction: "Run setup migration apply before attempting a revert.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Nothing to revert; no ledger exists for this step.",
          },
        },
        independentObservable: "setup.migration:no-ledger",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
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
        independentObservable: "setup.migration:already-reverted",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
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
        independentObservable: "setup.migration:ledger-invalid",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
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
        independentObservable: "setup.migration:revert-conflict",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
        causeCode: "DOMAIN_MIGRATION_HELD",
        trigger: "Another migration action is running for this step.",
        repairAction: "Wait for that run to finish, then check status.",
        guidance: migrationHandoffGuidance(
          "Another migration action is running for this step.",
        ),
        independentObservable: "setup.migration:held",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
        causeCode: "DOMAIN_MIGRATION_UNRESOLVED",
        trigger: "An earlier migration run for this step never finished.",
        repairAction: unresolvedRepair,
        guidance: migrationHandoffGuidance(
          "An earlier migration run for this step never finished.",
        ),
        independentObservable: "setup.migration:unresolved",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
        causeCode: "DOMAIN_MIGRATION_UNAVAILABLE",
        trigger: "The setup state folder cannot accept a new transaction.",
        repairAction:
          "Inspect the state folder permissions and run status before retrying.",
        guidance: migrationHandoffGuidance(
          "The setup state folder cannot accept a new transaction.",
        ),
        independentObservable: "setup.migration:unavailable",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration",
        causeCode: "DOMAIN_MIGRATION_UNCONFIRMED",
        trigger: "The migration action started and was not confirmed.",
        repairAction: unresolvedRepair,
        guidance: migrationHandoffGuidance(
          "The migration action started and was not confirmed.",
        ),
        independentObservable: "setup.migration:unconfirmed",
      }),
    ],
    run: async (input, context) => {
      const checkedGroup = resolveStepGroup(input.step, input["--group"]);
      if (!checkedGroup.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration",
            causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
          },
          {
            message: checkedGroup.message,
            data: { step: input.step, detail: checkedGroup.detail },
            effects: migrationNothingChanged,
          },
        );
      }

      if (input.step === "gemini-cutover") {
        const outcome =
          input.action === "apply"
            ? await runGeminiCutoverApply(options, context.state)
            : await runGeminiCutoverRevert(options, context.state);
        return context.result(
          {
            commandIdentity: "setup.migration",
            causeCode: outcome.causeCode,
          },
          outcome.facts,
        );
      }

      if (input.step === "harness-cutover") {
        const outcome =
          input.action === "apply"
            ? await runHarnessCutoverApply(options, context.state)
            : await runHarnessCutoverRevert(options, context.state);
        return context.result(
          {
            commandIdentity: "setup.migration",
            causeCode: outcome.causeCode,
          },
          outcome.facts,
        );
      }

      if (input.step === "layer-cutover" && checkedGroup.group !== null) {
        const outcome =
          input.action === "apply"
            ? await runLayerCutoverApply(
                checkedGroup.group,
                options,
                context.state,
              )
            : await runLayerCutoverRevert(
                checkedGroup.group,
                options,
                context.state,
              );
        return context.result(
          {
            commandIdentity: "setup.migration",
            causeCode: outcome.causeCode,
          },
          outcome.facts,
        );
      }

      const outcome =
        input.action === "apply"
          ? await runMigrationApply(input.step, options, {
              programs: context.programs,
              state: context.state,
            })
          : await runMigrationRevert(input.step, options, context.state);
      return context.result(
        {
          commandIdentity: "setup.migration",
          causeCode: outcome.causeCode,
        },
        outcome.facts,
      );
    },
  });
}
