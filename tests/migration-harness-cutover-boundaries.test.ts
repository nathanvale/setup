import { afterEach, describe, expect, test } from "bun:test";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { readLedgerRows } from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  createHarnessCutoverFixture,
  findHarnessCutoverLedgerDir,
  type HarnessCutoverFixture,
  runHarnessMigration,
} from "./support/harness-cutover-fixture.ts";
import { harnessCutoverWorkerPath } from "./support/harness-cutover-worker.ts";

const repoRoot = join(import.meta.dir, "..");
const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

function writeLedger(
  ledgerDir: string,
  rows: readonly Record<string, unknown>[],
): void {
  mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
  const text = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileSync(join(ledgerDir, "ledger.jsonl"), text, { mode: 0o600 });
}

function statMetadata(
  filePath: string,
  sourcePath?: string,
): Record<string, unknown> {
  const stat = lstatSync(filePath, { bigint: true });
  const kind = stat.isSymbolicLink()
    ? "symlink"
    : stat.isFile()
      ? "file"
      : "other";
  const base: Record<string, unknown> = {
    kind,
    linkTarget: null,
    mode: Number(stat.mode & 0o7777n),
    owner: `${stat.uid}:${stat.gid}`,
    inode: stat.ino.toString(),
    size: stat.size.toString(),
    loaded: false,
  };
  if (sourcePath !== undefined) base.sourcePath = sourcePath;
  return base;
}

function missingMetadata(): Record<string, unknown> {
  return {
    kind: "missing",
    linkTarget: null,
    mode: null,
    owner: null,
    inode: null,
    size: null,
    loaded: false,
  };
}

function runCrashRevertWorker(fx: HarnessCutoverFixture, targetStep: string) {
  return Bun.spawnSync(
    [
      process.execPath,
      "run",
      harnessCutoverWorkerPath,
      `crash-revert:${targetStep}`,
      "revert",
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        ...fx.env,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

describe("migration harness-cutover boundaries and revert recovery (AC-03)", () => {
  test("full apply then revert restores pre-apply Fingerprint and preserves real-file inode and mode", () => {
    const fx = createHarnessCutoverFixture("setup-hc-roundtrip-");
    cleanupPaths.push(fx.root);
    const claudeSettings = join(fx.home, ".claude", "settings.json");
    const origStat = lstatSync(claudeSettings, { bigint: true });
    const before = captureFingerprint(fx.home);

    expect(runHarnessMigration(fx, "apply").exitCode).toBe(0);

    const revertRun = runHarnessMigration(fx, "revert");
    expect(revertRun.exitCode).toBe(0);
    expect(revertRun.parsed).toMatchObject({
      result: { outcome: "success", causeCode: "SUCCESS_COMPLETED" },
    });

    const restoredStat = lstatSync(claudeSettings, { bigint: true });
    expect(restoredStat.ino).toBe(origStat.ino);
    expect(Number(restoredStat.mode & 0o7777n)).toBe(
      Number(origStat.mode & 0o7777n),
    );
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  for (const stateName of [
    "link",
    "link+tmp",
    "new-file",
    "new-file+tmp",
  ] as const) {
    test(`prior link revert from state ${stateName} restores pre-apply Fingerprint`, () => {
      const fx = createHarnessCutoverFixture(`setup-hc-link-${stateName}-`);
      cleanupPaths.push(fx.root);
      const before = captureFingerprint(fx.home);

      const dest = join(fx.home, ".claude", "CLAUDE.md");
      const origTarget = join(
        fx.checkout,
        "config",
        "agents",
        "claude",
        "CLAUDE.md",
      );
      const beforeMeta = {
        ...statMetadata(dest),
        linkTarget: origTarget,
      };
      const ledgerDir = join(
        fx.stateHome,
        "setup",
        "migration",
        `harness-cutover-${stateName}`,
      );

      let rowState = "started";
      let afterMeta = missingMetadata();
      const tmpPath = `${dest}.setup-tmp`;

      if (stateName === "link+tmp") {
        writeFileSync(tmpPath, "# New pointer\n", { mode: 0o600 });
      } else if (stateName === "new-file") {
        unlinkSync(dest);
        writeFileSync(dest, "# New pointer\n", { mode: 0o600 });
      } else if (stateName === "new-file+tmp") {
        unlinkSync(dest);
        writeFileSync(dest, "# New pointer\n", { mode: 0o600 });
        afterMeta = statMetadata(dest);
        symlinkSync(origTarget, tmpPath);
        rowState = "reverting";
      }

      writeLedger(ledgerDir, [
        {
          step: "harness-cutover",
          action: "file",
          destination: dest,
          before: beforeMeta,
          after: afterMeta,
          state: rowState,
        },
      ]);

      const revertRun = runHarnessMigration(fx, "revert");
      expect(revertRun.exitCode).toBe(0);
      expect(revertRun.parsed).toMatchObject({
        result: { outcome: "success", causeCode: "SUCCESS_COMPLETED" },
      });
      expect(
        compareFingerprints(before, captureFingerprint(fx.home), {
          afterRevert: true,
          allowLedgerFolder: join(fx.stateHome, "setup"),
        }),
      ).toEqual({ equal: true, differences: [] });
    });
  }

  for (const stateName of [
    "file",
    "file+backup",
    "file+backup+tmp",
    "new-file+backup",
  ] as const) {
    test(`prior real file revert from state ${stateName} restores pre-apply Fingerprint and inode`, () => {
      const fx = createHarnessCutoverFixture(`setup-hc-file-${stateName}-`);
      cleanupPaths.push(fx.root);
      const before = captureFingerprint(fx.home);

      const dest = join(fx.home, ".claude", "settings.json");
      const origStat = lstatSync(dest, { bigint: true });
      const ledgerDir = join(
        fx.stateHome,
        "setup",
        "migration",
        `harness-cutover-${stateName}`,
      );
      mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
      const backupPath = join(ledgerDir, "backup-0");
      const beforeMeta = statMetadata(dest, backupPath);
      const tmpPath = `${dest}.setup-tmp`;

      if (stateName === "file+backup") {
        linkSync(dest, backupPath);
      } else if (stateName === "file+backup+tmp") {
        linkSync(dest, backupPath);
        writeFileSync(tmpPath, '{"updated":true}\n', { mode: 0o644 });
      } else if (stateName === "new-file+backup") {
        linkSync(dest, backupPath);
        unlinkSync(dest);
        writeFileSync(dest, '{"updated":true}\n', { mode: 0o644 });
      }

      writeLedger(ledgerDir, [
        {
          step: "harness-cutover",
          action: "file",
          destination: dest,
          before: beforeMeta,
          after: missingMetadata(),
          state: "started",
        },
      ]);

      const revertRun = runHarnessMigration(fx, "revert");
      expect(revertRun.exitCode).toBe(0);
      expect(revertRun.parsed).toMatchObject({
        result: { outcome: "success", causeCode: "SUCCESS_COMPLETED" },
      });

      const restoredStat = lstatSync(dest, { bigint: true });
      expect(restoredStat.ino).toBe(origStat.ino);
      expect(
        compareFingerprints(before, captureFingerprint(fx.home), {
          afterRevert: true,
          allowLedgerFolder: join(fx.stateHome, "setup"),
        }),
      ).toEqual({ equal: true, differences: [] });
    });
  }

  test("interrupted revert after each revert step for prior link resumes and finishes on second revert", () => {
    for (const step of [
      "after-tmp-unlink",
      "after-link-tmp",
      "after-link-rename",
    ] as const) {
      const fx = createHarnessCutoverFixture(`setup-hc-int-link-${step}-`);
      cleanupPaths.push(fx.root);
      const before = captureFingerprint(fx.home);
      if (step === "after-tmp-unlink") {
        const dest = join(fx.home, ".claude", "CLAUDE.md");
        const origTarget = join(
          fx.checkout,
          "config",
          "agents",
          "claude",
          "CLAUDE.md",
        );
        const ledgerDir = join(
          fx.stateHome,
          "setup",
          "migration",
          "harness-cutover-int-link-tmp",
        );
        writeFileSync(`${dest}.setup-tmp`, "# New pointer\n", { mode: 0o600 });
        writeLedger(ledgerDir, [
          {
            step: "harness-cutover",
            action: "file",
            destination: dest,
            before: { ...statMetadata(dest), linkTarget: origTarget },
            after: missingMetadata(),
            state: "started",
          },
        ]);
      } else {
        expect(runHarnessMigration(fx, "apply").exitCode).toBe(0);
      }

      const crashed = runCrashRevertWorker(fx, `symlink:${step}`);
      expect(crashed.exitCode).toBe(99);

      const resumed = runHarnessMigration(fx, "revert");
      expect(resumed.exitCode).toBe(0);
      expect(resumed.parsed).toMatchObject({
        result: { outcome: "success", causeCode: "SUCCESS_COMPLETED" },
      });
      expect(
        compareFingerprints(before, captureFingerprint(fx.home), {
          afterRevert: true,
          allowLedgerFolder: join(fx.stateHome, "setup"),
        }),
      ).toEqual({ equal: true, differences: [] });
    }
  });

  test("interrupted revert after each revert step for prior real file resumes and finishes on second revert", () => {
    for (const step of [
      "after-backup-rename",
      "after-tmp-unlink",
      "after-backup-unlink",
    ] as const) {
      const fx = createHarnessCutoverFixture(`setup-hc-int-file-${step}-`);
      cleanupPaths.push(fx.root);
      const dest = join(fx.home, ".claude", "settings.json");
      const origInode = lstatSync(dest, { bigint: true }).ino;
      const before = captureFingerprint(fx.home);

      if (step === "after-backup-rename") {
        expect(runHarnessMigration(fx, "apply").exitCode).toBe(0);
      } else {
        const ledgerDir = join(
          fx.stateHome,
          "setup",
          "migration",
          `harness-cutover-int-${step}`,
        );
        mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
        const backupPath = join(ledgerDir, "backup-0");
        linkSync(dest, backupPath);
        if (step === "after-tmp-unlink") {
          writeFileSync(`${dest}.setup-tmp`, '{"tmp":true}\n', { mode: 0o644 });
        }
        writeLedger(ledgerDir, [
          {
            step: "harness-cutover",
            action: "file",
            destination: dest,
            before: statMetadata(dest, backupPath),
            after: missingMetadata(),
            state: "started",
          },
        ]);
      }

      const crashed = runCrashRevertWorker(fx, `file:${step}`);
      expect(crashed.exitCode).toBe(99);

      const resumed = runHarnessMigration(fx, "revert");
      expect(resumed.exitCode).toBe(0);
      expect(resumed.parsed).toMatchObject({
        result: { outcome: "success", causeCode: "SUCCESS_COMPLETED" },
      });
      expect(lstatSync(dest, { bigint: true }).ino).toBe(origInode);
      expect(
        compareFingerprints(before, captureFingerprint(fx.home), {
          afterRevert: true,
          allowLedgerFolder: join(fx.stateHome, "setup"),
        }),
      ).toEqual({ equal: true, differences: [] });
    }
  });

  test("refuses revert with DOMAIN_MIGRATION_REVERT_CONFLICT and nothing changed when a destination changed after apply", () => {
    const fx = createHarnessCutoverFixture("setup-hc-post-change-");
    cleanupPaths.push(fx.root);
    expect(runHarnessMigration(fx, "apply").exitCode).toBe(0);

    const pointerDest = join(fx.home, ".claude", "CLAUDE.md");
    writeFileSync(
      pointerDest,
      `${readFileSync(pointerDest, "utf8")}# edited\n`,
    );

    const before = captureFingerprint(fx.home);
    const revertRun = runHarnessMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(revertRun.exitCode).toBe(3);
    expect(revertRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_REVERT_CONFLICT",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });

    const ledgerDir = findHarnessCutoverLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Missing ledger dir.");
    const rows = readLedgerRows(ledgerDir);
    expect(rows.length).toBe(5);
    expect(rows.every((row) => row.state === "done")).toBe(true);
  });

  test("refuses revert with DOMAIN_MIGRATION_REVERT_CONFLICT when a prior real file changed after apply, and refuses second revert with DOMAIN_MIGRATION_ALREADY_REVERTED", () => {
    const fx = createHarnessCutoverFixture("setup-hc-file-post-change-");
    cleanupPaths.push(fx.root);
    expect(runHarnessMigration(fx, "apply").exitCode).toBe(0);

    const settingsPath = join(fx.home, ".claude", "settings.json");
    const originalApplied = readFileSync(settingsPath, "utf8");
    writeFileSync(settingsPath, `${originalApplied}\n`);

    const beforeConflict = captureFingerprint(fx.home);
    const conflictRun = runHarnessMigration(fx, "revert");
    expect(conflictRun.exitCode).toBe(3);
    expect(conflictRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_REVERT_CONFLICT",
      },
    });
    expect(
      compareFingerprints(beforeConflict, captureFingerprint(fx.home)),
    ).toEqual({
      equal: true,
      differences: [],
    });

    const fx2 = createHarnessCutoverFixture("setup-hc-double-revert-");
    cleanupPaths.push(fx2.root);
    expect(runHarnessMigration(fx2, "apply").exitCode).toBe(0);
    expect(runHarnessMigration(fx2, "revert").exitCode).toBe(0);

    const beforeSecond = captureFingerprint(fx2.home);
    const secondRevert = runHarnessMigration(fx2, "revert");
    expect(secondRevert.exitCode).toBe(3);
    expect(secondRevert.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_ALREADY_REVERTED",
      },
    });
    expect(
      compareFingerprints(beforeSecond, captureFingerprint(fx2.home)),
    ).toEqual({
      equal: true,
      differences: [],
    });
  });
});
