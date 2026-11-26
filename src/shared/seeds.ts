import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { chmod, copyFile, mkdir, symlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  SeedCheckResult,
  SeedCheckStatus,
  SeedEntry,
  SeedInstallResult,
} from "../install/rules.ts";
import { parseSeedMap } from "../install/rules.ts";
import { findLinkedPathInHome } from "./pointers.ts";
import {
  type SeedBeforePublishHook,
  stageAndPublishSeed,
} from "./seed-publish.ts";

export type { SeedBeforePublishHook } from "./seed-publish.ts";

export type LinkedSeedDestination = {
  readonly destination: string;
  readonly linkedPath: string;
};

export type SeedValidationError = {
  readonly destination: string;
  readonly source: string;
  readonly reason: string;
};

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

function isStrictlyInside(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel.length > 0 &&
    rel !== "." &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

const xdgDataHomePrefix = "$XDG_DATA_HOME/";

function resolveXdgDataBase(home: string, xdgDataHome?: string): string {
  if (xdgDataHome !== undefined && isAbsolute(xdgDataHome)) {
    return resolve(xdgDataHome);
  }
  return join(resolve(home), ".local", "share");
}

function expandSeedDestinationCandidate(
  template: string,
  home: string,
  xdgDataHome?: string,
): string | null {
  const resolvedHome = resolve(home);
  if (template.startsWith(xdgDataHomePrefix)) {
    const dataBase = resolveXdgDataBase(resolvedHome, xdgDataHome);
    return resolve(dataBase, template.slice(xdgDataHomePrefix.length));
  }
  if (template.startsWith("~/")) {
    return resolve(resolvedHome, template.slice(2));
  }
  if (isAbsolute(template)) {
    return resolve(template);
  }
  return null;
}

function resolveSeedDestination(
  template: string,
  home: string,
  xdgDataHome?: string,
): string | null {
  const resolvedHome = resolve(home);
  const candidate = expandSeedDestinationCandidate(
    template,
    resolvedHome,
    xdgDataHome,
  );
  if (candidate === null) return null;
  return isStrictlyInside(candidate, resolvedHome) ? candidate : null;
}

function resolveSeedSourceCandidate(
  source: string,
  repoRoot: string,
): string | null {
  if (source.length === 0 || isAbsolute(source)) return null;
  const resolvedRepo = resolve(repoRoot);
  const candidate = resolve(resolvedRepo, source);
  return isStrictlyInside(candidate, resolvedRepo) ? candidate : null;
}

function validateSeedSource(
  entry: SeedEntry,
  repoRoot: string,
): SeedValidationError | null {
  const candidate = resolveSeedSourceCandidate(entry.source, repoRoot);
  if (candidate === null) {
    return {
      destination: entry.destination,
      source: entry.source,
      reason: `Seed source resolves outside repository root: ${entry.source}`,
    };
  }
  const stat = lstatOrNull(candidate);
  if (stat === null) {
    return {
      destination: entry.destination,
      source: entry.source,
      reason: `Seed source does not exist: ${entry.source}`,
    };
  }
  if (!stat.isFile() && !stat.isDirectory()) {
    return {
      destination: entry.destination,
      source: entry.source,
      reason: `Seed source must be a regular file or directory: ${entry.source}`,
    };
  }
  const realRepo = realpathSync(resolve(repoRoot));
  const realSource = realpathSync(candidate);
  if (!isStrictlyInside(realSource, realRepo)) {
    return {
      destination: entry.destination,
      source: entry.source,
      reason: `Seed source resolves outside repository root: ${entry.source}`,
    };
  }
  return null;
}

export function validateSeedEntries(
  entries: readonly SeedEntry[],
  home: string,
  repoRoot: string,
  xdgDataHome?: string,
): readonly SeedValidationError[] {
  const errors: SeedValidationError[] = [];
  for (const entry of entries) {
    const resolved = resolveSeedDestination(
      entry.destination,
      home,
      xdgDataHome,
    );
    if (resolved === null) {
      const candidate = expandSeedDestinationCandidate(
        entry.destination,
        home,
        xdgDataHome,
      );
      const detail =
        candidate !== null && candidate !== entry.destination
          ? `${entry.destination} (${candidate})`
          : entry.destination;
      errors.push({
        destination: entry.destination,
        source: entry.source,
        reason: `Seed destination resolves outside HOME: ${detail}`,
      });
    }
    const sourceError = validateSeedSource(entry, repoRoot);
    if (sourceError !== null) {
      errors.push(sourceError);
    }
  }
  return errors;
}

export function formatSeedValidationMessage(
  errors: readonly SeedValidationError[],
): string {
  const details = errors.map((entry) => entry.reason).join("; ");
  return `Refused: ${String(errors.length)} invalid seed entry issue(s) in config/seeds.json: ${details}`;
}

export function readSeedMapFile(repoRoot: string): readonly SeedEntry[] {
  let content: string;
  try {
    content = readFileSync(join(repoRoot, "config", "seeds.json"), "utf8");
  } catch (error) {
    if (isMissingError(error)) return [];
    throw error;
  }
  const raw: unknown = JSON.parse(content);
  return parseSeedMap(raw);
}

export function findLinkedSeedDestinations(
  entries: readonly SeedEntry[],
  home: string,
  xdgDataHome?: string,
): readonly LinkedSeedDestination[] {
  const linked: LinkedSeedDestination[] = [];
  for (const entry of entries) {
    const destination = resolveSeedDestination(
      entry.destination,
      home,
      xdgDataHome,
    );
    if (destination === null) continue;
    const linkedPath = findLinkedPathInHome(destination, home);
    if (linkedPath !== null) {
      linked.push({ destination, linkedPath });
    }
  }
  return linked;
}

function hasConflictingSeedAncestor(
  destination: string,
  home: string,
): boolean {
  const rel = relative(home, destination);
  if (rel === "" || rel.startsWith("..")) return false;
  const segments = rel.split(sep).filter((segment) => segment.length > 0);
  let current = home;
  for (let index = 0; index < segments.length - 1; index += 1) {
    const segment = segments[index];
    if (segment === undefined) continue;
    current = join(current, segment);
    const stat = lstatOrNull(current);
    if (stat === null || stat.isSymbolicLink()) return false;
    if (!stat.isDirectory()) return true;
  }
  return false;
}

export function findConflictingSeedAncestors(
  entries: readonly SeedEntry[],
  home: string,
  xdgDataHome?: string,
): readonly string[] {
  const conflicts: string[] = [];
  for (const entry of entries) {
    const destination = resolveSeedDestination(
      entry.destination,
      home,
      xdgDataHome,
    );
    if (destination !== null && hasConflictingSeedAncestor(destination, home)) {
      conflicts.push(destination);
    }
  }
  return conflicts;
}

function inspectSeedStatus(destination: string, home: string): SeedCheckStatus {
  if (findLinkedPathInHome(destination, home) !== null) {
    return "linked";
  }
  const stat = lstatOrNull(destination);
  if (stat === null) return "missing";
  return "present";
}

export function inspectSeedEntries(
  entries: readonly SeedEntry[],
  home: string,
  xdgDataHome?: string,
): readonly SeedCheckResult[] {
  return entries.map((entry) => {
    const destination =
      resolveSeedDestination(entry.destination, home, xdgDataHome) ??
      entry.destination;
    return {
      destination,
      source: entry.source,
      status: inspectSeedStatus(destination, home),
    };
  });
}

async function copyDirectoryPreservingModes(
  sourceDir: string,
  targetDir: string,
  dirMode: number,
): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const childSource = join(sourceDir, entry.name);
    const childTarget = join(targetDir, entry.name);
    await copyPathPreservingMode(childSource, childTarget);
  }
  await chmod(targetDir, dirMode);
}

async function copyPathPreservingMode(
  source: string,
  target: string,
): Promise<void> {
  const stat = lstatSync(source);
  const mode = stat.mode & 0o777;
  if (stat.isSymbolicLink()) {
    await symlink(readlinkSync(source), target);
    return;
  }
  if (stat.isDirectory()) {
    await copyDirectoryPreservingModes(source, target, mode);
    return;
  }
  await copyFile(source, target);
  await chmod(target, mode);
}

export async function applySeedEntry(params: {
  readonly entry: SeedEntry;
  readonly home: string;
  readonly repoRoot: string;
  readonly xdgDataHome?: string;
  readonly onBeforePublish?: SeedBeforePublishHook;
}): Promise<SeedInstallResult> {
  const { entry, home, repoRoot, xdgDataHome, onBeforePublish } = params;
  const destination = resolveSeedDestination(
    entry.destination,
    home,
    xdgDataHome,
  );
  if (destination === null) {
    throw new Error(`Refused to copy seed outside HOME: ${entry.destination}`);
  }
  const sourceError = validateSeedSource(entry, repoRoot);
  if (sourceError !== null) {
    throw new Error(sourceError.reason);
  }
  const source = resolveSeedSourceCandidate(entry.source, repoRoot);
  if (source === null) {
    throw new Error(
      `Refused to copy seed from outside repository root: ${entry.source}`,
    );
  }
  const linkedPath = findLinkedPathInHome(destination, home);
  if (linkedPath !== null) {
    throw new Error(`Refused to copy seed through link: ${linkedPath}`);
  }
  if (lstatOrNull(destination) !== null) {
    return {
      destination,
      source: entry.source,
      status: "present",
      changed: false,
    };
  }
  const outcome = await stageAndPublishSeed({
    destination,
    home,
    stagePayload: (stagedPayloadPath) =>
      copyPathPreservingMode(source, stagedPayloadPath),
    ...(onBeforePublish === undefined ? {} : { onBeforePublish }),
  });
  if (outcome === "exists") {
    return {
      destination,
      source: entry.source,
      status: "present",
      changed: false,
    };
  }
  return {
    destination,
    source: entry.source,
    status: "created",
    changed: true,
  };
}

export function allSeedsPresent(
  entries: readonly SeedEntry[],
  home: string,
  xdgDataHome?: string,
): boolean {
  return entries.every((entry) => {
    const destination = resolveSeedDestination(
      entry.destination,
      home,
      xdgDataHome,
    );
    return (
      destination !== null && inspectSeedStatus(destination, home) === "present"
    );
  });
}
