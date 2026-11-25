import type {
  ProgramRequest,
  ProgramResult,
  ProgramsCapability,
  RecordedEffect,
} from "agent-cli-kernel";
import { programDetails } from "agent-cli-kernel/addons/programs";

export type ExecutablePath = ProgramRequest["executable"];
export type PathValidator = (value: string) => ExecutablePath;

const defaultTimeoutMilliseconds = 300_000;
const defaultOutputLimitBytes = 65_536;
const defaultShutdownMilliseconds = 2_000;

export function resolveExecutable(name: string): string | null {
  return Bun.which(name, { PATH: process.env.PATH ?? "" });
}

export function isConfirmedProgramResult(
  result: ProgramResult,
  aborted: boolean,
): boolean {
  const details = programDetails(result);
  return (
    !aborted &&
    result.exitCode !== null &&
    result.terminationConfirmed &&
    details !== undefined &&
    !details.timedOut
  );
}

async function withProfileEnv<T>(
  profile: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (profile === undefined) return work();
  const previous = process.env.HOMEBREW_DOTFILES_PROFILE;
  process.env.HOMEBREW_DOTFILES_PROFILE = profile;
  try {
    return await work();
  } finally {
    if (previous === undefined) {
      delete process.env.HOMEBREW_DOTFILES_PROFILE;
    } else {
      process.env.HOMEBREW_DOTFILES_PROFILE = previous;
    }
  }
}

export function runInspectProgram(
  programs: ProgramsCapability,
  executable: ExecutablePath,
  args: readonly string[],
  brewProfile?: string,
): Promise<ProgramResult> {
  return withProfileEnv(brewProfile, () =>
    programs.inspect({
      executable,
      args,
      timeoutMilliseconds: defaultTimeoutMilliseconds,
      outputLimitBytes: defaultOutputLimitBytes,
      shutdownMilliseconds: defaultShutdownMilliseconds,
    }),
  );
}

export function runDomainProgram<Effect extends string>(
  programs: ProgramsCapability,
  recorded: RecordedEffect<Effect>,
  executable: ExecutablePath,
  args: readonly string[],
  brewProfile?: string,
): Promise<ProgramResult> {
  return withProfileEnv(brewProfile, () =>
    programs.domain(recorded).start({
      executable,
      args,
      timeoutMilliseconds: defaultTimeoutMilliseconds,
      outputLimitBytes: defaultOutputLimitBytes,
      shutdownMilliseconds: defaultShutdownMilliseconds,
    }),
  );
}
