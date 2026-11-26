import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  createLedgerDir,
  type LedgerFs,
  markLedgerReverted,
  writeLedgerRows,
} from "../src/migration/ledger/store.ts";
import { missingEntryState } from "../src/migration/ledger/types.ts";
import {
  createConfigSplitFixture,
  runMigration,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import { migrationApplyPauseWorkerPath } from "./support/migration-apply-pause-worker.ts";
import { testFolder } from "./support/test-folder.ts";

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

async function waitForReadyLine(
  stream: ReadableStream<Uint8Array>,
): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  while (!seen.includes("READY\n")) {
    const chunk = await reader.read();
    if (chunk.done) break;
    seen += decoder.decode(chunk.value);
  }
  reader.releaseLock();
  return seen;
}

describe("migration config-split process recovery and ledger durability (MAG-227 round 1)", () => {
  for (const killPoint of ["link", "move", "real-folder"] as const) {
    test(`5a: revert restores pre-apply Fingerprint after apply is SIGKILL'd at ${killPoint}`, async () => {
      const fx = createConfigSplitFixture(`setup-sigkill-${killPoint}-`);
      cleanupPaths.push(fx.root);
      const before = captureFingerprint(fx.home);

      const child = Bun.spawn(
        [process.execPath, "run", migrationApplyPauseWorkerPath, killPoint],
        {
          env: {
            ...process.env,
            BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
            ...fx.env,
          },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      try {
        const seen = await waitForReadyLine(child.stdout);
        expect(seen).toContain("READY\n");
        child.kill("SIGKILL");
        await child.exited;
      } finally {
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }

      const statusBefore = runSetupCli(["status", "--json"], fx.env);
      expect(statusBefore.exitCode).toBe(0);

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
    });
  }

  test("5b: revert is declined as held while apply is still running", async () => {
    const fx = createConfigSplitFixture("setup-held-apply-");
    cleanupPaths.push(fx.root);

    const child = Bun.spawn(
      [process.execPath, "run", migrationApplyPauseWorkerPath, "move"],
      {
        env: {
          ...process.env,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
          ...fx.env,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    try {
      const seen = await waitForReadyLine(child.stdout);
      expect(seen).toContain("READY\n");

      const revertRun = runMigration(fx, "revert");
      expect(revertRun.exitCode).toBe(3);
      expect(revertRun.parsed).toMatchObject({
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_MIGRATION_HELD",
        },
      });

      await child.stdin.end();
      const exitCode = await child.exited;
      expect(exitCode).toBe(0);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }
  });

  test("6: ledger creation and writes fsync parent folder after mkdir and after each rename", () => {
    const root = testFolder("setup-ledger-fsync-");
    cleanupPaths.push(root);
    const stateRoot = join(root, "state", "setup");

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
    const mkdirIdx = ops.indexOf(`mkdir:${handle.dir}`);
    const fsyncDirIdx = ops.indexOf(`fsync:${handle.dir}`);
    const fsyncParentIdx = ops.indexOf(`fsync:${dirname(handle.dir)}`);
    expect(mkdirIdx).toBeGreaterThanOrEqual(0);
    expect(fsyncDirIdx).toBeGreaterThan(mkdirIdx);
    expect(fsyncParentIdx).toBeGreaterThan(mkdirIdx);

    ops.length = 0;
    writeLedgerRows(
      handle,
      [
        {
          step: "config-split",
          action: "link",
          destination: join(root, ".config", "gh", "config.yml"),
          before: missingEntryState(join(root, "src")),
          after: missingEntryState(),
          state: "planned",
        },
      ],
      spyFs,
    );
    const ledgerTempFsyncIdx = ops.indexOf(`fsync:${handle.ledgerPath}.tmp`);
    const ledgerRenameIdx = ops.indexOf(
      `rename:${handle.ledgerPath}.tmp->${handle.ledgerPath}`,
    );
    const ledgerParentFsyncIdx = ops.lastIndexOf(`fsync:${handle.dir}`);
    expect(ledgerTempFsyncIdx).toBeGreaterThanOrEqual(0);
    expect(ledgerRenameIdx).toBeGreaterThan(ledgerTempFsyncIdx);
    expect(ledgerParentFsyncIdx).toBeGreaterThan(ledgerRenameIdx);

    ops.length = 0;
    markLedgerReverted(handle, { step: "config-split" }, spyFs);
    const revTempFsyncIdx = ops.indexOf(`fsync:${handle.revertedPath}.tmp`);
    const revRenameIdx = ops.indexOf(
      `rename:${handle.revertedPath}.tmp->${handle.revertedPath}`,
    );
    const revParentFsyncIdx = ops.lastIndexOf(`fsync:${handle.dir}`);
    expect(revTempFsyncIdx).toBeGreaterThanOrEqual(0);
    expect(revRenameIdx).toBeGreaterThan(revTempFsyncIdx);
    expect(revParentFsyncIdx).toBeGreaterThan(revRenameIdx);
  });
});
