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
  codexMarketplacesCheckOk,
  formatCodexMarketplacesGateMessage,
  formatCodexMarketplacesSourceDriftRepair,
  formatDriftedCodexMarketplaces,
} from "../shared/codex-marketplaces.ts";
import {
  formatInstructionOverridesFinding,
  formatPiSkillPathResolveFinding,
  formatPiSkillPathsFinding,
  type InstructionOverrideCheckResult,
  instructionOverrideRepair,
  type PiSkillPathCheckResult,
  piSkillPathRepair,
  piSkillPathResolveRepair,
} from "../shared/instruction-overrides.ts";
import type {
  CheckItemResult,
  OwnedKeyCheckResult,
  PointerCheckResult,
  Profile,
  SeedCheckResult,
} from "./rules.ts";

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
  readonly instructionOverrides: readonly InstructionOverrideCheckResult[];
  readonly piSkillPaths: readonly PiSkillPathCheckResult[];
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
  const dotfilesPointerDestinations = driftedPointers
    .filter((item) => (item.dotfilesTargets?.length ?? 0) > 0)
    .map((item) => item.destination);
  const dotfilesPointersSuffix =
    dotfilesPointerDestinations.length === 0
      ? ""
      : ` Instruction pointer(s) resolving into dotfiles: ${dotfilesPointerDestinations.join(", ")}. Repair: run setup migration apply harness-cutover.`;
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
  const overridesSuffix = formatInstructionOverridesFinding(
    params.instructionOverrides,
  );
  const overridesRepairSuffix =
    overridesSuffix.length === 0
      ? ""
      : ` Repair: ${instructionOverrideRepair}.`;
  const piSkillPathsSuffix = formatPiSkillPathsFinding(params.piSkillPaths);
  const piSkillPathsRepairSuffix =
    piSkillPathsSuffix.length === 0 ? "" : ` Repair: ${piSkillPathRepair}.`;
  const unresolvablePiSkillPathsSuffix = formatPiSkillPathResolveFinding(
    params.piSkillPaths,
  );
  const unresolvablePiSkillPathsRepairSuffix =
    unresolvablePiSkillPathsSuffix.length === 0
      ? ""
      : ` Repair: ${piSkillPathResolveRepair}`;
  const untrustedCodexHooksSuffix = formatUntrustedCodexHooks(
    params.codexHookTrust,
  );
  const codexHookTrustRepairSuffix =
    untrustedCodexHooksSuffix.length === 0
      ? ""
      : ` Repair: ${codexHookTrustRepair}.`;
  return `Setup check found drift for ${params.profile} (${String(driftedLinks.length)} link(s), ${String(driftedSeeds.length)} seed(s), ${String(driftedPointers.length)} pointer(s), ${String(driftedOwned.length)} owned-key file(s) not in place).${missingTargetsSuffix}${dotfilesPointersSuffix}${driftedAgentClisSuffix}${missingAppReposSuffix}${driftedMarketplacesSuffix}${codexMarketplacesRepairSuffix}${untrustedCodexHooksSuffix}${codexHookTrustRepairSuffix}${overridesSuffix}${overridesRepairSuffix}${piSkillPathsSuffix}${piSkillPathsRepairSuffix}${unresolvablePiSkillPathsSuffix}${unresolvablePiSkillPathsRepairSuffix}`;
}

type CheckOutcomeCauseCode =
  | "SUCCESS_UNCHANGED"
  | "SUCCESS_SETUP_CHECK_CODEX_MARKETPLACE_RETIRE_BLOCKED"
  | "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED"
  | "DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE"
  | "DOMAIN_SETUP_CHECK_PI_SKILL_PATH"
  | "DOMAIN_SETUP_CHECK_PI_SKILL_PATH_UNRESOLVABLE"
  | "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT"
  | "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT"
  | "DOMAIN_SETUP_CHECK_DRIFT";

type CheckOutcome = {
  readonly ok: boolean;
  readonly causeCode: CheckOutcomeCauseCode;
  readonly message: string;
};

type CheckOutcomeParams = {
  readonly profile: Profile;
  readonly brewStatus: "in-place" | "missing" | "different" | "skipped";
  readonly miseStatus: "in-place" | "missing" | "different" | "skipped";
  readonly profileStateStatus: string;
  readonly items: readonly CheckItemResult[];
  readonly seeds: readonly SeedCheckResult[];
  readonly pointers: readonly PointerCheckResult[];
  readonly ownedKeys: readonly OwnedKeyCheckResult[];
  readonly agentClis: readonly AgentCliCheckResult[];
  readonly appRepos: readonly AppRepoCheckResult[];
  readonly codexMarketplaces: readonly CodexMarketplaceCheckResult[];
  readonly codexHookTrust: readonly CodexHookTrustCheckResult[];
  readonly instructionOverrides: readonly InstructionOverrideCheckResult[];
  readonly piSkillPaths: readonly PiSkillPathCheckResult[];
};

function areBaseChecksOk(params: CheckOutcomeParams): boolean {
  return (
    (params.brewStatus === "in-place" || params.brewStatus === "skipped") &&
    params.miseStatus === "in-place" &&
    params.agentClis.every((item) => item.status === "in-place") &&
    params.items.every((item) => item.status === "in-place") &&
    params.seeds.every((item) => item.status === "present") &&
    params.pointers.every((item) => item.status === "in-place") &&
    params.ownedKeys.every((item) => item.status === "in-place") &&
    params.appRepos.every((item) => item.status === "in-place") &&
    params.profileStateStatus === "in-place"
  );
}

type FailedCheckDomain =
  | "base"
  | "codexMarketplaces"
  | "codexHookTrust"
  | "instructionOverrides"
  | "piSkillPaths"
  | "piSkillPathsUnresolvable";

function collectFailedDomains(
  params: CheckOutcomeParams,
): readonly FailedCheckDomain[] {
  const failed: FailedCheckDomain[] = [];
  if (!areBaseChecksOk(params)) failed.push("base");
  if (!codexMarketplacesCheckOk(params.codexMarketplaces)) {
    failed.push("codexMarketplaces");
  }
  if (
    !params.codexHookTrust.every(
      (item) => item.status === "trusted" || item.status === "skipped",
    )
  ) {
    failed.push("codexHookTrust");
  }
  if (!params.instructionOverrides.every((item) => item.status === "absent")) {
    failed.push("instructionOverrides");
  }
  if (params.piSkillPaths.some((item) => item.status === "in-dotfiles")) {
    failed.push("piSkillPaths");
  }
  if (params.piSkillPaths.some((item) => item.status === "unresolvable")) {
    failed.push("piSkillPathsUnresolvable");
  }
  return failed;
}

function classifyCodexMarketplaceDrift(
  params: CheckOutcomeParams,
): CheckOutcome {
  const hasSourceDrift = params.codexMarketplaces.some(
    (item) => item.status === "different",
  );
  return hasSourceDrift
    ? {
        ok: false,
        causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT",
        message: `Setup check found Codex marketplace source drift for ${params.profile}.${formatDriftedCodexMarketplaces(params.codexMarketplaces)} Repair: ${formatCodexMarketplacesSourceDriftRepair(params.codexMarketplaces)}.`,
      }
    : {
        ok: false,
        causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT",
        message: `Setup check found Codex marketplace drift for ${params.profile}.${formatDriftedCodexMarketplaces(params.codexMarketplaces)} Repair: run setup install.`,
      };
}

export function evaluateCheckOutcome(params: CheckOutcomeParams): CheckOutcome {
  const failed = collectFailedDomains(params);
  if (failed.length === 0) {
    const passed = `Setup check passed for ${params.profile} (${String(params.items.length)} links, ${String(params.seeds.length)} seeds, ${String(params.pointers.length)} pointers, ${String(params.ownedKeys.length)} owned-key files in place).`;
    const retireBlockedMessage = formatCodexMarketplacesGateMessage(
      params.codexMarketplaces,
    );
    return retireBlockedMessage.length > 0
      ? {
          ok: true,
          causeCode: "SUCCESS_SETUP_CHECK_CODEX_MARKETPLACE_RETIRE_BLOCKED",
          message: `${passed} ${retireBlockedMessage}`,
        }
      : {
          ok: true,
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          message: passed,
        };
  }
  if (failed.length === 1) {
    const only = failed[0];
    if (only === "instructionOverrides") {
      return {
        ok: false,
        causeCode: "DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE",
        message: `Setup check found instruction override(s) for ${params.profile}.${formatInstructionOverridesFinding(params.instructionOverrides)} Repair: ${instructionOverrideRepair}.`,
      };
    }
    if (only === "piSkillPaths") {
      return {
        ok: false,
        causeCode: "DOMAIN_SETUP_CHECK_PI_SKILL_PATH",
        message: `Setup check found Pi skill path(s) inside dotfiles for ${params.profile}.${formatPiSkillPathsFinding(params.piSkillPaths)} Repair: ${piSkillPathRepair}.`,
      };
    }
    if (only === "piSkillPathsUnresolvable") {
      return {
        ok: false,
        causeCode: "DOMAIN_SETUP_CHECK_PI_SKILL_PATH_UNRESOLVABLE",
        message: `Setup check could not resolve Pi skill path(s) for ${params.profile}.${formatPiSkillPathResolveFinding(params.piSkillPaths)} Repair: ${piSkillPathResolveRepair}`,
      };
    }
    if (only === "codexHookTrust") {
      return {
        ok: false,
        causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED",
        message: `Setup check found untrusted Codex hooks for ${params.profile}.${formatUntrustedCodexHooks(params.codexHookTrust)} Repair: ${codexHookTrustRepair}.`,
      };
    }
    if (only === "codexMarketplaces") {
      return classifyCodexMarketplaceDrift(params);
    }
  }
  return {
    ok: false,
    causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
    message: formatCheckDriftMessage(params),
  };
}
