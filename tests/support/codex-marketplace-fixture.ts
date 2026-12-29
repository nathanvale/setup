import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSystemCommandBin } from "./install-fixture.ts";
import { makeOwnedKeyFixtureEnv } from "./owned-key-fixture.ts";

type DeclaredCodexMarketplace = {
  readonly name: string;
  readonly source: string;
};

type RecordedCodexMarketplaceEntry = {
  readonly name: string;
  readonly root: string;
  readonly marketplaceSource?: {
    readonly sourceType: string | null;
    readonly source: string | null;
  };
};

type RecordedCodexMarketplacePayload = {
  readonly marketplaces: readonly RecordedCodexMarketplaceEntry[];
};

export const expectedDeclaredCodexMarketplaces: readonly DeclaredCodexMarketplace[] =
  [
    {
      name: "nathanvale",
      source: "git@github.com:nathanvale/skills.git",
    },
    {
      name: "nathanvale-private",
      source: "git@github.com:nathanvale/skills-private.git",
    },
    {
      name: "nathanvale-vendored",
      source: "git@github.com:nathanvale/skills-vendored.git",
    },
    {
      name: "mattpocock",
      source: "https://github.com/mattpocock/skills.git",
    },
    {
      name: "monash-plugins",
      source: "git@github.com:nathanvale/monash-plugins.git",
    },
  ];

function parseRecordedMarketplaceEntry(
  raw: unknown,
): RecordedCodexMarketplaceEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Expected marketplace entry object in recorded fixture.");
  }
  const name: unknown = Reflect.get(raw, "name");
  const root: unknown = Reflect.get(raw, "root");
  if (typeof name !== "string" || typeof root !== "string") {
    throw new Error("Expected name and root strings in recorded fixture.");
  }
  const rawSource: unknown = Reflect.get(raw, "marketplaceSource");
  if (rawSource === undefined) {
    return { name, root };
  }
  if (
    typeof rawSource !== "object" ||
    rawSource === null ||
    Array.isArray(rawSource)
  ) {
    throw new Error("Expected marketplaceSource object in recorded fixture.");
  }
  const sourceType: unknown = Reflect.get(rawSource, "sourceType");
  const source: unknown = Reflect.get(rawSource, "source");
  if (
    (sourceType !== null && typeof sourceType !== "string") ||
    (source !== null && typeof source !== "string")
  ) {
    throw new Error("Expected string or null marketplaceSource fields.");
  }
  return {
    name,
    root,
    marketplaceSource: { sourceType, source },
  };
}

function loadRecordedCodexMarketplacePayload(): RecordedCodexMarketplacePayload {
  const fixturePath = join(import.meta.dir, "codex-marketplace-fixture.json");
  const parsed: unknown = JSON.parse(readFileSync(fixturePath, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Expected recorded fixture object.");
  }
  const rawList: unknown = Reflect.get(parsed, "marketplaces");
  if (!Array.isArray(rawList)) {
    throw new Error("Expected marketplaces array in recorded fixture.");
  }
  return {
    marketplaces: rawList.map((entry) => parseRecordedMarketplaceEntry(entry)),
  };
}

export const recordedCodexMarketplacePayload: RecordedCodexMarketplacePayload =
  loadRecordedCodexMarketplacePayload();

function recordedAddPayload(marketplaceName: string) {
  return {
    marketplaceName,
    installedRoot: `/private<CODEX_HOME>/.tmp/marketplaces/${marketplaceName}`,
    alreadyAdded: false,
  } as const;
}

type RecordedCodexPluginListEntry = {
  readonly pluginId: string;
  readonly name: string;
  readonly marketplaceName: string;
  readonly version: string;
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly source:
    | { readonly source: "local"; readonly path: string }
    | { readonly source: "git"; readonly url: string; readonly ref: string };
  readonly marketplaceSource: {
    readonly sourceType: string;
    readonly source: string;
  };
  readonly installPolicy: string;
  readonly authPolicy: string;
};

type RecordedCodexPluginListPayload = {
  readonly installed: readonly RecordedCodexPluginListEntry[];
  readonly available: readonly unknown[];
};

export function buildPersonalPluginListPayload(
  marketplacePath: string,
  entries: readonly { readonly name: string; readonly enabled: boolean }[],
): RecordedCodexPluginListPayload {
  return {
    installed: entries.map((entry) => ({
      pluginId: `${entry.name}@personal`,
      name: entry.name,
      marketplaceName: "personal",
      version: "0.1.0",
      installed: true,
      enabled: entry.enabled,
      source: {
        source: "local",
        path: join(marketplacePath, entry.name),
      },
      marketplaceSource: {
        sourceType: "local",
        source: marketplacePath,
      },
      installPolicy: "AVAILABLE",
      authPolicy: "ON_INSTALL",
    })),
    available: [],
  };
}

type FakeCodexOptions = {
  readonly listPayload?: RecordedCodexMarketplacePayload;
  readonly rawListStdout?: string;
  readonly listExitCode?: number;
  readonly listStderr?: string;
  readonly listPadStderr?: boolean;
  readonly failAddSource?: string;
  readonly failAddExitCode?: number;
  readonly failAddStderr?: string;
  readonly addPadStderr?: boolean;
  readonly sleepAddSeconds?: number;
  readonly sleepAddStderr?: string;
  readonly addNameOverrides?: Readonly<Record<string, string>>;
  readonly rawAddStdout?: string;
  readonly addEnvLogFile?: string;
  readonly pluginListPayload?: RecordedCodexPluginListPayload;
  readonly rawPluginListStdout?: string;
  readonly pluginListExitCode?: number;
  readonly pluginListStderr?: string;
  readonly pluginListPadStderr?: boolean;
  readonly sleepPluginListSeconds?: number;
  readonly sleepPluginListStderr?: string;
  readonly failRemoveName?: string;
  readonly failRemoveExitCode?: number;
  readonly failRemoveStderr?: string;
  readonly removePadStderr?: boolean;
  readonly sleepRemoveSeconds?: number;
  readonly sleepRemoveStderr?: string;
  readonly rawRemoveStdout?: string;
  readonly removeNameOverride?: string;
};

function quotePosixShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function buildAddOutputCase(
  addNameOverrides: Readonly<Record<string, string>> | undefined,
): string {
  const arms = expectedDeclaredCodexMarketplaces.map((spec) => {
    const registeredName = addNameOverrides?.[spec.source] ?? spec.name;
    const json = JSON.stringify(recordedAddPayload(registeredName));
    return `    ${quotePosixShell(spec.source)}) add_json=${quotePosixShell(json)}; add_name=${quotePosixShell(registeredName)} ;;`;
  });
  const fallbackName = "unknown-marketplace";
  const fallbackJson = JSON.stringify(recordedAddPayload(fallbackName));
  return [
    '  case "$source_arg" in',
    ...arms,
    `    *) add_json=${quotePosixShell(fallbackJson)}; add_name=${quotePosixShell(fallbackName)} ;;`,
    "  esac",
  ].join("\n");
}

function buildAddEnvLogSnippet(addEnvLogFile: string | undefined): string {
  if (addEnvLogFile === undefined) return "";
  const vars = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_OPTIONAL_LOCKS",
    "GIT_NO_LAZY_FETCH",
    "GIT_TERMINAL_PROMPT",
    "GIT_NO_REPLACE_OBJECTS",
  ];
  const pairs = vars.map((name) => `${name}=\${${name}-<unset>}`).join(" ");
  return `  printf '%s\\n' "${pairs}" >> ${quotePosixShell(addEnvLogFile)}\n`;
}

const emitOverflowStderrLines = `emit_overflow_stderr() {
  i=0
  while [ "$i" -lt 1000 ]; do
    printf '0123456789012345678901234567890123456789012345678901234567890123456789\\n' >&2
    i=$((i + 1))
  done
}`;

function buildPluginListShellBlock(options: FakeCodexOptions): string {
  const pluginListStdout =
    options.rawPluginListStdout ??
    JSON.stringify(
      options.pluginListPayload ?? { installed: [], available: [] },
    );
  const pluginListExitCode = options.pluginListExitCode ?? 0;
  const pluginListStderr = options.pluginListStderr ?? "";
  const pluginListPadStderr = options.pluginListPadStderr === true ? 1 : 0;
  const sleepPluginListSeconds = options.sleepPluginListSeconds ?? 0;
  const sleepPluginListStderr = options.sleepPluginListStderr ?? "";
  return `if [ "\${1:-}" = "plugin" ] && [ "\${2:-}" = "list" ]; then
  if [ ${String(sleepPluginListSeconds)} -gt 0 ]; then
    if [ -n ${quotePosixShell(sleepPluginListStderr)} ]; then
      printf '%s\\n' ${quotePosixShell(sleepPluginListStderr)} >&2
    fi
    exec sleep ${String(sleepPluginListSeconds)}
  fi
  if [ -n ${quotePosixShell(pluginListStderr)} ]; then
    printf '%s\\n' ${quotePosixShell(pluginListStderr)} >&2
  fi
  if [ ${String(pluginListPadStderr)} -eq 1 ]; then
    emit_overflow_stderr
  fi
  printf '%s\\n' ${quotePosixShell(pluginListStdout)}
  exit ${String(pluginListExitCode)}
fi`;
}

function buildRemoveShellBlock(options: FakeCodexOptions): string {
  const failRemoveName = options.failRemoveName ?? "";
  const failRemoveExitCode = options.failRemoveExitCode ?? 1;
  const failRemoveStderr = options.failRemoveStderr ?? "";
  const removePadStderr = options.removePadStderr === true ? 1 : 0;
  const sleepRemoveSeconds = options.sleepRemoveSeconds ?? 0;
  const sleepRemoveStderr = options.sleepRemoveStderr ?? "";
  const removeNameOverride = options.removeNameOverride ?? "";
  const removeStdoutSnippet =
    options.rawRemoveStdout !== undefined
      ? `  printf '%s\\n' ${quotePosixShell(options.rawRemoveStdout)}`
      : `  reported_name="$remove_name"
  if [ -n ${quotePosixShell(removeNameOverride)} ]; then
    reported_name=${quotePosixShell(removeNameOverride)}
  fi
  printf '{"marketplaceName":"%s","installedRoot":null}\\n' "$reported_name"`;
  return `if [ "\${1:-}" = "plugin" ] && [ "\${2:-}" = "marketplace" ] && [ "\${3:-}" = "remove" ]; then
  remove_name="\${4:-}"
  if [ ${String(sleepRemoveSeconds)} -gt 0 ]; then
    if [ -n ${quotePosixShell(sleepRemoveStderr)} ]; then
      printf '%s\\n' ${quotePosixShell(sleepRemoveStderr)} >&2
    fi
    exec sleep ${String(sleepRemoveSeconds)}
  fi
  if [ -n ${quotePosixShell(failRemoveName)} ] && [ "$remove_name" = ${quotePosixShell(failRemoveName)} ]; then
    if [ -n ${quotePosixShell(failRemoveStderr)} ]; then
      printf '%s\\n' ${quotePosixShell(failRemoveStderr)} >&2
    fi
    exit ${String(failRemoveExitCode)}
  fi
  if [ ${String(removePadStderr)} -eq 1 ]; then
    emit_overflow_stderr
  fi
${removeStdoutSnippet}
  exit 0
fi`;
}

export const stalledStepTimeoutMilliseconds = 2_000;
const firstLaunchArgument = "--finish-first-launch";

function stallsOneStep(options: FakeCodexOptions): boolean {
  return [
    options.sleepAddSeconds,
    options.sleepRemoveSeconds,
    options.sleepPluginListSeconds,
  ].some((seconds) => seconds !== undefined && seconds > 0);
}

function finishFirstLaunch(executable: string): void {
  const launched = Bun.spawnSync([executable, firstLaunchArgument]);
  if (launched.exitCode !== 0) {
    throw new Error(
      `Fake codex first launch failed at ${executable} (exit ${String(launched.exitCode)}). Repair: check the script writeFakeCodexBinary wrote.`,
    );
  }
}

export function writeFakeCodexBinary(
  binDir: string,
  logFile: string,
  options: FakeCodexOptions = {},
): void {
  const listStdout =
    options.rawListStdout ??
    JSON.stringify(options.listPayload ?? recordedCodexMarketplacePayload);
  const listExitCode = options.listExitCode ?? 0;
  const listStderr = options.listStderr ?? "";
  const listPadStderr = options.listPadStderr === true ? 1 : 0;
  const failSource = options.failAddSource ?? "";
  const failExitCode = options.failAddExitCode ?? 1;
  const failStderr = options.failAddStderr ?? "";
  const addPadStderr = options.addPadStderr === true ? 1 : 0;
  const sleepSeconds = options.sleepAddSeconds ?? 0;
  const sleepStderr = options.sleepAddStderr ?? "";
  const addEnvLogSnippet = buildAddEnvLogSnippet(options.addEnvLogFile);
  const addStdoutSnippet =
    options.rawAddStdout !== undefined
      ? `  printf '%s\\n' ${quotePosixShell(options.rawAddStdout)}`
      : `${buildAddOutputCase(options.addNameOverrides)}
  if [ "\${5:-}" = "--json" ]; then
    printf '%s\\n' "$add_json"
  else
    printf 'Added marketplace %s\\n' "$add_name"
  fi`;

  const script = `#!/bin/sh
if [ "\${1:-}" = ${quotePosixShell(firstLaunchArgument)} ]; then exit 0; fi
printf 'codex %s\\n' "$*" >> ${quotePosixShell(logFile)}
${emitOverflowStderrLines}
${buildPluginListShellBlock(options)}
if [ "\${1:-}" = "plugin" ] && [ "\${2:-}" = "marketplace" ] && [ "\${3:-}" = "list" ]; then
  if [ -n ${quotePosixShell(listStderr)} ]; then
    printf '%s\\n' ${quotePosixShell(listStderr)} >&2
  fi
  if [ ${String(listPadStderr)} -eq 1 ]; then
    emit_overflow_stderr
  fi
  printf '%s\\n' ${quotePosixShell(listStdout)}
  exit ${String(listExitCode)}
fi
if [ "\${1:-}" = "plugin" ] && [ "\${2:-}" = "marketplace" ] && [ "\${3:-}" = "add" ]; then
  source_arg="\${4:-}"
${addEnvLogSnippet}  if [ ${String(sleepSeconds)} -gt 0 ]; then
    if [ -n ${quotePosixShell(sleepStderr)} ]; then
      printf '%s\\n' ${quotePosixShell(sleepStderr)} >&2
    fi
    exec sleep ${String(sleepSeconds)}
  fi
  if [ -n ${quotePosixShell(failSource)} ] && [ "$source_arg" = ${quotePosixShell(failSource)} ]; then
    if [ -n ${quotePosixShell(failStderr)} ]; then
      printf '%s\\n' ${quotePosixShell(failStderr)} >&2
    fi
    exit ${String(failExitCode)}
  fi
  if [ ${String(addPadStderr)} -eq 1 ]; then
    emit_overflow_stderr
  fi
${addStdoutSnippet}
  exit 0
fi
${buildRemoveShellBlock(options)}
exit 1
`;
  const codexPath = join(binDir, "codex");
  writeFileSync(codexPath, script);
  chmodSync(codexPath, 0o755);
  if (stallsOneStep(options)) finishFirstLaunch(codexPath);
}

type MarketplaceFixtureEnv = {
  readonly home: string;
  readonly stateHome: string;
  readonly logFile: string;
  readonly env: {
    readonly HOME: string;
    readonly XDG_STATE_HOME: string;
    readonly PATH: string;
  };
};

export function makeMarketplaceFixtureEnv(
  root: string,
  codexOptions?: FakeCodexOptions | null,
): MarketplaceFixtureEnv {
  const fixture = makeOwnedKeyFixtureEnv(root);
  if (codexOptions === null) {
    const { binDir: systemBinDir } = makeSystemCommandBin(root);
    return {
      home: fixture.home,
      stateHome: fixture.stateHome,
      logFile: fixture.logFile,
      env: {
        ...fixture.env,
        PATH: `${fixture.binDir}:${systemBinDir}`,
      },
    };
  }
  writeFakeCodexBinary(fixture.binDir, fixture.logFile, codexOptions);
  return {
    home: fixture.home,
    stateHome: fixture.stateHome,
    logFile: fixture.logFile,
    env: fixture.env,
  };
}

export function buildListWithStates(
  home: string,
  states: readonly ("absent" | "matching" | "drifted")[],
  extraEntries: readonly RecordedCodexMarketplaceEntry[] = [],
): RecordedCodexMarketplacePayload {
  const entries: RecordedCodexMarketplaceEntry[] = [...extraEntries];
  for (const [index, spec] of expectedDeclaredCodexMarketplaces.entries()) {
    const state = states[index] ?? "absent";
    if (state === "absent") continue;
    entries.push({
      name: spec.name,
      root: join(home, ".codex", ".tmp", "marketplaces", spec.name),
      marketplaceSource: {
        sourceType: "git",
        source:
          state === "matching"
            ? spec.source
            : `https://example.invalid/${spec.name}.git`,
      },
    });
  }
  return { marketplaces: entries };
}
