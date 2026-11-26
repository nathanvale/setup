export type ScanFindingKind =
  | "link"
  | "inventory-link"
  | "mentions"
  | "unresolved-source"
  | "path-entry"
  | "crontab"
  | "route-unresolved"
  | "route-old-checkout"
  | "unreadable";

export type ScanFinding = {
  readonly kind: ScanFindingKind;
  readonly path: string;
  readonly location: string | null;
};

export type ScanLogEntry = {
  readonly date: string;
  readonly clean: boolean;
  readonly findings: readonly ScanFinding[];
};

export type ArchiveGateEvaluation = {
  readonly passed: boolean;
  readonly today: string;
  readonly windowDays: readonly string[];
  readonly missingDays: readonly string[];
  readonly redDays: readonly string[];
  readonly reason: string | null;
};

export type RouteIssue = {
  readonly kind: "route-unresolved" | "route-old-checkout" | "unreadable";
  readonly file: string;
  readonly route: string;
  readonly line: number;
};

export const archiveGateOption = {
  name: "--archive-gate",
  aliases: [],
  summary:
    "Require this scan and every logged scan across the seven Australia/Melbourne days ending today to be clean.",
  required: false,
  repeatable: false,
  value: null,
} as const;

export const oldCheckoutRelativeDirs = [
  "code/dotfiles",
  "code/dotfiles-graveyard",
] as const;

export const secretPathPattern =
  /(^|\/)(\.env[^/]*|\.ssh|\.gnupg|id_[^/]*|op|hosts\.yml|gcloud|[^/]*\.(keychain(-db)?|pem|key|p12|pfx|keystore|kdbx))(\/|$)/;

const melbourneTimeZone = "Australia/Melbourne";
const calendarDayPattern = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isSecretPath(pathValue: string): boolean {
  return secretPathPattern.test(pathValue);
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripTrailingSlashes(pathValue: string): string {
  return pathValue.length > 1 ? pathValue.replace(/\/+$/, "") : pathValue;
}

export function buildOldCheckoutNeedle(
  home: string,
  extraRoots: readonly string[],
): RegExp {
  const cleanHome = stripTrailingSlashes(home);
  const needles = new Set<string>();
  for (const rel of oldCheckoutRelativeDirs) {
    needles.add(`${cleanHome}/${rel}`);
    needles.add(`~/${rel}`);
    needles.add(`$HOME/${rel}`);
    needles.add(`\${HOME}/${rel}`);
    needles.add(`\${userHome}/${rel}`);
    needles.add(`"$HOME"/${rel}`);
  }
  for (const root of extraRoots) {
    const cleanRoot = stripTrailingSlashes(root);
    if (cleanRoot.length > 0) needles.add(cleanRoot);
  }
  const ordered = [...needles].sort(
    (left, right) => right.length - left.length,
  );
  const alternation = ordered.map(escapeRegExp).join("|");
  return new RegExp(`(${alternation})(?=$|[/\\\\"'\\s:;,\\)\\]}>\\\\<])`);
}

export function isPathInsideRoots(
  candidate: string,
  roots: readonly string[],
): boolean {
  const normalized = stripTrailingSlashes(candidate);
  for (const root of roots) {
    const cleanRoot = stripTrailingSlashes(root);
    if (normalized === cleanRoot || normalized.startsWith(`${cleanRoot}/`)) {
      return true;
    }
  }
  return false;
}

export function extractBacktickedHomeRoutes(
  content: string,
): readonly { readonly route: string; readonly line: number }[] {
  const results: { readonly route: string; readonly line: number }[] = [];
  const seen = new Set<string>();
  const lines = content.split("\n");
  const routePattern = /`((?:\$HOME|~)\/[^`#\s]+)(?:#[^`\s]*)?`/g;
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index] ?? "";
    for (const match of lineText.matchAll(routePattern)) {
      const route = match[1];
      if (route !== undefined && !seen.has(route)) {
        seen.add(route);
        results.push({ route, line: index + 1 });
      }
    }
  }
  return results;
}

export function melbourneCalendarDay(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: melbourneTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  let year = "";
  let month = "";
  let day = "";
  for (const part of parts) {
    if (part.type === "year") year = part.value;
    if (part.type === "month") month = part.value;
    if (part.type === "day") day = part.value;
  }
  return `${year}-${month}-${day}`;
}

function sevenDayWindowEnding(today: string): readonly string[] {
  const match = calendarDayPattern.exec(today);
  if (match === null) {
    throw new Error(`Invalid calendar day: ${today}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const days: string[] = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const shifted = new Date(Date.UTC(year, month - 1, day - offset));
    const y = String(shifted.getUTCFullYear()).padStart(4, "0");
    const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
    const d = String(shifted.getUTCDate()).padStart(2, "0");
    days.push(`${y}-${m}-${d}`);
  }
  return days;
}

function parseScanLogLine(line: string): ScanLogEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const date: unknown = Reflect.get(parsed, "date");
  const clean: unknown = Reflect.get(parsed, "clean");
  if (
    typeof date !== "string" ||
    !calendarDayPattern.test(date) ||
    typeof clean !== "boolean"
  ) {
    return null;
  }
  return { date, clean, findings: [] };
}

export function parseScanLog(
  content: string,
):
  | { readonly ok: true; readonly entries: readonly ScanLogEntry[] }
  | { readonly ok: false } {
  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const entries: ScanLogEntry[] = [];
  for (const line of lines) {
    const entry = parseScanLogLine(line);
    if (entry === null) return { ok: false };
    entries.push(entry);
  }
  return { ok: true, entries };
}

export function evaluateArchiveGate(
  entries: readonly ScanLogEntry[],
  today: string,
  currentClean: boolean,
): ArchiveGateEvaluation {
  const windowDays = sevenDayWindowEnding(today);
  const windowSet = new Set<string>(windowDays);
  const seenDays = new Set<string>();
  const redDaySet = new Set<string>();

  for (const entry of entries) {
    if (!windowSet.has(entry.date)) continue;
    seenDays.add(entry.date);
    if (!entry.clean) {
      redDaySet.add(entry.date);
    }
  }
  if (!currentClean) {
    redDaySet.add(today);
  }

  const missingDays = windowDays.filter((day) => !seenDays.has(day));
  const redDays = windowDays.filter((day) => redDaySet.has(day));

  if (!currentClean) {
    return {
      passed: false,
      today,
      windowDays,
      missingDays,
      redDays,
      reason: "current-scan-red",
    };
  }
  if (missingDays.length > 0) {
    return {
      passed: false,
      today,
      windowDays,
      missingDays,
      redDays,
      reason: "missing-days",
    };
  }
  if (redDays.length > 0) {
    return {
      passed: false,
      today,
      windowDays,
      missingDays,
      redDays,
      reason: "red-days",
    };
  }
  return {
    passed: true,
    today,
    windowDays,
    missingDays: [],
    redDays: [],
    reason: null,
  };
}

export function parseMigrationConfig(raw: unknown): {
  readonly routeFiles: readonly string[];
} {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("migration.json must be a JSON object.");
  }
  const routeFilesRaw: unknown = Reflect.get(raw, "routeFiles");
  if (!Array.isArray(routeFilesRaw)) {
    throw new Error("migration.json must contain a routeFiles array.");
  }
  const routeFiles: string[] = [];
  for (const item of routeFilesRaw) {
    if (typeof item !== "string" || item.length === 0) {
      throw new Error("migration.json routeFiles entries must be strings.");
    }
    routeFiles.push(item);
  }
  return { routeFiles };
}

function collectObjectKeyPaths(
  record: object,
  prefix: string,
  needle: RegExp,
  matches: string[],
): void {
  for (const key of Object.keys(record)) {
    const child: unknown = Reflect.get(record, key);
    const nextPrefix = prefix.length > 0 ? `${prefix}.${key}` : key;
    if (needle.test(key)) matches.push(nextPrefix);
    collectMatchingJsonKeyPaths(child, nextPrefix, needle, matches);
  }
}

function collectMatchingJsonKeyPaths(
  value: unknown,
  prefix: string,
  needle: RegExp,
  matches: string[],
): void {
  if (typeof value === "string") {
    if (needle.test(value)) matches.push(prefix.length > 0 ? prefix : "(root)");
    return;
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const nextPrefix = `${prefix}[${String(index)}]`;
      collectMatchingJsonKeyPaths(value[index], nextPrefix, needle, matches);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    collectObjectKeyPaths(value, prefix, needle, matches);
  }
}

function collectLiveProjectMentions(
  projectsValue: unknown,
  oldRoots: readonly string[],
  needle: RegExp,
  matches: string[],
): void {
  if (
    typeof projectsValue !== "object" ||
    projectsValue === null ||
    Array.isArray(projectsValue)
  ) {
    return;
  }
  for (const projectKey of Object.keys(projectsValue)) {
    if (isPathInsideRoots(projectKey, oldRoots)) continue;
    const projectValue: unknown = Reflect.get(projectsValue, projectKey);
    collectMatchingJsonKeyPaths(
      projectValue,
      `projects.${projectKey}`,
      needle,
      matches,
    );
  }
}

export function findClaudeJsonMentions(
  parsed: unknown,
  oldRoots: readonly string[],
  needle: RegExp,
): readonly string[] {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return [];
  }
  const matches: string[] = [];
  for (const key of Object.keys(parsed)) {
    if (key === "githubRepoPaths") continue;
    const value: unknown = Reflect.get(parsed, key);
    if (key === "projects") {
      collectLiveProjectMentions(value, oldRoots, needle, matches);
      continue;
    }
    collectMatchingJsonKeyPaths(value, key, needle, matches);
  }
  return [...new Set(matches)];
}

export function extractLedgerDestination(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed.length === 0) return null;
  if (!trimmed.startsWith("{")) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== "object" || parsed === null) return null;
    const destination: unknown = Reflect.get(parsed, "destination");
    if (typeof destination === "string" && destination.length > 0) {
      return destination;
    }
    const dest: unknown = Reflect.get(parsed, "dest");
    if (typeof dest === "string" && dest.length > 0) return dest;
  } catch {
    return null;
  }
  return null;
}

export function deduplicateFindings(
  findings: readonly ScanFinding[],
): readonly ScanFinding[] {
  const seen = new Set<string>();
  const unique: ScanFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.kind}\0${finding.path}\0${finding.location ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(finding);
  }
  return unique;
}
