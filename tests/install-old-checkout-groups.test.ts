import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInstallPreflight } from "../src/install/preflight.ts";
import type { Profile } from "../src/install/rules.ts";
import { loadProfilePlan } from "../src/shared/filesystem.ts";
import { testFolder } from "./support/test-folder.ts";

const repoRoot = join(import.meta.dir, "..");

function writeGroupLedger(params: {
  readonly stateRoot: string;
  readonly home: string;
  readonly folderName: string;
  readonly state?: string;
  readonly reverted?: boolean;
}): void {
  const dir = join(params.stateRoot, "migration", params.folderName);
  mkdirSync(dir, { recursive: true });
  const row = {
    step: "layer-cutover",
    action: "link",
    destination: join(params.home, ".zshrc"),
    before: {
      kind: "symlink",
      linkTarget: join(params.home, "code", "dotfiles", ".zshrc"),
      mode: 0o777,
      owner: "0:0",
      inode: "1",
      size: "0",
      loaded: false,
    },
    after: {
      kind: "symlink",
      linkTarget: join(repoRoot, ".zshrc"),
      mode: 0o777,
      owner: "0:0",
      inode: "2",
      size: "0",
      loaded: false,
    },
    state: params.state ?? "done",
  };
  writeFileSync(join(dir, "ledger.jsonl"), `${JSON.stringify(row)}\n`, {
    mode: 0o600,
  });
  if (params.reverted === true) {
    writeFileSync(
      join(dir, "reverted.json"),
      JSON.stringify({ step: "layer-cutover" }),
      { mode: 0o600 },
    );
  }
}

function runPreflightForProfile(
  home: string,
  stateRoot: string,
  profile: Profile,
) {
  const plan = loadProfilePlan({ repoRoot, home, platform: "darwin" }, profile);
  return runInstallPreflight({
    profile: plan.profile,
    repoRoot,
    home,
    stateRoot,
    backup: false,
    activeLinks: plan.activeLinks,
    activeSeeds: plan.activeSeeds,
    seedErrors: plan.seedErrors,
  });
}

describe("install old-checkout refusal per link group (AC-07)", () => {
  test("refuses desktop with only shell done and names app-config, vscode, local-bin; proceeds when all four are done; refuses again after revert", () => {
    const root = testFolder("setup-81-ac07-");
    try {
      const home = join(root, "home");
      const stateRoot = join(root, "state", "setup");
      mkdirSync(join(home, "code", "dotfiles"), { recursive: true });
      mkdirSync(stateRoot, { recursive: true });

      writeGroupLedger({
        stateRoot,
        home,
        folderName: "layer-cutover-shell-2026-12-07T00-00-01-000Z-aaaa1111",
      });

      const afterShellOnly = runPreflightForProfile(home, stateRoot, "desktop");
      expect(afterShellOnly.ok).toBe(false);
      if (!afterShellOnly.ok) {
        expect(afterShellOnly.causeCode).toBe(
          "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        );
        expect(afterShellOnly.data).toMatchObject({
          oldCheckout: join(home, "code", "dotfiles"),
          missingGroups: ["app-config", "vscode", "local-bin"],
        });
      }

      writeGroupLedger({
        stateRoot,
        home,
        folderName:
          "layer-cutover-app-config-2026-12-07T00-00-02-000Z-bbbb2222",
      });
      writeGroupLedger({
        stateRoot,
        home,
        folderName: "layer-cutover-vscode-2026-12-07T00-00-03-000Z-cccc3333",
      });
      writeGroupLedger({
        stateRoot,
        home,
        folderName: "layer-cutover-local-bin-2026-12-07T00-00-04-000Z-dddd4444",
      });

      const afterAllDone = runPreflightForProfile(home, stateRoot, "desktop");
      if (!afterAllDone.ok) {
        expect(afterAllDone.causeCode).not.toBe(
          "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        );
      }

      writeGroupLedger({
        stateRoot,
        home,
        folderName:
          "layer-cutover-app-config-2026-12-07T00-00-02-000Z-bbbb2222",
        reverted: true,
      });

      const afterRevert = runPreflightForProfile(home, stateRoot, "desktop");
      expect(afterRevert.ok).toBe(false);
      if (!afterRevert.ok) {
        expect(afterRevert.causeCode).toBe("DOMAIN_SETUP_OLD_CHECKOUT_PRESENT");
        expect(afterRevert.data).toMatchObject({
          missingGroups: ["app-config"],
        });
      }

      writeGroupLedger({
        stateRoot,
        home,
        folderName:
          "layer-cutover-app-config-2026-12-07T00-00-05-000Z-eeee5555",
      });

      const afterReapply = runPreflightForProfile(home, stateRoot, "desktop");
      if (!afterReapply.ok) {
        expect(afterReapply.causeCode).not.toBe(
          "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("server profile does not require vscode and shell profile requires only shell", () => {
    const root = testFolder("setup-81-ac07-profiles-");
    try {
      const home = join(root, "home");
      const stateRoot = join(root, "state", "setup");
      mkdirSync(join(home, "code", "dotfiles"), { recursive: true });
      mkdirSync(stateRoot, { recursive: true });

      writeGroupLedger({
        stateRoot,
        home,
        folderName: "layer-cutover-shell-2026-12-07T00-00-01-000Z-aaaa1111",
      });

      const shellPreflight = runPreflightForProfile(home, stateRoot, "shell");
      if (!shellPreflight.ok) {
        expect(shellPreflight.causeCode).not.toBe(
          "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        );
      }

      const serverBefore = runPreflightForProfile(home, stateRoot, "server");
      expect(serverBefore.ok).toBe(false);
      if (!serverBefore.ok) {
        expect(serverBefore.causeCode).toBe(
          "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        );
        expect(serverBefore.data).toMatchObject({
          missingGroups: ["app-config", "local-bin"],
        });
      }

      writeGroupLedger({
        stateRoot,
        home,
        folderName:
          "layer-cutover-app-config-2026-12-07T00-00-02-000Z-bbbb2222",
      });
      writeGroupLedger({
        stateRoot,
        home,
        folderName: "layer-cutover-local-bin-2026-12-07T00-00-03-000Z-cccc3333",
      });

      const serverAfter = runPreflightForProfile(home, stateRoot, "server");
      if (!serverAfter.ok) {
        expect(serverAfter.causeCode).not.toBe(
          "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
