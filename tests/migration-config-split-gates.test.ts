import { afterEach, describe, expect, test } from "bun:test";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import { prepareConfigSplit } from "../src/migration/split/command-shared.ts";
import { runConfigSplitGates } from "../src/migration/split/gates.ts";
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

  test("links a tracked folder that Git lists after the first 64 KB of paths", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const longFolder = join(fx.checkoutConfig, "agents", "x".repeat(200));
    mkdirSync(longFolder, { recursive: true });
    for (let index = 0; index < 400; index += 1) {
      writeFileSync(join(longFolder, `tracked-${String(index)}`), "synthetic");
    }
    git(fx.checkout, "add", "--", "config/agents");
    git(fx.checkout, "commit", "--quiet", "-m", "many tracked paths");

    const applyRun = runMigration(fx, "apply");

    expect(applyRun.exitCode).toBe(0);
    const tmux = join(fx.homeConfig, "tmux");
    expect(lstatSync(tmux).isSymbolicLink()).toBe(true);
    expect(readlinkSync(tmux)).toBe(join(fx.checkoutConfig, "tmux"));
  });

  test("makes a real folder where setup links single files inside a fully tracked folder", () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    rmSync(join(fx.checkoutConfig, "karabiner", "automatic_backups"), {
      recursive: true,
    });
    writeFileSync(
      join(fx.checkoutConfig, "karabiner", "notes.md"),
      "synthetic",
    );
    git(fx.checkout, "add", "--", "config/karabiner/notes.md");
    git(fx.checkout, "commit", "--quiet", "-m", "tracked sibling");

    const applyRun = runMigration(fx, "apply");

    expect(applyRun.exitCode).toBe(0);
    const karabiner = join(fx.homeConfig, "karabiner");
    expect(lstatSync(karabiner).isSymbolicLink()).toBe(false);
    expect(readlinkSync(join(karabiner, "karabiner.json"))).toBe(
      join(fx.checkoutConfig, "karabiner", "karabiner.json"),
    );
    expect(readlinkSync(join(karabiner, "notes.md"))).toBe(
      join(fx.checkoutConfig, "karabiner", "notes.md"),
    );

    expect(runMigration(fx, "revert").exitCode).toBe(0);
    expect(readlinkSync(fx.homeConfig)).toBe(fx.checkoutConfig);
    expect(readdirSync(join(fx.checkoutConfig, "karabiner")).sort()).toEqual([
      "karabiner.json",
      "notes.md",
    ]);
  });

  test("refuses when Git's list of tracked paths was cut short", async () => {
    const fx = createConfigSplitFixture();
    cleanupPaths.push(fx.root);
    const cutShort = () =>
      Promise.resolve({
        stdout: "config/agents/AGENTS.md\0",
        stderr: "",
        exitCode: 0,
        terminationConfirmed: true,
        outputTruncated: true,
      });
    const programs: ProgramsCapability = {
      inspect: cutShort,
      supplied: cutShort,
      domain: () => {
        throw new Error("The gates must not start a domain program.");
      },
    };

    const stateRoot = join(fx.stateHome, "setup");
    const { contract } = setupCli({
      repoRoot: join(import.meta.dir, ".."),
      home: fx.home,
      stateRoot,
      platform: "darwin",
    });

    const outcome = await runConfigSplitGates({
      home: fx.home,
      stateRoot,
      programs,
      validatePath: (value) => contract.boundary.path(value),
    });

    expect(outcome).toMatchObject({
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      message: "Git's list of tracked config paths was cut short.",
    });
  });

  test.each([
    ["is missing", null],
    ["is not valid JSON", "{"],
    ["has no links array", "{}"],
  ])(
    "refuses with a named cause when config/links.json %s",
    async (_case, content) => {
      const fx = createConfigSplitFixture();
      cleanupPaths.push(fx.root);
      const repoRoot = join(fx.root, "setup");
      mkdirSync(join(repoRoot, "config"), { recursive: true });
      if (content !== null) {
        writeFileSync(join(repoRoot, "config", "links.json"), content);
      }
      const listed = () =>
        Promise.resolve({
          stdout: "config/tmux/tmux.conf\0",
          stderr: "",
          exitCode: 0,
          terminationConfirmed: true,
          outputTruncated: false,
        });
      const programs: ProgramsCapability = {
        inspect: listed,
        supplied: listed,
        domain: () => {
          throw new Error("Planning must not start a domain program.");
        },
      };
      const stateRoot = join(fx.stateHome, "setup");
      const { contract } = setupCli({
        repoRoot,
        home: fx.home,
        stateRoot,
        platform: "darwin",
      });

      const prepared = await prepareConfigSplit(
        {
          repoRoot,
          home: fx.home,
          stateRoot,
          validatePath: (value) => contract.boundary.path(value),
        },
        programs,
      );

      expect(prepared).toMatchObject({
        ok: false,
        causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
        message: `Could not read the link map. Repair: restore ${join(repoRoot, "config", "links.json")}, then run the command again.`,
      });
    },
  );
});
