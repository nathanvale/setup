import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { melbourneCalendarDay } from "../src/migration/rules.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  createScanFixture,
  readEnvelopeResult,
  readFindings,
  readLastScanLogFindings,
  writeScanLogEntries,
} from "./support/scan-fixture.ts";

setDefaultTimeout(30_000);

function priorCleanDays(count: number): readonly {
  readonly date: string;
  readonly clean: boolean;
  readonly findings: readonly unknown[];
}[] {
  const now = new Date();
  const entries: {
    readonly date: string;
    readonly clean: boolean;
    readonly findings: readonly unknown[];
  }[] = [];
  for (let offset = count; offset >= 1; offset -= 1) {
    const day = new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
    entries.push({
      date: melbourneCalendarDay(day),
      clean: true,
      findings: [],
    });
  }
  return entries;
}

describe("setup migration scan round 4 multi-line guards and unreadable inputs", () => {
  test("accepts multi-line && and if guards when guarded files are absent", () => {
    const fx = createScanFixture("scan-r4-multiline-guarded-");
    try {
      const absentPlugin = join(
        fx.home,
        "opt/homebrew/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh",
      );
      writeFileSync(
        join(fx.home, ".zshrc"),
        [
          `[[ -r ${absentPlugin} ]] &&`,
          `  source ${absentPlugin}`,
          "",
          'if [[ "$dotfiles_profile" == "server" && -r "$HOME/.config/zsh/server.zsh" ]]; then',
          '  source "$HOME/.config/zsh/server.zsh"',
          "fi",
          "",
        ].join("\n"),
      );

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

  test("reports unresolved-source when multi-line && or if guard tests a different path than sourced", () => {
    const andMismatchFx = createScanFixture("scan-r4-and-mismatch-");
    try {
      const otherPlugin = join(
        andMismatchFx.home,
        "opt/homebrew/share/zsh-syntax-highlighting/other.zsh",
      );
      const absentPlugin = join(
        andMismatchFx.home,
        "opt/homebrew/share/zsh-syntax-highlighting/zsh-syntax-highlighting.zsh",
      );
      writeFileSync(
        join(andMismatchFx.home, ".zshrc"),
        [`[[ -r ${otherPlugin} ]] &&`, `  source ${absentPlugin}`, ""].join(
          "\n",
        ),
      );

      const ran = runSetupCli(
        ["migration", "scan", "--json"],
        andMismatchFx.env,
      );
      expect(ran.exitCode).toBe(3);
      const findings = readLastScanLogFindings(andMismatchFx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "unresolved-source" && item.path.endsWith("/.zshrc"),
        ),
      ).toBe(true);
    } finally {
      rmSync(andMismatchFx.root, { recursive: true, force: true });
    }

    const ifMismatchFx = createScanFixture("scan-r4-if-mismatch-");
    try {
      writeFileSync(
        join(ifMismatchFx.home, ".zshrc"),
        [
          'if [[ "$dotfiles_profile" == "server" && -r "$HOME/.config/zsh/other.zsh" ]]; then',
          '  source "$HOME/.config/zsh/server.zsh"',
          "fi",
          "",
        ].join("\n"),
      );

      const ran = runSetupCli(
        ["migration", "scan", "--json"],
        ifMismatchFx.env,
      );
      expect(ran.exitCode).toBe(3);
      const findings = readLastScanLogFindings(ifMismatchFx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "unresolved-source" && item.path.endsWith("/.zshrc"),
        ),
      ).toBe(true);
    } finally {
      rmSync(ifMismatchFx.root, { recursive: true, force: true });
    }
  });

  test("follows source after trailing && on previous line and reports old-checkout reference in first.zsh", () => {
    const fx = createScanFixture("scan-r4-and-follow-");
    try {
      writeFileSync(join(fx.home, "first.zsh"), "echo ~/code/dotfiles/x\n");
      writeFileSync(
        join(fx.home, ".zshrc"),
        ["foo &&", '  source "$HOME/first.zsh"', ""].join("\n"),
      );

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(3);
      const findings = readLastScanLogFindings(fx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "mentions" && item.path.endsWith("/first.zsh"),
        ),
      ).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("treats crontab exiting 1 with no crontab for user as clean", () => {
    const fx = createScanFixture("scan-r4-crontab-empty-", {
      crontabScript:
        "#!/bin/sh\necho 'crontab: no crontab for user' >&2\nexit 1\n",
    });
    try {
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

  test("records unreadable finding and declines archive gate when crontab fails with error or is killed", () => {
    const cases: readonly { readonly name: string; readonly script: string }[] =
      [
        {
          name: "crontab exits 1 with permission error",
          script: "#!/bin/sh\necho 'crontab: permission denied' >&2\nexit 1\n",
        },
        {
          name: "crontab killed by signal",
          script: "#!/bin/sh\nkill -9 $$\n",
        },
      ];

    for (const testCase of cases) {
      const fx = createScanFixture("scan-r4-crontab-fail-", {
        crontabScript: testCase.script,
      });
      try {
        writeScanLogEntries(fx.stateHome, priorCleanDays(6));

        const ran = runSetupCli(
          ["migration", "scan", "--archive-gate", "--json"],
          fx.env,
        );
        expect({ name: testCase.name, exitCode: ran.exitCode }).toEqual({
          name: testCase.name,
          exitCode: 3,
        });
        const result = readEnvelopeResult(ran.parsed);
        expect({ name: testCase.name, causeCode: result.causeCode }).toEqual({
          name: testCase.name,
          causeCode: "DOMAIN_SETUP_ARCHIVE_GATE_DECLINED",
        });

        const findings = readLastScanLogFindings(fx.stateHome);
        expect({
          name: testCase.name,
          hasUnreadableCrontab: findings.some(
            (item) =>
              item.kind === "unreadable" && item.path === "user crontab",
          ),
        }).toEqual({ name: testCase.name, hasUnreadableCrontab: true });

        const logPath = join(fx.stateHome, "setup", "scan-log.jsonl");
        const lines = readFileSync(logPath, "utf8").trim().split("\n");
        const lastEntry: unknown = JSON.parse(lines[lines.length - 1] ?? "");
        expect(lastEntry).toMatchObject({ clean: false });
      } finally {
        rmSync(fx.root, { recursive: true, force: true });
      }
    }
  });

  test("records unreadable findings for existing mode 000 settings.json and route file", () => {
    const fx = createScanFixture("scan-r4-mode-000-");
    const settingsPath = join(fx.home, ".claude", "settings.json");
    const routeDir = join(fx.home, "code", "agent-home");
    const routePath = join(routeDir, "startup.md");
    try {
      mkdirSync(routeDir, { recursive: true });
      writeFileSync(routePath, "Read `~/code/setup/README.md`.\n");
      chmodSync(settingsPath, 0o000);
      chmodSync(routePath, 0o000);

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(3);
      const result = readEnvelopeResult(ran.parsed);
      expect(result.causeCode).toBe("DOMAIN_SETUP_SCAN_FINDINGS");

      const findings = readLastScanLogFindings(fx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "unreadable" &&
            item.path.endsWith("/.claude/settings.json"),
        ),
      ).toBe(true);
      expect(
        findings.some(
          (item) =>
            item.kind === "unreadable" &&
            item.path.endsWith("/code/agent-home/startup.md"),
        ),
      ).toBe(true);
    } finally {
      chmodSync(settingsPath, 0o600);
      chmodSync(routePath, 0o600);
      rmSync(fx.root, { recursive: true, force: true });
    }
  });
});
