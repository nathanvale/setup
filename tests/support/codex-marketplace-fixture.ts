import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

const recordedCodexMarketplaceAddOutput = {
  marketplaceName: "nathanvale-vendored",
  installedRoot: "<CODEX_HOME>/.tmp/marketplaces/nathanvale-vendored",
  alreadyAdded: false,
} as const;

type FakeCodexOptions = {
  readonly listPayload?: RecordedCodexMarketplacePayload;
  readonly failAddSource?: string;
  readonly failAddExitCode?: number;
  readonly failAddStderr?: string;
  readonly sleepAddSeconds?: number;
  readonly sleepAddStderr?: string;
};

function quotePosixShell(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function writeFakeCodexBinary(
  binDir: string,
  logFile: string,
  options: FakeCodexOptions = {},
): void {
  const listJson = JSON.stringify(
    options.listPayload ?? recordedCodexMarketplacePayload,
  );
  const addJson = JSON.stringify(recordedCodexMarketplaceAddOutput);
  const failSource = options.failAddSource ?? "";
  const failExitCode = options.failAddExitCode ?? 1;
  const failStderr = options.failAddStderr ?? "";
  const sleepSeconds = options.sleepAddSeconds ?? 0;
  const sleepStderr = options.sleepAddStderr ?? "";

  const script = `#!/bin/sh
printf 'codex %s\\n' "$*" >> ${quotePosixShell(logFile)}
if [ "\${1:-}" = "plugin" ] && [ "\${2:-}" = "marketplace" ] && [ "\${3:-}" = "list" ]; then
  printf '%s\\n' ${quotePosixShell(listJson)}
  exit 0
fi
if [ "\${1:-}" = "plugin" ] && [ "\${2:-}" = "marketplace" ] && [ "\${3:-}" = "add" ]; then
  source_arg="\${4:-}"
  if [ ${String(sleepSeconds)} -gt 0 ]; then
    if [ -n ${quotePosixShell(sleepStderr)} ]; then
      printf '%s\\n' ${quotePosixShell(sleepStderr)} >&2
    fi
    sleep ${String(sleepSeconds)}
    exit 0
  fi
  if [ -n ${quotePosixShell(failSource)} ] && [ "$source_arg" = ${quotePosixShell(failSource)} ]; then
    if [ -n ${quotePosixShell(failStderr)} ]; then
      printf '%s\\n' ${quotePosixShell(failStderr)} >&2
    fi
    exit ${String(failExitCode)}
  fi
  printf '%s\\n' ${quotePosixShell(addJson)}
  exit 0
fi
exit 1
`;
  const codexPath = join(binDir, "codex");
  writeFileSync(codexPath, script);
  chmodSync(codexPath, 0o755);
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
  if (codexOptions !== null) {
    writeFakeCodexBinary(fixture.binDir, fixture.logFile, codexOptions);
  }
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
