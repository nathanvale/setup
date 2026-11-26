import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { installCodexStub } from "./support/codex-stub-fixture.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { buildIsolatedCliEnv } from "./support/install-fixture.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const cliPath = join(repoRoot, "src/cli.ts");

function makeStubBin(root: string): string {
  const binDir = join(root, "stub-bin");
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, "brew"), "#!/bin/sh\nexit 0\n");
  writeFileSync(
    join(binDir, "mise"),
    `#!/bin/sh
case "$*" in
  *--json*)
    printf '{"bun":[{"version":"1.4.4","installed":true,"active":true}]}\\n'
    ;;
esac
exit 0
`,
  );
  chmodSync(join(binDir, "brew"), 0o755);
  chmodSync(join(binDir, "mise"), 0o755);
  installCodexStub(root, binDir, { hooks: [], plugins: {} });
  return binDir;
}

function runCli(
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: unknown;
} {
  const child = Bun.spawnSync([process.execPath, "run", cliPath, ...argv], {
    cwd: repoRoot,
    env: buildIsolatedCliEnv(env),
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  const stdout = child.stdout.toString();
  const stderr = child.stderr.toString();
  let parsed: unknown = null;
  if (stdout.trim().startsWith("{")) {
    parsed = JSON.parse(stdout);
  }
  return { exitCode: child.exitCode, stdout, stderr, parsed };
}

describe("server profile persistence and check", () => {
  test("server install persists the profile so a new zsh loads config/zsh/server.zsh and check detects profile mismatch", () => {
    const root = testFolder("install-server-profile-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const binDir = makeStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runCli(
        ["install", "--profile", "server", "--json"],
        env,
      );
      expect({
        exitCode: installed.exitCode,
        stderr: installed.stderr,
      }).toEqual({
        exitCode: 0,
        stderr: "",
      });

      const profilePath = join(home, ".dotfiles_state", "profile");
      expect(existsSync(profilePath)).toBe(true);
      expect(readFileSync(profilePath, "utf8").trim()).toBe("server");

      const zshBin = Bun.which("zsh");
      if (zshBin !== null) {
        const shellEnv: Record<string, string> = {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          PATH: `${binDir}:/usr/bin:/bin`,
          TMPDIR: root,
        };
        const shell = Bun.spawnSync(
          [
            zshBin,
            "-i",
            "-c",
            'printf "%s|%s\\n" "${OLLAMA_HOST:-}" "${LM_STUDIO_BASE_URL:-}"',
          ],
          {
            cwd: home,
            env: shellEnv,
            stdout: "pipe",
            stderr: "pipe",
            timeout: 15_000,
          },
        );
        expect(shell.exitCode).toBe(0);
        expect(shell.stdout.toString().trim()).toBe(
          "0.0.0.0:11434|http://127.0.0.1:1234/v1",
        );
      }

      const cleanCheck = runCli(
        ["check", "--profile", "server", "--json"],
        env,
      );
      expect(cleanCheck.exitCode).toBe(0);

      writeFileSync(profilePath, "desktop\n");
      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const mismatchCheck = runCli(
        ["check", "--profile", "server", "--json"],
        env,
      );
      expect(mismatchCheck.exitCode).not.toBe(0);
      expect(mismatchCheck.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            profileState: {
              status: "different",
              expected: "server",
              actual: "desktop",
            },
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
  });

  test("shell install sets skip_global_compinit in .zshenv and zsh -i -c exit is silent", () => {
    const zshBin = Bun.which("zsh");
    if (zshBin === null) {
      return;
    }
    const root = testFolder("install-shell-zsh-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      const binDir = makeStubBin(root);
      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runCli(
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const shell = Bun.spawnSync(
        [zshBin, "-i", "-c", 'printf "%s" "${skip_global_compinit:-}"'],
        {
          cwd: home,
          env: {
            HOME: home,
            XDG_STATE_HOME: stateHome,
            PATH: `${binDir}:/usr/bin:/bin`,
            TMPDIR: root,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 15_000,
        },
      );
      expect(shell.exitCode).toBe(0);
      expect(shell.stdout.toString()).toBe("1");
      expect(shell.stderr.toString()).not.toContain("compinit");
      expect(shell.stderr.toString()).not.toContain("not interactive");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
