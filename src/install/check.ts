import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import { causes } from "../shared/causes.ts";
import { inspectCodexState } from "../shared/codex-check.ts";
import { inspectProfileState, loadProfilePlan } from "../shared/filesystem.ts";
import type { PathValidator } from "../shared/programs.ts";
import { resolveExecutable, runInspectProgram } from "../shared/programs.ts";
import { formatSeedValidationMessage } from "../shared/seeds.ts";
import { profileOption, profileRequiresCodex } from "./rules.ts";
import { inspectProfileItems } from "./steps.ts";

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

type InspectPrograms = Parameters<typeof runInspectProgram>[0];

async function inspectBrew(
  programs: InspectPrograms,
  validatePath: PathValidator,
  profile: string,
  brewfilePath: string,
): Promise<CheckToolResult> {
  if (profile === "shell") return { status: "skipped", exitCode: null };
  const brewPath = resolveExecutable("brew");
  if (brewPath === null) return { status: "missing", exitCode: null };
  const ran = await runInspectProgram(
    programs,
    validatePath(brewPath),
    ["bundle", "check", `--file=${brewfilePath}`],
    { HOMEBREW_DOTFILES_PROFILE: profile },
    validatePath,
  );
  return {
    status: ran.exitCode === 0 ? "in-place" : "different",
    exitCode: ran.exitCode,
  };
}

async function inspectMise(
  programs: InspectPrograms,
  validatePath: PathValidator,
  repoRoot: string,
): Promise<CheckToolResult> {
  const misePath = resolveExecutable("mise");
  if (misePath === null) return { status: "missing", exitCode: null };
  const miseScratch = mkdtempSync(join(tmpdir(), "setup-mise-check-"));
  const miseStateDir = join(miseScratch, "state");
  const miseCacheDir = join(miseScratch, "cache");
  mkdirSync(miseStateDir, { recursive: true });
  mkdirSync(miseCacheDir, { recursive: true });
  try {
    const ran = await runInspectProgram(
      programs,
      validatePath(misePath),
      ["-C", repoRoot, "ls", "--json"],
      {
        MISE_STATE_DIR: miseStateDir,
        MISE_CACHE_DIR: miseCacheDir,
      },
      validatePath,
    );
    return evaluateMiseListOutput(ran.exitCode, ran.stdout);
  } finally {
    rmSync(miseScratch, { recursive: true, force: true });
  }
}

export type CheckCommandOptions = {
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
    stations: [
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.check",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        trigger: "Every tool and link for the selected profile is in place.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.check:in-place",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.check",
        causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
        trigger:
          "One or more tools or links are missing, different, or linked.",
        repairAction:
          "Run setup install for this profile to reconcile missing or drifted items.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect the reported items, then run setup install.",
          },
        },
        independentObservable: "setup.check:drift",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.check",
        causeCode:
          "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
        trigger:
          "A seed entry in config/seeds.json has a destination outside HOME, a source outside the repository, or a missing or invalid source.",
        repairAction:
          "Fix the invalid destination or source in config/seeds.json, then run setup check again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Fix config/seeds.json so every destination is inside HOME and every source exists inside the repository, then run setup check again.",
          },
        },
        independentObservable: "setup.check:invalid-seeds",
      }),
    ],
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

      const { items, seeds, pointers, ownedKeys } = inspectProfileItems({
        profile,
        activeLinks,
        activeSeeds,
        home: options.home,
        repoRoot: options.repoRoot,
        ...(options.xdgDataHome === undefined
          ? {}
          : { xdgDataHome: options.xdgDataHome }),
      });
      const brewCheck = await inspectBrew(
        context.programs,
        options.validatePath,
        profile,
        brewfilePath,
      );
      const miseCheck = await inspectMise(
        context.programs,
        options.validatePath,
        options.repoRoot,
      );

      const codex = await inspectCodexState({
        profile,
        repoRoot: options.repoRoot,
        home: options.home,
        programs: context.programs,
        validatePath: options.validatePath,
      });
      const profileState = inspectProfileState(options.home, profile);
      const brewOk =
        brewCheck.status === "in-place" || brewCheck.status === "skipped";
      const miseOk = miseCheck.status === "in-place";
      const linksOk = items.every((item) => item.status === "in-place");
      const seedsOk = seeds.every((item) => item.status === "present");
      const pointersOk = pointers.every((item) => item.status === "in-place");
      const ownedKeysOk = ownedKeys.every((item) => item.status === "in-place");
      const codexOk =
        codex.status === "in-place" ||
        (!profileRequiresCodex(profile) && codex.status === "skipped");
      const profileOk = profileState.status === "in-place";

      if (
        brewOk &&
        miseOk &&
        linksOk &&
        seedsOk &&
        pointersOk &&
        ownedKeysOk &&
        codexOk &&
        profileOk
      ) {
        return context.result(
          {
            commandIdentity: "setup.check",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          {
            message: `Setup check passed for ${profile} (${String(items.length)} links, ${String(seeds.length)} seeds, ${String(pointers.length)} pointers, ${String(ownedKeys.length)} owned-key files in place).`,
            data: {
              profile,
              ok: true,
              profileState,
              brew: brewCheck,
              mise: miseCheck,
              items,
              seeds,
              pointers,
              ownedKeys,
              codex,
            },
            effects: nothingChanged,
          },
        );
      }

      const driftedLinks = items.filter((item) => item.status !== "in-place");
      const driftedSeeds = seeds.filter((item) => item.status !== "present");
      const driftedPointers = pointers.filter(
        (item) => item.status !== "in-place",
      );
      const driftedOwned = ownedKeys.filter(
        (item) => item.status !== "in-place",
      );
      return context.result(
        {
          commandIdentity: "setup.check",
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
        },
        {
          message: `Setup check found drift for ${profile} (${String(driftedLinks.length)} link(s), ${String(driftedSeeds.length)} seed(s), ${String(driftedPointers.length)} pointer(s), ${String(driftedOwned.length)} owned-key file(s) not in place, codex: ${codex.status}).`,
          data: {
            profile,
            ok: false,
            profileState,
            brew: brewCheck,
            mise: miseCheck,
            items,
            seeds,
            pointers,
            ownedKeys,
            codex,
          },
          effects: nothingChanged,
        },
      );
    },
  });
}
