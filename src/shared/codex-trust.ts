import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import type {
  CheckItemStatus,
  OwnedKeyFileSpec,
  Profile,
} from "../install/rules.ts";
import type { CodexConfigEdit, CodexHookEntry } from "./codex-app-server.ts";
import {
  readCodexAppServerState,
  writeCodexAppServerConfig,
} from "./codex-app-server.ts";
import type {
  CodexHookCheckResult,
  CodexHookInstallResult,
  CodexTrustExpectation,
} from "./codex-trust-plan.ts";
import {
  computeKeyDrift,
  evaluateHooksForCheck,
  evaluateHooksForInstall,
  expandOwnedLeafKeys,
  matchReviewedPluginKey,
  verifyReadBackOwnedKeys,
  verifyReadBackTrustExpectations,
} from "./codex-trust-plan.ts";
import type { PluginVerification, ReviewedPluginPins } from "./codex-verify.ts";
import {
  codexConfigManifestSource,
  findLinkedCodexDestination,
  loadCodexConfigSpec,
  loadReviewedPlugins,
  resolveCodexHome,
  verifyReviewedPlugin,
} from "./codex-verify.ts";
import type { PathValidator } from "./programs.ts";
import { resolveExecutable } from "./programs.ts";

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

export type CodexPreparedPlan =
  | { readonly kind: "skip" }
  | { readonly kind: "read-error"; readonly error: string }
  | {
      readonly kind: "ready";
      readonly codexHome: string;
      readonly edits: readonly CodexConfigEdit[];
      readonly hookResults: readonly CodexHookInstallResult[];
      readonly trustExpectations: readonly CodexTrustExpectation[];
    };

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
    return {
      status: "missing",
      destination: spec.file,
      source: spec.source,
      driftedKeys: [],
      hooks: [],
      error: "Required tool codex is missing from PATH.",
    };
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
      driftedKeys: expandOwnedLeafKeys(spec).map((leaf) => leaf.pointer),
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

export async function prepareCodexPlan(params: {
  readonly spec: OwnedKeyFileSpec | null;
  readonly pins: ReviewedPluginPins;
  readonly home: string;
  readonly codexPath: string | null;
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<CodexPreparedPlan> {
  if (params.spec === null || params.codexPath === null) {
    return { kind: "skip" };
  }
  const codexHome = resolveCodexHome(params.home);
  const read = await readCodexAppServerState({
    programs: params.programs,
    codexPath: params.codexPath,
    codexHome,
    validatePath: params.validatePath,
  });
  if (!read.ok) {
    return { kind: "read-error", error: read.error };
  }
  const { edits: keyEdits } = computeKeyDrift(read.config, params.spec);
  const verifications = await verifyMatchedPlugins({
    hooks: read.hooks,
    pins: params.pins,
    programs: params.programs,
    codexPath: params.codexPath,
    codexHome,
    validatePath: params.validatePath,
  });
  const { hookResults, trustEdits, trustExpectations } =
    evaluateHooksForInstall(read.hooks, params.pins, verifications);
  return {
    kind: "ready",
    codexHome,
    edits: [...keyEdits, ...trustEdits],
    hookResults,
    trustExpectations,
  };
}

export type CodexStepOutcome = {
  readonly result: CodexInstallResult;
  readonly plan: CodexPreparedPlan;
};

export async function applyCodexStep<Effect extends string>(params: {
  readonly spec: OwnedKeyFileSpec | null;
  readonly pins: ReviewedPluginPins;
  readonly home: string;
  readonly codexPath: string | null;
  readonly programs: ProgramsCapability;
  readonly recorded: RecordedEffect<Effect>;
  readonly validatePath: PathValidator;
  readonly signal: AbortSignal;
}): Promise<CodexStepOutcome> {
  if (params.spec === null) {
    return {
      result: makeSkippedInstallResult(
        "~/.codex/config.toml",
        codexConfigManifestSource,
      ),
      plan: { kind: "skip" },
    };
  }
  if (params.codexPath === null) {
    return {
      result: {
        ok: false,
        confirmed: true,
        status: "failed",
        destination: params.spec.file,
        source: params.spec.source,
        changed: false,
        hooks: [],
        error: "Required tool codex is missing from PATH.",
      },
      plan: { kind: "skip" },
    };
  }
  const freshPlan = await prepareCodexPlan({
    spec: params.spec,
    pins: params.pins,
    home: params.home,
    codexPath: params.codexPath,
    programs: params.programs,
    validatePath: params.validatePath,
  });
  if (freshPlan.kind === "skip") {
    return {
      result: makeSkippedInstallResult(params.spec.file, params.spec.source),
      plan: freshPlan,
    };
  }
  if (freshPlan.kind === "read-error") {
    return {
      result: {
        ok: false,
        confirmed: true,
        status: "failed",
        destination: params.spec.file,
        source: params.spec.source,
        changed: false,
        hooks: [],
        error: freshPlan.error,
      },
      plan: freshPlan,
    };
  }
  if (freshPlan.edits.length === 0) {
    return {
      result: {
        ok: true,
        confirmed: true,
        status: "unchanged",
        destination: params.spec.file,
        source: params.spec.source,
        changed: false,
        hooks: freshPlan.hookResults,
      },
      plan: freshPlan,
    };
  }
  const linked = findLinkedCodexDestination(params.spec, params.home);
  if (linked.length > 0) {
    return {
      result: {
        ok: false,
        confirmed: true,
        status: "failed",
        destination: params.spec.file,
        source: params.spec.source,
        changed: false,
        hooks: freshPlan.hookResults,
        error: `Refused to write Codex config through link: ${linked[0]?.linkedPath ?? params.spec.file}`,
      },
      plan: freshPlan,
    };
  }
  const write = await writeCodexAppServerConfig({
    programs: params.programs,
    recorded: params.recorded,
    codexPath: params.codexPath,
    codexHome: freshPlan.codexHome,
    edits: freshPlan.edits,
    validatePath: params.validatePath,
    signal: params.signal,
  });
  if (!write.ok) {
    return {
      result: {
        ok: false,
        confirmed: write.confirmed,
        status: "failed",
        destination: params.spec.file,
        source: params.spec.source,
        changed: false,
        hooks: freshPlan.hookResults,
        error: write.error,
      },
      plan: freshPlan,
    };
  }
  return {
    result: {
      ok: true,
      confirmed: true,
      status: "updated",
      destination: params.spec.file,
      source: params.spec.source,
      changed: true,
      hooks: freshPlan.hookResults,
    },
    plan: freshPlan,
  };
}

export async function confirmCodexReadBack(params: {
  readonly spec: OwnedKeyFileSpec | null;
  readonly codexPath: string | null;
  readonly plan: CodexPreparedPlan;
  readonly result: CodexInstallResult;
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
}): Promise<
  | { readonly confirmed: true }
  | { readonly confirmed: false; readonly error: string }
> {
  if (!params.result.confirmed) {
    return {
      confirmed: false,
      error: params.result.error ?? "Codex config write was not confirmed.",
    };
  }
  const shouldVerify =
    params.result.ok &&
    params.result.changed &&
    params.spec !== null &&
    params.codexPath !== null &&
    params.plan.kind === "ready";
  if (!shouldVerify) return { confirmed: true };
  const read = await readCodexAppServerState({
    programs: params.programs,
    codexPath: params.codexPath,
    codexHome: params.plan.codexHome,
    validatePath: params.validatePath,
  });
  if (!read.ok) {
    return { confirmed: false, error: `Codex read-back failed: ${read.error}` };
  }
  const keyError = verifyReadBackOwnedKeys(read.config, params.spec);
  if (keyError !== null) return { confirmed: false, error: keyError };
  const trustError = verifyReadBackTrustExpectations(
    read.hooks,
    params.plan.trustExpectations,
  );
  if (trustError !== null) return { confirmed: false, error: trustError };
  return { confirmed: true };
}
