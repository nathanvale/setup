import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  makeInstallStubBin,
  readStubCalls,
  runSetupCli,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import {
  countHookCommand,
  readJsonObject,
} from "./support/owned-key-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const expectedGitSafetyCommand =
  'CLAUDE_GIT_SAFETY_MODE=narrow MISE_GLOBAL_CONFIG_FILE="$HOME/code/setup/mise.toml" "$HOME/.local/share/mise/shims/bun" run "$HOME/code/setup/bin/git-safety/git-safety.ts"';
const expectedPinnedAgentCliSpecs = [
  "aqua:anthropics/claude-code@2.1.332",
  "aqua:openai/codex@0.172.0",
  "aqua:google-antigravity/antigravity-cli@1.5.17",
] as const;

describe("agent CLIs via pinned mise, Linux agent layer, and instruction repos", () => {
  for (const profile of ["shell", "desktop", "server"] as const) {
    test(`install --profile ${profile} installs all three pinned aqua CLIs through mise with lockfile and second install changes nothing`, () => {
      const root = testFolder(`install-agent-clis-${profile}-`);
      try {
        const home = join(root, "home");
        const stateHome = join(root, "state");
        mkdirSync(home, { recursive: true });
        mkdirSync(stateHome, { recursive: true });
        seedPointerTargets(home);
        const { binDir, logFile } = makeInstallStubBin(root);
        const env = {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          PATH: `${binDir}:/usr/bin:/bin`,
        };

        const first = runSetupCli(
          ["install", "--profile", profile, "--json"],
          env,
        );
        expect({ exitCode: first.exitCode, stderr: first.stderr }).toEqual({
          exitCode: 0,
          stderr: "",
        });

        const calls = readStubCalls(logFile);
        const agentCliInstallCall = calls.find(
          (line) =>
            line.startsWith("mise install ") &&
            expectedPinnedAgentCliSpecs.every((spec) => line.includes(spec)),
        );
        expect(agentCliInstallCall).toBeDefined();
        expect(calls).toContain("mise lock --global");
        expect(
          existsSync(join(home, ".local", "state", "setup", "mise.lock")),
        ).toBe(true);

        const second = runSetupCli(
          ["install", "--profile", profile, "--json"],
          env,
        );
        expect({ exitCode: second.exitCode, stderr: second.stderr }).toEqual({
          exitCode: 0,
          stderr: "",
        });
        expect(second.parsed).toMatchObject({
          result: {
            commandIdentity: "setup.install",
            data: { changedCount: 0 },
          },
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  test("install --profile shell writes all four pointers, wires git-safety once in all three harness files, and disables Claude autoupdater", () => {
    const root = testFolder("install-shell-agent-layer-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      seedPointerTargets(home);
      const { binDir } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_BREW_FAIL: "1",
      };

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      for (const [relDest, source] of [
        [".claude/CLAUDE.md", "pointer/claude/CLAUDE.md"],
        [".codex/AGENTS.md", "pointer/codex/AGENTS.md"],
        [".pi/agent/AGENTS.md", "pointer/pi/AGENTS.md"],
      ] as const) {
        const destPath = join(home, relDest);
        expect(lstatSync(destPath).isFile()).toBe(true);
        expect(lstatSync(destPath).isSymbolicLink()).toBe(false);
        expect(
          readFileSync(destPath).equals(readFileSync(join(repoRoot, source))),
        ).toBe(true);
      }
      expect(readFileSync(join(home, ".gemini", "GEMINI.md"), "utf8")).toBe(
        `<!-- setup:instructions -->\n${readFileSync(join(repoRoot, "pointer/gemini/GEMINI.md"), "utf8")}<!-- /setup:instructions -->\n`,
      );

      const claudeDoc = readJsonObject(join(home, ".claude", "settings.json"));
      expect(
        countHookCommand(claudeDoc, "PreToolUse", expectedGitSafetyCommand),
      ).toBe(1);
      const claudeEnv: unknown = Reflect.get(claudeDoc, "env");
      expect(claudeEnv).toMatchObject({ DISABLE_AUTOUPDATER: "1" });

      const codexDoc = readJsonObject(join(home, ".codex", "hooks.json"));
      expect(
        countHookCommand(codexDoc, "PreToolUse", expectedGitSafetyCommand),
      ).toBe(1);

      const geminiDoc = readJsonObject(
        join(home, ".gemini", "config", "hooks.json"),
      );
      const geminiGitSafety: unknown = Reflect.get(geminiDoc, "git-safety");
      expect(geminiGitSafety).toMatchObject({
        PreToolUse: [
          {
            matcher: "run_command",
            hooks: [{ type: "command", command: expectedGitSafetyCommand }],
          },
        ],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("clones missing ~/code/agent-home from public https URL with no credentials in command or environment", () => {
    const root = testFolder("install-clone-agent-home-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const gitEnvLog = join(root, "git-env.log");
      mkdirSync(join(home, "code", "wiki-personal"), { recursive: true });
      writeFileSync(
        join(home, "code", "wiki-personal", "startup.md"),
        "# wiki\n",
      );
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_GIT_ENV_LOG: gitEnvLog,
        STUB_GIT_SEED_STARTUP: "1",
      };

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const calls = readStubCalls(logFile);
      const expectedDest = join(home, "code", "agent-home");
      const gitCloneCall = calls.find((line) =>
        line.startsWith(
          `git clone https://github.com/nathanvale/agent-home.git ${join(home, "code")}/.agent-home.setup-clone-`,
        ),
      );
      expect(gitCloneCall).toBeDefined();
      expect(calls.some((line) => line.includes("@"))).toBe(true);
      expect(gitCloneCall).not.toContain("@");
      expect(gitCloneCall).not.toContain("token");
      const gitEnv = readFileSync(gitEnvLog, "utf8");
      expect(gitEnv).not.toMatch(/^(GH_TOKEN|GITHUB_TOKEN|GIT_ASKPASS)=/m);
      expect(existsSync(expectedDest)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips ~/code/wiki-personal with gh auth login repair when gh auth status fails, and check exits 3 when setup global.md is missing", () => {
    const root = testFolder("install-skip-wiki-personal-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      writeFileSync(
        join(home, "code", "agent-home", "startup.md"),
        "# agent-home\n",
      );
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const calls = readStubCalls(logFile);
      expect(calls).toContain("gh auth status");
      expect(calls.some((line) => line.startsWith("gh repo clone"))).toBe(
        false,
      );
      expect(existsSync(join(home, "code", "wiki-personal"))).toBe(false);
      expect(installed.stdout).toContain("gh auth login");
      expect(installed.parsed).toMatchObject({
        result: {
          data: {
            instructionRepos: [
              {
                name: "agent-home",
                destination: "~/code/agent-home",
                status: "present",
                changed: false,
              },
              {
                name: "wiki-personal",
                destination: "~/code/wiki-personal",
                status: "skipped",
                changed: false,
                repair: "run `gh auth login`, then setup install",
              },
            ],
          },
        },
      });

      const checked = runSetupCli(
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(3);
      expect(checked.stdout).toContain("~/code/setup/pointer/global.md");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("clones ~/code/wiki-personal with gh repo clone when gh auth status succeeds", () => {
    const root = testFolder("install-clone-wiki-personal-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(join(home, "code", "setup", "pointer"), { recursive: true });
      writeFileSync(
        join(home, "code", "setup", "pointer", "global.md"),
        "# global\n",
      );
      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      writeFileSync(
        join(home, "code", "agent-home", "startup.md"),
        "# agent-home\n",
      );
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_GH_AUTH_OK: "1",
        STUB_GH_SEED_STARTUP: "1",
      };

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const expectedDest = join(home, "code", "wiki-personal");
      const calls = readStubCalls(logFile);
      expect(calls).toContain("gh auth status");
      expect(
        calls.some((line) =>
          line.startsWith(
            `gh repo clone nathanvale/wiki-personal ${join(home, "code")}/.wiki-personal.setup-clone-`,
          ),
        ),
      ).toBe(true);
      expect(existsSync(expectedDest)).toBe(true);

      const checked = runSetupCli(
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("leaves existing ~/code/agent-home and ~/code/wiki-personal untouched by fingerprint", () => {
    const root = testFolder("install-existing-repos-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const agentHome = join(home, "code", "agent-home");
      const wikiPersonal = join(home, "code", "wiki-personal");
      mkdirSync(agentHome, { recursive: true });
      mkdirSync(wikiPersonal, { recursive: true });
      writeFileSync(join(agentHome, "startup.md"), "# local agent-home\n");
      writeFileSync(join(agentHome, "untracked.txt"), "keep me\n");
      writeFileSync(join(wikiPersonal, "startup.md"), "# local wiki\n");
      writeFileSync(join(wikiPersonal, "draft.md"), "do not touch\n");
      mkdirSync(stateHome, { recursive: true });
      const { binDir, logFile } = makeInstallStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
        STUB_GH_AUTH_OK: "1",
      };

      const beforeAgentHome = captureFingerprint(agentHome);
      const beforeWikiPersonal = captureFingerprint(wikiPersonal);

      const installed = runSetupCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({ exitCode: 0, stderr: "" });

      const calls = readStubCalls(logFile);
      expect(calls.some((line) => line.startsWith("git "))).toBe(false);
      expect(calls.some((line) => line.startsWith("gh "))).toBe(false);
      expect(
        compareFingerprints(beforeAgentHome, captureFingerprint(agentHome))
          .equal,
      ).toBe(true);
      expect(
        compareFingerprints(
          beforeWikiPersonal,
          captureFingerprint(wikiPersonal),
        ).equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(Bun.which("zsh") === null)(
    "links pinned claude, codex, and agy binaries into ~/.local/bin so a fresh login shell resolves them without exporting mise config env",
    () => {
      const zshBin = Bun.which("zsh");
      if (zshBin === null) {
        return;
      }
      const root = testFolder("install-agent-cli-links-");
      try {
        const home = join(root, "home");
        const stateHome = join(root, "state");
        mkdirSync(home, { recursive: true });
        mkdirSync(stateHome, { recursive: true });
        seedPointerTargets(home);
        const { binDir } = makeInstallStubBin(root);
        const env = {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          PATH: `${binDir}:/usr/bin:/bin`,
        };

        const installed = runSetupCli(
          ["install", "--profile", "shell", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(0);

        for (const [binName, slug, ver] of [
          ["claude", "aqua-anthropics-claude-code", "2.1.332"],
          ["codex", "aqua-openai-codex", "0.172.0"],
          ["agy", "aqua-google-antigravity-antigravity-cli", "1.5.17"],
        ] as const) {
          const linkPath = join(home, ".local", "bin", binName);
          expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
          expect(readlinkSync(linkPath)).toBe(
            join(root, "fake-mise-installs", slug, ver, binName),
          );
        }

        const probe = Bun.spawnSync(
          [
            zshBin,
            "-l",
            "-c",
            'printf "%s|%s|%s|%s|%s\\n" "$(command -v claude)" "$(command -v codex)" "$(command -v agy)" "${MISE_SYSTEM_CONFIG_FILE:-}" "${MISE_GLOBAL_CONFIG_FILE:-}"',
          ],
          {
            cwd: home,
            env: {
              HOME: home,
              ZDOTDIR: home,
              PATH: `${binDir}:/usr/bin:/bin`,
            },
            stdout: "pipe",
            stderr: "pipe",
            timeout: 10_000,
          },
        );
        expect({
          exitCode: probe.exitCode,
          stderr: probe.stderr.toString(),
        }).toEqual({ exitCode: 0, stderr: "" });
        const localBin = join(home, ".local", "bin");
        expect(probe.stdout.toString().trim()).toBe(
          `${join(localBin, "claude")}|${join(localBin, "codex")}|${join(localBin, "agy")}||`,
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
