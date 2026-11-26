import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  rmSync,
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
  runInProcessScan,
  writeScanLogEntries,
} from "./support/scan-fixture.ts";

setDefaultTimeout(30_000);

describe("migration scan source chains, routes, and archive gate (AC-07, R3-F2, R3-F5)", () => {
  test("R3-F2: follows source chains two files deep and names second.zsh", () => {
    const fx = createScanFixture("scan-r3-f2-");
    try {
      const firstPath = join(fx.home, ".config", "zsh", "first.zsh");
      const secondPath = join(
        fx.home,
        ".config",
        "zsh",
        "nested",
        "second.zsh",
      );
      mkdirSync(join(fx.home, ".config", "zsh", "nested"), { recursive: true });
      writeFileSync(
        join(fx.home, ".zshrc"),
        'source "$HOME/.config/zsh/first.zsh"\n',
      );
      writeFileSync(firstPath, ". ~/.config/zsh/nested/second.zsh\n");
      writeFileSync(
        secondPath,
        'export PATH="$HOME/code/dotfiles/bin:$PATH"\n',
      );

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(3);
      const findings = readFindings(readEnvelopeResult(ran.parsed).data);
      expect(
        findings.some(
          (item) =>
            item.kind === "mentions" &&
            item.path.endsWith("/nested/second.zsh") &&
            item.location === "line 1",
        ),
      ).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("source loop terminates cleanly without false findings", () => {
    const fx = createScanFixture("scan-source-loop-");
    try {
      mkdirSync(join(fx.home, ".config", "zsh"), { recursive: true });
      writeFileSync(
        join(fx.home, ".zshrc"),
        'source "$HOME/.config/zsh/a.zsh"\n',
      );
      writeFileSync(
        join(fx.home, ".config", "zsh", "a.zsh"),
        'source "$HOME/.config/zsh/b.zsh"\n',
      );
      writeFileSync(
        join(fx.home, ".config", "zsh", "b.zsh"),
        'source "$HOME/.config/zsh/a.zsh"\n',
      );

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(0);
      expect(readFindings(readEnvelopeResult(ran.parsed).data)).toEqual([]);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("source of a path with an unset variable is reported as an unresolved active source", () => {
    const fx = createScanFixture("scan-unresolved-source-");
    try {
      writeFileSync(
        join(fx.home, ".zshrc"),
        'source "$UNSET_CUSTOM_DIR/init.zsh"\n',
      );

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(3);
      const findings = readFindings(readEnvelopeResult(ran.parsed).data);
      expect(
        findings.some(
          (item) =>
            item.kind === "unresolved-source" &&
            item.path.endsWith("/.zshrc") &&
            item.location === "line 1",
        ),
      ).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("secret-shaped files are never read by name or by resolved path", () => {
    const fx = createScanFixture("scan-secret-skip-");
    try {
      const envPath = join(fx.home, ".env");
      writeFileSync(envPath, `SECRET_SHOULD_NOT_BE_READ=${fx.oldCheckout}\n`, {
        mode: 0o600,
      });
      symlinkSync(envPath, join(fx.home, "harmless.zsh"));
      writeFileSync(join(fx.home, ".zshrc"), 'source "$HOME/harmless.zsh"\n');

      const beforeHome = captureFingerprint(fx.home);
      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(0);
      expect(readFindings(readEnvelopeResult(ran.parsed).data)).toEqual([]);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(fx.home)).equal,
      ).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("route file passes on final route with old checkout hidden and fails on old-checkout route whether present or hidden", () => {
    const fx = createScanFixture("scan-route-file-");
    try {
      mkdirSync(join(fx.newRepo, "docs", "mac"), { recursive: true });
      writeFileSync(join(fx.newRepo, "docs", "mac", "storage.md"), "guide\n");
      mkdirSync(join(fx.home, "code", "wiki-personal"), { recursive: true });
      const startupPath = join(fx.home, "code", "wiki-personal", "startup.md");

      writeFileSync(
        startupPath,
        "Mac storage: read `$HOME/code/dotfiles/docs/mac/storage.md#section`.\n",
      );
      const redWhilePresent = runSetupCli(
        ["migration", "scan", "--json"],
        fx.env,
      );
      expect(redWhilePresent.exitCode).toBe(3);
      expect(
        readFindings(readEnvelopeResult(redWhilePresent.parsed).data).some(
          (item) =>
            item.kind === "route-old-checkout" &&
            item.path.endsWith("/wiki-personal/startup.md"),
        ),
      ).toBe(true);

      rmSync(fx.oldCheckout, { recursive: true, force: true });
      const redWhileHidden = runSetupCli(
        ["migration", "scan", "--json"],
        fx.env,
      );
      expect(redWhileHidden.exitCode).toBe(3);

      writeFileSync(
        startupPath,
        "Mac storage: read `$HOME/code/setup/docs/mac/storage.md`.\n",
      );
      const greenWhileHidden = runSetupCli(
        ["migration", "scan", "--json"],
        fx.env,
      );
      expect(greenWhileHidden.exitCode).toBe(0);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("R3-F5: --archive-gate refuses zero history, six days, missing day, red day, and red current run; passes seven clean Melbourne days", async () => {
    const melbourneNow = new Date("2026-11-25T13:30:00Z");

    const zeroHistoryFx = createScanFixture("gate-zero-");
    try {
      const cliZero = runSetupCli(
        ["migration", "scan", "--archive-gate", "--json"],
        zeroHistoryFx.env,
      );
      expect(cliZero.exitCode).toBe(3);
      expect(readEnvelopeResult(cliZero.parsed).causeCode).toBe(
        "DOMAIN_SETUP_ARCHIVE_GATE_DECLINED",
      );
    } finally {
      rmSync(zeroHistoryFx.root, { recursive: true, force: true });
    }

    const sixDaysFx = createScanFixture("gate-six-");
    try {
      writeScanLogEntries(sixDaysFx.stateHome, [
        { date: "2026-11-21", clean: true, findings: [] },
        { date: "2026-11-22", clean: true, findings: [] },
        { date: "2026-11-23", clean: true, findings: [] },
        { date: "2026-11-24", clean: true, findings: [] },
        { date: "2026-11-25", clean: true, findings: [] },
      ]);
      const result = await runInProcessScan(
        sixDaysFx,
        ["migration", "scan", "--archive-gate"],
        melbourneNow,
      );
      expect(result.exitCode).toBe(3);
      expect(result.causeCode).toBe("DOMAIN_SETUP_ARCHIVE_GATE_DECLINED");
    } finally {
      rmSync(sixDaysFx.root, { recursive: true, force: true });
    }

    const missingDayFx = createScanFixture("gate-missing-");
    try {
      writeScanLogEntries(missingDayFx.stateHome, [
        { date: "2026-11-20", clean: true, findings: [] },
        { date: "2026-11-21", clean: true, findings: [] },
        { date: "2026-11-22", clean: true, findings: [] },
        { date: "2026-11-24", clean: true, findings: [] },
        { date: "2026-11-25", clean: true, findings: [] },
      ]);
      const result = await runInProcessScan(
        missingDayFx,
        ["migration", "scan", "--archive-gate"],
        melbourneNow,
      );
      expect(result.exitCode).toBe(3);
      expect(result.causeCode).toBe("DOMAIN_SETUP_ARCHIVE_GATE_DECLINED");
    } finally {
      rmSync(missingDayFx.root, { recursive: true, force: true });
    }

    const redDayFx = createScanFixture("gate-red-day-");
    try {
      writeScanLogEntries(redDayFx.stateHome, [
        { date: "2026-11-20", clean: true, findings: [] },
        { date: "2026-11-21", clean: true, findings: [] },
        { date: "2026-11-22", clean: false, findings: [] },
        { date: "2026-11-22", clean: true, findings: [] },
        { date: "2026-11-23", clean: true, findings: [] },
        { date: "2026-11-24", clean: true, findings: [] },
        { date: "2026-11-25", clean: true, findings: [] },
      ]);
      const result = await runInProcessScan(
        redDayFx,
        ["migration", "scan", "--archive-gate"],
        melbourneNow,
      );
      expect(result.exitCode).toBe(3);
      expect(result.causeCode).toBe("DOMAIN_SETUP_ARCHIVE_GATE_DECLINED");
    } finally {
      rmSync(redDayFx.root, { recursive: true, force: true });
    }

    const redCurrentFx = createScanFixture("gate-red-current-");
    try {
      writeScanLogEntries(redCurrentFx.stateHome, [
        { date: "2026-11-20", clean: true, findings: [] },
        { date: "2026-11-21", clean: true, findings: [] },
        { date: "2026-11-22", clean: true, findings: [] },
        { date: "2026-11-23", clean: true, findings: [] },
        { date: "2026-11-24", clean: true, findings: [] },
        { date: "2026-11-25", clean: true, findings: [] },
        { date: "2026-11-26", clean: true, findings: [] },
      ]);
      writeFileSync(
        join(redCurrentFx.home, ".zshrc"),
        "source $HOME/code/dotfiles/bin/tool\n",
      );
      const result = await runInProcessScan(
        redCurrentFx,
        ["migration", "scan", "--archive-gate"],
        melbourneNow,
      );
      expect(result.exitCode).toBe(3);
      expect(result.causeCode).toBe("DOMAIN_SETUP_ARCHIVE_GATE_DECLINED");
    } finally {
      rmSync(redCurrentFx.root, { recursive: true, force: true });
    }

    const sevenCleanFx = createScanFixture("gate-seven-clean-");
    try {
      const logPath = writeScanLogEntries(sevenCleanFx.stateHome, [
        { date: "2026-11-20", clean: true, findings: [] },
        { date: "2026-11-21", clean: true, findings: [] },
        { date: "2026-11-22", clean: true, findings: [] },
        { date: "2026-11-23", clean: true, findings: [] },
        { date: "2026-11-24", clean: true, findings: [] },
        { date: "2026-11-25", clean: true, findings: [] },
      ]);
      const result = await runInProcessScan(
        sevenCleanFx,
        ["migration", "scan", "--archive-gate"],
        melbourneNow,
      );
      expect(result.exitCode).toBe(0);
      expect(result.causeCode).toBe("SUCCESS_UNCHANGED");

      const lines = readFileSync(logPath, "utf8").trim().split("\n");
      const lastLine: unknown = JSON.parse(lines[lines.length - 1] ?? "");
      expect(lastLine).toMatchObject({
        date: "2026-11-26",
        clean: true,
        findings: [],
      });
    } finally {
      rmSync(sevenCleanFx.root, { recursive: true, force: true });
    }
  });
});
