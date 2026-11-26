import { join } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { command, contractFor, station } from "agent-cli-kernel";
import { programsAddon } from "agent-cli-kernel/addons/programs";
import { stateAddon } from "agent-cli-kernel/addons/state";
import { createCheckCommand } from "./install/check.ts";
import { createInstallCommand } from "./install/install.ts";
import { createPlanCommand } from "./install/plan.ts";
import { createMigrationApplyCommand } from "./migration/split/apply.ts";
import { createMigrationPlanCommand } from "./migration/split/plan.ts";
import { createMigrationRevertCommand } from "./migration/split/revert.ts";
import { causes } from "./shared/causes.ts";
import type { PathValidator } from "./shared/programs.ts";

const noInput = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: false,
  additionalArguments: false,
  additionalOptions: false,
} as const;

const noEffects = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const stationWords = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

const succeeded = "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses;

const standaloneStatus = command({
  identity: "setup.status",
  route: ["status"],
  summary: "Report that this command-line tool runs.",
  input: noInput,
  capabilities: {},
  run: (_input, context) =>
    context.result(
      {
        commandIdentity: "setup.status",
        causeCode: succeeded,
      },
      {
        message: "The command-line tool runs.",
        data: { ready: true },
        effects: noEffects,
      },
    ),
});

export const commands = [standaloneStatus] as const;

export type SetupCliOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly platform: string;
};

export function setupCli(options: SetupCliOptions) {
  const state = stateAddon({
    root: join(options.stateRoot, "kernel"),
    report: "setup.status",
  });

  const status = command({
    identity: "setup.status",
    route: ["status"],
    summary: "Report readiness and any unfinished setup operations.",
    input: noInput,
    capabilities: {},
    stations: [
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.status",
        causeCode: succeeded,
        trigger: "The command-line tool runs and its state was read.",
        repairAction: null,
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect any unfinished setup operations before running install again.",
          },
        },
        independentObservable: "setup.status:ready",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.status",
        causeCode:
          "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
        trigger: "The setup state folder cannot be read.",
        repairAction:
          "Inspect the setup state folder permissions and contents.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Repair the setup state folder, then run status again.",
          },
        },
        independentObservable: "setup.status:unreadable",
      }),
    ],
    run: (_input, context) => {
      const report = state.report();
      if (!report.ok && report.reason !== "missing") {
        return context.result(
          {
            commandIdentity: "setup.status",
            causeCode:
              "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
          },
          {
            message: `The setup state is ${report.reason}.`,
            data: null,
            effects: noEffects,
          },
        );
      }
      const unfinished = report.ok
        ? report.unfinished.map((entry) => ({
            operationId: entry.operationId,
            commandIdentity: entry.commandIdentity,
            effects: entry.effects,
          }))
        : [];
      return context.result(
        {
          commandIdentity: "setup.status",
          causeCode: succeeded,
        },
        {
          message: "The command-line tool runs.",
          data: { ready: true, unfinished },
          effects: noEffects,
        },
      );
    },
  });

  let pathValidator: PathValidator | null = null;
  const validatePath: PathValidator = (value) => {
    if (pathValidator === null) {
      throw new Error("Contract boundary is not initialized.");
    }
    return pathValidator(value);
  };

  const install = createInstallCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    stateRoot: options.stateRoot,
    platform: options.platform,
    state,
    validatePath,
  });

  const check = createCheckCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    platform: options.platform,
    validatePath,
  });

  const plan = createPlanCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    platform: options.platform,
  });

  const migrationPlan = createMigrationPlanCommand({
    home: options.home,
    stateRoot: options.stateRoot,
    validatePath,
  });

  const migrationApply = createMigrationApplyCommand({
    home: options.home,
    stateRoot: options.stateRoot,
    state,
    validatePath,
  });

  const migrationRevert = createMigrationRevertCommand({
    home: options.home,
    stateRoot: options.stateRoot,
    state,
  });

  const contract = contractFor({
    cli: "setup",
    commands: [
      status,
      install,
      check,
      plan,
      migrationPlan,
      migrationApply,
      migrationRevert,
    ],
    causes,
    state: state.descriptor,
    installedAddons: ["state", "programs"],
  });
  pathValidator = (value) => contract.boundary.path(value);

  return {
    contract,
    setup: {
      addons: { programs: programsAddon() },
      emergencyRecord: state.emergencyRecord,
    },
  };
}
