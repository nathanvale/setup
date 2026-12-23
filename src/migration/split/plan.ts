import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import { causes } from "../../shared/causes.ts";
import type { PathValidator } from "../../shared/programs.ts";
import { prepareLayerCutover } from "../cutover/plan.ts";
import { isUnchangedRow } from "../cutover/plan-shared.ts";
import { prepareGeminiCutover } from "../gemini/plan.ts";
import { prepareHarnessCutover } from "../harness/plan.ts";
import {
  configSplitGateStations,
  gateFailureFacts,
  layerCutoverGateStations,
  migrationGroupOption,
  migrationNothingChanged,
  migrationStationWords,
  migrationStepArgument,
  prepareConfigSplit,
  resolveStepGroup,
} from "./command-shared.ts";

type MigrationPlanCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly platform: string;
  readonly validatePath: PathValidator;
};

function prepareFileStep(
  step: "gemini-cutover" | "harness-cutover",
  options: MigrationPlanCommandOptions,
) {
  if (step === "gemini-cutover") {
    const prepared = prepareGeminiCutover(options);
    if (!prepared.ok) return prepared;
    return {
      ok: true as const,
      summary: `${String(prepared.counts.write)} write, ${String(prepared.counts.unchanged)} unchanged`,
      counts: prepared.counts,
      rows: prepared.rows,
    };
  }
  const prepared = prepareHarnessCutover(options);
  if (!prepared.ok) return prepared;
  return {
    ok: true as const,
    summary: `${String(prepared.counts.convert)} convert, ${String(prepared.counts.unchanged)} unchanged`,
    counts: prepared.counts,
    rows: prepared.rows,
  };
}

export function createMigrationPlanCommand(
  options: MigrationPlanCommandOptions,
) {
  return command({
    identity: "setup.migration.plan",
    route: ["migration", "plan"],
    summary: "Plan a gated migration step without changing anything.",
    input: {
      arguments: [migrationStepArgument],
      options: [migrationGroupOption],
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
      ...layerCutoverGateStations("setup.migration.plan"),
    ],
    run: async (input, context) => {
      const checkedGroup = resolveStepGroup(input.step, input["--group"]);
      if (!checkedGroup.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration.plan",
            causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
          },
          {
            message: checkedGroup.message,
            data: { step: input.step, detail: checkedGroup.detail },
            effects: migrationNothingChanged,
          },
        );
      }

      if (input.step === "gemini-cutover" || input.step === "harness-cutover") {
        const prepared = prepareFileStep(input.step, options);
        if (!prepared.ok) {
          return context.result(
            {
              commandIdentity: "setup.migration.plan",
              causeCode: prepared.causeCode,
            },
            {
              message: prepared.message,
              data: { step: input.step, detail: prepared.detail },
              effects: migrationNothingChanged,
            },
          );
        }
        return context.result(
          {
            commandIdentity: "setup.migration.plan",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          {
            message: `Planned ${input.step}: ${prepared.summary}.`,
            data: {
              step: input.step,
              counts: prepared.counts,
              rowCount: prepared.rows.length,
              rows: prepared.rows.map((row) => ({
                action: row.action,
                destination: row.destination,
                unchanged: isUnchangedRow(row),
                beforeTarget: row.before.linkTarget,
                afterKind: row.after.kind,
                state: row.state,
              })),
            },
            effects: migrationNothingChanged,
          },
        );
      }

      if (input.step === "layer-cutover" && checkedGroup.group !== null) {
        const prepared = prepareLayerCutover({
          home: options.home,
          stateRoot: options.stateRoot,
          repoRoot: options.repoRoot,
          platform: options.platform,
          group: checkedGroup.group,
        });
        if (!prepared.ok) {
          return context.result(
            {
              commandIdentity: "setup.migration.plan",
              causeCode: prepared.causeCode,
            },
            {
              message: prepared.message,
              data: {
                step: input.step,
                group: checkedGroup.group,
                detail: prepared.detail,
              },
              effects: migrationNothingChanged,
            },
          );
        }
        return context.result(
          {
            commandIdentity: "setup.migration.plan",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          {
            message: `Planned ${input.step} for group ${prepared.group}: ${String(prepared.counts.repoint)} re-point, ${String(prepared.counts.unchanged)} unchanged.`,
            data: {
              step: input.step,
              group: prepared.group,
              counts: prepared.counts,
              rowCount: prepared.rows.length,
              rows: prepared.rows.map((row) => ({
                action: row.action,
                destination: row.destination,
                unchanged: isUnchangedRow(row),
                beforeTarget: row.before.linkTarget,
                afterTarget: row.after.linkTarget,
                state: row.state,
              })),
            },
            effects: migrationNothingChanged,
          },
        );
      }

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
