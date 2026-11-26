import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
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
  type ScanFixture,
} from "./support/scan-fixture.ts";

setDefaultTimeout(30_000);

describe("setup migration scan (AC-07)", () => {
  test("clean HOME passes and leaves Fingerprint unchanged apart from scan-log.jsonl (mode 0600)", () => {
    const fx = createScanFixture("scan-clean-");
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

      const scanLogPath = join(fx.stateHome, "setup", "scan-log.jsonl");
      expect(statSync(scanLogPath).mode & 0o777).toBe(0o600);
      const lines = readFileSync(scanLogPath, "utf8").trim().split("\n");
      expect(lines.length).toBe(1);
      const logged: unknown = JSON.parse(lines[0] ?? "");
      expect(logged).toMatchObject({ clean: true, findings: [] });
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("history-only ~/.claude.json passes, while live value outside history fields fails", () => {
    const fx = createScanFixture("scan-claude-json-");
    try {
      writeFileSync(
        join(fx.home, ".claude.json"),
        `${JSON.stringify({
          githubRepoPaths: { x: [fx.oldCheckout] },
          projects: { [fx.oldCheckout]: { mcpServers: {} } },
        })}\n`,
      );
      const cleanRun = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(cleanRun.exitCode).toBe(0);

      writeFileSync(
        join(fx.home, ".claude.json"),
        `${JSON.stringify({
          mcpServers: { a: { command: `${fx.oldCheckout}/bin/tool` } },
        })}\n`,
      );
      const redRun = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(redRun.exitCode).toBe(3);
      const result = readEnvelopeResult(redRun.parsed);
      expect(result.causeCode).toBe("DOMAIN_SETUP_SCAN_FINDINGS");
      const findings = readLastScanLogFindings(fx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "mentions" &&
            item.path.endsWith("/.claude.json") &&
            item.location === "mcpServers.a.command",
        ),
      ).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("sibling path sharing the old-checkout prefix is not a finding", () => {
    const fx = createScanFixture("scan-sibling-prefix-");
    try {
      writeFileSync(
        join(fx.home, ".claude.json"),
        `${JSON.stringify({
          projects: { [`${fx.oldCheckout}-private`]: {} },
        })}\n`,
      );
      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(0);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("ports every missed-reference case from test-scan.sh and rehearse-n2-n3.sh", () => {
    const cases: readonly {
      readonly name: string;
      readonly setup: (fx: ScanFixture) => void;
      readonly expectedKind: string;
      readonly pathEndsWith: string;
    }[] = [
      {
        name: "regular .zshrc sources the old checkout",
        setup: (fx) => {
          writeFileSync(
            join(fx.home, ".zshrc"),
            "source $HOME/code/dotfiles/bin/tool\n",
          );
        },
        expectedKind: "mentions",
        pathEndsWith: "/.zshrc",
      },
      {
        name: "regular Claude hooks.json names an old hook",
        setup: (fx) => {
          writeFileSync(
            join(fx.home, ".claude", "hooks.json"),
            `${JSON.stringify({
              hooks: { x: [{ command: `bash ${fx.oldCheckout}/bin/tool` }] },
            })}\n`,
          );
        },
        expectedKind: "mentions",
        pathEndsWith: "/.claude/hooks.json",
      },
      {
        name: "relative CLAUDE.md link resolves into the old checkout",
        setup: (fx) => {
          symlinkSync(
            "../code/dotfiles/bin/tool",
            join(fx.home, ".claude", "CLAUDE.md"),
          );
        },
        expectedKind: "link",
        pathEndsWith: "/.claude/CLAUDE.md",
      },
      {
        name: "nested ~/.config/gh/config.yml link at depth 3",
        setup: (fx) => {
          mkdirSync(join(fx.home, ".config", "gh"), { recursive: true });
          symlinkSync(
            join(fx.oldCheckout, "bin", "tool"),
            join(fx.home, ".config", "gh", "config.yml"),
          );
        },
        expectedKind: "link",
        pathEndsWith: "/.config/gh/config.yml",
      },
      {
        name: "chained link: HOME link to a link to the old checkout",
        setup: (fx) => {
          symlinkSync(
            join(fx.oldCheckout, "bin", "tool"),
            join(fx.home, "mid"),
          );
          mkdirSync(join(fx.home, ".local", "bin"), { recursive: true });
          symlinkSync("../../mid", join(fx.home, ".local", "bin", "t"));
        },
        expectedKind: "link",
        pathEndsWith: "/.local/bin/t",
      },
      {
        name: "dangling link naming the old checkout",
        setup: (fx) => {
          symlinkSync(
            join(fx.oldCheckout, "gone"),
            join(fx.home, ".config", "stale"),
          );
        },
        expectedKind: "link",
        pathEndsWith: "/.config/stale",
      },
      {
        name: "LaunchAgent plist names an old script",
        setup: (fx) => {
          mkdirSync(join(fx.home, "Library", "LaunchAgents"), {
            recursive: true,
          });
          writeFileSync(
            join(fx.home, "Library", "LaunchAgents", "x.plist"),
            `<string>${fx.oldCheckout}/bin/tool</string>\n`,
          );
        },
        expectedKind: "mentions",
        pathEndsWith: "LaunchAgents/x.plist",
      },
      {
        name: "missed ~/.config/launchd link blocks archive scan",
        setup: (fx) => {
          symlinkSync(
            join(fx.oldCheckout, "config", "launchd"),
            join(fx.home, ".config", "launchd"),
          );
        },
        expectedKind: "link",
        pathEndsWith: "/.config/launchd",
      },
      {
        name: "Codex config names the old checkout",
        setup: (fx) => {
          writeFileSync(
            join(fx.home, ".codex", "config.toml"),
            `[marketplaces.p]\nsource = "${fx.oldCheckout}"\n`,
          );
        },
        expectedKind: "mentions",
        pathEndsWith: "/.codex/config.toml",
      },
      {
        name: "$HOME-relative mention in Codex hooks.json",
        setup: (fx) => {
          writeFileSync(
            join(fx.home, ".codex", "hooks.json"),
            '{"c":"bash \\"$HOME/code/dotfiles/bin/tool\\""}\n',
          );
        },
        expectedKind: "mentions",
        pathEndsWith: "/.codex/hooks.json",
      },
      {
        name: "Pi settings skills point into the old checkout",
        setup: (fx) => {
          mkdirSync(join(fx.home, ".pi", "agent"), { recursive: true });
          writeFileSync(
            join(fx.home, ".pi", "agent", "settings.json"),
            `${JSON.stringify({ skills: [`${fx.oldCheckout}/bin`] })}\n`,
          );
        },
        expectedKind: "mentions",
        pathEndsWith: "/.pi/agent/settings.json",
      },
    ];

    for (const item of cases) {
      const fx = createScanFixture("scan-case-");
      try {
        item.setup(fx);
        const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
        expect({ name: item.name, exitCode: ran.exitCode }).toEqual({
          name: item.name,
          exitCode: 3,
        });
        const result = readEnvelopeResult(ran.parsed);
        expect(result.causeCode).toBe("DOMAIN_SETUP_SCAN_FINDINGS");
        const findings = readLastScanLogFindings(fx.stateHome);
        expect(
          findings.some(
            (finding) =>
              finding.kind === item.expectedKind &&
              finding.path.endsWith(item.pathEndsWith),
          ),
        ).toBe(true);
      } finally {
        rmSync(fx.root, { recursive: true, force: true });
      }
    }
  });

  test("catches link outside scanned folders through migration ledger inventory and passes when repointed", () => {
    const fx = createScanFixture("scan-ledger-inv-");
    try {
      mkdirSync(join(fx.home, "x", "y"), { recursive: true });
      const deepLink = join(fx.home, "x", "y", "deep-unscanned");
      symlinkSync(join(fx.oldCheckout, "bin", "tool"), deepLink);

      const ledgerDir = join(
        fx.stateHome,
        "setup",
        "migration",
        "layer-cutover-001",
      );
      mkdirSync(ledgerDir, { recursive: true });
      writeFileSync(
        join(ledgerDir, "ledger.jsonl"),
        `${JSON.stringify({
          step: "layer-cutover",
          action: "link",
          destination: deepLink,
          before: {},
          after: {},
          state: "done",
        })}\n`,
        { mode: 0o600 },
      );

      const red = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(red.exitCode).toBe(3);
      const findings = readLastScanLogFindings(fx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "inventory-link" &&
            item.path.endsWith("/x/y/deep-unscanned"),
        ),
      ).toBe(true);

      rmSync(deepLink);
      symlinkSync(join(fx.newRepo, "bin", "tool"), deepLink);
      const green = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(green.exitCode).toBe(0);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("catches PATH entry inside old checkout and crontab mention", () => {
    const fx = createScanFixture("scan-path-cron-", {
      crontabOutput: "0 9 * * * $HOME/code/dotfiles/bin/tool",
    });
    try {
      const ran = runSetupCli(["migration", "scan", "--json"], {
        ...fx.env,
        PATH: `${fx.binDir}:${join(fx.oldCheckout, "bin")}:/usr/bin:/bin`,
      });
      expect(ran.exitCode).toBe(3);
      const findings = readLastScanLogFindings(fx.stateHome);
      expect(findings.some((item) => item.kind === "path-entry")).toBe(true);
      expect(findings.some((item) => item.kind === "crontab")).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("catches references to dotfiles-graveyard as well as dotfiles", () => {
    const fx = createScanFixture("scan-graveyard-");
    try {
      mkdirSync(join(fx.graveyard, "bin"), { recursive: true });
      writeFileSync(join(fx.graveyard, "bin", "tool"), "x\n");
      const clean = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(clean.exitCode).toBe(0);

      writeFileSync(
        join(fx.home, ".zshrc"),
        "export PATH=$HOME/code/dotfiles-graveyard/bin:$PATH\n",
      );
      const red = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(red.exitCode).toBe(3);
      const findings = readLastScanLogFindings(fx.stateHome);
      expect(
        findings.some(
          (item) => item.kind === "mentions" && item.path.endsWith("/.zshrc"),
        ),
      ).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("skips sourced SSH keys, certificate files, and symlinks resolving into .ssh or .gnupg", () => {
    const fx = createScanFixture("scan-secret-files-");
    try {
      mkdirSync(join(fx.home, ".ssh"), { recursive: true });
      mkdirSync(join(fx.home, ".gnupg"), { recursive: true });
      mkdirSync(join(fx.home, ".claude", "rules"), { recursive: true });

      writeFileSync(
        join(fx.home, ".ssh", "id_ed25519"),
        "~/code/dotfiles/bin/tool\n",
      );
      writeFileSync(join(fx.home, ".zshrc"), "source ~/.ssh/id_ed25519\n");

      writeFileSync(
        join(fx.home, ".claude", "rules", "cert.pem"),
        "~/code/dotfiles/bin/tool\n",
      );
      writeFileSync(
        join(fx.home, ".claude", "rules", "server.key"),
        "~/code/dotfiles/bin/tool\n",
      );

      writeFileSync(
        join(fx.home, ".ssh", "config"),
        "~/code/dotfiles/bin/tool\n",
      );
      symlinkSync(
        join(fx.home, ".ssh", "config"),
        join(fx.home, ".claude", "rules", "notes"),
      );

      writeFileSync(
        join(fx.home, ".gnupg", "secring.gpg"),
        "~/code/dotfiles/bin/tool\n",
      );
      symlinkSync(
        join(fx.home, ".gnupg", "secring.gpg"),
        join(fx.home, ".claude", "rules", "keyring"),
      );

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect({ exitCode: ran.exitCode, stderr: ran.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const result = readEnvelopeResult(ran.parsed);
      expect(readFindings(result.data)).toEqual([]);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  test("still reads non-secret lookalike paths such as keynotes.md and dotfiles-private", () => {
    const fx = createScanFixture("scan-non-secret-lookalikes-");
    try {
      mkdirSync(join(fx.home, ".claude", "rules"), { recursive: true });
      mkdirSync(join(fx.home, "code", "dotfiles-private"), { recursive: true });

      writeFileSync(
        join(fx.home, ".claude", "rules", "keynotes.md"),
        "~/code/dotfiles/bin/tool\n",
      );
      writeFileSync(
        join(fx.home, "code", "dotfiles-private", "x"),
        "~/code/dotfiles/bin/tool\n",
      );
      writeFileSync(
        join(fx.home, ".zshrc"),
        "source ~/code/dotfiles-private/x\n",
      );

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(3);
      const findings = readLastScanLogFindings(fx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "mentions" &&
            item.path.endsWith("/.claude/rules/keynotes.md"),
        ),
      ).toBe(true);
      expect(
        findings.some(
          (item) =>
            item.kind === "mentions" &&
            item.path.endsWith("/code/dotfiles-private/x"),
        ),
      ).toBe(true);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });
});
