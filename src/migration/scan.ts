import type { commonCauses } from "agent-cli-kernel";
import { command, station } from "agent-cli-kernel";
import { causes } from "../shared/causes.ts";
import type { PathValidator } from "../shared/programs.ts";
import { resolveExecutable, runInspectProgram } from "../shared/programs.ts";
import {
  archiveGateOption,
  evaluateArchiveGate,
  melbourneCalendarDay,
  parseScanLog,
  type ScanLogEntry,
} from "./rules.ts";
import { appendAndReadScanLog } from "./scan-log.ts";
import { scanHomeForOldCheckout } from "./scanner.ts";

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

export type MigrationScanCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly validatePath: PathValidator;
  readonly now: () => Date;
};

export function createMigrationScanCommand(
  options: MigrationScanCommandOptions,
) {
  return command({
    identity: "setup.migration.scan",
    route: ["migration", "scan"],
    summary:
      "Scan for references to the old checkout and optionally evaluate the seven-day archive gate.",
    input: {
      arguments: [],
      options: [archiveGateOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { programs: true },
    stations: [
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        trigger:
          "No old-checkout references were found, and if --archive-gate was given the seven-day clean window passed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.migration.scan:clean",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_SCAN_FINDINGS",
        trigger:
          "One or more old-checkout references, unresolved active shell sources, or invalid routes were found.",
        repairAction:
          "Remove or repoint each reported reference, then run setup migration scan again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect the reported findings, fix each reference, and run setup migration scan again.",
          },
        },
        independentObservable: "setup.migration.scan:findings",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_ARCHIVE_GATE_DECLINED",
        trigger:
          "The seven-day archive gate was declined because this scan is red, a day is missing, a logged scan in the window is red, or the scan log is invalid.",
        repairAction:
          "Resolve any scan findings and record seven consecutive clean Australia/Melbourne days ending today.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Fix any findings and continue daily clean scans until seven consecutive days pass.",
          },
        },
        independentObservable: "setup.migration.scan:archive-gate-declined",
      }),
    ],
    run: async (input, context) => {
      let crontabStdout = "";
      const crontabPath = resolveExecutable("crontab");
      if (crontabPath !== null) {
        const ran = await runInspectProgram(
          context.programs,
          options.validatePath(crontabPath),
          ["-l"],
        );
        if (ran.exitCode === 0) {
          crontabStdout = ran.stdout;
        }
      }

      const findings = scanHomeForOldCheckout({
        home: options.home,
        stateRoot: options.stateRoot,
        repoRoot: options.repoRoot,
        pathEnv: process.env.PATH ?? "",
        crontabStdout,
      });
      const clean = findings.length === 0;
      const date = melbourneCalendarDay(options.now());
      const logEntry: ScanLogEntry = { date, clean, findings };
      const { logPath, logContent } = appendAndReadScanLog(
        options.stateRoot,
        logEntry,
      );

      const archiveGateRequested = input["--archive-gate"] === true;
      if (!archiveGateRequested) {
        if (clean) {
          return context.result(
            {
              commandIdentity: "setup.migration.scan",
              causeCode:
                "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
            },
            {
              message: `Migration scan is clean for ${date}.`,
              data: { date, clean, findings, scanLog: logPath },
              effects: nothingChanged,
            },
          );
        }
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: "DOMAIN_SETUP_SCAN_FINDINGS",
          },
          {
            message: `Migration scan found ${String(findings.length)} reference(s) on ${date}.`,
            data: { date, clean, findings, scanLog: logPath },
            effects: nothingChanged,
          },
        );
      }

      const parsedLog = parseScanLog(logContent);
      if (!parsedLog.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: "DOMAIN_SETUP_ARCHIVE_GATE_DECLINED",
          },
          {
            message: `Archive gate declined on ${date}: scan log is invalid.`,
            data: {
              date,
              clean,
              findings,
              scanLog: logPath,
              archiveGate: {
                passed: false,
                today: date,
                reason: "invalid-scan-log",
              },
            },
            effects: nothingChanged,
          },
        );
      }

      const gate = evaluateArchiveGate(parsedLog.entries, date, clean);
      if (gate.passed) {
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          {
            message: `Archive gate passed on ${date} (seven consecutive clean days).`,
            data: {
              date,
              clean,
              findings,
              scanLog: logPath,
              archiveGate: gate,
            },
            effects: nothingChanged,
          },
        );
      }

      return context.result(
        {
          commandIdentity: "setup.migration.scan",
          causeCode: "DOMAIN_SETUP_ARCHIVE_GATE_DECLINED",
        },
        {
          message: `Archive gate declined on ${date} (${gate.reason ?? "unmet"}).`,
          data: {
            date,
            clean,
            findings,
            scanLog: logPath,
            archiveGate: gate,
          },
          effects: nothingChanged,
        },
      );
    },
  });
}
