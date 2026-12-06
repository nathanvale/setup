import {
  type AppRepoInstallResult,
  type AppReposStepOutcome,
  formatAppReposFailure,
  formatAppReposTimeout,
  settledAppReposOutcome,
} from "../shared/app-repos.ts";
import type { BackupRunResult } from "../shared/backup.ts";
import {
  type CodexMarketplaceInstallResult,
  type CodexMarketplacesStepOutcome,
  formatCodexMarketplacesFailure,
  formatCodexMarketplacesGateMessage,
  formatCodexMarketplacesTimeout,
  settledCodexMarketplacesOutcome,
} from "../shared/codex-marketplaces.ts";
import type {
  InstructionRepoInstallResult,
  InstructionReposStepOutcome,
} from "../shared/instruction-repos.ts";
import { formatBrewFailureDetails } from "./brew-log.ts";
import type {
  OwnedKeyInstallResult,
  PointerInstallResult,
  Profile,
  SeedInstallResult,
} from "./rules.ts";
import type { InstallItemResult, ToolsStepOutcome } from "./steps.ts";

export function createInstallStepState(): {
  tools: ToolsStepOutcome;
  backupResult: BackupRunResult | null;
  backupConfirmed: boolean;
  readonly appliedItems: InstallItemResult[];
  readonly appliedSeeds: SeedInstallResult[];
  readonly appliedPointers: PointerInstallResult[];
  readonly appliedOwnedKeys: OwnedKeyInstallResult[];
  readonly appliedCodexMarketplaces: CodexMarketplaceInstallResult[];
  readonly appliedInstructionRepos: InstructionRepoInstallResult[];
  readonly appliedAppRepos: AppRepoInstallResult[];
  codexMarketplacesOutcome: CodexMarketplacesStepOutcome;
  appReposOutcome: AppReposStepOutcome;
  instructionReposOutcome: InstructionReposStepOutcome;
} {
  return {
    tools: {
      confirmed: false,
      brewExitCode: null,
      miseExitCode: null,
      timedOutTool: null,
      brewLogPath: null,
      brewLogError: null,
      failedBrewEntries: [],
      agentCliLinks: [],
    },
    backupResult: null,
    backupConfirmed: false,
    appliedItems: [],
    appliedSeeds: [],
    appliedPointers: [],
    appliedOwnedKeys: [],
    appliedCodexMarketplaces: [],
    appliedInstructionRepos: [],
    appliedAppRepos: [],
    codexMarketplacesOutcome: settledCodexMarketplacesOutcome,
    appReposOutcome: settledAppReposOutcome,
    instructionReposOutcome: {
      confirmed: true,
      failedRepo: null,
      failedExitCode: null,
      failedRepair: null,
      timedOutRepo: null,
    },
  };
}

export function toolFailureMessage(
  profile: Profile,
  tools: ToolsStepOutcome,
  instructionRepos?: InstructionReposStepOutcome,
  appRepos?: AppReposStepOutcome,
  codexMarketplaces?: CodexMarketplacesStepOutcome,
): string {
  const codexMarketplacesFailure =
    codexMarketplaces === undefined
      ? null
      : formatCodexMarketplacesFailure(profile, codexMarketplaces);
  if (codexMarketplacesFailure !== null) return codexMarketplacesFailure;
  const appReposFailure =
    appRepos === undefined ? null : formatAppReposFailure(profile, appRepos);
  if (appReposFailure !== null) return appReposFailure;
  if (tools.brewExitCode !== null && tools.brewExitCode !== 0) {
    return `Install step brew bundle failed for ${profile} (exit ${String(tools.brewExitCode)}).${formatBrewFailureDetails(tools)}`;
  }
  if (tools.miseExitCode !== null && tools.miseExitCode !== 0) {
    return `Install step mise install failed for ${profile} (exit ${String(tools.miseExitCode)}).`;
  }
  if (instructionRepos !== undefined && instructionRepos.failedRepo !== null) {
    const exitDetail =
      instructionRepos.failedExitCode === null
        ? "missing git"
        : `exit ${String(instructionRepos.failedExitCode)}`;
    const repairSuffix =
      instructionRepos.failedRepair === null
        ? ""
        : ` Repair: ${instructionRepos.failedRepair}.`;
    return `Install step instruction-repos failed for ${profile} (${instructionRepos.failedRepo}: ${exitDetail}).${repairSuffix}`;
  }
  return `Install for ${profile} stopped after completing an earlier effect.`;
}

export function unconfirmedInstallMessage(
  profile: Profile,
  tools: ToolsStepOutcome,
  instructionRepos?: InstructionReposStepOutcome,
  appRepos?: AppReposStepOutcome,
  codexMarketplaces?: CodexMarketplacesStepOutcome,
): string {
  const codexMarketplacesTimeout =
    codexMarketplaces === undefined
      ? null
      : formatCodexMarketplacesTimeout(profile, codexMarketplaces);
  if (codexMarketplacesTimeout !== null) return codexMarketplacesTimeout;
  if (
    codexMarketplaces?.status === "failed" &&
    codexMarketplaces.outputTruncated
  ) {
    const truncatedMessage = formatCodexMarketplacesFailure(
      profile,
      codexMarketplaces,
    );
    if (truncatedMessage !== null) return truncatedMessage;
  }
  const appReposTimeout =
    appRepos === undefined ? null : formatAppReposTimeout(profile, appRepos);
  if (appReposTimeout !== null) return appReposTimeout;
  if (tools.timedOutTool !== null) {
    return `Install step ${tools.timedOutTool} timed out for ${profile}.${formatBrewFailureDetails(tools)}`;
  }
  if (
    instructionRepos !== undefined &&
    instructionRepos.timedOutRepo !== null
  ) {
    return `Install step instruction-repos timed out for ${profile} (${instructionRepos.timedOutRepo}).`;
  }
  return `Install for ${profile} was not confirmed.${formatBrewFailureDetails(tools)}`;
}

type InstallStepState = ReturnType<typeof createInstallStepState>;

export function buildInstallSuccessPayload(params: {
  readonly profile: Profile;
  readonly misePath: string | null;
  readonly stepState: InstallStepState;
}) {
  const {
    tools,
    backupResult,
    appliedItems,
    appliedSeeds,
    appliedPointers,
    appliedOwnedKeys,
    appliedCodexMarketplaces,
    appliedInstructionRepos,
    appliedAppRepos,
  } = params.stepState;
  const fileResults = [
    ...appliedItems,
    ...appliedSeeds,
    ...appliedPointers,
    ...appliedOwnedKeys,
  ];
  const repoResults = [...appliedInstructionRepos, ...appliedAppRepos];
  const changedFileCount = fileResults.filter((item) => item.changed).length;
  const changedMarketplaceCount = appliedCodexMarketplaces.filter(
    (item) => item.changed,
  ).length;
  const unchangedMarketplaceCount = appliedCodexMarketplaces.filter(
    (item) => item.status === "present",
  ).length;
  const changedCount =
    changedFileCount +
    changedMarketplaceCount +
    repoResults.filter((item) => item.changed).length;
  const unchangedCount =
    fileResults.length -
    changedFileCount +
    unchangedMarketplaceCount +
    repoResults.filter((item) => item.status === "present").length;
  const skippedRepos = repoResults.filter((item) => item.status === "skipped");
  const skippedSuffix =
    skippedRepos.length === 0
      ? ""
      : ` ${skippedRepos
          .map(
            (item) =>
              `Skipped ${item.destination}: ${item.repair ?? "not available"}.`,
          )
          .join(" ")}`;
  const retireBlockedMessage = formatCodexMarketplacesGateMessage(
    appliedCodexMarketplaces,
  );
  const retireBlockedSuffix =
    retireBlockedMessage.length === 0 ? "" : ` ${retireBlockedMessage}`;
  const baseMessage = `Installed ${params.profile} (${String(changedCount)} changed, ${String(unchangedCount)} unchanged).${skippedSuffix}${retireBlockedSuffix}`;
  const data = {
    profile: params.profile,
    changedCount,
    unchangedCount,
    brew: {
      status: params.profile === "shell" ? "skipped" : "completed",
      exitCode: tools.brewExitCode,
    },
    mise: {
      status: params.misePath === null ? "skipped" : "completed",
      exitCode: tools.miseExitCode,
    },
    backup: backupResult,
    items: appliedItems,
    seeds: appliedSeeds,
    pointers: appliedPointers,
    ownedKeys: appliedOwnedKeys,
    codexMarketplaces: appliedCodexMarketplaces,
    instructionRepos: appliedInstructionRepos,
    appRepos: appliedAppRepos,
  };
  return { baseMessage, data };
}
