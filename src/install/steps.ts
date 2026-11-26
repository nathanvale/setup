import { join } from "node:path";
import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import { applyAtomicSymlink, inspectLinkStatus } from "../shared/filesystem.ts";
import { applyAtomicPointerFile } from "../shared/pointers.ts";
import type { PathValidator } from "../shared/programs.ts";
import {
  isConfirmedProgramResult,
  runDomainProgram,
} from "../shared/programs.ts";
import type {
  InstallItemStatus,
  LinkEntry,
  PointerEntry,
  PointerInstallResult,
  Profile,
} from "./rules.ts";
import { expandHomePath } from "./rules.ts";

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
}): Promise<ToolsStepOutcome> {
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
    );
    brewExitCode = brewResult.exitCode;
    const confirmed = isConfirmedProgramResult(
      brewResult,
      params.signal.aborted,
    );
    if (!confirmed || brewExitCode !== 0) {
      return { confirmed, brewExitCode, miseExitCode };
    }
  }
  if (params.misePath !== null) {
    const miseResult = await runDomainProgram(
      params.programs,
      params.recorded,
      params.validatePath(params.misePath),
      ["-C", params.repoRoot, "install"],
    );
    miseExitCode = miseResult.exitCode;
    const confirmed = isConfirmedProgramResult(
      miseResult,
      params.signal.aborted,
    );
    return { confirmed, brewExitCode, miseExitCode };
  }
  return { confirmed: true, brewExitCode, miseExitCode };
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

export function findMissingTools(
  profile: Profile,
  brewPath: string | null,
  misePath: string | null,
): readonly string[] {
  const missing: string[] = [];
  if (profile !== "shell" && brewPath === null) missing.push("brew");
  if (misePath === null) missing.push("mise");
  return missing;
}

export function toolFailed(tools: ToolsStepOutcome): boolean {
  return (
    (tools.brewExitCode !== null && tools.brewExitCode !== 0) ||
    (tools.miseExitCode !== null && tools.miseExitCode !== 0)
  );
}
