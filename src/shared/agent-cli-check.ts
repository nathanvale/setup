import { join } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import type { CheckItemStatus } from "../install/rules.ts";
import {
  type AgentCliToolSpec,
  agentCliLinkPath,
  agentClisConfigPath,
  agentClisInstallsDir,
  agentClisMiseEnv,
  agentCliTools,
  type PinnedToolEntry,
  parsePinnedVersion,
  readExistingRegularFile,
  resolveBinaryInInstallDir,
  validatePinnedAgentCliTools,
} from "./agent-clis.ts";
import { inspectLinkStatus } from "./filesystem.ts";
import { withMiseScratchEnv } from "./mise-env.ts";
import { findLinkedPathInHome } from "./pointers.ts";
import type { PathValidator } from "./programs.ts";
import { runInspectProgram } from "./programs.ts";

export type AgentCliCheckResult = {
  readonly tool: AgentCliToolSpec["tool"];
  readonly binary: AgentCliToolSpec["binary"];
  readonly expectedVersion: string | null;
  readonly installedVersion: string | null;
  readonly linkPath: string;
  readonly status: CheckItemStatus;
};

function findInstalledVersions(
  parsed: object,
  tool: string,
): readonly string[] {
  const rawEntries: unknown = Reflect.get(parsed, tool);
  if (!Array.isArray(rawEntries)) return [];
  const versions: string[] = [];
  for (const item of rawEntries) {
    const entry: unknown = item;
    if (typeof entry !== "object" || entry === null) continue;
    if (Reflect.get(entry, "installed") !== true) continue;
    const version: unknown = Reflect.get(entry, "version");
    if (typeof version === "string" && version.length > 0) {
      versions.push(version);
    }
  }
  return versions;
}

function parseMiseListJson(stdout: string): object | null {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function uniformAgentCliStatus(
  entries: readonly PinnedToolEntry[],
  status: CheckItemStatus,
): readonly AgentCliCheckResult[] {
  return entries.map((entry) => ({
    tool: entry.tool,
    binary: entry.binary,
    expectedVersion: entry.version,
    installedVersion: null,
    linkPath: `~/.local/bin/${entry.binary}`,
    status,
  }));
}

async function inspectSingleAgentCli(params: {
  readonly programs: ProgramsCapability;
  readonly home: string;
  readonly validatedMise: ReturnType<PathValidator>;
  readonly miseEnv: Readonly<Record<string, string>>;
  readonly validatePath: PathValidator;
  readonly parsedList: object | null;
  readonly configRaw: string;
  readonly entry: PinnedToolEntry;
}): Promise<AgentCliCheckResult> {
  const { entry } = params;
  const linkPath = `~/.local/bin/${entry.binary}`;
  if (params.parsedList === null) {
    return {
      tool: entry.tool,
      binary: entry.binary,
      expectedVersion: entry.version,
      installedVersion: null,
      linkPath,
      status: "different",
    };
  }

  const installedVersions = findInstalledVersions(
    params.parsedList,
    entry.tool,
  );
  const hasPinnedInstall = installedVersions.includes(entry.version);
  const installedVersion = hasPinnedInstall
    ? entry.version
    : (installedVersions[0] ?? null);
  if (!hasPinnedInstall) {
    return {
      tool: entry.tool,
      binary: entry.binary,
      expectedVersion: entry.version,
      installedVersion,
      linkPath,
      status: installedVersion === null ? "missing" : "different",
    };
  }

  if (parsePinnedVersion(params.configRaw, entry.tool) !== entry.version) {
    return {
      tool: entry.tool,
      binary: entry.binary,
      expectedVersion: entry.version,
      installedVersion,
      linkPath,
      status: "different",
    };
  }

  const whereResult = await runInspectProgram(
    params.programs,
    params.validatedMise,
    ["where", `${entry.tool}@${entry.version}`],
    params.miseEnv,
    params.validatePath,
  );
  const installDir =
    whereResult.exitCode === 0 ? whereResult.stdout.trim() : "";
  const binaryPath =
    installDir.length > 0
      ? resolveBinaryInInstallDir(installDir, entry.binary)
      : null;
  if (binaryPath === null) {
    return {
      tool: entry.tool,
      binary: entry.binary,
      expectedVersion: entry.version,
      installedVersion,
      linkPath,
      status: "missing",
    };
  }

  return {
    tool: entry.tool,
    binary: entry.binary,
    expectedVersion: entry.version,
    installedVersion,
    linkPath,
    status: inspectLinkStatus(
      agentCliLinkPath(params.home, entry.binary),
      binaryPath,
    ),
  };
}

export async function inspectAgentClis(params: {
  readonly programs: ProgramsCapability;
  readonly home: string;
  readonly repoRoot: string;
  readonly misePath: string | null;
  readonly validatePath: PathValidator;
}): Promise<readonly AgentCliCheckResult[]> {
  const pins = validatePinnedAgentCliTools(params.repoRoot);
  if (!pins.ok) {
    return agentCliTools.map((spec) => ({
      tool: spec.tool,
      binary: spec.binary,
      expectedVersion: null,
      installedVersion: null,
      linkPath: `~/.local/bin/${spec.binary}`,
      status: pins.missingTools.includes(spec.tool) ? "missing" : "different",
    }));
  }

  const configPath = agentClisConfigPath(params.home);
  if (
    findLinkedPathInHome(configPath, params.home) !== null ||
    findLinkedPathInHome(join(params.home, ".local", "bin"), params.home) !==
      null
  ) {
    return uniformAgentCliStatus(pins.entries, "linked");
  }

  const configRaw = readExistingRegularFile(configPath);
  if (configRaw === null || params.misePath === null) {
    return uniformAgentCliStatus(pins.entries, "missing");
  }

  const misePath = params.misePath;
  const installsDir = agentClisInstallsDir(params.home);
  const pluginsDir = join(params.home, ".local", "share", "mise", "plugins");
  return withMiseScratchEnv(
    { prefix: "setup-agent-clis-check-", installsDir, pluginsDir },
    async (scratchEnv) => {
      const miseEnv = agentClisMiseEnv(params.home, scratchEnv);
      const validatedMise = params.validatePath(misePath);
      const listResult = await runInspectProgram(
        params.programs,
        validatedMise,
        ["ls", "--json"],
        miseEnv,
        params.validatePath,
      );
      const parsedList =
        listResult.exitCode === 0 ? parseMiseListJson(listResult.stdout) : null;

      const results: AgentCliCheckResult[] = [];
      for (const entry of pins.entries) {
        results.push(
          await inspectSingleAgentCli({
            programs: params.programs,
            home: params.home,
            validatedMise,
            miseEnv,
            validatePath: params.validatePath,
            parsedList,
            configRaw,
            entry,
          }),
        );
      }
      return results;
    },
  );
}
