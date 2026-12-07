import { describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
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

const repoRoot = join(import.meta.dir, "..");

function readEnvelopeMessage(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) return "";
  const message: unknown = Reflect.get(parsed, "message");
  return typeof message === "string" ? message : "";
}

function readResultDataList(
  parsed: unknown,
  key: string,
): readonly Record<string, unknown>[] {
  if (typeof parsed !== "object" || parsed === null) return [];
  const result: unknown = Reflect.get(parsed, "result");
  if (typeof result !== "object" || result === null) return [];
  const data: unknown = Reflect.get(result, "data");
  if (typeof data !== "object" || data === null) return [];
  const rawList: unknown = Reflect.get(data, key);
  if (!Array.isArray(rawList)) return [];
  const out: Record<string, unknown>[] = [];
  for (let index = 0; index < rawList.length; index += 1) {
    const item: unknown = rawList[index];
    if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      out.push(Object.fromEntries(Object.entries(item)));
    }
  }
  return out;
}

describe("layer-cutover walking skeleton (AC-02, AC-03, AC-04, AC-05, AC-08)", () => {
  test("AC-02: plan --group shell lists re-point and unchanged rows with Fingerprint unchanged", () => {
    const fixture = createLayerCutoverFixture("setup-81-ac02-");
    try {
      const setupZshDir = join(repoRoot, "config", "zsh");
      const zshDest = join(fixture.home, ".config", "zsh");
      symlinkSync(setupZshDir, zshDest);

      const beforeHome = captureFingerprint(fixture.home);
      const beforeState = captureFingerprint(fixture.stateHome);

      const planned = runLayerCutoverCli(fixture, [
        "migration",
        "plan",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);

      expect({ exitCode: planned.exitCode, stderr: planned.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(planned.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.migration.plan",
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            step: "layer-cutover",
            group: "shell",
          },
        },
      });

      const rows = readResultDataList(planned.parsed, "rows");
      const repointDests = rows
        .filter((row) => row.unchanged === false)
        .map((row) => String(row.destination))
        .sort();
      expect(repointDests).toEqual([...fixture.shellLinkDestinations].sort());

      const zshRow = rows.find((row) => row.destination === zshDest);
      expect(zshRow).toMatchObject({
        destination: zshDest,
        unchanged: true,
        state: "done",
      });

      expect(
        compareFingerprints(beforeHome, captureFingerprint(fixture.home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(fixture.stateHome))
          .equal,
      ).toBe(true);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("AC-03 & AC-04: check fails before apply, apply re-points shell only and leaves app-config untouched, check exits 0 after apply", () => {
    const fixture = createLayerCutoverFixture("setup-81-ac03-");
    try {
      const beforeCheckHome = captureFingerprint(fixture.home);
      const beforeCheckState = captureFingerprint(fixture.stateHome);

      const checkBefore = runLayerCutoverCli(fixture, [
        "migration",
        "check",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(checkBefore.exitCode).toBe(3);
      expect(checkBefore.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.migration.check",
          causeCode: "DOMAIN_MIGRATION_GROUP_NOT_CLEAR",
          data: {
            step: "layer-cutover",
            group: "shell",
          },
        },
      });
      const checkBeforeMessage = readEnvelopeMessage(checkBefore.parsed);
      expect(checkBeforeMessage).toContain("Repair:");
      expect(checkBeforeMessage).toContain(
        "setup migration plan layer-cutover --group shell",
      );
      expect(checkBeforeMessage).toContain(
        "setup migration apply layer-cutover --group shell",
      );
      const beforeFindings = readResultDataList(checkBefore.parsed, "findings");
      expect(beforeFindings.map((item) => String(item.path)).sort()).toEqual(
        [...fixture.shellLinkDestinations].sort(),
      );
      for (const finding of beforeFindings) {
        expect(finding.claimed).toBe(true);
      }

      expect(
        compareFingerprints(beforeCheckHome, captureFingerprint(fixture.home))
          .equal,
      ).toBe(true);
      expect(
        compareFingerprints(
          beforeCheckState,
          captureFingerprint(fixture.stateHome),
        ).equal,
      ).toBe(true);
      expect(existsSync(join(fixture.stateRoot, "scan-log.jsonl"))).toBe(false);

      const beforeAppConfigLedger = captureFingerprint(
        fixture.appConfigLedgerDir,
      );
      const beforeAppConfigTarget = readlinkSync(
        fixture.appConfigLinkDestination,
      );

      const applied = runLayerCutoverCli(fixture, [
        "migration",
        "apply",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect({ exitCode: applied.exitCode, stderr: applied.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(applied.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.migration",
          causeCode: "SUCCESS_COMPLETED",
          data: {
            step: "layer-cutover",
            group: "shell",
          },
        },
      });

      for (const dest of fixture.shellLinkDestinations) {
        expect(lstatSync(dest).isSymbolicLink()).toBe(true);
        expect(readlinkSync(dest).startsWith(`${repoRoot}/`)).toBe(true);
      }

      const shellLedgers = findGroupLedgerDirsInFixture(
        fixture.stateHome,
        "shell",
      );
      expect(shellLedgers).toHaveLength(1);
      const ledgerDir = shellLedgers[0];
      expect(ledgerDir).toBeDefined();
      if (ledgerDir !== undefined) {
        const rows = readLedgerRows(ledgerDir);
        expect(rows.length).toBeGreaterThanOrEqual(
          fixture.shellLinkDestinations.length,
        );
        for (const row of rows) {
          expect(row.step).toBe("layer-cutover");
          expect(row.state).toBe("done");
        }
      }

      expect(readlinkSync(fixture.appConfigLinkDestination)).toBe(
        beforeAppConfigTarget,
      );
      expect(
        compareFingerprints(
          beforeAppConfigLedger,
          captureFingerprint(fixture.appConfigLedgerDir),
        ).equal,
      ).toBe(true);

      const checkAfter = runLayerCutoverCli(fixture, [
        "migration",
        "check",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect({
        exitCode: checkAfter.exitCode,
        stderr: checkAfter.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(checkAfter.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.migration.check",
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            step: "layer-cutover",
            group: "shell",
            findings: [],
          },
        },
      });
      expect(existsSync(join(fixture.stateRoot, "scan-log.jsonl"))).toBe(false);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("AC-04: check catches a dangling graveyard symlink and leaves Fingerprint unchanged", () => {
    const fixture = createLayerCutoverFixture("setup-81-ac04-graveyard-");
    try {
      const applied = runLayerCutoverCli(fixture, [
        "migration",
        "apply",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(applied.exitCode).toBe(0);

      const zshenvDest = join(fixture.home, ".zshenv");
      unlinkSync(zshenvDest);
      symlinkSync(
        join(fixture.home, "code", "dotfiles-graveyard", ".zshenv"),
        zshenvDest,
      );

      const beforeHome = captureFingerprint(fixture.home);
      const beforeState = captureFingerprint(fixture.stateHome);

      const checked = runLayerCutoverCli(fixture, [
        "migration",
        "check",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.migration.check",
          causeCode: "DOMAIN_MIGRATION_GROUP_NOT_CLEAR",
          data: {
            findings: [
              {
                path: zshenvDest,
                claimed: true,
              },
            ],
          },
        },
      });

      expect(
        compareFingerprints(beforeHome, captureFingerprint(fixture.home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(fixture.stateHome))
          .equal,
      ).toBe(true);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("AC-05: revert restores Fingerprint, leaves app-config untouched, refuses on conflict, and allows re-apply", () => {
    const fixture = createLayerCutoverFixture("setup-81-ac05-");
    try {
      const beforeHome = captureFingerprint(fixture.home);
      const beforeAppConfigLedger = captureFingerprint(
        fixture.appConfigLedgerDir,
      );

      const applied = runLayerCutoverCli(fixture, [
        "migration",
        "apply",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(applied.exitCode).toBe(0);

      const zshenvDest = join(fixture.home, ".zshenv");
      const savedTarget = readlinkSync(zshenvDest);
      unlinkSync(zshenvDest);
      const externalFile = join(fixture.root, "external");
      mkdirSync(fixture.root, { recursive: true });
      writeFileSync(externalFile, "changed\n", "utf8");
      symlinkSync(externalFile, zshenvDest);

      const beforeConflictHome = captureFingerprint(fixture.home);
      const conflictRevert = runLayerCutoverCli(fixture, [
        "migration",
        "revert",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect(conflictRevert.exitCode).toBe(3);
      expect(conflictRevert.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_MIGRATION_REVERT_CONFLICT",
        },
      });
      expect(
        compareFingerprints(
          beforeConflictHome,
          captureFingerprint(fixture.home),
        ).equal,
      ).toBe(true);

      unlinkSync(zshenvDest);
      symlinkSync(savedTarget, zshenvDest);

      const reverted = runLayerCutoverCli(fixture, [
        "migration",
        "revert",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect({ exitCode: reverted.exitCode, stderr: reverted.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(reverted.parsed).toMatchObject({
        result: {
          commandIdentity: "setup.migration",
          causeCode: "SUCCESS_COMPLETED",
        },
      });

      const afterHome = captureFingerprint(fixture.home);
      const diff = compareFingerprints(beforeHome, afterHome, {
        afterRevert: true,
        allowLedgerFolder: fixture.stateRoot,
      });
      expect(diff.equal).toBe(true);
      expect(
        compareFingerprints(
          beforeAppConfigLedger,
          captureFingerprint(fixture.appConfigLedgerDir),
        ).equal,
      ).toBe(true);

      const reapplied = runLayerCutoverCli(fixture, [
        "migration",
        "apply",
        "layer-cutover",
        "--group",
        "shell",
        "--json",
      ]);
      expect({
        exitCode: reapplied.exitCode,
        stderr: reapplied.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });
      expect(
        findGroupLedgerDirsInFixture(fixture.stateHome, "shell").length,
      ).toBe(2);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("AC-08: migration --help and migration check --help list layer-cutover and --group", () => {
    const fixture = createLayerCutoverFixture("setup-81-ac08-");
    try {
      const migrationHelp = runLayerCutoverCli(fixture, [
        "migration",
        "--help",
      ]);
      expect(migrationHelp.exitCode).toBe(0);
      expect(migrationHelp.stdout).toContain("layer-cutover");
      expect(migrationHelp.stdout).toContain("--group");

      const checkHelp = runLayerCutoverCli(fixture, [
        "migration",
        "check",
        "--help",
      ]);
      expect(checkHelp.exitCode).toBe(0);
      expect(checkHelp.stdout).toContain("layer-cutover");
      expect(checkHelp.stdout).toContain("--group");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  test("fixture shellLinkDestinations includes ~/.config/tmux on darwin and matches plan and check for both darwin and linux", async () => {
    for (const platform of ["darwin", "linux"] as const) {
      const fixture = createLayerCutoverFixture(
        `setup-81-platform-${platform}-`,
        platform,
      );
      try {
        const tmuxDest = join(fixture.home, ".config", "tmux");
        const gitDest = join(fixture.home, ".config", "git");
        expect(fixture.shellLinkDestinations).toContain(gitDest);
        if (platform === "darwin") {
          expect(fixture.shellLinkDestinations).toContain(tmuxDest);
        } else {
          expect(fixture.shellLinkDestinations).not.toContain(tmuxDest);
        }

        const { contract, setup } = setupCli({
          repoRoot,
          home: fixture.home,
          stateRoot: fixture.stateRoot,
          platform,
        });
        const run = runInProcess(contract, setup);

        const planned = await run([
          "migration",
          "plan",
          "layer-cutover",
          "--group",
          "shell",
          "--json",
        ]);
        expect(planned.kind).toBe("envelope");
        if (planned.kind !== "envelope") continue;
        expect(planned.exitCode).toBe(0);
        const repointDests = readResultDataList(planned.envelope, "rows")
          .filter((row) => row.unchanged === false)
          .map((row) => String(row.destination))
          .sort();
        expect(repointDests).toEqual([...fixture.shellLinkDestinations].sort());

        const checked = await run([
          "migration",
          "check",
          "layer-cutover",
          "--group",
          "shell",
          "--json",
        ]);
        expect(checked.kind).toBe("envelope");
        if (checked.kind !== "envelope") continue;
        expect(checked.exitCode).toBe(3);
        const findingPaths = readResultDataList(checked.envelope, "findings")
          .map((item) => String(item.path))
          .sort();
        expect(findingPaths).toEqual([...fixture.shellLinkDestinations].sort());
      } finally {
        rmSync(fixture.root, { recursive: true, force: true });
      }
    }
  });
});
