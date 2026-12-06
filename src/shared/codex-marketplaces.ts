import type {
  ProgramResult,
  ProgramsCapability,
  RecordedEffect,
} from "agent-cli-kernel";
import type { Profile } from "../install/rules.ts";
import {
  type CodexMarketplaceSpec,
  formatCodexMarketplaceManifestError,
  loadCodexMarketplaceSpecs,
  parseCodexMarketplaceAddOutput,
  parseCodexMarketplaceOutput,
} from "./codex-marketplace-parse.ts";
import {
  type ExecutablePath,
  gitProgramEnvOverrides,
  isConfirmedProgramResult,
  type PathValidator,
  programTimedOut,
  resolveEnvCommand,
  resolveExecutable,
  runDomainProgram,
  runInspectProgram,
} from "./programs.ts";

export {
  type CodexMarketplaceSpec,
  formatCodexMarketplaceManifestError,
  loadCodexMarketplaceSpecs,
  parseCodexMarketplaceOutput,
};

type CodexMarketplaceInstallStatus = "added" | "present" | "skipped";

export type CodexMarketplaceInstallResult = {
  readonly name: string;
  readonly source: string;
  readonly status: CodexMarketplaceInstallStatus;
  readonly changed: boolean;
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
  | "skipped";

export type CodexMarketplaceCheckResult = {
  readonly name: string;
  readonly expectedSource: string;
  readonly actualSource: string | null;
  readonly status: CodexMarketplaceCheckStatus;
};

type CodexMarketplaceInspectFailure = {
  readonly kind:
    | "truncated"
    | "unconfirmed"
    | "exit-nonzero"
    | "invalid-output";
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly reason: string;
};

type CodexMarketplaceInspectResult =
  | {
      readonly ok: true;
      readonly marketplaces: readonly CodexMarketplaceCheckResult[];
    }
  | {
      readonly ok: false;
      readonly failure: CodexMarketplaceInspectFailure;
    };

export const settledCodexMarketplacesOutcome: CodexMarketplacesStepOutcome = {
  confirmed: true,
  failedMarketplace: null,
  failedExitCode: null,
  failedStderr: "",
  timedOutMarketplace: null,
  outputTruncated: false,
  nameMismatch: null,
  envOverrideUnavailable: false,
};

const addFailureRepair =
  "Repair: fix the reported Codex, network or GitHub authentication error, then run setup install.";
const missingEnvRepair = "Repair: put env on PATH, then run setup install.";
const truncatedFailureRepair =
  "Repair: reduce codex plugin marketplace output or inspect codex plugin marketplace list --json, then run setup install.";
const inspectFailureRepair =
  "Repair: run codex plugin marketplace list --json to inspect the Codex error, fix Codex, then run setup check again.";

function failedMarketplaceOutcome(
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

function codexMarketplacesEnabledForProfile(profile: Profile): boolean {
  switch (profile) {
    case "desktop":
    case "server":
      return true;
    case "shell":
      return false;
    default: {
      const unhandled: never = profile;
      return unhandled;
    }
  }
}

async function addSingleCodexMarketplace<Effect extends string>(params: {
  readonly spec: CodexMarketplaceSpec;
  readonly codexExecutable: ExecutablePath;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly timeoutMilliseconds?: number;
}): Promise<CodexMarketplacesStepOutcome | null> {
  const { spec } = params;
  const addCommand = resolveEnvCommand(
    params.codexExecutable,
    ["plugin", "marketplace", "add", spec.source, "--json"],
    gitProgramEnvOverrides,
    params.validatePath,
  );
  if (!addCommand.ok) {
    return {
      confirmed: true,
      failedMarketplace: spec.name,
      failedExitCode: null,
      failedStderr: addCommand.reason,
      timedOutMarketplace: null,
      outputTruncated: false,
      nameMismatch: null,
      envOverrideUnavailable: true,
    };
  }
  const added = await runDomainProgram(
    params.programs,
    params.recorded,
    addCommand.executable,
    addCommand.args,
    undefined,
    undefined,
    params.timeoutMilliseconds,
  );
  const addFailure = failedMarketplaceOutcome(
    spec.name,
    added,
    params.signal.aborted,
  );
  if (addFailure !== null) return addFailure;
  const parsedAdd = parseCodexMarketplaceAddOutput(added.stdout);
  if (parsedAdd === null) {
    return {
      confirmed: true,
      failedMarketplace: spec.name,
      failedExitCode: added.exitCode,
      failedStderr: "codex plugin marketplace add --json returned invalid JSON",
      timedOutMarketplace: null,
      outputTruncated: false,
      nameMismatch: null,
      envOverrideUnavailable: false,
    };
  }
  if (parsedAdd.marketplaceName !== spec.name) {
    return {
      confirmed: true,
      failedMarketplace: spec.name,
      failedExitCode: added.exitCode,
      failedStderr: "",
      timedOutMarketplace: null,
      outputTruncated: false,
      nameMismatch: {
        declaredName: spec.name,
        registeredName: parsedAdd.marketplaceName,
        source: spec.source,
      },
      envOverrideUnavailable: false,
    };
  }
  return null;
}

export async function applyCodexMarketplacesStep<
  Effect extends string,
>(params: {
  readonly profile: Profile;
  readonly specs: readonly CodexMarketplaceSpec[];
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly results: CodexMarketplaceInstallResult[];
  readonly timeoutMilliseconds?: number;
}): Promise<CodexMarketplacesStepOutcome> {
  const { specs } = params;
  const codexPath = codexMarketplacesEnabledForProfile(params.profile)
    ? resolveExecutable("codex")
    : null;
  if (codexPath === null) {
    for (const spec of specs) {
      params.results.push({
        name: spec.name,
        source: spec.source,
        status: "skipped",
        changed: false,
      });
    }
    return settledCodexMarketplacesOutcome;
  }

  const codexExecutable = params.validatePath(codexPath);
  const listedRun = await runInspectProgram(params.programs, codexExecutable, [
    "plugin",
    "marketplace",
    "list",
    "--json",
  ]);
  const listFailure = failedMarketplaceOutcome(
    "list",
    listedRun,
    params.signal.aborted,
  );
  if (listFailure !== null) return listFailure;

  const listed = parseCodexMarketplaceOutput(listedRun.stdout);
  if (listed === null) {
    return {
      confirmed: true,
      failedMarketplace: "list",
      failedExitCode: listedRun.exitCode,
      failedStderr:
        "codex plugin marketplace list --json returned invalid JSON or duplicate marketplace names",
      timedOutMarketplace: null,
      outputTruncated: false,
      nameMismatch: null,
      envOverrideUnavailable: false,
    };
  }

  for (const spec of specs) {
    if (listed.has(spec.name)) {
      params.results.push({
        name: spec.name,
        source: spec.source,
        status: "present",
        changed: false,
      });
      continue;
    }
    const addFailure = await addSingleCodexMarketplace({
      spec,
      codexExecutable,
      programs: params.programs,
      recorded: params.recorded,
      validatePath: params.validatePath,
      signal: params.signal,
      ...(params.timeoutMilliseconds === undefined
        ? {}
        : { timeoutMilliseconds: params.timeoutMilliseconds }),
    });
    if (addFailure !== null) return addFailure;
    params.results.push({
      name: spec.name,
      source: spec.source,
      status: "added",
      changed: true,
    });
  }
  return settledCodexMarketplacesOutcome;
}

export function codexMarketplacesStopped(
  outcome: CodexMarketplacesStepOutcome,
): boolean {
  return !outcome.confirmed || outcome.failedMarketplace !== null;
}

function inspectFailure(
  kind: CodexMarketplaceInspectFailure["kind"],
  ran: ProgramResult,
  reason: string,
): CodexMarketplaceInspectResult {
  return {
    ok: false,
    failure: {
      kind,
      exitCode: ran.exitCode,
      stderr: ran.stderr.trim(),
      reason,
    },
  };
}

export async function inspectCodexMarketplaces(params: {
  readonly profile: Profile;
  readonly specs: readonly CodexMarketplaceSpec[];
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<CodexMarketplaceInspectResult> {
  const { specs } = params;
  const codexPath = codexMarketplacesEnabledForProfile(params.profile)
    ? resolveExecutable("codex")
    : null;
  if (codexPath === null) {
    return {
      ok: true,
      marketplaces: specs.map((spec) => ({
        name: spec.name,
        expectedSource: spec.source,
        actualSource: null,
        status: "skipped",
      })),
    };
  }

  const ran = await runInspectProgram(
    params.programs,
    params.validatePath(codexPath),
    ["plugin", "marketplace", "list", "--json"],
  );
  if (ran.outputTruncated) {
    return inspectFailure(
      "truncated",
      ran,
      "codex plugin marketplace list --json output was truncated",
    );
  }
  if (!isConfirmedProgramResult(ran, false)) {
    return inspectFailure(
      "unconfirmed",
      ran,
      "codex plugin marketplace list --json did not finish cleanly",
    );
  }
  if (ran.exitCode !== 0) {
    return inspectFailure(
      "exit-nonzero",
      ran,
      "codex plugin marketplace list --json failed",
    );
  }
  const listed = parseCodexMarketplaceOutput(ran.stdout);
  if (listed === null) {
    return inspectFailure(
      "invalid-output",
      ran,
      "codex plugin marketplace list --json returned invalid JSON or duplicate marketplace names",
    );
  }

  return {
    ok: true,
    marketplaces: specs.map((spec) => {
      if (!listed.has(spec.name)) {
        return {
          name: spec.name,
          expectedSource: spec.source,
          actualSource: null,
          status: "missing",
        };
      }
      const actualSource = listed.get(spec.name) ?? null;
      return {
        name: spec.name,
        expectedSource: spec.source,
        actualSource,
        status: actualSource === spec.source ? "in-place" : "different",
      };
    }),
  };
}

function formatStderrSuffix(stderr: string): string {
  return stderr.length === 0 ? "" : ` stderr: ${stderr}`;
}

function formatExitDetail(exitCode: number | null): string {
  return exitCode === null ? "no exit code" : `exit ${String(exitCode)}`;
}

export function formatCodexMarketplacesFailure(
  profile: Profile,
  outcome: CodexMarketplacesStepOutcome,
): string | null {
  if (outcome.failedMarketplace === null) return null;
  if (outcome.nameMismatch !== null) {
    const { declaredName, registeredName, source } = outcome.nameMismatch;
    return `Install step codex-marketplaces failed for ${profile} (declared ${declaredName} for ${source}, but Codex registered ${registeredName}). Repair: set the name in config/codex-marketplaces.json to ${registeredName}, or run codex plugin marketplace remove ${registeredName}, then setup install.`;
  }
  if (outcome.envOverrideUnavailable) {
    return `Install step codex-marketplaces failed for ${profile} (${outcome.failedMarketplace}: ${outcome.failedStderr}). ${missingEnvRepair}`;
  }
  if (outcome.outputTruncated) {
    return `Install step codex-marketplaces failed for ${profile} (${outcome.failedMarketplace}: output truncated, ${formatExitDetail(outcome.failedExitCode)}).${formatStderrSuffix(outcome.failedStderr)} ${truncatedFailureRepair}`;
  }
  return `Install step codex-marketplaces failed for ${profile} (${outcome.failedMarketplace}: ${formatExitDetail(outcome.failedExitCode)}).${formatStderrSuffix(outcome.failedStderr)} ${addFailureRepair}`;
}

export function formatCodexMarketplacesTimeout(
  profile: Profile,
  outcome: CodexMarketplacesStepOutcome,
): string | null {
  if (outcome.timedOutMarketplace === null) return null;
  return `Install step codex-marketplaces timed out for ${profile} (${outcome.timedOutMarketplace}: ${formatExitDetail(outcome.failedExitCode)}).${formatStderrSuffix(outcome.failedStderr)} ${addFailureRepair}`;
}

export function formatCodexMarketplacesInspectFailure(
  profile: Profile,
  failure: CodexMarketplaceInspectFailure,
): string {
  return `Setup check could not inspect Codex marketplaces for ${profile} (${failure.reason}; ${formatExitDetail(failure.exitCode)}).${formatStderrSuffix(failure.stderr)} ${inspectFailureRepair}`;
}

export function formatCodexMarketplacesSourceDriftRepair(
  marketplaces: readonly CodexMarketplaceCheckResult[],
): string {
  const removeCommands = marketplaces
    .filter((item) => item.status === "different")
    .map((item) => `codex plugin marketplace remove ${item.name}`);
  if (removeCommands.length === 0) return "Run setup install";
  return `Run ${removeCommands.join("; ")}, then setup install`;
}
