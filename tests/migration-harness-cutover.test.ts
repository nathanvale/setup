import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  fileModeOctal,
  readLedgerRows,
} from "./support/config-split-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  createHarnessCutoverFixture,
  findHarnessCutoverLedgerDir,
  oldDiskHygieneCommand,
  ownedDiskHygieneCommand,
  runHarnessMigration,
} from "./support/harness-cutover-fixture.ts";
import { runSetupCli } from "./support/install-fixture.ts";

const repoRoot = join(import.meta.dir, "..");

const cleanupPaths: string[] = [];

afterEach(() => {
  while (cleanupPaths.length > 0) {
    const target = cleanupPaths.pop();
    if (target !== undefined) rmSync(target, { recursive: true, force: true });
  }
});

describe("migration harness-cutover core (AC-01, AC-02, AC-05, AC-06, AC-07)", () => {
  test("AC-01: plan lists one file row per linked destination and real owned-key file with replaces, leaving Fingerprint unchanged", () => {
    const fx = createHarnessCutoverFixture();
    cleanupPaths.push(fx.root);
    const before = captureFingerprint(fx.home);

    const run = runHarnessMigration(fx, "plan");
    const after = captureFingerprint(fx.home);

    expect(run.exitCode).toBe(0);
    expect(run.parsed).toMatchObject({
      result: {
        outcome: "success",
        causeCode: "SUCCESS_UNCHANGED",
        data: {
          step: "harness-cutover",
          rowCount: 5,
          rows: [
            {
              action: "file",
              destination: join(fx.home, ".claude", "CLAUDE.md"),
            },
            {
              action: "file",
              destination: join(fx.home, ".codex", "AGENTS.md"),
            },
            {
              action: "file",
              destination: join(fx.home, ".pi", "agent", "AGENTS.md"),
            },
            {
              action: "file",
              destination: join(fx.home, ".claude", "settings.json"),
            },
            {
              action: "file",
              destination: join(fx.home, ".codex", "hooks.json"),
            },
          ],
        },
      },
    });
    expect(findHarnessCutoverLedgerDir(fx.stateHome)).toBeNull();
    expect(compareFingerprints(before, after)).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("AC-02 and AC-05: apply converts pointers and owned-key hooks, writes 0600 ledger in 0700 folder, and setup check reports in-place pointers with empty driftedHooks", () => {
    const fx = createHarnessCutoverFixture();
    cleanupPaths.push(fx.root);

    const applyRun = runHarnessMigration(fx, "apply");
    expect(applyRun.exitCode).toBe(0);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "success",
        causeCode: "SUCCESS_COMPLETED",
        data: {
          step: "harness-cutover",
          rowCount: 5,
        },
      },
    });
    expect(applyRun.stdout).toContain("/hooks");

    const pointerPairs = [
      [
        join(fx.home, ".claude", "CLAUDE.md"),
        join(repoRoot, "pointer", "claude", "CLAUDE.md"),
      ],
      [
        join(fx.home, ".codex", "AGENTS.md"),
        join(repoRoot, "pointer", "codex", "AGENTS.md"),
      ],
      [
        join(fx.home, ".pi", "agent", "AGENTS.md"),
        join(repoRoot, "pointer", "pi", "AGENTS.md"),
      ],
    ] as const;

    for (const [dest, source] of pointerPairs) {
      const stat = lstatSync(dest);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isFile()).toBe(true);
      expect(readFileSync(dest).equals(readFileSync(source))).toBe(true);
    }

    const claudePath = join(fx.home, ".claude", "settings.json");
    const codexPath = join(fx.home, ".codex", "hooks.json");
    expect(lstatSync(claudePath).isSymbolicLink()).toBe(false);
    expect(lstatSync(codexPath).isSymbolicLink()).toBe(false);

    const claudeText = readFileSync(claudePath, "utf8");
    const codexText = readFileSync(codexPath, "utf8");
    const oldEncoded = JSON.stringify(oldDiskHygieneCommand);
    const ownedEncoded = JSON.stringify(ownedDiskHygieneCommand);
    expect(claudeText.includes(oldEncoded)).toBe(false);
    expect(codexText.includes(oldEncoded)).toBe(false);
    expect(claudeText.split(ownedEncoded).length - 1).toBe(1);
    expect(codexText.split(ownedEncoded).length - 1).toBe(1);

    const claudeDoc: unknown = JSON.parse(claudeText);
    expect(claudeDoc).toMatchObject({
      model: "opus",
      customFlag: 42,
      hooks: {
        SessionStart: [
          {
            matcher: "startup",
            hooks: [
              { type: "command", command: ownedDiskHygieneCommand },
              { type: "command", command: "echo keep-claude" },
            ],
          },
        ],
        Notification: [
          {
            hooks: [{ type: "command", command: "echo notify" }],
          },
        ],
      },
    });
    expect(JSON.parse(codexText)).toMatchObject({
      otherSetting: { preserved: true },
      hooks: {
        SessionStart: [
          {
            hooks: [
              { type: "command", command: ownedDiskHygieneCommand },
              { type: "command", command: "echo keep-codex" },
            ],
          },
        ],
        Stop: [
          {
            hooks: [{ type: "command", command: "echo codex-stop" }],
          },
        ],
      },
    });

    const ledgerDir = findHarnessCutoverLedgerDir(fx.stateHome);
    expect(ledgerDir).not.toBeNull();
    if (ledgerDir === null) throw new Error("Expected harness-cutover ledger.");
    expect(fileModeOctal(ledgerDir)).toBe(0o700);
    expect(fileModeOctal(join(ledgerDir, "ledger.jsonl"))).toBe(0o600);
    const rows = readLedgerRows(ledgerDir);
    expect(rows.length).toBe(5);
    for (const row of rows) {
      expect(row.step).toBe("harness-cutover");
      expect(row.action).toBe("file");
      expect(row.state).toBe("done");
    }

    const checkRun = runSetupCli(["check", "--json"], fx.env);
    expect(checkRun.parsed).toMatchObject({
      result: {
        data: {
          pointers: [
            { harness: "claude", status: "in-place" },
            { harness: "codex", status: "in-place" },
            { harness: "gemini", status: "missing" },
            { harness: "pi", status: "in-place" },
          ],
          ownedKeys: [
            { harness: "claude", driftedHooks: [] },
            { harness: "codex", driftedHooks: [] },
          ],
        },
      },
    });
  });

  test("AC-06: missing destination and real pointer file get no row; no-op apply exits 0 and writes no ledger", () => {
    const fx = createHarnessCutoverFixture();
    cleanupPaths.push(fx.root);

    for (const rel of [
      ".claude/CLAUDE.md",
      ".codex/AGENTS.md",
      ".pi/agent/AGENTS.md",
      ".codex/hooks.json",
    ]) {
      unlinkSync(join(fx.home, rel));
    }
    writeFileSync(join(fx.home, ".claude", "CLAUDE.md"), "# Real pointer\n");
    writeFileSync(
      join(fx.home, ".claude", "settings.json"),
      `${JSON.stringify({ model: "opus", hooks: {} }, null, 2)}\n`,
    );

    const before = captureFingerprint(fx.home);
    const planRun = runHarnessMigration(fx, "plan");
    expect(planRun.exitCode).toBe(0);
    expect(planRun.parsed).toMatchObject({
      result: {
        outcome: "success",
        causeCode: "SUCCESS_UNCHANGED",
        data: { step: "harness-cutover", rowCount: 0, rows: [] },
      },
    });

    const applyRun = runHarnessMigration(fx, "apply");
    expect(applyRun.exitCode).toBe(0);
    expect(applyRun.parsed).toMatchObject({
      result: {
        outcome: "success",
        causeCode: "SUCCESS_COMPLETED",
        data: { step: "harness-cutover", rowCount: 0 },
      },
    });
    expect(findHarnessCutoverLedgerDir(fx.stateHome)).toBeNull();
    expect(existsSync(join(fx.stateHome, "setup", "migration"))).toBe(false);
    expect(
      compareFingerprints(before, captureFingerprint(fx.home), {
        allowLedgerFolder: join(fx.stateHome, "setup"),
      }),
    ).toEqual({
      equal: true,
      differences: [],
    });
  });

  test("AC-07: migration --help lists harness-cutover as a step", () => {
    const helpRun = runSetupCli(["migration", "--help"], {});
    expect(helpRun.exitCode).toBe(0);
    expect(helpRun.stdout).toContain("harness-cutover");
  });

  test("linked owned-key file without replaces keeps exact link-target bytes, and duplicate owned+replaces hooks collapse to one owned command", () => {
    const fx = createHarnessCutoverFixture("setup-hc-edge-hooks-");
    cleanupPaths.push(fx.root);

    const exactCodexBytes = '{"hooks":{},"compact":true}';
    writeFileSync(
      join(fx.checkout, "config", "agents", "codex", "hooks.json"),
      exactCodexBytes,
      "utf8",
    );
    writeFileSync(
      join(fx.home, ".claude", "settings.json"),
      `${JSON.stringify(
        {
          hooks: {
            SessionStart: [
              {
                hooks: [
                  { type: "command", command: ownedDiskHygieneCommand },
                  { type: "command", command: oldDiskHygieneCommand },
                ],
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    );

    const applyRun = runHarnessMigration(fx, "apply");
    expect(applyRun.exitCode).toBe(0);

    const codexDest = join(fx.home, ".codex", "hooks.json");
    expect(lstatSync(codexDest).isSymbolicLink()).toBe(false);
    expect(readFileSync(codexDest, "utf8")).toBe(exactCodexBytes);

    const claudeText = readFileSync(
      join(fx.home, ".claude", "settings.json"),
      "utf8",
    );
    expect(claudeText.includes(JSON.stringify(oldDiskHygieneCommand))).toBe(
      false,
    );
    expect(
      claudeText.split(JSON.stringify(ownedDiskHygieneCommand)).length - 1,
    ).toBe(1);
  });
});
