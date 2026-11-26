import { join } from "node:path";
import type {
  JsonValue,
  ProgramsCapability,
  RecordedEffect,
} from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  applyAtomicSymlink,
  brewfilePathForRepo,
  findConflictingRealPaths,
  hasDoneLayerCutoverLedger,
  hasOldCheckout,
  inspectLinkEntries,
  inspectLinkStatus,
} from "../shared/filesystem.ts";
import {
  applyOwnedKeysFile,
  findConflictingOwnedKeyPaths,
  findInvalidOwnedKeyTargets,
  findLinkedOwnedKeyDestinations,
  inspectOwnedKeyEntries,
  loadOwnedKeySpecs,
} from "../shared/owned-keys.ts";
import {
  applyAtomicPointerFile,
  findConflictingPointerPaths,
  findLinkedHarnessDestinations,
  inspectPointerEntries,
} from "../shared/pointers.ts";
import type { PathValidator } from "../shared/programs.ts";
import {
  installToolsTimeoutMilliseconds,
  isConfirmedProgramResult,
  programTimedOut,
  resolveExecutable,
  runDomainProgram,
} from "../shared/programs.ts";
import {
  applySeedEntry,
  findConflictingSeedAncestors,
  findLinkedSeedDestinations,
  inspectSeedEntries,
} from "../shared/seeds.ts";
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
};

export async function runToolsStep<Effect extends string>(params: {
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly profile: Profile;
  readonly repoRoot: string;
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
    );
    brewExitCode = brewResult.exitCode;
    const confirmed = isConfirmedProgramResult(
      brewResult,
      params.signal.aborted,
    );
    const timedOutTool = programTimedOut(brewResult) ? "brew bundle" : null;
    if (!confirmed || brewExitCode !== 0) {
      return { confirmed, brewExitCode, miseExitCode, timedOutTool };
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
    return { confirmed, brewExitCode, miseExitCode, timedOutTool };
  }
  return { confirmed: true, brewExitCode, miseExitCode, timedOutTool: null };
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

export async function applySeedsStep(
  activeSeeds: readonly SeedEntry[],
  home: string,
  repoRoot: string,
  appliedSeeds: SeedInstallResult[],
): Promise<void> {
  for (const entry of activeSeeds) {
    appliedSeeds.push(await applySeedEntry(entry, home, repoRoot));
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

function findMissingTools(
  profile: Profile,
  brewPath: string | null,
  misePath: string | null,
): readonly string[] {
  const missing: string[] = [];
  if (profile !== "shell" && brewPath === null) missing.push("brew");
  if (misePath === null) missing.push("mise");
  return missing;
}

export function inspectProfileItems(params: {
  readonly profile: Profile;
  readonly activeLinks: readonly LinkEntry[];
  readonly activeSeeds: readonly SeedEntry[];
  readonly home: string;
  readonly repoRoot: string;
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
  const seeds = inspectSeedEntries(params.activeSeeds, params.home);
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
): string {
  if (tools.brewExitCode !== null && tools.brewExitCode !== 0) {
    return `Install step brew bundle failed for ${profile} (exit ${String(tools.brewExitCode)}).`;
  }
  if (tools.miseExitCode !== null && tools.miseExitCode !== 0) {
    return `Install step mise install failed for ${profile} (exit ${String(tools.miseExitCode)}).`;
  }
  return `Install for ${profile} stopped after completing an earlier effect.`;
}

export function unconfirmedInstallMessage(
  profile: Profile,
  tools: ToolsStepOutcome,
): string {
  if (tools.timedOutTool !== null) {
    return `Install step ${tools.timedOutTool} timed out for ${profile}.`;
  }
  return `Install for ${profile} was not confirmed.`;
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
  readonly appliedItems: readonly InstallItemResult[];
  readonly appliedSeeds: readonly SeedInstallResult[];
  readonly appliedPointers: readonly PointerInstallResult[];
  readonly appliedOwnedKeys: readonly OwnedKeyInstallResult[];
}) {
  const changedCount =
    params.appliedItems.filter((item) => item.changed).length +
    params.appliedSeeds.filter((item) => item.changed).length +
    params.appliedPointers.filter((item) => item.changed).length +
    params.appliedOwnedKeys.filter((item) => item.changed).length;
  const unchangedCount =
    params.appliedItems.length +
    params.appliedSeeds.length +
    params.appliedPointers.length +
    params.appliedOwnedKeys.length -
    changedCount;
  const baseMessage = `Installed ${params.profile} (${String(changedCount)} changed, ${String(unchangedCount)} unchanged).`;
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
  };
  return { baseMessage, data };
}

export type InstallPreflightRefusal = {
  readonly ok: false;
  readonly causeCode:
    | "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT"
    | "DOMAIN_SETUP_OWNED_KEY_INVALID"
    | "DOMAIN_SETUP_HARNESS_LINKED"
    | "DOMAIN_SETUP_SEED_LINKED"
    | "DOMAIN_SETUP_INSTALL_CONFLICT"
    | "DOMAIN_SETUP_SETTINGS_INVALID_JSON"
    | "DOMAIN_SETUP_INSTALL_TOOL_MISSING";
  readonly message: string;
  readonly data: JsonValue;
};

export type InstallPreflightReady = {
  readonly ok: true;
  readonly activePointers: readonly PointerEntry[];
  readonly ownedKeySpecs: readonly OwnedKeyFileSpec[];
  readonly brewPath: string | null;
  readonly misePath: string | null;
};

export function runInstallPreflight(params: {
  readonly profile: Profile;
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly activeLinks: readonly LinkEntry[];
  readonly activeSeeds: readonly SeedEntry[];
}): InstallPreflightRefusal | InstallPreflightReady {
  const { profile, repoRoot, home, stateRoot, activeLinks, activeSeeds } =
    params;
  if (hasOldCheckout(home) && !hasDoneLayerCutoverLedger(stateRoot)) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
      message:
        "Refused: the old dotfiles checkout exists without a done layer-cutover ledger.",
      data: {
        oldCheckout: join(home, "code", "dotfiles"),
        requiredSteps: [
          "migration config-split",
          "migration harness-cutover",
          "migration layer-cutover",
        ],
      },
    };
  }

  const loadedOwnedKeys = loadOwnedKeySpecs(
    repoRoot,
    ownedKeyManifestsForProfile(profile),
  );
  if (!loadedOwnedKeys.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_OWNED_KEY_INVALID",
      message: `Refused: ${String(loadedOwnedKeys.errors.length)} invalid owned-keys definition(s).`,
      data: { profile, errors: loadedOwnedKeys.errors },
    };
  }
  const ownedKeySpecs = loadedOwnedKeys.specs;
  const activePointers = pointersForProfile(profile);

  const linkedHarnesses = [
    ...findLinkedHarnessDestinations(activePointers, home),
    ...findLinkedOwnedKeyDestinations(ownedKeySpecs, home),
  ];
  if (linkedHarnesses.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_HARNESS_LINKED",
      message: `Refused: ${String(linkedHarnesses.length)} harness destination(s) or ancestor(s) are symlinks.`,
      data: { profile, linkedHarnesses },
    };
  }

  const linkedSeeds = findLinkedSeedDestinations(activeSeeds, home);
  if (linkedSeeds.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_SEED_LINKED",
      message: `Refused: ${String(linkedSeeds.length)} seed destination(s) or ancestor(s) are symlinks.`,
      data: { profile, linkedSeeds },
    };
  }

  const conflicts = [
    ...findConflictingRealPaths(activeLinks, home),
    ...findConflictingSeedAncestors(activeSeeds, home),
    ...findConflictingPointerPaths(activePointers, home),
    ...findConflictingOwnedKeyPaths(ownedKeySpecs, home),
  ];
  if (conflicts.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
      message: `Refused: ${String(conflicts.length)} destination(s) hold real files or directories.`,
      data: { profile, conflicts },
    };
  }

  const invalidSettings = findInvalidOwnedKeyTargets(ownedKeySpecs, home);
  if (invalidSettings.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
      message: `Refused: ${String(invalidSettings.length)} harness settings file(s) contain invalid JSON.`,
      data: { profile, invalidSettings },
    };
  }

  const brewPath = profile === "shell" ? null : resolveExecutable("brew");
  const misePath = resolveExecutable("mise");
  const missingTools = findMissingTools(profile, brewPath, misePath);
  if (missingTools.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
      message: `Refused: required tool(s) missing from PATH: ${missingTools.join(", ")}.`,
      data: { profile, missingTools },
    };
  }

  return { ok: true, activePointers, ownedKeySpecs, brewPath, misePath };
}
