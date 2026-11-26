import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import {
  createConfigSplitFixture,
  findConfigSplitLedgerDir,
  readLedgerRows,
  runMigration,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

function writeLedgerJsonl(
  ledgerPath: string,
  rows: readonly Record<string, unknown>[],
): void {
  const content = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
  writeFileSync(ledgerPath, content, { mode: 0o600 });
}

describe("migration config-split recovery and safety (MAG-227 round 1)", () => {
  test("1a: refuses revert when a ledger child destination escapes HOME", () => {
    const fx = createConfigSplitFixture("setup-escape-dest-");
    const outside = testFolder("setup-outside-");
    cleanupPaths.push(fx.root, outside);
    const outsideTarget = join(outside, "victim-dir");
    mkdirSync(outsideTarget, { recursive: true });
    writeFileSync(join(outsideTarget, "keep.txt"), "KEEP\n");

    expect(runMigration(fx, "apply").exitCode).toBe(0);
    const ledgerDir = findConfigSplitLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Missing ledger dir.");
    const rows = readLedgerRows(ledgerDir);
    const moveRow = rows.find((row) => row.action === "move");
    expect(moveRow).toBeDefined();
    if (moveRow === undefined) throw new Error("Missing move row.");
    moveRow.destination = join(fx.homeConfig, "..", "..", "escaped");
    writeLedgerJsonl(join(ledgerDir, "ledger.jsonl"), rows);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(revertRun.exitCode).toBe(3);
    expect(revertRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_LEDGER_INVALID",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
    expect(readFileSync(join(outsideTarget, "keep.txt"), "utf8")).toBe(
      "KEEP\n",
    );
  });

  test("1b: refuses revert when a ledger child sourcePath points outside ~/code/dotfiles/config", () => {
    const fx = createConfigSplitFixture("setup-escape-src-");
    const outside = testFolder("setup-outside-src-");
    cleanupPaths.push(fx.root, outside);
    const outsideFile = join(outside, "replaced.txt");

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
      throw new Error("Missing before object.");
    }
    moveRow.before = { ...beforeField, sourcePath: outsideFile };
    writeLedgerJsonl(join(ledgerDir, "ledger.jsonl"), rows);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(revertRun.exitCode).toBe(3);
    expect(revertRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_LEDGER_INVALID",
      },
    });
    expect(existsSync(outsideFile)).toBe(false);
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("1c: refuses revert when one fixture's state is used with another HOME", () => {
    const fxA = createConfigSplitFixture("setup-home-a-");
    const fxB = createConfigSplitFixture("setup-home-b-");
    cleanupPaths.push(fxA.root, fxB.root);

    expect(runMigration(fxA, "apply").exitCode).toBe(0);
    const beforeA = captureFingerprint(fxA.home);
    const beforeB = captureFingerprint(fxB.home);

    const crossRevert = runSetupCli(
      ["migration", "revert", "config-split", "--json"],
      {
        HOME: fxB.home,
        XDG_STATE_HOME: fxA.stateHome,
      },
    );

    expect(crossRevert.exitCode).toBe(3);
    expect(crossRevert.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_LEDGER_INVALID",
      },
    });
    expect(compareFingerprints(beforeA, captureFingerprint(fxA.home))).toEqual({
      equal: true,
      differences: [],
    });
    expect(compareFingerprints(beforeB, captureFingerprint(fxB.home))).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("1d: refuses revert when ledger.jsonl is a symlink", () => {
    const fx = createConfigSplitFixture("setup-link-ledger-file-");
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const ledgerDir = findConfigSplitLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Missing ledger dir.");
    const ledgerPath = join(ledgerDir, "ledger.jsonl");
    const realLedgerCopy = join(fx.root, "real-ledger.jsonl");
    renameSync(ledgerPath, realLedgerCopy);
    symlinkSync(realLedgerCopy, ledgerPath);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(revertRun.exitCode).toBe(3);
    expect(revertRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_LEDGER_INVALID",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("1e: refuses revert when the ledger folder is a symlink", () => {
    const fx = createConfigSplitFixture("setup-link-ledger-dir-");
    cleanupPaths.push(fx.root);
    expect(runMigration(fx, "apply").exitCode).toBe(0);

    const ledgerDir = findConfigSplitLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Missing ledger dir.");
    const movedDir = join(fx.root, "real-ledger-dir");
    renameSync(ledgerDir, movedDir);
    symlinkSync(movedDir, ledgerDir);

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");
    const after = captureFingerprint(fx.home);

    expect(revertRun.exitCode).toBe(3);
    expect(revertRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_LEDGER_INVALID",
      },
    });
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("2: relative link to moved runtime target and nested runtime link outside ~/.config both resolve after apply and revert", () => {
    const fx = createConfigSplitFixture("setup-rel-links-");
    cleanupPaths.push(fx.root);

    symlinkSync("op/config", join(fx.checkoutConfig, "alias"));

    const outsideFile = join(fx.home, "external-data.txt");
    writeFileSync(outsideFile, "EXTERNAL_DATA\n");
    const nestedDir = join(fx.checkoutConfig, "op", "nested");
    mkdirSync(nestedDir, { recursive: true });
    const nestedLink = join(nestedDir, "ext-link");
    symlinkSync(relative(nestedDir, outsideFile), nestedLink);

    const opConfigInodeBefore = lstatSync(
      join(fx.checkoutConfig, "op", "config"),
      { bigint: true },
    ).ino;
    const before = captureFingerprint(fx.home);

    const applyRun = runMigration(fx, "apply");
    expect(applyRun.exitCode).toBe(0);

    const aliasResolvedAfter = realpathSync(join(fx.homeConfig, "alias"));
    expect(aliasResolvedAfter).toBe(
      realpathSync(join(fx.homeConfig, "op", "config")),
    );
    expect(lstatSync(aliasResolvedAfter, { bigint: true }).ino).toBe(
      opConfigInodeBefore,
    );

    const nestedResolvedAfter = realpathSync(
      join(fx.homeConfig, "op", "nested", "ext-link"),
    );
    expect(nestedResolvedAfter).toBe(realpathSync(outsideFile));
    expect(readFileSync(nestedResolvedAfter, "utf8")).toBe("EXTERNAL_DATA\n");

    const revertRun = runMigration(fx, "revert");
    expect(revertRun.exitCode).toBe(0);

    expect(realpathSync(join(fx.homeConfig, "alias"))).toBe(
      realpathSync(join(fx.checkoutConfig, "op", "config")),
    );
    expect(realpathSync(join(fx.homeConfig, "op", "nested", "ext-link"))).toBe(
      realpathSync(outsideFile),
    );

    const after = captureFingerprint(fx.home);
    expect(
      compareFingerprints(before, after, {
        afterRevert: true,
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({ equal: true, differences: [] });
  });

  test("3: refuses revert when an unrelated file sits in ~/.config.setup-new at real-folder: before boundary", () => {
    const fx = createConfigSplitFixture("setup-staging-stray-");
    cleanupPaths.push(fx.root);

    expect(runMigration(fx, "apply").exitCode).toBe(0);
    const ledgerDir = findConfigSplitLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Missing ledger dir.");
    const rows = readLedgerRows(ledgerDir);
    const rootRow = rows[rows.length - 1];
    if (rootRow === undefined) throw new Error("Missing root row.");
    const stagingRoot = `${fx.homeConfig}.setup-new`;
    renameSync(fx.homeConfig, stagingRoot);
    symlinkSync(fx.checkoutConfig, fx.homeConfig);
    rootRow.state = "started";
    writeLedgerJsonl(join(ledgerDir, "ledger.jsonl"), rows);

    writeFileSync(join(stagingRoot, "unrelated.txt"), "STRAY\n");

    const before = captureFingerprint(fx.home);
    const revertRun = runMigration(fx, "revert");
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
  });

  test("4: refuses apply when a fixture git wrapper creates a FIFO while running", () => {
    const fx = createConfigSplitFixture("setup-git-fifo-race-");
    const binDir = testFolder("setup-git-wrapper-");
    cleanupPaths.push(fx.root, binDir);

    const realGit = Bun.which("git");
    expect(realGit).not.toBeNull();
    if (realGit === null) throw new Error("Missing git.");

    const fifoPath = join(fx.checkoutConfig, "herdr", "race.pipe");
    const wrapperPath = join(binDir, "git");
    writeFileSync(
      wrapperPath,
      `#!/bin/sh\nif [ ! -p "${fifoPath}" ]; then mkfifo "${fifoPath}"; fi\nexec "${realGit}" "$@"\n`,
      "utf8",
    );
    chmodSync(wrapperPath, 0o755);

    const applyRun = runSetupCli(
      ["migration", "apply", "config-split", "--json"],
      {
        ...fx.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
      },
    );

    expect(applyRun.exitCode).toBe(3);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
      },
    });
    expect(lstatSync(fx.homeConfig).isSymbolicLink()).toBe(true);
    expect(existsSync(`${fx.homeConfig}.setup-new`)).toBe(false);
    expect(findConfigSplitLedgerDir(fx.stateHome)).toBeNull();
  });
});
