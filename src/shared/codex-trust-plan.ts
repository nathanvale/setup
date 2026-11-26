import type { OwnedKeyFileSpec } from "../install/rules.ts";
import type { CodexConfigEdit, CodexHookEntry } from "./codex-app-server.ts";
import { toCodexHookTrustKeyPath, toCodexKeyPath } from "./codex-app-server.ts";
import { verifyHookSourcePath } from "./codex-path-confinement.ts";
import type { PluginVerification, ReviewedPluginPins } from "./codex-verify.ts";
import {
  deepJsonEqual,
  getAtPointer,
  parseJsonPointer,
} from "./owned-key-doc.ts";

export type CodexHookCheckResult = {
  readonly key: string;
  readonly plugin: string | null;
  readonly trustStatus: string;
  readonly trusted: boolean;
  readonly reason?: string;
};

export type CodexHookInstallResult = {
  readonly key: string;
  readonly plugin: string | null;
  readonly status:
    | "trusted"
    | "unchanged"
    | "untrusted"
    | "untrusted-now"
    | "refused";
  readonly reason?: string;
};

export type CodexTrustExpectation = {
  readonly key: string;
  readonly expectedStatus: "trusted" | "untrusted";
};

type OwnedLeafKey = {
  readonly pointer: string;
  readonly tokens: readonly string[];
  readonly keyPath: string;
  readonly value: unknown;
};

function encodeJsonPointer(tokens: readonly string[]): string {
  return `/${tokens
    .map((token) => token.replaceAll("~", "~0").replaceAll("/", "~1"))
    .join("/")}`;
}

function collectLeafKeys(
  tokens: readonly string[],
  value: unknown,
  leaves: OwnedLeafKey[],
): void {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const entries = Object.entries(value);
    if (entries.length > 0) {
      for (const [key, nested] of entries) {
        collectLeafKeys([...tokens, key], nested, leaves);
      }
      return;
    }
  }
  leaves.push({
    pointer: encodeJsonPointer(tokens),
    tokens,
    keyPath: toCodexKeyPath(tokens),
    value,
  });
}

export function expandOwnedLeafKeys(
  spec: OwnedKeyFileSpec,
): readonly OwnedLeafKey[] {
  const leaves: OwnedLeafKey[] = [];
  for (const [pointer, expected] of Object.entries(spec.keys)) {
    const tokens = parseJsonPointer(pointer);
    if (tokens === null) continue;
    collectLeafKeys(tokens, expected, leaves);
  }
  return leaves;
}

export function matchReviewedPluginKey(
  hookKey: string,
  pins: ReviewedPluginPins,
): string | null {
  for (const pluginKey of Object.keys(pins)) {
    if (hookKey.startsWith(`${pluginKey}:`)) {
      return pluginKey;
    }
  }
  return null;
}

export function computeKeyDrift(
  config: object,
  spec: OwnedKeyFileSpec,
): {
  readonly driftedKeys: readonly string[];
  readonly edits: readonly CodexConfigEdit[];
} {
  const driftedKeys: string[] = [];
  const edits: CodexConfigEdit[] = [];
  for (const leaf of expandOwnedLeafKeys(spec)) {
    const found = getAtPointer(config, leaf.tokens);
    if (!found.found || !deepJsonEqual(found.value, leaf.value)) {
      driftedKeys.push(leaf.pointer);
      edits.push({
        keyPath: leaf.keyPath,
        value: leaf.value,
        mergeStrategy: "replace",
      });
    }
  }
  return { driftedKeys, edits };
}

export function evaluateHooksForCheck(
  hooks: readonly CodexHookEntry[],
  pins: ReviewedPluginPins,
  verifications: Map<string, PluginVerification>,
): readonly CodexHookCheckResult[] {
  return hooks.map((hook) => {
    const plugin = matchReviewedPluginKey(hook.key, pins);
    const trusted = hook.trustStatus === "trusted";
    if (plugin === null) {
      return {
        key: hook.key,
        plugin: null,
        trustStatus: hook.trustStatus,
        trusted,
        ...(trusted ? {} : { reason: `Hook is ${hook.trustStatus}.` }),
      };
    }
    const verified = verifications.get(plugin);
    if (verified !== undefined && !verified.ok) {
      return {
        key: hook.key,
        plugin,
        trustStatus: hook.trustStatus,
        trusted: false,
        reason: verified.reason,
      };
    }
    if (verified !== undefined && verified.ok) {
      const sourceCheck = verifyHookSourcePath({
        installedRealPath: verified.installedRealPath,
        installedPath: verified.installedPath,
        sourcePath: hook.sourcePath,
      });
      if (!sourceCheck.ok) {
        return {
          key: hook.key,
          plugin,
          trustStatus: hook.trustStatus,
          trusted: false,
          reason: sourceCheck.reason,
        };
      }
    }
    return {
      key: hook.key,
      plugin,
      trustStatus: hook.trustStatus,
      trusted,
      ...(trusted
        ? {}
        : { reason: `Reviewed plugin hook is ${hook.trustStatus}.` }),
    };
  });
}

type SingleHookInstallEvaluation = {
  readonly result: CodexHookInstallResult;
  readonly edit?: CodexConfigEdit;
  readonly expectation?: CodexTrustExpectation;
};

function evaluateRefusedReviewedHook(
  hook: CodexHookEntry,
  plugin: string,
  reason: string,
): SingleHookInstallEvaluation {
  if (hook.trustStatus === "untrusted") {
    return { result: { key: hook.key, plugin, status: "refused", reason } };
  }
  return {
    result: { key: hook.key, plugin, status: "untrusted-now", reason },
    edit: {
      keyPath: toCodexHookTrustKeyPath(hook.key),
      value: null,
      mergeStrategy: "replace",
    },
    expectation: { key: hook.key, expectedStatus: "untrusted" },
  };
}

function evaluateSingleHookForInstall(
  hook: CodexHookEntry,
  pins: ReviewedPluginPins,
  verifications: Map<string, PluginVerification>,
): SingleHookInstallEvaluation | null {
  const plugin = matchReviewedPluginKey(hook.key, pins);
  if (plugin === null) {
    return {
      result: {
        key: hook.key,
        plugin: null,
        status: hook.trustStatus === "trusted" ? "unchanged" : "untrusted",
      },
    };
  }
  const verified = verifications.get(plugin);
  if (verified === undefined || !verified.ok) {
    const reason =
      verified?.reason ?? "Installed plugin commit could not be verified.";
    return evaluateRefusedReviewedHook(hook, plugin, reason);
  }
  const sourceCheck = verifyHookSourcePath({
    installedRealPath: verified.installedRealPath,
    installedPath: verified.installedPath,
    sourcePath: hook.sourcePath,
  });
  if (!sourceCheck.ok) {
    return evaluateRefusedReviewedHook(hook, plugin, sourceCheck.reason);
  }
  if (hook.trustStatus === "trusted") {
    return { result: { key: hook.key, plugin, status: "unchanged" } };
  }
  if (hook.trustStatus === "untrusted" || hook.trustStatus === "modified") {
    return {
      result: { key: hook.key, plugin, status: "trusted" },
      edit: {
        keyPath: toCodexHookTrustKeyPath(hook.key),
        value: hook.currentHash,
        mergeStrategy: "replace",
      },
      expectation: { key: hook.key, expectedStatus: "trusted" },
    };
  }
  return null;
}

export function evaluateHooksForInstall(
  hooks: readonly CodexHookEntry[],
  pins: ReviewedPluginPins,
  verifications: Map<string, PluginVerification>,
): {
  readonly hookResults: readonly CodexHookInstallResult[];
  readonly trustEdits: readonly CodexConfigEdit[];
  readonly trustExpectations: readonly CodexTrustExpectation[];
} {
  const hookResults: CodexHookInstallResult[] = [];
  const trustEdits: CodexConfigEdit[] = [];
  const trustExpectations: CodexTrustExpectation[] = [];
  for (const hook of hooks) {
    const evaluated = evaluateSingleHookForInstall(hook, pins, verifications);
    if (evaluated === null) continue;
    hookResults.push(evaluated.result);
    if (evaluated.edit !== undefined) trustEdits.push(evaluated.edit);
    if (evaluated.expectation !== undefined) {
      trustExpectations.push(evaluated.expectation);
    }
  }
  return { hookResults, trustEdits, trustExpectations };
}

export function mergeHookInstallResults(
  initialResults: readonly CodexHookInstallResult[],
  postEnableResults: readonly CodexHookInstallResult[],
  postEnableTrustKeys: ReadonlySet<string>,
): readonly CodexHookInstallResult[] {
  const initialByKey = new Map(
    initialResults.map((entry) => [entry.key, entry]),
  );
  const merged: CodexHookInstallResult[] = [];
  const seen = new Set<string>();
  for (const entry of postEnableResults) {
    seen.add(entry.key);
    const earlier = initialByKey.get(entry.key);
    merged.push(
      earlier !== undefined && !postEnableTrustKeys.has(entry.key)
        ? earlier
        : entry,
    );
  }
  for (const entry of initialResults) {
    if (!seen.has(entry.key)) merged.push(entry);
  }
  return merged;
}

export function mergeTrustExpectations(
  first: readonly CodexTrustExpectation[],
  second: readonly CodexTrustExpectation[],
): readonly CodexTrustExpectation[] {
  const byKey = new Map<string, CodexTrustExpectation>();
  for (const item of first) byKey.set(item.key, item);
  for (const item of second) byKey.set(item.key, item);
  return [...byKey.values()];
}

export function verifyReadBackOwnedKeys(
  config: object,
  spec: OwnedKeyFileSpec,
): string | null {
  for (const leaf of expandOwnedLeafKeys(spec)) {
    const found = getAtPointer(config, leaf.tokens);
    if (!found.found || !deepJsonEqual(found.value, leaf.value)) {
      return `Codex read-back did not confirm key ${leaf.keyPath} (${leaf.pointer}).`;
    }
  }
  return null;
}

export function verifyReadBackTrustExpectations(
  hooks: readonly CodexHookEntry[],
  expectations: readonly CodexTrustExpectation[],
): string | null {
  for (const expectation of expectations) {
    const hook = hooks.find((entry) => entry.key === expectation.key);
    const matches =
      expectation.expectedStatus === "trusted"
        ? hook !== undefined && hook.trustStatus === "trusted"
        : hook === undefined || hook.trustStatus === "untrusted";
    if (!matches) {
      return `Codex read-back did not confirm ${toCodexHookTrustKeyPath(expectation.key)} (expected ${expectation.expectedStatus}, actual ${hook?.trustStatus ?? "missing"}).`;
    }
  }
  return null;
}
