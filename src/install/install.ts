import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { causes } from "../shared/causes.ts";
import {
  inspectProfileState,
  loadProfilePlan,
  writeProfileState,
} from "../shared/filesystem.ts";
import { allOwnedKeysInPlace } from "../shared/owned-keys.ts";
import { allPointersInPlace } from "../shared/pointers.ts";
import type { PathValidator } from "../shared/programs.ts";
import type { OwnedKeyInstallResult, PointerInstallResult } from "./rules.ts";
import { profileOption } from "./rules.ts";
import type { InstallItemResult, ToolsStepOutcome } from "./steps.ts";
import {
  allLinksInPlace,
  applyLinksStep,
  applyOwnedKeysStep,
  applyPointersStep,
  buildInstallSuccessPayload,
  findSupersededIncompleteTools,
  formatSupersededToolsWarning,
  nonRanCause,
  runInstallPreflight,
  runToolsStep,
  toolFailed,
  toolFailureMessage,
  unconfirmedInstallMessage,
} from "./steps.ts";

const stationWords = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

const nothingChanged = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const statusStep = {
  kind: "command",
  command: "setup.status",
  args: [],
} as const;

const unresolvedRepair =
  "Run setup status to inspect unfinished setup operations, check the affected tools and files by hand, then run setup install again.";

const migrationRepair =
  "Move the live Mac over with the gated migration steps (config-split, harness-cutover, layer-cutover) before running setup install.";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type InstallCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly platform: string;
  readonly state: SetupStateAddon;
  readonly validatePath: PathValidator;
  readonly toolsTimeoutMilliseconds?: number;
};

function handoffGuidance(reason: string) {
  return {
    handoff: {
      owner: "human",
      reason,
      inspect: [statusStep],
    },
  } as const;
}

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
      "pointers.apply",
      "preferences.owned-keys",
      "profile.write",
    ],
    ifNoResult: options.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_SETUP_INSTALL_HELD",
    unresolvedCaseCause: "DOMAIN_SETUP_INSTALL_UNRESOLVED",
    stations: [
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        trigger: "Install completed and every link is in place.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.install:completed",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "SUCCESS_SETUP_INSTALL_SUPERSEDED_TOOLS",
        trigger:
          "Install completed after superseding an unresolved install whose install.tools step did not complete.",
        repairAction: null,
        guidance: {
          next: {
            kind: "instruction",
            text: "This install superseded an earlier unresolved operation (listed in result.superseded) whose install.tools step did not complete. Run brew bundle check --verbose and reinstall any app that looks incomplete.",
          },
        },
        independentObservable: "setup.install:completed-superseded-tools",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        trigger:
          "The old dotfiles checkout exists and no done layer-cutover ledger exists.",
        repairAction: migrationRepair,
        guidance: { next: { kind: "instruction", text: migrationRepair } },
        independentObservable: "setup.install:old-checkout-present",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_OWNED_KEY_INVALID",
        trigger: "An owned-keys file is invalid or names model at any depth.",
        repairAction:
          "Remove any model key and fix invalid entries in owned-key/*.json, then run setup install again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Remove any model key and fix invalid entries in owned-key/*.json, then run setup install again.",
          },
        },
        independentObservable: "setup.install:owned-key-invalid",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_HARNESS_LINKED",
        trigger:
          "A harness destination or one of its ancestors between HOME and it is a symlink.",
        repairAction:
          "Convert each linked harness destination with setup migration harness-cutover before running setup install again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Convert each linked harness destination with setup migration harness-cutover, then run setup install again.",
          },
        },
        independentObservable: "setup.install:harness-linked",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
        trigger: "A destination holds a conflicting file or directory type.",
        repairAction:
          "Move or back up each conflicting destination, then run setup install again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Resolve each conflicting real path, then run setup install again.",
          },
        },
        independentObservable: "setup.install:conflict",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
        trigger:
          "A target harness settings file is not valid JSON or does not have an object root.",
        repairAction:
          "Repair or back up the malformed harness settings JSON file, then run setup install again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Repair or back up the malformed harness settings JSON file, then run setup install again.",
          },
        },
        independentObservable: "setup.install:settings-invalid-json",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_INSTALL_HELD",
        trigger: "Another setup install is running for this profile.",
        repairAction:
          "Run setup status to inspect the running operation, wait for it to finish, then run setup install again.",
        guidance: handoffGuidance(
          "Another setup install is running for this profile.",
        ),
        independentObservable: "setup.install:held",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_INSTALL_UNRESOLVED",
        trigger: "An earlier install for this profile never finished.",
        repairAction: unresolvedRepair,
        guidance: handoffGuidance(
          "An earlier install for this profile never finished.",
        ),
        independentObservable: "setup.install:unresolved",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_INSTALL_UNAVAILABLE",
        trigger: "The setup state folder cannot accept a new transaction.",
        repairAction:
          "Inspect the state folder permissions and run setup status before retrying.",
        guidance: handoffGuidance(
          "The setup state folder cannot accept a new transaction.",
        ),
        independentObservable: "setup.install:unavailable",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
        trigger: "A required tool (brew or mise) is missing from PATH.",
        repairAction:
          "Install the missing tool (brew on macOS, mise on all profiles), then run setup install again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Install the missing tool, then run setup install again.",
          },
        },
        independentObservable: "setup.install:tool-missing",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
        trigger:
          "An earlier install effect completed (or a tool exited non-zero) and a later effect did not run.",
        repairAction: unresolvedRepair,
        guidance: handoffGuidance(
          "Install stopped after completing an earlier effect.",
        ),
        independentObservable: "setup.install:partial",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.install",
        causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
        trigger: "An install effect started and was not confirmed.",
        repairAction: unresolvedRepair,
        guidance: handoffGuidance(
          "An install effect started and was not confirmed.",
        ),
        independentObservable: "setup.install:unconfirmed",
      }),
    ],
    run: async (input, context) => {
      const { profile, activeLinks, brewfilePath } = loadProfilePlan(
        options.repoRoot,
        input["--profile"],
        options.platform,
      );

      const preflight = runInstallPreflight({
        profile,
        repoRoot: options.repoRoot,
        home: options.home,
        stateRoot: options.stateRoot,
        activeLinks,
      });
      if (!preflight.ok) {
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

      const { activePointers, ownedKeySpecs, brewPath, misePath } = preflight;
      let tools: ToolsStepOutcome = {
        confirmed: false,
        brewExitCode: null,
        miseExitCode: null,
        timedOutTool: null,
      };
      const appliedItems: InstallItemResult[] = [];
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
            message: toolFailureMessage(profile, tools),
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
            message: unconfirmedInstallMessage(profile, tools),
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
        appliedPointers,
        appliedOwnedKeys,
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
