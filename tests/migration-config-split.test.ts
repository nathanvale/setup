import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  createConfigSplitFixture,
  createFifo,
  createListeningUnixSocket,
  fileModeOctal,
  findConfigSplitLedgerDir,
  runMigration,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { git } from "./support/git-fixture.ts";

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

describe("migration config-split core and ported U10a cases (AC-09)", () => {
  test("plan is read-only and leaves the Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const before = captureFingerprint(fx.home);

    const run = runMigration(fx, "plan");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(0);
    expect(run.parsed).toMatchObject({
      result: {
        outcome: "success",
        causeCode: "SUCCESS_UNCHANGED",
      },
    });
    expect(findConfigSplitLedgerDir(fx.stateHome)).toBeNull();
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("forward and back round trip preserves tracked links, runtime state, secrets, relative links, and post-apply entries", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const hostsInodeBefore = lstatSync(
      join(fx.checkoutConfig, "gh", "hosts.yml"),
      { bigint: true },
    ).ino;
    const opInodeBefore = lstatSync(join(fx.checkoutConfig, "op"), {
      bigint: true,
    }).ino;
    const before = captureFingerprint(fx.home);

    const applyRun = runMigration(fx, "apply");
    expect(applyRun.exitCode).toBe(0);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "success",
        causeCode: "SUCCESS_COMPLETED",
      },
    });

    const homeStat = lstatSync(fx.homeConfig);
    expect(homeStat.isDirectory()).toBe(true);
    expect(homeStat.isSymbolicLink()).toBe(false);

    const remainingUntracked = git(
      fx.checkout,
      "ls-files",
      "--others",
      "config",
    );
    expect(remainingUntracked).toBe("");

    const trackedList = git(fx.checkout, "ls-files", "config")
      .split("\n")
      .filter((line) => line.length > 0);
    expect(trackedList.length).toBe(14);
    for (const trackedPath of trackedList) {
      const rel = trackedPath.slice("config/".length);
      const dest = join(fx.homeConfig, rel);
      expect(existsSync(dest) || lstatSync(dest).isSymbolicLink()).toBe(true);
    }

    expect(lstatSync(join(fx.homeConfig, "gh")).isDirectory()).toBe(true);
    expect(lstatSync(join(fx.homeConfig, "gh")).isSymbolicLink()).toBe(false);
    expect(
      lstatSync(join(fx.homeConfig, "gh", "config.yml")).isSymbolicLink(),
    ).toBe(true);
    const movedHosts = lstatSync(join(fx.homeConfig, "gh", "hosts.yml"), {
      bigint: true,
    });
    expect(movedHosts.isSymbolicLink()).toBe(false);
    expect(Number(movedHosts.mode & 0o7777n)).toBe(0o600);
    expect(movedHosts.ino).toBe(hostsInodeBefore);

    const movedOp = lstatSync(join(fx.homeConfig, "op"), { bigint: true });
    expect(Number(movedOp.mode & 0o7777n)).toBe(0o700);
    expect(movedOp.ino).toBe(opInodeBefore);

    const runtimeLinkTarget = readlinkSync(join(fx.homeConfig, "runtime-link"));
    expect(resolve(fx.homeConfig, runtimeLinkTarget)).toBe(
      join(fx.checkout, "agents", "claude", "context"),
    );

    const ledgerDir = findConfigSplitLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Expected ledger directory.");
    const ledgerPath = join(ledgerDir, "ledger.jsonl");
    expect(fileModeOctal(ledgerPath)).toBe(0o600);
    const ledgerText = readFileSync(ledgerPath, "utf8");
    expect(ledgerText.includes("SYNTHETIC")).toBe(false);
    expect(ledgerText.includes("hosts.yml")).toBe(true);
    expect(ledgerText.includes("op")).toBe(true);

    writeFileSync(join(fx.homeConfig, "new-root-tool.json"), "NEW\n");
    writeFileSync(join(fx.homeConfig, "gh", "new-in-created.yml"), "NEW\n");
    writeFileSync(
      join(fx.homeConfig, "herdr", "sessions", "new-in-moved.json"),
      "NEW\n",
    );

    const revertRun = runMigration(fx, "revert");
    expect(revertRun.exitCode).toBe(0);
    expect(revertRun.parsed).toMatchObject({
      result: {
        outcome: "success",
        causeCode: "SUCCESS_COMPLETED",
      },
    });

    expect(lstatSync(fx.homeConfig).isSymbolicLink()).toBe(true);
    expect(readlinkSync(fx.homeConfig)).toBe(fx.checkoutConfig);
    expect(readlinkSync(join(fx.checkoutConfig, "runtime-link"))).toBe(
      "../agents/claude/context",
    );

    const carriedPaths = [
      join(fx.checkoutConfig, "new-root-tool.json"),
      join(fx.checkoutConfig, "gh", "new-in-created.yml"),
      join(fx.checkoutConfig, "herdr", "sessions", "new-in-moved.json"),
    ];
    for (const carriedPath of carriedPaths) {
      expect(existsSync(carriedPath)).toBe(true);
      rmSync(carriedPath);
    }

    const after = captureFingerprint(fx.home);
    expect(
      compareFingerprints(before, after, {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  test("second apply after a finished run is declined with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const before = captureFingerprint(fx.home);
    const secondApply = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(secondApply.exitCode).toBe(3);
    expect(secondApply.parsed).toMatchObject({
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

  test("revert with no ledger is declined with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const before = captureFingerprint(fx.home);

    const revertRun = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(revertRun.exitCode).toBe(3);
    expect(revertRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_NO_LEDGER",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("refuses apply on socket nested in a pure-runtime folder with Fingerprint unchanged", async () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const sock = await createListeningUnixSocket(
      join(fx.checkoutConfig, "herdr-core", "run", "live.sock"),
    );
    activeClosers.push(sock.close);

    const before = captureFingerprint(fx.home);
    const run = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(3);
    expect(run.parsed).toMatchObject({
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

  test("refuses apply on socket at a mixed level with Fingerprint unchanged", async () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const sock = await createListeningUnixSocket(
      join(fx.checkoutConfig, "herdr", "live.sock"),
    );
    activeClosers.push(sock.close);

    const before = captureFingerprint(fx.home);
    const run = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(3);
    expect(run.parsed).toMatchObject({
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

  test("refuses apply on fifo deep in a mixed tree with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    createFifo(
      join(fx.checkoutConfig, "agents", "plugins", "connectors", "bin", "pipe"),
    );

    const before = captureFingerprint(fx.home);
    const run = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(3);
    expect(run.parsed).toMatchObject({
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

  test("refuses apply when an existing ledger is present with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const existingDir = join(
      fx.stateHome,
      "setup",
      "migration",
      "config-split-existing",
    );
    mkdirSync(existingDir, { recursive: true });
    writeFileSync(join(existingDir, "ledger.jsonl"), "{}\n", { mode: 0o600 });

    const before = captureFingerprint(fx.home);
    const run = runMigration(fx, "apply");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(3);
    expect(run.parsed).toMatchObject({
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

  test("refuses revert when moved entry mode changed with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);
    chmodSync(join(fx.homeConfig, "gh", "hosts.yml"), 0o644);

    const before = captureFingerprint(fx.home);
    const run = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(3);
    expect(run.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_REVERT_CONFLICT",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("refuses revert when post-apply entry collides with checkout with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);
    writeFileSync(join(fx.homeConfig, "clash"), "N");
    writeFileSync(join(fx.checkoutConfig, "clash"), "N");

    const before = captureFingerprint(fx.home);
    const run = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(3);
    expect(run.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_REVERT_CONFLICT",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("refuses revert on post-apply socket at root with Fingerprint unchanged", async () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);
    const sock = await createListeningUnixSocket(
      join(fx.homeConfig, "live.sock"),
    );
    activeClosers.push(sock.close);

    const before = captureFingerprint(fx.home);
    const run = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(3);
    expect(run.parsed).toMatchObject({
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

  test("refuses revert when installed link was replaced by an external file with Fingerprint unchanged", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);
    const dest = join(fx.homeConfig, "gh", "config.yml");
    unlinkSync(dest);
    writeFileSync(dest, "EXTERNAL\n");

    const before = captureFingerprint(fx.home);
    const run = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(3);
    expect(run.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_REVERT_CONFLICT",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });
});
