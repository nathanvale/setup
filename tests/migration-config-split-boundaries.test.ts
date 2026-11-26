import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import {
  type ConfigSplitFixture,
  createConfigSplitFixture,
  findConfigSplitLedgerDir,
  readLedgerRows,
  runMigration,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { git } from "./support/git-fixture.ts";

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

type BoundaryCase = {
  readonly name: string;
  readonly action: "link" | "move-link" | "move" | "real-folder";
  readonly boundary: string;
};

const boundaryCases: readonly BoundaryCase[] = [
  { name: "link: before", action: "link", boundary: "before" },
  { name: "link: temp present", action: "link", boundary: "temp-present" },
  { name: "link: after", action: "link", boundary: "after" },
  {
    name: "link: destination absent",
    action: "link",
    boundary: "destination-absent",
  },
  { name: "move-link: before", action: "move-link", boundary: "before" },
  {
    name: "move-link: both present",
    action: "move-link",
    boundary: "both-present",
  },
  { name: "move-link: after", action: "move-link", boundary: "after" },
  { name: "move: before", action: "move", boundary: "before" },
  { name: "move: after", action: "move", boundary: "after" },
  { name: "real-folder: before", action: "real-folder", boundary: "before" },
  {
    name: "real-folder: old link aside with destination absent",
    action: "real-folder",
    boundary: "old-aside-dest-absent",
  },
  {
    name: "real-folder: new folder in place with old link aside",
    action: "real-folder",
    boundary: "new-in-place-old-aside",
  },
  { name: "real-folder: after", action: "real-folder", boundary: "after" },
];

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new Error(`Expected string field ${key}.`);
  }
  return value;
}

function recordField(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = record[key];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Expected object field ${key}.`);
  }
  return Object.fromEntries(Object.entries(value));
}

function rebaseRowPaths(
  row: Record<string, unknown>,
  twin: ConfigSplitFixture,
  target: ConfigSplitFixture,
): Record<string, unknown> {
  const replaceRoot = (value: unknown): unknown => {
    if (typeof value === "string") {
      return value.replaceAll(twin.home, target.home);
    }
    if (Array.isArray(value)) return value.map(replaceRoot);
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, replaceRoot(v)]),
      );
    }
    return value;
  };
  const replaced = replaceRoot(row);
  if (
    typeof replaced !== "object" ||
    replaced === null ||
    Array.isArray(replaced)
  ) {
    throw new Error("Expected object row.");
  }
  return Object.fromEntries(Object.entries(replaced));
}

function ensureStagedParents(
  stagingRoot: string,
  checkoutConfig: string,
  relPath: string,
): void {
  const parts = relPath.split("/").slice(0, -1);
  let current = "";
  for (const part of parts) {
    current = current === "" ? part : `${current}/${part}`;
    const targetDir = join(stagingRoot, current);
    const sourceDir = join(checkoutConfig, current);
    mkdirSync(targetDir, { recursive: true });
    chmodSync(targetDir, lstatSync(sourceDir).mode & 0o7777);
  }
}

function applyRowToStaging(
  row: Record<string, unknown>,
  fx: ConfigSplitFixture,
  stagingRoot: string,
): void {
  const action = stringField(row, "action");
  const destination = stringField(row, "destination");
  const rel = relative(fx.homeConfig, destination);
  const stagedDest = join(stagingRoot, rel);
  const before = recordField(row, "before");
  const after = recordField(row, "after");
  const src = join(fx.checkoutConfig, rel);

  mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  ensureStagedParents(stagingRoot, fx.checkoutConfig, rel);

  if (action === "link") {
    const linkTarget = stringField(after, "linkTarget");
    symlinkSync(linkTarget, stagedDest);
    return;
  }
  if (action === "move-link") {
    const linkTarget = stringField(after, "linkTarget");
    symlinkSync(linkTarget, stagedDest);
    unlinkSync(src);
    return;
  }
  if (action === "move") {
    const stat = lstatSync(src, { bigint: true });
    before.inode = stat.ino.toString();
    after.inode = stat.ino.toString();
    row.before = before;
    row.after = after;
    renameSync(src, stagedDest);
  }
}

function materializeRealFolderBoundary(
  fx: ConfigSplitFixture,
  stagingRoot: string,
  boundary: string,
): void {
  const oldLink = `${fx.homeConfig}.setup-old`;
  if (boundary === "before") return;
  if (boundary === "old-aside-dest-absent") {
    renameSync(fx.homeConfig, oldLink);
    return;
  }
  if (boundary === "new-in-place-old-aside") {
    renameSync(fx.homeConfig, oldLink);
    renameSync(stagingRoot, fx.homeConfig);
    return;
  }
  if (boundary === "after") {
    renameSync(fx.homeConfig, oldLink);
    renameSync(stagingRoot, fx.homeConfig);
    unlinkSync(oldLink);
    return;
  }
  throw new Error(`Unknown real-folder boundary ${boundary}`);
}

function materializeLinkBoundary(
  stagedDest: string,
  after: Record<string, unknown>,
  boundary: string,
): void {
  if (boundary === "before" || boundary === "destination-absent") return;
  const linkTarget = stringField(after, "linkTarget");
  if (boundary === "temp-present") {
    symlinkSync(linkTarget, `${stagedDest}.setup-tmp`);
    return;
  }
  if (boundary === "after") {
    symlinkSync(linkTarget, stagedDest);
    return;
  }
  throw new Error(`Unknown link boundary ${boundary}`);
}

function materializeMoveLinkBoundary(
  src: string,
  stagedDest: string,
  after: Record<string, unknown>,
  boundary: string,
): void {
  if (boundary === "before") return;
  const linkTarget = stringField(after, "linkTarget");
  if (boundary === "both-present") {
    symlinkSync(linkTarget, stagedDest);
    return;
  }
  if (boundary === "after") {
    symlinkSync(linkTarget, stagedDest);
    unlinkSync(src);
    return;
  }
  throw new Error(`Unknown move-link boundary ${boundary}`);
}

function materializeMoveBoundary(
  row: Record<string, unknown>,
  src: string,
  stagedDest: string,
  boundary: string,
): void {
  const stat = lstatSync(src, { bigint: true });
  const before = recordField(row, "before");
  const after = recordField(row, "after");
  before.inode = stat.ino.toString();
  after.inode = stat.ino.toString();
  row.before = before;
  row.after = after;
  if (boundary === "before") return;
  if (boundary === "after") {
    renameSync(src, stagedDest);
    return;
  }
  throw new Error(`Unknown move boundary ${boundary}`);
}

function materializeBoundaryRow(
  row: Record<string, unknown>,
  fx: ConfigSplitFixture,
  stagingRoot: string,
  boundary: string,
): void {
  const action = stringField(row, "action");
  if (action === "real-folder") {
    materializeRealFolderBoundary(fx, stagingRoot, boundary);
    return;
  }
  const rel = relative(fx.homeConfig, stringField(row, "destination"));
  const stagedDest = join(stagingRoot, rel);
  const src = join(fx.checkoutConfig, rel);
  mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  ensureStagedParents(stagingRoot, fx.checkoutConfig, rel);

  if (action === "link") {
    materializeLinkBoundary(stagedDest, recordField(row, "after"), boundary);
    return;
  }
  if (action === "move-link") {
    materializeMoveLinkBoundary(
      src,
      stagedDest,
      recordField(row, "after"),
      boundary,
    );
    return;
  }
  if (action === "move") {
    materializeMoveBoundary(row, src, stagedDest, boundary);
    return;
  }
  throw new Error(`Unknown boundary ${action}:${boundary}`);
}

function updateMoveInodesForPlanned(
  row: Record<string, unknown>,
  fx: ConfigSplitFixture,
): void {
  if (stringField(row, "action") !== "move") return;
  const destination = stringField(row, "destination");
  const rel = relative(fx.homeConfig, destination);
  const src = join(fx.checkoutConfig, rel);
  const stat = lstatSync(src, { bigint: true });
  const before = recordField(row, "before");
  const after = recordField(row, "after");
  before.inode = stat.ino.toString();
  after.inode = stat.ino.toString();
  row.before = before;
  row.after = after;
}

describe("migration config-split interruption boundaries and EACCES (AC-09)", () => {
  for (const item of boundaryCases) {
    test(`revert restores pre-apply Fingerprint from boundary ${item.name}`, () => {
      const twin = createConfigSplitFixture("setup-twin-");
      const target = createConfigSplitFixture("setup-target-");
      cleanupPaths.push(twin.root, target.root);

      const twinApply = runMigration(twin, "apply");
      expect(twinApply.exitCode).toBe(0);
      const twinLedgerDir = findConfigSplitLedgerDir(twin.stateHome);
      expect(twinLedgerDir).not.toBeNull();
      if (twinLedgerDir === null) throw new Error("Missing twin ledger.");
      const twinRows = readLedgerRows(twinLedgerDir);

      const before = captureFingerprint(target.home);
      const stagingRoot = `${target.homeConfig}.setup-new`;
      const targetRows = twinRows.map((row) =>
        rebaseRowPaths(row, twin, target),
      );
      const splitIndex = targetRows.findIndex(
        (row) => stringField(row, "action") === item.action,
      );
      expect(splitIndex).toBeGreaterThanOrEqual(0);

      for (let i = 0; i < targetRows.length; i += 1) {
        const row = targetRows[i];
        if (row === undefined) continue;
        if (i < splitIndex) {
          applyRowToStaging(row, target, stagingRoot);
          row.state = "done";
        } else if (i === splitIndex) {
          materializeBoundaryRow(row, target, stagingRoot, item.boundary);
          row.state = "started";
        } else {
          updateMoveInodesForPlanned(row, target);
          row.state = "planned";
        }
      }

      const ledgerDir = join(
        target.stateHome,
        "setup",
        "migration",
        "config-split-boundary",
      );
      mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
      const ledgerContent = `${targetRows.map((row) => JSON.stringify(row)).join("\n")}\n`;
      writeFileSync(join(ledgerDir, "ledger.jsonl"), ledgerContent, {
        mode: 0o600,
      });

      const revertRun = runMigration(target, "revert");
      expect(revertRun.exitCode).toBe(0);
      expect(revertRun.parsed).toMatchObject({
        result: {
          outcome: "success",
          causeCode: "SUCCESS_COMPLETED",
        },
      });

      const after = captureFingerprint(target.home);
      expect(
        compareFingerprints(before, after, {
          afterRevert: true,
          allowLedgerFolder: join(target.stateHome, "setup"),
        }),
      ).toEqual({ equal: true, differences: [] });
    });
  }

  test("real EACCES from a read-only staging subfolder fails apply and revert restores pre-apply Fingerprint", () => {
    const fx = createConfigSplitFixture("setup-eacces-");
    cleanupPaths.push(fx.root);

    const readonlyMixDir = join(fx.checkoutConfig, "z-readonly-mix");
    mkdirSync(readonlyMixDir, { recursive: true });
    writeFileSync(join(readonlyMixDir, "tracked.yml"), "tracked\n");
    git(fx.checkout, "add", "--", "config/z-readonly-mix/tracked.yml");
    git(fx.checkout, "commit", "--quiet", "-m", "add readonly mix");
    writeFileSync(join(readonlyMixDir, "runtime.txt"), "runtime\n");
    chmodSync(readonlyMixDir, 0o555);

    const before = captureFingerprint(fx.home);
    try {
      const applyRun = runMigration(fx, "apply");
      expect(applyRun.exitCode).toBe(3);
      expect(applyRun.stdout).toContain("EACCES");
      expect(applyRun.parsed).toMatchObject({
        result: {
          outcome: "failed",
          causeCode: "DOMAIN_MIGRATION_APPLY_FAILED",
        },
      });

      const revertRun = runMigration(fx, "revert");
      expect(revertRun.exitCode).toBe(0);
      expect(revertRun.parsed).toMatchObject({
        result: {
          outcome: "success",
          causeCode: "SUCCESS_COMPLETED",
        },
      });

      const after = captureFingerprint(fx.home);
      expect(
        compareFingerprints(before, after, {
          afterRevert: true,
          allowLedgerFolder: join(fx.stateHome, "setup"),
        }),
      ).toEqual({ equal: true, differences: [] });
    } finally {
      chmodSync(readonlyMixDir, 0o755);
    }
  });
});
