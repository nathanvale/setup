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
  type CodexStubConfig,
  installCodexStub,
  readCodexRequests,
} from "./support/codex-stub-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  makeInstallStubBin,
  runSetupCli,
  writeDoneLayerCutoverLedger,
} from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const unknownPluginHookKey = "other-plugin@other-market:session_start:0:0";
const unknownPluginHookHash = "sha256:unknown-plugin-hash-1";

function makeCodexCliHarness(root: string, stubConfig: CodexStubConfig) {
  const home = join(root, "home");
  const stateHome = join(root, "state");
  const codexHome = join(home, ".codex");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(stateHome, { recursive: true });
  const { binDir } = makeInstallStubBin(root);
  const { codexLogFile, codexFixtureFile } = installCodexStub(
    root,
    binDir,
    stubConfig,
  );
  const env = {
    HOME: home,
    CODEX_HOME: codexHome,
    XDG_STATE_HOME: stateHome,
    PATH: `${binDir}:/usr/bin:/bin`,
    CODEX_STUB_LOG: codexLogFile,
    CODEX_STUB_FIXTURE: codexFixtureFile,
  };
  return { home, stateHome, codexHome, codexLogFile, env };
}

describe("Codex link refusals and read-only check drift (AC-06)", () => {
  test("unknown plugin hook stays untrusted and check reports untrusted and stale hash drift without config/batchWrite", () => {
    const root = testFolder("codex-unknown-and-stale-");
    try {
      const expectedHooksPath = join(root, "home", ".codex", "hooks.json");
      const { home, stateHome, codexHome, codexLogFile, env } =
        makeCodexCliHarness(root, {
          hooks: [
            {
              key: unknownPluginHookKey,
              sourcePath: expectedHooksPath,
              enabled: true,
              currentHash: unknownPluginHookHash,
            },
          ],
          plugins: {},
        });
      writeFileSync(
        join(codexHome, "config.toml"),
        '[plugins."other-plugin@other-market"]\nenabled = true\n',
      );

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      const configToml = readFileSync(join(codexHome, "config.toml"), "utf8");
      expect(configToml).not.toContain(unknownPluginHookHash);

      writeFileSync(codexLogFile, "");
      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const checked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.stdout).toContain(unknownPluginHookKey);
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(false);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);

      writeFileSync(
        join(codexHome, "config.toml"),
        `${configToml}\n[hooks.state."${unknownPluginHookKey}"]\ntrusted_hash = "sha256:stale-hash"\n`,
      );
      writeFileSync(codexLogFile, "");
      const beforeStaleHome = captureFingerprint(home);
      const beforeStaleState = captureFingerprint(stateHome);
      const staleChecked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(staleChecked.exitCode).not.toBe(0);
      expect(staleChecked.stdout).toContain(unknownPluginHookKey);
      expect(staleChecked.stdout).toContain("modified");
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(false);
      expect(
        compareFingerprints(beforeStaleHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeStaleState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("links: refuses linked config.toml and linked .codex under DOMAIN_SETUP_HARNESS_LINKED with done ledger, logs no config/batchWrite, and control sends config/batchWrite", () => {
    const root = testFolder("codex-links-refusal-");
    try {
      const { home, stateHome, codexHome, codexLogFile, env } =
        makeCodexCliHarness(root, { hooks: [], plugins: {} });
      const oldCodexDir = join(home, "code", "dotfiles", "codex");
      mkdirSync(oldCodexDir, { recursive: true });
      const oldConfigFile = join(oldCodexDir, "config.toml");
      const originalTargetContent = 'model = "gpt-5"\n';
      writeFileSync(oldConfigFile, originalTargetContent);
      writeDoneLayerCutoverLedger(stateHome, home);

      symlinkSync(oldConfigFile, join(codexHome, "config.toml"));
      const beforeLeafHome = captureFingerprint(home);
      const beforeLeafState = captureFingerprint(stateHome);
      const leafRefused = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(leafRefused.exitCode).not.toBe(0);
      expect(leafRefused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
      });
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(false);
      expect(readFileSync(oldConfigFile, "utf8")).toBe(originalTargetContent);
      expect(
        compareFingerprints(beforeLeafHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeLeafState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);

      const leafChecked = runSetupCli(
        ["check", "--profile", "desktop", "--json"],
        env,
      );
      expect(leafChecked.exitCode).not.toBe(0);
      expect(leafChecked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: { codex: { status: "linked" } },
        },
      });

      rmSync(codexHome, { recursive: true, force: true });
      symlinkSync(oldCodexDir, codexHome);
      writeFileSync(codexLogFile, "");
      const beforeAncestorHome = captureFingerprint(home);
      const beforeAncestorState = captureFingerprint(stateHome);
      const ancestorRefused = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(ancestorRefused.exitCode).not.toBe(0);
      expect(ancestorRefused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
      });
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(false);
      expect(readFileSync(oldConfigFile, "utf8")).toBe(originalTargetContent);
      expect(
        compareFingerprints(beforeAncestorHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeAncestorState, captureFingerprint(stateHome))
          .equal,
      ).toBe(true);

      rmSync(codexHome);
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, "config.toml"), originalTargetContent);
      writeFileSync(codexLogFile, "");
      const control = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({ exitCode: control.exitCode, stderr: control.stderr }).toEqual({
        exitCode: 0,
        stderr: "",
      });
      expect(
        readCodexRequests(codexLogFile).some(
          (req) => req.method === "config/batchWrite",
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
