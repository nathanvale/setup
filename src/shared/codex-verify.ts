import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import type { OwnedKeyFileSpec, Profile } from "../install/rules.ts";
import { expandHomePath } from "../install/rules.ts";
import { readCodexPlugin } from "./codex-app-server.ts";
import type { OwnedKeyValidationError } from "./owned-keys.ts";
import { loadOwnedKeySpecs } from "./owned-keys.ts";
import type { LinkedHarnessDestination } from "./pointers.ts";
import {
  findLinkedPathInHome,
  isConflictingFileDestination,
} from "./pointers.ts";
import type { PathValidator } from "./programs.ts";
import { resolveExecutable, runInspectProgram } from "./programs.ts";

export const codexConfigManifestSource = "owned-key/codex-config.json";
const reviewedPluginsSource = "reviewed-plugin.json";

export type ReviewedPluginPins = Readonly<Record<string, string>>;

export type PluginVerification =
  | { readonly ok: true; readonly commit: string }
  | { readonly ok: false; readonly reason: string };

const commitShaPattern = /^[0-9a-f]{40}$/;

function isMissingError(error: unknown): boolean {
  const code: unknown = Reflect.get(Object(error), "code");
  return code === "ENOENT" || code === "ENOTDIR";
}

function lstatOrNull(filePath: string) {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

export function resolveCodexHome(home: string): string {
  const envHome = process.env.CODEX_HOME;
  if (typeof envHome === "string" && envHome.length > 0) {
    return envHome;
  }
  return join(home, ".codex");
}

function resolveCodexConfigPath(spec: OwnedKeyFileSpec, home: string): string {
  const envHome = process.env.CODEX_HOME;
  if (typeof envHome === "string" && envHome.length > 0) {
    return join(envHome, "config.toml");
  }
  return expandHomePath(spec.file, home);
}

export function loadCodexConfigSpec(
  repoRoot: string,
  profile: Profile,
):
  | { readonly ok: true; readonly spec: OwnedKeyFileSpec | null }
  | {
      readonly ok: false;
      readonly errors: readonly OwnedKeyValidationError[];
    } {
  if (profile === "shell") return { ok: true, spec: null };
  const loaded = loadOwnedKeySpecs(repoRoot, [
    { harness: "codex", source: codexConfigManifestSource },
  ]);
  if (!loaded.ok) return loaded;
  return { ok: true, spec: loaded.specs[0] ?? null };
}

export function loadReviewedPlugins(
  repoRoot: string,
  profile: Profile,
):
  | { readonly ok: true; readonly pins: ReviewedPluginPins }
  | {
      readonly ok: false;
      readonly errors: readonly OwnedKeyValidationError[];
    } {
  if (profile === "shell") return { ok: true, pins: {} };
  const fullPath = join(repoRoot, reviewedPluginsSource);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(fullPath, "utf8"));
  } catch {
    return {
      ok: false,
      errors: [
        {
          source: reviewedPluginsSource,
          reason: "Reviewed plugins file is missing or not valid JSON.",
        },
      ],
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      ok: false,
      errors: [
        {
          source: reviewedPluginsSource,
          reason: "Reviewed plugins file must contain a JSON object.",
        },
      ],
    };
  }
  const pins: Record<string, string> = {};
  const errors: OwnedKeyValidationError[] = [];
  for (const [pluginKey, commit] of Object.entries(parsed)) {
    const parts = pluginKey.split("@");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      errors.push({
        source: reviewedPluginsSource,
        reason: `Reviewed plugin key must be <plugin>@<marketplace>: ${pluginKey}`,
      });
      continue;
    }
    if (typeof commit !== "string" || !commitShaPattern.test(commit)) {
      errors.push({
        source: reviewedPluginsSource,
        reason: `Reviewed plugin commit must be a 40-character lowercase hex SHA (${pluginKey}).`,
      });
      continue;
    }
    pins[pluginKey] = commit;
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, pins };
}

function findLinkedPathOutsideHome(
  codexHome: string,
  configPath: string,
): string | null {
  const homeStat = lstatOrNull(codexHome);
  if (homeStat?.isSymbolicLink()) return codexHome;
  const configStat = lstatOrNull(configPath);
  if (configStat?.isSymbolicLink()) return configPath;
  return null;
}

export function findLinkedCodexDestination(
  spec: OwnedKeyFileSpec | null,
  home: string,
): readonly LinkedHarnessDestination[] {
  if (spec === null) return [];
  const configPath = resolveCodexConfigPath(spec, home);
  const linked =
    findLinkedPathInHome(configPath, home) ??
    findLinkedPathOutsideHome(resolveCodexHome(home), configPath);
  if (linked === null) return [];
  return [{ harness: "codex", destination: spec.file, linkedPath: linked }];
}

export function findConflictingCodexDestination(
  spec: OwnedKeyFileSpec | null,
  home: string,
): readonly string[] {
  if (spec === null) return [];
  const configPath = resolveCodexConfigPath(spec, home);
  if (isConflictingFileDestination(configPath, home)) {
    return [configPath];
  }
  return [];
}

function hasSymlinkSegment(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel.startsWith("..")) return false;
  let current = root;
  if (lstatOrNull(current)?.isSymbolicLink()) return true;
  if (rel === "") return false;
  for (const segment of rel.split(sep).filter((part) => part.length > 0)) {
    current = join(current, segment);
    const stat = lstatOrNull(current);
    if (stat === null) return false;
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

function verifyClonePathInsideMarketplaces(
  codexHome: string,
  sourcePath: string,
):
  | { readonly ok: true; readonly realClonePath: string }
  | { readonly ok: false; readonly reason: string } {
  if (!isAbsolute(sourcePath)) {
    return {
      ok: false,
      reason: `Refused marketplace clone path: not absolute (${sourcePath}).`,
    };
  }
  const marketplacesRoot = join(codexHome, ".tmp", "marketplaces");
  const relToMarketplaces = relative(marketplacesRoot, sourcePath);
  if (
    relToMarketplaces === "" ||
    relToMarketplaces.startsWith("..") ||
    isAbsolute(relToMarketplaces)
  ) {
    return {
      ok: false,
      reason: `Refused marketplace clone path: ${sourcePath} is outside ${marketplacesRoot}.`,
    };
  }
  if (hasSymlinkSegment(codexHome, marketplacesRoot)) {
    return {
      ok: false,
      reason: `Refused marketplace root: symlink detected under ${codexHome}.`,
    };
  }
  const rootStat = lstatOrNull(marketplacesRoot);
  if (rootStat === null || !rootStat.isDirectory()) {
    return {
      ok: false,
      reason: `Refused marketplace root: missing folder (${marketplacesRoot}).`,
    };
  }
  if (hasSymlinkSegment(codexHome, sourcePath)) {
    return {
      ok: false,
      reason: `Refused marketplace clone path: symlink detected (${sourcePath}).`,
    };
  }
  const cloneStat = lstatOrNull(sourcePath);
  if (cloneStat === null) {
    return {
      ok: false,
      reason: `Refused marketplace clone path: missing folder (${sourcePath}).`,
    };
  }
  if (cloneStat.isSymbolicLink() || !cloneStat.isDirectory()) {
    return {
      ok: false,
      reason: `Refused marketplace clone path: not a real directory (${sourcePath}).`,
    };
  }
  const realRoot = realpathSync(marketplacesRoot);
  const realClone = realpathSync(sourcePath);
  if (!realClone.startsWith(`${realRoot}${sep}`)) {
    return {
      ok: false,
      reason: `Refused marketplace clone path: ${sourcePath} resolves outside ${realRoot}.`,
    };
  }
  return { ok: true, realClonePath: realClone };
}

async function verifyGitCloneCommit(params: {
  readonly programs: ProgramsCapability;
  readonly gitPath: string;
  readonly realClonePath: string;
  readonly expectedCommit: string;
  readonly validatePath: PathValidator;
}): Promise<PluginVerification> {
  const revParse = await runInspectProgram(
    params.programs,
    params.validatePath(params.gitPath),
    ["-C", params.realClonePath, "rev-parse", "HEAD"],
    undefined,
    params.validatePath,
  );
  if (revParse.exitCode !== 0) {
    return {
      ok: false,
      reason: `Failed to read git commit for ${params.realClonePath}: ${revParse.stderr.trim()}`,
    };
  }
  const actualCommit = revParse.stdout.trim();
  if (actualCommit !== params.expectedCommit) {
    return {
      ok: false,
      reason: `Commit mismatch: expected ${params.expectedCommit}, actual ${actualCommit}.`,
    };
  }
  const status = await runInspectProgram(
    params.programs,
    params.validatePath(params.gitPath),
    ["-C", params.realClonePath, "status", "--porcelain"],
    undefined,
    params.validatePath,
  );
  if (status.exitCode !== 0) {
    return {
      ok: false,
      reason: `Failed to check git status for ${params.realClonePath}: ${status.stderr.trim()}`,
    };
  }
  if (status.stdout.trim().length > 0) {
    return {
      ok: false,
      reason: `Marketplace clone is dirty (${params.realClonePath}).`,
    };
  }
  return { ok: true, commit: actualCommit };
}

export async function verifyReviewedPlugin(params: {
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly pluginKey: string;
  readonly expectedCommit: string;
  readonly validatePath: PathValidator;
}): Promise<PluginVerification> {
  const [pluginName, marketplaceName] = params.pluginKey.split("@");
  if (!pluginName || !marketplaceName) {
    return {
      ok: false,
      reason: `Invalid reviewed plugin key: ${params.pluginKey}`,
    };
  }
  const marketplacePath = join(
    params.codexHome,
    ".tmp",
    "marketplaces",
    marketplaceName,
  );
  const pluginRead = await readCodexPlugin({
    programs: params.programs,
    codexPath: params.codexPath,
    codexHome: params.codexHome,
    pluginName,
    marketplacePath,
    validatePath: params.validatePath,
  });
  if (!pluginRead.ok) {
    return { ok: false, reason: pluginRead.error };
  }
  if (pluginRead.sourceType !== "local") {
    return {
      ok: false,
      reason: `Refused plugin source type ${pluginRead.sourceType} (expected local).`,
    };
  }
  const pathCheck = verifyClonePathInsideMarketplaces(
    params.codexHome,
    pluginRead.sourcePath,
  );
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.reason };
  }
  const gitPath = resolveExecutable("git");
  if (gitPath === null) {
    return { ok: false, reason: "git is not available on PATH." };
  }
  return verifyGitCloneCommit({
    programs: params.programs,
    gitPath,
    realClonePath: pathCheck.realClonePath,
    expectedCommit: params.expectedCommit,
    validatePath: params.validatePath,
  });
}
