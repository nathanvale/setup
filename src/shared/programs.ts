import type {
  ProgramRequest,
  ProgramResult,
  ProgramsCapability,
  RecordedEffect,
} from "agent-cli-kernel";
import { programDetails } from "agent-cli-kernel/addons/programs";

export type ExecutablePath = ProgramRequest["executable"];
export type PathValidator = (value: string) => ExecutablePath;
type EnvOverrides = Readonly<Record<string, string | undefined>>;

const repositoryLocation: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
];

const gitHardening: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_NO_LAZY_FETCH: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_NO_REPLACE_OBJECTS: "1",
};

export const gitProgramEnvOverrides: EnvOverrides = {
  ...Object.fromEntries(repositoryLocation.map((name) => [name, undefined])),
  ...gitHardening,
};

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

type EnvCommandResolution =
  | {
      readonly ok: true;
      readonly executable: ExecutablePath;
      readonly args: readonly string[];
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

function unavailableEnvCommandResult(reason: string): ProgramResult {
  return {
    stdout: "",
    stderr: reason,
    exitCode: null,
    terminationConfirmed: false,
    outputTruncated: false,
  };
}

export function resolveEnvCommand(
  executable: ExecutablePath,
  args: readonly string[],
  envOverrides: EnvOverrides | undefined,
  validatePath?: PathValidator,
): EnvCommandResolution {
  if (envOverrides === undefined) return { ok: true, executable, args };
  const entries = Object.entries(envOverrides);
  if (entries.length === 0) return { ok: true, executable, args };
  if (validatePath === undefined) {
    return {
      ok: false,
      reason: "cannot apply environment overrides without a path validator",
    };
  }
  const envBinary = resolveExecutable("env");
  if (envBinary === null) {
    return {
      ok: false,
      reason: "cannot apply environment overrides because env is not on PATH",
    };
  }
  const envExecutable = validatePath(envBinary);
  const unsetArgs: string[] = [];
  const setArgs: string[] = [];
  for (const [key, value] of entries) {
    if (value === undefined) {
      unsetArgs.push("-u", key);
    } else {
      setArgs.push(`${key}=${value}`);
    }
  }
  return {
    ok: true,
    executable: envExecutable,
    args: [...unsetArgs, ...setArgs, executable, ...args],
  };
}

export function runInspectProgram(
  programs: ProgramsCapability,
  executable: ExecutablePath,
  args: readonly string[],
  envOverrides?: EnvOverrides,
  validatePath?: PathValidator,
  timeoutMilliseconds: number = defaultTimeoutMilliseconds,
): Promise<ProgramResult> {
  const resolved = resolveEnvCommand(
    executable,
    args,
    envOverrides,
    validatePath,
  );
  if (!resolved.ok) {
    return Promise.resolve(unavailableEnvCommandResult(resolved.reason));
  }
  return programs.inspect({
    executable: resolved.executable,
    args: resolved.args,
    timeoutMilliseconds,
    outputLimitBytes: defaultOutputLimitBytes,
    shutdownMilliseconds: defaultShutdownMilliseconds,
  });
}

export function runDomainProgram<Effect extends string>(
  programs: ProgramsCapability,
  recorded: RecordedEffect<Effect>,
  executable: ExecutablePath,
  args: readonly string[],
  envOverrides?: EnvOverrides,
  validatePath?: PathValidator,
  timeoutMilliseconds: number = defaultTimeoutMilliseconds,
  outputLimitBytes: number = defaultOutputLimitBytes,
): Promise<ProgramResult> {
  const resolved = resolveEnvCommand(
    executable,
    args,
    envOverrides,
    validatePath,
  );
  if (!resolved.ok) {
    return Promise.resolve(unavailableEnvCommandResult(resolved.reason));
  }
  return programs.domain(recorded).start({
    executable: resolved.executable,
    args: resolved.args,
    timeoutMilliseconds,
    outputLimitBytes,
    shutdownMilliseconds: defaultShutdownMilliseconds,
  });
}
