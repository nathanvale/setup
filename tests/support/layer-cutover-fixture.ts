import {
  existsSync,
  mkdirSync,
  readdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  expandHomePath,
  linksForProfile,
  resolveProfile,
} from "../../src/install/rules.ts";
import { readLinkMapFile } from "../../src/shared/filesystem.ts";
import {
  type ConfigSplitFixture,
  createConfigSplitFixture,
  runMigration,
} from "./config-split-fixture.ts";
import { type CliRun, runSetupCli } from "./install-fixture.ts";

const repoRoot = join(import.meta.dir, "..", "..");

type LayerCutoverFixture = ConfigSplitFixture & {
  readonly stateRoot: string;
  readonly shellLinkDestinations: readonly string[];
  readonly appConfigLinkDestination: string;
  readonly appConfigLedgerDir: string;
};

const shellFixtureLinks: readonly {
  readonly relDest: string;
  readonly relOldTarget: string;
  readonly isDir?: boolean;
}[] = [
  { relDest: ".zshenv", relOldTarget: ".zshenv" },
  { relDest: ".zshrc", relOldTarget: ".zshrc" },
  { relDest: ".zprofile", relOldTarget: ".zprofile" },
  { relDest: ".gitconfig", relOldTarget: ".gitconfig" },
  { relDest: ".gitignore_global", relOldTarget: ".gitignore_global" },
  { relDest: ".gitmessage", relOldTarget: ".gitmessage" },
  { relDest: ".bunfig.toml", relOldTarget: "config/bun/bunfig.toml" },
];

function seedOldTarget(
  checkout: string,
  relOldTarget: string,
  isDir?: boolean,
): string {
  const full = join(checkout, relOldTarget);
  if (isDir === true) {
    mkdirSync(full, { recursive: true });
    writeFileSync(join(full, "placeholder"), "synthetic\n", "utf8");
  } else {
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, "synthetic\n", "utf8");
  }
  return full;
}

function expectedShellLinkDestinations(
  home: string,
  platform: string,
): readonly string[] {
  const profile = resolveProfile(undefined, platform);
  const allLinks = readLinkMapFile(repoRoot);
  return linksForProfile(allLinks, profile)
    .filter((entry) => entry.group === "shell")
    .map((entry) => resolve(expandHomePath(entry.destination, home)))
    .filter((dest) => existsSync(dest));
}

export function createLayerCutoverFixture(
  prefix = "setup-81-cutover-",
  platform: string = process.platform,
): LayerCutoverFixture {
  const split = createConfigSplitFixture(prefix);
  const appliedSplit = runMigration(split, "apply");
  if (appliedSplit.exitCode !== 0) {
    throw new Error(
      `Fixture config-split apply failed: ${appliedSplit.stdout} ${appliedSplit.stderr}`,
    );
  }

  for (const item of shellFixtureLinks) {
    const oldTarget = seedOldTarget(
      split.checkout,
      item.relOldTarget,
      item.isDir,
    );
    const dest = join(split.home, item.relDest);
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(oldTarget, dest);
  }

  const shellLinkDestinations = expectedShellLinkDestinations(
    split.home,
    platform,
  );

  const appConfigTarget = seedOldTarget(split.checkout, "config/bat", true);
  const appConfigLinkDestination = join(split.home, ".config", "bat");
  symlinkSync(appConfigTarget, appConfigLinkDestination);

  const stateRoot = join(split.stateHome, "setup");
  const appConfigLedgerDir = join(
    stateRoot,
    "migration",
    "layer-cutover-app-config-2026-12-07T00-00-00-000Z-aaaa1111",
  );
  mkdirSync(appConfigLedgerDir, { recursive: true });
  writeFileSync(
    join(appConfigLedgerDir, "ledger.jsonl"),
    `${JSON.stringify({
      step: "layer-cutover",
      action: "link",
      destination: appConfigLinkDestination,
      before: {
        kind: "symlink",
        linkTarget: appConfigTarget,
        mode: 0o777,
        owner: "0:0",
        inode: "1",
        size: "0",
        loaded: false,
      },
      after: {
        kind: "symlink",
        linkTarget: appConfigTarget,
        mode: 0o777,
        owner: "0:0",
        inode: "1",
        size: "0",
        loaded: false,
      },
      state: "done",
    })}\n`,
    { mode: 0o600 },
  );

  return {
    ...split,
    stateRoot,
    shellLinkDestinations,
    appConfigLinkDestination,
    appConfigLedgerDir,
  };
}

export function runLayerCutoverCli(
  fixture: { readonly env: Readonly<Record<string, string>> },
  args: readonly string[],
): CliRun {
  return runSetupCli(args, fixture.env);
}

export function readEnvelopeMessage(parsed: unknown): string {
  if (typeof parsed !== "object" || parsed === null) return "";
  const message: unknown = Reflect.get(parsed, "message");
  return typeof message === "string" ? message : "";
}

export function findGroupLedgerDirsInFixture(
  stateHome: string,
  group: string,
): readonly string[] {
  const migrationDir = join(stateHome, "setup", "migration");
  if (!existsSync(migrationDir)) return [];
  const prefix = `layer-cutover-${group}-`;
  return readdirSync(migrationDir)
    .filter((name) => name.startsWith(prefix) && name.length > prefix.length)
    .sort()
    .map((name) => join(migrationDir, name));
}
