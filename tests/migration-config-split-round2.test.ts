import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  createLedgerDir,
  type LedgerFs,
} from "../src/migration/ledger/store.ts";
import {
  createConfigSplitFixture,
  createFifo,
  findConfigSplitLedgerDir,
  readLedgerRows,
  runMigration,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { migrationApplyPauseWorkerPath } from "./support/migration-apply-pause-worker.ts";
import { testFolder } from "./support/test-folder.ts";

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

type PausedWorker = {
  readonly child: ReturnType<typeof Bun.spawn>;
  readonly release: () => Promise<{
    readonly exitCode: number;
    readonly parsed: unknown;
  }>;
  readonly killIfRunning: () => Promise<void>;
};

async function waitForReady(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("READY\n")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value);
  }
  reader.releaseLock();
  expect(seen).toContain("READY\n");
}

async function spawnPausedBeforeTx(
  action: "apply" | "revert",
  env: Readonly<Record<string, string>>,
): Promise<PausedWorker> {
  const child = Bun.spawn(
    [
      process.execPath,
      "run",
      migrationApplyPauseWorkerPath,
      `before-tx-${action}`,
    ],
    {
      env: {
        ...process.env,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
        ...env,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  await waitForReady(child.stderr);
  return {
    child,
    release: async () => {
      await child.stdin.end();
      const [exitCode, stdout] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
      ]);
      const parsed: unknown =
        stdout.trim().length > 0 ? JSON.parse(stdout) : null;
      return { exitCode, parsed };
    },
    killIfRunning: async () => {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
    },
  };
}

function listConfigSplitLedgers(stateHome: string): readonly string[] {
  const migrationDir = join(stateHome, "setup", "migration");
  if (!existsSync(migrationDir)) return [];
  return readdirSync(migrationDir)
    .filter((name) => name.startsWith("config-split-"))
    .sort();
}

function writeLedgerJsonl(
  ledgerPath: string,
  rows: readonly Record<string, unknown>[],
): void {
  const content = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileSync(ledgerPath, content, { mode: 0o600 });
}

function readCauseCode(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) return "";
  const result: unknown = Reflect.get(parsed, "result");
  if (typeof result !== "object" || result === null) return "";
  const causeCode: unknown = Reflect.get(result, "causeCode");
  return typeof causeCode === "string" ? causeCode : "";
}

describe("migration config-split lock validation, path confinement, root link, and durability (MAG-227 round 2)", () => {
  test("1a: two concurrent apply runs complete once, create one ledger, and revert restores before Fingerprint", async () => {
    const fx = createConfigSplitFixture("setup-race-apply-");
    cleanupPaths.push(fx.root);
    const before = captureFingerprint(fx.home);

    const first = await spawnPausedBeforeTx("apply", fx.env);
    const second = await spawnPausedBeforeTx("apply", fx.env);
    try {
      const [r1, r2] = await Promise.all([first.release(), second.release()]);
      const exits = [r1.exitCode, r2.exitCode].sort((a, b) => a - b);
      expect(exits).toEqual([0, 3]);

      const loser = r1.exitCode === 3 ? r1 : r2;
      expect([
        "DOMAIN_MIGRATION_HELD",
        "DOMAIN_MIGRATION_LEDGER_EXISTS",
        "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
      ]).toContain(readCauseCode(loser.parsed));
      expect(listConfigSplitLedgers(fx.stateHome)).toHaveLength(1);
    } finally {
      await Promise.all([first.killIfRunning(), second.killIfRunning()]);
    }

    const revertRun = runMigration(fx, "revert");
    expect(revertRun.exitCode).toBe(0);
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  test("1b: two concurrent revert runs complete once with no stray ~/.config.setup-new", async () => {
    const fx = createConfigSplitFixture("setup-race-revert-");
    cleanupPaths.push(fx.root);
    const before = captureFingerprint(fx.home);
    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const first = await spawnPausedBeforeTx("revert", fx.env);
    const second = await spawnPausedBeforeTx("revert", fx.env);
    try {
      const [r1, r2] = await Promise.all([first.release(), second.release()]);
      const exits = [r1.exitCode, r2.exitCode].sort((a, b) => a - b);
      expect(exits).toEqual([0, 3]);

      const loser = r1.exitCode === 3 ? r1 : r2;
      expect([
        "DOMAIN_MIGRATION_HELD",
        "DOMAIN_MIGRATION_ALREADY_REVERTED",
      ]).toContain(readCauseCode(loser.parsed));
    } finally {
      await Promise.all([first.killIfRunning(), second.killIfRunning()]);
    }

    expect(existsSync(`${fx.homeConfig}.setup-new`)).toBe(false);
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  test("1c: FIFO created after apply preflight but before first change declines with nothing moved and no ledger", async () => {
    const fx = createConfigSplitFixture("setup-late-fifo-");
    cleanupPaths.push(fx.root);

    const worker = await spawnPausedBeforeTx("apply", fx.env);
    try {
      createFifo(join(fx.checkoutConfig, "herdr", "late.pipe"));
      const before = captureFingerprint(fx.home);
      const outcome = await worker.release();

      expect(outcome.exitCode).toBe(3);
      expect(readCauseCode(outcome.parsed)).toBe(
        "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
      );
      expect(lstatSync(fx.homeConfig).isSymbolicLink()).toBe(true);
      expect(existsSync(`${fx.homeConfig}.setup-new`)).toBe(false);
      expect(existsSync(join(fx.stateHome, "setup", "migration"))).toBe(false);
      expect(findConfigSplitLedgerDir(fx.stateHome)).toBeNull();
      expect(
        compareFingerprints(before, captureFingerprint(fx.home), {
          allowLedgerFolder: join(fx.stateHome, "setup"),
        }),
      ).toEqual({ equal: true, differences: [] });
    } finally {
      await worker.killIfRunning();
    }
  });

  test("1d: external edit made after revert preflight but before first change declines with nothing changed", async () => {
    const fx = createConfigSplitFixture("setup-late-revert-edit-");
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const ledgerDir = findConfigSplitLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Missing ledger dir.");

    const worker = await spawnPausedBeforeTx("revert", fx.env);
    try {
      chmodSync(join(fx.homeConfig, "gh", "hosts.yml"), 0o644);
      const before = captureFingerprint(fx.home);
      const outcome = await worker.release();

      expect(outcome.exitCode).toBe(3);
      expect(readCauseCode(outcome.parsed)).toBe(
        "DOMAIN_MIGRATION_REVERT_CONFLICT",
      );
      expect(existsSync(join(ledgerDir, "reverted.json"))).toBe(false);
      expect(existsSync(`${fx.homeConfig}.setup-new`)).toBe(false);
      expect(
        compareFingerprints(before, captureFingerprint(fx.home), {
          allowLedgerFolder: join(fx.stateHome, "setup", "kernel"),
        }),
      ).toEqual({ equal: true, differences: [] });
    } finally {
      await worker.killIfRunning();
    }
  });

  test("2a: refuses revert when child sourcePath is edited to checkoutConfig/escape-dir/x linking outside", () => {
    const fx = createConfigSplitFixture("setup-escape-link-src-");
    const outside = testFolder("setup-outside-escape-");
    cleanupPaths.push(fx.root, outside);
    symlinkSync(outside, join(fx.checkoutConfig, "escape-dir"));

    expect(runMigration(fx, "apply").exitCode).toBe(0);
    const ledgerDir = findConfigSplitLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Missing ledger dir.");

    const rows = readLedgerRows(ledgerDir);
    const moveRow = rows.find((row) => row.action === "move");
    expect(moveRow).toBeDefined();
    if (moveRow === undefined) throw new Error("Missing move row.");
    const beforeField = moveRow.before;
    if (typeof beforeField !== "object" || beforeField === null) {
      throw new Error("Missing before field.");
    }
    moveRow.before = {
      ...beforeField,
      sourcePath: join(fx.checkoutConfig, "escape-dir", "x"),
    };
    writeLedgerJsonl(join(ledgerDir, "ledger.jsonl"), rows);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");

    expect(revertRun.exitCode).toBe(3);
    expect(readCauseCode(revertRun.parsed)).toBe(
      "DOMAIN_MIGRATION_LEDGER_INVALID",
    );
    expect(existsSync(join(outside, "x"))).toBe(false);
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("2b: refuses revert when a mixed checkout folder is replaced by a symlink to an outside folder after apply", () => {
    const fx = createConfigSplitFixture("setup-mixed-link-swap-");
    const outside = testFolder("setup-outside-mixed-");
    cleanupPaths.push(fx.root, outside);

    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const ghCheckoutDir = join(fx.checkoutConfig, "gh");
    const backupGhDir = join(fx.root, "gh-backup");
    renameSync(ghCheckoutDir, backupGhDir);
    symlinkSync(outside, ghCheckoutDir);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");

    expect(revertRun.exitCode).toBe(3);
    expect(readCauseCode(revertRun.parsed)).toBe(
      "DOMAIN_MIGRATION_REVERT_CONFLICT",
    );
    expect(readdirSync(outside)).toEqual([]);
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("3: declines plan and apply when ~/.config points through an alias symlink", () => {
    const fx = createConfigSplitFixture("setup-root-alias-");
    cleanupPaths.push(fx.root);

    const aliasPath = join(fx.home, "config-alias");
    symlinkSync(join("code", "dotfiles", "config"), aliasPath);
    unlinkSync(fx.homeConfig);
    symlinkSync("config-alias", fx.homeConfig);

    const before = captureFingerprint(fx.home);
    const planRun = runMigration(fx, "plan");
    expect(planRun.exitCode).toBe(3);
    expect(readCauseCode(planRun.parsed)).toBe(
      "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
    );

    const applyRun = runMigration(fx, "apply");
    expect(applyRun.exitCode).toBe(3);
    expect(readCauseCode(applyRun.parsed)).toBe(
      "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
    );
    expect(findConfigSplitLedgerDir(fx.stateHome)).toBeNull();
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("3b: accepts equivalent relative root link code/dotfiles/config for plan, apply, and revert", () => {
    const fx = createConfigSplitFixture("setup-root-relative-");
    cleanupPaths.push(fx.root);
    unlinkSync(fx.homeConfig);
    symlinkSync("code/dotfiles/config", fx.homeConfig);

    const before = captureFingerprint(fx.home);
    expect(runMigration(fx, "plan").exitCode).toBe(0);
    expect(runMigration(fx, "apply").exitCode).toBe(0);
    expect(runMigration(fx, "revert").exitCode).toBe(0);
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  test("4: createLedgerDir fsyncs stateRoot, stateRoot/migration, and the run folder after each child creation", () => {
    const root = testFolder("setup-ledger-parents-fsync-");
    cleanupPaths.push(root);
    const stateRoot = join(root, "state", "setup");
    const migrationDir = join(stateRoot, "migration");

    const ops: string[] = [];
    const fdPaths = new Map<number, string>();
    const spyFs: LedgerFs = {
      mkdirSync: (targetPath, options) => {
        ops.push(`mkdir:${targetPath}`);
        return mkdirSync(targetPath, options);
      },
      chmodSync,
      openSync: (targetPath, flags, mode) => {
        const fd = openSync(targetPath, flags, mode);
        fdPaths.set(fd, targetPath);
        return fd;
      },
      writeSync,
      fsyncSync: (fd) => {
        ops.push(`fsync:${fdPaths.get(fd) ?? "unknown"}`);
        fsyncSync(fd);
      },
      closeSync: (fd) => {
        fdPaths.delete(fd);
        closeSync(fd);
      },
      renameSync: (oldPath, newPath) => {
        ops.push(`rename:${oldPath}->${newPath}`);
        renameSync(oldPath, newPath);
      },
    };

    const handle = createLedgerDir(stateRoot, "config-split", spyFs);

    const mkdirStateRootIdx = ops.indexOf(`mkdir:${stateRoot}`);
    const fsyncStateParentIdx = ops.lastIndexOf(`fsync:${join(root, "state")}`);
    const mkdirMigrationIdx = ops.indexOf(`mkdir:${migrationDir}`);
    const fsyncStateRootIdx = ops.lastIndexOf(`fsync:${stateRoot}`);
    const mkdirRunIdx = ops.indexOf(`mkdir:${handle.dir}`);
    const fsyncRunIdx = ops.indexOf(`fsync:${handle.dir}`);
    const fsyncMigrationIdx = ops.lastIndexOf(`fsync:${migrationDir}`);

    expect(mkdirStateRootIdx).toBeGreaterThanOrEqual(0);
    expect(fsyncStateParentIdx).toBeGreaterThan(mkdirStateRootIdx);
    expect(mkdirMigrationIdx).toBeGreaterThan(mkdirStateRootIdx);
    expect(fsyncStateRootIdx).toBeGreaterThan(mkdirMigrationIdx);
    expect(mkdirRunIdx).toBeGreaterThan(mkdirMigrationIdx);
    expect(fsyncRunIdx).toBeGreaterThan(mkdirRunIdx);
    expect(fsyncMigrationIdx).toBeGreaterThan(mkdirRunIdx);
  });
});
