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
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  createHarnessCutoverFixture,
  type HarnessCutoverFixture,
  runHarnessMigration,
} from "./support/harness-cutover-fixture.ts";
import { harnessCutoverWorkerPath } from "./support/harness-cutover-worker.ts";
import { testFolder } from "./support/test-folder.ts";

const repoRoot = join(import.meta.dir, "..");
const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

function expectBothRefuse(
  fx: HarnessCutoverFixture,
  expectedCause: string,
): void {
  const before = captureFingerprint(fx.home);
  const planRun = runHarnessMigration(fx, "plan");
  expect(planRun.exitCode).toBe(3);
  expect(planRun.parsed).toMatchObject({
    result: {
      outcome: "refused",
      causeCode: expectedCause,
    },
  });
  expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
    equal: true,
    differences: [],
  });

  const applyRun = runHarnessMigration(fx, "apply");
  expect(applyRun.exitCode).toBe(3);
  expect(applyRun.parsed).toMatchObject({
    result: {
      outcome: "refused",
      causeCode: expectedCause,
    },
  });
  expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
    equal: true,
    differences: [],
  });
}

function runWorker(
  fx: HarnessCutoverFixture,
  mode: string,
  subcommand: "plan" | "apply",
) {
  const child = Bun.spawnSync(
    [process.execPath, "run", harnessCutoverWorkerPath, mode, subcommand],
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
  const stdout = child.stdout.toString();
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    parsed = null;
  }
  return { exitCode: child.exitCode, stdout, parsed };
}

describe("migration harness-cutover gates (AC-04)", () => {
  test("Ledger gate: refuses plan and apply with DOMAIN_MIGRATION_LEDGER_EXISTS when a ledger folder exists", () => {
    const fx = createHarnessCutoverFixture("setup-hc-gate-ledger-");
    cleanupPaths.push(fx.root);
    const ledgerDir = join(
      fx.stateHome,
      "setup",
      "migration",
      "harness-cutover-prior",
    );
    mkdirSync(ledgerDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(ledgerDir, "ledger.jsonl"), "{}\n", { mode: 0o600 });

    expectBothRefuse(fx, "DOMAIN_MIGRATION_LEDGER_EXISTS");
  });

  test("Routes gate: refuses plan and apply with DOMAIN_MIGRATION_ROUTES_OLD when a route points into old checkout", () => {
    const fx = createHarnessCutoverFixture("setup-hc-gate-routes-old-");
    cleanupPaths.push(fx.root);
    writeFileSync(
      join(fx.home, "code", "wiki-personal", "startup.md"),
      "# Wiki\nSee `$HOME/code/dotfiles/config/agents/AGENTS.md`.\n",
    );

    expectBothRefuse(fx, "DOMAIN_MIGRATION_ROUTES_OLD");
  });

  test("Routes gate: refuses plan and apply with DOMAIN_MIGRATION_ROUTES_OLD when a route file is missing", () => {
    const fx = createHarnessCutoverFixture("setup-hc-gate-routes-missing-");
    cleanupPaths.push(fx.root);
    unlinkSync(join(fx.home, "code", "agent-home", "startup.md"));

    expectBothRefuse(fx, "DOMAIN_MIGRATION_ROUTES_OLD");
  });

  test("Ancestors gate: refuses plan and apply with DOMAIN_SETUP_HARNESS_LINKED when an ancestor folder is a symlink", () => {
    const fx = createHarnessCutoverFixture("setup-hc-gate-ancestor-");
    cleanupPaths.push(fx.root);
    const realClaudeDir = join(fx.checkout, "config", "agents", "claude-dir");
    mkdirSync(realClaudeDir, { recursive: true });
    rmSync(join(fx.home, ".claude"), { recursive: true, force: true });
    symlinkSync(realClaudeDir, join(fx.home, ".claude"));

    expectBothRefuse(fx, "DOMAIN_SETUP_HARNESS_LINKED");
  });

  test("Link owner gate: refuses plan and apply with DOMAIN_MIGRATION_LINK_FOREIGN when a linked destination points outside old checkout and graveyard", () => {
    const fx = createHarnessCutoverFixture("setup-hc-gate-foreign-");
    const outside = testFolder("setup-hc-outside-");
    cleanupPaths.push(fx.root, outside);
    const foreignFile = join(outside, "CLAUDE.md");
    writeFileSync(foreignFile, "# Foreign\n");
    unlinkSync(join(fx.home, ".claude", "CLAUDE.md"));
    symlinkSync(foreignFile, join(fx.home, ".claude", "CLAUDE.md"));

    expectBothRefuse(fx, "DOMAIN_MIGRATION_LINK_FOREIGN");
  });

  test("Owned-key file gate: refuses plan and apply with DOMAIN_SETUP_SETTINGS_INVALID_JSON on broken link target", () => {
    const fx = createHarnessCutoverFixture("setup-hc-gate-broken-owned-");
    cleanupPaths.push(fx.root);
    unlinkSync(join(fx.checkout, "config", "agents", "codex", "hooks.json"));

    expectBothRefuse(fx, "DOMAIN_SETUP_SETTINGS_INVALID_JSON");
  });

  test("Owned-key file gate: refuses plan and apply with DOMAIN_SETUP_SETTINGS_INVALID_JSON on malformed hooks structure", () => {
    const fx = createHarnessCutoverFixture("setup-hc-gate-bad-hooks-");
    cleanupPaths.push(fx.root);
    writeFileSync(
      join(fx.home, ".claude", "settings.json"),
      JSON.stringify({ hooks: { SessionStart: "not-an-array" } }),
    );

    expectBothRefuse(fx, "DOMAIN_SETUP_SETTINGS_INVALID_JSON");
  });

  test("Device gate: refuses plan and apply with DOMAIN_MIGRATION_CROSS_DEVICE when ledger ancestor and destination are on different devices", () => {
    const fx = createHarnessCutoverFixture("setup-hc-gate-device-");
    cleanupPaths.push(fx.root);
    const before = captureFingerprint(fx.home);

    const planRun = runWorker(fx, "cross-device", "plan");
    expect(planRun.exitCode).toBe(3);
    expect(planRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_CROSS_DEVICE",
      },
    });
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });

    const applyRun = runWorker(fx, "cross-device", "apply");
    expect(applyRun.exitCode).toBe(3);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "refused",
        causeCode: "DOMAIN_MIGRATION_CROSS_DEVICE",
      },
    });
    expect(compareFingerprints(before, captureFingerprint(fx.home))).toEqual({
      equal: true,
      differences: [],
    });
  });
});
