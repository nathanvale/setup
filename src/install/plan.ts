import type { commonCauses } from "agent-cli-kernel";
import { command } from "agent-cli-kernel";
import { loadProfilePlan } from "../shared/filesystem.ts";
import { plannedStepsForProfile, profileOption } from "./rules.ts";
import { inspectProfileItems } from "./steps.ts";

const nothingChanged = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

export type PlanCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly platform: string;
};

export function createPlanCommand(options: PlanCommandOptions) {
  return command({
    identity: "setup.plan",
    route: ["plan"],
    summary:
      "Print the planned install steps and links without changing anything.",
    input: {
      arguments: [],
      options: [profileOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    run: (input, context) => {
      const { profile, activeLinks, activeSeeds } = loadProfilePlan(
        options.repoRoot,
        input["--profile"],
        options.platform,
      );
      const steps = plannedStepsForProfile(profile);
      const { items, seeds, pointers, ownedKeys } = inspectProfileItems({
        profile,
        activeLinks,
        activeSeeds,
        home: options.home,
        repoRoot: options.repoRoot,
      });
      return context.result(
        {
          commandIdentity: "setup.plan",
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        },
        {
          message: `Planned ${profile} install (${String(items.length)} links, ${String(seeds.length)} seeds, ${String(pointers.length)} pointers, ${String(ownedKeys.length)} owned-key files).`,
          data: {
            profile,
            steps,
            items,
            seeds,
            pointers,
            ownedKeys,
          },
          effects: nothingChanged,
        },
      );
    },
  });
}
