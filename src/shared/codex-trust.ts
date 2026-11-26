import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import type {
  CheckItemStatus,
  OwnedKeyFileSpec,
  Profile,
} from "../install/rules.ts";
import type { CodexConfigEdit, CodexHookEntry } from "./codex-app-server.ts";
import {
  readCodexAppServerState,
  toCodexHookTrustKeyPath,
  toCodexKeyPath,
  writeCodexAppServerConfig,
} from "./codex-app-server.ts";
import type { PluginVerification, ReviewedPluginPins } from "./codex-verify.ts";
import {
  codexConfigManifestSource,
  findLinkedCodexDestination,
  loadCodexConfigSpec,
  loadReviewedPlugins,
  resolveCodexHome,
  verifyReviewedPlugin,
} from "./codex-verify.ts";
import {
  deepJsonEqual,
  getAtPointer,
  parseJsonPointer,
} from "./owned-key-doc.ts";
import type { PathValidator } from "./programs.ts";
import { resolveExecutable } from "./programs.ts";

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
  readonly status: "trusted" | "unchanged" | "untrusted" | "refused";
  readonly reason?: string;
};

export type CodexCheckResult = {
  readonly status: CheckItemStatus | "skipped";
  readonly destination: string;
  readonly source: string;
  readonly driftedKeys: readonly string[];
  readonly hooks: readonly CodexHookCheckResult[];
  readonly error?: string;
};

export type CodexInstallResult = {
  readonly ok: boolean;
  readonly confirmed: boolean;
  readonly status: "updated" | "unchanged" | "skipped" | "failed";
  readonly destination: string;
  readonly source: string;
  readonly changed: boolean;
  readonly hooks: readonly CodexHookInstallResult[];
  readonly error?: string;
};

function matchReviewedPluginKey(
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

function matchesOwnedConfigValue(actual: unknown, expected: unknown): boolean {
  if (
    typeof expected === "object" &&
    expected !== null &&
    !Array.isArray(expected)
  ) {
    if (
      typeof actual !== "object" ||
      actual === null ||
      Array.isArray(actual)
    ) {
      return false;
    }
    return Object.entries(expected).every(
      ([key, value]) =>
        Object.hasOwn(actual, key) &&
        matchesOwnedConfigValue(Reflect.get(actual, key), value),
    );
  }
  return deepJsonEqual(actual, expected);
}

function computeKeyDrift(
  config: object,
  spec: OwnedKeyFileSpec,
): {
  readonly driftedKeys: readonly string[];
  readonly edits: readonly CodexConfigEdit[];
} {
  const driftedKeys: string[] = [];
  const edits: CodexConfigEdit[] = [];
  for (const [pointer, expected] of Object.entries(spec.keys)) {
    const tokens = parseJsonPointer(pointer);
    if (tokens === null) continue;
    const found = getAtPointer(config, tokens);
    if (!found.found || !matchesOwnedConfigValue(found.value, expected)) {
      driftedKeys.push(pointer);
      edits.push({
        keyPath: toCodexKeyPath(tokens),
        value: expected,
        mergeStrategy: "replace",
      });
    }
  }
  return { driftedKeys, edits };
}

async function verifyMatchedPlugins(params: {
  readonly hooks: readonly CodexHookEntry[];
  readonly pins: ReviewedPluginPins;
  readonly programs: ProgramsCapability;
  readonly codexPath: string;
  readonly codexHome: string;
  readonly validatePath: PathValidator;
}): Promise<Map<string, PluginVerification>> {
  const verifications = new Map<string, PluginVerification>();
  for (const hook of params.hooks) {
    const pluginKey = matchReviewedPluginKey(hook.key, params.pins);
    if (pluginKey === null || verifications.has(pluginKey)) continue;
    const expectedCommit = params.pins[pluginKey];
    if (expectedCommit === undefined) continue;
    verifications.set(
      pluginKey,
      await verifyReviewedPlugin({
        programs: params.programs,
        codexPath: params.codexPath,
        codexHome: params.codexHome,
        pluginKey,
        expectedCommit,
        validatePath: params.validatePath,
      }),
    );
  }
  return verifications;
}

function evaluateHooksForCheck(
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

function evaluateHooksForInstall(
  hooks: readonly CodexHookEntry[],
  pins: ReviewedPluginPins,
  verifications: Map<string, PluginVerification>,
): {
  readonly hookResults: readonly CodexHookInstallResult[];
  readonly trustEdits: readonly CodexConfigEdit[];
} {
  const hookResults: CodexHookInstallResult[] = [];
  const trustEdits: CodexConfigEdit[] = [];
  for (const hook of hooks) {
    const plugin = matchReviewedPluginKey(hook.key, pins);
    if (plugin === null) {
      hookResults.push({
        key: hook.key,
        plugin: null,
        status: hook.trustStatus === "trusted" ? "unchanged" : "untrusted",
      });
      continue;
    }
    const verified = verifications.get(plugin);
    if (verified === undefined || !verified.ok) {
      hookResults.push({
        key: hook.key,
        plugin,
        status: "refused",
        reason:
          verified?.reason ?? "Installed plugin commit could not be verified.",
      });
      continue;
    }
    if (hook.trustStatus === "trusted") {
      hookResults.push({ key: hook.key, plugin, status: "unchanged" });
      continue;
    }
    if (hook.trustStatus === "untrusted" || hook.trustStatus === "modified") {
      trustEdits.push({
        keyPath: toCodexHookTrustKeyPath(hook.key),
        value: hook.currentHash,
        mergeStrategy: "replace",
      });
      hookResults.push({ key: hook.key, plugin, status: "trusted" });
    }
  }
  return { hookResults, trustEdits };
}

function makeSkippedCheckResult(
  destination: string,
  source: string,
): CodexCheckResult {
  return {
    status: "skipped",
    destination,
    source,
    driftedKeys: [],
    hooks: [],
  };
}

export async function inspectCodexState(params: {
  readonly profile: Profile;
  readonly repoRoot: string;
  readonly home: string;
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<CodexCheckResult> {
  const loadedSpec = loadCodexConfigSpec(params.repoRoot, params.profile);
  if (!loadedSpec.ok) {
    return {
      status: "different",
      destination: "~/.codex/config.toml",
      source: codexConfigManifestSource,
      driftedKeys: [],
      hooks: [],
      error: loadedSpec.errors.map((e) => e.reason).join("; "),
    };
  }
  const spec = loadedSpec.spec;
  if (spec === null) {
    return makeSkippedCheckResult(
      "~/.codex/config.toml",
      codexConfigManifestSource,
    );
  }
  if (findLinkedCodexDestination(spec, params.home).length > 0) {
    return {
      status: "linked",
      destination: spec.file,
      source: spec.source,
      driftedKeys: [],
      hooks: [],
    };
  }
  const codexPath = resolveExecutable("codex");
  if (codexPath === null) {
    return makeSkippedCheckResult(spec.file, spec.source);
  }
  const loadedPins = loadReviewedPlugins(params.repoRoot, params.profile);
  if (!loadedPins.ok) {
    return {
      status: "different",
      destination: spec.file,
      source: spec.source,
      driftedKeys: [],
      hooks: [],
      error: loadedPins.errors.map((e) => e.reason).join("; "),
    };
  }
  const codexHome = resolveCodexHome(params.home);
  const read = await readCodexAppServerState({
    programs: params.programs,
    codexPath,
    codexHome,
    validatePath: params.validatePath,
  });
  if (!read.ok) {
    return {
      status: "different",
      destination: spec.file,
      source: spec.source,
      driftedKeys: Object.keys(spec.keys),
      hooks: [],
      error: read.error,
    };
  }
  const { driftedKeys } = computeKeyDrift(read.config, spec);
  const verifications = await verifyMatchedPlugins({
    hooks: read.hooks,
    pins: loadedPins.pins,
    programs: params.programs,
    codexPath,
    codexHome,
    validatePath: params.validatePath,
  });
  const hooks = evaluateHooksForCheck(
    read.hooks,
    loadedPins.pins,
    verifications,
  );
  const hasUntrustedHooks = hooks.some((hook) => !hook.trusted);
  const status: CheckItemStatus =
    driftedKeys.length === 0 && !hasUntrustedHooks ? "in-place" : "different";
  return {
    status,
    destination: spec.file,
    source: spec.source,
    driftedKeys,
    hooks,
  };
}

export function initialSkippedCodexResult(): CodexInstallResult {
  return makeSkippedInstallResult(
    "~/.codex/config.toml",
    codexConfigManifestSource,
  );
}

function makeSkippedInstallResult(
  destination: string,
  source: string,
): CodexInstallResult {
  return {
    ok: true,
    confirmed: true,
    status: "skipped",
    destination,
    source,
    changed: false,
    hooks: [],
  };
}

export async function applyCodexStep<Effect extends string>(params: {
  readonly spec: OwnedKeyFileSpec | null;
  readonly pins: ReviewedPluginPins;
  readonly home: string;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
}): Promise<CodexInstallResult> {
  if (params.spec === null) {
    return makeSkippedInstallResult(
      "~/.codex/config.toml",
      codexConfigManifestSource,
    );
  }
  const linked = findLinkedCodexDestination(params.spec, params.home);
  if (linked.length > 0) {
    throw new Error(
      `Refused to write Codex config through link: ${linked[0]?.linkedPath ?? params.spec.file}`,
    );
  }
  const codexPath = resolveExecutable("codex");
  if (codexPath === null) {
    return makeSkippedInstallResult(params.spec.file, params.spec.source);
  }
  const codexHome = resolveCodexHome(params.home);
  const read = await readCodexAppServerState({
    programs: params.programs,
    codexPath,
    codexHome,
    validatePath: params.validatePath,
  });
  if (!read.ok) {
    return {
      ok: false,
      confirmed: true,
      status: "failed",
      destination: params.spec.file,
      source: params.spec.source,
      changed: false,
      hooks: [],
      error: read.error,
    };
  }
  const { edits: keyEdits } = computeKeyDrift(read.config, params.spec);
  const verifications = await verifyMatchedPlugins({
    hooks: read.hooks,
    pins: params.pins,
    programs: params.programs,
    codexPath,
    codexHome,
    validatePath: params.validatePath,
  });
  const { hookResults, trustEdits } = evaluateHooksForInstall(
    read.hooks,
    params.pins,
    verifications,
  );
  const allEdits = [...keyEdits, ...trustEdits];
  if (allEdits.length === 0) {
    return {
      ok: true,
      confirmed: true,
      status: "unchanged",
      destination: params.spec.file,
      source: params.spec.source,
      changed: false,
      hooks: hookResults,
    };
  }
  const write = await writeCodexAppServerConfig({
    programs: params.programs,
    recorded: params.recorded,
    codexPath,
    codexHome,
    edits: allEdits,
    validatePath: params.validatePath,
    signal: params.signal,
  });
  if (!write.ok) {
    return {
      ok: false,
      confirmed: write.confirmed,
      status: "failed",
      destination: params.spec.file,
      source: params.spec.source,
      changed: false,
      hooks: hookResults,
      error: write.error,
    };
  }
  return {
    ok: true,
    confirmed: true,
    status: "updated",
    destination: params.spec.file,
    source: params.spec.source,
    changed: true,
    hooks: hookResults,
  };
}
