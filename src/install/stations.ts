import type { commonCauses } from "agent-cli-kernel";
import { station } from "agent-cli-kernel";
import {
  causes,
  handoffGuidance,
  instructionGuidance,
  stationWords,
} from "../shared/causes.ts";
import { codexHookTrustRepair } from "../shared/codex-hook-trust.ts";
import { codexMarketplaceGateRepair } from "../shared/codex-marketplaces.ts";
import {
  instructionOverrideRepair,
  piSettingsRepair,
  piSkillPathRepair,
  piSkillPathResolveRepair,
} from "../shared/instruction-overrides.ts";
import { formatSupersededToolsNextText } from "./steps.ts";

const codexHookTrustUnreadableRepair =
  "Repair or restore ~/.codex/config.toml so it is a readable regular TOML file, then run setup check again.";
const unresolvedRepair =
  "Run setup status to inspect unfinished setup operations, check the affected tools and files by hand, then run setup install again.";

const migrationRepair =
  "Move the live Mac over with setup migration apply config-split and setup migration apply layer-cutover --group <name> for every group the active profile uses before running setup install.";

const toolMissingRepair =
  "Install Homebrew from https://brew.sh (for desktop and server profiles on macOS) or mise (for all profiles), then run setup install again.";

export function installStations(repoRoot: string) {
  return [
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
      trigger: "Install completed and every link is in place.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: "setup.install:completed",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "SUCCESS_SETUP_INSTALL_SUPERSEDED_TOOLS",
      trigger:
        "Install completed after superseding an unresolved install whose install.tools step did not complete.",
      repairAction: null,
      guidance: {
        next: {
          kind: "instruction",
          text: formatSupersededToolsNextText(repoRoot),
        },
      },
      independentObservable: "setup.install:completed-superseded-tools",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_OLD_CHECKOUT_PRESENT",
      trigger:
        "The old dotfiles checkout exists and at least one link group used by the active profile lacks a latest un-reverted done layer-cutover ledger.",
      repairAction: migrationRepair,
      guidance: { next: { kind: "instruction", text: migrationRepair } },
      independentObservable: "setup.install:old-checkout-present",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_AGENT_CLI_PIN_INVALID",
      trigger:
        "One or more required agent CLI pins are missing or empty in config/mise/source.toml.",
      repairAction:
        "Restore the missing aqua agent CLI pin(s) in config/mise/source.toml, then run setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Restore the missing aqua agent CLI pin(s) in config/mise/source.toml, then run setup install again.",
        },
      },
      independentObservable: "setup.install:agent-cli-pin-invalid",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_AGENT_CLI_STATE_LINKED",
      trigger:
        "The agent CLI state file (~/.local/state/setup/agent-clis.toml), ~/.local/bin, or one of their ancestors between HOME and them is a symlink or invalid type.",
      repairAction:
        "Remove or replace the symlinked agent CLI state or bin path, then run setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Remove or replace the symlinked agent CLI state or bin path, then run setup install again.",
        },
      },
      independentObservable: "setup.install:agent-cli-state-linked",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_OWNED_KEY_INVALID",
      trigger: "An owned-keys file is invalid or names model at any depth.",
      repairAction:
        "Remove any model key and fix invalid entries in owned-key/*.json, then run setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Remove any model key and fix invalid entries in owned-key/*.json, then run setup install again.",
        },
      },
      independentObservable: "setup.install:owned-key-invalid",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID",
      trigger:
        "config/codex-marketplaces.json is missing, unreadable, invalid JSON, or has invalid or duplicate entries.",
      repairAction:
        "Fix config/codex-marketplaces.json, then run setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Fix config/codex-marketplaces.json, then run setup install again.",
        },
      },
      independentObservable: "setup.install:codex-marketplace-invalid",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_HARNESS_LINKED",
      trigger:
        "A harness destination or one of its ancestors between HOME and it is a symlink.",
      repairAction:
        "Convert each linked harness destination with setup migration apply harness-cutover before running setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Convert each linked harness destination with setup migration apply harness-cutover, then run setup install again.",
        },
      },
      independentObservable: "setup.install:harness-linked",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode:
        "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
      trigger:
        "A seed entry in config/seeds.json has a destination outside HOME, a source outside the repository, or a missing or invalid source.",
      repairAction:
        "Fix the invalid destination or source in config/seeds.json, then run setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Fix config/seeds.json so every destination is inside HOME and every source exists inside the repository, then run setup install again.",
        },
      },
      independentObservable: "setup.install:invalid-seeds",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_SEED_LINKED",
      trigger:
        "A seed destination or one of its ancestors between HOME and it is a symlink.",
      repairAction:
        "Remove or replace each symlinked seed destination or ancestor before running setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Remove or replace each symlinked seed destination or ancestor, then run setup install again.",
        },
      },
      independentObservable: "setup.install:seed-linked",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
      trigger:
        "A backup folder component or backup run folder between HOME and the backups root is a symlink or not a real directory.",
      repairAction:
        "Remove or replace each symlinked backup folder component or run folder before running setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Remove or replace each symlinked backup folder component or run folder, then run setup install again.",
        },
      },
      independentObservable: "setup.install:backup-linked",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_INSTALL_CONFLICT",
      trigger: "A destination holds a conflicting file or directory type.",
      repairAction:
        "Run setup install --backup to back up conflicting regular files before linking, or move conflicting directories aside, then run setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Run setup install --backup to back up conflicting regular files before linking, or move conflicting directories aside, then run setup install again.",
        },
      },
      independentObservable: "setup.install:conflict",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_SETTINGS_INVALID_JSON",
      trigger:
        "A target harness settings file is not valid JSON or does not have an object root.",
      repairAction:
        "Repair or back up the malformed harness settings JSON file, then run setup install again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Repair or back up the malformed harness settings JSON file, then run setup install again.",
        },
      },
      independentObservable: "setup.install:settings-invalid-json",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_INSTALL_HELD",
      trigger: "Another setup install is running for this profile.",
      repairAction:
        "Run setup status to inspect the running operation, wait for it to finish, then run setup install again.",
      guidance: handoffGuidance(
        "Another setup install is running for this profile.",
      ),
      independentObservable: "setup.install:held",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_INSTALL_UNRESOLVED",
      trigger: "An earlier install for this profile never finished.",
      repairAction: unresolvedRepair,
      guidance: handoffGuidance(
        "An earlier install for this profile never finished.",
      ),
      independentObservable: "setup.install:unresolved",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_INSTALL_UNAVAILABLE",
      trigger: "The setup state folder cannot accept a new transaction.",
      repairAction:
        "Inspect the state folder permissions and run setup status before retrying.",
      guidance: handoffGuidance(
        "The setup state folder cannot accept a new transaction.",
      ),
      independentObservable: "setup.install:unavailable",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_INSTALL_TOOL_MISSING",
      trigger: "A required tool (brew or mise) is missing from PATH.",
      repairAction: toolMissingRepair,
      guidance: {
        next: {
          kind: "instruction",
          text: toolMissingRepair,
        },
      },
      independentObservable: "setup.install:tool-missing",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_INSTALL_PARTIAL",
      trigger:
        "An earlier install effect completed (or a tool exited non-zero) and a later effect did not run.",
      repairAction: unresolvedRepair,
      guidance: handoffGuidance(
        "Install stopped after completing an earlier effect.",
      ),
      independentObservable: "setup.install:partial",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.install",
      causeCode: "DOMAIN_SETUP_INSTALL_UNCONFIRMED",
      trigger: "An install effect started and was not confirmed.",
      repairAction: unresolvedRepair,
      guidance: handoffGuidance(
        "An install effect started and was not confirmed.",
      ),
      independentObservable: "setup.install:unconfirmed",
    }),
  ];
}

export function checkStations() {
  return [
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
      trigger: "Every tool and link for the selected profile is in place.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: "setup.check:in-place",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "SUCCESS_SETUP_CHECK_CODEX_MARKETPLACE_RETIRE_BLOCKED",
      trigger:
        "All checks passed, but the dotfiles personal Codex marketplace is still held by enabled plugins.",
      repairAction: null,
      guidance: {
        next: {
          kind: "instruction",
          text: codexMarketplaceGateRepair,
        },
      },
      independentObservable: "setup.check:codex-marketplace-retire-blocked",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
      trigger: "One or more tools or links are missing, different, or linked.",
      repairAction:
        "Run setup install for this profile to reconcile missing or drifted items.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Inspect the reported items, then run setup install.",
        },
      },
      independentObservable: "setup.check:drift",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_DRIFT",
      trigger: "One or more declared Codex marketplaces are missing.",
      repairAction: "Run setup install",
      guidance: {
        next: {
          kind: "instruction",
          text: "Run setup install",
        },
      },
      independentObservable: "setup.check:codex-marketplace-drift",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_SOURCE_DRIFT",
      trigger:
        "One or more declared Codex marketplaces are listed with a different source.",
      repairAction:
        "Run codex plugin marketplace remove <name>, then setup install",
      guidance: {
        next: {
          kind: "instruction",
          text: "Run codex plugin marketplace remove <name>, then setup install",
        },
      },
      independentObservable: "setup.check:codex-marketplace-source-drift",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_CODEX_MARKETPLACE_UNREADABLE",
      trigger:
        "Running codex plugin marketplace list --json failed, truncated its output, or returned invalid or duplicate JSON.",
      repairAction:
        "Run codex plugin marketplace list --json to inspect the Codex error, fix Codex, then run setup check again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Run codex plugin marketplace list --json to inspect the Codex error, fix Codex, then run setup check again.",
        },
      },
      independentObservable: "setup.check:codex-marketplace-unreadable",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_UNTRUSTED",
      trigger:
        "One or more setup-owned Codex hooks are absent, modified, or disabled in ~/.codex/config.toml.",
      repairAction: codexHookTrustRepair,
      guidance: instructionGuidance(codexHookTrustRepair),
      independentObservable: "setup.check:codex-hook-untrusted",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_CODEX_HOOK_TRUST_UNREADABLE",
      trigger: "~/.codex/config.toml is unreadable, linked, or not valid TOML.",
      repairAction: codexHookTrustUnreadableRepair,
      guidance: instructionGuidance(codexHookTrustUnreadableRepair),
      independentObservable: "setup.check:codex-hook-trust-unreadable",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_INSTRUCTION_OVERRIDE",
      trigger:
        "An AGENTS.override.md file is present in the Codex home or ~/.pi/agent, shadowing setup's instruction pointer.",
      repairAction: instructionOverrideRepair,
      guidance: {
        next: {
          kind: "instruction",
          text: instructionOverrideRepair,
        },
      },
      independentObservable: "setup.check:instruction-override",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_PI_SKILL_PATH",
      trigger:
        "One or more Pi settings.json skills entries resolve inside ~/code/dotfiles/.",
      repairAction: piSkillPathRepair,
      guidance: {
        next: {
          kind: "instruction",
          text: piSkillPathRepair,
        },
      },
      independentObservable: "setup.check:pi-skill-path",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_PI_SKILL_PATH_UNRESOLVABLE",
      trigger:
        "One or more Pi settings.json skills entries could not be resolved (such as a symlink loop or permission error).",
      repairAction: piSkillPathResolveRepair,
      guidance: {
        next: {
          kind: "instruction",
          text: piSkillPathResolveRepair,
        },
      },
      independentObservable: "setup.check:pi-skill-path-unresolvable",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CHECK_PI_SETTINGS_UNREADABLE",
      trigger:
        "~/.pi/agent/settings.json is unreadable, invalid JSON, not a JSON object, or has a non-string[] skills field.",
      repairAction: piSettingsRepair,
      guidance: {
        next: {
          kind: "instruction",
          text: piSettingsRepair,
        },
      },
      independentObservable: "setup.check:pi-settings-unreadable",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode: "DOMAIN_SETUP_CODEX_MARKETPLACE_INVALID",
      trigger:
        "config/codex-marketplaces.json is missing, unreadable, invalid JSON, or has invalid or duplicate entries.",
      repairAction:
        "Fix config/codex-marketplaces.json, then run setup check again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Fix config/codex-marketplaces.json, then run setup check again.",
        },
      },
      independentObservable: "setup.check:codex-marketplace-invalid",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.check",
      causeCode:
        "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses,
      trigger:
        "A seed entry in config/seeds.json has a destination outside HOME, a source outside the repository, or a missing or invalid source.",
      repairAction:
        "Fix the invalid destination or source in config/seeds.json, then run setup check again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Fix config/seeds.json so every destination is inside HOME and every source exists inside the repository, then run setup check again.",
        },
      },
      independentObservable: "setup.check:invalid-seeds",
    }),
  ];
}
