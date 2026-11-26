import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  createConfigSplitFixture,
  createFifo,
  createListeningUnixSocket,
  isSocketReachableAt,
  runMigration,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";

const cleanupPaths: string[] = [];
const activeClosers: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const closer = activeClosers.pop();
    if (closer !== undefined) await closer();
  }
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

describe("migration config-split gates and R3-F1 (AC-09)", () => {
  test("R3-F1: refuses plan and direct apply on listening socket under linked runtime folder and keeps socket reachable", async () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const holderDir = join(fx.checkout, "socket-holder", "run");
    mkdirSync(holderDir, { recursive: true });
    const actualSocketPath = join(holderDir, "live.sock");
    const sock = await createListeningUnixSocket(actualSocketPath);
    activeClosers.push(sock.close);

    unlinkSync(join(fx.checkoutConfig, "runtime-link"));
    symlinkSync("../socket-holder", join(fx.checkoutConfig, "runtime-link"));

    const socketViaConfig = join(
      fx.homeConfig,
      "runtime-link",
      "run",
      "live.sock",
    );
    expect(isSocketReachableAt(socketViaConfig, actualSocketPath)).toBe(true);

    const before = captureFingerprint(fx.home);
    const planRun = runMigration(fx, "plan");
    expect(planRun.exitCode).toBe(3);
    expect(planRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
      },
    });
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
    expect(isSocketReachableAt(socketViaConfig, actualSocketPath)).toBe(true);

    const applyRun = runMigration(fx, "apply");
    expect(applyRun.exitCode).toBe(3);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
      },
    });
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
    expect(isSocketReachableAt(socketViaConfig, actualSocketPath)).toBe(true);
  });

  test("direct apply refuses when ~/.config is not the whole-folder link with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    unlinkSync(fx.homeConfig);
    mkdirSync(fx.homeConfig, { recursive: true });

    const before = captureFingerprint(fx.home);
    const applyRun = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(applyRun.exitCode).toBe(3);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("direct apply refuses a pipe deep in a mixed folder with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    createFifo(join(fx.checkoutConfig, "gh", "nested", "deep.pipe"));

    const before = captureFingerprint(fx.home);
    const applyRun = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(applyRun.exitCode).toBe(3);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("direct apply refuses when an existing ledger is present with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const ledgerDir = join(
      fx.stateHome,
      "setup",
      "migration",
      "config-split-prior",
    );
    mkdirSync(ledgerDir, { recursive: true });
    writeFileSync(join(ledgerDir, "ledger.jsonl"), "{}\n", { mode: 0o600 });

    const before = captureFingerprint(fx.home);
    const applyRun = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(applyRun.exitCode).toBe(3);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_LEDGER_EXISTS",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("plan passes, then a socket is created before apply, and apply refuses with Fingerprint unchanged", async () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);

    const planRun = runMigration(fx, "plan");
    expect(planRun.exitCode).toBe(0);

    const sock = await createListeningUnixSocket(
      join(fx.checkoutConfig, "herdr", "late.sock"),
    );
    activeClosers.push(sock.close);

    const before = captureFingerprint(fx.home);
    const applyRun = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(applyRun.exitCode).toBe(3);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("plan handles a symlink loop in a runtime folder without hanging", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const loopDir = join(fx.checkoutConfig, "loop-runtime");
    mkdirSync(loopDir, { recursive: true });
    symlinkSync(loopDir, join(loopDir, "self"));

    const before = captureFingerprint(fx.home);
    const planRun = runMigration(fx, "plan");
    const after = captureFingerprint(fx.home);

    expect(planRun.exitCode).toBe(0);
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });
});
