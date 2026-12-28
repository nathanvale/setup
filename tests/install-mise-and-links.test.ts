import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { inspectLinkStatus } from "../src/shared/filesystem.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { makeMiseAgentStubHelpers } from "./support/install-fixture.ts";
import { runSetupCliInDir, setupRepoRoot } from "./support/mise-cli-runner.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

describe("mise check, config binding, and dangling links", () => {
  test("check leaves HOME and XDG state/cache/data untouched when real mise runs", () => {
    const realMise = Bun.which("mise");
    if (realMise === null) {
      return;
    }
    const root = testFolder("real-mise-check-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const cacheHome = join(root, "cache");
      const dataHome = join(root, "data");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      mkdirSync(cacheHome, { recursive: true });
      mkdirSync(dataHome, { recursive: true });

      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        XDG_CACHE_HOME: cacheHome,
        XDG_DATA_HOME: dataHome,
        PATH: `${dirname(realMise)}:/usr/bin:/bin`,
      };

      const beforeHome = captureFingerprint(home);
      const beforeState = captureFingerprint(stateHome);
      const beforeCache = captureFingerprint(cacheHome);
      const beforeData = captureFingerprint(dataHome);

      runSetupCliInDir(
        setupRepoRoot,
        ["check", "--profile", "shell", "--json"],
        env,
      );

      expect(
        compareFingerprints(beforeHome, captureFingerprint(home)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeState, captureFingerprint(stateHome)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeCache, captureFingerprint(cacheHome)).equal,
      ).toBe(true);
      expect(
        compareFingerprints(beforeData, captureFingerprint(dataHome)).equal,
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("check reports missing when mise ls exits 0 with an uninstalled runtime", () => {
    const root = testFolder("mise-missing-runtime-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const binDir = join(root, "stub-bin");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(home, "code", "setup", "pointer"), { recursive: true });
      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      mkdirSync(join(home, "code", "wiki-personal"), { recursive: true });
      writeFileSync(
        join(home, "code", "setup", "pointer", "global.md"),
        "# ok\n",
      );
      writeFileSync(join(home, "code", "agent-home", "startup.md"), "# ok\n");
      writeFileSync(
        join(home, "code", "wiki-personal", "startup.md"),
        "# ok\n",
      );

      const miseStub = `#!/bin/sh
installs_root="\${MISE_INSTALLS_DIR:-\${HOME}/.local/share/mise/installs}"
tool_slug() { printf '%s' "$1" | tr ':/' '--'; }
tool_bin() {
  case "$1" in
    aqua:anthropics/claude-code) printf 'claude' ;;
    aqua:openai/codex) printf 'codex' ;;
    aqua:google-antigravity/antigravity-cli) printf 'agy' ;;
  esac
}
${makeMiseAgentStubHelpers()}
case "$*" in
  *-C*--json*)
    printf '{"bun":[{"version":"1.4.4","requested_version":"1.4.4","installed":false,"active":false}]}\\n'
    exit 0
    ;;
  *--json*)
    printf '{"aqua:anthropics/claude-code":[{"version":"2.1.354","installed":true}],"aqua:openai/codex":[{"version":"0.172.0","installed":true}],"aqua:google-antigravity/antigravity-cli":[{"version":"1.5.17","installed":true}]}\\n'
    exit 0
    ;;
  *" ls"*)
    printf 'bun 1.4.4 (missing)\\n'
    exit 0
    ;;
  "install "*)
    shift
    for spec in "$@"; do
      case "$spec" in
        aqua:*@*)
          tool="\${spec%@*}"; ver="\${spec#*@}"
          bin_name="$(tool_bin "$tool")"
          target_dir="$installs_root/$(tool_slug "$tool")/$ver"
          mkdir -p "$target_dir"
          write_agent_cli_stub "$bin_name" "$target_dir/$bin_name"
          ;;
      esac
    done
    exit 0
    ;;
  "where "*)
    spec="\${2:-}"; tool="\${spec%@*}"; ver="\${spec#*@}"
    printf '%s\\n' "$installs_root/$(tool_slug "$tool")/$ver"
    exit 0
    ;;
esac
exit 0
`;
      writeFileSync(join(binDir, "mise"), miseStub);
      chmodSync(join(binDir, "mise"), 0o755);

      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runSetupCliInDir(
        setupRepoRoot,
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const checked = runSetupCliInDir(
        setupRepoRoot,
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(checked.exitCode).not.toBe(0);
      expect(checked.parsed).toMatchObject({
        result: {
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
          data: {
            mise: {
              status: "missing",
            },
          },
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("install and check bind mise to this repository config even when invoked from another directory", () => {
    const root = testFolder("mise-other-cwd-");
    try {
      const home = join(root, "home");
      const stateHome = join(root, "state");
      const binDir = join(root, "stub-bin");
      const otherProject = join(root, "other-project");
      const logFile = join(root, "mise-calls.log");
      mkdirSync(home, { recursive: true });
      mkdirSync(stateHome, { recursive: true });
      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(home, "code", "setup", "pointer"), { recursive: true });
      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      mkdirSync(join(home, "code", "wiki-personal"), { recursive: true });
      writeFileSync(
        join(home, "code", "setup", "pointer", "global.md"),
        "# ok\n",
      );
      writeFileSync(join(home, "code", "agent-home", "startup.md"), "# ok\n");
      writeFileSync(
        join(home, "code", "wiki-personal", "startup.md"),
        "# ok\n",
      );
      mkdirSync(otherProject, { recursive: true });
      writeFileSync(
        join(otherProject, "mise.toml"),
        '[tools]\nnode = "20.0.0"\n',
      );
      writeFileSync(logFile, "");

      const miseStub = `#!/bin/sh
printf '%s|%s\\n' "$PWD" "$*" >> "${logFile}"
installs_root="\${MISE_INSTALLS_DIR:-\${HOME}/.local/share/mise/installs}"
tool_slug() { printf '%s' "$1" | tr ':/' '--'; }
tool_bin() {
  case "$1" in
    aqua:anthropics/claude-code) printf 'claude' ;;
    aqua:openai/codex) printf 'codex' ;;
    aqua:google-antigravity/antigravity-cli) printf 'agy' ;;
  esac
}
${makeMiseAgentStubHelpers()}
case "$*" in
  *-C*--json*)
    printf '{"bun":[{"version":"1.4.4","installed":true,"active":true}]}\\n'
    ;;
  *--json*)
    printf '{"aqua:anthropics/claude-code":[{"version":"2.1.354","installed":true}],"aqua:openai/codex":[{"version":"0.172.0","installed":true}],"aqua:google-antigravity/antigravity-cli":[{"version":"1.5.17","installed":true}]}\\n'
    ;;
  "install "*)
    shift
    for spec in "$@"; do
      case "$spec" in
        aqua:*@*)
          tool="\${spec%@*}"; ver="\${spec#*@}"
          bin_name="$(tool_bin "$tool")"
          target_dir="$installs_root/$(tool_slug "$tool")/$ver"
          mkdir -p "$target_dir"
          write_agent_cli_stub "$bin_name" "$target_dir/$bin_name"
          ;;
      esac
    done
    ;;
  "where "*)
    spec="\${2:-}"; tool="\${spec%@*}"; ver="\${spec#*@}"
    printf '%s\\n' "$installs_root/$(tool_slug "$tool")/$ver"
    ;;
esac
exit 0
`;
      writeFileSync(join(binDir, "mise"), miseStub);
      chmodSync(join(binDir, "mise"), 0o755);

      const env = {
        HOME: home,
        XDG_STATE_HOME: stateHome,
        PATH: `${binDir}:/usr/bin:/bin`,
      };

      const installed = runSetupCliInDir(
        otherProject,
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const checked = runSetupCliInDir(
        otherProject,
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(0);

      const lines = readFileSync(logFile, "utf8").trim().split("\n");
      expect(lines.length).toBe(11);
      expect(lines[0]).toContain(`-C ${setupRepoRoot} install`);
      expect(lines[1]).toContain("lock --global");
      expect(lines[2]).toContain(
        "install aqua:anthropics/claude-code@2.1.354 aqua:openai/codex@0.172.0 aqua:google-antigravity/antigravity-cli@1.5.17",
      );
      expect(lines[6]).toContain(`-C ${setupRepoRoot} ls --json`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("inspectLinkStatus reports missing for a dangling symlink whose expected source does not exist", () => {
    const root = testFolder("dangling-link-");
    try {
      const missingSource = join(root, "does-not-exist");
      const destination = join(root, "link-dest");
      symlinkSync(missingSource, destination);

      expect(inspectLinkStatus(destination, missingSource)).toBe("missing");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
