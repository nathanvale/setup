import type { ProgramsCapability, RecordedEffect } from "agent-cli-kernel";
import type { OwnedKeyFileSpec } from "../install/rules.ts";
import type { CodexConfigEdit } from "./codex-app-server.ts";
import { writeCodexAppServerConfig } from "./codex-app-server.ts";
import { describeVerificationError } from "./codex-path-confinement.ts";
import {
  readCodexStateInSnapshot,
  withCodexReadOnlySnapshot,
} from "./codex-snapshot.ts";
import type {
  CodexHookInstallResult,
  CodexTrustExpectation,
} from "./codex-trust-plan.ts";
import {
  computeKeyDrift,
  evaluateHooksForInstall,
  mergeHookInstallResults,
  mergeTrustExpectations,
  verifyReadBackOwnedKeys,
  verifyReadBackTrustExpectations,
} from "./codex-trust-plan.ts";
import type { ReviewedPluginPins } from "./codex-verify.ts";
import {
  codexConfigManifestSource,
  findLinkedCodexDestination,
  inspectCodexSnapshotWithVerifications,
  resolveCodexHome,
} from "./codex-verify.ts";
import type { PathValidator } from "./programs.ts";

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

type ReadyCodexPlan = {
  readonly kind: "ready";
  readonly codexHome: string;
  readonly hasKeyEdits: boolean;
  readonly edits: readonly CodexConfigEdit[];
  readonly hookResults: readonly CodexHookInstallResult[];
  readonly trustExpectations: readonly CodexTrustExpectation[];
};

export type CodexPreparedPlan =
  | { readonly kind: "skip" }
  | { readonly kind: "read-error"; readonly error: string }
  | ReadyCodexPlan;

export type CodexStepOutcome = {
  readonly result: CodexInstallResult;
  readonly plan: CodexPreparedPlan;
};

type CodexRuntimeContext = {
  readonly programs: ProgramsCapability;
  readonly validatePath: PathValidator;
};

type CodexWriteContext<Effect extends string> = CodexRuntimeContext & {
  readonly spec: OwnedKeyFileSpec;
  readonly home: string;
  readonly codexPath: string;
  readonly recorded: RecordedEffect<Effect>;
  readonly signal: AbortSignal;
};

function makeUpdatedInstallOutcome(
  spec: OwnedKeyFileSpec,
  hooks: readonly CodexHookInstallResult[],
  plan: ReadyCodexPlan,
): CodexStepOutcome {
  return {
    result: {
      ok: true,
      confirmed: true,
      status: "updated",
      destination: spec.file,
      source: spec.source,
      changed: true,
      hooks,
    },
    plan,
  };
}

function makeFailedInstallOutcome(params: {
  readonly spec: OwnedKeyFileSpec;
  readonly confirmed: boolean;
  readonly hooks: readonly CodexHookInstallResult[];
  readonly error: string;
  readonly plan: CodexPreparedPlan;
}): CodexStepOutcome {
  return {
    result: {
      ok: false,
      confirmed: params.confirmed,
      status: "failed",
      destination: params.spec.file,
      source: params.spec.source,
      changed: false,
      hooks: params.hooks,
      error: params.error,
    },
    plan: params.plan,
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

export async function prepareCodexPlan(
  params: CodexRuntimeContext & {
    readonly spec: OwnedKeyFileSpec | null;
    readonly pins: ReviewedPluginPins;
    readonly home: string;
    readonly codexPath: string | null;
  },
): Promise<CodexPreparedPlan> {
  if (params.spec === null || params.codexPath === null) {
    return { kind: "skip" };
  }
  const codexHome = resolveCodexHome(params.home);
  const inspected = await inspectCodexSnapshotWithVerifications({
    codexHome,
    codexPath: params.codexPath,
    pins: params.pins,
    programs: params.programs,
    validatePath: params.validatePath,
  });
  if (!inspected.ok) {
    return { kind: "read-error", error: inspected.error };
  }
  const { edits: keyEdits } = computeKeyDrift(inspected.config, params.spec);
  const { hookResults, trustEdits, trustExpectations } =
    evaluateHooksForInstall(
      inspected.hooks,
      params.pins,
      inspected.verifications,
    );
  return {
    kind: "ready",
    codexHome,
    hasKeyEdits: keyEdits.length > 0,
    edits: [...keyEdits, ...trustEdits],
    hookResults,
    trustExpectations,
  };
}

async function writeCodexEditsChecked<Effect extends string>(
  params: CodexWriteContext<Effect> & {
    readonly codexHome: string;
    readonly edits: readonly CodexConfigEdit[];
    readonly hooks: readonly CodexHookInstallResult[];
    readonly plan: ReadyCodexPlan;
  },
): Promise<CodexStepOutcome | null> {
  const linked = findLinkedCodexDestination(params.spec, params.home);
  if (linked.length > 0) {
    return makeFailedInstallOutcome({
      spec: params.spec,
      confirmed: true,
      hooks: params.hooks,
      error: `Refused to write Codex config through link: ${linked[0]?.linkedPath ?? params.spec.file}`,
      plan: params.plan,
    });
  }
  const write = await writeCodexAppServerConfig({
    programs: params.programs,
    recorded: params.recorded,
    codexPath: params.codexPath,
    codexHome: params.codexHome,
    edits: params.edits,
    validatePath: params.validatePath,
    signal: params.signal,
  });
  if (!write.ok) {
    return makeFailedInstallOutcome({
      spec: params.spec,
      confirmed: write.confirmed,
      hooks: params.hooks,
      error: write.error,
      plan: params.plan,
    });
  }
  return null;
}

async function applyPostEnableTrustPhase<Effect extends string>(
  params: CodexWriteContext<Effect> & {
    readonly pins: ReviewedPluginPins;
    readonly firstPlan: ReadyCodexPlan;
  },
): Promise<CodexStepOutcome> {
  const inspected = await inspectCodexSnapshotWithVerifications({
    codexHome: params.firstPlan.codexHome,
    codexPath: params.codexPath,
    pins: params.pins,
    programs: params.programs,
    validatePath: params.validatePath,
  });
  if (!inspected.ok) {
    return makeFailedInstallOutcome({
      spec: params.spec,
      confirmed: true,
      hooks: params.firstPlan.hookResults,
      error: inspected.error,
      plan: params.firstPlan,
    });
  }
  const second = evaluateHooksForInstall(
    inspected.hooks,
    params.pins,
    inspected.verifications,
  );
  const mergedHooks = mergeHookInstallResults(
    params.firstPlan.hookResults,
    second.hookResults,
    new Set(second.trustExpectations.map((entry) => entry.key)),
  );
  const mergedPlan: ReadyCodexPlan = {
    ...params.firstPlan,
    edits: [...params.firstPlan.edits, ...second.trustEdits],
    hookResults: mergedHooks,
    trustExpectations: mergeTrustExpectations(
      params.firstPlan.trustExpectations,
      second.trustExpectations,
    ),
  };
  if (second.trustEdits.length > 0) {
    const failed = await writeCodexEditsChecked({
      spec: params.spec,
      home: params.home,
      codexPath: params.codexPath,
      codexHome: params.firstPlan.codexHome,
      edits: second.trustEdits,
      hooks: mergedHooks,
      plan: mergedPlan,
      programs: params.programs,
      recorded: params.recorded,
      validatePath: params.validatePath,
      signal: params.signal,
    });
    if (failed !== null) return failed;
  }
  return makeUpdatedInstallOutcome(params.spec, mergedHooks, mergedPlan);
}

export async function applyCodexStep<Effect extends string>(
  params: CodexRuntimeContext & {
    readonly spec: OwnedKeyFileSpec | null;
    readonly pins: ReviewedPluginPins;
    readonly home: string;
    readonly codexPath: string | null;
    readonly recorded: RecordedEffect<Effect>;
    readonly signal: AbortSignal;
  },
): Promise<CodexStepOutcome> {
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
    return makeFailedInstallOutcome({
      spec: params.spec,
      confirmed: true,
      hooks: [],
      error: "Required tool codex is missing from PATH.",
      plan: { kind: "skip" },
    });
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
    return makeFailedInstallOutcome({
      spec: params.spec,
      confirmed: true,
      hooks: [],
      error: freshPlan.error,
      plan: freshPlan,
    });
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
  const failed = await writeCodexEditsChecked({
    spec: params.spec,
    home: params.home,
    codexPath: params.codexPath,
    codexHome: freshPlan.codexHome,
    edits: freshPlan.edits,
    hooks: freshPlan.hookResults,
    plan: freshPlan,
    programs: params.programs,
    recorded: params.recorded,
    validatePath: params.validatePath,
    signal: params.signal,
  });
  if (failed !== null) return failed;
  if (freshPlan.hasKeyEdits) {
    return await applyPostEnableTrustPhase({
      spec: params.spec,
      pins: params.pins,
      home: params.home,
      codexPath: params.codexPath,
      programs: params.programs,
      recorded: params.recorded,
      validatePath: params.validatePath,
      signal: params.signal,
      firstPlan: freshPlan,
    });
  }
  return makeUpdatedInstallOutcome(
    params.spec,
    freshPlan.hookResults,
    freshPlan,
  );
}

export async function confirmCodexReadBack(
  params: CodexRuntimeContext & {
    readonly spec: OwnedKeyFileSpec | null;
    readonly codexPath: string | null;
    readonly plan: CodexPreparedPlan;
    readonly result: CodexInstallResult;
  },
): Promise<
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
  const codexPath = params.codexPath;
  const spec = params.spec;
  const plan = params.plan;
  let read: Awaited<ReturnType<typeof readCodexStateInSnapshot>>;
  try {
    read = await withCodexReadOnlySnapshot(plan.codexHome, (snapshot) =>
      readCodexStateInSnapshot({
        programs: params.programs,
        codexPath,
        snapshot,
        validatePath: params.validatePath,
      }),
    );
  } catch (error) {
    return {
      confirmed: false,
      error: `Codex read-back snapshot failed: ${describeVerificationError(error)}`,
    };
  }
  if (!read.ok) {
    return { confirmed: false, error: `Codex read-back failed: ${read.error}` };
  }
  const keyError = verifyReadBackOwnedKeys(read.config, spec);
  if (keyError !== null) return { confirmed: false, error: keyError };
  const trustError = verifyReadBackTrustExpectations(
    read.hooks,
    plan.trustExpectations,
  );
  if (trustError !== null) return { confirmed: false, error: trustError };
  return { confirmed: true };
}
