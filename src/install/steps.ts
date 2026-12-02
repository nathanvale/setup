import { join } from "node:path";
import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  type AgentCliBinaryLink,
  runMiseToolsInstall,
} from "../shared/agent-clis.ts";
import {
  type AppRepoInstallResult,
  type AppReposStepOutcome,
  formatAppReposFailure,
  formatAppReposTimeout,
} from "../shared/app-repos.ts";
import type { BackupRunResult } from "../shared/backup.ts";
import {
  applyAtomicSymlink,
  brewfilePathForRepo,
  inspectLinkEntries,
  inspectLinkStatus,
} from "../shared/filesystem.ts";
import type {
  InstructionRepoInstallResult,
  InstructionReposStepOutcome,
} from "../shared/instruction-repos.ts";
import {
  applyOwnedKeysFile,
  inspectOwnedKeyEntries,
  loadOwnedKeySpecs,
} from "../shared/owned-keys.ts";
import {
  applyAtomicPointerFile,
  inspectPointerEntries,
} from "../shared/pointers.ts";
import type { PathValidator } from "../shared/programs.ts";
import {
  installToolsOutputLimitBytes,
  installToolsTimeoutMilliseconds,
  isConfirmedProgramResult,
  programTimedOut,
  runDomainProgram,
} from "../shared/programs.ts";
import {
  applySeedEntry,
  inspectSeedEntries,
  type SeedBeforePublishHook,
} from "../shared/seeds.ts";
import { collectBrewFailure, formatBrewFailureDetails } from "./brew-log.ts";
import type {
  CheckItemResult,
  InstallItemStatus,
  LinkEntry,
  OwnedKeyCheckResult,
  OwnedKeyFileSpec,
  OwnedKeyInstallResult,
  PointerCheckResult,
  PointerEntry,
  PointerInstallResult,
  Profile,
  SeedCheckResult,
  SeedEntry,
  SeedInstallResult,
} from "./rules.ts";
import {
  expandHomePath,
  ownedKeyManifestsForProfile,
  pointersForProfile,
} from "./rules.ts";

export type InstallItemResult = {
  readonly destination: string;
  readonly source: string;
  readonly status: InstallItemStatus;
  readonly changed: boolean;
};

export type ToolsStepOutcome = {
  readonly confirmed: boolean;
  readonly brewExitCode: number | null;
  readonly miseExitCode: number | null;
  readonly timedOutTool: "brew bundle" | "mise install" | null;
  readonly brewLogPath: string | null;
  readonly brewLogError: string | null;
  readonly failedBrewEntries: readonly string[];
  readonly agentCliLinks: readonly AgentCliBinaryLink[];
};

export async function runToolsStep<Effect extends string>(params: {
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly profile: Profile;
  readonly home: string;
  readonly repoRoot: string;
  readonly stateRoot: string;
  readonly brewPath: string | null;
  readonly misePath: string | null;
  readonly brewfilePath: string;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly toolsTimeoutMilliseconds?: number;
}): Promise<ToolsStepOutcome> {
  const timeoutMilliseconds =
    params.toolsTimeoutMilliseconds ?? installToolsTimeoutMilliseconds;
  let brewExitCode: number | null = null;
  if (params.profile !== "shell" && params.brewPath !== null) {
    const brewResult = await runDomainProgram(
      params.programs,
      params.recorded,
      params.validatePath(params.brewPath),
      ["bundle", `--file=${params.brewfilePath}`],
      { HOMEBREW_DOTFILES_PROFILE: params.profile },
      params.validatePath,
      timeoutMilliseconds,
      installToolsOutputLimitBytes,
    );
    brewExitCode = brewResult.exitCode;
    const confirmed = isConfirmedProgramResult(
      brewResult,
      params.signal.aborted,
    );
    const timedOutTool = programTimedOut(brewResult) ? "brew bundle" : null;
    if (!confirmed || brewExitCode !== 0) {
      const failure = await collectBrewFailure(
        params.stateRoot,
        brewResult.stdout,
        brewResult.stderr,
      );
      return {
        confirmed,
        brewExitCode,
        miseExitCode: null,
        timedOutTool,
        ...failure,
        agentCliLinks: [],
      };
    }
  }
  if (params.misePath !== null) {
    const miseOutcome = await runMiseToolsInstall({
      programs: params.programs,
      recorded: params.recorded,
      home: params.home,
      repoRoot: params.repoRoot,
      misePath: params.misePath,
      validatePath: params.validatePath,
      signal: params.signal,
      timeoutMilliseconds,
    });
    return {
      confirmed: miseOutcome.confirmed,
      brewExitCode,
      miseExitCode: miseOutcome.exitCode,
      timedOutTool: miseOutcome.timedOut ? "mise install" : null,
      brewLogPath: null,
      brewLogError: null,
      failedBrewEntries: [],
      agentCliLinks: miseOutcome.binaryLinks,
    };
  }
  return {
    confirmed: true,
    brewExitCode,
    miseExitCode: null,
    timedOutTool: null,
    brewLogPath: null,
    brewLogError: null,
    failedBrewEntries: [],
    agentCliLinks: [],
  };
}

export async function applyLinksStep(
  activeLinks: readonly LinkEntry[],
  home: string,
  repoRoot: string,
  appliedItems: InstallItemResult[],
): Promise<void> {
  for (const entry of activeLinks) {
    const destination = expandHomePath(entry.destination, home);
    const source = join(repoRoot, entry.source);
    const applied = await applyAtomicSymlink(destination, source);
    appliedItems.push({
      destination: entry.destination,
      source: entry.source,
      status: applied.status,
      changed: applied.changed,
    });
  }
}

export async function applyPointersStep(
  activePointers: readonly PointerEntry[],
  home: string,
  repoRoot: string,
  appliedPointers: PointerInstallResult[],
): Promise<void> {
  for (const entry of activePointers) {
    appliedPointers.push(await applyAtomicPointerFile(entry, home, repoRoot));
  }
}

export async function applySeedsStep(params: {
  readonly activeSeeds: readonly SeedEntry[];
  readonly home: string;
  readonly repoRoot: string;
  readonly appliedSeeds: SeedInstallResult[];
  readonly xdgDataHome?: string;
  readonly onBeforeSeedPublish?: SeedBeforePublishHook;
}): Promise<void> {
  for (const entry of params.activeSeeds) {
    params.appliedSeeds.push(
      await applySeedEntry({
        entry,
        home: params.home,
        repoRoot: params.repoRoot,
        ...(params.xdgDataHome === undefined
          ? {}
          : { xdgDataHome: params.xdgDataHome }),
        ...(params.onBeforeSeedPublish === undefined
          ? {}
          : { onBeforePublish: params.onBeforeSeedPublish }),
      }),
    );
  }
}

export async function applyOwnedKeysStep(
  ownedKeySpecs: readonly OwnedKeyFileSpec[],
  home: string,
  appliedOwnedKeys: OwnedKeyInstallResult[],
): Promise<void> {
  for (const spec of ownedKeySpecs) {
    appliedOwnedKeys.push(await applyOwnedKeysFile(spec, { home }));
  }
}

export function allLinksInPlace(
  activeLinks: readonly LinkEntry[],
  home: string,
  repoRoot: string,
): boolean {
  return activeLinks.every((entry) => {
    const destination = expandHomePath(entry.destination, home);
    const source = join(repoRoot, entry.source);
    return inspectLinkStatus(destination, source) === "in-place";
  });
}

export function nonRanCause(kind: string) {
  if (kind === "held-lock") return "DOMAIN_SETUP_INSTALL_HELD" as const;
  if (kind === "unresolved-case") {
    return "DOMAIN_SETUP_INSTALL_UNRESOLVED" as const;
  }
  return "DOMAIN_SETUP_INSTALL_UNAVAILABLE" as const;
}

export function inspectProfileItems(params: {
  readonly profile: Profile;
  readonly activeLinks: readonly LinkEntry[];
  readonly activeSeeds: readonly SeedEntry[];
  readonly home: string;
  readonly repoRoot: string;
  readonly xdgDataHome?: string;
  readonly checkPointerTargets?: boolean;
}): {
  readonly items: readonly CheckItemResult[];
  readonly seeds: readonly SeedCheckResult[];
  readonly pointers: readonly PointerCheckResult[];
  readonly ownedKeys: readonly OwnedKeyCheckResult[];
} {
  const items = inspectLinkEntries(
    params.activeLinks,
    params.home,
    params.repoRoot,
  );
  const seeds = inspectSeedEntries(
    params.activeSeeds,
    params.home,
    params.xdgDataHome,
  );
  const pointers = inspectPointerEntries(
    pointersForProfile(params.profile),
    params.home,
    params.repoRoot,
    params.checkPointerTargets === true ? { checkTargets: true } : undefined,
  );
  const loadedOwnedKeys = loadOwnedKeySpecs(
    params.repoRoot,
    ownedKeyManifestsForProfile(params.profile),
  );
  if (!loadedOwnedKeys.ok) {
    throw new Error(
      loadedOwnedKeys.errors
        .map((entry) => `${entry.source}: ${entry.reason}`)
        .join("; "),
    );
  }
  const ownedKeys = inspectOwnedKeyEntries(loadedOwnedKeys.specs, params.home);
  return { items, seeds, pointers, ownedKeys };
}

export function toolFailed(tools: ToolsStepOutcome): boolean {
  return (
    (tools.brewExitCode !== null && tools.brewExitCode !== 0) ||
    (tools.miseExitCode !== null && tools.miseExitCode !== 0)
  );
}

export function toolFailureMessage(
  profile: Profile,
  tools: ToolsStepOutcome,
  instructionRepos?: InstructionReposStepOutcome,
  appRepos?: AppReposStepOutcome,
): string {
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
): string {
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

export async function findSupersededIncompleteTools(
  state: ReturnType<typeof stateAddon>,
  superseded: readonly string[] | undefined,
): Promise<readonly string[]> {
  if (superseded === undefined || superseded.length === 0) return [];
  const incomplete: string[] = [];
  for (const operationId of superseded) {
    const record = await state.history(operationId);
    if (!record.ok) {
      incomplete.push(operationId);
      continue;
    }
    const toolsConfirmed = record.history.journal.events.some(
      (event) =>
        event.kind === "effect-confirmed" && event.effect === "install.tools",
    );
    if (!toolsConfirmed) {
      incomplete.push(operationId);
    }
  }
  return incomplete;
}

function quoteShellPathIfNeeded(filePath: string): string {
  if (!/[\s'"\\$`]/.test(filePath)) return filePath;
  return `'${filePath.replaceAll("'", "'\\''")}'`;
}

function formatBrewBundleCheckCommand(brewfilePath: string): string {
  return `brew bundle check --verbose --file=${quoteShellPathIfNeeded(brewfilePath)}`;
}

export function formatSupersededToolsNextText(repoRoot: string): string {
  return `This install superseded an earlier unresolved operation (listed in result.superseded) whose install.tools step did not complete. Run ${formatBrewBundleCheckCommand(brewfilePathForRepo(repoRoot))} and reinstall any app that looks incomplete.`;
}

export function formatSupersededToolsWarning(
  baseMessage: string,
  interruptedToolsIds: readonly string[],
  brewfilePath: string,
): string {
  return `${baseMessage} Superseded unfinished tools step from ${interruptedToolsIds.join(", ")}; run ${formatBrewBundleCheckCommand(brewfilePath)} and reinstall any app that looks incomplete.`;
}

export function buildInstallSuccessPayload(params: {
  readonly profile: Profile;
  readonly tools: ToolsStepOutcome;
  readonly misePath: string | null;
  readonly backup: BackupRunResult | null;
  readonly appliedItems: readonly InstallItemResult[];
  readonly appliedSeeds: readonly SeedInstallResult[];
  readonly appliedPointers: readonly PointerInstallResult[];
  readonly appliedOwnedKeys: readonly OwnedKeyInstallResult[];
  readonly appliedInstructionRepos: readonly InstructionRepoInstallResult[];
  readonly appliedAppRepos: readonly AppRepoInstallResult[];
}) {
  const fileResults = [
    ...params.appliedItems,
    ...params.appliedSeeds,
    ...params.appliedPointers,
    ...params.appliedOwnedKeys,
  ];
  const repoResults = [
    ...params.appliedInstructionRepos,
    ...params.appliedAppRepos,
  ];
  const changedFileCount = fileResults.filter((item) => item.changed).length;
  const changedCount =
    changedFileCount + repoResults.filter((item) => item.changed).length;
  const unchangedCount =
    fileResults.length -
    changedFileCount +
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
  const baseMessage = `Installed ${params.profile} (${String(changedCount)} changed, ${String(unchangedCount)} unchanged).${skippedSuffix}`;
  const data = {
    profile: params.profile,
    changedCount,
    unchangedCount,
    brew: {
      status: params.profile === "shell" ? "skipped" : "completed",
      exitCode: params.tools.brewExitCode,
    },
    mise: {
      status: params.misePath === null ? "skipped" : "completed",
      exitCode: params.tools.miseExitCode,
    },
    backup: params.backup,
    items: params.appliedItems,
    seeds: params.appliedSeeds,
    pointers: params.appliedPointers,
    ownedKeys: params.appliedOwnedKeys,
    instructionRepos: params.appliedInstructionRepos,
    appRepos: params.appliedAppRepos,
  };
  return { baseMessage, data };
}
