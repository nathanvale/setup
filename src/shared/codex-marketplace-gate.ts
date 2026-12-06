import { realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type {
  ProgramResult,
  ProgramsCapability,
  RecordedEffect,
} from "agent-cli-kernel";
import {
  parseCodexMarketplaceGateOutput,
  parseCodexPluginOutput,
} from "./codex-marketplace-parse.ts";
import { isMissingError } from "./filesystem.ts";
import {
  type ExecutablePath,
  isConfirmedProgramResult,
  programTimedOut,
  runDomainProgram,
  runInspectProgram,
} from "./programs.ts";

type CodexMarketplaceInstallStatus =
  | "added"
  | "present"
  | "removed"
  | "retire-blocked"
  | "skipped";

export type CodexMarketplaceInstallResult = {
  readonly name: string;
  readonly source: string;
  readonly status: CodexMarketplaceInstallStatus;
  readonly changed: boolean;
  readonly retireBlockedBy?: readonly string[];
};

type CodexMarketplaceNameMismatch = {
  readonly declaredName: string;
  readonly registeredName: string;
  readonly source: string;
};

export type CodexMarketplacesStepOutcome = {
  readonly confirmed: boolean;
  readonly failedMarketplace: string | null;
  readonly failedExitCode: number | null;
  readonly failedStderr: string;
  readonly timedOutMarketplace: string | null;
  readonly outputTruncated: boolean;
  readonly nameMismatch: CodexMarketplaceNameMismatch | null;
  readonly envOverrideUnavailable: boolean;
};

type CodexMarketplaceCheckStatus =
  | "in-place"
  | "missing"
  | "different"
  | "retire-ready"
  | "retire-blocked"
  | "skipped";

export type CodexMarketplaceCheckResult = {
  readonly name: string;
  readonly expectedSource: string | null;
  readonly actualSource: string | null;
  readonly status: CodexMarketplaceCheckStatus;
  readonly retireBlockedBy?: readonly string[];
};

export type CodexMarketplaceInspectFailure = {
  readonly kind:
    | "truncated"
    | "unconfirmed"
    | "exit-nonzero"
    | "invalid-output";
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly reason: string;
};

const dotfilesPersonalMarketplaceName = "personal";
export const codexMarketplaceGateRepair =
  "Move or disable the named plugins, then run setup install";

export function failedMarketplaceOutcome(
  name: string,
  ran: ProgramResult,
  aborted: boolean,
): CodexMarketplacesStepOutcome | null {
  const confirmed = isConfirmedProgramResult(ran, aborted);
  if (confirmed && ran.exitCode === 0 && !ran.outputTruncated) return null;
  return {
    confirmed,
    failedMarketplace: name,
    failedExitCode: ran.exitCode,
    failedStderr: ran.stderr.trim(),
    timedOutMarketplace: programTimedOut(ran) ? name : null,
    outputTruncated: ran.outputTruncated,
    nameMismatch: null,
    envOverrideUnavailable: false,
  };
}

function codexStepErrorOutcome(
  failedMarketplace: string,
  failedExitCode: number | null,
  failedStderr: string,
): CodexMarketplacesStepOutcome {
  return {
    confirmed: true,
    failedMarketplace,
    failedExitCode,
    failedStderr,
    timedOutMarketplace: null,
    outputTruncated: false,
    nameMismatch: null,
    envOverrideUnavailable: false,
  };
}

function resolvePathThroughExistingAncestor(targetPath: string): string {
  let current = resolve(targetPath);
  const trailingSegments: string[] = [];
  for (;;) {
    try {
      const realCurrent = realpathSync(current);
      return trailingSegments.length === 0
        ? realCurrent
        : join(realCurrent, ...trailingSegments.reverse());
    } catch (error) {
      if (!isMissingError(error)) return resolve(targetPath);
      const parent = dirname(current);
      if (parent === current) return resolve(targetPath);
      trailingSegments.push(basename(current));
      current = parent;
    }
  }
}

function isCodexMarketplaceSourceInsideDotfiles(
  source: string | null,
  home: string,
): boolean {
  if (source === null || source.trim().length === 0) return false;
  const candidate = source.startsWith("~/")
    ? join(home, source.slice(2))
    : source;
  if (!isAbsolute(candidate)) return false;
  const realDotfilesRoot = resolvePathThroughExistingAncestor(
    join(home, "code", "dotfiles"),
  );
  const realSource = resolvePathThroughExistingAncestor(candidate);
  const rel = relative(realDotfilesRoot, realSource);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

export async function applyOldCheckoutCodexMarketplaceGate<
  Effect extends string,
>(params: {
  readonly home: string;
  readonly listed: ReadonlyMap<string, string | null>;
  readonly codexExecutable: ExecutablePath;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly signal: AbortSignal;
  readonly results: CodexMarketplaceInstallResult[];
  readonly timeoutMilliseconds?: number;
}): Promise<CodexMarketplacesStepOutcome | null> {
  const personalSource =
    params.listed.get(dotfilesPersonalMarketplaceName) ?? null;
  if (
    personalSource === null ||
    !isCodexMarketplaceSourceInsideDotfiles(personalSource, params.home)
  ) {
    return null;
  }

  const pluginListRun = await runInspectProgram(
    params.programs,
    params.codexExecutable,
    ["plugin", "list", "--json", "-m", dotfilesPersonalMarketplaceName],
  );
  const pluginListFailure = failedMarketplaceOutcome(
    dotfilesPersonalMarketplaceName,
    pluginListRun,
    params.signal.aborted,
  );
  if (pluginListFailure !== null) return pluginListFailure;

  const enabledPlugins = parseCodexPluginOutput(pluginListRun.stdout);
  if (enabledPlugins === null) {
    return codexStepErrorOutcome(
      dotfilesPersonalMarketplaceName,
      pluginListRun.exitCode,
      "codex plugin list --json -m personal returned invalid JSON or duplicate plugin names",
    );
  }
  if (enabledPlugins.length > 0) {
    params.results.push({
      name: dotfilesPersonalMarketplaceName,
      source: personalSource,
      status: "retire-blocked",
      changed: false,
      retireBlockedBy: enabledPlugins,
    });
    return null;
  }

  const removed = await runDomainProgram(
    params.programs,
    params.recorded,
    params.codexExecutable,
    [
      "plugin",
      "marketplace",
      "remove",
      dotfilesPersonalMarketplaceName,
      "--json",
    ],
    undefined,
    undefined,
    params.timeoutMilliseconds,
  );
  const removeFailure = failedMarketplaceOutcome(
    dotfilesPersonalMarketplaceName,
    removed,
    params.signal.aborted,
  );
  if (removeFailure !== null) return removeFailure;

  const parsedRemove = parseCodexMarketplaceGateOutput(removed.stdout);
  if (
    parsedRemove === null ||
    parsedRemove.marketplaceName !== dotfilesPersonalMarketplaceName
  ) {
    return codexStepErrorOutcome(
      dotfilesPersonalMarketplaceName,
      removed.exitCode,
      "codex plugin marketplace remove --json returned invalid JSON",
    );
  }
  params.results.push({
    name: dotfilesPersonalMarketplaceName,
    source: personalSource,
    status: "removed",
    changed: true,
  });
  return null;
}

export function inspectProgramFailure(
  ran: ProgramResult,
  commandLabel: string,
): CodexMarketplaceInspectFailure | null {
  if (ran.outputTruncated) {
    return {
      kind: "truncated",
      exitCode: ran.exitCode,
      stderr: ran.stderr.trim(),
      reason: `${commandLabel} output was truncated`,
    };
  }
  if (!isConfirmedProgramResult(ran, false)) {
    return {
      kind: "unconfirmed",
      exitCode: ran.exitCode,
      stderr: ran.stderr.trim(),
      reason: `${commandLabel} did not finish cleanly`,
    };
  }
  if (ran.exitCode !== 0) {
    return {
      kind: "exit-nonzero",
      exitCode: ran.exitCode,
      stderr: ran.stderr.trim(),
      reason: `${commandLabel} failed`,
    };
  }
  return null;
}

export async function inspectOldCheckoutCodexMarketplaceGate(params: {
  readonly home: string;
  readonly listed: ReadonlyMap<string, string | null>;
  readonly codexExecutable: ExecutablePath;
  readonly programs: ProgramsCapability;
}): Promise<
  | { readonly ok: true; readonly entry: CodexMarketplaceCheckResult | null }
  | { readonly ok: false; readonly failure: CodexMarketplaceInspectFailure }
> {
  const personalSource =
    params.listed.get(dotfilesPersonalMarketplaceName) ?? null;
  if (
    personalSource === null ||
    !isCodexMarketplaceSourceInsideDotfiles(personalSource, params.home)
  ) {
    return { ok: true, entry: null };
  }

  const commandLabel = "codex plugin list --json -m personal";
  const ran = await runInspectProgram(params.programs, params.codexExecutable, [
    "plugin",
    "list",
    "--json",
    "-m",
    dotfilesPersonalMarketplaceName,
  ]);
  const runFailure = inspectProgramFailure(ran, commandLabel);
  if (runFailure !== null) {
    return { ok: false, failure: runFailure };
  }
  const enabledPlugins = parseCodexPluginOutput(ran.stdout);
  if (enabledPlugins === null) {
    return {
      ok: false,
      failure: {
        kind: "invalid-output",
        exitCode: ran.exitCode,
        stderr: ran.stderr.trim(),
        reason: `${commandLabel} returned invalid JSON or duplicate plugin names`,
      },
    };
  }
  if (enabledPlugins.length > 0) {
    return {
      ok: true,
      entry: {
        name: dotfilesPersonalMarketplaceName,
        expectedSource: null,
        actualSource: personalSource,
        status: "retire-blocked",
        retireBlockedBy: enabledPlugins,
      },
    };
  }
  return {
    ok: true,
    entry: {
      name: dotfilesPersonalMarketplaceName,
      expectedSource: null,
      actualSource: personalSource,
      status: "retire-ready",
    },
  };
}

export function formatCodexMarketplacesGateMessage(
  marketplaces: readonly {
    readonly name: string;
    readonly status: string;
    readonly retireBlockedBy?: readonly string[];
  }[],
): string {
  const blocked = marketplaces.find(
    (item) =>
      item.status === "retire-blocked" &&
      item.retireBlockedBy !== undefined &&
      item.retireBlockedBy.length > 0,
  );
  if (blocked?.retireBlockedBy === undefined) return "";
  return `Codex marketplace ${blocked.name} is still held by enabled plugin(s): ${blocked.retireBlockedBy.join(", ")}. Repair: ${codexMarketplaceGateRepair}.`;
}
