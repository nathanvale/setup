import type { commonCauses } from "agent-cli-kernel";
import { changing } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { nothingChanged } from "../shared/causes.ts";
import {
  applyCodexStep,
  confirmCodexReadBack,
  initialSkippedCodexResult,
  prepareCodexPlan,
} from "../shared/codex-trust.ts";
import { findLinkedCodexDestination } from "../shared/codex-verify.ts";
import {
  inspectProfileState,
  loadProfilePlan,
  writeProfileState,
} from "../shared/filesystem.ts";
import { allOwnedKeysInPlace } from "../shared/owned-keys.ts";
import { allPointersInPlace } from "../shared/pointers.ts";
import type { PathValidator } from "../shared/programs.ts";
import {
  allSeedsPresent,
  type SeedBeforePublishHook,
} from "../shared/seeds.ts";
import { runInstallPreflight } from "./preflight.ts";
import type {
  OwnedKeyInstallResult,
  PointerInstallResult,
  SeedInstallResult,
} from "./rules.ts";
import { profileOption } from "./rules.ts";
import { installStations } from "./stations.ts";
import type { InstallItemResult, ToolsStepOutcome } from "./steps.ts";
import {
  allLinksInPlace,
  applyLinksStep,
  applyOwnedKeysStep,
  applyPointersStep,
  applySeedsStep,
  buildInstallSuccessPayload,
  findSupersededIncompleteTools,
  formatSupersededToolsWarning,
  nonRanCause,
  runToolsStep,
  toolFailed,
  toolFailureMessage,
  unconfirmedInstallMessage,
} from "./steps.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type InstallCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly xdgDataHome?: string;
  readonly platform: string;
  readonly state: SetupStateAddon;
  readonly validatePath: PathValidator;
  readonly toolsTimeoutMilliseconds?: number;
  readonly onBeforeSeedPublish?: SeedBeforePublishHook;
};

export function createInstallCommand(options: InstallCommandOptions) {
  return changing({
    identity: "setup.install",
    route: ["install"],
    summary: "Install the Mac or Linux shell setup from this repository.",
    input: {
      arguments: [],
      options: [profileOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { programs: true },
    effectClass: "external",
    effects: [
      "install.tools",
      "links.apply",
      "missing-seeds.apply",
      "pointers.apply",
      "preferences.owned-keys",
      "preferences.trust",
      "profile.write",
    ],
    ifNoResult: options.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_SETUP_INSTALL_HELD",
    unresolvedCaseCause: "DOMAIN_SETUP_INSTALL_UNRESOLVED",
    stations: installStations(options.repoRoot),
    run: async (input, context) => {
      const { profile, activeLinks, activeSeeds, seedErrors, brewfilePath } =
        loadProfilePlan(options, input["--profile"]);

      const preflight = runInstallPreflight({
        profile,
        repoRoot: options.repoRoot,
        home: options.home,
        stateRoot: options.stateRoot,
        activeLinks,
        activeSeeds,
        seedErrors,
        ...(options.xdgDataHome === undefined
          ? {}
          : { xdgDataHome: options.xdgDataHome }),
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
        codexConfigSpec,
        reviewedPlugins,
        brewPath,
        misePath,
        codexPath,
      } = preflight;
      await prepareCodexPlan({
        spec: codexConfigSpec,
        pins: reviewedPlugins,
        home: options.home,
        codexPath,
        programs: context.programs,
        validatePath: options.validatePath,
      });
      const linkedCodexAfterRead = findLinkedCodexDestination(
        codexConfigSpec,
        options.home,
      );
      if (linkedCodexAfterRead.length > 0) {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_HARNESS_LINKED",
          },
          {
            message: `Refused: ${String(linkedCodexAfterRead.length)} harness destination(s) or ancestor(s) are symlinks.`,
            data: { profile, linkedHarnesses: linkedCodexAfterRead },
            effects: nothingChanged,
          },
        );
      }
      let tools: ToolsStepOutcome = {
        confirmed: false,
        brewExitCode: null,
        miseExitCode: null,
        timedOutTool: null,
        brewLogPath: null,
        brewLogError: null,
        failedBrewEntries: [],
      };
      let codexResult = initialSkippedCodexResult();
      const appliedItems: InstallItemResult[] = [];
      const appliedSeeds: SeedInstallResult[] = [];
      const appliedPointers: PointerInstallResult[] = [];
      const appliedOwnedKeys: OwnedKeyInstallResult[] = [];

      const outcome = await options.state.transaction(
        context.state,
        {
          command: "setup.install",
          scope: { resources: [{ resource: "profile", key: profile }] },
          facts: { profile },
          supersedeUnresolved: true,
        },
        async (transaction) => {
          tools = await transaction.record(
            "install.tools",
            (recorded) =>
              runToolsStep({
                programs: context.programs,
                recorded,
                profile,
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
          if (!tools.confirmed || toolFailed(tools)) return;

          await transaction.record(
            "missing-seeds.apply",
            () =>
              applySeedsStep({
                activeSeeds,
                home: options.home,
                repoRoot: options.repoRoot,
                appliedSeeds,
                ...(options.xdgDataHome === undefined
                  ? {}
                  : { xdgDataHome: options.xdgDataHome }),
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
            () =>
              applyLinksStep(
                activeLinks,
                options.home,
                options.repoRoot,
                appliedItems,
              ),
            () =>
              Promise.resolve(
                allLinksInPlace(activeLinks, options.home, options.repoRoot),
              ),
          );

          await transaction.record(
            "pointers.apply",
            () =>
              applyPointersStep(
                activePointers,
                options.home,
                options.repoRoot,
                appliedPointers,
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
              applyOwnedKeysStep(ownedKeySpecs, options.home, appliedOwnedKeys),
            () =>
              Promise.resolve(allOwnedKeysInPlace(ownedKeySpecs, options.home)),
          );

          let codexReadBackError: string | undefined;
          const codexStep = await transaction.record(
            "preferences.trust",
            (recorded) =>
              applyCodexStep({
                spec: codexConfigSpec,
                pins: reviewedPlugins,
                home: options.home,
                codexPath,
                programs: context.programs,
                recorded,
                validatePath: options.validatePath,
                signal: context.signal,
              }),
            async (step) => {
              const readBack = await confirmCodexReadBack({
                spec: codexConfigSpec,
                codexPath,
                plan: step.plan,
                result: step.result,
                programs: context.programs,
                validatePath: options.validatePath,
              });
              if (!readBack.confirmed) {
                codexReadBackError = readBack.error;
              }
              return readBack.confirmed;
            },
          );
          codexResult = codexStep.result;
          if (codexReadBackError !== undefined) {
            codexResult = {
              ...codexResult,
              ok: false,
              confirmed: false,
              status: "failed",
              changed: false,
              error: codexReadBackError,
            };
          }
          if (!codexResult.confirmed || !codexResult.ok) return;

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
            message: toolFailureMessage(profile, tools, codexResult),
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
            message: unconfirmedInstallMessage(profile, tools, codexResult),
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
        tools,
        misePath,
        appliedItems,
        appliedSeeds,
        appliedPointers,
        appliedOwnedKeys,
        codex: codexResult,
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
