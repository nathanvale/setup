import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import { causes } from "../shared/causes.ts";
import { inspectLinkEntries, loadProfilePlan } from "../shared/filesystem.ts";
import type { PathValidator } from "../shared/programs.ts";
import { resolveExecutable, runInspectProgram } from "../shared/programs.ts";
import { profileOption } from "./rules.ts";

const stationWords = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

const nothingChanged = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

export type CheckCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly platform: string;
  readonly validatePath: PathValidator;
};

type CheckToolResult = {
  readonly status: "in-place" | "missing" | "different" | "skipped";
  readonly exitCode: number | null;
};

export function createCheckCommand(options: CheckCommandOptions) {
  return command({
    identity: "setup.check",
    route: ["check"],
    summary:
      "Check installed tools and links against this repository without changing anything.",
    input: {
      arguments: [],
      options: [profileOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { programs: true },
    stations: [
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
        causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
        trigger:
          "One or more tools or links are missing, different, or linked.",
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
    ],
    run: async (input, context) => {
      const { profile, activeLinks, brewfilePath } = loadProfilePlan(
        options.repoRoot,
        input["--profile"],
        options.platform,
      );

      let brewCheck: CheckToolResult = { status: "skipped", exitCode: null };
      if (profile !== "shell") {
        const brewPath = resolveExecutable("brew");
        if (brewPath === null) {
          brewCheck = { status: "missing", exitCode: null };
        } else {
          const ran = await runInspectProgram(
            context.programs,
            options.validatePath(brewPath),
            ["bundle", "check", `--file=${brewfilePath}`],
            profile,
          );
          brewCheck = {
            status: ran.exitCode === 0 ? "in-place" : "different",
            exitCode: ran.exitCode,
          };
        }
      }

      let miseCheck: CheckToolResult;
      const misePath = resolveExecutable("mise");
      if (misePath === null) {
        miseCheck = { status: "missing", exitCode: null };
      } else {
        const ran = await runInspectProgram(
          context.programs,
          options.validatePath(misePath),
          ["ls"],
        );
        miseCheck = {
          status: ran.exitCode === 0 ? "in-place" : "different",
          exitCode: ran.exitCode,
        };
      }

      const items = inspectLinkEntries(
        activeLinks,
        options.home,
        options.repoRoot,
      );
      const brewOk =
        brewCheck.status === "in-place" || brewCheck.status === "skipped";
      const miseOk = miseCheck.status === "in-place";
      const linksOk = items.every((item) => item.status === "in-place");

      if (brewOk && miseOk && linksOk) {
        return context.result(
          {
            commandIdentity: "setup.check",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          {
            message: `Setup check passed for ${profile} (${String(items.length)} links in place).`,
            data: {
              profile,
              ok: true,
              brew: brewCheck,
              mise: miseCheck,
              items,
            },
            effects: nothingChanged,
          },
        );
      }

      const drifted = items.filter((item) => item.status !== "in-place");
      return context.result(
        {
          commandIdentity: "setup.check",
          causeCode: "DOMAIN_SETUP_CHECK_DRIFT",
        },
        {
          message: `Setup check found drift for ${profile} (${String(drifted.length)} link(s) not in place).`,
          data: {
            profile,
            ok: false,
            brew: brewCheck,
            mise: miseCheck,
            items,
          },
          effects: nothingChanged,
        },
      );
    },
  });
}
