import type { commonCauses, ProgramResult } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  causes,
  handoffGuidance,
  nothingChanged,
  stationWords,
} from "../shared/causes.ts";
import type { PathValidator } from "../shared/programs.ts";
import {
  isConfirmedProgramResult,
  resolveExecutable,
  runInspectProgram,
} from "../shared/programs.ts";
import {
  archiveGateOption,
  evaluateArchiveGate,
  melbourneCalendarDay,
  parseScanLog,
  type ScanFinding,
  type ScanLogEntry,
} from "./rules.ts";
import {
  appendScanLogLine,
  confirmScanLogAppend,
  inspectScanLogSafety,
} from "./scan-log.ts";
import { type CrontabInspection, scanHomeForOldCheckout } from "./scanner.ts";

const unresolvedRepair =
  "Run status to see the scan-log scope and operation id, then check scan-log.jsonl by hand. That scope stays blocked until a qualified close exists.";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type MigrationScanCommandOptions = {
  readonly repoRoot: string;
  readonly home: string;
  readonly stateRoot: string;
  readonly state: SetupStateAddon;
  readonly validatePath: PathValidator;
  readonly now: () => Date;
};

function nonRanScanCause(kind: string) {
  if (kind === "held-lock") return "DOMAIN_SETUP_SCAN_HELD" as const;
  if (kind === "unresolved-case") {
    return "DOMAIN_SETUP_SCAN_UNRESOLVED" as const;
  }
  return "DOMAIN_SETUP_SCAN_UNAVAILABLE" as const;
}

function isNoCrontabResult(ran: ProgramResult): boolean {
  if (ran.exitCode !== 1) return false;
  const message = `${ran.stderr}\n${ran.stdout}`.trim();
  return /^(?:crontab:\s*)?no crontab for\s+\S+$/i.test(message);
}

function classifyCrontabResult(ran: ProgramResult): CrontabInspection {
  if (!isConfirmedProgramResult(ran, false)) return { readable: false };
  if (ran.exitCode === 0) return { readable: true, stdout: ran.stdout };
  if (isNoCrontabResult(ran)) return { readable: true, stdout: "" };
  return { readable: false };
}

function formatFindingsSummary(findings: readonly ScanFinding[]): string {
  return findings
    .slice(0, 5)
    .map((item) =>
      item.location === null
        ? `${item.kind}: ${item.path}`
        : `${item.kind}: ${item.path} (${item.location})`,
    )
    .join("; ");
}

export function createMigrationScanCommand(
  options: MigrationScanCommandOptions,
) {
  return changing({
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
    effectClass: "external",
    effects: ["scan-log.append"],
    ifNoResult: options.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_SETUP_SCAN_HELD",
    unresolvedCaseCause: "DOMAIN_SETUP_SCAN_UNRESOLVED",
    stations: [
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        trigger:
          "No old-checkout references were found, the scan log line was appended, and if --archive-gate was given the seven-day clean window passed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "setup.migration.scan:clean",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_SCAN_LOG_UNSAFE",
        trigger:
          "The setup state folder or scan-log.jsonl is a symlink, not a regular file, or unreadable.",
        repairAction:
          "Replace any symlinked state folder or scan-log.jsonl with a real directory and regular file, then run setup migration scan again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect the setup state folder and scan-log.jsonl, remove any symlink or non-regular log path, and run setup migration scan again.",
          },
        },
        independentObservable: "setup.migration.scan:unsafe-log",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_SCAN_FINDINGS",
        trigger:
          "One or more old-checkout references, unresolved active shell sources, or invalid routes were found and recorded in the scan log.",
        repairAction:
          "Inspect the scan log entry, remove or repoint each reported reference, then run setup migration scan again.",
        guidance: handoffGuidance(
          "Old-checkout references or unresolved active shell sources were recorded in the scan log.",
        ),
        independentObservable: "setup.migration.scan:findings",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_ARCHIVE_GATE_DECLINED",
        trigger:
          "The scan log line was appended, and the seven-day archive gate was declined because this scan is red, a day is missing, a logged scan in the window is red, or the scan log is invalid.",
        repairAction:
          "Resolve any scan findings and record seven consecutive clean Australia/Melbourne days ending today.",
        guidance: handoffGuidance(
          "The seven-day archive gate did not pass after recording today's scan.",
        ),
        independentObservable: "setup.migration.scan:archive-gate-declined",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_SCAN_HELD",
        trigger: "Another migration scan is running.",
        repairAction: "Wait for that scan to finish, then run again.",
        guidance: handoffGuidance("Another migration scan is running."),
        independentObservable: "setup.migration.scan:held",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_SCAN_UNRESOLVED",
        trigger: "An earlier migration scan never finished.",
        repairAction: unresolvedRepair,
        guidance: handoffGuidance("An earlier migration scan never finished."),
        independentObservable: "setup.migration.scan:unresolved",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_SCAN_UNAVAILABLE",
        trigger: "The setup state folder cannot accept a new scan transaction.",
        repairAction:
          "Inspect the state folder permissions and run status before retrying.",
        guidance: handoffGuidance(
          "The setup state folder cannot accept a new scan transaction.",
        ),
        independentObservable: "setup.migration.scan:unavailable",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "setup.migration.scan",
        causeCode: "DOMAIN_SETUP_SCAN_UNCONFIRMED",
        trigger: "The scan log append started and could not be confirmed.",
        repairAction: unresolvedRepair,
        guidance: handoffGuidance(
          "The scan log append started and could not be confirmed.",
        ),
        independentObservable: "setup.migration.scan:unconfirmed",
      }),
    ],
    run: async (input, context) => {
      const safety = inspectScanLogSafety(options.stateRoot);
      if (!safety.ok) {
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: "DOMAIN_SETUP_SCAN_LOG_UNSAFE",
          },
          {
            message: `Refused: unsafe scan log path ${safety.unsafePath} (${safety.reason}).`,
            data: { unsafePath: safety.unsafePath, reason: safety.reason },
            effects: nothingChanged,
          },
        );
      }

      let crontab: CrontabInspection = { readable: true, stdout: "" };
      const crontabPath = resolveExecutable("crontab");
      if (crontabPath !== null) {
        const ran = await runInspectProgram(
          context.programs,
          options.validatePath(crontabPath),
          ["-l"],
        );
        crontab = classifyCrontabResult(ran);
      }

      const findings = scanHomeForOldCheckout({
        home: options.home,
        stateRoot: options.stateRoot,
        repoRoot: options.repoRoot,
        pathEnv: process.env.PATH ?? "",
        crontab,
      });
      const clean = findings.length === 0;
      const date = melbourneCalendarDay(options.now());
      const logEntry: ScanLogEntry = { date, clean, findings };
      const serializedEntry = JSON.stringify(logEntry);

      let logPath = safety.logPath;
      let logContent = "";

      const outcome = await options.state.transaction(
        context.state,
        {
          command: "setup.migration.scan",
          scope: { resources: [{ resource: "scan-log", key: "default" }] },
          facts: { date },
        },
        async (transaction) => {
          await transaction.record(
            "scan-log.append",
            () => {
              logPath = appendScanLogLine(options.stateRoot, serializedEntry);
              return Promise.resolve();
            },
            () => {
              const check = confirmScanLogAppend(
                options.stateRoot,
                serializedEntry,
              );
              logContent = check.content;
              return Promise.resolve(check.confirmed);
            },
          );
        },
      );

      if (outcome.kind !== "ran") {
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: nonRanScanCause(outcome.kind),
          },
          {
            message: `Migration scan did not run: ${outcome.kind}.`,
            data: null,
            effects: nothingChanged,
          },
        );
      }

      if (outcome.proof.transactionState === "unchanged") {
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: "DOMAIN_SETUP_SCAN_UNAVAILABLE",
          },
          {
            message: `Migration scan did not record a log entry on ${date}.`,
            data: null,
            effects: nothingChanged,
          },
        );
      }

      if (outcome.proof.transactionState !== "completed") {
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: "DOMAIN_SETUP_SCAN_UNCONFIRMED",
          },
          {
            message: `Migration scan log append for ${date} could not be confirmed.`,
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      const archiveGateRequested = input["--archive-gate"] === true;
      if (!archiveGateRequested) {
        if (clean) {
          return context.result(
            {
              commandIdentity: "setup.migration.scan",
              causeCode:
                "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
            },
            {
              message: `Migration scan is clean for ${date}.`,
              data: { date, clean, findings, scanLog: logPath },
              transaction: outcome.proof,
            },
          );
        }
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: "DOMAIN_SETUP_SCAN_FINDINGS",
          },
          {
            message: `Migration scan found ${String(findings.length)} reference(s) on ${date}: ${formatFindingsSummary(findings)}.`,
            data: null,
            transaction: outcome.proof,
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
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      const gate = evaluateArchiveGate(parsedLog.entries, date, clean);
      if (gate.passed) {
        return context.result(
          {
            commandIdentity: "setup.migration.scan",
            causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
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
            transaction: outcome.proof,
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
          data: null,
          transaction: outcome.proof,
        },
      );
    },
  });
}
