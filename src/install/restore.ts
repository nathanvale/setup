import { existsSync } from "node:fs";
import type { commonCauses } from "agent-cli-kernel";
import { changing, station } from "agent-cli-kernel";
import type { stateAddon } from "agent-cli-kernel/addons/state";
import {
  type BackupRestoreExecution,
  type BackupRestoreValidationFailure,
  executeBackupRestore,
  type ValidatedBackupRestore,
  validateLatestBackupRestore,
} from "../shared/backup-restore.ts";
import {
  causes,
  handoffGuidance,
  nothingChanged,
  stationWords,
} from "../shared/causes.ts";

type SetupStateAddon = ReturnType<typeof stateAddon>;

export type RestoreCommandOptions = {
  readonly home: string;
  readonly xdgDataHome?: string;
  readonly state: SetupStateAddon;
};

const noInput = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: false,
  additionalArguments: false,
  additionalOptions: false,
} as const;

const unresolvedRepair =
  "Run setup status to inspect unfinished setup operations, check the affected files and backup run by hand, then run setup restore again.";

function restoreStations() {
  return [
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
      trigger:
        "The latest backup run was restored byte for byte and marked restored.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: "setup.restore:completed",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "DOMAIN_SETUP_BACKUP_LINKED",
      trigger:
        "A backup folder component or backup run folder between HOME and the backups root is a symlink or not a real directory.",
      repairAction:
        "Remove or replace each symlinked backup folder component or run folder before running setup restore again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Remove or replace each symlinked backup folder component or run folder, then run setup restore again.",
        },
      },
      independentObservable: "setup.restore:backup-linked",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "DOMAIN_SETUP_RESTORE_NO_BACKUP",
      trigger: "No unrestored backup run exists under the backups folder.",
      repairAction:
        "Run setup install --backup before running setup restore, or inspect previous backup runs under the backups folder.",
      guidance: {
        next: {
          kind: "instruction",
          text: "No unrestored backup run is available to restore.",
        },
      },
      independentObservable: "setup.restore:no-backup",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "DOMAIN_SETUP_RESTORE_CONFLICT",
      trigger:
        "One or more backed-up destinations are no longer the symlink created by setup.",
      repairAction:
        "Inspect the named destination paths and move or remove conflicting files before running setup restore again.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Inspect the named destination paths, resolve each conflict by hand, then run setup restore again.",
        },
      },
      independentObservable: "setup.restore:conflict",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "DOMAIN_SETUP_RESTORE_INVALID",
      trigger:
        "The latest backup run ledger is missing, unreadable, invalid, or has no done rows.",
      repairAction:
        "Inspect the latest backup run folder and its ledger.jsonl before restoring files by hand.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Inspect the latest backup run folder and its ledger.jsonl before restoring files by hand.",
        },
      },
      independentObservable: "setup.restore:invalid",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "DOMAIN_SETUP_RESTORE_HELD",
      trigger: "Another setup restore is running.",
      repairAction:
        "Run setup status to inspect the running operation, wait for it to finish, then run setup restore again.",
      guidance: handoffGuidance("Another setup restore is running."),
      independentObservable: "setup.restore:held",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "DOMAIN_SETUP_RESTORE_UNRESOLVED",
      trigger: "An earlier setup restore never finished.",
      repairAction: unresolvedRepair,
      guidance: handoffGuidance("An earlier setup restore never finished."),
      independentObservable: "setup.restore:unresolved",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "DOMAIN_SETUP_RESTORE_UNAVAILABLE",
      trigger: "The setup state folder cannot accept a new transaction.",
      repairAction:
        "Inspect the state folder permissions and run setup status before retrying.",
      guidance: handoffGuidance(
        "The setup state folder cannot accept a new transaction.",
      ),
      independentObservable: "setup.restore:unavailable",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "setup.restore",
      causeCode: "DOMAIN_SETUP_RESTORE_UNCONFIRMED",
      trigger: "A restore effect started and was not confirmed.",
      repairAction: unresolvedRepair,
      guidance: handoffGuidance("Restore stopped without confirmation."),
      independentObservable: "setup.restore:unconfirmed",
    }),
  ];
}

function nonRanRestoreCause(kind: string) {
  if (kind === "held-lock") return "DOMAIN_SETUP_RESTORE_HELD" as const;
  if (kind === "unresolved-case") {
    return "DOMAIN_SETUP_RESTORE_UNRESOLVED" as const;
  }
  return "DOMAIN_SETUP_RESTORE_UNAVAILABLE" as const;
}

export function createRestoreCommand(options: RestoreCommandOptions) {
  return changing({
    identity: "setup.restore",
    route: ["restore"],
    summary:
      "Restore originals from the latest backup run and remove the setup links it made.",
    input: noInput,
    capabilities: {},
    effectClass: "external",
    effects: ["backup.restore"],
    ifNoResult: options.state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_SETUP_RESTORE_HELD",
    unresolvedCaseCause: "DOMAIN_SETUP_RESTORE_UNRESOLVED",
    stations: restoreStations(),
    run: async (_input, context) => {
      const preValidated = validateLatestBackupRestore(
        options.home,
        options.xdgDataHome,
      );
      if (!preValidated.ok) {
        return context.result(
          {
            commandIdentity: "setup.restore",
            causeCode: preValidated.causeCode,
          },
          {
            message: preValidated.message,
            data: preValidated.data,
            effects: nothingChanged,
          },
        );
      }

      const failureBox: { value: BackupRestoreValidationFailure | null } = {
        value: null,
      };
      const validatedBox: { value: ValidatedBackupRestore | null } = {
        value: null,
      };
      const executionBox: { value: BackupRestoreExecution | null } = {
        value: null,
      };

      const outcome = await options.state.transaction(
        context.state,
        {
          command: "setup.restore",
          scope: { resources: [{ resource: "backup", key: "latest" }] },
          facts: { runDir: preValidated.runDir },
          supersedeUnresolved: true,
        },
        async (transaction) => {
          const validatedInside = validateLatestBackupRestore(
            options.home,
            options.xdgDataHome,
          );
          if (!validatedInside.ok) {
            failureBox.value = validatedInside;
            return;
          }
          validatedBox.value = validatedInside;
          executionBox.value = await transaction.record(
            "backup.restore",
            () => Promise.resolve(executeBackupRestore(validatedInside)),
            () => Promise.resolve(existsSync(validatedInside.restoredPath)),
          );
        },
      );

      if (failureBox.value !== null) {
        return context.result(
          {
            commandIdentity: "setup.restore",
            causeCode: failureBox.value.causeCode,
          },
          {
            message: failureBox.value.message,
            data: failureBox.value.data,
            effects: nothingChanged,
          },
        );
      }

      if (outcome.kind !== "ran") {
        return context.result(
          {
            commandIdentity: "setup.restore",
            causeCode: nonRanRestoreCause(outcome.kind),
          },
          {
            message: `Restore did not run: ${outcome.kind}.`,
            data: null,
            effects: nothingChanged,
          },
        );
      }

      if (outcome.proof.transactionState === "unchanged") {
        return context.result(
          {
            commandIdentity: "setup.restore",
            causeCode: "DOMAIN_SETUP_RESTORE_UNAVAILABLE",
          },
          {
            message: "Nothing was restored.",
            data: null,
            effects: nothingChanged,
          },
        );
      }

      const executed = executionBox.value;
      if (
        outcome.proof.transactionState !== "completed" ||
        executed === null ||
        validatedBox.value === null
      ) {
        return context.result(
          {
            commandIdentity: "setup.restore",
            causeCode: "DOMAIN_SETUP_RESTORE_UNCONFIRMED",
          },
          {
            message: "Restore was not confirmed.",
            data: null,
            transaction: outcome.proof,
          },
        );
      }

      return context.result(
        {
          commandIdentity: "setup.restore",
          causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        },
        {
          message: `Restored ${String(executed.restoredFiles.length)} file(s) from ${executed.runDir}.`,
          data: {
            runDir: executed.runDir,
            restoredFiles: executed.restoredFiles,
          },
          transaction: outcome.proof,
        },
      );
    },
  });
}
