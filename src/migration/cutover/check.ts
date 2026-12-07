import { readlinkSync } from "node:fs";
import { resolve } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import {
  expandHomePath,
  type LinkGroup,
  linkGroups,
  linksForProfile,
  resolveProfile,
  toLinkGroup,
} from "../../install/rules.ts";
import { causes } from "../../shared/causes.ts";
import { readLinkMapFile } from "../../shared/filesystem.ts";
import { computeOldCheckoutRoots } from "../route-check.ts";
import {
  migrationNothingChanged,
  migrationStationWords,
} from "../split/command-shared.ts";
import { isSymlinkInsideRoots } from "./plan.ts";

type GroupCheckFinding = {
  readonly path: string;
  readonly claimed: boolean;
  readonly linkTarget: string;
};

type MigrationCheckCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly platform: string;
};

const checkStepArgument = {
  name: "step",
  summary: "Migration step to check.",
  required: true,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 32,
    choices: ["layer-cutover"],
    pattern: null,
  },
} as const;

const requiredGroupOption = {
  name: "--group",
  aliases: [],
  summary: "Link group name to check.",
  required: true,
  repeatable: false,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 32,
    choices: linkGroups,
    pattern: null,
  },
} as const;

function inspectClaimedGroupLinks(
  options: MigrationCheckCommandOptions,
  group: LinkGroup,
): readonly GroupCheckFinding[] {
  const profile = resolveProfile(undefined, options.platform);
  const groupEntries = linksForProfile(
    readLinkMapFile(options.repoRoot),
    profile,
  ).filter((entry) => entry.group === group);
  const oldRoots = computeOldCheckoutRoots(options.home);
  const findings: GroupCheckFinding[] = [];

  for (const entry of groupEntries) {
    const destination = resolve(
      expandHomePath(entry.destination, options.home),
    );
    if (!isSymlinkInsideRoots(destination, oldRoots)) continue;
    findings.push({
      path: destination,
      claimed: true,
      linkTarget: readlinkSync(destination),
    });
  }
  return findings;
}

export function createMigrationCheckCommand(
  options: MigrationCheckCommandOptions,
) {
  return command({
    identity: "setup.migration.check",
    route: ["migration", "check"],
    summary:
      "Check whether any path in a link group still resolves into the old checkout or graveyard.",
    input: {
      arguments: [checkStepArgument],
      options: [requiredGroupOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    stations: [
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.check",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        trigger:
          "No path claimed by this link group resolves into the old checkout or graveyard.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.migration.check:clear",
      }),
      station(causes, {
        ...migrationStationWords,
        commandIdentity: "setup.migration.check",
        causeCode: "DOMAIN_MIGRATION_GROUP_NOT_CLEAR",
        trigger:
          "One or more paths in this link group still resolve into the old checkout or graveyard.",
        repairAction:
          "Run setup migration plan and apply layer-cutover --group <name> to re-point claimed links, then run migration check again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Run setup migration apply layer-cutover --group <name>, then run setup migration check layer-cutover --group <name> again.",
          },
        },
        independentObservable: "setup.migration.check:not-clear",
      }),
    ],
    run: (input, context) => {
      const group = toLinkGroup(input["--group"]);
      if (group === null) {
        throw new Error(`Invalid link group: ${String(input["--group"])}`);
      }
      const findings = inspectClaimedGroupLinks(options, group);
      if (findings.length === 0) {
        return context.result(
          {
            commandIdentity: "setup.migration.check",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          {
            message: `Link group ${group} is clear of old-checkout and graveyard links.`,
            data: { step: input.step, group, findings: [] },
            effects: migrationNothingChanged,
          },
        );
      }
      return context.result(
        {
          commandIdentity: "setup.migration.check",
          causeCode: "DOMAIN_MIGRATION_GROUP_NOT_CLEAR",
        },
        {
          message: `Link group ${group} still has ${String(findings.length)} path(s) resolving into the old checkout or graveyard: ${findings.map((item) => item.path).join(", ")}.`,
          data: { step: input.step, group, findings },
          effects: migrationNothingChanged,
        },
      );
    },
  });
}
