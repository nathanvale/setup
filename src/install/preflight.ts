import { join } from "node:path";
import type { commonCauses, JsonValue } from "agent-cli-kernel";
import type { ReviewedPluginPins } from "../shared/codex-verify.ts";
import {
  findConflictingCodexDestination,
  findLinkedCodexDestination,
  loadCodexConfigSpec,
  loadReviewedPlugins,
} from "../shared/codex-verify.ts";
import {
  findConflictingRealPaths,
  hasDoneLayerCutoverLedger,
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
  ownedKeyManifestsForProfile,
  pointersForProfile,
  profileRequiresCodex,
} from "./rules.ts";

function findMissingTools(
  profile: Profile,
  brewPath: string | null,
  misePath: string | null,
  codexPath: string | null,
): readonly string[] {
  const missing: string[] = [];
  if (profile !== "shell" && brewPath === null) missing.push("brew");
  if (misePath === null) missing.push("mise");
  if (profileRequiresCodex(profile) && codexPath === null) {
    missing.push("codex");
  }
  return missing;
}

export type InstallPreflightRefusal =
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
  readonly codexConfigSpec: OwnedKeyFileSpec | null;
  readonly reviewedPlugins: ReviewedPluginPins;
  readonly brewPath: string | null;
  readonly misePath: string | null;
  readonly codexPath: string | null;
};

export function runInstallPreflight(params: {
  readonly profile: Profile;
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly xdgDataHome?: string;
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
  const loadedCodexSpec = loadCodexConfigSpec(repoRoot, profile);
  if (!loadedCodexSpec.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_OWNED_KEY_INVALID",
      message: `Refused: ${String(loadedCodexSpec.errors.length)} invalid owned-keys definition(s).`,
      data: { profile, errors: loadedCodexSpec.errors },
    };
  }
  const loadedReviewedPlugins = loadReviewedPlugins(repoRoot, profile);
  if (!loadedReviewedPlugins.ok) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_OWNED_KEY_INVALID",
      message: `Refused: ${String(loadedReviewedPlugins.errors.length)} invalid reviewed-plugin definition(s).`,
      data: { profile, errors: loadedReviewedPlugins.errors },
    };
  }
  const ownedKeySpecs = loadedOwnedKeys.specs;
  const codexConfigSpec = loadedCodexSpec.spec;
  const reviewedPlugins = loadedReviewedPlugins.pins;
  const activePointers = pointersForProfile(profile);

  const linkedHarnesses = [
    ...findLinkedHarnessDestinations(activePointers, home),
    ...findLinkedOwnedKeyDestinations(ownedKeySpecs, home),
    ...findLinkedCodexDestination(codexConfigSpec, home),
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

  const conflicts = [
    ...findConflictingRealPaths(activeLinks, home),
    ...findConflictingSeedAncestors(activeSeeds, home, xdgDataHome),
    ...findConflictingPointerPaths(activePointers, home),
    ...findConflictingOwnedKeyPaths(ownedKeySpecs, home),
    ...findConflictingCodexDestination(codexConfigSpec, home),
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
  const codexPath = profileRequiresCodex(profile)
    ? resolveExecutable("codex")
    : null;
  const missingTools = findMissingTools(profile, brewPath, misePath, codexPath);
  if (missingTools.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
      message: `Refused: required tool(s) missing from PATH: ${missingTools.join(", ")}.`,
      data: { profile, missingTools },
    };
  }

  return {
    ok: true,
    activePointers,
    ownedKeySpecs,
    codexConfigSpec,
    reviewedPlugins,
    brewPath,
    misePath,
    codexPath,
  };
}
