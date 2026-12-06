import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type {
  OwnedHookSpec,
  OwnedKeyFileSpec,
  Profile,
} from "../install/rules.ts";
import { isPlainObject } from "./owned-key-doc.ts";
import { findLinkedPathInHome } from "./pointers.ts";

type CodexHookTrustStatus = "trusted" | "untrusted" | "skipped";

type CodexHookTrustReason = "absent" | "stale-hash" | "disabled";

export type CodexHookTrustCheckResult = {
  readonly event: string;
  readonly command: string;
  readonly key: string | null;
  readonly expectedHash: string | null;
  readonly actualHash: string | null;
  readonly enabled: boolean | null;
  readonly status: CodexHookTrustStatus;
  readonly reason: CodexHookTrustReason | null;
};

type CodexHookTrustReadFailure = {
  readonly kind:
    | "unreadable"
    | "linked"
    | "not-file"
    | "invalid-toml"
    | "invalid-structure";
  readonly filePath: string;
  readonly reason: string;
};

type CodexHookTrustInspectResult =
  | { readonly ok: true; readonly hooks: readonly CodexHookTrustCheckResult[] }
  | { readonly ok: false; readonly failure: CodexHookTrustReadFailure };

type ParsedHookStateEntry = {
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

type LocatedHook = {
  readonly groupIndex: number;
  readonly hookIndex: number;
  readonly matcher?: string;
  readonly command: string;
  readonly type: string;
  readonly timeout: number;
  readonly async: boolean;
  readonly statusMessage?: string;
};

export const codexHookTrustRepair =
  "Open codex, run /hooks and review the setup hooks";

const codexEventLabels: Readonly<Record<string, string>> = {
  PreToolUse: "pre_tool_use",
  SessionStart: "session_start",
  PostToolUse: "post_tool_use",
  PermissionRequest: "permission_request",
  UserPromptSubmit: "user_prompt_submit",
  Stop: "stop",
};

function codexEventLabel(event: string): string {
  return (
    codexEventLabels[event] ??
    event.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
  );
}

function computeCodexHookHash(input: {
  readonly event: string;
  readonly matcher?: string;
  readonly command: string;
  readonly type?: string;
  readonly timeout?: number;
  readonly async?: boolean;
  readonly statusMessage?: string;
}): string {
  const handler = {
    async: input.async ?? false,
    command: input.command,
    ...(input.statusMessage === undefined
      ? {}
      : { statusMessage: input.statusMessage }),
    timeout: input.timeout ?? 600,
    type: input.type ?? "command",
  };
  const payload =
    input.matcher === undefined
      ? { event_name: codexEventLabel(input.event), hooks: [handler] }
      : {
          event_name: codexEventLabel(input.event),
          hooks: [handler],
          matcher: input.matcher,
        };
  return `sha256:${createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex")}`;
}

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

function readCodexConfigToml(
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

function readCodexHooksJson(hooksJsonPath: string): object | null {
  try {
    return asPlainObject(JSON.parse(readFileSync(hooksJsonPath, "utf8")));
  } catch {
    return null;
  }
}

function readLocatedHookEntry(
  entry: object,
  groupIndex: number,
  hookIndex: number,
  groupMatcher: string | undefined,
  command: string,
): LocatedHook {
  const rawType: unknown = Reflect.get(entry, "type");
  const rawTimeout: unknown = Reflect.get(entry, "timeout");
  const rawAsync: unknown = Reflect.get(entry, "async");
  const rawStatusMessage: unknown = Reflect.get(entry, "statusMessage");
  return {
    groupIndex,
    hookIndex,
    ...(groupMatcher === undefined ? {} : { matcher: groupMatcher }),
    command,
    type: typeof rawType === "string" ? rawType : "command",
    timeout: typeof rawTimeout === "number" ? rawTimeout : 600,
    async: typeof rawAsync === "boolean" ? rawAsync : false,
    ...(typeof rawStatusMessage === "string"
      ? { statusMessage: rawStatusMessage }
      : {}),
  };
}

function locateHookInGroup(
  group: unknown,
  groupIndex: number,
  hook: OwnedHookSpec,
): LocatedHook | null {
  const groupObj = asPlainObject(group);
  if (groupObj === null) return null;
  const rawMatcher: unknown = Reflect.get(groupObj, "matcher");
  const groupMatcher = typeof rawMatcher === "string" ? rawMatcher : undefined;
  if (hook.matcher !== undefined && groupMatcher !== hook.matcher) return null;
  const entries: unknown = Reflect.get(groupObj, "hooks");
  if (!Array.isArray(entries)) return null;
  const entryList: readonly unknown[] = entries;
  for (let hookIndex = 0; hookIndex < entryList.length; hookIndex += 1) {
    const entryObj = asPlainObject(entryList[hookIndex]);
    if (
      entryObj !== null &&
      Reflect.get(entryObj, "command") === hook.command
    ) {
      return readLocatedHookEntry(
        entryObj,
        groupIndex,
        hookIndex,
        groupMatcher,
        hook.command,
      );
    }
  }
  return null;
}

function locateHookInDoc(doc: object, hook: OwnedHookSpec): LocatedHook | null {
  const hooksObj = asPlainObject(
    Object.hasOwn(doc, "hooks") ? Reflect.get(doc, "hooks") : undefined,
  );
  if (hooksObj === null) return null;
  const groups: unknown = Object.hasOwn(hooksObj, hook.event)
    ? Reflect.get(hooksObj, hook.event)
    : undefined;
  if (!Array.isArray(groups)) return null;
  const groupList: readonly unknown[] = groups;
  for (let groupIndex = 0; groupIndex < groupList.length; groupIndex += 1) {
    const found = locateHookInGroup(groupList[groupIndex], groupIndex, hook);
    if (found !== null) return found;
  }
  return null;
}

function skippedHookResult(hook: OwnedHookSpec): CodexHookTrustCheckResult {
  return {
    event: hook.event,
    command: hook.command,
    key: null,
    expectedHash: null,
    actualHash: null,
    enabled: null,
    status: "skipped",
    reason: null,
  };
}

function evaluateSingleHookTrust(
  hook: OwnedHookSpec,
  hooksDoc: object,
  hooksJsonPath: string,
  state: ReadonlyMap<string, ParsedHookStateEntry>,
): CodexHookTrustCheckResult {
  const located = locateHookInDoc(hooksDoc, hook);
  if (located === null) return skippedHookResult(hook);
  const key = `${hooksJsonPath}:${codexEventLabel(hook.event)}:${String(located.groupIndex)}:${String(located.hookIndex)}`;
  const expectedHash = computeCodexHookHash({
    event: hook.event,
    ...(located.matcher === undefined ? {} : { matcher: located.matcher }),
    command: located.command,
    type: located.type,
    timeout: located.timeout,
    async: located.async,
    ...(located.statusMessage === undefined
      ? {}
      : { statusMessage: located.statusMessage }),
  });
  const entry = state.get(key);
  const base = { event: hook.event, command: hook.command, key, expectedHash };
  if (entry === undefined || entry.trustedHash === null) {
    return {
      ...base,
      actualHash: null,
      enabled: entry?.enabled ?? null,
      status: "untrusted",
      reason: "absent",
    };
  }
  if (entry.trustedHash !== expectedHash) {
    return {
      ...base,
      actualHash: entry.trustedHash,
      enabled: entry.enabled,
      status: "untrusted",
      reason: "stale-hash",
    };
  }
  if (entry.enabled === false) {
    return {
      ...base,
      actualHash: entry.trustedHash,
      enabled: false,
      status: "untrusted",
      reason: "disabled",
    };
  }
  return {
    ...base,
    actualHash: entry.trustedHash,
    enabled: entry.enabled ?? true,
    status: "trusted",
    reason: null,
  };
}

export function inspectCodexHookTrust(params: {
  readonly home: string;
  readonly codexHome?: string;
  readonly codexSpec: OwnedKeyFileSpec | null;
}): CodexHookTrustInspectResult {
  if (params.codexSpec === null) return { ok: true, hooks: [] };
  const codexDir =
    params.codexHome !== undefined && isAbsolute(params.codexHome)
      ? params.codexHome
      : join(params.home, ".codex");
  const configResult = readCodexConfigToml(
    join(codexDir, "config.toml"),
    params.home,
  );
  if (configResult.kind === "error") {
    return { ok: false, failure: configResult.failure };
  }
  if (configResult.kind === "missing") {
    return { ok: true, hooks: params.codexSpec.hooks.map(skippedHookResult) };
  }
  const hooksJsonPath = join(codexDir, "hooks.json");
  const hooksDoc = readCodexHooksJson(hooksJsonPath);
  if (hooksDoc === null) {
    return { ok: true, hooks: params.codexSpec.hooks.map(skippedHookResult) };
  }
  return {
    ok: true,
    hooks: params.codexSpec.hooks.map((hook) =>
      evaluateSingleHookTrust(
        hook,
        hooksDoc,
        hooksJsonPath,
        configResult.state,
      ),
    ),
  };
}

export function formatUntrustedCodexHooks(
  hooks: readonly CodexHookTrustCheckResult[],
): string {
  const untrusted = hooks.filter((item) => item.status === "untrusted");
  if (untrusted.length === 0) return "";
  return ` Untrusted Codex hook(s): ${untrusted
    .map((item) => `${item.event} (${item.reason ?? "untrusted"})`)
    .join(", ")}.`;
}

export function formatCodexHookTrustReadFailure(
  profile: Profile,
  failure: CodexHookTrustReadFailure,
): string {
  return `Setup check could not read Codex hook trust for ${profile} (${failure.reason} at ${failure.filePath}). Repair: fix or restore ${failure.filePath} so it is a readable regular TOML file, then run setup check again.`;
}
