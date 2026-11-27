import { describe, expect, setDefaultTimeout, test } from "bun:test";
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
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  runSetupCli,
  writeDoneLayerCutoverLedger,
} from "./support/install-fixture.ts";
import {
  countHookCommand,
  makeOwnedKeyFixtureEnv,
  oldDotfilesDiskHygieneCommand,
  ownedDiskHygieneCommand,
  readJsonObject,
  runWithoutMutation,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");

function createFixtureRepoWithOwnedKey(
  root: string,
  ownedKeyPayload: unknown,
): string {
  const fixtureRepo = join(root, "fixture-repo");
  mkdirSync(join(fixtureRepo, "config", "brew"), { recursive: true });
  mkdirSync(join(fixtureRepo, "owned-key"), { recursive: true });
  writeFileSync(
    join(fixtureRepo, "config", "links.json"),
    JSON.stringify({ version: 1, links: [] }),
  );
  writeFileSync(join(fixtureRepo, "config", "brew", "Brewfile"), "\n");
  cpSync(join(repoRoot, "pointer"), join(fixtureRepo, "pointer"), {
    recursive: true,
  });
  writeFileSync(
    join(fixtureRepo, "owned-key", "claude-settings.json"),
    JSON.stringify(ownedKeyPayload, null, 2),
  );
  writeFileSync(
    join(fixtureRepo, "owned-key", "codex-hooks.json"),
    JSON.stringify(
      {
        file: "~/.codex/hooks.json",
        keys: {},
        hooks: [
          {
            event: "SessionStart",
            command: ownedDiskHygieneCommand,
            replaces: [oldDotfilesDiskHygieneCommand],
          },
        ],
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(fixtureRepo, "owned-key", "gemini-hooks.json"),
    JSON.stringify(
      {
        file: "~/.gemini/config/hooks.json",
        keys: {},
        hooks: [],
      },
      null,
      2,
    ),
  );
  return fixtureRepo;
}

describe("owned settings keys refusals and link safety (AC-05)", () => {
  test.each(["/model", "/a/model"])(
    "refuses an owned-keys file whose key is %s with nothing changed",
    async (forbiddenPointer) => {
      const root = testFolder("owned-keys-model-");
      try {
        const { home, stateHome } = makeOwnedKeyFixtureEnv(root);
        const fixtureRepo = createFixtureRepoWithOwnedKey(root, {
          file: "~/.claude/settings.json",
          keys: { [forbiddenPointer]: "claude-opus-4-6" },
          hooks: [],
        });

        const beforeHome = captureFingerprint(home);
        const beforeState = captureFingerprint(stateHome);
        const { contract, setup } = setupCli({
          repoRoot: fixtureRepo,
          home,
          stateRoot: join(stateHome, "setup"),
          platform: "darwin",
        });
        const ran = await runInProcess(
          contract,
          setup,
        )(["install", "--profile", "desktop", "--json"]);
        expect(ran).toMatchObject({
          kind: "envelope",
          exitCode: 3,
          envelope: {
            result: {
              causeCode: "DOMAIN_SETUP_OWNED_KEY_INVALID",
            },
          },
        });
        expect(
          compareFingerprints(beforeHome, captureFingerprint(home)).equal,
        ).toBe(true);
        expect(
          compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
        ).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  test("refuses when settings.json is not valid JSON with nothing changed", () => {
    const root = testFolder("owned-keys-bad-json-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
      const claudePath = join(home, ".claude", "settings.json");
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(claudePath, "{ not valid json");

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
        },
      });
      expect(readFileSync(claudePath, "utf8")).toBe("{ not valid json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("refuses linked settings.json and hooks.json under DOMAIN_SETUP_HARNESS_LINKED with done ledger and check reports linked", () => {
    const root = testFolder("owned-keys-leaf-link-");
    try {
      const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
      const oldClaudeDir = join(home, "code", "dotfiles", "claude");
      const oldCodexDir = join(home, "code", "dotfiles", "codex");
      mkdirSync(oldClaudeDir, { recursive: true });
      mkdirSync(oldCodexDir, { recursive: true });
      const oldClaudeFile = join(oldClaudeDir, "settings.json");
      const oldCodexFile = join(oldCodexDir, "hooks.json");
      writeFileSync(oldClaudeFile, '{"model":"keep"}\n');
      writeFileSync(oldCodexFile, '{"hooks":{}}\n');

      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      symlinkSync(oldClaudeFile, join(home, ".claude", "settings.json"));
      symlinkSync(oldCodexFile, join(home, ".codex", "hooks.json"));
      writeDoneLayerCutoverLedger(stateHome, home);

      const refused = runWithoutMutation(
        ["install", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(refused.exitCode).not.toBe(0);
      expect(refused.parsed).toMatchObject({
        result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
      });
      expect(readFileSync(oldClaudeFile, "utf8")).toBe('{"model":"keep"}\n');
      expect(readFileSync(oldCodexFile, "utf8")).toBe('{"hooks":{}}\n');

      const checked = runWithoutMutation(
        ["check", "--profile", "desktop", "--json"],
        home,
        stateHome,
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            ownedKeys: [
              {
                destination: "~/.claude/settings.json",
                status: "linked",
              },
              {
                destination: "~/.codex/hooks.json",
                status: "linked",
              },
              {
                destination: "~/.gemini/config/hooks.json",
                status: "missing",
              },
            ],
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.each([
    {
      harnessDir: ".claude",
      oldSubdir: "claude",
      fileName: "settings.json",
      index: 0,
      destination: "~/.claude/settings.json",
      content: '{"model":"keep-claude"}\n',
    },
    {
      harnessDir: ".codex",
      oldSubdir: "codex",
      fileName: "hooks.json",
      index: 1,
      destination: "~/.codex/hooks.json",
      content: '{"hooks":{}}\n',
    },
  ])(
    "refuses when $harnessDir is linked into old checkout with done ledger, check reports linked, and control installs when regular",
    ({ harnessDir, oldSubdir, fileName, index, destination, content }) => {
      const root = testFolder("owned-keys-ancestor-link-");
      try {
        const { home, stateHome, env } = makeOwnedKeyFixtureEnv(root);
        const oldDir = join(home, "code", "dotfiles", oldSubdir);
        mkdirSync(oldDir, { recursive: true });
        const oldFile = join(oldDir, fileName);
        writeFileSync(oldFile, content);
        symlinkSync(oldDir, join(home, harnessDir));
        writeDoneLayerCutoverLedger(stateHome, home);

        const refused = runWithoutMutation(
          ["install", "--profile", "desktop", "--json"],
          home,
          stateHome,
          env,
        );
        expect(refused.exitCode).not.toBe(0);
        expect(refused.parsed).toMatchObject({
          result: { causeCode: "DOMAIN_SETUP_HARNESS_LINKED" },
        });
        expect(readFileSync(oldFile, "utf8")).toBe(content);

        const checked = runWithoutMutation(
          ["check", "--profile", "desktop", "--json"],
          home,
          stateHome,
          env,
        );
        expect(checked.exitCode).not.toBe(0);
        const expectedOwnedKeys =
          index === 0
            ? [
                { destination, status: "linked" },
                { destination: "~/.codex/hooks.json", status: "missing" },
                {
                  destination: "~/.gemini/config/hooks.json",
                  status: "missing",
                },
              ]
            : [
                { destination: "~/.claude/settings.json", status: "missing" },
                { destination, status: "linked" },
                {
                  destination: "~/.gemini/config/hooks.json",
                  status: "missing",
                },
              ];
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
            data: { ownedKeys: expectedOwnedKeys },
          },
        });

        rmSync(join(home, harnessDir));
        mkdirSync(join(home, harnessDir), { recursive: true });
        writeFileSync(join(home, harnessDir, fileName), content);

        const control = runSetupCli(
          ["install", "--profile", "desktop", "--json"],
          env,
        );
        expect({ exitCode: control.exitCode, stderr: control.stderr }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        const installedDoc = readJsonObject(join(home, harnessDir, fileName));
        expect(
          countHookCommand(
            installedDoc,
            "SessionStart",
            ownedDiskHygieneCommand,
          ),
        ).toBe(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
