import type { commonCauses } from "agent-cli-kernel";
import { changing } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  allAgentCliLinksInPlace,
  applyAgentCliLinks,
  resolveAgentCliBackupCandidates,
} from "../shared/agent-clis.ts";
import {
  appReposConfirmed,
  appReposStopped,
  applyAppReposStep,
} from "../shared/app-repos.ts";
import {
  allBackupRowsDone,
  applyBackupRun,
  type BackupProgressHook,
  hasUnfinishedBackupRun,
} from "../shared/backup.ts";
import { nothingChanged } from "../shared/causes.ts";
import {
  applyCodexMarketplacesStep,
  codexMarketplacesStopped,
} from "../shared/codex-marketplaces.ts";
import {
  inspectProfileState,
  loadProfilePlan,
  writeProfileState,
} from "../shared/filesystem.ts";
import {
  allInstructionReposSettled,
  applyInstructionReposStep,
} from "../shared/instruction-repos.ts";
import { allOwnedKeysInPlace } from "../shared/owned-keys.ts";
import { allPointersInPlace } from "../shared/pointers.ts";
import type { PathValidator } from "../shared/programs.ts";
import {
  allSeedsPresent,
  type SeedBeforePublishHook,
} from "../shared/seeds.ts";
import {
  buildInstallSuccessPayload,
  createInstallStepState,
  toolFailureMessage,
  unconfirmedInstallMessage,
} from "./install-result.ts";
import { runInstallPreflight } from "./preflight.ts";
import { backupOption, profileOption } from "./rules.ts";
import { instructionBlockStation } from "./pointer-stations.ts";
import { installStations } from "./stations.ts";
import {
  allLinksInPlace,
  applyLinksStep,
  applyOwnedKeysStep,
  applyPointersStep,
  applySeedsStep,
  findSupersededIncompleteTools,
  formatSupersededToolsWarning,
  nonRanCause,
  runToolsStep,
  toolFailed,
} from "./steps.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

type InstallCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly xdgDataHome?: string;
  readonly platform: string;
  readonly state: SetupStateAddon;
  readonly validatePath: PathValidator;
  readonly toolsTimeoutMilliseconds?: number;
  readonly codexMarketplaceTimeoutMilliseconds?: number;
  readonly onBeforeSeedPublish?: SeedBeforePublishHook;
  readonly onBackupProgress?: BackupProgressHook;
};

export function createInstallCommand(options: InstallCommandOptions) {
  return changing({
    identity: "setup.install",
    route: ["install"],
    summary: "Install the Mac or Linux shell setup from this repository.",
    input: {
      arguments: [],
      options: [profileOption, backupOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { programs: true },
    effectClass: "external",
    effects: [
      "app-repos.apply",
      "backup.apply",
      "codex-marketplaces.apply",
      "install.tools",
      "instruction-repos.apply",
      "links.apply",
      "missing-seeds.apply",
      "pointers.apply",
      "preferences.owned-keys",
      "profile.write",
    ],
    ifNoResult: options.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_SETUP_INSTALL_HELD",
    unresolvedCaseCause: "DOMAIN_SETUP_INSTALL_UNRESOLVED",
    stations: [...installStations(options.repoRoot), instructionBlockStation],
    run: async (input, context) => {
      const backup = input["--backup"] === true;
      const xdgDataHomeOption =
        options.xdgDataHome === undefined
          ? {}
          : { xdgDataHome: options.xdgDataHome };
      const { profile, activeLinks, activeSeeds, seedErrors, brewfilePath } =
        loadProfilePlan(options, input["--profile"]);

      const preflight = runInstallPreflight({
        profile,
        repoRoot: options.repoRoot,
        home: options.home,
        stateRoot: options.stateRoot,
        backup,
        activeLinks,
        activeSeeds,
        seedErrors,
        ...xdgDataHomeOption,
      });
      if (!preflight.ok) {
        if (
          preflight.causeCode ===
          ("DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses)
        ) {
          return context.result(
            {
              commandIdentity: "setup.install",
              causeCode:
                "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
            },
            {
              message: preflight.message,
              data: null,
              effects: nothingChanged,
            },
          );
        }
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: preflight.causeCode,
          },
          {
            message: preflight.message,
            data: preflight.data,
            effects: nothingChanged,
          },
        );
      }

      const {
        activePointers,
        ownedKeySpecs,
        codexMarketplaceSpecs,
        backupCandidates,
        agentCliBackupCandidates,
        brewPath,
        misePath,
      } = preflight;
      const stepState = createInstallStepState();

      const outcome = await options.state.transaction(
        context.state,
        {
          command: "setup.install",
          scope: { resources: [{ resource: "profile", key: profile }] },
          facts: { profile },
          supersedeUnresolved: true,
        },
        async (transaction) => {
          stepState.tools = await transaction.record(
            "install.tools",
            (recorded) =>
              runToolsStep({
                programs: context.programs,
                recorded,
                profile,
                home: options.home,
                repoRoot: options.repoRoot,
                stateRoot: options.stateRoot,
                brewPath,
                misePath,
                brewfilePath,
                validatePath: options.validatePath,
                signal: context.signal,
                ...(options.toolsTimeoutMilliseconds === undefined
                  ? {}
                  : {
                      toolsTimeoutMilliseconds:
                        options.toolsTimeoutMilliseconds,
                    }),
              }),
            (result) => Promise.resolve(result.confirmed),
          );
          if (!stepState.tools.confirmed || toolFailed(stepState.tools)) return;

          const resolvedBackupCandidates = backup
            ? [
                ...backupCandidates,
                ...resolveAgentCliBackupCandidates(
                  agentCliBackupCandidates,
                  stepState.tools.agentCliLinks,
                ),
              ]
            : [];

          stepState.backupResult = await transaction.record(
            "backup.apply",
            () =>
              (backup && resolvedBackupCandidates.length > 0) ||
              hasUnfinishedBackupRun(options.home, options.xdgDataHome)
                ? applyBackupRun({
                    candidates: resolvedBackupCandidates,
                    home: options.home,
                    ...xdgDataHomeOption,
                    ...(options.onBackupProgress === undefined
                      ? {}
                      : { onBackupProgress: options.onBackupProgress }),
                  })
                : Promise.resolve(null),
            (result) => {
              stepState.backupConfirmed =
                result === null || allBackupRowsDone(result.ledgerPath);
              return Promise.resolve(stepState.backupConfirmed);
            },
          );
          if (!stepState.backupConfirmed) return;

          await transaction.record(
            "missing-seeds.apply",
            () =>
              applySeedsStep({
                activeSeeds,
                home: options.home,
                repoRoot: options.repoRoot,
                appliedSeeds: stepState.appliedSeeds,
                ...xdgDataHomeOption,
                ...(options.onBeforeSeedPublish === undefined
                  ? {}
                  : { onBeforeSeedPublish: options.onBeforeSeedPublish }),
              }),
            () =>
              Promise.resolve(
                allSeedsPresent(activeSeeds, options.home, options.xdgDataHome),
              ),
          );

          await transaction.record(
            "links.apply",
            async () => {
              await applyLinksStep(
                activeLinks,
                options.home,
                options.repoRoot,
                stepState.appliedItems,
              );
              await applyAgentCliLinks(stepState.tools.agentCliLinks);
            },
            () =>
              Promise.resolve(
                allLinksInPlace(activeLinks, options.home, options.repoRoot) &&
                  allAgentCliLinksInPlace(stepState.tools.agentCliLinks),
              ),
          );

          await transaction.record(
            "pointers.apply",
            () =>
              applyPointersStep(
                activePointers,
                options.home,
                options.repoRoot,
                stepState.appliedPointers,
              ),
            () =>
              Promise.resolve(
                allPointersInPlace(
                  activePointers,
                  options.home,
                  options.repoRoot,
                ),
              ),
          );

          await transaction.record(
            "preferences.owned-keys",
            () =>
              applyOwnedKeysStep(
                ownedKeySpecs,
                options.home,
                stepState.appliedOwnedKeys,
              ),
            () =>
              Promise.resolve(allOwnedKeysInPlace(ownedKeySpecs, options.home)),
          );

          stepState.codexMarketplacesOutcome = await transaction.record(
            "codex-marketplaces.apply",
            (recorded) =>
              applyCodexMarketplacesStep({
                profile,
                home: options.home,
                specs: codexMarketplaceSpecs,
                programs: context.programs,
                recorded,
                validatePath: options.validatePath,
                signal: context.signal,
                results: stepState.appliedCodexMarketplaces,
                ...(options.codexMarketplaceTimeoutMilliseconds === undefined
                  ? {}
                  : {
                      timeoutMilliseconds:
                        options.codexMarketplaceTimeoutMilliseconds,
                    }),
              }),
            (result) => Promise.resolve(result.confirmed),
          );
          if (codexMarketplacesStopped(stepState.codexMarketplacesOutcome)) {
            return;
          }

          stepState.instructionReposOutcome = await transaction.record(
            "instruction-repos.apply",
            (recorded) =>
              applyInstructionReposStep({
                programs: context.programs,
                recorded,
                home: options.home,
                validatePath: options.validatePath,
                signal: context.signal,
                results: stepState.appliedInstructionRepos,
              }),
            (result) =>
              Promise.resolve(
                result.confirmed &&
                  allInstructionReposSettled(
                    stepState.appliedInstructionRepos,
                    options.home,
                  ),
              ),
          );
          if (
            !stepState.instructionReposOutcome.confirmed ||
            stepState.instructionReposOutcome.failedRepo !== null
          ) {
            return;
          }

          stepState.appReposOutcome = await transaction.record(
            "app-repos.apply",
            (recorded) =>
              applyAppReposStep({
                profile,
                programs: context.programs,
                recorded,
                home: options.home,
                validatePath: options.validatePath,
                signal: context.signal,
                results: stepState.appliedAppRepos,
              }),
            (result) =>
              appReposConfirmed(
                result,
                stepState.appliedAppRepos,
                options.home,
              ),
          );
          if (appReposStopped(stepState.appReposOutcome)) return;

          await transaction.record(
            "profile.write",
            () => writeProfileState(options.home, profile),
            () =>
              Promise.resolve(
                inspectProfileState(options.home, profile).status ===
                  "in-place",
              ),
          );
        },
      );

      if (outcome.kind !== "ran") {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: nonRanCause(outcome.kind),
          },
          {
            message: `Install did not run: ${outcome.kind}.`,
            data: null,
            effects: nothingChanged,
          },
        );
      }

      if (outcome.proof.transactionState === "unchanged") {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_INSTALL_UNAVAILABLE",
          },
          {
            message: `Nothing was installed for ${profile}.`,
            data: null,
            effects: nothingChanged,
          },
        );
      }

      if (outcome.proof.transactionState === "partially-completed") {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
          },
          {
            message: toolFailureMessage(
              profile,
              stepState.tools,
              stepState.instructionReposOutcome,
              stepState.appReposOutcome,
              stepState.codexMarketplacesOutcome,
            ),
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      if (outcome.proof.transactionState !== "completed") {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
          },
          {
            message: unconfirmedInstallMessage(
              profile,
              stepState.tools,
              stepState.instructionReposOutcome,
              stepState.appReposOutcome,
              stepState.codexMarketplacesOutcome,
            ),
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      const interruptedToolsIds = await findSupersededIncompleteTools(
        options.state,
        outcome.superseded,
      );
      const { baseMessage, data } = buildInstallSuccessPayload({
        profile,
        misePath,
        stepState,
      });
      if (interruptedToolsIds.length > 0) {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "SUCCESS_SETUP_INSTALL_SUPERSEDED_TOOLS",
          },
          {
            message: formatSupersededToolsWarning(
              baseMessage,
              interruptedToolsIds,
              brewfilePath,
            ),
            data,
            transaction: outcome.proof,
          },
        );
      }
      return context.result(
        {
          commandIdentity: "setup.install",
          causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        },
        {
          message: baseMessage,
          data,
          transaction: outcome.proof,
        },
      );
    },
  });
}
