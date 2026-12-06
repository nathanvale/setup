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

type CodexMarketplaceSpec = {
  readonly name: string;
  readonly source: string;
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

export const settledCodexMarketplacesOutcome: CodexMarketplacesStepOutcome = {
  confirmed: true,
  failedMarketplace: null,
  failedExitCode: null,
  failedStderr: "",
  timedOutMarketplace: null,
};

function parseMarketplaceSpecEntry(item: unknown): CodexMarketplaceSpec {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    throw new Error("Codex marketplace entry must be an object.");
  }
  const name: unknown = Reflect.get(item, "name");
  const source: unknown = Reflect.get(item, "source");
  if (
    typeof name !== "string" ||
    name.trim().length === 0 ||
    typeof source !== "string" ||
    source.trim().length === 0
  ) {
    throw new Error(
      "Codex marketplace entry requires non-empty name and source.",
    );
  }
  return { name, source };
}

function parseCodexMarketplaceManifest(
  raw: unknown,
): readonly CodexMarketplaceSpec[] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("Codex marketplaces manifest must be a JSON object.");
  }
  const entries: unknown = Reflect.get(raw, "marketplaces");
  if (!Array.isArray(entries)) {
    throw new Error(
      "Codex marketplaces manifest must contain a marketplaces array.",
    );
  }
  const seen = new Set<string>();
  const specs: CodexMarketplaceSpec[] = [];
  for (const item of entries) {
    const spec = parseMarketplaceSpecEntry(item);
    if (seen.has(spec.name)) {
      throw new Error(`Duplicate Codex marketplace name: ${spec.name}.`);
    }
    seen.add(spec.name);
    specs.push(spec);
  }
  return specs;
}

function loadCodexMarketplaceSpecs(
  repoRoot: string,
): readonly CodexMarketplaceSpec[] {
  const manifestPath = join(repoRoot, "config", "codex-marketplaces.json");
  const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  return parseCodexMarketplaceManifest(parsed);
}

function parseListedSource(entry: object): string | null | undefined {
  const rawSource: unknown = Reflect.get(entry, "marketplaceSource");
  if (rawSource === undefined || rawSource === null) return null;
  if (typeof rawSource !== "object" || Array.isArray(rawSource)) {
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
  if (confirmed && ran.exitCode === 0) return null;
  return {
    confirmed,
    failedMarketplace: name,
    failedExitCode: ran.exitCode,
    failedStderr: ran.stderr.trim(),
    timedOutMarketplace: programTimedOut(ran) ? name : null,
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
  readonly repoRoot: string;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
  readonly results: CodexMarketplaceInstallResult[];
  readonly timeoutMilliseconds?: number;
}): Promise<CodexMarketplacesStepOutcome> {
  const specs = loadCodexMarketplaceSpecs(params.repoRoot);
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
        "codex plugin marketplace list --json returned invalid JSON",
      timedOutMarketplace: null,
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

export async function inspectCodexMarketplaces(params: {
  readonly profile: Profile;
  readonly repoRoot: string;
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<readonly CodexMarketplaceCheckResult[]> {
  const specs = loadCodexMarketplaceSpecs(params.repoRoot);
  const codexPath = codexMarketplacesEnabledForProfile(params.profile)
    ? resolveExecutable("codex")
    : null;
  if (codexPath === null) {
    return specs.map((spec) => ({
      name: spec.name,
      expectedSource: spec.source,
      actualSource: null,
      status: "skipped",
    }));
  }

  const ran = await runInspectProgram(
    params.programs,
    params.validatePath(codexPath),
    ["plugin", "marketplace", "list", "--json"],
  );
  const listed =
    ran.exitCode === 0 ? parseCodexMarketplaceOutput(ran.stdout) : null;
  if (listed === null) {
    return specs.map((spec) => ({
      name: spec.name,
      expectedSource: spec.source,
      actualSource: null,
      status: "different",
    }));
  }

  return specs.map((spec) => {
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
  return `Install step codex-marketplaces failed for ${profile} (${outcome.failedMarketplace}: ${formatExitDetail(outcome.failedExitCode)}).${formatStderrSuffix(outcome.failedStderr)}`;
}

export function formatCodexMarketplacesTimeout(
  profile: Profile,
  outcome: CodexMarketplacesStepOutcome,
): string | null {
  if (outcome.timedOutMarketplace === null) return null;
  return `Install step codex-marketplaces timed out for ${profile} (${outcome.timedOutMarketplace}: ${formatExitDetail(outcome.failedExitCode)}).${formatStderrSuffix(outcome.failedStderr)}`;
}
