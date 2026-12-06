import { readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ProgramResult,
  ProgramsCapability,
  RecordedEffect,
} from "agent-cli-kernel";
import type { Profile } from "../install/rules.ts";
import type { PathValidator } from "./programs.ts";
import {
  isConfirmedProgramResult,
  programTimedOut,
  resolveExecutable,
  runDomainProgram,
  runInspectProgram,
} from "./programs.ts";

export type CodexMarketplaceSpec = {
  readonly name: string;
  readonly source: string;
};

type CodexMarketplaceLoadResult =
  | { readonly ok: true; readonly specs: readonly CodexMarketplaceSpec[] }
  | {
      readonly ok: false;
      readonly filePath: string;
      readonly reason: string;
    };

type CodexMarketplaceInstallStatus = "added" | "present" | "skipped";

export type CodexMarketplaceInstallResult = {
  readonly name: string;
  readonly source: string;
  readonly status: CodexMarketplaceInstallStatus;
  readonly changed: boolean;
};

export type CodexMarketplacesStepOutcome = {
  readonly confirmed: boolean;
  readonly failedMarketplace: string | null;
  readonly failedExitCode: number | null;
  readonly failedStderr: string;
  readonly timedOutMarketplace: string | null;
  readonly outputTruncated: boolean;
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
};

const manifestRelativePath = "config/codex-marketplaces.json";
const addFailureRepair =
  "Repair: fix the reported Codex, network or GitHub authentication error, then run setup install.";
const truncatedFailureRepair =
  "Repair: reduce codex plugin marketplace output or inspect codex plugin marketplace list --json, then run setup install.";
const inspectFailureRepair =
  "Repair: run codex plugin marketplace list --json to inspect the Codex error, fix Codex, then run setup check again.";

function parseMarketplaceSpecEntry(
  item: unknown,
):
  | { readonly ok: true; readonly spec: CodexMarketplaceSpec }
  | { readonly ok: false; readonly reason: string } {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return { ok: false, reason: "entry must be an object" };
  }
  const name: unknown = Reflect.get(item, "name");
  const source: unknown = Reflect.get(item, "source");
  if (
    typeof name !== "string" ||
    name.trim().length === 0 ||
    typeof source !== "string" ||
    source.trim().length === 0
  ) {
    return { ok: false, reason: "entry requires non-empty name and source" };
  }
  if (name !== name.trim() || source !== source.trim()) {
    return {
      ok: false,
      reason: "entry name and source must not have surrounding whitespace",
    };
  }
  return { ok: true, spec: { name, source } };
}

function manifestError(reason: string): CodexMarketplaceLoadResult {
  return { ok: false, filePath: manifestRelativePath, reason };
}

function parseCodexMarketplaceManifest(
  raw: unknown,
): CodexMarketplaceLoadResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return manifestError("manifest must be a JSON object");
  }
  const entries: unknown = Reflect.get(raw, "marketplaces");
  if (!Array.isArray(entries)) {
    return manifestError("manifest must contain a marketplaces array");
  }
  const seen = new Set<string>();
  const specs: CodexMarketplaceSpec[] = [];
  for (const item of entries) {
    const parsedEntry = parseMarketplaceSpecEntry(item);
    if (!parsedEntry.ok) return manifestError(parsedEntry.reason);
    if (seen.has(parsedEntry.spec.name)) {
      return manifestError(
        `duplicate marketplace name: ${parsedEntry.spec.name}`,
      );
    }
    seen.add(parsedEntry.spec.name);
    specs.push(parsedEntry.spec);
  }
  return { ok: true, specs };
}

export function loadCodexMarketplaceSpecs(
  repoRoot: string,
): CodexMarketplaceLoadResult {
  const manifestPath = join(repoRoot, "config", "codex-marketplaces.json");
  let text: string;
  try {
    text = readFileSync(manifestPath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return manifestError(`could not read file (${detail})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return manifestError(`invalid JSON (${detail})`);
  }
  return parseCodexMarketplaceManifest(parsed);
}

export function formatCodexMarketplaceManifestError(
  error: { readonly filePath: string; readonly reason: string },
  commandName: "install" | "check",
): string {
  return `Refused: ${error.filePath} is invalid (${error.reason}). Repair: fix ${error.filePath}, then run setup ${commandName} again.`;
}

function parseListedSource(entry: object): string | null | undefined {
  const rawSource: unknown = Reflect.get(entry, "marketplaceSource");
  if (rawSource === undefined || rawSource === null) return null;
  if (typeof rawSource !== "object" || Array.isArray(rawSource)) {
    return undefined;
  }
  const sourceType: unknown = Reflect.get(rawSource, "sourceType");
  if (
    sourceType !== undefined &&
    sourceType !== null &&
    typeof sourceType !== "string"
  ) {
    return undefined;
  }
  const source: unknown = Reflect.get(rawSource, "source");
  if (source === undefined || source === null) return null;
  return typeof source === "string" ? source : undefined;
}

export function parseCodexMarketplaceOutput(
  stdout: string,
): ReadonlyMap<string, string | null> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const entries: unknown = Reflect.get(parsed, "marketplaces");
  if (!Array.isArray(entries)) return null;
  const listed = new Map<string, string | null>();
  for (const item of entries) {
    const entry: unknown = item;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return null;
    }
    const name: unknown = Reflect.get(entry, "name");
    if (typeof name !== "string" || name.length === 0) return null;
    if (listed.has(name)) return null;
    const source = parseListedSource(entry);
    if (source === undefined) return null;
    listed.set(name, source);
  }
  return listed;
}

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
    const added = await runDomainProgram(
      params.programs,
      params.recorded,
      codexExecutable,
      ["plugin", "marketplace", "add", spec.source],
      undefined,
      params.validatePath,
      params.timeoutMilliseconds,
    );
    const addFailure = failedMarketplaceOutcome(
      spec.name,
      added,
      params.signal.aborted,
    );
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
