import type { commonCauses, ProgramsCapability } from "agent-cli-kernel";
import { command } from "agent-cli-kernel";
import { inspectAgentClis } from "../shared/agent-cli-check.ts";
import { inspectAppRepos } from "../shared/app-repos.ts";
import { nothingChanged } from "../shared/causes.ts";
import {
  formatCodexHookTrustReadFailure,
  inspectCodexHookTrust,
} from "../shared/codex-hook-trust.ts";
import {
  formatCodexMarketplaceManifestError,
  formatCodexMarketplacesInspectFailure,
  inspectCodexMarketplaces,
  loadCodexMarketplaceSpecs,
} from "../shared/codex-marketplaces.ts";
import { inspectProfileState, loadProfilePlan } from "../shared/filesystem.ts";
import {
  formatPiSettingsInspectFailure,
  inspectInstructionOverrides,
  inspectPiSkillPaths,
} from "../shared/instruction-overrides.ts";
import { resolveMiseHostDirs, withMiseScratchEnv } from "../shared/mise-env.ts";
import { loadOwnedKeySpecs } from "../shared/owned-keys.ts";
import type { PathValidator } from "../shared/programs.ts";
import { resolveExecutable, runInspectProgram } from "../shared/programs.ts";
import { formatSeedValidationMessage } from "../shared/seeds.ts";
import { evaluateCheckOutcome } from "./check-result.ts";
import type { OwnedKeyFileSpec, Profile } from "./rules.ts";
import { ownedKeyManifestsForProfile, profileOption } from "./rules.ts";
import { checkStations } from "./stations.ts";
import { inspectProfileItems } from "./steps.ts";

type CheckCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly xdgDataHome?: string;
  readonly codexHome?: string;
  readonly platform: string;
  readonly validatePath: PathValidator;
};

type CheckToolResult = {
  readonly status: "in-place" | "missing" | "different" | "skipped";
  readonly exitCode: number | null;
  readonly missingRuntimes?: readonly string[];
};

function formatRuntimeName(tool: string, entry: object): string {
  const version: unknown =
    Reflect.get(entry, "version") ?? Reflect.get(entry, "requested_version");
  return typeof version === "string" && version.length > 0
    ? `${tool}@${version}`
    : tool;
}

function collectMissingRuntimesForTool(
  tool: string,
  entries: unknown,
): readonly string[] | null {
  if (!Array.isArray(entries)) return null;
  const missing: string[] = [];
  for (const item of entries) {
    const entry: unknown = item;
    if (typeof entry !== "object" || entry === null) return null;
    if (Reflect.get(entry, "installed") !== true) {
      missing.push(formatRuntimeName(tool, entry));
    }
  }
  return missing;
}

function evaluateMiseListOutput(
  exitCode: number | null,
  stdout: string,
): CheckToolResult {
  if (exitCode !== 0) return { status: "different", exitCode };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { status: "different", exitCode };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { status: "different", exitCode };
  }
  const missingRuntimes: string[] = [];
  for (const [tool, entries] of Object.entries(parsed)) {
    const toolMissing = collectMissingRuntimesForTool(tool, entries);
    if (toolMissing === null) return { status: "different", exitCode };
    missingRuntimes.push(...toolMissing);
  }
  return missingRuntimes.length > 0
    ? { status: "missing", exitCode, missingRuntimes }
    : { status: "in-place", exitCode };
}

async function checkBrewForProfile(params: {
  readonly profile: Profile;
  readonly brewfilePath: string;
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<CheckToolResult> {
  if (params.profile === "shell") {
    return { status: "skipped", exitCode: null };
  }
  const brewPath = resolveExecutable("brew");
  if (brewPath === null) {
    return { status: "missing", exitCode: null };
  }
  const ran = await runInspectProgram(
    params.programs,
    params.validatePath(brewPath),
    ["bundle", "check", "--no-upgrade", `--file=${params.brewfilePath}`],
    { HOMEBREW_DOTFILES_PROFILE: params.profile },
    params.validatePath,
  );
  return {
    status: ran.exitCode === 0 ? "in-place" : "different",
    exitCode: ran.exitCode,
  };
}

async function checkRepoMise(params: {
  readonly misePath: string | null;
  readonly repoRoot: string;
  readonly home: string;
  readonly xdgDataHome?: string;
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<CheckToolResult> {
  if (params.misePath === null) {
    return { status: "missing", exitCode: null };
  }
  const misePath = params.misePath;
  const { installsDir, pluginsDir } = resolveMiseHostDirs({
    home: params.home,
    ...(params.xdgDataHome === undefined
      ? {}
      : { xdgDataHome: params.xdgDataHome }),
  });
  return withMiseScratchEnv(
    { prefix: "setup-mise-check-", installsDir, pluginsDir },
    async (scratchEnv) => {
      const ran = await runInspectProgram(
        params.programs,
        params.validatePath(misePath),
        ["-C", params.repoRoot, "ls", "--json"],
        scratchEnv,
        params.validatePath,
      );
      return evaluateMiseListOutput(ran.exitCode, ran.stdout);
    },
  );
}

function loadCodexOwnedSpec(
  repoRoot: string,
  profile: Profile,
): OwnedKeyFileSpec | null {
  const loaded = loadOwnedKeySpecs(
    repoRoot,
    ownedKeyManifestsForProfile(profile),
  );
  if (!loaded.ok) return null;
  return loaded.specs.find((spec) => spec.harness === "codex") ?? null;
}

export function createCheckCommand(options: CheckCommandOptions) {
  return command({
    identity: "setup.check",
    route: ["check"],
    summary:
      "Check installed tools and links against this repository without changing anything.",
    input: {
      arguments: [],
      options: [profileOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { programs: true },
    stations: checkStations(),
    run: async (input, context) => {
      const { profile, activeLinks, activeSeeds, seedErrors, brewfilePath } =
        loadProfilePlan(options, input["--profile"]);
      if (seedErrors.length > 0) {
        return context.result(
          {
            commandIdentity: "setup.check",
            causeCode:
              "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
          },
          {
            message: formatSeedValidationMessage(seedErrors),
            data: null,
            effects: nothingChanged,
          },
        );
      }

      const loadedCodexMarketplaces = loadCodexMarketplaceSpecs(
        options.repoRoot,
      );
      if (!loadedCodexMarketplaces.ok) {
        return context.result(
          {
            commandIdentity: "setup.check",
            causeCode: "DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID",
          },
          {
            message: formatCodexMarketplaceManifestError(
              loadedCodexMarketplaces,
              "check",
            ),
            data: {
              profile,
              filePath: loadedCodexMarketplaces.filePath,
              reason: loadedCodexMarketplaces.reason,
            },
            effects: nothingChanged,
          },
        );
      }

      const brewCheck = await checkBrewForProfile({
        profile,
        brewfilePath,
        programs: context.programs,
        validatePath: options.validatePath,
      });
      const misePath = resolveExecutable("mise");
      const miseCheck = await checkRepoMise({
        misePath,
        repoRoot: options.repoRoot,
        home: options.home,
        ...(options.xdgDataHome === undefined
          ? {}
          : { xdgDataHome: options.xdgDataHome }),
        programs: context.programs,
        validatePath: options.validatePath,
      });
      const agentClis = await inspectAgentClis({
        programs: context.programs,
        home: options.home,
        repoRoot: options.repoRoot,
        misePath,
        validatePath: options.validatePath,
      });

      const { items, seeds, pointers, ownedKeys } = inspectProfileItems({
        profile,
        activeLinks,
        activeSeeds,
        home: options.home,
        repoRoot: options.repoRoot,
        checkPointerTargets: true,
        ...(options.xdgDataHome === undefined
          ? {}
          : { xdgDataHome: options.xdgDataHome }),
      });
      const profileState = inspectProfileState(options.home, profile);
      const appRepos = inspectAppRepos(profile, options.home);
      const instructionOverrides = inspectInstructionOverrides({
        home: options.home,
        ...(options.codexHome === undefined
          ? {}
          : { codexHome: options.codexHome }),
      });
      const codexMarketplacesInspect = await inspectCodexMarketplaces({
        profile,
        home: options.home,
        specs: loadedCodexMarketplaces.specs,
        programs: context.programs,
        validatePath: options.validatePath,
      });
      if (!codexMarketplacesInspect.ok) {
        return context.result(
          {
            commandIdentity: "setup.check",
            causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
          },
          {
            message: formatCodexMarketplacesInspectFailure(
              profile,
              codexMarketplacesInspect.failure,
            ),
            data: {
              profile,
              ok: false,
              profileState,
              brew: brewCheck,
              mise: miseCheck,
              agentClis,
              items,
              seeds,
              pointers,
              ownedKeys,
              appRepos,
              codexMarketplaces: [],
              codexMarketplacesError: codexMarketplacesInspect.failure,
              instructionOverrides,
              piSkillPaths: [],
            },
            effects: nothingChanged,
          },
        );
      }
      const codexMarketplaces = codexMarketplacesInspect.marketplaces;
      const codexHookTrustInspect = inspectCodexHookTrust({
        home: options.home,
        codexSpec: loadCodexOwnedSpec(options.repoRoot, profile),
      });
      if (!codexHookTrustInspect.ok) {
        return context.result(
          {
            commandIdentity: "setup.check",
            causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_TRUST_UNREADABLE",
          },
          {
            message: formatCodexHookTrustReadFailure(
              profile,
              codexHookTrustInspect.failure,
            ),
            data: {
              profile,
              ok: false,
              profileState,
              brew: brewCheck,
              mise: miseCheck,
              agentClis,
              items,
              seeds,
              pointers,
              ownedKeys,
              appRepos,
              codexMarketplaces,
              codexHookTrust: [],
              codexHookTrustError: codexHookTrustInspect.failure,
              instructionOverrides,
              piSkillPaths: [],
            },
            effects: nothingChanged,
          },
        );
      }
      const codexHookTrust = codexHookTrustInspect.hooks;
      const piSkillPathsInspect = inspectPiSkillPaths(options.home);
      if (!piSkillPathsInspect.ok) {
        return context.result(
          {
            commandIdentity: "setup.check",
            causeCode: "DOMAIN_SETUP_CHECK_PI_SETTINGS_UNREADABLE",
          },
          {
            message: formatPiSettingsInspectFailure(
              profile,
              piSkillPathsInspect.failure,
            ),
            data: {
              profile,
              ok: false,
              profileState,
              brew: brewCheck,
              mise: miseCheck,
              agentClis,
              items,
              seeds,
              pointers,
              ownedKeys,
              appRepos,
              codexMarketplaces,
              codexHookTrust,
              instructionOverrides,
              piSkillPaths: [],
              piSettingsError: piSkillPathsInspect.failure,
            },
            effects: nothingChanged,
          },
        );
      }
      const piSkillPaths = piSkillPathsInspect.skillPaths;
      const outcome = evaluateCheckOutcome({
        profile,
        brewStatus: brewCheck.status,
        miseStatus: miseCheck.status,
        profileStateStatus: profileState.status,
        items,
        seeds,
        pointers,
        ownedKeys,
        agentClis,
        appRepos,
        codexMarketplaces,
        codexHookTrust,
        instructionOverrides,
        piSkillPaths,
      });

      const data = {
        profile,
        ok: outcome.ok,
        profileState,
        brew: brewCheck,
        mise: miseCheck,
        agentClis,
        items,
        seeds,
        pointers,
        ownedKeys,
        appRepos,
        codexMarketplaces,
        codexHookTrust,
        instructionOverrides,
        piSkillPaths,
      };

      return context.result(
        {
          commandIdentity: "setup.check",
          causeCode: outcome.causeCode,
        },
        {
          message: outcome.message,
          data,
          effects: nothingChanged,
        },
      );
    },
  });
}
