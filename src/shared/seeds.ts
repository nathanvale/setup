import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm, symlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type {
  SeedCheckResult,
  SeedCheckStatus,
  SeedEntry,
  SeedInstallResult,
} from "../install/rules.ts";
import { expandHomePath, parseSeedMap } from "../install/rules.ts";
import { collectLinkedDestinations, findLinkedPathInHome } from "./pointers.ts";

export type LinkedSeedDestination = {
  readonly destination: string;
  readonly linkedPath: string;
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
): readonly LinkedSeedDestination[] {
  return collectLinkedDestinations(entries, home, (entry, linkedPath) => ({
    destination: entry.destination,
    linkedPath,
  }));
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
): readonly string[] {
  const conflicts: string[] = [];
  for (const entry of entries) {
    const destination = expandHomePath(entry.destination, home);
    if (hasConflictingSeedAncestor(destination, home)) {
      conflicts.push(destination);
    }
  }
  return conflicts;
}

function inspectSeedStatus(destination: string, home: string): SeedCheckStatus {
  if (findLinkedPathInHome(destination, home) !== null) {
    return "linked";
  }
  return lstatOrNull(destination) === null ? "missing" : "present";
}

export function inspectSeedEntries(
  entries: readonly SeedEntry[],
  home: string,
): readonly SeedCheckResult[] {
  return entries.map((entry) => {
    const destination = expandHomePath(entry.destination, home);
    return {
      destination: entry.destination,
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

export async function applySeedEntry(
  entry: SeedEntry,
  home: string,
  repoRoot: string,
): Promise<SeedInstallResult> {
  const destination = expandHomePath(entry.destination, home);
  const linkedPath = findLinkedPathInHome(destination, home);
  if (linkedPath !== null) {
    throw new Error(`Refused to copy seed through link: ${linkedPath}`);
  }
  if (lstatOrNull(destination) !== null) {
    return {
      destination: entry.destination,
      source: entry.source,
      status: "present",
      changed: false,
    };
  }
  const source = join(repoRoot, entry.source);
  await mkdir(dirname(destination), { recursive: true });
  const tempPath = `${destination}.setup-tmp`;
  await rm(tempPath, { recursive: true, force: true });
  await copyPathPreservingMode(source, tempPath);
  await rename(tempPath, destination);
  return {
    destination: entry.destination,
    source: entry.source,
    status: "created",
    changed: true,
  };
}

export function allSeedsPresent(
  entries: readonly SeedEntry[],
  home: string,
): boolean {
  return entries.every((entry) => {
    const destination = expandHomePath(entry.destination, home);
    return inspectSeedStatus(destination, home) === "present";
  });
}
