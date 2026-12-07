import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { mkdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {
  CheckItemResult,
  CheckItemStatus,
  InstallItemStatus,
  LinkEntry,
  LinkGroup,
  Profile,
  SeedEntry,
} from "../install/rules.ts";
import {
  expandHomePath,
  isDoneLayerCutoverLedgerContent,
  linksForProfile,
  parseLayerCutoverLedgerGroup,
  parseLinkMap,
  resolveProfile,
  seedsForProfile,
} from "../install/rules.ts";
import { inspectRegularFileStatus } from "./ledger-io.ts";
import type { SeedValidationError } from "./seeds.ts";
import { readSeedMapFile, validateSeedEntries } from "./seeds.ts";

export function isMissingError(error: unknown): boolean {
  const code: unknown = Reflect.get(Object(error), "code");
  return code === "ENOENT" || code === "ENOTDIR";
}

export function hasOldCheckout(home: string): boolean {
  try {
    lstatSync(join(home, "code", "dotfiles"));
    return true;
  } catch (error) {
    if (isMissingError(error)) return false;
    throw error;
  }
}

function isLatestGroupLedgerDone(
  migrationDir: string,
  entries: readonly string[],
  group: LinkGroup,
): boolean {
  const groupDirs = entries
    .filter((name) => parseLayerCutoverLedgerGroup(name) === group)
    .sort();
  const latest = groupDirs[groupDirs.length - 1];
  if (latest === undefined) return false;
  const latestDir = join(migrationDir, latest);
  if (
    inspectRegularFileStatus(join(latestDir, "reverted.json")) !== "missing"
  ) {
    return false;
  }
  const ledgerPath = join(latestDir, "ledger.jsonl");
  try {
    const content = readFileSync(ledgerPath, "utf8");
    return isDoneLayerCutoverLedgerContent(content);
  } catch (error) {
    if (!isMissingError(error)) return false;
    return false;
  }
}

export function findMissingLayerCutoverGroups(
  stateRoot: string,
  requiredGroups: readonly LinkGroup[],
): readonly LinkGroup[] {
  if (requiredGroups.length === 0) return [];
  const migrationDir = join(stateRoot, "migration");
  let entries: string[];
  try {
    entries = readdirSync(migrationDir);
  } catch (error) {
    if (isMissingError(error)) return [...requiredGroups];
    throw error;
  }
  return requiredGroups.filter(
    (group) => !isLatestGroupLedgerDone(migrationDir, entries, group),
  );
}

type ProfilePlanContext = {
  readonly profile: Profile;
  readonly activeLinks: readonly LinkEntry[];
  readonly activeSeeds: readonly SeedEntry[];
  readonly seedErrors: readonly SeedValidationError[];
  readonly brewfilePath: string;
};

export function brewfilePathForRepo(repoRoot: string): string {
  return resolve(repoRoot, "config", "brew", "Brewfile");
}

type ProfilePlanOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly platform: string;
  readonly xdgDataHome?: string;
};

export function loadProfilePlan(
  options: ProfilePlanOptions,
  rawProfile: string | undefined,
): ProfilePlanContext {
  const { repoRoot, home, platform, xdgDataHome } = options;
  const profile = resolveProfile(rawProfile, platform);
  const activeLinks = linksForProfile(readLinkMapFile(repoRoot), profile);
  const allSeeds = readSeedMapFile(repoRoot);
  const activeSeeds = seedsForProfile(allSeeds, profile);
  const seedErrors = validateSeedEntries(
    activeSeeds,
    home,
    repoRoot,
    xdgDataHome,
  );
  const brewfilePath = brewfilePathForRepo(repoRoot);
  return { profile, activeLinks, activeSeeds, seedErrors, brewfilePath };
}

export function readLinkMapFile(repoRoot: string): readonly LinkEntry[] {
  const raw: unknown = JSON.parse(
    readFileSync(join(repoRoot, "config", "links.json"), "utf8"),
  );
  return parseLinkMap(raw);
}

export function inspectLinkStatus(
  destination: string,
  expectedSource: string,
): CheckItemStatus {
  try {
    const stat = lstatSync(destination);
    if (!stat.isSymbolicLink()) return "different";
    const target = readlinkSync(destination);
    if (target !== expectedSource) return "different";
    statSync(destination);
    return "in-place";
  } catch (error) {
    if (isMissingError(error)) return "missing";
    throw error;
  }
}

export function inspectLinkEntries(
  entries: readonly LinkEntry[],
  home: string,
  repoRoot: string,
): readonly CheckItemResult[] {
  return entries.map((entry) => {
    const destination = expandHomePath(entry.destination, home);
    const source = join(repoRoot, entry.source);
    return {
      destination: entry.destination,
      source: entry.source,
      status: inspectLinkStatus(destination, source),
    };
  });
}

export async function applyAtomicSymlink(
  destination: string,
  expectedSource: string,
): Promise<{ readonly status: InstallItemStatus; readonly changed: boolean }> {
  const current = inspectLinkStatus(destination, expectedSource);
  if (current === "in-place") {
    return { status: "unchanged", changed: false };
  }
  await mkdir(dirname(destination), { recursive: true });
  const tempPath = `${destination}.setup-tmp`;
  try {
    await unlink(tempPath);
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
  await symlink(expectedSource, tempPath);
  await rename(tempPath, destination);
  return {
    status: current === "missing" ? "created" : "updated",
    changed: true,
  };
}

type ProfileStateResult = {
  readonly path: string;
  readonly expected: Profile;
  readonly actual: string | null;
  readonly status: CheckItemStatus;
};

export function inspectProfileState(
  home: string,
  expected: Profile,
): ProfileStateResult {
  const filePath = join(home, ".dotfiles_state", "profile");
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      return {
        path: "~/.dotfiles_state/profile",
        expected,
        actual: null,
        status: "linked",
      };
    }
    if (!stat.isFile()) {
      return {
        path: "~/.dotfiles_state/profile",
        expected,
        actual: null,
        status: "different",
      };
    }
    const actual = readFileSync(filePath, "utf8").trim();
    return {
      path: "~/.dotfiles_state/profile",
      expected,
      actual,
      status: actual === expected ? "in-place" : "different",
    };
  } catch (error) {
    if (isMissingError(error)) {
      return {
        path: "~/.dotfiles_state/profile",
        expected,
        actual: null,
        status: "missing",
      };
    }
    throw error;
  }
}

export async function writeProfileState(
  home: string,
  profile: Profile,
): Promise<void> {
  const filePath = join(home, ".dotfiles_state", "profile");
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.setup-tmp`;
  await writeFile(tempPath, `${profile}\n`, "utf8");
  await rename(tempPath, filePath);
}

const maxSymlinkHops = 40;

function pushPathComponents(stack: string[], pathValue: string): void {
  const parts = pathValue.split("/");
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part !== undefined && part.length > 0) {
      stack.push(part);
    }
  }
}

type ResolvePathResult =
  | { readonly ok: true; readonly resolvedPath: string }
  | { readonly ok: false; readonly reason: string };

type StepPathResult =
  | { readonly ok: true; readonly hops: number }
  | { readonly ok: false; readonly reason: string };

function describeResolveError(error: unknown): string {
  const code: unknown = Reflect.get(Object(error), "code");
  if (code === "ELOOP") return "symlink loop";
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  if (typeof code === "string" && code.length > 0) {
    return `filesystem error (${code})`;
  }
  return "filesystem error";
}

function stepPathComponent(
  part: string,
  resolvedParts: string[],
  pending: string[],
  hops: number,
): StepPathResult {
  const candidate = `/${[...resolvedParts, part].join("/")}`;
  try {
    const stat = lstatSync(candidate);
    if (!stat.isSymbolicLink()) {
      resolvedParts.push(part);
      return { ok: true, hops };
    }
    if (hops >= maxSymlinkHops) {
      return { ok: false, reason: "symlink loop" };
    }
    const target = readlinkSync(candidate);
    if (target.startsWith("/")) resolvedParts.length = 0;
    pushPathComponents(pending, target);
    return { ok: true, hops: hops + 1 };
  } catch (error) {
    if (!isMissingError(error)) {
      return { ok: false, reason: describeResolveError(error) };
    }
    resolvedParts.push(part);
    return { ok: true, hops };
  }
}

export function resolvePathWithReason(fullPath: string): ResolvePathResult {
  const absoluteStart = isAbsolute(fullPath) ? fullPath : resolve(fullPath);
  const resolvedParts: string[] = [];
  const pending: string[] = [];
  pushPathComponents(pending, absoluteStart);
  let hops = 0;

  while (pending.length > 0) {
    const part = pending.pop();
    if (part === undefined || part === ".") continue;
    if (part === "..") {
      resolvedParts.pop();
      continue;
    }
    const step = stepPathComponent(part, resolvedParts, pending, hops);
    if (!step.ok) return step;
    hops = step.hops;
  }

  return { ok: true, resolvedPath: `/${resolvedParts.join("/")}` };
}

export function resolvePathSafely(fullPath: string): string | null {
  const result = resolvePathWithReason(fullPath);
  return result.ok ? result.resolvedPath : null;
}
