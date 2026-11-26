import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import { causes } from "../../shared/causes.ts";
import type { PathValidator } from "../../shared/programs.ts";
import {
  configSplitGateStations,
  configSplitStepArgument,
  gateFailureFacts,
  migrationNothingChanged,
  migrationStationWords,
  prepareConfigSplit,
} from "./command-shared.ts";

export type MigrationPlanCommandOptions = {
  readonly home: string;
  readonly stateRoot: string;
  readonly validatePath: PathValidator;
};

export function createMigrationPlanCommand(
  options: MigrationPlanCommandOptions,
) {
  return command({
    identity: "setup.migration.plan",
    route: ["migration", "plan"],
    summary: "Plan a gated migration step without changing anything.",
    input: {
      arguments: [configSplitStepArgument],
      options: [],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { programs: true },
    stations: [
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.plan",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        trigger: "All gates passed and the migration plan was computed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.migration.plan:planned",
      }),
      ...configSplitGateStations("setup.migration.plan"),
    ],
    run: async (input, context) => {
      const prepared = await prepareConfigSplit(options, context.programs);
      if (!prepared.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration.plan",
            causeCode: prepared.causeCode,
          },
          gateFailureFacts(input.step, prepared),
        );
      }

      const { plan } = prepared;
      return context.result(
        {
          commandIdentity: "setup.migration.plan",
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        },
        {
          message: `Planned ${input.step}: ${String(plan.counts.link)} links, ${String(plan.counts.moveLink)} rebased links, ${String(plan.counts.move)} moves, ${String(plan.counts.mixedDir)} real folders.`,
          data: {
            step: input.step,
            counts: plan.counts,
            rowCount: plan.rows.length,
            rows: plan.rows.map((row) => ({
              action: row.action,
              destination: row.destination,
            })),
          },
          effects: migrationNothingChanged,
        },
      );
    },
  });
}
