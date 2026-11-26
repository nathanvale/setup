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
export const installToolsTimeoutMilliseconds = 7_200_000;
const defaultOutputLimitBytes = 65_536;
export const installToolsOutputLimitBytes = 8_388_608;
const defaultShutdownMilliseconds = 2_000;

export function resolveExecutable(name: string): string | null {
  return Bun.which(name, { PATH: process.env.PATH ?? "" });
}

export function programTimedOut(result: ProgramResult): boolean {
  return programDetails(result)?.timedOut === true;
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

function resolveEnvCommand(
  executable: ExecutablePath,
  args: readonly string[],
  envOverrides: Readonly<Record<string, string>> | undefined,
  validatePath?: PathValidator,
): { readonly executable: ExecutablePath; readonly args: readonly string[] } {
  if (envOverrides === undefined) return { executable, args };
  const entries = Object.entries(envOverrides);
  if (entries.length === 0) return { executable, args };
  const envBinary = resolveExecutable("env");
  if (envBinary === null || validatePath === undefined) {
    return { executable, args };
  }
  const envExecutable = validatePath(envBinary);
  return {
    executable: envExecutable,
    args: [
      ...entries.map(([key, value]) => `${key}=${value}`),
      executable,
      ...args,
    ],
  };
}

export function runInspectProgram(
  programs: ProgramsCapability,
  executable: ExecutablePath,
  args: readonly string[],
  envOverrides?: Readonly<Record<string, string>>,
  validatePath?: PathValidator,
  input?: Uint8Array,
): Promise<ProgramResult> {
  const resolved = resolveEnvCommand(
    executable,
    args,
    envOverrides,
    validatePath,
  );
  return programs.inspect({
    executable: resolved.executable,
    args: resolved.args,
    ...(input === undefined ? {} : { input }),
    timeoutMilliseconds: defaultTimeoutMilliseconds,
    outputLimitBytes: defaultOutputLimitBytes,
    shutdownMilliseconds: defaultShutdownMilliseconds,
  });
}

export function runDomainProgram<Effect extends string>(
  programs: ProgramsCapability,
  recorded: RecordedEffect<Effect>,
  executable: ExecutablePath,
  args: readonly string[],
  envOverrides?: Readonly<Record<string, string>>,
  validatePath?: PathValidator,
  timeoutMilliseconds: number = defaultTimeoutMilliseconds,
  input?: Uint8Array,
  outputLimitBytes: number = defaultOutputLimitBytes,
): Promise<ProgramResult> {
  const resolved = resolveEnvCommand(
    executable,
    args,
    envOverrides,
    validatePath,
  );
  return programs.domain(recorded).start({
    executable: resolved.executable,
    args: resolved.args,
    ...(input === undefined ? {} : { input }),
    timeoutMilliseconds,
    outputLimitBytes,
    shutdownMilliseconds: defaultShutdownMilliseconds,
  });
}
