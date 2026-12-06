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
  type CodexMarketplaceEntry,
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

export type CodexMarketplaceStepKind =
  | "marketplace-list"
  | "declared-add"
  | "plugin-list"
  | "marketplace-remove";

export type CodexMarketplacesStepOutcome =
  | {
      readonly status: "settled";
      readonly confirmed: true;
    }
  | {
      readonly status: "failed";
      readonly confirmed: boolean;
      readonly stepKind: CodexMarketplaceStepKind;
      readonly target: string;
      readonly exitCode: number | null;
      readonly stderr: string;
      readonly timedOut: boolean;
      readonly outputTruncated: boolean;
    }
  | {
      readonly status: "name-mismatch";
      readonly confirmed: true;
      readonly stepKind: "declared-add";
      readonly declaredName: string;
      readonly registeredName: string;
      readonly source: string;
    }
  | {
      readonly status: "env-unavailable";
      readonly confirmed: true;
      readonly stepKind: "declared-add";
      readonly target: string;
      readonly reason: string;
    }
  | {
      readonly status: "path-unresolvable";
      readonly confirmed: true;
      readonly target: string;
      readonly targetPath: string;
      readonly reason: string;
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

export type CodexMarketplaceInspectStepKind =
  | "marketplace-list"
  | "plugin-list";

export type CodexMarketplaceInspectFailure =
  | {
      readonly stepKind: CodexMarketplaceInspectStepKind;
      readonly kind:
        | "truncated"
        | "unconfirmed"
        | "exit-nonzero"
        | "invalid-output";
      readonly exitCode: number | null;
      readonly stderr: string;
      readonly reason: string;
    }
  | {
      readonly stepKind: "path-resolve";
      readonly kind: "path-unresolvable";
      readonly targetPath: string;
      readonly reason: string;
    };

const dotfilesPersonalMarketplaceName = "personal";
export const codexMarketplaceGateRepair =
  "Move or disable the named plugins, then run setup install";

export function failedMarketplaceOutcome(
  stepKind: CodexMarketplaceStepKind,
  target: string,
  ran: ProgramResult,
  aborted: boolean,
): CodexMarketplacesStepOutcome | null {
  const confirmed = isConfirmedProgramResult(ran, aborted);
  if (confirmed && ran.exitCode === 0 && !ran.outputTruncated) return null;
  return {
    status: "failed",
    confirmed,
    stepKind,
    target,
    exitCode: ran.exitCode,
    stderr: ran.stderr.trim(),
    timedOut: programTimedOut(ran),
    outputTruncated: ran.outputTruncated,
  };
}

function codexStepErrorOutcome(
  stepKind: CodexMarketplaceStepKind,
  target: string,
  exitCode: number | null,
  stderr: string,
): CodexMarketplacesStepOutcome {
  return {
    status: "failed",
    confirmed: true,
    stepKind,
    target,
    exitCode,
    stderr,
    timedOut: false,
    outputTruncated: false,
  };
}

type ResolvedPathResult =
  | { readonly ok: true; readonly resolvedPath: string }
  | {
      readonly ok: false;
      readonly targetPath: string;
      readonly reason: string;
    };

type CodexMarketplaceSourceCheck =
  | { readonly status: "outside" }
  | { readonly status: "inside"; readonly source: string }
  | {
      readonly status: "unresolvable";
      readonly targetPath: string;
      readonly reason: string;
    };

function resolvePathThroughExistingAncestor(
  targetPath: string,
): ResolvedPathResult {
  let current = resolve(targetPath);
  const trailingSegments: string[] = [];
  for (;;) {
    try {
      const realCurrent = realpathSync(current);
      return {
        ok: true,
        resolvedPath:
          trailingSegments.length === 0
            ? realCurrent
            : join(realCurrent, ...trailingSegments.reverse()),
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (!isMissingError(error)) {
        return { ok: false, targetPath: current, reason: detail };
      }
      const parent = dirname(current);
      if (parent === current) {
        return { ok: false, targetPath: current, reason: detail };
      }
      trailingSegments.push(basename(current));
      current = parent;
    }
  }
}

function classifyCodexMarketplaceSource(
  entry: CodexMarketplaceEntry | undefined,
  home: string,
): CodexMarketplaceSourceCheck {
  if (
    entry === undefined ||
    entry.sourceType !== "local" ||
    entry.source === null ||
    entry.source.trim().length === 0
  ) {
    return { status: "outside" };
  }
  const candidate = entry.source.startsWith("~/")
    ? join(home, entry.source.slice(2))
    : entry.source;
  if (!isAbsolute(candidate)) return { status: "outside" };
  const realDotfilesRoot = resolvePathThroughExistingAncestor(
    join(home, "code", "dotfiles"),
  );
  if (!realDotfilesRoot.ok) {
    return {
      status: "unresolvable",
      targetPath: realDotfilesRoot.targetPath,
      reason: realDotfilesRoot.reason,
    };
  }
  const realSource = resolvePathThroughExistingAncestor(candidate);
  if (!realSource.ok) {
    return {
      status: "unresolvable",
      targetPath: realSource.targetPath,
      reason: realSource.reason,
    };
  }
  const rel = relative(realDotfilesRoot.resolvedPath, realSource.resolvedPath);
  const inside =
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  return inside
    ? { status: "inside", source: entry.source }
    : { status: "outside" };
}

export async function applyOldCheckoutCodexMarketplaceGate<
  Effect extends string,
>(params: {
  readonly home: string;
  readonly listed: ReadonlyMap<string, CodexMarketplaceEntry>;
  readonly codexExecutable: ExecutablePath;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly signal: AbortSignal;
  readonly results: CodexMarketplaceInstallResult[];
  readonly timeoutMilliseconds?: number;
}): Promise<CodexMarketplacesStepOutcome | null> {
  const sourceCheck = classifyCodexMarketplaceSource(
    params.listed.get(dotfilesPersonalMarketplaceName),
    params.home,
  );
  if (sourceCheck.status === "outside") {
    return null;
  }
  if (sourceCheck.status === "unresolvable") {
    return {
      status: "path-unresolvable",
      confirmed: true,
      target: dotfilesPersonalMarketplaceName,
      targetPath: sourceCheck.targetPath,
      reason: sourceCheck.reason,
    };
  }
  const personalSource = sourceCheck.source;

  const pluginListRun = await runInspectProgram(
    params.programs,
    params.codexExecutable,
    ["plugin", "list", "--json", "-m", dotfilesPersonalMarketplaceName],
    undefined,
    undefined,
    params.timeoutMilliseconds,
  );
  const pluginListFailure = failedMarketplaceOutcome(
    "plugin-list",
    dotfilesPersonalMarketplaceName,
    pluginListRun,
    params.signal.aborted,
  );
  if (pluginListFailure !== null) return pluginListFailure;

  const enabledPlugins = parseCodexPluginOutput(pluginListRun.stdout);
  if (enabledPlugins === null) {
    return codexStepErrorOutcome(
      "plugin-list",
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
    "marketplace-remove",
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
      "marketplace-remove",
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
  stepKind: CodexMarketplaceInspectStepKind,
  ran: ProgramResult,
  commandLabel: string,
): CodexMarketplaceInspectFailure | null {
  if (ran.outputTruncated) {
    return {
      stepKind,
      kind: "truncated",
      exitCode: ran.exitCode,
      stderr: ran.stderr.trim(),
      reason: `${commandLabel} output was truncated`,
    };
  }
  if (!isConfirmedProgramResult(ran, false)) {
    return {
      stepKind,
      kind: "unconfirmed",
      exitCode: ran.exitCode,
      stderr: ran.stderr.trim(),
      reason: `${commandLabel} did not finish cleanly`,
    };
  }
  if (ran.exitCode !== 0) {
    return {
      stepKind,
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
  readonly listed: ReadonlyMap<string, CodexMarketplaceEntry>;
  readonly codexExecutable: ExecutablePath;
  readonly programs: ProgramsCapability;
}): Promise<
  | { readonly ok: true; readonly entry: CodexMarketplaceCheckResult | null }
  | { readonly ok: false; readonly failure: CodexMarketplaceInspectFailure }
> {
  const sourceCheck = classifyCodexMarketplaceSource(
    params.listed.get(dotfilesPersonalMarketplaceName),
    params.home,
  );
  if (sourceCheck.status === "outside") {
    return { ok: true, entry: null };
  }
  if (sourceCheck.status === "unresolvable") {
    return {
      ok: false,
      failure: {
        stepKind: "path-resolve",
        kind: "path-unresolvable",
        targetPath: sourceCheck.targetPath,
        reason: sourceCheck.reason,
      },
    };
  }
  const personalSource = sourceCheck.source;

  const commandLabel = "codex plugin list --json -m personal";
  const ran = await runInspectProgram(params.programs, params.codexExecutable, [
    "plugin",
    "list",
    "--json",
    "-m",
    dotfilesPersonalMarketplaceName,
  ]);
  const runFailure = inspectProgramFailure("plugin-list", ran, commandLabel);
  if (runFailure !== null) {
    return { ok: false, failure: runFailure };
  }
  const enabledPlugins = parseCodexPluginOutput(ran.stdout);
  if (enabledPlugins === null) {
    return {
      ok: false,
      failure: {
        stepKind: "plugin-list",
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
