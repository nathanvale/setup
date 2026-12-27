import { readFileSync } from "node:fs";
import { join } from "node:path";

export type MergeCheckVerdict =
  | { readonly decision: "allow" }
  | {
      readonly decision: "refuse";
      readonly cause: string;
      readonly repair: string;
    };

export const MERGE_PR_REPAIR =
  "use `tools/merge-pr.sh REPO NUMBER WHY` with Nathan's quoted words";

export const MISTAKE_GUARD_LIMIT =
  "This hook guards against mistakes, not against an agent that sets out to cheat.";

export const UNSENT_MERGE_WORDS_CAUSE =
  "refused: the command holds merge words (a `pr merge`, a merge mutation name or a `/pulls/<n>/merge` path) beside a program that could send them to GitHub, so a merge could not be ruled out.";

export const UNSENT_MERGE_WORDS_REPAIR =
  "if no merge was meant, write the merge words differently (quote them, or split the text from the program that could send it); use `tools/merge-pr.sh REPO NUMBER WHY` with Nathan's quoted words only if a merge was meant";

export const INLINE_QUERY_REPAIR = "pass the query inline";

export const MERGE_MUTATION_PATTERN =
  /\b(?:mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest)\b/;

const PULL_NUMBER_SEGMENT =
  "(?:\\d+|\\$[A-Za-z_][A-Za-z0-9_]*|\\$\\{[^}]+\\}|\\{\\})";

export const REST_MERGE_PATH_PATTERN = new RegExp(
  `^/?repos/[^/]+/[^/]+/pulls/${PULL_NUMBER_SEGMENT}/merge$`,
  "i",
);

export const GITHUB_API_REST_MERGE_URL_PATTERN = new RegExp(
  `api\\.github\\.com/[^\\s"'?]*/pulls/${PULL_NUMBER_SEGMENT}/merge(?:[/?#]|$)`,
  "i",
);

export const GITHUB_API_GRAPHQL_URL_PATTERN =
  /api\.github\.com\/graphql(?:[/?#]|$)/i;

const REFUSED_CONNECTOR_SUFFIXES = [
  "MergePullRequest",
  "EnablePullRequestAutoMerge",
  "merge_pull_request",
  "enable_pull_request_auto_merge",
  "set_auto_merge",
] as const;

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDisablingAutoMergeInput(
  toolInput: Record<string, unknown> | undefined,
): boolean {
  if (!toolInput) return false;
  if (toolInput.enabled === false) return true;
  if (toolInput.enable === false) return true;
  if (toolInput.auto_merge === false) return true;
  if (toolInput.autoMerge === false) return true;
  if (toolInput.disable === true) return true;
  if (
    typeof toolInput.action === "string" &&
    toolInput.action.toLowerCase() === "disable"
  ) {
    return true;
  }
  if (typeof toolInput.state === "string") {
    const state = toolInput.state.toLowerCase();
    if (state === "off" || state === "disabled") return true;
  }
  return false;
}

export function checkConnectorTool(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
): MergeCheckVerdict {
  const matchedSuffix = REFUSED_CONNECTOR_SUFFIXES.find((suffix) =>
    toolName.endsWith(suffix),
  );
  if (matchedSuffix === undefined) {
    return { decision: "allow" };
  }
  if (
    matchedSuffix === "set_auto_merge" &&
    isDisablingAutoMergeInput(toolInput)
  ) {
    return { decision: "allow" };
  }
  return {
    decision: "refuse",
    cause: `refused: connector tool ${toolName} cannot merge a pull request directly.`,
    repair: MERGE_PR_REPAIR,
  };
}

export interface StandingPermissionEntry {
  readonly repository: string;
  readonly fromMs: number;
  readonly untilMs: number;
  readonly source: string;
}

export type StandingPermissionResult =
  | { readonly status: "allowed"; readonly entry: StandingPermissionEntry }
  | { readonly status: "none" }
  | {
      readonly status: "malformed";
      readonly path: string;
      readonly detail: string;
    };

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseStandingPermissionEntry(
  raw: unknown,
): StandingPermissionEntry | null {
  if (!isPlainRecord(raw)) return null;
  if (typeof raw.repository !== "string" || raw.repository.trim().length === 0) {
    return null;
  }
  if (typeof raw.source !== "string" || raw.source.trim().length === 0) {
    return null;
  }
  const fromMs = parseIsoTimestamp(raw.from);
  if (fromMs === null) return null;

  let untilMs = Number.POSITIVE_INFINITY;
  if (raw.until !== undefined) {
    const parsedUntil = parseIsoTimestamp(raw.until);
    if (parsedUntil === null || parsedUntil < fromMs) return null;
    untilMs = parsedUntil;
  }

  return {
    repository: raw.repository.trim(),
    fromMs,
    untilMs,
    source: raw.source,
  };
}

export function resolveStandingPermissionPath(
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const override = env.MERGE_SAFETY_PERMISSIONS?.trim();
  if (override && override.length > 0) return override;
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim();
  if (xdgConfigHome && xdgConfigHome.length > 0) {
    return join(xdgConfigHome, "merge-safety", "standing-permission.json");
  }
  const home = env.HOME?.trim();
  if (home && home.length > 0) {
    return join(home, ".config", "merge-safety", "standing-permission.json");
  }
  return null;
}

export function checkStandingPermission(params: {
  readonly repository: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now: () => Date;
}): StandingPermissionResult {
  const permissionPath = resolveStandingPermissionPath(params.env);
  if (permissionPath === null) return { status: "none" };

  let rawText: string;
  try {
    rawText = readFileSync(permissionPath, "utf8");
  } catch (error) {
    const code: unknown = Reflect.get(Object(error), "code");
    if (code === "ENOENT") return { status: "none" };
    return {
      status: "malformed",
      path: permissionPath,
      detail: `standing permission file at ${permissionPath} could not be read`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      status: "malformed",
      path: permissionPath,
      detail: `standing permission file at ${permissionPath} is malformed JSON`,
    };
  }

  if (!Array.isArray(parsed)) {
    return {
      status: "malformed",
      path: permissionPath,
      detail: `standing permission file at ${permissionPath} must be a JSON array`,
    };
  }

  const entries: StandingPermissionEntry[] = [];
  for (const item of parsed) {
    const entry = parseStandingPermissionEntry(item);
    if (entry === null) {
      return {
        status: "malformed",
      path: permissionPath,
        detail: `standing permission file at ${permissionPath} has a malformed entry`,
      };
    }
    entries.push(entry);
  }

  const nowMs = params.now().getTime();
  for (const entry of entries) {
    if (
      entry.repository === params.repository &&
      nowMs >= entry.fromMs &&
      nowMs <= entry.untilMs
    ) {
      return { status: "allowed", entry };
    }
  }

  return { status: "none" };
}
