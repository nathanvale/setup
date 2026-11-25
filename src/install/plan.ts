import type { commonCauses } from "agent-cli-kernel";
import { command } from "agent-cli-kernel";
import { inspectLinkEntries, loadProfilePlan } from "../shared/filesystem.ts";
import { plannedStepsForProfile, profileOption } from "./rules.ts";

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
      const { profile, activeLinks } = loadProfilePlan(
        options.repoRoot,
        input["--profile"],
        options.platform,
      );
      const steps = plannedStepsForProfile(profile);
      const items = inspectLinkEntries(
        activeLinks,
        options.home,
        options.repoRoot,
      );
      return context.result(
        {
          commandIdentity: "setup.plan",
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        },
        {
          message: `Planned ${profile} install (${String(items.length)} links).`,
          data: {
            profile,
            steps,
            items,
          },
          effects: nothingChanged,
        },
      );
    },
  });
}
