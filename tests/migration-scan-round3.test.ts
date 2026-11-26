import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  createScanFixture,
  readEnvelopeResult,
  readFindings,
  readLastScanLogFindings,
} from "./support/scan-fixture.ts";

setDefaultTimeout(30_000);

function createSymlinkChain(
  chainDir: string,
  hops: number,
  finalTarget: string,
): string {
  mkdirSync(chainDir, { recursive: true });
  let nextTarget = finalTarget;
  for (let index = hops; index >= 1; index -= 1) {
    const linkPath = join(chainDir, `link-${String(index)}`);
    symlinkSync(nextTarget, linkPath);
    nextTarget = linkPath;
  }
  return nextTarget;
}

describe("setup migration scan round 3 active source forms and unresolved link chains", () => {
  test("follows backslash-continued source line and reports finding in first.zsh", () => {
    const fx = createScanFixture("scan-r3-backslash-");
    try {
      writeFileSync(join(fx.home, "first.zsh"), "echo ~/code/dotfiles/x\n");
      writeFileSync(join(fx.home, ".zshrc"), 'source \\\n"$HOME/first.zsh"\n');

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

  test("follows builtin source, builtin dot, and sources after keywords or operators", () => {
    const forms: readonly { readonly name: string; readonly line: string }[] = [
      { name: "builtin source", line: 'builtin source "$HOME/first.zsh"' },
      { name: "builtin dot", line: 'builtin . "$HOME/first.zsh"' },
      {
        name: "if condition source",
        line: 'if source "$HOME/first.zsh"; then :; fi',
      },
      { name: "and-list source", line: 'true && source "$HOME/first.zsh"' },
      { name: "semicolon source", line: 'echo; source "$HOME/first.zsh"' },
      { name: "brace group source", line: '{ source "$HOME/first.zsh"; }' },
    ];

    for (const form of forms) {
      const fx = createScanFixture("scan-r3-form-");
      try {
        writeFileSync(join(fx.home, "first.zsh"), "echo ~/code/dotfiles/x\n");
        writeFileSync(join(fx.home, ".zshrc"), `${form.line}\n`);

        const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
        expect({ name: form.name, exitCode: ran.exitCode }).toEqual({
          name: form.name,
          exitCode: 3,
        });
        const findings = readLastScanLogFindings(fx.stateHome);
        expect({
          name: form.name,
          foundFirst: findings.some(
            (item) =>
              item.kind === "mentions" && item.path.endsWith("/first.zsh"),
          ),
        }).toEqual({ name: form.name, foundFirst: true });
      } finally {
        rmSync(fx.root, { recursive: true, force: true });
      }
    }
  });

  test("decides guarding per command segment so a guard before semicolon does not hide a later missing source", () => {
    const unguardedFx = createScanFixture("scan-r3-guard-sep-");
    try {
      writeFileSync(
        join(unguardedFx.home, ".zshrc"),
        '[ -f "$HOME/a" ] && echo ok; source "$HOME/missing.zsh"\n',
      );

      const ran = runSetupCli(["migration", "scan", "--json"], unguardedFx.env);
      expect(ran.exitCode).toBe(3);
      const findings = readLastScanLogFindings(unguardedFx.stateHome);
      expect(
        findings.some(
          (item) =>
            item.kind === "unresolved-source" &&
            item.path.endsWith("/.zshrc") &&
            item.location === "line 1",
        ),
      ).toBe(true);
    } finally {
      rmSync(unguardedFx.root, { recursive: true, force: true });
    }

    const guardedFx = createScanFixture("scan-r3-guard-direct-");
    try {
      writeFileSync(
        join(guardedFx.home, ".zshrc"),
        '[ -f "$HOME/m.zsh" ] && source "$HOME/m.zsh"\n',
      );

      const ran = runSetupCli(["migration", "scan", "--json"], guardedFx.env);
      expect({ exitCode: ran.exitCode, stderr: ran.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const result = readEnvelopeResult(ran.parsed);
      expect(readFindings(result.data)).toEqual([]);
    } finally {
      rmSync(guardedFx.root, { recursive: true, force: true });
    }
  });

  test("refuses to read a 41-hop symlink chain ending in .ssh/id_test", () => {
    const fx = createScanFixture("scan-r3-41hop-secret-");
    try {
      mkdirSync(join(fx.home, ".ssh"), { recursive: true });
      mkdirSync(join(fx.home, ".claude", "hooks"), { recursive: true });
      const sshTarget = join(fx.home, ".ssh", "id_test");
      writeFileSync(sshTarget, "~/code/dotfiles/bin/tool\n", { mode: 0o600 });

      const chainStart = createSymlinkChain(
        join(fx.home, "chain"),
        40,
        sshTarget,
      );
      symlinkSync(chainStart, join(fx.home, ".claude", "hooks", "probe"));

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

  test("reports unresolved-source when a 41-hop symlink chain is used as an active source", () => {
    const fx = createScanFixture("scan-r3-41hop-source-");
    try {
      const target = join(fx.home, "real.zsh");
      writeFileSync(target, "echo ok\n");
      const chainStart = createSymlinkChain(join(fx.home, "chain"), 41, target);
      writeFileSync(join(fx.home, ".zshrc"), `source "${chainStart}"\n`);

      const ran = runSetupCli(["migration", "scan", "--json"], fx.env);
      expect(ran.exitCode).toBe(3);
      const findings = readLastScanLogFindings(fx.stateHome);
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

  test("does not follow source inside strings or comments", () => {
    const fx = createScanFixture("scan-r3-string-comment-");
    try {
      writeFileSync(
        join(fx.home, ".zshrc"),
        [
          'echo "source $HOME/missing.zsh"',
          "# source $HOME/missing.zsh",
          "",
        ].join("\n"),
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
});
