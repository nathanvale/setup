import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { mkdir, rename, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  CheckItemResult,
  CheckItemStatus,
  InstallItemStatus,
  LinkEntry,
  Profile,
} from "../install/rules.ts";
import {
  expandHomePath,
  isDoneLayerCutoverLedgerContent,
  linksForProfile,
  parseLinkMap,
  resolveProfile,
} from "../install/rules.ts";

function isMissingError(error: unknown): boolean {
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

export function hasDoneLayerCutoverLedger(stateRoot: string): boolean {
  const migrationDir = join(stateRoot, "migration");
  let entries: string[];
  try {
    entries = readdirSync(migrationDir);
  } catch (error) {
    if (isMissingError(error)) return false;
    throw error;
  }
  for (const name of entries) {
    if (!name.startsWith("layer-cutover-")) continue;
    const ledgerPath = join(migrationDir, name, "ledger.jsonl");
    try {
      const content = readFileSync(ledgerPath, "utf8");
      if (isDoneLayerCutoverLedgerContent(content)) {
        return true;
      }
    } catch (error) {
      if (!isMissingError(error)) return false;
    }
  }
  return false;
}

export type ProfilePlanContext = {
  readonly profile: Profile;
  readonly activeLinks: readonly LinkEntry[];
  readonly brewfilePath: string;
};

export function loadProfilePlan(
  repoRoot: string,
  rawProfile: string | undefined,
  platform: string,
): ProfilePlanContext {
  const profile = resolveProfile(rawProfile, platform);
  const activeLinks = linksForProfile(readLinkMapFile(repoRoot), profile);
  const brewfilePath = join(repoRoot, "config", "brew", "Brewfile");
  return { profile, activeLinks, brewfilePath };
}

function readLinkMapFile(repoRoot: string): readonly LinkEntry[] {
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

export function findConflictingRealPaths(
  entries: readonly LinkEntry[],
  home: string,
): readonly string[] {
  const conflicts: string[] = [];
  for (const entry of entries) {
    const destination = expandHomePath(entry.destination, home);
    try {
      const stat = lstatSync(destination);
      if (!stat.isSymbolicLink()) {
        conflicts.push(destination);
      }
    } catch (error) {
      if (!isMissingError(error)) throw error;
    }
  }
  return conflicts;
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
