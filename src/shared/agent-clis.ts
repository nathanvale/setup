import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import type { BackupCandidate } from "./backup.ts";
import {
  applyAtomicSymlink,
  inspectLinkStatus,
  isMissingError,
} from "./filesystem.ts";
import { findLinkedPathInHome, writeAtomicFile } from "./pointers.ts";
import type { PathValidator } from "./programs.ts";
import {
  isConfirmedProgramResult,
  programTimedOut,
  runDomainProgram,
  runInspectProgram,
} from "./programs.ts";

export const agentCliTools = [
  { tool: "aqua:anthropics/claude-code", binary: "claude" },
  { tool: "aqua:openai/codex", binary: "codex" },
  { tool: "aqua:google-antigravity/antigravity-cli", binary: "agy" },
] as const;

export type AgentCliToolSpec = (typeof agentCliTools)[number];

export type PinnedToolEntry = {
  readonly tool: AgentCliToolSpec["tool"];
  readonly binary: AgentCliToolSpec["binary"];
  readonly version: string;
};

export type AgentCliPinValidation =
  | { readonly ok: true; readonly entries: readonly PinnedToolEntry[] }
  | {
      readonly ok: false;
      readonly missingTools: readonly string[];
      readonly reason: string;
    };

export type AgentCliStatePathValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly linkedPath: string;
      readonly reason: string;
    };

export function parsePinnedVersion(raw: string, tool: string): string | null {
  const escaped = tool.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^"${escaped}"\\s*=\\s*"([^"]+)"\\s*$`, "m").exec(
    raw,
  );
  const version = match?.[1];
  return version !== undefined && version.length > 0 ? version : null;
}

export function validatePinnedAgentCliTools(
  repoRoot: string,
): AgentCliPinValidation {
  const sourcePath = join(repoRoot, "config", "mise", "source.toml");
  let raw: string;
  try {
    raw = readFileSync(sourcePath, "utf8");
  } catch {
    return {
      ok: false,
      missingTools: agentCliTools.map((entry) => entry.tool),
      reason: "Could not read config/mise/source.toml.",
    };
  }
  const entries: PinnedToolEntry[] = [];
  const missingTools: string[] = [];
  for (const spec of agentCliTools) {
    const version = parsePinnedVersion(raw, spec.tool);
    if (version === null) {
      missingTools.push(spec.tool);
    } else {
      entries.push({ tool: spec.tool, binary: spec.binary, version });
    }
  }
  if (missingTools.length > 0) {
    return {
      ok: false,
      missingTools,
      reason: `Missing pinned version(s) in config/mise/source.toml: ${missingTools.join(", ")}.`,
    };
  }
  return { ok: true, entries };
}

function pinnedAgentCliSpecs(
  entries: readonly PinnedToolEntry[],
): readonly string[] {
  return entries.map((entry) => `${entry.tool}@${entry.version}`);
}

export function agentClisConfigPath(home: string): string {
  return join(home, ".local", "state", "setup", "agent-clis.toml");
}

export function agentCliLinkPath(home: string, binary: string): string {
  return join(home, ".local", "bin", binary);
}

export function validateAgentCliStatePaths(
  home: string,
): AgentCliStatePathValidation {
  const configPath = agentClisConfigPath(home);
  const linkedConfigPath = findLinkedPathInHome(configPath, home);
  if (linkedConfigPath !== null) {
    return { ok: false, linkedPath: linkedConfigPath, reason: "symlink" };
  }
  const localBinPath = join(home, ".local", "bin");
  const linkedBinPath = findLinkedPathInHome(localBinPath, home);
  if (linkedBinPath !== null) {
    return { ok: false, linkedPath: linkedBinPath, reason: "symlink" };
  }
  try {
    const stat = lstatSync(configPath);
    if (!stat.isFile()) {
      return {
        ok: false,
        linkedPath: configPath,
        reason: "not a regular file",
      };
    }
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
  try {
    const stat = lstatSync(localBinPath);
    if (!stat.isDirectory()) {
      return { ok: false, linkedPath: localBinPath, reason: "not a directory" };
    }
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
  return { ok: true };
}

export function agentClisMiseEnv(
  home: string,
  extra?: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  const dataDir = join(home, ".local", "share", "mise");
  return {
    MISE_GLOBAL_CONFIG_FILE: agentClisConfigPath(home),
    MISE_DATA_DIR: dataDir,
    MISE_INSTALLS_DIR: join(dataDir, "installs"),
    MISE_SHIMS_DIR: join(dataDir, "shims"),
    ...extra,
  };
}

export async function withMiseScratchEnv<T>(
  prefix: string,
  run: (scratchEnv: Readonly<Record<string, string>>) => Promise<T>,
): Promise<T> {
  const miseScratch = mkdtempSync(join(tmpdir(), prefix));
  const miseStateDir = join(miseScratch, "state");
  const miseCacheDir = join(miseScratch, "cache");
  mkdirSync(miseStateDir, { recursive: true });
  mkdirSync(miseCacheDir, { recursive: true });
  try {
    return await run({
      MISE_STATE_DIR: miseStateDir,
      MISE_CACHE_DIR: miseCacheDir,
    });
  } finally {
    rmSync(miseScratch, { recursive: true, force: true });
  }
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

export function readExistingRegularFile(filePath: string): string | null {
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

export function resolveBinaryInInstallDir(
  installDir: string,
  binary: string,
): string | null {
  for (const candidate of [
    join(installDir, "bin", binary),
    join(installDir, binary),
  ]) {
    try {
      const stat = statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch (error) {
      if (!isMissingError(error)) throw error;
    }
  }
  return null;
}

export type AgentCliBinaryLink = {
  readonly destination: string;
  readonly source: string;
};

export type AgentCliBackupCandidate = {
  readonly destination: string;
  readonly templateDestination: string;
  readonly tool: AgentCliToolSpec["tool"];
  readonly homeRelativePath: string;
};

export function findConflictingAgentCliLinks(home: string): {
  readonly regularFiles: readonly AgentCliBackupCandidate[];
  readonly nonRegularPaths: readonly string[];
} {
  const regularFiles: AgentCliBackupCandidate[] = [];
  const nonRegularPaths: string[] = [];
  for (const spec of agentCliTools) {
    const destination = agentCliLinkPath(home, spec.binary);
    const templateDestination = `~/.local/bin/${spec.binary}`;
    try {
      const stat = lstatSync(destination);
      if (stat.isSymbolicLink()) continue;
      if (stat.isFile()) {
        regularFiles.push({
          destination,
          templateDestination,
          tool: spec.tool,
          homeRelativePath: join(".local", "bin", spec.binary),
        });
      } else {
        nonRegularPaths.push(templateDestination);
      }
    } catch (error) {
      if (!isMissingError(error)) throw error;
    }
  }
  return { regularFiles, nonRegularPaths };
}

export function resolveAgentCliBackupCandidates(
  candidates: readonly AgentCliBackupCandidate[],
  links: readonly AgentCliBinaryLink[],
): readonly BackupCandidate[] {
  const sourceByDestination = new Map(
    links.map((link) => [link.destination, link.source]),
  );
  return candidates.map((candidate) => {
    const expectedSource = sourceByDestination.get(candidate.destination);
    if (expectedSource === undefined) {
      throw new Error(
        `Missing resolved link target for agent CLI backup destination: ${candidate.destination}`,
      );
    }
    return {
      destination: candidate.destination,
      templateDestination: candidate.templateDestination,
      source: candidate.tool,
      expectedSource,
      homeRelativePath: candidate.homeRelativePath,
    };
  });
}

export async function applyAgentCliLinks(
  links: readonly AgentCliBinaryLink[],
): Promise<void> {
  for (const link of links) {
    await applyAtomicSymlink(link.destination, link.source);
  }
}

export function allAgentCliLinksInPlace(
  links: readonly AgentCliBinaryLink[],
): boolean {
  return links.every(
    (link) => inspectLinkStatus(link.destination, link.source) === "in-place",
  );
}

type MiseToolsOutcome = {
  readonly confirmed: boolean;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly binaryLinks: readonly AgentCliBinaryLink[];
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
    binaryLinks: [],
  };
}

async function resolvePinnedAgentCliLinks(params: {
  readonly programs: ProgramsCapability;
  readonly home: string;
  readonly misePath: string;
  readonly miseEnv: Readonly<Record<string, string>>;
  readonly entries: readonly PinnedToolEntry[];
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
}): Promise<MiseToolsOutcome> {
  const validatedMise = params.validatePath(params.misePath);
  const binaryLinks: AgentCliBinaryLink[] = [];
  for (const entry of params.entries) {
    const whereResult = await runInspectProgram(
      params.programs,
      validatedMise,
      ["where", `${entry.tool}@${entry.version}`],
      params.miseEnv,
      params.validatePath,
    );
    const confirmed = isConfirmedProgramResult(
      whereResult,
      params.signal.aborted,
    );
    if (!confirmed || whereResult.exitCode !== 0) {
      return {
        confirmed,
        exitCode: whereResult.exitCode,
        timedOut: programTimedOut(whereResult),
        binaryLinks: [],
      };
    }
    const installDir = whereResult.stdout.trim();
    if (installDir.length === 0) {
      return { confirmed: true, exitCode: 1, timedOut: false, binaryLinks: [] };
    }
    const binaryPath = resolveBinaryInInstallDir(installDir, entry.binary);
    if (binaryPath === null) {
      return { confirmed: true, exitCode: 1, timedOut: false, binaryLinks: [] };
    }
    binaryLinks.push({
      destination: agentCliLinkPath(params.home, entry.binary),
      source: binaryPath,
    });
  }
  return { confirmed: true, exitCode: 0, timedOut: false, binaryLinks };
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

  const pins = validatePinnedAgentCliTools(params.repoRoot);
  if (!pins.ok) {
    return { confirmed: true, exitCode: 1, timedOut: false, binaryLinks: [] };
  }
  await ensureAgentClisConfig(params.home, pins.entries);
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

  const installOutcome = await runSingleMiseCommand({
    programs: params.programs,
    recorded: params.recorded,
    misePath: params.misePath,
    args: ["install", ...pinnedAgentCliSpecs(pins.entries)],
    env: miseEnv,
    validatePath: params.validatePath,
    signal: params.signal,
    timeoutMilliseconds: params.timeoutMilliseconds,
  });
  if (!installOutcome.confirmed || installOutcome.exitCode !== 0) {
    return installOutcome;
  }

  return resolvePinnedAgentCliLinks({
    programs: params.programs,
    home: params.home,
    misePath: params.misePath,
    miseEnv,
    entries: pins.entries,
    validatePath: params.validatePath,
    signal: params.signal,
  });
}
