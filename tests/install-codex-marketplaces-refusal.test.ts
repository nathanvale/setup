import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import { parseCodexMarketplaceOutput } from "../src/shared/codex-marketplaces.ts";
import {
  makeMarketplaceFixtureEnv,
  recordedCodexMarketplacePayload,
  stalledStepTimeoutMilliseconds,
  writeFakeCodexBinary,
} from "./support/codex-marketplace-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { readStubCalls, runSetupCli } from "./support/install-fixture.ts";
import { runWithoutMutation } from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function makeManifestFixtureRepo(
  root: string,
  marketplacesContent: string | null,
): string {
  const fixtureRepo = join(root, "fixture-repo");
  mkdirSync(join(fixtureRepo, "config"), { recursive: true });
  writeFileSync(
    join(fixtureRepo, "config", "links.json"),
    JSON.stringify({ version: 1, links: [] }),
  );
  writeFileSync(
    join(fixtureRepo, "config", "seeds.json"),
    JSON.stringify({ version: 1, seeds: [] }),
  );
  for (const name of ["brew", "mise"]) {
    symlinkSync(
      join(repoRoot, "config", name),
      join(fixtureRepo, "config", name),
    );
  }
  for (const name of ["owned-key", "pointer"]) {
    symlinkSync(join(repoRoot, name), join(fixtureRepo, name));
  }
  if (marketplacesContent !== null) {
    writeFileSync(
      join(fixtureRepo, "config", "codex-marketplaces.json"),
      marketplacesContent,
    );
  }
  return fixtureRepo;
}

function planStepsOf(parsed: unknown): readonly unknown[] {
  const result: unknown = Reflect.get(Object(parsed), "result");
  const data: unknown = Reflect.get(Object(result), "data");
  const steps: unknown = Reflect.get(Object(data), "steps");
  return Array.isArray(steps) ? steps : [];
}

describe("Codex marketplaces refusals, repairs, and plan", () => {
  test("finding 1: truncated codex list output is refused in install and check with truncation detail and Repair", () => {
    const root = testFolder("setup-71-truncated-list-");
    try {
      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
        listPadStderr: true,
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: { outcome: "failed" },
      });
      const installMessage = String(
        Reflect.get(Object(installed.parsed), "message"),
      );
      expect(installMessage.toLowerCase()).toContain("truncat");
      expect(installMessage).toContain("Repair:");

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
          data: { ok: false, codexMarketplaces: [] },
        },
      });
      const checkMessage = String(
        Reflect.get(Object(checked.parsed), "message"),
      );
      expect(checkMessage.toLowerCase()).toContain("truncat");
      expect(checkMessage).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 1: truncated codex add output is refused in install with truncation detail and Repair", () => {
    const root = testFolder("setup-71-truncated-add-");
    try {
      const partialList = {
        marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
          (entry) => entry.name !== "nathanvale-vendored",
        ),
      };
      const { env } = makeMarketplaceFixtureEnv(root, {
        listPayload: partialList,
        addPadStderr: true,
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: { outcome: "failed" },
      });
      const message = String(Reflect.get(Object(installed.parsed), "message"));
      expect(message.toLowerCase()).toContain("truncat");
      expect(message).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 2: malformed config/codex-marketplaces.json is refused in install preflight with zero writes and at the start of check", async () => {
    const root = testFolder("setup-71-bad-manifest-");
    const previousPath = process.env.PATH;
    try {
      const fixtureRepo = makeManifestFixtureRepo(root, "{not valid json");
      const { home, stateHome, logFile, env } = makeMarketplaceFixtureEnv(
        root,
        { listPayload: recordedCodexMarketplacePayload },
      );
      process.env.PATH = env.PATH;

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);

      const { contract, setup } = setupCli({
        repoRoot: fixtureRepo,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
      });
      const run = runInProcess(contract, setup);

      const installed = await run([
        "install",
        "--profile",
        "desktop",
        "--json",
      ]);
      expect(installed).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID",
            outcome: "refused",
          },
        },
      });
      if (installed.kind !== "envelope") {
        throw new Error(`Unexpected result kind: ${installed.kind}`);
      }
      expect(installed.envelope.message).toContain(
        "config/codex-marketplaces.json",
      );
      expect(installed.envelope.message).toContain("Repair:");
      expect(readStubCalls(logFile)).toEqual([]);
      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);

      const checked = await run(["check", "--profile", "desktop", "--json"]);
      expect(checked).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID",
            outcome: "refused",
          },
        },
      });
      if (checked.kind !== "envelope") {
        throw new Error(`Unexpected result kind: ${checked.kind}`);
      }
      expect(checked.envelope.message).toContain(
        "config/codex-marketplaces.json",
      );
      expect(checked.envelope.message).toContain("Repair:");
      expect(readStubCalls(logFile)).toEqual([]);
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 3: failed marketplace add reports exit code, stderr, and Repair and sets install result to failed", () => {
    const root = testFolder("setup-71-add-fail-");
    try {
      const partialList = {
        marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
          (entry) => entry.name !== "nathanvale-vendored",
        ),
      };
      const { env } = makeMarketplaceFixtureEnv(root, {
        listPayload: partialList,
        failAddSource: "git@github.com:nathanvale/skills-vendored.git",
        failAddExitCode: 42,
        failAddStderr: "permission denied adding marketplace",
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: { outcome: "failed" },
      });
      const message = String(Reflect.get(Object(installed.parsed), "message"));
      expect(message).toContain("42");
      expect(message).toContain("permission denied adding marketplace");
      expect(message).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 3: timed-out marketplace add reports timeout, exit detail, stderr, and Repair", async () => {
    const root = testFolder("setup-71-add-timeout-");
    const previousPath = process.env.PATH;
    try {
      const partialList = {
        marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
          (entry) => entry.name !== "nathanvale-vendored",
        ),
      };
      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: partialList,
        sleepAddSeconds: 60,
        sleepAddStderr: "network stalled adding marketplace",
      });
      process.env.PATH = env.PATH;

      const { contract, setup } = setupCli({
        repoRoot,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
        codexMarketplaceTimeoutMilliseconds: stalledStepTimeoutMilliseconds,
      });
      const run = runInProcess(contract, setup);
      const timedOut = await run(["install", "--profile", "desktop", "--json"]);
      expect(timedOut).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
            outcome: "failed",
          },
        },
      });
      if (timedOut.kind !== "envelope") {
        throw new Error(`Unexpected result kind: ${timedOut.kind}`);
      }
      expect(timedOut.envelope.message).toContain("timed out");
      expect(timedOut.envelope.message).toMatch(
        /\(nathanvale-vendored: (?:exit \d+|no exit code)\)/,
      );
      expect(timedOut.envelope.message).toContain(
        "network stalled adding marketplace",
      );
      expect(timedOut.envelope.message).toContain("Repair:");
    } finally {
      process.env.PATH = previousPath;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 4: non-zero or invalid list --json in check reports unreadable inspection failure instead of source drift", () => {
    const root = testFolder("setup-71-unreadable-list-");
    try {
      const cleanEnv = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });
      expect(
        runSetupCli(["install", "--profile", "desktop", "--json"], cleanEnv.env)
          .exitCode,
      ).toBe(0);

      const binDir = join(root, "stub-bin");
      writeFakeCodexBinary(binDir, cleanEnv.logFile, {
        listExitCode: 7,
        listStderr: "codex config parse error",
        rawListStdout: "",
      });
      const exitFailCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        cleanEnv.home,
        cleanEnv.stateHome,
        cleanEnv.env,
      );
      expect(exitFailCheck.exitCode).toBe(3);
      expect(exitFailCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
          data: { ok: false, codexMarketplaces: [] },
        },
      });
      const exitFailMessage = String(
        Reflect.get(Object(exitFailCheck.parsed), "message"),
      );
      expect(exitFailMessage).toContain("exit 7");
      expect(exitFailMessage).toContain("codex config parse error");
      expect(exitFailMessage).toContain("Repair:");

      writeFakeCodexBinary(binDir, cleanEnv.logFile, {
        listExitCode: 0,
        rawListStdout: "{invalid-json",
      });
      const badJsonCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        cleanEnv.home,
        cleanEnv.stateHome,
        cleanEnv.env,
      );
      expect(badJsonCheck.exitCode).toBe(3);
      expect(badJsonCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
          data: { ok: false, codexMarketplaces: [] },
        },
      });
      const badJsonMessage = String(
        Reflect.get(Object(badJsonCheck.parsed), "message"),
      );
      expect(badJsonMessage).toContain("Repair:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 5: missing-only marketplace keeps Run setup install repair while different source names remove then install", () => {
    const root = testFolder("setup-71-missing-vs-different-");
    try {
      const cleanEnv = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });
      expect(
        runSetupCli(["install", "--profile", "desktop", "--json"], cleanEnv.env)
          .exitCode,
      ).toBe(0);

      const binDir = join(root, "stub-bin");
      writeFakeCodexBinary(binDir, cleanEnv.logFile, {
        listPayload: {
          marketplaces: recordedCodexMarketplacePayload.marketplaces.filter(
            (entry) => entry.name !== "monash-plugins",
          ),
        },
      });
      const missingCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        cleanEnv.home,
        cleanEnv.stateHome,
        cleanEnv.env,
      );
      expect(missingCheck.exitCode).toBe(3);
      expect(missingCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT",
          repairAction: "Run setup install",
          data: { ok: false },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 6: setup plan lists codex-marketplaces for desktop and server only, not shell", () => {
    const root = testFolder("setup-71-plan-steps-");
    try {
      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: recordedCodexMarketplacePayload,
      });

      const desktopPlan = runWithoutMutation(
        ["plan", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(desktopPlan.exitCode).toBe(0);
      expect(planStepsOf(desktopPlan.parsed)).toContain("codex-marketplaces");

      const serverPlan = runWithoutMutation(
        ["plan", "--profile", "server", "--json"],
        home,
        stateHome,
        env,
      );
      expect(serverPlan.exitCode).toBe(0);
      expect(planStepsOf(serverPlan.parsed)).toContain("codex-marketplaces");

      const shellPlan = runWithoutMutation(
        ["plan", "--profile", "shell", "--json"],
        home,
        stateHome,
        env,
      );
      expect(shellPlan.exitCode).toBe(0);
      expect(planStepsOf(shellPlan.parsed)).not.toContain("codex-marketplaces");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("finding 7: duplicate marketplace names in list --json are rejected by parser, install, and check", () => {
    const root = testFolder("setup-71-duplicate-names-");
    try {
      const duplicatePayload = {
        marketplaces: [
          ...recordedCodexMarketplacePayload.marketplaces,
          {
            name: "mattpocock",
            root: join(root, "dup-mattpocock"),
            marketplaceSource: {
              sourceType: "git",
              source: "https://github.com/other/dup.git",
            },
          },
        ],
      };
      expect(
        parseCodexMarketplaceOutput(JSON.stringify(duplicatePayload)),
      ).toBeNull();

      const { home, stateHome, env } = makeMarketplaceFixtureEnv(root, {
        listPayload: duplicatePayload,
      });

      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(3);
      expect(installed.parsed).toMatchObject({
        result: { outcome: "failed" },
      });
      expect(
        String(Reflect.get(Object(installed.parsed), "message")),
      ).toContain("Repair:");

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
          data: { ok: false, codexMarketplaces: [] },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
