import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  createScanFixture,
  readEnvelopeResult,
  readFindings,
  readLastScanLogFindings,
} from "./support/scan-fixture.ts";

setDefaultTimeout(30_000);

describe("setup migration scan round 2 changing command and security gaps", () => {
  test("clean scan exits 0 with SUCCESS_COMPLETED, appends scan-log and kernel journal only, and leaves HOME Fingerprint unchanged", () => {
    const fx = createScanFixture("scan-r2-clean-");
    try {
      mkdirSync(join(fx.stateHome, "setup"), { recursive: true, mode: 0o700 });
      const beforeHome = captureFingerprint(fx.home);
      const beforeState = captureFingerprint(fx.stateHome);

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect({ exitCode: ran.exitCode, stderr: ran.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const result = readEnvelopeResult(ran.parsed);
      expect(result.commandIdentity).toBe("setup.migration.scan");
      expect(result.causeCode).toBe("SUCCESS_COMPLETED");
      expect(result.transactionState).toBe("completed");
      expect(result.effectClass).toBe("external");
      expect(result.effects).toMatchObject({
        completed: ["scan-log.append"],
        remaining: [],
        uncertain: [],
      });
      expect(readFindings(result.data)).toEqual([]);

      const afterHome = captureFingerprint(fx.home);
      const afterState = captureFingerprint(fx.stateHome);
      expect(compareFingerprints(beforeHome, afterHome).equal).toBe(true);
      expect(
        compareFingerprints(beforeState, afterState, {
          allowScanLogAppend: "setup/scan-log.jsonl",
          allowLedgerFolder: "setup/kernel",
        }).equal,
      ).toBe(true);

      const kernelDir = join(fx.stateHome, "setup", "kernel");
      expect(existsSync(kernelDir)).toBe(true);
      expect(readdirSync(kernelDir).length).toBeGreaterThan(0);

      const statusRun = runSetupCli(["status", "--json"], fx.env);
      expect(statusRun.exitCode).toBe(0);
      expect(readEnvelopeResult(statusRun.parsed).data).toEqual({
        ready: true,
        unfinished: [],
      });
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("normalized old-checkout sources with ./ and ../ are each reported as findings", () => {
    const fx = createScanFixture("scan-r2-normalized-source-");
    try {
      writeFileSync(
        join(fx.home, ".zshrc"),
        [
          'source "$HOME/code/./dotfiles/bin/tool"',
          "source ~/code/../code/dotfiles/x",
          "",
        ].join("\n"),
      );

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(3);
      const result = readEnvelopeResult(ran.parsed);
      expect(result.causeCode).toBe("DOMAIN_SETUP_SCAN_FINDINGS");

      const findings = readLastScanLogFindings(fx.stateHome);
      expect(
        findings.some(
          (item) => item.path.endsWith("/.zshrc") && item.location === "line 1",
        ),
      ).toBe(true);
      expect(
        findings.some(
          (item) => item.path.endsWith("/.zshrc") && item.location === "line 2",
        ),
      ).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("unguarded dangling sourced link reports unresolved-source naming first.zsh; guarded version produces no finding", () => {
    const unguardedFx = createScanFixture("scan-r2-dangling-unguarded-");
    try {
      const zshDir = join(unguardedFx.home, ".config", "zsh");
      mkdirSync(zshDir, { recursive: true });
      const firstPath = join(zshDir, "first.zsh");
      const missingLink = join(zshDir, "missing.zsh");
      symlinkSync(join(zshDir, "does-not-exist.zsh"), missingLink);
      writeFileSync(
        join(unguardedFx.home, ".zshrc"),
        'source "$HOME/.config/zsh/first.zsh"\n',
      );
      writeFileSync(firstPath, 'source "$HOME/.config/zsh/missing.zsh"\n');

      const ran = runSetupCli(["migration", "scan", "--json"], unguardedFx.env);
      expect(ran.exitCode).toBe(3);
      const result = readEnvelopeResult(ran.parsed);
      expect(result.causeCode).toBe("DOMAIN_SETUP_SCAN_FINDINGS");
      const findings = readLastScanLogFindings(unguardedFx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "unresolved-source" &&
            item.path.endsWith("/first.zsh") &&
            item.location === "line 1",
        ),
      ).toBe(true);
    } finally {
      rmSync(unguardedFx.root, { recursive: true, force: true });
    }

    const guardedFx = createScanFixture("scan-r2-dangling-guarded-");
    try {
      const zshDir = join(guardedFx.home, ".config", "zsh");
      mkdirSync(zshDir, { recursive: true });
      const firstPath = join(zshDir, "first.zsh");
      const missingLink = join(zshDir, "missing.zsh");
      symlinkSync(join(zshDir, "does-not-exist.zsh"), missingLink);
      writeFileSync(
        join(guardedFx.home, ".zshrc"),
        'source "$HOME/.config/zsh/first.zsh"\n',
      );
      writeFileSync(
        firstPath,
        '[ -f "$HOME/.config/zsh/missing.zsh" ] && source "$HOME/.config/zsh/missing.zsh"\n',
      );

      const ran = runSetupCli(["migration", "scan", "--json"], guardedFx.env);
      expect({ exitCode: ran.exitCode, stderr: ran.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const result = readEnvelopeResult(ran.parsed);
      expect(result.causeCode).toBe("SUCCESS_COMPLETED");
      expect(readFindings(result.data)).toEqual([]);
    } finally {
      rmSync(guardedFx.root, { recursive: true, force: true });
    }
  });

  test("existing scan-log.jsonl with mode 0644 is tightened to 0600 after scan", () => {
    const fx = createScanFixture("scan-r2-log-mode-");
    try {
      const setupState = join(fx.stateHome, "setup");
      mkdirSync(setupState, { recursive: true, mode: 0o700 });
      const logPath = join(setupState, "scan-log.jsonl");
      writeFileSync(
        logPath,
        `${JSON.stringify({ date: "2026-11-25", clean: true, findings: [] })}\n`,
        { mode: 0o644 },
      );
      chmodSync(logPath, 0o644);
      expect(statSync(logPath).mode & 0o777).toBe(0o644);

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(0);
      expect(statSync(logPath).mode & 0o777).toBe(0o600);
      const lines = readFileSync(logPath, "utf8").trim().split("\n");
      expect(lines.length).toBe(2);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("scan declines when scan-log.jsonl is a symlink or setup state folder is a symlink, leaving targets untouched", () => {
    const linkedLogFx = createScanFixture("scan-r2-linked-log-");
    try {
      const targetFile = join(linkedLogFx.home, ".env.synthetic");
      writeFileSync(targetFile, "ORIGINAL=1\n", { mode: 0o600 });
      const setupState = join(linkedLogFx.stateHome, "setup");
      mkdirSync(setupState, { recursive: true, mode: 0o700 });
      symlinkSync(targetFile, join(setupState, "scan-log.jsonl"));

      const ran = runSetupCli(["migration", "scan", "--json"], linkedLogFx.env);
      expect(ran.exitCode).toBe(3);
      const result = readEnvelopeResult(ran.parsed);
      expect(result.causeCode).toBe("DOMAIN_SETUP_SCAN_LOG_UNSAFE");
      expect(result.repairAction).not.toBeNull();
      expect(readFileSync(targetFile, "utf8")).toBe("ORIGINAL=1\n");
    } finally {
      rmSync(linkedLogFx.root, { recursive: true, force: true });
    }

    const linkedDirFx = createScanFixture("scan-r2-linked-state-dir-");
    try {
      const targetDir = join(linkedDirFx.root, "real-state-target");
      mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      symlinkSync(targetDir, join(linkedDirFx.stateHome, "setup"));

      const ran = runSetupCli(["migration", "scan", "--json"], linkedDirFx.env);
      expect(ran.exitCode).toBe(3);
      const result = readEnvelopeResult(ran.parsed);
      expect(result.causeCode).toBe("DOMAIN_SETUP_SCAN_LOG_UNSAFE");
      expect(result.repairAction).not.toBeNull();
      expect(readdirSync(targetDir)).toEqual([]);
    } finally {
      rmSync(linkedDirFx.root, { recursive: true, force: true });
    }
  });

  test("ledger at migration/.env and ledger symlink to .ssh/id_test are never read and emit no inventory finding", () => {
    const fx = createScanFixture("scan-r2-secret-ledger-");
    try {
      mkdirSync(join(fx.home, "x", "y"), { recursive: true });
      const hiddenLink = join(fx.home, "x", "y", "deep-secret-ledger-link");
      symlinkSync(join(fx.oldCheckout, "bin", "tool"), hiddenLink);

      const migrationDir = join(fx.stateHome, "setup", "migration");
      const linkedLedgerDir = join(migrationDir, "x");
      mkdirSync(linkedLedgerDir, { recursive: true });
      const ledgerLine = `${JSON.stringify({ destination: hiddenLink })}\n`;

      writeFileSync(join(migrationDir, ".env"), ledgerLine, { mode: 0o600 });

      mkdirSync(join(fx.home, ".ssh"), { recursive: true });
      const sshKey = join(fx.home, ".ssh", "id_test");
      writeFileSync(sshKey, ledgerLine, { mode: 0o600 });
      symlinkSync(sshKey, join(linkedLedgerDir, "ledger.jsonl"));

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect({ exitCode: ran.exitCode, stderr: ran.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const result = readEnvelopeResult(ran.parsed);
      expect(result.causeCode).toBe("SUCCESS_COMPLETED");
      expect(readFindings(result.data)).toEqual([]);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });
});
