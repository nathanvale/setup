import {
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  CheckItemStatus,
  HarnessName,
  PointerCheckResult,
  PointerEntry,
  PointerInstallResult,
} from "../install/rules.ts";
import { expandHomePath } from "../install/rules.ts";
import { readInstructionBlock } from "./instruction-block.ts";
import {
  isInstructionBlockInPlace,
  pointerContentFor,
} from "./pointer-block.ts";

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

function collectLinkedDestinations<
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
  entry: PointerEntry,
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
  if (entry.placement === "block") {
    return isInstructionBlockInPlace(destination, expectedSource)
      ? "in-place"
      : "different";
  }
  const actual = readFileSync(destination);
  const expected = readFileSync(expectedSource);
  return actual.equals(expected) ? "in-place" : "different";
}

function statOrNull(filePath: string) {
  try {
    return statSync(filePath);
  } catch (error) {
    if (isMissingError(error)) return null;
    throw error;
  }
}

const pointerTargetPattern = /(?:~|\$HOME)\/[A-Za-z0-9._/-]+/g;
const atImportPattern = /^@((?:~|\$HOME)\/[^\s]+)$/gm;
const oldCheckoutRelativeDirs = ["code/dotfiles", "code/dotfiles-graveyard"];
const maxPointerInspectBytes = 256 * 1024;
const maxPointerFollowDepth = 8;

function realpathOrNull(filePath: string): string | null {
  try {
    return realpathSync(filePath);
  } catch {
    return null;
  }
}

export function computeDotfilesRoots(home: string): readonly string[] {
  const realHome = realpathOrNull(home) ?? resolve(home);
  const roots = new Set<string>();
  for (const rel of oldCheckoutRelativeDirs) {
    const rawRoot = resolve(home, rel);
    roots.add(rawRoot);
    roots.add(resolve(realHome, rel));
    const resolvedRoot = realpathOrNull(rawRoot);
    if (resolvedRoot !== null) roots.add(resolvedRoot);
  }
  return [...roots];
}

function isPathInsideAnyRoot(
  candidate: string,
  roots: readonly string[],
): boolean {
  const normalized = resolve(candidate);
  return roots.some(
    (root) => normalized === root || normalized.startsWith(`${root}${sep}`),
  );
}

function expandHomeRef(ref: string, home: string): string {
  if (ref.startsWith("$HOME/")) {
    return join(home, ref.slice("$HOME/".length));
  }
  return expandHomePath(ref, home);
}

function resolveLinkRawTarget(filePath: string): string | null {
  const stat = lstatOrNull(filePath);
  if (stat === null || !stat.isSymbolicLink()) return null;
  const raw = readlinkSync(filePath);
  return isAbsolute(raw) ? resolve(raw) : resolve(dirname(filePath), raw);
}

function recordDirectLinkHits(
  normalizedPath: string,
  home: string,
  roots: readonly string[],
  hits: Set<string>,
): string | null {
  const rawLinkTarget = resolveLinkRawTarget(normalizedPath);
  if (rawLinkTarget !== null && isPathInsideAnyRoot(rawLinkTarget, roots)) {
    hits.add(rawLinkTarget);
  }

  const linkedAncestor = findLinkedPathInHome(normalizedPath, home);
  if (linkedAncestor !== null) {
    const ancestorRaw = resolveLinkRawTarget(linkedAncestor);
    if (ancestorRaw !== null && isPathInsideAnyRoot(ancestorRaw, roots)) {
      hits.add(ancestorRaw);
    }
  }

  const resolved = realpathOrNull(normalizedPath);
  if (resolved !== null && isPathInsideAnyRoot(resolved, roots)) {
    hits.add(resolved);
  }
  return resolved;
}

function recordTextReferenceHits(
  text: string,
  home: string,
  roots: readonly string[],
  hits: Set<string>,
): void {
  for (const ref of extractPointerTargets(text)) {
    const expanded = resolve(expandHomeRef(ref, home));
    const resolvedRef = realpathOrNull(expanded);
    if (
      isPathInsideAnyRoot(expanded, roots) ||
      (resolvedRef !== null && isPathInsideAnyRoot(resolvedRef, roots))
    ) {
      hits.add(ref);
    }
  }
}

function textToScanForDotfiles(
  rawText: string,
  placement: PointerEntry["placement"],
  depth: number,
): string {
  if (placement !== "block" || depth > 0) return rawText;
  const reading = readInstructionBlock(rawText);
  return reading.kind === "present" ? reading.block : "";
}

function collectDotfilesTargetsFromPath(
  filePath: string,
  home: string,
  roots: readonly string[],
  visited: Set<string>,
  hits: Set<string>,
  depth: number,
  placement: PointerEntry["placement"],
): void {
  if (depth > maxPointerFollowDepth) return;
  const normalizedPath = resolve(filePath);
  if (visited.has(normalizedPath)) return;
  visited.add(normalizedPath);

  const resolved = recordDirectLinkHits(normalizedPath, home, roots, hits);
  const targetToRead = resolved ?? normalizedPath;
  const stat = statOrNull(targetToRead);
  if (stat === null || !stat.isFile() || stat.size > maxPointerInspectBytes) {
    return;
  }

  const text = textToScanForDotfiles(
    readFileSync(targetToRead, "utf8"),
    placement,
    depth,
  );
  recordTextReferenceHits(text, home, roots, hits);

  for (const match of text.matchAll(atImportPattern)) {
    const importedRef = match[1];
    if (importedRef === undefined) continue;
    const expanded = resolve(expandHomeRef(importedRef, home));
    collectDotfilesTargetsFromPath(
      expanded,
      home,
      roots,
      visited,
      hits,
      depth + 1,
      placement,
    );
  }
}

function findDotfilesPointerTargets(
  destination: string,
  home: string,
  placement: PointerEntry["placement"],
): readonly string[] {
  const roots = computeDotfilesRoots(home);
  const visited = new Set<string>();
  const hits = new Set<string>();
  collectDotfilesTargetsFromPath(
    destination,
    home,
    roots,
    visited,
    hits,
    0,
    placement,
  );
  return [...hits].sort();
}

function extractPointerTargets(sourceText: string): readonly string[] {
  const seen = new Set<string>();
  const targets: string[] = [];
  for (const match of sourceText.matchAll(pointerTargetPattern)) {
    const raw = match[0];
    const normalized = raw.startsWith("$HOME/")
      ? `~/${raw.slice("$HOME/".length)}`
      : raw;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      targets.push(normalized);
    }
  }
  return targets;
}

function findMissingPointerTargets(
  sourcePath: string,
  home: string,
): readonly string[] {
  const sourceText = readFileSync(sourcePath, "utf8");
  const targets = extractPointerTargets(sourceText);
  return targets.filter((target) => {
    const resolved = expandHomePath(target, home);
    const stat = statOrNull(resolved);
    return stat === null || !stat.isFile();
  });
}

export function inspectPointerEntries(
  entries: readonly PointerEntry[],
  home: string,
  repoRoot: string,
  options?: { readonly checkTargets?: boolean },
): readonly PointerCheckResult[] {
  return entries.map((entry) => {
    const destination = expandHomePath(entry.destination, home);
    const source = join(repoRoot, entry.source);
    const status = inspectPointerStatus(entry, destination, source, home);
    if (options?.checkTargets === true) {
      const dotfilesTargets = findDotfilesPointerTargets(
        destination,
        home,
        entry.placement,
      );
      if (dotfilesTargets.length > 0) {
        return {
          harness: entry.harness,
          destination: entry.destination,
          source: entry.source,
          status: status === "in-place" ? "different" : status,
          dotfilesTargets,
        };
      }
      if (status === "in-place") {
        const missingTargets = findMissingPointerTargets(source, home);
        if (missingTargets.length > 0) {
          return {
            harness: entry.harness,
            destination: entry.destination,
            source: entry.source,
            status: "missing-target",
            missingTargets,
          };
        }
      }
    }
    return {
      harness: entry.harness,
      destination: entry.destination,
      source: entry.source,
      status,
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
  const current = inspectPointerStatus(entry, destination, source, home);
  if (current === "in-place") {
    return {
      harness: entry.harness,
      destination: entry.destination,
      source: entry.source,
      status: "unchanged",
      changed: false,
    };
  }
  const content = pointerContentFor(entry, destination, source);
  if (!content.ok) {
    throw new Error(
      `Refused to write harness pointer: ${content.reason} Repair: ${content.repair}.`,
    );
  }
  await writeAtomicFile(destination, content.content);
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
    return (
      inspectPointerStatus(entry, destination, source, home) === "in-place"
    );
  });
}
