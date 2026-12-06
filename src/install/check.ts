import type { commonCauses, ProgramsCapability } from "agent-cli-kernel";
import { command } from "agent-cli-kernel";
import {
  type AgentCliCheckResult,
  inspectAgentClis,
} from "../shared/agent-cli-check.ts";
import { resolveMiseHostDirs, withMiseScratchEnv } from "../shared/mise-env.ts";
import {
  type AppRepoCheckResult,
  inspectAppRepos,
} from "../shared/app-repos.ts";
import { nothingChanged } from "../shared/causes.ts";
import {
  type CodexMarketplaceCheckResult,
  codexMarketplacesCheckOk,
  formatCodexMarketplaceManifestError,
  formatCodexMarketplacesGateMessage,
  formatCodexMarketplacesInspectFailure,
  formatCodexMarketplacesSourceDriftRepair,
  formatDriftedCodexMarketplaces,
  inspectCodexMarketplaces,
  loadCodexMarketplaceSpecs,
} from "../shared/codex-marketplaces.ts";
import { inspectProfileState, loadProfilePlan } from "../shared/filesystem.ts";
import type { PathValidator } from "../shared/programs.ts";
import { resolveExecutable, runInspectProgram } from "../shared/programs.ts";
import { formatSeedValidationMessage } from "../shared/seeds.ts";
import type {
  CheckItemResult,
  OwnedKeyCheckResult,
  PointerCheckResult,
  Profile,
  SeedCheckResult,
} from "./rules.ts";
import { profileOption } from "./rules.ts";
import { checkStations } from "./stations.ts";
import { inspectProfileItems } from "./steps.ts";

type CheckCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly xdgDataHome?: string;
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

function formatCheckDriftMessage(params: {
  readonly profile: Profile;
  readonly items: readonly CheckItemResult[];
  readonly seeds: readonly SeedCheckResult[];
  readonly pointers: readonly PointerCheckResult[];
  readonly ownedKeys: readonly OwnedKeyCheckResult[];
  readonly agentClis: readonly AgentCliCheckResult[];
  readonly appRepos: readonly AppRepoCheckResult[];
  readonly codexMarketplaces: readonly CodexMarketplaceCheckResult[];
}): string {
  const driftedLinks = params.items.filter(
    (item) => item.status !== "in-place",
  );
  const driftedSeeds = params.seeds.filter((item) => item.status !== "present");
  const driftedPointers = params.pointers.filter(
    (item) => item.status !== "in-place",
  );
  const driftedOwned = params.ownedKeys.filter(
    (item) => item.status !== "in-place",
  );
  const driftedAgentClis = params.agentClis.filter(
    (item) => item.status !== "in-place",
  );
  const missingPointerTargets = Array.from(
    new Set(driftedPointers.flatMap((item) => item.missingTargets ?? [])),
  );
  const missingTargetsSuffix =
    missingPointerTargets.length === 0
      ? ""
      : ` Missing pointer target(s): ${missingPointerTargets.join(", ")}.`;
  const driftedAgentClisSuffix =
    driftedAgentClis.length === 0
      ? ""
      : ` Drifted agent CLI(s): ${driftedAgentClis
          .map((item) =>
            item.expectedVersion === null
              ? `${item.binary} (${item.tool}: ${item.status})`
              : `${item.binary} (${item.tool}@${item.expectedVersion}: ${item.status})`,
          )
          .join(", ")}.`;
  const missingAppRepoCommands = params.appRepos
    .filter((item) => item.status !== "in-place")
    .map((item) => item.command);
  const missingAppReposSuffix =
    missingAppRepoCommands.length === 0
      ? ""
      : ` Missing app repository command(s): ${missingAppRepoCommands.join(", ")}.`;
  const driftedMarketplacesSuffix = formatDriftedCodexMarketplaces(
    params.codexMarketplaces,
  );
  const codexMarketplacesRepairSuffix =
    driftedMarketplacesSuffix.length === 0
      ? ""
      : ` Repair: ${formatCodexMarketplacesSourceDriftRepair(params.codexMarketplaces)}.`;
  return `Setup check found drift for ${params.profile} (${String(driftedLinks.length)} link(s), ${String(driftedSeeds.length)} seed(s), ${String(driftedPointers.length)} pointer(s), ${String(driftedOwned.length)} owned-key file(s) not in place).${missingTargetsSuffix}${driftedAgentClisSuffix}${missingAppReposSuffix}${driftedMarketplacesSuffix}${codexMarketplacesRepairSuffix}`;
}

function areOtherChecksOk(
  brewCheck: CheckToolResult,
  miseCheck: CheckToolResult,
  agentClis: readonly AgentCliCheckResult[],
  items: readonly CheckItemResult[],
  seeds: readonly SeedCheckResult[],
  pointers: readonly PointerCheckResult[],
  ownedKeys: readonly OwnedKeyCheckResult[],
  appRepos: readonly AppRepoCheckResult[],
  profileStateStatus: string,
): boolean {
  return (
    (brewCheck.status === "in-place" || brewCheck.status === "skipped") &&
    miseCheck.status === "in-place" &&
    agentClis.every((item) => item.status === "in-place") &&
    items.every((item) => item.status === "in-place") &&
    seeds.every((item) => item.status === "present") &&
    pointers.every((item) => item.status === "in-place") &&
    ownedKeys.every((item) => item.status === "in-place") &&
    appRepos.every((item) => item.status === "in-place") &&
    profileStateStatus === "in-place"
  );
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
            },
            effects: nothingChanged,
          },
        );
      }
      const codexMarketplaces = codexMarketplacesInspect.marketplaces;
      const otherChecksOk = areOtherChecksOk(
        brewCheck,
        miseCheck,
        agentClis,
        items,
        seeds,
        pointers,
        ownedKeys,
        appRepos,
        profileState.status,
      );
      const codexMarketplacesOk = codexMarketplacesCheckOk(codexMarketplaces);
      const ok = otherChecksOk && codexMarketplacesOk;

      const data = {
        profile,
        ok,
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
      };

      if (ok) {
        const base = `Setup check passed for ${profile} (${String(items.length)} links, ${String(seeds.length)} seeds, ${String(pointers.length)} pointers, ${String(ownedKeys.length)} owned-key files in place).`;
        const retireBlockedMessage =
          formatCodexMarketplacesGateMessage(codexMarketplaces);
        const causeCode =
          retireBlockedMessage.length > 0
            ? "SUCCESS_SETUP_CHECK_CODEX_MARKETPLACE_RETIRE_BLOCKED"
            : ("SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses);
        return context.result(
          { commandIdentity: "setup.check", causeCode },
          {
            message:
              retireBlockedMessage.length > 0
                ? `${base} ${retireBlockedMessage}`
                : base,
            data,
            effects: nothingChanged,
          },
        );
      }

      if (!codexMarketplacesOk && otherChecksOk) {
        const hasSourceDrift = codexMarketplaces.some(
          (item) => item.status === "different",
        );
        if (hasSourceDrift) {
          return context.result(
            {
              commandIdentity: "setup.check",
              causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT",
            },
            {
              message: `Setup check found Codex marketplace source drift for ${profile}.${formatDriftedCodexMarketplaces(codexMarketplaces)} Repair: ${formatCodexMarketplacesSourceDriftRepair(codexMarketplaces)}.`,
              data,
              effects: nothingChanged,
            },
          );
        }
        return context.result(
          {
            commandIdentity: "setup.check",
            causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT",
          },
          {
            message: `Setup check found Codex marketplace drift for ${profile}.${formatDriftedCodexMarketplaces(codexMarketplaces)} Repair: run setup install.`,
            data,
            effects: nothingChanged,
          },
        );
      }

      return context.result(
        {
          commandIdentity: "setup.check",
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
        },
        {
          message: formatCheckDriftMessage({
            profile,
            items,
            seeds,
            pointers,
            ownedKeys,
            agentClis,
            appRepos,
            codexMarketplaces,
          }),
          data,
          effects: nothingChanged,
        },
      );
    },
  });
}
