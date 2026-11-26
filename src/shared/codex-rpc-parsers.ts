import type {
  CodexHookEntry,
  CodexMarketplaceEntry,
  CodexMarketplaceListResult,
} from "./codex-app-server.ts";
import { isPlainObject } from "./owned-key-doc.ts";

function asObject(value: unknown): object | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : null;
}

function parseSingleCodexHook(item: unknown): CodexHookEntry | null {
  if (typeof item !== "object" || item === null || Array.isArray(item)) {
    return null;
  }
  const key: unknown = Reflect.get(item, "key");
  const sourcePath: unknown = Reflect.get(item, "sourcePath");
  const enabled: unknown = Reflect.get(item, "enabled");
  const currentHash: unknown = Reflect.get(item, "currentHash");
  const trustStatus: unknown = Reflect.get(item, "trustStatus");
  if (
    typeof key !== "string" ||
    typeof sourcePath !== "string" ||
    typeof currentHash !== "string" ||
    typeof trustStatus !== "string"
  ) {
    return null;
  }
  return {
    key,
    sourcePath,
    enabled: enabled === true,
    currentHash,
    trustStatus,
  };
}

function collectEntryErrors(rawErrors: unknown, problems: string[]): void {
  if (!Array.isArray(rawErrors)) return;
  for (const entry of rawErrors) {
    if (typeof entry !== "object" || entry === null) continue;
    const message: unknown = Reflect.get(entry, "message");
    if (typeof message === "string" && message.length > 0) {
      problems.push(message);
    }
  }
}

function collectHooksFromEntry(
  entry: unknown,
  hooks: CodexHookEntry[],
  problems: string[],
): void {
  if (typeof entry !== "object" || entry === null) return;
  const rawHooks: unknown = Reflect.get(entry, "hooks");
  if (Array.isArray(rawHooks)) {
    for (const item of rawHooks) {
      const parsed = parseSingleCodexHook(item);
      if (parsed !== null) hooks.push(parsed);
    }
  }
  collectEntryErrors(Reflect.get(entry, "errors"), problems);
}

export function parseCodexHooksList(
  raw: unknown,
):
  | { readonly ok: true; readonly hooks: readonly CodexHookEntry[] }
  | { readonly ok: false; readonly error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {
      ok: false,
      error: "codex app-server hooks/list returned non-object.",
    };
  }
  const data: unknown = Reflect.get(raw, "data");
  if (!Array.isArray(data)) {
    return {
      ok: false,
      error: "codex app-server hooks/list missing data array.",
    };
  }
  const hooks: CodexHookEntry[] = [];
  const problems: string[] = [];
  for (const entry of data) {
    collectHooksFromEntry(entry, hooks, problems);
  }
  if (hooks.length === 0 && problems.length > 0) {
    return {
      ok: false,
      error: `Codex could not load its hooks: ${problems.join("; ")}`,
    };
  }
  return { ok: true, hooks };
}

export function extractConfigObject(raw: unknown): object | null {
  const obj = asObject(raw);
  if (obj === null) return null;
  const nested: unknown = Object.hasOwn(obj, "config")
    ? Reflect.get(obj, "config")
    : undefined;
  return asObject(nested) ?? obj;
}

export function parseCodexMarketplaceList(
  raw: unknown,
): CodexMarketplaceListResult {
  const obj = asObject(raw);
  if (obj === null) {
    return {
      ok: false,
      error: "codex app-server plugin/list returned non-object.",
    };
  }
  const rawMarketplaces: unknown = Reflect.get(obj, "marketplaces");
  if (!Array.isArray(rawMarketplaces)) {
    return {
      ok: false,
      error: "codex app-server plugin/list missing marketplaces array.",
    };
  }
  const marketplaces: CodexMarketplaceEntry[] = [];
  for (const item of rawMarketplaces) {
    const entry = asObject(item);
    if (entry === null) continue;
    const name: unknown = Reflect.get(entry, "name");
    const path: unknown = Reflect.get(entry, "path");
    if (
      typeof name === "string" &&
      name.length > 0 &&
      typeof path === "string" &&
      path.length > 0
    ) {
      marketplaces.push({ name, path });
    }
  }
  return { ok: true, marketplaces };
}

export function extractPluginSource(raw: unknown): object | null {
  const obj = asObject(raw);
  if (obj === null) return null;
  const plugin = asObject(
    Object.hasOwn(obj, "plugin") ? Reflect.get(obj, "plugin") : undefined,
  );
  if (plugin === null) return null;
  const summary = asObject(
    Object.hasOwn(plugin, "summary")
      ? Reflect.get(plugin, "summary")
      : undefined,
  );
  if (summary === null) return null;
  const source = asObject(
    Object.hasOwn(summary, "source")
      ? Reflect.get(summary, "source")
      : undefined,
  );
  return source !== null && isPlainObject(source) ? source : null;
}

export function extractInstalledPluginPath(raw: unknown): string | undefined {
  const obj = asObject(raw);
  if (obj === null) return undefined;
  const plugin = asObject(
    Object.hasOwn(obj, "plugin") ? Reflect.get(obj, "plugin") : undefined,
  );
  for (const container of plugin !== null ? [obj, plugin] : [obj]) {
    for (const key of ["installedPath", "installPath", "cachePath"]) {
      if (!Object.hasOwn(container, key)) continue;
      const value: unknown = Reflect.get(container, key);
      if (typeof value === "string" && value.length > 0) return value;
    }
  }
  return undefined;
}
