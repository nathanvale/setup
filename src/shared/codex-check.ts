import type { ProgramsCapability } from "agent-cli-kernel";
import type { CheckItemStatus, Profile } from "../install/rules.ts";
import type { CodexHookCheckResult } from "./codex-trust-plan.ts";
import {
  computeKeyDrift,
  evaluateHooksForCheck,
  expandOwnedLeafKeys,
} from "./codex-trust-plan.ts";
import {
  codexConfigManifestSource,
  findLinkedCodexDestination,
  inspectCodexSnapshotWithVerifications,
  loadCodexConfigSpec,
  loadReviewedPlugins,
  resolveCodexHome,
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

function makeCheckResult(
  status: CheckItemStatus | "skipped",
  destination: string,
  source: string,
  error?: string,
  driftedKeys: readonly string[] = [],
  hooks: readonly CodexHookCheckResult[] = [],
): CodexCheckResult {
  return {
    status,
    destination,
    source,
    driftedKeys,
    hooks,
    ...(error === undefined ? {} : { error }),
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
    return makeCheckResult(
      "different",
      "~/.codex/config.toml",
      codexConfigManifestSource,
      loadedSpec.errors.map((e) => e.reason).join("; "),
    );
  }
  const spec = loadedSpec.spec;
  if (spec === null) {
    return makeCheckResult(
      "skipped",
      "~/.codex/config.toml",
      codexConfigManifestSource,
    );
  }
  if (findLinkedCodexDestination(spec, params.home).length > 0) {
    return makeCheckResult("linked", spec.file, spec.source);
  }
  const codexPath = resolveExecutable("codex");
  if (codexPath === null) {
    return makeCheckResult(
      "missing",
      spec.file,
      spec.source,
      "Required tool codex is missing from PATH.",
    );
  }
  const loadedPins = loadReviewedPlugins(params.repoRoot, params.profile);
  if (!loadedPins.ok) {
    return makeCheckResult(
      "different",
      spec.file,
      spec.source,
      loadedPins.errors.map((e) => e.reason).join("; "),
    );
  }
  const inspected = await inspectCodexSnapshotWithVerifications({
    codexHome: resolveCodexHome(params.home),
    codexPath,
    pins: loadedPins.pins,
    programs: params.programs,
    validatePath: params.validatePath,
  });
  if (!inspected.ok) {
    return makeCheckResult(
      "different",
      spec.file,
      spec.source,
      inspected.error,
      expandOwnedLeafKeys(spec).map((leaf) => leaf.pointer),
    );
  }
  const { driftedKeys } = computeKeyDrift(inspected.config, spec);
  const hooks = evaluateHooksForCheck(
    inspected.hooks,
    loadedPins.pins,
    inspected.verifications,
  );
  const status: CheckItemStatus =
    driftedKeys.length === 0 && !hooks.some((hook) => !hook.trusted)
      ? "in-place"
      : "different";
  return makeCheckResult(
    status,
    spec.file,
    spec.source,
    undefined,
    driftedKeys,
    hooks,
  );
}
