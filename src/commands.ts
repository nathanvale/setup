import { join } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { command, contractFor, station } from "agent-cli-kernel";
import { programsAddon } from "agent-cli-kernel/addons/programs";
import { stateAddon } from "agent-cli-kernel/addons/state";
import { createCheckCommand } from "./install/check.ts";
import { createInstallCommand } from "./install/install.ts";
import { createPlanCommand } from "./install/plan.ts";
import { createRestoreCommand } from "./install/restore.ts";
import { createMigrationCheckCommand } from "./migration/cutover/check.ts";
import { createMigrationScanCommand } from "./migration/scan.ts";
import type { BeforeTransactionHook } from "./migration/split/apply.ts";
import type { ApplyProgressHook } from "./migration/split/executor.ts";
import { createMigrationCommand } from "./migration/split/migration.ts";
import { createMigrationPlanCommand } from "./migration/split/plan.ts";
import type { RevertProgressHook } from "./migration/split/reverter.ts";
import type { BackupProgressHook } from "./shared/backup.ts";
import { causes, nothingChanged, stationWords } from "./shared/causes.ts";
import type { PathValidator } from "./shared/programs.ts";
import type { SeedBeforePublishHook } from "./shared/seeds.ts";

const noInput = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: false,
  additionalArguments: false,
  additionalOptions: false,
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
        effects: nothingChanged,
      },
    ),
});

type UnfinishedStatusEntry = {
  readonly operationId: string;
  readonly commandIdentity: string;
  readonly effects: readonly string[];
};

function formatStatusMessage(
  unfinished: readonly UnfinishedStatusEntry[],
): string {
  if (unfinished.length === 0) return "The command-line tool runs.";
  const summary = unfinished
    .map(
      (entry) =>
        `${entry.operationId} (${entry.commandIdentity}: ${entry.effects.join(", ")})`,
    )
    .join("; ");
  return `Unfinished setup operations (${String(unfinished.length)}): ${summary}. Check affected tools, links, pointers, owned keys, and profile state, then run setup install again.`;
}

export const commands = [standaloneStatus] as const;

type SetupCliOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly xdgDataHome?: string;
  readonly codexHome?: string;
  readonly platform: string;
  readonly onMigrationApplyProgress?: ApplyProgressHook;
  readonly onMigrationRevertProgress?: RevertProgressHook;
  readonly onMigrationBeforeTransaction?: BeforeTransactionHook;
  readonly onBeforeSeedPublish?: SeedBeforePublishHook;
  readonly onBackupProgress?: BackupProgressHook;
  readonly now?: () => Date;
  readonly installToolsTimeoutMilliseconds?: number;
  readonly codexMarketplaceTimeoutMilliseconds?: number;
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
            effects: nothingChanged,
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
          message: formatStatusMessage(unfinished),
          data: { ready: true, unfinished },
          effects: nothingChanged,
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

  const xdgDataHomeOption =
    options.xdgDataHome === undefined
      ? {}
      : { xdgDataHome: options.xdgDataHome };

  const install = createInstallCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    stateRoot: options.stateRoot,
    ...xdgDataHomeOption,
    platform: options.platform,
    state,
    validatePath,
    ...(options.installToolsTimeoutMilliseconds === undefined
      ? {}
      : { toolsTimeoutMilliseconds: options.installToolsTimeoutMilliseconds }),
    ...(options.codexMarketplaceTimeoutMilliseconds === undefined
      ? {}
      : {
          codexMarketplaceTimeoutMilliseconds:
            options.codexMarketplaceTimeoutMilliseconds,
        }),
    ...(options.onBeforeSeedPublish === undefined
      ? {}
      : { onBeforeSeedPublish: options.onBeforeSeedPublish }),
    ...(options.onBackupProgress === undefined
      ? {}
      : { onBackupProgress: options.onBackupProgress }),
  });

  const restore = createRestoreCommand({
    home: options.home,
    ...xdgDataHomeOption,
    state,
  });

  const check = createCheckCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    ...xdgDataHomeOption,
    ...(options.codexHome === undefined
      ? {}
      : { codexHome: options.codexHome }),
    platform: options.platform,
    validatePath,
  });

  const plan = createPlanCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    ...xdgDataHomeOption,
    platform: options.platform,
  });

  const migrationPlan = createMigrationPlanCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    stateRoot: options.stateRoot,
    platform: options.platform,
    validatePath,
  });

  const migration = createMigrationCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    stateRoot: options.stateRoot,
    platform: options.platform,
    state,
    validatePath,
    ...(options.onMigrationApplyProgress === undefined
      ? {}
      : { onProgress: options.onMigrationApplyProgress }),
    ...(options.onMigrationRevertProgress === undefined
      ? {}
      : { onRevertProgress: options.onMigrationRevertProgress }),
    ...(options.onMigrationBeforeTransaction === undefined
      ? {}
      : { onBeforeTransaction: options.onMigrationBeforeTransaction }),
  });

  const migrationCheck = createMigrationCheckCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    platform: options.platform,
  });

  const migrationScan = createMigrationScanCommand({
    repoRoot: options.repoRoot,
    home: options.home,
    stateRoot: options.stateRoot,
    state,
    validatePath,
    now: options.now ?? (() => new Date()),
  });

  const contract = contractFor({
    cli: "setup",
    commands: [
      status,
      install,
      restore,
      check,
      plan,
      migrationPlan,
      migration,
      migrationCheck,
      migrationScan,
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
