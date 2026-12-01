import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import { findBackupableLinkConflicts } from "../shared/backup.ts";
import { resolveSafeBackupsRoot } from "../shared/backup-root.ts";
import { causes, nothingChanged, stationWords } from "../shared/causes.ts";
import { loadProfilePlan } from "../shared/filesystem.ts";
import { formatSeedValidationMessage } from "../shared/seeds.ts";
import { detectMissingTools, formatMissingToolsRepair } from "./preflight.ts";
import { plannedStepsForProfile, profileOption } from "./rules.ts";
import { inspectProfileItems } from "./steps.ts";

export type PlanCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly xdgDataHome?: string;
  readonly platform: string;
};

export function createPlanCommand(options: PlanCommandOptions) {
  return command({
    identity: "setup.plan",
    route: ["plan"],
    summary:
      "Print the planned install steps and links without changing anything.",
    input: {
      arguments: [],
      options: [profileOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    stations: [
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.plan",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        trigger: "The install plan was built from valid repository manifests.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.plan:planned",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.plan",
        causeCode:
          "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
        trigger:
          "A seed entry in config/seeds.json has a destination outside HOME, a source outside the repository, or a missing or invalid source.",
        repairAction:
          "Fix the invalid destination or source in config/seeds.json, then run setup plan again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Fix config/seeds.json so every destination is inside HOME and every source exists inside the repository, then run setup plan again.",
          },
        },
        independentObservable: "setup.plan:invalid-seeds",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.plan",
        causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
        trigger:
          "A backup folder component or backup run folder between HOME and the backups root is a symlink or not a real directory.",
        repairAction:
          "Remove or replace each symlinked backup folder component or run folder before running setup plan again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Remove or replace each symlinked backup folder component or run folder, then run setup plan again.",
          },
        },
        independentObservable: "setup.plan:backup-linked",
      }),
    ],
    run: (input, context) => {
      const { profile, activeLinks, activeSeeds, seedErrors } = loadProfilePlan(
        options,
        input["--profile"],
      );
      if (seedErrors.length > 0) {
        return context.result(
          {
            commandIdentity: "setup.plan",
            causeCode:
              "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
          },
          {
            message: formatSeedValidationMessage(seedErrors),
            data: null,
            effects: nothingChanged,
          },
        );
      }
      const backupRoot = resolveSafeBackupsRoot(
        options.home,
        options.xdgDataHome,
      );
      if (!backupRoot.ok) {
        return context.result(
          {
            commandIdentity: "setup.plan",
            causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
          },
          {
            message: `Refused: backup path ${backupRoot.linkedPath} is unsafe (${backupRoot.reason})`,
            data: {
              linkedPath: backupRoot.linkedPath,
              reason: backupRoot.reason,
            },
            effects: nothingChanged,
          },
        );
      }
      const steps = plannedStepsForProfile(profile);
      const missingTools = detectMissingTools(profile);
      const { items, seeds, pointers, ownedKeys } = inspectProfileItems({
        profile,
        activeLinks,
        activeSeeds,
        home: options.home,
        repoRoot: options.repoRoot,
        ...(options.xdgDataHome === undefined
          ? {}
          : { xdgDataHome: options.xdgDataHome }),
      });
      const { regularFiles } = findBackupableLinkConflicts(
        activeLinks,
        options.home,
        options.repoRoot,
      );
      const backups = regularFiles.map((entry) => ({
        destination: entry.templateDestination,
        source: entry.source,
      }));
      const backupSuffix =
        backups.length === 0
          ? ""
          : `; ${String(backups.length)} file(s) would be backed up with --backup`;
      const baseMessage = `Planned ${profile} install (${String(items.length)} links, ${String(seeds.length)} seeds, ${String(pointers.length)} pointers, ${String(ownedKeys.length)} owned-key files${backupSuffix}).`;
      const message =
        missingTools.length === 0
          ? baseMessage
          : `${baseMessage} Missing required tool(s) from PATH: ${missingTools.join(", ")}. ${formatMissingToolsRepair(missingTools)}`;
      return context.result(
        {
          commandIdentity: "setup.plan",
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        },
        {
          message,
          data: {
            profile,
            steps,
            missingTools,
            items,
            backups,
            seeds,
            pointers,
            ownedKeys,
          },
          effects: nothingChanged,
        },
      );
    },
  });
}
