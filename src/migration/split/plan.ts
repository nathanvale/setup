import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import { causes } from "../../shared/causes.ts";
import type { PathValidator } from "../../shared/programs.ts";
import {
  type DeviceIdReader,
  prepareHarnessCutover,
} from "../harness/gates.ts";
import {
  formatMigrationPlanData,
  gateFailureFacts,
  migrationGateStations,
  migrationNothingChanged,
  migrationStationWords,
  migrationStepArgument,
  prepareConfigSplit,
} from "./command-shared.ts";

export type MigrationPlanCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly validatePath: PathValidator;
  readonly getDeviceId?: DeviceIdReader;
};

export function createMigrationPlanCommand(
  options: MigrationPlanCommandOptions,
) {
  return command({
    identity: "setup.migration.plan",
    route: ["migration", "plan"],
    summary: "Plan a gated migration step without changing anything.",
    input: {
      arguments: [migrationStepArgument],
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
      ...migrationGateStations("setup.migration.plan"),
    ],
    run: async (input, context) => {
      const planned =
        input.step === "harness-cutover"
          ? prepareHarnessCutover({
              repoRoot: options.repoRoot,
              home: options.home,
              stateRoot: options.stateRoot,
              ...(options.getDeviceId === undefined
                ? {}
                : { getDeviceId: options.getDeviceId }),
            })
          : await prepareConfigSplit(options, context.programs);

      if (!planned.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration.plan",
            causeCode: planned.causeCode,
          },
          gateFailureFacts(input.step, planned),
        );
      }

      const message =
        input.step === "harness-cutover" && "pointers" in planned.plan.counts
          ? `Planned ${input.step}: ${String(planned.plan.counts.pointers)} pointers, ${String(planned.plan.counts.ownedKeys)} owned-key files.`
          : "link" in planned.plan.counts
            ? `Planned ${input.step}: ${String(planned.plan.counts.link)} links, ${String(planned.plan.counts.moveLink)} rebased links, ${String(planned.plan.counts.move)} moves, ${String(planned.plan.counts.mixedDir)} real folders.`
            : `Planned ${input.step}.`;

      return context.result(
        {
          commandIdentity: "setup.migration.plan",
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        },
        {
          message,
          data: formatMigrationPlanData(
            input.step,
            planned.plan.counts,
            planned.plan.rows,
          ),
          effects: migrationNothingChanged,
        },
      );
    },
  });
}
