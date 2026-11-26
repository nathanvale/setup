import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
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
import { git } from "./support/git-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

describe("migration config-split round 4 ledger durability and links (MAG-227)", () => {
  test("3a: ledger write stops on short/zero write before rename and keeps old ledger intact", () => {
    const root = testFolder("setup-r4-ledger-partial-");
    cleanupPaths.push(root);
    const stateRoot = join(root, "state", "setup");
    const handle = createLedgerDir(stateRoot, "config-split");

    const initialRow = {
      step: "config-split" as const,
      action: "link" as const,
      destination: join(root, ".config", "gh", "config.yml"),
      before: missingEntryState(join(root, "src")),
      after: missingEntryState(),
      state: "planned" as const,
    };
    writeLedgerRows(handle, [initialRow]);
    const originalBytes = readFileSync(handle.ledgerPath, "utf8");

    let renameCalled = false;
    let writeCount = 0;
    const partialFs: LedgerFs = {
      mkdirSync,
      chmodSync,
      openSync,
      writeSync: (fd, buffer, offset, length) => {
        writeCount += 1;
        if (writeCount === 1) {
          return writeSync(fd, buffer, offset, Math.min(8, length), null);
        }
        return 0;
      },
      fsyncSync,
      closeSync,
      renameSync: (oldPath, newPath) => {
        renameCalled = true;
        renameSync(oldPath, newPath);
      },
    };

    expect(() =>
      writeLedgerRows(handle, [{ ...initialRow, state: "done" }], partialFs),
    ).toThrow("Short write to");
    expect(renameCalled).toBe(false);
    expect(readFileSync(handle.ledgerPath, "utf8")).toBe(originalBytes);
  });

  test("3b: ledger write interrupted between write and rename keeps old ledger intact, and reverted.json also loops short writes", () => {
    const root = testFolder("setup-r4-ledger-fsync-fail-");
    cleanupPaths.push(root);
    const stateRoot = join(root, "state", "setup");
    const handle = createLedgerDir(stateRoot, "config-split");

    const initialRow = {
      step: "config-split" as const,
      action: "link" as const,
      destination: join(root, ".config", "gh", "config.yml"),
      before: missingEntryState(join(root, "src")),
      after: missingEntryState(),
      state: "planned" as const,
    };
    writeLedgerRows(handle, [initialRow]);
    const originalBytes = readFileSync(handle.ledgerPath, "utf8");

    let renameCalled = false;
    const interruptedFs: LedgerFs = {
      mkdirSync,
      chmodSync,
      openSync,
      writeSync,
      fsyncSync: () => {
        throw new Error("Simulated interruption before rename");
      },
      closeSync,
      renameSync: (oldPath, newPath) => {
        renameCalled = true;
        renameSync(oldPath, newPath);
      },
    };

    expect(() =>
      writeLedgerRows(
        handle,
        [{ ...initialRow, state: "done" }],
        interruptedFs,
      ),
    ).toThrow("Simulated interruption before rename");
    expect(renameCalled).toBe(false);
    expect(readFileSync(handle.ledgerPath, "utf8")).toBe(originalBytes);

    let chunkedCalls = 0;
    const chunkedFs: LedgerFs = {
      mkdirSync,
      chmodSync,
      openSync,
      writeSync: (fd, buffer, offset, length) => {
        chunkedCalls += 1;
        return writeSync(fd, buffer, offset, Math.min(7, length), null);
      },
      fsyncSync,
      closeSync,
      renameSync,
    };

    markLedgerReverted(handle, { step: "config-split", ok: true }, chunkedFs);
    expect(chunkedCalls).toBeGreaterThan(1);
    expect(JSON.parse(readFileSync(handle.revertedPath, "utf8"))).toEqual({
      step: "config-split",
      ok: true,
    });
  });

  test("5a: absolute links to moved runtime targets and external targets resolve after apply and after revert", () => {
    const fx = createConfigSplitFixture("setup-r4-abs-link-");
    cleanupPaths.push(fx.root);

    const opConfigCheckout = join(fx.checkoutConfig, "op", "config");
    symlinkSync(opConfigCheckout, join(fx.checkoutConfig, "abs"));
    const nestedDir = join(fx.checkoutConfig, "op", "sub");
    mkdirSync(nestedDir, { recursive: true });
    symlinkSync(opConfigCheckout, join(nestedDir, "abs-nested"));
    const outsideFile = join(fx.home, "external-abs.txt");
    writeFileSync(outsideFile, "EXT\n");
    symlinkSync(outsideFile, join(fx.checkoutConfig, "abs-ext"));

    const opInodeBefore = lstatSync(opConfigCheckout, { bigint: true }).ino;
    const before = captureFingerprint(fx.home);

    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const absResolvedAfterApply = realpathSync(join(fx.homeConfig, "abs"));
    expect(absResolvedAfterApply).toBe(
      realpathSync(join(fx.homeConfig, "op", "config")),
    );
    expect(lstatSync(absResolvedAfterApply, { bigint: true }).ino).toBe(
      opInodeBefore,
    );
    expect(realpathSync(join(fx.homeConfig, "op", "sub", "abs-nested"))).toBe(
      realpathSync(join(fx.homeConfig, "op", "config")),
    );
    expect(realpathSync(join(fx.homeConfig, "abs-ext"))).toBe(
      realpathSync(outsideFile),
    );

    expect(runMigration(fx, "revert").exitCode).toBe(0);

    const absResolvedAfterRevert = realpathSync(join(fx.homeConfig, "abs"));
    expect(absResolvedAfterRevert).toBe(realpathSync(opConfigCheckout));
    expect(lstatSync(absResolvedAfterRevert, { bigint: true }).ino).toBe(
      opInodeBefore,
    );
    expect(realpathSync(join(fx.homeConfig, "op", "sub", "abs-nested"))).toBe(
      realpathSync(opConfigCheckout),
    );
    expect(realpathSync(join(fx.homeConfig, "abs-ext"))).toBe(
      realpathSync(outsideFile),
    );
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  test("5b: tracked symlink pointing at a runtime entry resolves to the same file after apply and after revert", () => {
    const fx = createConfigSplitFixture("setup-r4-tracked-runtime-link-");
    cleanupPaths.push(fx.root);

    const trackedLink = join(fx.checkoutConfig, "herdr", "current");
    symlinkSync("session.json", trackedLink);
    git(fx.checkout, "add", "--", "config/herdr/current");
    git(
      fx.checkout,
      "commit",
      "--quiet",
      "-m",
      "track symlink to runtime file",
    );

    const sessionCheckout = join(fx.checkoutConfig, "herdr", "session.json");
    const sessionInodeBefore = lstatSync(sessionCheckout, { bigint: true }).ino;
    const before = captureFingerprint(fx.home);

    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const currentResolvedAfterApply = realpathSync(
      join(fx.homeConfig, "herdr", "current"),
    );
    expect(currentResolvedAfterApply).toBe(
      realpathSync(join(fx.homeConfig, "herdr", "session.json")),
    );
    expect(lstatSync(currentResolvedAfterApply, { bigint: true }).ino).toBe(
      sessionInodeBefore,
    );

    expect(runMigration(fx, "revert").exitCode).toBe(0);

    const currentResolvedAfterRevert = realpathSync(
      join(fx.homeConfig, "herdr", "current"),
    );
    expect(currentResolvedAfterRevert).toBe(realpathSync(sessionCheckout));
    expect(lstatSync(currentResolvedAfterRevert, { bigint: true }).ino).toBe(
      sessionInodeBefore,
    );
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  test("5c: tracked symlink inside an otherwise pure-tracked folder pointing at a runtime entry resolves after apply and revert", () => {
    const fx = createConfigSplitFixture("setup-r4-tracked-dir-runtime-link-");
    cleanupPaths.push(fx.root);

    const pureDir = join(fx.checkoutConfig, "ghostty");
    symlinkSync("../op/config", join(pureDir, "op-ref"));
    symlinkSync("ghostty", join(fx.checkoutConfig, "ghostty-alias"));
    git(
      fx.checkout,
      "add",
      "--",
      "config/ghostty/op-ref",
      "config/ghostty-alias",
    );
    git(
      fx.checkout,
      "commit",
      "--quiet",
      "-m",
      "track symlink in ghostty to op",
    );

    const opConfigCheckout = join(fx.checkoutConfig, "op", "config");
    const opInodeBefore = lstatSync(opConfigCheckout, { bigint: true }).ino;
    const before = captureFingerprint(fx.home);

    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const resolvedAfterApply = realpathSync(
      join(fx.homeConfig, "ghostty", "op-ref"),
    );
    expect(resolvedAfterApply).toBe(
      realpathSync(join(fx.homeConfig, "op", "config")),
    );
    expect(lstatSync(resolvedAfterApply, { bigint: true }).ino).toBe(
      opInodeBefore,
    );
    expect(realpathSync(join(fx.homeConfig, "ghostty-alias", "op-ref"))).toBe(
      realpathSync(join(fx.homeConfig, "op", "config")),
    );

    expect(runMigration(fx, "revert").exitCode).toBe(0);

    const resolvedAfterRevert = realpathSync(
      join(fx.homeConfig, "ghostty", "op-ref"),
    );
    expect(resolvedAfterRevert).toBe(realpathSync(opConfigCheckout));
    expect(realpathSync(join(fx.homeConfig, "ghostty-alias", "op-ref"))).toBe(
      realpathSync(opConfigCheckout),
    );
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });
});
