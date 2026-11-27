import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import { expandHomePath } from "../install/rules.ts";
import { isMissingError } from "./filesystem.ts";
import type { PathValidator } from "./programs.ts";
import {
  isConfirmedProgramResult,
  programTimedOut,
  resolveExecutable,
  runDomainProgram,
  runInspectProgram,
} from "./programs.ts";

export type InstructionRepoInstallStatus = "cloned" | "present" | "skipped";

export type InstructionRepoInstallResult = {
  readonly name: string;
  readonly destination: string;
  readonly status: InstructionRepoInstallStatus;
  readonly changed: boolean;
  readonly repair?: string;
};

export type InstructionReposStepOutcome = {
  readonly confirmed: boolean;
  readonly failedRepo: string | null;
  readonly failedExitCode: number | null;
  readonly failedRepair: string | null;
  readonly timedOutRepo: string | null;
};

type PublicGitRepoSpec = {
  readonly name: string;
  readonly destination: string;
  readonly kind: "public-git";
  readonly url: string;
};

type GhPrivateRepoSpec = {
  readonly name: string;
  readonly destination: string;
  readonly kind: "gh-private";
  readonly repo: string;
  readonly skipRepair: string;
};

type InstructionRepoSpec = PublicGitRepoSpec | GhPrivateRepoSpec;

const wikiPersonalSkipRepair = "run `gh auth login`, then setup install";

const instructionRepoSpecs: readonly InstructionRepoSpec[] = [
  {
    name: "agent-home",
    destination: "~/code/agent-home",
    kind: "public-git",
    url: "https://github.com/nathanvale/agent-home.git",
  },
  {
    name: "wiki-personal",
    destination: "~/code/wiki-personal",
    kind: "gh-private",
    repo: "nathanvale/wiki-personal",
    skipRepair: wikiPersonalSkipRepair,
  },
];

function pathExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch (error) {
    if (isMissingError(error)) return false;
    throw error;
  }
}

async function runCloneCommand<Effect extends string>(params: {
  readonly spec: InstructionRepoSpec;
  readonly destination: string;
  readonly executable: ReturnType<PathValidator>;
  readonly buildArgs: (stagingTarget: string) => readonly string[];
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly signal: AbortSignal;
  readonly results: InstructionRepoInstallResult[];
}): Promise<InstructionReposStepOutcome | null> {
  const parentDir = dirname(params.destination);
  await mkdir(parentDir, { recursive: true });
  const stagingRoot = await mkdtemp(
    join(parentDir, `.${params.spec.name}.setup-clone-`),
  );
  const stagingTarget = join(stagingRoot, "repo");
  try {
    const cloned = await runDomainProgram(
      params.programs,
      params.recorded,
      params.executable,
      params.buildArgs(stagingTarget),
    );
    const confirmed = isConfirmedProgramResult(cloned, params.signal.aborted);
    if (!confirmed || cloned.exitCode !== 0) {
      return {
        confirmed,
        failedRepo: params.spec.name,
        failedExitCode: cloned.exitCode,
        failedRepair:
          params.spec.kind === "gh-private" ? params.spec.skipRepair : null,
        timedOutRepo: programTimedOut(cloned) ? params.spec.name : null,
      };
    }
    await rename(stagingTarget, params.destination);
    params.results.push({
      name: params.spec.name,
      destination: params.spec.destination,
      status: "cloned",
      changed: true,
    });
    return null;
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

async function clonePublicGitRepo<Effect extends string>(params: {
  readonly spec: PublicGitRepoSpec;
  readonly destination: string;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly results: InstructionRepoInstallResult[];
}): Promise<InstructionReposStepOutcome | null> {
  const gitPath = resolveExecutable("git");
  if (gitPath === null) {
    return {
      confirmed: true,
      failedRepo: params.spec.name,
      failedExitCode: null,
      failedRepair: null,
      timedOutRepo: null,
    };
  }
  return runCloneCommand({
    spec: params.spec,
    destination: params.destination,
    executable: params.validatePath(gitPath),
    buildArgs: (stagingTarget) => ["clone", params.spec.url, stagingTarget],
    programs: params.programs,
    recorded: params.recorded,
    signal: params.signal,
    results: params.results,
  });
}

async function cloneGhPrivateRepo<Effect extends string>(params: {
  readonly spec: GhPrivateRepoSpec;
  readonly destination: string;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly results: InstructionRepoInstallResult[];
}): Promise<InstructionReposStepOutcome | null> {
  const ghPath = resolveExecutable("gh");
  if (ghPath === null) {
    params.results.push({
      name: params.spec.name,
      destination: params.spec.destination,
      status: "skipped",
      changed: false,
      repair: params.spec.skipRepair,
    });
    return null;
  }
  const validatedGh = params.validatePath(ghPath);
  const authCheck = await runInspectProgram(params.programs, validatedGh, [
    "auth",
    "status",
  ]);
  if (authCheck.exitCode !== 0) {
    params.results.push({
      name: params.spec.name,
      destination: params.spec.destination,
      status: "skipped",
      changed: false,
      repair: params.spec.skipRepair,
    });
    return null;
  }
  return runCloneCommand({
    spec: params.spec,
    destination: params.destination,
    executable: validatedGh,
    buildArgs: (stagingTarget) => [
      "repo",
      "clone",
      params.spec.repo,
      stagingTarget,
    ],
    programs: params.programs,
    recorded: params.recorded,
    signal: params.signal,
    results: params.results,
  });
}

export async function applyInstructionReposStep<Effect extends string>(params: {
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly home: string;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly results: InstructionRepoInstallResult[];
}): Promise<InstructionReposStepOutcome> {
  for (const spec of instructionRepoSpecs) {
    const destination = expandHomePath(spec.destination, params.home);
    if (pathExists(destination)) {
      params.results.push({
        name: spec.name,
        destination: spec.destination,
        status: "present",
        changed: false,
      });
      continue;
    }
    const failure =
      spec.kind === "public-git"
        ? await clonePublicGitRepo({
            spec,
            destination,
            programs: params.programs,
            recorded: params.recorded,
            validatePath: params.validatePath,
            signal: params.signal,
            results: params.results,
          })
        : await cloneGhPrivateRepo({
            spec,
            destination,
            programs: params.programs,
            recorded: params.recorded,
            validatePath: params.validatePath,
            signal: params.signal,
            results: params.results,
          });
    if (failure !== null) return failure;
  }
  return {
    confirmed: true,
    failedRepo: null,
    failedExitCode: null,
    failedRepair: null,
    timedOutRepo: null,
  };
}

export function allInstructionReposSettled(
  results: readonly InstructionRepoInstallResult[],
  home: string,
): boolean {
  return results.every((entry) => {
    if (entry.status === "skipped") return true;
    return pathExists(expandHomePath(entry.destination, home));
  });
}
