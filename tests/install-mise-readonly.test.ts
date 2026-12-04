import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import { runSetupCliInDir, setupRepoRoot } from "./support/mise-cli-runner.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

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

describe("setup check keeps mise read-only", () => {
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

        const watchedDirs = [
          home,
          stateHome,
          cacheHome,
          dataHome,
          customMiseData,
        ];
        const before = watchedDirs.map((dir) => ({
          dir,
          snapshot: captureFingerprint(dir),
        }));

        const checked = runSetupCliInDir(
          setupRepoRoot,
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
        for (const entry of before) {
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

  test("check keeps mise data, state, cache, and shims untouched across host env layouts while finding installed tools", () => {
    const layouts = [
      "home-only",
      "xdg-data-home",
      "mise-data-dir",
      "mise-installs-and-host-overrides",
    ] as const;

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

        const installed = runSetupCliInDir(
          setupRepoRoot,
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

        const checked = runSetupCliInDir(
          setupRepoRoot,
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
});
