import type { commonCauses } from "agent-cli-kernel";
import type { AgentCliCheckResult } from "../shared/agent-cli-check.ts";
import type { AppRepoCheckResult } from "../shared/app-repos.ts";
import {
  type CodexHookTrustCheckResult,
  codexHookTrustRepair,
  formatUntrustedCodexHooks,
} from "../shared/codex-hook-trust.ts";
import {
  type CodexMarketplaceCheckResult,
  formatCodexMarketplacesSourceDriftRepair,
} from "../shared/codex-marketplaces.ts";
import type {
  CheckItemResult,
  OwnedKeyCheckResult,
  PointerCheckResult,
  Profile,
  SeedCheckResult,
} from "./rules.ts";

export type CheckToolResult = {
  readonly status: "in-place" | "missing" | "different" | "skipped";
  readonly exitCode: number | null;
  readonly missingRuntimes?: readonly string[];
};

function formatDriftedCodexMarketplaces(
  codexMarketplaces: readonly CodexMarketplaceCheckResult[],
): string {
  const drifted = codexMarketplaces.filter(
    (item) => item.status !== "in-place" && item.status !== "skipped",
  );
  if (drifted.length === 0) return "";
  return ` Drifted Codex marketplace(s): ${drifted
    .map((item) => `${item.name} (${item.status})`)
    .join(", ")}.`;
}

function formatCheckDriftMessage(params: {
  readonly profile: Profile;
  readonly items: readonly CheckItemResult[];
  readonly seeds: readonly SeedCheckResult[];
  readonly pointers: readonly PointerCheckResult[];
  readonly ownedKeys: readonly OwnedKeyCheckResult[];
  readonly agentClis: readonly AgentCliCheckResult[];
  readonly appRepos: readonly AppRepoCheckResult[];
  readonly codexMarketplaces: readonly CodexMarketplaceCheckResult[];
  readonly codexHookTrust: readonly CodexHookTrustCheckResult[];
}): string {
  const driftedLinks = params.items.filter(
    (item) => item.status !== "in-place",
  );
  const driftedSeeds = params.seeds.filter((item) => item.status !== "present");
  const driftedPointers = params.pointers.filter(
    (item) => item.status !== "in-place",
  );
  const driftedOwned = params.ownedKeys.filter(
    (item) => item.status !== "in-place",
  );
  const driftedAgentClis = params.agentClis.filter(
    (item) => item.status !== "in-place",
  );
  const missingPointerTargets = Array.from(
    new Set(driftedPointers.flatMap((item) => item.missingTargets ?? [])),
  );
  const missingTargetsSuffix =
    missingPointerTargets.length === 0
      ? ""
      : ` Missing pointer target(s): ${missingPointerTargets.join(", ")}.`;
  const driftedAgentClisSuffix =
    driftedAgentClis.length === 0
      ? ""
      : ` Drifted agent CLI(s): ${driftedAgentClis
          .map((item) =>
            item.expectedVersion === null
              ? `${item.binary} (${item.tool}: ${item.status})`
              : `${item.binary} (${item.tool}@${item.expectedVersion}: ${item.status})`,
          )
          .join(", ")}.`;
  const missingAppRepoCommands = params.appRepos
    .filter((item) => item.status !== "in-place")
    .map((item) => item.command);
  const missingAppReposSuffix =
    missingAppRepoCommands.length === 0
      ? ""
      : ` Missing app repository command(s): ${missingAppRepoCommands.join(", ")}.`;
  const driftedMarketplacesSuffix = formatDriftedCodexMarketplaces(
    params.codexMarketplaces,
  );
  const codexMarketplacesRepairSuffix =
    driftedMarketplacesSuffix.length === 0
      ? ""
      : ` Repair: ${formatCodexMarketplacesSourceDriftRepair(params.codexMarketplaces)}.`;
  const untrustedCodexHooksSuffix = formatUntrustedCodexHooks(
    params.codexHookTrust,
  );
  const codexHookTrustRepairSuffix =
    untrustedCodexHooksSuffix.length === 0
      ? ""
      : ` Repair: ${codexHookTrustRepair}.`;
  return `Setup check found drift for ${params.profile} (${String(driftedLinks.length)} link(s), ${String(driftedSeeds.length)} seed(s), ${String(driftedPointers.length)} pointer(s), ${String(driftedOwned.length)} owned-key file(s) not in place).${missingTargetsSuffix}${driftedAgentClisSuffix}${missingAppReposSuffix}${driftedMarketplacesSuffix}${codexMarketplacesRepairSuffix}${untrustedCodexHooksSuffix}${codexHookTrustRepairSuffix}`;
}

export function isCheckStateInPlace(params: {
  readonly brew: CheckToolResult;
  readonly mise: CheckToolResult;
  readonly agentClis: readonly AgentCliCheckResult[];
  readonly items: readonly CheckItemResult[];
  readonly seeds: readonly SeedCheckResult[];
  readonly pointers: readonly PointerCheckResult[];
  readonly ownedKeys: readonly OwnedKeyCheckResult[];
  readonly appRepos: readonly AppRepoCheckResult[];
  readonly profileState: { readonly status: string };
}): boolean {
  return (
    (params.brew.status === "in-place" || params.brew.status === "skipped") &&
    params.mise.status === "in-place" &&
    params.agentClis.every((item) => item.status === "in-place") &&
    params.items.every((item) => item.status === "in-place") &&
    params.seeds.every((item) => item.status === "present") &&
    params.pointers.every((item) => item.status === "in-place") &&
    params.ownedKeys.every((item) => item.status === "in-place") &&
    params.appRepos.every((item) => item.status === "in-place") &&
    params.profileState.status === "in-place"
  );
}

type ClassifiedCheckOutcome = {
  readonly causeCode:
    | "SUCCESS_UNCHANGED"
    | "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED"
    | "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT"
    | "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT"
    | "DOMAIN_SETUP_CHECK_DRIFT";
  readonly message: string;
};

export function resolveCheckDriftResult(params: {
  readonly profile: Profile;
  readonly otherChecksOk: boolean;
  readonly codexMarketplacesOk: boolean;
  readonly codexHookTrustOk: boolean;
  readonly items: readonly CheckItemResult[];
  readonly seeds: readonly SeedCheckResult[];
  readonly pointers: readonly PointerCheckResult[];
  readonly ownedKeys: readonly OwnedKeyCheckResult[];
  readonly agentClis: readonly AgentCliCheckResult[];
  readonly appRepos: readonly AppRepoCheckResult[];
  readonly codexMarketplaces: readonly CodexMarketplaceCheckResult[];
  readonly codexHookTrust: readonly CodexHookTrustCheckResult[];
}): ClassifiedCheckOutcome {
  const {
    profile,
    otherChecksOk,
    codexMarketplacesOk,
    codexHookTrustOk,
    codexMarketplaces,
    codexHookTrust,
  } = params;
  if (otherChecksOk && codexMarketplacesOk && codexHookTrustOk) {
    return {
      causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
      message: `Setup check passed for ${profile} (${String(params.items.length)} links, ${String(params.seeds.length)} seeds, ${String(params.pointers.length)} pointers, ${String(params.ownedKeys.length)} owned-key files in place).`,
    };
  }
  if (!codexHookTrustOk && otherChecksOk && codexMarketplacesOk) {
    return {
      causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED",
      message: `Setup check found untrusted Codex hooks for ${profile}.${formatUntrustedCodexHooks(codexHookTrust)} Repair: ${codexHookTrustRepair}.`,
    };
  }
  if (!codexMarketplacesOk && otherChecksOk && codexHookTrustOk) {
    const hasSourceDrift = codexMarketplaces.some(
      (item) => item.status === "different",
    );
    if (hasSourceDrift) {
      return {
        causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT",
        message: `Setup check found Codex marketplace source drift for ${profile}.${formatDriftedCodexMarketplaces(codexMarketplaces)} Repair: ${formatCodexMarketplacesSourceDriftRepair(codexMarketplaces)}.`,
      };
    }
    return {
      causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT",
      message: `Setup check found Codex marketplace drift for ${profile}.${formatDriftedCodexMarketplaces(codexMarketplaces)} Repair: run setup install.`,
    };
  }
  return {
    causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
    message: formatCheckDriftMessage(params),
  };
}
