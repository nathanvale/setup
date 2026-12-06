import { readFileSync } from "node:fs";
import { join } from "node:path";

export type CodexMarketplaceSpec = {
  readonly name: string;
  readonly source: string;
};

export type CodexMarketplaceEntry = {
  readonly sourceType: string | null;
  readonly source: string | null;
};

type CodexMarketplaceLoadResult =
  | { readonly ok: true; readonly specs: readonly CodexMarketplaceSpec[] }
  | {
      readonly ok: false;
      readonly filePath: string;
      readonly reason: string;
    };

type CodexMarketplaceAddOutput = {
  readonly marketplaceName: string;
  readonly installedRoot: string;
  readonly alreadyAdded: boolean;
};

type CodexMarketplaceRemoveOutput = {
  readonly marketplaceName: string;
  readonly installedRoot: null;
};

const manifestRelativePath = "config/codex-marketplaces.json";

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

function parseJsonObject(stdout: string): object | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed
    : null;
}

function readTrimmedNonEmptyString(entry: object, key: string): string | null {
  const value: unknown = Reflect.get(entry, key);
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value !== value.trim()
  ) {
    return null;
  }
  return value;
}

function parseListedSource(entry: object): CodexMarketplaceEntry | undefined {
  const rawSource: unknown = Reflect.get(entry, "marketplaceSource");
  if (rawSource === undefined || rawSource === null) {
    return { sourceType: null, source: null };
  }
  if (typeof rawSource !== "object" || Array.isArray(rawSource)) {
    return undefined;
  }
  const rawSourceType: unknown = Reflect.get(rawSource, "sourceType");
  let sourceType: string | null;
  if (rawSourceType === undefined || rawSourceType === null) {
    sourceType = null;
  } else if (typeof rawSourceType === "string") {
    sourceType = rawSourceType;
  } else {
    return undefined;
  }
  const rawSourceValue: unknown = Reflect.get(rawSource, "source");
  let source: string | null;
  if (rawSourceValue === undefined || rawSourceValue === null) {
    source = null;
  } else if (typeof rawSourceValue === "string") {
    source = rawSourceValue;
  } else {
    return undefined;
  }
  return { sourceType, source };
}

function parseListedMarketplaceEntry(
  item: unknown,
): { readonly name: string; readonly listed: CodexMarketplaceEntry } | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return null;
  }
  const name = readTrimmedNonEmptyString(item, "name");
  if (name === null) return null;
  const root: unknown = Reflect.get(item, "root");
  if (typeof root !== "string" || root.trim().length === 0) {
    return null;
  }
  const listed = parseListedSource(item);
  if (listed === undefined) return null;
  return { name, listed };
}

export function parseCodexMarketplaceOutput(
  stdout: string,
): ReadonlyMap<string, CodexMarketplaceEntry> | null {
  const parsed = parseJsonObject(stdout);
  if (parsed === null) return null;
  const entries: unknown = Reflect.get(parsed, "marketplaces");
  if (!Array.isArray(entries)) return null;
  const listed = new Map<string, CodexMarketplaceEntry>();
  for (const item of entries) {
    const parsedEntry = parseListedMarketplaceEntry(item);
    if (parsedEntry === null || listed.has(parsedEntry.name)) {
      return null;
    }
    listed.set(parsedEntry.name, parsedEntry.listed);
  }
  return listed;
}

export function parseCodexMarketplaceAddOutput(
  stdout: string,
): CodexMarketplaceAddOutput | null {
  const parsed = parseJsonObject(stdout);
  if (parsed === null) return null;
  const marketplaceName: unknown = Reflect.get(parsed, "marketplaceName");
  const installedRoot: unknown = Reflect.get(parsed, "installedRoot");
  const alreadyAdded: unknown = Reflect.get(parsed, "alreadyAdded");
  if (
    typeof marketplaceName !== "string" ||
    marketplaceName.trim().length === 0 ||
    typeof installedRoot !== "string" ||
    installedRoot.trim().length === 0 ||
    typeof alreadyAdded !== "boolean"
  ) {
    return null;
  }
  return { marketplaceName, installedRoot, alreadyAdded };
}

function parseInstalledPluginEntry(
  item: unknown,
): { readonly name: string; readonly enabled: boolean } | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return null;
  }
  const name = readTrimmedNonEmptyString(item, "name");
  if (name === null) return null;
  const enabled: unknown = Reflect.get(item, "enabled");
  if (typeof enabled !== "boolean") return null;
  const rawMarketplaceName: unknown = Reflect.get(item, "marketplaceName");
  if (
    rawMarketplaceName !== undefined &&
    readTrimmedNonEmptyString(item, "marketplaceName") === null
  ) {
    return null;
  }
  return { name, enabled };
}

export function parseCodexPluginOutput(
  stdout: string,
): readonly string[] | null {
  const parsed = parseJsonObject(stdout);
  if (parsed === null) return null;
  const installed: unknown = Reflect.get(parsed, "installed");
  if (!Array.isArray(installed)) return null;
  const seen = new Set<string>();
  const enabledPlugins: string[] = [];
  for (const item of installed) {
    const entry = parseInstalledPluginEntry(item);
    if (entry === null || seen.has(entry.name)) return null;
    seen.add(entry.name);
    if (entry.enabled) enabledPlugins.push(entry.name);
  }
  return enabledPlugins;
}

export function parseCodexMarketplaceGateOutput(
  stdout: string,
): CodexMarketplaceRemoveOutput | null {
  const parsed = parseJsonObject(stdout);
  if (parsed === null) return null;
  const marketplaceName = readTrimmedNonEmptyString(parsed, "marketplaceName");
  const installedRoot: unknown = Reflect.get(parsed, "installedRoot");
  if (marketplaceName === null || installedRoot !== null) {
    return null;
  }
  return { marketplaceName, installedRoot: null };
}
