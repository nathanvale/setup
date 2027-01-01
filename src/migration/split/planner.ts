import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type EntryState,
  type LedgerRow,
  missingEntryState,
  statEntryState,
} from "../ledger/types.ts";
import type { ConfigSplitPreflight } from "./gates.ts";

type MixedDirPlan = {
  readonly rel: string;
  readonly mode: number;
};

export type PlannedConfigSplit = {
  readonly rows: readonly LedgerRow[];
  readonly mixedDirs: readonly MixedDirPlan[];
  readonly counts: {
    readonly link: number;
    readonly moveLink: number;
    readonly move: number;
    readonly mixedDir: number;
  };
};

type EntryClassification = "tracked" | "runtime" | "mixed";

function isInsideCheckout(relToCheckout: string): boolean {
  return (
    relToCheckout === "" ||
    (relToCheckout !== ".." &&
      !relToCheckout.startsWith("../") &&
      !isAbsolute(relToCheckout))
  );
}

function computeRebasedSymlinkTarget(
  src: string,
  destination: string,
  rawTarget: string,
  checkoutConfig: string,
  homeConfig: string,
): string {
  const resolvedTarget = resolve(dirname(src), rawTarget);
  const relToCheckout = relative(checkoutConfig, resolvedTarget);
  const insideCheckout = isInsideCheckout(relToCheckout);
  if (isAbsolute(rawTarget)) {
    if (!insideCheckout) return rawTarget;
    return relToCheckout === "" ? homeConfig : join(homeConfig, relToCheckout);
  }
  const postApplyTarget = insideCheckout
    ? relToCheckout === ""
      ? homeConfig
      : join(homeConfig, relToCheckout)
    : resolvedTarget;
  const rebased = relative(dirname(destination), postApplyTarget);
  return rebased === "" ? "." : rebased;
}

function symlinkNeedsRebase(
  rel: string,
  checkoutConfig: string,
  homeConfig: string,
): boolean {
  const src = join(checkoutConfig, rel);
  const rawTarget = readlinkSync(src);
  const destination = join(homeConfig, rel);
  const rebased = computeRebasedSymlinkTarget(
    src,
    destination,
    rawTarget,
    checkoutConfig,
    homeConfig,
  );
  return rebased !== rawTarget;
}

function inspectPureTrackedChild(
  child: string,
  preflight: ConfigSplitPreflight,
  visited: Set<string>,
  stack: string[],
): "tracked" | "directory" | "runtime" {
  const childRel = relative(preflight.checkoutConfig, child);
  const stat = lstatSync(child);
  if (preflight.trackedSet.has(childRel)) {
    if (
      stat.isSymbolicLink() &&
      trackedSymlinkPostApplyTarget(childRel, preflight, visited) !== null
    ) {
      return "runtime";
    }
    return "tracked";
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) return "runtime";
  stack.push(child);
  return "directory";
}

function isPureTrackedDirectory(
  dirPath: string,
  preflight: ConfigSplitPreflight,
  visited: Set<string>,
): boolean {
  let hasTracked = false;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const name of readdirSync(current)) {
      const outcome = inspectPureTrackedChild(
        join(current, name),
        preflight,
        visited,
        stack,
      );
      if (outcome === "runtime") return false;
      if (outcome === "tracked") hasTracked = true;
    }
  }
  return hasTracked;
}

function trackedSymlinkPostApplyTarget(
  rel: string,
  preflight: ConfigSplitPreflight,
  visited: Set<string> = new Set(),
): string | null {
  if (visited.has(rel)) return null;
  visited.add(rel);
  const src = join(preflight.checkoutConfig, rel);
  const rawTarget = readlinkSync(src);
  const resolvedTarget = resolve(dirname(src), rawTarget);
  const relToCheckout = relative(preflight.checkoutConfig, resolvedTarget);
  if (!isInsideCheckout(relToCheckout)) return null;
  if (relToCheckout === "") return preflight.homeConfig;
  const postApply = join(preflight.homeConfig, relToCheckout);
  try {
    const targetStat = lstatSync(resolvedTarget);
    if (preflight.trackedSet.has(relToCheckout)) {
      return targetStat.isSymbolicLink() ? postApply : null;
    }
    if (
      targetStat.isDirectory() &&
      isPureTrackedDirectory(resolvedTarget, preflight, visited)
    ) {
      return null;
    }
  } catch {
    return postApply;
  }
  return postApply;
}

type DescendantScanState = {
  hasTracked: boolean;
  hasRuntime: boolean;
  hasRebasedLink: boolean;
};

function inspectDescendantEntry(
  child: string,
  preflight: ConfigSplitPreflight,
  state: DescendantScanState,
  stack: string[],
): void {
  const rel = relative(preflight.checkoutConfig, child);
  const stat = lstatSync(child);
  if (preflight.trackedSet.has(rel)) {
    state.hasTracked = true;
    if (
      stat.isSymbolicLink() &&
      trackedSymlinkPostApplyTarget(rel, preflight) !== null
    ) {
      state.hasRebasedLink = true;
    }
    return;
  }
  if (stat.isSymbolicLink()) {
    state.hasRuntime = true;
    if (
      symlinkNeedsRebase(rel, preflight.checkoutConfig, preflight.homeConfig)
    ) {
      state.hasRebasedLink = true;
    }
    return;
  }
  if (!stat.isDirectory()) {
    state.hasRuntime = true;
    return;
  }
  stack.push(child);
}

function walkDirectoryDescendants(
  dirPath: string,
  preflight: ConfigSplitPreflight,
): DescendantScanState {
  const state: DescendantScanState = {
    hasTracked: false,
    hasRuntime: false,
    hasRebasedLink: false,
  };
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const name of readdirSync(current)) {
      inspectDescendantEntry(join(current, name), preflight, state, stack);
      if ((state.hasTracked && state.hasRuntime) || state.hasRebasedLink) {
        return state;
      }
    }
  }
  return state;
}

function holdsLinkMapDestination(
  rel: string,
  linkMapDestinations: readonly string[],
): boolean {
  return linkMapDestinations.some((destination) =>
    destination.startsWith(`~/.config/${rel}/`),
  );
}

function classifyEntry(
  rel: string,
  preflight: ConfigSplitPreflight,
  linkMapDestinations: readonly string[],
): EntryClassification {
  if (preflight.trackedSet.has(rel)) return "tracked";
  const full = join(preflight.checkoutConfig, rel);
  const stat = lstatSync(full);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return "runtime";
  }
  const { hasTracked, hasRuntime, hasRebasedLink } = walkDirectoryDescendants(
    full,
    preflight,
  );
  if (hasTracked && hasRuntime) return "mixed";
  if (hasRebasedLink) return "mixed";
  if (hasTracked && holdsLinkMapDestination(rel, linkMapDestinations)) {
    return "mixed";
  }
  return hasTracked ? "tracked" : "runtime";
}

function plannedSymlinkAfter(target: string): EntryState {
  return {
    kind: "symlink",
    linkTarget: target,
    mode: null,
    owner: null,
    inode: null,
    size: null,
    loaded: false,
  };
}

function plannedRealFolderAfter(): EntryState {
  return {
    kind: "directory",
    linkTarget: null,
    mode: 0o700,
    owner: null,
    inode: null,
    size: null,
    loaded: false,
  };
}

function buildRuntimeRow(
  rel: string,
  preflight: ConfigSplitPreflight,
): LedgerRow {
  const src = join(preflight.checkoutConfig, rel);
  const destination = join(preflight.homeConfig, rel);
  const before = statEntryState(src, src);
  if (before.kind === "symlink") {
    const rawTarget = readlinkSync(src);
    const rebasedTarget = computeRebasedSymlinkTarget(
      src,
      destination,
      rawTarget,
      preflight.checkoutConfig,
      preflight.homeConfig,
    );
    if (rebasedTarget !== rawTarget) {
      return {
        step: "config-split",
        action: "move-link",
        destination,
        before,
        after: plannedSymlinkAfter(rebasedTarget),
        state: "planned",
      };
    }
  }
  return {
    step: "config-split",
    action: "move",
    destination,
    before,
    after: before,
    state: "planned",
  };
}

function buildTrackedRow(
  rel: string,
  preflight: ConfigSplitPreflight,
): LedgerRow {
  const src = join(preflight.checkoutConfig, rel);
  const trackedTarget = lstatSync(src).isSymbolicLink()
    ? (trackedSymlinkPostApplyTarget(rel, preflight) ?? src)
    : src;
  return {
    step: "config-split",
    action: "link",
    destination: join(preflight.homeConfig, rel),
    before: missingEntryState(src),
    after: plannedSymlinkAfter(trackedTarget),
    state: "planned",
  };
}

export function buildConfigSplitPlan(
  preflight: ConfigSplitPreflight,
  linkMapDestinations: readonly string[],
): PlannedConfigSplit {
  const rows: LedgerRow[] = [];
  const mixedDirs: MixedDirPlan[] = [];
  let linkCount = 0;
  let moveLinkCount = 0;
  let moveCount = 0;

  const visit = (relDir: string): void => {
    const fullDir =
      relDir === ""
        ? preflight.checkoutConfig
        : join(preflight.checkoutConfig, relDir);
    for (const name of readdirSync(fullDir).sort()) {
      const rel = relDir === "" ? name : `${relDir}/${name}`;
      const kind = classifyEntry(rel, preflight, linkMapDestinations);
      if (kind === "mixed") {
        const mode =
          lstatSync(join(preflight.checkoutConfig, rel)).mode & 0o7777;
        mixedDirs.push({ rel, mode });
        visit(rel);
      } else if (kind === "tracked") {
        rows.push(buildTrackedRow(rel, preflight));
        linkCount += 1;
      } else {
        const runtimeRow = buildRuntimeRow(rel, preflight);
        rows.push(runtimeRow);
        if (runtimeRow.action === "move-link") {
          moveLinkCount += 1;
        } else {
          moveCount += 1;
        }
      }
    }
  };

  visit("");

  rows.push({
    step: "config-split",
    action: "real-folder",
    destination: preflight.homeConfig,
    before: statEntryState(preflight.homeConfig, preflight.checkoutConfig),
    after: plannedRealFolderAfter(),
    state: "planned",
  });

  return {
    rows,
    mixedDirs,
    counts: {
      link: linkCount,
      moveLink: moveLinkCount,
      move: moveCount,
      mixedDir: mixedDirs.length,
    },
  };
}
