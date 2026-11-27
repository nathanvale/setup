import { lstatSync, readFileSync } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import { isMissingError } from "./filesystem.ts";
import { findLinkedPathInHome, writeAtomicFile } from "./pointers.ts";
import type { PathValidator } from "./programs.ts";
import {
  isConfirmedProgramResult,
  programTimedOut,
  runDomainProgram,
} from "./programs.ts";

const agentCliToolNames = [
  "aqua:anthropics/claude-code",
  "aqua:openai/codex",
  "aqua:google-antigravity/antigravity-cli",
] as const;

type PinnedToolEntry = {
  readonly tool: (typeof agentCliToolNames)[number];
  readonly version: string;
};

function readPinnedAgentCliTools(repoRoot: string): readonly PinnedToolEntry[] {
  const sourcePath = join(repoRoot, "config", "mise", "source.toml");
  const raw = readFileSync(sourcePath, "utf8");
  const entries: PinnedToolEntry[] = [];
  for (const tool of agentCliToolNames) {
    const escaped = tool.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`^"${escaped}"\\s*=\\s*"([^"]+)"\\s*$`, "m").exec(
      raw,
    );
    const version = match?.[1];
    if (version === undefined || version.length === 0) {
      throw new Error(
        `Missing pinned version for "${tool}" in config/mise/source.toml.`,
      );
    }
    entries.push({ tool, version });
  }
  return entries;
}

function pinnedAgentCliSpecs(
  entries: readonly PinnedToolEntry[],
): readonly string[] {
  return entries.map((entry) => `${entry.tool}@${entry.version}`);
}

function agentClisConfigPath(home: string): string {
  return join(home, ".local", "state", "setup", "agent-clis.toml");
}

function agentClisMiseEnv(home: string): Readonly<Record<string, string>> {
  const dataDir = join(home, ".local", "share", "mise");
  return {
    MISE_GLOBAL_CONFIG_FILE: agentClisConfigPath(home),
    MISE_DATA_DIR: dataDir,
    MISE_INSTALLS_DIR: join(dataDir, "installs"),
    MISE_SHIMS_DIR: join(dataDir, "shims"),
  };
}

function renderAgentClisConfig(entries: readonly PinnedToolEntry[]): string {
  const toolLines = entries.map(
    (entry) => `"${entry.tool}" = "${entry.version}"`,
  );
  return [
    "[tools]",
    ...toolLines,
    "",
    "[settings]",
    "lockfile = true",
    "not_found_auto_install = false",
    "not_found_system_fallback = false",
    "",
  ].join("\n");
}

function readExistingRegularFile(filePath: string): string | null {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile()) return null;
    return readFileSync(filePath, "utf8");
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  try {
    lstatSync(dirPath);
    return;
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
  await mkdir(dirPath, { mode: 0o700 });
  await chmod(dirPath, 0o700);
}

async function ensureAgentClisConfig(
  home: string,
  entries: readonly PinnedToolEntry[],
): Promise<string> {
  const configPath = agentClisConfigPath(home);
  const linkedPath = findLinkedPathInHome(configPath, home);
  if (linkedPath !== null) {
    throw new Error(
      `Refused to write agent CLI mise config through link: ${linkedPath}`,
    );
  }
  await ensurePrivateDir(join(home, ".local"));
  await ensurePrivateDir(join(home, ".local", "state"));
  await ensurePrivateDir(join(home, ".local", "state", "setup"));
  const expected = renderAgentClisConfig(entries);
  const existing = readExistingRegularFile(configPath);
  if (existing !== expected) {
    await writeAtomicFile(configPath, expected);
  }
  return configPath;
}

type MiseToolsOutcome = {
  readonly confirmed: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
};

async function runSingleMiseCommand<Effect extends string>(params: {
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly misePath: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly timeoutMilliseconds: number;
}): Promise<MiseToolsOutcome> {
  const result = await runDomainProgram(
    params.programs,
    params.recorded,
    params.validatePath(params.misePath),
    params.args,
    params.env,
    params.env === undefined ? undefined : params.validatePath,
    params.timeoutMilliseconds,
  );
  return {
    confirmed: isConfirmedProgramResult(result, params.signal.aborted),
    exitCode: result.exitCode,
    timedOut: programTimedOut(result),
  };
}

export async function runMiseToolsInstall<Effect extends string>(params: {
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly home: string;
  readonly repoRoot: string;
  readonly misePath: string;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly timeoutMilliseconds: number;
}): Promise<MiseToolsOutcome> {
  const repoInstall = await runSingleMiseCommand({
    programs: params.programs,
    recorded: params.recorded,
    misePath: params.misePath,
    args: ["-C", params.repoRoot, "install"],
    validatePath: params.validatePath,
    signal: params.signal,
    timeoutMilliseconds: params.timeoutMilliseconds,
  });
  if (!repoInstall.confirmed || repoInstall.exitCode !== 0) {
    return repoInstall;
  }

  const pinnedEntries = readPinnedAgentCliTools(params.repoRoot);
  await ensureAgentClisConfig(params.home, pinnedEntries);
  const miseEnv = agentClisMiseEnv(params.home);
  const lockOutcome = await runSingleMiseCommand({
    programs: params.programs,
    recorded: params.recorded,
    misePath: params.misePath,
    args: ["lock", "--global"],
    env: miseEnv,
    validatePath: params.validatePath,
    signal: params.signal,
    timeoutMilliseconds: params.timeoutMilliseconds,
  });
  if (!lockOutcome.confirmed || lockOutcome.exitCode !== 0) {
    return lockOutcome;
  }

  return runSingleMiseCommand({
    programs: params.programs,
    recorded: params.recorded,
    misePath: params.misePath,
    args: ["install", ...pinnedAgentCliSpecs(pinnedEntries)],
    env: miseEnv,
    validatePath: params.validatePath,
    signal: params.signal,
    timeoutMilliseconds: params.timeoutMilliseconds,
  });
}
