import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import type { Profile } from "../install/rules.ts";
import {
  applyOldCheckoutCodexMarketplaceGate,
  type CodexMarketplaceCheckResult,
  type CodexMarketplaceInspectFailure,
  type CodexMarketplaceInstallResult,
  type CodexMarketplacesStepOutcome,
  codexMarketplaceGateRepair,
  failedMarketplaceOutcome,
  formatCodexMarketplacesGateMessage,
  inspectOldCheckoutCodexMarketplaceGate,
  inspectProgramFailure,
} from "./codex-marketplace-gate.ts";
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
  type PathValidator,
  resolveEnvCommand,
  resolveExecutable,
  runDomainProgram,
  runInspectProgram,
} from "./programs.ts";

export {
  type CodexMarketplaceCheckResult,
  type CodexMarketplaceInstallResult,
  type CodexMarketplacesStepOutcome,
  type CodexMarketplaceSpec,
  codexMarketplaceGateRepair,
  formatCodexMarketplaceManifestError,
  formatCodexMarketplacesGateMessage,
  loadCodexMarketplaceSpecs,
  parseCodexMarketplaceOutput,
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
const removeFailureRepair =
  "Repair: inspect the Codex error or run codex plugin marketplace remove personal, then run setup install.";
const missingEnvRepair = "Repair: put env on PATH, then run setup install.";
const truncatedFailureRepair =
  "Repair: reduce codex plugin marketplace output or inspect codex plugin marketplace list --json, then run setup install.";
const inspectFailureRepair =
  "Repair: run codex plugin marketplace list --json to inspect the Codex error, fix Codex, then run setup check again.";
const pluginListInspectFailureRepair =
  "Repair: run codex plugin list --json -m personal to inspect the Codex error, fix Codex, then run setup check again.";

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
  readonly home: string;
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
  const retireFailure = await applyOldCheckoutCodexMarketplaceGate({
    home: params.home,
    listed,
    codexExecutable,
    programs: params.programs,
    recorded: params.recorded,
    signal: params.signal,
    results: params.results,
    ...(params.timeoutMilliseconds === undefined
      ? {}
      : { timeoutMilliseconds: params.timeoutMilliseconds }),
  });
  return retireFailure ?? settledCodexMarketplacesOutcome;
}

export function codexMarketplacesStopped(
  outcome: CodexMarketplacesStepOutcome,
): boolean {
  return !outcome.confirmed || outcome.failedMarketplace !== null;
}

export async function inspectCodexMarketplaces(params: {
  readonly profile: Profile;
  readonly home: string;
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

  const codexExecutable = params.validatePath(codexPath);
  const commandLabel = "codex plugin marketplace list --json";
  const ran = await runInspectProgram(params.programs, codexExecutable, [
    "plugin",
    "marketplace",
    "list",
    "--json",
  ]);
  const runFailure = inspectProgramFailure(ran, commandLabel);
  if (runFailure !== null) {
    return { ok: false, failure: runFailure };
  }
  const listed = parseCodexMarketplaceOutput(ran.stdout);
  if (listed === null) {
    return {
      ok: false,
      failure: {
        kind: "invalid-output",
        exitCode: ran.exitCode,
        stderr: ran.stderr.trim(),
        reason: `${commandLabel} returned invalid JSON or duplicate marketplace names`,
      },
    };
  }

  const marketplaces: CodexMarketplaceCheckResult[] = specs.map((spec) => {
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
  });

  const personalInspect = await inspectOldCheckoutCodexMarketplaceGate({
    home: params.home,
    listed,
    codexExecutable,
    programs: params.programs,
  });
  if (!personalInspect.ok) {
    return { ok: false, failure: personalInspect.failure };
  }
  if (personalInspect.entry !== null) {
    marketplaces.push(personalInspect.entry);
  }
  return { ok: true, marketplaces };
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
  const repair =
    outcome.failedMarketplace === "personal"
      ? removeFailureRepair
      : addFailureRepair;
  return `Install step codex-marketplaces failed for ${profile} (${outcome.failedMarketplace}: ${formatExitDetail(outcome.failedExitCode)}).${formatStderrSuffix(outcome.failedStderr)} ${repair}`;
}

export function formatCodexMarketplacesTimeout(
  profile: Profile,
  outcome: CodexMarketplacesStepOutcome,
): string | null {
  if (outcome.timedOutMarketplace === null) return null;
  const repair =
    outcome.timedOutMarketplace === "personal"
      ? removeFailureRepair
      : addFailureRepair;
  return `Install step codex-marketplaces timed out for ${profile} (${outcome.timedOutMarketplace}: ${formatExitDetail(outcome.failedExitCode)}).${formatStderrSuffix(outcome.failedStderr)} ${repair}`;
}

export function formatCodexMarketplacesInspectFailure(
  profile: Profile,
  failure: CodexMarketplaceInspectFailure,
): string {
  const repair = failure.reason.startsWith("codex plugin list")
    ? pluginListInspectFailureRepair
    : inspectFailureRepair;
  return `Setup check could not inspect Codex marketplaces for ${profile} (${failure.reason}; ${formatExitDetail(failure.exitCode)}).${formatStderrSuffix(failure.stderr)} ${repair}`;
}

function isCodexMarketplaceCheckItemOk(
  item: CodexMarketplaceCheckResult,
): boolean {
  return (
    item.status === "in-place" ||
    item.status === "skipped" ||
    item.status === "retire-blocked"
  );
}

export function codexMarketplacesCheckOk(
  codexMarketplaces: readonly CodexMarketplaceCheckResult[],
): boolean {
  return codexMarketplaces.every(isCodexMarketplaceCheckItemOk);
}

export function formatDriftedCodexMarketplaces(
  codexMarketplaces: readonly CodexMarketplaceCheckResult[],
): string {
  const drifted = codexMarketplaces.filter(
    (item) => !isCodexMarketplaceCheckItemOk(item),
  );
  if (drifted.length === 0) return "";
  return ` Drifted Codex marketplace(s): ${drifted
    .map((item) => `${item.name} (${item.status})`)
    .join(", ")}.`;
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
