import { lstatSync } from "node:fs";
import type {
  ProgramResult,
  ProgramsCapability,
  RecordedEffect,
} from "agent-cli-kernel";
import type { Profile } from "../install/rules.ts";
import { expandHomePath } from "../install/rules.ts";
import { isMissingError } from "./filesystem.ts";
import type { ExecutablePath, PathValidator } from "./programs.ts";
import { publishStagedClone } from "./staged-clone.ts";
import {
  isConfirmedProgramResult,
  programTimedOut,
  resolveExecutable,
  runDomainProgram,
  runInspectProgram,
} from "./programs.ts";

export type AppRepoInstallStatus = "cloned" | "present" | "skipped";

export type AppRepoInstallResult = {
  readonly name: string;
  readonly destination: string;
  readonly status: AppRepoInstallStatus;
  readonly changed: boolean;
  readonly repair?: string;
};

export type AppRepoFailedProgram = "gh repo clone" | "bun install";

export type AppReposStepOutcome = {
  readonly confirmed: boolean;
  readonly failedRepo: string | null;
  readonly failedProgram: AppRepoFailedProgram | null;
  readonly failedExitCode: number | null;
  readonly timedOutRepo: string | null;
};

export type AppRepoCheckResult = {
  readonly name: string;
  readonly command: string;
  readonly status: "in-place" | "missing";
};

type AppRepoSpec = {
  readonly name: string;
  readonly destination: string;
  readonly repo: string;
  readonly command: string;
  readonly profiles: readonly Profile[];
};

const ghMissingRepair =
  "install `gh` (run `brew bundle`), run `gh auth login`, then setup install";
const ghSignedOutRepair = "run `gh auth login`, then setup install";
const bunMissingRepair =
  "put `bun` on PATH (run `mise install`), then setup install";

const appRepoSpecs: readonly AppRepoSpec[] = [
  {
    name: "hyperflow",
    destination: "~/code/hyperflow",
    repo: "nathanvale/hyperflow",
    command: "bin/hyperflow",
    profiles: ["desktop", "server"],
  },
];

export const settledAppReposOutcome: AppReposStepOutcome = {
  confirmed: true,
  failedRepo: null,
  failedProgram: null,
  failedExitCode: null,
  timedOutRepo: null,
};

function appReposForProfile(profile: Profile): readonly AppRepoSpec[] {
  return appRepoSpecs.filter((spec) => spec.profiles.includes(profile));
}

function pathExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    if (isMissingError(error)) return false;
    throw error;
  }
}

type AppRepoTools = {
  readonly gh: ExecutablePath;
  readonly bun: ExecutablePath;
};

async function resolveAppRepoTools(params: {
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<AppRepoTools | { readonly repair: string }> {
  const ghPath = resolveExecutable("gh");
  if (ghPath === null) return { repair: ghMissingRepair };
  const gh = params.validatePath(ghPath);
  const authCheck = await runInspectProgram(params.programs, gh, [
    "auth",
    "status",
  ]);
  if (authCheck.exitCode !== 0) return { repair: ghSignedOutRepair };
  const bunPath = resolveExecutable("bun");
  if (bunPath === null) return { repair: bunMissingRepair };
  return { gh, bun: params.validatePath(bunPath) };
}

function failedProgramOutcome(
  spec: AppRepoSpec,
  program: AppRepoFailedProgram,
  ran: ProgramResult,
  aborted: boolean,
): AppReposStepOutcome | null {
  const confirmed = isConfirmedProgramResult(ran, aborted);
  if (confirmed && ran.exitCode === 0) return null;
  return {
    confirmed,
    failedRepo: spec.name,
    failedProgram: program,
    failedExitCode: ran.exitCode,
    timedOutRepo: programTimedOut(ran) ? spec.name : null,
  };
}

async function cloneAndInstallAppRepo<Effect extends string>(params: {
  readonly spec: AppRepoSpec;
  readonly destination: string;
  readonly tools: AppRepoTools;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly signal: AbortSignal;
}): Promise<AppReposStepOutcome | null> {
  return publishStagedClone<AppReposStepOutcome>({
    name: params.spec.name,
    destination: params.destination,
    fill: async (stagingTarget) => {
      const cloned = await runDomainProgram(
        params.programs,
        params.recorded,
        params.tools.gh,
        ["repo", "clone", params.spec.repo, stagingTarget],
      );
      const cloneFailure = failedProgramOutcome(
        params.spec,
        "gh repo clone",
        cloned,
        params.signal.aborted,
      );
      if (cloneFailure !== null) return cloneFailure;
      const installed = await runDomainProgram(
        params.programs,
        params.recorded,
        params.tools.bun,
        ["install", "--frozen-lockfile", "--cwd", stagingTarget],
      );
      return failedProgramOutcome(
        params.spec,
        "bun install",
        installed,
        params.signal.aborted,
      );
    },
  });
}

export async function applyAppReposStep<Effect extends string>(params: {
  readonly profile: Profile;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly home: string;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly results: AppRepoInstallResult[];
}): Promise<AppReposStepOutcome> {
  for (const spec of appReposForProfile(params.profile)) {
    const destination = expandHomePath(spec.destination, params.home);
    const named = { name: spec.name, destination: spec.destination };
    if (pathExists(destination)) {
      params.results.push({ ...named, status: "present", changed: false });
      continue;
    }
    const tools = await resolveAppRepoTools(params);
    if ("repair" in tools) {
      params.results.push({
        ...named,
        status: "skipped",
        changed: false,
        repair: tools.repair,
      });
      continue;
    }
    const failure = await cloneAndInstallAppRepo({
      spec,
      destination,
      tools,
      programs: params.programs,
      recorded: params.recorded,
      signal: params.signal,
    });
    if (failure !== null) return failure;
    params.results.push({ ...named, status: "cloned", changed: true });
  }
  return settledAppReposOutcome;
}

function allAppReposSettled(
  results: readonly AppRepoInstallResult[],
  home: string,
): boolean {
  return results.every(
    (entry) =>
      entry.status === "skipped" ||
      pathExists(expandHomePath(entry.destination, home)),
  );
}

export function appReposConfirmed(
  outcome: AppReposStepOutcome,
  results: readonly AppRepoInstallResult[],
  home: string,
): Promise<boolean> {
  return Promise.resolve(
    outcome.confirmed && allAppReposSettled(results, home),
  );
}

export function appReposStopped(outcome: AppReposStepOutcome): boolean {
  return !outcome.confirmed || outcome.failedRepo !== null;
}

export function inspectAppRepos(
  profile: Profile,
  home: string,
): readonly AppRepoCheckResult[] {
  return appReposForProfile(profile).map((spec) => {
    const command = `${spec.destination}/${spec.command}`;
    return {
      name: spec.name,
      command,
      status: pathExists(expandHomePath(command, home))
        ? "in-place"
        : "missing",
    };
  });
}

export function formatAppReposFailure(
  profile: Profile,
  outcome: AppReposStepOutcome,
): string | null {
  if (outcome.failedRepo === null || outcome.failedProgram === null) {
    return null;
  }
  const exitDetail =
    outcome.failedExitCode === null
      ? "no exit code"
      : `exit ${String(outcome.failedExitCode)}`;
  return `Install step app-repos failed for ${profile} (${outcome.failedRepo}: ${outcome.failedProgram} ${exitDetail}).`;
}

export function formatAppReposTimeout(
  profile: Profile,
  outcome: AppReposStepOutcome,
): string | null {
  return outcome.timedOutRepo === null
    ? null
    : `Install step app-repos timed out for ${profile} (${outcome.timedOutRepo}).`;
}
