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
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

const repoRoot = join(import.meta.dir, "..");
const cliPath = join(repoRoot, "src/cli.ts");

function withoutMiseEnv(
  baseEnv: NodeJS.ProcessEnv,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!key.startsWith("MISE_")) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

function runCliInDir(
  cwd: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
): {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly parsed: unknown;
} {
  const child = Bun.spawnSync([process.execPath, "run", cliPath, ...argv], {
    cwd,
    env: {
      ...withoutMiseEnv(process.env),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...env,
    },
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
  return {
    exitCode: child.exitCode,
    stdout,
    stderr,
    parsed,
  };
}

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

      runCliInDir(repoRoot, ["check", "--profile", "shell", "--json"], env);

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

  test("check with real mise finds installed tools without writing to HOME, XDG, or MISE_DATA_DIR", () => {
    const realMise = Bun.which("mise");
    if (realMise === null) {
      return;
    }
    const variants = ["xdg-default", "custom-mise-data-dir"] as const;
    for (const variant of variants) {
      const root = testFolder(`real-mise-installed-${variant}-`);
      try {
        const home = join(root, "home");
        const stateHome = join(root, "state");
        const cacheHome = join(root, "cache");
        const dataHome = join(root, "data");
        const customMiseData = join(root, "host-mise-data");
        const installsDir =
          variant === "custom-mise-data-dir"
            ? join(customMiseData, "installs")
            : join(dataHome, "mise", "installs");
        mkdirSync(home, { recursive: true });
        mkdirSync(stateHome, { recursive: true });
        mkdirSync(cacheHome, { recursive: true });
        mkdirSync(dataHome, { recursive: true });
        mkdirSync(customMiseData, { recursive: true });
        mkdirSync(join(installsDir, "bun", "1.4.5"), { recursive: true });

        const env: Record<string, string> = {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          XDG_CACHE_HOME: cacheHome,
          XDG_DATA_HOME: dataHome,
          PATH: `${dirname(realMise)}:/usr/bin:/bin`,
          ...(variant === "custom-mise-data-dir"
            ? { MISE_DATA_DIR: customMiseData }
            : {}),
        };

        const beforeHome = captureFingerprint(home);
        const beforeState = captureFingerprint(stateHome);
        const beforeCache = captureFingerprint(cacheHome);
        const beforeData = captureFingerprint(dataHome);
        const beforeCustomMiseData = captureFingerprint(customMiseData);

        const checked = runCliInDir(
          repoRoot,
          ["check", "--profile", "shell", "--json"],
          env,
        );

        expect(checked.parsed).toMatchObject({
          result: {
            data: {
              mise: {
                status: "in-place",
                exitCode: 0,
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
        expect(
          compareFingerprints(beforeCache, captureFingerprint(cacheHome)).equal,
        ).toBe(true);
        expect(
          compareFingerprints(beforeData, captureFingerprint(dataHome)).equal,
        ).toBe(true);
        expect(
          compareFingerprints(
            beforeCustomMiseData,
            captureFingerprint(customMiseData),
          ).equal,
        ).toBe(true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("check keeps mise data, state, cache, and shims untouched across host env layouts while finding installed tools", () => {
    const layouts = [
      "home-only",
      "xdg-data-home",
      "mise-data-dir",
      "mise-installs-and-host-overrides",
    ] as const;

    const writingMiseStub = `#!/bin/sh
data_dir="\${MISE_DATA_DIR:-\${XDG_DATA_HOME:-\${HOME}/.local/share}/mise}"
state_dir="\${MISE_STATE_DIR:-\${XDG_STATE_HOME:-\${HOME}/.local/state}/mise}"
cache_dir="\${MISE_CACHE_DIR:-\${XDG_CACHE_HOME:-\${HOME}/.cache}/mise}"
shims_dir="\${MISE_SHIMS_DIR:-\${data_dir}/shims}"
installs_root="\${MISE_INSTALLS_DIR:-\${data_dir}/installs}"
mkdir -p "$data_dir/migrations" "$state_dir/tracked-configs" "$cache_dir" "$shims_dir"
printf 'migrated-%s\\n' "$$" >> "$data_dir/migrations/runtime-symlink-dirs-v2"
printf 'tracked-%s\\n' "$$" >> "$state_dir/tracked-configs/setup"
printf 'cached-%s\\n' "$$" >> "$cache_dir/cache.bin"
printf 'shimmed-%s\\n' "$$" >> "$shims_dir/shim-stamp"
tool_slug() { printf '%s' "$1" | tr ':/' '--'; }
tool_bin() {
  case "$1" in
    aqua:anthropics/claude-code) printf 'claude' ;;
    aqua:openai/codex) printf 'codex' ;;
    aqua:google-antigravity/antigravity-cli) printf 'agy' ;;
  esac
}
case "$*" in
  *-C*" install"*)
    mkdir -p "$installs_root/bun/1.4.5"
    exit 0
    ;;
  *-C*--json*)
    if [ -d "$installs_root/bun/1.4.5" ]; then
      printf '{"bun":[{"version":"1.4.5","installed":true,"active":true}]}\\n'
    else
      printf '{"bun":[{"version":"1.4.5","installed":false,"active":false}]}\\n'
    fi
    exit 0
    ;;
  *--json*)
    if [ -d "$installs_root/aqua-anthropics-claude-code/2.1.332" ]; then
      printf '{"aqua:anthropics/claude-code":[{"version":"2.1.332","installed":true}],"aqua:openai/codex":[{"version":"0.172.0","installed":true}],"aqua:google-antigravity/antigravity-cli":[{"version":"1.5.17","installed":true}]}\\n'
    else
      printf '{}\\n'
    fi
    exit 0
    ;;
  "install "*)
    shift
    for spec in "$@"; do
      case "$spec" in
        aqua:*@*)
          tool="\${spec%@*}"; ver="\${spec#*@}"
          target_dir="$installs_root/$(tool_slug "$tool")/$ver"
          mkdir -p "$target_dir"
          printf '#!/bin/sh\\nexit 0\\n' > "$target_dir/$(tool_bin "$tool")"
          chmod +x "$target_dir/$(tool_bin "$tool")"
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

    for (const layout of layouts) {
      const root = testFolder(`mise-readonly-${layout}-`);
      try {
        const home = join(root, "home");
        const stateHome = join(root, "state");
        const cacheHome = join(root, "cache");
        const dataHome = join(root, "data");
        const hostMiseData = join(root, "host-mise-data");
        const hostMiseInstalls = join(root, "host-mise-installs");
        const hostMiseState = join(root, "host-mise-state");
        const hostMiseCache = join(root, "host-mise-cache");
        const hostMiseShims = join(root, "host-mise-shims");
        const binDir = join(root, "stub-bin");
        for (const dir of [
          home,
          stateHome,
          cacheHome,
          dataHome,
          hostMiseData,
          hostMiseInstalls,
          hostMiseState,
          hostMiseCache,
          hostMiseShims,
          binDir,
          join(home, "code", "agent-home"),
          join(home, "code", "wiki-personal"),
        ]) {
          mkdirSync(dir, { recursive: true });
        }
        writeFileSync(join(home, "code", "agent-home", "startup.md"), "# ok\n");
        writeFileSync(
          join(home, "code", "wiki-personal", "startup.md"),
          "# ok\n",
        );
        writeFileSync(join(binDir, "mise"), writingMiseStub);
        chmodSync(join(binDir, "mise"), 0o755);

        const env: Record<string, string> = {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          XDG_CACHE_HOME: cacheHome,
          PATH: `${binDir}:/usr/bin:/bin`,
        };
        if (layout !== "home-only") {
          env.XDG_DATA_HOME = dataHome;
        }
        if (
          layout === "mise-data-dir" ||
          layout === "mise-installs-and-host-overrides"
        ) {
          env.MISE_DATA_DIR = hostMiseData;
        }
        if (layout === "mise-installs-and-host-overrides") {
          env.MISE_INSTALLS_DIR = hostMiseInstalls;
          env.MISE_STATE_DIR = hostMiseState;
          env.MISE_CACHE_DIR = hostMiseCache;
          env.MISE_SHIMS_DIR = hostMiseShims;
        }

        const installed = runCliInDir(
          repoRoot,
          ["install", "--profile", "shell", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(0);

        const watchedDirs = [
          home,
          stateHome,
          cacheHome,
          dataHome,
          hostMiseData,
          hostMiseInstalls,
          hostMiseState,
          hostMiseCache,
          hostMiseShims,
        ];
        const beforeFingerprints = watchedDirs.map((dir) => ({
          dir,
          snapshot: captureFingerprint(dir),
        }));

        const checked = runCliInDir(
          repoRoot,
          ["check", "--profile", "shell", "--json"],
          env,
        );
        expect(checked.exitCode).toBe(0);
        expect(checked.parsed).toMatchObject({
          result: {
            causeCode: "SUCCESS_UNCHANGED",
            data: {
              mise: { status: "in-place", exitCode: 0 },
              agentClis: [
                {
                  tool: "aqua:anthropics/claude-code",
                  expectedVersion: "2.1.332",
                  installedVersion: "2.1.332",
                  status: "in-place",
                },
                {
                  tool: "aqua:openai/codex",
                  expectedVersion: "0.172.0",
                  installedVersion: "0.172.0",
                  status: "in-place",
                },
                {
                  tool: "aqua:google-antigravity/antigravity-cli",
                  expectedVersion: "1.5.17",
                  installedVersion: "1.5.17",
                  status: "in-place",
                },
              ],
            },
          },
        });

        for (const entry of beforeFingerprints) {
          expect(
            compareFingerprints(entry.snapshot, captureFingerprint(entry.dir))
              .equal,
          ).toBe(true);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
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
      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      mkdirSync(join(home, "code", "wiki-personal"), { recursive: true });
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
case "$*" in
  *-C*--json*)
    printf '{"bun":[{"version":"1.4.4","requested_version":"1.4.4","installed":false,"active":false}]}\\n'
    exit 0
    ;;
  *--json*)
    printf '{"aqua:anthropics/claude-code":[{"version":"2.1.332","installed":true}],"aqua:openai/codex":[{"version":"0.172.0","installed":true}],"aqua:google-antigravity/antigravity-cli":[{"version":"1.5.17","installed":true}]}\\n'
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
          target_dir="$installs_root/$(tool_slug "$tool")/$ver"
          mkdir -p "$target_dir"
          printf '#!/bin/sh\\nexit 0\\n' > "$target_dir/$(tool_bin "$tool")"
          chmod +x "$target_dir/$(tool_bin "$tool")"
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

      const installed = runCliInDir(
        repoRoot,
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const checked = runCliInDir(
        repoRoot,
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
      mkdirSync(join(home, "code", "agent-home"), { recursive: true });
      mkdirSync(join(home, "code", "wiki-personal"), { recursive: true });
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
case "$*" in
  *-C*--json*)
    printf '{"bun":[{"version":"1.4.4","installed":true,"active":true}]}\\n'
    ;;
  *--json*)
    printf '{"aqua:anthropics/claude-code":[{"version":"2.1.332","installed":true}],"aqua:openai/codex":[{"version":"0.172.0","installed":true}],"aqua:google-antigravity/antigravity-cli":[{"version":"1.5.17","installed":true}]}\\n'
    ;;
  "install "*)
    shift
    for spec in "$@"; do
      case "$spec" in
        aqua:*@*)
          tool="\${spec%@*}"; ver="\${spec#*@}"
          target_dir="$installs_root/$(tool_slug "$tool")/$ver"
          mkdir -p "$target_dir"
          printf '#!/bin/sh\\nexit 0\\n' > "$target_dir/$(tool_bin "$tool")"
          chmod +x "$target_dir/$(tool_bin "$tool")"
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

      const installed = runCliInDir(
        otherProject,
        ["install", "--profile", "shell", "--json"],
        env,
      );
      expect(installed.exitCode).toBe(0);

      const checked = runCliInDir(
        otherProject,
        ["check", "--profile", "shell", "--json"],
        env,
      );
      expect(checked.exitCode).toBe(0);

      const lines = readFileSync(logFile, "utf8").trim().split("\n");
      expect(lines.length).toBe(11);
      expect(lines[0]).toContain(`-C ${repoRoot} install`);
      expect(lines[1]).toContain("lock --global");
      expect(lines[2]).toContain(
        "install aqua:anthropics/claude-code@2.1.332 aqua:openai/codex@0.172.0 aqua:google-antigravity/antigravity-cli@1.5.17",
      );
      expect(lines[6]).toContain(`-C ${repoRoot} ls --json`);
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
