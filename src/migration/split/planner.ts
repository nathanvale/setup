import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  type EntryState,
  type LedgerRow,
  missingEntryState,
  statEntryState,
} from "../ledger/types.ts";
import type { ConfigSplitPreflight } from "./gates.ts";

export type MixedDirPlan = {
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

function walkDirectoryDescendants(
  dirPath: string,
  baseDir: string,
  trackedSet: ReadonlySet<string>,
): { hasTracked: boolean; hasRuntime: boolean } {
  let hasTracked = false;
  let hasRuntime = false;
  const stack: string[] = [dirPath];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const name of readdirSync(current)) {
      const child = join(current, name);
      const rel = relative(baseDir, child);
      const stat = lstatSync(child);
      if (trackedSet.has(rel)) {
        hasTracked = true;
      } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
        hasRuntime = true;
      } else {
        stack.push(child);
      }
      if (hasTracked && hasRuntime) {
        return { hasTracked, hasRuntime };
      }
    }
  }
  return { hasTracked, hasRuntime };
}

function classifyEntry(
  rel: string,
  checkoutConfig: string,
  trackedSet: ReadonlySet<string>,
): EntryClassification {
  if (trackedSet.has(rel)) return "tracked";
  const full = join(checkoutConfig, rel);
  const stat = lstatSync(full);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    return "runtime";
  }
  const { hasTracked, hasRuntime } = walkDirectoryDescendants(
    full,
    checkoutConfig,
    trackedSet,
  );
  if (hasTracked && hasRuntime) return "mixed";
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
    if (!isAbsolute(rawTarget)) {
      const resolvedTarget = resolve(dirname(src), rawTarget);
      const rebasedTarget = relative(dirname(destination), resolvedTarget);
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

export function buildConfigSplitPlan(
  preflight: ConfigSplitPreflight,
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
      const kind = classifyEntry(
        rel,
        preflight.checkoutConfig,
        preflight.trackedSet,
      );
      if (kind === "mixed") {
        const mode =
          lstatSync(join(preflight.checkoutConfig, rel)).mode & 0o7777;
        mixedDirs.push({ rel, mode });
        visit(rel);
      } else if (kind === "tracked") {
        const src = join(preflight.checkoutConfig, rel);
        rows.push({
          step: "config-split",
          action: "link",
          destination: join(preflight.homeConfig, rel),
          before: missingEntryState(src),
          after: plannedSymlinkAfter(src),
          state: "planned",
        });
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
