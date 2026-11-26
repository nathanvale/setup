import { lstatSync, readFileSync } from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type {
  CheckItemStatus,
  HarnessName,
  PointerCheckResult,
  PointerEntry,
  PointerInstallResult,
} from "../install/rules.ts";
import { expandHomePath } from "../install/rules.ts";

export type LinkedHarnessDestination = {
  readonly harness: HarnessName;
  readonly destination: string;
  readonly linkedPath: string;
};

function isMissingError(error: unknown): boolean {
  const code: unknown = Reflect.get(Object(error), "code");
  return code === "ENOENT" || code === "ENOTDIR";
}

function pathSegmentsUnderHome(
  destination: string,
  home: string,
): readonly string[] {
  const rel = relative(home, destination);
  if (rel === "" || rel.startsWith("..")) return [];
  return rel.split(sep).filter((segment) => segment.length > 0);
}

function lstatOrNull(filePath: string) {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

export function findLinkedPathInHome(
  destination: string,
  home: string,
): string | null {
  let current = home;
  for (const segment of pathSegmentsUnderHome(destination, home)) {
    current = join(current, segment);
    const stat = lstatOrNull(current);
    if (stat === null) return null;
    if (stat.isSymbolicLink()) return current;
  }
  return null;
}

export function collectLinkedDestinations<
  Entry extends { readonly destination: string },
  Result,
>(
  entries: readonly Entry[],
  home: string,
  build: (entry: Entry, linkedPath: string) => Result,
): readonly Result[] {
  const linked: Result[] = [];
  for (const entry of entries) {
    const destination = expandHomePath(entry.destination, home);
    const linkedPath = findLinkedPathInHome(destination, home);
    if (linkedPath !== null) {
      linked.push(build(entry, linkedPath));
    }
  }
  return linked;
}

export function findLinkedHarnessDestinations(
  entries: readonly PointerEntry[],
  home: string,
): readonly LinkedHarnessDestination[] {
  return collectLinkedDestinations(entries, home, (entry, linkedPath) => ({
    harness: entry.harness,
    destination: entry.destination,
    linkedPath,
  }));
}

function isConflictingSegment(
  filePath: string,
  isLeaf: boolean,
): "conflict" | "stop" | "continue" {
  const stat = lstatOrNull(filePath);
  if (stat === null || stat.isSymbolicLink()) return "stop";
  const valid = isLeaf ? stat.isFile() : stat.isDirectory();
  return valid ? "continue" : "conflict";
}

export function isConflictingFileDestination(
  destination: string,
  home: string,
): boolean {
  const segments = pathSegmentsUnderHome(destination, home);
  let current = home;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined) continue;
    current = join(current, segment);
    const state = isConflictingSegment(current, index === segments.length - 1);
    if (state === "conflict") return true;
    if (state === "stop") return false;
  }
  return false;
}

export function findConflictingPointerPaths(
  entries: readonly PointerEntry[],
  home: string,
): readonly string[] {
  const conflicts: string[] = [];
  for (const entry of entries) {
    const destination = expandHomePath(entry.destination, home);
    if (isConflictingFileDestination(destination, home)) {
      conflicts.push(destination);
    }
  }
  return conflicts;
}

function inspectPointerStatus(
  destination: string,
  expectedSource: string,
  home: string,
): CheckItemStatus {
  if (findLinkedPathInHome(destination, home) !== null) {
    return "linked";
  }
  const stat = lstatOrNull(destination);
  if (stat === null) return "missing";
  if (!stat.isFile()) return "different";
  const actual = readFileSync(destination);
  const expected = readFileSync(expectedSource);
  return actual.equals(expected) ? "in-place" : "different";
}

export function inspectPointerEntries(
  entries: readonly PointerEntry[],
  home: string,
  repoRoot: string,
): readonly PointerCheckResult[] {
  return entries.map((entry) => {
    const destination = expandHomePath(entry.destination, home);
    const source = join(repoRoot, entry.source);
    return {
      harness: entry.harness,
      destination: entry.destination,
      source: entry.source,
      status: inspectPointerStatus(destination, source, home),
    };
  });
}

export async function writeAtomicFile(
  destination: string,
  content: Buffer | string,
): Promise<void> {
  await mkdir(dirname(destination), { recursive: true });
  const existing = lstatOrNull(destination);
  const mode = existing?.isFile() ? existing.mode & 0o777 : 0o600;
  const tempPath = `${destination}.setup-tmp`;
  try {
    await unlink(tempPath);
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
  await writeFile(tempPath, content, { mode });
  await chmod(tempPath, mode);
  await rename(tempPath, destination);
}

export async function applyAtomicPointerFile(
  entry: PointerEntry,
  home: string,
  repoRoot: string,
): Promise<PointerInstallResult> {
  const destination = expandHomePath(entry.destination, home);
  const source = join(repoRoot, entry.source);
  const linkedPath = findLinkedPathInHome(destination, home);
  if (linkedPath !== null) {
    throw new Error(
      `Refused to write harness pointer through link: ${linkedPath}`,
    );
  }
  const current = inspectPointerStatus(destination, source, home);
  if (current === "in-place") {
    return {
      harness: entry.harness,
      destination: entry.destination,
      source: entry.source,
      status: "unchanged",
      changed: false,
    };
  }
  const sourceBytes = readFileSync(source);
  await writeAtomicFile(destination, sourceBytes);
  return {
    harness: entry.harness,
    destination: entry.destination,
    source: entry.source,
    status: current === "missing" ? "created" : "replaced",
    changed: true,
  };
}

export function allPointersInPlace(
  entries: readonly PointerEntry[],
  home: string,
  repoRoot: string,
): boolean {
  return entries.every((entry) => {
    const destination = expandHomePath(entry.destination, home);
    const source = join(repoRoot, entry.source);
    return inspectPointerStatus(destination, source, home) === "in-place";
  });
}
