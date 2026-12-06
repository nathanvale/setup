import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveMiseHostDirs } from "../src/shared/mise-env.ts";
import {
  captureFingerprint,
  compareFingerprints,
} from "./support/fingerprint.ts";
import {
  makeMiseAgentStubHelpers,
  seedPointerTargets,
} from "./support/install-fixture.ts";
import { runSetupCliInDir, setupRepoRoot } from "./support/mise-cli-runner.ts";
import { testFolder } from "./support/test-folder.ts";

setDefaultTimeout(30_000);

function assertDirsUnchanged(
  watchedDirs: readonly string[],
  action: () => void,
): void {
  const before = watchedDirs.map((dir) => ({
    dir,
    snapshot: captureFingerprint(dir),
  }));
  action();
  for (const entry of before) {
    expect(
      compareFingerprints(entry.snapshot, captureFingerprint(entry.dir)).equal,
    ).toBe(true);
  }
}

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
${makeMiseAgentStubHelpers()}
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

function seedLocalAsdfPluginFixture(params: {
  readonly home: string;
  readonly installsDir: string;
  readonly pluginsDir: string;
  readonly pin: string;
}): void {
  const configDir = join(params.home, ".config", "mise");
  const pluginBinDir = join(params.pluginsDir, "asdf-myplug", "bin");
  const toolBinDir = join(params.installsDir, "asdf-myplug", "1.0.0", "bin");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(pluginBinDir, { recursive: true });
  mkdirSync(join(params.installsDir, "bun", "1.4.5"), { recursive: true });
  mkdirSync(toolBinDir, { recursive: true });

  writeFileSync(
    join(configDir, "config.toml"),
    `[tools]\n"asdf:myplug" = "${params.pin}"\n`,
  );
  const executables = [
    [join(pluginBinDir, "list-all"), "#!/bin/sh\nprintf '1.0.0\\n'\n"],
    [join(pluginBinDir, "download"), "#!/bin/sh\nexit 0\n"],
    [join(pluginBinDir, "install"), "#!/bin/sh\nexit 0\n"],
    [join(toolBinDir, "myplug"), "#!/bin/sh\nexit 0\n"],
  ] as const;
  for (const [filePath, contents] of executables) {
    writeFileSync(filePath, contents);
    chmodSync(filePath, 0o755);
  }
}

type PrecedenceCase = {
  readonly xdgDataHome: string | undefined;
  readonly miseDataDir: string | undefined;
  readonly miseInstallsDir: string | undefined;
  readonly misePluginsDir: string | undefined;
};

function expectedMiseHostDirs(home: string, entry: PrecedenceCase) {
  const base =
    entry.miseDataDir === "/sandbox/mise-data"
      ? "/sandbox/mise-data"
      : entry.xdgDataHome === "/sandbox/xdg-data"
        ? "/sandbox/xdg-data/mise"
        : `${home}/.local/share/mise`;
  return {
    installsDir:
      entry.miseInstallsDir === "/sandbox/mise-installs"
        ? "/sandbox/mise-installs"
        : `${base}/installs`,
    pluginsDir:
      entry.misePluginsDir === "/sandbox/mise-plugins"
        ? "/sandbox/mise-plugins"
        : `${base}/plugins`,
  };
}

function buildPrecedenceCases(): readonly PrecedenceCase[] {
  const baseCombos = [
    undefined,
    "",
    "   ",
    "relative/xdg",
    "/sandbox/xdg-data",
  ].flatMap((xdgDataHome) =>
    [undefined, "   ", "/sandbox/mise-data"].map((miseDataDir) => ({
      xdgDataHome,
      miseDataDir,
    })),
  );
  const overrideCombos = [undefined, "   ", "/sandbox/mise-installs"].flatMap(
    (miseInstallsDir) =>
      [undefined, "   ", "/sandbox/mise-plugins"].map((misePluginsDir) => ({
        miseInstallsDir,
        misePluginsDir,
      })),
  );
  return baseCombos.flatMap((base) =>
    overrideCombos.map((overrides) => ({ ...base, ...overrides })),
  );
}

describe("setup check keeps mise read-only", () => {
  test("check with real mise finds a fuzzy-pinned local asdf plugin tool across host layouts without writing to data, state, or plugins", () => {
    const realMise = Bun.which("mise");
    if (realMise === null) {
      return;
    }
    const cases = [
      { layout: "home-default", pin: "1" },
      { layout: "xdg-data-home", pin: "1" },
      { layout: "xdg-data-home", pin: "1.0" },
      { layout: "xdg-data-home", pin: "latest" },
      { layout: "mise-data-dir", pin: "1" },
      { layout: "mise-plugins-dir", pin: "1" },
    ] as const;

    for (const entry of cases) {
      const root = testFolder(`real-mise-plugin-${entry.layout}-${entry.pin}-`);
      try {
        const home = join(root, "home");
        const stateHome = join(root, "state");
        const cacheHome = join(root, "cache");
        const dataHome = join(root, "data");
        const hostMiseData = join(root, "host-mise-data");
        const hostMiseInstalls = join(root, "host-mise-installs");
        const hostMisePlugins = join(root, "host-mise-plugins");
        const watchedDirs = [
          home,
          stateHome,
          cacheHome,
          dataHome,
          hostMiseData,
          hostMiseInstalls,
          hostMisePlugins,
        ];
        for (const dir of watchedDirs) {
          mkdirSync(dir, { recursive: true });
        }

        const layoutConfig: Record<
          (typeof cases)[number]["layout"],
          {
            readonly installsDir: string;
            readonly pluginsDir: string;
            readonly envOverrides: Readonly<Record<string, string>>;
          }
        > = {
          "home-default": {
            installsDir: join(home, ".local", "share", "mise", "installs"),
            pluginsDir: join(home, ".local", "share", "mise", "plugins"),
            envOverrides: {},
          },
          "xdg-data-home": {
            installsDir: join(dataHome, "mise", "installs"),
            pluginsDir: join(dataHome, "mise", "plugins"),
            envOverrides: { XDG_DATA_HOME: dataHome },
          },
          "mise-data-dir": {
            installsDir: join(hostMiseData, "installs"),
            pluginsDir: join(hostMiseData, "plugins"),
            envOverrides: {
              XDG_DATA_HOME: dataHome,
              MISE_DATA_DIR: hostMiseData,
            },
          },
          "mise-plugins-dir": {
            installsDir: hostMiseInstalls,
            pluginsDir: hostMisePlugins,
            envOverrides: {
              XDG_DATA_HOME: dataHome,
              MISE_DATA_DIR: hostMiseData,
              MISE_INSTALLS_DIR: hostMiseInstalls,
              MISE_PLUGINS_DIR: hostMisePlugins,
            },
          },
        };
        const selected = layoutConfig[entry.layout];
        seedLocalAsdfPluginFixture({
          home,
          installsDir: selected.installsDir,
          pluginsDir: selected.pluginsDir,
          pin: entry.pin,
        });

        const env: Record<string, string> = {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          XDG_CACHE_HOME: cacheHome,
          PATH: `${dirname(realMise)}:/usr/bin:/bin`,
          ...selected.envOverrides,
        };

        assertDirsUnchanged(watchedDirs, () => {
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
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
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

        assertDirsUnchanged(
          [home, stateHome, cacheHome, dataHome, customMiseData],
          () => {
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
          },
        );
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
        ]) {
          mkdirSync(dir, { recursive: true });
        }
        seedPointerTargets(home);
        writeFileSync(join(binDir, "mise"), writingMiseStub);
        chmodSync(join(binDir, "mise"), 0o755);

        const layoutOverrides: Readonly<
          Record<(typeof layouts)[number], Readonly<Record<string, string>>>
        > = {
          "home-only": {},
          "xdg-data-home": { XDG_DATA_HOME: dataHome },
          "mise-data-dir": {
            XDG_DATA_HOME: dataHome,
            MISE_DATA_DIR: hostMiseData,
          },
          "mise-installs-and-host-overrides": {
            XDG_DATA_HOME: dataHome,
            MISE_DATA_DIR: hostMiseData,
            MISE_INSTALLS_DIR: hostMiseInstalls,
            MISE_STATE_DIR: hostMiseState,
            MISE_CACHE_DIR: hostMiseCache,
            MISE_SHIMS_DIR: hostMiseShims,
          },
        };
        const env: Record<string, string> = {
          HOME: home,
          XDG_STATE_HOME: stateHome,
          XDG_CACHE_HOME: cacheHome,
          PATH: `${binDir}:/usr/bin:/bin`,
          ...layoutOverrides[layout],
        };

        const installed = runSetupCliInDir(
          setupRepoRoot,
          ["install", "--profile", "shell", "--json"],
          env,
        );
        expect(installed.exitCode).toBe(0);

        assertDirsUnchanged(
          [
            home,
            stateHome,
            cacheHome,
            dataHome,
            hostMiseData,
            hostMiseInstalls,
            hostMiseState,
            hostMiseCache,
            hostMiseShims,
          ],
          () => {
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
          },
        );
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  test("resolveMiseHostDirs follows mise precedence across all env combinations", () => {
    const home = "/sandbox/home";
    for (const entry of buildPrecedenceCases()) {
      const env: Record<string, string | undefined> = {
        XDG_DATA_HOME: entry.xdgDataHome,
        MISE_DATA_DIR: entry.miseDataDir,
        MISE_INSTALLS_DIR: entry.miseInstallsDir,
        MISE_PLUGINS_DIR: entry.misePluginsDir,
      };
      expect(resolveMiseHostDirs({ home, env })).toEqual(
        expectedMiseHostDirs(home, entry),
      );
    }
  });
});
