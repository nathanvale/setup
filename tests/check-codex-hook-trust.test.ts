import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import { setupCli } from "../src/commands.ts";
import { runSetupCli } from "./support/install-fixture.ts";
import {
  makeOwnedKeyFixtureEnv,
  ownedCodexFallowGateCommand,
  ownedDiskHygieneCommand,
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const ownedGitSafetyCommand =
  'CLAUDE_GIT_SAFETY_MODE=narrow MISE_GLOBAL_CONFIG_FILE="$HOME/code/setup/mise.toml" "$HOME/.local/share/mise/shims/bun" run "$HOME/code/setup/bin/git-safety/git-safety.ts"';
const expectedRepairText = "Open codex, run /hooks and review the setup hooks";
const canonicalVectorCommand =
  'bash "$HOME/.codex/herdr-agent-state.sh" session';
const canonicalVectorExpectedHash =
  "sha256:341f095eb06db5b52fa3c919f6e3ba2ada4c63883b73a18707a760623a7fc589";

type HookStateMode = "trusted" | "absent" | "stale-hash" | "disabled";

function independentSha256(canonicalJson: string): string {
  return `sha256:${createHash("sha256").update(canonicalJson, "utf8").digest("hex")}`;
}

function expectedCanonicalHashForSetupHook(spec: {
  readonly eventLabel: string;
  readonly matcher?: string;
  readonly command: string;
  readonly timeout?: number;
}): string {
  const handler = {
    async: false,
    command: spec.command,
    timeout: spec.timeout ?? 600,
    type: "command",
  };
  const payload =
    spec.matcher !== undefined
      ? {
          event_name: spec.eventLabel,
          hooks: [handler],
          matcher: spec.matcher,
        }
      : {
          event_name: spec.eventLabel,
          hooks: [handler],
        };
  return independentSha256(JSON.stringify(payload));
}

function expectedSetupHookEntries(home: string) {
  const hooksFile = join(home, ".codex", "hooks.json");
  return [
    {
      event: "SessionStart",
      eventLabel: "session_start",
      command: ownedDiskHygieneCommand,
      key: `${hooksFile}:session_start:0:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "session_start",
        command: ownedDiskHygieneCommand,
      }),
    },
    {
      event: "PreToolUse",
      eventLabel: "pre_tool_use",
      matcher: "Bash",
      command: ownedGitSafetyCommand,
      key: `${hooksFile}:pre_tool_use:0:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "pre_tool_use",
        matcher: "Bash",
        command: ownedGitSafetyCommand,
      }),
    },
    {
      event: "PreToolUse",
      eventLabel: "pre_tool_use",
      matcher: "Bash",
      command: ownedCodexFallowGateCommand,
      key: `${hooksFile}:pre_tool_use:1:0`,
      hash: expectedCanonicalHashForSetupHook({
        eventLabel: "pre_tool_use",
        matcher: "Bash",
        command: ownedCodexFallowGateCommand,
      }),
    },
  ] as const;
}

function buildConfigToml(
  home: string,
  modes: readonly [HookStateMode, HookStateMode, HookStateMode],
): string {
  const entries = expectedSetupHookEntries(home);
  const blocks: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const mode = modes[index];
    if (entry === undefined || mode === undefined || mode === "absent") {
      continue;
    }
    const hash =
      mode === "stale-hash"
        ? "sha256:0000000000000000000000000000000000000000000000000000000000000000"
        : entry.hash;
    const enabled = mode === "disabled" ? "false" : "true";
    blocks.push(
      `[hooks.state.${JSON.stringify(entry.key)}]\ntrusted_hash = ${JSON.stringify(hash)}\nenabled = ${enabled}\n`,
    );
  }
  return blocks.length === 0 ? 'model = "gpt-5"\n' : blocks.join("\n");
}

function createCanonicalVectorFixtureRepo(root: string): string {
  const fixtureRepo = join(root, "fixture-repo");
  mkdirSync(join(fixtureRepo, "config", "brew"), { recursive: true });
  mkdirSync(join(fixtureRepo, "config", "mise"), { recursive: true });
  mkdirSync(join(fixtureRepo, "owned-key"), { recursive: true });
  const writeJson = (rel: string, value: unknown) =>
    writeFileSync(join(fixtureRepo, rel), JSON.stringify(value));
  writeJson("config/links.json", { version: 1, links: [] });
  writeJson("config/seeds.json", { version: 1, seeds: [] });
  writeJson("config/codex-marketplaces.json", { version: 1, marketplaces: [] });
  writeFileSync(join(fixtureRepo, "config", "brew", "Brewfile"), "\n");
  cpSync(
    join(repoRoot, "config", "mise", "source.toml"),
    join(fixtureRepo, "config", "mise", "source.toml"),
  );
  cpSync(join(repoRoot, "pointer"), join(fixtureRepo, "pointer"), {
    recursive: true,
  });
  writeJson("owned-key/claude-settings.json", {
    file: "~/.claude/settings.json",
    keys: {},
    hooks: [],
  });
  writeJson("owned-key/codex-hooks.json", {
    file: "~/.codex/hooks.json",
    keys: {},
    hooks: [
      { event: "SessionStart", command: canonicalVectorCommand, replaces: [] },
    ],
  });
  writeJson("owned-key/gemini-hooks.json", {
    file: "~/.gemini/config/hooks.json",
    keys: {},
    hooks: [],
  });
  return fixtureRepo;
}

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
            ],
          },
        },
      });
      expect(readFileSync(configPath, "utf8")).toBe(untrustedToml);

      const trustedToml = buildConfigToml(home, [
        "trusted",
        "trusted",
        "trusted",
      ]);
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

  const classCases: readonly {
    readonly label: string;
    readonly modes: readonly [HookStateMode, HookStateMode, HookStateMode];
  }[] = [
    { label: "all absent", modes: ["absent", "absent", "absent"] },
    { label: "all trusted", modes: ["trusted", "trusted", "trusted"] },
    {
      label: "single disabled among trusted",
      modes: ["trusted", "disabled", "trusted"],
    },
    {
      label: "single stale hash among trusted",
      modes: ["trusted", "trusted", "stale-hash"],
    },
    {
      label: "mixed absent and trusted",
      modes: ["absent", "trusted", "trusted"],
    },
  ];

  for (const testCase of classCases) {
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
});
