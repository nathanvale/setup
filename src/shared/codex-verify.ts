import { readFileSync } from "node:fs";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import type { OwnedKeyFileSpec, Profile } from "../install/rules.ts";
import { expandHomePath } from "../install/rules.ts";
import type { CodexHookEntry } from "./codex-app-server.ts";
import { listCodexMarketplaces, readCodexPlugin } from "./codex-app-server.ts";
import {
  gitNoOptionalLocksEnv,
  verifyInstalledPluginCopy,
} from "./codex-installed-copy.ts";
import {
  describeVerificationError,
  lstatOrNull,
  verifyConfinedDirectory,
  verifyConfinedFile,
} from "./codex-path-confinement.ts";
import type { CodexReadOnlySnapshot } from "./codex-snapshot.ts";
import {
  readCodexStateInSnapshot,
  remapLivePathToScratch,
  remapScratchPathToLive,
  withCodexReadOnlySnapshot,
} from "./codex-snapshot.ts";
import { matchReviewedPluginKey } from "./codex-trust-plan.ts";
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
  | {
      readonly ok: true;
      readonly commit: string;
      readonly installedRealPath: string;
      readonly installedPath: string;
    }
  | { readonly ok: false; readonly reason: string };

const commitShaPattern = /^[0-9a-f]{40}$/;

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

function isPathInsideHome(target: string, home: string): boolean {
  const rel = relative(home, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function findLinkedPathFromRoot(target: string): string | null {
  const normalized = resolve(target);
  const { root } = parse(normalized);
  const rel = relative(root, normalized);
  let current = root;
  for (const segment of rel.split(sep).filter((part) => part.length > 0)) {
    current = join(current, segment);
    const stat = lstatOrNull(current);
    if (stat === null) return null;
    if (stat.isSymbolicLink()) return current;
  }
  return null;
}

function findLinkedCodexTarget(target: string, home: string): string | null {
  if (isPathInsideHome(target, home)) {
    return findLinkedPathInHome(target, home);
  }
  return findLinkedPathFromRoot(target);
}

export function findLinkedCodexDestination(
  spec: OwnedKeyFileSpec | null,
  home: string,
): readonly LinkedHarnessDestination[] {
  if (spec === null) return [];
  const codexHome = resolveCodexHome(home);
  const configPath = resolveCodexConfigPath(spec, home);
  const linked =
    findLinkedCodexTarget(codexHome, home) ??
    findLinkedCodexTarget(configPath, home);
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

async function verifyGitCloneCommit(params: {
  readonly programs: ProgramsCapability;
  readonly gitPath: string;
  readonly realClonePath: string;
  readonly expectedCommit: string;
  readonly validatePath: PathValidator;
}): Promise<
  | { readonly ok: true; readonly commit: string }
  | { readonly ok: false; readonly reason: string }
> {
  let revParse: Awaited<ReturnType<typeof runInspectProgram>>;
  try {
    revParse = await runInspectProgram(
      params.programs,
      params.validatePath(params.gitPath),
      ["--no-optional-locks", "-C", params.realClonePath, "rev-parse", "HEAD"],
      gitNoOptionalLocksEnv,
      params.validatePath,
    );
  } catch (error) {
    return {
      ok: false,
      reason: `Failed to read git commit for ${params.realClonePath}: ${describeVerificationError(error)}`,
    };
  }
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
  let status: Awaited<ReturnType<typeof runInspectProgram>>;
  try {
    status = await runInspectProgram(
      params.programs,
      params.validatePath(params.gitPath),
      [
        "--no-optional-locks",
        "-C",
        params.realClonePath,
        "status",
        "--porcelain",
      ],
      gitNoOptionalLocksEnv,
      params.validatePath,
    );
  } catch (error) {
    return {
      ok: false,
      reason: `Failed to check git status for ${params.realClonePath}: ${describeVerificationError(error)}`,
    };
  }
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

function remapIfSnapshot(
  targetPath: string,
  snapshot: CodexReadOnlySnapshot | undefined,
): string {
  return snapshot === undefined
    ? targetPath
    : remapScratchPathToLive(targetPath, snapshot);
}

async function resolveMarketplaceManifest(params: {
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly rpcCodexHome: string;
  readonly snapshot?: CodexReadOnlySnapshot;
  readonly marketplaceName: string;
  readonly marketplacesRoot: string;
  readonly validatePath: PathValidator;
}): Promise<
  | { readonly ok: true; readonly rpcManifestPath: string }
  | { readonly ok: false; readonly reason: string }
> {
  const listed = await listCodexMarketplaces({
    programs: params.programs,
    codexPath: params.codexPath,
    codexHome: params.rpcCodexHome,
    validatePath: params.validatePath,
  });
  if (!listed.ok) return { ok: false, reason: listed.error };
  const matching = listed.marketplaces.filter(
    (entry) => entry.name === params.marketplaceName,
  );
  if (matching.length === 0) {
    return {
      ok: false,
      reason: `Marketplace ${params.marketplaceName} is not listed by codex plugin/list.`,
    };
  }
  if (matching.length > 1 || matching[0] === undefined) {
    return {
      ok: false,
      reason: `Marketplace ${params.marketplaceName} is listed multiple times by codex plugin/list.`,
    };
  }
  const rawManifestPath = matching[0].path;
  const liveManifestCandidate = remapIfSnapshot(
    rawManifestPath,
    params.snapshot,
  );
  const manifestCheck = verifyConfinedFile({
    codexHome: params.codexHome,
    rootDir: join(params.marketplacesRoot, params.marketplaceName),
    targetPath: liveManifestCandidate,
    label: "marketplace manifest",
  });
  if (!manifestCheck.ok) return { ok: false, reason: manifestCheck.reason };
  const rpcManifestPath =
    params.snapshot !== undefined && liveManifestCandidate !== rawManifestPath
      ? remapLivePathToScratch(manifestCheck.realPath, params.snapshot)
      : manifestCheck.realPath;
  return { ok: true, rpcManifestPath };
}

async function verifyReviewedPlugin(params: {
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly snapshot?: CodexReadOnlySnapshot;
  readonly pluginKey: string;
  readonly expectedCommit: string;
  readonly validatePath: PathValidator;
}): Promise<PluginVerification> {
  try {
    const [pluginName, marketplaceName] = params.pluginKey.split("@");
    if (!pluginName || !marketplaceName) {
      return {
        ok: false,
        reason: `Invalid reviewed plugin key: ${params.pluginKey}`,
      };
    }
    const rpcCodexHome = params.snapshot?.scratchCodexHome ?? params.codexHome;
    const marketplacesRoot = join(params.codexHome, ".tmp", "marketplaces");
    const manifest = await resolveMarketplaceManifest({
      programs: params.programs,
      codexPath: params.codexPath,
      codexHome: params.codexHome,
      rpcCodexHome,
      ...(params.snapshot === undefined ? {} : { snapshot: params.snapshot }),
      marketplaceName,
      marketplacesRoot,
      validatePath: params.validatePath,
    });
    if (!manifest.ok) return manifest;
    const pluginRead = await readCodexPlugin({
      programs: params.programs,
      codexPath: params.codexPath,
      codexHome: rpcCodexHome,
      pluginName,
      marketplacePath: manifest.rpcManifestPath,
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
    const pathCheck = verifyConfinedDirectory({
      codexHome: params.codexHome,
      rootDir: marketplacesRoot,
      targetPath: remapIfSnapshot(pluginRead.sourcePath, params.snapshot),
      label: "marketplace clone",
    });
    if (!pathCheck.ok) {
      return { ok: false, reason: pathCheck.reason };
    }
    const gitPath = resolveExecutable("git");
    if (gitPath === null) {
      return { ok: false, reason: "git is not available on PATH." };
    }
    const cloneVerified = await verifyGitCloneCommit({
      programs: params.programs,
      gitPath,
      realClonePath: pathCheck.realPath,
      expectedCommit: params.expectedCommit,
      validatePath: params.validatePath,
    });
    if (!cloneVerified.ok) return cloneVerified;

    const installedPath =
      pluginRead.installedPath !== undefined
        ? remapIfSnapshot(pluginRead.installedPath, params.snapshot)
        : join(
            params.codexHome,
            "plugins",
            "cache",
            marketplaceName,
            pluginName,
            "local",
          );
    return await verifyInstalledPluginCopy({
      programs: params.programs,
      gitPath,
      codexHome: params.codexHome,
      realClonePath: pathCheck.realPath,
      installedPath,
      expectedCommit: params.expectedCommit,
      validatePath: params.validatePath,
    });
  } catch (error) {
    return {
      ok: false,
      reason: `Failed to verify reviewed plugin ${params.pluginKey}: ${describeVerificationError(error)}`,
    };
  }
}

export async function inspectCodexSnapshotWithVerifications(params: {
  readonly codexHome: string;
  readonly codexPath: string;
  readonly pins: ReviewedPluginPins;
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<
  | {
      readonly ok: true;
      readonly config: object;
      readonly hooks: readonly CodexHookEntry[];
      readonly verifications: Map<string, PluginVerification>;
    }
  | { readonly ok: false; readonly error: string }
> {
  return await withCodexReadOnlySnapshot(params.codexHome, async (snapshot) => {
    const read = await readCodexStateInSnapshot({
      programs: params.programs,
      codexPath: params.codexPath,
      snapshot,
      validatePath: params.validatePath,
    });
    if (!read.ok) return read;
    const verifications = new Map<string, PluginVerification>();
    for (const hook of read.hooks) {
      const pluginKey = matchReviewedPluginKey(hook.key, params.pins);
      if (pluginKey === null || verifications.has(pluginKey)) continue;
      const expectedCommit = params.pins[pluginKey];
      if (expectedCommit === undefined) continue;
      verifications.set(
        pluginKey,
        await verifyReviewedPlugin({
          programs: params.programs,
          codexPath: params.codexPath,
          codexHome: params.codexHome,
          snapshot,
          pluginKey,
          expectedCommit,
          validatePath: params.validatePath,
        }),
      );
    }
    return { ok: true, config: read.config, hooks: read.hooks, verifications };
  });
}
