import { lstatSync, readFileSync } from "node:fs";
import { isPlainObject } from "./owned-key-doc.ts";
import { findLinkedPathInHome } from "./pointers.ts";

export type CodexHookTrustReadFailure = {
  readonly kind:
    | "unreadable"
    | "linked"
    | "not-file"
    | "invalid-toml"
    | "invalid-structure";
  readonly filePath: string;
  readonly reason: string;
};

export type ParsedHookStateEntry = {
  readonly trustedHash: string | null;
  readonly enabled: boolean | null;
};

type ConfigTomlReadResult =
  | { readonly kind: "missing" }
  | {
      readonly kind: "ok";
      readonly state: ReadonlyMap<string, ParsedHookStateEntry>;
    }
  | { readonly kind: "error"; readonly failure: CodexHookTrustReadFailure };

function tomlError(
  kind: CodexHookTrustReadFailure["kind"],
  filePath: string,
  reason: string,
): ConfigTomlReadResult {
  return { kind: "error", failure: { kind, filePath, reason } };
}

function isMissingFileError(error: unknown): boolean {
  const code: unknown = Reflect.get(Object(error), "code");
  return code === "ENOENT" || code === "ENOTDIR";
}

function asPlainObject(value: unknown): object | null {
  return isPlainObject(value) && typeof value === "object" && value !== null
    ? value
    : null;
}

function parseSingleStateEntry(
  rawEntry: unknown,
  filePath: string,
  key: string,
):
  | { readonly ok: true; readonly entry: ParsedHookStateEntry }
  | { readonly ok: false; readonly failure: CodexHookTrustReadFailure } {
  const entryObj = asPlainObject(rawEntry);
  if (entryObj === null) {
    return {
      ok: false,
      failure: {
        kind: "invalid-structure",
        filePath,
        reason: `hooks.state entry ${key} must be a TOML table.`,
      },
    };
  }
  const rawHash: unknown = Object.hasOwn(entryObj, "trusted_hash")
    ? Reflect.get(entryObj, "trusted_hash")
    : undefined;
  if (rawHash !== undefined && typeof rawHash !== "string") {
    return {
      ok: false,
      failure: {
        kind: "invalid-structure",
        filePath,
        reason: `hooks.state entry ${key} has a non-string trusted_hash.`,
      },
    };
  }
  const rawEnabled: unknown = Object.hasOwn(entryObj, "enabled")
    ? Reflect.get(entryObj, "enabled")
    : undefined;
  if (rawEnabled !== undefined && typeof rawEnabled !== "boolean") {
    return {
      ok: false,
      failure: {
        kind: "invalid-structure",
        filePath,
        reason: `hooks.state entry ${key} has a non-boolean enabled flag.`,
      },
    };
  }
  return {
    ok: true,
    entry: { trustedHash: rawHash ?? null, enabled: rawEnabled ?? null },
  };
}

function parseHookStateTable(
  parsedRoot: unknown,
  filePath: string,
): ConfigTomlReadResult {
  const rootObj = asPlainObject(parsedRoot);
  if (rootObj === null) {
    return tomlError(
      "invalid-structure",
      filePath,
      "Codex config.toml root must be a TOML table.",
    );
  }
  const rawHooks: unknown = Object.hasOwn(rootObj, "hooks")
    ? Reflect.get(rootObj, "hooks")
    : undefined;
  if (rawHooks === undefined) return { kind: "ok", state: new Map() };
  const hooksObj = asPlainObject(rawHooks);
  if (hooksObj === null) {
    return tomlError(
      "invalid-structure",
      filePath,
      "Codex config.toml [hooks] must be a TOML table.",
    );
  }
  const rawState: unknown = Object.hasOwn(hooksObj, "state")
    ? Reflect.get(hooksObj, "state")
    : undefined;
  if (rawState === undefined) return { kind: "ok", state: new Map() };
  const stateObj = asPlainObject(rawState);
  if (stateObj === null) {
    return tomlError(
      "invalid-structure",
      filePath,
      "Codex config.toml [hooks.state] must be a TOML table.",
    );
  }
  const state = new Map<string, ParsedHookStateEntry>();
  for (const [key, rawEntry] of Object.entries(stateObj)) {
    const parsedEntry = parseSingleStateEntry(rawEntry, filePath, key);
    if (!parsedEntry.ok) return { kind: "error", failure: parsedEntry.failure };
    state.set(key, parsedEntry.entry);
  }
  return { kind: "ok", state };
}

export function readCodexHookConfig(
  configTomlPath: string,
  home: string,
): ConfigTomlReadResult {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(configTomlPath);
  } catch (error) {
    return isMissingFileError(error)
      ? { kind: "missing" }
      : tomlError(
          "unreadable",
          configTomlPath,
          "Could not inspect Codex config.toml.",
        );
  }
  if (stat.isSymbolicLink()) {
    return tomlError(
      "linked",
      configTomlPath,
      "Codex config.toml is a symlink.",
    );
  }
  if (findLinkedPathInHome(configTomlPath, home) !== null) {
    return tomlError(
      "linked",
      configTomlPath,
      "Codex config.toml or an ancestor directory is a symlink.",
    );
  }
  if (!stat.isFile()) {
    return tomlError(
      "not-file",
      configTomlPath,
      "Codex config.toml is not a regular file.",
    );
  }
  let raw: string;
  try {
    raw = readFileSync(configTomlPath, "utf8");
  } catch {
    return tomlError(
      "unreadable",
      configTomlPath,
      "Could not read Codex config.toml.",
    );
  }
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(raw);
  } catch {
    return tomlError(
      "invalid-toml",
      configTomlPath,
      "Codex config.toml is not valid TOML.",
    );
  }
  return parseHookStateTable(parsed, configTomlPath);
}
