import {
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import type { ProgramsCapability } from "agent-cli-kernel";
import type { PathValidator } from "../../shared/programs.ts";
import { resolveExecutable } from "../../shared/programs.ts";
import { findStepLedgerDirs } from "../ledger/store.ts";
import { isMissingFsError } from "../ledger/types.ts";

type ConfigSplitGateCause =
  | "DOMAIN_MIGRATION_CONFIG_NOT_LINKED"
  | "DOMAIN_MIGRATION_LEDGER_EXISTS"
  | "DOMAIN_MIGRATION_CROSS_DEVICE"
  | "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT"
  | "DOMAIN_MIGRATION_PRECONDITION_FAILED";

export type ConfigSplitGateFailure = {
  readonly ok: false;
  readonly causeCode: ConfigSplitGateCause;
  readonly message: string;
  readonly detail: string;
};

export type ConfigSplitPreflight = {
  readonly ok: true;
  readonly checkout: string;
  readonly checkoutConfig: string;
  readonly homeConfig: string;
  readonly rootTarget: string;
  readonly trackedSet: ReadonlySet<string>;
};

type ConfigSplitGateOutcome = ConfigSplitPreflight | ConfigSplitGateFailure;

function pathExists(fullPath: string): boolean {
  try {
    lstatSync(fullPath);
    return true;
  } catch (error) {
    if (isMissingFsError(error)) return false;
    throw error;
  }
}

function dirKey(dev: bigint, ino: bigint): string {
  return `${dev.toString()}:${ino.toString()}`;
}

function checkSymlinkTargetForSpecial(
  fullPath: string,
  displayPath: string,
  visitedDirs: Set<string>,
): string | null {
  try {
    const resolved = statSync(fullPath, { bigint: true });
    if (resolved.isSocket() || resolved.isFIFO()) {
      return displayPath;
    }
    if (resolved.isDirectory()) {
      const key = dirKey(resolved.dev, resolved.ino);
      if (visitedDirs.has(key)) return null;
      visitedDirs.add(key);
      return walkForSpecial(fullPath, displayPath, visitedDirs);
    }
  } catch {
    return null;
  }
  return null;
}

function inspectEntryForSpecial(
  full: string,
  display: string,
  visitedDirs: Set<string>,
): string | null {
  const stat = lstatSync(full, { bigint: true });
  if (stat.isSocket() || stat.isFIFO()) return display;
  if (stat.isSymbolicLink()) {
    return checkSymlinkTargetForSpecial(full, display, visitedDirs);
  }
  if (!stat.isDirectory()) return null;
  const key = dirKey(stat.dev, stat.ino);
  if (visitedDirs.has(key)) return null;
  visitedDirs.add(key);
  return walkForSpecial(full, display, visitedDirs);
}

function walkForSpecial(
  currentDir: string,
  displayPrefix: string,
  visitedDirs: Set<string>,
): string | null {
  for (const name of readdirSync(currentDir).sort()) {
    const full = join(currentDir, name);
    const display = displayPrefix === "" ? name : `${displayPrefix}/${name}`;
    const found = inspectEntryForSpecial(full, display, visitedDirs);
    if (found !== null) return found;
  }
  return null;
}

export function findReachableSpecial(
  entryPath: string,
  baseDir: string,
): string | null {
  const display = relative(baseDir, entryPath);
  const stat = lstatSync(entryPath, { bigint: true });
  if (stat.isSocket() || stat.isFIFO()) {
    return display === "" ? entryPath : display;
  }
  const visitedDirs = new Set<string>();
  if (stat.isSymbolicLink()) {
    return checkSymlinkTargetForSpecial(entryPath, display, visitedDirs);
  }
  if (stat.isDirectory()) {
    visitedDirs.add(dirKey(stat.dev, stat.ino));
    return walkForSpecial(entryPath, display, visitedDirs);
  }
  return null;
}

function checkWholeFolderLink(
  homeConfig: string,
  checkoutConfig: string,
): { readonly ok: true; readonly rootTarget: string } | ConfigSplitGateFailure {
  try {
    const stat = lstatSync(homeConfig);
    if (!stat.isSymbolicLink()) {
      return {
        ok: false,
        causeCode: "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
        message:
          "~/.config is not the whole-folder link to ~/code/dotfiles/config.",
        detail: homeConfig,
      };
    }
    const rootTarget = readlinkSync(homeConfig);
    const expectedHomeConfig = resolve(homeConfig);
    const expectedCheckoutConfig = resolve(checkoutConfig);
    if (
      resolve(dirname(expectedHomeConfig), rootTarget) !==
      expectedCheckoutConfig
    ) {
      return {
        ok: false,
        causeCode: "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
        message: "~/.config does not point directly to ~/code/dotfiles/config.",
        detail: `${homeConfig} -> ${rootTarget}`,
      };
    }
    const checkoutStat = lstatSync(expectedCheckoutConfig);
    if (
      !checkoutStat.isDirectory() ||
      realpathSync(homeConfig) !== realpathSync(expectedCheckoutConfig)
    ) {
      return {
        ok: false,
        causeCode: "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
        message: "~/.config does not resolve to ~/code/dotfiles/config.",
        detail: `${homeConfig} -> ${rootTarget}`,
      };
    }
    return { ok: true, rootTarget };
  } catch {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_CONFIG_NOT_LINKED",
      message:
        "~/.config is not the whole-folder link to ~/code/dotfiles/config.",
      detail: homeConfig,
    };
  }
}

function checkFilesystemPreconditions(
  home: string,
  stateRoot: string,
  homeConfig: string,
  checkoutConfig: string,
  includeSpecialScan: boolean,
): { readonly ok: true; readonly rootTarget: string } | ConfigSplitGateFailure {
  const existingLedgers = findStepLedgerDirs(stateRoot, "config-split");
  if (existingLedgers.length > 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_LEDGER_EXISTS",
      message: "A config-split ledger already exists.",
      detail: existingLedgers[0] ?? "",
    };
  }

  const linkCheck = checkWholeFolderLink(homeConfig, checkoutConfig);
  if (!linkCheck.ok) return linkCheck;

  const stagingPath = `${homeConfig}.setup-new`;
  const oldLinkPath = `${homeConfig}.setup-old`;
  if (pathExists(stagingPath) || pathExists(oldLinkPath)) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      message: "Leftover config-split staging path exists.",
      detail: pathExists(stagingPath) ? stagingPath : oldLinkPath,
    };
  }

  const homeStat = statSync(home, { bigint: true });
  const baseStat = statSync(checkoutConfig, { bigint: true });
  if (homeStat.dev !== baseStat.dev) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_CROSS_DEVICE",
      message: "HOME and ~/code/dotfiles/config are on different devices.",
      detail: `${home} != ${checkoutConfig}`,
    };
  }

  if (includeSpecialScan) {
    const special = findReachableSpecial(checkoutConfig, checkoutConfig);
    if (special !== null) {
      return {
        ok: false,
        causeCode: "DOMAIN_MIGRATION_SPECIAL_FILE_PRESENT",
        message: `Live socket or pipe reachable at ${special}; stop its owner first.`,
        detail: special,
      };
    }
  }

  return linkCheck;
}

const trackedListLimitBytes = 8_388_608;

async function readTrackedConfigPaths(
  checkout: string,
  programs: ProgramsCapability,
  validatePath: PathValidator,
): Promise<
  | { readonly ok: true; readonly trackedSet: ReadonlySet<string> }
  | ConfigSplitGateFailure
> {
  const gitBinary = resolveExecutable("git");
  if (gitBinary === null) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      message: "git is not available on PATH to inspect tracked config files.",
      detail: "git",
    };
  }
  const result = await programs.inspect({
    executable: validatePath(gitBinary),
    args: ["-C", checkout, "ls-files", "-z", "config"],
    timeoutMilliseconds: 300_000,
    outputLimitBytes: trackedListLimitBytes,
    shutdownMilliseconds: 2_000,
  });
  if (result.exitCode !== 0) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      message: "Failed to list tracked config paths from ~/code/dotfiles.",
      detail: result.stderr.trim() || `git exited ${String(result.exitCode)}`,
    };
  }
  if (result.outputTruncated) {
    return {
      ok: false,
      causeCode: "DOMAIN_MIGRATION_PRECONDITION_FAILED",
      message: "Git's list of tracked config paths was cut short.",
      detail: `more than ${String(trackedListLimitBytes)} bytes from git ls-files in ${checkout}`,
    };
  }
  const trackedSet = new Set<string>();
  for (const entry of result.stdout.split("\0")) {
    if (entry.startsWith("config/")) {
      trackedSet.add(entry.slice("config/".length));
    }
  }
  return { ok: true, trackedSet };
}

export async function runConfigSplitGates(options: {
  readonly home: string;
  readonly stateRoot: string;
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<ConfigSplitGateOutcome> {
  const homeConfig = join(options.home, ".config");
  const checkout = join(options.home, "code", "dotfiles");
  const checkoutConfig = join(checkout, "config");

  const initialCheck = checkFilesystemPreconditions(
    options.home,
    options.stateRoot,
    homeConfig,
    checkoutConfig,
    false,
  );
  if (!initialCheck.ok) return initialCheck;

  const tracked = await readTrackedConfigPaths(
    checkout,
    options.programs,
    options.validatePath,
  );
  if (!tracked.ok) return tracked;

  const finalCheck = checkFilesystemPreconditions(
    options.home,
    options.stateRoot,
    homeConfig,
    checkoutConfig,
    true,
  );
  if (!finalCheck.ok) return finalCheck;

  return {
    ok: true,
    checkout,
    checkoutConfig,
    homeConfig,
    rootTarget: finalCheck.rootTarget,
    trackedSet: tracked.trackedSet,
  };
}
