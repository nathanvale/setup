import { describe, expect, test } from "bun:test";
import {
  existsSync,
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
  createLayerCutoverFixture,
  findGroupLedgerDirsInFixture,
  runLayerCutoverCli,
} from "./support/layer-cutover-fixture.ts";

type BoundaryKind =
  | "planned"
  | "started-before-tmp"
  | "started-with-tmp"
  | "started-after-rename"
  | "reverting-with-orig-tmp"
  | "reverting-already-orig";

function readLinkTarget(entry: unknown): string | null {
  if (typeof entry !== "object" || entry === null) return null;
  const value: unknown = Reflect.get(entry, "linkTarget");
  return typeof value === "string" ? value : null;
}

function mutateFirstRepointRowToBoundary(
  ledgerDir: string,
  boundary: BoundaryKind,
): void {
  const ledgerPath = join(ledgerDir, "ledger.jsonl");
  const rows = readLedgerRows(ledgerPath.replace(/\/ledger\.jsonl$/, ""));
  const firstIdx = rows.findIndex(
    (row) => readLinkTarget(row.before) !== readLinkTarget(row.after),
  );
  if (firstIdx < 0) throw new Error("Expected at least one re-point row.");

  for (let index = firstIdx; index < rows.length; index += 1) {
    const row = rows[index];
    if (row === undefined) continue;
    const origTarget = readLinkTarget(row.before);
    const newTarget = readLinkTarget(row.after);
    const dest = String(row.destination);
    if (origTarget === null || newTarget === null || origTarget === newTarget) {
      continue;
    }

    if (index > firstIdx) {
      unlinkSync(dest);
      symlinkSync(origTarget, dest);
      rows[index] = { ...row, state: "planned" };
      continue;
    }

    const tempPath = `${dest}.setup-tmp`;
    if (boundary === "planned") {
      unlinkSync(dest);
      symlinkSync(origTarget, dest);
      rows[index] = { ...row, state: "planned" };
    } else if (boundary === "started-before-tmp") {
      unlinkSync(dest);
      symlinkSync(origTarget, dest);
      rows[index] = { ...row, state: "started" };
    } else if (boundary === "started-with-tmp") {
      unlinkSync(dest);
      symlinkSync(origTarget, dest);
      symlinkSync(newTarget, tempPath);
      rows[index] = { ...row, state: "started" };
    } else if (boundary === "started-after-rename") {
      rows[index] = { ...row, state: "started" };
    } else if (boundary === "reverting-with-orig-tmp") {
      symlinkSync(origTarget, tempPath);
      rows[index] = { ...row, state: "reverting" };
    } else {
      unlinkSync(dest);
      symlinkSync(origTarget, dest);
      rows[index] = { ...row, state: "reverting" };
    }
  }

  writeFileSync(
    ledgerPath,
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
    { mode: 0o600 },
  );
}

describe("layer-cutover revert boundaries and recovery (AC-05)", () => {
  const boundaries: readonly BoundaryKind[] = [
    "planned",
    "started-before-tmp",
    "started-with-tmp",
    "started-after-rename",
    "reverting-with-orig-tmp",
    "reverting-already-orig",
  ];

  for (const boundary of boundaries) {
    test(`restores exact Fingerprint from boundary: ${boundary}`, () => {
      const fixture = createLayerCutoverFixture(`setup-81-b-${boundary}-`);
      try {
        const beforeHome = captureFingerprint(fixture.home);
        expect(
          runLayerCutoverCli(fixture, [
            "migration",
            "apply",
            "layer-cutover",
            "--group",
            "shell",
            "--json",
          ]).exitCode,
        ).toBe(0);

        const ledgerDir = findGroupLedgerDirsInFixture(
          fixture.stateHome,
          "shell",
        )[0];
        expect(ledgerDir).toBeDefined();
        if (ledgerDir !== undefined) {
          mutateFirstRepointRowToBoundary(ledgerDir, boundary);
        }

        const reverted = runLayerCutoverCli(fixture, [
          "migration",
          "revert",
          "layer-cutover",
          "--group",
          "shell",
          "--json",
        ]);
        expect({
          exitCode: reverted.exitCode,
          stderr: reverted.stderr,
        }).toEqual({ exitCode: 0, stderr: "" });

        const diff = compareFingerprints(
          beforeHome,
          captureFingerprint(fixture.home),
          {
            afterRevert: true,
            allowLedgerFolder: fixture.stateRoot,
          },
        );
        expect(diff.equal).toBe(true);
      } finally {
        rmSync(fixture.root, { recursive: true, force: true });
      }
    });
  }

  test("second revert finishes cleanly after an interrupted revert, and refuses a third revert as ALREADY_REVERTED", () => {
    const fixture = createLayerCutoverFixture("setup-81-interrupt-revert-");
    try {
      const beforeHome = captureFingerprint(fixture.home);
      const noLedger = runLayerCutoverCli(fixture, [
        "migration",
        "revert",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(noLedger.exitCode).toBe(3);
      expect(noLedger.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_MIGRATION_NO_LEDGER" },
      });

      expect(
        runLayerCutoverCli(fixture, [
          "migration",
          "apply",
          "layer-cutover",
          "--group",
          "shell",
          "--json",
        ]).exitCode,
      ).toBe(0);

      const ledgerDir = findGroupLedgerDirsInFixture(
        fixture.stateHome,
        "shell",
      )[0];
      expect(ledgerDir).toBeDefined();
      if (ledgerDir !== undefined) {
        const ledgerPath = join(ledgerDir, "ledger.jsonl");
        const rows = readLedgerRows(ledgerDir);
        const repointIndices: number[] = [];
        for (let index = 0; index < rows.length; index += 1) {
          const row = rows[index];
          if (row === undefined) continue;
          const origTarget = readLinkTarget(row.before);
          const newTarget = readLinkTarget(row.after);
          if (
            origTarget !== null &&
            newTarget !== null &&
            origTarget !== newTarget
          ) {
            repointIndices.push(index);
          }
        }
        expect(repointIndices.length).toBeGreaterThanOrEqual(2);
        const lastIdx = repointIndices[repointIndices.length - 1];
        const prevIdx = repointIndices[repointIndices.length - 2];
        if (lastIdx !== undefined && prevIdx !== undefined) {
          const lastRow = rows[lastIdx];
          const prevRow = rows[prevIdx];
          if (lastRow !== undefined && prevRow !== undefined) {
            const lastOrig = readLinkTarget(lastRow.before);
            const lastDest = String(lastRow.destination);
            if (lastOrig !== null) {
              unlinkSync(lastDest);
              symlinkSync(lastOrig, lastDest);
              rows[lastIdx] = { ...lastRow, state: "reverted" };
            }

            const prevOrig = readLinkTarget(prevRow.before);
            const prevDest = String(prevRow.destination);
            if (prevOrig !== null) {
              symlinkSync(prevOrig, `${prevDest}.setup-tmp`);
              rows[prevIdx] = { ...prevRow, state: "reverting" };
            }
          }
        }
        writeFileSync(
          ledgerPath,
          `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
          { mode: 0o600 },
        );
        expect(existsSync(join(ledgerDir, "reverted.json"))).toBe(false);
        expect(readFileSync(ledgerPath, "utf8")).toContain('"reverted"');
      }

      const secondRevert = runLayerCutoverCli(fixture, [
        "migration",
        "revert",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(secondRevert.parsed).toMatchObject({
        result: { causeCode: "SUCCESS_COMPLETED" },
      });
      expect({
        exitCode: secondRevert.exitCode,
        stderr: secondRevert.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const diff = compareFingerprints(
        beforeHome,
        captureFingerprint(fixture.home),
        {
          afterRevert: true,
          allowLedgerFolder: fixture.stateRoot,
        },
      );
      expect(diff.equal).toBe(true);

      const thirdRevert = runLayerCutoverCli(fixture, [
        "migration",
        "revert",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(thirdRevert.exitCode).toBe(3);
      expect(thirdRevert.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_MIGRATION_ALREADY_REVERTED" },
      });
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
});
