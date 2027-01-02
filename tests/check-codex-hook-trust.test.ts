import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import {
  absentFirstModes,
  allTrustedModes,
  buildConfigToml,
  canonicalVectorCommand,
  canonicalVectorExpectedHash,
  createCanonicalVectorFixtureRepo,
  expectedRepairText,
  expectedSetupHookEntries,
  hookTrustClassCases,
  malformedHookFieldCases,
  replaceSessionStartHookEntry,
} from "./support/codex-hook-trust-fixture.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  makeOwnedKeyFixtureEnv,
  ownedDiskHygieneCommand,
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

describe("Codex hook trust check (AC-5)", () => {
  test("reports absent, stale trusted_hash, and enabled = false as Untrusted with /hooks repair, while trusted hooks report clean", () => {
    const root = testFolder("setup-73-ac5-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
      const installed = runSetupCli(
        ["install", "--profile", "desktop", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const configPath = join(home, ".codex", "config.toml");
      const untrustedToml = buildConfigToml(home, [
        "absent",
        "stale-hash",
        "disabled",
        "trusted",
        "trusted",
        "trusted",
      ]);
      writeFileSync(configPath, untrustedToml);

      const untrustedCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(untrustedCheck.exitCode).toBe(3);
      const entries = expectedSetupHookEntries(home);
      expect(untrustedCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED",
          repairAction: expectedRepairText,
          data: {
            ok: false,
            codexHookTrust: [
              {
                event: entries[0].event,
                command: entries[0].command,
                key: entries[0].key,
                expectedHash: entries[0].hash,
                actualHash: null,
                enabled: null,
                status: "untrusted",
                reason: "absent",
              },
              {
                event: entries[1].event,
                command: entries[1].command,
                key: entries[1].key,
                expectedHash: entries[1].hash,
                status: "untrusted",
                reason: "stale-hash",
              },
              {
                event: entries[2].event,
                command: entries[2].command,
                key: entries[2].key,
                expectedHash: entries[2].hash,
                actualHash: entries[2].hash,
                enabled: false,
                status: "untrusted",
                reason: "disabled",
              },
              ...entries.slice(3).map((entry) => ({
                event: entry.event,
                command: entry.command,
                key: entry.key,
                expectedHash: entry.hash,
                actualHash: entry.hash,
                enabled: true,
                status: "trusted",
                reason: null,
              })),
            ],
          },
        },
      });
      expect(readFileSync(configPath, "utf8")).toBe(untrustedToml);

      const trustedToml = buildConfigToml(home, allTrustedModes);
      writeFileSync(configPath, trustedToml);

      const cleanCheck = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(cleanCheck.exitCode).toBe(0);
      expect(cleanCheck.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            ok: true,
            codexHookTrust: entries.map((entry) => ({
              event: entry.event,
              command: entry.command,
              key: entry.key,
              expectedHash: entry.hash,
              actualHash: entry.hash,
              enabled: true,
              status: "trusted",
              reason: null,
            })),
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("reproduces the canonical hook-trust hash test vector through setup check", async () => {
    const root = testFolder("setup-73-vector-");
    try {
      const { home, stateHome } = makeOwnedKeyFixtureEnv(root);
      const fixtureRepo = createCanonicalVectorFixtureRepo(root);
      const hooksPath = join(home, ".codex", "hooks.json");
      const configPath = join(home, ".codex", "config.toml");
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(
        hooksPath,
        `${JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: canonicalVectorCommand,
                    timeout: 10,
                  },
                ],
              },
            ],
          },
        })}\n`,
      );
      const stateKey = `${hooksPath}:session_start:0:0`;
      writeFileSync(
        configPath,
        `[hooks.state.${JSON.stringify(stateKey)}]\ntrusted_hash = ${JSON.stringify(canonicalVectorExpectedHash)}\nenabled = true\n`,
      );

      const { contract, setup } = setupCli({
        repoRoot: fixtureRepo,
        home,
        stateRoot: join(stateHome, "setup"),
        platform: "darwin",
      });
      const matched = await runInProcess(
        contract,
        setup,
      )(["check", "--profile", "shell", "--json"]);
      expect(matched).toMatchObject({
        kind: "envelope",
        envelope: {
          result: {
            data: {
              codexHookTrust: [
                {
                  event: "SessionStart",
                  command: canonicalVectorCommand,
                  key: stateKey,
                  expectedHash: canonicalVectorExpectedHash,
                  actualHash: canonicalVectorExpectedHash,
                  enabled: true,
                  status: "trusted",
                  reason: null,
                },
              ],
            },
          },
        },
      });

      const tamperedHash = `${canonicalVectorExpectedHash.slice(0, -1)}0`;
      writeFileSync(
        configPath,
        `[hooks.state.${JSON.stringify(stateKey)}]\ntrusted_hash = ${JSON.stringify(tamperedHash)}\nenabled = true\n`,
      );
      const mismatched = await runInProcess(
        contract,
        setup,
      )(["check", "--profile", "shell", "--json"]);
      expect(mismatched).toMatchObject({
        kind: "envelope",
        envelope: {
          result: {
            data: {
              codexHookTrust: [
                {
                  key: stateKey,
                  expectedHash: canonicalVectorExpectedHash,
                  actualHash: tamperedHash,
                  status: "untrusted",
                  reason: "stale-hash",
                },
              ],
            },
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const testCase of hookTrustClassCases) {
    test(`class property: ${testCase.label} classifies every setup hook without mutating config.toml`, () => {
      const root = testFolder("setup-73-class-");
      try {
        const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(0);

        const configPath = join(home, ".codex", "config.toml");
        writeFileSync(configPath, buildConfigToml(home, testCase.modes));

        const checked = runWithoutMutation(
          ["check", "--profile", "desktop", "--json"],
          home,
          stateHome,
          env,
        );
        const allTrusted = testCase.modes.every((mode) => mode === "trusted");
        expect(checked.exitCode).toBe(allTrusted ? 0 : 3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: allTrusted
              ? "SUCCESS_UNCHANGED"
              : "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED",
            data: {
              ok: allTrusted,
              codexHookTrust: testCase.modes.map((mode) => ({
                status: mode === "trusted" ? "trusted" : "untrusted",
                reason: mode === "trusted" ? null : mode,
              })),
            },
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test.each([
    {
      label: "invalid TOML syntax",
      setupConfig: (configPath: string) => {
        writeFileSync(configPath, "[hooks.state\nbroken =\n");
      },
    },
    {
      label: "non-table hooks.state value",
      setupConfig: (configPath: string) => {
        writeFileSync(configPath, '[hooks]\nstate = "not-a-table"\n');
      },
    },
    {
      label: "symlinked config.toml",
      setupConfig: (configPath: string, root: string) => {
        const target = join(root, "outside-config.toml");
        writeFileSync(target, 'model = "gpt-5"\n');
        symlinkSync(target, configPath);
      },
    },
    {
      label: "directory at config.toml",
      setupConfig: (configPath: string) => {
        mkdirSync(configPath, { recursive: true });
      },
    },
  ])(
    "fails closed with a Repair when config.toml has $label",
    ({ setupConfig }) => {
      const root = testFolder("setup-73-malformed-toml-");
      try {
        const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
        const installed = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(0);

        const configPath = join(home, ".codex", "config.toml");
        setupConfig(configPath, root);

        const checked = runWithoutMutation(
          ["check", "--profile", "desktop", "--json"],
          home,
          stateHome,
          env,
        );
        expect(checked.exitCode).toBe(3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_TRUST_UNREADABLE",
            data: { ok: false },
          },
        });
        const message = String(Reflect.get(Object(checked.parsed), "message"));
        expect(message).toContain("Repair:");
        const hooksDoc = readJsonObject(join(home, ".codex", "hooks.json"));
        expect(Object.hasOwn(hooksDoc, "hooks")).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("ignores CODEX_HOME and still reads hook trust from ~/.codex where install writes", () => {
    const root = testFolder("setup-73-codex-home-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
      const otherCodexHome = join(root, "other-codex-home");
      mkdirSync(otherCodexHome, { recursive: true });
      expect(
        runSetupCli(["install", "--profile", "desktop", "--json"], env)
          .exitCode,
      ).toBe(0);
      const configPath = join(home, ".codex", "config.toml");
      writeFileSync(configPath, buildConfigToml(home, absentFirstModes));
      const envWithCodexHome = { ...env, CODEX_HOME: otherCodexHome };
      const untrusted = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        envWithCodexHome,
      );
      const entries = expectedSetupHookEntries(home);
      expect(untrusted.exitCode).toBe(3);
      expect(untrusted.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED",
          data: {
            ok: false,
            codexHookTrust: [
              { key: entries[0].key, status: "untrusted", reason: "absent" },
              ...entries.slice(1).map((entry) => ({
                key: entry.key,
                status: "trusted",
                reason: null,
              })),
            ],
          },
        },
      });
      writeFileSync(configPath, buildConfigToml(home, allTrustedModes));
      const trusted = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        envWithCodexHome,
      );
      expect(trusted.exitCode).toBe(0);
      expect(trusted.parsed).toMatchObject({
        result: { causeCode: "SUCCESS_UNCHANGED", data: { ok: true } },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("applies Codex defaults when optional hook fields are absent", () => {
    const root = testFolder("setup-73-absent-fields-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
      expect(
        runSetupCli(["install", "--profile", "desktop", "--json"], env)
          .exitCode,
      ).toBe(0);
      replaceSessionStartHookEntry(home, { command: ownedDiskHygieneCommand });
      writeFileSync(
        join(home, ".codex", "config.toml"),
        buildConfigToml(home, allTrustedModes),
      );
      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            ok: true,
            codexHookTrust: allTrustedModes.map(() => ({
              status: "trusted",
              reason: null,
            })),
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each(malformedHookFieldCases)(
    "reports Untrusted with malformed reason when hook field has $label",
    ({ field, value }) => {
      const root = testFolder("setup-73-malformed-field-");
      try {
        const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
        expect(
          runSetupCli(["install", "--profile", "desktop", "--json"], env)
            .exitCode,
        ).toBe(0);
        replaceSessionStartHookEntry(home, {
          type: "command",
          command: ownedDiskHygieneCommand,
          [field]: value,
        });
        writeFileSync(
          join(home, ".codex", "config.toml"),
          buildConfigToml(home, allTrustedModes),
        );
        const checked = runWithoutMutation(
          ["check", "--profile", "desktop", "--json"],
          home,
          stateHome,
          env,
        );
        const entries = expectedSetupHookEntries(home);
        expect(checked.exitCode).toBe(3);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED",
            data: {
              ok: false,
              codexHookTrust: [
                {
                  event: "SessionStart",
                  command: ownedDiskHygieneCommand,
                  key: entries[0].key,
                  expectedHash: null,
                  status: "untrusted",
                  reason: "malformed",
                },
                ...allTrustedModes
                  .slice(1)
                  .map(() => ({ status: "trusted", reason: null })),
              ],
            },
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
