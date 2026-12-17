import { join } from "node:path";
import type { commonCauses, JsonValue } from "agent-cli-kernel";
import {
  type AgentCliBackupCandidate,
  findConflictingAgentCliLinks,
  validateAgentCliStatePaths,
  validatePinnedAgentCliTools,
} from "../shared/agent-clis.ts";
import {
  type BackupCandidate,
  findBackupableLinkConflicts,
} from "../shared/backup.ts";
import { resolveSafeBackupsRoot } from "../shared/backup-root.ts";
import {
  type CodexMarketplaceSpec,
  formatCodexMarketplaceManifestError,
  loadCodexMarketplaceSpecs,
} from "../shared/codex-marketplaces.ts";
import {
  findMissingLayerCutoverGroups,
  hasOldCheckout,
} from "../shared/filesystem.ts";
import {
  findConflictingOwnedKeyPaths,
  findInvalidOwnedKeyTargets,
  findLinkedOwnedKeyDestinations,
  loadOwnedKeySpecs,
} from "../shared/owned-keys.ts";
import {
  findConflictingPointerPaths,
  findLinkedHarnessDestinations,
} from "../shared/pointers.ts";
import { instructionBlockRepair } from "../shared/instruction-block.ts";
import { findMalformedPointerBlocks } from "../shared/pointer-block.ts";
import { resolveExecutable } from "../shared/programs.ts";
import {
  findConflictingSeedAncestors,
  findLinkedSeedDestinations,
  formatSeedValidationMessage,
  type SeedValidationError,
} from "../shared/seeds.ts";
import type {
  LinkEntry,
  OwnedKeyFileSpec,
  PointerEntry,
  Profile,
  SeedEntry,
} from "./rules.ts";
import {
  linkGroupsForEntries,
  ownedKeyManifestsForProfile,
  pointersForProfile,
} from "./rules.ts";

function escapeDoubleQuotedShellArg(value: string): string {
  return value.replaceAll(/[\\"$`]/g, "\\$&");
}

function formatBackupRepairCommand(repoRoot: string, profile: Profile): string {
  const escapedRepoRoot = escapeDoubleQuotedShellArg(repoRoot);
  return `cd "${escapedRepoRoot}" && PATH="$HOME/.local/bin:$PATH" mise exec -- bun run src/cli.ts install --profile ${profile} --backup`;
}

function formatConflictRefusalMessage(params: {
  readonly conflictCount: number;
  readonly backup: boolean;
  readonly backupableCount: number;
  readonly repoRoot: string;
  readonly profile: Profile;
}): string {
  const prefix = `Refused: ${String(params.conflictCount)} destination(s) hold real files or directories.`;
  if (params.backup || params.backupableCount === 0) {
    return `${prefix} Move conflicting directories aside, then run install again.`;
  }
  const repairCommand = formatBackupRepairCommand(
    params.repoRoot,
    params.profile,
  );
  if (params.conflictCount > params.backupableCount) {
    return `${prefix} Move conflicting directories aside, or run ${repairCommand} to back up conflicting regular files before linking.`;
  }
  return `${prefix} Run ${repairCommand} to back up conflicting regular files before linking.`;
}

function selectBackupCandidates(
  backup: boolean,
  regularFiles: readonly BackupCandidate[],
  agentCliRegularFiles: readonly AgentCliBackupCandidate[],
): {
  readonly backupCandidates: readonly BackupCandidate[];
  readonly agentCliBackupCandidates: readonly AgentCliBackupCandidate[];
} {
  if (!backup) {
    return { backupCandidates: [], agentCliBackupCandidates: [] };
  }
  return {
    backupCandidates: regularFiles,
    agentCliBackupCandidates: agentCliRegularFiles,
  };
}

type MissingTool = "brew" | "mise";

function findMissingTools(
  profile: Profile,
  brewPath: string | null,
  misePath: string | null,
): readonly MissingTool[] {
  const missing: MissingTool[] = [];
  if (profile !== "shell" && brewPath === null) missing.push("brew");
  if (misePath === null) missing.push("mise");
  return missing;
}

function inspectRequiredTools(profile: Profile): {
  readonly brewPath: string | null;
  readonly misePath: string | null;
  readonly missingTools: readonly MissingTool[];
} {
  const brewPath = profile === "shell" ? null : resolveExecutable("brew");
  const misePath = resolveExecutable("mise");
  return {
    brewPath,
    misePath,
    missingTools: findMissingTools(profile, brewPath, misePath),
  };
}

export function detectMissingTools(profile: Profile): readonly MissingTool[] {
  return inspectRequiredTools(profile).missingTools;
}

export function formatMissingToolsRepair(
  missingTools: readonly MissingTool[],
): string {
  const hasBrew = missingTools.includes("brew");
  const hasMise = missingTools.includes("mise");
  if (hasBrew && hasMise) {
    return "Install Homebrew from https://brew.sh and mise, then run setup install again.";
  }
  if (hasBrew) {
    return "Install Homebrew from https://brew.sh, then run setup install again.";
  }
  if (hasMise) {
    return "Install mise, then run setup install again.";
  }
  return "";
}

type InstallPreflightRefusal =
  | {
      readonly ok: false;
      readonly causeCode: "DOMAIN_PRECONDITION_UNMET";
      readonly message: string;
      readonly data: null;
    }
  | {
      readonly ok: false;
      readonly causeCode:
        | "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT"
        | "DOMAIN_SETUP_AGENT_CLI_PIN_INVALID"
        | "DOMAIN_SETUP_AGENT_CLI_STATE_LINKED"
        | "DOMAIN_SETUP_OWNED_KEY_INVALID"
        | "DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID"
        | "DOMAIN_SETUP_HARNESS_LINKED"
        | "DOMAIN_SETUP_SEED_LINKED"
        | "DOMAIN_SETUP_BACKUP_LINKED"
        | "DOMAIN_SETUP_INSTALL_CONFLICT"
        | "DOMAIN_SETUP_SETTINGS_INVALID_JSON"
        | "DOMAIN_SETUP_INSTRUCTION_BLOCK_INVALID"
        | "DOMAIN_SETUP_INSTALL_TOOL_MISSING";
      readonly message: string;
      readonly data: JsonValue;
    };

type InstallPreflightReady = {
  readonly ok: true;
  readonly activePointers: readonly PointerEntry[];
  readonly ownedKeySpecs: readonly OwnedKeyFileSpec[];
  readonly codexMarketplaceSpecs: readonly CodexMarketplaceSpec[];
  readonly backupCandidates: readonly BackupCandidate[];
  readonly agentCliBackupCandidates: readonly AgentCliBackupCandidate[];
  readonly brewPath: string | null;
  readonly misePath: string | null;
};

function findHarnessContentRefusal(params: {
  readonly profile: Profile;
  readonly home: string;
  readonly activePointers: readonly PointerEntry[];
  readonly ownedKeySpecs: readonly OwnedKeyFileSpec[];
}): InstallPreflightRefusal | null {
  const { profile, home, activePointers, ownedKeySpecs } = params;
  const malformedBlocks = findMalformedPointerBlocks(activePointers, home);
  if (malformedBlocks.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_INSTRUCTION_BLOCK_INVALID",
      message: `Refused: ${malformedBlocks.map((item) => `${item.destination}: ${item.reason}`).join(" ")} Repair: ${instructionBlockRepair}, then run setup install again.`,
      data: { profile, malformedBlocks },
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

  return null;
}

export function runInstallPreflight(params: {
  readonly profile: Profile;
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly xdgDataHome?: string;
  readonly backup: boolean;
  readonly activeLinks: readonly LinkEntry[];
  readonly activeSeeds: readonly SeedEntry[];
  readonly seedErrors: readonly SeedValidationError[];
}): InstallPreflightRefusal | InstallPreflightReady {
  const {
    profile,
    repoRoot,
    home,
    stateRoot,
    xdgDataHome,
    backup,
    activeLinks,
    activeSeeds,
    seedErrors,
  } = params;
  if (seedErrors.length > 0) {
    return {
      ok: false,
      causeCode:
        "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
      message: formatSeedValidationMessage(seedErrors),
      data: null,
    };
  }
  if (hasOldCheckout(home)) {
    const missingGroups = findMissingLayerCutoverGroups(
      stateRoot,
      linkGroupsForEntries(activeLinks),
    );
    if (missingGroups.length > 0) {
      return {
        ok: false,
        causeCode: "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        message: `Refused: the old dotfiles checkout exists and layer-cutover is not done for group(s): ${missingGroups.join(", ")}. Run setup migration apply layer-cutover --group <name> for each missing group before running setup install.`,
        data: {
          oldCheckout: join(home, "code", "dotfiles"),
          missingGroups,
        },
      };
    }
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

  const loadedCodexMarketplaces = loadCodexMarketplaceSpecs(repoRoot);
  if (!loadedCodexMarketplaces.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID",
      message: formatCodexMarketplaceManifestError(
        loadedCodexMarketplaces,
        "install",
      ),
      data: {
        profile,
        filePath: loadedCodexMarketplaces.filePath,
        reason: loadedCodexMarketplaces.reason,
      },
    };
  }
  const codexMarketplaceSpecs = loadedCodexMarketplaces.specs;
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

  const linkedSeeds = findLinkedSeedDestinations(
    activeSeeds,
    home,
    xdgDataHome,
  );
  if (linkedSeeds.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_SEED_LINKED",
      message: `Refused: ${String(linkedSeeds.length)} seed destination(s) or ancestor(s) are symlinks.`,
      data: { profile, linkedSeeds },
    };
  }

  const backupRoot = resolveSafeBackupsRoot(home, xdgDataHome);
  if (!backupRoot.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
      message: `Refused: backup path ${backupRoot.linkedPath} is unsafe (${backupRoot.reason})`,
      data: {
        profile,
        linkedPath: backupRoot.linkedPath,
        reason: backupRoot.reason,
      },
    };
  }

  const linkConflictScan = findBackupableLinkConflicts(
    activeLinks,
    home,
    repoRoot,
  );
  const agentCliConflictScan = findConflictingAgentCliLinks(home);
  const regularDestinations = [
    ...linkConflictScan.regularFiles.map((entry) => entry.destination),
    ...agentCliConflictScan.regularFiles.map((entry) => entry.destination),
  ];
  const nonRegularPaths = [
    ...linkConflictScan.nonRegularPaths,
    ...agentCliConflictScan.nonRegularPaths,
  ];
  const linkConflicts = backup
    ? nonRegularPaths
    : [...regularDestinations, ...nonRegularPaths];
  const conflicts = [
    ...linkConflicts,
    ...findConflictingSeedAncestors(activeSeeds, home, xdgDataHome),
    ...findConflictingPointerPaths(activePointers, home),
    ...findConflictingOwnedKeyPaths(ownedKeySpecs, home),
  ];
  if (conflicts.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
      message: formatConflictRefusalMessage({
        conflictCount: conflicts.length,
        backup,
        backupableCount: regularDestinations.length,
        repoRoot,
        profile,
      }),
      data: { profile, conflicts },
    };
  }

  const contentRefusal = findHarnessContentRefusal({
    profile,
    home,
    activePointers,
    ownedKeySpecs,
  });
  if (contentRefusal !== null) return contentRefusal;

  const agentCliPins = validatePinnedAgentCliTools(repoRoot);
  if (!agentCliPins.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_AGENT_CLI_PIN_INVALID",
      message: `Refused: ${agentCliPins.reason}`,
      data: { profile, missingTools: agentCliPins.missingTools },
    };
  }

  const agentCliPaths = validateAgentCliStatePaths(home);
  if (!agentCliPaths.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_AGENT_CLI_STATE_LINKED",
      message: `Refused: agent CLI path ${agentCliPaths.linkedPath} is unsafe (${agentCliPaths.reason}).`,
      data: {
        profile,
        linkedPath: agentCliPaths.linkedPath,
        reason: agentCliPaths.reason,
      },
    };
  }

  const { brewPath, misePath, missingTools } = inspectRequiredTools(profile);
  if (missingTools.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
      message: `Refused: required tool(s) missing from PATH: ${missingTools.join(", ")}. ${formatMissingToolsRepair(missingTools)}`,
      data: { profile, missingTools },
    };
  }

  return {
    ok: true,
    activePointers,
    ownedKeySpecs,
    codexMarketplaceSpecs,
    ...selectBackupCandidates(
      backup,
      linkConflictScan.regularFiles,
      agentCliConflictScan.regularFiles,
    ),
    brewPath,
    misePath,
  };
}
