import { join } from "node:path";
import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import type { CodexInstallResult } from "../shared/codex-trust.ts";
import {
  applyAtomicSymlink,
  brewfilePathForRepo,
  inspectLinkEntries,
  inspectLinkStatus,
} from "../shared/filesystem.ts";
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
};

export async function runToolsStep<Effect extends string>(params: {
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly profile: Profile;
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
  let miseExitCode: number | null = null;
  if (params.profile !== "shell" && params.brewPath !== null) {
    const brewResult = await runDomainProgram(
      params.programs,
      params.recorded,
      params.validatePath(params.brewPath),
      ["bundle", `--file=${params.brewfilePath}`],
      { HOMEBREW_DOTFILES_PROFILE: params.profile },
      params.validatePath,
      timeoutMilliseconds,
      undefined,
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
        miseExitCode,
        timedOutTool,
        ...failure,
      };
    }
  }
  if (params.misePath !== null) {
    const miseResult = await runDomainProgram(
      params.programs,
      params.recorded,
      params.validatePath(params.misePath),
      ["-C", params.repoRoot, "install"],
      undefined,
      undefined,
      timeoutMilliseconds,
    );
    miseExitCode = miseResult.exitCode;
    const confirmed = isConfirmedProgramResult(
      miseResult,
      params.signal.aborted,
    );
    const timedOutTool = programTimedOut(miseResult) ? "mise install" : null;
    return {
      confirmed,
      brewExitCode,
      miseExitCode,
      timedOutTool,
      brewLogPath: null,
      brewLogError: null,
      failedBrewEntries: [],
    };
  }
  return {
    confirmed: true,
    brewExitCode,
    miseExitCode,
    timedOutTool: null,
    brewLogPath: null,
    brewLogError: null,
    failedBrewEntries: [],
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
  codex?: CodexInstallResult,
): string {
  if (tools.brewExitCode !== null && tools.brewExitCode !== 0) {
    return `Install step brew bundle failed for ${profile} (exit ${String(tools.brewExitCode)}).${formatBrewFailureDetails(tools)}`;
  }
  if (tools.miseExitCode !== null && tools.miseExitCode !== 0) {
    return `Install step mise install failed for ${profile} (exit ${String(tools.miseExitCode)}).`;
  }
  if (codex !== undefined && !codex.ok && codex.error !== undefined) {
    return `Install step codex app-server failed for ${profile}: ${codex.error}`;
  }
  return `Install for ${profile} stopped after completing an earlier effect.`;
}

export function unconfirmedInstallMessage(
  profile: Profile,
  tools: ToolsStepOutcome,
  codex?: CodexInstallResult,
): string {
  if (tools.timedOutTool !== null) {
    return `Install step ${tools.timedOutTool} timed out for ${profile}.${formatBrewFailureDetails(tools)}`;
  }
  if (codex !== undefined && !codex.confirmed && codex.error !== undefined) {
    return `Install step codex app-server was not confirmed for ${profile}: ${codex.error}`;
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

function formatRefusedCodexPluginsSuffix(codex: CodexInstallResult): string {
  const refusedPlugins: string[] = [];
  for (const hook of codex.hooks) {
    if (hook.status !== "refused" && hook.status !== "untrusted-now") {
      continue;
    }
    const name = hook.plugin ?? hook.key;
    if (!refusedPlugins.includes(name)) {
      refusedPlugins.push(name);
    }
  }
  if (refusedPlugins.length === 0) return "";
  return ` Refused hook trust for ${refusedPlugins.join(", ")}.`;
}

export function buildInstallSuccessPayload(params: {
  readonly profile: Profile;
  readonly tools: ToolsStepOutcome;
  readonly misePath: string | null;
  readonly appliedItems: readonly InstallItemResult[];
  readonly appliedSeeds: readonly SeedInstallResult[];
  readonly appliedPointers: readonly PointerInstallResult[];
  readonly appliedOwnedKeys: readonly OwnedKeyInstallResult[];
  readonly codex: CodexInstallResult;
}) {
  const changedCount =
    params.appliedItems.filter((item) => item.changed).length +
    params.appliedSeeds.filter((item) => item.changed).length +
    params.appliedPointers.filter((item) => item.changed).length +
    params.appliedOwnedKeys.filter((item) => item.changed).length +
    (params.codex.changed ? 1 : 0);
  const unchangedCount =
    params.appliedItems.length +
    params.appliedSeeds.length +
    params.appliedPointers.length +
    params.appliedOwnedKeys.length +
    (params.codex.status === "skipped" ? 0 : 1) -
    changedCount;
  const baseMessage = `Installed ${params.profile} (${String(changedCount)} changed, ${String(unchangedCount)} unchanged).${formatRefusedCodexPluginsSuffix(params.codex)}`;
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
    items: params.appliedItems,
    seeds: params.appliedSeeds,
    pointers: params.appliedPointers,
    ownedKeys: params.appliedOwnedKeys,
    codex: params.codex,
  };
  return { baseMessage, data };
}
