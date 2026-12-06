import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  expandHomePath,
  type OwnedHookSpec,
  type OwnedKeyFileSpec,
  type Profile,
} from "../install/rules.ts";
import {
  type CodexHookTrustReadFailure,
  type ParsedHookStateEntry,
  readCodexHookConfig,
} from "./codex-hook-config.ts";
import { isPlainObject } from "./owned-key-doc.ts";

type CodexHookTrustStatus = "trusted" | "untrusted" | "skipped";

type CodexHookTrustReason = "absent" | "stale-hash" | "disabled" | "malformed";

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

type CodexHookTrustInspectResult =
  | { readonly ok: true; readonly hooks: readonly CodexHookTrustCheckResult[] }
  | { readonly ok: false; readonly failure: CodexHookTrustReadFailure };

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

type LocatedHookResult =
  | { readonly kind: "ok"; readonly hook: LocatedHook }
  | {
      readonly kind: "malformed";
      readonly groupIndex: number;
      readonly hookIndex: number;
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

function asPlainObject(value: unknown): object | null {
  return isPlainObject(value) && typeof value === "object" && value !== null
    ? value
    : null;
}

function readCodexHooksJson(hooksJsonPath: string): object | null {
  try {
    return asPlainObject(JSON.parse(readFileSync(hooksJsonPath, "utf8")));
  } catch {
    return null;
  }
}

function readOptionalStringField(
  entry: object,
  key: string,
  fallback: string,
): string | null {
  if (!Object.hasOwn(entry, key)) return fallback;
  const value: unknown = Reflect.get(entry, key);
  if (value === undefined) return fallback;
  return typeof value === "string" ? value : null;
}

function readOptionalNumberField(
  entry: object,
  key: string,
  fallback: number,
): number | null {
  if (!Object.hasOwn(entry, key)) return fallback;
  const value: unknown = Reflect.get(entry, key);
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readOptionalBooleanField(
  entry: object,
  key: string,
  fallback: boolean,
): boolean | null {
  if (!Object.hasOwn(entry, key)) return fallback;
  const value: unknown = Reflect.get(entry, key);
  if (value === undefined) return fallback;
  return typeof value === "boolean" ? value : null;
}

function readOptionalStatusMessage(
  entry: object,
): { readonly ok: true; readonly value?: string } | { readonly ok: false } {
  if (!Object.hasOwn(entry, "statusMessage")) return { ok: true };
  const value: unknown = Reflect.get(entry, "statusMessage");
  if (value === undefined) return { ok: true };
  return typeof value === "string" ? { ok: true, value } : { ok: false };
}

function readLocatedHookEntry(
  entry: object,
  groupIndex: number,
  hookIndex: number,
  groupMatcher: string | undefined,
  command: string,
): LocatedHookResult {
  const type = readOptionalStringField(entry, "type", "command");
  const timeout = readOptionalNumberField(entry, "timeout", 600);
  const isAsync = readOptionalBooleanField(entry, "async", false);
  const statusMessage = readOptionalStatusMessage(entry);
  if (
    type === null ||
    timeout === null ||
    isAsync === null ||
    !statusMessage.ok
  ) {
    return { kind: "malformed", groupIndex, hookIndex };
  }
  return {
    kind: "ok",
    hook: {
      groupIndex,
      hookIndex,
      ...(groupMatcher === undefined ? {} : { matcher: groupMatcher }),
      command,
      type,
      timeout,
      async: isAsync,
      ...(statusMessage.value === undefined
        ? {}
        : { statusMessage: statusMessage.value }),
    },
  };
}

function locateHookInGroup(
  group: unknown,
  groupIndex: number,
  hook: OwnedHookSpec,
): LocatedHookResult | null {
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

function locateHookInDoc(
  doc: object,
  hook: OwnedHookSpec,
): LocatedHookResult | null {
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
  if (located.kind === "malformed") {
    const key = `${hooksJsonPath}:${codexEventLabel(hook.event)}:${String(located.groupIndex)}:${String(located.hookIndex)}`;
    const entry = state.get(key);
    return {
      event: hook.event,
      command: hook.command,
      key,
      expectedHash: null,
      actualHash: entry?.trustedHash ?? null,
      enabled: entry?.enabled ?? null,
      status: "untrusted",
      reason: "malformed",
    };
  }
  const found = located.hook;
  const key = `${hooksJsonPath}:${codexEventLabel(hook.event)}:${String(found.groupIndex)}:${String(found.hookIndex)}`;
  const expectedHash = computeCodexHookHash({
    event: hook.event,
    ...(found.matcher === undefined ? {} : { matcher: found.matcher }),
    command: found.command,
    type: found.type,
    timeout: found.timeout,
    async: found.async,
    ...(found.statusMessage === undefined
      ? {}
      : { statusMessage: found.statusMessage }),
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
  readonly codexSpec: OwnedKeyFileSpec | null;
}): CodexHookTrustInspectResult {
  if (params.codexSpec === null) return { ok: true, hooks: [] };
  const hooksJsonPath = expandHomePath(params.codexSpec.file, params.home);
  const configTomlPath = join(dirname(hooksJsonPath), "config.toml");
  const configResult = readCodexHookConfig(configTomlPath, params.home);
  if (configResult.kind === "error") {
    return { ok: false, failure: configResult.failure };
  }
  if (configResult.kind === "missing") {
    return { ok: true, hooks: params.codexSpec.hooks.map(skippedHookResult) };
  }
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
