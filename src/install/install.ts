import { join } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import { causes } from "../shared/causes.ts";
import {
  findConflictingRealPaths,
  hasDoneLayerCutoverLedger,
  hasOldCheckout,
  inspectProfileState,
  loadProfilePlan,
  writeProfileState,
} from "../shared/filesystem.ts";
import {
  allPointersInPlace,
  findConflictingPointerPaths,
  findLinkedHarnessDestinations,
} from "../shared/pointers.ts";
import type { PathValidator } from "../shared/programs.ts";
import { resolveExecutable } from "../shared/programs.ts";
import type { PointerInstallResult } from "./rules.ts";
import { pointersForProfile, profileOption } from "./rules.ts";
import type { InstallItemResult, ToolsStepOutcome } from "./steps.ts";
import {
  allLinksInPlace,
  applyLinksStep,
  applyPointersStep,
  findMissingTools,
  nonRanCause,
  runToolsStep,
  toolFailed,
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
  "Run status to inspect unfinished setup operations, check the affected files and tools by hand, and resolve them before running install again.";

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
        causeCode: "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        trigger:
          "The old dotfiles checkout exists and no done layer-cutover ledger exists.",
        repairAction: migrationRepair,
        guidance: {
          next: {
            kind: "instruction",
            text: migrationRepair,
          },
        },
        independentObservable: "setup.install:old-checkout-present",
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
        causeCode: "DOMAIN_SETUP_INSTALL_HELD",
        trigger: "Another setup install is running for this profile.",
        repairAction: "Wait for that install to finish, then run again.",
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
          "Inspect the state folder permissions and run status before retrying.",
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

      if (
        hasOldCheckout(options.home) &&
        !hasDoneLayerCutoverLedger(options.stateRoot)
      ) {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
          },
          {
            message:
              "Refused: the old dotfiles checkout exists without a done layer-cutover ledger.",
            data: {
              oldCheckout: join(options.home, "code", "dotfiles"),
              requiredSteps: [
                "migration config-split",
                "migration harness-cutover",
                "migration layer-cutover",
              ],
            },
            effects: nothingChanged,
          },
        );
      }

      const activePointers = pointersForProfile(profile);
      const linkedHarnesses = findLinkedHarnessDestinations(
        activePointers,
        options.home,
      );
      if (linkedHarnesses.length > 0) {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_HARNESS_LINKED",
          },
          {
            message: `Refused: ${String(linkedHarnesses.length)} harness destination(s) or ancestor(s) are symlinks.`,
            data: { profile, linkedHarnesses },
            effects: nothingChanged,
          },
        );
      }

      const conflicts = [
        ...findConflictingRealPaths(activeLinks, options.home),
        ...findConflictingPointerPaths(activePointers, options.home),
      ];
      if (conflicts.length > 0) {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
          },
          {
            message: `Refused: ${String(conflicts.length)} destination(s) hold real files or directories.`,
            data: { profile, conflicts },
            effects: nothingChanged,
          },
        );
      }

      const brewPath = profile === "shell" ? null : resolveExecutable("brew");
      const misePath = resolveExecutable("mise");
      const missingTools = findMissingTools(profile, brewPath, misePath);
      if (missingTools.length > 0) {
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
          },
          {
            message: `Refused: required tool(s) missing from PATH: ${missingTools.join(", ")}.`,
            data: { profile, missingTools },
            effects: nothingChanged,
          },
        );
      }

      let tools: ToolsStepOutcome = {
        confirmed: false,
        brewExitCode: null,
        miseExitCode: null,
      };
      const appliedItems: InstallItemResult[] = [];
      const appliedPointers: PointerInstallResult[] = [];

      const outcome = await options.state.transaction(
        context.state,
        {
          command: "setup.install",
          scope: { resources: [{ resource: "profile", key: profile }] },
          facts: { profile },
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
        const message = toolFailed(tools)
          ? `Install tool failed for ${profile} (brew=${String(tools.brewExitCode)}, mise=${String(tools.miseExitCode)}).`
          : `Install for ${profile} stopped after completing an earlier effect.`;
        return context.result(
          {
            commandIdentity: "setup.install",
            causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
          },
          {
            message,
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
            message: `Install for ${profile} was not confirmed.`,
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      const changedCount =
        appliedItems.filter((item) => item.changed).length +
        appliedPointers.filter((item) => item.changed).length;
      const unchangedCount =
        appliedItems.length + appliedPointers.length - changedCount;
      return context.result(
        {
          commandIdentity: "setup.install",
          causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        },
        {
          message: `Installed ${profile} (${String(changedCount)} changed, ${String(unchangedCount)} unchanged).`,
          data: {
            profile,
            changedCount,
            unchangedCount,
            brew: {
              status: profile === "shell" ? "skipped" : "completed",
              exitCode: tools.brewExitCode,
            },
            mise: {
              status: misePath === null ? "skipped" : "completed",
              exitCode: tools.miseExitCode,
            },
            items: appliedItems,
            pointers: appliedPointers,
          },
          transaction: outcome.proof,
        },
      );
    },
  });
}
